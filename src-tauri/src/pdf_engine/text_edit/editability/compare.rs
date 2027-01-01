//! Differences between a report and the recorded baseline. Editability outcomes must match
//! exactly (CI fails on any change); timings and memory are only reported, because they depend
//! on the machine.

#[cfg(test)]
// the module is test-only (declared under #[cfg(all(test, unix))]); this line ends the API scan
use super::{DocReport, Report, Timing};
use serde_json::Value;
use std::collections::BTreeMap;

/// A measurement counts as slower only when it is at least this many times the baseline …
const SLOWER_FACTOR: f64 = 1.5;
/// … and above it by at least the metric's floor (ms, or MiB for memory). The floors sit just
/// above the noise of this corpus: open and inspect take a few ms, previews and saves ~100 ms.
const FLOOR_OPEN_MS: f64 = 10.0;
const FLOOR_CHECK_MS: f64 = 25.0;
const FLOOR_INSPECT_MS: f64 = 10.0;
const FLOOR_GROUP_MS: f64 = 10.0;
const FLOOR_PREVIEW_MS: f64 = 50.0;
const FLOOR_SAVE_MS: f64 = 50.0;
const FLOOR_RSS_MIB: f64 = 5.0;

/// Leaf values of `v` by dotted path; arrays count as one value.
fn flatten(prefix: &str, v: &Value, out: &mut BTreeMap<String, String>) {
    match v {
        Value::Object(map) => {
            for (k, child) in map {
                let path = if prefix.is_empty() {
                    k.clone()
                } else {
                    format!("{prefix}.{k}")
                };
                flatten(&path, child, out);
            }
        }
        Value::String(s) => {
            out.insert(prefix.to_string(), s.clone());
        }
        other => {
            out.insert(prefix.to_string(), other.to_string());
        }
    }
}

fn leaves(doc: &DocReport) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let value = serde_json::to_value(doc).expect("serialize document report");
    flatten("", &value, &mut out);
    out
}

/// One line per changed field: `id: field old → new`.
fn changed_fields(expected: &DocReport, current: &DocReport) -> Vec<String> {
    let (before, after) = (leaves(expected), leaves(current));
    let mut keys: Vec<&String> = before.keys().chain(after.keys()).collect();
    keys.sort();
    keys.dedup();
    keys.into_iter()
        .filter(|k| before.get(*k) != after.get(*k))
        .map(|k| {
            let show = |v: Option<&String>| v.cloned().unwrap_or_else(|| "(none)".into());
            format!(
                "{}: {k} {} → {}",
                current.id,
                show(before.get(k)),
                show(after.get(k))
            )
        })
        .collect()
}

/// Every editability difference between the baseline documents and the current ones, in a
/// stable order: changed documents in current order, then documents that disappeared.
pub(crate) fn documents(expected: &[DocReport], current: &[DocReport]) -> Vec<String> {
    let mut lines = Vec::new();
    for doc in current {
        match expected.iter().find(|e| e.id == doc.id) {
            Some(e) if e == doc => {}
            Some(e) => lines.extend(changed_fields(e, doc)),
            None => lines.push(format!("{}: new document, not in the baseline", doc.id)),
        }
    }
    for e in expected {
        if !current.iter().any(|d| d.id == e.id) {
            lines.push(format!("{}: in the baseline but no longer measured", e.id));
        }
    }
    lines
}

fn slower_line(
    id: &str,
    what: &str,
    base: f64,
    now: f64,
    unit: &str,
    floor: f64,
) -> Option<String> {
    (base > 0.0 && now >= base * SLOWER_FACTOR && now - base >= floor).then(|| {
        format!(
            "{id}: {what} {base:.0} {unit} → {now:.0} {unit} ({:.1}×)",
            now / base
        )
    })
}

/// Timings and peak memory above the baseline by more than the thresholds.
pub(crate) fn slower(baseline: &[Timing], current: &[Timing]) -> Vec<String> {
    let mut lines = Vec::new();
    for now in current {
        let Some(base) = baseline.iter().find(|b| b.id == now.id) else {
            continue;
        };
        let pairs = [
            ("open", base.open_ms, now.open_ms, FLOOR_OPEN_MS),
            ("qpdf check", base.check_ms, now.check_ms, FLOOR_CHECK_MS),
            ("inspect", base.inspect_ms, now.inspect_ms, FLOOR_INSPECT_MS),
            ("paragraph grouping", base.group_ms, now.group_ms, FLOOR_GROUP_MS),
            ("preview", base.preview_ms, now.preview_ms, FLOOR_PREVIEW_MS),
            ("save", base.save_ms, now.save_ms, FLOOR_SAVE_MS),
        ];
        for (what, b, n, floor) in pairs {
            lines.extend(slower_line(&now.id, what, b, n, "ms", floor));
        }
        if let (Some(b), Some(n)) = (base.peak_rss_mib, now.peak_rss_mib) {
            lines.extend(slower_line(&now.id, "peak RSS", b, n, "MiB", FLOOR_RSS_MIB));
        }
    }
    lines
}

/// Timings mean something only against a baseline from the same kind of build on the same CPU.
pub(crate) enum TimingComparison {
    Compared(Vec<String>),
    NotComparable(String),
}

pub(crate) fn timings(baseline: &Report, current: &Report) -> TimingComparison {
    let (b, n) = (&baseline.environment, &current.environment);
    if b.build != n.build || b.arch != n.arch || b.cpu != n.cpu {
        return TimingComparison::NotComparable(format!(
            "the baseline was measured with a {} build on {} ({}), this run with a {} build on {} ({})",
            b.build, b.cpu, b.arch, n.build, n.cpu, n.arch
        ));
    }
    TimingComparison::Compared(slower(&baseline.timings, &current.timings))
}

#[cfg(test)]
mod tests {
    use super::super::{load_baseline, Step};
    use super::*;

    #[test]
    fn identical_reports_have_no_changes() {
        let baseline = load_baseline();
        assert!(documents(&baseline.documents, &baseline.documents).is_empty());
    }

    /// The deliberate regression: one editable line turns into a refusal and the save fails.
    /// The comparison must name the document and every field that moved.
    #[test]
    fn a_deliberate_regression_is_reported() {
        let baseline = load_baseline();
        let mut current = baseline.documents.clone();
        let doc = current
            .iter_mut()
            .find(|d| d.text_lines.changeable > 0 && d.text_edit.save == Step::Ok)
            .expect("the baseline has a document whose text edit saves");
        let id = doc.id.clone();
        doc.text_lines.changeable -= 1;
        doc.text_lines.refuse(Some("FONT_NOT_EMBEDDED".into()));
        doc.text_edit.save = Step::refused("VERIFY_FAILED");
        let changes = documents(&baseline.documents, &current);
        let has = |needle: &str| {
            changes
                .iter()
                .any(|l| l.starts_with(&id) && l.contains(needle))
        };
        assert!(has("textLines.changeable"), "{changes:#?}");
        assert!(has("textLines.refused.FONT_NOT_EMBEDDED"), "{changes:#?}");
        assert!(has("textEdit.save.status ok → refused"), "{changes:#?}");
        assert!(
            has("textEdit.save.code (none) → VERIFY_FAILED"),
            "{changes:#?}"
        );
    }

    #[test]
    fn new_and_missing_documents_are_reported() {
        let baseline = load_baseline();
        let mut current = baseline.documents.clone();
        let gone = current.remove(0);
        let mut extra = current[0].clone();
        extra.id = "derived/not-yet-recorded".into();
        current.push(extra);
        let changes = documents(&baseline.documents, &current);
        assert!(changes.contains(&format!(
            "{}: in the baseline but no longer measured",
            gone.id
        )));
        assert!(
            changes.contains(&"derived/not-yet-recorded: new document, not in the baseline".into())
        );
    }

    fn timing(id: &str, inspect_ms: f64, save_ms: f64, rss: Option<f64>) -> Timing {
        Timing {
            inspect_ms,
            save_ms,
            peak_rss_mib: rss,
            ..Timing::new(id)
        }
    }

    #[test]
    fn only_clearly_slower_timings_are_reported() {
        let base = [
            timing("a", 1.0, 200.0, Some(20.0)),
            timing("b", 1.0, 200.0, Some(20.0)),
        ];
        let now = [
            timing("a", 8.0, 290.0, Some(24.0)), // inspect +7 ms, save 1.45×, +4 MiB: noise
            timing("b", 60.0, 900.0, Some(31.0)), // all three clearly worse
        ];
        assert_eq!(
            slower(&base, &now),
            [
                "b: inspect 1 ms → 60 ms (60.0×)".to_string(),
                "b: save 200 ms → 900 ms (4.5×)".to_string(),
                "b: peak RSS 20 MiB → 31 MiB (1.6×)".to_string(),
            ]
        );
    }

    #[test]
    fn timings_from_another_build_or_cpu_are_not_compared() {
        let baseline = load_baseline();
        let mut current = baseline.clone();
        current.timings = current
            .timings
            .iter()
            .map(|t| Timing {
                save_ms: t.save_ms * 10.0 + 1000.0,
                ..t.clone()
            })
            .collect();
        assert!(
            matches!(timings(&baseline, &current), TimingComparison::Compared(l) if !l.is_empty())
        );
        current.environment.build = "other".into();
        assert!(matches!(
            timings(&baseline, &current),
            TimingComparison::NotComparable(_)
        ));
    }
}
