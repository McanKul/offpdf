//! Embed the original TrueType program, not a rasterization or a platform
//! font reference. CIDs are independent of glyph IDs so aliases round-trip.
use super::{catalog, unavailable, AppError};
use crate::pdf_engine::text_edit::{
    decode::DecodeBudget,
    fonts::{FontCache, FontKey, FontModel},
    limits::PAGE_DECODE_BUDGET,
};
use lopdf::{dictionary, Document, Object, ObjectId, Stream};
use std::{io::Write, sync::Arc};
use ttf_parser::{name_id, Face};

pub struct Program {
    pub resource: String,
    pub model: Arc<FontModel>,
    pub bytes: Vec<u8>,
    data: Objects,
}

struct Objects {
    program: Stream,
    cmap: Stream,
    gids: Stream,
    widths: Vec<Object>,
    descriptor: lopdf::Dictionary,
    name: String,
}

fn stream(data: &[u8]) -> Result<Stream, AppError> {
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    z.write_all(data).map_err(|_| unavailable())?;
    Ok(Stream::new(
        dictionary! { "Filter" => "FlateDecode" },
        z.finish().map_err(|_| unavailable())?,
    ))
}

fn tables(face: &Face<'_>) -> Result<(Stream, Stream, Vec<Object>), AppError> {
    let mut mapping = Vec::new();
    let mut gids = vec![0u8; 2];
    let mut widths = Vec::new();
    // Horizontal, individually writable characters. Do not pretend to shape
    // complex scripts or ligatures for which this editor has no shaping pass.
    let codes = (0x20..=0x7e)
        .chain(0xa0..=0x024f)
        .chain(0x370..=0x52f)
        .chain(0x1e00..=0x1eff)
        .chain(0x2000..=0x22ff);
    for cp in codes {
        let Some(ch) = char::from_u32(cp) else {
            continue;
        };
        let Some(gid) = face.glyph_index(ch).filter(|id| id.0 != 0) else {
            continue;
        };
        let Some(width) = face.glyph_hor_advance(gid).filter(|w| *w > 0) else {
            continue;
        };
        gids.extend(gid.0.to_be_bytes());
        let w = (1000. * f64::from(width) / f64::from(face.units_per_em())).round() as i64;
        widths.push(Object::Integer(w));
        mapping.push(format!("<{:04X}> <{cp:04X}>\n", widths.len()));
    }
    let mut cmap = String::from("/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /OffPDFUnicode def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n");
    for group in mapping.chunks(100) {
        cmap.push_str(&format!("{} beginbfchar\n", group.len()));
        for pair in group {
            cmap.push_str(pair);
        }
        cmap.push_str("endbfchar\n");
    }
    cmap.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
    Ok((stream(cmap.as_bytes())?, stream(&gids)?, widths))
}

impl Objects {
    fn new(bytes: &[u8]) -> Result<Self, AppError> {
        let face = catalog::parse(bytes).ok_or_else(unavailable)?;
        let name = face
            .names()
            .into_iter()
            .filter(|n| n.name_id == name_id::POST_SCRIPT_NAME)
            .find_map(|n| n.to_string())
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 100
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
            })
            .ok_or_else(unavailable)?;
        let mut program = stream(bytes)?;
        program.dict.set("Length1", bytes.len() as i64);
        let (cmap, gids, widths) = tables(&face)?;
        let units = |n: i16| (1000. * f64::from(n) / f64::from(face.units_per_em())).round() as i64;
        let b = face.global_bounding_box();
        let bbox: Vec<Object> = [b.x_min, b.y_min, b.x_max, b.y_max]
            .into_iter()
            .map(|n| Object::Integer(units(n)))
            .collect();
        let flags = 32 | i64::from(face.is_monospaced()) | if face.is_italic() { 64 } else { 0 };
        let descriptor = dictionary! {
            "Type" => "FontDescriptor", "FontName" => name.as_str(), "Flags" => flags,
            "FontBBox" => Object::Array(bbox), "ItalicAngle" => face.italic_angle().round() as i64,
            "Ascent" => units(face.ascender()), "Descent" => units(face.descender()),
            "CapHeight" => units(face.capital_height().unwrap_or(face.ascender())), "StemV" => 80i64
        };
        Ok(Self {
            program,
            cmap,
            gids,
            widths,
            descriptor,
            name,
        })
    }

    fn attach(&self, doc: &mut Document) -> ObjectId {
        let program = doc.add_object(self.program.clone());
        let cmap = doc.add_object(self.cmap.clone());
        let gids = doc.add_object(self.gids.clone());
        let mut descriptor = self.descriptor.clone();
        descriptor.set("FontFile2", program);
        let descriptor = doc.add_object(descriptor);
        let descendant = doc.add_object(dictionary! {
            "Type" => "Font", "Subtype" => "CIDFontType2", "BaseFont" => self.name.as_str(),
            "FontDescriptor" => descriptor, "CIDToGIDMap" => gids,
            "CIDSystemInfo" => dictionary! {
                "Registry" => Object::string_literal("Adobe"), "Ordering" => Object::string_literal("Identity"), "Supplement" => 0i64
            },
            "W" => Object::Array(vec![1i64.into(), Object::Array(self.widths.clone())])
        });
        doc.add_object(dictionary! {
            "Type" => "Font", "Subtype" => "Type0", "BaseFont" => self.name.as_str(),
            "Encoding" => "Identity-H", "ToUnicode" => cmap,
            "DescendantFonts" => Object::Array(vec![descendant.into()])
        })
    }
}

impl std::fmt::Debug for Program {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Program")
            .field("resource", &self.resource)
            .finish_non_exhaustive()
    }
}

impl Program {
    pub fn load(key: &str, bytes: Vec<u8>) -> Result<Self, AppError> {
        let data = Objects::new(&bytes)?;
        let resource = format!(
            "OPF{}",
            key.strip_prefix(catalog::PREFIX).ok_or_else(unavailable)?
        );
        let mut doc = Document::new();
        let id = data.attach(&mut doc);
        let dict = doc.get_dictionary(id).map_err(|_| unavailable())?;
        let model = FontCache::new().get_or_load(
            &doc,
            FontKey::direct((0, 0), resource.as_bytes()),
            dict,
            &mut DecodeBudget::new(PAGE_DECODE_BUDGET),
        );
        if model.refusal.is_some() || model.class.is_none() || model.alphabet().is_empty() {
            return Err(unavailable());
        }
        Ok(Self {
            resource,
            model,
            bytes,
            data,
        })
    }

    pub fn attach(&self, doc: &mut Document) -> Result<ObjectId, AppError> {
        if doc.max_id > i32::MAX as u32 - 7 {
            return Err(unavailable());
        }
        Ok(self.data.attach(doc))
    }
}
