import { describe, expect, it } from "vitest";
import { constrainTranslation, paintEdits, paintFrames, paintItems, paintName, paintNames, type NativePaint } from "./nativePaint";
import {
  createHistoryState, editReducer, makeRectObject, makeRedactObject, makeSourceTextObject, type HistoryState,
} from "./editReducer";
import { makeSourceImageObject } from "./sourceImage";
import { toExportDocument } from "./serialize";
import type { SourcePaintObject } from "./types";

const rect = { x: 1, y: 2, w: 42, h: 36 };
it("keeps a full-width rule moving vertically despite horizontal drift, including in a group", () => {
  const clip = { x: 39.75, y: 45.7, w: 532.64, h: 701.3 };
  const rule = { ...clip, y: 390, h: .3 };
  const delta = constrainTranslation(rule, clip, { x: -4, y: 120 });
  expect(delta).toEqual({ x: 0, y: 120 });
  const limit = constrainTranslation({ ...rule, y: 730 }, clip, delta);
  expect(limit.x).toBe(0);
  expect(limit.y).toBeCloseTo(16.7);
  expect(constrainTranslation({ ...rule, x: 39.749 }, clip, { x: 0, y: -99 })).toEqual({ x: 0, y: -99 });
});
const source: NativePaint[] = ["a", "b", "c", "d"].map((locator, i) => ({
  locator, rect, kind: i === 1 ? "text" : "rectangle", stack: i < 3 ? "front" : "other",
  rank: i % 3, fill: i === 1 ? null : "#0044FF",
}));
const initial = paintItems(source, []);
const record: SourcePaintObject = {
  id: "change", pageIndex: 0, rect, kind: "sourcePaint", sourceFingerprint: "file", sourcePageIndex: 0,
  locked: true, artwork: [{ locator: "a", rect: { ...rect, x: 11 } }],
};
const text = makeSourceTextObject("line", 0, { x: 4, y: 50, w: 20, h: 10 }, {
  runId: "line-1", sourceFingerprint: "file", sourcePageIndex: 0, originalText: "a", text: "b", style: {},
});
const image = makeSourceImageObject("photo", 0, { ...rect, x: 101 }, {
  locator: "occurrence-1", sourceFingerprint: "file", sourcePageIndex: 0, move: { x: 100, y: 0 },
});

function artwork(state: HistoryState, object?: SourcePaintObject) {
  return { type: "APPLY_ARTWORK" as const, before: state.present.objects, pageIndex: 0, object };
}

function page(state: HistoryState, changes = [text, image]) {
  return { type: "APPLY_SOURCE_PAGE" as const, before: state.present.objects, pageIndex: 0, changes };
}

describe("source artwork", () => {
  it("keeps paint ranks contiguous, even when displaced text stays byte-for-byte intact", () => {
    const edits = paintEdits(source, initial, "a", { type: "reorder", target: "c", side: "above" })!;
    expect(edits).toEqual([{ locator: "a", rank: 2 }, { locator: "b", rank: 0 }, { locator: "c", rank: 1 }]);
    const changed = paintItems(source, edits);
    expect(changed.map((i) => i.ordinal)).toEqual([2, 3, 1, 4]);
    const blue = paintEdits(source, changed, "c", { type: "style", patch: { fill: "#275ee8" } })!;
    expect(paintEdits(source, paintItems(source, blue), "a", { type: "restore" }))
      .toEqual([{ locator: "c", fill: "#275ee8" }]);
    expect(paintEdits(source, changed, "a", { type: "restore" })).toEqual([]);
  });

  it("cannot cross a barrier, transform an anchor, or bypass locks", () => {
    expect(paintEdits(source, initial, "a", { type: "reorder", target: "d", side: "below" })).toBeNull();
    expect(paintEdits(source, initial, "b", { type: "style", patch: { rect } })).toBeNull();
    const locked = initial.map((i) => ({ ...i, locked: i.locator === "b" }));
    expect(paintEdits(source, locked, "a", { type: "reorder", target: "c", side: "above" })).toBeNull();
    expect(paintEdits(source, initial, "a", { type: "style", patch: { fill: "#0044ff" } })).toEqual([]);
  });

  it("uses one undo step, drops stale proofs, keeps the overlay and never shares mutable export data", () => {
    const objects = [makeRectObject("stamp", 0, rect)];
    const state = createHistoryState({ version: 1, objects, selectedIds: [] });
    const action = { type: "APPLY_ARTWORK" as const, before: state.present.objects, pageIndex: 0, object: record };
    const after = editReducer(state, action);
    expect(editReducer(after, action)).toBe(after);
    expect(editReducer(after, { type: "UNDO" }).present).toEqual(state.present);
    const copy = toExportDocument(after.present);
    expect(copy.objects.map((o) => o.kind)).toEqual(["rect", "sourcePaint"]);
    const exported = copy.objects[1] as SourcePaintObject;
    exported.artwork[0].rect!.x = 12;
    expect((after.present.objects[1] as SourcePaintObject).artwork[0].rect!.x).toBe(11);
  });

  it.each(["artwork first", "text and image first"])("combines edits in either order: %s", (order) => {
    const overlay = makeRectObject("stamp", 0, rect);
    const start = createHistoryState({ version: 1, objects: [overlay], selectedIds: [] });
    const artFirst = order === "artwork first";
    const first = editReducer(start, artFirst ? artwork(start, record) : page(start));
    const next = artFirst ? page(first) : artwork(first, record);
    const combined = editReducer(first, next);
    expect(combined.present.objects).toEqual(artFirst ? [overlay, record, text, image] : [overlay, text, image, record]);
    expect(combined.past).toHaveLength(2);
    const undo = editReducer(combined, { type: "UNDO" });
    expect(undo.present).toEqual(first.present);
    // Even though the contents match again, this is no longer the preview's snapshot.
    expect(editReducer(undo, next)).toBe(undo);
    const redo = editReducer(undo, { type: "REDO" });
    expect(redo.present).toEqual(combined.present);

    const noArt = editReducer(redo, artwork(redo));
    expect(noArt.present.objects).toEqual([overlay, text, image]);
    expect(editReducer(noArt, { type: "UNDO" }).present).toEqual(combined.present);
    const noText = editReducer(redo, page(redo, [image]));
    expect(noText.present.objects).toEqual([overlay, record, image]);
    expect(editReducer(noText, page(noText, [])).present.objects).toEqual([overlay, record]);
    expect(editReducer(redo, page(redo, [text])).present.objects).toEqual([overlay, record, text]);
  });

  it("rejects stale or incompatible source edits on this page only", () => {
    const staleText = { ...text, sourceFingerprint: "old" };
    const wrongImage = { ...image, sourcePageIndex: 1 };
    for (const item of [makeRedactObject("mask", 0, rect), staleText, wrongImage]) {
      const state = createHistoryState({ version: 1, objects: [item], selectedIds: [] });
      const action = artwork(state, record);
      expect(editReducer(state, action)).toBe(state);
      expect(editReducer(state, { ...action, pageIndex: 1, object: { ...record, pageIndex: 1 } }).present.objects)
        .toHaveLength(2);
    }
    const painted = createHistoryState({ version: 1, objects: [record], selectedIds: [] });
    expect(editReducer(painted, page(painted, [staleText, image]))).toBe(painted);
    expect(editReducer(painted, page(painted, [text, wrongImage]))).toBe(painted);
  });
});

describe("native paint anchors", () => {
  const stack: NativePaint[] = [
    source[0], source[1], source[2],
    { ...source[1], kind: "image", locator: "photo", rank: 3 },
    { ...source[1], locator: "label", rank: 4 },
  ];

  it("lets images and shapes pass any layer but never reverses text blocks", () => {
    const layers = [...stack, { ...stack[3], locator: "second-photo", rank: 5 }];
    const items = paintItems(layers, []);
    const ids = items.map((p) => p.locator);
    for (const id of ids) for (const target of ids) for (const side of ["above", "below"] as const) {
      if (id === target) continue;
      const expected = ids.filter((i) => i !== id);
      expected.splice(expected.indexOf(target) + Number(side === "above"), 0, id);
      const result = paintEdits(layers, items, id, { type: "reorder", target, side });
      if (expected.indexOf("b") > expected.indexOf("label")) {
        expect(result).toBeNull();
      } else {
        expect(paintItems(layers, result!).map((i) => i.locator)).toEqual(expected);
      }
    }
  });

  it("can restore the order of a photo over text without losing surrounding shape edits", () => {
    const edits = paintEdits(stack, paintItems(stack, []), "a", { type: "reorder", target: "label", side: "above" })!;
    const moved = paintItems(stack, edits);
    expect(moved.map((i) => i.locator)).toEqual(["b", "c", "photo", "label", "a"]);
    const photo = paintEdits(stack, moved, "photo", { type: "restore" })!;
    const restored = paintItems(stack, photo);
    expect(restored.map((i) => i.locator)).toEqual(["b", "c", "label", "photo", "a"]);
    expect(paintEdits(stack, restored, "a", { type: "style", patch: { fill: "#123456" } }))
      .toContainEqual({ locator: "a", rank: 4, fill: "#123456" });
    expect(paintEdits(stack, moved, "a", { type: "restore" })).toEqual([]);
    const partial = paintEdits(stack, moved, "b", { type: "restore" })!;
    expect(paintItems(stack, partial).map((i) => i.locator)).toEqual(["c", "b", "photo", "label", "a"]);
  });

  it("does not propagate stale text permutations or duplicate ranks through a new colour edit", () => {
    const swap = paintItems(stack, [{ locator: "label", rank: 1 }, { locator: "b", rank: 4 }]);
    const duplicate = paintItems(stack, [{ locator: "label", rank: 3 }]);
    for (const items of [swap, duplicate]) {
      expect(paintEdits(stack, items, "a", { type: "style", patch: { fill: "#123456" } })).toBeNull();
    }
  });

  const photos: NativePaint[] = [
    source[0],
    { ...source[1], kind: "image", members: [image.locator] },
    { ...source[1], kind: "image", locator: "twin", members: ["occurrence-2"], stack: "second", rank: 0 },
  ];
  const paragraph: NativePaint[] = [source[0], { ...source[1], members: [text.runId, "line-2"] }];
  const runs = [{ id: text.runId, rect }, { id: "line-2", rect: { x: 8, y: 25, w: 30, h: 12 } }];

  it("labels anchors with the current nonempty text and the photo's source number", () => {
    const items = paintItems([...paragraph, photos[2]], []);
    const lines = [{ id: text.runId, text: "Original" }, { id: "line-2", text: "Line   two" }];
    const names = (value: string) => paintNames(items, lines, [{ runId: text.runId, text: value }],
      [{ locator: "other" }, { locator: "occurrence-2" }]).map(paintName);
    expect(names("New\ncaption")).toEqual(["Rectangle 1", "New caption", "Image 2"]);
    expect(names("")).toEqual(["Rectangle 1", "Line two", "Image 2"]);
    expect(names("🌑".repeat(240))[1]).toBe("🌑".repeat(80) + "…");
    const removed = paintNames(items, lines, lines.map(({ id }) => ({ runId: id, text: "" })), []);
    expect(removed.map(paintName)).toEqual(["Rectangle 1", "Text 2", "Image 3"]);
    expect(paintEdits([...paragraph, photos[2]], removed, "a", { type: "restore" })).toEqual([]);
  });

  it("matches coincident photos by occurrence, never exporting the moved frame as an artwork edit", () => {
    const items = paintItems(photos, []);
    const frames = paintFrames(items, [], [], [image]);
    expect(frames[1].rect).toEqual(image.rect);
    expect(frames[2]).toBe(items[2]);
    expect(items[1].rect).toEqual(rect);
    expect(paintEdits(photos, frames, "a", { type: "reorder", target: "b", side: "above" }))
      .toEqual([{ locator: "a", rank: 1 }, { locator: "b", rank: 0 }]);
  });

  it("reorders and restores a moved photo across multiple text blocks and another image without moving its frame", () => {
    const layers = [
      { ...photos[1], rank: 0 }, { ...source[1], locator: "title" }, { ...source[1], locator: "caption", rank: 2 },
      { ...photos[2], stack: "front", rank: 3 },
    ];
    const frames = paintFrames(paintItems(layers, []), [], [], [image]);
    const edits = paintEdits(layers, frames, "b", { type: "reorder", target: "twin", side: "above" })!;
    expect(edits).toEqual([{ locator: "b", rank: 3 }, { locator: "title", rank: 0 },
      { locator: "caption", rank: 1 }, { locator: "twin", rank: 2 }]);
    const moved = paintFrames(paintItems(layers, edits), [], [], [image]);
    expect(moved[3].rect).toEqual(image.rect);
    expect(moved[2].rect).toEqual(rect);
    expect(paintEdits(layers, moved, "title", { type: "restore" })).toBeNull();
    expect(paintEdits(layers, moved, "b", { type: "style", patch: { rect } })).toBeNull();
    expect(paintEdits(layers, moved, "b", { type: "restore" })).toEqual([]);
    const deleted = paintFrames(paintItems(layers, edits), [], [],
      [image, { ...image, locator: "occurrence-2", effects: { remove: true } }]);
    expect(paintEdits(layers, deleted, "b", { type: "restore" })).toBeNull();
    expect(paintEdits(layers, deleted, "b", { type: "reorder", target: "title", side: "below" })).toBeNull();
  });

  it("uses the union of changed and untouched lines, dropping emptied lines from the frame", () => {
    const items = paintItems(paragraph, []);
    const frames = paintFrames(items, runs, [text], []);
    expect(frames[1].rect).toEqual({ x: 4, y: 25, w: 34, h: 35 });
    expect(paintEdits(paragraph, frames, "a", { type: "style", patch: { fill: "#ffffff" } }))
      .toEqual([{ locator: "a", fill: "#ffffff" }]);
    const blank = { ...text, text: "" };
    expect(paintFrames(items, runs, [blank], [])[1].rect).toEqual(runs[1].rect);
    const emptied = paintFrames(items, runs, [blank, { ...blank, runId: "line-2" }], []);
    expect(emptied[1]).toEqual({ ...items[1], locked: true });
    expect(paintEdits(paragraph, emptied, "a", { type: "reorder", target: "b", side: "above" })).toBeNull();
  });

  it("retains deleted and unresolved anchors as barriers instead of guessing a frame", () => {
    const items = paintItems(photos, []);
    const removed = paintFrames(items, [], [], [{ ...image, effects: { remove: true } }]);
    expect(removed[1]).toEqual({ ...items[1], locked: true });
    expect(removed[2]).toBe(items[2]);
    expect(paintEdits(photos, removed, "a", { type: "reorder", target: "b", side: "above" })).toBeNull();
    const missing = paintFrames(paintItems(paragraph, []), [], [text], []);
    expect(missing[1]).toMatchObject({ locked: true, rect, rank: 1 });
    const ambiguous = paintItems([
      { ...source[1], rank: 0 }, { ...photos[2], members: [image.locator, "occurrence-2"] },
    ], []);
    expect(paintFrames(ambiguous, runs, [text], [image]).every((p) => p.locked)).toBe(true);
    expect(paintFrames(items, [], [], [])).toBe(items);
  });
});
