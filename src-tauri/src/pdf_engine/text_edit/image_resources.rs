//! One-page copy-on-write of image and font resources. qpdf supplies the input dictionaries
//! verbatim; the expected in-memory graph is updated independently for Phase A.
//! Never modify a shared image, category dictionary or inherited /Resources in place.
use super::apply::verify_failed;
use super::context::{resolve, Res, SnapshotContext};
use super::engines::{run_tool, Engines, RunOpts};
use super::limits::{QPDF_JSON_MAX_BYTES, UPDATE_JSON_MAX_BYTES};
use super::rewrite::{ImagePlan, ImageReplacement, PagePlan};
use crate::error::AppError;
use crate::pdf_engine::{edit_image, render};
use lopdf::{Dictionary, Document, Object, ObjectId, Stream};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap};
use std::ffi::OsString;
use std::io::Write;
use std::path::Path;

fn object_key((n, g): ObjectId) -> String {
    format!("obj:{n} {g} R")
}
fn reference((n, g): ObjectId) -> String {
    format!("{n} {g} R")
}
fn resources_error() -> AppError {
    verify_failed("page resource dictionary mismatch")
}

pub(super) fn dictionaries(
    input: &Path,
    selected: &BTreeSet<ObjectId>,
    engines: &Engines,
    opts: &RunOpts<'_>,
) -> Result<Value, AppError> {
    // Read only the dictionaries we will localise; no stream data crosses this channel.
    let mut args = vec![
        OsString::from("--json-output=2"),
        OsString::from("--json-stream-data=none"),
    ];
    args.extend(
        selected
            .iter()
            .map(|(n, g)| OsString::from(format!("--json-object={n},{g}"))),
    );
    args.push(input.as_os_str().to_os_string());
    let result_json = run_tool(
        &engines.qpdf,
        &args,
        false,
        &opts.with_stdout_cap(QPDF_JSON_MAX_BYTES),
    )?;
    if !matches!(result_json.code, 0 | 3) {
        return Err(resources_error());
    }
    let data: Value = serde_json::from_slice(&result_json.stdout).map_err(|_| resources_error())?;
    drop(result_json);
    Ok(data)
}

struct Page<'a> {
    id: ObjectId,
    owner: ObjectId,
    indirect: bool,
    category: Option<ObjectId>,
    font_category: Option<ObjectId>,
    fonts: &'a super::device_fonts::Additions,
    edits: Vec<&'a ImagePlan>,
}

impl<'a> Page<'a> {
    fn of(ctx: &SnapshotContext, index: u32, plan: &'a PagePlan) -> Result<Option<Self>, AppError> {
        let edits: Vec<_> = plan
            .images
            .iter()
            .filter(|im| im.retire_name || im.replacement.is_some())
            .collect();
        if edits.is_empty() && plan.device_fonts.is_empty() {
            return Ok(None);
        }
        let id = ctx.page_id(index)?;
        let res = Res::of_page(ctx.doc(), id).map_err(|_| resources_error())?;
        let category_id = |name: &[u8]| -> Result<Option<ObjectId>, AppError> {
            let value = res.dict.and_then(|d| d.get(name).ok()).ok_or_else(resources_error)?;
            let (id, Object::Dictionary(_)) = resolve(ctx.doc(), value).ok_or_else(resources_error)?
                else { return Err(resources_error()); };
            Ok(id)
        };
        let category = if edits.is_empty() { None } else { category_id(b"XObject")? };
        let font_category = if plan.device_fonts.is_empty() { None } else { category_id(b"Font")? };
        Ok(Some(Self {
            id,
            owner: res.owner,
            indirect: res.dict_id.is_some(),
            category,
            font_category,
            fonts: &plan.device_fonts,
            edits,
        }))
    }
}

#[derive(Default)]
pub(super) struct ResourcePatch {
    pub objects: Map<String, Value>,
    originals: Vec<(ObjectId, Object)>,
    max_id: u32,
    assets: HashMap<String, ObjectId>,
    embedded: HashMap<String, ObjectId>,
    bytes: u64,
    pixels: u64,
    encoded: usize,
}

impl ResourcePatch {
    pub fn stage<'a>(
        ctx: &mut SnapshotContext,
        pages: impl IntoIterator<Item = (u32, &'a PagePlan)>,
        input: &Path,
        engines: &Engines,
        opts: &RunOpts<'_>,
    ) -> Result<Self, AppError> {
        let mut changes = Vec::new();
        let mut selected = BTreeSet::new();
        for (index, plan) in pages {
            if let Some(page) = Page::of(ctx, index, plan)? {
                selected.extend([page.id, page.owner]);
                selected.extend(page.category);
                selected.extend(page.font_category);
                changes.push(page);
            }
        }
        let mut result = Self {
            max_id: ctx.doc().max_id,
            ..Self::default()
        };
        if changes.is_empty() {
            return Ok(result);
        }
        let data = dictionaries(input, &selected, engines, opts)?;
        let objects = data
            .pointer("/qpdf/1")
            .and_then(Value::as_object)
            .ok_or_else(resources_error)?;
        let max_id = data
            .pointer("/qpdf/0/maxobjectid")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .ok_or_else(resources_error)?;
        // Only newly allocated ids may lie above the restore boundary, even
        // when the input file has sparse or inconsistent object numbers.
        if ctx
            .doc()
            .objects
            .last_key_value()
            .is_some_and(|(&(n, _), _)| n > result.max_id)
        {
            return Err(resources_error());
        }
        ctx.snap.doc.max_id = ctx.doc().max_id.max(max_id);
        for page in changes {
            edit_image::check_cancelled(super::gate::cancel_flag(opts))?;
            result.patch_page(&mut ctx.snap.doc, objects, page)?;
        }
        Ok(result)
    }

    fn patch_page(
        &mut self,
        doc: &mut Document,
        input: &Map<String, Value>,
        page: Page<'_>,
    ) -> Result<(), AppError> {
        let read = |id| {
            input
                .get(&object_key(id))
                .and_then(|v| v["value"].as_object())
                .ok_or_else(resources_error)
        };
        let mut raw_page = read(page.id)?.clone();
        let owner = read(page.owner)?;
        let mut raw_res = if page.indirect {
            owner
        } else {
            owner
                .get("/Resources")
                .and_then(Value::as_object)
                .ok_or_else(resources_error)?
        }
        .clone();
        let mut res = Res::of_page(doc, page.id)
            .map_err(|_| resources_error())?
            .dict
            .ok_or_else(resources_error)?
            .clone();
        if !page.edits.is_empty() {
            let mut raw_x = if let Some(cat) = page.category {
                read(cat)?
            } else {
                raw_res
                    .get("/XObject")
                    .and_then(Value::as_object)
                    .ok_or_else(resources_error)?
            }
            .clone();
            let mut x = super::context::get(doc, &res, b"XObject")
                .and_then(|v| v.as_dict().ok())
                .ok_or_else(resources_error)?
                .clone();
            let mut retired = BTreeSet::new();
            for edit in page.edits {
                if edit.retire_name && retired.insert(&edit.old_name) {
                    let name = std::str::from_utf8(&edit.old_name).map_err(|_| resources_error())?;
                    raw_x
                        .remove(&format!("/{name}"))
                        .ok_or_else(resources_error)?;
                    x.remove(&edit.old_name).ok_or_else(resources_error)?;
                }
                if let Some((name, asset)) = &edit.replacement {
                    if x.has(name.as_bytes()) || raw_x.contains_key(&format!("/{name}")) {
                        return Err(resources_error());
                    }
                    let id = self.asset(doc, asset)?;
                    x.set(name.as_bytes(), Object::Reference(id));
                    raw_x.insert(format!("/{name}"), Value::String(reference(id)));
                }
            }
            raw_res.insert("/XObject".into(), Value::Object(raw_x));
            res.set("XObject", x);
        }
        if !page.fonts.is_empty() {
            let mut raw_fonts = if let Some(cat) = page.font_category {
                read(cat)?
            } else {
                raw_res.get("/Font").and_then(Value::as_object).ok_or_else(resources_error)?
            }.clone();
            let mut fonts = super::context::get(doc, &res, b"Font")
                .and_then(|v| v.as_dict().ok()).ok_or_else(resources_error)?.clone();
            for (key, program) in page.fonts {
                let name = &program.resource;
                if fonts.has(name.as_bytes()) || raw_fonts.contains_key(&format!("/{name}")) {
                    return Err(resources_error());
                }
                let id = if let Some(&id) = self.embedded.get(key) { id } else {
                    let (id, size) = program.stage(doc, &mut self.objects)?;
                    self.encoded = self.encoded.saturating_add(size);
                    if self.encoded > UPDATE_JSON_MAX_BYTES { return Err(resources_error()); }
                    self.embedded.insert(key.clone(), id);
                    id
                };
                fonts.set(name.as_bytes(), Object::Reference(id));
                raw_fonts.insert(format!("/{name}"), Value::String(reference(id)));
            }
            raw_res.insert("/Font".into(), Value::Object(raw_fonts));
            res.set("Font", fonts);
        }
        raw_page.insert("/Resources".into(), Value::Object(raw_res));
        // A single inherited dictionary can otherwise be copied onto hundreds of
        // pages before the final update size check in the writer.
        let size = serde_json::to_vec(&raw_page)
            .map_err(|_| resources_error())?
            .len();
        self.encoded = self.encoded.saturating_add(size);
        if self.encoded > UPDATE_JSON_MAX_BYTES {
            return Err(verify_failed("page resources exceed update budget"));
        }
        let mut wrapper = Map::new();
        wrapper.insert("value".into(), Value::Object(raw_page));
        self.objects
            .insert(object_key(page.id), Value::Object(wrapper));
        let target = doc.objects.get_mut(&page.id).ok_or_else(resources_error)?;
        self.originals.push((page.id, target.clone()));
        target
            .as_dict_mut()
            .map_err(|_| resources_error())?
            .set("Resources", res);
        Ok(())
    }

    fn asset(
        &mut self,
        doc: &mut Document,
        asset: &ImageReplacement,
    ) -> Result<ObjectId, AppError> {
        // Hash and decode the very same bounded read, including on Save.
        let image = edit_image::inspect_image(&asset.path)?;
        let sha = image.sha256.clone();
        if sha != asset.sha256 {
            return Err(AppError::new(
                "IMAGE_CHANGED",
                "Image changed",
                "The replacement is different from the image you chose. Select it again.",
            ));
        }
        if let Some(id) = self.assets.get(&sha) {
            return Ok(*id);
        }
        self.bytes = self.bytes.saturating_add(image.len);
        self.pixels = self
            .pixels
            .saturating_add(u64::from(image.width) * u64::from(image.height));
        edit_image::check_doc_budget(self.bytes, self.pixels)?;
        let picture = edit_image::raster_from_inspected(&image)?;
        if (picture.w, picture.h) != (image.width, image.height) {
            return Err(resources_error());
        }
        let mask = picture
            .alpha
            .map(|bytes| self.plane(doc, picture.w, picture.h, bytes, "DeviceGray", None))
            .transpose()?;
        let id = self.plane(doc, picture.w, picture.h, picture.rgb, "DeviceRGB", mask)?;
        self.assets.insert(sha, id);
        Ok(id)
    }

    fn plane(
        &mut self,
        doc: &mut Document,
        w: u32,
        h: u32,
        raw: Vec<u8>,
        space: &str,
        mask: Option<ObjectId>,
    ) -> Result<ObjectId, AppError> {
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&raw).map_err(|_| resources_error())?;
        let bytes = encoder.finish().map_err(|_| resources_error())?;
        drop(raw);
        self.encoded = self.encoded.saturating_add(bytes.len().div_ceil(3) * 4);
        if self.encoded > UPDATE_JSON_MAX_BYTES || doc.max_id >= i32::MAX as u32 - 1 {
            return Err(verify_failed("image data exceeds update budget"));
        }
        let mut dict = Dictionary::new();
        let mut data = json!({"/Type":"/XObject","/Subtype":"/Image","/Width":w,"/Height":h,
            "/ColorSpace":format!("/{space}"),"/BitsPerComponent":8,"/Filter":"/FlateDecode"});
        dict.set("Type", Object::Name(b"XObject".to_vec()));
        dict.set("Subtype", Object::Name(b"Image".to_vec()));
        dict.set("Width", i64::from(w));
        dict.set("Height", i64::from(h));
        dict.set("BitsPerComponent", 8);
        dict.set("ColorSpace", Object::Name(space.as_bytes().to_vec()));
        dict.set("Filter", Object::Name(b"FlateDecode".to_vec()));
        if let Some(id) = mask {
            dict.set("SMask", Object::Reference(id));
            data.as_object_mut()
                .ok_or_else(resources_error)?
                .insert("/SMask".into(), Value::String(reference(id)));
        }
        let encoded = render::base64(&bytes);
        let id = doc.add_object(Stream::new(dict, bytes));
        self.objects.insert(
            object_key(id),
            json!({"stream":{"dict":data,"data":encoded}}),
        );
        Ok(id)
    }

    /// The before model can be rebuilt during verification. Restore the input
    /// once the expected graph has been hashed, without copying the whole PDF.
    pub fn restore(self, ctx: &mut SnapshotContext) {
        if self.originals.is_empty() {
            return;
        }
        let doc = &mut ctx.snap.doc;
        doc.objects.extend(self.originals);
        if self.max_id < doc.max_id {
            doc.objects.split_off(&(self.max_id + 1, 0));
            doc.max_id = self.max_id;
        }
    }
}
