// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeSourceImageObject, makeSourceTextObject, previewSignature, type SourcePaintObject } from "@/lib/editor";
import { sourceBlocks, type SourceBlock } from "@/lib/editor/sourceBlocks";
import type { ImageEditIn, PageText, TextEditIn, TextPreview, TextRun } from "@/lib/types";
import type { SourceTextPage } from "./SourceTextMode";
import { candidate, type LivePreview } from "./useSelectionFormat";
import { useHiddenPreview } from "./useHiddenPreview";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const rect = { x: 10, y: 20, w: 80, h: 16 };
const paint: SourcePaintObject = {
  id: "p1", kind: "sourcePaint", locked: true, rect,
  pageIndex: 0, sourcePageIndex: 0, sourceFingerprint: "fp",
  artwork: [{ locator: "v1", rank: 1 }, { locator: "v2", rank: 0 }],
};
const run = (id: string): TextRun => ({
  id, order: 0, line: 0, text: id, rect, origin: { x: 10, y: 20 }, dir: { x: 1, y: 0 },
  ascent: 10, descent: 6, caretOffsets: [], editable: true, reason: null,
  metrics: null, style: null, substituted: false,
});
function proof(texts: TextEditIn[], images: ImageEditIn[] = []): TextPreview {
  const items = [
    ...texts.map((t) => ({ runId: t.runId, newRect: t.text ? rect : null })),
    ...images.map((i) => ({ runId: i.locator, newRect: i.effects?.remove ? null : rect })),
  ];
  return { pagePdf: "UERG", pageProblem: null, warnings: [], verdicts: items.map((item) => ({
    ...item, ok: true, code: null, chars: [], reason: null, face: null, field: null,
    detail: null, deltaPt: 0, caretOffsets: null,
  })) };
}
function fixture() {
  const model: PageText = {
    fingerprint: "fp", pageIndex: 0, pageReason: null, fonts: [],
    runs: [run("one"), run("two"), run("visible")],
    images: [{ locator: "photo", rect, movable: true, reason: null }],
  };
  const source = { sourceFingerprint: "fp", sourcePageIndex: 0 };
  const objects = ["one", "visible"].map((runId) => makeSourceTextObject(runId, 0, rect, {
    ...source, runId, originalText: runId, text: runId + "!", style: { sizePt: 14 },
  }));
  const images = [makeSourceImageObject("photo", 0, rect, {
    ...source, locator: "photo", effects: { replacement: { path: "/local.jpg", sha256: "a".repeat(64) } },
  })];
  const request = vi.fn(async (texts: TextEditIn[], pictures?: ImageEditIn[]) => proof(texts, pictures));
  const seed = vi.fn();
  const page: SourceTextPage = {
    pageIndex: 0, sourcePageIndex: 0, fingerprint: "fp", path: "/file.pdf", fileName: "file.pdf",
    duplicate: false, active: false, source: null, pageText: { page: model, status: "ready", error: null },
    objects, images, fonts: new Map(), canShowOriginal: true, problem: null, staleFingerprint: null,
    preview: { request, seed, bytes: null, status: "idle", result: null, error: null }, reportFault: vi.fn(),
  };
  const [first, second, visible, image] = sourceBlocks(model, objects, images, true, false);
  if (first.kind !== "text" || second.kind !== "text") throw new Error("Expected two text lines.");
  const paragraph = { ...first, lines: [...first.lines, ...second.lines] };
  return { page, request, seed, paragraph, visible, image };
}

let result: ReturnType<typeof useHiddenPreview>;
let root: Root | undefined;
function Probe({ page, hidden, live }: { page: SourceTextPage; hidden: SourceBlock[]; live?: LivePreview | null }) {
  result = useHiddenPreview(page, [...hidden], live);
  return null;
}
async function show(page: SourceTextPage, hidden: SourceBlock[], live?: LivePreview | null) {
  root ??= createRoot(document.createElement("div"));
  await act(async () => root!.render(<Probe page={page} hidden={hidden} live={live} />));
}
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
});

describe("temporary source visibility", () => {
  it("restoring the last text/image edit previews the remaining native artwork instead of original bytes", async () => {
    const { page, request, paragraph, image, visible } = fixture();
    const job = candidate({ ...page, paint }, [paragraph, image, visible], { type: "restore" });
    expect(job.signature).toBe(previewSignature([], [], paint.artwork));
    const display = await job.render();
    expect(request).toHaveBeenCalledExactlyOnceWith([], []);
    expect(display?.batch).toEqual({ texts: [], images: [] });
    expect(display?.base.paint).toEqual(paint);
    expect(display?.bytes).toBeTruthy();
    const noPaint = candidate(page, [paragraph, image, visible], { type: "restore" });
    expect((await noPaint.render())?.bytes).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not keep old masked pixels or reuse a live draft after an artwork-only change", async () => {
    const { page, request, paragraph, visible } = fixture();
    await show(page, [paragraph]);
    expect(result.display?.bytes).toBeTruthy();
    const live = await candidate(page, [visible], { type: "replace", lines: ["new"] }).render();
    request.mockImplementation(() => new Promise(() => {}));
    await show({ ...page, paint }, [paragraph]);
    expect(result.pending).toBe(true);
    expect(result.retained).toBeNull();
    const count = request.mock.calls.length;
    await show({ ...page, paint }, [paragraph], live);
    expect(request).toHaveBeenCalledTimes(count);
    expect(result.display).toBeNull();
    expect(result.retained).toBeNull();
  });

  it("only masks the selected runs and occurrence, never the document or committed preview cache", async () => {
    const { page, request, seed, paragraph, image } = fixture();
    const before = JSON.stringify([page.objects, page.images]);
    await show(page, []);
    expect(request).not.toHaveBeenCalled();
    await show(page, [paragraph, image]);
    await show({ ...page, objects: page.objects.slice(), images: page.images.slice() }, [paragraph, image]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.arrayContaining([
      { runId: "one", originalText: "one", text: "", style: {} },
      { runId: "two", originalText: "two", text: "", style: {} },
      { runId: "visible", originalText: "visible", text: "visible!", style: { sizePt: 14 } },
    ]), [{ locator: "photo", move: { x: 0, y: 0 }, effects: { remove: true } }]);
    expect(result.display?.bytes).toEqual(new Uint8Array([80, 68, 70]));
    expect(result.display?.batch).toEqual({ texts: page.objects, images: page.images });
    await show(page, []);
    expect(result).toEqual({ display: null, pending: false, retained: null, error: "" });
    expect(JSON.stringify([page.objects, page.images])).toBe(before);
    expect(seed).not.toHaveBeenCalled();
  });

  it("includes a live draft without contaminating the draft's apply request", async () => {
    const { page, request, paragraph, visible } = fixture();
    const job = candidate(page, [visible], { type: "replace", lines: ["new"] });
    const live = await job.render();
    await show(page, [paragraph], live);
    expect(request.mock.calls[1][0].find((t) => t.runId === "visible")?.text).toBe("new");
    expect(result.display?.paragraphs).toBe(live?.paragraphs);
    expect(result.display?.batch).toBe(live?.batch);
    expect((await job.request()).verdicts.find((v) => v.runId === "one")?.newRect).toEqual(rect);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("holds masked pixels, not old caret positions, while the next draft is pending", async () => {
    const { page, request, paragraph, image, visible } = fixture();
    await show(page, [paragraph]);
    const previous = result.display?.bytes;
    expect(previous).toBeTruthy();
    const live = await candidate(page, [visible], { type: "replace", lines: ["new"] }).render();
    request.mockImplementation(() => new Promise(() => {}));
    await show(page, [paragraph], live);
    expect(result.pending).toBe(true);
    expect(result.display).toBeNull();
    expect(result.retained).toBe(previous);
    await show(page, [image], live);
    expect(result.retained).toBeNull();
    await show({ ...page, path: "/other.pdf" }, [paragraph]);
    expect(result.retained).toBeNull();
  });

  it("discards late proofs on reveal or page change and refuses incomplete proofs", async () => {
    const { page, request, image } = fixture();
    let finish!: () => void;
    request.mockImplementationOnce((text, images) => new Promise((resolve) => {
      finish = () => resolve(proof(text, images));
    }));
    await show(page, [image]);
    expect(result.pending).toBe(true);
    await show(page, []);
    await act(async () => finish());
    expect(result.display).toBeNull();
    request.mockResolvedValueOnce(proof([]));
    await show(page, [image]);
    expect(result.error).toContain("verify");
    expect(result.display).toBeNull();
    await show({ ...page, sourcePageIndex: 1 }, [image]);
    expect(result.error).toContain("cannot be previewed");
    expect(request).toHaveBeenCalledTimes(2);
  });
});
