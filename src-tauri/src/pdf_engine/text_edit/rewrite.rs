//! The edit planner (SPEC §B.12): from a page model and the requested edits to exact replacement
//! bytes for the show ops of each edited run, the expected content parts, and the expectations
//! verification checks the re-walk against. A minimal diff keeps unchanged leading and trailing
//! glyphs with their codes and kerns; the pen after the run is compensated so every follower stays
//! where it was; style changes are written as `Tf`/`Tc`/`rg` and restored verbatim.
//!
//! Steps 1–4 (`rewrite/style.rs`): resolve, validate, normalise and check availability. Steps 5–8
//! (`rewrite/diff.rs`): targets, minimal diff, encoding, the new unit list. Steps 9–10
//! (`rewrite/layout.rs`): advances, column gaps, compensation, fit. Steps 11–14
//! (`rewrite/bytes.rs`): bytes, grammar, splices, expected parts. Step 15: the self-check through
//! `verify::walk_and_verify` before any IO; a failure is an internal `EDIT_VERIFY_FAILED` and qpdf
//! is never invoked.

mod bytes;
mod cff_scale;
mod diff;
mod image;
mod image_transform;
pub(crate) use image_transform::placed_image_operators;
pub(super) use image::image_span;
mod layout;
mod masks;
mod overlap;
mod rich;
mod style;

pub(crate) use style::letter_spacing_pt;

use crate::error::AppError;
use crate::pdf_engine::text_edit::content::PageContent;
use crate::pdf_engine::text_edit::context::SnapshotContext;
use crate::pdf_engine::text_edit::fonts::{Code, FontModel, TypingSurface};
use crate::pdf_engine::text_edit::lexer::Span;
use crate::pdf_engine::text_edit::limits::{EDITS_PER_PAGE_MAX, MOVE_MAX_PT};
use crate::pdf_engine::text_edit::reasons::{
    EditProblem, EditProblemCode, Face, ProblemCtx, TextWarningCode,
};
use crate::pdf_engine::text_edit::runs::PageModel;
use super::device_fonts;
use crate::pdf_engine::text_edit::state::Paint;
use crate::pdf_engine::text_edit::verify;
#[cfg(test)]
#[cfg(test)]
pub(crate) use bytes::assemble_page_plan;
#[cfg(test)]
pub(crate) use bytes::rebuild_parts;

use crate::pdf_engine::validate_output::ContentDigest;
use std::collections::HashMap;
use std::sync::Arc;

// Edit input types are defined here; dto.rs re-exports them and edit_overlay.rs uses
// `text_edit::rewrite::SourceTextStyleIn`.

/// Requested style, each field only when it differs from the run's current value.
#[derive(Debug, Clone, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceTextStyleIn {
    /// Clockwise quarter turns around the displaced baseline origin, always
    /// relative to the original, unrotated source run.
    pub turn: Option<u8>,
    pub size_pt: Option<f64>,
    pub face: Option<Face>,
    pub fill: Option<String>,
    pub letter_spacing_pt: Option<f64>,
    /// Explicit opt-in for additional native baselines in a single source run.
    /// A bare line feed is still invalid in ordinary single-line edits.
    pub line_height_pt: Option<f64>,
    /// Non-overlapping half-open ranges of Unicode scalars in the new text.
    #[serde(default)]
    pub spans: Vec<InlineStyle>,
}

#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InlineStyle {
    pub start: usize,
    pub end: usize,
    pub size_pt: Option<f64>,
    pub fill: Option<String>,
    pub font_key: Option<String>,
}

impl SourceTextStyleIn {
    pub fn is_empty(&self) -> bool {
        self.turn.unwrap_or_default() == 0
            && self.size_pt.is_none()
            && self.face.is_none()
            && self.fill.is_none()
            && self.letter_spacing_pt.is_none()
            && self.line_height_pt.is_none()
            && self.spans.is_empty()
    }
}

/// A user-space displacement of a source line, relative to where the line is in the source file.
#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveIn {
    pub x: f64,
    pub y: f64,
}

impl MoveIn {
    pub fn is_zero(&self) -> bool {
        self.x == 0.0 && self.y == 0.0
    }
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextEditIn {
    pub run_id: String,
    pub original_text: String,
    pub text: String,
    #[serde(default)]
    pub style: SourceTextStyleIn,
    /// Move the line by this unrotated user-space delta (text changes may move too).
    #[serde(default, rename = "move")]
    pub move_by: Option<MoveIn>,
}

/// Absolute dimensions of an occurrence's bounding box in unrotated PDF points, not pixels.
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize)]
pub struct ImageSizeIn {
    pub w: f64,
    pub h: f64,
}

/// A request to place one directly painted image occurrence on its page. The locator is the v2
/// occurrence id returned by `inspect_text_page` (`…:i:p{start}-{end}:{ordinal}`).
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageEditIn {
    pub locator: String,
    #[serde(default, rename = "move")]
    pub move_by: MoveIn,
    /// With no size, preserve the existing placement's dimensions exactly.
    pub size: Option<ImageSizeIn>,
    pub effects: Option<ImageEffects>,
}

/// Edits are relative to the original occurrence, not previous preview pixels.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageEffects {
    pub replacement: Option<ImageReplacement>,
    pub turn: u8,
    pub flip_x: bool,
    pub flip_y: bool,
    pub crop: Option<ImageCrop>,
    /// Only removes an isolated single-image crop proven by the walker.
    pub reveal_original: bool,
    pub remove: bool,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct ImageReplacement {
    pub path: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Copy, serde::Deserialize)]
pub struct ImageCrop {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Placement of one occurrence: preserve its original `Do` and verify the resulting CTM.
#[derive(Debug, Clone)]
pub struct ImagePlan {
    pub covered: Span,
    /// The selected `Do`'s span in the page's joined content.
    pub span: Span,
    /// The content part holding it, and the local insertion points.
    pub part: usize,
    pub local_prefix: Span,
    pub local_suffix: Span,
    pub new_ctm: [f64; 6],
    /// Checked, serialized local transformation, also used to derive the expected CTM.
    pub cm: String,
    pub old_bbox: [f64; 4],
    pub new_bbox: [f64; 4],
    pub clip: Option<[f64; 4]>,
    pub remove: bool,
    pub replacement: Option<(String, ImageReplacement)>,
    pub old_name: Vec<u8>,
    pub retire_name: bool,
}

/// What the replacement sets. Numbers are the values read back from what is written.
#[derive(Clone)]
pub struct StyleTarget {
    pub turn: u8,
    pub tfs: f64,
    /// The `Tf` operand to write: the original token when the size is unchanged.
    pub tfs_token: Vec<u8>,
    pub tc: f64,
    pub fill: Option<[f64; 3]>,
    pub face_surface: Option<TypingSurface>,
    pub size_changed: bool,
    pub tc_changed: bool,
    pub fill_changed: bool,
    pub face_changed: bool,
    /// The requested face (verification recomputes the allowed fonts from it).
    pub face: Option<Face>,
    /// Extraction can renumber objects. Match the requested resource and font
    /// content against the independently walked page, never a preview object ID.
    pub requested_font: Option<(Vec<u8>, u64)>,
    /// The requested effective size in points (the original one when unchanged).
    pub effective_size: f64,
}

impl std::fmt::Debug for StyleTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StyleTarget")
            .field("turn", &self.turn)
            .field("tfs", &self.tfs)
            .field("tc", &self.tc)
            .field("fill", &self.fill)
            .field("size_changed", &self.size_changed)
            .field("tc_changed", &self.tc_changed)
            .field("fill_changed", &self.fill_changed)
            .field("face_changed", &self.face_changed)
            .field("face", &self.face)
            .finish()
    }
}

impl Clone for TypingSurface {
    fn clone(&self) -> Self {
        TypingSurface {
            fonts: self
                .fonts
                .iter()
                .map(|(n, m)| (n.clone(), Arc::clone(m)))
                .collect(),
        }
    }
}

#[derive(Debug, Clone)]
pub enum NewUnit {
    /// A unit of the run kept as it is (index in `TextRun::units`).
    Kept(usize),
    /// A newly encoded glyph (`font` indexes the typing surface used).
    Code { font: usize, code: Code },
    /// A typed space written as a TJ number (§A.3.4 kern mode).
    KernSpace(f64),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Splice {
    pub part: usize,
    pub local: Span,
    pub joined: Span,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct ExpectedRun {
    pub run_id: String,
    /// The text the planned glyphs decode to (synthetic spaces as " ").
    pub text: String,
    /// Font resource (empty for an ExtGState font), font content hash and code of every glyph.
    pub glyphs: Vec<(Vec<u8>, u64, Code)>,
    pub prefix_glyphs: usize,
    pub suffix_glyphs: usize,
    /// The user-space displacement of the whole line (the move request, after validation).
    pub move_user: (f64, f64),
    /// Displacement of the first kept suffix glyph (`Δ·dir`).
    pub shift_user: (f64, f64),
    /// Suffix glyph index (in `glyphs`) from which the displacement is 0 (a column gap absorbed Δ).
    pub unshifted_from: Option<usize>,
    pub origin: (f64, f64),
    /// Signed user-space reading axes, before and after the edit. Poppler
    /// splits diagonal lines into page-ordered word fragments.
    pub source_dir: (f64, f64),
    pub dir: (f64, f64),
    pub primary_pen_after: (f64, f64),
    pub member_pen_after: Vec<(f64, f64)>,
    pub tfs: f64,
    pub effective_size: f64,
    pub tc: f64,
    pub fill: Paint,
    /// Per member: the number of show ops its replacement emits.
    pub emitted_records: Vec<usize>,
    // ---- additions (T4, see DEVIATIONS) ----
    /// The joined-buffer spans of the members, primary first: the id-free identity of the run.
    pub member_spans: Vec<Span>,
    /// Expected user-space origin of every glyph (the new layout, from the written numbers).
    pub glyph_origins: Vec<(f64, f64)>,
    /// The glyph was newly encoded (its code must be drawable, B3).
    pub glyph_new: Vec<bool>,
    /// A kept glyph's (member, glyph index in that member's record).
    pub kept_from: Vec<Option<(usize, usize)>>,
    /// User-space boxes covering every old and new glyph (A5 render masks): one per new glyph,
    /// in `glyph_origins` order, then the old glyphs' (`new_glyph_masks`).
    pub mask_boxes: Vec<[f64; 4]>,
    /// User-space boxes of the old glyphs' own ink, as tight as known (the program's outline
    /// box, else the advance; `rewrite/masks.rs` `ink_box`): A5 checks the pixels of the glyphs no
    /// edit changes outside them and the new glyphs' masks (review-verify HIGH-A).
    pub old_ink_boxes: Vec<[f64; 4]>,
    /// The non-space glyph sequence changed (A5 `EDIT_NOT_VISIBLE`).
    pub glyphs_changed: bool,
    /// The text the user asked for, copied from the request (never derived from the planned
    /// glyphs): A4 and A5 compare what the file reads back with it.
    pub requested_text: String,
}

impl ExpectedRun {
    /// The new glyphs' masks: the first `glyph_origins.len()` of `mask_boxes`.
    pub fn new_glyph_masks(&self) -> &[[f64; 4]] {
        self.mask_boxes
            .get(..self.glyph_origins.len())
            .unwrap_or(&self.mask_boxes)
    }
}

#[derive(Debug, Clone)]
pub struct RunPlan {
    pub run_id: String,
    pub target: StyleTarget,
    /// One per member, primary first.
    pub splices: Vec<Splice>,
    pub expected: ExpectedRun,
    /// Additional rows and inline spans share the original show operator.
    pub continuations: Vec<Continuation>,
    pub new_rect: [f64; 4],
}

#[derive(Debug, Clone)]
pub struct Continuation {
    pub expected: ExpectedRun,
    pub target: StyleTarget,
    pub separator: &'static str,
}

#[derive(Debug, Clone)]
pub struct EditVerdict {
    pub run_id: String,
    pub problem: Option<EditProblem>,
    pub delta_pt: f64,
    pub new_rect: Option<[f64; 4]>,
    pub caret_offsets: Option<Vec<f64>>,
    pub warnings: Vec<TextWarningCode>,
}

impl EditVerdict {
    pub(crate) fn failed(run_id: &str, problem: EditProblem) -> EditVerdict {
        EditVerdict {
            run_id: run_id.to_string(),
            problem: Some(problem),
            delta_pt: 0.0,
            new_rect: None,
            caret_offsets: None,
            warnings: Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct PagePlan {
    pub(super) relocations: super::native_paint::Relocations,
    /// In PDF coordinates, including the stroke and both sides of the change.
    pub native_regions: Vec<[f64; 4]>,
    /// Exact vector subset of the final splice list, in original page coordinates.
    pub native_splices: Vec<Splice>,
    pub device_fonts: device_fonts::Additions,
    pub page_index: u32,
    pub runs: Vec<RunPlan>,
    /// One per moved image, in request order.
    pub images: Vec<ImagePlan>,
    /// Sorted by joined start.
    pub splices: Vec<Splice>,
    pub expected_parts: Vec<Vec<u8>>,
    pub edited_parts: Vec<usize>,
    pub expected_joined: Vec<u8>,
    pub expected_page_digest: ContentDigest,
}

impl PagePlan {
    /// The page content after the edit, in the same parts as `content`.
    pub fn expected_content(&self, content: &PageContent) -> PageContent {
        let replaced: Vec<(usize, Vec<u8>)> = self
            .edited_parts
            .iter()
            .filter_map(|i| Some((*i, self.expected_parts.get(*i)?.clone())))
            .collect();
        content.with_replaced_parts(&replaced)
    }
}

/// `plan` is `None` iff any verdict has a problem or every edit is a no-op.
pub struct PlanOutcome {
    pub verdicts: Vec<EditVerdict>,
    pub plan: Option<PagePlan>,
}

/// A problem with a code only (and a technical detail).
pub(crate) fn problem(code: EditProblemCode, detail: impl Into<String>) -> EditProblem {
    EditProblem::new(code, Some(detail.into()))
}

/// `BAD_EDIT`: a malformed request (not a user problem).
pub(crate) fn bad_edit(detail: &str) -> AppError {
    AppError::new(
        "BAD_EDIT",
        "Unsupported edit data",
        "A text change has a style value OffPDF can't apply.",
    )
    .with_details(detail.to_string())
}

fn too_many_edits(n: usize) -> AppError {
    AppError::new(
        "TOO_MANY_TEXT_EDITS",
        "Too many text changes",
        format!("This save has more than {EDITS_PER_PAGE_MAX} changed lines on one page."),
    )
    .with_suggestion("Save in smaller batches.")
    .with_details(format!("edits on one page: {n}"))
}

/// Plans every edit of one page (verdicts in request order), then self-checks the whole page plan
/// by re-walking the expected content in the same context. `AppError` only for a malformed
/// request (`BAD_EDIT`, `TOO_MANY_TEXT_EDITS`) or an internal self-check failure
/// (`EDIT_VERIFY_FAILED`).
#[cfg(test)]
pub fn plan_page(
    ctx: &SnapshotContext,
    model: &PageModel,
    edits: &[TextEditIn],
) -> Result<PlanOutcome, AppError> {
    plan_page_with_images(ctx, model, edits, &[])
}

/// Plans text changes and image moves of one page together. A page with only image moves is
/// planned too (the text-only path never was); verdicts are in request order, text edits first.
#[cfg(test)]
pub fn plan_page_with_images(
    ctx: &SnapshotContext,
    model: &PageModel,
    edits: &[TextEditIn],
    images: &[ImageEditIn],
) -> Result<PlanOutcome, AppError> {
    plan_source_page(ctx, model, edits, images, &[])
}

/// Plan all three kinds against one immutable page, never the bytes of a
/// previous preview. The verifier checks each splice under its own grammar.
pub fn plan_source_page(
    ctx: &SnapshotContext,
    model: &PageModel,
    edits: &[TextEditIn],
    images: &[ImageEditIn],
    artwork: &[super::native_paint::NativePaintEdit],
) -> Result<PlanOutcome, AppError> {
    // Continuations require the same planning and verification as separate edits.
    let mut lines = edits.len().saturating_add(images.len()).saturating_add(artwork.len());
    if lines > EDITS_PER_PAGE_MAX {
        return Err(too_many_edits(lines));
    }
    for e in edits {
        style::validate_style(&e.style)?;
        style::validate_move(e.move_by)?;
        // Two new cuts per range at most. Bound expensive planning up front.
        lines = lines.saturating_add(e.style.spans.len().saturating_mul(2));
        if lines > EDITS_PER_PAGE_MAX {
            return Err(too_many_edits(lines));
        }
        if e.style.line_height_pt.is_some() {
            lines = lines.saturating_add(e.text.matches('\n').count());
            if lines > EDITS_PER_PAGE_MAX {
                return Err(too_many_edits(lines));
            }
        }
    }
    for e in images {
        style::validate_move(Some(e.move_by))?;
        if let Some(fx) = &e.effects {
            if fx.turn > 3 || fx.crop.is_some_and(|c| {
                ![c.x, c.y, c.w, c.h].iter().all(|n| n.is_finite())
                    || c.x < 0. || c.y < 0. || c.w <= 0. || c.h <= 0.
                    || c.x + c.w > 1. + 1e-9 || c.y + c.h > 1. + 1e-9
            }) {
                return Err(bad_edit("invalid image rotation or crop"));
            }
            if fx.reveal_original && (fx.replacement.is_some() || fx.remove) {
                return Err(bad_edit("cannot restore the crop of a different image"));
            }
            if fx.remove && (fx.crop.is_some() || fx.replacement.is_some() || fx.turn != 0
                || fx.flip_x || fx.flip_y || e.size.is_some() || !e.move_by.is_zero()) {
                return Err(bad_edit("cannot combine image deletion with another edit"));
            }
            if fx.replacement.as_ref().is_some_and(|r| r.path.is_empty() || r.sha256.len() != 64
                || !r.sha256.bytes().all(|v| v.is_ascii_hexdigit())) {
                return Err(bad_edit("missing replacement image identity"));
            }
        }
        if let Some(size) = e.size {
            if [size.w, size.h].iter().any(|v| !v.is_finite() || *v <= 0.0 || *v > MOVE_MAX_PT) {
                return Err(bad_edit("image size must be positive and within the page size limit"));
            }
        }
    }
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for e in edits {
        *counts.entry(e.run_id.as_str()).or_insert(0) += 1;
    }
    let mut verdicts = Vec::with_capacity(edits.len().saturating_add(images.len()));
    let mut runs: Vec<RunPlan> = Vec::new();
    let mut device_fonts = device_fonts::prepare(edits)?;
    let mut masks = masks::MaskFonts::new(ctx.doc());
    for p in device_fonts.values() {
        if model.walk.page_fonts.iter().any(|(n, m)| n == p.resource.as_bytes() && m.content_hash != p.model.content_hash) {
            return Err(bad_edit("font resource name already in use"));
        }
        masks.device_font(p);
    }
    for e in edits {
        if counts.get(e.run_id.as_str()).copied().unwrap_or(0) > 1 {
            verdicts.push(EditVerdict::failed(
                &e.run_id,
                problem(
                    EditProblemCode::EditConflict,
                    "the same line is changed twice",
                ),
            ));
            continue;
        }
        match plan_edit(model, e, &mut masks, &device_fonts) {
            Ok((verdict, Some(run_plan))) => {
                let overlaps = runs.iter().flat_map(|r| &r.splices).any(|s| {
                    run_plan
                        .splices
                        .iter()
                        .any(|t| t.joined.start < s.joined.end && s.joined.start < t.joined.end)
                });
                if overlaps {
                    verdicts.push(EditVerdict::failed(
                        &e.run_id,
                        problem(EditProblemCode::EditConflict, "overlapping replacements"),
                    ));
                } else {
                    verdicts.push(verdict);
                    runs.push(run_plan);
                }
            }
            Ok((verdict, None)) => verdicts.push(verdict),
            Err(p) => verdicts.push(EditVerdict::failed(&e.run_id, p)),
        }
    }
    let mut image_counts: HashMap<&str, usize> = HashMap::new();
    for e in images {
        *image_counts.entry(e.locator.as_str()).or_insert(0) += 1;
    }
    let mut image_plans: Vec<ImagePlan> = Vec::new();
    for e in images {
        if image_counts.get(e.locator.as_str()).copied().unwrap_or(0) > 1 {
            verdicts.push(EditVerdict::failed(
                &e.locator,
                problem(
                    EditProblemCode::EditConflict,
                    "the same image is moved twice",
                ),
            ));
            continue;
        }
        let (verdict, plan) = image::plan_image(ctx, model, e, &runs, &image_plans);
        if let Some(p) = plan {
            image_plans.push(p);
        }
        verdicts.push(verdict);
    }
    if verdicts.iter().any(|v| v.problem.is_some()) || (runs.is_empty() && image_plans.is_empty() && artwork.is_empty())
    {
        return Ok(PlanOutcome {
            verdicts,
            plan: None,
        });
    }
    // A reopened page may already contain the exact program. Use its real
    // resource for the proof and avoid embedding the same bytes a second time.
    device_fonts.retain(|_, p| !model.walk.page_fonts.iter().any(|(n, m)|
        n == p.resource.as_bytes() && m.content_hash == p.model.content_hash));
    // Only detach a resource when no other invocation needs it. Other pages can
    // share the original dictionary; resource updates always make a page-local copy.
    let mut uses = std::collections::HashMap::<&[u8], usize>::new();
    for paint in &model.walk.paints {
        if let super::walker::PaintKind::ImageXObject {name, ..} = &paint.kind {
            *uses.entry(name.as_slice()).or_default() += 1;
        }
    }
    for image in &image_plans {
        if image.remove || image.replacement.is_some() {
            if let Some(count) = uses.get_mut(image.old_name.as_slice()) {
                *count = count.saturating_sub(1);
            }
        }
    }
    for image in &mut image_plans {
        image.retire_name = uses.get(image.old_name.as_slice()) == Some(&0);
    }
    // The immutable input doesn't contain newly allocated image resources yet.
    // Rehearse the exact transformations against the original Do. The staged
    // document is then checked with the real names, graph and pixels in Phase A.
    let native = super::native_paint::plan(ctx, model, artwork)
        .map_err(|detail| bad_edit(&detail))?;
    if !artwork.is_empty() && !native.has_changes() {
        return Err(bad_edit("no verifiable artwork change"));
    }
    let replacing = image_plans.iter().any(|p| p.replacement.is_some());
    if replacing {
        let mut probe = image_plans.clone();
        for image in &mut probe { image.replacement = None; }
        let mut check = bytes::assemble_page_plan_with_images(&model.content, model.page_index, runs.clone(), probe);
        check.device_fonts = device_fonts.clone();
        merge_native(model, &mut check, native.clone())?;
        self_check(ctx, model, &check)?;
    }
    let mut plan = bytes::assemble_page_plan_with_images(
        &model.content,
        model.page_index,
        runs,
        image_plans,
    );
    plan.device_fonts = device_fonts;
    merge_native(model, &mut plan, native)?;
    if !replacing { self_check(ctx, model, &plan)?; }
    overlap::reconcile(model, &plan.runs, &mut verdicts);
    Ok(PlanOutcome {
        verdicts,
        plan: Some(plan),
    })
}

/// Each rewrite owns its source interval. Applying two insertions at exactly
/// the same point would make their graphics-state nesting order ambiguous.
fn merge_native(
    model: &PageModel,
    plan: &mut PagePlan,
    mut native: super::native_paint::NativePlan,
) -> Result<(), AppError> {
    if !native.has_changes() {
        return Ok(());
    }
    let splices = std::mem::take(&mut native.splices);
    plan.native_regions = std::mem::take(&mut native.masks);
    plan.splices.extend_from_slice(&splices);
    plan.native_splices = splices;
    plan.splices.sort_by_key(|s| s.joined.start);
    if plan.splices.windows(2).any(|pair| {
        let (left, right) = (&pair[0].joined, &pair[1].joined);
        left.start == right.start || left.end > right.start
    }) {
        return Err(bad_edit("overlapping source edits; save a copy before combining these changes"));
    }
    bytes::rebuild_parts(&model.content, plan);
    native.restack(plan).map_err(bad_edit)?;
    Ok(())
}

/// Step 15: the expected content re-walked in the same context must pass `verify_page`.
fn self_check(ctx: &SnapshotContext, model: &PageModel, plan: &PagePlan) -> Result<(), AppError> {
    let after = plan.expected_content(&model.content);
    let walks = (&after, &*model.walk, &model.runs[..]);
    verify::verify_proposed(ctx, walks, plan).map_err(
        |failure| {
            let p = problem(
                EditProblemCode::EditVerifyFailed,
                format!("self-check: {failure}"),
            );
            let ctx = ProblemCtx {
                page_number: Some(model.page_index.saturating_add(1)),
                file_name: None,
                face: None,
                reason: None,
            };
            EditProblemCode::EditVerifyFailed.to_app_error(&p, &ctx)
        },
    )
}

/// One edit: `(verdict, plan)`; the plan is `None` for a no-op.
fn plan_edit(
    model: &PageModel,
    edit: &TextEditIn,
    masks: &mut masks::MaskFonts<'_>,
    devices: &device_fonts::Additions,
) -> Result<(EditVerdict, Option<RunPlan>), EditProblem> {
    if edit.style.line_height_pt.is_none() && edit.style.spans.is_empty() {
        return plan_line(model, edit, masks, None, None, devices);
    }
    rich::plan(model, edit, masks, devices)
}

fn plan_line(
    model: &PageModel,
    edit: &TextEditIn,
    masks: &mut masks::MaskFonts<'_>,
    // An unchanged first fragment still anchors the following native shows.
    fragment: Option<usize>,
    font_key: Option<&str>,
    devices: &device_fonts::Additions,
) -> Result<(EditVerdict, Option<RunPlan>), EditProblem> {
    let run = style::resolve(model, edit)?;
    style::validate_text(&edit.text)?;
    let primary = run
        .members
        .first()
        .and_then(|i| model.walk.records.get(*i))
        .ok_or_else(|| problem(EditProblemCode::EditVerifyFailed, "run without members"))?;
    let primary_model: Option<Arc<FontModel>> = primary.font.clone();
    let mut wanted = style::normalise(run, &edit.style);
    let move_by = edit.move_by.unwrap_or_default();
    if edit.text.is_empty() {
        // Removing a line draws nothing: there is no style or place to apply.
        wanted = SourceTextStyleIn::default();
    }
    let move_user = if edit.text.is_empty() || move_by.is_zero() {
        (0.0, 0.0)
    } else {
        (move_by.x, move_by.y)
    };
    if fragment.is_none() && edit.text == run.text && font_key.is_none()
        && wanted.is_empty() && move_user == (0.0, 0.0)
    {
        return Ok((
            EditVerdict {
                run_id: run.id.clone(),
                problem: None,
                delta_pt: 0.0,
                new_rect: Some(run.rect),
                caret_offsets: Some(run.caret_offsets.clone()),
                warnings: Vec::new(),
            },
            None,
        ));
    }
    let mut face_surface = style::availability(
        run,
        primary_model.as_deref(),
        &model.walk.page_fonts,
        &wanted,
        &edit.text,
    )?;
    if let Some(key) = font_key {
        face_surface = Some(rich::font(model, run, key, devices)?);
    }
    let mut target = style::targets(primary, run, &wanted, face_surface)?;
    if font_key.is_some() {
        let (name, font) = target.face_surface.as_ref().and_then(|s| s.fonts.first())
            .ok_or_else(|| problem(EditProblemCode::FaceUnavailable, "missing requested font"))?;
        target.requested_font = Some((name.clone(), font.content_hash));
    }
    let surface = match &target.face_surface {
        Some(s) => s.clone(),
        None => model.surface(run),
    };
    let new_units = diff::new_units(model, run, &surface, &target, &edit.text)?;
    let laid = layout::lay_out(masks, model, run, &surface, &target, &new_units, move_user)?;
    if laid.text != edit.text {
        // Every later check compares the file with the request, not with the planner's reading
        // of its own glyphs; a plan that would not read back as typed never leaves here.
        return Err(problem(
            EditProblemCode::EditVerifyFailed,
            "the new line would not read back as typed",
        ));
    }
    let verdict = EditVerdict {
        run_id: run.id.clone(),
        problem: None,
        delta_pt: laid.delta_pt,
        new_rect: Some(laid.new_rect),
        caret_offsets: Some(laid.caret_offsets.clone()),
        warnings: laid.warnings.clone(),
    };
    drop(new_units);
    let run_plan = bytes::run_plan(model, run, &edit.text, target, laid, fragment.is_some_and(|i| i > 0))?;
    Ok((verdict, Some(run_plan)))
}
