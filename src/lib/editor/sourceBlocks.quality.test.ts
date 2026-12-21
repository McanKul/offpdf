import { describe, expect, it } from "vitest";
import type { PageText, TextRun, TextVec } from "../types";
import contract from "./__fixtures__/text-edit-dto-contract.json";
import { blockText, fitParagraph, selectedParagraph, sourceBlocks, type Paragraph } from "./sourceBlocks";
import { fontsByKey } from "./sourceText";
import { planBatch } from "./sourceBatch";
import type { SourceTextObject } from "./types";

const page: PageText = { ...(contract.PageText as PageText), images: [], layers: [] };
const original = page.runs[0];
const fonts = fontsByKey(page.fonts);

function row(order: number, line: number, x = 40, text = "Invoice", w = 42): TextRun {
  const y = 720 - line * 15;
  return {
    ...original, id: String(order), order, line, origin: { x, y }, text,
    rect: { x, y: y - 2, w, h: 12 },
    metrics: { ...original.metrics!, effectiveSize: 12, tfSize: 12, originalWidth: w, nextObstacle: null },
  };
}

const blocks = (runs: TextRun[], edits: SourceTextObject[] = []) =>
  sourceBlocks({ ...page, runs }, edits, [], false, false) as Paragraph[];
const ids = (groups: Paragraph[]) => groups.map((b) => b.lines.map((l) => l.run.id));
const prose = [row(0, 0), row(1, 1), row(2, 2)];
const [paragraph] = blocks(prose);

describe("source paragraph boundaries", () => {
  it("keeps compact rows of a ledger separate, including right-aligned values", () => {
    const runs = [
      row(0, 0, 40, "Rent"), row(1, 0, 190, "$120.00", 45),
      row(2, 1, 40, "Water"), row(3, 1, 196, "$15.00", 39),
      row(4, 2, 40, "Phone"), row(5, 2, 190, "$160.00", 45),
    ];
    expect(ids(blocks(runs.reverse()))).toEqual([["0"], ["1"], ["2"], ["3"], ["4"], ["5"]]);
  });

  it("does not turn a dense text grid into giant column selections", () => {
    const runs = Array.from({ length: 10_000 }, (_, i) => row(i, Math.floor(i / 20), (i % 20) * 80));
    const found = blocks(runs);
    expect(found).toHaveLength(runs.length);
    expect(found.map((b) => b.key)).toEqual(runs.map((r) => r.id));
  });

  it("preserves aligned columns of body copy in their original baseline frame", () => {
    const runs = Array.from({ length: 9 }, (_, i) => row(i, Math.floor(i / 3), (i % 3) * 220,
      "A sentence stretching most of the way across this column.", 200));
    const rotated = runs.map((r) => ({
      ...r, dir: { x: 0, y: 1 }, origin: { x: -r.origin.y, y: r.origin.x },
    }));
    expect(ids(blocks(rotated.reverse()))).toEqual([["0", "3", "6"], ["1", "4", "7"], ["2", "5", "8"]]);
  });

  it("rejects nonoverlapping staggered cells even when their starts are less than three em apart", () => {
    const cells = blocks([row(0, 0, 40, "1234", 24), row(1, 1, 72, "5678", 24)]);
    expect(selectedParagraph(cells)).toBeNull();
  });

  it("bounds the spatial search even at PDF coordinates beyond integer precision", () => {
    expect(ids(blocks([row(0, 0, 1e24)]))).toEqual([["0"]]);
  });

  it("recognizes list items when PDF markers are separate runs", () => {
    const runs = [
      row(0, 0, 18, "•", 6), row(1, 0), row(2, 1),
      row(3, 2, 18, "•", 6), row(4, 2), row(5, 3),
    ];
    expect(ids(blocks(runs))).toEqual([["0"], ["1", "2"], ["3"], ["4", "5"]]);
  });

  it.each(["(a) Task", "iv. Task", "☑ Task", "•Task", "١. Task"])("recognizes %s as a new item", (text) => {
    expect(ids(blocks([prose[0], row(1, 1, 40, text), prose[2]]))).toEqual([["0"], ["1", "2"]]);
  });

  it("does not let a cleared row join independently moved text, but retains a whole-block move", () => {
    const document = { pageIndex: 0, sourcePageIndex: 0, fingerprint: page.fingerprint,
      duplicate: false, objects: [], images: [] };
    const edit = (b: Paragraph, delta: TextVec) =>
      planBatch(document, [b], { type: "move", delta }, () => "edit").texts;
    const delta = { x: 90, y: -40 };
    const moved = edit(paragraph, delta);
    const cleared = { ...moved[1], text: "", move: undefined };
    const whole = blocks(prose, [moved[0], cleared, moved[2]]);
    expect(ids(whole)).toEqual([["0", "1", "2"]]);
    expect(blockText(whole[0])).toBe("Invoice\n\nInvoice");
    const split = blocks(prose, [moved[0], cleared]);
    expect(ids(split)).toEqual([["0", "1"], ["2"]]);
    expect(selectedParagraph(split)).toBeNull();
  });
});

describe("PDF reflow", () => {
  it("preserves indentation, significant spaces, blank baselines and hard wraps", () => {
    expect(fitParagraph(paragraph, "  A  B  ", fonts, 160)).toEqual(["  A  B  ", "", ""]);
    expect(fitParagraph(paragraph, "A\r\n\r\nB", fonts, 160)).toEqual(["A", "", "B"]);
    expect(fitParagraph(paragraph, "A\n  \nB", fonts, 160)).toEqual(["A", "  ", "B"]);
    expect(fitParagraph(paragraph, "A\u2028B\u2029C", fonts)).toEqual(["A", "B", "C"]);
    expect(fitParagraph(paragraph, "Invoice Invoice\n\n", fonts, 43)).toEqual(["Invoice", "Invoice", ""]);
    expect(() => fitParagraph(paragraph, "A\n\nB\n\nC", fonts, 160)).toThrow(/more than/);
  });

  it("can reuse a hyphenated line break without adding a space or losing the hyphen", () => {
    expect(fitParagraph(paragraph, "In-\nvoice", fonts, 100)).toEqual(["In-voice", "", ""]);
    expect(fitParagraph(paragraph, "In-\nvoice", fonts, 34)).toEqual(["In-", "voice", ""]);
  });

  it("uses the available width on each original baseline before adjacent text", () => {
    const run = { ...prose[0], metrics: { ...prose[0].metrics!, nextObstacle: 44 } };
    const [limited] = blocks([run, prose[1], prose[2]]);
    expect(fitParagraph(limited, "Invoice Invoice Invoice", fonts, 160))
      .toEqual(["Invoice", "Invoice Invoice", ""]);
    const clipped = { ...prose[0], metrics: { ...prose[0].metrics!, visibleExtent: 44 } };
    expect(fitParagraph(blocks([clipped, prose[1]])[0], "Invoice Invoice", fonts, 160))
      .toEqual(["Invoice", "Invoice"]);
  });

  it("applies the backend limit per normalized Unicode line, without clipping the draft", () => {
    const full = "😀".repeat(1000);
    expect(fitParagraph(paragraph, full, fonts)).toEqual([full, "", ""]);
    expect(() => fitParagraph(paragraph, full + "!", fonts)).toThrow(/1000/);
    expect(() => fitParagraph(paragraph, " ".repeat(5000), fonts, 500)).toThrow(/1000/);
    expect(() => fitParagraph(paragraph, "Invoice", fonts, 0)).toThrow(/positive width/);
  });
});
