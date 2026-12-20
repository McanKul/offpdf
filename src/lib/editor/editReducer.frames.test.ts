import { describe, expect, it } from "vitest";
import { createHistoryState, editReducer, makeSourceTextObject } from "./editReducer";
import type { FrameChange } from "./types";

const first = { pageIndex: 0, members: ["a", "b"], width: 100 };
const second = { pageIndex: 0, members: ["c"], width: 80 };
const untouched = { pageIndex: 0, members: ["d"], width: 50 };
const other = { ...first, pageIndex: 1 };
const start = createHistoryState({
  version: 1, objects: [], selectedIds: [], frames: [first, second, untouched, other],
});
const page = { type: "APPLY_SOURCE_PAGE" as const, pageIndex: 0, before: start.present.objects };
const text = makeSourceTextObject("id", 0, { x: 10, y: 20, w: 40, h: 15 }, {
  sourceFingerprint: "file", sourcePageIndex: 0, runId: "a", originalText: "A", text: "A", style: { sizePt: 15 },
});

describe("paragraph frame transactions", () => {
  it("resizes multiple paragraphs with source edits in a single undo and redo", () => {
    const frame = [{ members: ["a", "b"], width: 150 }, { members: ["c"], width: 120 }];
    const next = editReducer(start, { ...page, changes: [text], frame });
    expect(next.past).toHaveLength(1);
    expect(next.present.objects).toEqual([text]);
    expect(next.present.frames).toEqual([untouched, other, { ...first, width: 150 }, { ...second, width: 120 }]);
    frame[0].members[0] = "mutated";
    expect(next.present.frames?.[2].members).toEqual(["a", "b"]);
    const undone = editReducer(next, { type: "UNDO" });
    expect(undone.present).toEqual(start.present);
    expect(editReducer(undone, { type: "REDO" }).present).toEqual(next.present);
  });

  it("refuses all edits when any frame is invalid or two requests claim the same line", () => {
    const invalid: FrameChange[] = [
      { members: [] }, { members: [""] }, { members: ["c", "c"] }, { members: ["c", "b"] },
      ...[0, -1, NaN, Infinity].map((width) => ({ members: ["c"], width })),
    ];
    for (const change of invalid) {
      const frame = [{ members: ["a", "b"], width: 150 }, change];
      expect(editReducer(start, { ...page, changes: [text], frame })).toBe(start);
    }
  });

  it("keeps unchanged frames, ignores no-ops and supports removals with additions", () => {
    for (const frame of [[], [second, first], first, [{ members: ["missing"] }]]) {
      expect(editReducer(start, { ...page, frame })).toBe(start);
    }
    const frame = [second, { members: ["b"] }, { members: ["e"], width: 90 }];
    const next = editReducer(start, { ...page, frame });
    expect(next.present.frames).toEqual([second, untouched, other, { pageIndex: 0, members: ["e"], width: 90 }]);
    expect(next.past).toHaveLength(1);
    expect(editReducer(start, { ...page, frame: { members: ["b"] } }).present.frames)
      .toEqual([second, untouched, other]);
  });
});
