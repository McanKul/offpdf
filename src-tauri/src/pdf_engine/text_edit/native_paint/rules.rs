//! Browser-produced tables often paint their borders as one thin filled re
//! per edge, inside a single /Table << /MCID n >> BDC. The structure markers
//! must stay outside every editable byte range, including after a reorder.
use super::{Bounds, Matrix};
use crate::pdf_engine::text_edit::{
    encode::fmt_precise,
    geometry::{contains, intersect, transform_rect},
    lexer::{Op, Operand, Operator as O},
    state::{ColorSpaceKind, StateDigest},
};

fn structure_only(op: &Op) -> bool {
    let [Operand::Name { bytes, .. }, Operand::Dict { entries, .. }] = op.operands.as_slice()
    else {
        return false;
    };
    let [(key, value)] = entries.as_slice() else {
        return false;
    };
    matches!(
        bytes.as_slice(),
        b"Table"
            | b"TR"
            | b"TH"
            | b"TD"
            | b"NonStruct"
            | b"H"
            | b"H1"
            | b"H2"
            | b"H3"
            | b"H4"
            | b"H5"
            | b"H6"
    ) && key.as_slice() == b"MCID"
        && value
            .as_number()
            .is_some_and(|n| n >= 0. && n.fract() == 0.)
}

/// Inspect the actual BDC operands too: an opaque property resource, extra
/// semantics (ActualText, optional content, etc.) or nested tags are not a
/// structure-only wrapper. Track all operators, including those inside BT.
pub(super) fn tagged_starts(ops: &[Op]) -> Option<Vec<bool>> {
    let mut stack = Vec::new();
    let mut tagged = Vec::with_capacity(ops.len());
    for op in ops {
        match op.operator {
            O::BDC | O::BMC => stack.push(op.operator == O::BDC && structure_only(op)),
            O::EMC => {
                stack.pop()?;
            }
            _ => {}
        }
        tagged.push(matches!(stack.as_slice(), [true]));
    }
    stack.is_empty().then_some(tagged)
}

pub(super) fn plain_fill(state: &StateDigest) -> bool {
    let [a, b, c, d, _, _] = state.ctm;
    let Some(mark) = state.marked.iter().next() else {
        return false;
    };
    state.marked.len() == 1
        && mark.mcid.is_some()
        && !mark.actual_text
        && mark.oc.is_none()
        && mark.oc_key.is_none()
        && ((b == 0. && c == 0.) || (a == 0. && d == 0.))
        && state.gs.ca == 1.
        && !state.fill.pattern
        && matches!(
            state.fill.space,
            ColorSpaceKind::Default
                | ColorSpaceKind::DeviceGray
                | ColorSpaceKind::DeviceRgb
                | ColorSpaceKind::DeviceCmyk
        )
}

pub(super) fn thin([x, y, r, t]: Bounds) -> bool {
    let (w, h) = (r - x, t - y);
    let short = w.min(h);
    short > 0. && short <= 2. && w.max(h) >= (short * 6.).max(4.)
}

/// A table may end a fraction of a point beyond the browser's page clip.
/// Moving the raw rectangle would expose hidden ink. Reconstruct only the
/// intersection, in the *original* axes, and check its encoded round trip.
/// No such simplification is valid for curves, strokes or skewed rectangles.
pub(super) fn trim(
    bounds: Bounds,
    clip: Bounds,
    ctm: Matrix,
) -> Option<(Bounds, [f64; 2], String)> {
    if !contains(clip, bounds, 1.) {
        return None;
    }
    let visible = intersect(clip, bounds);
    let [l, b, r, t] = visible;
    if r - l < 1e-4 || t - b < 1e-4 {
        return None;
    }
    let [x0, y0, x1, y1] = bounds;
    // The original walker sees the entire re, before clipping.
    let pad = [(l - x0).max(x1 - r), (b - y0).max(y1 - t)];
    let [a, b, c, d, e, f] = ctm;
    let det = a * d - b * c;
    let inverse = [
        d / det,
        -b / det,
        -c / det,
        a / det,
        (c * f - d * e) / det,
        (b * e - a * f) / det,
    ];
    let [x, y, r, t] = transform_rect(&inverse, visible);
    let mut out = String::new();
    let mut encoded = [0.; 4];
    for (v, slot) in [x, y, r - x, t - y].into_iter().zip(&mut encoded) {
        let n = fmt_precise(v).ok()?;
        *slot = n.parse::<f64>().ok()?;
        out.push_str(&n);
        out.push(' ');
    }
    let [x, y, w, h] = encoded;
    let check = transform_rect(&ctm, [x, y, x + w, y + h]);
    if !check
        .iter()
        .zip(visible)
        .all(|(a, b)| (a - b).abs() <= 1e-6)
    {
        return None;
    }
    out.push_str("re\n");
    Some((visible, pad, out))
}

#[cfg(test)]
mod tests;
