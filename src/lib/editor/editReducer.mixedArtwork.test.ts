import { describe, expect, it } from "vitest";
import { createHistoryState, editReducer, makeRectObject, makeRedactObject, makeSourceTextObject } from "./editReducer";
import { makeSourceImageObject } from "./sourceImage";
import type { SourcePaintObject } from "./types";

const rect = { x: 12, y: 20, w: 30, h: 10 };
const source = { sourceFingerprint: "file", sourcePageIndex: 2 };
const text = makeSourceTextObject("text", 0, rect, {
  ...source, runId: "line", originalText: "a", text: "b", style: {},
});
const image = makeSourceImageObject("image", 0, rect, { ...source, locator: "pic", move: { x: 5, y: 0 } });
const paint: SourcePaintObject = {
  ...source, id: "ink", kind: "sourcePaint", pageIndex: 0, rect, locked: true,
  artwork: [{ locator: "box", rect: { ...rect, x: 17 } }],
};
const stamp = makeRectObject("stamp", 0, rect);
const other = { ...paint, id: "other", pageIndex: 1 };
const page = { type: "APPLY_SOURCE_PAGE" as const, pageIndex: 0 };

describe("mixed source artwork history", () => {
  it("commits a grouped shape, text, photo and overlay in one undo step", () => {
    const start = createHistoryState({ version: 1, objects: [stamp, other], selectedIds: ["stamp"] });
    const group = { id: "header", pageIndex: 0, members: ["paint:box", "line", "pic", "added:stamp"] };
    const grouped = editReducer(start, { type: "GROUP", ...group });
    const action = {
      ...page, before: grouped.present.objects, changes: [text, image], artwork: paint,
      offsets: new Map([["stamp", image.move!]]),
    };
    const moved = editReducer(grouped, action);
    expect(moved.past).toHaveLength(grouped.past.length + 1);
    expect(moved.present.objects).toEqual([{ ...stamp, rect: { ...rect, x: 17 } }, other, text, image, paint]);
    expect(moved.present.selectedIds).toEqual(["stamp"]);
    expect(moved.present.groups).toEqual([group]);
    expect((moved.present.objects[4] as SourcePaintObject).artwork[0].rect).not.toBe(paint.artwork[0].rect);
    const undo = editReducer(moved, { type: "UNDO" });
    expect(undo.present).toEqual(grouped.present);
    expect(editReducer(undo, action)).toBe(undo);
    expect(editReducer(undo, { type: "REDO" }).present).toEqual(moved.present);
    expect(editReducer(moved, { type: "GROUP", pageIndex: 0, id: null, members: ["paint:box"] })
      .present.groups).toEqual([]);
  });

  it("keeps omitted edits, replaces only this page's paint and explicitly restores it with null", () => {
    const start = createHistoryState({ version: 1, objects: [paint, other, text], selectedIds: [] });
    const kept = editReducer(start, { ...page, before: start.present.objects, changes: [image] });
    expect(kept.present.objects).toEqual([paint, other, image]);
    const replacement = { ...paint, artwork: [{ locator: "box", fill: "#123456" }] };
    const changed = editReducer(kept, { ...page, before: kept.present.objects, artwork: replacement });
    expect(changed.present.objects).toEqual([other, image, replacement]);
    const restored = editReducer(changed, { ...page, before: changed.present.objects, changes: [text], artwork: null });
    expect(restored.present.objects).toEqual([other, text]);
    expect(editReducer(restored, { ...page, before: restored.present.objects, artwork: null })).toBe(restored);
    expect(editReducer(restored, { type: "UNDO" }).present).toEqual(changed.present);
  });

  it("rejects the whole transaction for invalid artwork, source mismatch, redaction or a missing overlay", () => {
    const start = createHistoryState({ version: 1, objects: [stamp], selectedIds: [] });
    const action = {
      ...page, before: start.present.objects, changes: [text, image], artwork: paint,
      offsets: new Map([["stamp", image.move!]]), frame: { members: ["line"], width: 100 },
    };
    for (const artwork of [{ ...paint, artwork: [] }, { ...paint, pageIndex: 1 },
      { ...paint, sourcePageIndex: 1 }, { ...paint, sourceFingerprint: "wrong" }]) {
      expect(editReducer(start, { ...action, artwork })).toBe(start);
    }
    expect(editReducer(start, { ...action, offsets: new Map([["absent", image.move!]]) })).toBe(start);
    const masked = editReducer(start, { type: "ADD", object: makeRedactObject("mask", 0, rect) });
    expect(editReducer(masked, { ...action, before: masked.present.objects })).toBe(masked);
  });
});
