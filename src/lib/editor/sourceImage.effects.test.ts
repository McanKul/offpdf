import { describe, expect, it } from "vitest";
import type { ImageEffects, PageText, TextPreview } from "../types";
import contract from "./__fixtures__/text-edit-dto-contract.json";
import { createHistoryState, editReducer, makeRectObject } from "./editReducer";
import { cloneObject, toExportDocument } from "./serialize";
import { planBatch, verifyBatch, type BlockAction } from "./sourceBatch";
import { sourceBlocks } from "./sourceBlocks";
import { imageEditsSignature, previewSignature, toImageEditIn } from "./sourceImage";
import type { SourceImageObject } from "./types";

const rect = { x: 10, y: 200, w: 80, h: 50 };
const model: PageText = {
  ...contract.PageText as PageText, runs: [],
  images: ["photo", "another"].map((locator) => ({ locator, rect, movable: true, reason: null })),
};
const page = { pageIndex: 0, sourcePageIndex: 0, fingerprint: model.fingerprint, duplicate: false, objects: [] };
const blocks = (images: SourceImageObject[]) => sourceBlocks(model, [], images, false, false);
const plan = (action: BlockAction, images: SourceImageObject[] = []) =>
  planBatch({ ...page, images }, [blocks(images)[0]], action, () => "image-edit").images;
const picture = (effects: ImageEffects, box = rect): BlockAction => ({ type: "picture", effects, rect: box });
const replacement = { path: "/Pictures/sun.jpg", sha256: "a1".repeat(32) };
const crop = { x: 0.125, y: 0.25, w: 0.75, h: 0.5 };
const effects = { replacement, turn: 1, flipY: true, crop };
const edited = plan(picture(effects));
const resized = plan({ type: "resize", rect: { x: 25, y: 190, w: 100, h: 60 } }, edited);
const removed = plan(picture({ remove: true }, resized[0].rect), resized);

function preview(newRect: TextPreview["verdicts"][number]["newRect"]): TextPreview {
  return {
    pagePdf: "JVBERg==", pageProblem: null, warnings: [],
    verdicts: [{ runId: "photo", ok: true, code: null, chars: [], reason: null, face: null,
      field: null, detail: null, deltaPt: 0, newRect, caretOffsets: null }],
  };
}

describe("per-occurrence picture edits", () => {
  it("carries effects through moves, resizes and explicit clearing without touching another occurrence", () => {
    const moved = plan({ type: "move", delta: { x: 5, y: -7 } }, resized);
    expect(moved[0]).toMatchObject({ id: edited[0].id, effects, move: { x: 20, y: -17 }, size: { w: 100, h: 60 } });
    expect(blocks(moved)[1]).toMatchObject({ key: "another", changed: false, rect });
    const cleared = plan(picture({}, moved[0].rect), moved);
    expect(cleared[0].effects).toBeUndefined();
    expect(cleared[0].move).toEqual(moved[0].move);
    expect(cleared[0].size).toEqual(moved[0].size);
    expect(plan({ type: "restore" }, moved)).toEqual([]);
    expect(plan(picture({ turn: 0, flipX: false, flipY: false, remove: false, crop: { x: 0, y: 0, w: 1, h: 1 } }), edited))
      .toEqual([]);
  });

  it("uses the same canonical fields for IPC, export and cache, including the replacement digest", () => {
    expect(toImageEditIn(edited[0])).toEqual({ locator: "photo", move: { x: 0, y: 0 }, effects });
    const exported = toExportDocument({ version: 1, objects: edited, selectedIds: [] }).objects[0] as SourceImageObject;
    expect(exported.effects).toEqual(effects);
    const copy = cloneObject(edited[0]) as SourceImageObject;
    for (const o of [copy, exported, toImageEditIn(edited[0])]) {
      expect(o.effects?.crop).not.toBe(edited[0].effects?.crop);
      expect(o.effects?.replacement).not.toBe(edited[0].effects?.replacement);
    }
    expect(edited[0].effects?.crop).not.toBe(crop);
    const reordered = { flipY: true, turn: 1, crop, replacement: { ...replacement, sha256: replacement.sha256.toUpperCase() } };
    expect(imageEditsSignature([{ ...edited[0], effects: reordered }])).toEqual(imageEditsSignature(edited));
    for (const patch of [
      { flipX: true }, { flipY: false }, { turn: 2 }, { crop: { ...crop, x: 0 } },
      { replacement: { ...replacement, path: "/Pictures/new.jpg" } },
      { replacement: { ...replacement, sha256: "bb".repeat(32) } }, { remove: true },
    ]) {
      expect(previewSignature([], plan(picture({ ...effects, ...patch })))).not.toEqual(previewSignature([], edited));
    }
  });

  it("preserves the exact prior placement when a rounded preview gets a new effect", () => {
    const box = { ...resized[0].rect, x: 25.0003, w: 99.9998 };
    const rounded = verifyBatch({ texts: [], images: resized }, preview(box));
    const [updated] = plan(picture({ flipX: true }, box), rounded.images);
    expect(updated.move).toEqual(resized[0].move);
    expect(updated.size).toEqual(resized[0].size);
    expect(updated.effects).toEqual({ flipX: true });
  });

  it.each([
    { turn: -1 }, { turn: 4 }, { turn: 1.5 }, { crop: { ...crop, w: 0 } }, { crop: { ...crop, y: 0.75 } },
    { crop: { ...crop, x: NaN } }, { replacement: { ...replacement, sha256: "" } }, { replacement: { ...replacement, path: " " } },
  ])("rejects invalid picture input %j before preview", (bad) => {
    expect(() => plan(picture(bad))).toThrow();
  });

  it("requires an explicit successful removal, not a stale retained image or a missing verdict", () => {
    const batch = { texts: [], images: removed };
    expect(toImageEditIn(removed[0])).toEqual({ locator: "photo", move: { x: 0, y: 0 }, effects: { remove: true } });
    expect(removed[0]).not.toHaveProperty("size");
    expect(removed[0]).not.toHaveProperty("move");
    expect(blocks(removed).map((o) => o.key)).toEqual(["another"]);
    expect(verifyBatch(batch, preview(null))).toEqual(batch);
    expect(() => verifyBatch(batch, preview(rect))).toThrow(/removal/);
    expect(() => verifyBatch(batch, { ...preview(null), verdicts: [] })).toThrow();
    expect(() => verifyBatch({ texts: [], images: edited }, preview(null))).toThrow();
    const refused = preview(null);
    refused.verdicts[0].ok = false;
    expect(() => verifyBatch(batch, refused)).toThrow();
  });
});

describe("picture edit history", () => {
  it("records effects-only changes, deduplicates equivalent edits and keeps a stable object ID", () => {
    const first = editReducer(createHistoryState(), { type: "UPSERT_SOURCE_IMAGE", object: edited[0] });
    const updated = editReducer(first, {
      type: "UPSERT_SOURCE_IMAGE", object: { ...edited[0], id: "other", effects: { ...effects, flipX: true } },
    });
    expect(updated.present.objects).toMatchObject([{ id: edited[0].id, effects: { ...effects, flipX: true } }]);
    expect(editReducer(updated, {
      type: "UPSERT_SOURCE_IMAGE", object: { ...edited[0], effects: { flipX: true, ...effects } },
    })).toBe(updated);
    expect(editReducer(updated, { type: "UNDO" }).present).toEqual(first.present);
    expect(editReducer(updated, { type: "REMOVE_SOURCE_IMAGE", pageIndex: 0, locator: "photo" }).present.objects)
      .toEqual([]);
  });

  it.each([1, 2])("removes only the hidden occurrence from groups with %i other members", (count) => {
    const overlays = [makeRectObject("a", 0, rect), makeRectObject("b", 0, rect)].slice(0, count);
    const members = overlays.map((o) => "added:" + o.id);
    const group = { id: "cover", name: "Header", pageIndex: 0, members: ["photo", ...members] };
    const other = { ...group, id: "another-page", pageIndex: 1 };
    const initial = createHistoryState({
      version: 1, objects: [...overlays, ...resized], selectedIds: [], groups: [group, other],
    });
    const next = editReducer(initial, {
      type: "APPLY_SOURCE_PAGE", pageIndex: 0, before: initial.present.objects, changes: removed,
    });
    expect(next.present.groups).toEqual(count === 1 ? [other] : [{ ...group, members }, other]);
    expect(toExportDocument(next.present).objects).toEqual([...overlays, ...removed]);
    const undo = editReducer(next, { type: "UNDO" });
    expect(undo.present).toEqual(initial.present);
    expect(editReducer(undo, { type: "REDO" }).present).toEqual(next.present);
    expect(editReducer(initial, { type: "UPSERT_SOURCE_IMAGE", object: removed[0] }).present).toEqual(next.present);
  });
});
