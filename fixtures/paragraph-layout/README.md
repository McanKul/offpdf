# Paragraph layout ground truth

These four one-page documents contain only invented text and standard PDF
fonts, with no embedded third-party assets. The fixtures and labels use
OffPDF's MIT license. They are for tests, not packaged application resources.

| File | What the fixture isolates | PDF bytes |
| --- | --- | ---: |
| `single-column.pdf` | Two wrapped paragraphs, a line-end hyphen, and a separate header and footer | 1002 |
| `two-columns.pdf` | Left column followed by right column, despite interleaved content-stream instructions | 887 |
| `list-mixed-fonts.pdf` | A hanging list continuation and one line with two typefaces | 929 |
| `rotated-ambiguous.pdf` | Two labeled groups after a 90-degree rotation, with no asserted order between groups | 852 |

The manifest uses the same [Poppler text frame](../../src-tauri/src/pdf_engine/text_edit/poppler.rs)
as the independent text-edit verifier: zero-based page index, display-rotated
MediaBox coordinates in points, origin at the top left, boxes
`[xMin, yMin, xMax, yMax]`. They are enclosing line regions, not pixel-perfect
glyph bounds, and are not the absolute unrotated edit rectangles. Each line
records the readable text, its group and its role. The order array is a
human-authored label, not a prediction from Poppler; it is `null` for the
ambiguous case. The manifest makes no claim about editability or the current
paragraph-grouping algorithm.

`paragraphs::tests_layout` in `src-tauri` checks the paragraph detection
(#169) against these labels: every labelled group must be one selection, in
the labelled reading order, and no candidate of the ambiguous fixture may be
offered as one editable paragraph.

From this directory, regenerate and check with Python 3 and Poppler
(`pdfinfo` and `pdftotext`):

```sh
python3 generate.py
LC_ALL=C python3 -m unittest -v test_layout
```

The generator mirrors the standard fonts and text operators used by the
[source-edit fixture corpus](../source-edit/README.md), but leaves that corpus
and its lopdf/qpdf generator untouched. Generation is deterministic.
The tests check page rotation, enclosing boxes and independent extracted text;
they also reject labels that point to a missing page, leave the page, change
the text, or assert a unique order for the ambiguous fixture.
