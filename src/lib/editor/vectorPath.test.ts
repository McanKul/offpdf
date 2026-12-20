import { describe, expect, it } from "vitest";
import { artworkCopy, materializeArtwork } from "./artworkClipboard";
import { paintItems, type NativePaint } from "./nativePaint";
import { pasteOverlays } from "./overlayClipboard";
import { toExportDocument } from "./serialize";
import type { PageGeometry, VectorObject, VectorPath } from "./types";
import { validPath, vectorD, vectorFromPaint, withinVectorBudget } from "./vectorPath";

const rect = { x: 35, y: 80, w: 90, h: 50 };
const page: PageGeometry = { pageIndex: 0, rotate: 90, box: { x: 0, y: 0, w: 400, h: 600 } };
const path: VectorPath = {
  commands: [[0, 0, 0.5], [2, 0, 0, 1, 0.5, 1, 1], [1, 0.5, 0.75], [3]],
  evenOdd: true, lineCap: 1, lineJoin: 2, dash: [5, 2], dashOffset: 1, miterLimit: 10,
};
const original: NativePaint = {
  locator: "path", kind: "path", rect, stack: "s", rank: 0,
  fill: "#cc7700", stroke: "#224466", copyPath: { path, strokeWidth: 2 },
};
const io = {
  current: () => true, measure: async () => { throw Error(); },
  preview: async () => { throw Error(); }, extract: async () => { throw Error(); },
};

describe("PDF drawing to editable vector layer", () => {
  it("composes a source turn and page rotation, scaling the pen exactly once", async () => {
    const [item] = paintItems([original], [{ locator: "path", turn: 1, rect: { ...rect, w: 100, h: 180 } }]);
    const plan = artworkCopy([item], [item.locator], [])!;
    const clip = (await materializeArtwork(plan, page, io))!;
    const copy = clip.objects[0] as VectorObject;
    expect(copy.kind).toBe("vector");
    expect(copy.strokeWidth).toBe(4);
    expect(copy.path).toMatchObject({ dash: [10, 4], dashOffset: 2, evenOdd: true, lineJoin: 2, lineCap: 1 });
    expect(copy.path.commands).toEqual([[0, 1, 0.5], [2, 1, 1, 0, 0.5, 0, 0], [1, 0.5, 0.25], [3]]);
    expect(vectorD(copy.path, rect)).toBe("M 125 105 C 125 130 35 105 35 80 L 80 92.5 Z");
    const next = pasteOverlays(clip, { ...page, pageIndex: 1, rotate: 0, userUnit: 2 }, () => "new")!;
    const pasted = next.objects[0] as VectorObject;
    expect(pasted).toMatchObject({ kind: "vector", pageIndex: 1, rect: { w: 90, h: 50 },
      path: { dash: [5, 2], dashOffset: 1, commands: copy.path.commands }, strokeWidth: 2 });
    const exported = toExportDocument({ version: 1, objects: [pasted], selectedIds: [] });
    pasted.path.commands[0][1] = 0;
    expect(copy.path.commands[0][1]).toBe(1);
    expect((exported.objects[0] as VectorObject).path.commands[0][1]).toBe(1);
    expect(exported.objects[0]).not.toHaveProperty("locator");
  });

  it("rejects distorted pens and malformed or empty paths before history changes", () => {
    const [item] = paintItems([original], [{ locator: "path", rect: { ...rect, w: 120 } }]);
    expect(artworkCopy([item], ["path"], [])).toBeNull();
    for (const commands of [[[0, 0, 0], [3]], [[0, 0, 0], [1, 1, NaN]], [[0, 0, 0], [0, 1, 1], [1, 0, 0]],
      [[0, 0, 0], [2, 0, 1]], [[0, 0, 0], [1, 1, 1], [0, 1, 1]]]) expect(validPath({ commands })).toBe(false);
    expect(validPath({ ...path, dash: [0, 0] })).toBe(false);
    expect(validPath({ ...path, lineCap: 3 })).toBe(false);
    const obj = vectorFromPaint(paintItems([original], [])[0], 0, 0, "v")!;
    const many = Array(8191).fill(obj);
    expect(withinVectorBudget(many, [obj])).toBe(true);
    expect(withinVectorBudget(many, [obj, obj])).toBe(false);
  });
});
