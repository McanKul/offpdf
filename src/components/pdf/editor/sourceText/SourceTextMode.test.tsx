// @vitest-environment happy-dom
import { StrictMode, act, createElement, createRef, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateCaretOffsets, fontsByKey, makeSourceImageObject, makeSourceTextObject, previewSignature, type SourcePaintObject } from "@/lib/editor";
import * as commands from "@/lib/tauriCommands";
import { UI, fillCopy } from "@/lib/editor/sourceTextCopy";
import type { PageText, TextEditIn, TextFont, TextPreview, TextRun } from "@/lib/types";
import type { PageLayout } from "../PageSurface";
import { useEditSession, type EditSession } from "../useEditSession";
import { useCanvasActions } from "../useCanvasActions";
import { useMixedLayers } from "./useMixedLayers";
import { useSourceCanvas, type SourceCanvas } from "./useSourceCanvas";
import { SourceCanvasLayer, useCanvasDrag } from "./SourceCanvasLayer";
import { ParagraphEditor, SourceLayers } from "./SourceLayers";
import { SelectionFormat } from "./SelectionFormat";
import {
  PreviewStatusChip,
  SourceTextBanners,
  SourceTextMode,
  type SourceTextGuard,
  type SourceTextPage,
  type TextRequest,
} from "./SourceTextMode";
import type { TextPreviewController } from "./useTextPreview";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FONT: TextFont = {
  key: "f1",
  displayName: "Arial",
  familyHint: "sans",
  embedded: true,
  subset: false,
  alphabet: " !Hdelo",
  widths: [278, 278, 722, 556, 556, 222, 556],
  wordSpace: true,
};
const LAYOUT: PageLayout = { cssWidth: 612, cssHeight: 792, geometry: { box: { x: 0, y: 0, w: 612, h: 792 }, rotate: 0, pageIndex: 0 } };

function run(id: string, order: number, text: string, y: number, editable = true): TextRun {
  return {
    id,
    order,
    line: order,
    text,
    rect: { x: 72, y: y - 3, w: 30, h: 12 },
    origin: { x: 72, y },
    dir: { x: 1, y: 0 },
    ascent: 9,
    descent: 3,
    caretOffsets: Array.from({ length: text.length + 1 }, (_, i) => i * 6),
    editable,
    reason: editable ? null : "ROTATED_TEXT",
    metrics: editable
      ? {
          surface: ["f1"], tfSize: 12, effectiveSize: 12, charSpacing: 0, wordSpacing: 0, hScale: 1, textToUser: 1,
          letterSpacingPt: 0, spaceMode: "glyph", kernSpace: -250, originalWidth: 30, visibleExtent: 500, nextObstacle: null,
        }
      : null,
    style: editable
      ? {
          fill: "#000000", sizeChangeable: true, colourChangeable: true, face: "regular",
          faces: {
            regular: { available: true, surface: ["f1"] }, bold: { available: false, surface: [] },
            italic: { available: false, surface: [] }, boldItalic: { available: false, surface: [] },
          },
        }
      : null,
    substituted: false,
  };
}

const HELLO = run("r1", 0, "Hello", 700);
const paint: SourcePaintObject = {
  id: "art", kind: "sourcePaint", locked: true, rect: HELLO.rect, sourceFingerprint: "fp", pageIndex: 0,
  sourcePageIndex: 0, artwork: [{ locator: "path", fill: "#0000ff" }],
};
const TILTED = run("r2", 1, "Rotated", 600, false);

function pageText(runs: TextRun[], pageReason: PageText["pageReason"] = null): PageText {
  return { fingerprint: "fp", pageIndex: 0, pageReason, runs, images: [], fonts: [FONT] };
}

function preview(extra: Partial<TextPreviewController> = {}): TextPreviewController {
  return { bytes: null, status: "idle", result: null, error: null, request: vi.fn(), seed: vi.fn(), ...extra };
}

function model(extra: Partial<SourceTextPage> = {}): SourceTextPage {
  return {
    path: "/a.pdf",
    fileName: "a.pdf",
    pageIndex: 0,
    sourcePageIndex: 0,
    active: true,
    duplicate: false,
    source: { status: "ready", info: { fingerprint: "fp", pageCount: 1, warnings: [] }, error: null, stale: false },
    fingerprint: "fp",
    pageText: { page: pageText([HELLO, TILTED]), status: "ready", error: null },
    fonts: fontsByKey([FONT]),
    objects: [],
    images: [],
    staleFingerprint: null,
    preview: preview(),
    canShowOriginal: false,
    problem: null,
    reportFault: vi.fn(),
    ...extra,
  };
}

/** Rendered text (entities decoded). */
function textOf(markup: string): string {
  const div = document.createElement("div");
  div.innerHTML = markup;
  return div.textContent ?? "";
}

const banners = (page: SourceTextPage, dismissed = true) =>
  textOf(
    renderToStaticMarkup(
      <SourceTextBanners page={page} onRemoveStale={() => {}} modeDismissed={dismissed} onDismissMode={() => {}} />,
    ),
  );

describe("SourceTextBanners and PreviewStatusChip", () => {
  it("mode banner until dismissed; page refused, no text, none editable, duplicate page", () => {
    expect(banners(model(), false)).toContain(UI.banner.mode);
    expect(banners(model())).not.toContain(UI.banner.mode);
    expect(banners(model({ pageText: { page: pageText([], "GEOMETRY"), status: "ready", error: null } }))).toContain(
      "Nothing on this page can be changed: This page uses a custom unit size or unreadable page boxes, which OffPDF doesn't edit yet.",
    );
    expect(banners(model({ pageText: { page: pageText([]), status: "ready", error: null } }))).toContain(UI.banner.noText);
    expect(banners(model({ pageText: { page: pageText([TILTED]), status: "ready", error: null } }))).toContain(UI.banner.noneEditable);
    expect(banners(model({ duplicate: true }))).toContain(UI.banner.duplicatePage);
  });

  it("file errors, reading status and the stale banner with its action", () => {
    const encrypted = { code: "ENCRYPTED", title: "t", message: "OffPDF can't change text in a protected PDF.", suggestion: "Remove the password with Unlock PDF, then edit the unlocked copy." };
    const markup = banners(model({ source: { status: "error", info: null, error: encrypted, stale: false }, fingerprint: null }));
    expect(markup).toContain(
      "Edit text is off for “a.pdf”: OffPDF can't change text in a protected PDF. Remove the password with Unlock PDF, then edit the unlocked copy.",
    );
    expect(banners(model({ pageText: { page: null, status: "loading", error: null } }))).toContain(UI.status.reading);
    const stale = banners(model({ staleFingerprint: "fp-old", fingerprint: null }));
    expect(stale).toContain(fillCopy(UI.banner.stale, { name: "a.pdf" }));
    expect(stale).toContain(UI.banner.staleAction);
  });

  it("status chip: checking / showing changes / original / unavailable, only with changes", () => {
    const chip = (status: TextPreviewController["status"], showOriginal = false, objects = 1) =>
      textOf(renderToStaticMarkup(
        <PreviewStatusChip
          page={model({ preview: preview({ status }), objects: Array.from({ length: objects }, () => ({}) as never) })}
          showOriginal={showOriginal}
        />,
      ));
    expect(chip("pending")).toContain(UI.status.checking);
    expect(chip("ready")).toContain(UI.status.showingChanges);
    expect(chip("ready", true)).toContain(UI.status.showingOriginal);
    expect(chip("unavailable")).toContain(UI.status.previewUnavailable);
    expect(chip("ready", false, 0)).toBe("");
  });
});

describe("SourceTextMode", () => {
  let root: Root | null = null;
  let host: HTMLElement;
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    act(() => root?.unmount());
    root = null;
    host.remove();
  });

  function mount(
    page: SourceTextPage, request: TextRequest | null = null, onRequestHandled = vi.fn(),
    initialLock?: (runId: string) => boolean,
  ) {
    const session = { setSourceText: vi.fn(), revertSourceText: vi.fn() } as unknown as EditSession;
    const guardRef = createRef<SourceTextGuard | null>() as { current: SourceTextGuard | null };
    const onAddTextHere = vi.fn();
    const onEditParagraph = vi.fn();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const show = (isLayerLocked?: (runId: string) => boolean) => act(() =>
      root!.render(
        createElement(
          StrictMode,
          null,
          createElement(SourceTextMode, {
            page, layout: LAYOUT, session, stage: null, inert: false, guardRef, request, onRequestHandled,
            onLeave: () => {}, onAddTextHere, onEditParagraph, isLayerLocked,
          }),
        ),
      ),
    );
    show(initialLock);
    return { session, guardRef, onAddTextHere, onEditParagraph, show };
  }

  function mountParagraph(request: TextPreviewController["request"], format = false, inline = false, art?: SourcePaintObject) {
    const lines = [HELLO, run("r2", 1, "Hello", 685)];
    const guard = { current: null as SourceTextGuard | null };
    const page = model({
      pageText: { page: pageText(lines), status: "ready", error: null },
      paint: art,
      preview: preview({ request }),
    });
    let canvas: SourceCanvas, session: EditSession;
    let id = 0;
    function Harness({ index }: { index: number }) {
      session = useEditSession(["a", "b"]);
      canvas = useSourceCanvas({ ...page, pageIndex: index }, session, true, false, guard, () => String(++id));
      return format ? <SelectionFormat canvas={canvas} /> : <ParagraphEditor page={page} canvas={canvas} layout={LAYOUT}
        sheet={inline ? document.body : undefined} />;
    }
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const show = (index: number) => act(() => root!.render(<StrictMode><Harness index={index} /></StrictMode>));
    show(0);
    if (format) act(() => canvas.pick([canvas.blocks[0].key]));
    else {
      act(() => canvas.edit(canvas.blocks[0]));
      act(() => canvas.update({ value: "Held\nHello!" }));
    }
    return { guard, show, page, get objects() { return session.objects; },
      get canvas() { return canvas; }, get session() { return session; } };
  }

  function mountTurned(runs: TextRun[], request: TextPreviewController["request"], showCanvas = false,
    paragraphs?: PageText["paragraphs"]) {
    const dto = { ...pageText(runs), paragraphs };
    const base = model({ pageText: { page: dto, status: "ready", error: null }, preview: preview({ request }) });
    const guard = { current: null as SourceTextGuard | null };
    let canvas!: SourceCanvas, session!: EditSession, id = 0;
    function Harness() {
      session = useEditSession(["a"]);
      const objects = useMemo(() => session.objects.filter((o) => o.kind === "sourceText"), [session.objects]);
      const page = { ...base, objects };
      canvas = useSourceCanvas(page, session, true, false, guard, () => String(++id));
      const gesture = useCanvasDrag(canvas, LAYOUT);
      return <>
        {showCanvas && <svg onPointerMove={gesture.update} onPointerUp={(e) => gesture.end(e, false)}>
          <SourceCanvasLayer canvas={canvas} layout={LAYOUT} onLeave={vi.fn()} surface={null} gesture={gesture} />
        </svg>}
        <SourceLayers page={page} canvas={canvas} layout={LAYOUT} sheet={document.body} onLine={vi.fn()} />
      </>;
    }
    host = document.createElement("div");
    host.className = "pdf-editor";
    host.tabIndex = 0;
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<StrictMode><Harness /></StrictMode>));
    const field = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Paragraph text"]')!;
    return { guard, get canvas() { return canvas; }, get session() { return session; }, field,
      button: (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name)!,
      type: (value: string) => act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), value);
        field().dispatchEvent(new Event("input", { bubbles: true }));
      }),
    };
  }

  it("shows one source outline only for the exact selected lines, in either selection order", () => {
    const request = vi.fn();
    const h = mountTurned([HELLO, run("r2", 1, "Hello", 685)], request, true, [{
      id: "r1", lines: ["r1", "r2"], bounds: { x: 71, y: 680, w: 35, h: 31 },
      confidence: "high", capability: "edit", reason: null,
    }]);
    const outline = () => host.querySelectorAll(".sc-paragraph-outline");
    expect(outline()).toHaveLength(0);
    act(() => { host.querySelector(".sc-box")!.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); });
    expect(outline()).toHaveLength(1);
    for (const [attr, value] of Object.entries({ x: 71, y: 81, width: 35, height: 31 })) {
      expect(Number(outline()[0].getAttribute(attr))).toBeCloseTo(value);
    }
    expect(host.querySelector(".sc-detail [role=status]")?.textContent).toContain("Editable · High confidence");
    act(() => h.canvas.toggleSplit());
    act(() => h.canvas.pick(["r1"]));
    expect(outline()).toHaveLength(0);
    act(() => h.canvas.pick(["r2", "r1"]));
    expect(outline()).toHaveLength(1);
    expect(h.session.objects).toEqual([]);
    expect(request).not.toHaveBeenCalled();
    act(() => h.session.setSourceText({ pageIndex: 0, sourcePageIndex: 0, sourceFingerprint: "fp", run: HELLO,
      text: HELLO.text, style: {}, move: { x: 10, y: 0 }, rect: { ...HELLO.rect, x: 82 } }));
    act(() => h.canvas.pick(["r1", "r2"]));
    expect(h.canvas.chosen).toHaveLength(2);
    expect(outline()).toHaveLength(0);
  });

  it.each([["r1", "r3"], ["r1", "r1"]])("rejects a partial or repeated match (%s, %s)", (a, b) => {
    const h = mountTurned([HELLO, run("r2", 1, "Hello", 685)], vi.fn(), true, [{
      id: a, lines: [a, b], bounds: HELLO.rect, confidence: "high", capability: "edit", reason: null,
    }]);
    act(() => h.canvas.pick(["r1"]));
    expect(host.querySelector(".sc-paragraph-outline")).toBeNull();
    expect(host.querySelector(".sc-paragraph-status")?.textContent).toBe("");
  });

  it.each([["move", "Move only"], ["inspect", "Inspect only"]] as const)(
    "uses capability for LINE_REFUSED (%s), independently of confidence", (capability, label) => {
      const h = mountTurned([{ ...TILTED, moveOnly: capability === "move" }], vi.fn(), true, [{
        id: TILTED.id, lines: [TILTED.id], bounds: TILTED.rect, confidence: "high", capability, reason: "LINE_REFUSED",
      }]);
      act(() => h.canvas.pick([TILTED.id]));
      const status = host.querySelector(".sc-detail [role=status]")?.textContent;
      expect(status).toContain(label + " · High confidence");
      expect(status).toContain("A line cannot be rewritten.");
      expect(host.querySelector(".sc-paragraph-outline")).not.toBeNull();
    },
  );

  it("keeps confidence separate from edit permission on a single line", () => {
    const h = mountTurned([HELLO], vi.fn(), true, [{
      id: HELLO.id, lines: [HELLO.id], bounds: HELLO.rect, confidence: "low", capability: "edit", reason: "TOO_MANY_LINES",
    }]);
    act(() => h.canvas.pick([HELLO.id]));
    expect(host.querySelector(".sc-paragraph-status")?.textContent).toContain("Editable · Low confidence");
    expect(h.button("Edit text").disabled).toBe(false);
  });

  it("keeps individual lines editable when a proposed paragraph is for inspection only", async () => {
    const request = vi.fn();
    const h = mountTurned([HELLO, run("r2", 1, "Hello", 685)], request, true, [{
      id: "r1", lines: ["r1", "r2"], bounds: { x: 72, y: 682, w: 30, h: 27 },
      confidence: "low", capability: "inspect", reason: "NOT_HORIZONTAL",
    }]);
    act(() => { host.querySelector(".sc-box")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(h.canvas.draft).toBeNull();
    expect(host.querySelector(".sc-detail [role=status]")?.textContent).toContain("Inspect only · Low confidence");
    expect(h.button("Edit text")).toBeUndefined();
    await act(async () => { expect(await h.canvas.nudge(h.canvas.chosen, "ArrowLeft", 1, LAYOUT.geometry)).toBe(false); });
    expect(request).not.toHaveBeenCalled();
    act(() => h.canvas.toggleSplit());
    act(() => h.canvas.pick(["r2"]));
    expect(host.querySelector(".sc-paragraph-outline")).toBeNull();
    act(() => h.button("Edit text").click());
    expect(h.canvas.draft?.block.lines.map((l) => l.run.id)).toEqual(["r2"]);
  });

  it("keeps an inspect-only paragraph protected in a mixed selection", async () => {
    const runs = [HELLO, run("r2", 1, "Hello", 685), run("r3", 2, "Hello", 480)];
    const proof = checkedLines(runs.map((r) => r.id));
    proof.verdicts.forEach((v, i) => { v.newRect = { ...runs[i].rect, x: 71 }; });
    const request = vi.fn().mockResolvedValue(proof);
    const h = mountTurned(runs, request, true, [{
      id: "r1", lines: ["r1", "r2"], bounds: { x: 72, y: 682, w: 30, h: 27 },
      confidence: "low", capability: "inspect", reason: "AMBIGUOUS_CONTINUATION",
    }, {
      id: "r3", lines: ["r3"], bounds: runs[2].rect, confidence: "high", capability: "edit", reason: null,
    }]);
    act(() => h.canvas.pick(["r1"]));
    expect(h.canvas.candidate?.capability).toBe("inspect");
    act(() => h.canvas.toggle("r3", true));
    expect(h.canvas.chosen).toHaveLength(2);
    expect(h.canvas.candidate).toBeUndefined();
    await act(async () => {
      expect(await h.canvas.nudge(h.canvas.chosen, "ArrowLeft", 1, LAYOUT.geometry)).toBe(false);
      expect(await h.canvas.arrange("bottom", LAYOUT.geometry)).toBe(false);
    });
    expect(request).not.toHaveBeenCalled();
    expect(h.session.objects).toEqual([]);
    expect(h.canvas.canGroup).toBe(false);
    expect(h.canvas.blocked).toContain("Choose Lines");
    expect(host.querySelector(".sc-paragraph-status")?.textContent).toContain(h.canvas.blocked);
    const titles = [...host.querySelectorAll(".sc-box.is-active > title")].map((el) => el.textContent);
    expect(titles).toEqual([h.canvas.blocked, h.canvas.blocked]);

    act(() => h.canvas.toggleSplit());
    act(() => h.canvas.pick(["r3", "r2"]));
    expect(h.canvas.canGroup).toBe(true);
    act(() => h.canvas.toggle("r1", true));
    expect(h.canvas.blocked).toContain("Select one line");
  });

  it("allows individual fragments in Lines but protects their full unit alongside an added shape", () => {
    const runs = [HELLO, run("r2", 1, "Hello", 685)];
    const h = mountTurned(runs, vi.fn(), true, runs.map((r) => ({
      id: r.id, lines: [r.id], unit: HELLO.id, bounds: r.rect,
      confidence: "low", capability: "inspect", reason: "NOT_HORIZONTAL",
    })));
    act(() => h.canvas.toggleSplit());
    act(() => h.session.addRect(0, { x: 10, y: 10, w: 40, h: 20 }));
    act(() => h.canvas.pick(["r1", "added:" + h.session.objects[0].id]));
    expect(h.canvas.canGroup).toBe(true);
    act(() => h.canvas.toggle("r2", true));
    expect(h.canvas.chosen).toHaveLength(3);
    expect(h.canvas.blocked).toBeTruthy();
    act(() => h.canvas.toggle("r1", true));
    expect(h.canvas.canGroup).toBe(true);
  });

  it("context click preserves a whole selection, groups it in one step and supports keyboard dismissal", () => {
    const base = model({ pageText: { page: pageText([HELLO, run("other", 1, "World", 480)]),
      status: "ready", error: null } });
    const guard = { current: null as SourceTextGuard | null };
    let canvas!: SourceCanvas, session!: EditSession;
    const id = () => "id";
    function Harness() {
      session = useEditSession(["a"]);
      canvas = useSourceCanvas(base, session, true, false, guard, id);
      const order = useMixedLayers(base, session, canvas, id, true, false, () => {});
      const actions = useCanvasActions({ canvas, session, order, stack: new Map(), page: "p1", layout: LAYOUT,
        enabled: true, hasLayerSlots: false, canCopy: false, canPaste: false,
        copy: vi.fn(), paste: vi.fn(), editText: vi.fn() });
      return <div {...actions.events} tabIndex={0}>{actions.menu}
        <SourceLayers page={base} canvas={canvas} layout={LAYOUT} onLine={vi.fn()} />
      </div>;
    }
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<Harness />));
    const row = () => host.querySelector<HTMLButtonElement>("[data-canvas-key] .sc-row")!;
    const item = (name: string) => [...document.querySelectorAll<HTMLButtonElement>(".canvas-action-menu button")]
      .find((b) => b.querySelector("span")?.textContent === name);
    const open = () => act(() => { row().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 90 })); });
    act(() => canvas.pick(canvas.blocks.map((b) => b.key)));
    open();
    expect(canvas.units).toHaveLength(2);
    expect(item("Edit this text")).toBeUndefined();
    act(() => item("Group")!.click());
    expect(canvas.units).toHaveLength(1);
    expect(canvas.canUngroup).toBe(true);
    act(() => { row().focus(); row().dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true })); });
    expect(document.activeElement).toBe(item("Ungroup"));
    act(() => { item("Ungroup")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(document.activeElement).toBe(row());
    expect(document.querySelector(".canvas-action-menu")).toBeNull();
    act(() => session.undo());
    expect(canvas.units).toHaveLength(2);
    expect(session.canUndo).toBe(false);
  });

  function mountArtwork(request: TextPreviewController["request"]) {
    const modelPage = pageText([HELLO]);
    modelPage.images = [{ locator: "photo", movable: true, rect: HELLO.rect, reason: null }];
    const base = { stack: "a", rect: HELLO.rect };
    modelPage.artwork = [
      { ...base, kind: "path", locator: "path", rank: 0 },
      { ...base, kind: "text", locator: "bt", members: [HELLO.id], rank: 1 },
      { ...base, kind: "image", locator: "do", members: ["photo"], rank: 2 },
    ];
    const page = model({ pageText: { page: modelPage, status: "ready", error: null }, preview: preview({ request }) });
    const guard = { current: null as SourceTextGuard | null };
    let canvas!: SourceCanvas, session!: EditSession, id = 0;
    function Harness() {
      session = useEditSession(["a"]);
      canvas = useSourceCanvas(page, session, true, false, guard, () => String(++id));
      return null;
    }
    host = document.createElement("div");
    root = createRoot(host);
    act(() => root!.render(<StrictMode><Harness /></StrictMode>));
    act(() => canvas.artwork.setActive(true));
    act(() => canvas.artwork.select("bt"));
    act(() => canvas.artwork.toggle!("path"));
    act(() => canvas.artwork.toggle!("do"));
    expect(canvas.artwork.canGroup).toBe(true);
    act(() => canvas.artwork.group!(false));
    act(() => canvas.artwork.select(null));
    act(() => canvas.artwork.select("do"));
    expect(canvas.artwork.selection).toHaveLength(3);
    return { page, get canvas() { return canvas; }, get session() { return session; } };
  }

  it("reuses one full artwork proof on drop and protects grouped lines in the other editor", async () => {
    vi.useFakeTimers();
    const delta = { x: 8, y: -3 };
    const rect = { ...HELLO.rect, x: HELLO.rect.x + delta.x, y: HELLO.rect.y + delta.y };
    const proof = checkedLines([HELLO.id, "photo"]);
    for (const v of proof.verdicts) v.newRect = rect;
    const request = vi.fn().mockResolvedValue(proof);
    const h = mountArtwork(request);
    expect(h.canvas.view.protectedKey(HELLO.id)).toBe(true);
    act(() => h.canvas.artwork.previewSelection!(delta));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(h.session.objects).toHaveLength(0);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ move: delta })], [expect.objectContaining({ move: delta })], [{ locator: "path", rect }]);
    await act(async () => h.canvas.artwork.moveSelection!(delta));
    expect(request).toHaveBeenCalledTimes(1);
    expect(h.session.objects.map((o) => o.kind)).toEqual(["sourceText", "sourceImage", "sourcePaint"]);
    act(() => h.session.undo());
    expect(h.session.objects).toHaveLength(0);
    expect(h.canvas.artwork.canUngroup).toBe(true);
    act(() => h.canvas.artwork.group!(true));
    expect(h.canvas.view.protectedKey(HELLO.id)).toBe(false);
  });

  it("commits a proportional scale as one history step, reusing the exact corner preview", async () => {
    vi.useFakeTimers();
    const pivot = { x: 72, y: 700 };
    const proof = checkedLines([HELLO.id, "photo"]);
    const rect = { x: 72, y: 695.5, w: 45, h: 18 };
    for (const v of proof.verdicts) v.newRect = rect;
    const request = vi.fn().mockResolvedValue(proof);
    const h = mountArtwork(request);
    expect(h.canvas.artwork.canScaleSelection).toBe(true);
    act(() => h.canvas.artwork.previewScaleSelection!(1.5, pivot));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(h.session.objects).toHaveLength(0);
    await act(async () => h.canvas.artwork.scaleSelection!(1.5, pivot));
    expect(request).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ style: { sizePt: 18 } })],
      [expect.objectContaining({ size: { w: 45, h: 18 } })], [{ locator: "path", rect }]);
    expect(h.session.objects).toMatchObject([
      { kind: "sourceText", text: HELLO.text, rect }, { kind: "sourceImage", rect },
      { kind: "sourcePaint", artwork: [{ locator: "path", rect }] },
    ]);
    act(() => h.session.undo());
    expect(h.session.objects).toHaveLength(0);
    expect(h.canvas.artwork.canUngroup).toBe(true);
    act(() => h.session.redo());
    expect(h.session.objects).toHaveLength(3);
  });

  it("turns the text baseline, photo and vector together and undoes them in one step", async () => {
    const proof = checkedLines([HELLO.id, "photo"]);
    const rect = { x: 81, y: 688, w: 12, h: 30 };
    for (const v of proof.verdicts) v.newRect = rect;
    const request = vi.fn().mockResolvedValue(proof);
    const h = mountArtwork(request);
    await act(async () => h.canvas.artwork.turnSelection!(true, LAYOUT.geometry));
    expect(request).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ style: { turn: 1 }, move: { x: 12, y: 18 } })],
      [expect.objectContaining({ effects: { turn: 1 }, size: { w: 12, h: 30 } })],
      [{ locator: "path", rect, turn: 1 }]);
    expect(h.session.objects).toMatchObject([
      { kind: "sourceText", text: "Hello", style: { turn: 1 }, rect },
      { kind: "sourceImage", effects: { turn: 1 }, rect },
      { kind: "sourcePaint", artwork: [{ locator: "path", rect, turn: 1 }] },
    ]);
    act(() => h.session.undo());
    expect(h.session.objects).toHaveLength(0);
    expect(h.canvas.artwork.canUngroup).toBe(true);
  });

  it("rejects every member of a turn when text remains horizontal in the proof", async () => {
    const h = mountArtwork(vi.fn().mockResolvedValue(checkedLines([HELLO.id, "photo"])));
    await act(async () => h.canvas.artwork.turnSelection!(true, LAYOUT.geometry));
    expect(h.canvas.error).toContain("Rotated text");
    expect(h.session.objects).toHaveLength(0);
    expect(h.page.preview.seed).not.toHaveBeenCalled();
  });

  it("rejects the entire resize when a text proof does not match the requested scale", async () => {
    const h = mountArtwork(vi.fn().mockResolvedValue(checkedLines([HELLO.id, "photo"])));
    await act(async () => h.canvas.artwork.scaleSelection!(1.5, { x: 72, y: 700 }));
    expect(h.canvas.error).toContain("cannot be scaled proportionally");
    expect(h.page.preview.seed).not.toHaveBeenCalled();
    expect(h.session.objects).toHaveLength(0);
  });

  it("does not move even the shape when a mixed proof is missing an image verdict", async () => {
    const h = mountArtwork(vi.fn().mockResolvedValue(checkedLines([HELLO.id])));
    await act(async () => h.canvas.artwork.moveSelection!({ x: 4, y: 0 }));
    expect(h.canvas.error).toContain("Nothing was applied");
    expect(h.page.preview.seed).not.toHaveBeenCalled();
    expect(h.session.objects).toHaveLength(0);
    act(() => h.session.undo());
    expect(h.canvas.artwork.canUngroup).toBe(false);
  });

  it("keeps paragraphs interactive and caches the combined proof when vector changes are already present", async () => {
    const proof = checkedLines(["r1", "r2"]);
    const request = vi.fn().mockResolvedValue(proof);
    const h = mountParagraph(request, false, false, paint);
    expect(h.canvas.interactive).toHaveLength(1);
    await act(async () => { expect(await h.canvas.finish()).toBe(true); });
    const texts = h.objects.filter((o) => o.kind === "sourceText");
    expect(texts).toHaveLength(2);
    expect(h.page.preview.seed).toHaveBeenCalledExactlyOnceWith(previewSignature(texts, [], paint.artwork), proof);
  });

  it("protects the same lines through split, page switches and attempted edits without creating history", () => {
    const request = vi.fn();
    const h = mountParagraph(request, true);
    const paragraph = h.canvas.blocks[0];
    expect(h.canvas.blocks).toHaveLength(1);
    act(() => h.canvas.toggleLayer(paragraph.key, "locked"));
    expect(h.canvas.chosen).toHaveLength(0);
    expect(h.canvas.interactive).toHaveLength(0);
    act(() => h.canvas.edit(paragraph));
    expect(h.canvas.draft).toBeNull();
    act(() => h.canvas.toggleSplit());
    expect(h.canvas.blocks).toHaveLength(2);
    act(() => h.canvas.pick(h.canvas.blocks.map((b) => b.key)));
    expect(h.canvas.selected).toHaveLength(0);
    h.show(1);
    expect(h.canvas.interactive).toHaveLength(2);
    h.show(0);
    expect(h.canvas.interactive).toHaveLength(0);
    act(() => h.canvas.toggleLayer(h.canvas.blocks[0].key, "locked"));
    act(() => h.canvas.toggleSplit());
    expect(h.canvas.blocks).toHaveLength(2);
    expect(h.canvas.interactive).toHaveLength(1);
    expect(h.session.canUndo).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it("restores the full page before Save and never commits temporary hidden text", async () => {
    const request = vi.fn(async () => checkedLines([HELLO.id, "r2"]));
    const h = mountParagraph(request, true);
    await act(async () => h.canvas.toggleLayer(h.canvas.blocks[0].key, "hidden"));
    expect(h.canvas.projection.display?.bytes).toBeTruthy();
    expect(h.canvas.interactive).toHaveLength(0);
    expect(h.objects).toEqual([]);
    expect(h.session.canUndo).toBe(false);
    act(() => (h.guard.current as { revealForSave?: () => void } | null)?.revealForSave?.());
    expect(h.canvas.interactive).toHaveLength(1);
    expect(h.canvas.projection.display).toBeNull();
    expect(h.objects).toEqual([]);
  });

  it("keeps mixed groups atomic and clears a locked selection resurrected by undo", () => {
    const h = mountParagraph(vi.fn(), true);
    act(() => h.session.addRect(0, { x: 10, y: 10, w: 40, h: 20 }));
    const shape = h.objects[0];
    const key = "added:" + shape.id;
    act(() => h.canvas.pick([key, HELLO.id]));
    act(() => h.canvas.group(false));
    expect(h.canvas.units[0].group).toBeTruthy();
    act(() => h.canvas.toggleLayer(HELLO.id, "locked"));
    expect(h.canvas.view.protectedObject(shape)).toBe(true);
    expect(h.session.selectedIds).toEqual([]);
    act(() => h.session.undo());
    expect(h.session.selectedIds).toEqual([]);
    expect(h.canvas.chosen).toHaveLength(0);
    act(() => h.canvas.pick([key]));
    expect(h.session.selectedIds).toEqual([]);
    act(() => h.session.redo());
    act(() => h.canvas.toggleLayer(key, "locked"));
    expect(h.canvas.interactive).toHaveLength(1);
    expect(h.canvas.view.protectedObject(shape)).toBe(false);
  });

  it("never hides redaction marks, even indirectly through group history", () => {
    const h = mountParagraph(vi.fn(), true);
    act(() => h.session.addRect(0, { x: 10, y: 10, w: 40, h: 20 }));
    act(() => h.session.addRedact(0, { x: 30, y: 20, w: 40, h: 20 }));
    const keys = h.objects.map((o) => "added:" + o.id);
    act(() => h.canvas.toggleLayer(keys[1], "hidden"));
    expect(h.canvas.view.flags.hidden.size).toBe(0);
    act(() => h.canvas.pick(keys));
    act(() => h.canvas.group(false));
    act(() => h.canvas.toggleLayer(keys[0], "hidden"));
    expect(h.canvas.view.flags.hidden.size).toBe(0);
    act(() => h.session.undo());
    act(() => h.canvas.toggleLayer(keys[0], "hidden"));
    expect(h.canvas.view.flags.hidden.size).toBe(1);
    act(() => h.session.redo());
    expect(h.objects.some(h.canvas.view.isHidden)).toBe(false);
  });

  function checkedLines(ids: string[]): TextPreview {
    return {
      pagePdf: "UERG", pageProblem: null, warnings: [],
      verdicts: ids.map((runId) => ({
        runId, ok: true, code: null, chars: [], reason: null, face: null, field: null,
        detail: null, deltaPt: 0, newRect: HELLO.rect, caretOffsets: null,
      })),
    };
  }

  it("only scans on request and ignores late metrics after another device font wins", async () => {
    vi.useFakeTimers();
    const choices = ["sys:first", "sys:second"].map((key) => ({ key, displayName: key, bytes: 1024 }));
    const scan = vi.spyOn(commands, "listDeviceFonts").mockResolvedValue(choices);
    let release!: (font: TextFont) => void;
    const metrics = vi.spyOn(commands, "deviceFontMetrics")
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockResolvedValueOnce({ ...FONT, key: choices[1].key });
    const request = vi.fn().mockResolvedValue(checkedLines(["r1", "r2"]));
    const h = mountParagraph(request);
    expect(scan).not.toHaveBeenCalled();
    await act(async () => { await h.canvas.device.scan(); });
    expect(scan).toHaveBeenCalledTimes(1);
    expect(metrics).not.toHaveBeenCalled();
    const select = (fontKey: string) => h.canvas.update({ spans: [{ start: 0, end: 4, fontKey }] });
    act(() => select(choices[0].key));
    expect(h.canvas.device.loading).toBe(true);
    await act(async () => { expect(await h.canvas.finish()).toBe(false); });
    expect(request).not.toHaveBeenCalled();
    await act(async () => { select(choices[1].key); });
    await act(async () => { release({ ...FONT, key: choices[0].key }); });
    expect(h.canvas.device.loading).toBe(false);
    expect(h.canvas.device.fonts.has(choices[0].key)).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await act(async () => { expect(await h.canvas.finish()).toBe(true); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(h.objects[0]).toMatchObject({ style: { spans: [{ start: 0, end: 4, fontKey: choices[1].key }] } });
  });

  it("rejects mismatched font metrics but lets the user return to the line font", async () => {
    vi.useFakeTimers();
    vi.spyOn(commands, "deviceFontMetrics").mockResolvedValue({ ...FONT, key: "sys:wrong" });
    const request = vi.fn().mockResolvedValue(checkedLines(["r1", "r2"]));
    const h = mountParagraph(request);
    await act(async () => { h.canvas.update({ spans: [{ start: 0, end: 4, fontKey: "sys:missing" }] }); });
    expect(h.canvas.paragraphPreview.problem).toBeTruthy();
    await act(async () => { expect(await h.canvas.finish()).toBe(false); });
    expect(request).not.toHaveBeenCalled();
    expect(h.objects).toEqual([]);
    act(() => h.canvas.update({ spans: [] }));
    await act(async () => { expect(await h.canvas.finish()).toBe(true); });
    expect(h.objects[0]).toMatchObject({ text: "Held" });
  });

  it("retains a selected word style in undo and redo, without extending it to the next word", async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValue(checkedLines(["r1", "r2"]));
    const h = mountParagraph(request);
    const span = { start: 0, end: 4, fill: "#1c4fb8", sizePt: 18 };
    act(() => h.canvas.update({ spans: [span] }));
    for (const word of ["b", "br", "bro", "broo", "brook", "brook near"]) {
      act(() => h.canvas.update({ value: word + "\nHello!" }));
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await act(async () => { expect(await h.canvas.finish()).toBe(true); });
    expect(request).toHaveBeenCalledTimes(1);
    const expected = { text: "brook near", style: { spans: [{ ...span, end: 5 }] } };
    expect(h.objects[0]).toMatchObject(expected);
    act(() => h.session.undo());
    expect(h.objects).toEqual([]);
    act(() => h.session.redo());
    expect(h.objects[0]).toMatchObject(expected);
  });

  it("coalesces typing and reuses the verified page on Apply without a provisional history entry", async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValue(checkedLines(["r1", "r2"]));
    const h = mountParagraph(request);
    await act(async () => { await vi.advanceTimersByTimeAsync(160); });
    act(() => h.canvas.update({ value: "Held!\nHello!" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(request).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(h.canvas.paragraphPreview.display?.bytes).toEqual(new Uint8Array([80, 68, 70]));
    expect(h.objects).toEqual([]);
    await act(async () => { expect(await h.canvas.finish()).toBe(true); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(h.objects).toMatchObject([{ text: "Held!" }, { text: "Hello!" }]);
    act(() => h.session.undo());
    expect(h.objects).toEqual([]);
  });

  it("edits a split word as one paragraph, moving its protected ligature and wrapping the tail in one undo step", async () => {
    vi.useFakeTimers();
    const fonts = fontsByKey([FONT]);
    function fragment(id: string, order: number, text: string, x: number, y = 700): TextRun {
      const r = run(id, order, text, y, id !== "ligature");
      const caretOffsets = r.editable ? estimateCaretOffsets(r, fonts, text, {}) : [0, 3.5, 7];
      const w = caretOffsets[caretOffsets.length - 1];
      return { ...r, line: y === 700 ? 0 : 1, origin: { x, y }, rect: { ...r.rect, x, w }, caretOffsets,
        ...(r.metrics ? { metrics: { ...r.metrics, originalWidth: w } } : { moveOnly: true, reason: "ACTUAL_TEXT" }) };
    }
    // The PDF paints “field” in two shows. Its “fi” can move but cannot be rewritten.
    const runs = [
      fragment("prefix", 0, "Hello ", 72), fragment("ligature", 1, "fi", 102.672),
      fragment("suffix", 2, "eld Hello", 109.672), fragment("tail", 3, "Held", 72, 685),
    ];
    const expected = [
      fragment("prefix", 0, "Hello Hello ", 72), fragment("ligature", 1, "fi", 133.344),
      fragment("suffix", 2, "eld", 140.344), fragment("tail", 3, "Hello Held", 72, 685),
    ];
    const proof = checkedLines(runs.map((r) => r.id));
    proof.verdicts.forEach((v, i) => {
      v.newRect = expected[i].rect;
      v.caretOffsets = expected[i].moveOnly ? null : expected[i].caretOffsets;
    });
    const request = vi.fn().mockResolvedValue(proof);
    const h = mountTurned(runs, request);
    act(() => h.canvas.edit(h.canvas.blocks.find((b) => b.key === "suffix")!, undefined, { x: 117, y: 703 }));
    act(() => h.button("In panel").click());
    expect(h.field().value).toBe("Hello field Hello\nHeld");
    expect(h.field().value.slice(h.field().selectionStart, h.field().selectionEnd)).toBe("field");
    h.type("Hello old Hello\nHeld");
    expect(h.button("Apply").disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(request).not.toHaveBeenCalled();

    h.type("Hello Hello field Hello\nHeld");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(h.canvas.paragraphPreview.display?.bytes).toEqual(new Uint8Array([80, 68, 70]));
    expect(h.session.objects).toEqual([]);
    const shift = { x: expect.closeTo(30.672, 4), y: 0 };
    expect(request.mock.calls[0][0]).toMatchObject([
      { runId: "prefix", text: "Hello Hello " },
      { runId: "ligature", originalText: "fi", text: "fi", move: shift, style: {} },
      { runId: "suffix", text: "eld", move: shift },
      { runId: "tail", text: "Hello Held" },
    ]);
    await act(async () => { h.button("Apply").click(); });
    expect(request).toHaveBeenCalledTimes(1);
    const saved = h.session.objects;
    expect(saved).toMatchObject(expected.map(({ id, text, rect }) => ({ runId: id, text, rect })));
    act(() => h.session.undo());
    expect(h.session.objects).toEqual([]);
    act(() => h.session.redo());
    expect(h.session.objects).toEqual(saved);
    act(() => h.canvas.edit(h.canvas.blocks.find((b) => b.key === "tail")!));
    expect(h.canvas.draft?.value).toBe("Hello Hello field\nHello Held");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not submit unfinished IME input or a paragraph with an invalid width", async () => {
    vi.useFakeTimers();
    const request = vi.fn();
    const h = mountParagraph(request);
    act(() => h.canvas.update({ composing: true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
      expect(await h.guard.current!.tryClose()).toBe(false);
    });
    act(() => h.canvas.update({ composing: false, wrap: true, width: 0 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/positive width/);
    expect(h.objects).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it("discards the first response and skips superseded text when a native preview is slow", async () => {
    vi.useFakeTimers();
    let deliver!: (result: TextPreview) => void;
    const request = vi.fn().mockReturnValueOnce(new Promise<TextPreview>((done) => { deliver = done; }))
      .mockResolvedValue(checkedLines(["r1", "r2"]));
    const h = mountParagraph(request);
    for (const value of ["Held!\nHello!", "Hell\nHello!", "Held\nHello!!"]) {
      act(() => h.canvas.update({ value }));
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    }
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => deliver(checkedLines(["r1"])));
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][0][1].text).toBe("Hello!!");
    expect(h.canvas.paragraphPreview.error).toBeUndefined();
    expect(h.canvas.paragraphPreview.display?.paragraphs[0].lines[1].edit?.text).toBe("Hello!!");
    act(() => h.canvas.cancel());
    expect(h.objects).toEqual([]);
    expect(h.canvas.paragraphPreview.display).toBeUndefined();
  });

  it("drops in-flight work when Escape closes the editor", async () => {
    vi.useFakeTimers();
    let deliver!: (result: TextPreview) => void;
    const h = mountParagraph(() => new Promise((resolve) => { deliver = resolve; }));
    await act(async () => { await vi.advanceTimersByTimeAsync(240); });
    act(() => h.canvas.cancel());
    await act(async () => deliver(checkedLines(["r1", "r2"])));
    expect(h.canvas.paragraphPreview.display).toBeUndefined();
    expect(h.page.preview.seed).not.toHaveBeenCalled();
    expect(h.objects).toEqual([]);
  });

  it("types directly on the sheet before verification and keeps the selection when changing input locations", () => {
    vi.useFakeTimers();
    const request = vi.fn();
    const h = mountParagraph(request, false, true);
    const field = () => document.querySelector<HTMLTextAreaElement>(".sc-page-input")!;
    expect(field().value).toBe("Held\nHello!");
    expect(document.activeElement).toBe(field());
    expect(document.querySelector(".sc-draft-ink")?.textContent).toContain("Held");
    expect(request).not.toHaveBeenCalled();
    const toggle = (name: string) => act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === name)!.click());
    act(() => {
      field().setSelectionRange(1, 4, "backward");
      field().dispatchEvent(new Event("select", { bubbles: true }));
      document.dispatchEvent(new Event("selectionchange"));
    });
    toggle("In panel");
    expect(field()).toBeNull();
    expect(host.querySelector("textarea")?.value).toBe("Held\nHello!");
    toggle("On page");
    expect([field().selectionStart, field().selectionEnd, field().selectionDirection]).toEqual([1, 4, "backward"]);
    act(() => h.canvas.cancel());
    expect(field()).toBeNull();
    expect(document.querySelector(".sc-cursor")).toBeNull();
    expect(h.objects).toEqual([]);
  });

  it("drags open text, cancels only the last gesture, then applies position and text as one edit", async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValue(movedLines(15, -5));
    const h = mountParagraph(request, false, true);
    const handle = document.querySelector<HTMLButtonElement>(".sc-frame-move")!;
    const field = document.querySelector<HTMLTextAreaElement>(".sc-page-input")!;
    const drag = (type: string, x: number, y: number) => act(() => {
      handle.dispatchEvent(new PointerEvent(type, { pointerId: 21, clientX: x, clientY: y, button: 0, altKey: true, bubbles: true }));
    });
    drag("pointerdown", 40, 40);
    drag("pointermove", 55, 45);
    drag("pointerup", 55, 45);
    expect(h.canvas.draft?.delta).toEqual({ x: 15, y: -5 });
    drag("pointerdown", 55, 45);
    drag("pointermove", 90, 60);
    expect(h.canvas.draft?.delta).toEqual({ x: 50, y: -20 });
    act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    drag("pointerup", 90, 60);
    expect(h.canvas.draft).toMatchObject({ delta: { x: 15, y: -5 }, value: "Held\nHello!" });
    expect(h.objects).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(240); });
    await act(async () => { document.querySelector<HTMLButtonElement>(".sc-frame-apply")!.click(); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(h.objects).toMatchObject([{ text: "Held", move: { x: 15, y: -5 } }, { text: "Hello!", move: { x: 15, y: -5 } }]);
    act(() => h.session.undo());
    expect(h.objects).toEqual([]);
  });

  it("refuses an impossibly narrow box without erasing the selection or the previous draft", () => {
    vi.useFakeTimers();
    const request = vi.fn();
    const h = mountParagraph(request, false, true);
    const field = document.querySelector<HTMLTextAreaElement>(".sc-page-input")!;
    const edge = document.querySelector<HTMLButtonElement>('[aria-label="Resize paragraph from right"]')!;
    const saved = [field.selectionStart, field.selectionEnd];
    const width = h.canvas.draft?.width;
    const pointer = (type: string, x: number) => act(() => {
      edge.dispatchEvent(new PointerEvent(type, { pointerId: 9, clientX: x, button: 0, altKey: true, bubbles: true }));
    });
    pointer("pointerdown", 110);
    pointer("pointermove", 10);
    expect(h.canvas.paragraphPreview.problem).toMatch(/wider than the box/);
    expect(document.querySelector(".sc-frame-meter")?.textContent).toContain("Doesn’t fit");
    pointer("pointerup", 10);
    expect(h.canvas.draft).toMatchObject({ wrap: false, width, value: "Held\nHello!" });
    expect([field.selectionStart, field.selectionEnd]).toEqual(saved);
    expect(document.activeElement).toBe(field);
    expect(h.canvas.paragraphPreview.problem).toBeFalsy();
    expect(request).not.toHaveBeenCalled();
  });

  function movedLines(x: number, y: number): TextPreview {
    const proof = checkedLines(["r1", "r2"]);
    proof.verdicts.forEach((v, i) => {
      v.newRect = { ...HELLO.rect, x: HELLO.rect.x + x, y: HELLO.rect.y - i * 15 + y };
    });
    return proof;
  }

  it("reuses only the exact last move proof and saves the drop as one undo step", async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValue(movedLines(8, -4));
    const h = mountParagraph(request, true);
    const delta = { x: 8, y: -4 };
    act(() => h.canvas.gesturePreview.preview({ type: "move", delta }, h.canvas.selected));
    await act(async () => { await vi.advanceTimersByTimeAsync(190); });
    expect(h.canvas.gesturePreview.display?.bytes).toEqual(new Uint8Array([80, 68, 70]));
    expect(h.objects).toEqual([]);
    await act(async () => { expect(await h.canvas.move(h.canvas.chosen, delta)).toBe(true); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(h.objects).toHaveLength(2);
    act(() => h.session.undo());
    expect(h.objects).toEqual([]);
  });

  it("discards late drag previews after a new position or cancellation", async () => {
    vi.useFakeTimers();
    let deliver!: (result: TextPreview) => void;
    const request = vi.fn().mockImplementation(() => new Promise((resolve) => { deliver = resolve; }));
    const h = mountParagraph(request, true);
    const drag = (x: number) => act(() => h.canvas.gesturePreview.preview({ type: "move", delta: { x, y: 0 } }, h.canvas.selected));
    drag(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(190); });
    drag(8);
    drag(12);
    await act(async () => { await vi.advanceTimersByTimeAsync(190); });
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => deliver(movedLines(4, 0)));
    expect(h.canvas.gesturePreview.display).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    act(() => h.canvas.gesturePreview.cancel());
    await act(async () => deliver(movedLines(12, 0)));
    expect(h.canvas.gesturePreview.display).toBeNull();
    expect(h.page.preview.seed).not.toHaveBeenCalled();
    expect(h.objects).toEqual([]);
  });

  it("never reuses a move proof that contradicts the requested coordinates", async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValueOnce(movedLines(0, 0)).mockResolvedValueOnce(movedLines(8, -4));
    const h = mountParagraph(request, true);
    const delta = { x: 8, y: -4 };
    act(() => h.canvas.gesturePreview.preview({ type: "move", delta }, h.canvas.selected));
    await act(async () => { await vi.advanceTimersByTimeAsync(190); });
    expect(h.canvas.gesturePreview.display).toBeNull();
    expect(h.objects).toEqual([]);
    await act(async () => { expect(await h.canvas.move(h.canvas.chosen, delta)).toBe(true); });
    expect(request).toHaveBeenCalledTimes(2);
    expect(h.objects).toMatchObject([{ move: delta }, { move: delta }]);
  });

  it("previews a steady width, then commits the checked paragraph and frame together", async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValue(checkedLines(["r1", "r2"]));
    const h = mountParagraph(request, true);
    const action = { type: "replace" as const, lines: ["Held", "Hello\nHello"], width: 34 };
    act(() => h.canvas.gesturePreview.preview(action));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(request).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(h.canvas.gesturePreview.display?.bytes).toEqual(new Uint8Array([80, 68, 70]));
    expect(h.objects).toEqual([]);
    await act(async () => { expect(await h.canvas.reflow(h.canvas.paragraph!, action)).toBe(true); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(h.objects).toMatchObject([{ text: "Held" }, { text: "Hello\nHello" }]);
    act(() => h.session.undo());
    expect(h.objects).toEqual([]);
    act(() => h.session.redo());
    expect(h.objects).toHaveLength(2);
  });

  it("does not restore a cancelled drag when the renderer responds late", async () => {
    vi.useFakeTimers();
    let deliver!: (value: TextPreview) => void;
    const h = mountParagraph(() => new Promise((resolve) => { deliver = resolve; }), true);
    act(() => h.canvas.gesturePreview.preview({ type: "replace", lines: ["Held", "Hello\nHello"], width: 34 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    act(() => h.canvas.gesturePreview.cancel());
    await act(async () => deliver(checkedLines(["r1", "r2"])));
    expect(h.canvas.gesturePreview.display).toBeNull();
    expect(h.page.preview.seed).not.toHaveBeenCalled();
    expect(h.objects).toEqual([]);
  });

  it("previews the entire style once, reuses the result on Save and makes it one undo step", async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValue(checkedLines(["r1", "r2"]));
    const h = mountParagraph(request, true);
    act(() => h.canvas.format.update({ sizePt: 14 }));
    act(() => h.canvas.format.update({ fill: "#1c4fb8" }));
    expect(h.guard.current!.isEditing()).toBe(true);
    expect(request).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(h.canvas.format.display?.bytes).toEqual(new Uint8Array([80, 68, 70]));
    expect(h.objects).toEqual([]);
    await act(async () => { expect(await h.guard.current!.tryClose()).toBe(true); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(h.objects).toMatchObject(["r1", "r2"].map((runId) =>
      ({ runId, style: { sizePt: 14, fill: "#1c4fb8" } })));
    expect(h.guard.current!.isEditing()).toBe(false);
    act(() => h.session.undo());
    expect(h.objects).toEqual([]);
    act(() => h.session.redo());
    expect(h.objects).toHaveLength(2);
  });

  it("ignores an older response and never applies a partially verified group of lines", async () => {
    vi.useFakeTimers();
    let deliver!: (value: TextPreview) => void;
    const request = vi.fn().mockReturnValueOnce(new Promise<TextPreview>((done) => { deliver = done; }))
      .mockResolvedValueOnce(checkedLines(["r1"]));
    const h = mountParagraph(request, true);
    act(() => h.canvas.format.update({ fill: "#1c4fb8" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    act(() => h.canvas.format.update({ fill: "#14733d" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(h.canvas.format.error).toMatch(/whole page/);
    await act(async () => deliver(checkedLines(["r1", "r2"])));
    expect(h.canvas.format.display).toBeUndefined();
    expect(await h.guard.current!.tryClose()).toBe(false);
    expect(h.page.preview.seed).not.toHaveBeenCalled();
    expect(h.objects).toEqual([]);
    act(() => h.canvas.cancel());
    expect(h.canvas.frozen).toBe(false);
    expect(h.canvas.format.error).toBeUndefined();
  });

  it("blocks invalid spacing locally and discards a pending style on page change", async () => {
    vi.useFakeTimers();
    const request = vi.fn();
    const h = mountParagraph(request, true);
    act(() => h.canvas.format.update({ leading: NaN }));
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/line spacing/i);
    expect(await h.guard.current!.tryClose()).toBe(false);
    act(() => h.canvas.format.update({ leading: 20 }));
    h.show(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(h.guard.current!.isEditing()).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(h.objects).toEqual([]);
  });

  it("keeps an incomplete paragraph open on Save, and applies both lines on retry", async () => {
    const request = vi.fn().mockResolvedValueOnce(checkedLines(["r1"])).mockResolvedValue(checkedLines(["r1", "r2"]));
    const h = mountParagraph(request);
    await act(async () => { expect(await h.guard.current!.tryClose()).toBe(false); });
    expect(host.querySelector("textarea")?.value).toBe("Held\nHello!");
    expect(h.page.preview.seed).not.toHaveBeenCalled();
    expect(h.objects).toEqual([]);
    await act(async () => { expect(await h.guard.current!.tryClose()).toBe(true); });
    expect(h.objects).toMatchObject([{ runId: "r1", text: "Held" }, { runId: "r2", text: "Hello!" }]);
    expect(host.querySelector("textarea")).toBeNull();
  });

  it("discards a late paragraph preview after the active page changes", async () => {
    let resolve!: (value: TextPreview) => void;
    const h = mountParagraph(() => new Promise((done) => { resolve = done; }));
    let finish!: Promise<boolean>;
    act(() => { finish = h.guard.current!.tryClose(); });
    h.show(1);
    await act(async () => {
      resolve(checkedLines(["r1", "r2"]));
      expect(await finish).toBe(false);
    });
    expect(h.page.preview.seed).not.toHaveBeenCalled();
    expect(h.objects).toEqual([]);
    expect(h.guard.current?.isEditing()).toBe(false);
  });

  const lineButton = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>("button.st-run")].find((b) => b.getAttribute("aria-label")?.includes(label))!;
  const press = (el: Element, key: string) =>
    act(() => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });

  it.each([{ x: 0, y: -1 }, { x: -1, y: 0 }, { x: 0, y: 1 },
    { x: 0.8, y: -0.6 }, { x: -0.8, y: 0.6 }, { x: -0.8, y: -0.6 }])(
    "routes a reopened baseline %j to the rotated text panel", (dir) => {
      const h = mount(model({ pageText: { page: pageText([{ ...HELLO, dir }]), status: "ready", error: null } }));
      press(lineButton("Hello"), "Enter");
      expect(h.onEditParagraph).toHaveBeenCalledExactlyOnceWith(HELLO.id);
      expect(host.querySelector("input.st-chip__input")).toBeNull();
    },
  );

  it("hits the side of a turned line after a session rotation", () => {
    const page = model({ objects: [{
      kind: "sourceText", id: "turned", pageIndex: 0, sourcePageIndex: 0, sourceFingerprint: "fp",
      rect: { x: 69, y: 670, w: 12, h: 30 }, locked: true, originalText: "Hello", runId: HELLO.id,
      text: "Hello", style: { turn: 1 },
    }] });
    const h = mount(page);
    // Four pixels outside the glyphs, within the 24px target across the baseline.
    act(() => { host.querySelector(".st-layer")!.dispatchEvent(
      new MouseEvent("click", { clientX: 65, clientY: 107, button: 0, bubbles: true }),
    ); });
    expect(h.onEditParagraph).toHaveBeenCalledExactlyOnceWith(HELLO.id, { x: 65, y: 685 });
    expect(host.querySelector("input.st-chip__input")).toBeNull();
  });

  const angled = { ...run("angled", 0, "Hello Held", 600), origin: { x: 100, y: 600 },
    dir: { x: 0.8, y: 0.6 }, rect: { x: 94.6, y: 597.6, w: 55.2, h: 45.6 } };

  it("opens the word on the angled baseline, not in the empty corners of its bounding box", () => {
    const h = mount(model({ pageText: { page: pageText([angled]), status: "ready", error: null } }));
    const button = lineButton("Hello Held");
    expect(button.style.transform).toContain("matrix(");
    const click = (clientX: number, clientY: number) => act(() => { host.querySelector(".st-layer")!.dispatchEvent(
      new MouseEvent("click", { clientX, clientY, button: 0, bubbles: true }),
    ); });
    click(100, 151);
    expect(h.onEditParagraph).not.toHaveBeenCalled();
    click(138, 163);
    expect(h.onEditParagraph).toHaveBeenCalledExactlyOnceWith(angled.id, { x: 138, y: 629 });
  });

  it("refuses a move if the native proof loses the angled line's geometry", async () => {
    const proof = checkedLines([angled.id]); // the original horizontal Hello fixture
    const request = vi.fn().mockResolvedValue(proof);
    const page = model({ pageText: { page: pageText([angled]), status: "ready", error: null }, preview: preview({ request }) });
    const h = mount(page);
    await act(async () => { lineButton("Hello Held").dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true })); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(page.preview.seed).not.toHaveBeenCalled();
    expect(h.session.setSourceText).not.toHaveBeenCalled();
  });

  it("drags, formats and edits words on a diagonal line without adding a second rotation", async () => {
    const moved = { ...angled.rect, x: angled.rect.x + 20, y: angled.rect.y - 10 };
    const proof = checkedLines([angled.id]);
    proof.verdicts[0].newRect = moved;
    const request = vi.fn().mockResolvedValue(proof);
    const h = mountTurned([angled], request, true);
    const outline = host.querySelector("polygon.sc-outline")!;
    expect(outline).not.toBeNull();
    const pointer = (type: string, x: number, y: number) => outline.dispatchEvent(
      new PointerEvent(type, { pointerId: 8, button: 0, clientX: x, clientY: y, altKey: true, bubbles: true }));
    act(() => { pointer("pointerdown", 138, 163); });
    act(() => { pointer("pointermove", 158, 173); });
    expect(host.querySelector(".is-dragging polygon.sc-outline")).not.toBeNull();
    await act(async () => { pointer("pointerup", 158, 173); });
    expect(h.session.objects).toMatchObject([{ runId: angled.id, move: { x: 20, y: -10 }, rect: moved }]);
    act(() => h.canvas.format.update({ fill: "#204060" }));
    await act(async () => { expect(await h.canvas.finish()).toBe(true); });
    act(() => h.canvas.edit(h.canvas.blocks[0], undefined, { x: 158, y: 619 }));
    expect([h.field().selectionStart, h.field().selectionEnd]).toEqual([6, 10]);
    expect(document.querySelector("polygon.sc-cursor-frame")).not.toBeNull();
    expect(document.querySelector(".sc-edit-bar, .sc-frame-tools")).toBeNull();
    h.type("Hello Hello!");
    proof.verdicts[0].newRect = { ...moved, w: 64.8, h: 52.8 };
    await act(async () => { expect(await h.guard.current!.tryClose()).toBe(true); });
    expect(request.mock.lastCall![0][0].style).toEqual({ fill: "#204060" });
    expect(h.session.objects).toMatchObject([{ text: "Hello Hello!", move: { x: 20, y: -10 },
      rect: { w: 64.8, h: 52.8 }, style: { fill: "#204060" } }]);
    act(() => h.session.undo());
    expect(h.session.objects).toMatchObject([{ text: "Hello Held", rect: moved, style: { fill: "#204060" } }]);
  });

  it("keeps a session turn, baseline and changed word length through the save guard and undo", async () => {
    const rect = { x: 109, y: 653, w: 12, h: 42 };
    const proof = checkedLines([HELLO.id]);
    proof.verdicts[0].newRect = rect;
    const request = vi.fn().mockResolvedValue(proof);
    const h = mountTurned([HELLO], request);
    const move = { x: 40, y: -5 };
    act(() => h.session.setSourceText({ pageIndex: 0, sourcePageIndex: 0, sourceFingerprint: "fp", run: HELLO,
      text: "Hello", style: { turn: 1 }, move, rect: { ...rect, y: 665, h: 30 } }));
    const previous = h.session.objects;
    act(() => h.canvas.pick([HELLO.id]));
    expect(h.button("Format line")).toBeUndefined();
    act(() => h.button("Edit text").click());
    expect(host.textContent).toContain("Edit rotated text");
    expect(host.textContent).toContain("one line");
    expect(document.activeElement).toBe(h.field());
    expect(h.field().value).toBe("Hello");
    expect(document.querySelector(".sc-page-input, .sc-inline, .sc-edit-bar, .sc-frame-tools")).toBeNull();
    h.type("Hello!!");
    expect(document.querySelector(".sc-draft-ink")).toBeNull();
    await act(async () => { expect(await h.guard.current!.tryClose()).toBe(true); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toMatchObject([{ runId: HELLO.id, text: "Hello!!", style: { turn: 1 }, move }]);
    expect(h.session.objects).toMatchObject([{ text: "Hello!!", style: { turn: 1 }, move, rect }]);
    expect(h.field()).toBeNull();
    act(() => h.session.undo());
    expect(h.session.objects).toEqual(previous);
  });

  it("keeps a rotated multi-line draft open until every original baseline has text", async () => {
    const runs = [90, 75].map((x, i) => ({ ...run("r" + (i + 1), i, "Hello", 700),
      origin: { x, y: 700 }, rect: { x: x - 3, y: 670, w: 12, h: 30 }, dir: { x: 0, y: -1 } }));
    const proof = checkedLines(["r1", "r2"]);
    proof.verdicts.forEach((v, i) => { v.newRect = runs[i].rect; });
    const request = vi.fn().mockResolvedValue(proof);
    const h = mountTurned(runs, request);
    act(() => h.canvas.edit(h.canvas.blocks[0], undefined, undefined, "r2"));
    expect([h.field().selectionStart, h.field().selectionEnd]).toEqual([6, 11]);
    press(h.field(), "Escape");
    expect(document.activeElement).toBe(host);
    expect(h.session.objects).toEqual([]);
    act(() => h.canvas.toggleSplit());
    act(() => h.canvas.pick(["r1", "r2"]));
    act(() => h.canvas.group(false));
    expect(h.canvas.canUngroup).toBe(true);
    act(() => h.button("Edit lines").click());
    expect(h.field().value).toBe("Hello\nHello");
    expect([h.field().selectionStart, h.field().selectionEnd]).toEqual([0, 5]);
    expect(document.getElementById(h.field().getAttribute("aria-describedby")!)?.textContent).toContain("Keep all 2 lines");
    for (const value of ["Held", "Held\n  ", "Held\nHello!\nHello"]) {
      h.type(value);
      expect(h.button("Apply").disabled).toBe(true);
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/line breaks/);
      await act(async () => { expect(await h.guard.current!.tryClose()).toBe(false); });
      expect(h.field().value).toBe(value);
    }
    expect(request).not.toHaveBeenCalled();
    h.type("Held\nHello!");
    await act(async () => { h.field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })); });
    expect(h.session.objects).toMatchObject([{ text: "Held", style: {} }, { text: "Hello!", style: {} }]);
    expect(h.field()).toBeNull();
    expect(document.activeElement).toBe(host);
    act(() => h.session.undo());
    expect(h.session.objects).toEqual([]);
    expect(h.canvas.canUngroup).toBe(true);
  });

  it("keeps a rejected turned draft editable and double-clicks a word along its real baseline", async () => {
    const line = { ...run("reopened", 0, "Hello Held", 700), origin: { x: 180, y: 700 },
      rect: { x: 120, y: 691, w: 60, h: 12 }, dir: { x: -1, y: 0 } };
    const request = vi.fn().mockResolvedValue(checkedLines([]));
    const h = mountTurned([line], request);
    act(() => h.canvas.edit(h.canvas.blocks[0], undefined, { x: 134, y: 697 }));
    expect([h.field().selectionStart, h.field().selectionEnd]).toEqual([6, 10]);
    h.type("Hello Hello!");
    await act(async () => { h.button("Apply").click(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not verify");
    expect(h.field().value).toBe("Hello Hello!");
    expect(h.session.objects).toEqual([]);
    press(h.field(), "Escape");
    expect(h.guard.current?.isEditing()).toBe(false);
  });

  it("opens wrapped content in the paragraph editor instead of flattening it in a line input", () => {
    const page = model({ objects: [{
      kind: "sourceText", id: "wrapped", pageIndex: 0, sourcePageIndex: 0, sourceFingerprint: "fp",
      rect: HELLO.rect, locked: true, originalText: "Hello", runId: HELLO.id, text: "Held\nHello",
      style: { lineHeightPt: 16 },
    }] });
    const h = mount(page, { runId: HELLO.id, open: true, tick: 1 });
    expect(h.onEditParagraph).toHaveBeenCalledExactlyOnceWith(HELLO.id);
    expect(host.querySelector("input.st-chip__input")).toBeNull();
    expect(h.session.setSourceText).not.toHaveBeenCalled();
  });

  it("Enter opens the editor; Done commits once, closes, returns focus to the line and announces", async () => {
    const answer: TextPreview = {
      pagePdf: "UERG",
      verdicts: [{ runId: "r1", ok: true, code: null, chars: [], reason: null, face: null, field: null, detail: null, deltaPt: 1.25, newRect: HELLO.rect, caretOffsets: [0, 6, 12, 18, 24, 30, 33] }],
      pageProblem: null,
      warnings: [],
    };
    const request = vi.fn().mockResolvedValue(answer);
    const { session, guardRef } = mount(model({ preview: preview({ request }) }));
    press(lineButton("Hello"), "Enter");
    const input = host.querySelector<HTMLInputElement>("input.st-chip__input")!;
    expect(input).not.toBeNull();
    expect(guardRef.current?.isEditing()).toBe(true);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(input, "Hello!");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    press(input, "Enter");
    await act(async () => {});
    expect(session.setSourceText).toHaveBeenCalledTimes(1);
    expect(host.querySelector("input.st-chip__input")).toBeNull();
    expect(document.activeElement).toBe(lineButton("Hello"));
    expect(host.querySelector(".sr-only")!.textContent).toContain("Change applied. 1.25 pt wider than before.");
    expect(guardRef.current?.isEditing()).toBe(false);
  });

  it("inline text seeds the combined image and artwork proof, never a text-only cache key", async () => {
    const answer = checkedLines([HELLO.id, "image"]);
    const images = [makeSourceImageObject("photo", 0, HELLO.rect, {
      locator: "image", sourceFingerprint: "fp", sourcePageIndex: 0, move: { x: 5, y: 10 },
    })];
    const seed = vi.fn();
    const { session } = mount(model({ paint, images, preview: preview({ request: vi.fn().mockResolvedValue(answer), seed }) }),
      { runId: HELLO.id, open: true, tick: 1 });
    const input = host.querySelector<HTMLInputElement>("input.st-chip__input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Hello!");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    press(input, "Enter");
    await act(async () => {});
    expect(session.setSourceText).toHaveBeenCalledTimes(1);
    const text = makeSourceTextObject("text", 0, HELLO.rect, {
      runId: HELLO.id, sourceFingerprint: "fp", sourcePageIndex: 0, originalText: "Hello", text: "Hello!", style: {},
    });
    expect(seed).toHaveBeenCalledExactlyOnceWith(previewSignature([text], images, paint.artwork), answer);
  });

  it("Alt+Arrow previews the real result and commits one move with one history step", async () => {
    const answer: TextPreview = {
      pagePdf: "UERG",
      verdicts: [{ runId: "r1", ok: true, code: null, chars: [], reason: null, face: null, field: null, detail: null, deltaPt: 0, newRect: { ...HELLO.rect, x: 73 }, caretOffsets: HELLO.caretOffsets }],
      pageProblem: null,
      warnings: [],
    };
    const request = vi.fn().mockResolvedValue(answer);
    const seed = vi.fn();
    const { session } = mount(model({ preview: preview({ request, seed }) }));
    act(() => {
      lineButton("Hello").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true, cancelable: true }));
    });
    await act(async () => {});
    expect(request).toHaveBeenCalledTimes(1);
    const edits = request.mock.calls[0][0] as TextEditIn[];
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ runId: "r1", originalText: "Hello", text: "Hello", move: { x: 1, y: 0 } });
    expect(session.setSourceText).toHaveBeenCalledTimes(1);
    expect(session.setSourceText).toHaveBeenCalledWith(expect.objectContaining({
      runId: "r1",
      pageIndex: 0,
      text: "Hello",
      move: { x: 1, y: 0 },
      rect: { ...HELLO.rect, x: 73 },
    }));
    expect(seed).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".sr-only")!.textContent).toContain("Line moved by 1.0 × 0.0 points.");
  });

  it("a stale source refuses the move without committing", async () => {
    const stale = {
      code: "STALE",
      title: "The PDF changed on disk",
      message: "The PDF changed on disk.",
      suggestion: "Remove these text changes and make them again.",
    };
    const reportFault = vi.fn();
    const request = vi.fn().mockRejectedValue(stale);
    const { session } = mount(model({ preview: preview({ request }), reportFault }));
    act(() => {
      lineButton("Hello").dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true, cancelable: true }),
      );
    });
    await act(async () => {});
    expect(request).toHaveBeenCalledTimes(1);
    expect(session.setSourceText).not.toHaveBeenCalled();
    expect(reportFault).toHaveBeenCalledWith(stale);
  });

  it("a refused move is not committed and the announcement says why", async () => {
    const answer: TextPreview = {
      pagePdf: null,
      verdicts: [{ runId: "r1", ok: false, code: "TEXT_OUTSIDE_VISIBLE_AREA", chars: [], reason: null, face: null, field: null, detail: "moved box x=1612 y=697 w=30 h=12", deltaPt: 0, newRect: null, caretOffsets: null }],
      pageProblem: null,
      warnings: [],
    };
    const request = vi.fn().mockResolvedValue(answer);
    const { session } = mount(model({ preview: preview({ request }) }));
    act(() => {
      lineButton("Hello").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true, cancelable: true }));
    });
    await act(async () => {});
    expect(request).toHaveBeenCalledTimes(1);
    expect(session.setSourceText).not.toHaveBeenCalled();
    expect(host.querySelector(".sr-only")!.textContent).toContain("edge of the visible page");
  });

  it("the guard keeps a blocked edit open (page or tool change waits)", async () => {
    const { guardRef } = mount(model());
    press(lineButton("Hello"), "F2");
    const input = host.querySelector<HTMLInputElement>("input.st-chip__input")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(input, "Hello ğ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    let ok: boolean | undefined;
    await act(async () => {
      ok = await guardRef.current!.tryClose();
    });
    expect(ok).toBe(false);
    expect(host.querySelector("input.st-chip__input")).not.toBeNull();
  });

  it("a refused line opens the reason dialog; Esc returns focus to the line; Add text here adds a box", () => {
    const { onAddTextHere } = mount(model());
    press(lineButton("Rotated"), "Enter");
    const dialog = host.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("false");
    expect(dialog.textContent).toContain(UI.popover.title);
    expect(dialog.textContent).toContain("This text is at an unsupported angle.");
    expect(document.activeElement?.textContent).toBe(UI.popover.addTextHere);
    press(document.activeElement!, "Escape");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(lineButton("Rotated"));
    press(lineButton("Rotated"), "Enter");
    act(() => (document.activeElement as HTMLButtonElement).click());
    expect(onAddTextHere).toHaveBeenCalledTimes(1);
    const stamp = onAddTextHere.mock.calls[0][0];
    expect(stamp.fontSize).toBe(12);
    expect(stamp.rect.x).toBeCloseTo(TILTED.rect.x, 6); // over the line, grown to one line × 4 em
    expect(stamp.rect.y + stamp.rect.h).toBeCloseTo(TILTED.rect.y + TILTED.rect.h, 6);
    expect(stamp.rect.w).toBeCloseTo(48, 6);
    expect(stamp.rect.h).toBeCloseTo(15.6, 6);
  });

  it("Add text here on a line turned at an angle adds a default one-line box at its start, not its whole box", () => {
    // Live check: the 35° watermark's axis-aligned box (298 × 260 pt) became the new text box.
    const deg = (35 * Math.PI) / 180;
    const turned: TextRun = { ...TILTED, id: "r3", order: 2, line: 2, text: "CONFIDENTIAL", rect: { x: 150, y: 250, w: 298, h: 260 }, origin: { x: 160, y: 262 }, dir: { x: Math.cos(deg), y: Math.sin(deg) } };
    const { onAddTextHere } = mount(model({ pageText: { page: pageText([HELLO, turned]), status: "ready", error: null } }));
    press(lineButton("CONFIDENTIAL"), "Enter");
    act(() => (document.activeElement as HTMLButtonElement).click());
    const stamp = onAddTextHere.mock.calls[0][0];
    expect(stamp.rect.w).toBeCloseTo(120, 6);
    expect(stamp.rect.h).toBeCloseTo(15.6, 6);
    expect(stamp.rect.x).toBeCloseTo(160, 6);
    expect(stamp.rect.y + stamp.rect.h).toBeCloseTo(274, 6);
  });

  it("a sidebar/inspector request opens that line once and is reported handled (never replayed)", () => {
    const handled = vi.fn();
    mount(model(), { runId: "r1", open: true, tick: 3 }, handled);
    expect(host.querySelector("input.st-chip__input")).not.toBeNull();
    expect(handled).toHaveBeenCalledTimes(1);
  });

  it("drops requests for locked lines and keeps them out of keyboard and pointer targets", () => {
    const handled = vi.fn();
    const lock = (id: string) => id === HELLO.id;
    const h = mount(model(), { runId: HELLO.id, open: true, tick: 1 }, handled, lock);
    expect(handled).toHaveBeenCalledTimes(1);
    expect(lineButton("Hello")).toBeUndefined();
    expect(lineButton("Rotated").tabIndex).toBe(0);
    expect(h.guardRef.current?.isEditing()).toBe(false);
    h.show();
    expect(host.querySelector("input.st-chip__input")).toBeNull();
    press(lineButton("Hello"), "Enter");
    expect(h.guardRef.current?.isEditing()).toBe(true);
    h.show(lock);
    expect(h.guardRef.current?.isEditing()).toBe(false);
    h.show();
    expect(host.querySelector("input.st-chip__input")).toBeNull();
    expect(h.session.setSourceText).not.toHaveBeenCalled();
    expect(h.session.revertSourceText).not.toHaveBeenCalled();
  });

  it("does not commit a pending nudge if its layer becomes locked during verification", async () => {
    let deliver!: (value: TextPreview) => void;
    const request = vi.fn().mockReturnValue(new Promise<TextPreview>((done) => { deliver = done; }));
    const page = model({ preview: preview({ request }) });
    const h = mount(page);
    act(() => {
      lineButton("Hello").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }));
    });
    expect(request).toHaveBeenCalledTimes(1);
    h.show((id) => id === HELLO.id);
    h.show(); // Unlocking before the answer arrives must not replay the nudge.
    await act(async () => deliver(checkedLines([HELLO.id])));
    expect(h.session.setSourceText).not.toHaveBeenCalled();
    expect(page.preview.seed).not.toHaveBeenCalled();
  });

  it("acts on a second request in the same mount even when the canvas restarts its tick (focus from the list, then Edit line)", () => {
    // Live check: the canvas clears a handled request and the next one starts again at tick 1,
    // so "select the change in the list" followed by "Edit line" in the inspector did nothing.
    const handled = vi.fn();
    const page = model();
    mount(page, { runId: "r1", open: false, tick: 1 }, handled);
    expect(host.querySelector("input.st-chip__input")).toBeNull();
    const render = (request: TextRequest | null) =>
      act(() =>
        root!.render(
          createElement(
            StrictMode,
            null,
            createElement(SourceTextMode, {
              page, layout: LAYOUT, session: { setSourceText: vi.fn(), revertSourceText: vi.fn() } as unknown as EditSession,
              stage: null, inert: false, guardRef: { current: null }, request, onRequestHandled: handled, onLeave: () => {}, onAddTextHere: vi.fn(),
            }),
          ),
        ),
      );
    render(null);
    render({ runId: "r1", open: true, tick: 1 });
    expect(host.querySelector("input.st-chip__input")).not.toBeNull();
    expect(handled).toHaveBeenCalledTimes(2);
  });

  it("Remove these text changes keeps focus in the editor instead of dropping it on <body>", () => {
    // Live check: the banner and its button disappear with the changes, so focus fell to <body>
    // and ⌘Z (handled only while focus is inside the editor) no longer worked.
    const remove = vi.fn();
    host = document.createElement("div");
    host.className = "pdf-editor";
    host.tabIndex = 0;
    document.body.appendChild(host);
    root = createRoot(host);
    const page = model({ staleFingerprint: "fp-old", fingerprint: null });
    act(() => root!.render(createElement(SourceTextBanners, { page, onRemoveStale: remove, modeDismissed: true, onDismissMode: () => {} })));
    const action = host.querySelector<HTMLButtonElement>(".st-banners__action")!;
    action.focus();
    act(() => action.click());
    act(() => root!.render(createElement(SourceTextBanners, { page: { ...page, staleFingerprint: null }, onRemoveStale: remove, modeDismissed: true, onDismissMode: () => {} })));
    expect(remove).toHaveBeenCalledWith("fp-old");
    expect(document.activeElement).toBe(host);
  });

  it("renders nothing for a refused page (the banner explains)", () => {
    mount(model({ pageText: { page: pageText([HELLO], "PAGE_TOO_COMPLEX"), status: "ready", error: null } }));
    expect(host.querySelector(".st-layer")).toBeNull();
  });
});
