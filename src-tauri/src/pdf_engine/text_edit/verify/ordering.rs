//! Align the walked operators with the pre-restack splice table. Only the
//! planner's offsets change; the state, resources and glyphs are still those
//! read from the actual rendered order. Never sort text into passing.
use super::{PagePlan, PageWalk, VerifyFailure};

pub(super) fn align(
    walk: &mut PageWalk,
    plan: &PagePlan,
    regular: bool,
) -> Result<(), VerifyFailure> {
    let order = &plan.relocations;
    if !order.active() {
        return Ok(());
    }
    let bad = || VerifyFailure::ForbiddenOperator {
        op: "crossed layer boundary",
    };
    for op in &mut walk.ops {
        order.translate(&mut op.span, regular).map_err(|_| bad())?;
    }
    for paint in &mut walk.paints {
        order
            .translate(paint.span.as_mut().ok_or_else(bad)?, regular)
            .map_err(|_| bad())?;
    }
    let mut end = 0;
    for show in &mut walk.records {
        let span = show.span.as_mut().ok_or_else(bad)?;
        order.translate(span, regular).map_err(|_| bad())?;
        if span.start < end {
            return Err(bad());
        }
        end = span.end;
    }
    walk.ops.sort_unstable_by_key(|op| op.span.start);
    walk.paints
        .sort_unstable_by_key(|p| p.span.as_ref().map(|s| s.start));
    Ok(())
}
