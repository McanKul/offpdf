//! Rebuild just the construction operators; preserve the page's paint,
//! graphics state, stack position and terminating f*/B*/S/etc.
use super::{Paint, Path};
use crate::pdf_engine::{
    edit_overlay::vector::VectorPath,
    text_edit::{encode::fmt_precise, geometry::apply},
};

pub(super) fn rewrite(
    paint: &Paint,
    path: &Path,
    update: &VectorPath,
) -> Result<(String, f64), String> {
    let original = paint
        .dto
        .copy_path
        .as_ref()
        .ok_or("This shape has no editable outline.")?;
    if !update.valid() || path.end <= path.start {
        return Err("Invalid path nodes.".into());
    }
    let rect = paint.dto.rect;
    let [a, b, c, d, tx, ty] = path.ctm;
    let det = a * d - b * c;
    let mut stream = String::new();
    for command in &update.commands {
        for pair in command[1..].chunks_exact(2) {
            let x = rect.x + rect.w * pair[0];
            let y = rect.y + rect.h * (1. - pair[1]);
            let local = [
                ((x - tx) * d - (y - ty) * c) / det,
                ((y - ty) * a - (x - tx) * b) / det,
            ];
            let mut encoded = [0.; 2];
            for (i, value) in local.into_iter().enumerate() {
                let number = fmt_precise(value).map_err(|_| "Path coordinate is too large.")?;
                encoded[i] = number.parse().map_err(|_| "Invalid path coordinate.")?;
                stream.push_str(&number);
                stream.push(' ');
            }
            let (u, v) = apply(&path.ctm, encoded[0], encoded[1]);
            if !((u - x).abs() < 1e-5 && (v - y).abs() < 1e-5) {
                return Err("Cannot preserve this shape's precision.".into());
            }
        }
        stream.push_str(["m\n", "l\n", "c\n", "h\n"][command[0] as usize]);
    }
    // Straight lines and rectangles may have become sharp corners. Compute
    // the new reach from the *source* pen, never from client style fields.
    let mut reach = 0_f64;
    if let Some(width) = original.stroke_width {
        let factor = if original.path.line_join == 0 {
            original.path.miter_limit.max(1.5)
        } else {
            1.5
        };
        reach = width * 0.5 * factor;
        if reach > 2048. {
            return Err("Stroke extends too far beyond the path.".into());
        }
    }
    Ok((stream, reach))
}
