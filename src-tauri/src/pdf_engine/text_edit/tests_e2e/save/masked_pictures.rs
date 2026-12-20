//! Real external alpha planes must survive a per-occurrence move, not be
//! flattened against the old background or substituted with an opaque image.
use super::{image_streams, DocBuilder, E2e, PageSpec, HELVETICA};
use crate::pdf_engine::text_edit::{
    engines::RunOpts,
    poppler::{render_page, Raster},
    service,
};
use serde_json::json;
use std::path::Path;

#[derive(Clone, Copy)]
enum Plane {
    SoftRgb,
    SoftGrayFlate,
    BinaryFlate,
}

fn external_picture(plane: Plane) -> Vec<u8> {
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let base = "/Type /XObject /Subtype /Image /Width 2 /Height 2";
    let gray = format!("{base} /ColorSpace /DeviceGray /BitsPerComponent 8");
    let rgb = format!("{base} /ColorSpace /DeviceRGB /BitsPerComponent 8");
    let pixels = [255, 0, 0].repeat(4);
    let alpha = [96, 255, 96, 255];
    let img = match plane {
        Plane::SoftRgb => {
            let id = d.b.add_stream(&gray, &alpha);
            d.b.add_stream(&format!("{rgb} /SMask {id} 0 R"), &pixels)
        }
        Plane::SoftGrayFlate => {
            let id = d.b.add_flate(&gray, &alpha);
            d.b.add_flate(&format!("{gray} /SMask {id} 0 R"), &[0; 4])
        }
        Plane::BinaryFlate => {
            // First sample is transparent. Each two-pixel row has six pad bits.
            let id = d.b.add_flate(
                &format!("{base} /ImageMask true /BitsPerComponent 1"),
                &[0x80, 0x80],
            );
            d.b.add_flate(&format!("{rgb} /Mask {id} 0 R"), &pixels)
        }
    };
    d.page(
        PageSpec::new(
            b"q 0 1 0 rg 0 0 200 110 re f Q q 60 0 0 50 10 20 cm /Im Do Q \
          q 30 0 0 25 10 80 cm /Im Do Q BT /F1 14 Tf 20 140 Td (Anchor) Tj ET",
            &format!("/Font << /F1 {f} 0 R >> /XObject << /Im {img} 0 R >>"),
        )
        .media(Some("[0 0 200 180]")),
    );
    d.build()
}

fn pixels(t: &E2e, path: &Path) -> Raster {
    render_page(
        &t.engines,
        path,
        1,
        72,
        t.scratch.dir(),
        &RunOpts::default(),
    )
    .expect("Poppler render")
}

fn sample(r: &Raster, x: u32, y: u32) -> [u8; 3] {
    let i = ((r.h - 1 - y) * r.w + x) as usize * 3;
    [r.rgb[i], r.rgb[i + 1], r.rgb[i + 2]]
}

fn move_transparent_image(name: &str, plane: Plane) {
    let Some(t) = E2e::new(name) else { return };
    let bytes = external_picture(plane);
    let src = t.file("external.pdf", &bytes);
    let (fp, page) = t.page(&src, 0);
    assert_eq!(page.images.len(), 2);
    let first = page.images.iter().find(|i| i.rect.w > 50.).unwrap();
    assert!(first.movable && first.reason.is_none(), "{first:?}");
    let obj = json!({
        "kind":"sourceImage","pageIndex":0,"sourcePageIndex":0,"sourceFingerprint":fp,
        "locator":first.locator,"rect":{"x":110,"y":20,"w":60,"h":50},
        "move":{"x":100,"y":0}
    });
    let proof = service::preview_edits(
        &t.cache,
        &t.engines,
        &t.temp_root(),
        src.to_str().unwrap(),
        &fp,
        0,
        &[],
        &[serde_json::from_value(obj.clone()).unwrap()],
    )
    .expect("preview");
    assert!(
        proof.page_problem.is_none() && proof.verdicts.len() == 1 && proof.verdicts[0].ok,
        "{proof:?}"
    );
    let preview = t.preview_file(&proof, "preview.pdf");
    let out = t
        .save(&[(&src, "1-z")], vec![obj])
        .unwrap_or_else(|e| panic!("save: {e} {:?}", e.details));
    assert_eq!(std::fs::read(&src).unwrap(), bytes);
    for path in [&preview, &out.path] {
        t.assert_checks_clean(path);
        assert_eq!(image_streams(path), image_streams(&src));
        assert_eq!(t.words(path, 0), "Anchor");
    }
    let before = pixels(&t, &src);
    let checked = pixels(&t, &preview);
    let after = pixels(&t, &out.path);
    assert!(checked.rgb == after.rgb, "preview raster differs from save");
    let green = [0, 255, 0];
    let translucent = sample(&before, 23, 46);
    let opaque = sample(&before, 56, 46);
    match plane {
        Plane::BinaryFlate => assert_eq!(translucent, green),
        _ => assert!(
            translucent[1] > 100 && translucent[1] < 200,
            "{translucent:?}"
        ),
    }
    assert_eq!(
        opaque,
        if matches!(plane, Plane::SoftGrayFlate) {
            [0; 3]
        } else {
            [255, 0, 0]
        }
    );
    assert_eq!(sample(&after, 23, 46), green);
    assert_eq!(sample(&after, 56, 46), green);
    assert_eq!(sample(&after, 123, 46), translucent);
    assert_eq!(sample(&after, 156, 46), opaque);
    assert_eq!(sample(&after, 33, 91), opaque, "other Do changed");
    let (_, reopened) = t.page(&out.path, 0);
    assert_eq!(reopened.images.len(), 2);
    assert!(reopened.images.iter().all(|i| i.movable));
    assert!(reopened
        .images
        .iter()
        .any(|i| (i.rect.x - 110.).abs() < 0.01));
}

#[test]
fn external_soft_mask_moves_without_modifying_either_shared_plane() {
    move_transparent_image("external_mask", Plane::SoftRgb);
}

#[test]
fn external_flate_gray_alpha_remains_editable() {
    move_transparent_image("external_gray_mask", Plane::SoftGrayFlate);
}

#[test]
fn external_explicit_stencil_mask_keeps_padded_scanlines() {
    move_transparent_image("external_binary_mask", Plane::BinaryFlate);
}
