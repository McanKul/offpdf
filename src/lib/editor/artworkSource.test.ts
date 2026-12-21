import { describe, expect, it } from "vitest";
import type { PageText } from "../types";
import contract from "./__fixtures__/text-edit-dto-contract.json";
import { artworkAction, bindArtwork } from "./artworkSource";
import { indexUnits } from "./canvasLayout";
import type { NativePaintItem } from "./nativePaint";
import { planBatch } from "./sourceBatch";
import { bounds, sourceBlocks } from "./sourceBlocks";

const base = contract.PageText as PageText;
const seed = base.runs[0];
const runs = ["a", "b"].map((id, order) => ({
  ...seed, id, order, origin: { ...seed.origin, y: seed.origin.y - 14 * order },
  rect: { ...seed.rect, y: seed.rect.y - 14 * order },
}));
const rect = bounds(runs.map((r) => r.rect));
const image = { locator: "photo", movable: true, reason: null, rect: { x: 10, y: 100, w: 50, h: 30 } };
const model = { ...base, runs, images: [image] };
const caption: NativePaintItem = { locator: "bt", kind: "text", stack: "s", changed: false, rank: 0, rect, members: ["a", "b"] };
const photo: NativePaintItem = { ...caption, kind: "image", locator: "do", members: ["photo"], rank: 1, rect: image.rect };
const snapshot = { pageIndex: 0, sourcePageIndex: 0, fingerprint: base.fingerprint, duplicate: false, objects: [], images: [] };
const blocks = sourceBlocks(model, [], [], false, false);
const index = indexUnits(blocks, [], new Map());

describe("PDF artwork links to source objects", () => {
  it("moves the exact rows from the current ink position without changing the text", () => {
    const binding = bindArtwork([caption], index.byKey).bindings.get("bt")!;
    expect(binding.targets).toHaveLength(1);
    expect(binding.item).toMatchObject({ canMove: true, canOpen: true, canResize: false });
    expect(artworkAction(binding, { ...rect, w: rect.w + 2 })).toBeNull();
    const action = artworkAction(binding, { ...rect, x: rect.x + 5 })!;
    const batch = planBatch(snapshot, binding.targets, action, () => "id");
    expect(batch.texts.map((t) => [t.runId, t.text, t.move])).toEqual(
      runs.map((r) => [r.id, r.text, { x: 5, y: 0 }]));
    expect(batch.images).toHaveLength(0);
  });

  it("can move a complete envelope of separate lines without opening a partial editor", () => {
    const split = indexUnits(sourceBlocks(model, [], [], true, false), [], new Map());
    const source = bindArtwork([caption], split.byKey).bindings.get("bt")!;
    expect(source.item).toMatchObject({ canMove: true, canOpen: false });
    expect(source.targets.map((b) => b.key)).toEqual(["a", "b"]);
  });

  it("does not take a neighbouring row, cross a group or guess missing IDs", () => {
    const group = { id: "g", pageIndex: 0, members: ["a", "b", "photo"] };
    const grouped = indexUnits(blocks, [group], new Map(group.members.map((id) => [id, group.id])));
    expect(bindArtwork([caption, photo], grouped.byKey).bindings.size).toBe(0);
    for (const members of [[], ["a"], ["b"], ["a", "b", "b"], ["a", "b", "missing"]]) {
      expect(bindArtwork([{ ...caption, members }], index.byKey).bindings.size).toBe(0);
    }
    const conflict = { ...caption, locator: "conflict", members: ["a"] };
    expect(bindArtwork([caption, conflict, photo], index.byKey).bindings.size).toBe(1);
  });

  it("translates and scales a tilted photo but refuses distortion, nonfinite bounds and no-ops", () => {
    const page = { ...model, images: [{ ...image, tilted: true }] };
    const byKey = indexUnits(sourceBlocks(page, [], [], false, false), [], new Map()).byKey;
    const source = bindArtwork([photo], byKey).bindings.get("do")!;
    expect(source.item).toMatchObject({ canOpen: true, canResize: true, fixedRatio: true });
    const box = image.rect;
    expect(artworkAction(source, { ...box, x: 8 })).toEqual({ type: "move", delta: { x: -2, y: 0 } });
    expect(artworkAction(source, { ...box, w: 100, h: 60 })?.type).toBe("resize");
    for (const bad of [box, { ...box, x: NaN }, { ...box, w: 60 }, { ...box, h: 0 }]) {
      expect(artworkAction(source, bad)).toBeNull();
    }
  });
});
