import { describe, expect, it, vi } from "vitest";
import { artworkCopy, materializeArtwork } from "./artworkClipboard";
import { artworkSelection, transformShapes } from "./artworkGroups";
import { createHistoryState, editReducer, makeImageObject } from "./editReducer";
import { paintEdits, paintItems, type NativePaint } from "./nativePaint";
import { cloneObject, toExportDocument } from "./serialize";
import type { SourcePaintObject, VectorObject, VectorPath } from "./types";
import { changeSegment, moveNode, pathNodes, sameNode } from "./vectorNodes";
import { validPath, VECTOR_LIMIT } from "./vectorPath";

const rect = { x: 40, y: 80, w: 64, h: 32 };
const loop: VectorPath = {
  commands: [
    [0, .25, .25], [2, .25, 0, .5, 0, .75, .25],
    [2, 1, .5, .25, .75, .25, .25], [3],
  ],
  dash: [3, 2], dashOffset: 1, evenOdd: true, lineCap: 2, lineJoin: 1,
};
const vector = (id: string, path = loop): VectorObject =>
  ({ kind: "vector", id, pageIndex: 0, rect, path, stroke: "#004466", strokeWidth: 2 });
const polyline = (length: number): VectorPath => ({
  commands: Array.from({ length }, (_, i) => [i ? 1 : 0, i % 2, i / length]),
});

describe("vector control points", () => {
  it("links coincident endpoints only at a closed seam, moving both adjacent handles", () => {
    const { nodes, linked } = pathNodes(loop);
    expect(nodes.filter((n) => !n.control)).toHaveLength(3);
    expect(nodes.filter((n) => n.control).map((n) => n.base)).toEqual([
      { row: 0, col: 1 }, { row: 1, col: 5 }, { row: 1, col: 5 }, { row: 2, col: 5 },
    ]);
    expect(linked).toEqual(new Map([[0, 2], [2, 0]]));
    const to = { x: .5, y: .375 };
    const moved = moveNode(loop, { row: 0, col: 1 }, to);
    expect(moved).toEqual(moveNode(loop, { row: 2, col: 5 }, to));
    expect(moved.commands).toEqual([
      [0, .5, .375], [2, .5, .125, .5, 0, .75, .25],
      [2, 1, .5, .5, .875, .5, .375], [3],
    ]);
    expect(pathNodes({ commands: loop.commands.slice(0, -1) }).linked.size).toBe(0);
    expect(loop.commands[0]).toEqual([0, .25, .25]);
  });

  it("clamps handles independently, detaches them on request, and ignores stale or non-finite input", () => {
    const joint = { row: 1, col: 5 };
    const to = { x: 1.5, y: .5 };
    const moved = moveNode(loop, joint, to);
    expect(moved.commands[1]).toEqual([2, .25, 0, .75, .25, 1, .5]);
    expect(moved.commands[2]).toEqual([2, 1, .75, .25, .75, .25, .25]);
    const detached = moveNode(loop, joint, to, true);
    expect(detached.commands[1]).toEqual([2, .25, 0, .5, 0, 1, .5]);
    expect(detached.commands[2]).toEqual(loop.commands[2]);
    const handle = { row: 1, col: 3 };
    expect(sameNode(joint, handle)).toBe(false);
    const bent = moveNode(loop, handle, { x: -1, y: 2 });
    expect(bent.commands[1]).toEqual([2, .25, 0, 0, 1, .75, .25]);
    expect(bent.commands[2]).toEqual(loop.commands[2]);
    expect(moveNode(loop, joint, { x: .75, y: .25 })).toBe(loop);
    expect(moveNode(loop, { row: 3, col: 1 }, to)).toBe(loop);
    expect(moveNode(loop, joint, { x: NaN, y: 0 })).toBe(loop);
    expect(moveNode(loop, joint, { x: 0, y: Infinity })).toBe(loop);
  });

  it("resumes at the most recent move-to after closing a subpath", () => {
    const path = { commands: [[0, 0, 0], [1, 1, 1], [3], [0, .25, .75], [1, .75, .75], [3],
      [2, .5, 1, 1, 1, 1, 0]] };
    expect(pathNodes(path).nodes.find((n) => n.control)?.base).toEqual({ row: 3, col: 1 });
    expect(changeSegment(path, 6, "split")!.commands[6].slice(1, 3)).toEqual([.375, .875]);
    const straight = changeSegment(path, 6, "line")!;
    expect(changeSegment(straight, 6, "split")!.commands[6]).toEqual([1, .625, .375]);
    expect(changeSegment(path, 4, "remove")).toBeNull();
  });

  it("splits a cubic without changing its parametrized outline or pen", () => {
    const split = changeSegment(loop, 1, "split")!;
    expect(split).toEqual({ ...loop, commands: expect.any(Array) });
    expect(split.commands.slice(3)).toEqual(loop.commands.slice(2));
    const sample = (path: VectorPath, row: number, t: number) => {
      const start = path.commands[row - 1].slice(-2), c = path.commands[row], s = 1 - t;
      return [0, 1].map((i) => s ** 3 * start[i] + 3 * s ** 2 * t * c[i + 1] +
        3 * s * t ** 2 * c[i + 3] + t ** 3 * c[i + 5]);
    };
    for (const t of [0, .125, .3, .5, .6, .875, 1]) {
      const expected = sample(loop, 1, t);
      const actual = t <= .5 ? sample(split, 1, 2 * t) : sample(split, 2, 2 * t - 1);
      actual.forEach((coordinate, i) => expect(coordinate).toBeCloseTo(expected[i], 12));
    }
  });

  it("converts straight segments reversibly and rejects empty, invalid and oversized results", () => {
    const path = { commands: [[0, 0, 1], [1, .75, .25]] };
    const curve = changeSegment(path, 1, "curve")!;
    expect(curve.commands[1]).toEqual([2, .25, .75, .5, .5, .75, .25]);
    expect(changeSegment(curve, 1, "line")).toEqual(path);
    expect(changeSegment(path, 1, "remove")).toBeNull();
    for (const row of [-1, 0, 3, 99]) expect(changeSegment(loop, row, "split")).toBeNull();
    expect(changeSegment(loop, 1, "curve")).toBeNull();
    expect(changeSegment(path, 1, "line")).toBeNull();
    const full = changeSegment(polyline(2047), 1, "split")!;
    expect(validPath(full)).toBe(true);
    expect(changeSegment(full, 1, "split")).toBeNull();
    expect(changeSegment(full, 1, "remove")!.commands).toHaveLength(2047);
  });
});

const box: VectorPath = { commands: [[0, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1], [3]] };
const edited = moveNode(box, { row: 1, col: 1 }, { x: .75, y: .25 });
const source: NativePaint[] = [
  { locator: "a", stack: "page", kind: "rectangle", rect, rank: 0, fill: "#123456", copyFill: true, copyPath: { path: box } },
  { locator: "b", stack: "page", kind: "path", rect, rank: 1, stroke: "#654321", copyPath: { path: loop, strokeWidth: 2 } },
  { locator: "c", stack: "page", kind: "text", rect, rank: 2 },
];

describe("native PDF path edits", () => {
  it("copies a reshaped rectangle as an independent vector and restores the solid-fill fast path", async () => {
    const edits = paintEdits(source, paintItems(source, []), "a", { type: "style", patch: { path: edited } })!;
    expect(edits).toEqual([{ locator: "a", path: edited }]);
    const items = paintItems(source, edits);
    expect(items[0].copyFill).toBe(false);
    const io = { current: () => true, measure: vi.fn(), preview: vi.fn(), extract: vi.fn() };
    const plan = artworkCopy(items, ["a"], [])!;
    const clip = await materializeArtwork(plan, { pageIndex: 0, rotate: 0, box: { x: 0, y: 0, w: 600, h: 800 } }, io);
    const copy = clip!.objects[0] as VectorObject;
    expect(copy).toMatchObject({ kind: "vector", fill: "#123456", path: edited });
    copy.path.commands[1][1] = 0;
    expect(items[0].copyPath!.path.commands[1][1]).toBe(.75);
    expect(source[0].copyPath!.path.commands[1][1]).toBe(1);
    const undo = paintEdits(source, items, "a", { type: "style", patch: { path: { commands: box.commands.map((c) => c.slice()) } } })!;
    expect(undo).toEqual([]);
    expect(artworkCopy(paintItems(source, undo), ["a"], [])!.parts[0].kind).toBe("fill");
  });

  it("keeps edited points through recolour, rank changes and group motion; restore affects only that path", () => {
    const changed = paintItems(source, [{ locator: "a", path: edited }, { locator: "b", stroke: "#112233" }]);
    const color = paintEdits(source, changed, "a", { type: "style", patch: { fill: "#224466" } })!;
    const order = paintEdits(source, paintItems(source, color), "a", { type: "reorder", target: "c", side: "above" })!;
    const selection = artworkSelection(["a", "b"], paintItems(source, order), new Map());
    const moved = transformShapes(source, order, selection.shapes, { x: 5, y: 2 })!;
    const next = { ...rect, x: 45, y: 82 };
    expect(moved).toEqual([
      { locator: "a", path: edited, fill: "#224466", rank: 2, rect: next },
      { locator: "b", stroke: "#112233", rank: 0, rect: next },
      { locator: "c", rank: 1 },
    ]);
    const restored = paintEdits(source, paintItems(source, moved), "a", { type: "restore" })!;
    expect(restored).toEqual([{ locator: "b", stroke: "#112233", rect: next }]);
    expect(paintItems(source, restored)[0]).toMatchObject({ copyFill: true, copyPath: { path: box }, changed: false });
  });

  it("deep clones commands and pen arrays for native paint history and export", () => {
    const paint: SourcePaintObject = { id: "paint", kind: "sourcePaint", pageIndex: 0, locked: true, rect,
      sourceFingerprint: "fp", sourcePageIndex: 0, artwork: [{ locator: "b", path: loop }] };
    const start = createHistoryState();
    const state = editReducer(start, { type: "APPLY_ARTWORK", before: start.present.objects, pageIndex: 0, object: paint });
    const exported = toExportDocument(state.present).objects[0] as SourcePaintObject;
    for (const item of [state.present.objects[0], cloneObject(paint), exported]) {
      const path = (item as SourcePaintObject).artwork[0].path!;
      expect(path).toEqual(loop);
      expect(path.commands[1]).not.toBe(loop.commands[1]);
      expect(path.dash).not.toBe(loop.dash);
    }
    exported.artwork[0].path!.commands[1][1] = .75;
    exported.artwork[0].path!.dash![0] = 10;
    expect((state.present.objects[0] as SourcePaintObject).artwork[0].path).toEqual(loop);
    expect(editReducer(state, { type: "UNDO" }).present).toEqual(start.present);
  });
});

describe("path patch boundaries", () => {
  it("does not confuse image file paths with vector geometry on a stale update", () => {
    const objects = [makeImageObject("image", 0, rect, "before.png"), vector("v")];
    const state = createHistoryState({ version: 1, objects, selectedIds: [] });
    expect(editReducer(state, { type: "UPDATE", id: "image", patch: { path: edited } })).toBe(state);
    expect(editReducer(state, { type: "UPDATE", id: "v", patch: { path: "after.png" } })).toBe(state);
    const image = editReducer(state, { type: "UPDATE", id: "image", patch: { path: "after.png" } });
    expect(image.present.objects[0]).toMatchObject({ kind: "image", path: "after.png" });
  });

  it("rejects malformed, out-of-frame and oversized paths before they enter either edit plan", () => {
    const state = createHistoryState({ version: 1, objects: [vector("v")], selectedIds: ["v"] });
    for (const path of [{} as VectorPath, { commands: [[0, 0, 0], [1, -1, 0]] }, polyline(2049)]) {
      expect(editReducer(state, { type: "UPDATE", id: "v", patch: { path } })).toBe(state);
      expect(paintEdits(source, paintItems(source, []), "b", { type: "style", patch: { path } })).toBeNull();
    }
    expect(paintEdits(source, paintItems(source, []), "c", { type: "style", patch: { path: edited } })).toBeNull();
  });

  it("detaches a path patch from its caller and preserves both versions for undo and redo", () => {
    const state = createHistoryState({ version: 1, objects: [vector("v")], selectedIds: ["v"] });
    const path = changeSegment(loop, 1, "split")!;
    const patch = (cloneObject(vector("new", path)) as VectorObject).path;
    const next = editReducer(state, { type: "UPDATE", id: "v", patch: { path: patch } });
    patch.commands[1][1] = .91;
    patch.dash![0] = 90;
    expect((next.present.objects[0] as VectorObject).path).toEqual(path);
    const undo = editReducer(next, { type: "UNDO" });
    expect(undo.present).toEqual(state.present);
    expect((editReducer(undo, { type: "REDO" }).present.objects[0] as VectorObject).path).toEqual(path);
  });

  it("charges only the replacement delta across pages and leaves history untouched when out of room", () => {
    const objects = Array.from({ length: VECTOR_LIMIT / 2048 - 1 }, (_, i) =>
      ({ ...vector(String(i), polyline(2048)), pageIndex: 1 }));
    objects.push(vector("a", polyline(1024)), vector("b", polyline(1023)));
    const state = createHistoryState({ version: 1, objects, selectedIds: ["a"] });
    const path = changeSegment(polyline(1024), 1, "split")!;
    const full = editReducer(state, { type: "UPDATE", id: "a", patch: { path } });
    expect(full.past).toHaveLength(1);
    const split = changeSegment(path, 1, "split")!;
    const overflow = { type: "UPDATE" as const, id: "a", patch: { path: split } };
    expect(editReducer(full, overflow)).toBe(full);
    const gesture = editReducer(full, { type: "BEGIN_GESTURE" });
    expect(editReducer(gesture, overflow)).toBe(gesture);
    const smaller = editReducer(full, { type: "UPDATE", id: "b", patch: { path: polyline(1022) } });
    expect(editReducer(smaller, overflow).past).toHaveLength(3);
  });
});
