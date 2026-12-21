//! Read-only conversion of an already admitted path. No source bytes, resource
//! names or unrecognised operators are passed through to an added layer.
use super::{CopyPath, Path, RectDto};
use crate::pdf_engine::{
    edit_overlay::vector::{valid_width, VectorPath, MAX_COMMANDS, MAX_DASH},
    text_edit::{
        geometry::{apply, contains},
        lexer::{Op, Operator as O},
        state::{ColorSpaceKind, Paint},
        walker::PaintRecord,
    },
};

fn device(p: &Paint) -> bool {
    !p.pattern
        && matches!(
            p.space,
            ColorSpaceKind::Default | ColorSpaceKind::DeviceGray | ColorSpaceKind::DeviceRgb
        )
        && p.comps.iter().all(|c| (0.0..=1.).contains(c))
}

pub(super) fn outline(
    ops: &[Op],
    paint: &PaintRecord,
    rect: RectDto,
    path: &Path,
    budget: &mut usize,
) -> Option<CopyPath> {
    let (end, ops) = ops.split_last()?;
    let limit = MAX_COMMANDS.min(*budget);
    if ops.len() > limit || rect.w < 0.5 || rect.h < 0.5 {
        return None;
    }
    let state = &paint.state;
    let gs = &state.gs;
    let fill = !matches!(end.operator, O::s | O::S);
    let stroke = !matches!(end.operator, O::f | O::F | O::fStar);
    if gs.rendering_intent.as_ref() != b"RelativeColorimetric"
        || (fill && (gs.ca != 1. || !device(&state.fill)))
        || (stroke && (gs.ca_stroke != 1. || !device(&state.stroke) || gs.stroke_adjust))
    {
        return None;
    }
    let [x, y, right, top] = paint.bbox?;
    let [px, py] = path.pad;
    if !contains(path.clip, [x - px, y - py, right + px, top + py], 0.) {
        return None;
    }

    // Curves and fills admit any affine map. A round pen can only be carried
    // through a similarity: otherwise width, cap and dash lengths vary by axis.
    let mut result = VectorPath {
        commands: Vec::with_capacity(ops.len()),
        even_odd: matches!(end.operator, O::fStar | O::BStar | O::bStar),
        line_cap: 0,
        line_join: 0,
        miter_limit: 10.,
        dash: Vec::new(),
        dash_offset: 0.,
    };
    let mut stroke_width = None;
    if stroke {
        let [a, b, c, d, _, _] = state.ctm;
        let scale = a.hypot(b);
        let width = gs.line_width * scale;
        if !valid_width(width)
            || (scale - c.hypot(d)).abs() > scale * 1e-8
            || (a * c + b * d).abs() > scale * scale * 1e-8
            || gs.dash.0.len() > MAX_DASH
        {
            return None;
        }
        stroke_width = Some(width);
        result.line_cap = gs.line_cap.try_into().ok()?;
        result.line_join = gs.line_join.try_into().ok()?;
        result.miter_limit = gs.miter_limit;
        result.dash = gs.dash.0.iter().map(|n| n * scale).collect();
        result.dash_offset = gs.dash.1 * scale;
    }
    let point = |x, y| {
        let (u, v) = apply(&state.ctm, x, y);
        let u = (u - rect.x) / rect.w;
        let v = (rect.y + rect.h - v) / rect.h;
        // Differences between the reconstructed top edge and its original
        // value must be round-off only, never a request to crop a path.
        [u, v]
            .iter()
            .all(|n| (-1e-9..=1.000000001).contains(n))
            .then_some([u.clamp(0., 1.), v.clamp(0., 1.)])
    };
    let mut start = None;
    let mut current = None;
    let commands = &mut result.commands;
    for op in ops {
        let n = |i: usize| op.operands.get(i)?.as_number();
        let p = |i| point(n(i)?, n(i + 1)?);
        match op.operator {
            O::m | O::l => {
                let [x, y] = p(0)?;
                let mov = op.operator == O::m;
                commands.push(vec![if mov { 0. } else { 1. }, x, y]);
                current = Some([x, y]);
                if mov {
                    start = current;
                }
            }
            O::c | O::v | O::y => {
                let [x1, y1] = if op.operator == O::v { current? } else { p(0)? };
                let [x2, y2] = if op.operator == O::v { p(0)? } else { p(2)? };
                let [x3, y3] = if op.operator == O::c { p(4)? } else { p(2)? };
                commands.push(vec![2., x1, y1, x2, y2, x3, y3]);
                current = Some([x3, y3]);
            }
            O::re => {
                let (x, y, w, h) = (n(0)?, n(1)?, n(2)?, n(3)?);
                for (code, a, b) in [
                    (0., x, y),
                    (1., x + w, y),
                    (1., x + w, y + h),
                    (1., x, y + h),
                ] {
                    let [u, v] = point(a, b)?;
                    commands.push(vec![code, u, v]);
                }
                commands.push(vec![3.]);
                start = Some(point(x, y)?);
                current = start;
            }
            O::h => {
                commands.push(vec![3.]);
                current = start;
            }
            _ => return None,
        }
        if commands.len() > limit {
            return None;
        }
    }
    if matches!(end.operator, O::s | O::b | O::bStar)
        && !commands.last().is_some_and(|cmd| cmd.as_slice() == [3.])
    {
        commands.push(vec![3.]);
    }
    if !result.valid() {
        return None;
    }
    *budget = budget.checked_sub(result.commands.len())?;
    Some(CopyPath {
        path: result,
        stroke_width,
    })
}
