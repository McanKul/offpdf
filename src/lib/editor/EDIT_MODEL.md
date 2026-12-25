# Edit model contract

This document describes the reusable visual PDF editor canvas model used by
OffPDF. Both source edits and overlay export consume this contract; other tools must not
invent a second coordinate system.

## What this module is

- A **typed, JSON-serializable** description of draft objects on PDF pages.
- Pure **viewport ↔ PDF** coordinate transforms.
- An **undo/redo** reducer for editor sessions.
- Kinds include `text`, `image` (filesystem path), `line`, `ink`, `vector`
  and shapes such as rectangles, ellipses, arrows and polygons.
- `sourceText`: a change to a line of existing text (Edit text). It is not an
  overlay; see [Source text edits](#source-text-edits-kind-sourcetext).
- `sourceImage`: changes to one occurrence of a picture already on the page.
  See [Source image edits](#source-image-edits-kind-sourceimage).
- `sourcePaint`: verified changes to the page's drawing commands. See
  [PDF artwork](#pdf-artwork-original-shapes-images-and-text).

## What this module is not

- The frontend records the requested edits, not replacement PDF operators.
  Rust plans and verifies changes to existing text, images and artwork.
  Overlay drawing skips those records.
- **Links** (`kind: "link"`) are PDF `/Annots`, not overlay stamps. They use
  the same unrotated `EditObject.rect` space. Overlay paint skips them; Save
  rewrites dest `/Link` dictionaries after `qpdf --overlay`.
- **Redaction** (`kind: "redact"`) is not an overlay stamp. On Save, pages with
  ≥1 redact object are rasterized in place (fill and optional typed label
  burned into the image). Overlay paint skips them. Unredacted pages keep their
  source streams. Leftover `/Annots`, form `/V`, and attachments warn only.
- It does **not** hold source PDF bytes. Paths and per-page bytes stay in the
  render layer (same pattern as `pagePdf`).
- Image **bytes** are not stored in the document — only a local path (plus a
  session-only preview URL stripped before IPC).

## Coordinate spaces

| Space | Origin | Units | Stored? |
| --- | --- | --- | --- |
| PDF page space | Absolute unrotated user space. Preview and export mapping subtract the **visible** box (CropBox ∩ MediaBox). `/UserUnit` is copied onto overlay pages. | PDF points | **Yes** — `EditObject.rect` |
| Display page space | Lower-left of the page after applying `/Rotate` | points | Internal only |
| CSS / viewport | Top-left of the rendered page element | CSS pixels | Transient UI |

`/Rotate` (0 / 90 / 180 / 270) affects **display only**. Moving an object and
then viewing the same page at another rotation still exports the same PDF
coordinates.

### API

```ts
pdfToViewport(point, mapping) → cssPoint
viewportToPdf(cssPoint, mapping) → point
pdfRectToViewport(rect, mapping) → cssRect
viewportRectToPdf(cssRect, mapping) → rect
displayedSize(geometry) → { w, h }
```

`ViewportMapping` is `{ cssWidth, cssHeight, geometry }` where `geometry`
includes `box` (pdf.js visible view), optional `userUnit`, `rotate`, and `pageIndex`.
Rust also reads qpdf's native alignment box (raw page TrimBox, not inherited or
clipped to Media → Crop → Media). When that box or MediaBox differs from the
visible box, export normalizes a temporary working page before composition; the
preview never observes TrimBox.

## EditDocument

```ts
{
  version: 1,
  objects: EditObject[],
  selectedIds: string[]
}
```

Each object has at least:

- `id` — stable string (UI uses `crypto.randomUUID()`)
- `kind` — the [`EditObjectKind` union](./types.ts) covers added objects,
  annotations, redactions and source edits
- `pageIndex` — 0-based index within the editor session (assembled workspace
  order). Identity across add/remove/reorder is `${file.uid}#${page}` from
  `useCombinedDoc`; remap `pageIndex` by those keys. Do not store `pageKey` in
  the document.
- `rect` — `{ x, y, w, h }` in unrotated PDF points
- `keepAspect` — optional; Square/Circle tools set this so resize and W×H stay 1:1

Source path and 1-based page number are **session props**, not part of the
document, so the same model can be reapplied after reordering tools assemble a
job.

Existing AcroForm fill is **not** an overlay stamp. `list_form_fields` walks
catalog `/AcroForm` on the **source path** (never `pagePdf --empty`). Widget
`/Rect [llx lly urx ury]` is listed as `{x: llx, y: lly, w, h}` in the same
unrotated user space as `EditObject.rect`. Preview chrome maps those rects with
`pdfRectToViewport` / `geometry.box`. Live values stay in a session map (field
name → value), not on the undo stamp stack.

## History rules

- `ADD` / `UPDATE` / `DELETE` create undo steps.
- `ALIGN` moves every movable selected object on the active page in one step.
- `SELECT` / `CLEAR_SELECTION` do **not**.
- Move/resize uses `BEGIN_GESTURE` → many `UPDATE`s → `END_GESTURE` so one drag
  undoes as a single step.
- History depth is capped (`MAX_HISTORY = 100`).
- Adding a PDF (keys only grow) remaps indices if needed and **keeps undo**.
- Removing a PDF with no edits on its pages remaps survivors and keeps undo.
- Removing a PDF that still has objects **or undo history** on its pages prompts
  first; cancel leaves workspace and edits unchanged. Confirm remaps present and
  **clears undo** (dropped indices). The editor session lives on the page so
  removing an earlier file cannot unmount and wipe later pages. Do not wipe the
  session with a concatenated `resetKey`.

Markup kinds `note` / `highlight` / `underline` / `strikeout` / `markupInk` are
session `/Annots` dictionaries (not overlay stamps). They use the same
unrotated `rect` space as stamps. Overlay paint skips them; Save copies every
existing annot through and appends or removes only session `/NM` dicts. Draw
`kind: "ink"` stays a content-stream stroke. Flatten is opt-in
`qpdf --flatten-annotations=all` (default off).

## Source image edits (`kind: "sourceImage"`)

A `sourceImage` targets a single use of a picture, not every use of the
underlying resource. A move alone wraps that occurrence's `Do` in
`q 1 0 0 1 dx dy cm` and `Q`, preserving the image bytes. A replacement
can add an image resource without rasterising the rest of the page.

```ts
{
  id, kind: "sourceImage", pageIndex, rect,  // current frame
  locked: true,
  locator,                                   // v2 occurrence id from inspect_text_page
  sourceFingerprint, sourcePageIndex,
  move?: { x, y },                           // displacement from source position
  size?: { w, h },                           // absolute size in PDF points
  effects?: ImageEffects                     // e.g. crop, replacement or removal
}
```

Rules:

- **One object per `(pageIndex, locator)`.** Returning to the original position
  clears the move, not an independent crop or size change. A removal drops
  move and size. Replacement data includes the local path and SHA-256 digest.
- **Locked to the source layer.** Generic overlay actions don't modify this
  record. The canvas can move, resize, crop, replace or remove an eligible
  occurrence. Copying creates a separate added layer.
- **Transparency.** For an 8-bit RGB or grayscale image the walker can prove
  an attached grayscale soft mask or one-bit explicit mask with matching
  dimensions. Raw or Flate data must fit the plane exactly. Repeated uses
  share the validation result, never the movement. The original image and
  mask stay together; the operation moves one invocation, not its pixels.
- **Refusals.** Inline images, images inside a Form XObject, complex clips,
  unsupported transforms, unproven masks, shared content streams and a
  destination outside the visible page (CropBox and `/Rotate` included)
  remain guarded. A shared XObject is allowed, because only this occurrence's
  content stream changes.
- **Save.** The fingerprint is rechecked, the page is planned again and the new
  occurrence is verified like a text edit; the original file is never modified.

## Source text edits (`kind: "sourceText"`)

A `sourceText` object records a change to one line of text that is already in a
source PDF. It is **not** an overlay: Save rewrites that line's show operators
inside the page's own content stream. The user guide, the reason codes and the
full verification design are in [`docs/EDIT_TEXT.md`](../../../docs/EDIT_TEXT.md).

```ts
{
  id, kind: "sourceText", pageIndex, rect,   // rect = the line's box after the change (verdict newRect)
  locked: true,                              // generic overlay actions cannot change this record
  runId,                                     // the engine's line id on that source page
  sourceFingerprint,                         // content hash of the source file when the line was read
  sourcePageIndex,                           // 0-based page in the source file
  originalText, text,
  style: { sizePt?, face?, fill?, letterSpacingPt?, lineHeightPt?, spans?, turn? },
  move?: { x, y }                            // user-space displacement from the source position
}
```

Rules:

- **Paragraphs.** The canvas translates a paragraph edit into a batch of
  source-run changes, not one large overlay. Spans carry the font, size or
  fill for a selection. Line offsets and automatic leading are editor state;
  export sends the resulting displacement, not those layout hints.
- **One object per `(pageIndex, runId)`.** Committing a change upserts it;
  committing the original text with no style change deletes it (a no-op writes
  nothing). Commit, restore and inspector style changes are one undo step each.
- **Locked.** `applyUpdate` accepts only `text` and `style`; it strips `rect`,
  rotation, opacity, `locked`, `runId`, fingerprint, `move` and page fields. The
  objects draw nothing in the SVG overlay layer and are never added by
  `ADD_MANY`. Canvas actions move source lines through the source-text engine.
  Duplicate and paste create added layers, not another source record.
- **Moving a line.** Drag an editable line, or press **Alt+Arrow** (1 pt;
  **Shift+Alt+Arrow** for 10 pt). The pointer delta is converted from screen
  space to unrotated PDF user space, so it follows the page's `/Rotate` and
  CropBox. The result is one `UPSERT_SOURCE_TEXT` with `move` set (one undo
  step); returning to the source position removes the move. A move is ignored
  while any inline editor is open (its draft is not committed yet) and only one
  move preview runs at a time. `move` composes with `text` and `style` in the
  same object, so editing and moving a line is one source edit.
- **Fingerprint and source page.** Every object carries the source fingerprint
  and `sourcePageIndex`. Reordering pages remaps `pageIndex` and keeps both;
  removing a page drops its changes. If the file changes on disk, the fingerprint
  no longer matches: the editor shows the stale banner, and "Remove these text
  changes" deletes all of that file's changes in one step.
- **Preview bytes.** The canvas shows the page that Save would write: on commit,
  `preview_text_edits` plans the page's changes, writes a one-page copy through
  qpdf and runs the same Phase A checks as Save. The returned one-page PDF is
  rendered in place of the original page (double-buffered, cached per edit
  signature). **Show original** (O) swaps back; it is offered only while a
  preview is on screen (`canShowOriginal`: the page has changes and preview
  bytes). The bytes never leave the page surface and are never stored in the
  document.
- **Move refusal and Save.** The planner keeps the moved ink box inside the
  visible page (CropBox and `/Rotate` included) and a rectangular clip; a move
  off the page is `TEXT_OUTSIDE_VISIBLE_AREA`, and a line with a non-rectangular
  clip is refused (`TEXT_EDIT_REFUSED` + `CLIPPED`). Shared content, Form XObject
  text, Type3 and unsupported lines are never moved. Save emits the moved `Tm`
  before the line's show operator, restores the source line matrix after it, and
  runs the same Phase A checks as any text edit; the source fingerprint is
  rechecked first.
- **Save.** `toExportDocument` compacts source styles and image effects for
  `edit_pdf_overlays` and omits editor-only layout fields. Rust ignores
  `id` and `locked`. Save re-reads each edited source
  (never the editor's cache), checks the fingerprint, plans every change again
  and writes a per-source edited copy **before** assembly. Phase A proves each
  copy; the existing pipeline (assembly, stamps, links, forms, markup, redaction
  on other pages) runs on the edited copies; Phase B proves the final file; then
  the existing #34 validation runs and the file is renamed into place. Clicking
  Save while a line edit is open first finishes it (`finishOpenTextEdit` in
  `textSaveGuards.ts`): Save waits for the commit and runs again on the
  committed objects; a draft that can't be applied stays open, the editor shows
  "Finish or cancel the text change on this page first." and nothing is saved.
  For links, a save whose objects are all `sourceText` counts as empty, so links
  deleted in the editor stay deleted (the L7 rule in `edit_overlay.rs`).
- **Redaction conflict.** A page cannot have both a redaction and a text change
  (redaction turns the page into an image). The editor says so in the redaction
  note; Save refuses with `TEXT_EDIT_ON_REDACTED_PAGE`.
- **A page listed twice** (same file and source page) cannot take text changes;
  the editor shows a banner and Save refuses with `TEXT_EDIT_DUPLICATE_PAGE`.
- **Refused lines** come from inspect with a reason and never become objects.
  Text drawn through a Form XObject arrives as refused runs (`NESTED_FORM`, no
  metrics or style, ids that never match a page run) after the page's own runs.
- **Add text here** (reason dialog) adds an ordinary `text` object whose box is
  `textStampGeometry(run, geometry)`, worked out as displayed: a level line's
  own box grown to one line and four characters; for a line turned, tilted or
  vertical on screen, an upright 10 em × 1.3 em box at the line's start. The box
  is kept on the page.

### Engine architecture and invariants

The Rust side lives in `src-tauri/src/pdf_engine/text_edit/` (module map in
`docs/EDIT_TEXT.md` §16). The invariants every change must keep:

1. **Real source edits only.** A change is a byte splice of show operators in the
   page's own content stream, written by `qpdf --update-from-json`. Never a
   painted-over fake, a flattened or rasterised page, a lopdf re-save, or a write
   to the input.
2. **One bounded snapshot per operation.** The file is read once with a cap,
   hashed, and parsed from the same bytes; qpdf only reads copies of those bytes.
3. **Fail closed.** Every refusal has a code from `text-reasons.json`; nothing is
   skipped or returned partially as success.
4. **Bounded.** Every decompression is capped while inflating, every parser has
   an operation and nesting budget, and each page model has a byte budget
   (`PAGE_MODEL_BYTES_MAX`, 160 MiB) that covers the font models it keeps and its
   #33 Classify pass; a model keeps no lexed operators. Exceeding a page budget
   refuses that page (`PAGE_TOO_COMPLEX`), never the app. The cache sizes models
   by `walk.model_bytes`, and Save rebuilds every page's model in Phase A instead
   of keeping them once they pass `max(2 × file, 16 MiB)`.
5. **Verified before publish.** Plan self-check → qpdf write → Phase A (A0 qpdf
   check, A1 page-map agreement, A2 whole-graph equality, A3 exact edited bytes,
   A4 re-walk at 0.01 pt, A5 Poppler words and pixels) → existing passes →
   Phase B (B0 read, B1 expected content present, B2 original absent, B3 re-walk)
   → #34 → atomic rename. Content-part boundaries must mean the same to every
   reader: one rule (`content/joins.rs`) makes the walker refuse a page whose
   parts meet inside a token, comment or `BX`…`EX` section (`MALFORMED_CONTENT`),
   and #34's joined-form digest and Phase B's wrapper form need the same rule.
6. **No panics in production code**, no forbidden lopdf APIs (GUARD-01), test
   seams only under `#[cfg(test)]`.
7. **One copy source.** Every user-facing sentence is in `sourceTextCopy.ts`
   (Rust builds the same `AppError` text in `reasons.rs`); every Save failure
   ends with "The original file was not changed."

### Edit text contributor workflow

#### Adding a reason code

Codes are append-only. In one change:

1. `text_edit/reasons.rs`: add the variant, its `as_str` spelling, its priority
   slot and its title and body.
2. `src/lib/editor/text-reasons.json`: append the code to its list
   (`reasons_json_matches_enums` cross-locks the order with Rust).
3. `src/lib/types.ts` (union) and `src/lib/editor/sourceTextCopy.ts`
   (`REASON_COPY`, `PAGE_REASON_COPY` or the error rows): `sourceTextCopy.test.ts`
   fails until every code has copy and passes the wording scan.
4. `docs/EDIT_TEXT.md`: add the row inside the ui-copy block of section 6 or 7.
   `docsReasons.test.ts` fails until the doc names the code and quotes the copy
   exactly.
5. CLS-H22 derives the classifier's frozen list from the JSON; update its legacy
   assertion only if a legacy #33 name changes (it must not).

#### Engines and the skip policy

Tests that need qpdf ≥ 11, `pdftotext` and `pdftoppm` call
`testkit::engines_or_skip`, which prints `skip: … not available` and returns
when a tool is missing. With `OFFPDF_REQUIRE_ENGINES=1` a missing tool fails the
test instead. CI installs qpdf and Poppler, sets the variable and fails if any
test prints a `skip:` line. Locally (PR #98 convention):

```bash
cd src-tauri
cargo test --lib -j 6 -- --nocapture 2>&1 | grep -c 'skip:'   # must print 0
OFFPDF_REQUIRE_ENGINES=1 cargo test --lib -j 6 text_edit
```

#### Benchmarks and generated fixtures

```bash
cd src-tauri
cargo test --release --lib -j 6 text_edit::bench -- --ignored --nocapture --test-threads=1   # BENCH-01/02
OFFPDF_UPDATE_GOLDEN=1 cargo test --lib meas_01_estimate_golden  # rewrites text-measure-golden.json (MEAS-01)
OFFPDF_UPDATE_GOLDEN=1 cargo test --lib dto_01_serialised        # rewrites text-edit-dto-contract.json
```

The two JSON files under `src/lib/editor/__fixtures__/` are read by
`sourceTextGolden.test.ts` and `sourceTextContract.test.ts`, which keep the
frontend's width estimate and DTO types in step with Rust (the contract test
derives each DTO's schema from `types.ts`, so a drift also fails `npm run
typecheck`). BENCH-SIZE is measured as described in `docs/EDIT_TEXT.md` §12.

#### Adding a font or producer fixture

Fixtures are generated in memory by the Rust test kit; no PDFs are committed
for Edit text (`fixtures/source-edit/` does not grow).

- **Font programs:** `text_edit/testkit/{ttf,cff,type1}.rs` build TrueType, CFF
  and Type1 programs with chosen glyphs (`TtfBuilder::glyph(name, outline,
  advance)`, …). `testkit/fonts.rs` wraps them in PDF font dictionaries
  (`SimpleFont`, `Type0Font`, `add_simple`, `add_type0`, ToUnicode helpers) and
  loads them (`load_simple`, `load_type0`). Real programs already in the repo may
  be used read-only: `src-tauri/resources/fonts/NotoSans-Regular.ttf`,
  `public/pdfjs/standard_fonts/LiberationSans-*.ttf`, and the
  `public/pdfjs/standard_fonts/Foxit*.pfb` files (these are bare CFF programs,
  not Type1).
- **A new font class:** add the class to `fonts/` with a glyph-presence proof
  from the program, fixtures and FONT tests in `fonts/tests*.rs`, then add a case
  to IND-01 (`tests_independent.rs`) so an honest edit in that font passes Phase A
  including the Poppler checks, and a line to E2E-05 (`tests_e2e/fonts.rs`) so it
  saves through the real export.
- **A producer shape:** add a builder to `testkit/producers/` (office-style files
  in `office.rs`, geometry and syntax edges in `edges.rs`, file-level cases in
  `files.rs`, tagging in `tagging.rs`), add its smoke test in
  `tests_walk/producers.rs`, assert its editable and refused lines in a RUN or
  CLS-H test, and run it through E2E so the Save path covers it. Add the row to
  the compatibility matrix in `docs/EDIT_TEXT.md` §11 with the test ids.
- Run `OFFPDF_REQUIRE_ENGINES=1 cargo test --lib -j 6 text_edit` and check that
  `cargo test --lib -j 6 -- --nocapture 2>&1 | grep -c 'skip:'` prints 0.

## Alignment

The toolbar offers six commands — left, horizontal center, right, top, vertical
center, bottom — with an accessible label on each control. They are disabled
unless a movable object is selected on the visible page.

- **Multi-selection** aligns every movable selected object to the selection
  bounds. Objects with different sizes keep their size; only their position
  changes.
- **One object** aligns to the visible page box (CropBox ∩ MediaBox), which is
  why the command still does something useful for a single selection.
- Bounds are mapped through `/Rotate` and the visible box first, so left/top
  mean what the user sees on a 0/90/180/270-degree page. The resulting
  translation is mapped back to unrotated PDF space, so CropBox offsets never
  leak into storage.
- An object's own rotation is included in its displayed bounds, so aligning a
  rotated shape to an edge does not clip its visible corner.
- A translation is clamped on the aligned axis so the object stays inside the
  visible page. An object wider (or taller) than the page sits at the page
  origin on that axis.
- Locked objects (including `sourceText`), and objects on other pages, are
  unchanged. The selection itself is unchanged.
- One command is one `ALIGN` action: one undo step, one redo step. A command
  that changes nothing creates no history entry.

## Layer controls in Select

- Paragraph mode infers a movement unit from neighbouring text advances,
  aligned continuations and hanging list markers. A change of text object
  inside a word need not split a drag. Never cross a cell or a new list
  item. The unit is not a saved group: Lines mode exposes the original
  fragments, and double-click edits only the supported text at that point.
  A failed member stops the entire move; never drop a fragment to make it fit.
- A verified matching reading label can allow a ligature to move without
  allowing a rewrite. Keep the original glyphs and marked content intact.
  Do not infer editing, style or wrapping permission from `moveOnly`.
- Thin filled rules are artwork, not text. Offer direct picks on a clear
  page; keep large path bounds and backgrounds out of the text hit area.
  Use Artwork to reach the rule under an added object.
- Keep editor locks and temporary visibility **out of EditDocument**. They
  never dirty the file, enter undo history, or change a saved PDF. Resolve
  them by source fingerprint, page and stable run/occurrence/object IDs.
  A group acts as one target; a locked line cannot be merged into an
  unlocked paragraph. User locks are not the source objects' structural
  `locked` field. The text tool, keyboard and restored selections respect them.
- Hiding is a view aid, **not redaction**. Never hide redaction marks. To
  hide supported native content, request a separate verified page preview
  with temporary omissions; never seed the real preview cache with it.
  A rejected preview shows all content and reports the failure. Leaving
  Select or the page restores visibility. Save first reveals hidden content
  for review and requires a second click.
- **Layers** lists the frontmost item first. Drag a handle, use ↑/↓ or
  Home/End, or use the four order buttons. The selected unit moves in
  one history entry; locked units, invalid crossings and no-ops never do.
  Links, markup and redactions are not ordinary paint operations.
- Added objects normally paint above the page. A `layerSlot` instead binds
  the object to the source fingerprint, original page and number of native
  items below it. Only export contains the synthetic `layerOrder` record:
  slots parallel this page's painted overlays in array order, not annotations
  or native edits. Zero is the back; 0xffffffff is the ordinary foreground.
  Without addressable paint, the page itself is a single fixed boundary.
- Preview the proposed placement through `preview_layer_order` before
  committing. Save verifies the ordinary overlay first, then relocates whole
  drawing units at verified boundaries. Reject unsafe positions rather
  than silently moving the layer to the front. The rendered proof owns
  interleaved pixels; SVG still owns selection, handles and hit testing.

## PDF artwork (original shapes, images and text)

In Select, choose a **PDF** row in **Layers**. The inspector lists
each independent paint sequence front first. Select a path, rectangle or
line to move it, resize its bounds, or change an existing fill or stroke.
Use Ctrl/Command-click to cycle overlapping bounds. Stack handles and
Home/End operate inside one sequence. Bring a photo in front of a caption
or send it behind other photos, even on pages without vector paths.
Shapes can cross both photos and text. Moving a single object leaves the
others in relative order; text blocks can never pass one another.
A clip, an unscoped graphics-state change or a stream boundary ends
the sequence. Drawing order is **not** the reading order or the visibility
setting of a PDF optional-content group.

- Inspection and planning both resolve locators from the same immutable
  source. A `sourcePaint` record is one page's sparse set of geometry,
  colour and rank changes. Never send arbitrary PDF instructions from the
  UI. It is not an added object, and its enclosing rect is not a hit box.
- Preview and Save use the same Rust planner. All ranks in a sequence
  (including unchanged positions) must form a permutation. Text ranks
  must be strictly increasing in source order. First rewrite the vector
  gaps and apply the individual text and image edits. Then exchange
  complete edited blocks within the same content stream, preserving gaps
  and separating adjacent tokens when needed. Verify the actual output:
  translate operator spans for comparison, never reorder text records.
  Check the rewritten program, text, image identities and pixels outside
  the old and new painted bounds. Do not add history on refusal.
- Shared streams, unproven graphics states, clipping or masking dependencies,
  complex content over the scan budget and shapes inside unsupported forms
  are not free-standing artwork. A scan is not converted to paths.
- Text, photo and vector changes on the same page share a source snapshot.
  Preview and Save plan the full page together, reject overlapping rewrites
  and verify each type of change. Undo or restoring one type preserves the
  others. Anchor boxes follow their source run IDs or image occurrence,
  never a rectangle match. Removed or ambiguous anchors cannot be restacked.
- A drawing-order row and an editable source block have different identities.
  Bind by the complete set of run or occurrence IDs. If a run spans text
  objects, do not expose a partial member list. A manual group, partial
  paragraph or non-editable member must not enable direct movement.
  Translate the current ink rectangle; retain paragraph frame widths,
  line offsets and image effects. Only a single source block can open
  its own editor. A geometry edit goes through the verified source batch,
  never into the drawing-order payload.
- During a drag the on-screen crop is transient. The native preview
  replaces it only once those bytes are painted. Drop reuses the proof
  only for a matching page signature; cancelling must not add history.
- Redaction conflicts, duplicate source pages and stale fingerprints are
  rejected. Added artwork remains above the source, not interleaved with
  the native sequence.

### Editing and copying original paths

An original outline stores changed coordinates in `NativePaintEdit.path`
relative to its source box. The node editor reverses the display transform
before changing a point. The planner resolves the original CTM again, maps
the coordinates back into its local axes and replaces construction operators
only. Stroke settings and the final paint operator still come from the source.
Splitting a cubic uses de Casteljau subdivision. Closed paths keep their
coincident first and last anchors together.

An axial or radial shading has no editable path. Its movable unit is the
isolated clip, optional private mask and shading invocation. Transform the
entire unit before its first local setup operator; do not update a shared
shading definition or move only the clip. Preview and Save check the same
shading and mask references.

Moving an original path updates `sourcePaint`. Copying it creates a separate
`vector` layer with no source locator. Each command starts with a number:
move (0), line (1), cubic (2) or close (3). The remaining coordinate pairs
are normalized relative to the top left of the displayed box. The clipboard
never carries PDF operators or SVG markup. Keep all subpaths in one layer
so that holes, winding rules and dashed strokes survive a round trip.

The pen width, dash lengths and phase are in page units, not fractions of
the box. Scale them once when converting between page units. A transformed
pen that cannot be represented by one width prevents copying the selection.
Reject an entire paste before adding history if it would exceed 2,048
commands per path or 32,768 across added paths in the document. The Rust
exporter checks these limits independently.

## How export consumes this

1. Read `EditDocument.objects` for the chosen pages.
2. Map each `rect` / point from unrotated PDF space through the **visible box**
   and `/Rotate` into displayed overlay space. Overlay pages copy destination
   `/UserUnit` and use the transformed absolute visible box so qpdf maps 1:1.
   Stored coordinates stay absolute.
3. Build a hand-rolled overlay PDF (embedded Noto Sans, vector ops, image
   XObjects) and `qpdf --overlay` it onto the **primary source**, not an empty
   rebuild. A single full-range file is `original --overlay overlay -- dest`
   (bookmarks, Info/XMP, AcroForm stay). A subset or multi-file job uses the
   first file as infile with `--pages . <spec> …` — same compromise as Optimize.
   Never `qpdf --empty --pages`. If qpdf's native alignment would differ from
   the preview, normalize Media/Crop/Trim together on temporary source copies,
   compose, then restore the original page boxes on the output. Never change
   the user's source file.
4. Keep offline path-based processing; never put full PDF bytes into React state
   for export.
5. Preserve “original file is never overwritten.”

## Accessibility

The canvas exposes the active page's object list so selection and deletion work
without pointer-only interaction. Selection-driven actions never affect hidden
pages. Keyboard: Delete/Backspace, Escape, undo/redo chords, arrow nudge. Hand
tool (H) and hold-Space pan the zoomed page; trackpad scroll on the stage still
works. The editor opens on the **Select** tool. The six alignment commands sit
in a toolbar group labelled "Align selected objects"; each button has its own
accessible label.

### Edit text keyboard contract

Single-key shortcuts work when focus is not in a text field, the format bar or
the reason dialog.

| Where | Key | Action |
| --- | --- | --- |
| Editor | **E** | Edit text tool (`aria-keyshortcuts="E"`; **H** is the Hand tool) |
| Editor, page with text changes and a preview on screen | **O** | Show original (toggle, `aria-pressed`) |
| Text layer (one Tab stop, roving focus over line buttons) | ↓ / ↑ | next / previous line in reading order |
| | → / ← | next / previous text block in reading order (moves within a visual line, then on to the next or previous one) |
| | Home / End | first / last text block on the page |
| | Page Up / Page Down | 10 lines back / forward |
| | Enter, F2 or Space | edit the line with all text selected, or open the reason dialog for a refused line |
| | Alt+Arrow | nudge an editable line by 1 pt (Shift+Alt+Arrow: 10 pt) in screen space; one undo step per press; `aria-keyshortcuts` lists it |
| | Drag an editable line | move it on the page; one undo step per release; a click without a drag still edits it |
| | Delete / Backspace | restore the original of a changed line (one undo step) |
| | Esc | leave the layer |
| | ⌘/Ctrl+Z, ⌘/Ctrl+Shift+Z, ⌘/Ctrl+Y | undo / redo (existing handler) |
| Line editor | Enter | Done (commit after the check) |
| | Esc | cancel the draft |
| | Tab | into the format bar (first stop: Smaller) |
| | ⌘/Ctrl+B, ⌘/Ctrl+I | bold / italic, or write why it is unavailable |
| | ⌘/Ctrl+Shift+. and ⌘/Ctrl+Shift+, | size +0.5 / −0.5 pt |
| Format bar (`role="toolbar"`) | ← / → | move between controls |
| | Enter / Space | activate |
| | Esc, Shift+Tab | back to the line editor |
| Reason dialog | Esc | close; focus returns to the line |

Space-to-pan is suppressed while focus is in the text layer, the line editor, the
format bar or the reason dialog, so Space activates the focused control. Enter
and Esc are ignored while an input method is composing. Lines are real
`<button>`s labelled "Edit text: …", "Edited text: {new}. Original: {old}" (one
full stop when the new text already ends a sentence: `editedRunLabel`) or, for
refused lines, the text with `aria-disabled` and a description naming the
reason. Commit and restore are announced; focus returns to the line after a
commit, a restore, an undo or closing the dialog.

## Offline / privacy

No network, telemetry, or cloud persistence. Temporary page bytes used for
preview follow existing large-file safeguards (single page via `pagePdf`).
