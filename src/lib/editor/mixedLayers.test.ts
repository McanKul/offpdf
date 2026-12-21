import { describe, expect, it } from "vitest";
import { addedKey } from "./canvasLayout";
import { paintKey } from "./artworkGroups";
import {
  createHistoryState, editReducer, makeImageObject, makeNoteObject, makeRectObject,
  makeRedactObject, type HistoryState,
} from "./editReducer";
import { LAYER_TOP, mixedOrderObjects, mixedStack, planMixedOrder, type MixedInput, type MixedPlan } from "./mixedLayers";
import { paintItems, type NativePaint, type NativePaintEdit } from "./nativePaint";
import { copyOverlays, pasteOverlays } from "./overlayClipboard";
import { cloneDocument, toExportDocument } from "./serialize";
import type { CanvasGroup, EditObject, LayerOrderRecord, SourcePaintObject } from "./types";

const rect = { x: 10, y: 30, w: 100, h: 20 };
const source = { sourceFingerprint: "snapshot", sourcePageIndex: 2 };
const page = { ...source, pageIndex: 0 };
const base: NativePaint[] = ["A", "B"].map((locator, rank) =>
  ({ locator, kind: "path", rect, fill: "#224466", stack: "first", rank }));
const overlay = (id: string, below?: number): EditObject => ({
  ...makeRectObject(id, 0, rect), ...(below !== undefined && { layerSlot: { ...source, below } }),
});
const paint = (artwork: NativePaintEdit[]): SourcePaintObject =>
  ({ ...page, kind: "sourcePaint", locked: true, id: "paint", rect, artwork });
const group = (...members: string[]): CanvasGroup => ({ id: "g", pageIndex: 0, members });
const history = (objects: EditObject[], groups?: CanvasGroup[]) => createHistoryState({
  version: 1, objects, groups, selectedIds: objects.some((o) => o.id === "x") ? ["x"] : [],
});
function input({ present }: HistoryState, native = base): MixedInput {
  const record = present.objects.find((o): o is SourcePaintObject => o.pageIndex === 0 && o.kind === "sourcePaint");
  return { ...page, objects: present.objects, groups: present.groups, native: paintItems(native, record?.artwork ?? []) };
}
const ids = (data: MixedInput) => mixedStack(data).map((row) => row.id);
const wire = (state: HistoryState) => toExportDocument(state.present).objects
  .filter((o): o is LayerOrderRecord => o.kind === "layerOrder");
function commit(state: HistoryState, plan: MixedPlan) {
  const object = plan.artwork?.length ? paint(plan.artwork) : undefined;
  return editReducer(state, { type: "APPLY_MIXED_ORDER", plan, object });
}

describe("one back-to-front page sequence", () => {
  it("steps an added layer across native ink, including both edges, with a reversible wire record", () => {
    const start = history([overlay("x")]);
    const down = planMixedOrder(input(start), addedKey("x"), "backward")!;
    expect(down.artwork).toBeUndefined();
    const middle = commit(start, down);
    expect(ids(input(middle))).toEqual(["paint:A", "added:x", "paint:B"]);
    expect(wire(middle)).toEqual([{ kind: "layerOrder", ...page, slots: [1] }]);
    const bottom = commit(middle, planMixedOrder(input(middle), addedKey("x"), "back")!);
    expect(ids(input(bottom))).toEqual(["added:x", "paint:A", "paint:B"]);
    expect(planMixedOrder(input(bottom), addedKey("x"), "backward")).toBeNull();
    const up = commit(bottom, planMixedOrder(input(bottom), addedKey("x"), "forward")!);
    expect(up.present).toEqual(middle.present);
    const top = commit(up, planMixedOrder(input(up), addedKey("x"), "front")!);
    expect(top.present).toEqual(start.present);
    expect(wire(top)).toEqual([]);
    expect(planMixedOrder(input(top), addedKey("x"), "front")).toBeNull();
  });

  it("keeps an original boundary even without individually addressable artwork", () => {
    const start = history([overlay("x"), overlay("y")]);
    const data = input(start, []);
    expect(ids(data)).toEqual(["original", "added:x", "added:y"]);
    expect(planMixedOrder(data, "original", "front")).toBeNull();
    const moved = commit(start, planMixedOrder(data, "added:y", { targetId: "original", side: "below" })!);
    expect(ids(input(moved, []))).toEqual(["added:y", "original", "added:x"]);
    expect(wire(moved)[0].slots).toEqual([0, LAYER_TOP]);
    const foreground = commit(moved, planMixedOrder(input(moved, []), "added:y", "forward")!);
    expect(wire(foreground)).toHaveLength(0);
  });

  it("uses the exact preview candidate for a native permutation plus overlay crossing, in one undo step", () => {
    const other = makeRectObject("other", 1, rect);
    const note = makeNoteObject("note", 0, rect, "memo");
    const start = history([overlay("x", 0), other, overlay("y", 1), note, overlay("z"),
      paint([{ locator: "A", fill: "#ae1020" }])]);
    const plan = planMixedOrder(input(start), paintKey("A"), { targetId: paintKey("B"), side: "above" })!;
    expect(plan.artwork).toEqual([{ locator: "A", fill: "#ae1020", rank: 1 }, { locator: "B", rank: 0 }]);
    expect(plan.overlays).toEqual([{ id: "x", below: 0 }, { id: "y", below: 0 }, { id: "z", below: LAYER_TOP }]);
    const expected = mixedOrderObjects(plan, paint(plan.artwork!))!;
    const next = commit(start, plan);
    expect(next.present.objects).toEqual(expected);
    expect(next.present.objects[1]).toBe(start.present.objects[1]);
    expect(next.present.objects[3]).toBe(start.present.objects[3]);
    expect(ids(input(next))).toEqual(["added:x", "added:y", "paint:B", "paint:A", "added:z"]);
    expect(next.past).toHaveLength(1);
    expect(next.present.selectedIds).toEqual(["x"]);
    const undo = editReducer(next, { type: "UNDO" });
    expect(undo.present).toEqual(start.present);
    expect(editReducer(undo, { type: "REDO" }).present).toEqual(next.present);
    const restore = planMixedOrder(input(next), "paint:A", "backward")!;
    expect(restore.artwork).toEqual([{ locator: "A", fill: "#ae1020" }]);
  });

  it("removes only the paint record when restoring a rank-only permutation", () => {
    const start = history([overlay("x", 0)]);
    const moved = commit(start, planMixedOrder(input(start), "paint:A", "forward")!);
    const restore = planMixedOrder(input(moved), "paint:A", "backward")!;
    expect(restore.artwork).toEqual([]);
    expect(commit(moved, restore).present).toEqual(start.present);
  });

  it("moves mixed groups in paint order and drops outside the complete target group", () => {
    const start = history([overlay("x", 1), overlay("y")], [group("added:x", "paint:A")]);
    const plan = planMixedOrder(input(start), "added:x", "front")!;
    const moved = commit(start, plan);
    expect(ids(input(moved))).toEqual(["paint:B", "added:y", "paint:A", "added:x"]);
    expect(moved.present.groups).toEqual(start.present.groups);
    expect(planMixedOrder(input(moved), "added:x", { targetId: "paint:A", side: "below" })).toBeNull();
    const after = commit(moved, planMixedOrder(input(moved), "added:y", { targetId: "paint:A", side: "above" })!);
    expect(ids(input(after))).toEqual(["paint:B", "paint:A", "added:x", "added:y"]);
  });

  it("does not split native source members or cross locks, stacks and text reading order", () => {
    const rows: NativePaint[] = [
      { ...base[0], kind: "text", members: ["line1", "line2"] },
      base[1], { ...base[0], locator: "C", kind: "text", rank: 2 },
      { ...base[0], locator: "D", stack: "second" },
    ];
    const state = history([overlay("x"), overlay("y")]);
    const data = input(state, rows);
    expect(planMixedOrder(data, "paint:A", { targetId: "paint:C", side: "above" })).toBeNull();
    expect(planMixedOrder(data, "paint:B", "front")).toBeNull();
    expect(planMixedOrder(data, "paint:B", "backward")).not.toBeNull();
    expect(planMixedOrder({ ...data, isLocked: (o) => o.id === "x" }, "added:y", "back")).toBeNull();
    for (const members of [["line1", "added:x"], ["added:x", "added:missing"], ["added:x", "paint:gone"]]) {
      expect(planMixedOrder({ ...data, groups: [group(...members)] }, "added:x", "front")).toBeNull();
    }
    const whole = { ...data, groups: [group("line1", "line2", "added:x")] };
    expect(planMixedOrder(whole, "added:x", "back")).not.toBeNull();
    const locked = data.native.map((item) => ({ ...item, locked: item.locator === "B" }));
    expect(planMixedOrder({ ...data, native: locked }, "paint:A", "forward")).toBeNull();
    expect(planMixedOrder({ ...data, native: locked }, "added:y", "back")).toBeNull();
  });
});

describe("mixed order persistence and proof boundaries", () => {
  it("emits one wire-only record per affected page in stackable paint order, with no metadata on the objects", () => {
    const note = makeNoteObject("note", 0, rect, "memo");
    const foreground = makeImageObject("image", 0, rect, "/tmp/photo.png", "data:cached");
    const second = { ...overlay("second", 0), pageIndex: 1, layerSlot: {
      sourceFingerprint: "other", sourcePageIndex: 5, below: 0,
    } };
    const start = history([overlay("x", 0), note, second, paint([{ locator: "A", fill: "#ae1020" }]),
      overlay("y", 1), foreground, makeRectObject("third", 2, rect)]);
    expect(wire(start)).toEqual([
      { kind: "layerOrder", ...page, slots: [0, 1, 4294967295] },
      { kind: "layerOrder", pageIndex: 1, sourceFingerprint: "other", sourcePageIndex: 5, slots: [0] },
    ]);
    const json = JSON.stringify(toExportDocument(start.present));
    expect(json).not.toContain("layerSlot");
    expect(json).not.toContain("data:cached");
    const clone = cloneDocument(start.present);
    clone.objects[0].layerSlot!.below = 1;
    expect(start.present.objects[0].layerSlot!.below).toBe(0);
  });

  it("pastes in the foreground with a new id on the same or a different source page", () => {
    const geometry = { pageIndex: 0, rotate: 0 as const, box: { x: 0, y: 0, w: 612, h: 792 } };
    const x = overlay("x", 1);
    const clip = copyOverlays([x], geometry)!;
    for (const pageIndex of [0, 1]) {
      const next = pasteOverlays(clip, { ...geometry, pageIndex }, () => "copy")!;
      expect(next.objects[0]).toMatchObject({ pageIndex, id: "copy" });
      expect(next.objects[0]).not.toHaveProperty("layerSlot");
    }
    const start = history([x]);
    const after = editReducer(start, { type: "ADD_MANY", objects: [overlay("copy", 1)] });
    expect(wire(after)[0].slots).toEqual([1, LAYER_TOP]);
    expect(x.layerSlot).toEqual({ ...source, below: 1 });
  });

  it("detaches stale insertions and their paint record together, without discarding added content", () => {
    const other = { ...makeRectObject("other", 1, rect), layerSlot: { ...source, sourceFingerprint: "other", below: 1 } };
    const start = history([overlay("x", 0), paint([{ locator: "A", fill: "#ae1020" }]), other]);
    const remove = { type: "REMOVE_SOURCE_IMAGE_FOR_FINGERPRINT" as const, fingerprint: source.sourceFingerprint };
    const next = editReducer(start, remove);
    expect(next.present.objects).toEqual([overlay("x"), other]);
    expect(next.present.selectedIds).toEqual(["x"]);
    expect(editReducer(next, remove)).toBe(next);
    expect(editReducer(next, { type: "UNDO" }).present).toEqual(start.present);
    expect(editReducer(history([overlay("x", 0)]), remove).present.objects).toEqual([overlay("x")]);
  });

  it("rejects stale, partially supplied or mismatched proofs before creating a checkpoint", () => {
    const start = history([overlay("x"), overlay("y")]);
    const plan = planMixedOrder(input(start), "paint:A", "front")!;
    const action = { type: "APPLY_MIXED_ORDER" as const, plan, object: paint(plan.artwork!) };
    expect(editReducer(start, { ...action, object: undefined })).toBe(start);
    expect(editReducer(start, { ...action, object: paint(plan.artwork!.slice(1)) })).toBe(start);
    expect(editReducer(start, { ...action, object: { ...action.object, sourcePageIndex: 1 } })).toBe(start);
    expect(editReducer(start, { ...action, plan: { ...plan, overlays: plan.overlays.slice(1) } })).toBe(start);
    const changed = editReducer(start, { type: "UPDATE", id: "x", patch: { rect: { ...rect, x: 11 } } });
    expect(editReducer(changed, action)).toBe(changed);
    const grouped = editReducer(start, { type: "GROUP", pageIndex: 0, members: ["paint:A", "added:x"], id: "g" });
    expect(grouped.present.objects).toBe(start.present.objects);
    expect(editReducer(grouped, action)).toBe(grouped);
    const gesture = editReducer(start, { type: "BEGIN_GESTURE" });
    expect(editReducer(gesture, action)).toBe(gesture);
  });

  it("fails closed on an unreadable stack, foreign bindings, invalid counts and redactions", () => {
    const data = input(history([overlay("x", 1)]));
    expect(mixedStack({ ...data, sourcePageIndex: 8 })).toEqual([]);
    expect(mixedStack({ ...data, sourceFingerprint: "stale" })).toEqual([]);
    expect(mixedStack({ ...data, native: [data.native[0], data.native[0]] })).toEqual([]);
    expect(mixedStack({ ...data, native: [...data.native].reverse() })).toEqual([]);
    for (const below of [-1, .5, 3, NaN]) expect(mixedStack(input(history([overlay("x", below)])))).toEqual([]);
    const redacted = history([overlay("x"), makeRedactObject("redaction", 0, rect)]);
    expect(planMixedOrder(input(redacted), "added:x", "back")).toBeNull();
    const stale = history([overlay("x", 0), { ...overlay("y"), layerSlot: { ...source, below: 1, sourcePageIndex: 5 } }]);
    expect(() => wire(stale)).toThrow(/original PDF/);
    expect(() => wire(history([overlay("x"), overlay("y", 1)]))).toThrow(/paint order/);
  });

  it("keeps slots monotone when legacy added-only reorder targets a different native gap", () => {
    const start = history([overlay("x", 0), overlay("y", 1), overlay("z")]);
    const next = editReducer(start, { type: "REORDER", id: "z", dir: { targetId: "y", side: "below" } });
    expect(ids(input(next))).toEqual(["added:x", "paint:A", "added:z", "added:y", "paint:B"]);
    expect(wire(next)[0].slots).toEqual([0, 1, 1]);
  });
});
