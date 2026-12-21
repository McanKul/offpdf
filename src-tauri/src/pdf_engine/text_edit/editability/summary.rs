//! The human summary (`summary.md`) of a report, and the environment it records. Nothing here
//! prints a file system path: documents are named by corpus id and repository-relative origin.

#[cfg(test)]
// the module is test-only (declared under #[cfg(all(test, unix))]); this line ends the API scan
use super::compare::{self, TimingComparison};
use super::{DocReport, Environment, Operation, Report, Step, Timing};
use crate::pdf_engine::text_edit::engines::Engines;
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::process::Command;

fn first_line(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes)
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("unknown")
        .to_string()
}

/// The first non-empty line a tool prints for `arg` (stdout, else stderr: Poppler's `-v`).
fn tool_version(exe: &std::path::Path, arg: &str) -> String {
    match Command::new(exe).arg(arg).output() {
        Ok(out) if !out.stdout.is_empty() => first_line(&out.stdout),
        Ok(out) => first_line(&out.stderr),
        Err(_) => "unknown".into(),
    }
}

fn command_line(cmd: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(cmd).args(args).output().ok()?;
    out.status.success().then(|| first_line(&out.stdout))
}

fn cpu_model() -> String {
    if cfg!(target_os = "macos") {
        return command_line("sysctl", &["-n", "machdep.cpu.brand_string"])
            .unwrap_or_else(|| "unknown".into());
    }
    std::fs::read_to_string("/proc/cpuinfo")
        .ok()
        .and_then(|info| {
            info.lines()
                .find_map(|l| l.strip_prefix("model name"))
                .map(|l| l.trim_start_matches([' ', '\t', ':']).trim().to_string())
        })
        .unwrap_or_else(|| "unknown".into())
}

fn os_version() -> String {
    if cfg!(target_os = "macos") {
        let v = command_line("sw_vers", &["-productVersion"]).unwrap_or_default();
        return format!("macOS {v}").trim().to_string();
    }
    std::fs::read_to_string("/etc/os-release")
        .ok()
        .and_then(|s| {
            s.lines()
                .find_map(|l| l.strip_prefix("PRETTY_NAME="))
                .map(|v| v.trim_matches('"').to_string())
        })
        .unwrap_or_else(|| std::env::consts::OS.to_string())
}

pub(crate) fn environment(engines: &Engines) -> Environment {
    Environment {
        offpdf: env!("CARGO_PKG_VERSION").into(),
        build: if cfg!(debug_assertions) {
            "debug"
        } else {
            "release"
        }
        .into(),
        os: os_version(),
        arch: std::env::consts::ARCH.into(),
        cpu: cpu_model(),
        cores: std::thread::available_parallelism().map_or(0, |n| n.get()),
        qpdf: tool_version(&engines.qpdf, "--version"),
        poppler: tool_version(&engines.pdftotext, "-v"),
    }
}

fn step_cell(step: &Step) -> String {
    match step {
        Step::Ok => "ok".into(),
        Step::Refused { code } => format!("`{code}`"),
        Step::NotRun { why } => format!("— ({why})"),
    }
}

/// "saved, checked" or where the operation stopped.
fn operation_cell(op: &Operation) -> String {
    if let Step::NotRun { why } = &op.preview {
        return format!("— ({why})");
    }
    if op.preview != Step::Ok {
        return format!("preview refused {}", step_cell(&op.preview));
    }
    if op.save != Step::Ok {
        return format!("save refused {}", step_cell(&op.save));
    }
    match &op.check {
        Step::Ok => "saved, checked".into(),
        other => format!("saved, check failed {}", step_cell(other)),
    }
}

fn reasons_cell(refused: &BTreeMap<String, u32>) -> String {
    if refused.is_empty() {
        return "—".into();
    }
    refused
        .iter()
        .map(|(code, n)| format!("`{code}` ×{n}"))
        .collect::<Vec<_>>()
        .join(", ")
}

fn ms_cell(v: f64) -> String {
    if v > 0.0 {
        format!("{v:.0}")
    } else {
        "—".into()
    }
}

fn saved_count(docs: &[DocReport], op: fn(&DocReport) -> &Operation) -> String {
    let tried: Vec<&Operation> = docs
        .iter()
        .map(op)
        .filter(|o| !matches!(o.preview, Step::NotRun { .. }))
        .collect();
    let ok = tried
        .iter()
        .filter(|o| o.save == Step::Ok && o.check == Step::Ok)
        .count();
    format!("{ok} of {} attempted", tried.len())
}

fn totals(out: &mut String, docs: &[DocReport]) {
    let opened = docs.iter().filter(|d| d.open == Step::Ok).count();
    let sum = |f: fn(&DocReport) -> u32| docs.iter().map(f).sum::<u32>();
    let _ = writeln!(out, "## Totals\n");
    let _ = writeln!(out, "- Documents: {} measured, {opened} opened", docs.len());
    let _ = writeln!(
        out,
        "- Text lines: {} of {} editable; {} refused, {} of which can still move",
        sum(|d| d.text_lines.changeable),
        sum(|d| d.text_lines.total),
        sum(|d| d.text_lines.refused.values().sum()),
        sum(|d| d.text_lines.move_only),
    );
    let _ = writeln!(
        out,
        "- Paragraphs: {} candidates, {} of several lines ({} editable as one), {} visual units, \
         {} with low confidence",
        sum(|d| d.paragraphs.candidates),
        sum(|d| d.paragraphs.multi_line),
        sum(|d| d.paragraphs.editable_multi_line),
        sum(|d| d.paragraphs.units),
        sum(|d| d.paragraphs.low.values().sum()),
    );
    let _ = writeln!(
        out,
        "- Images: {} of {} movable",
        sum(|d| d.images.changeable),
        sum(|d| d.images.total)
    );
    let _ = writeln!(
        out,
        "- Text edit saved and checked: {}",
        saved_count(docs, |d| &d.text_edit)
    );
    let _ = writeln!(
        out,
        "- Image move saved and checked: {}\n",
        saved_count(docs, |d| &d.image_move)
    );
}

/// Every refusal code with its count per level, most frequent first.
fn reasons(out: &mut String, docs: &[DocReport]) {
    let mut rows: BTreeMap<String, [u32; 4]> = BTreeMap::new();
    for d in docs {
        if let Step::Refused { code } = &d.open {
            rows.entry(code.clone()).or_default()[0] += 1;
        }
        for (code, n) in &d.page_refusals {
            rows.entry(code.clone()).or_default()[1] += n;
        }
        for (code, n) in &d.text_lines.refused {
            rows.entry(code.clone()).or_default()[2] += n;
        }
        for (code, n) in &d.images.refused {
            rows.entry(code.clone()).or_default()[3] += n;
        }
    }
    let mut rows: Vec<_> = rows.into_iter().collect();
    rows.sort_by_key(|(code, n)| (std::cmp::Reverse(n.iter().sum::<u32>()), code.clone()));
    let _ = writeln!(out, "## Refusal reasons\n");
    let _ = writeln!(out, "| Reason | Files (at open) | Pages | Lines | Images |");
    let _ = writeln!(out, "| --- | ---: | ---: | ---: | ---: |");
    for (code, [files, pages, lines, images]) in rows {
        let _ = writeln!(out, "| `{code}` | {files} | {pages} | {lines} | {images} |");
    }
    let _ = writeln!(out);
}

fn document_row(d: &DocReport, t: Option<&Timing>) -> String {
    let time = |f: fn(&Timing) -> f64| t.map_or("—".into(), |t| ms_cell(f(t)));
    let rss = t
        .and_then(|t| t.peak_rss_mib)
        .map_or("—".into(), |v| format!("{v:.0}"));
    format!(
        "| `{}` | {} | {} | {} | {} / {} / {} | {} | {} / {} / {} | {} | {} / {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {rss} |",
        d.id,
        d.traits.join(", "),
        step_cell(&d.open),
        reasons_cell(&d.page_refusals),
        d.text_lines.changeable,
        d.text_lines.move_only,
        d.text_lines.total,
        reasons_cell(&d.text_lines.refused),
        d.paragraphs.editable_multi_line,
        d.paragraphs.multi_line,
        d.paragraphs.candidates,
        reasons_cell(&d.paragraphs.low),
        d.images.changeable,
        d.images.total,
        reasons_cell(&d.images.refused),
        operation_cell(&d.text_edit),
        operation_cell(&d.image_move),
        time(|t| t.open_ms),
        time(|t| t.check_ms),
        time(|t| t.inspect_ms),
        time(|t| t.group_ms),
        time(|t| t.preview_ms),
        time(|t| t.save_ms),
    )
}

fn documents(out: &mut String, report: &Report) {
    let _ = writeln!(out, "## Documents\n");
    let _ = writeln!(
        out,
        "| Document | Traits | Open | Page refusals | Lines editable / can move / total | \
         Line refusals | Paragraphs editable / multi-line / all | Low confidence | \
         Images movable / total | Image refusals | Text edit | Image move | Open ms | \
         qpdf check ms | Inspect ms | Grouping ms | Preview ms | Save ms | Peak RSS MiB |"
    );
    let _ = writeln!(
        out,
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
    );
    for d in &report.documents {
        let t = report.timings.iter().find(|t| t.id == d.id);
        let _ = writeln!(out, "{}", document_row(d, t));
    }
    let _ = writeln!(out);
}

fn bullet_list(out: &mut String, lines: &[String]) {
    if lines.is_empty() {
        let _ = writeln!(out, "None.\n");
        return;
    }
    for l in lines {
        let _ = writeln!(out, "- {l}");
    }
    let _ = writeln!(out);
}

fn comparison(
    out: &mut String,
    report: &Report,
    baseline: Result<&Report, &String>,
    changes: &[String],
) {
    let _ = writeln!(out, "## Compared with the baseline\n");
    let base = match baseline {
        Ok(base) => base,
        Err(why) => {
            let _ = writeln!(
                out,
                "No usable baseline ({why}), so nothing was compared.\n"
            );
            return;
        }
    };
    let _ = writeln!(out, "Editability changes (CI fails on any of these):\n");
    bullet_list(out, changes);
    match compare::timings(base, report) {
        TimingComparison::Compared(slower) => {
            let _ = writeln!(
                out,
                "Slower than the baseline (at least 1.5× and above a per-metric floor: 10 ms \
                 for open and inspect, 25 ms for the qpdf check, 50 ms for preview and save, \
                 5 MiB for memory):\n"
            );
            bullet_list(out, &slower);
        }
        TimingComparison::NotComparable(why) => {
            let _ = writeln!(out, "Timings not compared: {why}.\n");
        }
    }
}

/// The Markdown summary of `report`, with its differences from the baseline.
pub(crate) fn markdown(
    report: &Report,
    baseline: Result<&Report, &String>,
    changes: &[String],
) -> String {
    let e = &report.environment;
    let mut out = String::from("# OffPDF editability report\n\n");
    let _ = writeln!(
        out,
        "What the source editor can change in each corpus document, and why it refuses the \
         rest. Generated by `npm run report:editability`; see `fixtures/editability/README.md`.\n"
    );
    let _ = writeln!(
        out,
        "| OffPDF | Build | OS | Arch | CPU | Cores | qpdf | Poppler |"
    );
    let _ = writeln!(out, "| --- | --- | --- | --- | --- | ---: | --- | --- |");
    let _ = writeln!(
        out,
        "| {} | {} | {} | {} | {} | {} | {} | {} |\n",
        e.offpdf, e.build, e.os, e.arch, e.cpu, e.cores, e.qpdf, e.poppler
    );
    totals(&mut out, &report.documents);
    reasons(&mut out, &report.documents);
    documents(&mut out, report);
    comparison(&mut out, report, baseline, changes);
    let _ = writeln!(
        out,
        "Timings are single samples. Peak RSS is that of the measuring child process \
         (`getrusage`): it includes fixture generation and excludes qpdf and Poppler."
    );
    out
}
