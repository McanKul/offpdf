use super::{write_visual_page, EditDocumentIn, Harness};
use crate::pdf_engine::edit_image;
use crate::pdf_engine::text_edit::{
    engines::{Engines, RunOpts},
    poppler::render_page,
};
use serde_json::{json, Value};

fn picture(fx: &Harness) -> Value {
    let file = fx.root.join("quadrants.png");
    image::RgbImage::from_fn(80, 80, |x, y| {
        image::Rgb(match (x < 40, y < 40) {
            (true, true) => [224, 24, 24],
            (false, true) => [16, 196, 16],
            (true, false) => [8, 24, 168],
            (false, false) => [232, 24, 216],
        })
    })
    .save(&file)
    .unwrap();
    let asset = edit_image::inspect_image(file.to_str().unwrap()).unwrap();
    json!({"kind":"image", "pageIndex":0, "rect":{"x":200,"y":300,"w":160,"h":120},
         "path":file, "sha256":asset.sha256, "keepAspect":true,
         "effects":{"turn":1,"flipX":true,"crop":{"x":0.25,"y":0.0,"w":0.75,"h":0.75}}})
}

fn document(objects: Vec<Value>) -> EditDocumentIn {
    serde_json::from_value(json!({"version":1,"objects":objects})).unwrap()
}

#[test]
fn placed_pixels_match_the_visible_crop_even_with_two_rotations() {
    // At 72 dpi the centre is an integer in the rendered, top-left frame.
    // Recompute independently of the overlay's coordinate conversion.
    for (rotate, cx, cy, w, h) in [
        (0, 280., 432., 160., 120.),
        (90, 360., 280., 120., 160.),
        (180, 332., 360., 160., 120.),
        (270, 432., 332., 120., 160.),
    ] {
        for angle in [0f64, 31.] {
            let Some(fx) = Harness::new("placed-pixels") else {
                return;
            };
            let engines = match Engines::for_export(&fx.qpdf, None) {
                Ok(e) => e,
                Err(e) if std::env::var_os("OFFPDF_REQUIRE_ENGINES").is_some() => panic!("{e}"),
                Err(_) => {
                    fx.cleanup();
                    return;
                }
            };
            write_visual_page(&fx.src, rotate, None, None);
            let mut photo = picture(&fx);
            photo["objectRotate"] = json!(angle);
            fx.export(&document(vec![photo])).unwrap();
            fx.assert_dest_checks();
            let parsed = lopdf::Document::load(&fx.dest).unwrap();
            let id = parsed.get_pages()[&1];
            assert_eq!(
                parsed.get_page_images(id).unwrap().len(),
                1,
                "placed photo should be in page resources at {rotate}/{angle}"
            );
            let result =
                render_page(&engines, &fx.dest, 1, 72, &fx.work, &RunOpts::default()).unwrap();
            let (sin, cos) = angle.to_radians().sin_cos();
            // A quarter turn then a horizontal flip is a transpose. A clipped
            // border must show original page blue, not the discarded pixels.
            for (u, v, expected) in [
                (0.15, 0.15, [224, 24, 24]),
                (0.85, 0.15, [8, 24, 168]),
                (0.15, 0.85, [16, 196, 16]),
                (0.85, 0.85, [232, 24, 216]),
                (-0.08, 0.5, [0, 0, 255]),
                (0.5, 1.08, [0, 0, 255]),
            ] {
                let (dx, dy) = ((u - 0.5) * w, (v - 0.5) * h);
                let x = (cx + dx * cos - dy * sin).round() as usize;
                let y = (cy + dy * cos + dx * sin).round() as usize;
                let offset = (y * result.w as usize + x) * 3;
                let pixel = &result.rgb[offset..offset + 3];
                assert_eq!(pixel, expected, "rotation={rotate}/{angle} at {x},{y}");
            }
            fx.cleanup();
        }
    }
}

#[test]
fn same_path_with_two_different_photo_choices_never_saves_the_wrong_pixels() {
    let Some(fx) = Harness::new("placed-stale") else {
        return;
    };
    write_visual_page(&fx.src, 0, None, None);
    let first = picture(&fx);
    let mut stale = first.clone();
    stale["sha256"] = json!("a".repeat(64));
    let err = fx.export(&document(vec![first, stale])).unwrap_err();
    assert_eq!(err.code, "IMAGE_CHANGED");
    assert!(!fx.dest.exists());
    fx.cleanup();
}

#[test]
fn malformed_placement_is_not_saved_or_silently_reset() {
    for props in [
        json!({"turn":4}),
        json!({"remove":true}),
        json!({"crop":{"x":0.1,"y":0,"w":1,"h":1}}),
    ] {
        let Some(fx) = Harness::new("placed-invalid") else {
            return;
        };
        write_visual_page(&fx.src, 0, None, None);
        let mut photo = picture(&fx);
        photo["effects"] = props;
        let err = fx.export(&document(vec![photo])).unwrap_err();
        assert_eq!(err.code, "IMAGE_PLACEMENT");
        assert!(!fx.dest.exists());
        fx.cleanup();
    }
}
