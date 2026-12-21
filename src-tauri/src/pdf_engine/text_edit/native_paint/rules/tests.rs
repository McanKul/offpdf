use crate::pdf_engine::text_edit::{
    engines::RunOpts,
    native_paint::{inspect, plan, NativePaintEdit, NativeRect},
    poppler::render_page,
    service,
    testkit::producers::{helvetica_page, DocBuilder, PageSpec, HELVETICA},
    tests_e2e::{page_parts, E2e},
    tests_plan::{ctx, model},
};
use serde_json::json;

#[test]
fn tagged_rule_requires_one_explicit_structure_id_and_a_plain_fill() {
    for source in [
        "/Table BMC 30 30 80 1 re f EMC",
        "/Table << /MCID 2 /ActualText (alt) >> BDC 30 30 80 1 re f EMC",
        "/Table << /MCID 2 /OC true >> BDC 30 30 80 1 re f EMC",
        "/Table << /MCID 0.5 >> BDC 30 30 80 1 re f EMC",
        "/OC << /MCID 2 >> BDC 30 30 80 1 re f EMC",
        "/Span << /MCID 2 >> BDC 30 30 80 1 re f EMC",
        "/P BMC /Table << /MCID 2 >> BDC 30 30 80 1 re f EMC EMC",
        "/TH << /MCID 2 >> BDC 30 30 80 1 re S EMC",
        "/TH << /MCID 2 >> BDC 30 30 80 1 re 60 60 80 1 re f EMC",
        "/TH << /MCID 2 >> BDC 1 0.2 0 1 0 0 cm 30 30 80 1 re f EMC",
        "30 30 60 80 re W n /Table << /MCID 2 >> BDC 30 30 80 1 re f EMC",
        "30 30 60 80 re W n /Table << /MCID 2 >> BDC 90 30 1 30 re f EMC",
    ] {
        let c = ctx(helvetica_page(source.as_bytes()));
        assert!(inspect(&c, &model(&c, 0)).is_empty(), "{source}");
    }
}

#[test]
fn tagged_rule_move_bounds_match_the_writer_and_preserve_the_free_axis() {
    let c = ctx(helvetica_page(
        b"q 20 40 200 220 re W n 10 50 200 170 re W* n
        /Table << /MCID 1 >> BDC 20 200 190 1 re f EMC Q
        /H2 << /MCID 2 >> BDC 20 280 190 1 re f EMC",
    ));
    let m = model(&c, 0);
    let items = inspect(&c, &m);
    let [rule, outside] = items.as_slice() else {
        panic!("expected both rules")
    };
    let clip = rule.move_bounds.unwrap();
    assert_eq!((clip.x, clip.y, clip.w, clip.h), (20., 50., 190., 170.));
    assert!(outside.move_bounds.is_none());
    let allowed = |x, y| {
        let edit = NativePaintEdit {
            locator: rule.locator.clone(),
            rect: Some(NativeRect {
                x,
                y,
                w: rule.rect.w,
                h: rule.rect.h,
            }),
            ..Default::default()
        };
        plan(&c, &m, &[edit]).is_ok()
    };
    // The full-width rule can travel from top to bottom, but shifting even
    // a fraction sideways would hide part of it underneath the shared clip.
    assert!(allowed(20., 50.));
    assert!(allowed(20., 219.));
    assert!(!allowed(19.99, 50.));
    assert!(!allowed(20.01, 50.));
    assert!(!allowed(20., 49.99));
    assert!(!allowed(20., 219.01));
}

#[test]
fn tagged_rule_rectangles_move_without_revealing_the_clipped_bleed_or_losing_tags() {
    let Some(t) = E2e::new("tagged_rules") else {
        return;
    };
    let mut doc = DocBuilder::new();
    let f = doc.add(HELVETICA);
    // Two scales, an inverted Y axis and a shared clip. The right edge
    // projects 0.6 pt outside that clip and is only 0.15 pt wide on paper.
    let program = b"q .5 0 0 -.5 0 180 cm 20 20 240 280 re W* n
        q 1.5 0 0 1.5 20 20 cm 0 0 0 rg
        /H2 << /MCID 1 >> BDC 0 20 160.8 1 re f EMC
        /TH << /MCID 2 >> BDC 10 40 40 10 re f EMC
        /Table << /MCID 3 >> BDC 10 80 100 1 re f 159.8 60 1 60 re f 30 100 1 20 re f EMC
        Q Q BT /F 12 Tf 20 30 Td (Anchor) Tj ET";
    doc.page(
        PageSpec::new(program, &format!("/Font << /F {f} 0 R >>")).media(Some("[0 0 170 180]")),
    );
    let source = doc.build();
    let src = t.file("table.pdf", &source);
    let (fp, dto) = t.page(&src, 0);
    let [head, cell, inner, edge, other] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    assert_eq!(cell.kind, "rectangle");
    for rule in [head, inner, edge, other] {
        assert_eq!(rule.kind, "line");
        assert_eq!(rule.fill.as_deref(), Some("#000000"));
        assert!(rule.stroke.is_none());
    }
    assert_eq!(head.rect.w, 120.);
    assert!((edge.rect.w - 0.15).abs() < 1e-6);
    assert!(edge.copy_path.is_none());
    assert_ne!(head.stack, inner.stack);
    assert_eq!(inner.stack, edge.stack);
    let edits = json!([
        {"locator":head.locator, "rect":{"x":10,"y":64.25,"w":120,"h":0.75}},
        {"locator":inner.locator, "fill":"#00ff00","rect":{"x":20,"y":95,"w":75,"h":0.75}},
        {"locator":edge.locator, "rect":{"x":49.85,"y":80,"w":edge.rect.w,"h":45}}
    ]);
    let proof = service::preview_source_edits(
        &t.cache,
        &t.engines,
        &t.temp_root(),
        src.to_str().unwrap(),
        &fp,
        0,
        &[],
        &[],
        &serde_json::from_value::<Vec<_>>(edits.clone()).unwrap(),
    )
    .unwrap();
    assert!(
        proof.page_problem.is_none() && proof.page_pdf.is_some(),
        "{proof:?}"
    );
    let check = t.preview_file(&proof, "preview.pdf");
    let saved = t
        .save(
            &[(&src, "1-z")],
            vec![json!({
                "kind":"sourcePaint","pageIndex":0,"sourcePageIndex":0,"sourceFingerprint":fp,
                "rect":{"x":0,"y":0,"w":170,"h":180},"artwork":edits
            })],
        )
        .unwrap_or_else(|e| panic!("{e:?}"));
    assert_eq!(std::fs::read(&src).unwrap(), source);
    assert_eq!(page_parts(&check, 0), page_parts(&saved.path, 0));
    t.assert_checks_clean(&saved.path);
    assert_eq!(t.words(&saved.path, 0), "Anchor");
    let text = String::from_utf8(page_parts(&saved.path, 0).concat()).unwrap();
    for marker in [
        "/H2 << /MCID 1 >> BDC",
        "/TH << /MCID 2 >> BDC",
        "/Table << /MCID 3 >> BDC",
        "30 100 1 20 re f",
        "20 20 240 280 re W* n",
    ] {
        assert_eq!(text.matches(marker).count(), 1, "{marker}");
    }
    assert_eq!(text.matches("EMC").count(), 3);
    let (_, reopened) = t.page(&saved.path, 0);
    let [h, c, i, e, o] = reopened.artwork.as_slice() else {
        panic!("{:?}", reopened.artwork)
    };
    assert!((h.rect.y - 64.25).abs() < 1e-5 && (h.rect.w - 120.).abs() < 1e-5);
    assert_eq!((c.rect, o.rect), (cell.rect, other.rect));
    assert_eq!(i.fill.as_deref(), Some("#00ff00"));
    assert!((e.rect.x - 49.85).abs() < 1e-5 && (e.rect.w - 0.15).abs() < 1e-5);
    let pixels = |path: &std::path::Path| {
        render_page(
            &t.engines,
            path,
            1,
            288,
            t.scratch.dir(),
            &RunOpts::default(),
        )
        .unwrap()
    };
    let before = pixels(&src);
    let after = pixels(&saved.path);
    assert!(after.rgb == pixels(&check).rgb);
    let sample = |r: &crate::pdf_engine::text_edit::poppler::Raster, y: u32| {
        let offset = ((r.h - 1 - y) * r.w + 140) as usize * 3;
        r.rgb[offset..offset + 3].to_vec()
    };
    assert_eq!(sample(&before, 438), [0, 0, 0]);
    assert_eq!(sample(&after, 438), [255, 255, 255]);
    assert_eq!(sample(&after, 381), [0, 255, 0]);
    assert_eq!(sample(&before, 258), [255, 255, 255]);
    assert_eq!(sample(&after, 258), [0, 0, 0]);
}
