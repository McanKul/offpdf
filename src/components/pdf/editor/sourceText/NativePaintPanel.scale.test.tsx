// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativePaintItem } from "@/lib/editor/nativePaint";
import type { PageLayout } from "../PageSurface";
import { NativePaintPanel, type NativePaintControls } from "./NativePaint";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const layout: PageLayout = { cssWidth: 450, cssHeight: 300,
  geometry: { pageIndex: 0, rotate: 90, userUnit: 2, box: { x: 10, y: 20, w: 200, h: 300 } } };
const items: NativePaintItem[] = [
  { locator: "photo", kind: "image", stack: "a", rank: 0, changed: false, rect: { x: 40, y: 70, w: 45, h: 30 } },
  { locator: "line", kind: "line", stack: "a", rank: 1, changed: true, rect: { x: 120, y: 180, w: 35, h: 0 } },
  { locator: "other", kind: "path", stack: "a", rank: 2, changed: false, rect: { x: 180, y: 280, w: 30, h: 35 } },
];
let paint: NativePaintControls;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  paint = { active: true, disabled: false, pending: false, items, selected: "photo", selection: ["photo", "line"],
    select: vi.fn(), setActive: vi.fn(), apply: vi.fn(), reorder: vi.fn(), restore: vi.fn(),
    canScaleSelection: true, scaleSelection: vi.fn() };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
function render(changes: Partial<NativePaintControls> = {}) {
  paint = { ...paint, ...changes };
  act(() => root.render(<NativePaintPanel paint={paint} layout={layout} />));
}
const field = () => host.querySelector<HTMLInputElement>('[aria-label="Scale selection in percent"]')!;
const apply = () => host.querySelector<HTMLButtonElement>('[aria-label="Apply scale"]')!;
const edit = (value: string) => act(() => {
  field().focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), value);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (key: string, repeat = false) => act(() => {
  field().dispatchEvent(new KeyboardEvent("keydown", { key, repeat, bubbles: true }));
});

describe("artwork selection scale", () => {
  it("applies once around the selected PDF bounds, independent of rotation, zoom and user unit", () => {
    render();
    expect(field().value).toBe("100");
    expect(apply().disabled).toBe(true);
    edit("125.5");
    act(() => field().blur());
    expect(paint.scaleSelection).not.toHaveBeenCalled();
    act(() => apply().click());
    expect(field().value).toBe("100");
    expect(apply().disabled).toBe(true);
    act(() => apply().click());
    expect(paint.scaleSelection).toHaveBeenCalledExactlyOnceWith(1.255, { x: 97.5, y: 125 });
  });

  it("supports group keyboard entry and discards drafts on Escape or selection change", () => {
    render({ isGrouped: (id) => id !== "other" });
    edit("85");
    key("Escape");
    expect(field().value).toBe("100");
    edit("75");
    key("Enter", true);
    expect(paint.scaleSelection).not.toHaveBeenCalled();
    key("Enter");
    key("Enter");
    expect(paint.scaleSelection).toHaveBeenCalledExactlyOnceWith(.75, { x: 97.5, y: 125 });
    edit("90");
    render({ selection: ["photo", "line", "other"] });
    expect(field().value).toBe("100");
    render({ selection: ["photo"], isGrouped: undefined });
    expect(field()).toBeNull();
    render({ selection: ["photo", "missing"] });
    expect(field()).toBeNull();
  });

  it("rejects invalid percentages and new overflow, but can shrink partially clipped artwork", () => {
    render();
    for (const value of ["", "0", "-50", "160"]) {
      edit(value);
      expect(apply().disabled).toBe(true);
      expect(field().getAttribute("aria-invalid")).toBe("true");
      key("Enter");
    }
    expect(host.querySelector('[role="status"]')?.textContent).toContain("page");
    const clipped = { ...items[0], rect: { ...items[0].rect, y: 5 } };
    render({ items: [clipped, items[1]] });
    edit("101");
    key("Enter");
    expect(paint.scaleSelection).not.toHaveBeenCalled();
    edit("95");
    key("Enter");
    expect(paint.scaleSelection).toHaveBeenCalledExactlyOnceWith(.95, { x: 97.5, y: 92.5 });
  });

  it("explains unsupported selections and blocks both keyboard and button while unavailable", () => {
    render();
    edit("80");
    const scaleHint = "This selection contains text that cannot be resized.";
    for (const state of [{ canScaleSelection: false, scaleHint }, { pending: true },
      { disabled: true }, { blocker: "Finish editing." }]) {
      render({ canScaleSelection: true, scaleHint: undefined, pending: false, disabled: false, ...state });
      expect(field().disabled).toBe(true);
      expect(apply().disabled).toBe(true);
      if ("scaleHint" in state) expect(host.textContent).toContain(scaleHint);
      key("Enter");
      act(() => apply().click());
    }
    expect(paint.scaleSelection).not.toHaveBeenCalled();
  });
});
