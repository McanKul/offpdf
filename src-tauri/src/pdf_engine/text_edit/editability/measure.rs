//! Measures one corpus document through the real Edit text service: open, inspect every page,
//! then one text edit and one image move, each previewed, saved and checked independently.

#[cfg(test)]
// the module is test-only (declared under #[cfg(all(test, unix))]); this line ends the API scan
use super::corpus::{self, CorpusDoc};
use super::{DocReport, Operation, ParagraphTally, Step, Timing};
use crate::error::AppError;
use crate::pdf_engine::text_edit::dto::{
    ImageOccurrenceDto, PageTextDto, TextPreviewDto, TextRunDto,
};
use crate::pdf_engine::text_edit::engines::RunOpts;
use crate::pdf_engine::text_edit::paragraphs::{self, ParagraphCapability, ParagraphConfidence};
use crate::pdf_engine::text_edit::poppler::pdftotext_words;
use crate::pdf_engine::text_edit::rewrite::{ImageEditIn, MoveIn, SourceTextStyleIn};
use crate::pdf_engine::text_edit::service;
use crate::pdf_engine::text_edit::tests_e2e::preview::edit_in;
use crate::pdf_engine::text_edit::tests_e2e::E2e;
use serde::Serialize;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::process::Command;
use std::time::Instant;

/// Image moves tried in order, in points: up and right, then down and left, so an image near
/// one edge still has room. A full-page image has room in neither direction.
const MOVES: [(f64, f64); 2] = [(10.0, 10.0), (-10.0, -10.0)];
/// The only refusal after which the other direction is tried.
const OUTSIDE_PAGE: &str = "TEXT_OUTSIDE_VISIBLE_AREA";
/// How far a saved image may sit from where the move should have put it, in points.
const PLACEMENT_TOLERANCE: f64 = 0.5;

/// The reason or problem code an enum serializes to (`FONT_NOT_EMBEDDED`, …).
pub(crate) fn code_of<T: Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "UNKNOWN".into())
}

fn ms(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1000.0
}

/// One page the inspector returned, with its 0-based index.
struct Page {
    index: u32,
    dto: PageTextDto,
}

pub(crate) fn measure(t: &E2e, doc: &CorpusDoc) -> (DocReport, Timing) {
    let src = corpus::materialize(doc, t.scratch.dir(), &t.engines.qpdf);
    let mut report = DocReport::unopened(doc);
    let mut timing = Timing::new(&doc.id);
    let started = Instant::now();
    let opened = t.try_open(&src);
    timing.open_ms = ms(started);
    let info = match opened {
        Ok(info) => info,
        Err(e) => {
            report.open = Step::refused(&e.code);
            return (report, timing);
        }
    };
    report.open = Step::Ok;
    report.pages = info.page_count;
    // Open starts the full `qpdf --check` in the background and the first preview waits for it.
    // Waiting here gives it a timing of its own instead of hiding it in the first preview.
    let started = Instant::now();
    t.cache.wait_checks();
    timing.check_ms = ms(started);
    let started = Instant::now();
    let mut pages = Vec::new();
    for index in 0..info.page_count {
        match t.try_inspect(&src, &info.fingerprint, index) {
            Ok(dto) => pages.push(Page { index, dto }),
            Err(e) => *report.page_refusals.entry(e.code).or_default() += 1,
        }
    }
    timing.inspect_ms = ms(started);
    // The page's `/Rotate` only picks the confidence of a finished group; it does not change
    // the work, so the timing run passes 0.
    let started = Instant::now();
    for page in &pages {
        let dto = &page.dto;
        std::hint::black_box(paragraphs::detect(&dto.runs, &dto.layers, 0, dto.page_reason.is_some()));
    }
    timing.group_ms = ms(started);
    for page in &pages {
        tally_page(&mut report, &page.dto);
        tally_paragraphs(&mut report.paragraphs, &page.dto);
    }
    report.text_edit = text_edit(t, &src, &info.fingerprint, &pages, &mut timing);
    report.image_move = image_move(t, &src, &info.fingerprint, &pages, &mut timing);
    (report, timing)
}

fn tally_paragraphs(tally: &mut ParagraphTally, dto: &PageTextDto) {
    let mut units = BTreeSet::new();
    for p in &dto.paragraphs {
        tally.candidates += 1;
        if let Some(unit) = &p.unit {
            units.insert(unit.as_str());
        }
        if p.lines.len() > 1 {
            tally.multi_line += 1;
            if p.capability == ParagraphCapability::Edit && p.confidence == ParagraphConfidence::High {
                tally.editable_multi_line += 1;
            }
        }
        if p.confidence == ParagraphConfidence::Low {
            let code = p.reason.as_ref().map_or_else(|| "NO_REASON".into(), code_of);
            *tally.low.entry(code).or_default() += 1;
        }
    }
    tally.units += units.len() as u32;
}

fn tally_page(report: &mut DocReport, dto: &PageTextDto) {
    if let Some(reason) = dto.page_reason {
        *report.page_refusals.entry(code_of(&reason)).or_default() += 1;
    }
    for run in &dto.runs {
        let lines = &mut report.text_lines;
        lines.total += 1;
        if run.editable {
            lines.changeable += 1;
            continue;
        }
        // A move-only line still cannot change: it keeps its reason in `refused`.
        lines.refuse(run.reason.as_ref().map(code_of));
        if run.move_only {
            lines.move_only += 1;
        }
    }
    for image in &dto.images {
        let images = &mut report.images;
        images.total += 1;
        if image.movable {
            images.changeable += 1;
        } else {
            images.refuse(image.reason.as_ref().map(code_of));
        }
    }
}

/// `text` without trailing spaces and its last visible character, when that still leaves
/// visible text. Dropping a glyph never asks the font for a glyph it does not have, so the edit
/// is drawable by construction (it does not probe new glyphs, wider text or reflow).
fn shortened(text: &str) -> Option<String> {
    let mut chars: Vec<char> = text.trim_end().chars().collect();
    chars.pop()?;
    let new: String = chars.into_iter().collect();
    (!new.trim().is_empty()).then_some(new)
}

fn editable_line(pages: &[Page]) -> Option<(u32, &TextRunDto, String)> {
    pages.iter().find_map(|p| {
        p.dto
            .runs
            .iter()
            .filter(|r| r.editable)
            .find_map(|r| shortened(&r.text).map(|new| (p.index, r, new)))
    })
}

fn movable_image(pages: &[Page]) -> Option<(u32, &ImageOccurrenceDto)> {
    pages.iter().find_map(|p| {
        p.dto
            .images
            .iter()
            .find(|i| i.movable)
            .map(|i| (p.index, i))
    })
}

fn preview_step(result: Result<TextPreviewDto, AppError>) -> Step {
    let p = match result {
        Ok(p) => p,
        Err(e) => return Step::refused(&e.code),
    };
    if let Some(problem) = &p.page_problem {
        return Step::refused(&code_of(&problem.code));
    }
    if let Some(v) = p.verdicts.iter().find(|v| !v.ok) {
        let code = v
            .code
            .as_ref()
            .map(code_of)
            .or_else(|| v.reason.as_ref().map(code_of))
            .unwrap_or_else(|| "VERDICT_NOT_OK".into());
        return Step::refused(&code);
    }
    if p.page_pdf.is_none() {
        return Step::refused("NO_PREVIEW_PAGE");
    }
    Step::Ok
}

/// Saves `object` and records the outcome; `check` runs on the saved file.
fn save_and_check(
    t: &E2e,
    src: &Path,
    object: serde_json::Value,
    timing: &mut Timing,
    op: &mut Operation,
    check: impl FnOnce(&Path) -> Step,
) {
    let started = Instant::now();
    let saved = t.save(&[(src, "1-z")], vec![object]);
    timing.save_ms += ms(started);
    match saved {
        Err(e) => {
            op.save = Step::refused(&e.code);
            op.check = Step::not_run("save refused");
        }
        Ok(saved) => {
            op.save = Step::Ok;
            op.check = check(&saved.path);
        }
    }
}

fn text_edit(t: &E2e, src: &Path, fp: &str, pages: &[Page], timing: &mut Timing) -> Operation {
    let Some((page, run, new)) = editable_line(pages) else {
        return Operation::not_run("no editable line");
    };
    let mut op = Operation::targeting(format!("page {}: \"{}\" → \"{}\"", page + 1, run.text, new));
    let edits = [edit_in(
        &run.id,
        &run.text,
        &new,
        SourceTextStyleIn::default(),
    )];
    let started = Instant::now();
    let preview = service::preview_edits(
        &t.cache,
        &t.engines,
        &t.temp_root(),
        &src.to_string_lossy(),
        fp,
        page,
        &edits,
        &[],
    );
    timing.preview_ms += ms(started);
    op.preview = preview_step(preview);
    if op.preview != Step::Ok {
        return op.skip_save("preview refused");
    }
    let object = json!({
        "id": "editability-text", "kind": "sourceText", "pageIndex": page, "locked": true,
        "rect": run.rect, "runId": run.id, "sourceFingerprint": fp, "sourcePageIndex": page,
        "originalText": run.text, "text": new, "style": {},
    });
    let old = run.text.clone();
    save_and_check(t, src, object, timing, &mut op, |out| {
        text_check(t, src, page, out, &old, &new)
    });
    op
}

/// Signed word counts: `+n` for words gained, `-n` for words lost, zeros dropped.
fn word_delta<'a>(
    before: impl Iterator<Item = &'a str>,
    after: impl Iterator<Item = &'a str>,
) -> BTreeMap<&'a str, i64> {
    let mut delta: BTreeMap<&str, i64> = BTreeMap::new();
    for w in before {
        *delta.entry(w).or_default() -= 1;
    }
    for w in after {
        *delta.entry(w).or_default() += 1;
    }
    delta.retain(|_, n| *n != 0);
    delta
}

/// Poppler, independently of the editor's own verifier: the words extracted from the saved
/// page differ from the source page's by exactly the edit (the new line's words in, the old
/// line's out). Word bags, not joined text, so neighbouring lines cannot fake a match.
fn text_check(t: &E2e, src: &Path, page: u32, out: &Path, old: &str, new: &str) -> Step {
    let extract = |pdf: &Path| pdftotext_words(&t.engines, pdf, page + 1, &RunOpts::default());
    let (Ok(before), Ok(after)) = (extract(src), extract(out)) else {
        return Step::refused("TEXT_EXTRACTION_FAILED");
    };
    let expected = word_delta(old.split_whitespace(), new.split_whitespace());
    let actual = word_delta(
        before.iter().map(|w| w.text.as_str()),
        after.iter().map(|w| w.text.as_str()),
    );
    if actual == expected {
        Step::Ok
    } else {
        Step::refused("EXTRACTED_TEXT_MISMATCH")
    }
}

fn preview_image_move(
    t: &E2e,
    src: &Path,
    fp: &str,
    page: u32,
    image: &ImageOccurrenceDto,
    (x, y): (f64, f64),
    timing: &mut Timing,
) -> Step {
    let edit = ImageEditIn {
        locator: image.locator.clone(),
        move_by: MoveIn { x, y },
        size: None,
        effects: None,
    };
    let started = Instant::now();
    let preview = service::preview_edits(
        &t.cache,
        &t.engines,
        &t.temp_root(),
        &src.to_string_lossy(),
        fp,
        page,
        &[],
        &[edit],
    );
    timing.preview_ms += ms(started);
    preview_step(preview)
}

fn image_move(t: &E2e, src: &Path, fp: &str, pages: &[Page], timing: &mut Timing) -> Operation {
    let Some((page, image)) = movable_image(pages) else {
        return Operation::not_run("no movable image");
    };
    let mut refused = Step::not_run("not reached");
    for (dx, dy) in MOVES {
        let preview = preview_image_move(t, src, fp, page, image, (dx, dy), timing);
        if preview != Step::Ok {
            let retry = matches!(&preview, Step::Refused { code } if code == OUTSIDE_PAGE);
            refused = preview;
            if retry {
                continue;
            }
            break;
        }
        let mut op = Operation::targeting(format!("page {}: move by {dx} pt, {dy} pt", page + 1));
        op.preview = Step::Ok;
        let object = json!({
            "id": "editability-image", "kind": "sourceImage", "pageIndex": page, "locked": true,
            "sourcePageIndex": page, "sourceFingerprint": fp, "locator": image.locator,
            "rect": image.rect, "move": { "x": dx, "y": dy },
        });
        save_and_check(t, src, object, timing, &mut op, |out| {
            moved_check(t, out, page, image, (dx, dy))
        });
        return op;
    }
    let mut op = Operation::targeting(format!("page {}: move by 10 pt diagonally", page + 1));
    op.preview = refused;
    op.skip_save("preview refused")
}

/// `qpdf --check` passes on the saved file, and its page shows an image of the same size where
/// the move should have put it.
fn moved_check(
    t: &E2e,
    out: &Path,
    page: u32,
    image: &ImageOccurrenceDto,
    (dx, dy): (f64, f64),
) -> Step {
    match Command::new(&t.engines.qpdf)
        .arg("--check")
        .arg(out)
        .output()
    {
        Ok(o) if o.status.code() == Some(0) => {}
        Ok(_) => return Step::refused("QPDF_CHECK_FAILED"),
        Err(_) => return Step::refused("QPDF_NOT_RUN"),
    }
    let saved = match t.try_open(out) {
        Ok(info) => t.try_inspect(out, &info.fingerprint, page),
        Err(e) => Err(e),
    };
    let Ok(saved) = saved else {
        return Step::refused("SAVED_PAGE_NOT_INSPECTED");
    };
    let near = |a: f64, b: f64| (a - b).abs() <= PLACEMENT_TOLERANCE;
    let r = &image.rect;
    let moved = saved.images.iter().any(|i| {
        near(i.rect.x, r.x + dx)
            && near(i.rect.y, r.y + dy)
            && near(i.rect.w, r.w)
            && near(i.rect.h, r.h)
    });
    if moved {
        Step::Ok
    } else {
        Step::refused("IMAGE_NOT_AT_MOVED_PLACE")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortening_drops_the_last_visible_character() {
        assert_eq!(shortened("Field notes").as_deref(), Some("Field note"));
        // A trailing space would leave the extracted words unchanged and prove nothing.
        assert_eq!(shortened("Total 12 ").as_deref(), Some("Total 1"));
        assert_eq!(shortened("A").as_deref(), None);
        assert_eq!(shortened(" B ").as_deref(), None);
    }

    #[test]
    fn word_delta_ignores_neighbouring_lines() {
        // "Libre text" + "text" → "Libre tex" + "text": joined, the old line would reappear.
        let actual = word_delta(
            ["Libre", "text", "text"].into_iter(),
            ["Libre", "tex", "text"].into_iter(),
        );
        let expected = word_delta(
            "Libre text".split_whitespace(),
            "Libre tex".split_whitespace(),
        );
        assert_eq!(actual, expected);
        assert_eq!(expected, BTreeMap::from([("tex", 1), ("text", -1)]));
    }
}
