//! Copy the pixels of a verified image invocation, never a rectangle of the page.
//! The PNG belongs to the editor session, not the source LRU: even after removing
//! the source, a pasted copy and its undo history must still be saveable.
use super::{
    cache::TextEditCache,
    context::{get, Lookup, Res, SnapshotContext},
    decode::{inflate_capped, inflate_exact},
    engines::{Engines, SourceCheck},
    export::page_refusal,
    geometry::contains,
    limits::STREAM_MAX_DECODED,
    preview::{cache_dir_for, write_once},
    reasons::{self, TextReason},
    rewrite::image_span,
    runs::PageModel,
    snapshot::fingerprint_bytes,
    state::ClipState,
    walker::PaintKind,
};
use crate::error::AppError;
use crate::pdf_engine::{
    edit_image::{inspect_image, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE},
    source_content::{classify_source_page, SourceKind},
};
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder, ImageFormat, ImageReader};
use lopdf::{Document, Object, Stream};
use std::{borrow::Cow, io::Cursor, path::Path};

fn unsupported() -> AppError {
    AppError::new(
        "IMAGE_COPY_UNSUPPORTED",
        "This picture can't be copied",
        "OffPDF couldn't isolate the original picture safely. Try inserting the image file instead.",
    )
}

/// A span alone is not an identity. Match the entire public locator, including
/// its ordinal, against this snapshot's classifier before following any object ID.
fn selected<'a>(ctx: &'a SnapshotContext, model: &PageModel, locator: &str) -> Option<&'a Stream> {
    let page = classify_source_page(ctx, model, None);
    let occurrence = page.occurrences.iter().find(|o| {
        o.kind == SourceKind::Image && o.locator == locator && o.page_index == model.page_index
    })?;
    if page.page_reason.is_some()
        || !matches!(
            occurrence.reason,
            None | Some(
                TextReason::SharedXobject | TextReason::TransformedImage | TextReason::MaskedImage
            )
        )
    {
        return None;
    }
    let span = image_span(&occurrence.locator)?;
    let paint = model
        .walk
        .paints
        .iter()
        .find(|p| p.span.as_ref() == Some(&span))?;
    let [a, b, c, d, _, _] = paint.state.ctm;
    let gs = &paint.state.gs;
    // Movement allows tiny clip round-off. A copy must not expose even a
    // partially clipped pixel row that wasn't visible on the original page.
    let bbox = paint.bbox?;
    if !contains(model.walk.geometry.visible, bbox, 0.)
        || !match &paint.state.clip {
            ClipState::None => true,
            ClipState::Rect(r) => contains(*r, bbox, 0.),
            ClipState::Complex => false,
        }
    {
        return None;
    }
    // Page /Rotate is applied by the editor. A separate transform, crop or
    // compositing operation on the invocation cannot be baked into raw pixels.
    if paint.depth != 0
        || !matches!(paint.kind, PaintKind::ImageXObject { .. })
        || paint.local_crop.is_some()
        || paint.unsupported_mask()
        || !paint.state.ctm.iter().all(|v| v.is_finite())
        || a <= 0.
        || d <= 0.
        || b != 0.
        || c != 0.
        || gs.ca != 1.
        || gs.blend.as_ref() != b"Normal"
        || gs.overprint != (false, false, 0)
        || !gs.other.is_empty()
    {
        return None;
    }
    let doc = ctx.doc();
    let res = Res::of_page(doc, model.walk.page_id).ok()?;
    for name in [b"DefaultRGB".as_slice(), b"DefaultGray"] {
        if !matches!(res.entry(doc, b"ColorSpace", name), Lookup::Missing) {
            return None;
        }
    }
    doc.objects.get(&paint.xobject?.id)?.as_stream().ok()
}

fn size(stream: &Stream) -> Option<(u32, u32)> {
    let dim = |key: &[u8]| {
        let n = u32::try_from(stream.dict.get(key).ok()?.as_i64().ok()?).ok()?;
        (1..=MAX_IMAGE_EDGE).contains(&n).then_some(n)
    };
    Some((dim(b"Width")?, dim(b"Height")?))
}

/// Only accept self-contained 8-bit device samples with default decode ranges.
/// The whitelist also rules out external data, colour keys, matte and predictors.
fn plane<'a>(
    doc: &Document,
    stream: &'a Stream,
    dims: (u32, u32),
    alpha: bool,
) -> Option<(Cow<'a, [u8]>, usize)> {
    let d = &stream.dict;
    if d.len() > 13
        || !d.iter().all(|(k, _)| {
            matches!(
                k.as_slice(),
                b"Type"
                    | b"Subtype"
                    | b"Width"
                    | b"Height"
                    | b"BitsPerComponent"
                    | b"ColorSpace"
                    | b"Length"
                    | b"DL"
                    | b"Filter"
                    | b"Interpolate"
                    | b"ImageMask"
                    | b"SMask"
                    | b"Name"
            )
        })
        || d.get(b"Subtype").ok()?.as_name().ok()? != b"Image"
        || (d.has(b"Type") && d.get(b"Type").ok()?.as_name().ok()? != b"XObject")
        || d.get(b"BitsPerComponent").ok()?.as_i64().ok()? != 8
        || !matches!(
            d.get(b"ImageMask").ok(),
            None | Some(Object::Boolean(false))
        )
        || !matches!(d.get(b"Interpolate").ok(), None | Some(Object::Boolean(_)))
        || (alpha && d.has(b"SMask"))
        || size(stream)? != dims
    {
        return None;
    }
    let channels = match d.get(b"ColorSpace").ok()?.as_name().ok()? {
        b"DeviceGray" => 1,
        b"DeviceRGB" if !alpha => 3,
        _ => return None,
    };
    let (w, h) = dims;
    let expected = (w as usize)
        .checked_mul(h as usize)?
        .checked_mul(channels)?;
    if expected > STREAM_MAX_DECODED {
        return None;
    }
    let bytes = stream.content.as_slice();
    for (key, len) in [(b"Length".as_slice(), bytes.len()), (b"DL", expected)] {
        if d.has(key) && usize::try_from(get(doc, d, key)?.as_i64().ok()?).ok()? != len {
            return None;
        }
    }
    let Some(filter) = d.get(b"Filter").ok() else {
        return (bytes.len() == expected).then_some((Cow::Borrowed(bytes), channels));
    };
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return None;
    }
    let filter = match filter {
        Object::Array(a) if a.len() == 1 => a.first()?,
        other => other,
    };
    let decoded = match filter.as_name().ok()? {
        b"FlateDecode" if inflate_exact(bytes, expected) => inflate_capped(bytes, expected).ok()?,
        b"DCTDecode" if !alpha => {
            let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Jpeg);
            let mut limits = image::Limits::default();
            limits.max_image_width = Some(w);
            limits.max_image_height = Some(h);
            limits.max_alloc = Some(96 << 20);
            reader.limits(limits);
            let img = reader.decode().ok()?;
            if (img.width(), img.height()) != dims
                || img.color().channel_count() as usize != channels
            {
                return None;
            }
            img.into_bytes()
        }
        _ => return None,
    };
    (decoded.len() == expected).then_some((Cow::Owned(decoded), channels))
}

fn png(doc: &Document, image: &Stream) -> Option<Vec<u8>> {
    let dims = size(image)?;
    let (samples, channels) = plane(doc, image, dims, false)?;
    let (pixels, color) = if let Ok(mask) = image.dict.get(b"SMask") {
        let mask = doc
            .objects
            .get(&mask.as_reference().ok()?)?
            .as_stream()
            .ok()?;
        let (alpha, _) = plane(doc, mask, dims, true)?;
        let mut pixels = Vec::new();
        pixels
            .try_reserve_exact(samples.len().checked_add(alpha.len())?)
            .ok()?;
        for (pixel, opacity) in samples.chunks_exact(channels).zip(alpha.iter()) {
            pixels.extend_from_slice(pixel);
            pixels.push(*opacity);
        }
        let color = if channels == 3 {
            ExtendedColorType::Rgba8
        } else {
            ExtendedColorType::La8
        };
        (Cow::Owned(pixels), color)
    } else {
        let color = if channels == 3 {
            ExtendedColorType::Rgb8
        } else {
            ExtendedColorType::L8
        };
        (samples, color)
    };
    let mut output = Vec::new();
    PngEncoder::new(&mut output)
        .write_image(&pixels, dims.0, dims.1, color)
        .ok()?;
    (output.len() as u64 <= MAX_IMAGE_BYTES).then_some(output)
}

pub(crate) fn copy_pdf_picture(
    cache: &TextEditCache,
    engines: &Engines,
    temp_root: &Path,
    input_path: &str,
    fingerprint: &str,
    page_index: u32,
    locator: &str,
) -> Result<String, AppError> {
    let src = cache.get(Path::new(input_path), temp_root, fingerprint, engines)?;
    let model = cache.page(&src, page_index)?;
    if let Some(e) = page_refusal(&model, page_index.saturating_add(1)) {
        return Err(e);
    }
    let _lease = cache.lease(&src.dir);
    if let SourceCheck::Problems(lines) = cache.source_check(&src, engines)?.wait(None)? {
        return Err(reasons::pdf_needs_repair(&lines));
    }
    let image = selected(&src.ctx, &model, locator).ok_or_else(unsupported)?;
    let bytes = png(src.ctx.doc(), image).ok_or_else(unsupported)?;
    // The regular textedit startup cleanup covers this folder. Never derive a
    // filename from the caller's locator, display name or any PDF dictionary.
    let dir = cache_dir_for(temp_root, "copied-pictures");
    std::fs::create_dir_all(&dir)
        .map_err(|e| AppError::io("Could not prepare the picture copy.", e))?;
    let digest = fingerprint_bytes(&bytes).sha256_hex();
    let path = dir.join(format!("{digest}.png"));
    write_once(&path, &bytes)?;
    let name = path.to_str().ok_or_else(unsupported)?;
    if !path.symlink_metadata().is_ok_and(|meta| meta.is_file())
        || inspect_image(name)?.sha256 != digest
    {
        return Err(unsupported());
    }
    Ok(name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf_engine::{
        edit_image::load_image_rgb,
        text_edit::{
            testkit::{
                pdf::zlib,
                producers::{DocBuilder, PageSpec},
            },
            tests_e2e::{save::image_doc, E2e},
        },
    };
    use lopdf::dictionary;

    fn copy(t: &E2e, path: &Path, fingerprint: &str, locator: &str) -> Result<String, AppError> {
        copy_pdf_picture(
            &t.cache,
            &t.engines,
            &t.temp_root(),
            &path.to_string_lossy(),
            fingerprint,
            0,
            locator,
        )
    }

    #[test]
    fn exact_occurrence_only_and_session_asset_survives_source_release() {
        let Some(t) = E2e::new("copy_picture_exact") else {
            return;
        };
        let input = image_doc();
        let path = t.file("shared.pdf", &input);
        let (fp, page) = t.page(&path, 0);
        let locator = &page.images[0].locator;
        let wrong = format!("{}:9876", locator.rsplit_once(':').unwrap().0);
        assert_eq!(
            copy(&t, &path, &fp, &wrong).unwrap_err().code,
            "IMAGE_COPY_UNSUPPORTED"
        );
        assert_eq!(
            copy(&t, &path, "wrong-file", locator).unwrap_err().code,
            "STALE"
        );
        assert!(copy(&t, &path, &fp, &page.runs[0].id).is_err());
        let file = copy(&t, &path, &fp, locator).unwrap();
        assert_eq!(copy(&t, &path, &fp, &page.images[1].locator).unwrap(), file);
        assert!(Path::new(&file).starts_with(t.temp_root().join("textedit/copied-pictures")));
        t.cache.release(&path);
        let image = load_image_rgb(&file).unwrap();
        assert_eq!((image.w, image.h), (2, 2));
        assert_eq!(
            image.rgb,
            [200, 16, 16, 16, 200, 16, 16, 16, 200, 200, 200, 16]
        );
        assert_eq!(image.alpha, None);
        assert_eq!(std::fs::read(&path).unwrap(), input);
    }

    #[test]
    fn rotated_page_keeps_native_device_rgb_and_soft_mask_without_adjacent_paint() {
        let Some(t) = E2e::new("copy_picture_alpha") else {
            return;
        };
        let mut d = DocBuilder::new();
        let common = "/Type /XObject /Subtype /Image /Width 2 /Height 1 /BitsPerComponent 8";
        let alpha = d.b.add_stream(
            &format!("{common} /ColorSpace /DeviceGray /Filter /FlateDecode"),
            &zlib(&[24, 255]),
        );
        let rgb = [199, 51, 27, 3, 93, 211];
        let img = d.b.add_stream(
            &format!("{common} /ColorSpace /DeviceRGB /Filter /FlateDecode /SMask {alpha} 0 R"),
            &zlib(&rgb),
        );
        d.page(
            PageSpec::new(
                b"q 40 0 0 20 100 100 cm /Photo Do Q 0 1 0 rg 90 90 80 80 re f",
                &format!("/XObject << /Photo {img} 0 R >>"),
            )
            .with("/Rotate 90"),
        );
        let path = t.file("alpha.pdf", &d.build());
        let (fp, page) = t.page(&path, 0);
        let file = copy(&t, &path, &fp, &page.images[0].locator).unwrap();
        let image = load_image_rgb(&file).unwrap();
        assert_eq!((image.w, image.h), (2, 1));
        assert_eq!(image.rgb, rgb);
        assert_eq!(image.alpha, Some(vec![24, 255]));
    }

    #[test]
    fn refuses_other_paints_of_the_same_resource_if_they_would_lose_appearance() {
        let Some(t) = E2e::new("copy_picture_effects") else {
            return;
        };
        let mut d = DocBuilder::new();
        let img = d.b.add_stream(
            "/Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceRGB",
            &[20, 100, 70],
        );
        d.page(PageSpec::new(
            b"q 40 0 0 40 72 400 cm /Photo Do Q
              q -40 0 0 40 172 400 cm /Photo Do Q
              q 40 0 10 40 272 400 cm /Photo Do Q
              q 72 400 20 20 re W n 40 0 0 40 72 400 cm /Photo Do Q
              q /Fade gs 40 0 0 40 172 200 cm /Photo Do Q",
            &format!("/XObject << /Photo {img} 0 R >> /ExtGState << /Fade << /ca 0.5 >> >>"),
        ));
        let path = t.file("different-looks.pdf", &d.build());
        let (fp, page) = t.page(&path, 0);
        assert_eq!(page.images.len(), 5);
        assert!(copy(&t, &path, &fp, &page.images[0].locator).is_ok());
        for occurrence in &page.images[1..] {
            assert_eq!(
                copy(&t, &path, &fp, &occurrence.locator).unwrap_err().code,
                "IMAGE_COPY_UNSUPPORTED"
            );
        }
    }

    fn rgb_stream(bytes: Vec<u8>) -> Stream {
        Stream::new(
            dictionary! {
                "Subtype" => "Image", "Width" => 2, "Height" => 1,
                "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8,
            },
            bytes,
        )
    }

    #[test]
    fn rejects_overlong_data_bad_dimensions_masks_and_non_default_decode() {
        let doc = Document::new();
        let good = rgb_stream(vec![3; 6]);
        assert!(png(&doc, &good).is_some());
        assert!(png(&doc, &rgb_stream(vec![0; 5])).is_none());
        for (key, value) in [
            ("Width", Object::Integer(MAX_IMAGE_EDGE as i64 + 1)),
            ("Height", Object::Integer(-1)),
            ("Mask", Object::Array(Vec::new())),
            ("SMask", Object::Reference((10, 0))),
            ("Decode", Object::Array(Vec::new())),
            ("ColorSpace", Object::Name(b"DeviceCMYK".to_vec())),
        ] {
            let mut stream = good.clone();
            stream.dict.set(key, value);
            assert!(png(&doc, &stream).is_none(), "{key}");
        }
        for data in [zlib(&[1; 1024]), [zlib(&[0; 6]), vec![1]].concat()] {
            let mut stream = rgb_stream(data);
            stream.dict.set("Filter", "FlateDecode");
            assert!(png(&doc, &stream).is_none());
        }
    }

    #[test]
    fn jpeg_is_decoded_only_at_the_declared_size() {
        let doc = Document::new();
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
            .encode(&[100; 6], 2, 1, ExtendedColorType::Rgb8)
            .unwrap();
        let mut stream = rgb_stream(jpeg);
        stream.dict.set("Filter", "DCTDecode");
        let encoded = png(&doc, &stream).unwrap();
        let image = image::load_from_memory(&encoded).unwrap();
        assert_eq!((image.width(), image.height()), (2, 1));
        stream.dict.set("Width", 1);
        assert!(png(&doc, &stream).is_none());
    }
}
