// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativePaintItem } from "@/lib/editor/nativePaint";
import type { PageLayout } from "../PageSurface";
import { NativePaintPanel, type NativePaintControls } from "./NativePaint";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const layout: PageLayout = { cssWidth: 400, cssHeight: 600,
  geometry: { pageIndex: 0, rotate: 0, userUnit: 1, box: { x: 0, y: 0, w: 400, h: 600 } } };
const items: NativePaintItem[] = (["rectangle", "image", "text", "path", "line"] as const)
  .map((kind, rank) => ({ kind, locator: kind, rank, stack: "stack", changed: false,
    rect: { x: 40, y: 50, w: 40, h: 30 } }));
const pair = ["image", "text"];
let paint: NativePaintControls;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  paint = { active: true, disabled: false, pending: false, items, selected: "image", selection: ["image"],
    select: vi.fn(), toggle: vi.fn(), setActive: vi.fn(), apply: vi.fn(), reorder: vi.fn(), restore: vi.fn(),
    group: vi.fn(), canGroup: false, canUngroup: false };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
function render(changes: Partial<NativePaintControls> = {}) {
  paint = { ...paint, ...changes };
  act(() => root.render(<NativePaintPanel paint={paint} layout={layout} />));
}
const row = (id: string) => host.querySelector<HTMLLIElement>('[data-paint-id="' + id + '"]')!;
const button = (id: string) => row(id).querySelector<HTMLButtonElement>(".sc-row")!;
const grip = (id: string) => row(id).querySelector<HTMLButtonElement>(".pdf-editor__layer-grip");
const action = (name: string) => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === name)!;
const pointer = (target: Element | Window, type: string) => act(() => {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientY: -1 }));
});

describe("PDF artwork selection controls", () => {
  it("distinguishes clicks from Shift-clicks and exposes all selected rows", () => {
    render();
    expect(host.textContent).toContain("Shift-click");
    expect(action("Group").disabled).toBe(true);
    expect(action("Ungroup").disabled).toBe(true);
    expect(host.querySelector(".np-inspector")).not.toBeNull();
    act(() => {
      button("image").click();
      button("text").dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true }));
    });
    expect(paint.select).toHaveBeenCalledExactlyOnceWith("image");
    expect(paint.toggle).toHaveBeenCalledExactlyOnceWith("text");
    render({ selection: pair, canGroup: true, canMoveSelection: true });
    expect(host.textContent).toContain("2 selected");
    expect(host.querySelectorAll('.sc-row[aria-pressed="true"]')).toHaveLength(2);
    for (const id of pair) expect(button(id).getAttribute("aria-pressed")).toBe("true");
    expect(button("rectangle").getAttribute("aria-pressed")).toBe("false");
    expect(host.querySelector(".np-inspector")).toBeNull();
    expect(host.querySelector(".pdf-editor__layer-grip:enabled")).toBeNull();
    expect(action("Ungroup").disabled).toBe(true);
    act(() => action("Group").click());
    expect(paint.group).toHaveBeenCalledExactlyOnceWith(false);
    act(() => action("Clear selection").click());
    expect(paint.select).toHaveBeenLastCalledWith(null);
  });

  it("marks group members and never offers to inspect or reorder one member", () => {
    render({ selection: pair, isGrouped: (id) => pair.includes(id), canUngroup: true });
    expect(host.querySelectorAll(".np-grouped")).toHaveLength(2);
    for (const id of pair) {
      expect(button(id).textContent).toContain("Grouped");
      expect(grip(id)).toBeNull();
    }
    expect(host.querySelector(".np-inspector")).toBeNull();
    expect(action("Group").disabled).toBe(true);
    act(() => action("Ungroup").click());
    expect(paint.group).toHaveBeenCalledExactlyOnceWith(true);
    render({ selected: "path", selection: ["path"], canUngroup: false });
    expect(grip("rectangle")).toBeNull();
    expect(action("Ungroup").disabled).toBe(true);
    act(() => grip("line")!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "End" })));
    expect(paint.reorder).toHaveBeenCalledExactlyOnceWith("line", "path", "below");
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Send to back"]')?.disabled).toBe(true);
    vi.spyOn(document, "elementFromPoint").mockReturnValue(row("text"));
    pointer(grip("line")!, "pointerdown");
    pointer(window, "pointerup");
    expect(paint.reorder).toHaveBeenCalledTimes(1);
  });

  it("explains an invalid selection and respects proof, blocker and disabled states", () => {
    render({ selection: pair, selectionHint: "This selection includes a fixed text block." });
    expect(host.textContent).toContain(paint.selectionHint);
    expect(action("Group").disabled).toBe(true);
    for (const state of [{ pending: true }, { blocker: "Finish editing." }, { disabled: true }]) {
      render({ pending: false, blocker: undefined, canGroup: true, canUngroup: true, ...state });
      expect(action("Group").disabled).toBe(true);
      expect(action("Ungroup").disabled).toBe(true);
      expect(action("Clear selection").disabled).toBe(true);
      expect(button("path").disabled).toBe(true);
    }
  });

  it("cancels an in-flight single-row reorder as soon as the selection expands", () => {
    render();
    vi.spyOn(document, "elementFromPoint").mockReturnValue(row("path"));
    pointer(grip("image")!, "pointerdown");
    pointer(window, "pointermove");
    expect(row("path").dataset.drop).toBe("above");
    render({ selection: pair });
    expect(row("path").dataset.drop).toBeUndefined();
    render({ selection: ["image"] });
    pointer(window, "pointerup");
    expect(paint.reorder).not.toHaveBeenCalled();
  });
});
