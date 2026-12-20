use super::*;
use crate::pdf_engine::text_edit::{
    testkit::producers::{helvetica_page, DocBuilder, PageSpec},
    tests_plan::{ctx, model},
};

fn read(bytes: &[u8]) -> (SnapshotContext, PageModel, Vec<NativePaintDto>) {
    let c = ctx(helvetica_page(bytes));
    let m = model(&c, 0);
    let paints = inspect(&c, &m);
    (c, m, paints)
}

fn change(item: &NativePaintDto) -> NativePaintEdit {
    NativePaintEdit {
        locator: item.locator.clone(),
        ..Default::default()
    }
}

#[test]
fn copied_vector_normalizes_cubic_shorthands_and_scaled_pen() {
    let (_, _, paints) = read(b"q 2 0 0 2 40 60 cm .5 g 0 .2 .8 RG 3 w 1 J 2 j 5 M [4 2] 1 d
        0 0 m 10 20 30 40 40 0 c 20 20 0 0 v 10 10 20 40 y b* Q");
    let p = &paints[0];
    let copy = p.copy_path.as_ref().unwrap();
    assert_eq!(p.fill.as_deref(), Some("#808080"));
    assert_eq!(p.stroke.as_deref(), Some("#0033cc"));
    assert_eq!(copy.stroke_width, Some(6.));
    let path = &copy.path;
    assert!(path.even_odd);
    assert_eq!((path.line_cap, path.line_join, path.miter_limit), (1, 2, 5.));
    assert_eq!(path.dash, [8., 4.]);
    assert_eq!(path.dash_offset, 2.);
    assert_eq!(path.commands, vec![
        vec![0., 0., 1.],
        vec![2., 0.25, 0.5, 0.75, 0., 1., 1.],
        vec![2., 1., 1., 0.5, 0.5, 0., 1.],
        vec![2., 0.25, 0.75, 0.5, 0., 0.5, 0.],
        vec![3.],
    ]);
}

#[test]
fn copied_vector_keeps_line_direction_and_compound_rectangle_winding() {
    let (_, _, paints) = read(b"q 3 w 180 200 m 100 200 l S Q
        q 1 0.25 0.15 1 100 200 cm 0 0 40 40 re 30 10 -20 20 re f* Q");
    let line = &paints[0].copy_path.as_ref().unwrap().path;
    assert_eq!(line.commands, vec![vec![0., 1., 0.5], vec![1., 0., 0.5]]);
    let path = &paints[1].copy_path.as_ref().unwrap().path;
    assert!(path.even_odd);
    assert_eq!(path.commands.len(), 10);
    assert_eq!(path.commands[4], [3.]);
    assert_eq!(path.commands[9], [3.]);
    assert!(path.commands[5][1] > path.commands[6][1]);
}

#[test]
fn copied_vector_refuses_unrepresentable_graphics_state_and_never_truncates() {
    for program in [
        "q 2 0 0 1 0 0 cm 20 20 40 30 re S Q",
        "q 0 w 20 20 40 30 re S Q",
        "q 1 0 0 0 k 20 20 40 30 re f Q",
        "q 20 20 40 30 re W n 4 w 20 20 40 30 re S Q",
    ] {
        let (_, _, paints) = read(program.as_bytes());
        assert_eq!(paints.len(), 1, "{program}");
        assert!(paints[0].copy_path.is_none(), "{program}");
    }
    let long = format!("40 60 m {} S", "50 80 l ".repeat(2048));
    let (_, _, paints) = read(long.as_bytes());
    assert_eq!(paints.len(), 1);
    assert!(paints[0].copy_path.is_none());
}

#[test]
fn anchor_members_include_all_text_rows_but_never_neighbouring_shows() {
    let (c, m, _) = read(
        b"BT /F1 12 Tf 20 650 Td (Not a member) Tj ET \
          BT /F1 12 Tf 20 600 Td (North) Tj 0 -42 Td (South) Tj ET \
          q 0 1 0 rg 10 20 30 40 re f Q",
    );
    let classified = crate::pdf_engine::source_content::classify_source_page(&c, &m, None);
    let dto = crate::pdf_engine::text_edit::dto::page_text(&c, &m, &classified);
    let [neighbour, anchor, vector] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    let expected: Vec<_> = dto
        .runs
        .iter()
        .filter(|r| matches!(r.text.as_str(), "North" | "South"))
        .map(|r| r.id.clone())
        .collect();
    assert_eq!(expected.len(), 2);
    assert_eq!(neighbour.members.len(), 1);
    assert!(!expected.contains(&neighbour.members[0]));
    assert_eq!(neighbour.stack, anchor.stack);
    assert_eq!(anchor.members, expected);
    assert!(vector.members.is_empty());
}

#[test]
fn line_joined_across_text_objects_disables_both_partial_selections() {
    let (_, m, mut artwork) = read(
        b"BT /F1 12 Tf 20 650 Td (Heading) Tj 0 -20 Td (A) Tj ET \
          BT /F1 12 Tf 28.004 630 Td (B) Tj 0 -20 Td (Footer) Tj ET \
          BT /F1 12 Tf 20 570 Td (Untouched) Tj ET q 10 20 30 40 re f Q",
    );
    assert!(m
        .runs
        .iter()
        .any(|r| r.text == "AB" && r.members.len() == 2));
    bind_members(&m, &[], &mut artwork);
    let [a, b, other, _] = artwork.as_slice() else {
        panic!("{artwork:?}")
    };
    assert!(a.members.is_empty());
    assert!(b.members.is_empty());
    let kept = m.runs.iter().find(|r| r.text == "Untouched").unwrap();
    assert_eq!(other.members, [kept.id.clone()]);
}

#[test]
fn unlisted_glyphs_block_movement_but_an_empty_show_does_not() {
    let (_, m, mut artwork) = read(
        b"BT /F1 12 Tf 20 650 Td (First) Tj 0 -20 Td (   ) Tj ET \
          BT /F1 12 Tf 20 570 Td (Second) Tj 0 -20 Td () Tj ET q 10 20 30 40 re f Q",
    );
    assert_eq!(m.runs.len(), 2);
    bind_members(&m, &[], &mut artwork);
    let [first, second, _] = artwork.as_slice() else {
        panic!("{artwork:?}")
    };
    assert!(first.members.is_empty());
    assert_eq!(second.members, [m.runs[1].id.clone()]);
}

#[test]
fn coincident_images_bind_only_their_own_original_invocation() {
    let mut d = DocBuilder::new();
    let id = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[47, 128, 0],
    );
    let pair = "q 30 0 0 40 20 60 cm /Im Do Q q 20 60 30 40 re S Q";
    d.page(PageSpec::new(
        format!("{pair} {pair}").as_bytes(),
        &format!("/XObject << /Im {id} 0 R >>"),
    ));
    let c = ctx(d.build());
    let m = model(&c, 0);
    let classified = crate::pdf_engine::source_content::classify_source_page(&c, &m, None);
    let dto = crate::pdf_engine::text_edit::dto::page_text(&c, &m, &classified);
    assert_eq!(dto.images.len(), 2);
    let mut occurrences: Vec<_> = dto.images.iter().map(|i| i.locator.clone()).collect();
    occurrences.sort_by_key(|id| {
        crate::pdf_engine::text_edit::rewrite::image_span(id)
            .unwrap()
            .start
    });
    assert_ne!(occurrences[0], occurrences[1]);
    let [first, _, second, _] = dto.artwork.as_slice() else {
        panic!("{:?}", dto.artwork)
    };
    assert_eq!(first.rect, second.rect);
    assert_eq!(first.members, occurrences[..1]);
    assert_eq!(second.members, occurrences[1..]);
}

fn reordered(items: &[NativePaintDto], ranks: &[u32]) -> Vec<NativePaintEdit> {
    items
        .iter()
        .zip(ranks)
        .map(|(p, &rank)| NativePaintEdit {
            rank: Some(rank),
            ..change(p)
        })
        .collect()
}

fn apply(model: &PageModel, splices: &[Splice]) -> Vec<u8> {
    let mut bytes = model.content.joined.clone();
    for s in splices.iter().rev() {
        bytes.splice(s.joined.clone(), s.bytes.iter().copied());
    }
    bytes
}

#[test]
fn reordered_photos_mask_only_overlap_and_never_the_entire_background() {
    let mut d = DocBuilder::new();
    let id = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[47, 128, 0],
    );
    d.page(PageSpec::new(
        b"q 500 0 0 600 20 20 cm /Im Do Q q 50 0 0 60 10 30 cm /Im Do Q q 30 0 0 40 400 480 cm /Im Do Q",
        &format!("/XObject << /Im {id} 0 R >>"),
    ));
    let c = ctx(d.build());
    let m = model(&c, 0);
    let p = inspect(&c, &m);
    assert_eq!(p.len(), 3);
    let result = plan(&c, &m, &reordered(&p, &[2, 0, 1])).unwrap();
    assert_eq!(
        result.order_regions,
        [[20., 30., 60., 90.], [400., 480., 430., 520.]]
    );
    // Swapping two disjoint pictures still changes the PDF, but must pass
    // a full-page render comparison without any exempt rectangle.
    let disjoint = plan(&c, &m, &reordered(&p, &[0, 2, 1])).unwrap();
    assert!(disjoint.has_changes());
    assert!(disjoint.order_regions.is_empty());
}

#[test]
fn relocation_maps_complete_tokens_both_ways_but_never_across_a_seam() {
    use crate::pdf_engine::text_edit::rewrite::assemble_page_plan;
    let mut d = DocBuilder::new();
    let id = d.b.add_stream(
        "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[1,2,3],
    );
    let body = b"q/Im Do q 30 0 0 40 20 60 cm /Im Do Q Q";
    d.page(PageSpec::new(body, &format!("/XObject << /Im {id} 0 R >>")));
    let c = ctx(d.build());
    let m = model(&c, 0);
    let p = inspect(&c, &m);
    assert_eq!(p.len(), 2);
    let request = plan(&c, &m, &reordered(&p, &[1, 0])).unwrap();
    let mut out = assemble_page_plan(&m.content, 0, vec![]);
    request.restack(&mut out).unwrap();
    assert_eq!(
        out.expected_joined,
        b"q q 30 0 0 40 20 60 cm /Im Do Q /Im Do Q"
    );
    let r = &out.relocations;
    let mut first = 1..7;
    r.translate(&mut first, false).unwrap();
    assert_eq!(&out.expected_joined[first.clone()], b"/Im Do");
    assert_eq!(r.probe_position(7), first.end);
    assert_eq!(r.probe_position(1), 1);
    r.translate(&mut first, true).unwrap();
    assert_eq!(first, 1..7);
    assert!(r.translate(&mut (0..2), false).is_err());
    assert!(r.translate(&mut (0..3), true).is_err());
    assert!(!r.includes(&(0..1)));
}

#[test]
fn copy_fill_only_exposes_reproducible_rectangles() {
    for (program, copyable) in [
        ("10 20 30 40 re f", true),
        ("q 0 .2 .8 rg 10 20 30 40 re f* Q", true),
        ("q 0 1 -1 0 100 20 cm 10 20 30 40 re f Q", true),
        ("q 1 .001 0 1 0 0 cm 10 20 30 40 re f Q", false),
        ("q 1 0 0 0 k 10 20 30 40 re f Q", false),
        ("q .5 0 0 rg 10 20 30 40 re f Q", false),
        ("10 20 .25 40 re f", false),
        ("10 20 30 40 re S", false),
        ("10 20 30 40 re B", false),
        ("10 20 m 30 40 l 40 20 l h f", false),
    ] {
        let (_, _, paints) = read(program.as_bytes());
        assert_eq!(paints.len(), 1, "{program}");
        let value = serde_json::to_value(&paints[0]).unwrap();
        assert_eq!(
            value.get("copyFill").and_then(|v| v.as_bool()),
            copyable.then_some(true),
            "{program}"
        );
    }
    for (program, resources) in [
        (
            "/Fade gs 10 20 30 40 re f",
            "/ExtGState << /Fade << /ca .5 >> >>",
        ),
        (
            "10 20 30 40 re f",
            "/ColorSpace << /DefaultGray /DeviceGray >>",
        ),
        (
            "1 0 0 rg 10 20 30 40 re f",
            "/ColorSpace << /DefaultRGB /DeviceRGB >>",
        ),
    ] {
        let mut d = DocBuilder::new();
        d.page(PageSpec::new(program.as_bytes(), resources));
        let c = ctx(d.build());
        let paints = inspect(&c, &model(&c, 0));
        assert_eq!(paints.len(), 1, "{program}");
        assert!(!paints[0].copy_fill, "{program}");
        assert!(paints[0].copy_path.is_none(), "{program}");
    }
}

#[test]
fn nested_transforms_and_colours_are_edited_in_page_space() {
    let (c, m, paints) = read(b"q 0 2 -1 0 220 100 cm q 1 0 0 rg 0 0 1 RG 10 30 15 40 re B Q Q");
    assert_eq!(paints.len(), 1);
    assert_eq!(
        paints[0].rect,
        RectDto {
            x: 150.,
            y: 120.,
            w: 40.,
            h: 30.
        }
    );
    let request = NativePaintEdit {
        rect: Some(NativeRect {
            x: 220.,
            y: 95.,
            w: 80.,
            h: 15.,
        }),
        fill: Some("#1acc70".into()),
        stroke: Some("#4f8dec".into()),
        ..change(&paints[0])
    };
    let NativePlan {
        splices: s, masks, ..
    } = plan(&c, &m, &[request]).unwrap();
    assert_eq!(masks.len(), 2);
    let (_, _, after) = read(&apply(&m, &s));
    assert_eq!(
        after[0].rect,
        RectDto {
            x: 220.,
            y: 95.,
            w: 80.,
            h: 15.
        }
    );
    assert_eq!(after[0].fill.as_deref(), Some("#1acc70"));
    assert_eq!(after[0].stroke.as_deref(), Some("#4f8dec"));
}

#[test]
fn vector_quarter_turns_swap_stroke_reach_and_respect_the_original_clip() {
    let path = "q 2 0 0 3 20 20 cm 2 w 0 0 30 10 re S Q";
    for turn in [1, 3] {
        let (c, m, items) = read(path.as_bytes());
        let edit = NativePaintEdit {
            turn: Some(turn),
            ..change(&items[0])
        };
        let result = plan(&c, &m, &[edit]).unwrap();
        assert_eq!(
            result.masks,
            [[17., 15.5, 83., 54.5], [30.5, 2., 69.5, 68.]]
        );
        let (_, _, after) = read(&apply(&m, &result.splices));
        let r = after[0].rect;
        for (got, expected) in [r.x, r.y, r.w, r.h].into_iter().zip([35., 5., 30., 60.]) {
            assert!((got - expected).abs() < 1e-6, "{r:?}");
        }
    }
    let (c, m, items) = read(format!("0 0 90 60 re W n {path}").as_bytes());
    let edit = NativePaintEdit {
        turn: Some(1),
        ..change(&items[0])
    };
    assert!(plan(&c, &m, &[edit]).is_err());
}

#[test]
fn unwrapped_curve_and_line_edits_do_not_leak_state() {
    let (c, m, p) = read(b"10 10 m 20 95 95 95 95 10 c h f 10 20 m 130 20 l S");
    assert_eq!(p[0].kind, "path");
    assert_eq!(p[1].kind, "line");
    assert_eq!(p[0].stack, p[1].stack);
    let NativePlan { splices: s, .. } = plan(
        &c,
        &m,
        &[NativePaintEdit {
            fill: Some("#00aa66".into()),
            ..change(&p[0])
        }],
    )
    .unwrap();
    let (_, _, after) = read(&apply(&m, &s));
    assert_eq!(after[0].fill.as_deref(), Some("#00aa66"));
    assert_eq!(after[1].stroke.as_deref(), Some("#000000"));
    assert_eq!(after[1].rect, p[1].rect);
}

#[test]
fn text_stays_byte_exact_when_crossed_by_two_paths() {
    let text = "BT /F1 18 Tf 85 625 Td (Do not repaint this) Tj ET";
    let pdf = format!("q 100 600 90 60 re f Q q 120 615 80 15 re S Q {text}");
    let (c, m, p) = read(pdf.as_bytes());
    assert_eq!(p.len(), 3);
    assert_eq!(p[2].kind, "text");
    let NativePlan { splices: s, .. } = plan(&c, &m, &reordered(&p, &[1, 2, 0])).unwrap();
    let body = String::from_utf8(apply(&m, &s)).unwrap();
    assert!(body.trim_start().starts_with(text));
    assert_eq!(body.matches(text).count(), 1);
    let (c, m, p) = read(body.as_bytes());
    let NativePlan { splices: s, .. } = plan(&c, &m, &reordered(&p, &[2, 0, 1])).unwrap();
    assert!(String::from_utf8(apply(&m, &s))
        .unwrap()
        .trim_end()
        .ends_with(text));
}

#[test]
fn all_five_layer_permutations_preserve_anchor_bytes_or_are_refused() {
    let pieces = [
        "q 1 0 0 rg 20 20 36 24 re f Q",
        "BT /F1 12 Tf 32 520 Td (First) Tj ET",
        "BT /F1 12 Tf 30 400 Td (Second) Tj ET",
        "q 0 1 0 rg 40 60 70 80 re f Q",
        "BT /F1 12 Tf 40 100 Td (Third) Tj ET",
    ];
    let marker = "\n% workspace boundary\n";
    let (c, m, items) = read(pieces.join(marker).as_bytes());
    assert_eq!(items.len(), 5);
    assert!(items.iter().all(|p| p.stack == items[0].stack));
    // Exhaust all 5! rank assignments. The two paths can go into any gap,
    // including the initially empty one between the first and second text.
    let mut accepted = 0;
    let mut rejected = 0;
    for mut n in 0..120 {
        let mut free = vec![0, 1, 2, 3, 4];
        let ranks = [5, 4, 3, 2, 1].map(|len| {
            let index = n % len;
            n /= len;
            free.remove(index)
        });
        let result = plan(&c, &m, &reordered(&items, &ranks));
        if !(ranks[1] < ranks[2] && ranks[2] < ranks[4]) {
            assert!(result.is_err(), "accepted crossed text: {ranks:?}");
            rejected += 1;
            continue;
        }
        let splices = result.unwrap().splices;
        let body = String::from_utf8(apply(&m, &splices)).unwrap();
        assert_eq!(body.matches(marker).count(), 4);
        let mut order = [0, 1, 2, 3, 4];
        order.sort_by_key(|&i| ranks[i]);
        let mut tail = body.as_str();
        for i in order {
            assert_eq!(body.matches(pieces[i]).count(), 1);
            tail = tail.split_once(pieces[i]).unwrap().1;
        }
        accepted += 1;
    }
    assert_eq!((accepted, rejected), (20, 100));
}

#[test]
fn never_bridge_unscoped_colour_changes_or_a_clip_between_anchors() {
    for barrier in ["1 0 0 rg", "0 0 600 750 re W n"] {
        let program = format!(
            "q 20 20 40 30 re f Q BT /F1 12 Tf 40 80 Td (Before) Tj ET \
             {barrier} BT /F1 12 Tf 80 110 Td (After) Tj ET q 80 80 26 18 re f Q"
        );
        let (c, m, items) = read(program.as_bytes());
        assert_eq!(items.len(), 4, "{barrier}");
        assert_ne!(items[1].stack, items[2].stack);
        assert!(plan(&c, &m, &reordered(&items, &[3, 0, 1, 2])).is_err());
    }
}

#[test]
fn image_invocation_is_never_a_splice_target() {
    let mut d = DocBuilder::new();
    let img = d.b.add_stream("/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8", &[10, 50, 90]);
    let image = "q 80 0 0 100 85 120 cm /Im Do Q";
    let body = format!("{image} q 100 100 100 100 re f Q");
    d.page(PageSpec::new(
        body.as_bytes(),
        &format!("/XObject << /Im {img} 0 R >>"),
    ));
    let c = ctx(d.build());
    let m = model(&c, 0);
    let p = inspect(&c, &m);
    assert_eq!(p[0].kind, "image");
    let NativePlan { splices: s, .. } = plan(&c, &m, &reordered(&p, &[1, 0])).unwrap();
    let actual = String::from_utf8(apply(&m, &s)).unwrap();
    assert!(actual.trim_end().ends_with(image));
    assert!(s
        .iter()
        .all(|s| s.joined.is_empty() || s.joined.start >= image.len()));
}

#[test]
fn reject_forged_ids_invalid_ranks_and_style_injection() {
    let (c, m, p) = read(b"q 10 10 20 30 re f Q q 90 90 50 30 re f Q");
    assert!(plan(&c, &m, &reordered(&p, &[1])).is_err());
    assert!(plan(&c, &m, &reordered(&p, &[0, 2])).is_err());
    assert!(plan(&c, &m, &[change(&p[0]), change(&p[0])]).is_err());
    for edit in [
        NativePaintEdit {
            turn: Some(4),
            ..change(&p[0])
        },
        NativePaintEdit {
            fill: Some("#000 Do".into()),
            ..change(&p[0])
        },
        NativePaintEdit {
            stroke: Some("#00ffff".into()),
            ..change(&p[0])
        },
        NativePaintEdit {
            rect: Some(NativeRect {
                x: -22.,
                y: 30.,
                w: 1.,
                h: 1.,
            }),
            ..change(&p[0])
        },
        NativePaintEdit {
            rect: Some(NativeRect {
                x: 0.,
                y: 30.,
                w: f64::NAN,
                h: 1.,
            }),
            ..change(&p[0])
        },
        NativePaintEdit {
            locator: "not a locator".into(),
            ..Default::default()
        },
    ] {
        assert!(plan(&c, &m, &[edit]).is_err());
    }
}

#[test]
fn never_cross_shared_parts_clipping_or_unbalanced_paths() {
    let mut d = DocBuilder::new();
    let stream = d.b.add_stream("", b"q 20 20 35 45 re f Q");
    for _ in 0..2 {
        d.page_raw(&format!("{stream} 0 R"), &PageSpec::new(b"", ""));
    }
    let c = ctx(d.build());
    assert!(inspect(&c, &model(&c, 0)).is_empty());
    assert!(read(b"20 20 m q 5 7 l S Q").2.is_empty());
    assert!(read(b"10 10 40 40 re W n 20 20 100 100 re f").2.is_empty());
    assert!(read(b"10 10 40 40 re W B").2.is_empty());
    let (_, _, p) = read(b"q 10 10 10 10 re f Q 1 0 0 rg q 20 20 10 10 re f Q");
    assert_ne!(p[0].stack, p[1].stack);
}
