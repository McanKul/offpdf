//! Paragraph detection on synthetic page DTOs. The grouping cases mirror the canvas's own tests
//! (`sourceBlocks.test.ts`, `compoundParagraph.test.ts`), so the port keeps their behaviour.

use super::rows::marker_len;
use super::*;
use crate::pdf_engine::text_edit::dto::{
    FaceOptionDto, FacesDto, RunMetricsDto, RunStyleDto, VecDto,
};
use crate::pdf_engine::text_edit::reasons::{Face, TextReason};
use crate::pdf_engine::text_edit::runs::SpaceMode;
use ParagraphCapability::{Edit, Inspect, Move};
use ParagraphConfidence::{High, Low};

fn option() -> FaceOptionDto {
    FaceOptionDto {
        available: true,
        surface: vec!["body".into()],
    }
}

/// An editable line `w` points wide whose baseline starts at (`x`, `y`).
fn line(id: &str, order: u32, x: f64, y: f64, w: f64, text: &str) -> TextRunDto {
    let chars = text.chars().count().max(1) as f64;
    TextRunDto {
        id: id.into(),
        order,
        line: order,
        text: text.into(),
        rect: RectDto {
            x,
            y: y - 3.0,
            w,
            h: 12.0,
        },
        origin: VecDto { x, y },
        dir: VecDto { x: 1.0, y: 0.0 },
        ascent: 9.0,
        descent: 3.0,
        caret_offsets: (0..=text.chars().count())
            .map(|i| w * i as f64 / chars)
            .collect(),
        editable: true,
        move_only: false,
        reason: None,
        metrics: Some(RunMetricsDto {
            surface: vec!["body".into()],
            tf_size: 12.0,
            effective_size: 12.0,
            char_spacing: 0.0,
            word_spacing: 0.0,
            h_scale: 1.0,
            text_to_user: 1.0,
            letter_spacing_pt: 0.0,
            space_mode: SpaceMode::Glyph,
            kern_space: -250.0,
            original_width: w,
            visible_extent: 500.0,
            next_obstacle: None,
        }),
        style: Some(RunStyleDto {
            fill: Some("#000000".into()),
            size_changeable: true,
            colour_changeable: true,
            face: Face::Regular,
            faces: FacesDto {
                regular: option(),
                bold: option(),
                italic: option(),
                bold_italic: option(),
            },
        }),
        substituted: false,
    }
}

/// `compoundParagraph.test.ts`'s `run`: the id is the order, baselines 16 pt apart.
fn run(order: u32, row: f64, x: f64, w: f64, text: &str) -> TextRunDto {
    line(&order.to_string(), order, x, 500.0 - 16.0 * row, w, text)
}

/// The same in a 10 pt monospaced face.
fn mono(order: u32, row: f64, x: f64, w: f64, text: &str) -> TextRunDto {
    let mut r = run(order, row, x, w, text);
    if let Some(m) = r.metrics.as_mut() {
        m.effective_size = 10.0;
        m.surface = vec!["code".into()];
    }
    r
}

fn refused(mut r: TextRunDto, reason: TextReason) -> TextRunDto {
    r.editable = false;
    r.reason = Some(reason);
    r.metrics = None;
    r.style = None;
    r
}

/// Turns a page so its baselines run along `dir`.
fn along(runs: &[TextRunDto], dir: (f64, f64)) -> Vec<TextRunDto> {
    runs.iter()
        .map(|r| {
            let (x, y) = (r.origin.x, r.origin.y);
            TextRunDto {
                dir: VecDto { x: dir.0, y: dir.1 },
                origin: VecDto {
                    x: x * dir.0 - y * dir.1,
                    y: y * dir.0 + x * dir.1,
                },
                ..r.clone()
            }
        })
        .collect()
}

fn detect0(runs: &[TextRunDto]) -> Vec<ParagraphDto> {
    detect(runs, &[], 0, false)
}

fn ids(found: &[ParagraphDto]) -> Vec<Vec<&str>> {
    found
        .iter()
        .map(|p| p.lines.iter().map(String::as_str).collect())
        .collect()
}

/// Every unit (or lone candidate) as the sorted run ids it selects together.
fn selections(found: &[ParagraphDto]) -> Vec<Vec<String>> {
    let mut by: Vec<(String, Vec<String>)> = Vec::new();
    for p in found {
        let key = p.unit.clone().unwrap_or_else(|| p.id.clone());
        match by.iter_mut().find(|(k, _)| *k == key) {
            Some((_, lines)) => lines.extend(p.lines.iter().cloned()),
            None => by.push((key, p.lines.clone())),
        }
    }
    by.into_iter()
        .map(|(_, mut lines)| {
            lines.sort_by_key(|l| l.parse::<u32>().unwrap_or(u32::MAX));
            lines
        })
        .collect()
}

fn has(found: &[Vec<String>], lines: &[&str]) -> bool {
    found
        .iter()
        .any(|s| s.iter().map(String::as_str).eq(lines.iter().copied()))
}

#[test]
fn columns_group_independently_of_stream_order_and_headings_stay_apart() {
    let runs = [
        line("0", 0, 36.0, 453.0, 42.0, "Invoice"),
        line("1", 1, 36.0, 410.0, 42.0, "Invoice"),
        line("3", 2, 195.0, 410.0, 42.0, "Invoice"),
        line("2", 3, 36.0, 395.0, 42.0, "Invoice"),
        line("4", 4, 195.0, 395.0, 42.0, "Invoice"),
        line("5", 5, 36.0, 30.0, 42.0, "Invoice"),
    ];
    let found = detect0(&runs);
    assert_eq!(
        ids(&found),
        [vec!["0"], vec!["1", "2"], vec!["3", "4"], vec!["5"]]
    );
    assert!(found
        .iter()
        .all(|p| p.confidence == High && p.capability == Edit && p.reason.is_none()));
    assert_eq!(found[1].id, "1");
    assert_eq!(
        found[1].bounds,
        RectDto {
            x: 36.0,
            y: 392.0,
            w: 42.0,
            h: 27.0
        }
    );
}

#[test]
fn pdf_layers_keep_lines_apart() {
    let runs = [
        line("1", 0, 36.0, 410.0, 42.0, "Invoice"),
        line("2", 1, 36.0, 395.0, 42.0, "Invoice"),
    ];
    let layers = [
        SourceLayerDto {
            name: "Title".into(),
            members: vec!["1".into()],
        },
        SourceLayerDto {
            name: "Title".into(),
            members: vec!["2".into()],
        },
    ];
    assert_eq!(
        ids(&detect(&runs, &layers, 0, false)),
        [vec!["1"], vec!["2"]]
    );
    assert_eq!(ids(&detect0(&runs)), [vec!["1", "2"]]);
}

#[test]
fn lists_other_fonts_hidden_and_refused_lines_do_not_merge() {
    let one = line("1", 0, 36.0, 410.0, 42.0, "Invoice");
    let two = line("2", 1, 36.0, 395.0, 42.0, "Invoice");
    let mut font = two.clone();
    if let Some(m) = font.metrics.as_mut() {
        m.surface = vec!["other".into()];
    }
    let mut colour = two.clone();
    if let Some(s) = colour.style.as_mut() {
        s.fill = Some("#ff0000".into());
    }
    let item = TextRunDto {
        text: "2. Carry a map".into(),
        ..two.clone()
    };
    let nested = refused(two.clone(), TextReason::NestedForm);
    for tail in [item, font, colour, nested] {
        assert_eq!(detect0(&[one.clone(), tail]).len(), 2);
    }
    for hidden in [TextReason::OptionalContent, TextReason::InvisibleText] {
        let found = detect0(&[one.clone(), refused(two.clone(), hidden)]);
        assert_eq!(ids(&found), [vec!["1"]], "{hidden:?} is in no candidate");
    }
    let blank = TextRunDto {
        text: "   ".into(),
        ..two
    };
    assert_eq!(ids(&detect0(&[one, blank])), [vec!["1"]]);
}

#[test]
fn a_refused_line_stays_alone_with_its_own_capability() {
    let one = line("1", 0, 36.0, 410.0, 42.0, "Invoice");
    let two = line("2", 1, 36.0, 395.0, 42.0, "Invoice");
    let found = detect0(&[one.clone(), refused(two.clone(), TextReason::Type3)]);
    assert_eq!(
        (found[1].capability, found[1].reason),
        (Inspect, Some(ParagraphReason::LineRefused))
    );
    assert_eq!(found[1].confidence, High);
    let movable = TextRunDto {
        move_only: true,
        ..refused(two, TextReason::ActualText)
    };
    let found = detect0(&[one, movable]);
    assert_eq!(
        (found[1].capability, found[1].reason),
        (Move, Some(ParagraphReason::LineRefused))
    );
}

fn list() -> Vec<TextRunDto> {
    vec![
        run(0, 0.0, 18.0, 11.0, "3."),
        run(1, 0.0, 34.0, 40.0, "Choose "),
        mono(2, 0.0, 77.0, 24.0, "blue"),
        run(3, 0.0, 101.0, 3.0, "."),
        run(4, 1.0, 36.0, 28.0, "Then"),
        mono(5, 1.0, 67.0, 30.0, "green"),
        run(6, 2.0, 34.0, 80.0, "and finish."),
        run(7, 3.0, 18.0, 11.0, "4."),
        run(8, 3.0, 34.0, 48.0, "Next item"),
    ]
}

#[test]
fn a_hanging_marker_mixed_fonts_and_wraps_form_one_unit_but_not_the_next_item() {
    let mut reversed = list();
    reversed.reverse();
    let found = detect0(&reversed);
    let units = selections(&found);
    assert!(
        has(&units, &["0", "1", "2", "3", "4", "5", "6"]),
        "{units:?}"
    );
    assert!(has(&units, &["7", "8"]), "{units:?}");
    let choose = found
        .iter()
        .find(|p| p.id == "1")
        .map(|p| (p.lines.clone(), p.unit.clone()));
    assert_eq!(choose, Some((vec!["1".to_string()], Some("0".to_string()))));
    assert!(found
        .iter()
        .all(|p| p.confidence == High && p.capability == Edit));
}

#[test]
fn gutters_and_spacing_hold_on_every_baseline_direction() {
    let rows = [
        run(0, 0.0, 20.0, 28.0, "Net"),
        mono(1, 0.0, 50.0, 18.0, "USD"),
        run(2, 0.0, 79.0, 35.0, "North"),
        run(3, 1.0, 20.0, 45.0, "total"),
        run(4, 1.0, 79.0, 39.0, "region"),
        run(5, 2.3, 20.0, 40.0, "Other"),
        mono(6, 2.3, 63.0, 10.0, "ID"),
    ];
    for dir in [(1.0, 0.0), (0.0, -1.0), (0.8, 0.6)] {
        let units = selections(&detect0(&along(&rows, dir)));
        for expected in [&["0", "1", "3"][..], &["2", "4"], &["5", "6"]] {
            assert!(has(&units, expected), "{dir:?}: {units:?}");
        }
    }
}

#[test]
fn a_word_in_a_wider_face_stays_on_its_line_but_a_gutter_does_not() {
    // #167 `list-mixed-fonts.pdf`: Times-Bold "a map" ends 0.63 em before the next Helvetica word.
    let pieces = |gap_em: f64| {
        let next = 36.0 + 40.0 + 24.0 + gap_em * 12.0;
        let rows = [
            run(0, 0.0, 36.0, 40.0, "Carry "),
            mono(1, 0.0, 76.0, 24.0, "a map"),
            run(2, 0.0, next, 60.0, "in the pocket."),
            run(3, 1.0, 36.0, 60.0, "Keep it dry."),
        ];
        selections(&detect0(&rows))
    };
    assert!(
        has(&pieces(0.63), &["0", "1", "2", "3"]),
        "{:?}",
        pieces(0.63)
    );
    assert!(
        !pieces(0.8)
            .iter()
            .any(|s| s.contains(&"2".to_string()) && s.len() > 1),
        "{:?}",
        pieces(0.8)
    );
}

#[test]
fn measured_hanging_indents_are_not_a_ledger() {
    let first = TextRunDto {
        caret_offsets: vec![0.0, 6.0, 9.0, 16.0],
        ..run(0, 0.0, 20.0, 89.0, "1. In the garden")
    };
    let rows = [
        first,
        run(1, 1.0, 36.0, 65.0, "more text"),
        run(2, 2.0, 20.0, 9.0, "2."),
        run(3, 2.0, 42.0, 38.0, "A pear"),
        run(4, 3.0, 20.0, 9.0, "3."),
        run(5, 3.0, 42.0, 38.0, "A plum"),
    ];
    let units = selections(&detect0(&rows));
    for expected in [&["0", "1"][..], &["2", "3"], &["4", "5"]] {
        assert!(has(&units, expected), "{units:?}");
    }
}

#[test]
fn a_table_never_becomes_a_paragraph() {
    let mut runs = Vec::new();
    for (r, y) in [500.0, 486.0, 472.0].into_iter().enumerate() {
        for (c, x) in [36.0, 136.0, 236.0].into_iter().enumerate() {
            let n = (r * 3 + c) as u32;
            runs.push(line(&n.to_string(), n, x, y, 40.0, "Cell text"));
        }
    }
    assert!(detect0(&runs).iter().all(|p| p.lines.len() == 1));
}

#[test]
fn lines_that_run_across_the_displayed_page_have_low_confidence() {
    let runs = [
        line("1", 0, 36.0, 340.0, 60.0, "North note"),
        line("2", 1, 36.0, 324.0, 110.0, "First line in this box."),
    ];
    // `/Rotate 90` turns user-space rows into columns on screen.
    let found = detect(&runs, &[], 90, false);
    assert_eq!(ids(&found), [vec!["1", "2"]]);
    assert_eq!(
        (found[0].confidence, found[0].capability, found[0].reason),
        (Low, Inspect, Some(ParagraphReason::NotHorizontal))
    );
    // Text set upright on that page reads left to right: (0, 1) points right after the turn.
    let upright = along(&runs, (0.0, 1.0));
    let found = detect(&upright, &[], 90, false);
    assert_eq!(
        (
            found[0].lines.len(),
            found[0].confidence,
            found[0].capability
        ),
        (2, High, Edit)
    );
    // A single line has no grouping to doubt.
    let found = detect(&runs[..1], &[], 90, false);
    assert_eq!((found[0].confidence, found[0].capability), (High, Edit));
    // Every quarter turn: only the direction that points right on screen is left to right.
    for (rotate, right) in [
        (0, (1.0, 0.0)),
        (90, (0.0, 1.0)),
        (180, (-1.0, 0.0)),
        (270, (0.0, -1.0)),
    ] {
        for dir in [(1.0, 0.0), (0.0, 1.0), (-1.0, 0.0), (0.0, -1.0)] {
            let found = detect(&along(&runs, dir), &[], rotate, false);
            let expected = if dir == right {
                (High, Edit)
            } else {
                (Low, Inspect)
            };
            assert_eq!(
                (
                    found[0].lines.len(),
                    found[0].confidence,
                    found[0].capability
                ),
                (2, expected.0, expected.1),
                "/Rotate {rotate}, baseline {dir:?}"
            );
        }
    }
}

#[test]
fn a_line_that_two_paragraphs_accept_joins_neither() {
    // Two overlapping copies of a paragraph start one bucket apart; the next line fits both.
    let runs = [
        line("1", 0, 36.0, 410.0, 60.0, "First copy"),
        line("2", 1, 44.0, 410.0, 60.0, "Second copy"),
        line("3", 2, 40.0, 395.0, 60.0, "Shared tail"),
    ];
    let found = detect0(&runs);
    assert_eq!(ids(&found), [vec!["1"], vec!["2"], vec!["3"]]);
    let tail = &found[2];
    // On its own, the line keeps its line capability.
    assert_eq!(
        (tail.confidence, tail.capability, tail.reason),
        (Low, Edit, Some(ParagraphReason::AmbiguousContinuation))
    );
    // A paragraph that grows from the contested line is never one editable object.
    let mut longer = runs.to_vec();
    longer.push(line("4", 3, 40.0, 380.0, 60.0, "More tail"));
    let found = detect0(&longer);
    assert_eq!(ids(&found), [vec!["1"], vec!["2"], vec!["3", "4"]]);
    assert_eq!(
        (found[2].confidence, found[2].capability, found[2].reason),
        (Low, Inspect, Some(ParagraphReason::AmbiguousContinuation))
    );
}

#[test]
fn a_visual_contest_alone_does_not_lower_confidence() {
    // A list elsewhere on the page makes the units pass run. Both lines above "Tail" accept it as
    // a visual line, but only the editable one continues it as a paragraph.
    let runs = [
        line("0", 0, 18.0, 600.0, 11.0, "3."),
        line("1", 1, 34.0, 600.0, 40.0, "Choose"),
        refused(
            line("2", 2, 36.0, 410.0, 60.0, "Refused"),
            TextReason::Type3,
        ),
        line("3", 3, 44.0, 410.0, 60.0, "Editable"),
        line("4", 4, 40.0, 395.0, 60.0, "Tail"),
    ];
    let found = detect0(&runs);
    let tail = found
        .iter()
        .find(|p| p.id == "3")
        .map(|p| (p.lines.clone(), p.confidence, p.capability));
    assert_eq!(
        tail,
        Some((vec!["3".to_string(), "4".to_string()], High, Edit)),
        "{found:?}"
    );
}

#[test]
fn lines_without_finite_coordinates_neither_panic_nor_vanish() {
    let mut runs: Vec<TextRunDto> = (0..40u32)
        .map(|i| {
            line(
                &i.to_string(),
                i,
                36.0 + f64::from(i % 3) * 150.0,
                700.0 - 15.0 * f64::from(i / 3),
                60.0,
                "Line",
            )
        })
        .collect();
    for (i, x) in [
        (40u32, f64::NAN),
        (41, f64::INFINITY),
        (42, f64::NEG_INFINITY),
        (43, f64::NAN),
    ] {
        runs.insert(
            (i as usize * 7) % runs.len(),
            line(&i.to_string(), i, x, 400.0, 60.0, "Odd"),
        );
    }
    let found = detect0(&runs);
    let mut seen: Vec<&str> = found
        .iter()
        .flat_map(|p| p.lines.iter().map(String::as_str))
        .collect();
    seen.sort_unstable();
    let mut all: Vec<&str> = runs.iter().map(|r| r.id.as_str()).collect();
    all.sort_unstable();
    assert_eq!(seen, all);
}

#[test]
fn form_lines_never_join_page_lines() {
    let page = line("t1:fp:0:10-20", 0, 36.0, 410.0, 30.0, "Price");
    let form = refused(
        line("t1:fp:0:x12.0>x13.0:4-9", 1, 68.0, 410.0, 30.0, "label"),
        TextReason::NestedForm,
    );
    let next = line("t1:fp:0:30-40", 2, 36.0, 395.0, 60.0, "continued");
    let found = detect0(&[page.clone(), form.clone(), next.clone()]);
    assert!(found.iter().all(|p| p.unit.is_none()), "{found:?}");
    // The same three lines, all drawn by `/Contents`, form one unit.
    let same = TextRunDto {
        id: "t1:fp:0:22-28".into(),
        ..form
    };
    let found = detect0(&[page, same, next]);
    assert!(
        found
            .iter()
            .all(|p| p.unit.as_deref() == Some("t1:fp:0:10-20")),
        "{found:?}"
    );
}

#[test]
fn a_refused_page_offers_nothing_to_edit() {
    let runs = [refused(
        line("1", 0, 36.0, 410.0, 42.0, "Invoice"),
        TextReason::Type3,
    )];
    let found = detect(&runs, &[], 0, true);
    assert_eq!(
        (found[0].capability, found[0].reason),
        (Inspect, Some(ParagraphReason::PageRefused))
    );
}

#[test]
fn a_page_over_the_line_budget_is_not_grouped() {
    let runs: Vec<TextRunDto> = (0..=PARAGRAPH_LINES_MAX as u32)
        .map(|i| {
            line(
                &i.to_string(),
                i,
                36.0,
                1.0e6 - 15.0 * f64::from(i),
                60.0,
                "Line of text",
            )
        })
        .collect();
    let found = detect0(&runs);
    assert_eq!(found.len(), runs.len());
    assert!(found.iter().all(|p| {
        p.lines.len() == 1
            && p.confidence == Low
            && p.capability == Edit
            && p.reason == Some(ParagraphReason::TooManyLines)
    }));
    let refused_page = detect(&runs, &[], 0, true);
    assert!(refused_page.iter().all(|p| {
        p.confidence == Low
            && p.capability == Inspect
            && p.reason == Some(ParagraphReason::PageRefused)
    }));
    assert_eq!(
        detect0(&runs[..PARAGRAPH_LINES_MAX]).len(),
        1,
        "at the budget the column groups"
    );
}

#[test]
fn the_result_does_not_depend_on_stream_order() {
    let mut runs = list();
    runs.extend([
        line("10", 10, 236.0, 410.0, 42.0, "Invoice"),
        line("11", 11, 236.0, 395.0, 42.0, "Invoice"),
        line("12", 12, 236.0, 300.0, 42.0, "Invoice"),
    ]);
    let expected = detect0(&runs);
    for shift in 1..runs.len() {
        let mut turned = runs.clone();
        turned.rotate_left(shift);
        assert_eq!(detect0(&turned), expected, "rotated by {shift}");
    }
    runs.reverse();
    assert_eq!(detect0(&runs), expected);
}

#[test]
fn list_markers_match_the_canvas_rules() {
    for (text, len) in [
        ("1. Carry", Some(2)),
        ("  (12) x", Some(6)),
        ("iv) x", Some(3)),
        ("b.", Some(2)),
        ("• item", Some(3)),
        ("•item", Some(3)),
        ("– dash", Some(3)),
        ("IV. Chapter", Some(3)),
        ("-5", None),
        ("1.5 kg", None),
        ("a.b", None),
        ("Packing list", None),
        ("1234. x", None),
    ] {
        assert_eq!(marker_len(text), len, "{text:?}");
    }
}

#[test]
fn candidates_serialise_with_the_contract_spellings() {
    let found = detect(&[line("1", 0, 36.0, 410.0, 42.0, "Invoice")], &[], 0, true);
    let json = serde_json::to_value(&found[0]).unwrap();
    assert_eq!(json["confidence"], "high");
    assert_eq!(json["capability"], "inspect");
    assert_eq!(json["reason"], "PAGE_REFUSED");
    assert!(
        json.get("unit").is_none(),
        "unit is omitted when there is none"
    );
}
