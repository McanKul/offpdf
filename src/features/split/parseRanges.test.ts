import { describe, expect, it } from "vitest";
import { parseRanges } from "./parseRanges";

describe("split ranges", () => {
  it.each([
    ["1-3,1-3", 2, "1-3", 1],
    ["2,2-2", 2, "2-2", 1],
    ["2-2,2", 2, "2", 1],
    ["1-2, 3, 01 - 02", 3, "01 - 02", 1],
    ["3,1-2,2-3,1-2", 4, "1-2", 2],
  ])("identifies the repeated entry in %s", (input, index, entry, first) => {
    expect(parseRanges(input, 3)).toEqual({
      ok: false,
      error: `Remove entry ${index} (“${entry}”). It repeats entry ${first}.`,
    });
  });

  it("keeps distinct overlapping ranges in the requested order", () => {
    expect(parseRanges("2-3,1-2", 3)).toEqual({
      ok: true,
      ranges: [{ start: 2, end: 3 }, { start: 1, end: 2 }],
    });
  });
});
