import { describe, expect, it, vi } from "vitest";
import type { ImageEffects, PageText } from "../types";
import contract from "./__fixtures__/text-edit-dto-contract.json";
import { artworkCopy, copyPdfLayers, materializeArtwork } from "./artworkClipboard";
import { artworkSelection } from "./artworkGroups";
import { bindArtwork } from "./artworkSource";
import { addedItem, indexUnits } from "./canvasLayout";
import { displayedSize, makeMapping, pdfRectToViewport, pdfToViewport } from "./coords";
import { paintItems, type NativePaintItem } from "./nativePaint";
import { cssCenter, rotateCss } from "./rotate";
import type { Line, Paragraph, Picture } from "./sourceBlocks";
import type { PageGeometry } from "./types";

const page: PageGeometry = { pageIndex: 1, rotate: 90, userUnit: 2, box: { x: -50, y: 40, w: 500, h: 350 } };
const rect = { x: 80, y: 180, w: 80, h: 32 };
const run = { ...(contract.PageText as PageText).runs[0], id: "r1", rect, origin: { x: 83, y: 190 }, text: "Before" };
const source = { pageIndex: 1, sourcePageIndex: 2, sourceFingerprint: "fp", locked: true as const, rect };
const edit = { ...source, kind: "sourceText" as const, id: "edit", runId: run.id, originalText: run.text,
  text: "Revised", style: { sizePt: 16, fill: "#abcdef" }, move: { x: 7, y: -5 } };
const line = { run, edit };
const paragraph = (lines: Line[] = [line]): Paragraph => ({
  kind: "text", key: run.id, label: "Caption", lines, rect, locked: null, changed: true,
});
const picture = (effects?: ImageEffects): Picture => ({
  kind: "image", key: "img", label: "Photo", rect, locked: null, changed: !!effects,
  image: { rect, locator: "img", reason: null, movable: true },
  edit: effects && { ...source, kind: "sourceImage", id: "e", locator: "img", effects },
});
const fill: NativePaintItem = { kind: "rectangle", locator: "bg", stack: "s", changed: false,
  rank: 0, rect, copyFill: true, fill: "#003344" };
const text: NativePaintItem = { kind: "text", locator: "bt", stack: "s", changed: false,
  rank: 1, rect, canMove: true, members: [run.id] };
const photo: NativePaintItem = { ...text, kind: "image", locator: "do", rank: 2, members: ["img"] };
const preview = { width: 200, height: 80, sha256: "a".repeat(64), dataUrl: "data:image/png;base64,AA==" };
function localIO() {
  return {
    current: vi.fn(() => true),
    measure: vi.fn(async (lines: string[]) => lines.map(() => 2.5)),
    extract: vi.fn(async (locator: string) => "/tmp/" + locator + ".png"),
    preview: vi.fn(async (_path: string) => preview),
  };
}

describe("Select mode PDF layer copies", () => {
  it("copies a paragraph on a page with no reorderable artwork", async () => {
    const plan = copyPdfLayers([paragraph()], [], [])!;
    const clip = await materializeArtwork(plan, page, localIO());
    expect(clip?.objects).toMatchObject([{ kind: "text", content: "Revised" }]);
  });

  it("keeps added layers above the original paint in one independent group", async () => {
    const box = { kind: "rect" as const, pageIndex: 1, rect, id: "box" };
    const items = [addedItem(box), picture(), paragraph()];
    const plan = copyPdfLayers(items, [text, photo], [box])!;
    const clip = await materializeArtwork(plan, page, localIO());
    expect(clip?.objects.map((o) => o.kind)).toEqual(["text", "image", "rect"]);
    expect(clip?.groups[0].members).toHaveLength(3);
    expect(copyPdfLayers(items, [text], [box])).toBeNull();
    expect(copyPdfLayers(items, [text, photo], [])).toBeNull();
    expect(copyPdfLayers([paragraph(), addedItem({ ...box, locked: true })], [], [box])).toBeNull();
  });
});

describe("PDF artwork clipboard", () => {
  it("copies the current back-to-front order, not click order, with fresh overlay-only group members", async () => {
    const second = { run: { ...run, id: "r2", text: "Next", origin: { x: 83, y: 165 } } };
    const blocks = [paragraph([line, second]), picture()];
    const items = paintItems([fill, { ...text, members: [run.id, "r2"] }, photo], [
      { locator: "do", rank: 0 }, { locator: "bg", rank: 1, fill: "#123456" }, { locator: "bt", rank: 2 },
    ]);
    const bound = bindArtwork(items, indexUnits(blocks, [], new Map()).byKey);
    const ids = ["bt", "bg", "do"];
    const selection = artworkSelection(ids, bound.frames, bound.bindings);
    const plan = artworkCopy(bound.frames, ids, selection.targets)!;
    const io = localIO();
    const clip = (await materializeArtwork(plan, page, io))!;
    expect(io.measure).toHaveBeenCalledExactlyOnceWith(["Revised", "Next"]);
    expect(io.extract).toHaveBeenCalledExactlyOnceWith("img");
    expect(clip.objects).toMatchObject([
      { kind: "image", path: "/tmp/img.png", sha256: preview.sha256, previewUrl: preview.dataUrl, effects: { turn: 1 } },
      { kind: "rect", rect, fill: "#123456", stroke: "none" },
      { kind: "text", content: "Revised", fontSize: 16, color: "#abcdef" },
      { kind: "text", content: "Next", fontSize: run.metrics!.effectiveSize },
    ]);
    expect(clip.groups).toMatchObject([{ pageIndex: page.pageIndex, members: clip.objects.map((o) => "added:" + o.id) }]);
    expect(new Set(clip.objects.map((o) => o.id)).size).toBe(4);
    expect(clip.objects.every((o) => o.pageIndex === 1 && !("sourceFingerprint" in o))).toBe(true);
  });

  it.each([
    [0, 1, 0, 1, 90], [90, 0, 1, 0, 0], [180, -1, 0, 3, 270], [270, 0, -1, 1, 90],
  ] as const)("reconstructs the edited baseline, direction and measured display width on /Rotate %i", async (rotate, x, y, turn, expected) => {
    const geometry = { ...page, rotate };
    const row = { run: { ...run, dir: { x, y } }, edit: { ...edit, style: { ...edit.style, turn } } };
    const plan = artworkCopy([text], ["bt"], [paragraph([row])])!;
    const clip = (await materializeArtwork(plan, geometry, localIO()))!;
    expect(clip.groups).toEqual([]);
    const [box] = clip.objects;
    if (box.kind !== "text") throw Error("Expected an editable text box");
    expect(box.objectRotate).toBe(expected);
    const size = displayedSize(geometry);
    const map = makeMapping(geometry, size.w, size.h);
    const frame = pdfRectToViewport(box.rect, map);
    expect(frame.w).toBeCloseTo(2.5 * 16 + 1, 8);
    // The writer's first baseline starts one em below the top-left corner.
    const actual = rotateCss({ x: frame.x, y: frame.y + box.fontSize }, cssCenter(frame), box.objectRotate!);
    const target = pdfToViewport({ x: run.origin.x + edit.move.x, y: run.origin.y + edit.move.y }, map);
    expect(actual.x).toBeCloseTo(target.x, 8);
    expect(actual.y).toBeCloseTo(target.y, 8);
  });

  it("keeps replacement pixels upright on rotated pages and pins the edited crop, flips and digest", async () => {
    const replacement = { path: "/local/replacement.png", sha256: preview.sha256 };
    const crop = { x: .25, y: .1, w: .5, h: .8 };
    const p = picture({ replacement, turn: 2, flipX: true, crop });
    const plan = artworkCopy([photo], ["do"], [{ ...p, image: { ...p.image, savedCrop: [1, .5] } }])!;
    const io = localIO();
    const clip = (await materializeArtwork(plan, page, io))!;
    expect(io.measure).not.toHaveBeenCalled();
    expect(io.extract).not.toHaveBeenCalled();
    expect(io.preview).toHaveBeenCalledExactlyOnceWith(replacement.path);
    expect(clip.objects[0]).toMatchObject({ rect, kind: "image", ...replacement, previewUrl: preview.dataUrl,
      effects: { turn: 2, flipX: true, crop } });
    io.preview.mockResolvedValueOnce({ ...preview, sha256: "b".repeat(64) });
    await expect(materializeArtwork(plan, page, io)).rejects.toThrow(/changed/i);
  });

  it("refuses partial, unbound, locked or unrepresentable paint instead of losing a group member", () => {
    for (const item of [{ ...fill, kind: "path" as const }, { ...fill, copyFill: false }, { ...fill, stroke: "#000" },
      { ...fill, fill: null }, { ...fill, locked: true }, { ...fill, rect: { ...rect, w: .5 } }]) {
      expect(artworkCopy([item, text], ["bg", "bt"], [paragraph()])).toBeNull();
    }
    expect(artworkCopy([fill, text], ["bg", "missing"], [])).toBeNull();
    expect(artworkCopy([fill], ["bg", "bg"], [])).toBeNull();
    expect(artworkCopy([fill, text], ["bg", "bt"], [])).toBeNull();
    expect(artworkCopy([fill, text], ["bg"], [paragraph()])).toBeNull();
    expect(artworkCopy([text], ["bt"], [paragraph(), paragraph()])).toBeNull();
    expect(artworkCopy([photo], ["do"], [picture(), picture()])).toBeNull();
    expect(artworkCopy([{ ...text, members: [run.id, run.id] }], ["bt"], [paragraph()])).toBeNull();
    expect(artworkCopy([text], ["bt"], [{ ...paragraph(), locked: "Read only" }])).toBeNull();
    const many = Array.from({ length: 513 }, (_, n) => ({ ...fill, locator: String(n) }));
    expect(artworkCopy(many, many.map((item) => item.locator), [])).toBeNull();
  });

  it("refuses unsupported text and photos even when the rest of the selection is copyable", () => {
    for (const row of [{ run: { ...run, editable: false } }, { run: { ...run, dir: { x: NaN, y: 0 } } },
      { run: { ...run, dir: { x: 0, y: 0 } } },
      { run, edit: { ...edit, text: "  " } }, { run, edit: { ...edit, text: "line\nbreak" } },
      { run, edit: { ...edit, style: { spans: [{ start: 0, end: 1, sizePt: 12 }] } } },
      { run, edit: { ...edit, style: { sizePt: 98 } } }]) {
      expect(artworkCopy([fill, text], ["bg", "bt"], [paragraph([row])])).toBeNull();
    }
    const p = picture();
    for (const part of [picture({ remove: true }), { ...p, image: { ...p.image, tilted: true } },
      { ...p, image: { ...p.image, savedCrop: [.5, 1] as [number, number] } }]) {
      expect(artworkCopy([fill, photo], ["bg", "do"], [part])).toBeNull();
    }
  });

  it("rejects invalid measurements before extraction and never returns a partial copy on preview failure", async () => {
    const plan = artworkCopy([text, photo], ["bt", "do"], [paragraph(), picture()])!;
    const io = localIO();
    for (const widths of [[], [NaN], [0], [1, 2]]) {
      io.measure.mockResolvedValueOnce(widths);
      expect(await materializeArtwork(plan, page, io)).toBeNull();
    }
    expect(io.extract).not.toHaveBeenCalled();
    for (const broken of [{ ...preview, sha256: "" }, { ...preview, sha256: "z".repeat(64) }, { ...preview, dataUrl: "" }]) {
      io.preview.mockResolvedValueOnce(broken);
      await expect(materializeArtwork(plan, page, io)).rejects.toThrow();
    }
  });

  it.each(["startup", "measure", "extract", "preview"] as const)("discards the whole result when cancelled during %s", async (stage) => {
    const plan = artworkCopy([fill, text, photo], ["bg", "bt", "do"], [paragraph(), picture()])!;
    const io = localIO();
    const cancel = () => io.current.mockReturnValue(false);
    if (stage === "startup") cancel();
    if (stage === "measure") io.measure.mockImplementationOnce(async () => { cancel(); return [2]; });
    if (stage === "extract") io.extract.mockImplementationOnce(async () => { cancel(); return "/tmp/stale.png"; });
    if (stage === "preview") io.preview.mockImplementationOnce(async () => { cancel(); return { ...preview, sha256: "" }; });
    expect(await materializeArtwork(plan, page, io)).toBeNull();
    if (stage === "startup") expect(io.measure).not.toHaveBeenCalled();
    if (stage === "measure" || stage === "startup") expect(io.extract).not.toHaveBeenCalled();
    if (stage !== "preview") expect(io.preview).not.toHaveBeenCalled();
  });
});
