//! The labelled paragraph fixtures (#167, `fixtures/paragraph-layout/manifest.json`) through the
//! real open and inspect path. Each run is matched to the labelled line that contains its baseline
//! start in the manifest's frame (display-rotated points, origin top left).

use super::{ParagraphCapability, ParagraphConfidence, ParagraphDto};
use crate::pdf_engine::text_edit::dto::{PageTextDto, TextRunDto};
use crate::pdf_engine::text_edit::reasons::TextReason;
use crate::pdf_engine::text_edit::tests_e2e::E2e;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

/// The manifest's boxes enclose whole line regions; this absorbs their rounding.
const BOX_TOLERANCE: f64 = 0.5;

struct Label {
    group: String,
    bbox: [f64; 4],
}

fn display(run: &TextRunDto, rotation: i64, size: [f64; 2]) -> (f64, f64) {
    let (x, y) = (run.origin.x, run.origin.y);
    match rotation {
        0 => (x, size[1] - y),
        90 => (y, x),
        other => panic!("no fixture uses /Rotate {other}"),
    }
}

fn label_of<'a>(labels: &'a [Label], run: &TextRunDto, rotation: i64, size: [f64; 2]) -> &'a str {
    let (x, y) = display(run, rotation, size);
    let inside: Vec<&Label> = labels
        .iter()
        .filter(|l| {
            let [x0, y0, x1, y1] = l.bbox;
            x >= x0 - BOX_TOLERANCE
                && x <= x1 + BOX_TOLERANCE
                && y >= y0 - BOX_TOLERANCE
                && y <= y1 + BOX_TOLERANCE
        })
        .collect();
    assert_eq!(
        inside.len(),
        1,
        "{:?} at ({x}, {y}) is in {} labelled lines",
        run.text,
        inside.len()
    );
    &inside[0].group
}

/// Candidates selected together (a unit, or a lone candidate), in reading order.
fn selections(paragraphs: &[ParagraphDto]) -> Vec<Vec<&ParagraphDto>> {
    let mut keys: Vec<&str> = Vec::new();
    let mut by: BTreeMap<&str, Vec<&ParagraphDto>> = BTreeMap::new();
    for p in paragraphs {
        let key = p.unit.as_deref().unwrap_or(&p.id);
        if !by.contains_key(key) {
            keys.push(key);
        }
        by.entry(key).or_default().push(p);
    }
    keys.iter()
        .map(|k| by.remove(k).unwrap_or_default())
        .collect()
}

fn visible(page: &PageTextDto) -> BTreeSet<&str> {
    page.runs
        .iter()
        .filter(|r| {
            !matches!(
                r.reason,
                Some(TextReason::OptionalContent | TextReason::InvisibleText)
            ) && !r.text.trim().is_empty()
        })
        .map(|r| r.id.as_str())
        .collect()
}

#[test]
fn labelled_fixtures_produce_the_expected_groups() {
    let Some(t) = E2e::new("paragraphs_labelled_fixtures") else {
        return;
    };
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures/paragraph-layout");
    let manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("manifest.json")).unwrap()).unwrap();
    let fixtures = manifest["fixtures"].as_array().unwrap();
    assert_eq!(fixtures.len(), 4);
    for fixture in fixtures {
        let file = fixture["file"].as_str().unwrap();
        let rotation = fixture["rotation"].as_i64().unwrap();
        let size = [
            fixture["display_size"][0].as_f64().unwrap(),
            fixture["display_size"][1].as_f64().unwrap(),
        ];
        let ambiguous = fixture["ambiguous"].as_bool().unwrap();
        let labels: Vec<Label> = fixture["lines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|l| Label {
                group: l["group"].as_str().unwrap().to_string(),
                bbox: [0, 1, 2, 3].map(|i| l["bbox"][i].as_f64().unwrap()),
            })
            .collect();
        let (_, page) = t.page(&dir.join(file), fixture["page"].as_u64().unwrap() as u32);
        let runs: BTreeMap<&str, &TextRunDto> =
            page.runs.iter().map(|r| (r.id.as_str(), r)).collect();
        let found: Vec<(Vec<&str>, Option<&str>)> = page
            .paragraphs
            .iter()
            .map(|p| {
                (
                    p.lines
                        .iter()
                        .map(|id| runs[id.as_str()].text.as_str())
                        .collect(),
                    p.unit.as_deref(),
                )
            })
            .collect();

        // A partition of the visible lines.
        let grouped: Vec<&str> = page
            .paragraphs
            .iter()
            .flat_map(|p| p.lines.iter().map(String::as_str))
            .collect();
        assert_eq!(
            grouped.iter().copied().collect::<BTreeSet<_>>(),
            visible(&page),
            "{file}"
        );
        assert_eq!(
            grouped.len(),
            visible(&page).len(),
            "{file}: a line is in two candidates"
        );

        // Every selection is one labelled group, and every group one selection.
        let mut order = Vec::new();
        for selection in selections(&page.paragraphs) {
            let groups: BTreeSet<&str> = selection
                .iter()
                .flat_map(|p| p.lines.iter())
                .map(|id| label_of(&labels, runs[id.as_str()], rotation, size))
                .collect();
            assert_eq!(
                groups.len(),
                1,
                "{file}: one selection spans {groups:?}: {found:?}"
            );
            order.extend(groups);
        }
        let expected: BTreeSet<&str> = labels.iter().map(|l| l.group.as_str()).collect();
        assert_eq!(
            order.iter().copied().collect::<BTreeSet<_>>(),
            expected,
            "{file}"
        );
        assert_eq!(
            order.len(),
            expected.len(),
            "{file}: a labelled group is split: {order:?}: {found:?}"
        );

        if ambiguous {
            // Never automatically one editable object; each line keeps its own capability.
            for p in page
                .paragraphs
                .iter()
                .filter(|p| p.lines.len() > 1 || p.unit.is_some())
            {
                assert_eq!(p.confidence, ParagraphConfidence::Low, "{file}: {p:?}");
                assert_ne!(p.capability, ParagraphCapability::Edit, "{file}: {p:?}");
                assert!(p.reason.is_some(), "{file}: {p:?}");
            }
        } else {
            let reading: Vec<&str> = fixture["reading_order"]
                .as_array()
                .unwrap()
                .iter()
                .map(|g| g.as_str().unwrap())
                .collect();
            assert_eq!(order, reading, "{file}: reading order");
            for p in &page.paragraphs {
                assert_eq!(
                    (p.confidence, p.capability, p.reason),
                    (ParagraphConfidence::High, ParagraphCapability::Edit, None),
                    "{file}: {p:?}"
                );
            }
        }
    }
}
