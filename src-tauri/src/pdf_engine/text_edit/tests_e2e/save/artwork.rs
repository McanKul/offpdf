//! Real source rewrites, verified independently of the canvas hit boxes.
use super::{image_streams, page_parts, DocBuilder, E2e, PageSpec, HELVETICA};
use crate::pdf_engine::text_edit::{
    engines::RunOpts,
    poppler::{render_page, Raster},
    service,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

mod images;
mod layer_order;
mod nodes;
mod text_turns;

fn object(fp: &str, edits: Value) -> Value {
    json!({
        "kind": "sourcePaint", "pageIndex": 0, "sourcePageIndex": 0, "sourceFingerprint": fp,
        "rect": {"x":0, "y":0, "w":200, "h":180}, "artwork": edits
    })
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

fn both(t: &E2e, src: &Path, fp: &str, changes: Value) -> PathBuf {
    let proof = service::preview_source_edits(
        &t.cache,
        &t.engines,
        &t.temp_root(),
        src.to_str().unwrap(),
        fp,
        0,
        &[],
        &[],
        &serde_json::from_value::<Vec<_>>(changes.clone()).unwrap(),
    )
    .expect("preview artwork");
    assert!(
        proof.page_problem.is_none() && proof.page_pdf.is_some(),
        "{proof:?}"
    );
    let check = t.preview_file(&proof, "preview.pdf");
    let saved = t
        .save(&[(src, "1-z")], vec![object(fp, changes)])
        .unwrap_or_else(|e| panic!("save: {e} {:?}", e.details));
    for path in [&check, &saved.path] {
        t.assert_checks_clean(path);
        assert_eq!(t.words(path, 0), "Anchor");
    }
    assert_eq!(page_parts(&check, 0), page_parts(&saved.path, 0));
    let a = pixels(t, &check);
    let b = pixels(t, &saved.path);
    assert_eq!((a.w, a.h), (b.w, b.h));
    assert!(a.rgb == b.rgb, "preview and output raster differ");
    saved.path
}

#[test]
fn native_artwork_recolors_resizes_and_crosses_a_photo_without_replacing_it() {
    let Some(t) = E2e::new("native_artwork_photo") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let img = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[0, 0, 255],
    );
    d.page(PageSpec::new(
        b"q 1 0 0 rg 20 20 90 70 re f Q q 60 0 0 50 70 40 cm /Im Do Q BT /F1 14 Tf 20 140 Td (Anchor) Tj ET",
        &format!("/Font << /F1 {f} 0 R >> /XObject << /Im {img} 0 R >>"),
    ).media(Some("[0 0 200 180]")));
    let original = d.build();
    let src = t.file("artwork.pdf", &original);
    let (fp, dto) = t.page(&src, 0);
    let [shape, photo, caption] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    assert_eq!(caption.kind, "text");
    assert_eq!(caption.stack, shape.stack);
    assert_eq!(
        (shape.kind.as_str(), photo.kind.as_str()),
        ("rectangle", "image")
    );
    let changes = json!([
        {"locator":shape.locator, "rank":1, "fill":"#00ff00", "rect":{"x":60,"y":30,"w":100,"h":55}},
        {"locator":photo.locator, "rank":0}
    ]);
    let out = both(&t, &src, &fp, changes);
    assert_eq!(std::fs::read(&src).unwrap(), original);
    assert_eq!(image_streams(&out), image_streams(&src));
    let (_, page) = t.page(&out, 0);
    let [back, front, caption] = page.artwork.as_slice() else {
        panic!("{:?}", page.artwork)
    };
    assert_eq!((caption.kind.as_str(), caption.rank), ("text", 2));
    assert_eq!(
        (back.kind.as_str(), front.kind.as_str()),
        ("image", "rectangle")
    );
    assert_eq!(front.fill.as_deref(), Some("#00ff00"));
    let r = front.rect;
    for (got, target) in [r.x, r.y, r.w, r.h].into_iter().zip([60., 30., 100., 55.]) {
        assert!((got - target).abs() < 0.01, "{r:?}");
    }

    // At 72 DPI the sample (85,58) lies inside both objects before and
    // after the resize. Color proves z-order, not merely a reordered list.
    let rgb = |path: &Path| {
        let raster = pixels(&t, path);
        let pos = ((raster.h - 1 - 58) * raster.w + 85) as usize * 3;
        raster.rgb[pos..pos + 3].to_vec()
    };
    assert_eq!(rgb(&src), [0, 0, 255]);
    assert_eq!(rgb(&out), [0, 255, 0]);
}

#[test]
fn native_artwork_vector_quarter_turns_preserve_anchors_and_match_preview() {
    let Some(t) = E2e::new("artwork_quarter_turns") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let img = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[0, 0, 255],
    );
    let photo = "q 20 0 0 20 160 30 cm /Im Do Q";
    let show = "BT /F1 14 Tf 20 140 Td (Anchor) Tj ET";
    let content = format!(
        "q 2 0 0 3 20 20 cm 1 0 0 rg 0 0 m 30 0 l 0 10 l h f Q \
         q 0 1 0 rg 20 70 m 60 70 l 20 100 l h f Q \
         70 80 m 100 80 l 70 110 l h f {photo} {show}"
    );
    d.page(
        PageSpec::new(
            content.as_bytes(),
            &format!("/Font << /F1 {f} 0 R >> /XObject << /Im {img} 0 R >>"),
        )
        .media(Some("[0 0 200 180]")),
    );
    let src = t.file("turns.pdf", &d.build());
    let (fp, dto) = t.page(&src, 0);
    let [red, green, black, image, text] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    for anchor in [image, text] {
        // A valid half turn alongside it ensures ignoring the illegal field
        // cannot pass this test by merely rejecting an empty edit batch.
        let bad = json!([
            {"locator":green.locator, "turn":2},
            {"locator":anchor.locator, "turn":1}
        ]);
        assert!(t.save(&[(&src, "1-z")], vec![object(&fp, bad)]).is_err());
    }
    let out = both(
        &t,
        &src,
        &fp,
        json!([
            {"locator":red.locator, "turn":1, "rect":{"x":105,"y":30,"w":45,"h":80}},
            {"locator":green.locator, "turn":2},
            {"locator":black.locator, "turn":3}
        ]),
    );
    let (_, reopened) = t.page(&out, 0);
    assert_eq!(reopened.artwork.len(), 5);
    let r = reopened.artwork[0].rect;
    for (got, expected) in [r.x, r.y, r.w, r.h].into_iter().zip([105., 30., 45., 80.]) {
        assert!((got - expected).abs() < 1e-6, "{r:?}");
    }
    assert_eq!(reopened.artwork[1].rect, green.rect);
    assert_eq!(reopened.artwork[2].rect, black.rect);
    let parts = page_parts(&out, 0);
    let stream = std::str::from_utf8(&parts[0]).unwrap();
    assert_eq!(stream.matches(photo).count(), 1);
    assert_eq!(stream.matches(show).count(), 1);
    assert_eq!(image_streams(&out), image_streams(&src));
    // The three right angles move from bottom left to top left, top right,
    // and bottom right. The latter two frames do not change at all.
    let raster = pixels(&t, &out);
    assert_eq!(sample(&raster, 110, 100), [255, 0, 0]);
    assert_eq!(sample(&raster, 55, 95), [0, 255, 0]);
    assert_eq!(sample(&raster, 95, 85), [0, 0, 0]);
    for (x, y) in [(25, 25), (142, 40), (24, 75), (75, 105)] {
        assert_eq!(sample(&raster, x, y), [255; 3]);
    }
}

#[test]
fn native_artwork_moves_behind_the_text_without_rewriting_the_show_or_accepting_bad_ranks() {
    let Some(t) = E2e::new("native_artwork_text") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let show = "BT /F1 14 Tf 20 140 Td (Anchor) Tj ET";
    d.page(
        PageSpec::new(
            format!("{show} q 1 0 0 RG 2 w 10 144 m 110 144 l S Q").as_bytes(),
            &format!("/Font << /F1 {f} 0 R >>"),
        )
        .media(Some("[0 0 200 180]")),
    );
    let src = t.file("text-anchor.pdf", &d.build());
    let (fp, page) = t.page(&src, 0);
    let [text, stroke] = page.artwork.as_slice() else {
        panic!("{:?}", page.artwork)
    };
    assert_eq!((text.kind.as_str(), stroke.kind.as_str()), ("text", "line"));
    let bad = json!([{"locator":stroke.locator,"rank":0}]);
    assert!(t.save(&[(&src, "1-z")], vec![object(&fp, bad)]).is_err());
    let edits = json!([
        {"locator":text.locator, "rank":1},
        {"locator":stroke.locator, "rank":0, "stroke":"#0000ff"}
    ]);
    let out = both(&t, &src, &fp, edits);
    let (_, reopened) = t.page(&out, 0);
    assert_eq!(reopened.artwork[0].kind, "line");
    assert_eq!(reopened.artwork[0].stroke.as_deref(), Some("#0000ff"));
    let parts = page_parts(&out, 0);
    let stream = std::str::from_utf8(&parts[0]).unwrap();
    assert_eq!(stream.matches(show).count(), 1);
    assert!(stream.find("110 144 l S").unwrap() < stream.find(show).unwrap());
}

/// Use exactly the same source locators for a live preview and a single Save.
/// A second pass over an intermediate PDF would hide offset/reordering bugs.
fn mixed(t: &E2e, src: &Path, fp: &str, artwork: Value, photo: Option<Value>) -> PathBuf {
    combined(t, src, fp, artwork, photo, Some(("Draft", "Final")))
}

fn combined(
    t: &E2e,
    src: &Path,
    fp: &str,
    artwork: Value,
    photo: Option<Value>,
    change: Option<(&str, &str)>,
) -> PathBuf {
    let caption = change.map(|(old, new)| t.edit(src, 0, 0, old, new));
    let texts: Vec<_> = caption
        .iter()
        .map(|o| serde_json::from_value(o.clone()).unwrap())
        .collect();
    let images: Vec<_> = photo
        .iter()
        .map(|o| serde_json::from_value(o.clone()).unwrap())
        .collect();
    let proof = service::preview_source_edits(
        &t.cache,
        &t.engines,
        &t.temp_root(),
        src.to_str().unwrap(),
        fp,
        0,
        &texts,
        &images,
        &serde_json::from_value::<Vec<_>>(artwork.clone()).unwrap(),
    )
    .unwrap_or_else(|e| panic!("mixed preview: {e} {:?}", e.details));
    assert!(
        proof.page_problem.is_none()
            && proof.page_pdf.is_some()
            && proof.verdicts.iter().all(|v| v.ok),
        "{proof:?}"
    );
    assert_eq!(proof.verdicts.len(), texts.len() + images.len());
    let preview = t.preview_file(&proof, &format!("mixed-{}.pdf", t.next()));
    // Exercise order-independent dispatch: the artwork arrives before its
    // anchor edit, while the text comes last even if its bytes come first.
    let mut objects = vec![object(fp, artwork)];
    objects.extend(photo);
    objects.extend(caption);
    let saved = t
        .save(&[(src, "1-z")], objects)
        .unwrap_or_else(|e| panic!("mixed save: {e} {:?}", e.details));
    for path in [&preview, &saved.path] {
        t.assert_checks_clean(path);
        let words = t.words(path, 0);
        if let Some((old, new)) = change {
            assert!(words.contains(new) && !words.contains(old), "{words}");
            let (_, run) = t.run(path, 0, new);
            assert!(run.editable, "saved caption is no longer editable: {run:?}");
        } else {
            assert_eq!(words, t.words(src, 0));
        }
    }
    assert_eq!(page_parts(&preview, 0), page_parts(&saved.path, 0));
    let a = pixels(t, &preview);
    let b = pixels(t, &saved.path);
    assert_eq!((a.w, a.h), (b.w, b.h));
    assert!(a.rgb == b.rgb, "mixed preview and saved pixels differ");
    saved.path
}

#[test]
fn native_artwork_text_and_moving_image_share_one_preview_and_save() {
    let Some(t) = E2e::new("mixed_artwork_photo") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let img = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[0, 0, 255],
    );
    d.page(PageSpec::new(
        b"q 1 0 0 rg 20 20 90 70 re f Q q 60 0 0 50 70 40 cm /Im Do Q BT /F1 14 Tf 20 140 Td (Draft) Tj ET",
        &format!("/Font << /F1 {f} 0 R >> /XObject << /Im {img} 0 R >>"),
    ).media(Some("[0 0 200 180]")));
    let original = d.build();
    let src = t.file("mixed.pdf", &original);
    let (fp, dto) = t.page(&src, 0);
    let [shape, anchor, _] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    assert_eq!(anchor.kind, "image");
    let art = json!([
        {"locator":shape.locator,"rank":1,"fill":"#00ff00","rect":{"x":60,"y":30,"w":100,"h":55}},
        {"locator":anchor.locator,"rank":0}
    ]);
    let photo = json!({
        "kind":"sourceImage","pageIndex":0,"sourcePageIndex":0,"sourceFingerprint":fp,
        "locator":dto.images[0].locator,"rect":{"x":90,"y":50,"w":60,"h":50},
        "move":{"x":20,"y":10}
    });
    let out = mixed(&t, &src, &fp, art, Some(photo));
    assert_eq!(std::fs::read(&src).unwrap(), original);
    assert_eq!(image_streams(&src), image_streams(&out));
    let (_, reopened) = t.page(&out, 0);
    let [image] = reopened.images.as_slice() else {
        panic!("{:?}", reopened.images)
    };
    assert!(image.movable);
    let r = image.rect;
    for (got, want) in [r.x, r.y, r.w, r.h].into_iter().zip([90., 50., 60., 50.]) {
        assert!((got - want).abs() < 0.01, "{r:?}");
    }
    let [back, front, _] = reopened.artwork.as_slice() else {
        panic!("{:?}", reopened.artwork)
    };
    assert_eq!(
        (back.kind.as_str(), front.kind.as_str()),
        ("image", "rectangle")
    );
    assert_eq!(front.fill.as_deref(), Some("#00ff00"));
    let r = front.rect;
    for (got, want) in [r.x, r.y, r.w, r.h].into_iter().zip([60., 30., 100., 55.]) {
        assert!((got - want).abs() < 0.01, "{r:?}");
    }
    // One point in the overlap, one in the moved image only, and one
    // vacated by the original rectangle. A white cover cannot pass all three.
    let samples = |path: &Path| {
        let raster = pixels(&t, path);
        [(95, 66), (139, 95), (30, 45)].map(|(x, y)| {
            let i = ((raster.h - 1 - y) * raster.w + x) as usize * 3;
            [raster.rgb[i], raster.rgb[i + 1], raster.rgb[i + 2]]
        })
    };
    assert_eq!(samples(&src), [[0, 0, 255], [255, 255, 255], [255, 0, 0]]);
    assert_eq!(samples(&out), [[0, 255, 0], [0, 0, 255], [255, 255, 255]]);
}

#[test]
fn native_artwork_crosses_untouched_text_while_another_caption_changes() {
    let Some(t) = E2e::new("mixed_artwork_text") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let show = "BT /F1 14 Tf 20 140 Td (Anchor) Tj ET";
    // The changed caption precedes the untouched anchor in the source
    // program. Its rewritten show changes the offsets of both later objects.
    let content =
        format!("BT /F1 14 Tf 20 90 Td (Draft) Tj ET {show} q 1 0 0 RG 2 w 10 144 m 110 144 l S Q");
    d.page(
        PageSpec::new(content.as_bytes(), &format!("/Font << /F1 {f} 0 R >>"))
            .media(Some("[0 0 200 180]")),
    );
    let original = d.build();
    let src = t.file("mixed-anchor.pdf", &original);
    let (fp, dto) = t.page(&src, 0);
    let [caption, anchor, line] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    assert_eq!((caption.kind.as_str(), caption.rank), ("text", 0));
    assert_eq!((anchor.kind.as_str(), line.kind.as_str()), ("text", "line"));
    let art = json!([
        {"locator":anchor.locator,"rank":2},
        {"locator":line.locator,"rank":1,"stroke":"#0000ff"}
    ]);
    let out = mixed(&t, &src, &fp, art, None);
    assert_eq!(std::fs::read(&src).unwrap(), original);
    assert!(t.words(&out, 0).contains("Anchor"));
    let (_, run) = t.run(&out, 0, "Anchor");
    assert!(run.editable);
    assert_eq!((run.origin.x, run.origin.y), (20., 140.));
    let parts = page_parts(&out, 0);
    let program = std::str::from_utf8(&parts[0]).unwrap();
    assert_eq!(program.matches(show).count(), 1);
    assert!(program.find("110 144 l S").unwrap() < program.find(show).unwrap());
}

#[test]
fn native_artwork_crosses_the_edited_caption_itself() {
    let Some(t) = E2e::new("mixed_artwork_edited_anchor") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    d.page(
        PageSpec::new(
            b"BT /F1 14 Tf 20 140 Td (Draft) Tj ET q 1 0 0 RG 2 w 10 144 m 110 144 l S Q",
            &format!("/Font << /F1 {f} 0 R >>"),
        )
        .media(Some("[0 0 200 180]")),
    );
    let src = t.file("title.pdf", &d.build());
    let (fp, dto) = t.page(&src, 0);
    let [anchor, line] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    let art = json!([
        {"locator":anchor.locator,"rank":1},
        {"locator":line.locator,"rank":0,"stroke":"#0000ff"}
    ]);
    let out = mixed(&t, &src, &fp, art, None);
    let parts = page_parts(&out, 0);
    let program = std::str::from_utf8(&parts[0]).unwrap();
    assert!(program.find("110 144 l S").unwrap() < program.find("BT").unwrap());
}

#[test]
fn native_artwork_and_caption_survive_replacing_a_photo_with_a_transparent_png() {
    let Some(t) = E2e::new("mixed_artwork_new_photo") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let img = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[254, 10, 17],
    );
    d.page(PageSpec::new(
        b"q 1 0 0 rg 20 20 90 70 re f Q q 60 0 0 50 70 40 cm /Im Do Q BT /F1 14 Tf 20 140 Td (Draft) Tj ET",
        &format!("/Font << /F1 {f} 0 R >> /XObject << /Im {img} 0 R >>"),
    ).media(Some("[0 0 200 180]")));
    let src = t.file("replace.pdf", &d.build());
    let (fp, dto) = t.page(&src, 0);
    let [shape, anchor, _] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    let (_, asset) = super::pictures::png(&t);
    let art = json!([
        {"locator":shape.locator,"rank":1,"fill":"#00ff00"},
        {"locator":anchor.locator,"rank":0}
    ]);
    let photo = json!({
        "kind":"sourceImage","pageIndex":0,"sourcePageIndex":0,"sourceFingerprint":fp,
        "locator":dto.images[0].locator,"rect":dto.images[0].rect,
        "effects":{"replacement":asset}
    });
    let out = mixed(&t, &src, &fp, art, Some(photo));
    assert!(!image_streams(&out).contains(&vec![254, 10, 17]));
    let raster = pixels(&t, &out);
    let at = |x: u32, y: u32| {
        let i = ((raster.h - 1 - y) * raster.w + x) as usize * 3;
        [raster.rgb[i], raster.rgb[i + 1], raster.rgb[i + 2]]
    };
    assert_eq!(at(90, 50), [0, 255, 0]);
    let [r, g, b] = at(120, 50);
    assert!(
        r < g && g < b && b < 255,
        "photo is missing or opaque white"
    );
}

// One shared image resource, painted twice on either side of a caption.
// Both photos overlap the lower rectangle and the upper stroke.
fn multi_anchor_page(caption: &str) -> Vec<u8> {
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let img = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[0, 0, 255],
    );
    let content = format!(
        "q 1 0 0 rg 25 25 130 40 re f Q \
         q 60 0 0 80 10 10 cm /Im Do Q \
         BT /F1 14 Tf 70 140 Td ({caption}) Tj ET \
         q 60 0 0 80 115 10 cm /Im Do Q \
         q 1 1 0 RG 6 w 5 81 m 195 81 l S Q"
    );
    d.page(
        PageSpec::new(
            content.as_bytes(),
            &format!("/Font << /F1 {f} 0 R >> /XObject << /Im {img} 0 R >>"),
        )
        .media(Some("[0 0 200 180]")),
    );
    d.build()
}

fn sample(raster: &Raster, x: u32, y: u32) -> [u8; 3] {
    let i = ((raster.h - 1 - y) * raster.w + x) as usize * 3;
    [raster.rgb[i], raster.rgb[i + 1], raster.rgb[i + 2]]
}

#[test]
fn native_artwork_crosses_three_anchors_while_only_the_second_photo_and_caption_change() {
    let Some(t) = E2e::new("artwork_three_anchors") else {
        return;
    };
    let original = multi_anchor_page("Draft");
    let src = t.file("spread.pdf", &original);
    let (fp, dto) = t.page(&src, 0);
    let [shape, left, caption, right, line] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    for (i, p) in dto.artwork.iter().enumerate() {
        assert_eq!(p.stack, shape.stack);
        assert_eq!(p.rank, i as u32);
    }
    assert_eq!(left.members.len(), 1);
    assert_eq!(right.members.len(), 1);
    assert_ne!(left.members, right.members);
    assert_eq!(caption.members, [dto.runs[0].id.clone()]);
    // Both vectors travel the full stack. No rank change is required on
    // the three anchors, but two of their original byte ranges will grow.
    let art = json!([
        {"locator":line.locator,"rank":0},
        {"locator":shape.locator,"rank":4,"fill":"#00ff00"}
    ]);
    let photo = json!({
        "kind":"sourceImage","pageIndex":0,"sourcePageIndex":0,"sourceFingerprint":fp,
        "locator":right.members[0],"rect":{"x":130,"y":10,"w":60,"h":80},
        "move":{"x":15,"y":0}
    });
    let out = mixed(&t, &src, &fp, art, Some(photo));
    assert_eq!(std::fs::read(&src).unwrap(), original);
    assert_eq!(image_streams(&out), vec![vec![0, 0, 255]]);
    let (_, page) = t.page(&out, 0);
    let [back, first, label, second, front] = page.artwork.as_slice() else {
        panic!("{:?}", page.artwork)
    };
    assert_eq!(
        page.artwork
            .iter()
            .map(|p| p.kind.as_str())
            .collect::<Vec<_>>(),
        ["line", "image", "text", "image", "rectangle"]
    );
    assert_eq!(back.stack, front.stack);
    assert_eq!(front.fill.as_deref(), Some("#00ff00"));
    assert_eq!(page.runs[0].text, "Final");
    assert_eq!(label.members, [page.runs[0].id.clone()]);
    assert_eq!(page.images.len(), 2);
    for (anchor, x) in [(first, 10.), (second, 130.)] {
        let occurrence = page
            .images
            .iter()
            .find(|i| i.locator == anchor.members[0])
            .unwrap();
        assert!(occurrence.movable);
        assert_eq!(occurrence.rect, anchor.rect);
        assert!((occurrence.rect.x - x).abs() < 0.01);
    }
    let before = pixels(&t, &src);
    let after = pixels(&t, &out);
    for x in [35, 140] {
        assert_eq!(sample(&before, x, 40), [0, 0, 255]);
        assert_eq!(sample(&after, x, 40), [0, 255, 0]);
        assert_eq!(sample(&before, x, 81), [255, 255, 0]);
        assert_eq!(sample(&after, x, 81), [0, 0, 255]);
    }
    assert_eq!(sample(&after, 95, 81), [255, 255, 0]);
    assert_eq!(sample(&after, 18, 15), [0, 0, 255]);
    assert_eq!(sample(&after, 120, 15), [255, 255, 255]);
    assert_eq!(sample(&after, 185, 15), [0, 0, 255]);
}

#[test]
fn native_artwork_can_fill_two_empty_gaps_without_touching_any_anchor() {
    let Some(t) = E2e::new("artwork_two_gaps") else {
        return;
    };
    let src = t.file("gaps.pdf", &multi_anchor_page("Anchor"));
    let (fp, dto) = t.page(&src, 0);
    let [shape, left, _, right, line] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    let art = json!([
        {"locator":left.locator,"rank":0}, {"locator":shape.locator,"rank":1},
        {"locator":line.locator,"rank":3}, {"locator":right.locator,"rank":4}
    ]);
    let out = both(&t, &src, &fp, art);
    let parts = page_parts(&out, 0);
    let program = std::str::from_utf8(&parts[0]).unwrap();
    let mut rest = program;
    for original in [
        "q 60 0 0 80 10 10 cm /Im Do Q",
        "q 1 0 0 rg 25 25 130 40 re f Q",
        "BT /F1 14 Tf 70 140 Td (Anchor) Tj ET",
        "q 1 1 0 RG 6 w 5 81 m 195 81 l S Q",
        "q 60 0 0 80 115 10 cm /Im Do Q",
    ] {
        assert_eq!(program.matches(original).count(), 1, "{program}");
        rest = rest
            .split_once(original)
            .unwrap_or_else(|| panic!("{program}"))
            .1;
    }
    let raster = pixels(&t, &out);
    assert_eq!(sample(&raster, 35, 40), [255, 0, 0]);
    assert_eq!(sample(&raster, 140, 40), [0, 0, 255]);
    assert_eq!(sample(&raster, 35, 81), [255, 255, 0]);
    assert_eq!(sample(&raster, 140, 81), [0, 0, 255]);
}

#[test]
fn native_artwork_rejects_unconfirmed_displacements_and_image_style_injection() {
    let Some(t) = E2e::new("artwork_bad_permutation") else {
        return;
    };
    let src = t.file("rejected.pdf", &multi_anchor_page("Anchor"));
    let (fp, dto) = t.page(&src, 0);
    let [shape, left, caption, right, _] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    for bad in [
        // An image can change rank, but must still use sourceImage for
        // geometry and effects. A valid permutation cannot bypass that.
        json!([
            {"locator":left.locator,"rank":3,"fill":"#0088ff"}, {"locator":right.locator,"rank":1}
        ]),
        json!([
            {"locator":left.locator,"rank":2,"rect":{"x":10,"y":15,"w":60,"h":80}},
            {"locator":caption.locator,"rank":1}
        ]),
        // The right photo still occupies rank 3: no inferred displacement.
        json!([
            {"locator":shape.locator,"rank":3}, {"locator":left.locator,"rank":0},
            {"locator":caption.locator,"rank":1}
        ]),
    ] {
        refused(&t, &src, &fp, bad);
    }
}

fn refused(t: &E2e, src: &Path, fp: &str, bad: Value) {
    let err = service::preview_source_edits(
        &t.cache,
        &t.engines,
        &t.temp_root(),
        src.to_str().unwrap(),
        fp,
        0,
        &[],
        &[],
        &serde_json::from_value::<Vec<_>>(bad.clone()).unwrap(),
    )
    .expect_err("invalid layer request must not yield a preview");
    assert_eq!(err.code, "BAD_EDIT", "{err}");
    let err = t
        .save(&[(src, "1-z")], vec![object(fp, bad)])
        .err()
        .expect("invalid layer request must not write a PDF");
    assert_eq!(err.code, "BAD_EDIT", "{err}");
}
