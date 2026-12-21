import { describe, expect, it } from "vitest";
import { displayBounds } from "./alignSelection";
import { addedKey } from "./canvasLayout";
import { makeMapping, pdfToViewport, viewportToPdf } from "./coords";
import {
  makeHighlightObject, makeImageObject, makeInkObject, makeLineObject, makeLinkObject,
  makeMarkupInkObject, makeNoteObject, makeRectObject, makeRedactObject, makeTextObject,
} from "./editReducer";
import { copyOverlays, pasteOverlays } from "./overlayClipboard";
import type { CanvasGroup, EditObject, PageGeometry, PageRotation } from "./types";

const page: PageGeometry = { pageIndex: 0, rotate: 0, box: { x: 0, y: 0, w: 400, h: 300 } };
const next = { ...page, pageIndex: 1 };
const rect = { x: 50, y: 60, w: 100, h: 30 };
const group: CanvasGroup = { id: "g", pageIndex: 0, name: "Signature", members: ["added:b", "added:a"] };
const idFactory = () => {
  let n = 0;
  return () => `paste-${++n}`;
};

describe("overlay clipboard", () => {
  it("owns its snapshot, preserves paint and group order and remaps every identity on every paste", () => {
    const a = makeImageObject("a", 0, rect, "/local/photo.jpg", "preview", "a".repeat(64));
    a.effects = { turn: 1, flipY: true, crop: { x: 0.1, y: 0, w: 0.9, h: 1 } };
    const b = { ...makeTextObject("b", 0, rect, "Name"), align: "right" as const, opacity: 0.5 };
    const other = { ...group, id: "other", members: ["added:x", "added:y"] };
    const g = { ...group, members: [...group.members] };
    const clip = copyOverlays([a, makeRectObject("c", 0, rect), b], page, [g, other])!;
    g.members.reverse();
    a.effects.crop!.x = 0;
    b.content = "Changed";
    const ids = idFactory();
    const one = pasteOverlays(clip, next, ids)!;
    expect(one.objects).toMatchObject([
      { id: "paste-1", pageIndex: 1, kind: "image", path: a.path, sha256: a.sha256, previewUrl: "preview",
        keepAspect: true, effects: { turn: 1, flipY: true, crop: { x: 0.1, y: 0, w: 0.9, h: 1 } } },
      { id: "paste-2", pageIndex: 1, kind: "rect" },
      { id: "paste-3", pageIndex: 1, kind: "text", content: "Name", align: "right", opacity: 0.5 },
    ]);
    expect(one.groups).toEqual([{ ...group, id: "paste-4", pageIndex: 1,
      members: ["added:paste-3", "added:paste-1"] }]);
    one.groups[0].members.reverse();
    one.objects[0].rect.x = 0;
    const two = pasteOverlays(clip, next, ids, 2)!;
    expect(two.groups[0]).toMatchObject({ id: "paste-8", members: ["added:paste-7", "added:paste-5"] });
    expect(two.objects[0].rect).toEqual({ ...rect, x: 64, y: 46 });
  });

  const rotations = [0, 90, 180, 270] as const;
  function mapping(rotate: PageRotation, pageIndex: number) {
    const [w, h] = rotate % 180 ? [300, 400] : [400, 300];
    return makeMapping({ pageIndex, rotate, box: { x: pageIndex ? -71 : 30, y: pageIndex ? 62 : -40, w, h } }, 400, 300);
  }
  for (const from of rotations) for (const to of rotations) {
    it(`preserves displayed line and ink points, frames and free angles across ${from}° → ${to}° offset crops`, () => {
      const source = mapping(from, 0), target = mapping(to, 1);
      const original = [{ x: 64, y: 60 }, { x: 160, y: 120 }, { x: 144, y: 180 }];
      const [a, b, c] = original.map((p) => viewportToPdf(p, source));
      const line = { ...makeLineObject("l", 0, b.x, b.y, a.x, a.y), objectRotate: 21 };
      const ink = { ...makeInkObject("i", 0, [a, b, c]), objectRotate: -35 };
      const clip = copyOverlays([line, ink], source.geometry)!;
      const { objects: [l, i] } = pasteOverlays(clip, target.geometry, idFactory())!;
      if (l.kind !== "line" || i.kind !== "ink") throw Error("Wrong objects");
      expect(l.objectRotate).toBe(21);
      expect(i.objectRotate).toBe(-35);
      const points = [{ x: l.x1, y: l.y1 }, { x: l.x2, y: l.y2 }, ...i.points];
      const expected = [original[1], original[0], ...original];
      points.forEach((p, j) => {
        const shown = pdfToViewport(p, target);
        expect(shown.x).toBeCloseTo(expected[j].x, 8);
        expect(shown.y).toBeCloseTo(expected[j].y, 8);
      });
      const before = displayBounds(ink.rect, source.geometry), after = displayBounds(i.rect, target.geometry);
      for (const k of ["x", "y", "w", "h"] as const) expect(after[k]).toBeCloseTo(before[k], 8);
    });
  }

  it("nudges in display axes, clamping the whole rotated selection only once", () => {
    const origin = mapping(90, 0).geometry;
    const a = { ...makeRectObject("a", 0, { x: 130, y: 200, w: 40, h: 80 }), objectRotate: 90 };
    const b = makeRectObject("b", 0, { x: 70, y: 50, w: 26, h: 80 });
    const clip = copyOverlays([a, b], origin, [group])!;
    for (const n of [1, 2, 100]) {
      const { objects: [first, second] } = pasteOverlays(clip, origin, idFactory(), n)!;
      const dx = first.rect.x - a.rect.x, dy = first.rect.y - a.rect.y;
      expect([dx, dy]).toEqual([Math.min(14 * n, 140), Math.min(14 * n, 100)]);
      expect(second.rect.x - b.rect.x).toBe(dx);
      expect(second.rect.y - b.rect.y).toBe(dy);
    }
  });

  it("uses a relative center, preserves physical size across UserUnit and scales to fit only as a unit", () => {
    const clip = copyOverlays([makeTextObject("a", 0, rect), makeRectObject("b", 0, { ...rect, x: 150 })], page, [group])!;
    const big = pasteOverlays(clip, { ...next, box: { x: 0, y: 0, w: 800, h: 600 } }, idFactory())!;
    expect(big.objects[0].rect).toEqual({ ...rect, x: 200, y: 135 });
    const physical = pasteOverlays(clip, { ...next, userUnit: 2 }, idFactory())!;
    expect(physical.objects[0]).toMatchObject({ rect: { x: 100, y: 67.5, w: 50, h: 15 }, fontSize: 7 });
    const small = pasteOverlays(clip, { ...next, box: { x: 0, y: 0, w: 100, h: 200 } }, idFactory())!;
    expect(small.objects).toMatchObject([
      { rect: { x: 0, y: 42.5, w: 50, h: 15 }, fontSize: 7 },
      { rect: { x: 50, y: 42.5, w: 50, h: 15 }, strokeWidth: 0.75 },
    ]);
  });

  it("keeps annotation points, links and comments independent and in the displayed frame", () => {
    const link = makeLinkObject("link", 0, rect, { type: "goto", destPageIndex: 3 });
    const marker = makeHighlightObject("m", 0, rect, "A");
    const ink = makeMarkupInkObject("i", 0, [[{ x: 50, y: 60 }, { x: 150, y: 90 }]], "A", "#000", "Note");
    const clip = copyOverlays([link, marker, ink], page)!;
    link.action = { type: "uri", uri: "https://" };
    const target = { ...next, rotate: 180 as const };
    const { objects } = pasteOverlays(clip, target, idFactory())!;
    expect(objects).toMatchObject([
      { action: { type: "goto", destPageIndex: 3 }, rect: { x: 250, y: 210, w: 100, h: 30 } },
      { quads: [350, 240, 250, 240, 250, 210, 350, 210] },
      { strokes: [[{ x: 350, y: 240 }, { x: 250, y: 210 }]], author: "A", comment: "Note" },
    ]);
  });

  it("keeps the thin axis of a scaled horizontal stroke inside the page and preserves its endpoints", () => {
    const clip = copyOverlays([makeLineObject("edge", 0, 350, 0, 50, 0)], page)!;
    const target = { ...next, box: { x: 0, y: 0, w: 150, h: 100 } };
    const result = pasteOverlays(clip, target, idFactory())!;
    expect(result.objects[0]).toMatchObject({
      rect: { x: 0, y: 0, w: 150, h: 1 }, x1: 150, x2: 0, y1: 0.25, y2: 0.25, strokeWidth: 1,
    });
  });

  it("rejects unsupported, invalid, mixed, partial and overlapping selections atomically", () => {
    const a = makeRectObject("a", 0, rect), b = makeRectObject("b", 0, rect);
    for (const bad of [a, { ...b, locked: true }, { ...b, pageIndex: 1 }, { ...b, objectRotate: NaN },
      { ...b, rect: { ...rect, w: 0 } }, makeInkObject("i", 0, []),
      { ...makeNoteObject("n", 0, rect, "A"), objectRotate: 15 },
      makeImageObject("i", 0, rect, ""),
      ...["sourceImage", "sourceText", "sourcePaint"].map((kind) => ({ ...b, kind } as EditObject))]) {
      expect(copyOverlays([a, bad], page)).toBeNull();
    }
    expect(copyOverlays([a], page, [group])).toBeNull();
    for (const bad of [{ ...group, pageIndex: 1 }, { ...group, members: [addedKey("a"), "native"] },
      { ...group, members: [addedKey("a"), addedKey("a")] }]) {
      expect(copyOverlays([a, b], page, [bad])).toBeNull();
    }
    expect(copyOverlays([a, b], page, [group, { ...group, id: "g2" }])).toBeNull();
    const clip = copyOverlays([a, b], page, [group])!;
    expect(pasteOverlays(clip, next, () => "x")).toBeNull();
    expect(pasteOverlays(clip, next, () => "a")).toBeNull();
    expect(pasteOverlays(clip, { ...next, userUnit: 0 }, idFactory())).toBeNull();
    expect(pasteOverlays(clip, { ...next, box: { ...rect, x: Infinity } }, idFactory())).toBeNull();
  });

  it("does not shrink a note, redaction or type below export limits to force a paste", () => {
    const tiny = { ...next, box: { x: 0, y: 0, w: 20, h: 10 } };
    for (const obj of [makeNoteObject("n", 0, rect, "A"), makeRedactObject("r", 0, rect), makeTextObject("t", 0, rect)]) {
      const clip = copyOverlays([obj, makeRectObject("ok", 0, rect)], page)!;
      expect(pasteOverlays(clip, tiny, idFactory())).toBeNull();
    }
  });
});
