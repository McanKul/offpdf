import { describe, expect, it } from "vitest";
import { clipMarks, patchMarks, rebaseMarks, scalarLength } from "./inlineStyle";

const blue = { fill: "#1c4fb8" };
const word = { start: 2, end: 6, ...blue };
describe("native text selection style", () => {
  it("layers one attribute, merges equivalent runs and resets only the selection", () => {
    const bold = patchMarks([word], 4, 8, { fontKey: "f4-0" });
    expect(bold).toEqual([
      { ...word, end: 4 }, { ...word, start: 4, fontKey: "f4-0" },
      { start: 6, end: 8, fontKey: "f4-0" },
    ]);
    expect(patchMarks(bold, 4, 8, { fontKey: undefined })).toEqual([word]);
    expect(patchMarks(bold, 3, 7, { reset: true })).toEqual([
      { ...word, end: 3 }, { start: 7, end: 8, fontKey: "f4-0" },
    ]);
    expect(clipMarks([word], 4, 6)).toEqual([{ start: 0, end: 2, ...blue }]);
  });

  it("keeps the style on its text on insert, replace, delete and NFC normalization", () => {
    const text = "A word.";
    expect(rebaseMarks([word], text, "A bright word.")).toEqual([{ ...word, start: 9, end: 13 }]);
    expect(rebaseMarks([word], text, "A wide word.", { anchor: 2, head: 2 }))
      .toEqual([{ ...word, start: 7, end: 11 }]);
    expect(rebaseMarks([word], text, "A pageful.")).toEqual([{ ...word, end: 9 }]);
    expect(rebaseMarks([word], text, "A .")).toEqual([]);
    expect(rebaseMarks([word], text, "A words.")).toEqual([{ ...word, end: 7 }]);
    expect(rebaseMarks([word], text, "A word next.")).toEqual([word]);
    expect(rebaseMarks([word], text, "A world.")).toEqual([{ ...word, end: 7 }]);
    const decomposed = "İş🙂 s\u0327ık";
    expect(scalarLength(decomposed)).toBe(7);
    expect(rebaseMarks([word], text, "🙂 " + text)).toEqual([{ ...word, start: 4, end: 8 }]);
    expect(rebaseMarks([word], decomposed, decomposed.normalize("NFC"))).toEqual([word]);
  });
});
