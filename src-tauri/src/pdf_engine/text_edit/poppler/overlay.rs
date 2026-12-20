//! Independent before/after check for newly inlined overlays. Adjacent pages
//! share a Poppler process only up to a fixed memory and page budget. Never
//! sample: require every word, box and pixel, and exactly the requested frames.
use super::{
    pdftotext_words, ppm_frame, render_page, run_tool, Engines, RunOpts, PDFTOTEXT_OUTPUT_MAX,
    PPM_HEADER_MAX,
};
use std::ffi::OsString;
use std::path::Path;

const MAX_PAGES: usize = 12;
const MAX_PIXELS: usize = 6 << 20;

fn exact_frames(mut bytes: &[u8], count: usize) -> bool {
    for _ in 0..count {
        let Some((_, _, _, end)) = ppm_frame(bytes) else {
            return false;
        };
        let Some(rest) = bytes.get(end..) else {
            return false;
        };
        bytes = rest;
    }
    bytes.is_empty()
}

fn compare_batch(
    engines: &Engines,
    before: &Path,
    after: &Path,
    first: u32,
    count: usize,
    opts: &RunOpts<'_>,
) -> Option<bool> {
    let last = first.checked_add(u32::try_from(count.checked_sub(1)?).ok()?)?;
    let range = [
        OsString::from("-f"),
        first.to_string().into(),
        "-l".into(),
        last.to_string().into(),
    ];
    let words = |pdf: &Path| {
        let mut args = range.to_vec();
        args.extend(["-bbox".into(), pdf.as_os_str().to_owned(), "-".into()]);
        let out = run_tool(
            &engines.pdftotext,
            &args,
            true,
            &opts.with_stdout_cap(PDFTOTEXT_OUTPUT_MAX),
        )
        .ok()?;
        if out.code != 0 {
            return None;
        }
        let xml = std::str::from_utf8(&out.stdout).ok()?;
        let (_, body) = xml.split_once("<doc>")?;
        let (body, _) = body.split_once("</doc>")?;
        if body.matches("<page ").count() != count || body.matches("</page>").count() != count {
            return None;
        }
        Some(super::super::snapshot::fingerprint_bytes(body.as_bytes()))
    };
    if words(before)? != words(after)? {
        return Some(false);
    }
    let pixels = |pdf: &Path| {
        let mut args = range.to_vec();
        args.extend(["-r".into(), "72".into(), pdf.as_os_str().to_owned()]);
        let cap = MAX_PIXELS * 3 + count * (PPM_HEADER_MAX + 1);
        // Without an output prefix Poppler emits consecutive P6 frames to
        // stdout. Validate every header/length before comparing their digest.
        let out = run_tool(&engines.pdftoppm, &args, true, &opts.with_stdout_cap(cap)).ok()?;
        if out.code != 0 || !exact_frames(&out.stdout, count) {
            return None;
        }
        Some(super::super::snapshot::fingerprint_bytes(&out.stdout))
    };
    Some(pixels(before)? == pixels(after)?)
}

fn batch_len(pages: &[(u32, usize)]) -> usize {
    let Some(&(first, mut pixels)) = pages.first() else {
        return 0;
    };
    let mut len = 1;
    for &(number, size) in pages.iter().take(MAX_PAGES).skip(1) {
        pixels = pixels.saturating_add(size);
        if pixels > MAX_PIXELS || Some(number) != first.checked_add(len as u32) {
            break;
        }
        len += 1;
    }
    len
}

/// On platforms without concatenated PPM output, or if a batch hits an output
/// cap, retry each page separately. Never retry a content mismatch as success.
pub(crate) fn identical(
    engines: &Engines,
    before: &Path,
    after: &Path,
    mut pages: &[(u32, usize)],
    work: &Path,
    opts: &RunOpts<'_>,
) -> Option<()> {
    while !pages.is_empty() {
        let (batch, rest) = pages.split_at(batch_len(pages));
        pages = rest;
        if batch.len() > 1 {
            match compare_batch(engines, before, after, batch.first()?.0, batch.len(), opts) {
                Some(true) => continue,
                Some(false) => return None,
                None => {}
            }
        }
        for &(i, _) in batch {
            if pdftotext_words(engines, before, i, opts).ok()?
                != pdftotext_words(engines, after, i, opts).ok()?
                || render_page(engines, before, i, 72, work, opts).ok()?
                    != render_page(engines, after, i, 72, work, opts).ok()?
            {
                return None;
            }
        }
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf_engine::text_edit::testkit::producers::{DocBuilder, PageSpec};
    use crate::pdf_engine::text_edit::tests_e2e::E2e;

    #[test]
    fn a_pixel_change_only_on_the_middle_page_fails_the_whole_check() {
        let Some(t) = E2e::new("middle_page_pixel_change") else {
            return;
        };
        let fixture = |middle: &str| {
            let mut d = DocBuilder::new();
            for color in ["0", middle, "0"] {
                let stream = format!("q {color} g 15 15 1 1 re f Q");
                d.page(PageSpec::new(stream.as_bytes(), "").media(Some("[0 0 80 80]")));
            }
            d.build()
        };
        let before = t.file("first.pdf", &fixture("0"));
        let after = t.file("second.pdf", &fixture("1"));
        let work = t.temp_root();
        std::fs::create_dir_all(&work).unwrap();
        let check = |target: &Path| {
            identical(
                &t.engines,
                &before,
                target,
                &[(1, 6400), (2, 6400), (3, 6400)],
                &work,
                &RunOpts::default(),
            )
        };
        assert_eq!(check(&before), Some(()));
        assert_eq!(check(&after), None);
    }

    #[test]
    fn requires_complete_binary_frames_not_just_matching_headers() {
        let one = b"P6\n1 1\n255\nP6\n";
        let two = one.repeat(2);
        assert!(exact_frames(&two, 2));
        assert!(!exact_frames(&two, 1));
        assert!(!exact_frames(&two, 3));
        assert!(!exact_frames(&two[..two.len() - 1], 2));
        assert!(!exact_frames(b"P6\n40000000 40000000\n255\n", 1));
    }
    #[test]
    fn batches_never_cover_untouched_pages_or_exceed_limits() {
        assert_eq!(batch_len(&[]), 0);
        assert_eq!(batch_len(&[(3, 10), (4, 10), (8, 10)]), 2);
        assert_eq!(batch_len(&[(3, MAX_PIXELS + 1), (4, 10)]), 1);
        assert_eq!(batch_len(&[(3, 1), (4, MAX_PIXELS - 1), (5, 1)]), 2);
        assert_eq!(
            batch_len(&(1..50).map(|i| (i, 1)).collect::<Vec<_>>()),
            MAX_PAGES
        );
    }
}
