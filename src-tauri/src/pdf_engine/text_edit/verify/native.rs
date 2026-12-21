//! A4 for native vector slots. The planner can move a path across an image
//! or a text object, but never by replacing that image or text. Only the
//! self-contained path slots may use the vector grammar. Every other paint
//! or show still pairs by span and state in the text/image verifier, including
//! simultaneous edits to those objects.

use super::{inside, region_near, PagePlan, PageWalk, Span, VerifyFailure};
use crate::pdf_engine::text_edit::lexer::{Op, Operator};
use crate::pdf_engine::text_edit::native_paint::gradient;
use crate::pdf_engine::text_edit::state::ClipState;
use crate::pdf_engine::text_edit::walker::PaintKind;
use std::collections::HashMap;

fn refuse(op: &'static str) -> VerifyFailure {
    VerifyFailure::ForbiddenOperator { op }
}

/// Each slot may become empty, or hold multiple complete paths after a
/// reorder. A path is *not* part of the PDF graphics state: it must end
/// before Q and may not be shared across two affected slots.
fn grammar(
    ops: &[Op],
    region: &Span,
    shades: &mut HashMap<usize, bool>,
) -> Result<(), VerifyFailure> {
    use Operator as O;
    let start = ops.partition_point(|op| op.span.end <= region.start);
    let mut depth = 0usize;
    let mut path = false;
    let mut end_gradient = 0;
    for (i, op) in ops
        .iter()
        .enumerate()
        .skip(start)
        .take_while(|(_, op)| op.span.start < region.end)
    {
        if !inside(&op.span, region) || op.in_compat || op.after_unproven_inline_image {
            return Err(refuse("vector boundary"));
        }
        if i < end_gradient {
            continue;
        }
        if !path && op.operator == O::q {
            if let Some(g) = ops.get(i..).and_then(gradient::program) {
                end_gradient = i + g.len;
                if !ops
                    .get(end_gradient - 1)
                    .is_some_and(|q| inside(&q.span, region))
                {
                    return Err(refuse("gradient boundary"));
                }
                shades.insert(g.shade.span.start, g.mask.is_some());
                continue;
            }
        }
        match op.operator {
            O::q if !path => depth += 1,
            O::Q if !path && depth > 0 => depth -= 1,
            O::cm
            | O::w
            | O::j
            | O::J
            | O::M
            | O::d
            | O::g
            | O::G
            | O::rg
            | O::RG
            | O::k
            | O::K
                if depth > 0 => {}
            O::m | O::re => path = true,
            O::l | O::c | O::v | O::y | O::h if path => {}
            O::f | O::F | O::fStar | O::s | O::S | O::b | O::B | O::bStar | O::BStar if path => {
                path = false
            }
            _ => return Err(refuse(op.operator.as_str())),
        }
    }
    if depth != 0 || path {
        return Err(refuse("unfinished vector slot"));
    }
    Ok(())
}

#[derive(PartialEq, Eq, Hash)]
enum Identity {
    Path(Operator, Option<(Vec<u8>, i64)>),
    // The walker hashes the complete resource graph independently in each PDF.
    Gradient {
        name: Vec<u8>,
        hash: u64,
        mask: Option<u64>,
    },
}

/// Count the affected path paints, not every op in a slot. Reordering can
/// change which slot a path is in but cannot change a fill into a stroke,
/// consume a Do or hide a glyph. The old/new masks come from the engine,
/// never from a renderer request.
fn affected(
    walk: &PageWalk,
    regions: &[Span],
    masks: &[[f64; 4]],
    mut shades: Option<&mut HashMap<usize, bool>>,
) -> Result<HashMap<Identity, usize>, VerifyFailure> {
    if walk.records.iter().any(|r| {
        r.span
            .as_ref()
            .is_none_or(|s| region_near(regions, s).is_some())
    }) {
        return Err(refuse("text in vector slot"));
    }
    let mut counts = HashMap::new();
    for (index, p) in walk.paints.iter().enumerate() {
        let bad = || VerifyFailure::PaintChanged {
            index,
            field: "vector slot",
        };
        let span = p.span.as_ref().ok_or_else(bad)?;
        let Some(k) = region_near(regions, span) else {
            continue;
        };
        if p.depth != 0 || !inside(span, &regions[k]) {
            return Err(bad());
        }
        let identity = match &p.kind {
            PaintKind::Path(op) if !p.masked => {
                let mut marks = p.state.marked.iter();
                let owner = if let Some(mark) = marks.next() {
                    if marks.next().is_some()
                        || mark.actual_text
                        || mark.oc.is_some()
                        || mark.oc_key.is_some()
                        || mark.tag.len() > 32
                    {
                        return Err(bad());
                    }
                    Some((mark.tag.to_vec(), mark.mcid.ok_or_else(bad)?))
                } else {
                    None
                };
                Identity::Path(*op, owner)
            }
            PaintKind::Shading { name, hash } => {
                let gs = &p.state.gs;
                let mask = match (p.masked, gs.other.as_ref()) {
                    (false, []) => None,
                    (true, [(key, hash)]) if key.as_ref() == b"SMask" => Some(*hash),
                    _ => return Err(bad()),
                };
                if !matches!(p.state.clip, ClipState::Rect(r) if Some(r) == p.bbox)
                    || gs.soft_mask != p.masked
                    || gs.ca != 1.
                    || gs.blend.as_ref() != b"Normal"
                    || gs.overprint != (false, false, 0)
                    || p.state.marked.len() != 0
                    || shades
                        .as_mut()
                        .is_some_and(|map| map.remove(&span.start) != Some(p.masked))
                {
                    return Err(bad());
                }
                Identity::Gradient {
                    name: name.clone(),
                    hash: *hash,
                    mask,
                }
            }
            _ => return Err(bad()),
        };
        let [x0, y0, x1, y1] = p.bbox.ok_or_else(bad)?;
        // The walker includes Bezier control points. The planner's masks
        // include at least that envelope plus any stroke reach.
        const TOL: f64 = 1e-4;
        if !masks
            .iter()
            .any(|[l, b, r, t]| x0 >= l - TOL && y0 >= b - TOL && x1 <= r + TOL && y1 <= t + TOL)
        {
            return Err(bad());
        }
        *counts.entry(identity).or_default() += 1;
    }
    Ok(counts)
}

pub(super) struct Slots {
    pub(super) original: Vec<Span>,
    pub(super) written: Vec<Span>,
}

/// The original start identifies one and only one edit. A splice with the
/// same start but a different part, extent or payload is not interchangeable.
/// The native subset can arrive in any order; offsets *after* the edit must
/// include the growth of all interleaved text and image replacements.
fn partition(plan: &PagePlan, regions: &[Span]) -> Result<Slots, VerifyFailure> {
    if plan.native_splices.is_empty()
        || plan.native_regions.is_empty()
        || plan.splices.len() != regions.len()
        || plan.splices.iter().any(|s| {
            s.joined.start > s.joined.end
                || s.local.start > s.local.end
                || s.joined.len() != s.local.len()
        })
        || plan
            .splices
            .windows(2)
            .any(|w| w[0].joined.end > w[1].joined.start || w[0].joined.start == w[1].joined.start)
    {
        return Err(refuse("invalid or overlapping vector plan"));
    }
    let mut claimed = vec![false; plan.splices.len()];
    let mut claim = |splice: &super::Splice| {
        let k = plan
            .splices
            .binary_search_by_key(&splice.joined.start, |s| s.joined.start)
            .map_err(|_| refuse("missing splice"))?;
        if claimed[k] || plan.splices[k] != *splice {
            return Err(refuse("ambiguous splice"));
        }
        claimed[k] = true;
        Ok(k)
    };
    for splice in plan.runs.iter().flat_map(|r| &r.splices) {
        claim(splice)?;
    }
    for image in &plan.images {
        for splice in image.splices() {
            claim(&splice)?;
        }
    }
    let mut indices = plan
        .native_splices
        .iter()
        .map(claim)
        .collect::<Result<Vec<_>, _>>()?;
    if claimed.contains(&false) {
        return Err(refuse("unassigned splice"));
    }
    indices.sort_unstable();
    Ok(Slots {
        original: indices
            .iter()
            .map(|&i| plan.splices[i].joined.clone())
            .collect(),
        written: indices.iter().map(|&i| regions[i].clone()).collect(),
    })
}

pub(super) fn check(
    before: &PageWalk,
    after: &PageWalk,
    plan: &PagePlan,
    regions: &[Span],
) -> Result<Slots, VerifyFailure> {
    let slots = partition(plan, regions)?;
    if plan
        .native_regions
        .iter()
        .any(|r| !r.iter().all(|v| v.is_finite()) || r[0] > r[2] || r[1] > r[3])
    {
        return Err(refuse("invalid vector plan"));
    }
    let mut shades = HashMap::new();
    for region in &slots.written {
        grammar(&after.ops, region, &mut shades)?;
    }
    let old = affected(before, &slots.original, &plan.native_regions, None)?;
    if old.is_empty()
        || old
            != affected(
                after,
                &slots.written,
                &plan.native_regions,
                Some(&mut shades),
            )?
        || !shades.is_empty()
    {
        return Err(refuse("vector paints changed"));
    }
    Ok(slots)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf_engine::text_edit::context::SnapshotContext;
    use crate::pdf_engine::text_edit::rewrite::{
        assemble_page_plan, plan_page_with_images, rebuild_parts, ImageEditIn, MoveIn, Splice,
    };
    use crate::pdf_engine::text_edit::runs::PageModel;
    use crate::pdf_engine::text_edit::testkit::producers::{DocBuilder, PageSpec, HELVETICA};
    use crate::pdf_engine::text_edit::tests_plan::{ctx, edit, model, ok_plan, style};
    use crate::pdf_engine::text_edit::verify::{after_regions, verify_proposed};

    const PATH: &str = "10 10 50 50 re f";
    const TEXT: &str = "BT /F1 11 Tf 20 20 Td (Test) Tj ET";
    const IMAGE: &str = "q 20 0 0 20 10 15 cm /Img Do Q";
    const MOVED: &str = "q 1 0 0 1 40 30 cm q 0 1 0 rg 10 10 50 50 re f Q Q";

    fn splice(range: Span, bytes: &str) -> Splice {
        Splice {
            part: 0,
            joined: range.clone(),
            local: range,
            bytes: bytes.as_bytes().to_vec(),
        }
    }

    fn fixture(content: &str) -> (SnapshotContext, PageModel) {
        let mut d = DocBuilder::new();
        let f = d.add(HELVETICA);
        let img = d.b.add_stream(
            "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8",
            &[128],
        );
        d.page(PageSpec::new(
            content.as_bytes(),
            &format!("/Font << /F1 {f} 0 R >> /XObject << /Img {img} 0 R >>"),
        ));
        let c = ctx(d.build());
        let m = model(&c, 0);
        assert!(m.page_reason.is_none(), "{:?}", m.page_detail);
        assert_eq!(m.walk.paints.len(), 3);
        (c, m)
    }

    // Deliberately forge planner output: a guard test must not depend on
    // the production planner rejecting malformed user requests earlier.
    fn verify(splices: Vec<Splice>) -> Result<(), VerifyFailure> {
        let (c, m) = fixture(&format!("{PATH} {TEXT} {IMAGE} 120 120 20 25 re S"));
        let mut plan = assemble_page_plan(&m.content, 0, Vec::new());
        plan.native_splices = splices.clone();
        plan.splices = splices;
        plan.native_regions = vec![[10., 10., 60., 60.], [50., 40., 100., 90.]];
        rebuild_parts(&m.content, &mut plan);
        verify_proposed(
            &c,
            (&plan.expected_content(&m.content), &m.walk, &m.runs),
            &plan,
        )
    }

    fn mixed() -> (SnapshotContext, PageModel, PagePlan) {
        let content =
            format!("{PATH} BT /F1 11 Tf 20 700 Td (Test) Tj ET {IMAGE} 120 120 20 25 re S");
        let (c, m) = fixture(&content);
        let span = m.walk.paints[1].span.as_ref().unwrap();
        let image = ImageEditIn {
            locator: format!(
                "v2:{}:0:i:p{}-{}:0",
                c.snap.fingerprint.sha256_hex(),
                span.start,
                span.end
            ),
            move_by: MoveIn { x: 12., y: 0. },
            size: None,
            effects: None,
        };
        let out =
            plan_page_with_images(&c, &m, &[edit(&m, "Test", "Tent", style())], &[image]).unwrap();
        let mut plan = ok_plan(&out).clone();
        assert_eq!((plan.runs.len(), plan.images.len()), (1, 1));
        // The moved path crosses a changed string and two zero-length image
        // insertions. Deliberately give the subset in reverse source order.
        let to = content.find("120 120").unwrap();
        plan.native_splices = vec![
            splice(to..to, &format!("{MOVED} ")),
            splice(0..PATH.len(), ""),
        ];
        plan.native_regions = vec![[10., 10., 60., 60.], [50., 40., 100., 90.]];
        plan.splices.extend_from_slice(&plan.native_splices);
        rebuild_parts(&m.content, &mut plan);
        (c, m, plan)
    }

    #[test]
    fn mixed_plan_preserves_the_image_and_text_grammars_and_probes() {
        let (c, m, mut plan) = mixed();
        let prove = |p: &PagePlan| {
            verify_proposed(&c, (&p.expected_content(&m.content), &m.walk, &m.runs), p)
        };
        assert_eq!(prove(&plan), Ok(()));

        // A balanced q Q belongs to the vector grammar, not the text grammar.
        // Even a matching run-level splice must not authorize it here.
        let text = &mut plan.runs[0].splices[0];
        let combined = plan
            .splices
            .iter_mut()
            .find(|s| s.joined == text.joined)
            .unwrap();
        text.bytes.extend_from_slice(b" q Q");
        *combined = text.clone();
        rebuild_parts(&m.content, &mut plan);
        assert_eq!(prove(&plan), Err(refuse("q")));
    }

    #[test]
    fn mixed_plan_rejects_ambiguous_or_unaccounted_splices() {
        let (_, _, plan) = mixed();
        let rejected = |p: &PagePlan| assert!(partition(p, &after_regions(&p.splices)).is_err());
        let mut duplicate = plan.clone();
        duplicate
            .native_splices
            .push(duplicate.runs[0].splices[0].clone());
        rejected(&duplicate);
        let mut missing = plan.clone();
        missing.native_splices.pop();
        rejected(&missing);
        let mut changed = plan.clone();
        changed.native_splices[0].bytes.push(b' ');
        rejected(&changed);
        let mut shared = plan.clone();
        let index = shared
            .splices
            .iter()
            .position(|s| s.joined.is_empty())
            .unwrap();
        let extra = splice(shared.splices[index].joined.clone(), MOVED);
        shared.native_splices.push(extra.clone());
        shared.splices.insert(index, extra);
        rejected(&shared);
        let mut overlap = plan;
        let extra = splice(2..4, MOVED);
        overlap.native_splices.push(extra.clone());
        overlap.splices.insert(1, extra);
        rejected(&overlap);
    }

    #[test]
    fn accepts_scoped_moves_and_reordering_around_unchanged_ink() {
        assert_eq!(verify(vec![splice(0..PATH.len(), MOVED)]), Ok(()));
        let at = PATH.len() + TEXT.len() + IMAGE.len() + 2;
        assert_eq!(
            verify(vec![
                splice(0..PATH.len(), ""),
                splice(at..at, &format!(" {MOVED}")),
            ]),
            Ok(())
        );
    }

    #[test]
    fn refuses_leaking_state_clipping_unbalanced_or_extra_paints() {
        for replacement in [
            "1 0 0 rg 10 10 50 50 re f",
            "q 10 10 50 50 re W f Q",
            "q 10 10 50 50 re f",
            "q 10 10 50 50 re f 20 20 m Q",
            "q 10 10 50 50 re B Q",
            "q 10 10 50 50 re f 10 10 50 50 re f Q",
            "q 10 10 500 500 re f Q",
            "q 10 10 50 50 re f /Img Do Q",
        ] {
            assert!(
                verify(vec![splice(0..PATH.len(), replacement)]).is_err(),
                "{replacement}"
            );
        }
    }

    #[test]
    fn refuses_an_original_slot_that_swallows_a_show_or_an_image() {
        let end = PATH.len() + TEXT.len() + 1;
        assert!(verify(vec![splice(0..end, MOVED)]).is_err());
        let image = end + 1..end + 1 + IMAGE.len();
        assert!(matches!(
            verify(vec![splice(image, MOVED)]),
            Err(VerifyFailure::PaintChanged { .. })
        ));
    }
}
