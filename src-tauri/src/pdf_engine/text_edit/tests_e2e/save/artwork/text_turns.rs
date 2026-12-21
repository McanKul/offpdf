//! Native text turns: the page proof must match Save both in content and
//! rendered pixels, and subsequent text must retain its original baseline.
use super::{page_parts, pixels, DocBuilder, E2e, PageSpec, HELVETICA};
use serde_json::json;

#[test]
fn move_only_ligature_requires_one_exact_reading_copy_and_preserves_it_on_reopen() {
    use crate::pdf_engine::text_edit::reasons::TextReason;
    use crate::pdf_engine::text_edit::testkit::producers::cid_font;
    let Some(t) = E2e::new("move_only_ligature") else {
        return;
    };
    let mut d = DocBuilder::new();
    let font = cid_font(&mut d.b, "ABCDEF+Test", "\u{fb01}x");
    d.page(PageSpec::new(
        b"BT /F1 16 Tf 80 600 Td /Span <</ActualText (fi)>> BDC <0001> Tj EMC \
          0 -40 Td <0002> Tj ET",
        &format!("/Font << /F1 {font} 0 R >>"),
    ));
    let mut src = t.file("ligature.pdf", &d.build());
    let (_, follower) = t.run(&src, 0, "x");
    for step in 1..=2 {
        let (fp, r) = t.run(&src, 0, "fi");
        assert!(r.move_only && !r.editable && r.style.is_none() && r.metrics.is_none());
        assert_eq!(r.reason, Some(TextReason::ActualText));
        let change = json!({"kind":"sourceText","pageIndex":0,"sourcePageIndex":0,
            "rect":r.rect,"runId":r.id,"sourceFingerprint":fp,"originalText":"fi",
            "text":"fi","style":{},"move":{"x":5,"y":0}});
        let prove = |input| t.preview_with(&src, 0, &fp, &[serde_json::from_value(input).unwrap()]);
        for (field, value) in [
            ("text", json!("x")),
            ("text", json!("")),
            ("style", json!({"turn":1})),
            ("style", json!({"fill":"#ff0000"})),
            ("style", json!({"sizePt":18})),
        ] {
            let mut changed = change.clone();
            changed[field] = value;
            let proof = prove(changed);
            assert!(proof.page_pdf.is_none());
            assert_eq!(proof.verdicts[0].reason, Some(TextReason::ActualText));
        }
        let proof = prove(change.clone());
        assert!(proof.page_pdf.is_some(), "{proof:?}");
        let preview = t.preview_file(&proof, &format!("proof-{step}.pdf"));
        let saved = t.save(&[(&src, "1-z")], vec![change]).unwrap();
        t.assert_checks_clean(&saved.path);
        assert_eq!(page_parts(&preview, 0), page_parts(&saved.path, 0));
        assert_eq!(t.words(&saved.path, 0), "fix");
        let (_, moved) = t.run(&saved.path, 0, "fi");
        assert!(moved.move_only && !moved.editable);
        assert_eq!(moved.origin.x, 80. + f64::from(step) * 5.);
        assert_eq!(t.run(&saved.path, 0, "x").1.origin, follower.origin);
        src = saved.path;
    }
}

#[test]
fn move_only_ligature_rejects_different_shared_or_ambiguous_labels() {
    use crate::pdf_engine::text_edit::testkit::producers::cid_font;
    let Some(t) = E2e::new("move_only_labels") else {
        return;
    };
    for (n, body) in [
        "/Span <</ActualText (xy)>> BDC <0001> Tj EMC",
        "/Span <</ActualText (fi)>> BDC <0001> Tj <0002> Tj EMC",
        "/Span <</E (fi)>> BDC <0001> Tj EMC",
        "/Span <</ActualText (fi) /E (more)>> BDC <0001> Tj EMC",
    ]
    .iter()
    .enumerate()
    {
        let mut d = DocBuilder::new();
        let f = cid_font(&mut d.b, "ABCDEF+Test", "\u{fb01}x");
        d.page(PageSpec::new(
            format!("BT /F1 16 Tf 80 600 Td {body} ET").as_bytes(),
            &format!("/Font << /F1 {f} 0 R >>"),
        ));
        let src = t.file(&format!("guard-{n}.pdf"), &d.build());
        let (_, run) = t.run(&src, 0, "fi");
        assert!(!run.move_only && !run.editable);
    }
}

#[test]
fn original_text_turns_and_moves_around_its_displaced_baseline() {
    let Some(t) = E2e::new("native_text_turns") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    d.page(PageSpec::new(
        b"q BT /F1 80 Tf 44 192 Td (Orbit) Tj /F1 12 Tf 0 -96 Td (Follower) Tj ET Q",
        &format!("/Font << /F1 {f} 0 R >>"),
    ));
    let original = d.build();
    let src = t.file("orbit.pdf", &original);
    let (fp, run) = t.run(&src, 0, "Orbit");
    let (_, follower) = t.run(&src, 0, "Follower");
    // The second translation still starts from the original source locator.
    for (turn, x, y, dir) in [
        (1, 276., 400., (0., -1.)),
        (1, 320., 428., (0., -1.)),
        (2, 276., 400., (-1., 0.)),
        (3, 276., 400., (0., 1.)),
    ] {
        let mut change = t.edit_styled(&src, 0, 0, "Orbit", "Orbit", json!({"turn":turn}));
        change["move"] = json!({"x":x - run.origin.x,"y":y - run.origin.y});
        let input = serde_json::from_value(change.clone()).unwrap();
        let proof = t.preview_with(&src, 0, &fp, &[input]);
        assert!(
            proof.page_problem.is_none() && proof.verdicts[0].ok && proof.page_pdf.is_some(),
            "turn {turn}: {proof:?}"
        );
        let rect = proof.verdicts[0].new_rect.unwrap();
        let (w, h) = if turn == 2 {
            (run.rect.w, run.rect.h)
        } else {
            (run.rect.h, run.rect.w)
        };
        assert!((rect.w - w).abs() < 0.01 && (rect.h - h).abs() < 0.01);
        let preview = t.preview_file(&proof, &format!("turn-{}.pdf", t.next()));
        let saved = t
            .save(&[(&src, "1-z")], vec![change])
            .unwrap_or_else(|e| panic!("turn {turn}: {e} {:?}", e.details));
        t.assert_checks_clean(&saved.path);
        assert_eq!(page_parts(&preview, 0), page_parts(&saved.path, 0));
        assert!(pixels(&t, &preview).rgb == pixels(&t, &saved.path).rgb);
        let words = t.words(&saved.path, 0);
        assert_eq!(words.matches("Orbit").count(), 1, "{words}");
        assert_eq!(words.matches("Follower").count(), 1, "{words}");
        let (_, after) = t.run(&saved.path, 0, "Orbit");
        assert_eq!((after.dir.x, after.dir.y), dir);
        assert_eq!((after.origin.x, after.origin.y), (x, y));
        for (got, expected) in [after.rect.x, after.rect.y, after.rect.w, after.rect.h]
            .into_iter()
            .zip([rect.x, rect.y, rect.w, rect.h])
        {
            assert!((got - expected).abs() < 0.01);
        }
        let (_, other) = t.run(&saved.path, 0, "Follower");
        assert_eq!(other.origin, follower.origin);
        assert_eq!(other.dir, follower.dir);
        assert_eq!(other.rect, follower.rect);

        // Reinspect the new fingerprint. The rotation is now in the text
        // matrix, not in style.turn; replacing the word must not apply it twice.
        assert!(after.editable, "{:?}", after.reason);
        let revised = t.edit(&saved.path, 0, 0, "Orbit", "Orbits");
        let proof = t.preview(&saved.path, 0, &[("Orbit", "Orbits", Default::default())]);
        assert!(proof.page_pdf.is_some(), "turn {turn}: {proof:?}");
        let second_preview = t.preview_file(&proof, &format!("reopen-{}.pdf", t.next()));
        let second = t.save(&[(&saved.path, "1-z")], vec![revised]).unwrap();
        t.assert_checks_clean(&second.path);
        assert_eq!(page_parts(&second_preview, 0), page_parts(&second.path, 0));
        assert!(pixels(&t, &second_preview).rgb == pixels(&t, &second.path).rgb);
        let (_, edited) = t.run(&second.path, 0, "Orbits");
        assert!(edited.editable);
        assert_eq!(edited.origin, after.origin);
        assert_eq!(edited.dir, after.dir);
        assert_eq!(t.run(&second.path, 0, "Follower").1.rect, follower.rect);
        assert_eq!(t.words(&second.path, 0).matches("Orbits").count(), 1);
    }
    assert_eq!(std::fs::read(src).unwrap(), original);
}

#[test]
fn text_turns_on_an_existing_cropped_pdf_use_the_actual_baseline() {
    let Some(t) = E2e::new("source_text_turns") else {
        return;
    };
    // No prior OffPDF edit or marker. The displayed line faces backwards
    // after composing its unequal axes with the page's own clockwise turn.
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    d.page(
        PageSpec::new(
            b"BT /F1 16 Tf 90 Tz 0 -1.5 1 0 250 620 Tm (Blue sky) Tj ET",
            &format!("/Font << /F1 {f} 0 R >>"),
        )
        .with("/Rotate 90 /CropBox [20 35 580 720]"),
    );
    let src = t.file("backwards.pdf", &d.build());
    let (fp, run) = t.run(&src, 0, "Blue sky");
    assert!(run.editable, "{:?}", run.reason);
    assert_eq!((run.dir.x, run.dir.y), (0., -1.));
    let mut edit = t.edit_styled(&src, 0, 0, "Blue sky", "Night sky", json!({"sizePt":18}));
    edit["move"] = json!({"x":12, "y":-7});
    let input = serde_json::from_value(edit.clone()).unwrap();
    let proof = t.preview_with(&src, 0, &fp, &[input]);
    assert!(proof.page_pdf.is_some(), "{proof:?}");
    let preview = t.preview_file(&proof, "backwards-check.pdf");
    let saved = t.save(&[(&src, "1-z")], vec![edit]).unwrap();
    assert_eq!(page_parts(&preview, 0), page_parts(&saved.path, 0));
    let (_, revised) = t.run(&saved.path, 0, "Night sky");
    assert!(revised.editable);
    assert_eq!(revised.dir, run.dir);
    assert_eq!((revised.origin.x, revised.origin.y), (262., 613.));
    assert_eq!(t.words(&saved.path, 0), "Nightsky");
}

#[test]
fn angled_text_edits_survive_reopening_without_shifting_the_next_line() {
    let Some(t) = E2e::new("angled_text") else {
        return;
    };
    for angle in [15.0_f64, -32., 135.] {
        let (s, c) = angle.to_radians().sin_cos();
        let content = format!(
            "BT /F1 16 Tf 90 Tz 80 TL {c:.9} {s:.9} {:.9} {c:.9} 280 400 Tm (Blue sky) Tj (Follower) ' ET",
            -s
        );
        let mut d = DocBuilder::new();
        let f = d.add(HELVETICA);
        d.page(PageSpec::new(
            content.as_bytes(),
            &format!("/Font << /F1 {f} 0 R >>"),
        ));
        let src = t.file(&format!("angle-{angle}.pdf"), &d.build());
        let (_, original) = t.run(&src, 0, "Blue sky");
        let (_, follower) = t.run(&src, 0, "Follower");
        assert!(original.editable, "{angle}: {:?}", original.reason);
        assert!((original.dir.x - c).abs() < 1e-6 && (original.dir.y - s).abs() < 1e-6);
        let mut path = src;
        for (from, to) in [("Blue sky", "Night sky"), ("Night sky", "Starlight")] {
            let (fp, run) = t.run(&path, 0, from);
            assert!(run.editable, "{angle}: {:?}", run.reason);
            let mut edit = t.edit(&path, 0, 0, from, to);
            // Exercise Tm restoration before a quote sharing the text state, then
            // a plain text replacement on the fresh snapshot.
            if from == "Blue sky" {
                edit["move"] = json!({"x":12, "y":-7});
            }
            let input = serde_json::from_value(edit.clone()).unwrap();
            let proof = t.preview_with(&path, 0, &fp, &[input]);
            assert!(proof.page_pdf.is_some(), "{angle} {from}: {proof:?}");
            let preview = t.preview_file(&proof, &format!("angled-{}.pdf", t.next()));
            let saved = t
                .save(&[(&path, "1-z")], vec![edit])
                .unwrap_or_else(|e| panic!("{angle} {from}: {e} {:?}", e.details));
            t.assert_checks_clean(&saved.path);
            assert_eq!(page_parts(&preview, 0), page_parts(&saved.path, 0));
            assert!(pixels(&t, &preview).rgb == pixels(&t, &saved.path).rgb);
            let (_, after) = t.run(&saved.path, 0, to);
            assert!(after.editable, "{angle}: {:?}", after.reason);
            assert!((after.dir.x - c).abs() < 1e-6 && (after.dir.y - s).abs() < 1e-6);
            assert_eq!((after.origin.x, after.origin.y), (292., 393.));
            let (_, other) = t.run(&saved.path, 0, "Follower");
            assert_eq!(other.origin, follower.origin);
            assert_eq!(other.dir, follower.dir);
            assert_eq!(other.rect, follower.rect);
            path = saved.path;
        }
    }
}

#[test]
fn original_text_turns_a_paragraph_without_moving_the_next_quote() {
    let Some(t) = E2e::new("native_paragraph_turn") else {
        return;
    };
    let mut d = DocBuilder::new();
    let f = d.add(HELVETICA);
    d.page(PageSpec::new(
        b"BT /F1 16 Tf 72 640 Td 40 TL (North) Tj (South) ' (Follower) ' ET",
        &format!("/Font << /F1 {f} 0 R >>"),
    ));
    let src = t.file("paragraph.pdf", &d.build());
    let (fp, follower) = t.run(&src, 0, "Follower");
    let mut changes = Vec::new();
    for (row, dx, dy) in [("North", 178, -180), ("South", 138, -140)] {
        let mut edit = t.edit_styled(&src, 0, 0, row, row, json!({"turn":1}));
        edit["move"] = json!({"x":dx, "y":dy});
        changes.push(edit);
    }
    let inputs: Vec<_> = changes
        .iter()
        .map(|o| serde_json::from_value(o.clone()).unwrap())
        .collect();
    let proof = t.preview_with(&src, 0, &fp, &inputs);
    assert!(proof.page_pdf.is_some(), "{proof:?}");
    let preview = t.preview_file(&proof, "preview.pdf");
    let output = t.save(&[(&src, "1-z")], changes).unwrap();
    assert_eq!(page_parts(&preview, 0), page_parts(&output.path, 0));
    for (row, x) in [("North", 250.), ("South", 210.)] {
        let (_, run) = t.run(&output.path, 0, row);
        assert_eq!((run.origin.x, run.origin.y), (x, 460.));
        assert_eq!((run.dir.x, run.dir.y), (0., -1.));
    }
    let (_, after) = t.run(&output.path, 0, "Follower");
    assert_eq!(after.rect, follower.rect);
    assert_eq!(after.origin, follower.origin);
}
