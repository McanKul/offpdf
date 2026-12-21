//! Editability report (#166): what the source editor can and cannot change in a representative,
//! synthetic corpus, measured through the real open / inspect / preview / Save service.
//!
//! Per document it records the lines and images found, how many can be changed, every refusal
//! code, and the outcome of one text edit and one image move (preview, Save, and an independent
//! check of the saved file). `fixtures/editability/baseline.json` holds the expected outcomes.
//!
//! ```text
//! # CI (part of `cargo test --lib`): each corpus group must match the baseline exactly
//! cargo test --manifest-path src-tauri/Cargo.toml --lib editability
//!
//! # The report: report.json + summary.md, with timings and peak memory per document
//! npm run report:editability
//!
//! # After an intended change: rewrite the baseline, then review its diff
//! OFFPDF_EDITABILITY_BASELINE=update npm run report:editability
//! ```
//!
//! `fixtures/editability/README.md` documents the corpus and the report fields.

#[cfg(test)]
// the module is test-only (declared under #[cfg(all(test, unix))]); this line ends the API scan
mod compare;
mod corpus;
mod measure;
mod summary;

use crate::pdf_engine::text_edit::bench::peak_rss_mib;
use crate::pdf_engine::text_edit::testkit::{child_mode, CHILD_ENV};
use crate::pdf_engine::text_edit::tests_e2e::E2e;
use corpus::CorpusDoc;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;

const SCHEMA: u32 = 2;
const BASELINE: &str = "fixtures/editability/baseline.json";
const REPORT_TEST: &str = "pdf_engine::text_edit::editability::report";
const CHILD_PREFIX: &str = "editability:";
const ROW_MARK: &str = "EDITABILITY|";
const UPDATE_HINT: &str =
    "If the change is intended, rewrite the baseline and review its diff:\n  \
     OFFPDF_EDITABILITY_BASELINE=update npm run report:editability";

/// The outcome of one step.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Step {
    Ok,
    /// Refused with a documented reason or error code.
    Refused {
        code: String,
    },
    /// Not attempted, and why.
    NotRun {
        why: String,
    },
}

impl Step {
    pub(crate) fn refused(code: &str) -> Step {
        Step::Refused { code: code.into() }
    }

    pub(crate) fn not_run(why: &str) -> Step {
        Step::NotRun { why: why.into() }
    }
}

/// Lines or image occurrences: how many, how many can be changed (images: moved), and why the
/// others cannot. `total` = `changeable` + all `refused` counts.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Tally {
    pub total: u32,
    pub changeable: u32,
    /// How many of the refused lines can still move (always 0 for images).
    pub move_only: u32,
    pub refused: BTreeMap<String, u32>,
}

impl Tally {
    pub(crate) fn refuse(&mut self, code: Option<String>) {
        *self
            .refused
            .entry(code.unwrap_or_else(|| "NO_REASON".into()))
            .or_default() += 1;
    }
}

/// One attempted change: what it targeted and how far it got.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Operation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub preview: Step,
    pub save: Step,
    /// Independent check of the saved file: Poppler text for a text edit, `qpdf --check` for an
    /// image move.
    pub check: Step,
}

impl Operation {
    pub(crate) fn not_run(why: &str) -> Operation {
        Operation {
            target: None,
            preview: Step::not_run(why),
            save: Step::not_run(why),
            check: Step::not_run(why),
        }
    }

    pub(crate) fn targeting(target: String) -> Operation {
        Operation {
            target: Some(target),
            ..Operation::not_run("not reached")
        }
    }

    pub(crate) fn skip_save(mut self, why: &str) -> Operation {
        self.save = Step::not_run(why);
        self.check = Step::not_run(why);
        self
    }
}

/// Paragraph candidates (#169) on the inspected pages.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ParagraphTally {
    /// One per group of visible lines, single lines included.
    pub candidates: u32,
    /// Candidates of two or more lines.
    pub multi_line: u32,
    /// Multi-line candidates offered as one editable object (`edit`, high confidence).
    pub editable_multi_line: u32,
    /// Visual units: a list item with its marker, a line set in several fonts.
    pub units: u32,
    /// Low-confidence candidates by reason.
    pub low: BTreeMap<String, u32>,
}

/// The deterministic part of one document's measurement: what the baseline pins.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DocReport {
    pub id: String,
    pub origin: String,
    pub traits: Vec<String>,
    pub open: Step,
    pub pages: u32,
    pub page_refusals: BTreeMap<String, u32>,
    pub text_lines: Tally,
    pub paragraphs: ParagraphTally,
    pub images: Tally,
    pub text_edit: Operation,
    pub image_move: Operation,
}

impl DocReport {
    pub(crate) fn unopened(doc: &CorpusDoc) -> DocReport {
        DocReport {
            id: doc.id.clone(),
            origin: doc.origin.clone(),
            traits: doc.traits.clone(),
            open: Step::not_run("not reached"),
            pages: 0,
            page_refusals: BTreeMap::new(),
            text_lines: Tally::default(),
            paragraphs: ParagraphTally::default(),
            images: Tally::default(),
            text_edit: Operation::not_run("the file did not open"),
            image_move: Operation::not_run("the file did not open"),
        }
    }
}

/// Machine-dependent measurements of one document, in milliseconds and MiB.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Timing {
    pub id: String,
    pub open_ms: f64,
    /// The full `qpdf --check` that open starts in the background (the first preview waits
    /// for it).
    pub check_ms: f64,
    /// All pages.
    pub inspect_ms: f64,
    /// Paragraph detection on every inspected page, timed again on its own (inspect includes it).
    pub group_ms: f64,
    /// The text-edit and image-move previews together.
    pub preview_ms: f64,
    /// Both saves together.
    pub save_ms: f64,
    /// Peak RSS of the measuring child process; `None` when measured in process.
    #[serde(
        rename = "peakRssMiB",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub peak_rss_mib: Option<f64>,
}

impl Timing {
    pub(crate) fn new(id: &str) -> Timing {
        Timing {
            id: id.into(),
            open_ms: 0.0,
            check_ms: 0.0,
            inspect_ms: 0.0,
            group_ms: 0.0,
            preview_ms: 0.0,
            save_ms: 0.0,
            peak_rss_mib: None,
        }
    }

    fn rounded(mut self) -> Timing {
        let r = |v: f64| (v * 10.0).round() / 10.0;
        self.open_ms = r(self.open_ms);
        self.check_ms = r(self.check_ms);
        self.inspect_ms = r(self.inspect_ms);
        self.group_ms = r(self.group_ms);
        self.preview_ms = r(self.preview_ms);
        self.save_ms = r(self.save_ms);
        self.peak_rss_mib = self.peak_rss_mib.map(r);
        self
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Environment {
    pub offpdf: String,
    pub build: String,
    pub os: String,
    pub arch: String,
    pub cpu: String,
    pub cores: usize,
    pub qpdf: String,
    pub poppler: String,
}

/// `report.json`, and the same shape for the committed baseline.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Report {
    pub schema: u32,
    pub environment: Environment,
    pub documents: Vec<DocReport>,
    pub timings: Vec<Timing>,
}

fn baseline_path() -> PathBuf {
    corpus::repo_root().join(BASELINE)
}

/// The canonical text of a report: pretty JSON, struct field order, sorted maps, final newline.
fn render(report: &Report) -> String {
    let mut text = serde_json::to_string_pretty(report).expect("serialize report");
    text.push('\n');
    text
}

pub(crate) fn load_baseline() -> Report {
    let text = std::fs::read_to_string(baseline_path())
        .unwrap_or_else(|e| panic!("read {BASELINE}: {e}\n{UPDATE_HINT}"));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("parse {BASELINE}: {e}"))
}

/// CI: measures one corpus group in process and fails on any difference from the baseline.
fn check_group(group: &str) {
    let Some(t) = E2e::new(&format!("editability_{group}")) else {
        return;
    };
    let current: Vec<DocReport> = corpus::group(group)
        .iter()
        .map(|doc| measure::measure(&t, doc).0)
        .collect();
    let prefix = format!("{group}/");
    let expected: Vec<DocReport> = load_baseline()
        .documents
        .into_iter()
        .filter(|d| d.id.starts_with(&prefix))
        .collect();
    let changes = compare::documents(&expected, &current);
    assert!(
        changes.is_empty(),
        "editability of the {group} corpus differs from {BASELINE}:\n{}\n\n{UPDATE_HINT}",
        changes.join("\n")
    );
}

#[test]
fn source_edit_corpus_matches_the_baseline() {
    check_group("source-edit");
}

#[test]
fn paragraph_layout_corpus_matches_the_baseline() {
    check_group("paragraph-layout");
}

#[test]
fn producer_corpus_matches_the_baseline() {
    check_group("producer");
}

#[test]
fn derived_corpus_matches_the_baseline() {
    check_group("derived");
}

/// Needs no PDF engine: a fixture added to a manifest without a baseline entry fails here too.
#[test]
fn baseline_lists_the_corpus_in_order() {
    let corpus: Vec<String> = corpus::all().into_iter().map(|d| d.id).collect();
    let baseline: Vec<String> = load_baseline()
        .documents
        .into_iter()
        .map(|d| d.id)
        .collect();
    assert_eq!(baseline, corpus, "{UPDATE_HINT}");
}

/// The committed file is in canonical form, so a regenerated baseline differs only in what was
/// measured (outcomes, and the machine-dependent environment and timings).
#[test]
fn baseline_is_canonical() {
    let text = std::fs::read_to_string(baseline_path()).expect("read baseline");
    let baseline = load_baseline();
    assert_eq!(baseline.schema, SCHEMA);
    assert!(
        render(&baseline) == text,
        "{BASELINE} is not in canonical form\n{UPDATE_HINT}"
    );
}

/// Child mode of `report`: measures one document and prints it as one JSON row.
fn report_child(id: &str) {
    let t = E2e::new("editability_report").expect("qpdf and Poppler are required");
    let doc = corpus::all()
        .into_iter()
        .find(|d| d.id == id)
        .unwrap_or_else(|| panic!("no corpus document {id}"));
    let (report, mut timing) = measure::measure(&t, &doc);
    timing.peak_rss_mib = Some(peak_rss_mib());
    let row = serde_json::to_string(&(report, timing)).expect("serialize row");
    println!("{ROW_MARK}{row}");
}

/// Measures `doc` in a child process of this test binary, so its peak RSS is its own. A child
/// that fails is recorded as `CHILD_FAILED` (and printed) instead of ending the whole report.
fn measure_in_child(doc: &CorpusDoc) -> (DocReport, Timing) {
    let exe = std::env::current_exe().expect("test binary path");
    let out = Command::new(exe)
        .args([
            "--exact",
            REPORT_TEST,
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(CHILD_ENV, format!("{CHILD_PREFIX}{}", doc.id))
        .output()
        .expect("spawn the measuring child");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let row = stdout
        .lines()
        .find_map(|l| l.split_once(ROW_MARK).map(|(_, row)| row.to_string()));
    if let (true, Some(row)) = (out.status.success(), row) {
        let (d, t): (DocReport, Timing) = serde_json::from_str(&row).expect("parse report row");
        return (d, t.rounded());
    }
    eprintln!(
        "{}: the measuring child failed:\n{stdout}\n{}",
        doc.id,
        String::from_utf8_lossy(&out.stderr)
    );
    let mut failed = DocReport::unopened(doc);
    failed.open = Step::refused("CHILD_FAILED");
    (failed, Timing::new(&doc.id))
}

fn report_dir() -> PathBuf {
    std::env::var_os("OFFPDF_EDITABILITY_REPORT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/editability-report")
        })
}

/// The committed baseline, or why it cannot be used.
fn try_baseline() -> Result<Report, String> {
    let text =
        std::fs::read_to_string(baseline_path()).map_err(|e| format!("cannot read it: {e}"))?;
    let report: Report =
        serde_json::from_str(&text).map_err(|e| format!("cannot parse it: {e}"))?;
    if report.schema != SCHEMA {
        return Err(format!("schema {} instead of {SCHEMA}", report.schema));
    }
    Ok(report)
}

/// The documented command (`npm run report:editability`): one child process per document,
/// then `report.json` and `summary.md`, compared with the baseline. Like CI it fails when an
/// outcome changed, after writing the report, unless it was asked to rewrite the baseline.
#[test]
#[ignore]
fn report() {
    if let Some(mode) = child_mode() {
        if let Some(id) = mode.strip_prefix(CHILD_PREFIX) {
            report_child(id);
        }
        return;
    }
    let engines = E2e::new("editability_report_env")
        .expect("qpdf and Poppler are required")
        .engines
        .clone();
    let (documents, timings) = corpus::all().iter().map(measure_in_child).unzip();
    let report = Report {
        schema: SCHEMA,
        environment: summary::environment(&engines),
        documents,
        timings,
    };
    let baseline = try_baseline();
    let changes = match &baseline {
        Ok(base) => compare::documents(&base.documents, &report.documents),
        Err(_) => Vec::new(),
    };
    let markdown = summary::markdown(&report, baseline.as_ref(), &changes);
    let dir = report_dir();
    std::fs::create_dir_all(&dir).expect("create the report folder");
    std::fs::write(dir.join("report.json"), render(&report)).expect("write report.json");
    std::fs::write(dir.join("summary.md"), &markdown).expect("write summary.md");
    println!("\n{markdown}");
    println!("Wrote report.json and summary.md to {}", dir.display());
    if std::env::var("OFFPDF_EDITABILITY_BASELINE").as_deref() == Ok("update") {
        std::fs::write(baseline_path(), render(&report)).expect("write the baseline");
        println!("Rewrote {BASELINE}; review its diff before committing.");
        return;
    }
    if let Err(why) = &baseline {
        panic!("no usable baseline in {BASELINE} ({why})\n{UPDATE_HINT}");
    }
    assert!(
        changes.is_empty(),
        "editability differs from {BASELINE}:\n{}\n\n{UPDATE_HINT}",
        changes.join("\n")
    );
}
