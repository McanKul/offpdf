//! Compose several font/paint ranges and baselines in the original show.
//! Every fragment uses the normal encoder, restores the source pen and is
//! independently re-walked. Neither input nor output contains drawing overlays.
use super::{
    masks::MaskFonts, plan_line, problem, style, Continuation, EditProblem, EditProblemCode as P,
    EditVerdict, InlineStyle, MoveIn, PageModel, RunPlan, TextEditIn, TypingSurface,
};
use crate::pdf_engine::text_edit::{
    dto::font_key,
    geometry::{apply_linear, display_rotation},
    limits::EDIT_TEXT_CHARS_MAX,
    runs::{SpaceMode, TextRun},
};

pub(super) fn font(
    model: &PageModel,
    run: &TextRun,
    key: &str,
    devices: &super::device_fonts::Additions,
) -> Result<TypingSurface, EditProblem> {
    let unavailable = || problem(P::FaceUnavailable, "unavailable page font");
    if run.font_from_extgstate {
        return Err(unavailable());
    }
    if let Some(font) = devices.get(key) {
        return Ok(TypingSurface {
            fonts: vec![(font.resource.as_bytes().to_vec(), font.model.clone())],
        });
    }
    let mut matching = model
        .walk
        .page_fonts
        .iter()
        .filter(|(_, m)| m.refusal.is_none() && m.class.is_some() && font_key(m) == key);
    let (resource, font) = matching.next().ok_or_else(unavailable)?;
    if matching.any(|(_, m)| m.content_hash != font.content_hash) {
        return Err(unavailable());
    }
    Ok(TypingSurface {
        fonts: vec![(resource.clone(), font.clone())],
    })
}

struct Piece<'a> {
    text: String,
    style: Option<&'a InlineStyle>,
    separator: &'static str,
}

fn cut<'a>(edit: &'a TextEditIn, run: &TextRun) -> Result<Vec<Piece<'a>>, EditProblem> {
    let text: Vec<_> = edit.text.chars().take(EDIT_TEXT_CHARS_MAX + 1).collect();
    if text.len() > EDIT_TEXT_CHARS_MAX {
        return Err(problem(
            P::TextTooLong,
            "styled text exceeds the run budget",
        ));
    }
    let count = edit.text.split('\n').count();
    if (count > 1) != edit.style.line_height_pt.is_some()
        || count > 32
        || (count > 1 && edit.text.split('\n').any(|s| s.trim().is_empty()))
    {
        return Err(problem(
            P::InvalidText,
            "expected 2–32 nonempty rows with leading",
        ));
    }
    let mut styles = vec![None; text.len()];
    for s in &edit.style.spans {
        let range = text
            .get(s.start..s.end)
            .ok_or_else(|| problem(P::InvalidText, "invalid text range"))?;
        if range.contains(&'\n') || range.is_empty() {
            return Err(problem(P::InvalidText, "a style must stay on one baseline"));
        }
        styles[s.start..s.end].fill(Some(s));
    }
    // A synthetic space is a displacement between adjacent glyphs, not
    // a printable code. Preserve the gap when a style boundary cuts it.
    let kern = run.space_mode == SpaceMode::Kern;
    let mut parts = Vec::new();
    let mut start = 0;
    let mut separator = "";
    while start < text.len() {
        if text[start] == '\n' {
            separator = "\n";
            start += 1;
            continue;
        }
        if kern && text[start] == ' ' {
            if start == 0
                || start + 1 == text.len()
                || text[start - 1].is_whitespace()
                || text[start + 1].is_whitespace()
            {
                return Err(problem(P::SpaceNotWritable, "invalid boundary space"));
            }
            separator = " ";
            start += 1;
            continue;
        }
        let mut end = start + 1;
        while end < text.len() && text[end] != '\n' && styles[end] == styles[start] {
            end += 1;
        }
        if kern && text[end - 1] == ' ' {
            end -= 1;
        }
        parts.push(Piece {
            text: text[start..end].iter().collect(),
            style: styles[start],
            separator,
        });
        start = end;
        separator = "";
    }
    Ok(parts)
}

pub(super) fn plan(
    model: &PageModel,
    edit: &TextEditIn,
    masks: &mut MaskFonts<'_>,
    devices: &super::device_fonts::Additions,
) -> Result<(EditVerdict, Option<RunPlan>), EditProblem> {
    let run = style::resolve(model, edit)?;
    let pieces = cut(edit, run)?;
    let base = edit.move_by.unwrap_or_default();
    let rotation = display_rotation(i64::from(edit.style.turn.unwrap_or_default()) * 90);
    let mut result: Option<(EditVerdict, RunPlan)> = None;
    let (mut across, mut down) = (0.0, 0.0);
    let mut part = edit.clone();
    part.style.spans.clear();
    let plain = part.style.clone();
    let mut stops = Vec::new();
    let mut widest = 0.0_f64;
    let single = pieces.len() == 1;
    for (index, piece) in pieces.into_iter().enumerate() {
        match piece.separator {
            "\n" => {
                across = 0.;
                down += edit.style.line_height_pt.unwrap_or_default();
            }
            " " => {
                let scale = plain.size_pt.unwrap_or(run.effective_size) / run.effective_size;
                across += -run.kern_space / 1000. * run.tfs * scale * run.th * run.text_to_user_x;
            }
            _ => {
                stops.pop();
            } // Previous end and current start are the same caret.
        }
        part.text = piece.text;
        // Spans and continuation baselines travel with this run. Offsets are
        // measured in the line's own frame, not in fixed page axes.
        let (dx, dy) = apply_linear(
            &rotation,
            run.dir.0 * across + run.dir.1 * down,
            run.dir.1 * across - run.dir.0 * down,
        );
        part.move_by = Some(MoveIn {
            x: base.x + dx,
            y: base.y + dy,
        });
        style::validate_move(part.move_by)
            .map_err(|_| problem(P::TextOutsideVisibleArea, "text beyond page"))?;
        part.style = plain.clone();
        let mut key = None;
        if let Some(s) = piece.style {
            if let Some(size) = s.size_pt {
                part.style.size_pt = Some(size);
            }
            if let Some(fill) = &s.fill {
                part.style.fill = Some(fill.clone());
            }
            if let Some(font) = &s.font_key {
                key = Some(font.as_str());
                part.style.face = None;
            }
        }
        let (mut verdict, plan) = plan_line(
            model,
            &part,
            masks,
            (!single).then_some(index),
            key,
            devices,
        )?;
        if single {
            return Ok((verdict, plan));
        }
        let plan =
            plan.ok_or_else(|| problem(P::EditVerifyFailed, "missing paragraph fragment"))?;
        let offsets = verdict
            .caret_offsets
            .take()
            .ok_or_else(|| problem(P::EditVerifyFailed, "missing glyph advances"))?;
        stops.extend(offsets.iter().map(|x| across + x));
        across = *stops
            .last()
            .ok_or_else(|| problem(P::EditVerifyFailed, "no caret"))?;
        widest = widest.max(across);
        if let Some((summary, first)) = &mut result {
            append(first, plan, piece.separator)?;
            summary.new_rect = Some(first.new_rect);
            summary.warnings.append(&mut verdict.warnings);
        } else {
            result = Some((verdict, plan));
        }
    }
    let (mut verdict, plan) = result.ok_or_else(|| problem(P::InvalidText, "no styled text"))?;
    if stops.len() != edit.text.chars().count() + 1 || !stops.iter().all(|v| v.is_finite()) {
        return Err(problem(
            P::EditVerifyFailed,
            "incomplete paragraph advances",
        ));
    }
    verdict.delta_pt = widest - run.original_extent;
    verdict.caret_offsets = Some(stops);
    Ok((verdict, Some(plan)))
}

fn append(
    first: &mut RunPlan,
    mut part: RunPlan,
    separator: &'static str,
) -> Result<(), EditProblem> {
    let missing = || problem(P::EditVerifyFailed, "missing text splice");
    let head = first.splices.first_mut().ok_or_else(missing)?;
    head.bytes.push(b' ');
    head.bytes
        .append(&mut part.splices.first_mut().ok_or_else(missing)?.bytes);
    part.expected
        .mask_boxes
        .truncate(part.expected.glyph_origins.len());
    part.expected.old_ink_boxes = Vec::new();
    first.continuations.push(Continuation {
        expected: part.expected,
        target: part.target,
        separator,
    });
    let [x, y, w, h] = first.new_rect;
    let [u, v, a, b] = part.new_rect;
    first.new_rect = [
        x.min(u),
        y.min(v),
        (x + w).max(u + a) - x.min(u),
        (y + h).max(v + b) - y.min(v),
    ];
    Ok(())
}
