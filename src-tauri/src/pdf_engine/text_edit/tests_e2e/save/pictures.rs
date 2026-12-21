//! The production preview, extraction, save and verification paths must agree.
use super::{image_doc, image_streams, E2e};
use crate::pdf_engine::text_edit::{rewrite::ImageEditIn, service, snapshot::fingerprint_bytes};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

#[test]
fn replace_does_not_mutate_a_second_page_inheriting_the_same_resource() {
    use super::{DocBuilder, HELVETICA};
    let Some(t) = E2e::new("picture_shared_resources") else {
        return;
    };
    let mut d = DocBuilder::new();
    let font = d.add(HELVETICA);
    let pixel = d.b.add_stream("/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8", &[32, 128, 216]);
    let images = d.add(format!("<< /Im0 {pixel} 0 R >>"));
    let resources = d.add(format!(
        "<< /Font << /F1 {font} 0 R >> /XObject {images} 0 R >>"
    ));
    d.pages_extra = format!("/Resources {resources} 0 R");
    for label in ["First", "Second"] {
        let content = d.b.add_stream(
            "",
            format!("q 40 0 0 40 72 400 cm /Im0 Do Q BT /F1 12 Tf 72 700 Td ({label}) Tj ET")
                .as_bytes(),
        );
        let page = d.add(format!(
            "<< /Type /Page /Parent {} 0 R /MediaBox [0 0 612 792] /Contents {content} 0 R >>",
            d.pages
        ));
        d.kids.push(page);
    }
    let src = t.file("inherited.pdf", &d.build());
    let (_, asset) = png(&t);
    let edit = one(&t, &src, 0, json!({"replacement":asset}));
    let [_, saved] = check_both(&t, &src, vec![edit]);
    let (_, second) = t.page(&saved, 1);
    assert_eq!(second.images.len(), 1);
    assert_eq!(t.words(&saved, 1), "Second");
    assert!(image_streams(&saved).contains(&vec![32, 128, 216]));
    let doc = lopdf::Document::load(&saved).unwrap();
    // lopdf's get_page_images looks up direct resources only. Follow the page tree.
    use crate::pdf_engine::text_edit::context::{get, Res};
    let second = Res::of_page(&doc, doc.get_pages()[&2]).unwrap();
    let images = get(&doc, second.dict.unwrap(), b"XObject")
        .unwrap()
        .as_dict()
        .unwrap();
    let original = get(&doc, images, b"Im0").unwrap().as_stream().unwrap();
    let mut budget = super::DecodeBudget::new(1024);
    assert_eq!(
        super::decode_stream(original, 1024, &mut budget).unwrap(),
        vec![32, 128, 216]
    );
}

fn numbered_pages(count: usize, complex: Option<usize>) -> Vec<u8> {
    use super::{DocBuilder, PageSpec, HELVETICA};
    let mut d = DocBuilder::new();
    let font = d.add(HELVETICA);
    let px=d.b.add_stream("/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",&[12,60,142]);
    let res = format!("/Font << /F1 {font} 0 R >> /XObject << /Im0 {px} 0 R >>");
    for index in 0..count {
        let caption = format!("BT /F1 12 Tf 40 240 Td (Sheet {}) Tj ET", index + 1);
        let mut spec = PageSpec::parts(
            &[caption.as_bytes(), b"q 20 0 0 20 45 184 cm /Im0 Do Q"],
            &res,
        )
        .media(Some("[0 0 220 290]"));
        if complex == Some(index) {
            spec = spec.with("/Group << /Type /Group /S /Transparency /CS /DeviceRGB >>");
        }
        d.page(spec);
    }
    d.build()
}

fn place(asset: &Value, page: usize, x: u32) -> Value {
    json!({"kind":"image","pageIndex":page,"path":asset["path"],"sha256":asset["sha256"],
        "rect":{"x":x,"y":50,"w":64,"h":32}})
}

#[test]
fn placed_pictures_sparse_reordered_book_only_overlays_its_two_destination_pages() {
    let Some(t) = E2e::new("sparse_photo_book") else {
        return;
    };
    let src = t.file("book.pdf", &numbered_pages(80, None));
    let (_, asset) = png(&t);
    // Out-of-order edits, including two on the last page. The first source
    // page appears in the middle and is edited directly, not via an overlay.
    let rename = t.edit(&src, 40, 0, "Sheet 1", "Page 01");
    let saved = t
        .save(
            &[(&src, "41-80,1-40")],
            vec![
                place(&asset, 79, 66),
                rename,
                place(&asset, 1, 92),
                place(&asset, 79, 135),
            ],
        )
        .expect("save sparse book");
    t.assert_checks_clean(&saved.path);
    assert!(saved.warnings.is_empty(), "{:?}", saved.warnings);
    let book = lopdf::Document::load(&saved.path).unwrap();
    let pages = book.get_pages();
    assert_eq!(pages.len(), 80);
    for i in 0..80u32 {
        let id = pages[&(i + 1)];
        if !matches!(i, 1 | 79 | 40) {
            assert_eq!(
                book.get_page_contents(id).len(),
                2,
                "page {} must retain both original streams",
                i + 1
            );
        }
    }
    for (i, caption, locations) in [
        (0, "Sheet 41", vec![]),
        (1, "Sheet 42", vec![92.]),
        (39, "Sheet 80", vec![]),
        (40, "Page 01", vec![]),
        (41, "Sheet 2", vec![]),
        (78, "Sheet 39", vec![]),
        (79, "Sheet 40", vec![66., 135.]),
    ] {
        let (_, page) = t.page(&saved.path, i);
        assert!(
            page.runs.iter().any(|r| r.editable && r.text == caption),
            "{i}: {:?}",
            page.runs
        );
        assert_eq!(
            page.images.len(),
            1 + locations.len(),
            "wrong pictures on {i}"
        );
        assert!(
            page.images.iter().all(|p| p.movable),
            "{i}: {:?}",
            page.images
        );
        for (photo, x) in page.images.iter().skip(1).zip(locations) {
            assert!((photo.rect.x - x).abs() < 0.001);
        }
    }
    let edit = t.edit(&saved.path, 79, 79, "Sheet 40", "Page 40");
    let second = t
        .save(&[(&saved.path, "1-z")], vec![edit])
        .expect("edit page 80 after reopen");
    assert_eq!(t.words(&second.path, 79), "Page40");
    assert_eq!(t.page(&second.path, 79).1.images.len(), 3);
}

#[test]
fn placed_pictures_unsupported_group_is_local_to_one_page() {
    let Some(t) = E2e::new("complex_photo_page") else {
        return;
    };
    let src = t.file("group.pdf", &numbered_pages(4, Some(1)));
    let (_, asset) = png(&t);
    let saved = t
        .save(
            &[(&src, "1-z")],
            vec![
                place(&asset, 0, 40),
                place(&asset, 1, 50),
                place(&asset, 3, 60),
            ],
        )
        .unwrap();
    t.assert_checks_clean(&saved.path);
    for i in 0..4 {
        let (_, page) = t.page(&saved.path, i);
        assert_eq!(page.images.len(), if i == 2 { 1 } else { 2 });
        assert_eq!(t.words(&saved.path, i), format!("Sheet{}", i + 1));
        if i != 1 {
            assert!(
                page.images.iter().all(|p| p.movable),
                "page {i}: {:?}",
                page.images
            );
        }
    }
    assert!(
        saved
            .warnings
            .iter()
            .any(|s| s.contains("on page 2 after reopening")),
        "{:?}",
        saved.warnings
    );
}

#[test]
fn placed_pictures_reject_deleted_destination_instead_of_dropping_a_photo() {
    let Some(t) = E2e::new("invalid_photo_page") else {
        return;
    };
    let src = t.file("one.pdf", &numbered_pages(1, None));
    let (_, asset) = png(&t);
    let err = t
        .save(&[(&src, "1-z")], vec![place(&asset, 1, 50)])
        .err()
        .unwrap();
    assert_eq!(err.code, "INVALID_PAGES");
}

#[test]
fn placed_pictures_dense_book_survives_multiple_dictionary_batches() {
    let Some(t) = E2e::new("all_photo_pages") else {
        return;
    };
    let src = t.file("full.pdf", &numbered_pages(60, None));
    let (_, asset) = png(&t);
    let edits = (0..60)
        .rev()
        .map(|i| place(&asset, i, 20 + i as u32))
        .collect();
    let start = std::time::Instant::now();
    let saved = t.save(&[(&src, "1-z")], edits).expect("save sixty photos");
    eprintln!("60-page photo save: {:?}", start.elapsed());
    assert!(saved.warnings.is_empty(), "{:?}", saved.warnings);
    t.assert_checks_clean(&saved.path);
    let doc = lopdf::Document::load(&saved.path).unwrap();
    for (page, id) in doc.get_pages() {
        let images = doc.get_page_images(id).unwrap();
        assert_eq!(images.len(), 2, "page {page} must have two direct pictures");
    }
    for i in [0, 1, 31, 32, 47, 48, 49, 59] {
        let (_, page) = t.page(&saved.path, i);
        assert!(page.images.iter().all(|p| p.movable));
        assert_eq!(page.images.len(), 2);
        assert!((page.images[1].rect.x - (20. + f64::from(i))).abs() < 1e-4);
        assert!(page
            .runs
            .iter()
            .any(|r| r.editable && r.text == format!("Sheet {}", i + 1)));
    }
}

pub(super) fn png(t: &E2e) -> (PathBuf, Value) {
    let path = t.file("picture.png", &[]);
    image::RgbaImage::from_fn(20, 10, |x, y| {
        image::Rgba([x as u8, 90, 170, (25 * y) as u8])
    })
    .save(&path)
    .unwrap();
    let sha = fingerprint_bytes(&std::fs::read(&path).unwrap()).sha256_hex();
    (path.clone(), json!({"path":path, "sha256":sha}))
}

fn one(t: &E2e, src: &Path, index: usize, effects: Value) -> Value {
    let (fp, dto) = t.page(src, 0);
    let picture = &dto.images[index];
    json!({"kind":"sourceImage","id":format!("picture-{index}"),"pageIndex":0,"locked":true,
        "sourcePageIndex":0,"sourceFingerprint":fp, "locator":picture.locator,"rect":picture.rect,
        "effects":effects})
}

fn check_both(t: &E2e, src: &Path, objects: Vec<Value>) -> [PathBuf; 2] {
    let (fp, _) = t.page(src, 0);
    let edits: Vec<ImageEditIn> = objects
        .iter()
        .map(|o| serde_json::from_value(o.clone()).unwrap())
        .collect();
    let proof = service::preview_edits(
        &t.cache,
        &t.engines,
        &t.temp_root(),
        src.to_str().unwrap(),
        &fp,
        0,
        &[],
        &edits,
    )
    .expect("preview");
    assert!(
        proof.page_problem.is_none() && proof.verdicts.iter().all(|v| v.ok),
        "{proof:?}"
    );
    assert_eq!(proof.verdicts.len(), edits.len());
    for (v, e) in proof.verdicts.iter().zip(edits.iter()) {
        assert_eq!(
            v.new_rect.is_none(),
            e.effects.as_ref().is_some_and(|fx| fx.remove)
        );
    }
    let preview = t.preview_file(&proof, "checked.pdf");
    let saved = t
        .save(&[(src, "1-z")], objects)
        .unwrap_or_else(|e| panic!("{e:?}"));
    t.assert_checks_clean(&saved.path);
    for result in [&preview, &saved.path] {
        assert_eq!(t.words(result, 0), t.words(src, 0));
    }
    [preview, saved.path]
}

#[test]
fn placed_pictures_survive_later_caption_shape_ink_and_native_edits() {
    let Some(t) = E2e::new("layer_roundtrip") else {
        return;
    };
    let src = t.file("layer.pdf", &numbered_pages(3, None));
    let (_, asset) = png(&t);
    let first = t
        .save(&[(&src, "1-z")], vec![place(&asset, 0, 76)])
        .unwrap();
    let caption = json!({"kind":"text","pageIndex":0,"rect":{"x":28,"y":114,"w":150,"h":26},
        "content":"Canvas","fontSize":14});
    let shape = json!({"kind":"rect","pageIndex":1,"rect":{"x":26,"y":85,"w":56,"h":24},
        "fill":"#347CDE","opacity":0.65});
    let ink = json!({"kind":"ink","pageIndex":0,"points":[{"x":28,"y":38},{"x":71,"y":28}],
        "stroke":"#3370ce","strokeWidth":1.5});
    let second = t
        .save(&[(&first.path, "1-z")], vec![caption, shape, ink])
        .unwrap();
    assert!(second.warnings.is_empty(), "{:?}", second.warnings);
    assert_eq!(image_streams(&first.path), image_streams(&second.path));
    let (_, p) = t.page(&second.path, 0);
    assert_eq!(p.images.len(), 2);
    assert!(p.images.iter().all(|im| im.movable));
    assert!(
        p.runs.iter().any(|r| r.editable && r.text == "Sheet 1"),
        "{:?}",
        p.runs
    );
    assert!(
        p.runs.iter().any(|r| r.editable && r.text == "Canvas"),
        "{:?}",
        p.runs
    );
    let (_, shaped) = t.page(&second.path, 1);
    assert!(shaped.images[0].movable);
    assert!(shaped
        .runs
        .iter()
        .any(|r| r.editable && r.text == "Sheet 2"));
    let mut moved = one(&t, &second.path, 1, json!({}));
    moved["move"] = json!({"x":12.0,"y":3.0});
    let renamed = t.edit(&second.path, 0, 0, "Canvas", "Can");
    let third = t
        .save(&[(&second.path, "1-z")], vec![moved, renamed])
        .expect("edit reopened layers");
    t.assert_checks_clean(&third.path);
    let (_, p) = t.page(&third.path, 0);
    assert!(p.runs.iter().any(|r| r.editable && r.text == "Can"));
    assert!((p.images[1].rect.x - 88.).abs() < 1e-4);
    assert_eq!(image_streams(&first.path), image_streams(&third.path));
}

#[test]
fn placed_pictures_and_original_content_survive_two_saves() {
    let Some(t) = E2e::new("place_and_reopen") else {
        return;
    };
    let src = t.file("shared.pdf", &image_doc());
    let (path, asset) = png(&t);
    let photo = json!({"id":"new","kind":"image","pageIndex":0,"path":path,"sha256":asset["sha256"],
        "rect":{"x":75,"y":222,"w":80,"h":40},
        "effects":{"turn":1,"flipX":true,"crop":{"x":0.25,"y":0.0,"w":0.5,"h":1.0}}});
    let first = t.save(&[(&src, "1-z")], vec![photo]).expect("place photo");
    t.assert_checks_clean(&first.path);
    let (_, page) = t.page(&first.path, 0);
    assert_eq!(page.images.len(), 3);
    assert!(page.images.iter().all(|im| im.movable), "{:?}", page.images);
    assert!(page
        .runs
        .iter()
        .any(|r| r.text == "Image page" && r.editable));
    let mut change = one(&t, &first.path, 2, json!({}));
    change["move"] = json!({"x":16.0,"y":8.0});
    let second = t
        .save(&[(&first.path, "1-z")], vec![change])
        .expect("move after reopening");
    t.assert_checks_clean(&second.path);
    let (_, after) = t.page(&second.path, 0);
    assert_eq!(after.images.len(), 3);
    assert!(after.images.iter().all(|im| im.movable));
    assert_eq!(after.images[0].rect.x, 72.);
    assert_eq!(after.images[1].rect.x, 300.);
    assert!((after.images[2].rect.x - 91.).abs() < 1e-4);
    assert!((after.images[2].rect.y - 230.).abs() < 1e-4);
    assert_eq!(image_streams(&second.path), image_streams(&first.path));
    let ratios = after.images[2].saved_crop.expect("reopened crop");
    assert!(
        (ratios[0] - 0.5).abs() < 1e-5 && (ratios[1] - 1.).abs() < 1e-5,
        "{ratios:?}"
    );
    let reveal = one(&t, &second.path, 2, json!({"revealOriginal":true}));
    for out in check_both(&t, &second.path, vec![reveal]) {
        let (_, page) = t.page(&out, 0);
        assert!(page.images[2].saved_crop.is_none() && page.images[2].movable);
        assert_eq!(image_streams(&out), image_streams(&first.path));
    }
    assert_eq!(t.words(&second.path, 0), t.words(&src, 0));
    assert!(after
        .runs
        .iter()
        .any(|r| r.text == "Image page" && r.editable));
}

#[test]
fn placed_pictures_tilted_frames_move_and_scale_without_skew_or_reencoding() {
    let Some(t) = E2e::new("tilted_after_save") else {
        return;
    };
    let src = t.file("page.pdf", &image_doc());
    let (path, asset) = png(&t);
    for effects in [
        json!({}),
        json!({"flipX":true,"turn":3,
        "crop":{"x":0.1,"y":0.2,"w":0.75,"h":0.5}}),
    ] {
        let photo = json!({"kind":"image","pageIndex":0,"path":path,"sha256":asset["sha256"],
            "rect":{"x":82,"y":222,"w":80,"h":40},"objectRotate":31,"effects":effects});
        let first = t.save(&[(&src, "1-z")], vec![photo]).unwrap();
        let (_, page) = t.page(&first.path, 0);
        let pic = &page.images[2];
        assert!(pic.movable && pic.tilted, "{pic:?}");
        assert_eq!(pic.saved_crop.is_some(), effects.get("crop").is_some());
        let mut shift = one(&t, &first.path, 2, json!({}));
        shift["move"] = json!({"x":31.0,"y":8.0});
        shift["size"] = json!({"w":pic.rect.w*1.25,"h":pic.rect.h*1.25});
        for out in check_both(&t, &first.path, vec![shift]) {
            let (_, edited) = t.page(&out, 0);
            let changed = &edited.images[2];
            assert!(changed.movable && changed.tilted);
            assert!((changed.rect.w - pic.rect.w * 1.25).abs() < 1e-4);
            assert!((changed.rect.h - pic.rect.h * 1.25).abs() < 1e-4);
            assert!((changed.rect.x - pic.rect.x - 31.).abs() < 1e-4);
            assert!((changed.rect.y - pic.rect.y - 8.).abs() < 1e-4);
            assert_eq!(image_streams(&out), image_streams(&first.path));
        }
    }
}

#[test]
fn placed_pictures_with_caption_keep_the_other_page_editable() {
    let Some(t) = E2e::new("place_caption") else {
        return;
    };
    let src = t.file("first.pdf", &image_doc());
    let other = t.file("second.pdf", &image_doc());
    let (path, asset) = png(&t);
    let photo = json!({"kind":"image","pageIndex":0,"path":path,"sha256":asset["sha256"],
        "rect":{"x":75,"y":222,"w":80,"h":40}});
    let caption = json!({"kind":"text","pageIndex":0,"rect":{"x":75,"y":175,"w":120,"h":40},
        "content":"Caption","fontSize":14});
    let saved = t
        .save(&[(&src, "1-z"), (&other, "1-z")], vec![photo, caption])
        .unwrap();
    t.assert_checks_clean(&saved.path);
    for (i, count) in [(0, 3), (1, 2)] {
        let (_, page) = t.page(&saved.path, i);
        assert_eq!(page.images.len(), count);
        assert!(page.images.iter().all(|im| im.movable), "{:?}", page.images);
        assert!(page
            .runs
            .iter()
            .any(|r| r.editable && r.text == "Image page"));
        assert_eq!(t.words(&saved.path, i).contains("Caption"), i == 0);
    }
}

#[test]
fn replaces_only_one_use_with_real_pixels_and_alpha() {
    let Some(t) = E2e::new("new_picture") else {
        return;
    };
    let src = t.file("shared.pdf", &image_doc());
    let (file, asset) = png(&t);
    let object = one(&t, &src, 0, json!({"replacement":asset}));
    for path in check_both(&t, &src, vec![object.clone()]) {
        let pixels = image_streams(&path);
        assert!(pixels.contains(&image_streams(&src)[0]));
        assert!(t.page(&path, 0).1.images.iter().all(|i| i.movable));
        assert_eq!(pixels.len(), 3);
        let rgba = image::open(&file).unwrap();
        assert!(pixels.contains(&rgba.to_rgb8().into_raw()));
        assert!(pixels.contains(&rgba.to_rgba8().pixels().map(|p| p.0[3]).collect()));
        let (_, page) = t.page(&path, 0);
        assert_eq!(page.images.len(), 2);
        assert!(page.images.iter().any(|i| i.rect.x == 300. && i.movable));
    }
    image::RgbImage::new(15, 5).save(&file).unwrap();
    assert!(t.save(&[(&src, "1-z")], vec![object]).is_err());
}

#[test]
fn removing_one_use_keeps_the_other_and_removing_both_drops_the_resource() {
    let Some(t) = E2e::new("remove_picture") else {
        return;
    };
    let src = t.file("shared.pdf", &image_doc());
    let remove = |i| one(&t, &src, i, json!({"remove":true}));
    for path in check_both(&t, &src, vec![remove(0)]) {
        let (_, page) = t.page(&path, 0);
        assert_eq!(page.images.len(), 1);
        assert_eq!(page.images[0].rect.x, 300.);
        assert_eq!(image_streams(&path), image_streams(&src));
    }
    for path in check_both(&t, &src, vec![remove(0), remove(1)]) {
        assert!(t.page(&path, 0).1.images.is_empty());
        assert!(image_streams(&path).is_empty());
    }
}

#[test]
fn crop_flip_and_turn_share_one_graphics_scope_and_do_not_reencode() {
    let Some(t) = E2e::new("transform_picture") else {
        return;
    };
    let src = t.file("shared.pdf", &image_doc());
    let edit = one(
        &t,
        &src,
        0,
        json!({"turn":1, "flipX":true,
        "crop":{"x":0.25,"y":0.0,"w":0.5,"h":1.0}}),
    );
    for path in check_both(&t, &src, vec![edit]) {
        assert_eq!(image_streams(&path), image_streams(&src));
        let (_, page) = t.page(&path, 0);
        assert_eq!(page.images.len(), 2);
        assert!(page.images.iter().any(|i| i.rect.x == 300. && i.movable));
        let first = &page.images[0];
        assert!(first.movable, "{first:?}");
        assert!((first.rect.w - 40.).abs() < 0.001 && (first.rect.h - 40.).abs() < 0.001);
        let mut move_again = one(&t, &path, 0, json!({}));
        move_again["move"] = json!({"x":16.0,"y":8.0});
        let second = t
            .save(&[(&path, "1-z")], vec![move_again])
            .expect("move reopened crop");
        let (_, reopened) = t.page(&second.path, 0);
        let moved = &reopened.images[0];
        assert!(
            moved.movable
                && (moved.rect.x - 88.).abs() < 0.001
                && (moved.rect.y - 408.).abs() < 0.001
        );
        assert!((moved.rect.w - 40.).abs() < 0.001 && (moved.rect.h - 40.).abs() < 0.001);
        assert_eq!(image_streams(&second.path), image_streams(&src));
    }
}
