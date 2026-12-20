import { describe, expect, it } from "vitest";
import type { PageText, TextPreview, TextRun } from "../types";
import contract from "./__fixtures__/text-edit-dto-contract.json";
import { createHistoryState, editReducer, makeRectObject } from "./editReducer";
import { fontsByKey, toTextEditIn } from "./sourceText";
import { draftMarks, rebaseMarks } from "./inlineStyle";
import { layoutParagraph, visualRows } from "./sourceReflow";
import { columnAxis, pdfDragDelta, resizeColumn } from "./paragraphGeometry";
import { guideIndex, snapColumn } from "./smartGuides";
import { blockText, fitParagraph, selectedParagraph, sourceBlocks, type Paragraph } from "./sourceBlocks";
import { planBatch, verifyBatch } from "./sourceBatch";
import { formatLine, lineOffsets, selectionStyle } from "./sourceFormat";
import { imageEditsSignature, resizeImageBox, toImageEditIn } from "./sourceImage";
import { cloneObject, toExportDocument } from "./serialize";
import { displayedSize, makeMapping, pdfRectToViewport, viewportRectToPdf } from "./coords";

const base = contract.PageText as PageText;
const fixture = base.runs[0];
function row(id: string, x: number, y: number, text = "Invoice"): TextRun {
  return {
    ...fixture, id, text, order: Number(id), origin: { x, y },
    rect: { ...fixture.rect, x, y: y - 2, w: 42 },
    metrics: { ...fixture.metrics!, originalWidth: 42, effectiveSize: 12, tfSize: 12 },
  };
}
const one = row("1", 36, 410);
const two = row("2", 36, 395);
const image = { rect: { x: 38, y: 250, w: 80, h: 84 }, locator: "pic", movable: true, reason: null };
const model: PageText = { ...base, runs: [one, two], images: [image] };
const source = { pageIndex: 0, sourcePageIndex: 0, fingerprint: base.fingerprint, duplicate: false, objects: [], images: [] };
const blocks = sourceBlocks(model, [], [], false, false);
const paragraph = blocks[0] as Paragraph;
const fonts = fontsByKey(model.fonts);
const delta = { x: 31, y: -14 };
let seq = 0;
const id = () => String(++seq);

describe("native paragraph reflow", () => {
  const text = "Invoice Invoice Invoice Invoice";
  const frame = { members: ["1", "2"], width: 120 };

  it.each([0, 90, 180, 270] as const)("keeps the far edge of the paragraph fixed at %i°", (rotate) => {
    const geometry = { pageIndex: 0, box: { x: -32, y: 15, w: 620, h: 740 }, rotate };
    const size = displayedSize(geometry);
    const mapping = makeMapping(geometry, size.w * 2, size.h * 2);
    const box = pdfRectToViewport(paragraph.rect, mapping);
    const axis = columnAxis(paragraph, mapping)!;
    expect(axis.axis).toBe(rotate % 180 ? "y" : "x");
    for (const low of [true, false]) {
      const dx = low ? -28 : 28;
      const adjusted = resizeColumn(paragraph, mapping, null, box, { ...axis, low }, dx, dx);
      const result = viewportRectToPdf(adjusted.next, mapping);
      const movesStart = axis.forward === low;
      expect(adjusted.width).toBeCloseTo(paragraph.rect.w + 14);
      expect(result.x).toBeCloseTo(paragraph.rect.x - (movesStart ? 14 : 0));
      expect(adjusted.delta.x).toBeCloseTo(movesStart ? -14 : 0);
      expect(adjusted.delta.y).toBeCloseTo(0);
      const delta = pdfDragDelta(mapping, adjusted.next.x - box.x, adjusted.next.y - box.y);
      const moved = pdfRectToViewport({ ...paragraph.rect, x: paragraph.rect.x + delta.x, y: paragraph.rect.y + delta.y }, mapping);
      expect(moved.x).toBeCloseTo(adjusted.next.x);
      expect(moved.y).toBeCloseTo(adjusted.next.y);
    }
  });

  it("re-evaluates the line limit at the proposed location rather than the original column", () => {
    const restricted = { ...paragraph, lines: paragraph.lines.map(({ run }) => ({
      run: { ...run, metrics: { ...run.metrics!, visibleExtent: 350, nextObstacle: 42 } },
    })) };
    expect(layoutParagraph(restricted, fonts, "Invoice Invoice", 120).rows).toEqual(["Invoice", "Invoice"]);
    const moved = layoutParagraph(restricted, fonts, "Invoice Invoice", 120, { x: 5, y: -90 });
    expect(moved.rows).toEqual(["Invoice Invoice", ""]);
    expect(layoutParagraph(restricted, fonts, "Invoice Invoice", 120, { x: 305, y: -90 }).rows)
      .toEqual(["Invoice", "Invoice"]);
  });

  it("follows an inline selection across source and continuation lines, widening and moving", () => {
    const ink = { fill: "#1c4fb8" };
    const marks = [{ start: 3, end: 19, ...ink }];
    const { action } = layoutParagraph(paragraph, fonts, text, 43, undefined, marks);
    expect(action.spans).toEqual([
      [{ start: 3, end: 7, ...ink }],
      [{ start: 0, end: 7, ...ink }, { start: 8, end: 11, ...ink }],
    ]);
    const batch = planBatch(source, [paragraph], action, id);
    const next = sourceBlocks(model, batch.texts, [], false, false)[0] as Paragraph;
    const moved = planBatch({ ...source, objects: batch.texts }, [next], { type: "move", delta }, id);
    expect(moved.texts.map((o) => toTextEditIn(o).style.spans)).toEqual(action.spans);
    expect(layoutParagraph(next, fonts, blockText(next), 110).action.spans?.[1])
      .toEqual([{ start: 0, end: 3, ...ink }]);
    const cleared = layoutParagraph(next, fonts, blockText(next), undefined, undefined, []);
    expect(planBatch({ ...source, objects: batch.texts }, [next], cleared.action, id).texts
      .every((o) => !o.style.spans)).toBe(true);
    expect(formatLine(next.lines[0], { fill: "#ff0000" }).spans).toBeUndefined();
    expect(formatLine(next.lines[0], { sizePt: 17 }).spans).toEqual(action.spans?.[0]);
  });

  it("does not request a phantom preview when a selection already uses that style", () => {
    const { action } = layoutParagraph(paragraph, fonts, blockText(paragraph), undefined, undefined,
      [{ start: 0, end: 7, sizePt: one.metrics!.effectiveSize, fill: one.style!.fill! }]);
    expect(planBatch(source, [paragraph], action, id).texts).toEqual([]);
  });

  it("measures the chosen word size and rejects impossible sizes before IPC", () => {
    const size = (sizePt: number) => [{ start: 8, end: 15, sizePt }];
    expect(layoutParagraph(paragraph, fonts, "Invoice Invoice", 96).rows[0]).toBe("Invoice Invoice");
    expect(layoutParagraph(paragraph, fonts, "Invoice Invoice", 96, undefined, size(18)).rows)
      .toEqual(["Invoice", "Invoice"]);
    expect(() => layoutParagraph(paragraph, fonts, text, 70, undefined, size(24))).toThrow(/wider/);
    expect(() => layoutParagraph(paragraph, fonts, text, undefined, undefined, size(NaN))).toThrow(/Size/);
  });

  it("opens the gap for larger type once, then restores the original baseline and leading", () => {
    const enlarged = [{ start: 0, end: text.length, sizePt: 18, fill: "#1c4fb8" }];
    const { action } = layoutParagraph(paragraph, fonts, text, 70, undefined, enlarged);
    const batch = planBatch(source, [paragraph], action, id);
    expect(batch.texts[1]).toMatchObject({
      move: { x: 0, y: -7.5 }, style: { lineHeightPt: 22.5 }, autoDropPt: 7.5, autoLeadingPt: 7.5,
    });
    const current = sourceBlocks(model, batch.texts, [], false, false)[0] as Paragraph;
    const replay = layoutParagraph(current, fonts, blockText(current), 70).action;
    const same = planBatch({ ...source, objects: batch.texts }, [current], replay, id);
    expect(same.texts.map((t) => toTextEditIn(t))).toEqual(batch.texts.map((t) => toTextEditIn(t)));
    const reset = layoutParagraph(current, fonts, blockText(current), 43, undefined, []).action;
    const cleared = planBatch({ ...source, objects: batch.texts }, [current], reset, id);
    const tail = cleared.texts.find((t) => t.runId === "2");
    expect(tail?.style.lineHeightPt).toBe(15);
    expect(tail?.move).toBeUndefined();
    const exported = toExportDocument({ ...createHistoryState().present, objects: batch.texts });
    expect(exported.objects[1]).not.toHaveProperty("autoDropPt");
    expect(exported.objects[1]).not.toHaveProperty("autoLeadingPt");
  });

  it("does not bake an automatic gap into the paragraph when wrapping again from two rows", () => {
    const enlarged = [{ start: 0, end: 15, sizePt: 18 }];
    const { action } = layoutParagraph(paragraph, fonts, "Invoice Invoice", 70, undefined, enlarged);
    const batch = planBatch(source, [paragraph], action, id);
    expect(batch.texts[1].style.lineHeightPt).toBeUndefined();
    const current = sourceBlocks(model, batch.texts, [], false, false)[0] as Paragraph;
    const reset = layoutParagraph(current, fonts, text, 43, undefined, []).action;
    const cleared = planBatch({ ...source, objects: batch.texts }, [current], reset, id);
    expect(cleared.texts.find((t) => t.runId === "2")?.style.lineHeightPt).toBe(15);
  });

  it("keeps a fully selected phrase formatted across source and extra line breaks", () => {
    const ink = { fill: "#1c4fb8", sizePt: 18 };
    const marks = [{ start: 0, end: text.length, ...ink }];
    const { action } = layoutParagraph(paragraph, fonts, text, 70, undefined, marks);
    const batch = planBatch(source, [paragraph], action, id);
    const current = sourceBlocks(model, batch.texts, [], false, false)[0] as Paragraph;
    expect(draftMarks(current)).toEqual(marks);
    const before = blockText(current), after = "İzmir güneşi";
    expect(rebaseMarks(draftMarks(current), before, after, { anchor: 0, head: before.length }))
      .toEqual([{ start: 0, end: after.length, ...ink }]);
  });

  it("splits real text and rejoins it without keeping hidden continuation rows", () => {
    const { action, rows } = layoutParagraph(paragraph, fonts, text, 43);
    expect(rows).toEqual(Array(4).fill("Invoice"));
    expect(action.lines).toEqual(["Invoice", "Invoice\nInvoice\nInvoice"]);
    const wrapped = planBatch(source, [paragraph], action, id);
    expect(wrapped.texts).toHaveLength(1);
    expect(toTextEditIn(wrapped.texts[0])).toMatchObject({
      runId: "2", text: action.lines[1], style: { lineHeightPt: 15 },
    });
    const next = sourceBlocks(model, wrapped.texts, [], false, false)[0] as Paragraph;
    expect(visualRows(next)).toBe(4);
    // The contract fixture has another object 120.5 pt along the line.
    expect(layoutParagraph(next, fonts, blockText(next), 210).action.lines)
      .toEqual(["Invoice Invoice", "Invoice Invoice"]);
    const clear = { ...next, lines: next.lines.map((line) => ({
      ...line, run: { ...line.run, metrics: { ...line.run.metrics!, nextObstacle: null } },
    })) };
    const wide = layoutParagraph(clear, fonts, blockText(clear), 210);
    expect(wide.action.lines).toEqual([text, ""]);
    const compact = planBatch({ ...source, objects: wrapped.texts }, [next], wide.action, id);
    expect(compact.texts.every((o) => o.style.lineHeightPt === undefined)).toBe(true);
    expect(visualRows(sourceBlocks(model, compact.texts, [], false, false)[0] as Paragraph)).toBe(1);
  });

  it("moves a left-edge resize as one unit, including every newly added row", () => {
    const { action } = layoutParagraph(paragraph, fonts, text, 43, delta);
    const next = planBatch(source, [paragraph], action, id);
    expect(next.texts.map((o) => o.move)).toEqual([delta, delta]);
    expect(next.texts[1].style.lineHeightPt).toBe(15);
    expect(() => planBatch(source, [paragraph], { ...action, width: NaN }, id)).toThrow(/width/);
    expect(() => layoutParagraph(paragraph, fonts, "a\nb\n\nc")).toThrow(/empty/);
    expect(() => layoutParagraph(paragraph, fonts, Array(34).fill("A").join("\n"))).toThrow(/33/);
  });

  it("keeps a width-only resize in undo history, not in the PDF or in another paragraph", () => {
    const initial = createHistoryState();
    const state = editReducer(initial, { type: "APPLY_SOURCE_PAGE", pageIndex: 0,
      before: initial.present.objects, frame });
    expect(state.present.objects).toEqual([]);
    expect(toExportDocument(state.present)).not.toHaveProperty("frames");
    const render = (split: boolean) => sourceBlocks(model, [], [], split, false, undefined, state.present.frames);
    expect(render(false)[0].rect.w).toBe(120);
    expect(render(true)[0].rect.w).toBe(one.rect.w);
    const undone = editReducer(state, { type: "UNDO" });
    expect(undone.present).toEqual(initial.present);
    expect(editReducer(undone, { type: "REDO" }).present).toEqual(state.present);
  });

  it("snaps only the dragged edge on horizontal and rotated pages", () => {
    const box = { x: 10, y: 20, w: 90, h: 70 };
    const index = guideIndex(300, 400, [{ x: 120, y: 40, w: 30, h: 10 }]);
    expect(snapColumn(index, box, "x", false, 18, 300, 10).next).toEqual({ ...box, w: 110 });
    expect(snapColumn(index, box, "y", true, 19, 400, 10).next).toEqual({ ...box, y: 40, h: 50 });
    expect(snapColumn(null, box, "x", true, 500, 300, 10).next).toEqual({ ...box, x: 90, w: 10 });
  });
});

describe("native paragraph typography", () => {
  it("preserves mixed attributes and rejects unsupported or invalid selections as a whole", () => {
    const styled = planBatch(source, [paragraph], { type: "format", change: { bold: true } }, id);
    const mixed = sourceBlocks(model, [styled.texts[1]], [], false, false)[0] as Paragraph;
    expect(selectionStyle([mixed])?.bold).toBeUndefined();
    expect(mixed.lines.map((l) => formatLine(l, { fill: "#111111" }).face)).toEqual([undefined, "bold"]);
    expect(() => formatLine(mixed.lines[1], { italic: true })).toThrow();
    for (const change of [{ sizePt: Infinity }, { letterSpacingPt: -10 }, { fill: "red" }]) {
      expect(() => planBatch(source, [paragraph], { type: "format", change }, id)).toThrow();
    }
    expect(() => planBatch(source, blocks, { type: "format", change: { bold: true } }, id)).toThrow(/only PDF text/);
  });

  it("keeps one draggable paragraph, with the real displacement but no layout metadata in the PDF", () => {
    const type = planBatch(source, [paragraph], { type: "format",
      change: { sizePt: 24, fill: "#1C4FB8", letterSpacingPt: 0.25 } }, id);
    expect(type.texts[0].move).toBeUndefined();
    expect(type.texts[1]).toMatchObject({ move: { x: 0, y: -15 }, lineOffset: { x: 0, y: -15 } });
    expect(type.texts.every((o) => o.text === "Invoice" && o.style.fill === "#1c4fb8")).toBe(true);
    const resized = sourceBlocks(model, type.texts, [], false, false)[0] as Paragraph;
    expect(resized.lines).toHaveLength(2);
    expect(selectionStyle([resized])).toMatchObject({ size: 24, leading: 30, spacing: 0.25 });
    const moved = planBatch({ ...source, objects: type.texts }, [resized], { type: "move", delta }, id);
    const exported = toExportDocument({ version: 1, selectedIds: [], objects: moved.texts });
    expect(exported.objects[1]).toMatchObject({ move: { x: 31, y: -29 } });
    expect(exported.objects[1]).not.toHaveProperty("lineOffset");
    const dragged = sourceBlocks(model, moved.texts, [], false, false)[0] as Paragraph;
    expect(dragged.lines).toHaveLength(2);
    const reset = planBatch({ ...source, objects: moved.texts }, [dragged], { type: "format", change: { reset: true } }, id);
    expect(reset.texts.map((o) => [o.move, o.style])).toEqual([[delta, {}], [delta, {}]]);
  });

  it("applies leading perpendicular to the original baseline and never accumulates rounding", () => {
    const rotated = { ...paragraph, lines: paragraph.lines.map(({ run }, i) => ({
      run: { ...run, origin: { x: 50 + 15 * i, y: 120 }, dir: { x: 0, y: 1 } },
    })) };
    expect(lineOffsets(rotated, { leading: 21 })[1]).toEqual({ x: 6, y: -0 });
    expect(() => lineOffsets(rotated, { leading: NaN })).toThrow(/line spacing/i);
    expect(() => lineOffsets(rotated, { leading: 2, sizePt: 20 })).toThrow(/overlap/i);
    expect(() => lineOffsets(rotated, { sizePt: NaN })).toThrow(/size must/i);
    expect(lineOffsets(rotated, { sizePt: 12 })).toEqual([undefined, undefined]);
  });
});

describe("native source blocks", () => {
  it("groups columns independently of interleaved stream order; leaves headings and footer separate", () => {
    const runs = [row("0", 36, 453), one, row("3", 195, 410), two, row("4", 195, 395), row("5", 36, 30)];
    const found = sourceBlocks({ ...model, runs, images: [] }, [], [], false, false);
    expect(found.map((b) => b.kind === "text" && b.lines.map((l) => l.run.id)))
      .toEqual([["0"], ["1", "2"], ["3", "4"], ["5"]]);
    expect(sourceBlocks(model, [], [], true, false)).toHaveLength(3);
    expect(paragraph.rect).toEqual({ x: 36, y: 393, w: 42, h: 26.5 });
  });

  it("respects PDF layer identities, even when two groups have the same label", () => {
    const layers = [{ name: "Title", members: ["1", "pic"] }, { name: "Title", members: ["2"] }];
    const found = sourceBlocks({ ...model, layers }, [], [], false, false);
    expect(found.map((b) => b.layer?.id)).toEqual(["0", "1", "0"]);
    expect(selectedParagraph(found.slice(0, 2))).toBeNull();
  });

  it("can edit explicitly selected indented lines together, but not different columns or images", () => {
    const lines = sourceBlocks({ ...model, runs: [one, row("2", 54, 395), row("3", 250, 380)] },
      [], [], false, false);
    expect(selectedParagraph([lines[1], lines[0]])?.lines.map((l) => l.run.id)).toEqual(["1", "2"]);
    expect(selectedParagraph([lines[0], lines[2]])).toBeNull();
    expect(selectedParagraph([lines[0], lines[3]])).toBeNull();
    expect(selectedParagraph([lines[0], { ...lines[1], locked: "locked" }])).toBeNull();
  });

  it("does not merge lists, a different font, hidden content, or a refused fragment", () => {
    for (const tail of [
      { ...two, text: "2. Carry a map" },
      { ...two, metrics: { ...two.metrics!, surface: ["other"] } },
      { ...two, editable: false, reason: "NESTED_FORM" as const, metrics: null },
    ]) expect(sourceBlocks({ ...model, runs: [one, tail] }, [], [], false, false)).toHaveLength(3);
    const hidden = { ...two, editable: false, reason: "OPTIONAL_CONTENT" as const };
    expect(sourceBlocks({ ...model, runs: [one, hidden], images: [{ ...image, movable: false, reason: "OPTIONAL_CONTENT" }] },
      [], [], false, false).map((b) => b.key)).toEqual(["1"]);
  });

  it("preserves exact breaks; reflow uses glyph advances and rejects overflow without truncation", () => {
    expect(blockText(paragraph)).toBe("Invoice\nInvoice");
    expect(fitParagraph(paragraph, "First\r\nRow", fonts)).toEqual(["First", "Row"]);
    expect(fitParagraph(paragraph, "Invoice Invoice", fonts, 43)).toEqual(["Invoice", "Invoice"]);
    expect(fitParagraph(paragraph, "A  B", fonts, 150)).toEqual(["A  B", ""]);
    expect(fitParagraph(paragraph, "Invoice", fonts)).toEqual(["Invoice", ""]);
    expect(() => fitParagraph(paragraph, "1\n2\n3", fonts)).toThrow(/more than 2/);
    expect(() => fitParagraph(paragraph, "Invoice Invoice Invoice", fonts, 43)).toThrow(/more than/);
    expect(() => fitParagraph(paragraph, "Invoice", fonts, 4)).toThrow(/wider/);
  });
});

describe("image placement without resampling", () => {
  const rect = { ...image.rect, w: 160, h: 168 };
  const size = { w: rect.w, h: rect.h };
  const resize = planBatch(source, [blocks[1]], { type: "resize", rect }, id);
  const object = resize.images[0];
  const page = { ...source, images: resize.images };
  const visible = sourceBlocks(model, [], resize.images, false, false)[1];

  it("includes a size-only change in preview, history, cache and export", () => {
    expect(object.move).toBeUndefined();
    expect(toImageEditIn(object)).toEqual({ locator: "pic", move: { x: 0, y: 0 }, size });
    const copy = cloneObject(object);
    expect(copy).toEqual(object);
    expect(copy.kind === "sourceImage" && copy.size).not.toBe(object.size);
    expect(imageEditsSignature([object])).not.toEqual(imageEditsSignature([{ ...object, size: undefined }]));
    expect(toExportDocument({ version: 1, objects: [object], selectedIds: [] }).objects[0])
      .toMatchObject({ kind: "sourceImage", locator: "pic", size });
    expect(visible.rect).toEqual(rect);
    const moved = planBatch(page, [visible], { type: "move", delta }, id);
    expect(moved.images).toEqual([{ ...object, move: delta, rect: { ...rect, x: 69, y: 236 } }]);
    expect(planBatch(page, [visible], { type: "resize", rect: image.rect }, id).images).toEqual([]);
    expect(planBatch(page, [visible], { type: "restore" }, id).images).toEqual([]);
  });

  it("rejects stale previews, invalid numbers, and multi-object resizes", () => {
    const verdict = { runId: "pic", ok: true, code: null, detail: null, reason: null, chars: [],
      face: null, field: null, newRect: image.rect, deltaPt: 0, caretOffsets: null };
    const preview = { pagePdf: "pdf", pageProblem: null, warnings: [], verdicts: [verdict] };
    expect(() => verifyBatch(resize, preview)).toThrow(/requested size/);
    expect(verifyBatch(resize, { ...preview, verdicts: [{ ...verdict, newRect: rect }] })).toEqual(resize);
    for (const w of [0, -1, NaN, Infinity]) {
      expect(() => planBatch(source, [blocks[1]], { type: "resize", rect: { ...rect, w } }, id)).toThrow();
    }
    expect(() => planBatch(source, blocks, { type: "resize", rect }, id)).toThrow();
  });

  it.each([0, 90, 180, 270] as const)("anchors all four corners on %i° cropped pages", (rotate) => {
    const geometry = { pageIndex: 0, box: { x: -20, y: 40, w: 610, h: 740 }, rotate };
    const dims = displayedSize(geometry);
    const page = { w: dims.w * 1.75, h: dims.h * 1.75 };
    const mapping = makeMapping(geometry, page.w, page.h);
    const start = pdfRectToViewport(image.rect, mapping);
    for (const corner of ["nw", "ne", "se", "sw"] as const) {
      const west = corner.endsWith("w"), north = corner.startsWith("n");
      const scaled = resizeImageBox(start, corner, west ? -1500 : 1500, north ? -200 : 200, page, true);
      expect(scaled.w / scaled.h).toBeCloseTo(start.w / start.h);
      expect(west ? scaled.x + scaled.w : scaled.x).toBeCloseTo(west ? start.x + start.w : start.x);
      expect(north ? scaled.y + scaled.h : scaled.y).toBeCloseTo(north ? start.y + start.h : start.y);
      expect(scaled.x).toBeGreaterThanOrEqual(-1e-6);
      expect(scaled.y).toBeGreaterThanOrEqual(-1e-6);
      expect(scaled.x + scaled.w).toBeLessThanOrEqual(page.w + 1e-6);
      expect(scaled.y + scaled.h).toBeLessThanOrEqual(page.h + 1e-6);
      const back = viewportRectToPdf(scaled, mapping);
      expect(back.w / back.h).toBeCloseTo(80 / 84);
      expect(resizeImageBox(start, corner, west ? 900 : -900, 0, page, false, 2))
        .toMatchObject({ w: 2, h: start.h });
    }
  });
});

describe("a native page transaction", () => {
  const batch = planBatch(source, blocks, { type: "move", delta }, id);
  it("keeps IDs, displacements and untouched images when editing after a move", () => {
    const moved = sourceBlocks(model, batch.texts, batch.images, false, false);
    const page = { ...source, objects: batch.texts, images: batch.images };
    const result = planBatch(page, [moved[0]], { type: "replace", lines: ["New", "Text"] }, id);
    expect(result.texts.map((o) => o.id)).toEqual(batch.texts.map((o) => o.id));
    expect(result.texts.map((o) => o.move)).toEqual([delta, delta]);
    expect(result.images).toEqual(batch.images);
    expect(planBatch(page, moved, { type: "restore" }, id)).toEqual({ texts: [], images: [] });
    expect(planBatch(page, moved, { type: "move", delta: { x: -31, y: 14 } }, id))
      .toEqual({ texts: [], images: [] });
    expect(() => planBatch({ ...page, duplicate: true }, moved, { type: "move", delta }, id)).toThrow();
  });

  it("refuses missing results, renderer errors, and a single failed member", () => {
    const preview: TextPreview = {
      pagePdf: "JVBERg==", pageProblem: null, warnings: [],
      verdicts: [...batch.texts, ...batch.images].map((item) => ({
        runId: item.kind === "sourceImage" ? item.locator : item.runId,
        ok: true, code: null, detail: null, reason: null, chars: [], face: null, field: null,
        newRect: item.rect, deltaPt: 0, caretOffsets: null,
      })),
    };
    expect(verifyBatch(batch, preview).texts[0].rect).toEqual(batch.texts[0].rect);
    expect(() => verifyBatch(batch, { ...preview, pagePdf: null })).toThrow();
    expect(() => verifyBatch(batch, { ...preview, verdicts: preview.verdicts.slice(1) })).toThrow();
    preview.verdicts[1].ok = false;
    expect(() => verifyBatch(batch, preview)).toThrow();
  });

  it("commits all members in one undo, keeps overlays and rejects a late response", () => {
    const overlay = makeRectObject("shape", 0, image.rect);
    const other = { ...batch.texts[0], id: "other", pageIndex: 1 };
    const initial = editReducer(createHistoryState(), { type: "HYDRATE", objects: [overlay, other] });
    const action = {
      type: "APPLY_SOURCE_PAGE" as const, pageIndex: 0, before: initial.present.objects,
      changes: [...batch.texts, ...batch.images],
    };
    const next = editReducer(initial, action);
    expect(next.present.objects).toHaveLength(5);
    expect(next.present.objects.slice(0, 2)).toEqual([overlay, other]);
    expect(next.past).toHaveLength(1);
    expect(editReducer(next, action)).toBe(next);
    const undo = editReducer(next, { type: "UNDO" });
    expect(undo.present.objects).toEqual(initial.present.objects);
    expect(editReducer(undo, { type: "REDO" }).present.objects).toEqual(next.present.objects);
  });
});
