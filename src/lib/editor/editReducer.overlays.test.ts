import { describe, expect, it } from "vitest";
import {
  createHistoryState, editReducer, makeHighlightObject, makeImageObject, makeInkObject,
  makeLineObject, makeLinkObject, makeMarkupInkObject, makeNoteObject, makeRectObject,
  makeRedactObject, makeTextObject,
} from "./editReducer";
import { copyOverlays, pasteOverlays } from "./overlayClipboard";
import type { CanvasGroup, EditObject } from "./types";

const rect = { x: 40, y: 50, w: 100, h: 20 };
const first = makeRectObject("a", 0, rect);
const second = makeTextObject("b", 0, { ...rect, y: 115 });
const group = { id: "g", pageIndex: 0, name: "Heading", members: ["added:a", "added:b"] };
const page = { pageIndex: 0, box: { x: 0, y: 0, w: 300, h: 300 }, rotate: 0 as const };
const stroke = [{ x: 45, y: 50 }, { x: 120, y: 70 }];
const setup = (objects: EditObject[] = [first, second], groups: CanvasGroup[] = [group]) =>
  createHistoryState({ version: 1, objects, selectedIds: objects.map((o) => o.id), groups });

describe("overlay clipboard history", () => {
  it("pastes a group with links, annotations, redactions and paths on another page in one undo/redo step", () => {
    const link = makeLinkObject("l", 0, rect, { type: "goto", destPageIndex: 0 });
    const original = [first, link, second, makeNoteObject("n", 0, rect, "Author"),
      makeHighlightObject("h", 0, rect, ""), makeMarkupInkObject("m", 0, [stroke], ""),
      makeRedactObject("r", 0, rect), makeInkObject("i", 0, stroke), makeLineObject("p", 0, 20, 60, 30, 60)];
    const state = setup(original);
    let seq = 0;
    const clip = copyOverlays(original, page, [group])!;
    const paste = pasteOverlays(clip, { ...page, pageIndex: 1, rotate: 270 }, () => "new" + ++seq)!;
    const result = editReducer(state, { type: "ADD_MANY", ...paste });
    expect(result.present.selectedIds).toEqual(paste.objects.map((o) => o.id));
    expect(result.present.objects).toEqual([...original, ...paste.objects]);
    expect(result.present.groups).toEqual([group, ...paste.groups]);
    expect(result.past).toHaveLength(1);
    paste.groups[0].members.length = 0;
    const pastedLink = paste.objects[1];
    if (pastedLink.kind !== "link" || pastedLink.action.type !== "goto") throw Error("Missing link");
    pastedLink.action.destPageIndex = 10;
    expect(result.present.objects[original.length + 1]).toMatchObject({ action: { destPageIndex: 0 } });
    expect(result.present.groups?.[1].members).toHaveLength(2);
    const undo = editReducer(result, { type: "UNDO" });
    expect(undo.present).toEqual(state.present);
    expect(editReducer(undo, { type: "REDO" }).present).toEqual(result.present);
  });

  it("rejects identity collisions and invalid members even with no groups", () => {
    const state = setup([makeRectObject("other", 1, rect)], []);
    const source: EditObject = { ...second, kind: "sourcePaint", sourceFingerprint: "fp",
      sourcePageIndex: 0, locked: true, artwork: [] };
    for (const bad of [first, source, { ...second, locked: true }, { ...second, pageIndex: 1 },
      { ...second, id: "other" }, { ...second, id: "" }, { ...second, rect: { ...rect, w: 0 } },
      { ...second, objectRotate: NaN }, { ...second, rect: { ...rect, x: Infinity } },
      { ...makeHighlightObject("h", 0, rect, ""), quads: [1, 2] },
      { ...makeImageObject("i", 0, rect, "file"), effects: { crop: { ...rect } } }]) {
      expect(editReducer(state, { type: "ADD_MANY", objects: [first, bad], groups: [] })).toBe(state);
    }
    expect(editReducer(state, { type: "ADD_MANY", objects: [first, first] })).toBe(state);
  });

  it("never splices a new group into an existing, overlapping, or missing selection", () => {
    const state = setup([makeRectObject("other", 0, rect)], []);
    for (const groups of [[{ ...group, members: ["added:a", "added:other"] }], [{ ...group, pageIndex: 1 }],
      [{ ...group, members: ["added:a", "added:a"] }], [group, { ...group, id: "g2" }],
      [{ ...group, members: ["added:a", "source"] }], [{ ...group, id: "a" }]]) {
      expect(editReducer(state, { type: "ADD_MANY", objects: [first, second], groups })).toBe(state);
    }
  });
});

describe("selection transform history", () => {
  it("preserves paint order, contents and group identity and restores the entire selection in one step", () => {
    const state = setup();
    const before = state.present.objects;
    const applied = editReducer(state, { type: "TRANSFORM_SELECTION", before, objects: [
      { ...second, objectRotate: 30, content: "Ignored" }, { ...first, objectRotate: 30, fill: "#000" },
    ] });
    expect(applied.present).toEqual({ ...state.present, objects: before.map((o) => ({ ...o, objectRotate: 30 })) });
    expect(applied.past).toHaveLength(1);
    const undo = editReducer(applied, { type: "UNDO" });
    expect(undo.present).toEqual(state.present);
    expect(editReducer(undo, { type: "REDO" }).present).toEqual(applied.present);
  });

  it("rejects stale object or selection snapshots, partial groups, duplicates and competing gestures", () => {
    const state = setup();
    const action = { type: "TRANSFORM_SELECTION" as const, before: state.present.objects,
      objects: [first, second].map((o) => ({ ...o, objectRotate: 90 })) };
    expect(editReducer(state, { ...action, objects: state.present.objects })).toBe(state);
    expect(editReducer(state, { ...action, before: [...action.before] })).toBe(state);
    const partial = editReducer(state, { type: "SELECT", ids: ["a"] });
    expect(editReducer(partial, action)).toBe(partial);
    expect(editReducer(partial, { ...action, objects: action.objects.slice(0, 1) })).toBe(partial);
    expect(editReducer(state, { ...action, objects: [first, first] })).toBe(state);
    const gesture = editReducer(state, { type: "BEGIN_GESTURE" });
    expect(editReducer(gesture, action)).toBe(gesture);
  });

  it("refuses to rotate locked, unsupported or malformed members, including mismatched path frames", () => {
    for (const object of [{ ...second, locked: true }, makeLinkObject("b", 0, rect, { type: "goto", destPageIndex: 1 }),
      makeRedactObject("b", 0, rect), makeNoteObject("b", 0, rect, ""), makeHighlightObject("b", 0, rect, ""),
      makeMarkupInkObject("b", 0, [stroke], "")]) {
      const state = setup([first, object]);
      expect(editReducer(state, { type: "TRANSFORM_SELECTION", before: state.present.objects,
        objects: [{ ...first, objectRotate: 90 }, { ...object, objectRotate: 90, locked: false }] })).toBe(state);
    }
    const ink = makeInkObject("b", 0, stroke);
    const state = setup([first, ink]);
    for (const bad of [{ ...ink, points: [...stroke, stroke[0]] }, { ...ink, points: [{ x: NaN, y: 60 }, stroke[1]] },
      { ...ink, locked: true }, { ...ink, rect: { ...rect, x: 300 } }, { ...ink, rect: { ...rect, y: Infinity } },
      { ...ink, objectRotate: NaN }, { ...ink, pageIndex: 1 }, second]) {
      expect(editReducer(state, { type: "TRANSFORM_SELECTION", before: state.present.objects,
        objects: [{ ...first, objectRotate: 90 }, bad] })).toBe(state);
    }
  });
});
