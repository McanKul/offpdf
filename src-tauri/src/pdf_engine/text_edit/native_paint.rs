//! Native page artwork. Never infer graphics-state independence from the
//! displayed bounding box: move only programs proven self-contained.
use super::context::SnapshotContext;
use super::dto::RectDto;
use super::geometry::Matrix;
use super::lexer::Span;
use super::rewrite::Splice;
use super::runs::PageModel;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

mod copy;
pub(super) mod gradient;
mod nodes;
mod order;
mod rules;
mod scan;
pub(super) use order::Relocations;
#[cfg(test)]
mod tests;
mod write;

// This list is supplementary; never consume the full model/IPC budget on
// individual glyph outlines or on a chart with thousands of decorations.
const MAX_PAINTS: usize = 512;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativePaintDto {
    pub locator: String,
    pub kind: String,
    pub rect: RectDto,
    /// Effective page-space clip, when tighter than the visible page. The
    /// entire destination rect must fit, not just its lower-left corner.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub move_bounds: Option<RectDto>,
    pub fill: Option<String>,
    pub stroke: Option<String>,
    /// This path can be recreated by an opaque, fill-only RGB rectangle.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub copy_fill: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copy_path: Option<CopyPath>,
    pub stack: String,
    pub rank: u32,
    /// IDs of the original runs / image invocation, never vector geometry.
    pub members: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CopyPath {
    /// Coordinates in the unrotated PDF rectangle, measured down from its top.
    pub path: crate::pdf_engine::edit_overlay::vector::VectorPath,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stroke_width: Option<f64>,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct NativeRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativePaintEdit {
    pub locator: String,
    /// Normalized numeric geometry, before rotation. Paint stays on the source.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<crate::pdf_engine::edit_overlay::vector::VectorPath>,
    /// Clockwise quarter turns of the original path, before fitting it to
    /// the final page-space rectangle. Without a rectangle, keep its centre.
    pub turn: Option<u8>,
    pub rect: Option<NativeRect>,
    pub fill: Option<String>,
    pub stroke: Option<String>,
    pub rank: Option<u32>,
}

type Bounds = [f64; 4];

struct Path {
    start: usize,
    end: usize,
    ctm: Matrix,
    // Stroke reach in each page axis; includes joins and square caps.
    pad: [f64; 2],
    clip: Bounds,
    // Local construction for a rule trimmed by the page's rectangular clip.
    // Used on a transform only; a recolour preserves the source coordinates.
    trimmed: Option<String>,
}

struct Paint {
    dto: NativePaintDto,
    span: Span,
    part: usize,
    // Reordering moves a complete text or image envelope, never rewrites its payload.
    path: Option<Path>,
}

#[derive(Default, Clone)]
pub(super) struct NativePlan {
    pub splices: Vec<Splice>,
    pub masks: Vec<Bounds>,
    pub order_regions: Vec<Bounds>,
    orders: Vec<order::Order>,
}

impl NativePlan {
    pub(super) fn has_changes(&self) -> bool {
        !self.masks.is_empty() || !self.orders.is_empty()
    }
}

pub fn inspect(ctx: &SnapshotContext, model: &PageModel) -> Vec<NativePaintDto> {
    scan::stacks(ctx, model)
        .into_iter()
        .flatten()
        .map(|p| p.dto)
        .collect()
}

/// Same envelopes and order presented to the editor. A layer-order request
/// names an ordinal, never a client-supplied byte offset or PDF instruction.
pub(super) fn paint_spans(ctx: &SnapshotContext, model: &PageModel) -> Vec<Span> {
    scan::stacks(ctx, model).into_iter().flatten().map(|p| p.span).collect()
}

/// Join by source byte spans, never by geometry or by resource name. Two
/// invocations can share both. Only the read-side DTO needs this association;
/// the planner independently resolves every requested paint locator.
pub(super) fn bind_members(
    model: &PageModel,
    images: &[super::dto::ImageOccurrenceDto],
    artwork: &mut [NativePaintDto],
) {
    // Inspection emits disjoint, ordered envelopes. Read back only the
    // internal locator suffix produced by scan, not a client-supplied ID.
    let anchors: Vec<(Span, usize)> = artwork
        .iter()
        .enumerate()
        .filter(|(_, p)| matches!(p.kind.as_str(), "image" | "text"))
        .filter_map(|(i, p)| {
            let (_, offsets) = p.locator.rsplit_once(':')?;
            let (a, b) = offsets.split_once('-')?;
            Some((a.parse().ok()?..b.parse().ok()?, i))
        })
        .collect();
    if anchors.is_empty() {
        return;
    }
    let owner = |span: &Span| {
        let i = anchors.partition_point(|(outer, _)| outer.end <= span.start);
        let (outer, idx) = anchors.get(i)?;
        (outer.start <= span.start && span.end <= outer.end).then_some(*idx)
    };
    // Run IDs encode each contributing show. Bound both total duplicated
    // strings and members per anchor. Never ship a partial selection box.
    const MAX_MEMBERS: usize = 128;
    let mut left = 128 * 1024usize;
    let mut incomplete = vec![false; artwork.len()];
    let mut add = |i: usize, kind: &str, id: &str| {
        let anchor = &mut artwork[i];
        if incomplete[i] || anchor.kind != kind {
            return;
        }
        if anchor.members.len() >= MAX_MEMBERS || id.len() > left {
            anchor.members.clear();
            incomplete[i] = true;
            return;
        }
        left -= id.len();
        anchor.members.push(id.to_owned());
    };
    // A line can join shows from adjacent BT/ET pairs. Its ID cannot be
    // moved with either pair alone. Keep track of fully owned shows so that
    // these and unlisted runs cannot leave a partial set of movable IDs.
    let mut covered = vec![false; model.walk.records.len()];
    for run in &model.runs {
        let member = |idx: &usize| {
            let record = model.walk.records.get(*idx)?;
            owner(record.span.as_ref()?)
        };
        let Some(first) = run.members.first().and_then(member) else {
            continue;
        };
        if run.members.iter().all(|i| member(i) == Some(first)) {
            add(first, "text", &run.id);
            for &idx in &run.members {
                covered[idx] = true;
            }
        }
    }
    for image in images {
        if let Some(i) = super::rewrite::image_span(&image.locator)
            .as_ref()
            .and_then(owner)
        {
            add(i, "image", &image.locator);
        }
    }
    for (record, bound) in model.walk.records.iter().zip(covered) {
        if bound || record.depth != 0 || record.glyphs.is_empty() {
            continue;
        }
        if let Some(i) = record.span.as_ref().and_then(owner) {
            artwork[i].members.clear();
        }
    }
}

/// A request is a sparse permutation of original ranks, never a replay of
/// client-provided path bytes. Rebuild every locator from the snapshot.
pub(super) fn plan(
    ctx: &SnapshotContext,
    model: &PageModel,
    edits: &[NativePaintEdit],
) -> Result<NativePlan, String> {
    if edits.len() > MAX_PAINTS {
        return Err("Too many vector changes on this page.".into());
    }
    if edits.is_empty() {
        return Ok(NativePlan::default());
    }
    let mut requested = HashMap::with_capacity(edits.len());
    let mut budget = crate::pdf_engine::edit_overlay::vector::MAX_DOCUMENT_COMMANDS;
    for edit in edits {
        if let Some(path) = &edit.path {
            budget = budget.checked_sub(path.commands.len()).ok_or("Too many edited path nodes.")?;
        }
        if requested.insert(edit.locator.as_str(), edit).is_some() {
            return Err("The same layer was changed twice.".into());
        }
    }
    let mut plan = NativePlan::default();
    for group in scan::stacks(ctx, model) {
        let changes: Vec<_> = group
            .iter()
            .map(|p| requested.remove(p.dto.locator.as_str()))
            .collect();
        if changes.iter().all(Option::is_none) {
            continue;
        }
        write::stack(&model.content, &group, &changes, &mut plan)?;
    }
    if !requested.is_empty() {
        return Err("This layer is no longer available on the source page.".into());
    }
    Ok(plan)
}
