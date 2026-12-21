//! Per-line planning sees the original neighbour, even when the same edit
//! moves it out of the way. Only a complete, checked page plan can resolve it.
use super::{EditVerdict, PageModel, RunPlan, TextWarningCode};
use crate::pdf_engine::text_edit::{
    geometry::{dot, sub},
    limits::DRIFT_TOLERANCE_PT,
};
use std::collections::HashMap;

fn separate([x, y, w, h]: [f64; 4], [u, v, a, b]: [f64; 4]) -> bool {
    x + w <= u + DRIFT_TOLERANCE_PT
        || u + a <= x + DRIFT_TOLERANCE_PT
        || y + h <= v + DRIFT_TOLERANCE_PT
        || v + b <= y + DRIFT_TOLERANCE_PT
}

pub(super) fn reconcile(model: &PageModel, plans: &[RunPlan], verdicts: &mut [EditVerdict]) {
    let warning = TextWarningCode::NextTextOverlap;
    if plans.len() < 2 || !verdicts.iter().any(|v| v.warnings.contains(&warning)) {
        return;
    }
    // Hash each source ID once. At most EDITS_PER_PAGE_MAX × RUNS_PER_PAGE_MAX
    // pairs per pass; a rich run's box includes all of its continuations.
    let by_id: HashMap<_, _> = plans.iter().map(|p| (p.run_id.as_str(), p)).collect();
    let rows: Vec<_> = model
        .runs
        .iter()
        .map(|r| (r, by_id.get(r.id.as_str()).copied()))
        .collect();
    let clear = |plan: &RunPlan| {
        rows.iter().all(|(row, change)| {
            change.is_some_and(|p| std::ptr::eq(p, plan))
                || separate(plan.new_rect, change.map_or(row.rect, |p| p.new_rect))
        })
    };
    for v in verdicts
        .iter_mut()
        .filter(|v| v.warnings.contains(&warning))
    {
        let Some((source, Some(edited))) = rows.iter().find(|(r, _)| r.id == v.run_id) else {
            continue;
        };
        // Zero means the source obstacle search ran out of budget. Never
        // reinterpret that conservative marker as a known neighbour.
        let Some(distance) = source.next_obstacle.filter(|d| *d > 0.) else {
            continue;
        };
        let mut neighbours = rows.iter().filter(|(other, _)| {
            let offset = sub(other.origin, source.origin);
            other.dir == source.dir
                && dot(offset, source.up).abs() <= DRIFT_TOLERANCE_PT
                && (dot(offset, source.dir) - distance).abs() <= 1e-6
        });
        let Some((_, Some(next))) = neighbours.next() else {
            continue;
        };
        if neighbours.next().is_none()
            && next.expected.move_user != (0., 0.)
            && clear(edited)
            && clear(next)
        {
            v.warnings.retain(|w| *w != warning);
        }
    }
}
