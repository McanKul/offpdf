//! The layer preview must show exactly what Save publishes, even for a
//! non-first source page with simultaneous native text, picture and path edits.
use super::{pixels, sample, DocBuilder, E2e, PageSpec, Raster, HELVETICA};
use crate::commands::layer_order::render;
use crate::error::AppError;
use crate::models::JobRegistry;
use crate::pdf_engine::edit_image::inspect_image;
use crate::pdf_engine::text_edit::tests_e2e::{font_path, preview::decode_b64};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

fn source(t: &E2e) -> PathBuf {
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let img = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[0, 0, 255],
    );
    d.page(PageSpec::new(
        b"BT /F1 15 Tf 20 60 Td (Not requested) Tj ET",
        &format!("/Font << /F1 {f} 0 R >>"),
    ));
    d.page(PageSpec::new(
        b"q 1 0 0 rg 20 20 90 70 re f Q q 60 0 0 50 70 40 cm /Im Do Q BT /F1 14 Tf 20 140 Td (Anchor) Tj ET",
        &format!("/Font << /F1 {f} 0 R >> /XObject << /Im {img} 0 R >>"),
    ).media(Some("[0 0 240 180]")));
    t.file("layers.pdf", &d.build())
}

fn order(fp: &str, slot: u32) -> Value {
    json!({"kind":"layerOrder", "pageIndex":0, "sourcePageIndex":1,
        "sourceFingerprint":fp,"slots":[slot]})
}

fn rect() -> Value {
    json!({"kind":"rect","pageIndex":0,"rect":{"x":40,"y":40,"w":60,"h":40},
           "fill":"#ff00ff","strokeWidth":0})
}

fn preview(t: &E2e, src: &Path, fp: &str, objects: &[Value]) -> Result<String, AppError> {
    let root = t.scratch.path("preview-temp");
    let job = JobRegistry::default().register("test-layer-preview");
    let doc = serde_json::from_value(json!({"version":1,"objects":objects})).unwrap();
    let proof = render(
        &t.engines,
        None,
        &font_path(),
        &root,
        &job,
        src,
        1,
        fp,
        &doc,
    );
    let workspace = root.join("textedit");
    assert!(!workspace.exists() || std::fs::read_dir(workspace).unwrap().next().is_none());
    proof
}

fn compare(t: &E2e, src: &Path, fp: &str, objects: Vec<Value>, words: &str) -> Raster {
    let b64 =
        preview(t, src, fp, &objects).unwrap_or_else(|e| panic!("preview: {e} {:?}", e.details));
    let proof = t.file(&format!("proof-{}.pdf", t.next()), &decode_b64(&b64));
    let saved = t
        .save(&[(src, "2")], objects)
        .unwrap_or_else(|e| panic!("save: {e} {:?}", e.details));
    for path in [&proof, &saved.path] {
        t.assert_checks_clean(path);
        assert_eq!(t.open(path).page_count, 1);
        assert_eq!(t.words(path, 0), words);
    }
    let a = pixels(t, &proof);
    let b = pixels(t, &saved.path);
    assert_eq!((a.w, a.h), (240, 180));
    assert!(a.rgb == b.rgb, "preview and saved layers differ");
    a
}

#[test]
fn layer_order_back_between_and_front_match_save_with_native_edits() {
    let Some(t) = E2e::new("layer_order_mixed") else {
        return;
    };
    let src = source(&t);
    let original = std::fs::read(&src).unwrap();
    let (fp, page) = t.page(&src, 1);
    let shape = json!({"kind":"sourcePaint", "pageIndex":0, "sourcePageIndex":1,
        "sourceFingerprint":fp, "rect":{"x":20,"y":20,"w":90,"h":70},
        "artwork":[{"locator":page.artwork[0].locator,"fill":"#00ff00"}]});
    let photo = json!({"kind":"sourceImage","pageIndex":0,"sourcePageIndex":1,
        "sourceFingerprint":fp, "locator":page.images[0].locator,
        "rect":{"x":80,"y":40,"w":60,"h":50},"move":{"x":10,"y":0}});
    let text = t.edit(&src, 0, 1, "Anchor", "Caption");
    let green = [0, 255, 0];
    let blue = [0, 0, 255];
    let pink = [255, 0, 255];
    for (slot, on_shape, on_photo) in [(0, green, blue), (1, pink, blue), (2, pink, pink)] {
        let objects = vec![
            shape.clone(),
            rect(),
            photo.clone(),
            text.clone(),
            order(&fp, slot),
        ];
        let raster = compare(&t, &src, &fp, objects, "Caption");
        assert_eq!(sample(&raster, 50, 60), on_shape, "slot {slot}");
        assert_eq!(sample(&raster, 90, 60), on_photo, "slot {slot}");
        assert_eq!(sample(&raster, 134, 60), blue, "photo moved");
        assert_eq!(sample(&raster, 30, 30), green, "shape recoloured");
    }
    assert_eq!(std::fs::read(src).unwrap(), original);
}

#[test]
fn layer_order_uses_the_verified_native_order_after_exchanging_ranks() {
    let Some(t) = E2e::new("layer_order_ranks") else {
        return;
    };
    let src = source(&t);
    let (fp, page) = t.page(&src, 1);
    let paint = json!({"kind":"sourcePaint", "pageIndex":0, "sourcePageIndex":1,
    "sourceFingerprint":fp, "rect":{"x":20,"y":20,"w":110,"h":70},
    "artwork":[
        {"locator":page.artwork[0].locator,"rank":1,"fill":"#00ff00"},
        {"locator":page.artwork[1].locator,"rank":0}
    ]});
    let mut overlay = rect();
    overlay["rect"]["w"] = json!(100);
    let raster = compare(&t, &src, &fp, vec![paint, overlay, order(&fp, 1)], "Anchor");
    // The photo is now at the back, then the added rectangle, then the shape.
    assert_eq!(
        sample(&raster, 50, 60),
        [0, 255, 0],
        "left shape above overlay"
    );
    assert_eq!(sample(&raster, 90, 60), [0, 255, 0], "all three overlap");
    assert_eq!(
        sample(&raster, 120, 60),
        [255, 0, 255],
        "overlay above photo"
    );
    assert_eq!(sample(&raster, 120, 85), [0, 0, 255], "uncovered photo");
}

#[test]
fn layer_order_added_picture_below_or_above_a_native_caption() {
    let Some(t) = E2e::new("layer_order_picture") else {
        return;
    };
    let src = source(&t);
    let fp = t.open(&src).fingerprint;
    let path = t.scratch.path("yellow.png");
    image::RgbImage::from_pixel(12, 4, image::Rgb([255, 255, 0]))
        .save(&path)
        .unwrap();
    let hash = inspect_image(path.to_str().unwrap()).unwrap().sha256;
    let picture = json!({"kind":"image","pageIndex":0,"path":path,"sha256":hash,
        "rect":{"x":10,"y":120,"w":120,"h":40},"keepAspect":false});
    for (slot, visible) in [(2, true), (u32::MAX, false)] {
        let raster = compare(
            &t,
            &src,
            &fp,
            vec![picture.clone(), order(&fp, slot)],
            "Anchor",
        );
        let has_ink = (130..155).any(|y| (15..105).any(|x| sample(&raster, x, y)[0] < 100));
        assert_eq!(has_ink, visible, "slot {slot}");
        assert_eq!(sample(&raster, 120, 125), [255, 255, 0]);
    }
}

#[test]
fn layer_order_refuses_stale_sources_and_cleans_failed_exports() {
    let Some(t) = E2e::new("layer_order_stale") else {
        return;
    };
    let src = source(&t);
    let fp = t.open(&src).fingerprint;
    let stale = "0".repeat(64) + "-1";
    let bad = [rect(), order(&stale, 1)];
    assert_eq!(preview(&t, &src, &stale, &bad).unwrap_err().code, "STALE");
    let bad = [rect(), order(&fp, 500)];
    assert!(preview(&t, &src, &fp, &bad).is_err());
    assert!(t.save(&[(&src, "2")], bad.to_vec()).is_err());
    let mut edit = t.edit(&src, 0, 1, "Anchor", "Changed");
    edit["sourcePageIndex"] = json!(0);
    assert!(preview(&t, &src, &fp, &[rect(), order(&fp, 0), edit]).is_err());
}
