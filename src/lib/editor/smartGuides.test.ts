import { describe, expect, it } from "vitest";
import { cssCenter, rotateCss } from "./rotate";
import { guideIndex, resizeFromHandle, snapMove, snapSize } from "./smartGuides";

const page = { w: 600, h: 800 };
const item = { x: 60, y: 70, w: 80, h: 40 };
const index = guideIndex(page.w, page.h, [{ x: 360, y: 220, w: 100, h: 60 }]);

describe("on-screen smart guides", () => {
  it("snaps two axes independently to a neighboring edge and center", () => {
    const moved = snapMove(index, item, 218, 161, page);
    expect(moved).toMatchObject({ x: 220, y: 160 });
    expect(moved.guides).toMatchObject([{ axis: "x", at: 360 }, { axis: "y", at: 250 }]);
    expect(snapMove(null, item, 218, 161, page)).toEqual({ x: 218, y: 161, guides: [] });
  });
  it("uses CSS-pixel tolerance and does not drift on an untouched axis", () => {
    for (const scale of [0.5, 1, 2, 4]) {
      const size = { w: 600 * scale, h: 800 * scale };
      const targets = guideIndex(size.w, size.h, []);
      const box = { x: 20, y: 3, w: 80 * scale, h: 40 * scale };
      const dx = 260 * scale - box.x;
      expect(snapMove(targets, box, dx + 4, 0, size)).toMatchObject({ x: dx, y: 0 });
      expect(snapMove(targets, box, dx + 6, 0, size).guides).toHaveLength(0);
    }
  });
  it("never snaps outside the page, even with an object near the edge", () => {
    const near = guideIndex(600, 800, [{ x: 599, y: 1, w: 80, h: 90 }]);
    expect(snapMove(near, item, 1000, -800, page)).toMatchObject({ x: 460, y: -70 });
  });
  it("leaves an already cropped axis alone and limits oversized content to panning", () => {
    const cropped = { ...item, x: -15 };
    const oversized = { ...item, y: -60, h: 920 };
    for (const targets of [index, null]) {
      expect(snapMove(targets, cropped, 0, 22, page).x).toBe(0);
      expect(snapMove(targets, cropped, -800, 0, page).x).toBe(0);
      expect(snapMove(targets, cropped, 800, 0, page).x).toBe(535);
      expect(snapMove(targets, oversized, 0, 900, page).y).toBe(60);
      expect(snapMove(targets, oversized, 0, -900, page).y).toBe(-60);
    }
  });
  it("does not pull an untouched axis even a fraction of a pixel", () => {
    const targets = guideIndex(600, 800, [{ ...item, x: item.x + 0.0004 }]);
    expect(snapMove(targets, item, 0, 50, page).x).toBe(0);
  });
  it("prefers page guides from both directions when many objects share the same coordinate", () => {
    const targets = guideIndex(600, 800, Array(1000).fill({ ...item, x: 260 }));
    for (const dx of [197, 203]) {
      expect(snapMove(targets, item, dx, 0, page).guides[0]).toMatchObject({
        axis: "x", at: 300, center: true, page: true,
      });
    }
  });
  it("doesn't mistake a group's center for the edge of a neighboring photo", () => {
    const group = { x: 70, y: 80, w: 120, h: 192.616 };
    const targets = guideIndex(600, 800, [{ x: 380, y: 196, w: 144, h: 96 }]);
    const result = snapMove(targets, group, 0, 19.65, page);
    expect(group.y + group.h + result.y).toBeCloseTo(292);
    expect(result.guides).toMatchObject([{ at: 292, axis: "y" }]);
  });
  it("keeps the fixed corner and aspect ratio when resizing, with no phantom second line", () => {
    const box = { x: 357, y: 219, w: 80, h: 40 };
    const result = snapSize(index, box, "nw", true, page, 1);
    expect(result.box).toEqual({ x: 359, y: 220, w: 78, h: 39 });
    expect(result.guides).toMatchObject([{ axis: "y", at: 220 }]);
    expect(snapSize(index, box, "nw", false, page, 1).box)
      .toEqual({ x: 360, y: 220, w: 77, h: 39 });
  });
  it("ignores unreachable resize targets without losing a reachable snap on either axis", () => {
    const box = { x: 100, y: 140, w: 10, h: 20 };
    const targets = guideIndex(600, 800, [{ x: 109, y: 162, w: 4, h: 50 }]);
    const free = snapSize(targets, box, "se", false, page, 10);
    expect(free.box).toEqual({ ...box, w: 13, h: 22 });
    expect(free.guides).toMatchObject([{ at: 113 }, { at: 162 }]);
    const locked = snapSize(targets, box, "se", true, page, 10);
    expect(locked.box).toEqual({ ...box, w: 11, h: 22 });
    expect(locked.guides).toMatchObject([{ axis: "y", at: 162 }]);
  });
  it("does not amplify a small snap on a thin image into a large jump", () => {
    const box = { x: 100, y: 100, w: 300, h: 10 };
    const targets = guideIndex(600, 800, [{ x: 500, y: 111, w: 4, h: 30 }]);
    expect(snapSize(targets, box, "se", true, page, 1)).toEqual({ box, guides: [] });
  });
  it("doesn't resize the untouched dimension when free resizing near another edge", () => {
    const box = { x: 357, y: 219, w: 80, h: 40 };
    const horizontal = snapSize(index, box, "nw", false, page, 1, { ...box, x: 377, w: 60 });
    expect(horizontal.box).toEqual({ ...box, x: 360, w: 77 });
    expect(horizontal.guides).toMatchObject([{ axis: "x", at: 360 }]);
    const vertical = snapSize(index, box, "nw", false, page, 1, { ...box, y: 209, h: 50 });
    expect(vertical.box).toEqual({ ...box, y: 220, h: 39 });
    expect(vertical.guides).toMatchObject([{ axis: "y", at: 220 }]);
  });
});

describe("equal spacing guides", () => {
  const left = { x: 50, y: 65, w: 50, h: 60 };
  const right = { x: 340, y: 50, w: 85, h: 70 };
  const row = guideIndex(page.w, page.h, [left, right]);

  it("centres the moving box between adjacent edges, not the neighbours' centres", () => {
    const snap = snapMove(row, item, 117, 0, page);
    expect(snap.x).toBe(120);
    expect(snap.guides).toContainEqual(expect.objectContaining({
      axis: "x", spacing: { from: 100, to: 340, cross: 90, gap: 80 },
    }));
    expect(snapMove(row, item, 114, 0, page).x).toBe(114);
    expect(snapMove(null, item, 117, 0, page).x).toBe(117);
  });

  it("measures vertically without pulling a locked axis or nudging a still axis", () => {
    const column = guideIndex(page.w, page.h, [
      { x: 45, y: 20, w: 80, h: 30 }, { x: 60, y: 250, w: 150, h: 40 },
    ]);
    const snapped = snapMove(column, item, 8, 57, page, true);
    expect(snapped).toMatchObject({ x: 0, y: 60, guides: [{ axis: "y", spacing: { gap: 80, cross: 100 } }] });
    expect(snapMove(column, { ...item, y: 128 }, 8, 0, page).y).toBe(0);
    expect(snapMove(column, item, 100, 57, page, true).y).toBe(0);
  });

  it("doesn't invent a gap across intersecting content, different rows or dense bands", () => {
    const blocker = { x: 200, y: 61, w: 50, h: 80 };
    for (const others of [[left, right, blocker], [left, { ...right, y: 155 }],
      [left, ...Array(240).fill(right), blocker]]) {
      const index = guideIndex(page.w, page.h, others);
      expect(snapMove(index, item, 117, 0, page).guides.some((g) => g.spacing)).toBe(false);
    }
  });

  it("lets a closer edge win over an approximate equal gap", () => {
    const edge = { x: 176, y: 260, w: 80, h: 50 };
    const target = guideIndex(page.w, page.h, [left, right, edge]);
    expect(snapMove(target, item, 117, 0, page).x).toBe(116);
  });
});

describe("anchored corner resizing", () => {
  const start = { x: 200, y: 320, w: 120, h: 60 };
  it("stops at the minimum instead of flipping, and keeps the free axis responsive at an edge", () => {
    expect(resizeFromHandle(start, "nw", 500, 500, false, page, 2))
      .toEqual({ x: 318, y: 378, w: 2, h: 2 });
    expect(resizeFromHandle(start, "ne", 900, 30, false, page, 2))
      .toEqual({ x: 200, y: 350, w: 400, h: 30 });
    expect(resizeFromHandle(start, "sw", 999, -999, true, page, 2))
      .toEqual({ x: 316, y: 320, w: 4, h: 2 });
  });

  it.each(["nw", "ne", "sw", "se"] as const)("pins the rendered opposite corner for %s", (handle) => {
    const west = handle.endsWith("w"), north = handle.startsWith("n");
    for (const rotation of [-122, -45, 0, 32, 90, 180, 270]) {
      const anchor = (r: typeof start) => rotateCss({
        x: west ? r.x + r.w : r.x, y: north ? r.y + r.h : r.y,
      }, cssCenter(r), rotation);
      const fixed = anchor(start);
      for (const locked of [true, false]) {
        for (const [dx, dy] of [[24, -12], [999, 999], [-999, -999], [999, -999], [-999, 999]]) {
          const r = resizeFromHandle(start, handle, dx, dy, locked, page, 2, rotation);
          expect(anchor(r).x).toBeCloseTo(fixed.x, 8);
          expect(anchor(r).y).toBeCloseTo(fixed.y, 8);
          if (!locked && dx === 24) {
            // With a fixed corner, the midpoint follows half the pointer delta.
            expect(cssCenter(r).x).toBeCloseTo(cssCenter(start).x + dx / 2, 8);
            expect(cssCenter(r).y).toBeCloseTo(cssCenter(start).y + dy / 2, 8);
          }
          expect(Math.min(r.w, r.h)).toBeGreaterThanOrEqual(2 - 1e-8);
          if (locked) expect(r.w / r.h).toBeCloseTo(2, 8);
          for (const x of [r.x, r.x + r.w]) for (const y of [r.y, r.y + r.h]) {
            const corner = rotateCss({ x, y }, cssCenter(r), rotation);
            expect(Math.min(corner.x, corner.y, page.w - corner.x, page.h - corner.y))
              .toBeGreaterThanOrEqual(-1e-8);
          }
        }
      }
    }
  });
});
