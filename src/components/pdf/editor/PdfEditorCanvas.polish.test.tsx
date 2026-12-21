// @vitest-environment happy-dom
// Live-check polish (v0.4 Edit text), through the real canvas, session and toolbar:
// - Show original is offered only when the page shows a real preview of its text changes
//   (it used to toggle between two identical renders when the preview was unavailable);
// - "Add text here" on a line turned at an angle adds a default one-line box at the line's
//   start (it used to add the line's whole axis-aligned box: 298 × 260 pt for a watermark).
import { act, useEffect, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageText, TextPreview, TextRun } from "@/lib/types";
import { UI } from "@/lib/editor/sourceTextCopy";
import { ToastProvider } from "@/components/ui/Toast";
import type { TextSources } from "@/features/edit-pdf/useTextSources";
import type { EditSession } from "./useEditSession";
import type { PageLayout } from "./PageSurface";
import type { SourceTextGuard } from "./sourceText/SourceTextMode";

const LAYOUT: PageLayout = { cssWidth: 612, cssHeight: 792, geometry: { box: { x: 0, y: 0, w: 612, h: 792 }, rotate: 0, pageIndex: 0 } };
let renderedLayout = LAYOUT;

vi.mock("./PageSurface", async () => {
  const { useEffect: useMountEffect } = await import("react");
  return {
    PageSurface: ({ onLayout }: { onLayout: (l: typeof LAYOUT) => void }) => {
      useMountEffect(() => onLayout(renderedLayout), []);
      return <canvas />;
    },
  };
});

const HELLO: TextRun = {
  id: "r1",
  order: 0,
  line: 0,
  text: "Hello",
  rect: { x: 72, y: 700, w: 30, h: 12 },
  origin: { x: 72, y: 703 },
  dir: { x: 1, y: 0 },
  ascent: 9,
  descent: 3,
  caretOffsets: [0, 6, 12, 18, 24, 30],
  editable: true,
  reason: null,
  metrics: {
    surface: ["f1"], tfSize: 12, effectiveSize: 12, charSpacing: 0, wordSpacing: 0, hScale: 1, textToUser: 1,
    letterSpacingPt: 0, spaceMode: "glyph", kernSpace: -250, originalWidth: 30, visibleExtent: 500, nextObstacle: null,
  },
  style: {
    fill: "#000000", sizeChangeable: true, colourChangeable: true, face: "regular",
    faces: {
      regular: { available: true, surface: ["f1"] }, bold: { available: false, surface: [] },
      italic: { available: false, surface: [] }, boldItalic: { available: false, surface: [] },
    },
  },
  substituted: false,
};
const DEG = (35 * Math.PI) / 180;
/** A refused 35° watermark near the top of the page (inside the layer's rendered band in happy-dom). */
const WATERMARK: TextRun = {
  ...HELLO,
  id: "r2",
  order: 1,
  line: 1,
  text: "CONFIDENTIAL",
  rect: { x: 150, y: 500, w: 298, h: 260 },
  origin: { x: 160, y: 512 },
  dir: { x: Math.cos(DEG), y: Math.sin(DEG) },
  caretOffsets: [],
  editable: false,
  reason: "ROTATED_TEXT",
  metrics: null,
  style: null,
};
const PAGE: PageText = {
  fingerprint: "fp",
  pageIndex: 0,
  pageReason: null,
  runs: [HELLO, WATERMARK],
  images: [],
  fonts: [{ key: "f1", displayName: "Arial", familyHint: "sans", embedded: true, subset: false, alphabet: " !Hdelo", widths: [278, 278, 722, 556, 556, 222, 556], wordSpace: true }],
};

const previewTextEdits = vi.fn<(...args: unknown[]) => Promise<TextPreview>>();
vi.mock("@/lib/tauriCommands", () => ({
  pagePdf: vi.fn(async () => "JVBERg=="),
  listPdfAnnots: vi.fn(async () => []),
  pickImageFile: vi.fn(async () => null),
  previewImage: vi.fn(),
  inspectTextPage: vi.fn(async () => PAGE),
  previewTextEdits: (...args: unknown[]) => previewTextEdits(...args),
}));

const { PdfEditorCanvas } = await import("./PdfEditorCanvas");
const { useEditSession } = await import("./useEditSession");
const { inspectTextPage, pagePdf } = await import("@/lib/tauriCommands");

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const INFO = { fingerprint: "fp", pageCount: 1, warnings: [] };
const SOURCES: TextSources = {
  sources: { "/a.pdf": { status: "ready", info: INFO, error: null, stale: false } },
  ensure: async () => INFO,
  release: () => {},
  markStale: () => {},
  markError: () => {},
  reopen: async () => INFO,
};

function answer(pagePdf: string | null): TextPreview {
  return {
    pagePdf,
    verdicts: [{ runId: "r1", ok: true, code: null, chars: [], reason: null, face: null, field: null, detail: null, deltaPt: 3, newRect: HELLO.rect, caretOffsets: [0, 6, 12, 18, 24, 30, 33] }],
    pageProblem: null,
    warnings: [],
  };
}

let latest: EditSession | null = null;
const guardRef: { current: SourceTextGuard | null } = { current: null };

function Harness({ withChange }: { withChange: boolean }) {
  const keys = useMemo(() => ["u1#1"], []);
  const session = useEditSession(keys);
  const committed = useRef(false);
  latest = session;
  useEffect(() => {
    // Once, like a committed edit.
    if (!withChange || committed.current) return;
    committed.current = true;
    session.setSourceText({ pageIndex: 0, run: HELLO, sourceFingerprint: "fp", sourcePageIndex: 0, text: "Hello!", style: {} });
  }, [withChange, session]);
  return (
    <ToastProvider>
      <PdfEditorCanvas
        sourcePath="/a.pdf"
        sourcePage={1}
        pageIndex={0}
        pageCount={1}
        session={session}
        text={{ sources: SOURCES, fileName: "a.pdf", duplicatePage: false, guardRef }}
      />
    </ToastProvider>
  );
}

let host: HTMLDivElement;
let root: Root | null = null;

async function flush() {
  for (let i = 0; i < 6; i++) await act(async () => {});
}

async function mount(withChange: boolean) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root?.render(<Harness withChange={withChange} />));
  await flush();
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host.remove();
  latest = null;
  guardRef.current = null;
  renderedLayout = LAYOUT;
  vi.mocked(inspectTextPage).mockReset();
  previewTextEdits.mockReset();
  vi.useRealTimers();
});

const showOriginalButton = () =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === UI.tool.showOriginal.label) ?? null;
const statusChip = () => host.querySelector(".st-chip-status")?.textContent ?? null;
const numberField = (label: string) => host.querySelector<HTMLInputElement>(`[aria-label="${label} in points"]`)!;
function enterPoints(label: string, value: string) {
  return act(async () => {
    const input = numberField(label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const pressO = () =>
  act(async () => {
    host.querySelector<HTMLElement>(".pdf-editor")?.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "o", bubbles: true }));
  });

describe("page rendering during source inspection", () => {
  it.each([true, false])("shows a safe early view without a second request (layers: %s)", async (layered) => {
    vi.useFakeTimers();
    vi.mocked(pagePdf).mockClear();
    let inspected!: (page: PageText) => void;
    vi.mocked(inspectTextPage).mockImplementationOnce(() => new Promise((done) => { inspected = done; }));
    await mount(false);
    expect(pagePdf).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(150); });
    expect(pagePdf).toHaveBeenCalledWith("/a.pdf", 1, true);
    expect(host.querySelector("canvas")).not.toBeNull();
    expect(host.querySelector(".sc-box")).toBeNull();
    await act(async () => { inspected({ ...PAGE, hasOptionalContent: layered }); });
    expect(pagePdf).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".sc-box")).not.toBeNull();
  });

  it("uses a compact extraction for a known non-layered page", async () => {
    // Only inspection finishing before the 150 ms fallback is under test.
    // An overloaded runner must not turn this into the slow-inspection case above.
    vi.useFakeTimers();
    vi.mocked(pagePdf).mockClear();
    vi.mocked(inspectTextPage).mockResolvedValueOnce({ ...PAGE, hasOptionalContent: false });
    await mount(false);
    expect(pagePdf).toHaveBeenCalledExactlyOnceWith("/a.pdf", 1, false);
    await act(async () => { vi.advanceTimersByTime(150); });
    expect(pagePdf).toHaveBeenCalledTimes(1);
  });
});

describe("grouped canvas transactions", () => {
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
    .find((b) => b.textContent === label)!;
  const groupKeys = (key: string, shiftKey = false) => act(async () => {
    host.querySelector<HTMLElement>(".pdf-editor")?.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, ctrlKey: key === "g", bubbles: true }));
  });
  async function mixed() {
    vi.mocked(inspectTextPage).mockResolvedValueOnce(PAGE);
    await mount(false);
    act(() => latest!.addRect(0, { x: 165, y: 550, w: 45, h: 45 }));
    act(() => button("Hello").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
    expect(button("Group")).toBeTruthy();
    await groupKeys("g");
    expect(latest!.document.groups?.[0].members).toContain("r1");
    expect(previewTextEdits).not.toHaveBeenCalled();
    await groupKeys("Escape");
    expect(latest!.selectedIds).toHaveLength(0);
    act(() => button("Hello").click());
    expect(latest!.selectedIds).toHaveLength(1);
    expect(button("Ungroup")).toBeTruthy();
  }
  it("places a mixed group by the visible top left in a single verified change", async () => {
    await mixed();
    expect(numberField("X position").value).toBe("72");
    expect(numberField("Y position").value).toBe("80");
    await enterPoints("X position", "999");
    expect(await guardRef.current!.tryClose()).toBe(false);
    expect(previewTextEdits).not.toHaveBeenCalled();
    await enterPoints("X position", "96.25");
    await enterPoints("Y position", "90");
    const reply = answer("JVBERg==");
    reply.verdicts[0].newRect = { ...HELLO.rect, x: 96.25, y: 690 };
    previewTextEdits.mockResolvedValue(reply);
    await act(async () => { expect(await guardRef.current!.tryClose()).toBe(true); });
    await flush();
    expect(latest!.objects.map((o) => [o.rect.x, o.rect.y])).toEqual([[189.25, 540], [96.25, 690]]);
    expect(latest!.past).toHaveLength(3);
    expect(guardRef.current!.isEditing()).toBe(false);
    act(() => latest!.undo());
    expect(latest!.objects.map((o) => o.rect.x)).toEqual([165]);
  });
  it("cancels an invalid position without losing the selected group or creating history", async () => {
    await mixed();
    await enterPoints("Y position", "-8");
    const input = numberField("Y position");
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(guardRef.current!.isEditing()).toBe(false);
    expect(numberField("Y position").value).toBe("80");
    expect(button("Ungroup").disabled).toBe(false);
    expect(latest!.past).toHaveLength(2);
    expect(previewTextEdits).not.toHaveBeenCalled();
  });
  it("moves a source line and added shape after verification, with one undo/redo", async () => {
    await mixed();
    const reply = answer("JVBERg==");
    reply.verdicts[0].newRect = { ...HELLO.rect, x: 82 };
    previewTextEdits.mockResolvedValue(reply);
    await groupKeys("ArrowRight", true);
    await flush();
    expect(latest!.objects.map((o) => o.rect.x)).toEqual([175, 82]);
    expect(latest!.past).toHaveLength(3);
    act(() => latest!.undo());
    expect(latest!.objects.map((o) => o.rect.x)).toEqual([165]);
    expect(button("Ungroup")).toBeTruthy();
    act(() => latest!.redo());
    expect(latest!.objects.map((o) => o.rect.x)).toEqual([175, 82]);
    await groupKeys("g", true);
    expect(latest!.document.groups).toEqual([]);
    expect(button("Group")).toBeTruthy();
  });
  it("does not move just the shape if a source edit fails, or accept group shortcuts from fields", async () => {
    await mixed();
    const before = latest!.document;
    const input = document.createElement("input");
    host.querySelector(".pdf-editor")!.append(input);
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "g", ctrlKey: true, shiftKey: true, bubbles: true })));
    expect(latest!.document).toBe(before);
    previewTextEdits.mockResolvedValue(answer(null));
    await groupKeys("ArrowRight");
    await flush();
    expect(previewTextEdits).toHaveBeenCalled();
    expect(latest!.document.objects).toBe(before.objects);
    expect(latest!.past).toHaveLength(2);
    expect(host.querySelector(".sc-error")?.textContent).toMatch(/verify|preview/i);
  });
});

describe("resize an existing image before saving", () => {
  it("accepts position and locked size as one edit in visible points on a rotated CropBox", async () => {
    renderedLayout = { cssWidth: 792, cssHeight: 612, geometry: {
      pageIndex: 0, box: { x: 12, y: 20, w: 612, h: 792 }, rotate: 90, userUnit: 2,
    } };
    const picture = { locator: "jpeg", movable: true, reason: null, rect: { x: 72, y: 500, w: 144, h: 96 } };
    vi.mocked(inspectTextPage).mockResolvedValueOnce({ ...PAGE, images: [picture] });
    const reply = answer("JVBERg==");
    const rect = { x: 79, y: 485.125, w: 180, h: 120 };
    previewTextEdits.mockResolvedValue({ ...reply, verdicts: [{ ...reply.verdicts[0], runId: "jpeg", newRect: rect }] });
    await mount(false);
    await act(async () => {
      const rows = host.querySelectorAll<HTMLButtonElement>(".sc-row");
      rows[rows.length - 1].click();
    });
    expect(numberField("X position").value).toBe("960");
    expect(numberField("Y position").value).toBe("120");
    expect(numberField("Image width").value).toBe("192");
    await enterPoints("X position", "930.25");
    await enterPoints("Y position", "134");
    await enterPoints("Image width", "240");
    expect(numberField("Image height").value).toBe("360");
    await act(async () => { expect(await guardRef.current!.tryClose()).toBe(true); });
    expect(previewTextEdits).toHaveBeenCalledTimes(1);
    expect(latest!.objects).toMatchObject([{ kind: "sourceImage", rect }]);
    expect(latest!.past).toHaveLength(1);
  });

  it("keeps the page scan out of the way until selected explicitly in the layer list", async () => {
    const scan = { locator: "scan", movable: true, reason: null, rect: LAYOUT.geometry.box };
    vi.mocked(inspectTextPage).mockResolvedValueOnce({ ...PAGE, images: [scan] });
    await mount(false);
    expect(host.querySelector(".sc-box.is-image")).toBeNull();
    const row = [...host.querySelectorAll<HTMLButtonElement>(".sc-row")].find((b) => b.textContent === "Page image");
    await act(async () => { row!.click(); });
    expect(host.querySelectorAll(".sc-box.is-image [data-corner]")).toHaveLength(4);
  });

  it("guards an invalid draft, then commits a proportional change without a separate Resize click", async () => {
    const picture = { locator: "jpeg", movable: true, reason: null, rect: { x: 72, y: 500, w: 144, h: 96 } };
    vi.mocked(inspectTextPage).mockResolvedValueOnce({ ...PAGE, images: [picture] });
    const reply = answer("JVBERg==");
    const rect = { x: 72, y: 452, w: 216, h: 144 };
    previewTextEdits.mockResolvedValue({ ...reply, verdicts: [{ ...reply.verdicts[0], runId: "jpeg", newRect: rect }] });
    await mount(false);
    await act(async () => {
      const rows = host.querySelectorAll<HTMLButtonElement>(".sc-row");
      rows[rows.length - 1].click();
    });
    expect(host.querySelectorAll("[data-corner]")).toHaveLength(4);
    await enterPoints("Image width", "9999");
    expect(guardRef.current?.isEditing()).toBe(true);
    expect(await guardRef.current?.tryClose()).toBe(false);
    expect(previewTextEdits).not.toHaveBeenCalled();
    await enterPoints("Image width", "216");
    expect(host.querySelector<HTMLInputElement>('[aria-label="Image height in points"]')?.value).toBe("144");
    await act(async () => { expect(await guardRef.current?.tryClose()).toBe(true); });
    expect(latest?.objects).toMatchObject([{ kind: "sourceImage", rect, size: { w: 216, h: 144 }, move: { x: 0, y: -48 } }]);
    expect(guardRef.current?.isEditing()).toBe(false);
  });
});

describe("Show original is offered only with a preview to compare", () => {
  it("is offered (button and O) when the page shows a preview of its text changes", async () => {
    previewTextEdits.mockResolvedValue(answer("JVBERg=="));
    await mount(true);
    expect(statusChip()).toBe(UI.status.showingChanges);
    expect(showOriginalButton()).not.toBeNull();
    await pressO();
    expect(statusChip()).toBe(UI.status.showingOriginal);
  });

  it("is not offered when the preview is unavailable for the page (nothing to compare)", async () => {
    previewTextEdits.mockResolvedValue(answer(null));
    await mount(true);
    expect(statusChip()).toBe(UI.status.previewUnavailable);
    expect(showOriginalButton()).toBeNull();
    await pressO();
    expect(statusChip()).toBe(UI.status.previewUnavailable);
  });

  it("is not offered while the page has no text changes", async () => {
    await mount(false);
    expect(showOriginalButton()).toBeNull();
    expect(previewTextEdits).not.toHaveBeenCalled();
  });
});

describe("Add text here", () => {
  it("on a line turned at an angle adds a default one-line box at its start, upright, in Add text", async () => {
    await mount(false);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="E"]')?.click());
    await flush();
    const line = [...host.querySelectorAll<HTMLButtonElement>("button.st-run")].find((b) => b.getAttribute("aria-label") === "CONFIDENTIAL");
    expect(line).toBeDefined();
    await act(async () => line?.click());
    const add = [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === UI.popover.addTextHere);
    await act(async () => add?.click());
    await flush();
    const boxes = (latest?.objects ?? []).filter((o) => o.kind === "text");
    expect(boxes).toHaveLength(1);
    const box = boxes[0] as Extract<(typeof boxes)[number], { kind: "text" }>;
    expect(box.fontSize).toBe(12);
    expect(box.rect.w).toBeCloseTo(120, 6); // not 298
    expect(box.rect.h).toBeCloseTo(15.6, 6); // not 260
    expect(box.rect.x).toBeCloseTo(160, 6);
    expect(box.rect.y + box.rect.h).toBeCloseTo(524, 6);
    expect(host.querySelector(`button[title="${UI.tool.addText.title}"]`)?.getAttribute("aria-pressed")).toBe("true");
  });
});
