import { describe, expect, it } from "vitest";
import { artworkMembership, artworkSelection, transformShapes } from "./artworkGroups";
import { type NativePaintItem, type NativePaintEdit } from "./nativePaint";

const rect = { x: 21, y: 36, w: 40, h: 23 };
const line: NativePaintItem = { locator: "line", rank: 0, stack: "q", kind: "path", rect, changed: false };
const image: NativePaintItem = { ...line, kind: "image", locator: "image", rank: 1, members: ["instance1"] };
const label: NativePaintItem = { ...line, kind: "text", locator: "label", rank: 2, members: ["a", "b"] };

describe("Artwork groups", () => {
  it("projects the right source occurrences even when another view has its own group", () => {
    const { byId, source } = artworkMembership([
      { id: "g", pageIndex: 0, members: ["paint:line", "paint:label", "paint:image"] },
      { id: "h", pageIndex: 0, members: ["other", "added:x"] },
    ], [line, label, image, { ...image, locator: "copy", members: ["instance2"] }]);
    expect(byId.get("line")).toEqual(["line", "label", "image"]);
    expect(byId.get("label")).toBe(byId.get("line"));
    expect(byId.has("other")).toBe(false);
    expect([...source.keys()]).toEqual(["a", "b", "instance1"]);
  });

  it("rejects missing, locked or unverified members before moving anything", () => {
    for (const second of [image, { ...image, locked: true }, { ...image, canMove: false }, label]) {
      const plan = artworkSelection(["line", "image"], [line, second], new Map());
      expect(plan.hint).toBeTruthy();
    }
  });

  it("moves only the selected vector and keeps ranks, colour, size and unrelated image edits", () => {
    const edits: NativePaintEdit[] = [{ locator: "image", rank: 0 }, { locator: "line", rank: 1, fill: "#000099" }];
    const resized = { ...line, rect: { ...rect, w: 86 } };
    const shapes = new Map([["line", resized]]);
    const result = transformShapes([line, image], edits, shapes, { x: -3, y: 1 });
    expect(result).toEqual([edits[0], { ...edits[1], rect: { ...rect, x: 18, y: 37, w: 86 } }]);
    expect(edits[1]).not.toHaveProperty("rect");
    expect(transformShapes([image], edits, shapes, { x: -3, y: 0 })).toBeNull();
    expect(transformShapes([line], [], shapes, { x: Infinity, y: 0 })).toBeNull();
  });

  it("returning to the original ink clears only the position change", () => {
    const moved = { ...line, rect: { ...rect, y: 44 } };
    const shapes = new Map([["line", moved]]);
    const edit = { locator: "line", rect: moved.rect };
    expect(transformShapes([line], [edit], shapes, { x: 0, y: -8 })).toEqual([]);
    expect(transformShapes([line], [{ ...edit, stroke: "#ffcc55" }], shapes, { x: 0, y: -8 }))
      .toEqual([{ locator: "line", stroke: "#ffcc55" }]);
  });
});
