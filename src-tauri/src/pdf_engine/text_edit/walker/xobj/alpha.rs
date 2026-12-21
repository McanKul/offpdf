//! Validate independent image-mask pairs without decoding them into the page model.
use super::XObj;
use crate::pdf_engine::text_edit::{context::resolve, decode::inflate_exact};
use lopdf::{Document, Object, ObjectId, Stream};
use std::collections::HashMap;

const MAX_PAIRS: usize = 1024;
const MAX_FLATE_WORK: usize = 256 * 1024 * 1024;

/// Per walk, not per Do. Charge both input and expected output *before*
/// validation (including failed attempts). No decoded plane is retained.
#[derive(Default)]
pub(crate) struct AlphaPlanes {
    checked: HashMap<ObjectId, bool>,
    work: usize,
}

impl AlphaPlanes {
    pub(super) fn proven(&mut self, doc: &Document, x: &XObj<'_>) -> bool {
        if let Some(result) = self.checked.get(&x.id) {
            return *result;
        }
        if self.checked.len() >= MAX_PAIRS {
            return false;
        }
        let result = self.validate(doc, x.stream).is_some();
        self.checked.insert(x.id, result);
        result
    }

    /// Only the invocation moves. Its device-colour image and corresponding
    /// alpha (or explicit 1-bit stencil) must travel together, without any
    /// external files, colour-key arrays, transfer functions or nested masks.
    fn validate(&mut self, doc: &Document, image: &Stream) -> Option<()> {
        let d = &image.dict;
        let (key, stencil) = match (d.has(b"SMask"), d.has(b"Mask")) {
            (true, false) => (b"SMask".as_slice(), false),
            (false, true) => (b"Mask".as_slice(), true),
            _ => return None,
        };
        let Object::Reference(id) = d.get(key).ok()? else {
            return None;
        };
        let mask = doc.objects.get(id)?.as_stream().ok()?;
        let m = &mask.dict;
        let dimension = |key: &[u8]| {
            let n = d.get(key).ok()?.as_i64().ok()?;
            let max = i64::from(crate::pdf_engine::edit_image::MAX_IMAGE_EDGE);
            ((1..=max).contains(&n) && m.get(key).ok()?.as_i64().ok()? == n).then_some(n as usize)
        };
        let (w, h) = (dimension(b"Width")?, dimension(b"Height")?);
        let channels = match d.get(b"ColorSpace").ok()?.as_name().ok()? {
            b"DeviceRGB" => 3,
            b"DeviceGray" => 1,
            _ => return None,
        };
        if d.get(b"BitsPerComponent").ok()?.as_i64().ok()? != 8
            || !matches!(
                d.get(b"ImageMask").ok(),
                None | Some(Object::Boolean(false))
            )
            || m.has(b"SMask")
            || m.has(b"Mask")
        {
            return None;
        }
        let row = if stencil {
            if !matches!(m.get(b"ImageMask").ok(), Some(Object::Boolean(true)))
                || m.has(b"ColorSpace")
                || !matches!(
                    m.get(b"BitsPerComponent").ok(),
                    None | Some(Object::Integer(1))
                )
            {
                return None;
            }
            // Row padding is independent on every scanline.
            w.div_ceil(8)
        } else {
            if m.get(b"ColorSpace").ok()?.as_name().ok()? != b"DeviceGray"
                || m.get(b"BitsPerComponent").ok()?.as_i64().ok()? != 8
                || !matches!(
                    m.get(b"ImageMask").ok(),
                    None | Some(Object::Boolean(false))
                )
            {
                return None;
            }
            w
        };
        self.plane(doc, mask, row.checked_mul(h)?)?;
        self.plane(doc, image, w.checked_mul(h)?.checked_mul(channels)?)
    }

    fn plane(&mut self, doc: &Document, stream: &Stream, expected: usize) -> Option<()> {
        let d = &stream.dict;
        if d.len() > 13
            || !d.iter().all(|(k, _)| {
                matches!(
                    k.as_slice(),
                    b"Type"
                        | b"Subtype"
                        | b"Width"
                        | b"Height"
                        | b"ColorSpace"
                        | b"BitsPerComponent"
                        | b"Filter"
                        | b"Length"
                        | b"DL"
                        | b"Interpolate"
                        | b"ImageMask"
                        | b"Mask"
                        | b"SMask"
                )
            })
            || d.get(b"Subtype").ok()?.as_name().ok()? != b"Image"
            || (d.has(b"Type") && d.get(b"Type").ok()?.as_name().ok()? != b"XObject")
            || !matches!(d.get(b"Interpolate").ok(), None | Some(Object::Boolean(_)))
        {
            return None;
        }
        for (key, length) in [
            (b"Length".as_slice(), stream.content.len()),
            (b"DL", expected),
        ] {
            if let Ok(obj) = d.get(key) {
                let (_, value) = resolve(doc, obj)?;
                if usize::try_from(value.as_i64().ok()?).ok()? != length {
                    return None;
                }
            }
        }
        let Some(filter) = d.get(b"Filter").ok() else {
            return (stream.content.len() == expected).then_some(());
        };
        let filter = match filter {
            Object::Array(a) if a.len() == 1 => a.first()?,
            value => value,
        };
        if filter.as_name().ok()? != b"FlateDecode" {
            return None;
        }
        let total = self
            .work
            .checked_add(expected)?
            .checked_add(stream.content.len())?;
        if total > MAX_FLATE_WORK {
            return None;
        }
        self.work = total;
        inflate_exact(&stream.content, expected).then_some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf_engine::text_edit::testkit::pdf::zlib;
    use lopdf::dictionary;

    #[test]
    fn repeated_invocations_pay_once_and_budget_exhaustion_does_not_grant_a_proof() {
        let mut doc = Document::new();
        let dict = dictionary! {
            "Subtype" => "Image", "Width" => 2, "Height" => 1,
            "ColorSpace" => "DeviceGray", "BitsPerComponent" => 8, "Filter" => "FlateDecode"
        };
        let data = zlib(&[30, 200]);
        let plane_cost = data.len() + 2;
        let alpha = doc.add_object(Stream::new(dict.clone(), data.clone()));
        let mut image = Stream::new(dict, data);
        image.dict.set("SMask", Object::Reference(alpha));
        let x = XObj {
            id: (20, 0),
            stream: &image,
            shared_path: false,
            verified_plane: false,
        };
        let mut cache = AlphaPlanes::default();
        assert!(cache.proven(&doc, &x));
        assert!(cache.proven(&doc, &x));
        assert_eq!(cache.work, 2 * plane_cost);
        cache.work = MAX_FLATE_WORK - plane_cost;
        let other = XObj { id: (21, 0), ..x };
        assert!(!cache.proven(&doc, &other));
        assert_eq!(cache.work, MAX_FLATE_WORK);
        assert!(cache.proven(&doc, &x));
        assert!(!cache.proven(&doc, &other));
    }
}
