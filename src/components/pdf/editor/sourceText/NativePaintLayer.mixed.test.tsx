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
const shape: NativePaintItem = { locator: "s", kind: "rectangle", stack: "a", rank: 0, changed: false,
  rect: { x: 130, y: 70, w: 60, h: 30 } };
const image: NativePaintItem = { ...shape, locator: "i", kind: "image", rank: 1,
  rect: { x: 30, y: 200, w: 40, h: 20 }, canOpen: true, canMove: true, canResize: true };
const text: NativePaintItem = { ...shape, locator: "t", kind: "text", rank: 2,
  rect: { x: 85, y: 130, w: 20, h: 10 }, canOpen: true, canMove: true };
let host: HTMLDivElement, root: Root, paint: NativePaintControls;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  paint = { active: true, disabled: false, pending: false, snap: false, selected: "i", selection: ["i", "s", "t"],
    items: [shape, image, text], select: vi.fn(), toggle: vi.fn(), setActive: vi.fn(), apply: vi.fn(), reorder: vi.fn(),
    restore: vi.fn(), openSource: vi.fn(), previewSource: vi.fn(), cancelPreview: vi.fn(), canMoveSelection: true,
    previewSelection: vi.fn(), moveSelection: vi.fn() };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const render = (page = layout) => act(() => root.render(<NativePaintLayer paint={paint} layout={page} />));
const node = (selector: string) => host.querySelector<SVGElement>(selector)!;
const frame = (index: number) => node('[data-paint-index="' + index + '"]');
const pointer = (element: Element, type: string, options: PointerEventInit = {}) => act(() => {
  element.dispatchEvent(new PointerEvent(type, { pointerId: 7, button: 0, bubbles: true, ...options }));
});
const key = (index: number, key: string, shiftKey = false) => act(() => {
  frame(index).dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true }));
});

describe("mixed original artwork gestures", () => {
  it("highlights all members and Shift-toggles without opening, resizing or dragging one member", () => {
    render();
    expect(host.querySelectorAll('.sc-box.is-active[aria-pressed="true"]')).toHaveLength(3);
    expect(node(".np-handle")).toBeNull();
    expect(node(".sc-envelope").getAttribute("width")).toBe("326");
    expect(node(".sc-envelope").getAttribute("height")).toBe("306");
    key(1, "Enter");
    act(() => { frame(2).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect(paint.openSource).not.toHaveBeenCalled();
    pointer(frame(0), "pointerdown", { shiftKey: true });
    pointer(node("svg"), "pointerup", { clientX: 20 });
    key(1, " ", true);
    expect(vi.mocked(paint.toggle!).mock.calls).toEqual([["s"], ["i"]]);
    expect(paint.apply).not.toHaveBeenCalled();
    expect(paint.moveSelection).not.toHaveBeenCalled();
  });

  it("previews and commits one page-clamped PDF delta when dragging a non-primary member", () => {
    render();
    pointer(frame(2), "pointerdown");
    pointer(node("svg"), "pointermove", { clientX: 100, clientY: 110 });
    expect(paint.select).not.toHaveBeenCalled();
    expect(paint.previewSelection).toHaveBeenCalledExactlyOnceWith({ x: 20, y: -50 });
    expect(paint.previewSource).not.toHaveBeenCalled();
    expect(paint.moveSelection).not.toHaveBeenCalled();
    expect(host.querySelectorAll(".is-dragging")).toHaveLength(3);
    expect(frame(1).getAttribute("transform")).toBe("translate(80 300)");
    expect(frame(0).getAttribute("transform")).toBe("translate(280 540)");
    expect(node(".sc-envelope").getAttribute("x")).toBe("77");
    pointer(node("svg"), "pointerup", { clientX: 100, clientY: 110 });
    expect(paint.moveSelection).toHaveBeenCalledExactlyOnceWith({ x: 20, y: -50 });
    expect(paint.apply).not.toHaveBeenCalled();
    expect(paint.cancelPreview).not.toHaveBeenCalled();
  });

  it("snaps the shared bounds only to stationary objects, with Alt bypass", () => {
    paint.snap = true;
    paint.selection = ["s", "i"];
    paint.items = [{ ...shape, rect: { ...shape.rect, x: 90, w: 40 } }, image,
      { ...text, rect: { ...text.rect, x: 140 } }];
    render();
    // Moving four pixels must not snap back to a selected member. The
    // stationary text's leading edge is 20px beyond the selection.
    for (const [clientX, altKey, x] of [[4, false, 2], [18, false, 10], [18, true, 9]] as const) {
      pointer(frame(1), "pointerdown");
      pointer(node("svg"), "pointermove", { clientX, altKey });
      expect(!!node('.sc-guide[x1="260"]')).toBe(x === 10);
      pointer(node("svg"), "pointerup", { clientX, altKey });
      expect(paint.moveSelection).toHaveBeenLastCalledWith({ x, y: expect.closeTo(0) });
    }
  });

  it.each(["drag", "nudge"])("picks a stored group on the first %s and uses the new selection on a rotated page", (gesture) => {
    const page = { ...layout, cssWidth: 600, cssHeight: 400, geometry: { ...layout.geometry, rotate: 90 as const } };
    paint.selection = ["t"];
    paint.selected = "t";
    paint.canMoveSelection = false;
    paint.selectionFor = (id) => id === "t" ? [id] : ["s", "i"];
    paint.isGrouped = (id) => id !== "t";
    render(page);
    if (gesture === "drag") pointer(frame(0), "pointerdown");
    else key(0, "ArrowUp", true);
    expect(paint.select).toHaveBeenCalledExactlyOnceWith("s");
    expect(paint.moveSelection).not.toHaveBeenCalled();
    paint = { ...paint, selected: "s", selection: ["s", "i"], canMoveSelection: true, moveSelection: vi.fn() };
    render(page);
    expect(node(".np-handle")).toBeNull();
    expect(node(".sc-envelope").hasAttribute("stroke-dasharray")).toBe(false);
    if (gesture === "drag") {
      pointer(node("svg"), "pointerup", { clientX: 22, clientY: 14 });
      expect(paint.moveSelection).toHaveBeenCalledExactlyOnceWith({ x: 7, y: 11 });
    } else {
      expect(paint.moveSelection).toHaveBeenCalledExactlyOnceWith({ x: -5, y: 0 });
    }
    expect(paint.apply).not.toHaveBeenCalled();
  });

  it.each(["Escape", "pending", "history", "permission", "pointercancel"])("cancels the entire preview on %s", (cause) => {
    render();
    pointer(frame(0), "pointerdown");
    pointer(node("svg"), "pointermove", { clientX: 14 });
    if (cause === "Escape") key(1, "Escape");
    else if (cause === "pointercancel") pointer(node("svg"), "pointercancel");
    else {
      if (cause === "history") paint.items = [shape, image, { ...text, members: ["new"] }];
      if (cause === "pending") paint.pending = true;
      if (cause === "permission") paint.canMoveSelection = false;
      render();
    }
    expect(node(".is-dragging")).toBeNull();
    expect(paint.cancelPreview).toHaveBeenCalledTimes(1);
    pointer(node("svg"), "pointerup", { clientX: 14 });
    expect(paint.moveSelection).not.toHaveBeenCalled();
    expect(paint.apply).not.toHaveBeenCalled();
  });

  it("nudges a newly focused solo item only after leaving the previous selection", () => {
    paint.selection = ["s", "i"];
    render();
    key(2, "ArrowRight");
    expect(paint.select).toHaveBeenCalledExactlyOnceWith("t");
    expect(paint.moveSelection).not.toHaveBeenCalled();
    expect(paint.apply).not.toHaveBeenCalled();
    paint = { ...paint, selected: "t", selection: ["t"], canMoveSelection: false, apply: vi.fn() };
    render();
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("t", { rect: { ...text.rect, x: 85.5 } });
  });

  it("cycles past overlapping members of an already selected group", () => {
    paint.items = [{ ...shape, rect: image.rect }, image, { ...text, rect: image.rect }];
    paint.selection = ["t", "i"];
    paint.selected = "t";
    paint.isGrouped = (id) => id !== "s";
    render();
    pointer(frame(2), "pointerdown", { clientX: 50, clientY: 210, ctrlKey: true });
    expect(paint.select).toHaveBeenCalledExactlyOnceWith("s");
    expect(paint.moveSelection).not.toHaveBeenCalled();
  });

  it("does not move a partial or immovable selection", () => {
    paint.items = [shape, image, { ...text, canMove: false }];
    render();
    key(1, "ArrowUp");
    pointer(frame(0), "pointerdown");
    pointer(node("svg"), "pointerup", { clientX: 12 });
    paint.items = [shape, image];
    render();
    key(1, "ArrowUp");
    expect(paint.moveSelection).not.toHaveBeenCalled();
    expect(paint.apply).not.toHaveBeenCalled();
  });
});
