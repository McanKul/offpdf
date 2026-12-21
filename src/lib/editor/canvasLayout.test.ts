import { describe, expect, it } from "vitest";
import { addedItem, arrangeUnits, constrainMove, indexUnits, type Unit } from "./canvasLayout";
import { ALIGN_COMMANDS, displayBounds, displayDeltaToPdf } from "./alignSelection";
import { displayedSize } from "./coords";
import { createHistoryState, editReducer, makeRectObject } from "./editReducer";
import { remapEditDocument } from "./remapPages";
import { toExportDocument } from "./serialize";
import { bounds, sourceBlocks } from "./sourceBlocks";
import type { PageText } from "../types";
import contract from "./__fixtures__/text-edit-dto-contract.json";

const a = makeRectObject("a", 0, { x: 40, y: 100, w: 40, h: 30 });
const b = makeRectObject("b", 0, { x: 125, y: 180, w: 30, h: 35 });
const c = makeRectObject("c", 0, { x: 260, y: 290, w: 50, h: 60 });
const box = { x: 12, y: 50, w: 400, h: 600 };
const group = { id: "one", pageIndex: 0, members: ["added:a", "added:b"] };
const membership = new Map(group.members.map((key) => [key, group.id]));
const index = indexUnits([a, b, c].map(addedItem), [group], membership);
const geometry = { box, rotate: 0 as const, pageIndex: 0 };

describe("canvas groups", () => {
  it("retains manual membership across line/paragraph mode, even for one line of a paragraph", () => {
    const base = contract.PageText as PageText;
    const page = { ...base, images: [], runs: [0, 1, 2].map((i) => ({
      ...base.runs[0], id: String(i), origin: { x: 40, y: 550 - 15 * i }, text: "Words",
      metrics: { ...base.runs[0].metrics!, effectiveSize: 12, originalWidth: 40 },
    })) };
    const g = { ...group, members: ["0", "1", "added:a"] };
    const byMember = new Map(g.members.map((key) => [key, g.id]));
    for (const split of [true, false]) {
      const blocks = sourceBlocks(page, [], [], split, false, byMember);
      const resolved = indexUnits([...blocks, addedItem(a)], [g], byMember);
      expect(resolved.units).toHaveLength(2);
      expect(resolved.byKey.get("added:a")).toBe(resolved.byKey.get("0"));
      expect(resolved.byKey.get("1")).toBe(resolved.byKey.get("0"));
      expect(resolved.byKey.get("2")?.group).toBeUndefined();
      expect(resolved.byKey.get("0")?.incomplete).toBe(false);
    }
  });
  it("reselects a whole group, deduplicates its members and refuses an incomplete group", () => {
    expect(index.resolve(["added:b", "added:a"])).toHaveLength(1);
    expect(index.resolve(["added:b"])[0].items).toHaveLength(2);
    const partial = indexUnits([addedItem(a)], [group], membership);
    expect(() => arrangeUnits(partial.units, geometry, "top")).toThrow(/cannot be moved/);
  });
  it("records grouping separately from geometry, rebinds pages and exports no UI metadata", () => {
    const doc = { version: 1 as const, objects: [a, b], selectedIds: ["a", "b"] };
    const state = editReducer(createHistoryState(doc), { type: "GROUP", ...group });
    expect(state.present.groups).toEqual([group]);
    const renamed = editReducer(state, { type: "NAME_GROUP", id: "one", name: "  Header  " });
    expect(renamed.present.groups?.[0].name).toBe("Header");
    expect(editReducer(renamed, { type: "UNDO" }).present.groups).toEqual([group]);
    expect(state.present.objects).toEqual(doc.objects);
    expect(toExportDocument(state.present)).not.toHaveProperty("groups");
    const next = remapEditDocument(state.present, ["a", "b"], ["b", "a"]);
    expect(next.document.groups?.[0].pageIndex).toBe(1);
    expect(remapEditDocument(state.present, ["a"], []).document.groups).toBeUndefined();
    const dissolved = editReducer(state, { type: "GROUP", ...group, id: null });
    expect(dissolved.present.groups).toEqual([]);
    expect(editReducer(dissolved, { type: "UNDO" }).present.groups).toEqual([group]);
    expect(editReducer(state, { type: "DELETE", ids: ["b"] }).present.groups).toEqual([]);
  });
  it.each([0, 90, 180, 270] as const)("aligns group bounds on a cropped %i° page while preserving offsets", (rotate) => {
    const geo = { ...geometry, rotate };
    const [unit] = index.units;
    const source = bounds(unit.items.map((i) => i.rect));
    for (const command of ALIGN_COMMANDS) {
      const moves = arrangeUnits([unit], geo, command);
      const d = moves.get("added:a")!;
      expect(d).toEqual(moves.get("added:b"));
      const r = displayBounds({ ...source, x: source.x + d.x, y: source.y + d.y }, geo);
      const w = rotate % 180 ? box.h : box.w, h = rotate % 180 ? box.w : box.h;
      const err = { left: r.x, right: w - r.x - r.w, top: h - r.y - r.h, bottom: r.y,
        verticalCenter: r.y + r.h / 2 - h / 2, horizontalCenter: r.x + r.w / 2 - w / 2 };
      expect(err[command]).toBeCloseTo(0);
    }
  });
  it("distributes by equal free space, not center distances, with outer items fixed", () => {
    const units: Unit[] = [b, a, c].map((o) => ({ items: [addedItem(o)], incomplete: false }));
    expect([...arrangeUnits(units, geometry, "spaceX")]).toEqual([["added:b", { x: 30, y: 0 }]]);
    expect([...arrangeUnits(units, geometry, "spaceY")]).toEqual([["added:b", { x: 0, y: 12.5 }]]);
    expect(() => arrangeUnits([units[0], units[0], units[0]], geometry, "spaceY")).toThrow(/farther/);
  });
  it("keeps the outer edge fixed when a smaller object overlaps the last one", () => {
    const photo = makeRectObject("photo", 0, { x: 220, y: 290, w: 145, h: 90 });
    const units = indexUnits([a, photo, c].map(addedItem), [], new Map()).units;
    // [40,80] -- 45 -- [125,175] -- 45 -- [220,365]
    expect([...arrangeUnits(units, geometry, "spaceX")]).toEqual([["added:c", { x: -135, y: 0 }]]);
  });
  it.each([0, 90, 180, 270] as const)("bounds a group nudge by its visible rotated envelope on a %i° page", (rotate) => {
    const geo = { ...geometry, rotate };
    const items = [addedItem({ ...a, objectRotate: 35 }), addedItem({ ...b, objectRotate: 80 })];
    const delta = constrainMove(items, displayDeltaToPdf(1000, -1000, rotate), geo);
    const after = bounds(items.map(({ rect }) => displayBounds({
      ...rect, x: rect.x + delta.x, y: rect.y + delta.y,
    }, geo)));
    expect(after.x + after.w).toBeCloseTo(displayedSize(geo).w, 8);
    expect(after.y).toBeCloseTo(0, 8);
  });
  it.each([0, 90, 180, 270] as const)("spaces rotated groups as rigid units on a %i° page", (rotate) => {
    const geo = { ...geometry, rotate };
    const extra = makeRectObject("extra", 0, { x: 160, y: 230, w: 20, h: 10 });
    const g = { ...group, members: ["added:b", "added:extra"] };
    const items = [a, { ...b, objectRotate: 30 }, extra, c].map(addedItem);
    const { units } = indexUnits(items, [g], new Map(g.members.map((key) => [key, g.id])));
    for (const axis of ["x", "y"] as const) {
      const size = axis === "x" ? "w" : "h";
      const deltas = arrangeUnits(units, geo, axis === "x" ? "spaceX" : "spaceY");
      expect(deltas.size).toBe(2);
      expect(deltas.get("added:b")).toEqual(deltas.get("added:extra"));
      const [first, middle, last] = units.map((unit) => bounds(unit.items.map(({ key, rect }) => {
        const d = deltas.get(key) ?? { x: 0, y: 0 };
        return displayBounds({ ...rect, x: rect.x + d.x, y: rect.y + d.y }, geo);
      }))).sort((a, b) => a[axis] - b[axis]);
      expect(middle[axis] - first[axis] - first[size]).toBeCloseTo(last[axis] - middle[axis] - middle[size], 8);
    }
  });
});
