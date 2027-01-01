# Changelog

All notable project changes should be documented here.

## Unreleased

### Added

- PDF Canvas now outlines a selected paragraph and shows how confidently its lines were grouped. The outline distinguishes editable, move-only and inspect-only paragraphs (#170, #187).
- `npm run report:editability` measures what the source editor can change in a synthetic corpus of fixture, producer-style, encrypted and damaged PDFs, with refusal reasons, operation outcomes, timings and peak memory per document. CI compares the outcomes with `fixtures/editability/baseline.json` (#166). See [fixtures/editability/README.md](fixtures/editability/README.md).
- Inspecting a page now also returns its paragraph candidates: groups of existing lines with their bounds, a confidence, what can be offered for them (edit, move or inspect) and a reason code when that is limited. Detection runs in Rust, is read-only and deterministic, and is checked against the labelled paragraph fixtures. Text that does not run left to right on the displayed page, or a line that could continue two paragraphs, is never offered as one editable paragraph (#169). See [docs/EDIT_TEXT.md](docs/EDIT_TEXT.md#paragraph-candidates).

### Fixed

- Split PDF now flags repeated ranges such as `2,2-2` before writing any files. Distinct ranges can still overlap (#192).
- Adding another object to a selection no longer lets you drag an inspect-only paragraph. The editor explains why the selection cannot move (#188).
- Compare PDFs now reports changes smaller than 0.01% instead of calling the pages identical. Only a zero difference shows “No visual difference detected” (#189).
- A finished job no longer shows “0 B · 100% smaller”, or a wrong total, when an output size cannot be read. The size and savings appear only when every output size is known, and a previous job's size is not shown while new results load (#190).

## 0.6.0 - 2026-12-21

### Added

- Edit PDF opens as a source-aware PDF Canvas. Existing paragraphs and photos can be selected, moved with the mouse or arrow keys, resized and placed with exact position and size fields. Every change is re-walked and verified before Save writes a new file; unsupported content is refused with a reason. See [docs/EDIT_TEXT.md](docs/EDIT_TEXT.md).
- Paragraphs can be edited in place with selection formatting, a live PDF preview and bounded reflow inside the paragraph frame.
- **PDF layers** and **PDF artwork** panels change the drawing order of photos and text blocks, and group, ungroup, scale from centre or turn a selection by 90° as one undoable change.
- Transparent pictures with a verified `/SMask` or `/Mask` can be moved. Eligible vector outlines can be reshaped with **Edit points**, and isolated axial or radial gradients can be moved, resized or turned.
- Words in eligible rotated or tilted lines can be replaced without changing their angle.
- **Duplicate** and an in-editor **Copy**/**Paste** reuse lines, images and vector paths on another page as editable layers.

### Changed

- The home page has a PDF Canvas entry and Edit PDF is in the sidebar's quick tools.
- HEIC/HEIF import uses the pure-Rust `heifer` decoder instead of the vendored C/C++ libheif, and the Linux AppImage no longer builds or ships libheif or libde265.

### Fixed

- HEIC/HEIF import no longer runs through the C/C++ decoder that crashed on some real-device files on Windows (#14).
- Rotation angles stay within (-180°, 180°] after rounding, and tiny negative angles no longer become `-0`.

### Contributors

- Thank you to @HarpeLm, @hkwongax, and @suirindo for contributing to this release.

## 0.5.1 - 2026-12-03

### Added

- Edit PDF can move an image already painted by a page without rasterising it or changing its bytes: a translation is inserted before that occurrence's `Do` and a `Q` after it, so the source image and its other occurrences stay untouched. Inline images, images inside reusable blocks, masked or transformed images, complex clips, shared content streams and moves off the visible page are refused with a reason. See [docs/EDIT_TEXT.md](docs/EDIT_TEXT.md).
- Supported existing text lines can be moved on the same page. Selected Edit PDF objects can be aligned, with rotated objects aligned by their visible bounds.
- Linux x64 AppImage packaging includes verified, bundled qpdf and Poppler engines and a SHA-256 checksum. Tesseract OCR and LibreOffice remain optional system dependencies on Linux.

### Changed

- OCR remembers the last selected installed languages offline.

### Contributors

- Thank you to @1novas, @Aaqibhafeezkhan, and @RafaelaTieri for contributing to this release.

### Known issues

- Some real-device HEIC/HEIF files may still crash on Windows; investigation continues in issue #14.


## 0.5.0 - 2026-10-25

### Added

- Edit PDF can change existing text in place, in the document's own font. OffPDF only offers lines it can verify: every other glyph on the page is checked to stay within 0.01 pt, each edited page is re-read, re-rendered and compared before the new file replaces the destination, and lines that can't be changed safely, including text inside reusable blocks, say why. A longer line that runs into the next text on the line (a table cell, for example) saves with a warning. The original file is never overwritten. See [docs/EDIT_TEXT.md](docs/EDIT_TEXT.md).
- The desktop home tool search can now be navigated with Arrow Up/Down and opened with Enter while focus stays in the search field.
- Added an offline keyboard-shortcuts reference, opened from the sidebar or by pressing `?` outside editable fields. Shortcuts are grouped by navigation, workspace, and Edit PDF actions, with platform-specific modifier labels.

### Changed

- The source-content classifier reads each PDF once with bounded decompression and per-page limits, decodes text, and reports text rise, rendering mode, mirrored text, clipping extent, shared content and font coverage with explicit reason codes.
- Edit PDF opens on the Select tool, and the old Text tool is now called Add text.

### Fixed

- Edit PDF page previews refresh when a source file changes on disk, even when its size and modification time stay the same, and older cached page files are removed.
- Edit PDF no longer rejects a save that adds stamps, shapes, images, drawings or markup to a page whose content is stored in several parts that don't end with a line break, as long as the parts join cleanly. This applies to every Edit PDF save, not only saves with text changes. A page whose parts would join inside a word, a string or a comment, or just after an inline image, is still refused, so a save can never make text that the original hid (for example, a line commented out across two parts) visible.
- Job commands accept only plain job ids, so a job's temporary work folder always stays inside the app's temp area.
- Dialogs now trap keyboard focus, close with Escape, and return focus to the control that opened them.

## 0.4.0 - 2026-10-05

### Added

- Completed the v0.4 direct-editing foundation with a documented compatibility matrix and an explicit boundary between safe overlays and narrowly proven source-content edits.
- Added deterministic, read-only source locators for supported whole-string text and uniquely referenced image structures without exposing a general save capability.

### Fixed

- Source-content inspection now reads from one bounded snapshot and fails closed on oversized, malformed, compressed, or ambiguous PDF structures.
- Cross-reference tables, indirect objects, decoded content streams, font encodings, and unsafe text-state operators are bounded or rejected with explicit reasons.
- Desktop job identifiers are validated before they can reach temporary filesystem paths.
- Files opened through the operating system retain their original intake order.

### CI

- Rust CI now installs and requires the PDF engines used by production paths instead of silently skipping their tests.

### Contributors

- Thank you to @Aaqibhafeezkhan for contributing to this release.

### Known issues

- Some real-device HEIC/HEIF files may still crash on Windows; investigation continues in issue #14.

## 0.3.2 - 2026-09-11

### Added

- Edit PDF now includes secure redaction. Only affected pages are rasterized, covered source content is verified absent before publishing, and the original file is never overwritten.
- Open supported PDF, image, and Office files with OffPDF directly from Finder, Explorer, or the Linux desktop without automatically starting a tool.
- OCR now discovers locally installed Tesseract language packs and supports selecting multiple document languages.
- The desktop home screen has a keyboard-first tool search with Ctrl/Cmd+K focus.
- Edit PDF supports markup annotations and common AcroForm text, checkbox, radio, combo, and list fields.

### Fixed

- Windows qpdf staging files are removed after the runtime is bundled.
- Edit PDF output validation and form-overlay interaction coverage were expanded.
- Existing PDF text and image structures can be classified read-only as groundwork for safely bounded source editing.

### Known issues

- Some real-device HEIC/HEIF files may still crash on Windows; investigation continues in issue #14.

### Contributors

- Thank you to @nonamexishere, @lKolabrodl, and @terminalchai for their contributions to this release.

## 0.3.1 - 2026-08-28

### Added

- Edit PDF: staged output is checked with `qpdf --check` and reopened for page boxes, per-page content identity, and catalog data before the destination file is replaced. A failed check leaves the original and any existing destination untouched. `qpdf --check` warnings (exit 3) still publish and appear on the completed job update.
- Edit PDF: add, edit, and remove URI (`https` / `http` / `mailto`) and in-document GoTo link annotations. Unsupported actions are left unchanged. The original file is never overwritten.

### Fixed

- HEIC/HEIF import refuses to copy pixels when the decoded plane size does not match the image handle, so a tiled or rotated phone photo cannot walk off the buffer. Invalid files still return an in-app error.

### Contributors

- Thank you to @nonamexishere, @alexsmolya, and @YatoVoid for their contributions to this release.

## 0.3.0 - 2026-08-15

### Added

- Edit PDF: add text (including Turkish), PNG/JPEG images, rectangles, lines and freehand drawings on a live page preview. Saves a new overlay PDF via qpdf; the original file is never overwritten. Noto Sans is bundled (SIL OFL) for Unicode overlay text.
- Edit PDF: Hand tool (H) click-drags a zoomed page to pan; hold Space for a temporary hand. Trackpad scroll still works.
- Edit PDF: Square and Circle in the shape picker stay 1:1; Rectangle and Ellipse stay free (hold Shift for a perfect ratio). Width and height can be typed; the lock keeps the ratio when resizing.

### Fixed

- Edit PDF: saving keeps the original as qpdf's primary input, so bookmarks, document metadata, and forms survive a single-file export. Multi-file edits keep catalog data from the first file (same as Optimize).
- Edit PDF: the never-overwrite guard compares file identity (not just path), and save writes to a sibling temp file then renames it into place so a hard-linked output path cannot truncate the original.
- Edit PDF: preview and export share one visible-page geometry model. Offset CropBox/TrimBox pages, `/UserUnit`, and 0°/90°/180°/270° rotation preserve both original content and overlay placement.
- Edit PDF: preview and save share the same image limits (20 MB, 4096 px on a side). Oversized files are rejected from headers before decode; the same image used twice is embedded once; a document-wide byte/pixel budget applies; save can cancel between images.
- Edit PDF: adding or removing a workspace PDF remaps edits by page identity instead of clearing the canvas. Removing a PDF that still has edits asks first.
- Page preview uses a grab cursor for drag-to-pan instead of a zoom-in magnifier. Zoom stays on the toolbar, keyboard shortcuts, and Ctrl/Cmd + wheel.
- Edit PDF keeps selection, copy, delete, duplicate, drag, and arrow-key movement on the active page; hidden-page objects are not changed.
- Edit PDF keeps both edges reachable at high zoom and places output settings, save progress, cancellation, and completed-file actions before the canvas.
- The full-page reader now exposes accessible names for icon-only controls, search, and page thumbnails.
- Output file names enforce the 200-character limit after adding the `.pdf` extension.
- Metadata and bookmark titles decode PDFDocEncoding punctuation and symbols correctly.
- HEIC/HEIF imports validate compressed size and image dimensions before native decoding, avoid an extra full-size RGB copy, and run image conversions serially so large batches cannot multiply peak memory use.

### Contributors

- Thank you to @nonamexishere, @YuukiRitoTeng, @strongdan, and @joyheroes for their contributions to this release.

### Distribution

- The Windows x64 installer is available through GitHub Releases with an accompanying SHA-256 file. It remains clearly marked as unsigned while Authenticode signing is completed and is not linked from offpdf.com.
- The Windows release workflow builds, installs, launches, checks bundled runtimes, and scans the installer with Microsoft Defender before attaching it to a draft release.

## 0.2.2

### Fixed

- Windows: bundle the Microsoft Visual C++ runtime beside the application so OffPDF starts on clean Windows installations after HEIC/HEIF support was added.
- Windows release builds now install and launch the packaged application as a smoke test before publishing it.

## 0.2.1

### Added

- Convert HEIC and HEIF photos, including iPhone and iPad images, to PDF entirely offline with a bundled decoder.

## 0.2.0

### Fixed

- Compress: output pages keep their real physical size in target-size mode, and thin technical-drawing lines survive compression (150 dpi floor, higher minimum JPEG quality).
- Watermark, stamp and page numbers render Turkish and other non-ASCII text correctly.
- Page numbers are positioned correctly on every page size (A4, large-format plans, rotated pages).
- Crop no longer enlarges the visible area on pre-cropped files and trims the correct visual edges on rotated pages.
- Stamp lands at the right position and size on rotated pages.
- Optimize preserves bookmarks and document metadata, and keeps the original when rewriting would grow the file.
- Office conversions: profile paths with spaces no longer crash LibreOffice, outputs are named after the source file instead of merged.docx, concurrent conversions no longer collide, and LibreOffice errors surface in technical details.
- PDF to Excel removed — LibreOffice cannot import PDFs into Calc; the option always failed silently.
- Poster prints rotated pages in the requested sheet orientation.

### Added

- N-up / Booklet: 2-up, 4-up and saddle-stitch imposition.
- Bates numbering: prefix, zero-padded counter and optional date on page numbers.
- Remove blank pages with adjustable sensitivity and thumbnail review.
- Metadata editor with a clear-all sanitize mode.
- PDF to text export (whole document or page range).

### Docs

- Cleaned public documentation for the OffPDF open-source repository.
- Added contributor, security, roadmap, and branding guidance.
- Aligned package metadata with the OffPDF name.

## 0.1.0

- Initial pre-release desktop app.
