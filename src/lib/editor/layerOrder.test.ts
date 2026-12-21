import { describe, expect, it } from "vitest";
import { addedKey } from "./canvasLayout";
import {
  createHistoryState, editReducer, makeImageObject, makeLinkObject, makeNoteObject, makeRectObject,
  makeRedactObject, makeSourceTextObject, makeTextObject,
} from "./editReducer";
import { layerStack, reorderOnPage } from "./layerOrder";
import { toExportDocument } from "./serialize";
import type { EditObject } from "./types";

const box = { x: 10, y: 10, w: 100, h: 50 };
const rect = (id: string, page = 0) => makeRectObject(id, page, box);
const group = (...members: string[]) => ({ id: "g", pageIndex: 0, members: members.map(addedKey) });
const ids = (objects: EditObject[] | null) => objects?.map((o) => o.id);

describe("added layer order", () => {
  it("moves an entire group in paint order, preserves non-layer slots and exports the same order", () => {
    const note = makeNoteObject("note", 0, box, "me");
    const text = makeTextObject("added", 0, box, "Over the image");
    const image = makeImageObject("image", 0, box, "image.png", "preview");
    const original = makeSourceTextObject("native", 0, box, {
      runId: "run", sourceFingerprint: "fp", sourcePageIndex: 0, originalText: "Hi", text: "Hello", style: {},
    });
    const objects = [image, note, rect("under"), rect("page2", 1), text, original, rect("other")];
    const groups = [group("added", "image")];
    const initial = createHistoryState({ version: 1, objects, groups, selectedIds: ["added", "image"] });
    const moved = editReducer(initial, {
      type: "REORDER", id: "added", dir: { targetId: "other", side: "above" },
    });
    const expected = ["under", "note", "other", "page2", "image", "native", "added"];
    expect(ids(moved.present.objects)).toEqual(expected);
    expect(toExportDocument(moved.present).objects.map((o) => o.kind === "layerOrder" ? o.kind : o.id)).toEqual(expected);
    expect(moved.present.groups).toEqual(groups);
    expect(moved.present.selectedIds).toEqual(initial.present.selectedIds);
    expect(moved.past).toHaveLength(1);
    const undo = editReducer(moved, { type: "UNDO" });
    expect(undo.present).toEqual(initial.present);
    expect(editReducer(undo, { type: "REDO" }).present).toEqual(moved.present);
  });

  it("step, drag and inspector actions do not split the target group", () => {
    const objects = ["a", "b", "c", "d"].map((id) => rect(id));
    const groups = [group("c", "b")];
    expect(ids(reorderOnPage(objects, "a", "forward", groups))).toEqual(["b", "c", "a", "d"]);
    expect(ids(reorderOnPage(objects, "d", "backward", groups))).toEqual(["a", "d", "b", "c"]);
    expect(ids(reorderOnPage(objects, "a", { targetId: "b", side: "above" }, groups)))
      .toEqual(["b", "c", "a", "d"]);
    expect(ids(reorderOnPage(objects, "d", { targetId: "c", side: "below" }, groups)))
      .toEqual(["a", "d", "b", "c"]);
    expect(ids(reorderOnPage(objects, "b", "front", groups))).toEqual(["a", "d", "b", "c"]);
    expect(ids(reorderOnPage(objects, "c", "back", groups))).toEqual(["b", "c", "a", "d"]);
    expect(reorderOnPage(objects, "b", { targetId: "c", side: "above" }, groups)).toBeNull();
  });

  it("rejects mixed, locked, incomplete and cross-page moves without adding history", () => {
    const objects = [rect("a"), rect("b"), { ...rect("locked"), locked: true }, rect("p2", 1)];
    for (const g of [group("a", "missing"), group("a", "locked"), group("a", "p2"),
      { ...group("a"), members: [addedKey("a"), "sourceRun"] }]) {
      const initial = createHistoryState({ version: 1, selectedIds: [], objects, groups: [g] });
      expect(editReducer(initial, { type: "REORDER", id: "a", dir: "front" })).toBe(initial);
    }
    const stack = layerStack(objects, [group("a", "b")], (o) => o.id === "b");
    expect(stack.get("a")?.movable).toBe(false);
    expect(reorderOnPage(objects, "locked", "back")).toBeNull();
    expect(reorderOnPage(objects, "a", { targetId: "p2", side: "below" })).toBeNull();
    expect(reorderOnPage(objects, "a", { targetId: "gone", side: "above" })).toBeNull();
    expect(reorderOnPage(objects, "a", { targetId: "b", side: "below" })).toBeNull();
  });

  it("skips annotations and redactions in layer counts, stepping and placement", () => {
    const objects = [rect("a"), makeNoteObject("note", 0, box, "me"), makeRedactObject("r", 0, box),
      makeLinkObject("link", 0, box, { type: "uri", uri: "https://example.org" }), rect("b")];
    expect(layerStack(objects).get("b")).toMatchObject({ rank: 2, count: 2 });
    expect(ids(reorderOnPage(objects, "a", "forward"))).toEqual(["b", "note", "r", "link", "a"]);
    for (const id of ["note", "r", "link"]) {
      expect(reorderOnPage(objects, id, "front")).toBeNull();
      expect(reorderOnPage(objects, "a", { targetId: id, side: "above" })).toBeNull();
    }
  });
});
