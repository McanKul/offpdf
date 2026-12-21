//! qpdf overlays wrap even a previously editable page in a pair of Form XObjects.
//! For canvas overlays, build a second, directly editable page program.
//! Never flatten a form from the input, or rely on our marker to trust a PDF:
//! compare the second form with the exact overlay written during this save.
//! Leave unsupported pages alone. If verification of the resulting document
//! fails, keep the verified sparse overlay, never a partially validated file.
use super::apply::{apply_update, write_update_with_resources, PartUpdate};
use super::decode::{decode_stream, DecodeBudget};
use super::engines::{Engines, RunOpts};
use super::fonts::number_of;
use super::geometry::{mul, transform_rect, IDENTITY};
use super::graph::{graph_digest, graph_matches};
use super::image_resources::dictionaries;
use super::lexer::{lex_content, LexLimits, Operator};
use super::poppler::overlay::identical;
use super::snapshot::read_snapshot;
use lopdf::{Dictionary, Document, Object, ObjectId, Stream};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};

pub(crate) mod order;

// Bound qpdf argv on Windows and peak dictionary memory, not the length of a PDF.
const DICTIONARY_BATCH: usize = 48;
const STREAM_BYTES: usize = 16 << 20;
const TOTAL_BYTES: usize = 48 << 20;

fn numbers<const N: usize>(dict: &Dictionary, key: &[u8]) -> Option<[f64; N]> {
    let arr = dict.get(key).ok()?.as_array().ok()?;
    let mut out = [0.; N];
    if arr.len() != N {
        return None;
    }
    for (item, n) in arr.iter().zip(&mut out) {
        *n = number_of(item).filter(|v| v.is_finite())?;
    }
    Some(out)
}

fn near<const N: usize>(a: [f64; N], b: [f64; N]) -> bool {
    a.iter().zip(b).all(|(l, r)| (l - r).abs() < 1e-5)
}

fn stream(doc: &Document, id: ObjectId) -> Option<&Stream> {
    doc.objects.get(&id)?.as_stream().ok()
}

struct Wrapper {
    page: ObjectId,
    source: ObjectId,
    overlay: ObjectId,
    transform: String,
}

impl Wrapper {
    fn read(
        doc: &Document,
        page: ObjectId,
        visible: [f64; 4],
        budget: &mut DecodeBudget,
    ) -> Option<Self> {
        let dict = doc.get_dictionary(page).ok()?;
        if dict.has(b"Group") {
            return None;
        }
        let res = dict.get(b"Resources").ok()?.as_dict().ok()?;
        let forms = res.get(b"XObject").ok()?.as_dict().ok()?;
        if res.len() != 1 || forms.len() != 2 {
            return None;
        }
        let id = dict.get(b"Contents").ok()?.as_reference().ok()?;
        let wrapper = decode_stream(stream(doc, id)?, 1024, budget).ok()?;
        let lines = std::str::from_utf8(&wrapper)
            .ok()?
            .lines()
            .collect::<Vec<_>>();
        let ["q", first, "/Fx0 Do", "Q", "q", second, "/Fx1 Do", "Q"] = lines.as_slice() else {
            return None;
        };
        let read = |name: &[u8], cm: &str, original: bool| {
            let id = forms.get(name).ok()?.as_reference().ok()?;
            let d = &stream(doc, id)?.dict;
            if d.get(b"Subtype").ok()?.as_name().ok()? != b"Form"
                || d.iter().any(|(key, _)| {
                    !matches!(
                        key.as_slice(),
                        b"Type"
                            | b"Subtype"
                            | b"Resources"
                            | b"BBox"
                            | b"Length"
                            | b"Filter"
                            | b"Matrix"
                    )
                })
            {
                return None;
            }
            let outer: [f64; 6] = cm
                .strip_suffix(" cm")?
                .split_whitespace()
                .map(str::parse)
                .collect::<Result<Vec<_>, _>>()
                .ok()?
                .try_into()
                .ok()?;
            let matrix = if d.has(b"Matrix") {
                numbers(d, b"Matrix")?
            } else {
                IDENTITY
            };
            let composite = mul(&matrix, &outer);
            if (original && !near(composite, IDENTITY))
                || (!original && matrix != IDENTITY)
                || !near(transform_rect(&composite, numbers(d, b"BBox")?), visible)
            {
                return None;
            }
            Some(id)
        };
        Some(Self {
            page,
            source: read(b"Fx0", first, true)?,
            overlay: read(b"Fx1", second, false)?,
            transform: second.to_string(),
        })
    }
}

fn key((n, g): ObjectId) -> String {
    format!("obj:{n} {g} R")
}

// Localise indirect dictionaries instead of changing resources on sibling pages.
fn source_dict<'a>(
    doc: &'a Document,
    parent: &'a Dictionary,
    name: &[u8],
) -> Option<(Option<ObjectId>, &'a Dictionary)> {
    if !parent.has(name) {
        return None;
    }
    let (id, obj) = super::context::resolve(doc, parent.get(name).ok()?)?;
    Some((id, obj.as_dict().ok()?))
}
fn collect(doc: &Document, w: &Wrapper, selected: &mut BTreeSet<ObjectId>) -> Option<()> {
    selected.extend([w.page, w.source]);
    let src = &stream(doc, w.source)?.dict;
    let (id, res) = source_dict(doc, src, b"Resources")?;
    selected.extend(id);
    for name in [b"XObject".as_slice(), b"ExtGState", b"Font"] {
        if res.has(name) {
            selected.extend(source_dict(doc, res, name)?.0);
        }
    }
    Some(())
}

struct Resources {
    dict: Dictionary,
    raw: Map<String, Value>,
    names: HashMap<String, String>,
}
impl Resources {
    fn merge(doc: &Document, w: &Wrapper, raw: &Value, text: bool) -> Option<Self> {
        let src = &stream(doc, w.source)?.dict;
        let addition = stream(doc, w.overlay)?
            .dict
            .get(b"Resources")
            .ok()?
            .as_dict()
            .ok()?;
        let (id, res) = source_dict(doc, src, b"Resources")?;
        let orig = raw
            .get(key(w.source))?
            .get("stream")?
            .get("dict")?
            .get("/Resources")?;
        let local = |id: Option<ObjectId>, value: &Value| match id {
            Some(i) => raw.get(key(i))?.get("value")?.as_object().cloned(),
            None => value.as_object().cloned(),
        };
        let mut merged = Self {
            dict: res.clone(),
            raw: local(id, orig)?,
            names: HashMap::new(),
        };
        for (name, prefix, base) in [
            ("XObject", "Im", "OffPDFImage"),
            ("ExtGState", "GS", "OffPDFState"),
            ("Font", "F", "OffPDFFont"),
        ] {
            if name == "Font" && !text {
                continue;
            }
            let category = name.as_bytes();
            let Some(added) = addition.get(category).ok() else {
                continue;
            };
            let added = added.as_dict().ok()?;
            if added.is_empty() {
                continue;
            }
            let k = format!("/{name}");
            let (mut dict, mut entries) = if res.has(category) {
                let (id, d) = source_dict(doc, res, category)?;
                (d.clone(), local(id, merged.raw.get(&k)?)?)
            } else {
                (Dictionary::new(), Map::new())
            };
            for (old, val) in added.iter() {
                let (n, g) = val.as_reference().ok()?;
                let old = std::str::from_utf8(old).ok()?;
                old.strip_prefix(prefix)?.parse::<usize>().ok()?;
                // The walker accepts an OffPDFImage only after checking both
                // the colour plane and its independently referenced alpha plane.
                let new = (0..=dict.len())
                    .map(|i| format!("{base}{i}_{old}"))
                    .find(|s| !dict.has(s.as_bytes()))?;
                dict.set(new.as_bytes(), val.clone());
                if entries
                    .insert(format!("/{new}"), json!(format!("{n} {g} R")))
                    .is_some()
                {
                    return None;
                }
                merged.names.insert(format!("/{old}"), format!("/{new}"));
            }
            merged.dict.set(category, dict);
            merged.raw.insert(k, Value::Object(entries));
        }
        Some(merged)
    }
}

fn balanced(content: &[u8], opts: &RunOpts<'_>) -> Option<()> {
    use Operator::*;
    let mut stack = Vec::new();
    for op in lex_content(content, &LexLimits::page(), opts.cancel).ok()? {
        match op.operator {
            q => stack.push(Q),
            BT => stack.push(ET),
            BMC | BDC => stack.push(EMC),
            BX => stack.push(EX),
            Q | ET | EMC | EX if stack.pop() != Some(op.operator) => return None,
            _ => {}
        }
    }
    stack.is_empty().then_some(())
}

#[derive(Default)]
struct Patch {
    streams: Vec<PartUpdate>,
    pages: Map<String, Value>,
}
impl Patch {
    fn page(
        &mut self,
        doc: &mut Document,
        w: &Wrapper,
        raw: &Value,
        trusted: &[u8],
        opts: &RunOpts<'_>,
        budget: &mut DecodeBudget,
    ) -> Option<()> {
        let source = decode_stream(stream(doc, w.source)?, STREAM_BYTES, budget).ok()?;
        balanced(&source, opts)?;
        let form = stream(doc, w.overlay)?;
        if trusted.is_empty() || decode_stream(form, STREAM_BYTES, budget).ok()? != trusted {
            return None;
        }
        let trusted = std::str::from_utf8(trusted).ok()?;
        let res = Resources::merge(
            doc,
            w,
            raw,
            trusted.lines().any(|line| line.ends_with(" Tf")),
        )?;
        let mut tail = format!("\nn\nQ\nq\n{}\n", w.transform);
        for line in trusted.lines() {
            if line.starts_with('/') {
                let (name, op) = line.split_once(' ')?;
                if !matches!(op, "gs" | "Do") && !op.ends_with(" Tf") {
                    return None;
                }
                tail.push_str(res.names.get(name)?);
                tail.push(' ');
                tail.push_str(op);
            } else {
                tail.push_str(line);
            }
            tail.push('\n');
        }
        tail.push_str("Q\n");
        // Keep the exact source bytes in a separate stream, including comments
        // or a missing final newline. The regular save gate checks this digest.
        // Resolve everything that can fail before mutating the graph. A page
        // we cannot localise must leave no half-inserted streams behind.
        let mut dict = raw.get(key(w.page))?.get("value")?.as_object()?.clone();
        let mut refs = Vec::new();
        let mut contents = Vec::new();
        for decoded in [b"q\n".to_vec(), source, tail.into_bytes()] {
            let object_id = doc.add_object(Stream::new(Dictionary::new(), decoded.clone()));
            refs.push(format!("{} 0 R", object_id.0));
            contents.push(Object::Reference(object_id));
            self.streams.push(PartUpdate { object_id, decoded });
        }
        let page = doc.get_object_mut(w.page).ok()?.as_dict_mut().ok()?;
        page.set("Contents", Object::Array(contents));
        page.set("Resources", res.dict);
        dict.insert("/Contents".into(), json!(refs));
        dict.insert("/Resources".into(), Value::Object(res.raw));
        self.pages.insert(key(w.page), json!({"value":dict}));
        Some(())
    }
}

/// Each selected page maps to its own slot in the newly written overlay.
/// The full graph and staged-file gates cover all other pages too, including
/// shared resources.
pub(crate) struct Preserved {
    pub path: PathBuf,
    pub pages: Vec<u32>,
}

pub(crate) fn preserve(
    input: &Path,
    overlay: &Path,
    targets: &[(usize, [f64; 4])],
    work: &Path,
    engines: &Engines,
    opts: &RunOpts<'_>,
) -> Option<Preserved> {
    if targets.is_empty()
        || targets
            .windows(2)
            .any(|w| matches!(w, [a, b] if a.0 >= b.0))
    {
        return None;
    }
    let mut snap = read_snapshot(input).ok()?;
    snap.release_bytes();
    let mut own = read_snapshot(overlay).ok()?;
    own.release_bytes();
    if targets.last()?.0 >= snap.pages.len() {
        return None;
    }
    // Redaction, form filling, and flattening retain the original full-page
    // overlay pipeline. Localise only the pages requiring explicit ordering;
    // in particular, never rewrite a redacted page's verified contents.
    let selected_pages = if own.pages.len() == targets.len() {
        own.pages.clone()
    } else if own.pages.len() == snap.pages.len() {
        targets.iter().map(|(i, _)| own.pages.get(*i).copied()).collect::<Option<Vec<_>>>()?
    } else {
        return None;
    };
    let mut budget = DecodeBudget::new(TOTAL_BYTES);
    let mut patch = Patch::default();
    let mut pages = Vec::new();
    for (destinations, sources) in targets
        .chunks(DICTIONARY_BATCH)
        .zip(selected_pages.chunks(DICTIONARY_BATCH))
    {
        let mut selected = BTreeSet::new();
        let mut batch = Vec::new();
        for (&(index, visible), &own_page) in destinations.iter().zip(sources) {
            if super::gate::is_cancelled(opts) {
                return None;
            }
            let page = *snap.pages.get(index)?;
            let Ok(geom) = super::geometry::page_geometry(&snap.doc, page) else {
                continue;
            };
            if !near(geom.visible, visible)
                || super::poppler::render_dpi(&geom).is_none_or(|dpi| dpi < 72)
            {
                continue;
            }
            let Some(w) = Wrapper::read(&snap.doc, page, visible, &mut budget) else {
                continue;
            };
            if collect(&snap.doc, &w, &mut selected).is_some() {
                let [l, b, r, t] = geom.media;
                let pixels =
                    ((r - l).abs().ceil() as usize).saturating_mul((t - b).abs().ceil() as usize);
                batch.push((index, own_page, w, pixels));
            }
        }
        if batch.is_empty() {
            continue;
        }
        let data = dictionaries(input, &selected, engines, opts).ok()?;
        let qpdf = data.get("qpdf")?.as_array()?;
        let max_id = u32::try_from(qpdf.first()?.get("maxobjectid")?.as_u64()?).ok()?;
        let objects = qpdf.get(1)?;
        snap.doc.max_id = snap.doc.max_id.max(max_id);
        snap.doc.max_id.checked_add((3 * batch.len()) as u32)?;
        for (index, own_page, w, pixels) in batch {
            if super::gate::is_cancelled(opts) {
                return None;
            }
            let id = own
                .doc
                .get_dictionary(own_page)
                .ok()?
                .get(b"Contents")
                .ok()?
                .as_reference()
                .ok()?;
            let trusted = decode_stream(stream(&own.doc, id)?, STREAM_BYTES, &mut budget).ok()?;
            if patch
                .page(&mut snap.doc, &w, objects, &trusted, opts, &mut budget)
                .is_some()
            {
                pages.push((u32::try_from(index + 1).ok()?, pixels));
            }
        }
    }
    if pages.is_empty() {
        return None;
    }
    drop(own);
    let expected = graph_digest(&snap.doc, &HashMap::new(), opts.cancel).ok()?;
    let update = work.join("canvas-overlay.json");
    let result = work.join("canvas-overlay.pdf");
    write_update_with_resources(&patch.streams, snap.doc.max_id, patch.pages, &update).ok()?;
    drop(snap);
    drop(patch.streams);
    apply_update(engines, input, &update, &result, &[], opts).ok()?;
    let candidate = read_snapshot(&result).ok()?;
    graph_matches(
        &candidate.doc,
        &expected,
        &mut DecodeBudget::new(TOTAL_BYTES),
        opts.cancel,
    )
    .ok()?;
    drop(candidate);
    identical(engines, input, &result, &pages, work, opts)?;
    Some(Preserved {
        path: result,
        pages: pages.into_iter().map(|(page, _)| page).collect(),
    })
}
