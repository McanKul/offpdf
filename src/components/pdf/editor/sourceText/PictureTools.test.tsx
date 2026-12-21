// @vitest-environment happy-dom
import { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImageEditIn, PageText, TextPreview } from "@/lib/types";
import { ToastProvider } from "@/components/ui/Toast";
import { toExportDocument } from "@/lib/editor";
import type { TextSources } from "@/features/edit-pdf/useTextSources";
import type { EditSession } from "../useEditSession";
import type { PageLayout } from "../PageSurface";
import type { SourceTextGuard } from "./SourceTextMode";

const geometry = { box: { x: 0, y: 0, w: 600, h: 800 }, rotate: 0 as const, pageIndex: 0 };
const layout = { geometry, cssWidth: 600, cssHeight: 800 };
const rect = { x: 100, y: 500, w: 200, h: 100 };
const info = { fingerprint: "fp", pageCount: 1, warnings: [] };
const page: PageText = { fingerprint: "fp", pageIndex: 0, pageReason: null, runs: [], fonts: [],
  images: [{ locator: "photo", rect, movable: true, reason: null }] };
const sources: TextSources = {
  sources: { "/a.pdf": { status: "ready", info, error: null, stale: false } },
  ensure: async () => info, release() {}, markStale() {}, markError() {}, reopen: async () => info,
};

function preview(images: ImageEditIn[]): TextPreview {
  return { pagePdf: "JVBERg==", warnings: [], pageProblem: null, verdicts: images.map((image) => ({
    runId: image.locator, ok: true, code: null, chars: [], reason: null, face: null, field: null,
    detail: null, deltaPt: 0, caretOffsets: null,
    newRect: image.effects?.remove ? null : { ...rect, ...image.size, x: rect.x + image.move.x, y: rect.y + image.move.y },
  })) };
}

vi.mock("../PageSurface", async () => {
  const { useEffect } = await import("react");
  return { PageSurface: ({ onLayout }: { onLayout: (l: PageLayout) => void }) => {
    useEffect(() => onLayout(layout), []);
    return <canvas />;
  } };
});
vi.mock("@/lib/tauriCommands", () => ({
  pagePdf: vi.fn(async () => "JVBERg=="), listPdfAnnots: vi.fn(async () => []),
  inspectTextPage: vi.fn(async () => page), pickImageFile: vi.fn(), previewImage: vi.fn(),
  previewTextEdits: vi.fn(async (...args: unknown[]) => preview(args[4] as ImageEditIn[])),
}));

const { pickImageFile, previewImage, previewTextEdits, inspectTextPage } = await import("@/lib/tauriCommands");
const { PdfEditorCanvas } = await import("../PdfEditorCanvas");
const { useEditSession } = await import("../useEditSession");
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const guardRef: { current: SourceTextGuard | null } = { current: null };
let session: EditSession;
function Harness() {
  session = useEditSession(useMemo(() => ["first#1"], []));
  return <ToastProvider>
    <PdfEditorCanvas sourcePath="/a.pdf" sourcePage={1} pageIndex={0} pageCount={1} session={session}
      text={{ sources, fileName: "a.pdf", duplicatePage: false, guardRef }} />
  </ToastProvider>;
}

let host: HTMLDivElement, root: Root;
const button = (name: string) => Array.from(host.querySelectorAll("button")).find((b) =>
  b.textContent === name || b.getAttribute("aria-label") === name)!;
const click = (name: string) => act(async () => { button(name).click(); });
async function mount(layer = "Image 1") {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<Harness />));
  await click(layer);
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
  guardRef.current = null;
});

describe("PDF image tools", () => {
  it("replaces a PDF image directly from Layers without switching modes or touching the paint order", async () => {
    vi.mocked(inspectTextPage).mockResolvedValueOnce({ ...page, artwork: [
      { kind: "image", locator: "paint-photo", members: ["photo"], stack: "a", rank: 0, rect },
    ] });
    await mount("Image 1PDF");
    expect(button("Edit image")).toBeDefined();
    vi.mocked(pickImageFile).mockResolvedValueOnce(null);
    await click("Replace image");
    expect(previewImage).not.toHaveBeenCalled();
    expect(session.past).toHaveLength(0);
    const sha256 = "b".repeat(64);
    vi.mocked(pickImageFile).mockResolvedValueOnce("/layer.png");
    vi.mocked(previewImage).mockResolvedValueOnce({ sha256, width: 200, height: 100, dataUrl: "new" });
    await click("Replace image");
    expect(previewTextEdits).toHaveBeenCalledTimes(1);
    expect(session.objects).toMatchObject([{ kind: "sourceImage", locator: "photo", rect,
      effects: { replacement: { path: "/layer.png", sha256 } } }]);
    expect(button("Image 1PDF").getAttribute("aria-pressed")).toBe("true");
    expect(button("Edit image")).toBeDefined();
    expect(session.past).toHaveLength(1);
    act(() => session.undo());
    expect(session.objects).toEqual([]);
  });
  it("does not replace a tilted image via the Layers shortcut", async () => {
    vi.mocked(inspectTextPage).mockResolvedValueOnce({ ...page,
      images: [{ ...page.images[0], tilted: true, reason: "TRANSFORMED_IMAGE" }],
      artwork: [{ kind: "image", locator: "paint-photo", members: ["photo"], stack: "a", rank: 0, rect }],
    });
    await mount("Image 1PDF");
    expect(button("Edit image")).toBeDefined();
    expect(button("Replace image")).toBeUndefined();
  });
  it("selects only visible movable rows and shows when filters hide part of a selection", async () => {
    vi.mocked(inspectTextPage).mockResolvedValueOnce({
      ...page, images: [page.images[0],
        { ...page.images[0], locator: "fixed", movable: false, reason: "TRANSFORMED_IMAGE" },
        { ...page.images[0], locator: "last" }],
      layers: [{ name: "Pictures", members: ["photo", "fixed", "last"] }],
    });
    await mount();
    expect(button("Select 2")).toBeDefined();
    act(() => {
      button("Image 3").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });
    expect(host.querySelectorAll(".sc-tree .sc-row[aria-pressed=true]")).toHaveLength(2);
    expect(button("Image 2").getAttribute("aria-pressed")).toBe("false");
    await click("Collapse Pictures");
    expect(host.querySelectorAll(".sc-tree .sc-row")).toHaveLength(0);
    expect(host.textContent).toContain("2 selected outside list");
    await click("Show all");
    expect(host.querySelectorAll(".sc-tree .sc-row[aria-pressed=true]")).toHaveLength(2);
    await click("Text");
    expect(host.textContent).toContain("No matching layers");
    await click("Clear filters");
    expect(host.querySelectorAll(".sc-tree .sc-row")).toHaveLength(3);
    expect(session.past).toHaveLength(0);
    expect(previewTextEdits).not.toHaveBeenCalled();
  });

  it("restores a saved crop in one verified edit and lets Undo bring it back", async () => {
    vi.mocked(inspectTextPage).mockResolvedValueOnce({
      ...page, images: [{ ...page.images[0], savedCrop: [0.5, 1] }],
    });
    await mount();
    await click("Fit image");
    expect(session.objects).toMatchObject([{ effects: { revealOriginal: true } }]);
    expect(session.objects[0].rect.h).toBeCloseTo(50);
    expect(session.objects[0].rect.y).toBeCloseTo(525);
    expect(toExportDocument(session.document).objects[0]).toMatchObject({ effects: { revealOriginal: true } });
    expect(button("Fit image")).toBeUndefined();
    act(() => session.undo());
    expect(button("Fit image")).toBeDefined();
  });

  it("only offers safe actions on a reopened free-angle photo", async () => {
    vi.mocked(inspectTextPage).mockResolvedValueOnce({
      ...page, images: [{ ...page.images[0], tilted: true, reason: "TRANSFORMED_IMAGE" }],
    });
    await mount();
    expect(button("Crop")).toBeUndefined();
    expect(button("Replace")).toBeUndefined();
    expect(host.querySelector<HTMLInputElement>(".sc-dimensions .sc-ratio input")?.disabled).toBe(true);
    await click("Delete image");
    expect(session.objects).toMatchObject([{ effects: { remove: true } }]);
  });

  it("edits an inserted picture atomically, without touching the PDF image behind it", async () => {
    await mount();
    const digest = "a".repeat(64);
    vi.mocked(pickImageFile).mockResolvedValueOnce("/original.jpg");
    vi.mocked(previewImage).mockResolvedValueOnce({ sha256: digest, width: 200, height: 100, dataUrl: "first" });
    await click("Image");
    expect(session.objects).toMatchObject([{ kind: "image", path: "/original.jpg", sha256: digest }]);
    const id = session.objects[0].id;
    const start = session.objects[0].rect;
    vi.mocked(pickImageFile).mockResolvedValueOnce("/second.png");
    vi.mocked(previewImage).mockResolvedValueOnce({ sha256: "b".repeat(64), width: 90, height: 90, dataUrl: "second" });
    await click("Replace");
    expect(session.objects).toMatchObject([{ id, path: "/second.png", rect: start, previewUrl: "second",
      effects: { crop: { x: 0, y: .25, w: 1, h: .5 } } }]);
    expect(session.past).toHaveLength(2);
    await click("Fit image");
    await click("Rotate right 90°");
    await click("Flip vertically");
    await click("Crop");
    const left = host.querySelector<HTMLInputElement>('[aria-label="Crop left in percent"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(left, "25");
      left.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Apply crop");
    const exported = toExportDocument(session.document);
    expect(exported.objects).toMatchObject([{ id, path: "/second.png", sha256: "b".repeat(64),
      effects: { turn: 1, flipY: true, crop: { x: .25, y: 0, w: .75, h: 1 } } }]);
    expect(exported.objects[0]).not.toHaveProperty("previewUrl");
    expect(host.querySelector("svg[viewBox='0.25 0 0.75 1'] image")?.getAttribute("href")).toBe("second");
    const frame = session.objects[0].rect;
    vi.mocked(pickImageFile).mockResolvedValueOnce("/third.png");
    vi.mocked(previewImage).mockResolvedValueOnce({ sha256: "c".repeat(64), width: 300, height: 300, dataUrl: "third" });
    await click("Replace image");
    expect(session.objects).toMatchObject([{ id, rect: frame, path: "/third.png", previewUrl: "third", sha256: "c".repeat(64),
      effects: { turn: 1, flipY: true, crop: { x: .25, y: 0, w: .75, h: 1 } } }]);
    act(() => session.undo());
    expect(toExportDocument(session.document)).toEqual(exported);
    await click("Delete image");
    expect(session.objects).toHaveLength(0);
    act(() => session.undo());
    expect(toExportDocument(session.document)).toEqual(exported);
    act(() => { for (let i = 0; i < 5; i++) session.undo(); });
    expect(session.objects).toMatchObject([{ id, path: "/original.jpg", previewUrl: "first", rect: start, sha256: digest }]);
    expect(previewTextEdits).not.toHaveBeenCalled();
  });
  it("previews no intermediate drags and guards invalid margins and refused crops until one verified commit", async () => {
    await mount();
    await click("Crop");
    const overlay = host.querySelector<SVGSVGElement>(".sc-crop-overlay")!;
    expect(overlay.querySelectorAll("[data-crop-handle]")).toHaveLength(9);
    const nw = overlay.querySelector<SVGElement>('[data-crop-handle="nw"]')!;
    function pointer(event: string, x: number, y: number) {
      (event === "pointerdown" ? nw : overlay).dispatchEvent(new PointerEvent(event, {
        bubbles: true, pointerId: 7, button: 0, clientX: x, clientY: y,
      }));
    }
    act(() => {
      pointer("pointerdown", 100, 200);
      pointer("pointermove", 150, 220);
      pointer("pointerup", 150, 220);
    });
    const field = (side: string) => host.querySelector<HTMLInputElement>('[aria-label="Crop ' + side + ' in percent"]')!;
    expect(field("left").value).toBe("25");
    expect(field("top").value).toBe("20");
    function trimRight(right: string) {
      const input = field("right");
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, right);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    trimRight("82");
    expect(button("Apply crop").disabled).toBe(true);
    expect(await guardRef.current!.tryClose()).toBe(false);
    expect(previewTextEdits).not.toHaveBeenCalled();
    trimRight("10");
    vi.mocked(previewTextEdits).mockResolvedValueOnce({ ...preview([]), pagePdf: null });
    await click("Apply crop");
    expect(guardRef.current!.isEditing()).toBe(true);
    expect(field("right").value).toBe("10");
    expect(session.past).toHaveLength(0);
    await act(async () => { expect(await guardRef.current!.tryClose()).toBe(true); });
    expect(guardRef.current!.isEditing()).toBe(false);
    expect(session.past).toHaveLength(1);
    expect(session.objects).toMatchObject([{ effects: { crop: { x: 0.25, y: 0.2, w: 0.65, h: 0.8 } } }]);
    expect(session.objects[0].rect.w).toBeCloseTo(130);
    expect(session.objects[0].rect.h).toBeCloseTo(80);
    expect(session.objects[0].rect.x).toBeCloseTo(150);
    expect(session.objects[0].rect.y).toBeCloseTo(500);
  });
  it("cancels a crop without a history edit and suppresses tools for a grouped picture", async () => {
    await mount();
    await click("Crop");
    await click("Cancel");
    expect(session.past).toHaveLength(0);
    expect(guardRef.current!.isEditing()).toBe(false);
    act(() => session.addRect(0, { x: 100, y: 100, w: 20, h: 20 }));
    expect(button("Replace")).toBeUndefined();
    await click("Group");
    expect(button("Ungroup")).toBeTruthy();
    expect(button("Delete image")).toBeUndefined();
    expect(previewTextEdits).not.toHaveBeenCalled();
  });
  it("deletes from the keyboard, keeps Undo focus and restores one deleted occurrence", async () => {
    await mount();
    const target = host.querySelector<SVGGElement>(".sc-box.is-image")!;
    await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })); });
    expect(session.objects).toMatchObject([{ kind: "sourceImage", effects: { remove: true } }]);
    expect(host.querySelector(".sc-box.is-image")).toBeNull();
    expect(document.activeElement).toBe(host.querySelector(".pdf-editor"));
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
    });
    expect(session.objects).toEqual([]);
    expect(host.querySelector(".sc-box.is-image")).toBeTruthy();
    await click("Delete image");
    await click("Restore deleted Image 1");
    expect(session.objects).toEqual([]);
    expect(host.querySelector(".sc-box.is-image")).toBeTruthy();
  });
  it("rejects a stale file picker result without starting a preview or replacing the new selection", async () => {
    let choose!: (value: string) => void;
    vi.mocked(pickImageFile).mockReturnValueOnce(new Promise((resolve) => { choose = resolve; }));
    await mount();
    await click("Replace");
    expect(guardRef.current!.isEditing()).toBe(true);
    expect(await guardRef.current!.tryClose()).toBe(false);
    act(() => session.addRect(0, { x: 50, y: 60, w: 70, h: 80 }));
    await act(async () => { choose("/changed.png"); });
    expect(previewImage).not.toHaveBeenCalled();
    expect(previewTextEdits).not.toHaveBeenCalled();
    expect(session.objects).toMatchObject([{ kind: "rect" }]);
    expect(guardRef.current!.isEditing()).toBe(false);
  });
  it("does not offer picture actions for a locked source occurrence", async () => {
    vi.mocked(inspectTextPage).mockResolvedValueOnce({
      ...page, images: [{ ...page.images[0], movable: false, reason: "CLIPPED" }],
    });
    await mount();
    expect(button("Replace")).toBeUndefined();
    expect(button("Delete image")).toBeUndefined();
  });
  it("keeps a PDF image's crop and orientation, committing a swap only after the full preview succeeds", async () => {
    await mount();
    await click("Rotate right 90°");
    await click("Flip vertically");
    await click("Crop");
    const left = host.querySelector<HTMLInputElement>('[aria-label="Crop left in percent"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(left, "25");
      left.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Apply crop");
    const before = session.objects;
    const depth = session.past.length;
    const sha256 = "c".repeat(64);
    const replacement = { path: "/new.png", sha256 };
    const previewFile = { sha256, width: 200, height: 100, dataUrl: "new" };
    vi.mocked(pickImageFile).mockResolvedValueOnce(replacement.path).mockResolvedValueOnce(replacement.path);
    vi.mocked(previewImage).mockResolvedValueOnce(previewFile).mockResolvedValueOnce(previewFile);
    vi.mocked(previewTextEdits).mockResolvedValueOnce({ ...preview([]), pagePdf: null });
    await click("Replace image");
    expect(session.objects).toBe(before);
    expect(session.past).toHaveLength(depth);
    await click("Replace image");
    expect(session.objects).toMatchObject([{ id: before[0].id, rect: before[0].rect, kind: "sourceImage",
      effects: { replacement, turn: 1, flipY: true, crop: { x: .25, y: 0, w: .75, h: 1 } } }]);
    expect(session.past).toHaveLength(depth + 1);
    act(() => session.undo());
    expect(session.objects).toEqual(before);
  });
  it("verifies a replacement with the original file hash, rotates it, then restores the source", async () => {
    const sha256 = "b".repeat(64);
    vi.mocked(pickImageFile).mockResolvedValueOnce("/new.png");
    vi.mocked(previewImage).mockResolvedValueOnce({ sha256, width: 100, height: 100, dataUrl: "unused" });
    await mount();
    await click("Replace");
    expect(previewImage).toHaveBeenCalledWith("/new.png");
    expect(previewTextEdits).toHaveBeenCalledTimes(1);
    expect(session.objects).toMatchObject([{ kind: "sourceImage", rect, effects: {
      replacement: { path: "/new.png", sha256 }, crop: { x: 0, y: 0.25, w: 1, h: 0.5 },
    } }]);
    await click("Rotate right 90°");
    expect(session.objects).toMatchObject([{ rect: { x: 150, y: 450, w: 100, h: 200 }, effects: {
      turn: 1, crop: { x: 0.25, y: 0, w: 0.5, h: 1 },
    } }]);
    await click("Flip horizontally");
    expect(session.objects).toMatchObject([{ effects: { turn: 1, flipX: true } }]);
    await click("Restore");
    expect(session.objects).toEqual([]);
    expect(session.past).toHaveLength(4);
  });
});
