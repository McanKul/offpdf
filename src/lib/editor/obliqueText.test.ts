import { describe, expect, it } from "vitest";
import type { PageText } from "../types";
import contract from "./__fixtures__/text-edit-dto-contract.json";
import { makeMapping, pdfToViewport, viewportToPdf } from "./coords";
import { insideLine, obliqueFrame, obliqueOutlines } from "./obliqueText";
import { paragraphCarets, paragraphHit } from "./paragraphCaret";
import { type Paragraph, sourceBlocks } from "./sourceBlocks";
import { isTurnedLine } from "./sourceTurn";

const page = contract.PageText as PageText;
const box = { x: 41, y: 65, w: 520, h: 640 };

function caption(degrees: number) {
  const angle = degrees * Math.PI / 180;
  const x = Math.cos(angle), y = Math.sin(angle);
  const point = (along: number, rise: number) => ({ x: 215 + along * x - rise * y, y: 420 + along * y + rise * x });
  const corners = [point(0, 9), point(60, 9), point(60, -3), point(0, -3)];
  const w = Math.abs(x) * 60 + Math.abs(y) * 12, h = Math.abs(y) * 60 + Math.abs(x) * 12;
  const rect = { x: point(30, 3).x - w / 2, y: point(30, 3).y - h / 2, w, h };
  const run = { ...page.runs[0], text: "Test me", rect, origin: point(0, 0), dir: { x, y },
    ascent: 9, descent: 3, caretOffsets: [0, 10, 20, 30, 40, 44, 52, 60] };
  const [block] = sourceBlocks({ ...page, runs: [run], images: [] }, [], [], false, false) as Paragraph[];
  return { block, line: block.lines[0], corners, point };
}

describe("angled native line geometry", () => {
  it.each([-135, -45, -17, 15, 45, 130, 220, 330])(
    "uses the baseline, not the enclosing box, at %i° on cropped, rotated pages", (degrees) => {
      const { block, line, corners, point } = caption(degrees);
      expect(isTurnedLine(line)).toBe(true);
      const rows = paragraphCarets(block, "Test me", new Map());
      for (const rotate of [0, 90, 180, 270] as const) {
        const mapping = makeMapping({ box, rotate, pageIndex: 0 }, 1095, 853);
        const frame = obliqueFrame(line, mapping)!;
        const outline = obliqueOutlines(block, mapping)![0];
        corners.forEach((corner, i) => {
          const expected = pdfToViewport(corner, mapping);
          expect(outline[i].x).toBeCloseTo(expected.x, 7);
          expect(outline[i].y).toBeCloseTo(expected.y, 7);
        });
        const click = pdfToViewport(point(52, 4), mapping);
        expect(insideLine(frame, click, 24)).toBe(true);
        expect(insideLine(frame, pdfToViewport(point(32, 21), mapping), 24)).toBe(false);
        expect(paragraphHit(rows, viewportToPdf(click, mapping))).toBe(6);
      }
    });

  it("keeps existing rectangular affordances for cardinal baselines", () => {
    const mapping = makeMapping({ box, rotate: 90, pageIndex: 0 }, 640, 520);
    for (const degrees of [0, 90, 180, 270]) {
      const { line, block } = caption(degrees);
      expect(isTurnedLine(line)).toBe(degrees !== 0);
      expect(obliqueOutlines(block, mapping)).toBeUndefined();
    }
  });
});
