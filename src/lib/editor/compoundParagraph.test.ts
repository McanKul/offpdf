import { describe, expect, it } from "vitest";
import type { PageText, TextRun } from "../types";
import contract from "./__fixtures__/text-edit-dto-contract.json";
import { bindArtwork } from "./artworkSource";
import { indexUnits, memberKeys } from "./canvasLayout";
import { canToggleLayer } from "./layerView";
import { planBatch } from "./sourceBatch";
import { blockText, canEditParagraph, selectedParagraph, sourceBlocks, type Paragraph } from "./sourceBlocks";
import { selectionStyle } from "./sourceFormat";
import { canTurnBlock } from "./sourceTurn";
import type { SourceTextObject } from "./types";

const base = contract.PageText as PageText;
const seed = base.runs[0];
const document = { pageIndex: 0, sourcePageIndex: 0, fingerprint: base.fingerprint,
  duplicate: false, objects: [], images: [] };
const delta = { x: -7, y: 3 };
let seq = 0;
const id = () => String(++seq);

function run(order: number, line: number, x: number, w: number, text: string, mono = false): TextRun {
  const y = 500 - 16 * line;
  return {
    ...seed, id: String(order), order, line, text, origin: { x, y }, rect: { x, y: y - 3, w, h: 12 },
    ascent: 9, descent: 3, dir: { x: 1, y: 0 },
    metrics: { ...seed.metrics!, originalWidth: w, effectiveSize: mono ? 10 : 12, surface: [mono ? "code" : "body"] },
  };
}
const list = [
  run(0, 0, 18, 11, "3."), run(1, 0, 34, 40, "Choose "), run(2, 0, 77, 24, "blue", true),
  run(3, 0, 101, 3, "."), run(4, 1, 36, 28, "Then"), run(5, 1, 67, 30, "green", true),
  run(6, 2, 34, 80, "and finish."), run(7, 3, 18, 11, "4."), run(8, 3, 34, 48, "Next item"),
];
function layout(runs: TextRun[], edits: SourceTextObject[] = [], split = false, membership = new Map<string, string>()) {
  const blocks = sourceBlocks({ ...base, layers: [], images: [], runs }, edits, [], split, false, membership) as Paragraph[];
  const groups = [...new Set(membership.values())].map((id) => ({
    id, members: [...membership.keys()].filter((k) => membership.get(k) === id), pageIndex: 0,
  }));
  const index = indexUnits(blocks, groups, membership);
  const items = (key: string) => index.byKey.get(key)!.items.filter((b): b is Paragraph => b.kind === "text");
  const members = (key: string) => items(key).flatMap(memberKeys);
  return { blocks, ...index, items, members };
}

describe("composite paragraph movement", () => {
  it("takes a hanging marker, mixed fonts, punctuation and wraps, but not the following item", () => {
    const h = layout([...list].reverse());
    expect(h.members("5")).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
    expect(h.members("7")).toEqual(["7", "8"]);
    expect(h.resolve(["0", "2", "4", "6"])).toHaveLength(1);
    expect(h.byKey.get("5")?.group).toBeUndefined();
    expect(selectedParagraph(h.items("2"))).toBeNull();
    // Prefixes aren't joined to lower baselines across intervening styles.
    const part = h.blocks.find((b) => b.key === "1")!;
    expect(blockText(part)).toBe("Choose ");
    expect(canEditParagraph(part)).toBe(true);
    const change = planBatch(document, [part], { type: "replace", lines: ["Pick "] }, id);
    const moved = planBatch({ ...document, objects: change.texts }, layout(list, change.texts).items("2"),
      { type: "move", delta }, id);
    expect(moved.texts.map((o) => o.text)).toEqual(["3.", "Pick ", "blue", ".", "Then", "green", "and finish."]);
    expect(moved.texts.every((o) => o.move?.x === delta.x && o.move.y === delta.y)).toBe(true);
    expect(layout(list, moved.texts).members("0")).toEqual(h.members("0"));
    expect(layout(list, moved.texts, true).members("2")).toEqual(["2"]);
  });

  it("respects gutters, baseline orientation and increased spacing between paragraphs", () => {
    const rows = [
      run(0, 0, 20, 28, "Net"), run(1, 0, 50, 18, "USD", true), run(2, 0, 79, 35, "North"),
      run(3, 1, 20, 45, "total"), run(4, 1, 79, 39, "region"),
      run(5, 2.3, 20, 40, "Other"), run(6, 2.3, 63, 10, "ID", true),
    ];
    for (const dir of [{ x: 1, y: 0 }, { x: 0, y: -1 }, { x: 0.8, y: 0.6 }]) {
      const h = layout(rows.map(({ origin: { x, y }, ...r }) => ({
        ...r, dir, origin: { x: x * dir.x - y * dir.y, y: y * dir.x + x * dir.y },
      })));
      expect(h.members("1")).toEqual(["0", "1", "3"]);
      expect(h.members("2")).toEqual(["2", "4"]);
      expect(h.members("5")).toEqual(["5", "6"]);
    }
  });

  it("uses measured hanging indents, without treating adjacent numbered items as a ledger", () => {
    const rows = [
      { ...run(0, 0, 20, 89, "1. In the garden"), caretOffsets: [0, 6, 9, 16] },
      run(1, 1, 36, 65, "more text"),
      run(2, 2, 20, 9, "2."), run(3, 2, 42, 38, "A pear"),
      run(4, 3, 20, 9, "3."), run(5, 3, 42, 38, "A plum"),
    ];
    const h = layout(rows);
    expect(h.members("1")).toEqual(["0", "1"]);
    expect(h.members("2")).toEqual(["2", "3"]);
    expect(h.members("4")).toEqual(["4", "5"]);
  });

  it("respects explicit membership, independently moved pieces and PDF layer identity", () => {
    const h = layout(list, [], false, new Map([["2", "user"], ["7", "user"]]));
    expect(h.members("2")).toEqual(["2", "7"]);
    expect(h.byKey.get("2")?.group?.id).toBe("user");
    expect(h.members("0")).not.toContain("2");
    const single = layout(list, [], true).items("2");
    const edit = planBatch(document, single, { type: "move", delta }, id);
    expect(layout(list, edit.texts).members("2")).toEqual(["2"]);
    const page = { ...base, images: [], runs: list, layers: [{ name: "Reference", members: ["2"] }] };
    const blocks = sourceBlocks(page, [], [], false, false);
    expect(indexUnits(blocks, [], new Map()).byKey.get("2")?.items.map((b) => b.key)).toEqual(["2"]);
  });

  it("binds artwork only when its text IDs include the entire visual unit", () => {
    const h = layout(list);
    const anchor = { locator: "ink", kind: "text" as const, rank: 0, stack: "p", changed: false,
      rect: list[0].rect, members: h.members("4") };
    const full = bindArtwork([anchor], h.byKey).bindings.get("ink")!;
    expect(full.item).toMatchObject({ canMove: true, canOpen: false });
    expect(full.targets).toEqual(h.items("0"));
    expect(bindArtwork([{ ...anchor, members: ["2"] }], h.byKey).bindings.size).toBe(0);
  });
});

describe("move-only text inside a paragraph", () => {
  const protectedRun: TextRun = { ...list[2], text: "e\u0301", editable: false, reason: "ACTUAL_TEXT",
    metrics: null, style: null };
  const runs = list.map((r) => r.id === "2" ? { ...protectedRun, moveOnly: true } : r);
  const h = layout(runs);
  const fragment = h.blocks.find((b) => b.key === "2")!;

  it("refuses a partial drag without an explicit move-only capability", () => {
    const guarded = layout(list.map((r) => r.id === "2" ? protectedRun : r));
    expect(guarded.members("4")).toEqual(h.members("4"));
    expect(() => planBatch(document, guarded.items("4"), { type: "move", delta }, id)).toThrow(/cannot/);
  });

  it("moves the original spelling exactly, and supports subsequent alignment and restore", () => {
    const first = planBatch(document, h.items("1"), { type: "move", delta }, id);
    expect(first.texts.find((o) => o.runId === "2")).toMatchObject({
      originalText: "e\u0301", text: "e\u0301", move: delta, style: {},
    });
    const moved = layout(runs, first.texts);
    const deltas = new Map(moved.items("1").map((b) => [b.key, { x: 0, y: 5 }]));
    const second = planBatch({ ...document, objects: first.texts }, moved.items("2"), { type: "arrange", deltas }, id);
    expect(second.texts.find((o) => o.runId === "2")?.move).toEqual({ x: -7, y: 8 });
    expect(planBatch({ ...document, objects: second.texts }, layout(runs, second.texts).items("0"),
      { type: "restore" }, id).texts).toEqual([]);
  });

  it("never treats permission to move as permission to edit, hide, scale or rotate", () => {
    expect(canEditParagraph(fragment)).toBe(false);
    expect(canTurnBlock(fragment)).toBe(false);
    expect(selectionStyle(h.items("1"))).toBeNull();
    expect(canToggleLayer(h.byKey.get("1"), "hidden")).toBe(false);
    expect(canToggleLayer(h.byKey.get("1"), "locked")).toBe(true);
    for (const text of ["", "replacement"]) {
      expect(() => planBatch(document, [fragment], { type: "replace", lines: [text] }, id)).toThrow(/only be moved/);
    }
    expect(() => planBatch(document, h.items("2"), { type: "format", change: { bold: true } }, id)).toThrow();
    expect(() => planBatch(document, h.items("2"), { type: "scale", scale: 1.25, pivot: delta }, id)).toThrow();
  });
});
