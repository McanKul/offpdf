import { describe, expect, it } from "vitest";
import type { PageText, TextRun } from "../types";
import contract from "./__fixtures__/text-edit-dto-contract.json";
import { makeSourceTextObject } from "./editReducer";
import { makeSourceImageObject } from "./sourceImage";
import { layoutParagraph } from "./sourceReflow";
import { planBatch } from "./sourceBatch";
import { scaleContext, scaleParagraph, scaledRect, type ScaleAction } from "./sourceScale";
import { sourceBlocks, translation, type Paragraph } from "./sourceBlocks";
import { turnSelection, transformShapes } from "./artworkGroups";
import type { NativePaintItem } from "./nativePaint";

const base = contract.PageText as PageText;
const seed = base.runs[0];
const source = { sourceFingerprint: base.fingerprint, sourcePageIndex: 0 };
const original = { objects: [], images: [], fingerprint: base.fingerprint, pageIndex: 0, sourcePageIndex: 0, duplicate: false };
const first: TextRun = { ...seed, id: "first", metrics: { ...seed.metrics!, effectiveSize: 12 } };
const second: TextRun = { ...first, id: "second", origin: { x: 74, y: 685 },
  rect: { ...first.rect, x: 74, y: 682.5 }, order: 1, line: 1 };
const image = { locator: "pic", movable: true, reason: null, rect: { x: 80, y: 560, w: 48, h: 64 } };
const model = { ...base, runs: [first, second], images: [image] };
const action: ScaleAction = { type: "scale", pivot: { x: 52, y: 720 }, scale: 1.5 };
const blocks = sourceBlocks(model, [], [], false, false);
const paragraph = blocks[0] as Paragraph;

describe("quarter turns of native PDF content", () => {
  it("keeps a paragraph together and removes every transform after four turns", () => {
    let rows = paragraph;
    const pageModel = { ...model, images: [] };
    let objects: typeof original.objects | ReturnType<typeof planBatch>["texts"] = [];
    for (let i = 1; i <= 4; i++) {
      const rotation = { type: "turn" as const, clockwise: true, pivot: { x: 110, y: 680 }, dx: 0, dy: 0 };
      const batch = planBatch({ ...original, objects }, [rows], { type: "turn", rotation, photos: new Map() }, () => "new");
      objects = batch.texts;
      if (i === 4) break;
      expect(objects.map((o) => o.style.turn)).toEqual([i, i]);
      const next = sourceBlocks(pageModel, objects, [], false, false);
      expect(next).toHaveLength(1);
      rows = next[0] as Paragraph;
      expect(translation(rows.lines[1])).toEqual(translation(rows.lines[0]));
    }
    expect(objects).toEqual([]);
  });

  it("retains the turned indent and angle through typing, leading and a style reset", () => {
    const rotation = { type: "turn" as const, clockwise: true, pivot: { x: 110, y: 680 }, dx: 0, dy: 0 };
    const { texts } = planBatch(original, [paragraph], { type: "turn", rotation, photos: new Map() }, () => "a");
    const updated = (objects: typeof texts) => sourceBlocks({ ...model, images: [] }, objects, [], false, false)[0] as Paragraph;
    const rotated = updated(texts);
    expect(() => layoutParagraph(rotated, new Map(), "one")).toThrow(/original line breaks/);
    const { action: replace } = layoutParagraph(rotated, new Map(), "one\ntwo");
    const typed = planBatch({ ...original, objects: texts }, [rotated], replace, () => "b");
    expect(typed.texts.map((o) => o.move)).toEqual(texts.map((o) => o.move));
    const spaced = planBatch({ ...original, objects: typed.texts }, [updated(typed.texts)],
      { type: "format", change: { leading: 21 } }, () => "c");
    expect(spaced.texts[1].move?.x).toBeCloseTo(texts[1].move!.x - 6);
    expect(spaced.texts[1].move?.y).toBeCloseTo(texts[1].move!.y);
    const reset = planBatch({ ...original, objects: spaced.texts }, [updated(spaced.texts)],
      { type: "format", change: { reset: true } }, () => "d");
    expect(reset.texts.map((o) => o.style.turn)).toEqual([1, 1]);
    expect(reset.texts.map((o) => o.move)).toEqual(texts.map((o) => o.move));
  });

  it("slides a turned group onto the page as a unit or refuses it if too wide", () => {
    const shape: NativePaintItem = { locator: "a", stack: "s", rank: 0, kind: "path", changed: false,
      rect: { x: 10, y: 30, w: 10, h: 80 } };
    const page = { x: 10, y: 20, w: 100, h: 100 };
    expect(turnSelection([shape], page, true)).toMatchObject({ dx: 35, dy: 0 });
    expect(turnSelection([shape], { ...page, w: 60 }, false)).toBeNull();
    expect(turnSelection([{ ...shape, locked: true }], page, true)).toBeNull();
  });
});

describe("scale native PDF content about a shared point", () => {
  it("scales baseline differences and indents, preserving one editable paragraph after a second resize", () => {
    expect(paragraph.lines).toHaveLength(2);
    const batch = planBatch(original, blocks, action, () => "id");
    expect(batch.texts.map((o) => o.move)).toEqual([{ x: 10, y: -10 }, { x: 11, y: -17.5 }]);
    expect(batch.texts.map((o) => o.style)).toEqual([{ sizePt: 18 }, { sizePt: 18 }]);
    expect(batch.texts[1].lineOffset).toEqual({ x: 1, y: -7.5 });
    expect(batch.images[0].rect).toEqual({ x: 94, y: 480, w: 72, h: 96 });
    const next = sourceBlocks(model, batch.texts, batch.images, false, false);
    expect(next).toHaveLength(2);
    expect((next[0] as Paragraph).lines.map(translation)).toEqual([{ x: 10, y: -10 }, { x: 10, y: -10 }]);
    const revert = planBatch({ ...original, objects: batch.texts, images: batch.images }, next,
      { ...action, scale: 2 / 3 }, () => "other");
    expect(revert).toMatchObject({ texts: [], images: [] });
  });

  it("keeps rotated baselines, edited characters, tracking and inline styles proportional", () => {
    const edit = makeSourceTextObject("edit", 0, first.rect, { ...source, runId: first.id, originalText: first.text,
      text: "New\nText", move: { x: 2, y: 6 }, style: { sizePt: 14, letterSpacingPt: 1, lineHeightPt: 22,
        spans: [{ start: 0, end: 2, sizePt: 16, fill: "#ff0000", fontKey: "f7-0" }] } });
    const vertical = { ...first, dir: { x: 0, y: 1 } };
    const [row] = scaleParagraph({ ...paragraph, lines: [{ run: vertical, edit }] }, action);
    expect(row.move).toEqual({ x: 13, y: -1 });
    expect(row.style).toEqual({ sizePt: 21, letterSpacingPt: 1.5, lineHeightPt: 33,
      spans: [{ start: 0, end: 2, sizePt: 24, fill: "#ff0000", fontKey: "f7-0" }] });
    expect(edit.style.spans![0].sizePt).toBe(16);
  });

  it("preserves image replacement and crop, and never applies geometry to a different occurrence", () => {
    const effects = { crop: { x: 0.2, y: 0.1, w: 0.7, h: 0.8 },
      replacement: { path: "local.png", sha256: "a".repeat(64) }, flipX: true };
    const photo = makeSourceImageObject("photo", 0, image.rect, { ...source, locator: "pic", effects });
    const pictures = sourceBlocks({ ...model, runs: [], images: [image, { ...image, locator: "other" }] },
      [], [photo], false, false);
    const result = planBatch({ ...original, images: [photo] }, [pictures[0]], action, () => "id");
    expect(result.images).toHaveLength(1);
    expect(result.images[0]).toMatchObject({ id: "photo", locator: "pic", effects, size: { w: 72, h: 96 } });
    expect(() => planBatch(original, [pictures[1]], { ...action, scale: 0.01 }, () => "id")).toThrow(/1 pt/);
  });

  it("retains order, stroke and a zero-height line without inventing thickness", () => {
    const path: NativePaintItem = { kind: "line", locator: "p", stack: "s", rank: 0, changed: true,
      rect: { x: 44, y: 700, w: 80, h: 0 } };
    const edit = { locator: "p", rank: 1, stroke: "#ff0000" };
    expect(transformShapes([path], [edit], new Map([["p", path]]), action))
      .toEqual([{ ...edit, rect: { x: 40, y: 690, w: 120, h: 0 } }]);
  });

  it("guards unsupported fonts and partially selected paragraph frames", () => {
    const frame = { width: 190, pageIndex: 0, members: [first.id, second.id] };
    expect(scaleContext(blocks, [frame], 0).frames).toEqual([frame]);
    const partial = { ...paragraph, lines: [paragraph.lines[0]] };
    expect(scaleContext([partial], [frame], 0).hint).toMatch(/whole paragraph/);
    expect(scaleContext([partial], [frame], 1).hint).toBeUndefined();
    const fixed = { ...first, style: { ...first.style!, sizeChangeable: false } };
    expect(scaleContext([{ ...partial, lines: [{ run: fixed }] }], [], 0).hint).toMatch(/fixed/);
    expect(() => scaledRect(image.rect, { ...action, scale: Infinity })).toThrow();
    expect(() => planBatch(original, blocks, { ...action, scale: 13 }, () => "id")).toThrow(/144/);
  });
});
