//! DTOs of the text-edit Tauri commands (SPEC §B.20) and their builders. JSON shapes mirror the
//! TypeScript types in `src/lib/types.ts` (`TextSourceInfo`, `PageText`, `TextRun`, `TextFont`,
//! `TextPreview`, …); `src/lib/editor/__fixtures__/text-edit-dto-contract.json` holds one sample
//! of each, checked byte for byte by `tests_dto` (DTO-01) and key by key by the frontend.
//!
//! Font keys are opaque per response: `f{obj}-{gen}` for an indirect font, `d{hash}` for a
//! direct one. A run's `editable`/`reason` come from the #33 classifier's run capability
//! (`source_content::classify_source_page`), geometry, metrics and style from the same model.

use crate::pdf_engine::source_content::{
    SourceCapability, SourceFormLine, SourceKind, SourceOccurrence, SourcePageResult,
    SourceRunCapability,
};
use crate::pdf_engine::text_edit::fit::word_space;
use crate::pdf_engine::text_edit::fonts::{face_surface, FamilyHint, FontKey, FontModel};
use crate::pdf_engine::text_edit::gate::TextWarning;
use crate::pdf_engine::text_edit::preview::PreviewResult;
use crate::pdf_engine::text_edit::reasons::{
    EditProblemCode, Face, StyleField, TextReason, TextWarningCode,
};
use crate::pdf_engine::text_edit::rewrite::{letter_spacing_pt, EditVerdict};
use crate::pdf_engine::text_edit::runs::{PageModel, SpaceMode, TextRun};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

pub use super::rewrite::{ImageEditIn, TextEditIn}; // Deserialize types, defined in rewrite.rs (B.12)

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSourceDto {
    pub fingerprint: String,
    pub page_count: u32,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RectDto {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VecDto {
    pub x: f64,
    pub y: f64,
}

/// One image already painted by the page, which Edit PDF can move (issue #129). `locator` is the
/// v2 occurrence id Save accepts back; `movable` is the planner's policy (a reused image can be
/// moved, because only this occurrence's content stream changes), and `reason` says why not when
/// it cannot.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageOccurrenceDto {
    pub rect: RectDto,
    /// Fraction of the full paint visible on each unrotated page axis.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_crop: Option<[f64;2]>,
    /// A rotated photo can still move, scale proportionally and be removed.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub tilted: bool,
    pub locator: String,
    pub movable: bool,
    pub reason: Option<TextReason>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageTextDto {
    pub fingerprint: String,
    pub page_index: u32,
    pub page_reason: Option<TextReason>,
    pub runs: Vec<TextRunDto>,
    /// Paragraph candidates over `runs` (#169), in reading order.
    pub paragraphs: Vec<super::paragraphs::ParagraphDto>,
    /// Directly painted image occurrences of the page (not its text).
    pub images: Vec<ImageOccurrenceDto>,
    pub artwork: Vec<super::native_paint::NativePaintDto>,
    /// A page can contain only hidden vector paints, with no selectable layer members.
    pub has_optional_content: bool,
    pub layers: Vec<SourceLayerDto>,
    pub fonts: Vec<TextFontDto>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SourceLayerDto {
    pub name: String,
    pub members: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRunDto {
    pub id: String,
    pub order: u32,
    pub line: u32,
    pub text: String,
    pub rect: RectDto,
    pub origin: VecDto,
    pub dir: VecDto,
    pub ascent: f64,
    pub descent: f64,
    pub caret_offsets: Vec<f64>,
    pub editable: bool,
    /// Text and style stay read-only; a verified pure translation is possible.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub move_only: bool,
    pub reason: Option<TextReason>,
    /// `Some` iff editable.
    pub metrics: Option<RunMetricsDto>,
    pub style: Option<RunStyleDto>,
    pub substituted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunMetricsDto {
    /// Font keys of the typing surface, primary first.
    pub surface: Vec<String>,
    pub tf_size: f64,
    pub effective_size: f64,
    pub char_spacing: f64,
    pub word_spacing: f64,
    pub h_scale: f64,
    pub text_to_user: f64,
    pub letter_spacing_pt: f64,
    pub space_mode: SpaceMode,
    pub kern_space: f64,
    pub original_width: f64,
    pub visible_extent: f64,
    pub next_obstacle: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FaceOptionDto {
    pub available: bool,
    pub surface: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FacesDto {
    pub regular: FaceOptionDto,
    pub bold: FaceOptionDto,
    pub italic: FaceOptionDto,
    pub bold_italic: FaceOptionDto,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStyleDto {
    pub fill: Option<String>,
    pub size_changeable: bool,
    pub colour_changeable: bool,
    pub face: Face,
    pub faces: FacesDto,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextFontDto {
    pub key: String,
    pub display_name: String,
    pub family_hint: FamilyHint,
    pub embedded: bool,
    pub subset: bool,
    /// Every typeable character.
    pub alphabet: String,
    /// `widths[i]`: width of the i-th character of `alphabet` in thousandths of text space
    /// (the `/Widths` scale).
    pub widths: Vec<f64>,
    /// The typeable space is the single byte 0x20, so `Tw` applies to it.
    pub word_space: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditVerdictDto {
    pub run_id: String,
    pub ok: bool,
    pub code: Option<EditProblemCode>,
    pub chars: Vec<String>,
    /// TEXT_EDIT_REFUSED: the run's reason.
    pub reason: Option<TextReason>,
    /// FACE_UNAVAILABLE: the requested face.
    pub face: Option<Face>,
    /// STYLE_UNAVAILABLE: which control.
    pub field: Option<StyleField>,
    pub detail: Option<String>,
    pub delta_pt: f64,
    pub new_rect: Option<RectDto>,
    /// One advance per Unicode scalar boundary. Distances restart after each LF.
    pub caret_offsets: Option<Vec<f64>>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditProblemDto {
    pub code: EditProblemCode,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWarningDto {
    pub run_id: String,
    pub code: TextWarningCode,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextPreviewDto {
    /// Base64 of the patched one-page PDF.
    pub page_pdf: Option<String>,
    pub verdicts: Vec<EditVerdictDto>,
    pub page_problem: Option<EditProblemDto>,
    pub warnings: Vec<TextWarningDto>,
}

// ---- Builders ----------------------------------------------------------------------------

pub fn rect_dto(r: [f64; 4]) -> RectDto {
    RectDto {
        x: r[0],
        y: r[1],
        w: r[2],
        h: r[3],
    }
}

fn vec_dto(v: (f64, f64)) -> VecDto {
    VecDto { x: v.0, y: v.1 }
}

/// The opaque key of a font model in DTOs.
pub fn font_key(m: &FontModel) -> String {
    match m.key {
        FontKey::Indirect((n, g)) => format!("f{n}-{g}"),
        FontKey::Direct { name_hash, .. } => format!("d{name_hash:x}"),
    }
}

/// The fonts a response refers to, by key (first use order is irrelevant: keys are sorted).
#[derive(Default)]
struct FontSet {
    by_key: BTreeMap<String, Arc<FontModel>>,
}

impl FontSet {
    fn keys(&mut self, models: &[Arc<FontModel>]) -> Vec<String> {
        models
            .iter()
            .map(|m| {
                let key = font_key(m);
                self.by_key
                    .entry(key.clone())
                    .or_insert_with(|| Arc::clone(m));
                key
            })
            .collect()
    }

    fn into_dtos(self) -> Vec<TextFontDto> {
        self.by_key
            .into_iter()
            .map(|(key, m)| font_dto(key, &m))
            .collect()
    }
}

pub(super) fn font_dto(key: String, m: &FontModel) -> TextFontDto {
    let alphabet = m.alphabet();
    TextFontDto {
        key,
        display_name: m.display_name.clone(),
        family_hint: m.family_hint,
        embedded: m.embedded,
        subset: m.subset,
        alphabet: alphabet.iter().map(|(c, _)| *c).collect(),
        widths: alphabet.iter().map(|(_, w)| *w).collect(),
        word_space: word_space(m),
    }
}

fn face_option(
    model: &PageModel,
    run: &TextRun,
    own: &[Arc<FontModel>],
    face: Face,
    fonts: &mut FontSet,
) -> FaceOptionDto {
    if face == run.face {
        return FaceOptionDto {
            available: !own.is_empty(),
            surface: fonts.keys(own),
        };
    }
    let other = match own.first() {
        Some(primary) if !run.font_from_extgstate => {
            face_surface(&model.walk.page_fonts, primary, face)
        }
        _ => None,
    };
    match other {
        Some(s) => {
            let models: Vec<Arc<FontModel>> = s.fonts.into_iter().map(|(_, m)| m).collect();
            FaceOptionDto {
                available: !models.is_empty(),
                surface: fonts.keys(&models),
            }
        }
        None => FaceOptionDto {
            available: false,
            surface: Vec::new(),
        },
    }
}

/// Metrics and style of an editable run (the fonts it can type with are added to `fonts`).
fn editable_parts(
    model: &PageModel,
    run: &TextRun,
    fonts: &mut FontSet,
) -> (RunMetricsDto, RunStyleDto) {
    let own: Vec<Arc<FontModel>> = model
        .surface(run)
        .fonts
        .into_iter()
        .map(|(_, m)| m)
        .collect();
    let metrics = RunMetricsDto {
        surface: fonts.keys(&own),
        tf_size: run.tfs,
        effective_size: run.effective_size,
        char_spacing: run.tc,
        word_spacing: run.tw,
        h_scale: run.th,
        text_to_user: run.text_to_user_x,
        // The planner's own reading, so a value sent back unchanged is a no-op (review-T5 L4).
        letter_spacing_pt: letter_spacing_pt(run),
        space_mode: run.space_mode,
        kern_space: run.kern_space,
        original_width: run.original_extent,
        visible_extent: run.visible_extent,
        next_obstacle: run.next_obstacle,
    };
    let mut face = |f: Face| face_option(model, run, &own, f, fonts);
    let faces = FacesDto {
        regular: face(Face::Regular),
        bold: face(Face::Bold),
        italic: face(Face::Italic),
        bold_italic: face(Face::BoldItalic),
    };
    let style = RunStyleDto {
        fill: run.fill_hex.clone(),
        size_changeable: !run.font_from_extgstate,
        colour_changeable: run.tr == 0,
        face: run.face,
        faces,
    };
    (metrics, style)
}

/// `PageText` of one page: geometry, metrics and style from the model, `editable`/`reason` from
/// the classifier's run capabilities (a run the classifier did not list is not editable).
/// A line of text drawn through a Form XObject: shown, never editable (`NESTED_FORM`, §A.6;
/// review-T5 live B1), after the page's own runs.
fn form_line_dto(l: &SourceFormLine) -> TextRunDto {
    TextRunDto {
        id: l.id.clone(),
        order: l.order,
        line: l.line,
        text: l.text.clone(),
        rect: rect_dto(l.rect),
        origin: vec_dto(l.origin),
        dir: vec_dto(l.dir),
        ascent: l.ascent,
        descent: l.descent,
        caret_offsets: l.caret_offsets.clone(),
        editable: false,
        move_only: false,
        reason: Some(l.reason),
        metrics: None,
        style: None,
        substituted: l.substituted,
    }
}

/// Only direct page paints have page resource names. Never infer layer membership by
/// rectangle (different occurrences of the same image can even be coincident).
fn source_layers(
    ctx: &super::context::SnapshotContext,
    model: &PageModel,
    images: &[ImageOccurrenceDto],
) -> Vec<SourceLayerDto> {
    use super::context::{resolve, Lookup, Res};
    use super::state::MarkedStack;
    let doc = ctx.doc();
    let Ok(res) = Res::of_page(doc, model.walk.page_id) else {
        return Vec::new();
    };
    let mut groups = BTreeMap::new();
    let mut add = |stack: &MarkedStack, member: &str| {
        let Some(key) = stack.iter().find_map(|m| m.oc_key.as_deref()) else { return };
        if stack.has_hidden_content() {
            return;
        }
        let Lookup::Found(entry) = res.entry(doc, b"Properties", key) else { return };
        let Some(id) = entry.id else { return };
        let group = groups.entry(id).or_insert_with(|| {
            let name = entry.value.as_dict().ok()
                .and_then(|d| d.get(b"Name").ok())
                .and_then(|v| resolve(doc, v))
                .filter(|(_, v)| v.as_str().is_ok_and(|s| s.len() <= 1024))
                .and_then(|(_, v)| lopdf::decode_text_string(v).ok())
                .map(|s| s.chars().filter(|c| !c.is_control()).take(100).collect::<String>())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("Layer {}", id.0));
            SourceLayerDto { name, members: Vec::new() }
        });
        group.members.push(member.to_owned());
    };
    for run in &model.runs {
        if let Some(rec) = run.members.first().and_then(|i| model.walk.records.get(*i)) {
            add(&rec.before.marked, &run.id);
        }
    }
    if !images.is_empty() {
        let paints: HashMap<_, _> = model.walk.paints.iter()
            .filter_map(|p| Some((p.span.clone()?, &p.state.marked))).collect();
        for image in images {
            if let Some(stack) = super::rewrite::image_span(&image.locator).and_then(|span| paints.get(&span)) {
                add(stack, &image.locator);
            }
        }
    }
    groups.into_values().collect()
}

pub fn page_text(ctx: &super::context::SnapshotContext, model: &PageModel, classified: &SourcePageResult) -> PageTextDto {
    let caps: HashMap<&str, &SourceRunCapability> = classified
        .runs
        .iter()
        .map(|c| (c.run_id.as_str(), c))
        .collect();
    let mut fonts = FontSet::default();
    let runs: Vec<TextRunDto> = model
        .runs
        .iter()
        .map(|run| {
            let cap = caps.get(run.id.as_str());
            let editable = classified.page_reason.is_none()
                && cap.is_some_and(|c| c.capability == SourceCapability::Supported);
            let reason = cap.map_or(run.reason, |c| c.reason);
            let (metrics, style) = if editable {
                let (m, s) = editable_parts(model, run, &mut fonts);
                (Some(m), Some(s))
            } else {
                (None, None)
            };
            TextRunDto {
                id: run.id.clone(),
                order: run.order,
                line: run.line,
                text: run.text.clone(),
                rect: rect_dto(run.rect),
                origin: vec_dto(run.origin),
                dir: vec_dto(run.dir),
                ascent: run.ascent,
                descent: run.descent,
                caret_offsets: run.caret_offsets.clone(),
                editable,
                move_only: !editable && classified.page_reason.is_none()
                    && reason == run.reason && run.move_only(&model.walk),
                reason,
                metrics,
                style,
                substituted: run.substituted,
            }
        })
        .chain(classified.form_lines.iter().map(form_line_dto))
        .collect();
    // Classification intentionally flags any rotated/reflected image. The
    // occurrence editor can safely compose transformations on orthogonal axes.
    let movable_frames: std::collections::HashMap<_,_> = model.walk.paints.iter()
        .filter(|p| matches!(p.kind, super::walker::PaintKind::ImageXObject { .. })
            && !p.unsupported_mask()
            && (super::geometry::axis_aligned(&p.state.ctm) || p.tilted_picture()))
        .filter_map(|p| Some((p.span.clone()?,p))).collect();
    let images: Vec<_> = classified
        .occurrences
        .iter()
        .filter(|o| o.kind == SourceKind::Image)
        .map(|o| {
            let mut image = image_occurrence_dto(o);
            let paint=super::rewrite::image_span(&o.locator).and_then(|span|movable_frames.get(&span));
            image.tilted = paint.is_some_and(|p| p.tilted_picture());
            // An occurrence move changes only the invocation. The original
            // classification is intentionally stricter about external masks.
            if o.reason == Some(TextReason::MaskedImage)
                && classified.page_reason.is_none()
                && paint.is_some_and(|p| p.depth == 0 && p.xobject.is_some_and(|x| x.verified_plane))
            {
                image.movable = true;
                image.reason = None;
            }
            if matches!(o.reason, Some(TextReason::TransformedImage | TextReason::SharedXobject)) {
                image.movable = paint.is_some();
            }
            image.saved_crop=paint.and_then(|p| {
                p.local_crop.as_ref()?;
                let [x,y,r,t]=p.bbox?;
                let ratios=[o.rect.w/(r-x),o.rect.h/(t-y)];
                ratios.iter().all(|v|v.is_finite() && *v>0. && *v<=1.+1e-6)
                    .then(||ratios.map(|v|v.min(1.)))
            });
            image
        })
        .collect();
    let layers = source_layers(ctx, model, &images);
    let paragraphs = super::paragraphs::detect(
        &runs,
        &layers,
        model.walk.geometry.rotate,
        classified.page_reason.is_some(),
    );
    PageTextDto {
        fingerprint: model.fingerprint.to_string(),
        page_index: model.page_index,
        page_reason: classified.page_reason,
        has_optional_content: ctx.doc().catalog().is_ok_and(|c| c.has(b"OCProperties")),
        layers,
        artwork: if classified.page_reason.is_none() {
            let mut artwork = super::native_paint::inspect(ctx, model);
            super::native_paint::bind_members(model, &images, &mut artwork);
            artwork
        } else {
            Vec::new()
        },
        runs,
        paragraphs,
        images,
        fonts: fonts.into_dtos(),
    }
}

fn image_occurrence_dto(o: &SourceOccurrence) -> ImageOccurrenceDto {
    ImageOccurrenceDto {
        saved_crop: None,
        tilted: false,
        rect: rect_dto([o.rect.x, o.rect.y, o.rect.w, o.rect.h]),
        locator: o.locator.clone(),
        // The classifier refuses a reused image for text reasons; a move only rewrites this
        // occurrence's `Do`, so it stays movable.
        movable: matches!(o.reason, None | Some(TextReason::SharedXobject)),
        reason: o.reason,
    }
}

pub fn verdict_dto(v: &EditVerdict) -> EditVerdictDto {
    let p = v.problem.as_ref();
    let ok = p.is_none();
    EditVerdictDto {
        run_id: v.run_id.clone(),
        ok,
        code: p.map(|p| p.code),
        chars: p.map_or_else(Vec::new, |p| p.chars.iter().map(char::to_string).collect()),
        reason: p.and_then(|p| p.reason),
        face: p.and_then(|p| p.face),
        field: p.and_then(|p| p.field),
        detail: p.and_then(|p| p.detail.clone()),
        delta_pt: v.delta_pt,
        new_rect: v.new_rect.map(rect_dto),
        caret_offsets: if ok { v.caret_offsets.clone() } else { None },
    }
}

pub fn warning_dto(w: &TextWarning) -> TextWarningDto {
    TextWarningDto {
        run_id: w.run_id.clone(),
        code: w.code,
        detail: w.detail.clone(),
    }
}

pub fn preview_dto(r: &PreviewResult) -> TextPreviewDto {
    TextPreviewDto {
        page_pdf: r.pdf.as_deref().map(crate::pdf_engine::render::base64),
        verdicts: r.verdicts.iter().map(verdict_dto).collect(),
        page_problem: r.page_problem.as_ref().map(|p| EditProblemDto {
            code: p.code,
            detail: p.detail.clone(),
        }),
        warnings: r.warnings.iter().map(warning_dto).collect(),
    }
}
