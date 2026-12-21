use super::{
    Bounds, Matrix, NativePaintDto, PageModel, Paint, Path, RectDto, SnapshotContext, MAX_PAINTS,
};
use crate::pdf_engine::text_edit::{
    content::{part_exclusive, KidsCounts, RefCounts},
    context::{Lookup, Res},
    geometry::{contains, intersect},
    lexer::{check_arity, lex_content, LexLimits, Op, Operator as O},
    state::{ClipState, ColorSpaceKind, StateDigest},
    walker::{PaintKind, PaintRecord, ShowRecord},
};
use std::collections::HashMap;

const MAX_PARTS: usize = 16;
const MAX_CONTENT: usize = 4 << 20;
const MAX_OPS: usize = 32_768;

fn setup(op: O) -> bool {
    matches!(
        op,
        O::cm | O::w | O::J | O::j | O::M | O::d | O::g | O::G | O::rg | O::RG | O::k | O::K
    )
}

fn construction(op: O) -> bool {
    matches!(op, O::m | O::l | O::c | O::v | O::y | O::h | O::re)
}

fn paint(op: O) -> bool {
    matches!(
        op,
        O::S | O::s | O::f | O::F | O::fStar | O::B | O::BStar | O::b | O::bStar
    )
}

/// A path is not part of the q/Q graphics-state stack. In particular a
/// path started *before* q must not be consumed by a seemingly local fill.
fn well_formed(ops: &[Op]) -> bool {
    let mut depth = 0;
    let mut path = false;
    let mut clip = false;
    let mut text = false;
    for op in ops {
        if op.in_compat || op.after_unproven_inline_image || check_arity(op).is_err() {
            return false;
        }
        let o = op.operator;
        if clip && !paint(o) && o != O::n {
            return false;
        }
        if path && !construction(o) && !paint(o) && !matches!(o, O::W | O::WStar | O::n) {
            return false;
        }
        match o {
            O::q => depth += 1,
            O::Q if depth > 0 => depth -= 1,
            O::Q | O::Unknown => return false,
            O::BT if !text => text = true,
            O::ET if text => text = false,
            O::BT | O::ET => return false,
            O::m | O::re if !text => path = true,
            O::W | O::WStar if path => clip = true,
            O::W | O::WStar => return false,
            O::n => {
                path = false;
                clip = false;
            }
            _ if construction(o) && !path => return false,
            _ if paint(o) => {
                if !path {
                    return false;
                }
                path = false;
                clip = false;
            }
            _ => {}
        }
    }
    depth == 0 && !path && !text
}

fn clip_of(state: &StateDigest, page: Bounds) -> Option<Bounds> {
    if state.marked.len() != 0 {
        return None;
    }
    graphics_clip(state, page)
}

fn graphics_clip(state: &StateDigest, page: Bounds) -> Option<Bounds> {
    let gs = &state.gs;
    if gs.soft_mask
        || !gs.other.is_empty()
        || gs.blend.as_ref() != b"Normal"
        || gs.overprint != (false, false, 0)
    {
        return None;
    }
    match state.clip {
        ClipState::None => Some(page),
        ClipState::Rect(r) => Some(intersect(page, r)),
        ClipState::Complex => None,
    }
}

pub(super) fn usable([a, b, c, d, _, _]: Matrix) -> bool {
    let scale = a.abs().max(b.abs()).max(c.abs()).max(d.abs());
    scale > 1e-7 && scale < 1e7 && (a * d - b * c).abs() > 1e-7 * scale * scale
}

struct Body {
    kind: &'static str,
    rect: Bounds,
    fill: Option<String>,
    stroke: Option<String>,
    copy_fill: bool,
    path: Option<Path>,
    needs_wrapper: bool,
}

// `hex()` also returns display approximations (e.g. CMYK). The added
// rectangle can only reproduce an unmodified, solid eight-bit RGB colour.
fn exact_fill(state: &StateDigest) -> bool {
    let [a, b, c, d, _, _] = state.ctm;
    ((b == 0. && c == 0.) || (a == 0. && d == 0.))
        && state.gs.ca == 1.
        && state.gs.rendering_intent.as_ref() == b"RelativeColorimetric"
        && matches!(
            state.fill.space,
            ColorSpaceKind::Default | ColorSpaceKind::DeviceGray | ColorSpaceKind::DeviceRgb
        )
        && !state.fill.pattern
        && state
            .fill
            .comps
            .iter()
            .all(|v| (0.0..=1.0).contains(v) && (v - (v * 255.).round() / 255.).abs() < 1e-10)
}

fn vector(ops: &[Op], p: &PaintRecord, page: Bounds, plain_tag: bool) -> Option<Body> {
    let first = ops.first()?;
    let last = ops.last()?.operator;
    if !matches!(p.kind, PaintKind::Path(op) if op == last) || p.masked {
        return None;
    }
    let state = &p.state;
    let clip = graphics_clip(state, page)?;
    if !usable(state.ctm) {
        return None;
    }
    let fill = !matches!(last, O::S | O::s);
    let stroke = !matches!(last, O::f | O::F | O::fStar);
    let gs = &state.gs;
    if (stroke && (gs.ca_stroke <= 0.0 || gs.line_width < 0.0)) || (fill && gs.ca <= 0.0) {
        return None;
    }
    let rect = first.operator == O::re && ops.len() == 2;
    let line = first.operator == O::m && ops.len() == 3 && ops[1].operator == O::l;
    let tagged = state.marked.len() != 0;
    if tagged && !(plain_tag && rect && fill && !stroke && super::rules::plain_fill(state)) {
        return None;
    }
    if (line && !stroke) || (ops.len() == 2 && !rect) {
        return None;
    }
    let [a, b, c, d, _, _] = state.ctm;
    let reach = if gs.line_join == 0 && !rect && !line {
        gs.miter_limit.max(1.5)
    } else {
        1.5
    };
    // The bounding box from the walker contains all curve controls, not
    // just endpoints. Pad in page space for caps and joins as well.
    let mut pad = if stroke {
        let r = gs.line_width * 0.5 * reach;
        [(r * a.hypot(c)).max(0.5), (r * b.hypot(d)).max(0.5)]
    } else {
        [0.0; 2]
    };
    if pad.iter().any(|x| !x.is_finite() || *x > 2048.0) {
        return None;
    }
    let mut bounds = p.bbox?;
    if bounds[0] == bounds[2] && bounds[1] == bounds[3] {
        return None;
    }
    // Give horizontal and vertical lines a positive handle thickness.
    for i in 0..2 {
        if bounds[i] == bounds[i + 2] && stroke {
            bounds[i] -= pad[i];
            bounds[i + 2] += pad[i];
        }
    }
    let rule = tagged && super::rules::thin(bounds);
    let mut trimmed = None;
    if !contains(clip, bounds, 0.0) {
        if !tagged {
            return None;
        }
        let (visible, reach, commands) = super::rules::trim(bounds, clip, state.ctm)?;
        bounds = visible;
        pad = reach;
        trimmed = Some(commands);
    }
    Some(Body {
        kind: if line || rule {
            "line"
        } else if rect {
            "rectangle"
        } else {
            "path"
        },
        rect: bounds,
        copy_fill: rect && fill && !stroke && exact_fill(state),
        fill: if fill { Some(state.fill.hex()?) } else { None },
        stroke: if stroke {
            Some(state.stroke.hex()?)
        } else {
            None
        },
        path: Some(Path {
            start: first.span.start,
            end: ops.last()?.span.start,
            ctm: state.ctm,
            pad,
            clip,
            trimmed,
        }),
        needs_wrapper: false,
    })
}

fn anchor(kind: &'static str, rect: Bounds, needs_wrapper: bool) -> Body {
    Body {
        kind,
        rect,
        fill: None,
        stroke: None,
        copy_fill: false,
        path: None,
        needs_wrapper,
    }
}

fn text_body(ops: &[Op], shows: &HashMap<usize, &ShowRecord>, page: Bounds) -> Option<Body> {
    let mut bounds = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    let mut wrapper = false;
    for op in ops {
        match op.operator {
            O::BT
            | O::ET
            | O::Tc
            | O::Tw
            | O::Tz
            | O::TL
            | O::Tf
            | O::Tr
            | O::Ts
            | O::Td
            | O::TD
            | O::Tm
            | O::TStar => {}
            O::Tj | O::TJ | O::Quote | O::DoubleQuote => {
                let record = shows.get(&op.span.start)?;
                if !(0..=2).contains(&record.before.text.tr) || record.pen_unknown {
                    return None;
                }
                let clip = clip_of(&record.before, page)?;
                for g in &record.glyphs {
                    if !contains(clip, g.bbox, 0.0) {
                        return None;
                    }
                    for i in 0..2 {
                        bounds[i] = bounds[i].min(g.bbox[i]);
                        bounds[i + 2] = bounds[i + 2].max(g.bbox[i + 2]);
                    }
                }
            }
            o if setup(o) && o != O::cm => wrapper = true,
            _ => return None,
        }
    }
    Some(anchor("text", bounds, wrapper))
}

/// Include save/restore pairs only when the entire enclosed program belongs
/// to this one object. Intervening operators are hard stack boundaries.
fn envelope(ops: &[Op], mut first: usize, mut last: usize) -> (usize, usize) {
    while ops.get(last + 1).is_some_and(|op| op.operator == O::Q) {
        let mut i = first;
        while i > 0 && setup(ops[i - 1].operator) {
            i -= 1;
        }
        if i == 0 || ops[i - 1].operator != O::q {
            break;
        }
        first = i - 1;
        last += 1;
    }
    (first, last)
}

fn candidates(
    ctx: &SnapshotContext,
    model: &PageModel,
    ops: &[Op],
    device_colors: bool,
) -> Option<Vec<Vec<Paint>>> {
    let walk = &model.walk;
    let tagged = super::rules::tagged_starts(ops)?;
    let page = walk.geometry.visible;
    let paints: HashMap<_, _> = walk
        .paints
        .iter()
        .filter(|p| p.depth == 0)
        .filter_map(|p| Some((p.span.as_ref()?.start, p)))
        .collect();
    let shows: HashMap<_, _> = walk
        .records
        .iter()
        .filter(|p| p.depth == 0)
        .filter_map(|p| Some((p.span.as_ref()?.start, p)))
        .collect();
    let mut groups: Vec<Vec<Paint>> = Vec::new();
    let mut previous = None;
    let mut count = 0;
    let gradients = if paints
        .values()
        .any(|p| matches!(p.kind, PaintKind::Shading { .. }))
    {
        super::gradient::find(ctx, model, ops, &paints)?
    } else {
        HashMap::new()
    };
    // Keep page inspection bounded even for a document full of outlines.
    let mut command_budget = 8192;
    let fingerprint = model.fingerprint.sha256_hex();
    let mut i = 0;
    while i < ops.len() {
        let first = i;
        let body = match ops[i].operator {
            O::q => gradients.get(&i).map(|g| {
                i = g.last;
                let mut body = anchor("gradient", g.rect, false);
                body.path = Some(Path {
                    start: g.start,
                    end: g.start,
                    ctm: g.ctm,
                    pad: [0.; 2],
                    clip: page,
                    trimmed: None,
                });
                body
            }),
            O::m | O::re => {
                while i < ops.len() && construction(ops[i].operator) {
                    i += 1;
                }
                if i == ops.len() {
                    break;
                }
                if !paint(ops[i].operator) {
                    continue;
                }
                paints
                    .get(&ops[i].span.start)
                    .and_then(|p| vector(&ops[first..=i], p, page, *tagged.get(first)?))
            }
            O::Do => paints.get(&ops[i].span.start).and_then(|p| {
                if !matches!(p.kind, PaintKind::ImageXObject { .. }) || p.unsupported_mask() {
                    return None;
                }
                let bounds = p.bbox?;
                if !contains(clip_of(&p.state, page)?, bounds, 0.0) {
                    return None;
                }
                Some(anchor("image", bounds, false))
            }),
            O::BT => {
                while i < ops.len() && ops[i].operator != O::ET {
                    i += 1;
                }
                text_body(ops.get(first..=i)?, &shows, page)
            }
            _ => None,
        };
        let last = i;
        i += 1;
        let Some(body) = body else {
            continue;
        };
        let (start, end) = envelope(ops, first, last);
        if body.needs_wrapper && first == start {
            continue;
        }
        let span = ops[start].span.start..ops[end].span.end;
        let Some((part, _)) = model.content.locate(&span) else {
            continue;
        };
        let [x, y, right, top] = body.rect;
        let rect = RectDto {
            x,
            y,
            w: right - x,
            h: top - y,
        };
        if !body.rect.iter().all(|v| v.is_finite()) || rect.w < 1e-4 || rect.h < 1e-4 {
            continue;
        }
        if count >= MAX_PAINTS {
            return None;
        }
        count += 1;
        if previous != Some((part, start)) {
            groups.push(Vec::new());
        }
        previous = Some((part, end + 1));
        let group = groups.last_mut()?;
        let copy_path = if device_colors && body.kind != "gradient" {
            body.path.as_ref().and_then(|path| {
                super::copy::outline(
                    ops.get(first..=last)?,
                    paints.get(&ops.get(last)?.span.start)?,
                    rect,
                    path,
                    &mut command_budget,
                )
            })
        } else {
            None
        };
        let dto = NativePaintDto {
            locator: format!(
                "p1:{}:{}:{}-{}",
                fingerprint, model.page_index, span.start, span.end
            ),
            kind: body.kind.into(),
            rect,
            // Share the writer's exact constraint with the drag controller:
            // a rule filling the clip on one axis can still slide on the other.
            move_bounds: body.path.as_ref().and_then(|path| {
                let [x, y, r, t] = path.clip;
                (path.clip != page).then_some(RectDto {
                    x,
                    y,
                    w: r - x,
                    h: t - y,
                })
            }),
            fill: body.fill,
            stroke: body.stroke,
            copy_fill: device_colors && body.copy_fill && rect.w >= 0.5 && rect.h >= 0.5,
            copy_path,
            stack: format!(
                "s{}:{}",
                model.page_index,
                group.first().map_or(span.start, |p| p.span.start)
            ),
            rank: group.len() as u32,
            members: Vec::new(),
        };
        group.push(Paint {
            dto,
            span,
            part,
            path: body.path,
        });
    }
    groups.retain(|g| {
        g.iter().any(|p| p.path.is_some())
            || (g.len() > 1 && g.iter().any(|p| p.dto.kind == "image"))
    });
    Some(groups)
}

pub(super) fn stacks(ctx: &SnapshotContext, model: &PageModel) -> Vec<Vec<Paint>> {
    if model.page_reason.is_some()
        || model.walk.page_reason.is_some()
        || model.content.parts.len() > MAX_PARTS
        || model.content.joined.len() > MAX_CONTENT
        || model.fingerprint != ctx.snap.fingerprint
        || model.walk.paints.len() > MAX_OPS
        || model.walk.records.len() > MAX_OPS
        || !model.walk.paints.iter().any(|p| {
            p.depth == 0
                && matches!(
                    p.kind,
                    PaintKind::Path(_) | PaintKind::ImageXObject { .. } | PaintKind::Shading { .. }
                )
        })
    {
        return Vec::new();
    }
    // The walk deliberately releases its lexer arena. Bound this second
    // pass separately rather than retaining all operands in the page cache.
    let mut limits = LexLimits::page();
    limits.ops_max = MAX_OPS;
    limits.operand_nodes_max = MAX_OPS * 4;
    let Ok(ops) = lex_content(&model.content.joined, &limits, None) else {
        return Vec::new();
    };
    if !well_formed(&ops) {
        return Vec::new();
    }
    // A source page can redefine either device space via inherited
    // resources. The copied RGB shape does not carry those profiles.
    let doc = ctx.doc();
    let page_id = model.walk.page_id;
    let device_colors = doc
        .get_dictionary(page_id)
        .is_ok_and(|page| !page.has(b"Group"))
        && Res::of_page(doc, page_id).is_ok_and(|res| {
            [b"DefaultRGB".as_slice(), b"DefaultGray"]
                .iter()
                .all(|name| matches!(res.entry(doc, b"ColorSpace", name), Lookup::Missing))
        });
    let Some(mut groups) = candidates(ctx, model, &ops, device_colors) else {
        return Vec::new();
    };
    if groups.is_empty() {
        return groups;
    }
    let refs = RefCounts::of(ctx.doc());
    let Ok(kids) = KidsCounts::of(ctx.doc()) else {
        return Vec::new();
    };
    let mut parts = HashMap::new();
    groups.retain(|g| {
        let part = g[0].part;
        *parts
            .entry(part)
            .or_insert_with(|| part_exclusive(ctx.doc(), &refs, &kids, &model.content, part))
    });
    groups
}
