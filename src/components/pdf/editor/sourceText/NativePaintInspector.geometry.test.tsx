// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativePaintItem } from "@/lib/editor/nativePaint";
import type { PageLayout } from "../PageSurface";
import { NativePaintPanel, type NativePaintControls } from "./NativePaint";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let paint: NativePaintControls;
const rect = { x: 40, y: 150, w: 50, h: 70 };
const image: NativePaintItem = {
  locator: "photo", kind: "image", name: "Image 1", rect, stack: "a", rank: 0,
  changed: false, canMove: true, canResize: true, canOpen: true,
};
const text: NativePaintItem = { ...image, kind: "text", locator: "label", name: "Caption", canResize: false };

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  paint = {
    active: true, disabled: false, pending: false, selected: null, items: [], select: vi.fn(), setActive: vi.fn(),
    apply: vi.fn(), reorder: vi.fn(), restore: vi.fn(), openSource: vi.fn(), setLockRatio: vi.fn(),
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function render(item: NativePaintItem, rotate: PageLayout["geometry"]["rotate"] = 0) {
  const layout: PageLayout = { cssWidth: 350, cssHeight: 525,
    geometry: { pageIndex: 0, rotate, userUnit: 2, box: { x: 10, y: 20, w: 200, h: 300 } } };
  paint = { ...paint, items: [item], selected: item.locator };
  act(() => root.render(<NativePaintPanel paint={paint} layout={layout} />));
}
const field = (name: string) => host.querySelector<HTMLInputElement>('[aria-label="' + name + ' in points"]')!;
const lock = () => host.querySelector<HTMLInputElement>(".sc-ratio input")!;
const edit = (name: string, value: string, key?: string) => act(() => {
  const input = field(name);
  input.focus();
  input.value = value;
  if (key) input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  else input.blur();
});
const open = (label: string) => act(() => {
  const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>(".np-inspector button"));
  buttons.find((node) => node.textContent === label)!.click();
});
const applied = () => vi.mocked(paint.apply).mock.calls[0][1].rect!;

describe("original artwork geometry inspector", () => {
  it("moves a text frame from visible coordinates without resizing it or editing the ink", () => {
    render(text, 90);
    expect(field("X position").value).toBe("260");
    expect(field("Y position").value).toBe("60");
    expect(field("Width")).toBeNull();
    expect(lock()).toBeNull();
    edit("X position", "200", "Enter");
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("label", { rect: { ...rect, y: 120 } });
    open("Edit text");
    expect(paint.openSource).toHaveBeenCalledExactlyOnceWith("label");
  });

  it.each([
    [0, "Width", 40, 136],
    [90, "Height", 40, 150],
    [180, "Width", 30, 150],
    [270, "Height", 30, 136],
  ] as const)("preserves the visual top left and aspect ratio on a %i° page", (rotate, name, x, y) => {
    render(image, rotate);
    expect(lock().checked).toBe(true);
    edit(name, "120");
    expect(paint.apply).toHaveBeenCalledTimes(1);
    expect(applied()).toMatchObject({
      x: expect.closeTo(x, 9), y: expect.closeTo(y, 9), w: expect.closeTo(60, 9), h: expect.closeTo(84, 9),
    });
  });

  it("shares the ratio setting with the canvas and does not round untouched axes", () => {
    const photo = { ...image, rect: { ...rect, x: 40.1234567, h: 70.006789 } };
    render(photo);
    act(() => lock().click());
    expect(paint.setLockRatio).toHaveBeenCalledExactlyOnceWith(false);
    paint.lockRatio = false;
    render(photo);
    edit("Width", "120");
    expect(applied()).toEqual({ ...photo.rect, w: expect.closeTo(60, 9) });
    open("Edit image");
    expect(paint.openSource).toHaveBeenCalledExactlyOnceWith("photo");
  });

  it("keeps tilted photos proportional and rejects indirect overflow, undersizing and cancelled edits", () => {
    paint.lockRatio = false;
    render({ ...image, fixedRatio: true });
    expect(lock().disabled).toBe(true);
    expect(lock().checked).toBe(true);
    // Width fits, but 320 × 1.4 extends past the bottom of this page.
    edit("Width", "320");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("page");
    edit("Height", "2");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("at least");
    edit("Width", "110", "Escape");
    expect(field("Width").value).toBe("100");
    expect(paint.apply).not.toHaveBeenCalled();
  });

  it("does not expose a geometry or edit command when a source binding is unavailable", () => {
    render({ ...image, canMove: false, canResize: false, canOpen: false, geometryHint: "Ungroup first." });
    expect(host.querySelector(".sc-dimensions")).toBeNull();
    expect(host.textContent).toContain("Ungroup first.");
    expect(host.textContent).not.toContain("Edit image");
  });
});
