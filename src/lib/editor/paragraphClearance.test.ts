import { describe, expect, it } from "vitest";
import type { PageText } from "../types";
import contract from "./__fixtures__/text-edit-dto-contract.json";
import { makeSourceTextObject } from "./editReducer";
import type { NativePaint } from "./nativePaint";
import { checkParagraphClearance, paragraphObstacles } from "./paragraphClearance";
import { type Line, type Paragraph, type Picture } from "./sourceBlocks";
import { makeSourceImageObject } from "./sourceImage";

const page = contract.PageText as PageText;
const source = { sourcePageIndex: 0, sourceFingerprint: page.fingerprint };
const first = { x: 39.75, y: 590, w: 517, h: 10.5 };
const second = { ...first, y: 575, w: 85 };
const third = { ...second, y: 560 };
const rule = { x: 39.75, y: 567, w: 532, h: 0.75 };
const line = (id: string, rect = first): Line => ({ run: { ...page.runs[0], id, rect } });
const paragraph = (...lines: Line[]): Paragraph => ({
  kind: "text", key: lines[0].run.id, lines, label: "Body", rect: first, changed: false, locked: null,
});

describe("paragraph clearance in PDF coordinates", () => {
  it("permits wrapping into the spare row but not a third row over a table rule", () => {
    const before = [first, second], after = [first, { ...second, w: 280 }];
    expect(() => checkParagraphClearance(before, after, [rule])).not.toThrow();
    expect(() => checkParagraphClearance(before, [...after, third], [rule])).toThrow(/overlap.*Widen/);
    expect(() => checkParagraphClearance(before, after, [{ ...second, x: 200 }])).toThrow(/overlap/);
  });

  it("tolerates touching edges, pre-existing overlap, backgrounds and white space between rows", () => {
    const background = { x: 0, y: 0, w: 612, h: 792 };
    const neighbours = [background, { ...first, x: 400 }, { ...rule, y: 587 }, { ...second, x: 200 }];
    expect(() => checkParagraphClearance([first], [first, second], neighbours)).not.toThrow();
    expect(() => checkParagraphClearance([first], [first, second], [{ ...rule, y: 574.255 }])).not.toThrow();
    expect(() => checkParagraphClearance([first], [], neighbours)).not.toThrow();
    expect(() => checkParagraphClearance([first], [first, second], [{ ...rule, y: 576, h: 0.005 }])).toThrow();
  });

  it("uses current ink for unrelated lines, even when selected fragments share a source block", () => {
    const selected = paragraph(line("left"), line("ligature"), line("tail", second));
    const changed = (id: string, text: string): Line => ({
      ...line(id), edit: makeSourceTextObject(id, 0, third, {
        ...source, runId: id, originalText: "old", text, style: {},
      }),
    });
    const neighbours = [paragraph(line("left"), changed("other", "new")), paragraph(line("ligature")),
      paragraph(line("tail", second)), paragraph(changed("deleted", "")), paragraph(line("hidden"))];
    expect(paragraphObstacles(selected, neighbours, null, new Set(["hidden"]))).toEqual([third]);
  });

  it("respects moved and deleted images, and never counts a paint anchor twice", () => {
    const block = paragraph(line("a"));
    const photo: Picture = {
      kind: "image", key: "pic", rect: first, label: "Photo", locked: null, changed: true,
      image: { locator: "pic", rect: first, movable: true, reason: null },
      edit: makeSourceImageObject("change", 0, third, { ...source, locator: "pic", move: { x: 0, y: -30 } }),
    };
    const paint = (kind: NativePaint["kind"], rect = first): NativePaint => ({
      kind, rect, locator: kind, rank: 0, stack: "page",
    });
    const model = { ...page, artwork: [paint("image"), paint("text"), paint("gradient"),
      paint("path"), paint("rectangle", rule), paint("line", rule)] };
    const moved = { ...rule, y: 490 };
    expect(paragraphObstacles(block, [block, photo], model, undefined, [{ locator: "line", rect: moved }]))
      .toEqual([third, rule, moved]);
    const removed = { ...photo, edit: { ...photo.edit!, effects: { remove: true } } };
    expect(paragraphObstacles(block, [removed], model, new Set(["line"]))).toEqual([rule]);
  });
});
