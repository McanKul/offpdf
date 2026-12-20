//! Mixed source/canvas stacking is a second, explicit save step. First verify
//! the ordinary editable overlay against qpdf's output, including its pixels.
//! Only then relocate its complete q/Q units. Neither source bytes nor any
//! resource names, coordinates or operators come from the layer-order DTO.
use super::{
    apply_update, graph_digest, graph_matches, read_snapshot, DecodeBudget, Engines, PartUpdate,
    RunOpts, TOTAL_BYTES,
};
use crate::error::AppError;
use crate::models::PageGroup;
use crate::pdf_engine::{
    edit_overlay::{expand_page_spec, EditDocumentIn, EditObjectIn},
    text_edit::{
        apply::write_update_with_resources,
        content::{page_content, part_exclusive, qpdf_join, KidsCounts, RefCounts},
        context::SnapshotContext,
        engines::qpdf_page_map,
        gate::{cancel_flag, is_cancelled},
        lexer::{lex_content, LexLimits, Operator as O, Span},
        native_paint::paint_spans,
        reasons,
        runs::build_page_model,
        snapshot::{check_page_map, fingerprint_bytes, Fingerprint},
    },
    validate_output::{content_digest, OutputSnapshot},
};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

pub(crate) fn unsupported() -> AppError {
    AppError::new(
        "LAYER_ORDER_UNSUPPORTED", "Cannot place this layer inside the source page",
        "OffPDF could not separate the original artwork safely. Move the added layers to the front and try again.",
    )
}

struct Request<'a> {
    source: u32,
    fingerprint: Fingerprint,
    slots: &'a [u32],
}

fn requests(doc: &EditDocumentIn) -> Result<BTreeMap<usize, Request<'_>>, AppError> {
    let mut counts = HashMap::<u32, usize>::new();
    for o in doc.objects.iter().filter(|o| o.triggers_overlay()) {
        *counts.entry(o.page_index()).or_default() += 1;
    }
    let mut result = BTreeMap::new();
    for o in &doc.objects {
        let EditObjectIn::LayerOrder {
            page_index,
            source_page_index,
            source_fingerprint,
            slots,
        } = o
        else {
            continue;
        };
        if slots.is_empty() || counts.get(page_index) != Some(&slots.len()) {
            return Err(unsupported());
        }
        let request = Request {
            source: *source_page_index,
            fingerprint: source_fingerprint
                .parse()
                .map_err(|_| reasons::stale("PDF"))?,
            slots,
        };
        if result.insert(*page_index as usize, request).is_some() {
            return Err(unsupported());
        }
    }
    Ok(result)
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Position {
    Before(usize),
    Top,
}

struct Page {
    source: Fingerprint,
    positions: Vec<Position>,
}

#[derive(Default)]
pub(crate) struct Plan(BTreeMap<usize, Page>);

impl Plan {
    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(crate) fn pages(&self) -> impl Iterator<Item = usize> + '_ {
        self.0.keys().copied()
    }

    pub(crate) fn includes(&self, page: u32) -> bool {
        self.0.contains_key(&(page as usize))
    }
}

/// A q/Q pair saves and restores whether the graphics state is clean; an
/// otherwise empty outer q (also emitted by our own save) is harmless. A bare text show
/// with an ordinary Tf/Tm/Td may leave a font selected, but every added BT
/// sets its own font and text matrix. Other unscoped state changes (including
/// clipping, CTMs, soft masks, dashes and nondefault text spacing) disqualify
/// subsequent interior seams. Page back and page front have their own state.
fn boundaries(source: &[u8], opts: &RunOpts<'_>) -> Option<Vec<usize>> {
    let mut stack = Vec::new();
    let mut starts = Vec::new();
    let mut path = false;
    let mut clean = true;
    let mut blocked = 0usize;
    let ops = lex_content(source, &LexLimits::page(), cancel_flag(opts)).ok()?;
    for op in ops {
        if op.in_compat || op.after_unproven_inline_image || op.operator == O::Unknown {
            return None;
        }
        if blocked == 0 && clean && !path {
            starts.push(op.span.start);
        }
        match op.operator {
            O::q => stack.push((O::Q, clean)),
            O::BT | O::BMC | O::BDC | O::BX => {
                blocked += 1;
                stack.push((
                    match op.operator {
                        O::BT => O::ET,
                        O::BX => O::EX,
                        _ => O::EMC,
                    },
                    clean,
                ));
            }
            O::Q | O::ET | O::EMC | O::EX => {
                let (expected, previous) = stack.pop()?;
                if expected != op.operator {
                    return None;
                }
                if expected == O::Q {
                    clean = previous;
                } else {
                    blocked = blocked.checked_sub(1)?;
                }
            }
            O::m | O::re => path = true,
            O::l | O::c | O::v | O::y | O::h if path => {}
            O::n | O::s | O::S | O::b | O::B | O::bStar | O::BStar | O::f | O::fStar | O::F => {
                path = false
            }
            O::Tf | O::Tm | O::Td | O::TD | O::TStar | O::Tj | O::TJ | O::Quote | O::Do | O::sh => {
            }
            _ => clean = false,
        }
    }
    stack.is_empty().then_some(starts)
}

/// The model inserts a newline between all parts; qpdf only does so when
/// needed. Translate an envelope start through its own content part.
fn position(parts: &[&[u8]], offsets: &[usize], span: &Span) -> Option<usize> {
    let mut joined = 0usize;
    let mut newline = false;
    for (part, start) in parts.iter().zip(offsets) {
        if newline {
            joined += 1;
        }
        if *start <= span.start && span.end <= start.checked_add(part.len())? {
            return joined.checked_add(span.start.checked_sub(*start)?);
        }
        joined = joined.checked_add(part.len())?;
        newline = part.last().map_or(!newline, |b| *b != b'\n');
    }
    None
}

fn page(
    ctx: &SnapshotContext,
    req: &Request<'_>,
    expected_count: Option<usize>,
    opts: &RunOpts<'_>,
) -> Result<Page, AppError> {
    let model = build_page_model(ctx, req.source, cancel_flag(opts))?;
    if model.page_reason.is_some() || model.walk.page_reason.is_some() {
        return Err(unsupported());
    }
    let spans = paint_spans(ctx, &model);
    let count = expected_count.unwrap_or(spans.len());
    let content = &model.content;
    let parts: Vec<_> = (0..content.parts.len())
        .map(|i| content.part_bytes(i))
        .collect();
    let offsets: Vec<_> = content.parts.iter().map(|p| p.start).collect();
    let source = qpdf_join(&parts);
    let mut safe = None;
    let mut positions = Vec::with_capacity(req.slots.len());
    for &slot in req.slots {
        let pos = if slot == 0 {
            Position::Before(0)
        } else if slot == u32::MAX || slot as usize == count {
            Position::Top
        } else {
            if slot as usize >= count || count != spans.len() {
                return Err(unsupported());
            }
            let start = spans
                .get(slot as usize)
                .and_then(|s| position(&parts, &offsets, s))
                .ok_or_else(unsupported)?;
            if safe
                .get_or_insert_with(|| boundaries(&source, opts))
                .as_ref()
                .is_none_or(|v| v.binary_search(&start).is_err())
            {
                return Err(unsupported());
            }
            Position::Before(start)
        };
        if positions.last().is_some_and(|previous| *previous > pos) {
            return Err(unsupported());
        }
        positions.push(pos);
    }
    Ok(Page {
        source: fingerprint_bytes(&source),
        positions,
    })
}

/// Bind each destination to its real input group and original fingerprint.
/// A source rewrite can change every byte offset: scan the verified edited
/// copy in its final order, never reuse pre-edit offsets.
pub(crate) fn prepare(
    doc: &EditDocumentIn,
    groups: &[PageGroup],
    edited: &[PageGroup],
    counts: &[u32],
    engines: &Engines,
    opts: &RunOpts<'_>,
) -> Result<Plan, AppError> {
    let mut wanted = requests(doc)?;
    let mut result = Plan::default();
    let mut dest = 0usize;
    for ((g, current), &count) in groups.iter().zip(edited).zip(counts) {
        let mut selected = Vec::new();
        for n in expand_page_spec(&g.pages, count)? {
            if let Some(req) = wanted.remove(&dest) {
                if n.checked_sub(1) != Some(req.source) {
                    return Err(unsupported());
                }
                selected.push((dest, req));
            }
            dest += 1;
        }
        if selected.is_empty() {
            continue;
        }
        let load = |path: &str| -> Result<SnapshotContext, AppError> {
            let path = Path::new(path);
            let mut snap = read_snapshot(path)?;
            if snap.pages.len() != count as usize {
                return Err(unsupported());
            }
            snap.release_bytes();
            check_page_map(&snap, &qpdf_page_map(engines, path, opts)?)?;
            Ok(SnapshotContext::new(snap))
        };
        let mut ctx = load(&g.path)?;
        if selected
            .iter()
            .any(|(_, r)| r.fingerprint != ctx.snap.fingerprint)
        {
            return Err(reasons::stale("PDF"));
        }
        let mut original = HashMap::new();
        if g.path != current.path {
            for (index, req) in &selected {
                let model = build_page_model(&ctx, req.source, cancel_flag(opts))?;
                original.insert(*index, paint_spans(&ctx, &model).len());
            }
            drop(ctx);
            ctx = load(&current.path)?;
        }
        for (index, req) in selected {
            let p = page(&ctx, &req, original.get(&index).copied(), opts)?;
            if p.positions.iter().any(|pos| *pos != Position::Top) {
                result.0.insert(index, p);
            }
        }
    }
    if !wanted.is_empty() {
        return Err(unsupported());
    }
    Ok(result)
}

/// This is the exact, already verified tail emitted by Patch::page. Its
/// outer cm maps the overlay page box to source user space. Preserve that
/// transform separately for each relocated unit, including rotated pages.
fn units(tail: &[u8]) -> Option<(&[u8], Vec<&[u8]>)> {
    let code = tail.strip_prefix(b"\nn\nQ\nq\n")?.strip_suffix(b"Q\n")?;
    let end = code.iter().position(|b| *b == b'\n')?.checked_add(1)?;
    let transform = code.get(..end)?;
    if !transform.ends_with(b" cm\n") || transform.len() > 512 {
        return None;
    }
    let body = code.get(end..)?;
    let mut result = Vec::new();
    let (mut start, mut offset, mut depth) = (0, 0usize, 0usize);
    for line in body.split_inclusive(|b| *b == b'\n') {
        match line {
            b"q\n" => depth += 1,
            b"Q\n" => depth = depth.checked_sub(1)?,
            _ if depth == 0 => return None,
            _ => {}
        }
        offset = offset.checked_add(line.len())?;
        if depth == 0 {
            result.push(body.get(start..offset)?);
            start = offset;
        }
    }
    (depth == 0 && start == body.len()).then_some((transform, result))
}

fn interleave(page: &Page, source: &[u8], tail: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
    if fingerprint_bytes(source) != page.source {
        return None;
    }
    let (transform, units) = units(tail)?;
    if page.positions.len() != units.len() {
        return None;
    }
    let mut mixed = Vec::new();
    let mut top = b"\nn\nQ\nq\n".to_vec();
    top.extend_from_slice(transform);
    let mut start = 0;
    for (pos, unit) in page.positions.iter().zip(units) {
        match *pos {
            Position::Before(index) => {
                mixed.extend_from_slice(source.get(start..index)?);
                mixed.extend_from_slice(b"\nq\n");
                mixed.extend_from_slice(transform);
                mixed.extend_from_slice(unit);
                mixed.extend_from_slice(b"Q\n");
                start = index;
            }
            Position::Top => top.extend_from_slice(unit),
        }
    }
    mixed.extend_from_slice(source.get(start..)?);
    top.extend_from_slice(b"Q\n");
    Some((mixed, top))
}

/// Only the private second and third content streams of a page successfully
/// restored by the sparse pass can change. All other objects, including all
/// fonts, images and graphics states, are checked by the full graph gate.
pub(crate) fn apply(
    plan: Plan,
    input: &Path,
    restored: &[u32],
    snapshot: &mut OutputSnapshot,
    work: &Path,
    engines: &Engines,
    opts: &RunOpts<'_>,
) -> Result<PathBuf, AppError> {
    let mut snap = read_snapshot(input)?;
    snap.release_bytes();
    let refs = RefCounts::of(&snap.doc);
    let kids = KidsCounts::of(&snap.doc).map_err(|_| unsupported())?;
    let mut budget = DecodeBudget::new(TOTAL_BYTES);
    let mut replacements = HashMap::new();
    for (index, page) in plan.0 {
        if is_cancelled(opts) {
            return Err(AppError::cancelled());
        }
        if restored.binary_search(&(index as u32 + 1)).is_err() {
            return Err(unsupported());
        }
        let id = *snap.pages.get(index).ok_or_else(unsupported)?;
        let content = page_content(&snap.doc, id, &mut budget).map_err(|_| unsupported())?;
        let [_, body, tail] = content.parts.as_slice() else {
            return Err(unsupported());
        };
        if content.part_bytes(0) != b"q\n"
            || !(1..=2).all(|part| part_exclusive(&snap.doc, &refs, &kids, &content, part))
        {
            return Err(unsupported());
        }
        let (mixed, top) = interleave(&page, content.part_bytes(1), content.part_bytes(2))
            .ok_or_else(unsupported)?;
        // #34 compares the decoded concatenation. Compute it from the plan,
        // not from the staged output being checked.
        let bytes = [b"q\n".as_slice(), &mixed, &top].concat();
        snapshot
            .pages
            .get_mut(index)
            .ok_or_else(unsupported)?
            .content_digest = content_digest(&bytes);
        if replacements.insert(body.stream_id, mixed).is_some()
            || replacements.insert(tail.stream_id, top).is_some()
        {
            return Err(unsupported());
        }
    }
    let expected =
        graph_digest(&snap.doc, &replacements, cancel_flag(opts)).map_err(|_| unsupported())?;
    let update = work.join("layer-order.json");
    let result = work.join("layer-order.pdf");
    let streams: Vec<_> = replacements
        .into_iter()
        .map(|(object_id, decoded)| PartUpdate { object_id, decoded })
        .collect();
    write_update_with_resources(&streams, snap.doc.max_id, Default::default(), &update)?;
    drop(snap);
    drop(streams);
    apply_update(engines, input, &update, &result, &[], opts)?;
    let candidate = read_snapshot(&result)?;
    graph_matches(
        &candidate.doc,
        &expected,
        &mut DecodeBudget::new(TOTAL_BYTES),
        cancel_flag(opts),
    )
    .map_err(|_| unsupported())?;
    Ok(result)
}

#[cfg(test)]
mod tests_integration;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn layer_order_slot_lists_are_exact_per_destination_and_nonduplicated() {
        let envelope = |slots: Vec<u32>| {
            json!({
                "kind":"layerOrder", "pageIndex":2, "sourcePageIndex":3,
                "sourceFingerprint": fingerprint_bytes(b"source").to_string(), "slots":slots
            })
        };
        let rect = json!({"kind":"rect","pageIndex":2,"rect":{"x":1,"y":2,"w":3,"h":4}});
        let doc = |objects: Vec<serde_json::Value>| {
            serde_json::from_value::<EditDocumentIn>(json!({"version":1,"objects": objects}))
                .unwrap()
        };
        assert!(requests(&doc(vec![rect.clone(), envelope(vec![0])])).is_ok());
        assert!(requests(&doc(vec![rect.clone(), envelope(vec![])])).is_err());
        assert!(requests(&doc(vec![rect.clone(), envelope(vec![0, 1])])).is_err());
        assert!(requests(&doc(vec![rect, envelope(vec![0]), envelope(vec![0])])).is_err());
        assert!(requests(&doc(vec![envelope(vec![0])])).is_err());
    }

    #[test]
    fn layer_order_mixed_units_preserve_nested_rotations_text_and_source_bytes() {
        let source = b"q 1 0 0 rg 0 0 20 20 re f Q\n% preserve this\nBT /F 8 Tf (text) Tj ET";
        let split = source.windows(2).position(|s| s == b"BT").unwrap();
        let turn = "0 1 -1 0 500 0 cm\n";
        let first = "q\n/GS0 gs\nq\n/Im1 Do\nQ\nQ\n";
        let next = "q\n/GS1 gs\nBT\n/F1 12 Tf\n<0123> Tj\nET\nQ\n";
        let last = "q\n/GS2 gs\n10 20 20 20 re\nf\nQ\n";
        let tail = format!("\nn\nQ\nq\n{turn}{first}{next}{last}Q\n");
        let plan = Page {
            source: fingerprint_bytes(source),
            positions: vec![Position::Before(0), Position::Before(split), Position::Top],
        };
        let (body, top) = interleave(&plan, source, tail.as_bytes()).unwrap();
        let expected = [
            format!("\nq\n{turn}{first}Q\n").as_bytes(),
            &source[..split],
            format!("\nq\n{turn}{next}Q\n").as_bytes(),
            &source[split..],
        ]
        .concat();
        assert_eq!(body, expected);
        assert_eq!(top, format!("\nn\nQ\nq\n{turn}{last}Q\n").as_bytes());
        assert!(interleave(&plan, b"other", tail.as_bytes()).is_none());
        assert!(interleave(&plan, source, tail.replace(next, "").as_bytes()).is_none());
        assert!(interleave(&plan, source, tail.replace(first, "Q\n").as_bytes()).is_none());
    }

    #[test]
    fn layer_order_only_complete_independent_programs_have_interior_seams() {
        let safe = |before: &str| {
            let stream = format!("{before} 20 20 30 40 re f");
            boundaries(stream.as_bytes(), &RunOpts::default())
                .is_some_and(|v| v.contains(&(before.len() + 1)))
        };
        assert!(safe("q 1 0 0 1 60 70 cm 0 0 30 30 re W n /A sh Q"));
        assert!(safe("BT /F 12 Tf 20 60 Td (caption) Tj ET"));
        assert!(safe("0 0 20 20 re f"));
        let nested = b"q\nq 1 0 0 rg 20 20 40 30 re f Q\nBT (caption) Tj ET\nQ";
        assert!(boundaries(nested, &RunOpts::default())
            .unwrap()
            .contains(&nested.windows(2).position(|v| v == b"BT").unwrap()));
        for prefix in [
            "0 0 20 20 re W n",
            "/Alpha gs",
            "1 0 0 1 15 0 cm",
            "BT 5 Tc (caption) Tj ET",
            "q 0 0 20 20 re f",
            "BT (caption) Tj",
            "/OC /Layer BDC",
            "5 5 m 30 30 l",
        ] {
            assert!(!safe(prefix), "{prefix}");
        }
    }

    #[test]
    fn layer_order_multipart_positions_follow_qpdf_newlines() {
        for parts in [
            [b"abc\n".as_slice(), b"", b"def", b"ghi"],
            [b"abc".as_slice(), b"", b"", b"ghi"],
            [b"".as_slice(), b"\n", b"", b"ghi"],
        ] {
            let source = qpdf_join(&parts);
            let mut cursor = 0;
            let offsets = parts.map(|p| {
                let n = cursor;
                cursor += p.len() + 1;
                n
            });
            assert_eq!(
                position(&parts, &offsets, &(offsets[3]..offsets[3] + 3)),
                Some(source.len() - 3)
            );
        }
    }
}
