import { describe, expect, it } from "vitest";
import type { PageText, TextEditVerdict } from "../types";
import type { Paragraph } from "./sourceBlocks";
import contract from "./__fixtures__/text-edit-dto-contract.json";
import { caretPoint, moveCaret, paragraphCarets, paragraphHit, paragraphStops, wordAt } from "./paragraphCaret";
import { makeMapping, pdfToViewport, viewportToPdf } from "./coords";

const run = { ...(contract.PageText as PageText).runs[0],
  origin: { x: 40, y: 590 }, dir: { x: 1, y: 0 }, ascent: 9, descent: 3 };
const block: Paragraph = {
  key: run.id, kind: "text", label: "ABC X DEF", rect: run.rect, locked: null, changed: true,
  lines: [{ run, edit: {
    kind: "sourceText", id: "edited", runId: run.id, locked: true, pageIndex: 0,
    rect: run.rect, originalText: run.text, sourceFingerprint: "fp", sourcePageIndex: 0,
    text: "ABC\nX\nDEF", style: { lineHeightPt: 19 }, move: { x: 7, y: -3 },
  } }],
};
const checked: TextEditVerdict = {
  runId: run.id, ok: true, code: null, chars: [], reason: null, face: null, field: null,
  detail: null, deltaPt: 0, newRect: run.rect, caretOffsets: [0, 11, 15, 23, 0, 5, 0, 10, 16, 26],
};
const rows = paragraphCarets(block, "ABC X DEF", new Map(), [checked]);

describe("paragraph selection on the rendered PDF", () => {
  it("maps scalar offsets back to textarea boundaries without splitting non-BMP or decomposed letters", () => {
    expect(paragraphStops("e\u0301🍎 a", ["é🍎", "a"])).toEqual([[0, 2, 4], [5, 6]]);
    expect(paragraphStops("a  b\nc", ["a", " b c"])).toEqual([[0, 1], [2, 3, 4, 5, 6]]);
    expect(paragraphStops("hy-\nphen", ["hy-phen"])).toEqual([[0, 1, 2, 4, 5, 6, 7, 8]]);
    expect(paragraphStops("same", ["some"])).toBeNull();
    expect(paragraphStops("visible extra", ["visible"])).toBeNull();
  });

  it("distinguishes a fragment's own leading space from a separator in the draft", () => {
    const parts = ["é", " B", "👋", "C"];
    expect(paragraphStops("e\u0301 B 👋\nC", parts, ["", "", " ", "\n"]))
      .toEqual([[0, 2], [2, 3, 4], [5, 7], [8, 9]]);
    expect(paragraphStops("AB", ["A", "B"], ["", " "])).toBeNull();
    expect(paragraphStops("A B", ["A", "B"], ["", ""])).toBeNull();
    expect(paragraphStops("A\nB", ["A", "B"], ["", ""])).toBeNull();
    expect(paragraphStops("A B", ["A", "B"], ["", "\n"])).toBeNull();
  });

  it.each([[1, 0], [0, -1], [-1, 0], [0, 1], [0.8, 0.6]])(
    "hits and navigates visual baselines split into fragments along (%s, %s)", (x, y) => {
      const segment = (text: string, along: number, down: number) => ({ run: {
        ...run, id: text, text, dir: { x, y },
        origin: { x: 40 + along * x + down * y, y: 590 + along * y - down * x },
        caretOffsets: Array.from({ length: text.length + 1 }, (_, i) => i * 5),
      } });
      const fragments = paragraphCarets({ ...block, lines: [
        segment("AB", 0, 0), segment(" CD", 10, 0.25),
        segment("X", 0, 18),
        segment("EF", 0, 36), segment("GH", 15, 36),
      ] }, "AB CD\nX\nEF GH", new Map(), [], ["", "", "\n", "\n", " "]);
      expect(fragments).toHaveLength(5);
      expect(paragraphHit(fragments, caretPoint(fragments[1], 2, 3))).toBe(4);
      expect(paragraphHit(fragments, caretPoint(fragments[4], 1, 3))).toBe(12);
      expect(paragraphHit(fragments, caretPoint(fragments[2], 1, 3))).toBe(7);
      expect(moveCaret(fragments, 4, "Home")?.head).toBe(0);
      expect(moveCaret(fragments, 1, "End")?.head).toBe(5);
      expect(moveCaret(fragments, 4, "ArrowUp")?.head).toBe(0);
      expect(moveCaret(fragments, 9, "ArrowDown")?.head).toBe(13);
      const down = moveCaret(fragments, 4, "ArrowDown");
      expect(down?.head).toBe(7);
      expect(moveCaret(fragments, 7, "ArrowDown", down?.aim)?.head).toBe(12);
      expect(moveCaret(fragments, 7, "ArrowUp", down?.aim)?.head).toBe(4);
    });

  it("uses the checked PDF advances, displacement and per-line origins after wrapping", () => {
    expect(rows.map((row) => row.offsets)).toEqual([[0, 11, 15, 23], [0, 5], [0, 10, 16, 26]]);
    expect(rows.map((row) => row.origin)).toEqual([{ x: 47, y: 587 }, { x: 47, y: 568 }, { x: 47, y: 549 }]);
    expect(paragraphHit(rows, { x: 58, y: 552 })).toBe(7);
    expect(paragraphHit(rows, { x: 800, y: 571 })).toBe(5);
    expect(paragraphHit([], { x: 30, y: 570 })).toBeNull();
  });

  it("keeps the PDF column when moving across a shorter row", () => {
    const jump = moveCaret(rows, 2, "ArrowDown");
    expect(jump?.head).toBe(5);
    expect(moveCaret(rows, 5, "ArrowDown", jump?.aim)?.head).toBe(8);
    expect(moveCaret(rows, 8, "Home")?.head).toBe(6);
    expect(moveCaret(rows, 4, "End")?.head).toBe(5);
    expect(moveCaret(rows, 0, "ArrowLeft")).toBeNull();
  });

  it("preserves selection on zoomed and cropped pages at every quarter-turn", () => {
    for (const rotate of [0, 90, 180, 270] as const) {
      const map = makeMapping({ rotate, pageIndex: 0, box: { x: 20, y: 35, w: 600, h: 740 } }, 1294, 905);
      const point = pdfToViewport(caretPoint(rows[2], 2, 4), map);
      expect(paragraphHit(rows, viewportToPdf(point, map))).toBe(8);
    }
  });

  it.each([
    [1, 0, -1], [2, -1, 0], [3, 0, 1],
  ])("composes %i quarter-turns with the source baseline for word selection", (turn, dx, dy) => {
    const edit = { ...block.lines[0].edit!, text: "ABC", style: { turn } };
    const proof = [{ ...checked, caretOffsets: [0, 11, 15, 23] }];
    const caret = (dir: typeof run.dir) => paragraphCarets(
      { ...block, lines: [{ run: { ...run, dir }, edit }] }, "ABC", new Map(), proof,
    )[0];
    const horizontal = caret(run.dir);
    expect(caretPoint(horizontal, 2, 0)).toEqual({ x: 47 + 15 * dx, y: 587 + 15 * dy });
    const reopened = caret({ x: 0, y: 1 });
    expect(paragraphHit([reopened], { x: 47 - 15 * dy, y: 587 + 15 * dx })).toBe(2);
    expect(run.dir).toEqual({ x: 1, y: 0 });
  });

  it("selects a whole word on either side of a punctuation boundary", () => {
    expect(wordAt("Çizgi, öğe", 2)).toEqual([0, 5]);
    expect(wordAt("Çizgi, öğe", 5)).toEqual([0, 5]);
    expect(wordAt("Çizgi, öğe", 10)).toEqual([7, 10]);
  });
});
