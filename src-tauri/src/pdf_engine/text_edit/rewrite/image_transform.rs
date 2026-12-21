//! Place an image in its original PDF graphics state. The frame is in raw page
//! points; turns, flips and the top-left crop are relative to the displayed page.

use super::{ImageCrop, ImageEditIn};
use crate::pdf_engine::text_edit::encode::fmt_precise;
use crate::pdf_engine::text_edit::geometry::{
    axis_aligned, display_rotation, is_finite, mul, transform_rect, Matrix, IDENTITY,
};

const UNIT: [f64; 4] = [0., 0., 1., 1.];
const PLACEMENT_TOL_PT: f64 = 0.001;

pub(super) struct Placement {
    /// Six operands to prepend to the occurrence's CTM with `cm`.
    pub cm: String,
    /// Actual paint matrix after the operands are written and parsed back.
    pub ctm: Matrix,
    /// Visible page-space bounds, not the unclipped image's paint bounds.
    pub bbox: [f64; 4],
    /// Local `x y w h` operands for `re W n` *after* the new `cm`.
    pub clip: Option<[f64; 4]>,
}

fn inverse_linear(m: &Matrix) -> Option<Matrix> {
    let det = m[0] * m[3] - m[1] * m[2];
    if !det.is_finite() || det.abs() < 1e-12 {
        return None;
    }
    Some([m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, 0., 0.])
}

// Invert the oriented image's on-screen axes, including any pre-existing
// reflection. Display rotation still uses a y-up frame, so crop y counts down
// from the upper bound. Return local corners, not re operands.
fn local_crop(screen: &Matrix, crop: &ImageCrop) -> Option<[f64; 4]> {
    let (x, y, w, h) = (crop.x, crop.y, crop.w, crop.h);
    if ![x, y, w, h].iter().all(|v| v.is_finite())
        || x < 0.
        || y < 0.
        || w <= 0.
        || h <= 0.
        || x >= 1.
        || y >= 1.
        || x + w > 1. + 1e-9
        || y + h > 1. + 1e-9
    {
        return None;
    }
    let [left, bottom, right, top] = transform_rect(screen, UNIT);
    let (dx, dy) = (right - left, top - bottom);
    let region = [
        left + x * dx,
        top - (y + h).min(1.) * dy,
        left + (x + w).min(1.) * dx,
        top - y * dy,
    ];
    let mut rect = transform_rect(&inverse_linear(screen)?, region);
    for v in &mut rect {
        if !(-1e-12..=1. + 1e-12).contains(v) {
            return None;
        }
        *v = v.clamp(0., 1.);
    }
    Some(rect)
}

fn written<const N: usize>(mut values: [f64; N]) -> Option<(String, [f64; N])> {
    let mut operands = Vec::with_capacity(N);
    for value in &mut values {
        let number = fmt_precise(*value).ok()?;
        *value = number.parse().ok()?;
        operands.push(number);
    }
    Some((operands.join(" "), values))
}

#[cfg(test)]
pub(super) fn placement(
    edit: &ImageEditIn,
    old: Matrix,
    bounds: [f64; 4],
    rotate: i32,
) -> Option<Placement> {
    from_frame(edit, old, bounds, rotate, None)
}

pub(super) fn from_frame(
    edit: &ImageEditIn,
    old: Matrix,
    bounds: [f64; 4],
    rotate: i32,
    source_crop: Option<[f64; 4]>,
) -> Option<Placement> {
    let (w, h) = (bounds[2] - bounds[0], bounds[3] - bounds[1]);
    if ![w, h].iter().all(|v| v.is_finite() && *v > 0.) {
        return None;
    }
    let (width, height) = edit.size.map_or((w, h), |s| (s.w, s.h));
    let x = bounds[0] + edit.move_by.x;
    let y = bounds[1] + edit.move_by.y;
    oriented_frame(
        edit.effects.as_ref(),
        old,
        [x, y, width, height],
        rotate,
        source_crop,
    )
}

/// Work in the page-space bounding box of the visible (possibly cropped)
/// rectangle. Uniform scale about its minimum corner preserves the exact
/// original tilt, rotation, reflections and normalized crop.
pub(super) fn tilted_frame(
    edit: &ImageEditIn,
    old: Matrix,
    bounds: [f64; 4],
    region: Option<[f64; 4]>,
) -> Option<Placement> {
    if edit.effects.as_ref().is_some_and(|e| {
        e.turn != 0
            || e.flip_x
            || e.flip_y
            || e.crop.is_some()
            || e.replacement.is_some()
            || e.reveal_original
    }) {
        return None;
    }
    let [l, b, r, t] = bounds;
    let (w, h) = (r - l, t - b);
    if !(w > 0. && h > 0.) {
        return None;
    }
    let (nw, nh) = edit.size.map_or((w, h), |s| (s.w, s.h));
    let scale = nw / w;
    if !scale.is_finite() || scale <= 0. || (h * scale - nh).abs() > PLACEMENT_TOL_PT {
        return None;
    }
    let (x, y) = (l + edit.move_by.x, b + edit.move_by.y);
    let dx = edit.move_by.x + (scale - 1.) * (old[4] - l);
    let dy = edit.move_by.y + (scale - 1.) * (old[5] - b);
    let inverse = inverse_linear(&old)?;
    let (cm, local) = written([
        scale,
        0.,
        0.,
        scale,
        dx * inverse[0] + dy * inverse[2],
        dx * inverse[1] + dy * inverse[3],
    ])?;
    let ctm = mul(&local, &old);
    let clip = region.map(|[l, b, r, t]| [l, b, r - l, t - b]);
    let bbox = transform_rect(&ctm, region.unwrap_or(UNIT));
    if !is_finite(&ctm)
        || bbox
            .iter()
            .zip([x, y, x + nw, y + nh])
            .any(|(a, b)| !a.is_finite() || (a - b).abs() > PLACEMENT_TOL_PT)
    {
        return None;
    }
    Some(Placement {
        cm,
        ctm,
        bbox,
        clip,
    })
}

/// The overlay has already accounted for the page rotation. Both types of
/// pictures use the same normalized pixel space and the same checked matrix.
pub(crate) fn placed_image_operators(
    frame: [f64; 4],
    effects: &super::ImageEffects,
    image_index: usize,
) -> Option<String> {
    if effects.remove || effects.reveal_original || effects.replacement.is_some() {
        return None;
    }
    let placed = oriented_frame(Some(effects), IDENTITY, frame, 0, None)?;
    let mut ops = format!("q\n{} cm\n", placed.cm);
    if let Some(clip) = placed.clip {
        // Use the same single-paint scope that the source-image walker can prove
        // safe to move, resize or uncrop after a save and reopen.
        let [x, y, w, h] = clip;
        ops.push_str(&format!(
            "q\n%OffPDF-Crop\n{x:.12} {y:.12} {w:.12} {h:.12} re W n\n"
        ));
    }
    ops.push_str(&format!("/Im{image_index} Do\nQ\n"));
    if placed.clip.is_some() {
        ops.push_str("Q\n");
    }
    Some(ops)
}

fn oriented_frame(
    effects: Option<&super::ImageEffects>,
    old: Matrix,
    [x, y, width, height]: [f64; 4],
    rotate: i32,
    source_crop: Option<[f64; 4]>,
) -> Option<Placement> {
    if !is_finite(&old) || !axis_aligned(&old) || rotate % 90 != 0 {
        return None;
    }
    let inverse = inverse_linear(&old)?;
    let frame = [x, y, x + width, y + height];
    if ![width, height].iter().all(|v| v.is_finite() && *v > 0.)
        || !frame.iter().all(|v| v.is_finite())
    {
        return None;
    }

    // Only orientation matters here. A replacement starts upright on screen,
    // even if the original image was mirrored or the page has /Rotate.
    let rotate = i64::from(rotate);
    let mut screen = mul(&old, &display_rotation(rotate));
    screen[4] = 0.;
    screen[5] = 0.;
    let mut region = UNIT;
    let mut clip = None;
    if let Some(effects) = effects {
        if effects.turn > 3 {
            return None;
        }
        if effects.replacement.is_some() {
            screen = IDENTITY;
        }
        screen = mul(&screen, &display_rotation(90 * i64::from(effects.turn)));
        let sx = if effects.flip_x { -1. } else { 1. };
        let sy = if effects.flip_y { -1. } else { 1. };
        screen = mul(&screen, &[sx, 0., 0., sy, 0., 0.]);
        if let Some(crop) = &effects.crop {
            region = local_crop(&screen, crop)?;
        }
    }
    if let Some([l, b, r, t]) = source_crop
        .filter(|_| !effects.is_some_and(|e| e.replacement.is_some() || e.reveal_original))
    {
        let [x, y, x1, y1] = region;
        region = [
            l + x * (r - l),
            b + y * (t - b),
            l + x1 * (r - l),
            b + y1 * (t - b),
        ];
    }
    if region != UNIT {
        let [l, b, r, t] = region;
        let (_, rect) = written([l, b, r - l, t - b])?;
        if rect[2] <= 0. || rect[3] <= 0. {
            return None;
        }
        clip = Some(rect);
    }

    // Scale and position the *visible* portion; the full image may run past the
    // page. The minimum corner need not coincide with the matrix translation.
    let axes = mul(&screen, &display_rotation(-rotate));
    let [l, b, r, t] = transform_rect(&axes, region);
    let (sx, sy) = (width / (r - l), height / (t - b));
    let mut target = mul(&axes, &[sx, 0., 0., sy, x - l * sx, y - b * sy]);
    // PDF prepends cm: solve local × old = target. Subtract the old origin
    // before applying the inverse linear part to avoid cancelling large values.
    target[4] -= old[4];
    target[5] -= old[5];
    let (cm, local) = written(mul(&target, &inverse))?;
    let ctm = mul(&local, &old);
    if !is_finite(&ctm) || !axis_aligned(&ctm) {
        return None;
    }
    let actual = clip.map_or(UNIT, |[x, y, w, h]| {
        [x, y, (x + w).min(1.), (y + h).min(1.)]
    });
    let bbox = transform_rect(&ctm, actual);
    if bbox[0] >= bbox[2]
        || bbox[1] >= bbox[3]
        || bbox
            .iter()
            .zip(frame)
            .any(|(a, b)| !a.is_finite() || (a - b).abs() > PLACEMENT_TOL_PT)
    {
        return None;
    }
    Some(Placement {
        cm,
        ctm,
        bbox,
        clip,
    })
}

#[cfg(test)]
mod tests {
    use super::super::{ImageEffects, ImageReplacement, ImageSizeIn, MoveIn};
    use super::*;
    use crate::pdf_engine::text_edit::geometry::apply;

    const OLD: Matrix = [80., 0., 0., 50., 20., 100.];
    const BOUNDS: [f64; 4] = [20., 100., 100., 150.];
    const FRAME: [f64; 4] = [-4.5, 118.5, 59.25, 211.625];
    const CROP: ImageCrop = ImageCrop {
        x: 0.125,
        y: 0.2,
        w: 0.5,
        h: 0.625,
    };

    fn edit(effects: ImageEffects) -> ImageEditIn {
        ImageEditIn {
            locator: String::new(),
            move_by: MoveIn { x: -24.5, y: 18.5 },
            size: Some(ImageSizeIn {
                w: 63.75,
                h: 93.125,
            }),
            effects: Some(effects),
        }
    }

    fn close(actual: f64, expected: f64) {
        assert!((actual - expected).abs() < 1e-8, "{actual} != {expected}");
    }

    #[test]
    fn translation_remains_local_and_page_rotation_independent() {
        let request = ImageEditIn {
            locator: String::new(),
            move_by: MoveIn { x: 20., y: 25. },
            size: None,
            effects: None,
        };
        for rotate in [0, 90, 180, 270] {
            let out = placement(&request, OLD, BOUNDS, rotate).unwrap();
            assert_eq!(out.cm, "1 0 0 1 0.25 0.5");
            assert_eq!(out.ctm, [80., 0., 0., 50., 40., 125.]);
            assert_eq!(out.bbox, [40., 125., 120., 175.]);
            assert_eq!(out.clip, None);
        }
    }

    // Independent corner oracle: y-down coordinates measured from the displayed
    // frame's top left. A clockwise turn sends top-left to top-right.
    fn turned(mut p: (f64, f64), count: u8) -> (f64, f64) {
        for _ in 0..count {
            p = (1. - p.1, p.0);
        }
        p
    }

    fn displayed(m: &Matrix, frame: [f64; 4], rotate: i32, uv: (f64, f64)) -> (f64, f64) {
        let (x, y) = apply(m, uv.0, uv.1);
        let [l, b, r, t] = frame;
        turned(((x - l) / (r - l), (t - y) / (t - b)), (rotate / 90) as u8)
    }

    #[test]
    fn screen_turn_then_flips_then_crop_preserves_the_requested_frame_and_pixels() {
        // Eight possible source orientations, including reflections and swapped axes.
        for old in [
            OLD,
            [-80., 0., 0., 50., 100., 100.],
            [80., 0., 0., -50., 20., 150.],
            [-80., 0., 0., -50., 100., 150.],
            [0., 50., 80., 0., 20., 100.],
            [0., -50., 80., 0., 20., 150.],
            [0., 50., -80., 0., 100., 100.],
            [0., -50., -80., 0., 100., 150.],
        ] {
            for rotate in [0, 90, 180, 270] {
                for turn in 0..4 {
                    for flags in 0..8 {
                        check_orientation(old, rotate, turn, flags);
                    }
                }
            }
        }
    }

    fn check_orientation(old: Matrix, rotate: i32, turn: u8, flags: u8) {
        let (flip_x, flip_y, replace) = (flags & 1 != 0, flags & 2 != 0, flags & 4 != 0);
        let request = edit(ImageEffects {
            turn,
            flip_x,
            flip_y,
            replacement: replace.then(|| ImageReplacement {
                path: "unused".into(),
                sha256: String::new(),
            }),
            crop: Some(CROP),
            ..Default::default()
        });
        let out = placement(&request, old, BOUNDS, rotate).unwrap();
        let operands: Vec<f64> = out
            .cm
            .split_whitespace()
            .map(|n| n.parse().unwrap())
            .collect();
        assert_eq!(mul(&operands.try_into().unwrap(), &old), out.ctm);
        let [x, y, w, h] = out.clip.unwrap();
        let visible = transform_rect(&out.ctm, [x, y, x + w, y + h]);
        assert_eq!(out.bbox, visible);
        for (actual, expected) in visible.into_iter().zip(FRAME) {
            close(actual, expected);
        }
        for uv in [(0., 1.), (1., 1.), (0., 0.), (0.37, 0.83)] {
            let source = if replace {
                (uv.0, 1. - uv.1)
            } else {
                displayed(&old, BOUNDS, rotate, uv)
            };
            let (mut x, mut y) = turned(source, turn);
            if flip_x {
                x = 1. - x;
            }
            if flip_y {
                y = 1. - y;
            }
            let actual = displayed(&out.ctm, FRAME, rotate, uv);
            close(actual.0, (x - CROP.x) / CROP.w);
            close(actual.1, (y - CROP.y) / CROP.h);
        }
    }

    #[test]
    fn refuses_invalid_frames_axes_and_crops_instead_of_guessing() {
        let plain = edit(ImageEffects::default());
        assert!(placement(&plain, OLD, BOUNDS, 45).is_none());
        assert!(placement(&plain, [0.; 6], BOUNDS, 0).is_none());
        assert!(placement(&plain, [80., 2., 0., 50., 20., 100.], BOUNDS, 0).is_none());
        for w in [0., -1., f64::NAN, f64::INFINITY] {
            let mut request = plain.clone();
            request.size = Some(ImageSizeIn { w, h: 1. });
            assert!(placement(&request, OLD, BOUNDS, 0).is_none());
        }
        for crop in [
            ImageCrop { x: -0.1, ..CROP },
            ImageCrop { y: 0.8, ..CROP },
            ImageCrop { w: 0., ..CROP },
            ImageCrop {
                h: f64::NAN,
                ..CROP
            },
        ] {
            let request = edit(ImageEffects {
                crop: Some(crop),
                ..Default::default()
            });
            assert!(placement(&request, OLD, BOUNDS, 0).is_none());
        }
    }

    #[test]
    fn refuses_if_rounding_the_clip_changes_the_visible_width() {
        // Even when cm is representable, the 12-decimal re width rounds to
        // 4.5e-11. At this magnification the error exceeds the placement tolerance.
        let crop = ImageCrop {
            w: 4.54e-11,
            ..CROP
        };
        let mut request = edit(ImageEffects {
            crop: Some(crop),
            ..Default::default()
        });
        request.size = Some(ImageSizeIn { w: 1., h: 10. });
        assert!(placement(&request, OLD, BOUNDS, 0).is_none());
    }
}
