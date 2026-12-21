import { describe, expect, it } from "vitest";
import type { PageText, TextPreview } from "../types";
import contract from "./__fixtures__/text-edit-dto-contract.json";
import { planBatch, verifyBatch, type SourceBatch } from "./sourceBatch";
import { sourceBlocks } from "./sourceBlocks";

const base = contract.PageText as PageText;
const seed = base.runs[0];
const model: PageText = {
  ...base,
  runs: ["a", "b"].map((id, order) => ({
    ...seed, id, order, origin: { ...seed.origin, y: seed.origin.y - 14 * order },
    rect: { ...seed.rect, y: seed.rect.y - 14 * order },
  })),
  images: [{ locator: "photo", movable: true, reason: null, rect: { x: -5, y: 120, w: 44, h: 82 } }],
};
let sequence = 0;
const id = () => String(++sequence);
function snapshot({ texts, images }: SourceBatch = { texts: [], images: [] }) {
  return {
    page: { pageIndex: 3, sourcePageIndex: 0, fingerprint: model.fingerprint, duplicate: false, objects: texts, images },
    blocks: sourceBlocks(model, texts, images, false, false),
  };
}
const { page, blocks } = snapshot();
const delta = { x: 12, y: -3 };
const move = { type: "move" as const, delta };
const moved = planBatch(page, blocks, move, id);

function preview(batch: SourceBatch): TextPreview {
  return {
    pagePdf: "JVBERg==", pageProblem: null, warnings: [],
    verdicts: [...batch.texts, ...batch.images].map((o) => ({
      runId: o.kind === "sourceText" ? o.runId : o.locator, ok: true, code: null, chars: [],
      reason: null, face: null, field: null, detail: null, deltaPt: 0, newRect: { ...o.rect }, caretOffsets: null,
    })),
  };
}

describe("source page verification", () => {
  it("matches each requested ID exactly once, independently of verdict order", () => {
    const result = preview(moved);
    result.verdicts.reverse();
    expect(verifyBatch(moved, result)).toEqual(moved);
    const repeated = { ...moved, texts: [moved.texts[0], moved.texts[0]] };
    expect(() => verifyBatch(repeated, result)).toThrow();
    expect(() => verifyBatch(moved, { ...result, pagePdf: " " })).toThrow();
  });

  it.each([{ x: NaN }, { y: Infinity }, { w: -1 }, { h: -1 }, { w: Infinity }])(
    "refuses the whole mixed edit when a text verdict has invalid bounds %j", (invalid) => {
      const result = preview(moved);
      Object.assign(result.verdicts[1].newRect!, invalid);
      expect(() => verifyBatch(moved, result)).toThrow(/invalid bounds/);
    },
  );

  it("rejects old positions and wrong image dimensions, even on a move-only request", () => {
    for (const [index, rect] of [
      [0, seed.rect], [2, model.images[0].rect], [2, { ...moved.images[0].rect, w: 45 }],
    ] as const) {
      const result = preview(moved);
      result.verdicts[index].newRect = rect;
      expect(() => verifyBatch(moved, result)).toThrow(/position/);
    }
  });

  it("allows rounding, and trusts Rust for changed font bearings and degenerate text extents", () => {
    const text = { ...moved.texts[0], style: { sizePt: 19 } };
    const batch = { ...moved, texts: [text, { ...moved.texts[1], text: "Changed" }] };
    const result = preview(batch);
    result.verdicts[0].newRect = { x: -32, y: 103, w: 0, h: 21 };
    result.verdicts[1].newRect = { x: 98, y: 103, w: 21, h: 0 };
    result.verdicts[2].newRect!.x += 0.0009;
    expect(verifyBatch(batch, result).texts.map((o) => o.rect)).toEqual(result.verdicts.slice(0, 2).map((v) => v.newRect));
  });
});

describe("source page planning", () => {
  it("never overwrites a newer edit from a stale block or a duplicate selection", () => {
    const current = snapshot(moved);
    expect(() => planBatch(current.page, blocks, move, id)).toThrow(/selection/);
    expect(() => planBatch(page, [blocks[0], blocks[0]], move, id)).toThrow(/selection/);
    expect(() => planBatch({ ...current.page, sourcePageIndex: 4 }, current.blocks, move, id)).toThrow(/page/);
  });

  it("keeps deleted rows unplaced until they are refilled at the paragraph's new displacement", () => {
    const removed = planBatch(page, [blocks[0]], { type: "replace", lines: ["", "Changed"] }, id);
    const current = snapshot(removed);
    const next = planBatch(current.page, current.blocks, move, id);
    expect(next.texts[0].move).toBeUndefined();
    expect(next.texts[0].rect).toEqual(seed.rect);
    const result = preview(next);
    result.verdicts[0].newRect = null;
    const updated = snapshot(verifyBatch(next, result));
    const filled = planBatch(updated.page, [updated.blocks[0]], { type: "replace", lines: ["Again", "Changed"] }, id);
    expect(filled.texts.map((o) => o.move)).toEqual([delta, delta]);
    expect(filled.texts.map((o) => o.id)).toEqual(removed.texts.map((o) => o.id));
    expect(filled.images).toEqual(next.images);
  });

  it("does not turn displacement overflow into a restore", () => {
    const huge = { type: "move" as const, delta: { x: Number.MAX_VALUE, y: 0 } };
    const current = snapshot(planBatch(page, blocks, huge, id));
    expect(() => planBatch(current.page, current.blocks, huge, id)).toThrow(/placement/);
  });

  it("recomputes an arranged image from its source instead of accumulating preview drift", () => {
    const result = preview(moved);
    result.verdicts[2].newRect!.x += 0.0009;
    const current = snapshot(verifyBatch(moved, result));
    const next = planBatch(current.page, [current.blocks[1]], {
      type: "arrange", deltas: new Map([["photo", { x: 1, y: 0 }]]),
    }, id);
    expect(next.images[0].move).toEqual({ x: 13, y: -3 });
    expect(next.images[0].rect).toEqual({ x: 8, y: 117, w: 44, h: 82 });
    expect(next.texts).toEqual(current.page.objects);
  });
});
