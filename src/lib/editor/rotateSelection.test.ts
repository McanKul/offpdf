import { describe, expect, it } from "vitest";
import { displayBounds } from "./alignSelection";
import { addedItem, indexUnits } from "./canvasLayout";
import { makeImageObject, makeInkObject, makeLineObject, makeRectObject, makeTextObject } from "./editReducer";
import { cssCenter } from "./rotate";
import { prepareSelectionRotation } from "./rotateSelection";
import { bounds } from "./sourceBlocks";
import type { EditObject } from "./types";

const geometry = { pageIndex: 2, box: { x: -12, y: 50, w: 400, h: 500 }, userUnit: 2, rotate: 0 as const };
const frame = { x: 60, y: 250, w: 80, h: 20 };
const rect = { ...makeRectObject("a", 2, frame), objectRotate: 60 };
const text = makeTextObject("b", 2, { x: 130, y: 170, w: 45, h: 16 });
const image = { ...makeImageObject("c", 2, { x: 200, y: 275, w: 90, h: 40 }, "local", "preview"),
  effects: { turn: 1 as const, flipX: true }, objectRotate: 170 };
const units = (...objects: EditObject[]) => indexUnits(objects.map(addedItem), [], new Map()).units;

describe("rotation of added objects", () => {
  it.each([0, 90, 180, 270] as const)("pivots clockwise around the visible envelope on a cropped %i° page", (rotate) => {
    const geo = { ...geometry, rotate };
    const original = [rect, text, image];
    const visible = (o: EditObject) => displayBounds(o.rect, geo, o.objectRotate);
    const pivot = cssCenter(bounds(original.map(visible)));
    const next = prepareSelectionRotation(units(...original), geo)!(32.5)!;
    expect(next.map((o) => o.objectRotate)).toEqual([92.5, 32.5, -157.5]);
    const radians = 32.5 * Math.PI / 180;
    original.forEach((object, i) => {
      const before = cssCenter(visible(object));
      const after = cssCenter(visible(next[i]));
      const dx = before.x - pivot.x, dy = before.y - pivot.y;
      expect(after.x).toBeCloseTo(pivot.x + dx * Math.cos(radians) + dy * Math.sin(radians), 9);
      expect(after.y).toBeCloseTo(pivot.y - dx * Math.sin(radians) + dy * Math.cos(radians), 9);
      expect(next[i]).toMatchObject({ ...object, objectRotate: next[i].objectRotate,
        rect: { w: object.rect.w, h: object.rect.h } });
    });
    expect(rect.rect).toEqual(frame);
    expect(image.objectRotate).toBe(170);
  });

  it("bakes a pre-rotated line and a stroke into PDF points around a shared center", () => {
    const line = { ...makeLineObject("l", 2, 100, 160, 140, 160), objectRotate: 90 };
    const ink = makeInkObject("p", 2, [{ x: 180, y: 130 }, { x: 190, y: 160 }, { x: 210, y: 220 }]);
    // The line's original rect is 1pt high; its displayed left edge is 119.5.
    // The group pivot is (164.75, 175).
    const next = prepareSelectionRotation(units(line, ink), geometry)!(-90)!;
    expect(next).toMatchObject([
      { id: "l", objectRotate: 0, x1: 159.25, y1: 129.75, x2: 199.25, y2: 129.75,
        rect: { x: 159.25, y: 129.75, w: 40, h: 1 } },
      { id: "p", objectRotate: 0, points: [{ x: 209.75, y: 190.25 }, { x: 179.75, y: 200.25 },
        { x: 119.75, y: 220.25 }], rect: { x: 119.75, y: 190.25, w: 90, h: 30 } },
    ]);
    expect(ink.points[0]).toEqual({ x: 180, y: 130 });
  });

  it("turns thin paths four times without walking their padded frames across the page", () => {
    const paths = [makeLineObject("l", 2, 100, 120, 130, 120),
      makeInkObject("i", 2, [{ x: 210, y: 160 }, { x: 210, y: 210 }])];
    let next: EditObject[] = paths;
    for (let i = 0; i < 4; i++) next = prepareSelectionRotation(units(...next), geometry)!(90)!;
    expect(next).toMatchObject(paths);
  });

  it("rejects the entire operation for unsafe, missing, or locked members", () => {
    const base = { id: "other", rect: frame, pageIndex: 2 };
    const blocked: EditObject[] = [
      { ...base, kind: "redact" }, { ...base, kind: "note", author: "" },
      { ...base, kind: "link", action: { type: "goto", destPageIndex: 0 } },
      { ...base, kind: "markupInk", author: "", strokes: [] },
      { ...text, locked: true }, { ...text, pageIndex: 3 }, { ...text, objectRotate: NaN },
      makeInkObject("ink", 2, [{ x: 1, y: 2 }, { x: NaN, y: 2 }, { x: 3, y: 4 }]),
    ];
    for (const object of blocked) expect(prepareSelectionRotation(units(rect, object), geometry)).toBeNull();
    expect(prepareSelectionRotation(units(rect, rect), geometry)).toBeNull();
    expect(prepareSelectionRotation([{ incomplete: true, items: [addedItem(rect), addedItem(text)] }], geometry)).toBeNull();
    expect(prepareSelectionRotation([{ incomplete: false, items: [addedItem(rect), {
      kind: "text", key: "source", lines: [], rect: frame, label: "Source", locked: null, changed: false,
    }] }], geometry)).toBeNull();
  });

  it("never clamps individual objects, accepts full fits and refuses no-op angles", () => {
    const a = makeRectObject("left", 2, { x: 10, y: 50, w: 80, h: 12 });
    const b = makeRectObject("right", 2, { x: 95, y: 50, w: 80, h: 12 });
    const plan = prepareSelectionRotation(units(a, b), geometry)!;
    for (const angle of [90, -90, 0, 360, NaN, Infinity]) expect(plan(angle)).toBeNull();
    expect(plan(180)).toMatchObject([{ rect: { x: 95 } }, { rect: { x: 10 } }]);
  });
});
