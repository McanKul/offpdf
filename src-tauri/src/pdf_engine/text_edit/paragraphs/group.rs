//! Lines into paragraphs: visual lines (several pieces on one baseline, a hanging list indent),
//! the units they form, then the paragraphs themselves. A paragraph never changes membership
//! because of where it sits on the page; only its own lines decide it.

use super::super::reasons::Face;
use super::rows::{bands, cmp, marker_len, same_direction, starts_with_marker, Row};
use std::collections::HashMap;

/// Pieces of one visual line are at most this far apart (em of the larger piece). A word space,
/// even a justified one, stays below it; a column gutter is wider. The canvas used 0.6 em, which
/// split a word set in a wider bold face from its line (#167 `list-mixed-fonts.pdf`: 0.63 em).
const PIECE_GAP_EM: f64 = 0.75;

/// One visual line: neighbouring pieces on one baseline, measured from its body.
struct Visual {
    first: usize,
    parts: Vec<usize>,
    left: f64,
    down: f64,
    em: f64,
    starts_item: bool,
    cell: bool,
}

/// Groups of row indices, ordered by the reading order of their first line. Sorts `rows` and
/// sets their `unit`, `fragment` and `ambiguous` flags.
pub(super) fn paragraphs(rows: &mut [Row]) -> Vec<Vec<usize>> {
    rows.sort_by(|a, b| {
        cmp(a.down, b.down)
            .then(cmp(a.left, b.left))
            .then(a.run.order.cmp(&b.run.order))
    });
    let bands = bands(rows);
    let mut visual = Vec::new();
    for (i, band) in bands.iter().enumerate() {
        visual.extend(visual_lines(
            rows,
            band,
            bands.get(i + 1).map(Vec::as_slice),
        ));
    }
    units(rows, &visual);
    let (mut groups, contested) = {
        let rows: &[Row] = rows;
        columns(
            rows.len(),
            |i| rows.get(i).map_or((0.0, 0.0), |r| (r.left, r.em)),
            |tail, b| continues(rows, tail, b),
        )
    };
    for i in contested {
        if let Some(r) = rows.get_mut(i) {
            r.ambiguous = true;
        }
    }
    groups.sort_by_key(|g| {
        g.first()
            .and_then(|&i| rows.get(i))
            .map_or(0, |r| r.run.order)
    });
    groups
}

fn same_plane(a: &Row, b: &Row) -> bool {
    a.layer == b.layer && a.stream == b.stream && same_direction(a.run, b.run)
}

/// A PDF can change text objects several times in one visual line. Stitch only neighbouring
/// advances, not every run with the same line number (that can be a whole table row).
fn visual_lines(rows: &mut [Row], band: &[usize], following: Option<&[usize]>) -> Vec<Visual> {
    let mut result = Vec::new();
    let mut i = 0;
    while let Some((&first, after)) = band.get(i..).and_then(<[usize]>::split_first) {
        let Some((parts, em)) = pieces(rows, first, after) else {
            break;
        };
        i += parts.len();
        // A hanging list item's continuation aligns with its body, not its number.
        let marker = parts
            .get(1)
            .and_then(|&p| rows.get(p))
            .is_some_and(|r| r.starts_item);
        let body = if marker {
            parts.get(1).copied().unwrap_or(first)
        } else {
            first
        };
        if parts.len() > if marker { 2 } else { 1 } {
            // Do not wrap a prefix into a lower line across intervening styled ink.
            for &p in &parts {
                if let Some(r) = rows.get_mut(p) {
                    r.fragment = true;
                }
            }
        }
        let (Some(f), Some(b)) = (rows.get(first), rows.get(body)) else {
            break;
        };
        result.push(Visual {
            first,
            left: if marker {
                b.left
            } else {
                hanging_indent(rows, f, following)
            },
            down: b.down,
            em,
            starts_item: marker || f.starts_item || starts_with_marker(&f.run.text),
            cell: f.cell,
            parts,
        });
    }
    result
}

/// `first` and the rows after it that continue its visual line, with the line's em.
fn pieces(rows: &[Row], first: usize, after: &[usize]) -> Option<(Vec<usize>, f64)> {
    let f = rows.get(first)?;
    let (mut parts, mut last, mut em) = (vec![first], f, f.em);
    for &b in after {
        let Some(n) = rows.get(b) else { break };
        if last.cell || n.cell || !same_plane(f, n) {
            break;
        }
        let size = em.max(n.em);
        let run = last.run;
        let advance = run.metrics.as_ref().map_or(
            run.dir.x.abs() * run.rect.w + run.dir.y.abs() * run.rect.h,
            |m| m.original_width,
        );
        let gap = n.left - last.left - advance;
        let marker = parts.len() == 1 && n.starts_item;
        if size == 0.0
            || size.is_nan()
            || (f.down - n.down).abs() > size * 0.18
            || gap < -size * 0.12
            || (!marker && gap > size * PIECE_GAP_EM)
        {
            break;
        }
        parts.push(b);
        (last, em) = (n, size);
    }
    Some((parts, em))
}

/// A marker can also be painted inside the first run. Use its measured prefix only if a line of
/// the next band starts there; a flush-left list keeps its normal left edge.
fn hanging_indent(rows: &[Row], r: &Row, following: Option<&[usize]>) -> f64 {
    let (Some(end), Some(following)) = (marker_len(&r.run.text), following) else {
        return r.left;
    };
    let Some(rest) = r.run.text.get(end..).map(str::trim_start) else {
        return r.left;
    };
    if rest.is_empty() {
        return r.left;
    }
    let prefix = r.run.text.chars().count() - rest.chars().count();
    let Some(&offset) = r.run.caret_offsets.get(prefix) else {
        return r.left;
    };
    if !(offset > r.em * 0.5 && offset <= r.em * 4.0) {
        return r.left;
    }
    // Bands are sorted by `left`, even across columns.
    let left = |i: &usize| rows.get(*i).map_or(f64::INFINITY, |n| n.left);
    let near = |x: f64| {
        let lo = following.partition_point(|i| left(i) < x - r.em * 0.5);
        following.get(lo).is_some_and(|i| left(i) <= x + r.em * 0.5)
    };
    if !near(r.left) && near(r.left + offset) {
        r.left + offset
    } else {
        r.left
    }
}

/// Visual lines that continue one another form a unit when any of them is compound (several
/// pieces, or a hanging indent): its paragraphs move together but reflow separately. A visual
/// line that two units would accept joins neither. That alone does not lower confidence: these
/// checks ignore editability and fonts, so only the paragraph matcher's contest does.
fn units(rows: &mut [Row], visual: &[Visual]) {
    let assign = {
        let rows: &[Row] = rows;
        let compound = |v: &Visual| {
            v.parts.len() > 1
                || v.parts
                    .first()
                    .and_then(|&p| rows.get(p))
                    .is_some_and(|r| v.left != r.left)
        };
        if !visual.iter().any(compound) {
            return;
        }
        let (groups, _) = columns(
            visual.len(),
            |i| visual.get(i).map_or((0.0, 0.0), |v| (v.left, v.em)),
            |tail, b| continues_visual(rows, visual, tail, b),
        );
        let mut assign = Vec::new();
        for lines in &groups {
            let members: Vec<&Visual> = lines.iter().filter_map(|&l| visual.get(l)).collect();
            let id = members.first().and_then(|v| v.parts.first().copied());
            let (Some(id), true) = (id, members.iter().any(|v| compound(v))) else {
                continue;
            };
            assign.extend(
                members
                    .iter()
                    .flat_map(|v| v.parts.iter().map(move |&p| (p, id))),
            );
        }
        assign
    };
    for (p, id) in assign {
        if let Some(r) = rows.get_mut(p) {
            r.unit = Some(id);
        }
    }
}

fn continues_visual(rows: &[Row], visual: &[Visual], tail: &[usize], b: usize) -> bool {
    let at = |i: Option<&usize>| i.and_then(|&i| visual.get(i));
    let (Some(a), Some(start), Some(b)) = (at(tail.last()), at(tail.first()), visual.get(b)) else {
        return false;
    };
    let (Some(fa), Some(fb)) = (rows.get(a.first), rows.get(b.first)) else {
        return false;
    };
    if a.cell || b.cell || b.starts_item || !same_plane(fa, fb) {
        return false;
    }
    let em = a.em.max(b.em);
    let gap = b.down - a.down;
    if em == 0.0 || em.is_nan() || gap < 0.84 * em || gap > 1.54 * em || a.em.min(b.em) < 0.75 * em
    {
        return false;
    }
    (a.left - b.left).abs().max((start.left - b.left).abs()) <= em * 0.5
}

fn continues(rows: &[Row], tail: &[usize], b: usize) -> bool {
    let at = |i: Option<&usize>| i.and_then(|&i| rows.get(i));
    let (Some(a), Some(start), Some(b)) = (at(tail.last()), at(tail.first()), rows.get(b)) else {
        return false;
    };
    let (Some(m), Some(n)) = (a.run.metrics.as_ref(), b.run.metrics.as_ref()) else {
        return false;
    };
    if !a.run.editable || !b.run.editable || !same_plane(a, b) {
        return false;
    }
    if a.cell || b.cell || b.starts_item || a.fragment || b.fragment || a.unit != b.unit {
        return false;
    }
    let gap = (b.down - a.down) / a.em;
    if !(0.84..=1.65).contains(&gap) || (a.em - b.em).abs() > a.em * 0.06 {
        return false;
    }
    if m.surface.first() != n.surface.first()
        || style(a) != style(b)
        || starts_with_marker(&b.run.text)
    {
        return false;
    }
    if (a.left - b.left).abs().max((start.left - b.left).abs()) > a.em * 0.5 {
        return false;
    }
    m.original_width >= a.em * 2.0 && n.original_width >= b.em * 2.0
}

/// Face and colour, the style two lines of one paragraph share.
fn style<'a>(r: &Row<'a>) -> Option<(Face, Option<&'a str>)> {
    r.run.style.as_ref().map(|s| (s.face, s.fill.as_deref()))
}

/// Joins each item to the one open paragraph whose last line it continues. A bounded spatial
/// index (8-point buckets along the baseline) keeps dense pages from comparing every pair. An
/// item that two open paragraphs would accept joins neither; it is returned as contested.
fn columns(
    len: usize,
    at: impl Fn(usize) -> (f64, f64),
    joins: impl Fn(&[usize], usize) -> bool,
) -> (Vec<Vec<usize>>, Vec<usize>) {
    let mut tails: HashMap<i64, usize> = HashMap::new();
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut contested = Vec::new();
    for item in 0..len {
        let (left, em) = at(item);
        let pitch = (em * 0.5).max(1.0);
        let bucket = (left / 8.0).floor() as i64;
        let radius = 8.min((pitch / 8.0).ceil() as i64);
        let mut found: Option<(usize, i64)> = None;
        // Step a small offset, not the PDF coordinate: at very large coordinates adding one to a
        // floating-point bucket may not advance it.
        for offset in -radius..=radius {
            let key = bucket.saturating_add(offset);
            let Some(&g) = tails.get(&key) else { continue };
            if !groups.get(g).is_some_and(|group| joins(group, item)) {
                continue;
            }
            if found.is_some() {
                found = None;
                contested.push(item);
                break;
            }
            found = Some((g, key));
        }
        let joined = found.and_then(|(g, key)| {
            let group = groups.get_mut(g)?;
            group.push(item);
            tails.remove(&key);
            Some(g)
        });
        let g = joined.unwrap_or_else(|| {
            groups.push(vec![item]);
            groups.len() - 1
        });
        tails.insert(bucket, g);
    }
    (groups, contested)
}
