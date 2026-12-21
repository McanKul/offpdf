//! The lines detection works on, list markers, and the baseline bands that mark list items and
//! table cells. Everything is measured in each line's own baseline frame (`left` along `dir`,
//! `down` across it), never in stream order or screen pixels.

use super::super::dto::{SourceLayerDto, TextRunDto};
use super::super::reasons::TextReason;
use regex::Regex;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::LazyLock;

/// Two directions closer than this (cosine) are the same baseline direction.
pub(super) const SAME_DIRECTION: f64 = 0.99999;

#[derive(Debug, Clone)]
pub(super) struct Row<'a> {
    pub run: &'a TextRunDto,
    /// Index of the PDF optional-content layer that lists the run.
    pub layer: Option<usize>,
    /// The content stream that draws the line: empty for the page's `/Contents`, the Form
    /// XObject chain for a form line.
    pub stream: &'a str,
    pub left: f64,
    pub down: f64,
    pub em: f64,
    pub starts_item: bool,
    pub cell: bool,
    /// Part of a visual line set in several pieces: never wrapped into another line.
    pub fragment: bool,
    /// Row index of the first part of the visual unit this line moves with.
    pub unit: Option<usize>,
    /// The line could continue more than one paragraph, so it was left on its own.
    pub ambiguous: bool,
}

/// Lines that can be seen: hidden layers, invisible text and blank lines are not grouped.
pub(super) fn rows<'a>(runs: &'a [TextRunDto], layers: &[SourceLayerDto]) -> Vec<Row<'a>> {
    let mut layer_of = HashMap::new();
    for (i, layer) in layers.iter().enumerate() {
        for id in &layer.members {
            layer_of.insert(id.as_str(), i);
        }
    }
    runs.iter()
        .filter(|r| {
            !matches!(
                r.reason,
                Some(TextReason::OptionalContent | TextReason::InvisibleText)
            ) && !r.text.trim().is_empty()
        })
        .map(|run| Row {
            run,
            layer: layer_of.get(run.id.as_str()).copied(),
            stream: stream_of(&run.id),
            left: run.origin.x * run.dir.x + run.origin.y * run.dir.y,
            down: run.origin.x * run.dir.y - run.origin.y * run.dir.x,
            em: run
                .metrics
                .as_ref()
                .map_or(run.ascent + run.descent, |m| m.effective_size),
            starts_item: false,
            cell: false,
            fragment: false,
            unit: None,
            ambiguous: false,
        })
        .collect()
}

/// `t1:{fp}:{page}:{spans}` for the page's own content, `t1:{fp}:{page}:x{obj}.{gen}>…:{spans}`
/// for a line drawn through a Form XObject (`SourceFormLine::id`).
fn stream_of(id: &str) -> &str {
    id.rsplit_once(':')
        .and_then(|(head, _)| head.rsplit_once(':'))
        .map(|(_, chain)| chain)
        .filter(|chain| chain.starts_with('x'))
        .unwrap_or("")
}

/// JavaScript's comparator order for finite numbers (`-0 == 0`), so ties stay in input order.
/// NaN sorts after every number: the order stays total, which `sort_by` requires.
pub(super) fn cmp(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b)
        .unwrap_or_else(|| a.is_nan().cmp(&b.is_nan()))
}

pub(super) fn same_direction(a: &TextRunDto, b: &TextRunDto) -> bool {
    a.dir.x * b.dir.x + a.dir.y * b.dir.y >= SAME_DIRECTION
}

/// A bullet, a dash, or a number, letter or roman numeral followed by `.` or `)`.
static MARKER: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^\s*(?:([•‣▪◦●○■□☐☑☒✓✔◆▶])|[–—\-]|\(?(?:\p{Nd}{1,3}|\p{L}|[ivxlcdm]{2,6})[.)])",
    )
    .ok()
});

/// A short figure: digits with separators, signs, currency and percent.
static AMOUNT: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^[\s+−(\p{Sc}\-]*\p{Nd}[\p{Nd}.,'’:/\s%\p{Sc})\-]*$").ok());

/// Byte length of the list marker `text` starts with (leading spaces included). Anything but a
/// bullet must be followed by a space or end the text.
pub(super) fn marker_len(text: &str) -> Option<usize> {
    let caps = MARKER.as_ref()?.captures(text)?;
    let end = caps.get(0)?.end();
    let bullet = caps.get(1).is_some();
    let spaced = text
        .get(end..)?
        .chars()
        .next()
        .is_none_or(char::is_whitespace);
    (bullet || spaced).then_some(end)
}

pub(super) fn starts_with_marker(text: &str) -> bool {
    marker_len(text).is_some()
}

fn amount(text: &str) -> bool {
    AMOUNT.as_ref().is_some_and(|re| re.is_match(text))
}

fn width(row: &Row) -> Option<f64> {
    row.run
        .metrics
        .as_ref()
        .map(|m| m.original_width)
        .filter(|w| *w != 0.0 && !w.is_nan())
}

/// Repeated, aligned, compact cells with real gutters. Two aligned columns alone are common in
/// prose, so two count as a ledger only with a figure in each.
fn table_pair(rows: &[Row], above: &[usize], below: &[usize]) -> bool {
    if above.len() < 2 || above.len() != below.len() {
        return false;
    }
    let pick = |ids: &[usize]| {
        ids.iter()
            .map(|&i| rows.get(i))
            .collect::<Option<Vec<&Row>>>()
    };
    let (Some(above), Some(below)) = (pick(above), pick(below)) else {
        return false;
    };
    let mut numeric = false;
    for (i, (a, b)) in above.iter().zip(&below).enumerate() {
        let (Some(w), Some(v)) = (width(a), width(b)) else {
            return false;
        };
        let em = a.em.max(b.em);
        if w.max(v) > 12.0 * em
            || b.down - a.down > 1.8 * em
            || !same_direction(a.run, b.run)
            || (a.left - b.left).abs().min((a.left + w - b.left - v).abs()) > 0.5 * em
        {
            return false;
        }
        if let (Some(an), Some(bn)) = (above.get(i + 1), below.get(i + 1)) {
            if an.left - a.left - w < em || bn.left - b.left - v < em {
                return false;
            }
        }
        if above.len() == 2 && amount(&a.run.text) && amount(&b.run.text) {
            numeric = true;
        }
    }
    above.len() >= 3 || numeric
}

/// Baseline bands of rows sorted by `down`, each band sorted by `left`. Marks the body after a
/// separately painted list marker, and both bands of a table pair. Only neighbouring baselines
/// are compared: the stream can interleave columns, and markers often use another font.
pub(super) fn bands(rows: &mut [Row]) -> Vec<Vec<usize>> {
    let mut bands: Vec<Vec<usize>> = Vec::new();
    let mut start = 0;
    while let Some(first) = rows.get(start) {
        let (down, tolerance) = (first.down, (first.em * 0.18).max(1.0));
        let more = rows.get(start + 1..).map_or(0, |rest| {
            rest.iter()
                .take_while(|r| r.down - down <= tolerance)
                .count()
        });
        let end = start + 1 + more;
        let mut band: Vec<usize> = (start..end).collect();
        if band.len() > 1 {
            mark_band(rows, &mut band, bands.last().map_or(&[], Vec::as_slice));
        }
        bands.push(band);
        start = end;
    }
    bands
}

fn mark_band(rows: &mut [Row], band: &mut [usize], previous: &[usize]) {
    let left = |i: usize| rows.get(i).map_or(0.0, |r| r.left);
    let down = |i: &usize| rows.get(*i).map(|r| r.down);
    if band.last().and_then(down) != band.first().and_then(down) {
        band.sort_by(|&a, &b| cmp(left(a), left(b)));
    }
    let mut items = Vec::new();
    for pair in band.windows(2) {
        let &[m, b] = pair else { continue };
        let (Some(marker), Some(body)) = (rows.get(m), rows.get(b)) else {
            continue;
        };
        if body.left - marker.left > body.em * 4.0 {
            continue;
        }
        let text = marker.run.text.trim();
        if marker_len(text) == Some(text.len()) {
            items.push(b);
        }
    }
    for b in items {
        if let Some(r) = rows.get_mut(b) {
            r.starts_item = true;
        }
    }
    let item_after_marker = |ids: &[usize]| {
        ids.get(1)
            .and_then(|&i| rows.get(i))
            .is_some_and(|r| r.starts_item)
    };
    if !item_after_marker(band) && !item_after_marker(previous) && table_pair(rows, previous, band)
    {
        for &i in previous.iter().chain(band.iter()) {
            if let Some(r) = rows.get_mut(i) {
                r.cell = true;
            }
        }
    }
}
