//! Paragraph candidates of a page (#169): existing source lines that read as one paragraph, with
//! page-space bounds, a confidence and what the canvas may offer for them. Detection is read-only
//! and deterministic. It reads only the page DTO (runs and layers) and the page's `/Rotate`, and
//! never creates a document mutation; every edit still goes through the per-line source path.
//!
//! The rules are the canvas's `sourceBlocks.ts` grouping, ported unchanged so the canvas can
//! consume this DTO instead of its own heuristic (#170): baseline bands, list markers, table
//! cells, visual lines and hanging indents, then lines that continue one another in the same
//! font, size, colour, alignment and leading. A line that two open paragraphs would accept joins
//! neither. One threshold differs: pieces of one visual line may be 0.75 em apart, not 0.6 em
//! (`group::PIECE_GAP_EM`). On top of those rules:
//!
//! - lines from different content streams (the page's `/Contents`, each Form XObject chain) are
//!   never grouped; only editable lines join a paragraph, and those come from `/Contents` alone;
//! - a candidate of several lines that does not run left to right on the displayed page, or that
//!   holds a contested line, has low confidence and is never offered as one editable object;
//!   its lines keep their own capability;
//! - a page with more than `PARAGRAPH_LINES_MAX` lines is not grouped at all.
//!
//! Spaces are Unicode `White_Space` (JavaScript also counts U+FEFF and not U+0085), and a NaN
//! coordinate sorts after every number instead of breaking the order.

mod group;
mod rows;

use super::dto::{RectDto, SourceLayerDto, TextRunDto};
use super::geometry::display_rotation;
use super::limits::PARAGRAPH_LINES_MAX;
use super::reasons::ParagraphReason;
use rows::{Row, SAME_DIRECTION};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ParagraphConfidence {
    /// Every line follows the grouping rules with no competing paragraph.
    High,
    /// The grouping is a proposal only; `reason` says why.
    Low,
}

/// What the canvas may offer for the candidate as one object.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ParagraphCapability {
    /// Rewrite and move every line together.
    Edit,
    /// Move the original lines only.
    Move,
    /// Select and read only.
    Inspect,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParagraphDto {
    /// The first line's run id, so it stays as stable as the source line.
    pub id: String,
    /// Run ids, top to bottom.
    pub lines: Vec<String>,
    /// Union of the lines' ink boxes, in unrotated user space (the frame of `TextRunDto::rect`).
    pub bounds: RectDto,
    /// Candidates of one visual unit (a list item with its marker, a line set in several fonts)
    /// move together but reflow separately: the id of the unit's first run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    pub confidence: ParagraphConfidence,
    pub capability: ParagraphCapability,
    /// The first that applies: `PAGE_REFUSED`, `LINE_REFUSED`, then why confidence is low.
    pub reason: Option<ParagraphReason>,
}

/// The page's candidates in reading order. Every visible line is in exactly one candidate;
/// hidden layers, invisible text and blank lines are in none.
pub fn detect(
    runs: &[TextRunDto],
    layers: &[SourceLayerDto],
    rotate: i64,
    page_refused: bool,
) -> Vec<ParagraphDto> {
    let mut rows = rows::rows(runs, layers);
    if rows.len() > PARAGRAPH_LINES_MAX {
        rows.sort_by_key(|r| r.run.order);
        let low = Some(ParagraphReason::TooManyLines);
        return rows
            .iter()
            .map(|r| candidate(&[r], 1, low, page_refused))
            .collect();
    }
    let groups = group::paragraphs(&mut rows);
    let mut unit_lines: HashMap<usize, usize> = HashMap::new();
    for unit in rows.iter().filter_map(|r| r.unit) {
        *unit_lines.entry(unit).or_default() += 1;
    }
    let contested_units: HashSet<usize> = rows
        .iter()
        .filter(|r| r.ambiguous)
        .filter_map(|r| r.unit)
        .collect();
    let rightward = rightward(rotate);
    groups
        .iter()
        .filter_map(|g| {
            let lines: Vec<&Row> = g.iter().filter_map(|&i| rows.get(i)).collect();
            let first = *lines.first()?;
            let size = first
                .unit
                .and_then(|u| unit_lines.get(&u).copied())
                .unwrap_or(lines.len());
            let dir = &first.run.dir;
            let low = if size > 1 && dir.x * rightward.0 + dir.y * rightward.1 < SAME_DIRECTION {
                Some(ParagraphReason::NotHorizontal)
            } else if lines.iter().any(|r| r.ambiguous)
                || first.unit.is_some_and(|u| contested_units.contains(&u))
            {
                Some(ParagraphReason::AmbiguousContinuation)
            } else {
                None
            };
            Some(ParagraphDto {
                unit: first
                    .unit
                    .and_then(|u| rows.get(u))
                    .map(|r| r.run.id.clone()),
                ..candidate(&lines, size, low, page_refused)
            })
        })
        .collect()
}

/// The unrotated user-space direction that points right on the displayed page.
fn rightward(rotate: i64) -> (f64, f64) {
    let r = display_rotation(rotate);
    // Row-vector convention: display x = r[0]·x + r[2]·y, so (r[0], r[2]) maps onto +x.
    (r[0], r[2])
}

/// `size` counts the lines that are selected together: the whole unit, or the candidate.
fn candidate(
    lines: &[&Row],
    size: usize,
    low: Option<ParagraphReason>,
    page_refused: bool,
) -> ParagraphDto {
    let editable = lines.iter().all(|r| r.run.editable);
    let movable = lines.iter().all(|r| r.run.editable || r.run.move_only);
    let capability = if page_refused || (low.is_some() && size > 1) {
        ParagraphCapability::Inspect
    } else if editable {
        ParagraphCapability::Edit
    } else if movable {
        ParagraphCapability::Move
    } else {
        ParagraphCapability::Inspect
    };
    let reason = if page_refused {
        Some(ParagraphReason::PageRefused)
    } else if !editable {
        Some(ParagraphReason::LineRefused)
    } else {
        low
    };
    ParagraphDto {
        id: lines.first().map(|r| r.run.id.clone()).unwrap_or_default(),
        lines: lines.iter().map(|r| r.run.id.clone()).collect(),
        bounds: bounds(lines),
        unit: None,
        confidence: if low.is_some() {
            ParagraphConfidence::Low
        } else {
            ParagraphConfidence::High
        },
        capability,
        reason,
    }
}

fn bounds(lines: &[&Row]) -> RectDto {
    let (mut x0, mut y0) = (f64::INFINITY, f64::INFINITY);
    let (mut x1, mut y1) = (f64::NEG_INFINITY, f64::NEG_INFINITY);
    for r in lines.iter().map(|l| &l.run.rect) {
        x0 = x0.min(r.x);
        y0 = y0.min(r.y);
        x1 = x1.max(r.x + r.w);
        y1 = y1.max(r.y + r.h);
    }
    RectDto {
        x: x0,
        y: y0,
        w: x1 - x0,
        h: y1 - y0,
    }
}

#[cfg(test)]
mod tests;
#[cfg(all(test, unix))]
mod tests_layout;
