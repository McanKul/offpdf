# Editability report

What the source editor can and cannot change in a small, representative set of
PDFs, and why it refuses the rest (#166). Every document goes through the real
Edit text service, the same code the app uses: open, inspect each page, then
one text edit and one image move. Each change is previewed, saved, and the
saved file is checked independently.

`baseline.json` records the expected outcome for every document. CI fails if
any outcome changes, so a pull request that changes editability also updates
this file, and the diff shows exactly what changed.

## Commands

```sh
# The report: a release build, one child process per document. Writes
# src-tauri/target/editability-report/report.json and summary.md
# (set OFFPDF_EDITABILITY_REPORT_DIR to write elsewhere).
npm run report:editability

# After an intended change: also rewrite baseline.json, then review its diff.
OFFPDF_EDITABILITY_BASELINE=update npm run report:editability

# What CI runs (part of `cargo test --lib`): every corpus group must match
# baseline.json exactly.
cargo test --manifest-path src-tauri/Cargo.toml --lib editability
```

The report needs qpdf and Poppler, like the other Edit text tests. With
`OFFPDF_REQUIRE_ENGINES=1`, which CI sets, a missing engine fails the run
instead of skipping it.

## Corpus

Every document is synthetic and MIT-licensed. None is a personal or third-party
file, and the report names documents only by corpus id and repository-relative
origin, never by a local path.

| Group | Documents | Covers |
| --- | --- | --- |
| `source-edit/` | [`fixtures/source-edit/`](../source-edit/README.md) (#32) | `Tj`/`TJ`, CID fonts with and without ToUnicode, Type 3, nested Forms, rotated and skewed text, unique, reused, masked, inline and Form images, page geometry |
| `paragraph-layout/` | [`fixtures/paragraph-layout/`](../paragraph-layout/README.md) (#167) | wrapped paragraphs, header and footer, two columns, a list with mixed fonts, a rotated page |
| `producer/` | built in memory by `text_edit::testkit::producers` | the producer rows of the [compatibility matrix](../../docs/EDIT_TEXT.md#11-compatibility-matrix): Word (Latin and Turkish), LibreOffice, Chrome, Quartz, pdfTeX, XeLaTeX, InDesign layers, standard 14 fonts, a font that is not embedded, a scan with OCR text, shared content streams, and a table |
| `derived/` | made at run time from `source-edit/text-tj.pdf` | an encrypted file (qpdf AES-256) and a damaged file (cut short) |

To add a document, add it to its fixture manifest (or to
`src-tauri/src/pdf_engine/text_edit/editability/corpus.rs`), then rewrite the
baseline with the command above.

## Fields

`report.json` and `baseline.json` have the same shape. CI compares only
`documents`. `environment` and `timings` are recorded too, but they depend on
the machine, so only the summary uses them.

Each entry in `documents` has:

| Field | Meaning |
| --- | --- |
| `id`, `origin`, `traits` | stable name, where the bytes come from, what the document exercises |
| `open` | `ok`, or the code that refused the file (`ENCRYPTED`, `INVALID_PDF`, …; `CHILD_FAILED` when the measurement itself crashed) |
| `pages`, `pageRefusals` | page count, and page-level codes (`GEOMETRY`, …) |
| `textLines` | `total`, `changeable` (editable), `refused` counts by [reason code](../../docs/EDIT_TEXT.md#6-reason-codes) for every line that cannot change, and `moveOnly`: how many of the refused lines can still move. `total` is `changeable` plus all `refused` counts. |
| `paragraphs` | [paragraph candidates](../../docs/EDIT_TEXT.md#paragraph-candidates): `candidates` (one per group of visible lines), `multiLine` (two or more lines), `editableMultiLine` (offered as one editable object), `units` (list items and lines set in several fonts), and `low`: low-confidence candidates by code |
| `images` | the same for image occurrences; `changeable` means movable |
| `textEdit` | the first editable line, shortened by its last visible character |
| `imageMove` | the first movable image, moved 10 pt right and up, or 10 pt left and down when the first move would leave the page |

Each operation records `preview`, `save` and `check` as `ok`, `refused` (with a
`code`) or `notRun` (with `why`).

- **Text edit check:** Poppler extracts the words of the saved page. They must
  differ from the source page's words by exactly the words of the edit.
- **Image move check:** `qpdf --check` must pass on the saved file, and the
  editor, reopening it, must find an image of the same size where the move put
  it (within 0.5 pt).

`timings` holds:
- `openMs`
- `checkMs`: the full `qpdf --check` that opening starts in the background.
  The first preview would otherwise wait for it.
- `inspectMs`: all pages
- `groupMs`: paragraph detection on all pages, timed again on its own
  (`inspectMs` includes it)
- `previewMs` and `saveMs`: both operations together
- `peakRssMiB`: the peak memory of the child process that measured the
  document. It includes generating the fixture and excludes the qpdf and
  Poppler subprocesses. On Linux it can include part of the parent test
  process's memory, so small documents show a floor there.

Each timing is a single sample.

The summary lists editability changes against the baseline. It compares
timings only when the build type, CPU and architecture match the baseline's
`environment`. When they match, it lists every measurement that is at least
1.5× the baseline and above a per-metric floor:

| Measurement | Floor |
| --- | --- |
| open, inspect and paragraph grouping | 10 ms |
| qpdf check | 25 ms |
| preview and save | 50 ms |
| memory | 5 MiB |

Slower timings are reported but never fail a run.

`npm run report:editability` writes the report first, then fails like CI if any
outcome changed or the baseline is missing or unreadable. With
`OFFPDF_EDITABILITY_BASELINE=update` it rewrites the baseline instead.

## Limits

- A small corpus catches regressions. It does not measure how much of
  real-world PDF content is editable.
- The text edit only removes a glyph. It never needs a glyph the font lacks,
  more width or reflow, so it does not exercise subset-alphabet refusals or
  overflow. "Editable" here means a line can be re-encoded and saved.
- Each document gets one text edit and one image move. Paragraph, table and
  cross-page operations will join the report when the engine supports them.
- The saved file is checked through extracted text, `qpdf --check` and the
  image's new place, not through a pixel comparison of renders.
