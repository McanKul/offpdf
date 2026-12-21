use super::{Bounds, Matrix, NativePaintEdit, Paint, RectDto, Span, Splice};
use crate::pdf_engine::text_edit::{
    content::PageContent,
    encode::fmt_precise,
    geometry::{contains, display_rotation, intersect, mul, transform_rect},
};

fn bounds(rect: RectDto, [x, y]: [f64; 2]) -> Bounds {
    [
        rect.x - x,
        rect.y - y,
        rect.x + rect.w + x,
        rect.y + rect.h + y,
    ]
}

fn colour(value: &str, operator: &str) -> Result<String, String> {
    let Some(hex) = value
        .strip_prefix('#')
        .filter(|s| s.len() == 6 && s.bytes().all(|c| c.is_ascii_hexdigit()))
    else {
        return Err("Expected a six-digit vector colour.".into());
    };
    let mut out = String::new();
    for i in [0, 2, 4] {
        let byte = u8::from_str_radix(&hex[i..i + 2], 16).map_err(|_| "Invalid vector colour.")?;
        out.push_str(&fmt_precise(byte as f64 / 255.0).map_err(|_| "Invalid colour component.")?);
        out.push(' ');
    }
    out.push_str(operator);
    out.push('\n');
    Ok(out)
}

/// PDF pre-concatenates cm. A transform D in page coordinates therefore
/// becomes M · D · M⁻¹ immediately before the path's first coordinate.
fn transform(m: Matrix, delta: Matrix) -> Result<String, String> {
    let [a, b, c, d, e, f] = m;
    let det = a * d - b * c;
    let inv = [
        d / det,
        -b / det,
        -c / det,
        a / det,
        (c * f - d * e) / det,
        (b * e - a * f) / det,
    ];
    let local = mul(&mul(&m, &delta), &inv);
    let parts: Result<Vec<_>, _> = local.into_iter().map(fmt_precise).collect();
    Ok(format!(
        "{} cm\n",
        parts.map_err(|_| "This transform is too large.")?.join(" ")
    ))
}

struct Piece {
    bytes: Vec<u8>,
    mask: Bounds,
}

fn render(
    content: &PageContent,
    paint: &Paint,
    edit: Option<&NativePaintEdit>,
) -> Result<Piece, String> {
    let path = paint.path.as_ref().ok_or("This layer is not a vector.")?;
    let original = paint.dto.rect;
    let turn = edit.and_then(|e| e.turn).unwrap_or(0);
    if turn > 3 {
        return Err("Expected a vector rotation of zero to three quarter turns.".into());
    }
    // Rotate the page-space axes, including the stroke reach, before sizing.
    // Page /Rotate commutes with these turns, even for a reflected source CTM.
    let (w, h, pad) = if turn % 2 == 1 {
        (original.h, original.w, [path.pad[1], path.pad[0]])
    } else {
        (original.w, original.h, path.pad)
    };
    let centered = RectDto {
        x: original.x + (original.w - w) / 2.0,
        y: original.y + (original.h - h) / 2.0,
        w,
        h,
    };
    let new = edit.and_then(|e| e.rect).map_or(centered, |r| RectDto {
        x: r.x,
        y: r.y,
        w: r.w,
        h: r.h,
    });
    let sx = new.w / w;
    let sy = new.h / h;
    if !(0.001..=1000.0).contains(&sx)
        || !(0.001..=1000.0).contains(&sy)
        || new.w < 1e-4
        || new.h < 1e-4
        || ![new.x, new.y].iter().all(|v| v.is_finite())
        || !contains(path.clip, bounds(new, [0.0; 2]), 1e-6)
    {
        return Err("Keep the vector inside the page and its original clip.".into());
    }
    let mut prefix = String::new();
    if turn != 0 || original != new {
        let rotation = display_rotation(i64::from(turn) * 90);
        let [x, y, _, _] = transform_rect(&rotation, bounds(original, [0.0; 2]));
        let fit = [sx, 0.0, 0.0, sy, new.x - x * sx, new.y - y * sy];
        prefix.push_str(&transform(path.ctm, mul(&rotation, &fit))?);
    }
    for (value, old, operator) in [
        (
            edit.and_then(|e| e.fill.as_deref()),
            paint.dto.fill.as_deref(),
            "rg",
        ),
        (
            edit.and_then(|e| e.stroke.as_deref()),
            paint.dto.stroke.as_deref(),
            "RG",
        ),
    ] {
        if let Some(value) = value {
            let before = old.ok_or("This path does not use that paint channel.")?;
            if !value.eq_ignore_ascii_case(before) {
                prefix.push_str(&colour(value, operator)?);
            }
        }
    }
    let src = &content.joined;
    let nodes = edit
        .and_then(|e| e.path.as_ref())
        .map(|update| super::nodes::rewrite(paint, path, update))
        .transpose()?;
    let mut pad = pad;
    let bytes = if prefix.is_empty() && nodes.is_none() {
        src[paint.span.clone()].to_vec()
    } else {
        let naked = paint.span.start == path.start;
        let mut out = Vec::new();
        if naked {
            out.extend_from_slice(b"q\n");
        }
        out.extend_from_slice(&src[paint.span.start..path.start]);
        out.extend_from_slice(prefix.as_bytes());
        let start = if let Some((commands, reach)) = nodes {
            pad = pad.map(|p| p.max(reach));
            out.extend_from_slice(commands.as_bytes());
            path.end
        } else if let Some(commands) = path.trimmed.as_ref().filter(|_| turn != 0 || original != new) {
            out.extend_from_slice(commands.as_bytes());
            path.end
        } else {
            path.start
        };
        out.extend_from_slice(&src[start..paint.span.end]);
        if naked {
            out.extend_from_slice(b"\nQ");
        }
        out
    };
    let mask = bounds(new, [pad[0] * sx.max(1.0), pad[1] * sy.max(1.0)]);
    Ok(Piece { bytes, mask })
}

fn splice(content: &PageContent, span: Span, bytes: Vec<u8>) -> Result<Splice, String> {
    let (part, local) = content
        .locate(&span)
        .ok_or("A vector crosses a stream boundary.")?;
    Ok(Splice {
        part,
        local,
        joined: span,
        bytes,
    })
}

/// Each existing path occupies a slot. Keep all comments/whitespace between
/// slots. An empty gap grows by insertion at its boundary, without consuming
/// a single byte of the adjoining text/image instructions.
fn gap(
    content: &PageContent,
    old: &[Paint],
    new: &[(usize, Option<Piece>)],
    insertion: usize,
    splices: &mut Vec<Splice>,
    masks: &mut Vec<Bounds>,
) -> Result<(), String> {
    for i in 0..old.len().max(1) {
        let span = old.get(i).map_or(insertion..insertion, |p| p.span.clone());
        let end = if i + 1 >= old.len() {
            new.len()
        } else {
            (i + 1).min(new.len())
        };
        let entries = &new[i.min(end)..end];
        if entries.len() == 1
            && entries[0]
                .1
                .as_ref()
                .is_some_and(|piece| piece.bytes == content.joined[span.clone()])
        {
            continue;
        }
        if span.is_empty() && entries.is_empty() {
            continue;
        }
        if let Some(p) = old.get(i) {
            let path = p
                .path
                .as_ref()
                .ok_or("A text or image layer cannot be overwritten.")?;
            masks.push(bounds(p.dto.rect, path.pad));
        }
        let mut bytes = vec![b'\n'];
        for (_, entry) in entries {
            let piece = entry
                .as_ref()
                .ok_or("A text or image layer cannot be rewritten.")?;
            bytes.extend_from_slice(&piece.bytes);
            bytes.push(b'\n');
            masks.push(piece.mask);
        }
        splices.push(splice(content, span, bytes)?);
    }
    Ok(())
}

/// A rank inversion can change pixels only where the two objects overlap.
/// Changes in size, position or glyphs have their own old/new masks.
/// Accumulate per smaller object, not per pair: a full-page background
/// crossing several distant captions should not exempt the whole page.
fn overlap_regions(group: &[Paint], edits: &[Option<&NativePaintEdit>]) -> Vec<Bounds> {
    // A stationary path between two exchanged anchors keeps its own byte
    // slot but now paints above one and below the other. Include it too.
    let layers: Vec<_> = group
        .iter()
        .zip(edits)
        .map(|(p, edit)| {
            let rank = edit.and_then(|e| e.rank).unwrap_or(p.dto.rank);
            let pad = p.path.as_ref().map_or([0.; 2], |path| path.pad);
            (rank, bounds(p.dto.rect, pad))
        })
        .collect();
    let mut regions: Vec<Option<Bounds>> = vec![None; layers.len()];
    for (i, &(rank, a)) in layers.iter().enumerate() {
        for (j, &(other, b)) in layers.iter().enumerate().skip(i + 1) {
            if rank < other {
                continue;
            }
            let r = intersect(a, b);
            if r[2] <= r[0] || r[3] <= r[1] {
                continue;
            }
            let area = |b: Bounds| (b[2] - b[0]) * (b[3] - b[1]);
            let slot = if area(a) <= area(b) { i } else { j };
            regions[slot] = Some(match regions[slot] {
                None => r,
                Some(s) => [
                    s[0].min(r[0]),
                    s[1].min(r[1]),
                    s[2].max(r[2]),
                    s[3].max(r[3]),
                ],
            });
        }
    }
    regions.into_iter().flatten().collect()
}

pub(super) fn stack(
    content: &PageContent,
    group: &[Paint],
    edits: &[Option<&NativePaintEdit>],
    plan: &mut super::NativePlan,
) -> Result<(), String> {
    let mut order = Vec::with_capacity(group.len());
    let mut anchors = Vec::new();
    for (index, (item, edit)) in group.iter().zip(edits).enumerate() {
        let rank = edit.and_then(|e| e.rank).unwrap_or(item.dto.rank) as usize;
        let piece = if item.path.is_some() {
            Some(render(content, item, *edit)?)
        } else {
            if edit.is_some_and(|e| {
                e.rect.is_some() || e.turn.is_some() || e.fill.is_some() || e.stroke.is_some() || e.path.is_some()
            }) {
                return Err("Only the order of this layer can be changed here.".into());
            }
            anchors.push((index, rank));
            None
        };
        order.push((rank, piece));
    }
    order.sort_unstable_by_key(|(rank, _)| *rank);
    if order.iter().enumerate().any(|(i, (rank, _))| *rank != i) {
        return Err("Layer positions must form a complete ordering within the same stack.".into());
    }
    // Plan vector gaps first. After text and photo edits have landed, exchange
    // complete anchor envelopes in the occupied slots, never their contents.
    if anchors.windows(2).any(|pair| pair[0].1 >= pair[1].1) {
        let mut previous_text = None;
        for &(index, rank) in &anchors {
            if group[index].dto.kind == "text" {
                if previous_text.is_some_and(|prior| prior >= rank) {
                    return Err("Keep text blocks in reading order.".into());
                }
                previous_text = Some(rank);
            }
        }
        let mut target: Vec<usize> = (0..anchors.len()).collect();
        target.sort_unstable_by_key(|&i| anchors[i].1);
        plan.order_regions.extend(overlap_regions(group, edits));
        let members = anchors
            .iter()
            .map(|&(index, _)| {
                let p = &group[index];
                (p.span.clone(), p.dto.kind == "image")
            })
            .collect();
        plan.orders.push(super::order::Order {
            part: group[0].part,
            members,
            target,
        });
        let mut ranks: Vec<_> = anchors.iter().map(|&(_, rank)| rank).collect();
        ranks.sort_unstable();
        for ((_, rank), slot) in anchors.iter_mut().zip(ranks) {
            *rank = slot;
        }
    }
    let (splices, masks) = (&mut plan.splices, &mut plan.masks);
    let (mut src, mut dst) = (0, 0);
    for (index, rank) in anchors {
        gap(
            content,
            &group[src..index],
            &order[dst..rank],
            group[index].span.start,
            splices,
            masks,
        )?;
        src = index + 1;
        dst = rank + 1;
    }
    gap(
        content,
        &group[src..],
        &order[dst..],
        group.last().ok_or("Empty layer stack.")?.span.end,
        splices,
        masks,
    )
}
