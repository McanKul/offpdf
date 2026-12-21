// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  makeSourceImageObject, makeSourceTextObject, previewSignature, toImageEditIn, toTextEditIn,
  type SourcePaintObject, type SourceTextObject,
} from "@/lib/editor";
import type { NativePaintEdit } from "@/lib/editor/nativePaint";
import type { AppError, ImageEditIn, TextEditIn, TextPreview } from "@/lib/types";

const backend = vi.hoisted(() => ({
  previewTextEdits: vi.fn<
    (path: string, fp: string, page: number, edits: TextEditIn[], images: ImageEditIn[], artwork?: NativePaintEdit[]) => Promise<unknown>
  >(),
}));
vi.mock("@/lib/tauriCommands", () => backend);
vi.mock("@/lib/pdfjs", () => ({ base64ToBytes: (b64: string) => new TextEncoder().encode(`pdf:${b64}`) }));

import { useTextPreview, type TextPreviewArgs, type TextPreviewController } from "./useTextPreview";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function change(runId: string, text: string): SourceTextObject {
  return makeSourceTextObject(`id-${runId}`, 0, { x: 0, y: 0, w: 10, h: 10 }, {
    runId,
    sourceFingerprint: "fp",
    sourcePageIndex: 0,
    originalText: "old",
    text,
    style: {},
  });
}

function preview(pagePdf: string | null, runId = "r1"): TextPreview {
  return {
    pagePdf,
    verdicts: [
      { runId, ok: true, code: null, chars: [], reason: null, face: null, field: null, detail: null, deltaPt: 0, newRect: null, caretOffsets: null },
    ],
    pageProblem: null,
    warnings: [],
  };
}

const decode = (bytes: Uint8Array | null) => (bytes ? new TextDecoder().decode(bytes) : null);

let root: Root | null = null;
let hook: TextPreviewController;
let render: (args: TextPreviewArgs) => void;

function mount(args: TextPreviewArgs) {
  function Probe(props: TextPreviewArgs) {
    hook = useTextPreview(props);
    return null;
  }
  const container = document.createElement("div");
  root = createRoot(container);
  render = (next) => act(() => root!.render(createElement(Probe, next)));
  render(args);
}

const base = { path: "/a.pdf", fingerprint: "fp", sourcePageIndex: 0 };
const source = { sourceFingerprint: "fp", sourcePageIndex: 0 };
const rect = { x: 50, y: 120, w: 60, h: 35 };
const native = (fill: string): SourcePaintObject => ({
  id: "paint", kind: "sourcePaint", pageIndex: 0, ...source, rect, locked: true,
  artwork: [{ locator: "vector", fill }],
});
const photo = makeSourceImageObject("p", 0, rect, { ...source, locator: "photo", move: { x: 5, y: 0 } });

beforeEach(() => {
  backend.previewTextEdits.mockReset();
  // Calls a test does not answer stay pending.
  backend.previewTextEdits.mockImplementation(() => new Promise(() => {}));
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe("useTextPreview", () => {
  it("includes committed artwork and images on draft requests unless explicitly cleared", async () => {
    const paint = native("#657483");
    const objects = [change("r1", "A")];
    backend.previewTextEdits.mockResolvedValue(preview("MIXED"));
    mount({ ...base, objects, images: [photo], paint });
    await act(async () => {});
    expect(backend.previewTextEdits).toHaveBeenLastCalledWith(base.path, "fp", 0,
      objects.map(toTextEditIn), [toImageEditIn(photo)], paint.artwork);
    const draft = [toTextEditIn(change("r1", "B"))];
    await hook.request(draft);
    expect(backend.previewTextEdits).toHaveBeenLastCalledWith(base.path, "fp", 0,
      draft, [toImageEditIn(photo)], paint.artwork);
    await hook.request([], [], []);
    expect(backend.previewTextEdits).toHaveBeenLastCalledWith(base.path, "fp", 0, [], []);
    const alternate = native("#000000").artwork;
    await hook.request([], [], alternate);
    expect(backend.previewTextEdits).toHaveBeenLastCalledWith(base.path, "fp", 0, [], [], alternate);
    expect(decode(hook.bytes)).toBe("pdf:MIXED");
  });

  it("keys each layer independently and restores artwork after the final text and photo edits are undone", async () => {
    const paint = native("#657483");
    const words = [change("r1", "A")];
    const mixed = { ...base, objects: words, images: [photo], paint };
    const onlyPaint = { ...base, objects: [], paint };
    mount({ ...base, objects: [] });
    act(() => hook.seed(previewSignature([], [], paint.artwork), preview("PAINT")));
    render(onlyPaint);
    expect(decode(hook.bytes)).toBe("pdf:PAINT");
    act(() => hook.seed(previewSignature(words, [], paint.artwork), preview("WITH TEXT")));
    render({ ...onlyPaint, objects: words });
    expect(decode(hook.bytes)).toBe("pdf:WITH TEXT");
    act(() => hook.seed(previewSignature(words, [photo], paint.artwork), preview("ALL")));
    render(mixed);
    expect(decode(hook.bytes)).toBe("pdf:ALL");
    backend.previewTextEdits.mockResolvedValueOnce(preview("RECOLORED"));
    render({ ...mixed, paint: native("#000000") });
    await act(async () => {});
    expect(decode(hook.bytes)).toBe("pdf:RECOLORED");
    render(mixed);
    expect(decode(hook.bytes)).toBe("pdf:ALL");
    render(onlyPaint);
    expect(decode(hook.bytes)).toBe("pdf:PAINT");
    expect(backend.previewTextEdits).toHaveBeenCalledTimes(1);
    render({ ...base, objects: [] });
    expect(hook.status).toBe("idle");
    expect(hook.bytes).toBeNull();
  });

  it("rejects a late candidate and old seed even if undo has returned to the same paint signature", async () => {
    const first = { ...base, objects: [], paint: native("#657483") };
    const next = { ...first, paint: native("#ff0000") };
    const late = deferred<unknown>();
    backend.previewTextEdits.mockResolvedValueOnce(preview("A"))
      .mockReturnValueOnce(late.promise).mockResolvedValueOnce(preview("B"));
    mount(first);
    await act(async () => {});
    const prior = hook;
    const candidate = hook.request([]);
    render(next);
    await act(async () => {});
    render(first);
    late.resolve(preview("LATE"));
    await expect(candidate).rejects.toThrow("page changed");
    act(() => prior.seed(previewSignature([], [], first.paint.artwork), preview("OLD SEED")));
    expect(decode(hook.bytes)).toBe("pdf:A");
    expect(backend.previewTextEdits).toHaveBeenCalledTimes(3);
  });

  it("never reuses a combined proof on another listing of the same page", async () => {
    const paint = native("#657483");
    backend.previewTextEdits.mockResolvedValueOnce(preview("FIRST"));
    mount({ ...base, objects: [], paint, pageIndex: 0 });
    await act(async () => {});
    render({ ...base, objects: [], paint: { ...paint, pageIndex: 2 }, pageIndex: 2 });
    expect(hook.status).toBe("pending");
    expect(hook.bytes).toBeNull();
    expect(backend.previewTextEdits).toHaveBeenCalledTimes(2);
  });

  it("no changes ⇒ no bytes (the original render) and no call", () => {
    mount({ ...base, objects: [] });
    expect(hook.bytes).toBeNull();
    expect(hook.status).toBe("idle");
    expect(backend.previewTextEdits).not.toHaveBeenCalled();
  });

  it("previews the page's changes and decodes the page once ready", async () => {
    const d = deferred<unknown>();
    backend.previewTextEdits.mockReturnValueOnce(d.promise);
    mount({ ...base, objects: [change("r1", "new")] });
    expect(hook.status).toBe("pending");
    expect(backend.previewTextEdits).toHaveBeenCalledWith(
      "/a.pdf",
      "fp",
      0,
      [{ runId: "r1", originalText: "old", text: "new", style: {} }],
      [],
    );
    await act(async () => d.resolve(preview("AAA")));
    expect(hook.status).toBe("ready");
    expect(decode(hook.bytes)).toBe("pdf:AAA");
    expect(hook.result?.verdicts[0].ok).toBe(true);
    expect(hook.result?.pagePdf).toBeNull();
  });

  it("pagePdf null ⇒ unavailable, original bytes", async () => {
    backend.previewTextEdits.mockResolvedValueOnce(preview(null));
    mount({ ...base, objects: [change("r1", "new")] });
    await act(async () => {});
    expect(hook.status).toBe("unavailable");
    expect(hook.bytes).toBeNull();
  });

  it("generation guard: a late answer for an older set of changes is dropped", async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    backend.previewTextEdits.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    mount({ ...base, objects: [change("r1", "A")] });
    render({ ...base, objects: [change("r1", "B")] });
    await act(async () => second.resolve(preview("BBB")));
    await act(async () => first.resolve(preview("AAA")));
    expect(decode(hook.bytes)).toBe("pdf:BBB");
    expect(hook.status).toBe("ready");
  });

  it("caches by signature: going back to an earlier set does not call again", async () => {
    backend.previewTextEdits.mockResolvedValueOnce(preview("AAA")).mockResolvedValueOnce(preview("BBB"));
    mount({ ...base, objects: [change("r1", "A")] });
    await act(async () => {});
    render({ ...base, objects: [change("r1", "B")] });
    await act(async () => {});
    render({ ...base, objects: [change("r1", "A")] });
    await act(async () => {});
    expect(backend.previewTextEdits).toHaveBeenCalledTimes(2);
    expect(decode(hook.bytes)).toBe("pdf:AAA");
  });

  it("keeps showing the last bytes of the same page while a new set is checked, never another page's", async () => {
    const pending = deferred<unknown>();
    backend.previewTextEdits.mockResolvedValueOnce(preview("AAA")).mockReturnValueOnce(pending.promise);
    mount({ ...base, objects: [change("r1", "A")] });
    await act(async () => {});
    render({ ...base, objects: [change("r1", "B")] });
    expect(hook.status).toBe("pending");
    expect(decode(hook.bytes)).toBe("pdf:AAA");
    render({ ...base, sourcePageIndex: 1, objects: [change("r1", "B")] });
    expect(hook.bytes).toBeNull();
  });

  it("a source page listed twice never shows the other listing's bytes while pending", async () => {
    const pending = deferred<unknown>();
    backend.previewTextEdits.mockResolvedValueOnce(preview("PAGE0")).mockReturnValueOnce(pending.promise);
    mount({ ...base, objects: [change("r1", "A")] });
    await act(async () => {});
    expect(decode(hook.bytes)).toBe("pdf:PAGE0");
    const onOtherListing = { ...change("r1", "B"), pageIndex: 5 };
    render({ ...base, objects: [onOtherListing] });
    expect(hook.status).toBe("pending");
    expect(hook.bytes).toBeNull();
  });

  it("seed: the commit's own preview is shown without a second call", async () => {
    mount({ ...base, objects: [] });
    const next = [change("r1", "new")];
    act(() => hook.seed(previewSignature(next, []), preview("SEED")));
    render({ ...base, objects: next });
    await act(async () => {});
    expect(backend.previewTextEdits).not.toHaveBeenCalled();
    expect(decode(hook.bytes)).toBe("pdf:SEED");
  });

  it("request() checks a candidate set without changing the shown page; errors reject as AppError", async () => {
    backend.previewTextEdits.mockResolvedValueOnce(preview("CAND"));
    mount({ ...base, objects: [] });
    const answer = await hook.request([{ runId: "r1", originalText: "old", text: "x", style: {} }]);
    expect(answer.pagePdf).toBe("CAND");
    expect(hook.bytes).toBeNull();
    const stale: AppError = { code: "STALE", title: "The PDF changed on disk", message: "m" };
    backend.previewTextEdits.mockRejectedValueOnce(stale);
    await expect(hook.request([])).rejects.toEqual(stale);
  });

  it("a backend error is kept (never swallowed) and shows the original", async () => {
    const err: AppError = { code: "VERIFIER_MISSING", title: "A checking component is missing", message: "m" };
    backend.previewTextEdits.mockRejectedValueOnce(err);
    mount({ ...base, objects: [change("r1", "new")] });
    await act(async () => {});
    expect(hook.status).toBe("error");
    expect(hook.error).toEqual(err);
    expect(hook.bytes).toBeNull();
  });
});
