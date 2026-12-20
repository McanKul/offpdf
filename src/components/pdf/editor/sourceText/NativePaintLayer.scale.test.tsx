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
// The union is (50,110)–(150,190) in PDF space, (80,260)–(280,420) in the unrotated viewport.
const shape: NativePaintItem = { locator: "s", kind: "rectangle", stack: "a", rank: 0, changed: false,
  rect: { x: 110, y: 110, w: 40, h: 20 } };
const image: NativePaintItem = { ...shape, locator: "i", kind: "image", rank: 1, canMove: true, canResize: true,
  rect: { x: 50, y: 170, w: 40, h: 20 } };
const text: NativePaintItem = { ...shape, locator: "t", kind: "text", rank: 2, canMove: true,
  rect: { x: 90, y: 140, w: 20, h: 10 } };
let host: HTMLDivElement, root: Root, paint: NativePaintControls;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  paint = { active: true, disabled: false, pending: false, snap: false, selected: "i", selection: ["i", "s", "t"],
    items: [shape, image, text], select: vi.fn(), toggle: vi.fn(), setActive: vi.fn(), apply: vi.fn(),
    reorder: vi.fn(), restore: vi.fn(), canMoveSelection: true, moveSelection: vi.fn(), previewSelection: vi.fn(),
    canScaleSelection: true, scaleSelection: vi.fn(), previewScaleSelection: vi.fn(), cancelPreview: vi.fn() };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
const render = (page = layout) => act(() => root.render(<NativePaintLayer paint={paint} layout={page} />));
const node = (selector: string) => host.querySelector<SVGElement>(selector)!;
const pointer = (type: string, options: PointerEventInit = {}, selector = "svg") => act(() => {
  node(selector).dispatchEvent(new PointerEvent(type, { pointerId: 7, button: 0, bubbles: true, ...options }));
});
const down = (corner: string, options?: PointerEventInit) => pointer("pointerdown", options, '[data-handle="' + corner + '"]');

describe("proportional PDF artwork selection handles", () => {
  it.each([
    [0, "nw", 50, 40, 150, 110], [0, "ne", -50, 40, 50, 110],
    [0, "se", -50, -40, 50, 190], [0, "sw", 50, -40, 150, 190],
    [90, "nw", 40, 50, 150, 190], [180, "nw", 50, 40, 50, 190], [270, "nw", 40, 50, 50, 110],
  ] as const)("fixes the opposite PDF corner at %i° from %s, including client zoom and page offsets",
    (rotate, corner, dx, dy, x, y) => {
      const page = { ...layout, cssWidth: rotate % 180 ? 600 : 400, cssHeight: rotate % 180 ? 400 : 600,
        geometry: { ...layout.geometry, rotate } };
      render(page);
      expect(host.querySelectorAll(".np-handle")).toHaveLength(4);
      expect(node(".sc-box .np-handle")).toBeNull();
      vi.spyOn(node("svg"), "getBoundingClientRect").mockReturnValue(
        new DOMRect(70, 100, page.cssWidth / 2, page.cssHeight / 2));
      down(corner, { clientX: 200, clientY: 300 });
      const end = { clientX: 200 + dx, clientY: 300 + dy };
      pointer("pointermove", end);
      expect(paint.previewScaleSelection).toHaveBeenCalledExactlyOnceWith(0.5, { x, y });
      expect(paint.scaleSelection).not.toHaveBeenCalled();
      pointer("pointerup", end);
      expect(paint.scaleSelection).toHaveBeenCalledExactlyOnceWith(0.5, { x, y });
      expect(paint.previewSelection).not.toHaveBeenCalled();
      expect(paint.moveSelection).not.toHaveBeenCalled();
      expect(paint.apply).not.toHaveBeenCalled();
      expect(paint.cancelPreview).not.toHaveBeenCalled();
    });

  it.each([true, false])("scales grouped frames and gaps together on a horizontal pull (Shift=%s)", (shiftKey) => {
    paint.isGrouped = () => true;
    paint.lockRatio = false;
    render();
    down("nw", { shiftKey });
    pointer("pointermove", { clientX: 82, shiftKey });
    expect(node(".sc-envelope").getAttribute("width")).toBe("156");
    expect(node(".sc-envelope").getAttribute("height")).toBe("126");
    expect(node('[data-paint-index="1"]').getAttribute("transform")).toBe("translate(130 300)");
    expect(node('[data-paint-index="1"] .sc-outline').getAttribute("width")).toBe("60");
    expect(node('[data-paint-index="0"]').getAttribute("transform")).toBe("translate(220 390)");
    expect(node('[data-paint-index="2"] .sc-outline').getAttribute("height")).toBe("15");
    pointer("pointerup", { clientX: 82, shiftKey });
    expect(paint.scaleSelection).toHaveBeenCalledExactlyOnceWith(0.75, { x: 150, y: 110 });
    expect(paint.toggle).not.toHaveBeenCalled();
  });

  it("clamps growth at the first page edge and never mirrors across the pivot", () => {
    render();
    down("se");
    pointer("pointerup", { clientX: 900, clientY: 900 });
    expect(paint.scaleSelection).toHaveBeenLastCalledWith(1.6, { x: 50, y: 190 });
    down("se");
    pointer("pointerup", { clientX: -900, clientY: -900 });
    expect(paint.scaleSelection).toHaveBeenLastCalledWith(expect.closeTo(1 / 80), { x: 50, y: 190 });
  });

  it("keeps focus on the primary member when the handles disappear for verification", () => {
    render();
    const primary = node('[data-paint-index="1"]');
    down("se");
    pointer("pointerup", { clientX: 40 });
    paint.pending = true;
    render();
    expect(node(".np-handle")).toBeNull();
    expect(document.activeElement).toBe(primary);
  });

  it("scales collinear strokes from their shared endpoint without inventing a height", () => {
    paint.items = [shape, image].map((item) => ({ ...item, kind: "line", rect: { ...item.rect, y: 170, h: 0 } }));
    paint.selection = ["s", "i"];
    render();
    down("sw");
    pointer("pointermove", { clientX: 100, clientY: 100 });
    expect(node(".sc-envelope").getAttribute("height")).toBe("6");
    pointer("pointerup", { clientX: 100, clientY: 100 });
    expect(paint.scaleSelection).toHaveBeenCalledExactlyOnceWith(0.5, { x: 150, y: 170 });
  });

  it("snaps the moving corner to stationary artwork without stretching, unless Alt bypasses guides", () => {
    paint.snap = true;
    paint.items = [...paint.items, { ...shape, locator: "other", rank: 3, rect: { x: 175, y: 40, w: 10, h: 10 } }];
    render();
    for (const altKey of [false, true]) {
      down("se");
      pointer("pointermove", { clientX: 79, altKey });
      expect(!!node('.sc-guide[x1="330"]')).toBe(!altKey);
      pointer("pointerup", { clientX: 79, altKey });
      expect(paint.scaleSelection).toHaveBeenLastCalledWith(expect.closeTo(altKey ? 1 + 79 / 328 : 1.25), { x: 50, y: 190 });
    }
  });

  it.each(["Escape", "pointercancel", "lostpointercapture", "history", "permission", "return to start"])(
    "clears the proof and never commits a cancelled scale: %s", (cause) => {
      render();
      down("se");
      pointer("pointermove", { clientX: 40 });
      expect(node(".is-dragging")).not.toBeNull();
      if (cause === "Escape") act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
      else if (cause === "history" || cause === "permission") {
        if (cause === "history") paint.items = [shape, image, { ...text, members: ["new"] }];
        else paint.canScaleSelection = false;
        render();
      } else pointer(cause === "return to start" ? "pointerup" : cause);
      expect(node(".is-dragging")).toBeNull();
      expect(paint.cancelPreview).toHaveBeenCalledTimes(1);
      pointer("pointerup", { clientX: 40 });
      expect(paint.scaleSelection).not.toHaveBeenCalled();
      expect(paint.select).not.toHaveBeenCalled();
    });

  it("hides the handles for incomplete, locked or unavailable selections", () => {
    for (const patch of [{ selection: ["s", "i", "missing"] }, { items: [shape, image, { ...text, locked: true }] },
      { canScaleSelection: false }, { scaleSelection: undefined }, { pending: true }]) {
      act(() => root.render(<NativePaintLayer paint={{ ...paint, ...patch }} layout={layout} />));
      expect(node(".np-handle")).toBeNull();
    }
  });
});
