// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativePaintItem } from "@/lib/editor/nativePaint";
import type { PageLayout } from "../PageSurface";
import type { NativePaintControls } from "./NativePaint";
import { NativePaintLayer } from "./NativePaintLayer";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const layout: PageLayout = { cssWidth: 400, cssHeight: 600,
  geometry: { pageIndex: 0, rotate: 0, userUnit: 2, box: { x: 10, y: 20, w: 200, h: 300 } } };
const rect = { x: 30, y: 200, w: 40, h: 20 };
const text: NativePaintItem = { locator: "t", kind: "text", stack: "a", rank: 0, changed: false, rect,
  canOpen: true, canMove: true, members: ["line1", "line2"] };
const image: NativePaintItem = { ...text, locator: "i", kind: "image", rank: 1, canResize: true, members: ["picture"] };

let host: HTMLDivElement, root: Root, paint: NativePaintControls;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  paint = { active: true, disabled: false, pending: false, snap: false, selected: "t", items: [text, image],
    select: vi.fn(), setActive: vi.fn(), apply: vi.fn(), reorder: vi.fn(), restore: vi.fn(), openSource: vi.fn() };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
const render = (page = layout) => act(() => root.render(<NativePaintLayer paint={paint} layout={page} />));
const node = (selector: string) => host.querySelector<SVGElement>(selector)!;
const active = () => node(".sc-box.is-active");
const pointer = (element: Element, type: string, options: PointerEventInit = {}) => act(() => {
  element.dispatchEvent(new PointerEvent(type, { pointerId: 7, button: 0, bubbles: true, ...options }));
});
const key = (key: string, shiftKey = false) => act(() => {
  active().dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true }));
});
const open = (element: Element, options: MouseEventInit = {}) => act(() => {
  element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, ...options }));
});

describe("direct manipulation of original PDF artwork", () => {
  it("translates a text block once on drop, with axis lock but no resize handles", () => {
    render();
    expect(node(".np-handle")).toBeNull();
    pointer(active(), "pointerdown");
    pointer(node("svg"), "pointermove", { clientX: 30, clientY: 20, shiftKey: true });
    expect(active().classList.contains("is-dragging")).toBe(true);
    expect(paint.apply).not.toHaveBeenCalled();
    pointer(node("svg"), "pointerup", { clientX: 30, clientY: 20, shiftKey: true });
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("t", { rect: { ...rect, x: 45 } });
    expect(paint.reorder).not.toHaveBeenCalled();
    key("ArrowDown", true);
    expect(paint.apply).toHaveBeenLastCalledWith("t", { rect: { ...rect, y: 195 } });
  });

  it("previews the same coordinates as the drop and cancels pending artwork on Escape", () => {
    paint.previewSource = vi.fn();
    paint.cancelPreview = vi.fn();
    render();
    pointer(active(), "pointerdown");
    pointer(node("svg"), "pointermove", { clientX: 18, clientY: 6 });
    expect(paint.previewSource).toHaveBeenCalledExactlyOnceWith("t", { ...rect, x: 39, y: 197 });
    key("Escape");
    pointer(node("svg"), "pointerup", { clientX: 18, clientY: 6 });
    expect(paint.cancelPreview).toHaveBeenCalledTimes(1);
    expect(paint.apply).not.toHaveBeenCalled();

    paint.selected = "i";
    render();
    pointer(node('[data-handle="se"]'), "pointerdown");
    pointer(node("svg"), "pointermove", { clientX: 40 });
    const calls = vi.mocked(paint.previewSource).mock.calls;
    const candidate = calls[calls.length - 1];
    pointer(node("svg"), "pointerup", { clientX: 40 });
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("i", { rect: candidate[1] });
    expect(paint.cancelPreview).toHaveBeenCalledTimes(1);
  });

  it("opens the exact source and maps a double-click to the rotated PDF caret", () => {
    render({ ...layout, cssWidth: 600, cssHeight: 400, geometry: { ...layout.geometry, rotate: 90 } });
    vi.spyOn(node("svg"), "getBoundingClientRect").mockReturnValue(new DOMRect(100, 200, 300, 200));
    open(active(), { clientX: 135, clientY: 260 });
    expect(paint.openSource).toHaveBeenCalledExactlyOnceWith("t", { x: 70, y: 55 });
    open(active(), { metaKey: true });
    expect(paint.openSource).toHaveBeenCalledTimes(1);
    key("Enter");
    expect(paint.openSource).toHaveBeenLastCalledWith("t");
    paint.selected = "i";
    render();
    open(node(".np-handle"));
    expect(paint.openSource).toHaveBeenCalledTimes(2);
    open(active());
    expect(paint.openSource).toHaveBeenLastCalledWith("i");
    expect(paint.apply).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, false, false, true],
    [true, true, false, false],
    [false, false, false, false],
    [false, true, false, true],
    [false, false, true, true],
    [true, true, true, true],
  ] as const)("resizes photos with lock=%s, Shift=%s and fixed ratio=%s", (lockRatio, shiftKey, fixedRatio, locked) => {
    paint = { ...paint, selected: "i", lockRatio, items: [text, { ...image, fixedRatio }] };
    render();
    pointer(node('[data-handle="se"]'), "pointerdown");
    pointer(node("svg"), "pointerup", { clientX: 40, shiftKey });
    const expected = locked ? { x: 30, y: 192, w: 56, h: 28 } : { ...rect, w: 60 };
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("i", { rect: expected });
  });

  it("uses the shared guides preference and lets Alt bypass it for one drag", () => {
    paint.selected = "i";
    for (const [snap, altKey, x] of [[false, false, 69], [true, false, 70], [true, true, 69]] as const) {
      paint.snap = snap;
      render();
      pointer(active(), "pointerdown");
      pointer(node("svg"), "pointermove", { clientX: 78, altKey });
      expect(!!node(".sc-guide")).toBe(snap && !altKey);
      pointer(node("svg"), "pointerup", { clientX: 78, altKey });
      expect(paint.apply).toHaveBeenLastCalledWith("i", { rect: { ...rect, x } });
    }
  });

  it("drops stale drags after undo, even when the next frame has identical bounds", () => {
    render();
    pointer(active(), "pointerdown");
    pointer(node("svg"), "pointermove", { clientX: 12 });
    paint.items = [{ ...text, members: ["new"] }, image];
    render();
    expect(active().classList.contains("is-dragging")).toBe(false);
    pointer(node("svg"), "pointerup", { clientX: 30 });
    expect(paint.apply).not.toHaveBeenCalled();
  });

  it("does not move a read-only anchor or open tools while another change is pending", () => {
    paint.items = [{ ...text, canMove: false, canOpen: false }, image];
    render();
    key("ArrowRight");
    pointer(active(), "pointerdown");
    pointer(node("svg"), "pointerup", { clientX: 30 });
    open(active());
    paint.selected = "i";
    paint.pending = true;
    render();
    expect(node(".np-handle")).toBeNull();
    open(active());
    key("Enter");
    expect(paint.apply).not.toHaveBeenCalled();
    expect(paint.openSource).not.toHaveBeenCalled();
  });
});
