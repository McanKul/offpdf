// @vitest-environment happy-dom
import { StrictMode, act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRectObject, type SourcePaintObject } from "@/lib/editor";
import * as commands from "@/lib/tauriCommands";
import type { TextPreview } from "@/lib/types";
import { useEditSession, type EditSession } from "../useEditSession";
import { MixedLayerPanel } from "./MixedLayerPanel";
import type { SourceTextGuard, SourceTextPage } from "./SourceTextMode";
import { useMixedLayers, type MixedLayers } from "./useMixedLayers";
import { useSourceCanvas } from "./useSourceCanvas";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rect = { x: 10, y: 20, w: 60, h: 30 };
const checked: TextPreview = { pagePdf: "UERG", pageProblem: null, verdicts: [], warnings: [] };
let root: Root, host: HTMLDivElement;

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function mount() {
  vi.useFakeTimers();
  const render = vi.spyOn(commands, "previewLayerOrder").mockResolvedValue("UERG");
  const request = vi.fn().mockResolvedValue(checked);
  const seed = vi.fn(), reportFault = vi.fn();
  const base: SourceTextPage = {
    path: "/a.pdf", fileName: "a.pdf", pageIndex: 0, sourcePageIndex: 2, active: true, duplicate: false,
    source: { status: "ready", info: { fingerprint: "fp", pageCount: 3, warnings: [] }, error: null, stale: false },
    fingerprint: "fp", pageText: { status: "ready", error: null, page: {
      fingerprint: "fp", pageIndex: 2, pageReason: null, runs: [], images: [], fonts: [],
      artwork: ["A", "B"].map((locator, rank) => ({ locator, rank, stack: "page", kind: "path", rect })),
    } },
    fonts: new Map(), objects: [], images: [], staleFingerprint: null,
    preview: { bytes: null, status: "idle", result: null, error: null, request, seed },
    canShowOriginal: false, problem: null, reportFault,
  };
  const guard = { current: null as SourceTextGuard | null };
  const newId = () => "paint-record";
  let session!: EditSession, order!: MixedLayers;
  function Harness({ pageIndex }: { pageIndex: number }) {
    session = useEditSession(["a", "b"]);
    const [ordering, setOrdering] = useState(false);
    const page = { ...base, pageIndex, sourcePageIndex: 2 - pageIndex,
      paint: session.objects.find((o): o is SourcePaintObject => o.kind === "sourcePaint" && o.pageIndex === pageIndex),
      hasLayerSlots: session.objects.some((o) => o.pageIndex === pageIndex && o.layerSlot),
    };
    const canvas = useSourceCanvas(page, session, true, false, guard, newId, ordering);
    order = useMixedLayers(page, session, canvas, newId, true, ordering, setOrdering);
    return <MixedLayerPanel order={order} canvas={canvas} session={session} pageIndex={pageIndex} />;
  }
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const show = (pageIndex: number) => act(() => root.render(<StrictMode><Harness pageIndex={pageIndex} /></StrictMode>));
  show(0);
  act(() => session.addMany([makeRectObject("x", 0, rect)]));
  return {
    get session() { return session; }, get order() { return order; }, render, request, seed, reportFault, show,
    row: (id: string) => host.querySelector<HTMLButtonElement>('[data-layer-id="' + id + '"] .sc-row')!,
    rows: () => [...host.querySelectorAll("li")].map((li) => li.dataset.layerId),
    button: (name: string) => host.querySelector<HTMLButtonElement>('button[aria-label="' + name + '"]')!,
  };
}

describe("mixed layer order", () => {
  it("keeps the same layer list when the last added object is removed", async () => {
    const h = mount();
    act(() => h.session.remove(["x"]));
    expect(h.rows()).toEqual(["paint:B", "paint:A"]);
    act(() => h.row("paint:A").click());
    await act(async () => h.button("Bring forward").click());
    expect(h.rows()).toEqual(["paint:A", "paint:B"]);
    expect(h.render).not.toHaveBeenCalled();
    expect(h.session.objects.map((o) => o.kind)).toEqual(["sourcePaint"]);
    act(() => h.session.undo());
    expect(h.rows()).toEqual(["paint:B", "paint:A"]);
  });

  it("selects a row, steps behind PDF ink and reuses the checked one-page proof", async () => {
    const h = mount();
    expect(h.rows()).toEqual(["added:x", "paint:B", "paint:A"]);
    act(() => h.row("paint:B").click());
    expect(h.row("paint:B").getAttribute("aria-pressed")).toBe("true");
    act(() => h.row("added:x").click());
    expect(h.row("added:x").getAttribute("aria-pressed")).toBe("true");
    expect(h.button("Bring forward").disabled).toBe(true);
    await act(async () => h.button("Send backward").click());
    expect(h.rows()).toEqual(["paint:B", "added:x", "paint:A"]);
    expect(h.render).toHaveBeenCalledWith("/a.pdf", 2, "fp", expect.objectContaining({
      objects: [expect.objectContaining({ kind: "rect", pageIndex: 0 }), {
        kind: "layerOrder", pageIndex: 0, sourcePageIndex: 2, sourceFingerprint: "fp", slots: [1],
      }],
    }));
    expect(h.order.proof?.ids).toEqual(new Set(["x"]));
    expect(h.order.proof?.bytes).toEqual(new Uint8Array([80, 68, 70]));
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(h.render).toHaveBeenCalledTimes(1);
    await act(async () => h.button("Bring to front").click());
    expect(h.order.proof).toBeNull();
    expect(h.session.objects[0].layerSlot).toBeUndefined();
    expect(h.render).toHaveBeenCalledTimes(1);
  });

  it("keeps the current history and selection if the PDF refuses the proposed slot", async () => {
    const h = mount();
    const before = h.session.document;
    h.render.mockRejectedValueOnce(new Error("Unsafe graphics state"));
    await act(() => h.order.move("added:x", "back"));
    expect(h.order.error).toContain("Unsafe graphics state");
    expect(h.order.ordering).toBe(false);
    expect(h.order.proof).toBeNull();
    expect(h.reportFault).toHaveBeenCalledTimes(1);
    expect(h.session.document).toBe(before);
    act(() => h.session.undo());
    expect(h.session.objects).toEqual([]);
  });

  it("requires both proofs for a native permutation, then records both changes in one undo step", async () => {
    const h = mount();
    const before = h.session.objects;
    h.request.mockResolvedValueOnce({ ...checked, pagePdf: null });
    await act(() => h.order.move("paint:A", "front"));
    expect(h.order.error).toMatch(/could not verify/i);
    expect(h.order.proof).toBeNull();
    expect(h.seed).not.toHaveBeenCalled();
    expect(h.session.objects).toBe(before);
    await act(() => h.order.move("paint:A", "front"));
    expect(h.order.error).toBe("");
    expect(h.seed).toHaveBeenCalledTimes(1);
    expect(h.rows()).toEqual(["paint:A", "added:x", "paint:B"]);
    expect(h.session.objects).toMatchObject([{ layerSlot: { below: 1 } }, {
      kind: "sourcePaint", artwork: [{ locator: "A", rank: 1 }, { locator: "B", rank: 0 }],
    }]);
    act(() => h.session.undo());
    expect(h.session.objects).toEqual(before);
    expect(h.order.proof).toBeNull();
  });

  it("does not commit a stale check over a newer edit or start a concurrent move", async () => {
    const h = mount();
    let resolve!: (data: string) => void, pending!: Promise<void>;
    h.render.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    act(() => {
      pending = h.order.move("added:x", "back");
      void h.order.move("added:x", "backward");
    });
    expect(h.order.ordering).toBe(true);
    expect(h.render).toHaveBeenCalledTimes(1);
    act(() => h.session.updateObject("x", { rect: { ...rect, x: 99 } }));
    await act(async () => { resolve("UERG"); await pending; });
    expect(h.order.error).toMatch(/page changed/i);
    expect(h.order.proof).toBeNull();
    expect(h.session.objects[0].rect.x).toBe(99);
    expect(h.session.objects[0].layerSlot).toBeUndefined();
  });

  it("ignores a native proof that lands after navigating away and back", async () => {
    const h = mount();
    let resolve!: (data: TextPreview) => void, pending!: Promise<void>;
    h.request.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    await act(async () => { pending = h.order.move("paint:A", "front"); });
    expect(h.request).toHaveBeenCalledTimes(1);
    h.show(1);
    h.show(0);
    await act(async () => { resolve(checked); await pending; });
    expect(h.seed).not.toHaveBeenCalled();
    expect(h.rows()).toEqual(["added:x", "paint:B", "paint:A"]);
    expect(h.order.ordering).toBe(false);
    expect(h.order.error).toBe("");
    expect(h.order.proof).toBeNull();
  });

  it("hides outdated ink and ignores late failures from superseded background renders", async () => {
    const h = mount();
    await act(() => h.order.move("added:x", "back"));
    let reject!: (error: Error) => void;
    h.render.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; })).mockResolvedValueOnce("TkVX");
    act(() => h.session.updateObject("x", { rect: { ...rect, x: 60 } }));
    expect(h.order.proof).toBeNull();
    expect(h.order.refreshing).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(h.render).toHaveBeenCalledTimes(2);
    act(() => h.session.updateObject("x", { rect: { ...rect, x: 80 } }));
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(h.order.proof?.bytes).toEqual(new Uint8Array([78, 69, 87]));
    await act(async () => { reject(new Error("Old preview failed")); });
    expect(h.reportFault).not.toHaveBeenCalled();
    expect(h.order.error).toBe("");
    expect(h.order.refreshing).toBe(false);
    expect(h.order.proof?.bytes).toEqual(new Uint8Array([78, 69, 87]));
  });
});
