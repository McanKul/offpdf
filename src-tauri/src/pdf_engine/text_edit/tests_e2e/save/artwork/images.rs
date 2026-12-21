//! Reordering a photo changes where its Do paints, not the image resource.
//! Inspect again after every save: old locators must never be used as IDs
//! for a later revision of the document.
use super::{
    combined, image_streams, mixed, multi_anchor_page, page_parts, pixels, refused, sample,
    DocBuilder, E2e, PageSpec, Raster, HELVETICA,
};
use crate::pdf_engine::text_edit::dto::PageTextDto;
use serde_json::json;
use std::path::Path;

const RGB_PIXEL: &str =
    "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8";

fn order(page: &PageTextDto, kinds: &[&str]) {
    assert_eq!(page.artwork.len(), kinds.len(), "{:?}", page.artwork);
    for (rank, (item, &kind)) in page.artwork.iter().zip(kinds).enumerate() {
        assert_eq!(item.stack, page.artwork[0].stack);
        assert_eq!((item.rank, item.kind.as_str()), (rank as u32, kind));
        if kind == "image" {
            let [id] = item.members.as_slice() else {
                panic!("{item:?}")
            };
            let image = page.images.iter().find(|i| &i.locator == id).unwrap();
            assert_eq!(image.rect, item.rect);
            assert!(image.movable);
        }
    }
}

// Count dark letter pixels inside the photo, not the white paper. Checking
// an area rather than a particular stem keeps this independent of hinting.
fn visible_ink(r: &Raster) -> usize {
    (24..58)
        .flat_map(|x| (63..94).map(move |y| sample(r, x, y)))
        .filter(|&[r, g, b]| r < 80 && g < 80 && b < 80)
        .count()
}

#[test]
fn native_artwork_photo_crosses_edited_text_and_can_go_back_after_reopen_without_vectors() {
    let Some(t) = E2e::new("artwork_photo_text_roundtrip") else {
        return;
    };
    let mut d = DocBuilder::new();
    let font = d.add(HELVETICA);
    let img = d.b.add_stream(RGB_PIXEL, &[0, 255, 255]);
    d.page(
        PageSpec::new(
            b"q 52 0 0 68 10 42 cm /Photo Do Q BT /F1 30 Tf 24 66 Td (Draft) Tj ET",
            &format!("/Font << /F1 {font} 0 R >> /XObject << /Photo {img} 0 R >>"),
        )
        .media(Some("[0 0 200 180]")),
    );
    let original = d.build();
    let src = t.file("caption.pdf", &original);
    let (fp, page) = t.page(&src, 0);
    order(&page, &["image", "text"]);
    assert!(visible_ink(&pixels(&t, &src)) > 20);
    let swap = |p: &PageTextDto| {
        json!([
            {"locator":p.artwork[0].locator, "rank":1},
            {"locator":p.artwork[1].locator, "rank":0}
        ])
    };
    let covered = mixed(&t, &src, &fp, swap(&page), None);
    let (next_fp, next) = t.page(&covered, 0);
    order(&next, &["text", "image"]);
    assert_eq!(next.runs[0].text, "Final");
    assert_eq!(next.artwork[0].members, [next.runs[0].id.clone()]);
    let raster = pixels(&t, &covered);
    assert_eq!(visible_ink(&raster), 0);
    assert_eq!(sample(&raster, 30, 80), [0, 255, 255]);
    assert_eq!(image_streams(&covered), image_streams(&src));

    let revealed = combined(
        &t,
        &covered,
        &next_fp,
        swap(&next),
        None,
        Some(("Final", "Draft")),
    );
    let (_, last) = t.page(&revealed, 0);
    order(&last, &["image", "text"]);
    assert_eq!(last.runs[0].text, "Draft");
    assert!(visible_ink(&pixels(&t, &revealed)) > 20);
    assert_eq!(image_streams(&revealed), image_streams(&src));
    assert_eq!(std::fs::read(&src).unwrap(), original);
}

fn photos() -> Vec<u8> {
    let mut d = DocBuilder::new();
    let red = d.b.add_stream(RGB_PIXEL, &[255, 0, 0]);
    let blue = d.b.add_stream(RGB_PIXEL, &[0, 0, 255]);
    d.page(
        PageSpec::new(
            b"q 90 0 0 80 20 40 cm /Red Do Q q 90 0 0 80 60 70 cm /Blue Do Q",
            &format!("/XObject << /Red {red} 0 R /Blue {blue} 0 R >>"),
        )
        .media(Some("[0 0 200 180]")),
    );
    d.build()
}

fn check_swapped_photos(t: &E2e, path: &Path, moved: bool) {
    let (_, page) = t.page(path, 0);
    order(&page, &["image", "image"]);
    let [blue, red] = page.artwork.as_slice() else {
        unreachable!()
    };
    assert_ne!(blue.members, red.members);
    assert_eq!(page.images.len(), 2);
    assert_eq!((blue.rect.x, blue.rect.y), (60., 70.));
    let expected_red = if moved { (40., 30.) } else { (20., 40.) };
    assert!((red.rect.x - expected_red.0).abs() < 1e-7);
    assert!((red.rect.y - expected_red.1).abs() < 1e-7);
    // Decoded streams and their associations must both survive, not just
    // the count of operators or a display list that swaps their labels.
    assert_eq!(image_streams(path), vec![vec![0, 0, 255], vec![255, 0, 0]]);
    let parts = page_parts(path, 0);
    let program = std::str::from_utf8(&parts[0]).unwrap();
    assert_eq!(program.matches("/Blue Do").count(), 1);
    assert_eq!(program.matches("/Red Do").count(), 1);
    assert!(program.find("/Blue Do").unwrap() < program.find("/Red Do").unwrap());
    let after = pixels(t, path);
    assert_eq!(sample(&after, 92, 90), [255, 0, 0]);
    assert_eq!(sample(&after, 140, 110), [0, 0, 255]);
    let (inside, outside) = if moved { (125, 24) } else { (24, 125) };
    assert_eq!(sample(&after, inside, 55), [255, 0, 0]);
    assert_eq!(sample(&after, outside, 55), [255, 255, 255]);
}

#[test]
fn native_artwork_swaps_two_photos_with_and_without_a_simultaneous_translation() {
    let Some(t) = E2e::new("artwork_two_photos") else {
        return;
    };
    let original = photos();
    let src = t.file("photos.pdf", &original);
    let (fp, page) = t.page(&src, 0);
    order(&page, &["image", "image"]);
    let red = &page.artwork[0];
    let blue = &page.artwork[1];
    assert_ne!(red.members, blue.members);
    assert_eq!(sample(&pixels(&t, &src), 92, 90), [0, 0, 255]);
    let swap = json!([
        {"locator":blue.locator,"rank":0},
        {"locator":red.locator,"rank":1}
    ]);
    let out = combined(&t, &src, &fp, swap.clone(), None, None);
    check_swapped_photos(&t, &out, false);
    let moved = json!({
        "kind":"sourceImage","pageIndex":0,"sourcePageIndex":0,"sourceFingerprint":fp,
        "locator":red.members[0],"rect":{"x":40,"y":30,"w":90,"h":80},
        "move":{"x":20,"y":-10}
    });
    let out = combined(&t, &src, &fp, swap, Some(moved), None);
    check_swapped_photos(&t, &out, true);
    assert_eq!(std::fs::read(&src).unwrap(), original);
}

#[test]
fn native_artwork_swaps_two_uses_of_the_same_photo_across_text_and_vectors() {
    let Some(t) = E2e::new("artwork_shared_photos") else {
        return;
    };
    let src = t.file("spread.pdf", &multi_anchor_page("Draft"));
    let (fp, page) = t.page(&src, 0);
    order(&page, &["rectangle", "image", "text", "image", "line"]);
    let [shape, left, title, right, line] = page.artwork.as_slice() else {
        unreachable!()
    };
    let changes = json!([
        {"locator":right.locator,"rank":1},
        {"locator":shape.locator,"rank":2,"fill":"#00ff00"},
        {"locator":line.locator,"rank":0},
        {"locator":title.locator,"rank":3},
        {"locator":left.locator,"rank":4}
    ]);
    let out = mixed(&t, &src, &fp, changes, None);
    let (_, result) = t.page(&out, 0);
    order(&result, &["line", "image", "rectangle", "text", "image"]);
    assert_eq!(result.artwork[1].rect, right.rect);
    assert_eq!(result.artwork[4].rect, left.rect);
    assert_ne!(result.artwork[1].members, result.artwork[4].members);
    assert_eq!(result.artwork[3].members, [result.runs[0].id.clone()]);
    assert_eq!(image_streams(&out), vec![vec![0, 0, 255]]);
    let after = pixels(&t, &out);
    assert_eq!(sample(&after, 35, 40), [0, 0, 255]);
    assert_eq!(sample(&after, 140, 40), [0, 255, 0]);
    assert_eq!(sample(&after, 35, 81), [0, 0, 255]);
    assert_eq!(sample(&after, 140, 81), [0, 0, 255]);
    assert_eq!(sample(&after, 95, 81), [255, 255, 0]);
}

#[test]
fn native_artwork_rejects_reversing_two_text_objects_even_with_an_image_move() {
    let Some(t) = E2e::new("artwork_crossed_captions") else {
        return;
    };
    let mut d = DocBuilder::new();
    let font = d.add(HELVETICA);
    let img = d.b.add_stream(RGB_PIXEL, &[0, 255, 255]);
    d.page(
        PageSpec::new(
            b"BT /F1 14 Tf 20 140 Td (North) Tj ET q 52 0 0 68 10 42 cm /Photo Do Q \
          BT /F1 14 Tf 20 20 Td (South) Tj ET",
            &format!("/Font << /F1 {font} 0 R >> /XObject << /Photo {img} 0 R >>"),
        )
        .media(Some("[0 0 200 180]")),
    );
    let src = t.file("text-order.pdf", &d.build());
    let (fp, page) = t.page(&src, 0);
    order(&page, &["text", "image", "text"]);
    let [north, image, south] = page.artwork.as_slice() else {
        unreachable!()
    };
    // All ranks are unique, and the image really changes its position.
    // Reject the whole request instead of silently ignoring the text swap.
    let bad = json!([
        {"locator":north.locator,"rank":2},
        {"locator":image.locator,"rank":0},
        {"locator":south.locator,"rank":1}
    ]);
    refused(&t, &src, &fp, bad);
}

#[test]
fn native_artwork_compact_photo_keeps_tokens_separate_and_later_part_editable() {
    let Some(t) = E2e::new("artwork_compact") else {
        return;
    };
    let mut d = DocBuilder::new();
    let font = d.add(HELVETICA);
    let img = d.b.add_stream(RGB_PIXEL, &[0, 255, 255]);
    let head = b"BT /F1 14 Tf 20 120 Td (Heading) Tj ET/Photo Do";
    let tail = b"BT /F1 12 Tf 18 30 Td (Draft) Tj ET";
    d.page(
        PageSpec::parts(
            &[head, tail],
            &format!("/Font << /F1 {font} 0 R >> /XObject << /Photo {img} 0 R >>"),
        )
        .media(Some("[0 0 200 180]")),
    );
    let src = t.file("compact.pdf", &d.build());
    let (fp, page) = t.page(&src, 0);
    assert_eq!(page.artwork.len(), 2);
    let swap = json!([
        {"locator":page.artwork[0].locator, "rank":1},
        {"locator":page.artwork[1].locator, "rank":0}
    ]);
    let out = combined(&t, &src, &fp, swap, None, Some(("Draft", "Approved")));
    let parts = page_parts(&out, 0);
    assert_eq!(
        parts[0],
        b"/Photo Do BT /F1 14 Tf 20 120 Td (Heading) Tj ET"
    );
    assert_eq!(image_streams(&src), image_streams(&out));
    let (_, saved) = t.page(&out, 0);
    order(&saved, &["image", "text"]);
    assert_eq!(saved.runs[1].text, "Approved");
}

#[test]
fn native_artwork_second_part_order_survives_a_growing_first_part_and_inherited_text_state() {
    let Some(t) = E2e::new("artwork_split_contents") else {
        return;
    };
    let mut d = DocBuilder::new();
    let font = d.add(HELVETICA);
    let img = d.b.add_stream(RGB_PIXEL, &[0, 255, 255]);
    let title = "BT /F1 12 Tf 18 145 Td (Draft) Tj ET\n";
    let photo = "q 80 0 0 64 30 42 cm /Photo Do Q";
    let vector = "q 1 0 0 rg 55 50 90 40 re f Q";
    // Bare BT/ET changes the font size from 12 to 24. That change is
    // observable by later text, but never by this rectangle or this photo.
    let label = "BT /F1 24 Tf 20 88 Td (Anchor) Tj ET";
    let body = format!(
        "% body start\n{photo}\n% before block\n{vector}\n% after block\n{label}\n% body end\n"
    );
    d.page(
        PageSpec::parts(
            &[title.as_bytes(), body.as_bytes()],
            &format!("/Font << /F1 {font} 0 R >> /XObject << /Photo {img} 0 R >>"),
        )
        .media(Some("[0 0 200 180]")),
    );
    let src = t.file("parts.pdf", &d.build());
    let (fp, page) = t.page(&src, 0);
    order(&page, &["image", "rectangle", "text"]);
    let swap = json!([
        {"locator":page.artwork[0].locator,"rank":2},
        {"locator":page.artwork[2].locator,"rank":0}
    ]);
    // The new caption changes every *joined* offset in part 2, not the
    // part-local byte offsets. Both requests refer to the original file.
    let out = combined(&t, &src, &fp, swap, None, Some(("Draft", "Approved")));
    let parts = page_parts(&out, 0);
    assert_eq!(parts.len(), 2);
    assert!(parts[0].len() > title.len());
    let expected = format!(
        "% body start\n{label}\n% before block\n{vector}\n% after block\n{photo}\n% body end\n"
    );
    assert_eq!(std::str::from_utf8(&parts[1]).unwrap(), expected);
    let (_, saved) = t.page(&out, 0);
    order(&saved, &["text", "rectangle", "image"]);
    let (_, run) = t.run(&out, 0, "Anchor");
    assert_eq!(run.metrics.unwrap().effective_size, 24.);
    assert_eq!(image_streams(&src), image_streams(&out));
    assert_eq!(sample(&pixels(&t, &src), 65, 65), [255, 0, 0]);
    let rendered = pixels(&t, &out);
    assert_eq!(sample(&rendered, 65, 65), [0, 255, 255]);
    assert_eq!(sample(&rendered, 121, 65), [255, 0, 0]);
}

#[test]
fn native_artwork_reorders_the_new_png_program_including_its_transparency() {
    let Some(t) = E2e::new("artwork_order_replace") else {
        return;
    };
    let src = t.file("replace.pdf", &photos());
    let (fp, page) = t.page(&src, 0);
    order(&page, &["image", "image"]);
    let red = &page.artwork[0];
    let (file, asset) = super::super::pictures::png(&t);
    let replacement = json!({
        "kind":"sourceImage", "pageIndex":0, "sourcePageIndex":0, "sourceFingerprint":fp,
        "locator":red.members[0], "rect":red.rect, "effects":{"replacement":asset}
    });
    let swap = json!([
        {"locator":red.locator, "rank":1},
        {"locator":page.artwork[1].locator, "rank":0}
    ]);
    let out = combined(&t, &src, &fp, swap, Some(replacement), None);
    let rgba = image::open(&file).unwrap();
    let streams = image_streams(&out);
    assert_eq!(streams.len(), 3);
    assert!(streams.contains(&vec![0, 0, 255]));
    assert!(streams.contains(&rgba.to_rgb8().into_raw()));
    assert!(streams.contains(&rgba.to_rgba8().pixels().map(|p| p.0[3]).collect()));
    let parts = page_parts(&out, 0);
    let program = std::str::from_utf8(&parts[0]).unwrap();
    assert!(!program.contains("/Red Do"));
    assert_eq!(program.matches(" Do").count(), 2);
    assert!(program.split_once("/Blue Do").unwrap().1.contains(" Do"));
    let rendered = pixels(&t, &out);
    // In the overlap, the PNG's partially transparent color must be
    // composited *over* blue, not hidden underneath or matted on white.
    let [r, g, b] = sample(&rendered, 92, 90);
    assert!(r < g && g < 90 && b > 170 && b < 255, "{r},{g},{b}");
    assert_eq!(sample(&rendered, 140, 110), [0, 0, 255]);
}
