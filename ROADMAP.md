# Desktop roadmap

The goal is to edit the PDF you already have, even when the original Word file
or design is long gone. Your document stays on your computer. If OffPDF can't
verify a change, it should explain why and leave the original intact.

[Download the latest release](https://github.com/McanKul/offpdf/releases/latest) ·
[See what changed](./CHANGELOG.md) ·
[Follow the editor work](https://github.com/McanKul/offpdf/issues/165)

## What you can do today

[PDF Canvas shipped in v0.6.0](https://github.com/McanKul/offpdf/releases/tag/v0.6.0).
Try the [sample PDF](./docs/assets/orbit.pdf) with the
[editing walkthrough](./README.md#edit-an-existing-pdf).

- **Correct a paragraph.** Edit existing words, format a selection and wrap
  longer text within the frame. Move the block or set its position precisely.
- **Update a picture.** Replace, crop, move or resize a supported photo without
  turning the rest of the page into an image.
- **Rearrange a page.** Change which objects appear in front, group a selection,
  adjust supported vector outlines, or copy artwork to another page.

A PDF doesn't always contain the structure you see. A scan may have no text,
and a heading might be drawn as outlines. Reflow stays on the page; it doesn't
repaginate the document. See the [editing guide](./docs/EDIT_TEXT.md) for what
OffPDF can verify and why some objects stay read-only.

## What's on development

These changes are in the integration branch, separate from the v0.6.0 download:

- [Editability report](./fixtures/editability/README.md): run a repeatable set
  of edits on synthetic PDFs and compare the saved results with a baseline.
- [Paragraph detection](./docs/EDIT_TEXT.md#paragraph-candidates): the engine
  groups lines and reports how confident it is. This helps distinguish a real
  paragraph from adjacent table cells or columns.

## Next on the canvas

1. [Show paragraph boundaries and confidence](https://github.com/McanKul/offpdf/issues/170).
   Before you drag or type, make it clear which lines belong together and
   whether the selection can be edited, moved or only inspected.
2. [Decide what to do when a font lacks a character](https://github.com/McanKul/offpdf/issues/174).
   Compare keeping the PDF's font, explicitly choosing another face and
   refusing the change. Check that text stays searchable and looks right in
   other readers. Never substitute a font silently.

For both, a change should survive **preview → save a copy → reopen** without
moving unrelated text. Tests should include columns, mixed fonts and rotated
pages, not just a clean single-column example.

## Longer term

Cross-page text flow and table-aware editing are separate problems. Neither
is promised for the next release. The [local runtime](https://github.com/McanKul/offpdf/issues/76)
and [private assistant](https://github.com/McanKul/offpdf/issues/80) are also
separate projects. The desktop editor doesn't depend on an AI model.

## Getting involved

See [downloads](./README.md#downloads) for the Windows installer, Apple Silicon
DMG and Linux AppImage, and the [signing policy](./CODE_SIGNING_POLICY.md) for
verification. Windows signing and a packaged Intel Mac build remain open
distribution needs.

Have a PDF that behaves differently? [Report it](https://github.com/McanKul/offpdf/issues/new/choose)
with the app version, the tool you used and what changed after saving. A small
example made with dummy text is ideal. Please keep private documents out of
public issues. [Contributor guide](./CONTRIBUTING.md).
