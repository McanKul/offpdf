//! E2E-07…09, 17, 18, 22: multi-page and multi-file saves, split content, no-op changes, the
//! old text gone from the file, and a Word-style hybrid-xref tagged source.

use super::{page_parts, E2e};
use crate::pdf_engine::text_edit::decode::{decode_stream, DecodeBudget};
use crate::pdf_engine::text_edit::testkit::pdf::XrefStyle;
use crate::pdf_engine::text_edit::testkit::producers::{
    self as fx, tagged_bookmarked, DocBuilder, PageSpec, HELVETICA,
};
use lopdf::{Document, Object};
use serde_json::json;
use std::path::Path;

mod artwork;
mod masked_pictures;
mod pictures;

#[test]
fn canvas_device_font_embeds_turkish_text_only_on_the_edited_page() {
    use crate::pdf_engine::text_edit::device_fonts;
    let Some(t) = E2e::new("canvas_device") else { return };
    let mut d = DocBuilder::new();
    let helvetica = d.add(HELVETICA);
    let shared = d.add(format!("<< /F1 {helvetica} 0 R >>"));
    for label in ["A quiet trail.", "Second page"] {
        d.page(PageSpec::new(
            format!("BT /F1 12 Tf 72 682 Td ({label}) Tj ET").as_bytes(),
            &format!("/Font {shared} 0 R"),
        ));
    }
    let original = d.build();
    let src = t.file("select-font.pdf", &original);
    let key = device_fonts::builtin_key();
    let sentence = "A İstanbul ışığı.";
    let span = json!({"start": 2, "end": sentence.chars().count()-1, "fontKey": key, "sizePt": 17});
    let style = json!({"spans": [span]});
    let proof = t.preview(&src, 0, &[("A quiet trail.", sentence, serde_json::from_value(style.clone()).unwrap())]);
    assert!(proof.page_pdf.is_some(), "{:?} {:?}", proof.page_problem, proof.verdicts);
    let edit = t.edit_styled(&src, 0, 0, "A quiet trail.", sentence, style);
    let out = t.save(&[(&src, "1-z")], vec![edit])
        .unwrap_or_else(|e| panic!("font save: {e} {:?}", e.details));
    t.assert_checks_clean(&out.path);
    let (_, model) = t.page(&out.path, 0);
    let word = model.runs.iter().find(|r| r.text == "İstanbul ışığı").unwrap();
    assert!(word.editable);
    let font = &word.metrics.as_ref().unwrap().surface[0];
    assert!(model.fonts.iter().any(|f| &f.key == font && f.embedded && f.display_name.contains("Noto")));
    let (_, second) = t.page(&out.path, 1);
    assert_eq!(second.runs[0].text, "Second page");
    assert_eq!(second.fonts.len(), 1);
    assert!(t.words(&out.path, 0).contains("İstanbulışığı"));
    let again = t.edit_styled(&out.path, 0, 0, "İstanbul ışığı", "İzmir güneşi",
        json!({"spans":[{"start":0, "end":"İzmir güneşi".chars().count(), "fontKey":key}]}));
    let revised = t.save(&[(&out.path, "1-z")], vec![again]).unwrap();
    t.assert_checks_clean(&revised.path);
    assert!(t.words(&revised.path, 0).contains("İzmirgüneşi"));
    let reopened = Document::load(&revised.path).unwrap();
    assert_eq!(reopened.objects.values().filter(|o| o.as_dict().is_ok_and(|d| d.has(b"FontFile2"))).count(), 1);
    assert_eq!(std::fs::read(src).unwrap(), original);
}

#[test]
fn canvas_word_style_changes_only_the_selected_text_and_survives_save() {
    let Some(t) = E2e::new("canvas_word") else { return };
    let mut doc = DocBuilder::new();
    let f = doc.add(HELVETICA);
    let alt = doc.add(&HELVETICA.replace("/Helvetica ", "/Courier-Bold "));
    doc.page(PageSpec::new(
        b"BT /F2 18 Tf 72 721 Td (Field notes) Tj ET \
          BT /F1 12 Tf 72 645 Td 42 TL (A quiet trail by the river.) Tj (The path leads home.) ' ET",
        &format!("/Font << /F1 {f} 0 R /F2 {alt} 0 R >>"),
    ));
    let original = doc.build();
    let src = t.file("words.pdf", &original);
    let (_, model) = t.page(&src, 0);
    let font = &model.fonts.iter().find(|f| f.display_name.contains("Courier")).unwrap().key;
    let text = "A quiet trail by the river.";
    let edit = t.edit_styled(&src, 0, 0, text, text, json!({"spans": [
        {"start": 8, "end": 13, "fontKey": font, "sizePt": 18, "fill": "#1c4fb8"}
    ]}));
    let style = serde_json::from_value(edit["style"].clone()).unwrap();
    let proof = t.preview(&src, 0, &[(text, text, style)]);
    assert!(proof.page_pdf.is_some(), "{:?}", proof.page_problem);
    // The original Tj can be the whole first piece. It still anchors a
    // newly appended styled suffix, even though it has no change in isolation.
    let suffix = format!("{text} Next");
    let append = serde_json::from_value(json!({"spans": [
        {"start": text.len(), "end": suffix.len(), "fill": "#1c4fb8"}
    ]})).unwrap();
    let preview = t.preview(&src, 0, &[(text, &suffix, append)]);
    assert!(preview.page_pdf.is_some(), "{:?}", preview.page_problem);

    let lines = "A quiet trail\nby the river.";
    let multi = serde_json::from_value(json!({"lineHeightPt": 18, "spans": [
        {"start": 8, "end": 13, "fill": "#1c4fb8"},
        {"start": 17, "end": 20, "fontKey": font}
    ]})).unwrap();
    let mixed = t.preview(&src, 0, &[(text, lines, multi)]);
    assert!(mixed.page_pdf.is_some(), "{:?}", mixed.page_problem);
    let offsets = mixed.verdicts[0].caret_offsets.as_ref().unwrap();
    assert_eq!(offsets.len(), lines.chars().count() + 1);
    assert!(offsets[13] > 0. && offsets[14].abs() < 0.01);
    let out = t.save(&[(&src, "1-z")], vec![edit.clone()])
        .unwrap_or_else(|e| panic!("word save: {e} {:?}", e.details));
    t.assert_checks_clean(&out.path);
    let (_, page) = t.page(&out.path, 0);
    let mut line = String::new();
    for run in &page.runs {
        if (run.origin.y - 645.).abs() > 0.01 { continue; }
        line.push_str(&run.text);
        let selected = run.text == "trail";
        let metrics = run.metrics.as_ref().unwrap();
        // Rewriting may renumber the font objects; resolve against the reopened file.
        let face = page.fonts.iter().find(|f| f.key == metrics.surface[0]).unwrap();
        assert_eq!(face.display_name.contains("Courier"), selected, "{:?}", run.text);
        assert_eq!(metrics.effective_size, if selected { 18. } else { 12. });
        assert_eq!(run.style.as_ref().unwrap().fill.as_deref(),
            Some(if selected { "#1c4fb8" } else { "#000000" }));
    }
    assert_eq!(line, text);
    let (_, next) = t.run(&out.path, 0, "The path leads home.");
    assert_eq!((next.origin.x, next.origin.y), (72., 603.));
    let again = t.edit(&out.path, 0, 0, "trail", "track");
    let second = t.save(&[(&out.path, "1-z")], vec![again]).unwrap();
    t.assert_checks_clean(&second.path);
    assert!(t.words(&second.path, 0).contains("track"));
    for bad in [
        json!([{"start": 2, "end": 7, "fontKey": "not-present"}]),
        json!([{"start": 0, "end": 5, "sizePt": 18}, {"start": 3, "end": 9, "sizePt": 15}]),
        json!([{"start": 8, "end": 100, "fill": "#123456"}]),
    ] {
        let mut request = edit.clone();
        request["style"]["spans"] = bad;
        assert!(t.save(&[(&src, "1-z")], vec![request]).is_err());
    }
    assert_eq!(std::fs::read(src).unwrap(), original);
}

#[test]
fn canvas_reflow_creates_editable_native_baselines_and_restores_the_text_matrix() {
    let Some(t) = E2e::new("canvas_reflow") else {
        return;
    };
    let mut doc = DocBuilder::new();
    let font = doc.add(HELVETICA);
    doc.page(PageSpec::new(
        b"BT /F1 12 Tf 72 664 Td 80 TL (Field notes) Tj \
          (The bridge leads home.) ' (Untouched footer) ' ET",
        &format!("/Font << /F1 {font} 0 R >>"),
    ));
    let original = doc.build();
    let src = t.file("notes.pdf", &original);
    let draft = "The bridge\nleads\nhome.";
    let preview = t.preview(&src, 0, &[(
        "The bridge leads home.", draft,
        crate::pdf_engine::text_edit::rewrite::SourceTextStyleIn {
            line_height_pt: Some(16.0),
            ..Default::default()
        },
    )]);
    let offsets = preview.verdicts[0].caret_offsets.as_ref().unwrap();
    assert_eq!(offsets.len(), draft.chars().count() + 1);
    let mut start = 0;
    for row in draft.split('\n') {
        let end = start + row.chars().count();
        assert!(offsets[start].abs() < 0.01 && offsets[end] > 0.);
        start = end + 1;
    }
    let mut edit = t.edit_styled(
        &src, 0, 0, "The bridge leads home.", draft,
        json!({"lineHeightPt": 16.0, "fill": "#1c4fb8"}),
    );
    edit["move"] = json!({"x":12.0, "y":4.0});
    for (text, leading) in [
        ("No spacing\nhere".to_owned(), 0.0),
        ("Empty\n\nrow".to_owned(), 16.0),
        (vec!["Row"; 33].join("\n"), 12.0),
        ("Top\nOff the page".to_owned(), 700.0),
    ] {
        let mut invalid = edit.clone();
        invalid["style"]["lineHeightPt"] = json!(leading);
        invalid["text"] = json!(text);
        assert!(t.save(&[(&src, "1-z")], vec![invalid]).is_err());
    }
    let saved = t.save(&[(&src, "1-z")], vec![edit])
        .unwrap_or_else(|e| panic!("paragraph save: {e} {:?}", e.details));
    t.assert_checks_clean(&saved.path);
    let (_, page) = t.page(&saved.path, 0);
    assert_eq!(page.runs.len(), 5);
    for (text, x, y) in [
        ("Field notes", 72., 664.), ("The bridge", 84., 588.),
        ("leads", 84., 572.), ("home.", 84., 556.), ("Untouched footer", 72., 504.),
    ] {
        let r = page.runs.iter().find(|r| r.text == text).unwrap();
        assert!(r.editable && (r.origin.x - x).abs() < 0.01 && (r.origin.y - y).abs() < 0.01);
    }
    let second = t.edit(&saved.path, 0, 0, "leads", "goes");
    let revised = t.save(&[(&saved.path, "1-z")], vec![second]).unwrap();
    t.assert_checks_clean(&revised.path);
    assert!(t.words(&revised.path, 0).contains("goes"));
    assert_eq!(std::fs::read(src).unwrap(), original);
}

#[test]
fn canvas_paragraph_typography_survives_reopen_and_a_second_text_edit() {
    let Some(t) = E2e::new("paragraph_typography") else {
        return;
    };
    let mut doc = DocBuilder::new();
    let font = doc.add(HELVETICA);
    let pixel = doc.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[25, 70, 200],
    );
    doc.page(PageSpec::new(
        b"BT /F1 22 Tf 72 724 Td (Field notes) Tj ET \
          BT /F1 12 Tf 72 674 Td (A quiet trail by the river.) Tj ET \
          BT /F1 12 Tf 72 658 Td (The bridge leads home.) Tj ET \
          q 96 0 0 64 72 480 cm /Im0 Do Q",
        &format!("/Font << /F1 {font} 0 R >> /XObject << /Im0 {pixel} 0 R >>"),
    ));
    let original = doc.build();
    let src = t.file("notes.pdf", &original);
    let a = "A quiet trail by the river.";
    let b = "The bridge leads home.";
    let ink = json!({"sizePt": 24.0, "fill": "#1c4fb8", "letterSpacingPt": 0.25});
    let first = t.edit_styled(&src, 0, 0, a, a, ink.clone());
    let mut second = t.edit_styled(&src, 0, 0, b, b, ink);
    // The first baseline stays put; doubling the type doubles the original 16 pt leading.
    second["move"] = json!({"x": 0.0, "y": -16.0});
    let styled = t.save(&[(&src, "1-z")], vec![first, second]).unwrap();
    let revision = "The path leads home.";
    let edit = t.edit(&styled.path, 0, 0, b, revision);
    let edited = t.save(&[(&styled.path, "1-z")], vec![edit]).unwrap();
    for (path, body) in [(&styled.path, b), (&edited.path, revision)] {
        t.assert_checks_clean(path);
        assert_eq!(image_streams(&src), image_streams(path));
        let (_, page) = t.page(path, 0);
        assert_eq!(page.runs.len(), 3);
        for (text, y) in [(a, 674.0), (body, 642.0)] {
            let run = page.runs.iter().find(|r| r.text == text).unwrap();
            let metrics = run.metrics.as_ref().unwrap();
            assert!(run.editable && (run.origin.y - y).abs() < 0.01);
            assert!((metrics.effective_size - 24.0).abs() < 0.01);
            assert!((metrics.letter_spacing_pt - 0.25).abs() < 0.01);
            assert_eq!(run.style.as_ref().unwrap().fill.as_deref(), Some("#1c4fb8"));
        }
        let (_, title) = t.run(path, 0, "Field notes");
        assert!((title.metrics.unwrap().effective_size - 22.0).abs() < 0.01);
    }
    assert_eq!(std::fs::read(src).unwrap(), original);
}

#[test]
fn canvas_resize_preserves_the_original_jpeg_and_the_other_placement() {
    use crate::pdf_engine::text_edit::{rewrite::{ImageEditIn, ImageSizeIn, MoveIn}, service};
    let Some(t) = E2e::new("canvas_jpeg") else { return };
    // An asymmetric gradient makes mirroring or accidental replacement readily visible.
    let pixels = image::RgbImage::from_fn(96, 64, |x, y| {
        image::Rgb([(26 + 2 * x) as u8, (56 + 3 * y) as u8, (222 - x) as u8])
    });
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 87)
        .encode_image(&pixels).expect("fixture JPEG");
    let mut d = DocBuilder::new();
    let font = d.add(HELVETICA);
    let picture = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 96 /Height 64 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode",
        &jpeg,
    );
    d.page(PageSpec::new(
        b"BT /F1 22 Tf 72 724 Td (Field notes) Tj ET \
          BT /F1 12 Tf 72 684 Td (A stone path follows the river.) Tj ET \
          BT /F1 12 Tf 72 668 Td (The bridge leads to a garden.) Tj ET \
          q 144 0 0 96 72 500 cm /Photo Do Q q 144 0 0 96 350 500 cm /Photo Do Q",
        &format!("/Font << /F1 {font} 0 R >> /XObject << /Photo {picture} 0 R >>"),
    ));
    let pdf = d.build();
    let src = t.file("two-photos.pdf", &pdf);
    let (fp, dto) = t.page(&src, 0);
    let first = dto.images.iter().find(|i| i.rect.x == 72.).unwrap();
    let edit = ImageEditIn {
        effects: None,
        locator: first.locator.clone(),
        move_by: MoveIn { x: 24., y: -48. },
        size: Some(ImageSizeIn { w: 216., h: 144. }),
    };
    let preview = service::preview_edits(
        &t.cache, &t.engines, &t.temp_root(), src.to_str().unwrap(), &fp, 0, &[], &[edit],
    ).expect("image preview");
    assert!(preview.verdicts[0].ok, "{preview:?}");
    let proof = t.preview_file(&preview, "proof.pdf");
    let object = json!({
        "id":"image-1", "kind":"sourceImage", "pageIndex":0, "locked":true,
        "rect":{"x":96.,"y":452.,"w":216.,"h":144.},
        "sourceFingerprint":fp, "sourcePageIndex":0, "locator":first.locator,
        "move":{"x":24.,"y":-48.}, "size":{"w":216.,"h":144.}
    });
    let saved = t.save(&[(&src, "1-z")], vec![object]).expect("save resized JPEG");
    t.assert_checks_clean(&saved.path);
    for path in [&proof, &saved.path] {
        let (_, page) = t.page(path, 0);
        let mut boxes: Vec<_> = page.images.iter().map(|i| i.rect).collect();
        boxes.sort_by(|a, b| a.x.total_cmp(&b.x));
        assert_eq!(boxes.len(), 2);
        // 24 / 144 is non-terminating. The serialized PDF matrix has 12 decimals.
        let resized = boxes[0];
        assert!([resized.x, resized.y, resized.w, resized.h].iter()
            .zip([96., 452., 216., 144.])
            .all(|(actual, expected)| (actual - expected).abs() < 1e-6));
        assert_eq!((boxes[1].x, boxes[1].y, boxes[1].w, boxes[1].h), (350., 500., 144., 96.));
        let doc = Document::load(path).unwrap();
        let images: Vec<_> = doc.objects.values().filter_map(|o| o.as_stream().ok())
            .filter(|s| s.dict.get(b"Subtype").and_then(Object::as_name).ok() == Some(b"Image".as_slice()))
            .collect();
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].dict.get(b"Filter").unwrap().as_name().unwrap(), b"DCTDecode");
        assert_eq!(images[0].content, jpeg);
        assert_eq!(t.words(path, 0), t.words(&src, 0));
    }
    assert_eq!(std::fs::read(src).unwrap(), pdf);
}


#[test]
fn canvas_keeps_visibility_even_when_a_layer_only_contains_vectors() {
    let Some(t) = E2e::new("canvas_vector") else { return };
    let mut d = DocBuilder::new();
    let hidden = d.add("<< /Type /OCG /Name (Do not show) >>");
    d.catalog_extra = format!(
        "/OCProperties << /OCGs [{hidden} 0 R] /D << /OFF [{hidden} 0 R] >> >>"
    );
    d.page(PageSpec::new(
        b"/OC /Off BDC q 0 0 1 rg 50 250 110 50 re f Q EMC",
        &format!("/Properties << /Off {hidden} 0 R >>"),
    ));
    let src = t.file("hidden-vector.pdf", &d.build());
    let (_, dto) = t.page(&src, 0);
    assert!(dto.has_optional_content);
    assert!(dto.layers.is_empty() && dto.runs.is_empty() && dto.images.is_empty());
}

#[test]
fn canvas_layer_moves_a_paragraph_and_one_image_without_flattening() {
    let Some(t) = E2e::new("canvas_layer") else { return };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let group = d.add("<< /Type /OCG /Name (Travel notes) >>");
    let hidden = d.add("<< /Type /OCG /Name (Hidden) >>");
    let img = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[25, 70, 200, 20, 130, 245, 32, 50, 120, 90, 180, 210],
    );
    d.catalog_extra = format!(
        "/OCProperties << /OCGs [{group} 0 R {hidden} 0 R] /D << /ON [{group} 0 R] /OFF [{hidden} 0 R] >> >>"
    );
    d.page(PageSpec::new(
        b"BT /F1 22 Tf 72 728 Td (Field notes) Tj ET \
          /OC /Notes BDC BT /F1 12 Tf 72 664 Td (A stone path follows the river.) Tj ET \
          BT /F1 12 Tf 72 648 Td (The bridge leads to a garden.) Tj ET \
          q 106 0 0 64 72 540 cm /Im0 Do Q EMC \
          /OC /Off BDC q 50 0 0 50 332 380 cm /Im0 Do Q EMC \
          BT /F1 12 Tf 72 480 Td (The second path leads home.) Tj ET",
        &format!("/Font << /F1 {f} 0 R >> /XObject << /Im0 {img} 0 R >> /Properties << /Notes {group} 0 R /Off {hidden} 0 R >>"),
    ));
    let pdf = d.build();
    let src = t.file("layered.pdf", &pdf);
    let (fp, dto) = t.page(&src, 0);
    // These bands overlap after the move. "The" moves from line two to one.
    let edits: Vec<_> = [
        ("A stone path follows the river.", "The river disappears beyond"),
        ("The bridge leads to a garden.", "the green mountains."),
    ].into_iter().map(|(old, new)| {
        let run = dto.runs.iter().find(|r| r.text == old).expect("source");
        let mut edit = super::preview::edit_in(&run.id, old, new, Default::default());
        edit.move_by = Some(crate::pdf_engine::text_edit::rewrite::MoveIn { x: 112., y: -39. });
        edit
    }).collect();
    let preview = t.preview_with(&src, 0, &fp, &edits);
    assert!(preview.page_problem.is_none(), "{:?}", preview.page_problem);
    let checked = t.preview_file(&preview, "verified.pdf");
    let (_, inspected) = t.page(&checked, 0);
    assert_eq!(inspected.layers[0].name, "Travel notes");
    assert_eq!(inspected.images.iter().filter(|i| i.movable).count(), 1);
    assert!(inspected.runs.iter().any(|r| r.text == "The river disappears beyond"));
    assert_eq!(dto.layers.len(), 1);
    assert_eq!(dto.layers[0].name, "Travel notes");
    assert_eq!(dto.layers[0].members.len(), 3);
    let image = dto.images.iter().find(|i| i.movable).expect("visible image");
    assert!(dto.layers[0].members.contains(&image.locator));
    assert!(dto.images.iter().any(|i| !i.movable && i.reason == Some(crate::pdf_engine::text_edit::reasons::TextReason::OptionalContent)));
    let mut first = t.edit(&src, 0, 0, "A stone path follows the river.", "A green path follows the river.");
    let mut second = t.edit(&src, 0, 0, "The bridge leads to a garden.", "The bridge leads to a meadow.");
    let delta = json!({"x": 24.0, "y": -12.0});
    first["move"] = delta.clone();
    second["move"] = delta.clone();
    let picture = json!({
        "id":"picture", "kind":"sourceImage", "pageIndex":0,
        "rect":image.rect, "locked":true, "locator":image.locator,
        "sourceFingerprint":fp, "sourcePageIndex":0, "move":delta
    });
    let saved = t.save(&[(&src, "1-z")], vec![first, second, picture])
        .unwrap_or_else(|e| panic!("canvas save: {e} {:?}", e.details));
    t.assert_checks_clean(&saved.path);
    assert_eq!(std::fs::read(&src).expect("source"), pdf);
    assert_eq!(image_streams(&src), image_streams(&saved.path));
    let (_, after) = t.page(&saved.path, 0);
    assert_eq!(after.layers[0].name, "Travel notes");
    assert_eq!(after.layers[0].members.len(), 3);
    let words = t.words(&saved.path, 0);
    assert!(words.contains("green") && words.contains("meadow") && !words.contains("stone"), "{words}");
    for (text, x, y) in [
        ("A green path follows the river.", 96., 652.),
        ("The bridge leads to a meadow.", 96., 636.),
        ("The second path leads home.", 72., 480.),
    ] {
        let run = after.runs.iter().find(|r| r.text == text).expect("editable text");
        assert!(run.editable && (run.origin.x - x).abs() < 0.01 && (run.origin.y - y).abs() < 0.01);
    }
    assert_eq!(after.images.len(), 2);
    assert!(after.images.iter().any(|i| (i.rect.x - 96.).abs() < 0.01 && (i.rect.y - 528.).abs() < 0.01));
}

/// A page with one reused image painted twice and a text line between them.
pub(crate) fn image_doc() -> Vec<u8> {
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let img = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 2 /Height 2 \
         /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[200, 16, 16, 16, 200, 16, 16, 16, 200, 200, 200, 16],
    );
    d.page(PageSpec::new(
        b"q 40 0 0 40 72 400 cm /Im0 Do Q \
          q 40 0 0 40 300 400 cm /Im0 Do Q \
          BT /F1 12 Tf 72 700 Td (Image page) Tj ET",
        &format!("/Font << /F1 {f} 0 R >> /XObject << /Im0 {img} 0 R >>"),
    ));
    d.build()
}

/// Every decoded image XObject stream of `pdf`, sorted (the source pixels must survive a save).
fn image_streams(pdf: &Path) -> Vec<Vec<u8>> {
    let doc = Document::load(pdf).expect("load");
    let mut out: Vec<Vec<u8>> = doc
        .objects
        .values()
        .filter_map(|o| match o {
            Object::Stream(s)
                if s.dict.get(b"Subtype").and_then(Object::as_name).ok()
                    == Some(b"Image".as_slice()) =>
            {
                let mut budget = DecodeBudget::new(1 << 30);
                Some(decode_stream(s, 1 << 30, &mut budget).unwrap_or_else(|_| s.content.clone()))
            }
            _ => None,
        })
        .collect();
    out.sort();
    out
}

/// One Helvetica line per page.
pub(crate) fn pages_doc(lines: &[&str]) -> Vec<u8> {
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    for line in lines {
        let content = format!("BT /F1 12 Tf 72 700 Td ({line}) Tj ET");
        d.page(PageSpec::new(
            content.as_bytes(),
            &format!("/Font << /F1 {f} 0 R >>"),
        ));
    }
    d.build()
}

#[test]
fn e2e_07_edits_on_pages_one_and_three_in_one_save() {
    let Some(t) = E2e::new("e2e_07") else {
        return;
    };
    let src = t.file(
        "three.pdf",
        &pages_doc(&["First page", "Second page", "Third page"]),
    );
    let objects = vec![
        t.edit(&src, 0, 0, "First page", "First sheet"),
        t.edit(&src, 2, 2, "Third page", "Third sheet"),
    ];
    let saved = t.save(&[(&src, "1-z")], objects).expect("E2E-07 save");
    t.assert_saved(
        &saved.path,
        &[
            (&src, 0, 0, "First page", "First sheet"),
            (&src, 2, 2, "Third page", "Third sheet"),
        ],
    );
    t.assert_unedited(&src, 1, &saved.path, 1);
}

#[test]
fn e2e_08_two_files_partial_ranges_and_one_file_in_two_groups() {
    let Some(t) = E2e::new("e2e_08") else {
        return;
    };
    let a = t.file(
        "a.pdf",
        &pages_doc(&["Alpha one", "Alpha two", "Alpha three"]),
    );
    let b = t.file("b.pdf", &pages_doc(&["Beta one", "Beta two"]));
    // Two edited files, the second through a partial range: dest = A1 A2 A3 B2.
    let objects = vec![
        t.edit(&a, 1, 1, "Alpha two", "Alpha 2"),
        t.edit(&b, 3, 1, "Beta two", "Beta 2"),
    ];
    let saved = t
        .save(&[(&a, "1-z"), (&b, "2")], objects)
        .expect("E2E-08 two files");
    t.assert_saved(
        &saved.path,
        &[
            (&a, 1, 1, "Alpha two", "Alpha 2"),
            (&b, 1, 3, "Beta two", "Beta 2"),
        ],
    );
    t.assert_unedited(&a, 0, &saved.path, 0);
    t.assert_unedited(&a, 2, &saved.path, 2);

    // One file in two groups with distinct edited pages: dest = A1 B1 A3.
    let objects = vec![
        t.edit(&a, 0, 0, "Alpha one", "Alpha 1"),
        t.edit(&a, 2, 2, "Alpha three", "Alpha 3"),
    ];
    let saved = t
        .save(&[(&a, "1"), (&b, "1"), (&a, "3")], objects)
        .expect("E2E-08 same file twice");
    t.assert_saved(
        &saved.path,
        &[
            (&a, 0, 0, "Alpha one", "Alpha 1"),
            (&a, 2, 2, "Alpha three", "Alpha 3"),
        ],
    );
    t.assert_unedited(&b, 0, &saved.path, 1);

    // An edited page listed twice (two groups, or a repeated range in one group).
    for groups in [
        vec![(a.as_path(), "1-z"), (a.as_path(), "1")],
        vec![(a.as_path(), "1,2,3,1")],
    ] {
        let obj = t.edit(&a, 0, 0, "Alpha one", "Alpha 1");
        let e = t.save(&groups, vec![obj]).err().expect("duplicate page");
        assert_eq!(e.code, "TEXT_EDIT_DUPLICATE_PAGE", "{e}");
        assert_eq!(
            e.message,
            "Page 1 of \u{201c}a.pdf\u{201d} is in the list more than once and has a text or image change."
        );
    }
}

#[test]
fn e2e_09_split_contents_and_quote_operators() {
    let Some(t) = E2e::new("e2e_09") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    d.page(PageSpec::parts(
        &[
            b"BT /F1 12 Tf 72 720 Td (Part zero) Tj ET",
            b"BT /F1 12 Tf 72 700 Td (Part one) Tj ET",
            b"BT /F1 12 Tf 72 680 Td (Part two) Tj ET",
        ],
        &format!("/Font << /F1 {f} 0 R >>"),
    ));
    let src = t.file("parts.pdf", &d.build());
    let objects = vec![
        t.edit(&src, 0, 0, "Part zero", "Part 0"),
        t.edit(&src, 0, 0, "Part two", "Part 2"),
    ];
    let saved = t.save(&[(&src, "1-z")], objects).expect("E2E-09 parts");
    t.assert_saved(
        &saved.path,
        &[
            (&src, 0, 0, "Part zero", "Part 0"),
            (&src, 0, 0, "Part two", "Part 2"),
        ],
    );
    let parts = page_parts(&saved.path, 0);
    assert_eq!(parts.len(), 3, "E2E-09 part count");
    assert_eq!(
        parts[1],
        b"BT /F1 12 Tf 72 700 Td (Part one) Tj ET".to_vec()
    );

    let src = t.file("quotes.pdf", &fx::quote_ops());
    let objects = vec![
        t.edit(&src, 0, 0, "Line two", "Line 2"),
        t.edit(&src, 0, 0, "Line three", "Line 3"),
    ];
    let saved = t.save(&[(&src, "1-z")], objects).expect("E2E-09 quotes");
    t.assert_saved(
        &saved.path,
        &[
            (&src, 0, 0, "Line two", "Line 2"),
            (&src, 0, 0, "Line three", "Line 3"),
        ],
    );
}

#[test]
fn e2e_17_no_op_changes_write_nothing() {
    let Some(t) = E2e::new("e2e_17") else {
        return;
    };
    let src = t.file("noop.pdf", &pages_doc(&["Same text", "Other page"]));
    let (_, run) = t.run(&src, 0, "Same text");
    let size = run
        .metrics
        .as_ref()
        .map(|m| m.effective_size)
        .expect("metrics");
    // Text equal to the original, and a size within STYLE_EPSILON of the current one (B7).
    let objects = vec![
        t.edit(&src, 0, 0, "Same text", "Same text"),
        t.edit_styled(
            &src,
            0,
            0,
            "Same text",
            "Same text",
            json!({ "sizePt": size + 0.0004 }),
        ),
    ];
    for obj in objects {
        let saved = t.save(&[(&src, "1-z")], vec![obj]).expect("E2E-17 save");
        t.assert_checks_clean(&saved.path);
        for page in 0..2 {
            assert_eq!(
                page_parts(&saved.path, page),
                page_parts(&src, page),
                "E2E-17 page {page}"
            );
        }
    }
}

/// Every stream of `pdf`, decoded where our bounded decoder can.
fn decoded_streams(pdf: &Path) -> Vec<Vec<u8>> {
    let doc = Document::load(pdf).expect("load");
    doc.objects
        .values()
        .filter_map(|o| match o {
            Object::Stream(s) => {
                let mut budget = DecodeBudget::new(1 << 30);
                Some(decode_stream(s, 1 << 30, &mut budget).unwrap_or_else(|_| s.content.clone()))
            }
            _ => None,
        })
        .collect()
}

#[test]
fn e2e_18_the_old_text_is_not_recoverable_from_the_file() {
    let Some(t) = E2e::new("e2e_18") else {
        return;
    };
    let src = t.file(
        "secret.pdf",
        &pages_doc(&["Secret 4711 code", "Other page"]),
    );
    let obj = t.edit(&src, 0, 0, "Secret 4711 code", "Public code");
    let saved = t.save(&[(&src, "1-z")], vec![obj]).expect("E2E-18 save");
    t.assert_saved(
        &saved.path,
        &[(&src, 0, 0, "Secret 4711 code", "Public code")],
    );
    let needle = b"(Secret 4711 code) Tj";
    for data in decoded_streams(&saved.path) {
        assert!(
            !data.windows(needle.len()).any(|w| w == needle),
            "E2E-18: the original operation is still in a stream"
        );
    }
    let raw = std::fs::read(&saved.path).expect("read");
    assert!(
        !raw.windows(4).any(|w| w == b"4711"),
        "E2E-18: old digits in the file"
    );
}

#[test]
fn e2e_22_word_style_hybrid_xref_tagged_bookmarked_source() {
    let Some(t) = E2e::new("e2e_22") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let page = d.reserve();
    let extra = tagged_bookmarked(&mut d, page, &[0]);
    let content = b"/P <</MCID 0>> BDC BT /F1 12 Tf 72 700 Td (Tagged hybrid line) Tj ET EMC";
    d.page_at(
        page,
        PageSpec::new(content, &format!("/Font << /F1 {f} 0 R >>")).with(&extra),
    );
    let pdf = d.build_with(&XrefStyle::Hybrid {
        in_objstm: vec![page],
        objstm_in_classic: true,
    });
    let src = t.file("hybrid.pdf", &pdf);
    let obj = t.edit(&src, 0, 0, "Tagged hybrid line", "Tagged hybrid lines");
    let saved = t.save(&[(&src, "1-z")], vec![obj]).expect("E2E-22 save");
    t.assert_saved(
        &saved.path,
        &[(&src, 0, 0, "Tagged hybrid line", "Tagged hybrid lines")],
    );
    let doc = Document::load(&saved.path).expect("load");
    let catalog = doc.catalog().expect("catalog");
    assert!(catalog.has(b"StructTreeRoot"), "E2E-22 structure tree kept");
    assert!(catalog.has(b"Outlines"), "E2E-22 bookmarks kept");
}

#[test]
fn e2e_overlap_warning_reaches_the_job_message() {
    let Some(t) = E2e::new("e2e_overlap") else {
        return;
    };
    let pdf = crate::pdf_engine::text_edit::testkit::producers::helvetica_page(
        b"BT /F1 12 Tf 72 700 Td (Name) Tj ET BT /F1 12 Tf 110 700 Td (Value) Tj ET",
    );
    let src = t.file("overlap.pdf", &pdf);
    let obj = t.edit(&src, 0, 0, "Name", "Names and");
    let saved = t
        .save(&[(&src, "1-z")], vec![obj])
        .expect("overlap is a warning");
    t.assert_checks_clean(&saved.path);
    // The new line intentionally overlaps "Value". Poppler can interleave that neighbour
    // when extracting words ("NamesValueand"), so assert the saved PDF's actual text runs
    // rather than requiring the edited words to be contiguous in extraction order.
    let (_, edited_page) = t.page(&saved.path, 0);
    assert!(edited_page.runs.iter().any(|r| r.text == "Names and"));
    assert!(edited_page.runs.iter().any(|r| r.text == "Value"));
    assert!(!edited_page.runs.iter().any(|r| r.text == "Name"));
    assert_eq!(
        saved.warnings,
        vec!["Page 1: the changed line \u{201c}Names and\u{201d} runs into the text that follows it.".to_string()]
    );
}

/// review-T5 live B2: a change that runs into the next table cells (the live check's invoice row)
/// commits with the overlap warning, in the preview and on Save; the cells still read the same
/// at their places in the published file.
#[test]
fn b2_a_line_running_into_the_next_cells_saves_with_the_overlap_warning() {
    let Some(t) = E2e::new("b2_table_overlap") else {
        return;
    };
    let pdf = fx::helvetica_page(
        b"BT /F1 11 Tf 58 700 Td (Desk lamp) Tj ET BT /F1 11 Tf 132 700 Td (4) Tj ET \
          BT /F1 11 Tf 156 700 Td (120.00) Tj ET",
    );
    let src = t.file("invoice-row.pdf", &pdf);
    let new = "Desk lamp with a long cable";
    let p = t.preview(
        &src,
        0,
        &[(
            "Desk lamp",
            new,
            crate::pdf_engine::text_edit::rewrite::SourceTextStyleIn::default(),
        )],
    );
    assert!(p.page_pdf.is_some(), "B2 preview: {:?}", p.page_problem);
    assert_eq!(p.verdicts.len(), 1);
    assert!(p.verdicts[0].ok, "B2 verdict");
    let saved = t
        .save(&[(&src, "1-z")], vec![t.edit(&src, 0, 0, "Desk lamp", new)])
        .unwrap_or_else(|e| panic!("B2 save: {e} {:?}", e.details));
    t.assert_checks_clean(&saved.path);
    assert_eq!(
        saved.warnings,
        vec![format!(
            "Page 1: the changed line \u{201c}{new}\u{201d} runs into the text that follows it."
        )]
    );
    let words = |pdf: &Path| {
        crate::pdf_engine::text_edit::poppler::pdftotext_words(
            &t.engines,
            pdf,
            1,
            &crate::pdf_engine::text_edit::engines::RunOpts::default(),
        )
        .expect("words")
    };
    let after = words(&saved.path);
    for cell in words(&src)
        .iter()
        .filter(|w| w.text == "4" || w.text == "120.00")
    {
        assert!(
            after.iter().any(|w| w.text == cell.text
                && (w.x0 - cell.x0).abs() < 0.05
                && (w.y0 - cell.y0).abs() < 0.05),
            "B2 cell {:?} no longer at its place: {after:?}",
            cell.text
        );
    }
    for word in new.split(' ') {
        assert!(
            after.iter().any(|w| w.text == word),
            "B2 {word:?}: {after:?}"
        );
    }
}

/// Issue #129: Save writes a new PDF whose selected occurrence sits at the requested place, the
/// other occurrence of the same image stays put, the image bytes are unchanged and the text is
/// still extractable.
#[test]
fn e2e_23_a_moved_image_reopens_at_its_new_place() {
    let Some(t) = E2e::new("e2e_23") else {
        return;
    };
    let src = t.file("image.pdf", &image_doc());
    let (fp, dto) = t.page(&src, 0);
    assert_eq!(dto.images.len(), 2, "both occurrences are offered");
    let first = dto
        .images
        .iter()
        .find(|i| i.rect.x < 200.0)
        .expect("the left occurrence");
    assert!(first.movable, "the reused XObject is movable: {:?}", first.reason);
    let (dx, dy) = (100.0, 50.0);
    let moved = json!({
        "id": "si-1",
        "kind": "sourceImage",
        "pageIndex": 0,
        "rect": {
            "x": first.rect.x + dx, "y": first.rect.y + dy,
            "w": first.rect.w, "h": first.rect.h
        },
        "locked": true,
        "locator": first.locator,
        "sourceFingerprint": fp,
        "sourcePageIndex": 0,
        "move": { "x": dx, "y": dy }
    });
    let saved = t
        .save(&[(&src, "1-z")], vec![moved])
        .unwrap_or_else(|e| panic!("E2E-23 save: {e} {:?}", e.details));
    t.assert_checks_clean(&saved.path);
    assert_eq!(
        t.words(&src, 0),
        t.words(&saved.path, 0),
        "the surrounding text is unchanged"
    );
    let (_, after) = t.page(&saved.path, 0);
    assert_eq!(after.images.len(), 2, "the image resource is still reused");
    let near = |r: &crate::pdf_engine::text_edit::dto::RectDto, x: f64, y: f64| {
        (r.x - x).abs() < 0.1 && (r.y - y).abs() < 0.1
    };
    assert!(
        after.images.iter().any(|i| near(&i.rect, 72.0 + dx, 400.0 + dy)),
        "the moved occurrence is at its new place: {:?}",
        after.images.iter().map(|i| i.rect).collect::<Vec<_>>()
    );
    assert!(
        after.images.iter().any(|i| near(&i.rect, 300.0, 400.0)),
        "the other occurrence did not move: {:?}",
        after.images.iter().map(|i| i.rect).collect::<Vec<_>>()
    );
    assert!(
        after.images.iter().all(|i| !near(&i.rect, 72.0, 400.0)),
        "no image was left at the old place"
    );
    assert_eq!(image_streams(&src), image_streams(&saved.path), "image bytes changed");
    let content = String::from_utf8_lossy(&page_parts(&saved.path, 0).concat()).into_owned();
    assert_eq!(content.matches("/Im0 Do").count(), 2, "{content}");
    assert!(
        content.contains("1 0 0 1 2.5 1.25 cm"),
        "the page-space delta is written in CTM units: {content}"
    );
}

/// The `/Link` annotations of page `page` (0-based) of `pdf`.
fn link_count(pdf: &Path, page: u32) -> usize {
    let snap = crate::pdf_engine::text_edit::snapshot::read_verification_snapshot(pdf, 1 << 30)
        .unwrap_or_else(|e| panic!("{e}"));
    let doc = &snap.doc;
    let id = *snap.pages.get(page as usize).expect("page");
    let resolve = |o: &Object| match o {
        Object::Reference(r) => doc.get_object(*r).ok().cloned(),
        other => Some(other.clone()),
    };
    let annots = doc
        .get_dictionary(id)
        .ok()
        .and_then(|d| d.get(b"Annots").ok())
        .and_then(resolve);
    let Some(Object::Array(items)) = annots else {
        return 0;
    };
    items
        .iter()
        .filter_map(resolve)
        .filter(|a| {
            a.as_dict()
                .ok()
                .and_then(|d| d.get(b"Subtype").ok())
                .and_then(|s| s.as_name().ok())
                == Some(b"Link".as_slice())
        })
        .count()
}

/// review-T5 L5: the editor lists a file's links as link objects; a Save made only of text
/// changes therefore means the user deleted every link, and the links must not come back (the
/// L7 rule of an empty edit).
#[test]
fn l5_a_text_only_save_keeps_no_link_the_user_deleted() {
    let Some(t) = E2e::new("l5_links") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    let link = d.add(
        "<< /Type /Annot /Subtype /Link /Rect [72 600 200 620] /Border [0 0 0] \
         /A << /S /URI /URI (https://example.com/) >> >>",
    );
    d.page(
        PageSpec::new(
            b"BT /F1 12 Tf 72 700 Td (Linked page) Tj ET",
            &format!("/Font << /F1 {f} 0 R >>"),
        )
        .with(&format!("/Annots [{link} 0 R]")),
    );
    let src = t.file("links.pdf", &d.build());
    assert_eq!(link_count(&src, 0), 1, "the source has a link");
    let edit = t.edit(&src, 0, 0, "Linked page", "Linked pages");
    let saved = t.save(&[(&src, "1-z")], vec![edit]).expect("L5 save");
    t.assert_saved(&saved.path, &[(&src, 0, 0, "Linked page", "Linked pages")]);
    assert_eq!(link_count(&saved.path, 0), 0, "the deleted link came back");
}
