// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativePaintItem } from "@/lib/editor/nativePaint";
import type { PageLayout } from "../PageSurface";
import { NativePaintLayer, NativePaintPanel, type NativePaintControls } from "./NativePaint";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const layout: PageLayout = { cssWidth: 400, cssHeight: 600,
  geometry: { pageIndex: 0, rotate: 0, userUnit: 2, box: { x: 10, y: 20, w: 200, h: 300 } } };
const rect = { x: 40, y: 150, w: 50, h: 70 };

function item(locator: string, rank: number, patch: Partial<NativePaintItem> = {}): NativePaintItem {
  return { locator, kind: "rectangle", rect, fill: "#275ee8", stroke: "#111827",
    stack: "stack", rank, changed: false, ...patch };
}
const items = [item("a", 0), item("b", 1, { kind: "text" }), item("c", 2, { kind: "image" })];
const controls = (): NativePaintControls => ({
  active: true, disabled: false, pending: false, selected: "a", items, select: vi.fn(), setActive: vi.fn(),
  apply: vi.fn(), reorder: vi.fn(), restore: vi.fn(),
});
let paint: NativePaintControls;
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  paint = controls();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
const render = (page = layout, inert = false) => act(() => root.render(<>
  <NativePaintPanel paint={paint} layout={page} />
  <NativePaintLayer paint={paint} layout={page} inert={inert} />
</>));
const get = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const translation = (frame: Element) => frame.getAttribute("transform")!.slice("translate(".length, -1).split(" ").map(Number);
const row = (id: string) => get('[data-paint-id="' + id + '"]');
const grip = (id: string) => row(id).querySelector<HTMLButtonElement>(".pdf-editor__layer-grip")!;
const key = (element: Element | Window, key: string) => act(() => {
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
});
const pointer = (node: Element | Window, type: string, x = 0, y = 0, pointerId = 1) => act(() => {
  node.dispatchEvent(new PointerEvent(type, { pointerId, clientX: x, clientY: y, button: 0, bubbles: true, altKey: true }));
});

describe("native PDF artwork", () => {
  it.each(["paint", "decline", "selection"])("holds the dropped rule until the page catches up: %s", (result) => {
    const before = new Uint8Array([1]), after = new Uint8Array([2]);
    const line = { ...rect, h: .5 };
    const frame = () => get('[data-native-paint-id="a"]');
    const items = [item("a", 0, { kind: "line", rect: line }), item("b", 1)];
    paint = { ...paint, items, apply: vi.fn(() => {
      paint = { ...paint, pending: true };
      root.render(<NativePaintLayer paint={paint} layout={{ ...layout, painted: before, target: null }} />);
    }) };
    const draw = (target: Uint8Array | null, painted = before) => act(() => root.render(
      <NativePaintLayer paint={paint} layout={{ ...layout, target, painted }} />));
    draw(before);
    const y = translation(frame())[1];
    pointer(frame(), "pointerdown", 100, 340);
    pointer(get(".np-overlay"), "pointermove", 100, 375);
    pointer(get(".np-overlay"), "pointerup", 100, 380);
    pointer(get(".np-overlay"), "lostpointercapture");
    expect(translation(frame())[1]).toBeCloseTo(y + 40);
    expect(get(".np-rule-preview")).toBeTruthy();
    expect(frame().classList.contains("is-dragging")).toBe(false);
    if (result === "selection") {
      paint = { ...paint, selected: "b" };
      draw(null);
      expect(translation(frame())[1]).toBe(y);
    } else if (result === "decline") {
      paint = { ...paint, pending: false, error: "Not permitted" };
      draw(before);
      expect(translation(frame())[1]).toBe(y);
    } else {
      paint = { ...paint, pending: false, items: [{ ...items[0], rect: { ...line, y: line.y - 20 } }, items[1]] };
      draw(after);
      expect(translation(frame())[1]).toBeCloseTo(y + 40);
      expect(get(".np-rule-preview")).toBeTruthy();
      draw(after, after);
      expect(translation(frame())[1]).toBeCloseTo(y + 40);
    }
    expect(get(".np-rule-preview")).toBeNull();
  });

  it("hits narrow rules directly without covering text behind diagonal strokes or locked shapes", () => {
    paint.active = false;
    paint.selected = null;
    const thin = { ...rect, h: 0.3 };
    paint.items = [
      item("diagonal", 0, { kind: "line" }), item("rule", 1, { kind: "line", rect: thin }),
      item("locked", 2, { kind: "line", rect: thin, locked: true }), item("shade", 3),
    ];
    const renderDirect = () => act(() => root.render(<NativePaintLayer paint={paint} layout={layout} directLines />));
    renderDirect();
    expect(host.querySelectorAll(".np-direct-lines .sc-box")).toHaveLength(1);
    const rule = get(".np-direct-lines .sc-box");
    expect(rule.querySelector('rect[fill="transparent"]')?.getAttribute("height")).toBe("14");
    pointer(rule, "pointerdown", 100, 340);
    expect(paint.setActive).toHaveBeenCalledWith(true);
    expect(paint.select).toHaveBeenCalledWith("rule");
    paint.blocker = "Finish editing";
    renderDirect();
    expect(get(".np-direct-lines")).toBeNull();
  });

  it("activates a rule on the first short drag and keeps right-click out of the surrounding marquee", () => {
    const outer = vi.fn(), inactiveApply = vi.fn(), context = vi.fn();
    const thin = { ...rect, h: 0.5 };
    paint.items = [item("rule", 0, { kind: "line", rect: thin }),
      item("next", 1, { kind: "line", rect: { ...thin, x: 95 } })];
    function Page() {
      const [active, setActive] = useState(false);
      const [selected, select] = useState<string | null>(null);
      return <svg className="pdf-editor__overlay" onPointerDown={outer} onContextMenu={context}>
        <NativePaintLayer layout={layout} directLines paint={{ ...paint, active, setActive, selected, select,
          apply: active ? paint.apply : inactiveApply }} />
      </svg>;
    }
    act(() => root.render(<Page />));
    const svg = get(".np-overlay");
    const rule = () => get('[data-native-paint-id="rule"]');
    // Browsers give an inner SVG the bounds of its artwork, not its viewport.
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(new DOMRect(60, 330, 210, 14));
    vi.spyOn(get(".pdf-editor__overlay"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 600));
    const dispatch = (node: Element, type: string, x: number, y: number, button = 0) => act(() => {
      node.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button, bubbles: true, pointerId: 5 }));
    });
    dispatch(rule(), "pointerdown", 90, 340);
    expect(get(".np-direct-lines")).toBeNull();
    expect(get(".np-overlay")).toBe(svg);
    expect(rule().getAttribute("aria-pressed")).toBe("true");
    dispatch(svg, "pointermove", 90, 342);
    expect(translation(rule())).toEqual([60, expect.closeTo(341, 8)]);
    expect(rule().querySelector(".np-rule-preview")).not.toBeNull();
    expect(paint.apply).not.toHaveBeenCalled();
    dispatch(svg, "pointerup", 90, 342);
    expect(inactiveApply).not.toHaveBeenCalled();
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("rule", { rect: { ...thin, y: 149 } });
    dispatch(svg, "pointerdown", 60, 120, 2);
    dispatch(get('[data-native-paint-id="next"]'), "pointerdown", 230, 341, 2);
    act(() => { rule().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 })); });
    expect(context).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
    expect(rule().getAttribute("aria-pressed")).toBe("true");
    dispatch(get(".np-backdrop"), "pointerdown", 100, 100);
    expect(get(".np-direct-lines")).toBe(svg);
    expect(get(".np-backdrop")).toBeNull();
  });

  it("snaps a rule near a new guide, but preserves a free drag with Alt", () => {
    const line = { ...rect, h: 0 };
    paint.items = [item("a", 0, { kind: "line", rect: line }),
      item("b", 1, { kind: "line", rect: { ...line, y: 140 } })];
    render();
    for (const [altKey, y] of [[false, 140], [true, 141]] as const) {
      pointer(get(".np-overlay .is-active"), "pointerdown");
      for (const type of ["pointermove", "pointerup"]) {
        act(() => { get(".np-overlay").dispatchEvent(new PointerEvent(type, {
          pointerId: 1, clientY: 18, button: 0, bubbles: true, altKey,
        })); });
        if (type === "pointermove") expect(!!get('.sc-guide[y1="360"]')).toBe(!altKey);
      }
      expect(paint.apply).toHaveBeenLastCalledWith("a", { rect: { ...line, y } });
    }
  });

  it("nudges a directly focused rule only after its active callback is ready", () => {
    paint.active = false;
    paint.selected = null;
    paint.items = [item("rule", 0, { kind: "line", rect: { ...rect, h: 0 } })];
    const direct = () => act(() => root.render(<NativePaintLayer paint={paint} layout={layout} directLines />));
    direct();
    key(get('[data-native-paint-id="rule"]'), "ArrowUp");
    expect(paint.apply).not.toHaveBeenCalled();
    paint = { ...paint, selected: "rule", active: true, apply: vi.fn() };
    direct();
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("rule", { rect: { ...rect, h: 0, y: 150.5 } });
  });

  it.each(["bound", "refused", "stale"])("checks a grouped text anchor on the first direct drag: %s", (state) => {
    const rule = item("rule", 0, { kind: "line", rect: { ...rect, h: 0.5 } });
    const anchor = item("text", 1, { kind: "text", members: ["run"] });
    const group = ["rule", "text"];
    paint = { ...paint, active: false, selected: null, selection: [], items: [rule, anchor],
      selectionFor: () => group, isGrouped: () => true, moveSelection: vi.fn(), canMoveSelection: false };
    const direct = () => act(() => root.render(<NativePaintLayer paint={paint} layout={layout} directLines />));
    direct();
    pointer(get('[data-native-paint-id="rule"]'), "pointerdown");
    const permitted = state !== "refused";
    paint = { ...paint, active: true, selected: "rule", selection: group, canMoveSelection: permitted,
      items: [rule, { ...anchor, canMove: permitted, members: state === "stale" ? ["new"] : anchor.members }] };
    direct();
    pointer(get(".np-overlay"), "pointerup", 10, 4);
    if (state === "bound") expect(paint.moveSelection).toHaveBeenCalledExactlyOnceWith({ x: 5, y: -2 });
    else expect(paint.moveSelection).not.toHaveBeenCalled();
    expect(paint.apply).not.toHaveBeenCalled();
  });

  it("slides a full-width rule along its free axis even if a diagonal drag would cross a clip", () => {
    const line = { ...rect, h: 0.5 };
    paint.items = [item("a", 0, { kind: "line", rect: line, moveBounds: { ...line, y: 146, h: 10 } })];
    render();
    const svg = get(".np-overlay");
    pointer(get(".np-overlay .is-active"), "pointerdown");
    pointer(svg, "pointermove", 23, 30);
    expect(translation(get(".np-overlay .is-active"))).toEqual([60, expect.closeTo(347, 8)]);
    pointer(svg, "pointerup", 23, 30);
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("a", { rect: { ...line, y: 146 } });
    key(get(".np-overlay .is-active"), "ArrowLeft");
    expect(paint.apply).toHaveBeenCalledTimes(1);
  });

  it("keeps an entire rotated selection within the intersection of its members' allowed translations", () => {
    paint = { ...paint, selection: ["a", "b"], canMoveSelection: true, moveSelection: vi.fn(),
      previewSelection: vi.fn(), items: [
        item("a", 0, { kind: "line", rect: { ...rect, h: 0.5 }, moveBounds: { ...rect, y: 140, h: 30 } }),
        item("b", 1, { kind: "line", rect: { x: 100, y: 151, w: 40, h: 0.5 },
          moveBounds: { x: 96, y: 148, w: 70, h: 5.5 } }),
      ] };
    render({ ...layout, cssWidth: 600, cssHeight: 400, geometry: { ...layout.geometry, rotate: 90 } });
    pointer(get('[data-native-paint-id="a"]'), "pointerdown");
    pointer(get(".np-overlay"), "pointermove", 24, 32);
    expect(paint.previewSelection).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 2 });
    pointer(get(".np-overlay"), "pointerup", 24, 32);
    expect(paint.moveSelection).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 2 });
    key(get('[data-native-paint-id="b"]'), "ArrowDown");
    expect(paint.moveSelection).toHaveBeenCalledTimes(1);
    key(get('[data-native-paint-id="b"]'), "ArrowRight");
    expect(paint.moveSelection).toHaveBeenLastCalledWith({ x: 0, y: 0.5 });
  });

  it("keeps endpoint grips away from the center and resizes a filled rule without changing thickness", () => {
    const thin = { ...rect, w: 4, h: 0.5 };
    paint.items = [item("a", 0, { kind: "line", rect: thin, moveBounds: { x: 38, y: 130, w: 9, h: 60 } })];
    render();
    const start = get('[data-handle="nw"]'), end = get('[data-handle="se"]');
    expect(translation(start)).toEqual([-12, expect.closeTo(0.5, 8)]);
    expect(translation(end)).toEqual([20, expect.closeTo(0.5, 8)]);
    pointer(end.querySelector("rect")!, "pointerdown");
    pointer(get(".np-overlay"), "pointerup", 18, -30);
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("a", { rect: { ...thin, w: 7 } });
  });

  it("offers an opt-in and explains blocked pages without enabling an edit", () => {
    paint.active = false;
    paint.blocker = "Finish this text edit.";
    render();
    expect(get(".np-toggle").hasAttribute("disabled")).toBe(true);
    expect(host.textContent).toContain(paint.blocker);
    expect(get(".np-overlay")).toBeNull();
    expect(get(".np-inspector")).toBeNull();
  });

  it("shows the front first and only allows keyboard placement within the same stack", () => {
    paint.items = [...items, item("d", 0, { stack: "other" })];
    render();
    expect(Array.from(host.querySelectorAll("li"), (n) => n.dataset.paintId)).toEqual(["d", "c", "b", "a"]);
    expect(grip("d")).toBeNull();
    key(grip("a"), "Home");
    key(grip("b"), "ArrowDown");
    key(grip("c"), "ArrowUp");
    expect(paint.reorder).toHaveBeenCalledTimes(2);
    expect(paint.reorder).toHaveBeenNthCalledWith(1, "a", "c", "above");
    expect(paint.reorder).toHaveBeenNthCalledWith(2, "b", "a", "below");
  });

  it("will not reorder across a locked item or target its canvas frame", () => {
    paint.items = [items[0], { ...items[1], locked: true }, items[2]];
    render();
    expect(grip("a")).toBeNull();
    expect(grip("c")).toBeNull();
    expect(host.querySelectorAll(".np-overlay .sc-box")).toHaveLength(2);
    expect(row("b").querySelector("button")?.disabled).toBe(true);
  });

  it("cycles overlapping artwork without moving anything and preserves labels after reordering", () => {
    paint.items = [item("c", 0, { ordinal: 3 }), item("a", 1, { ordinal: 1 }), item("b", 2, { ordinal: 2 })];
    render();
    expect(row("a").textContent).toContain("Rectangle 1");
    const frame = get(".np-overlay .is-active");
    expect(frame.getAttribute("aria-label")).toBe("Rectangle 1");
    act(() => { frame.dispatchEvent(new PointerEvent("pointerdown", {
      pointerId: 1, button: 0, clientX: 80, clientY: 230, bubbles: true, metaKey: true,
    })); });
    expect(paint.select).toHaveBeenCalledExactlyOnceWith("c");
    pointer(get(".np-overlay"), "pointerup", 110, 250);
    expect(paint.apply).not.toHaveBeenCalled();
    expect(paint.reorder).not.toHaveBeenCalled();
  });

  it("commits a pointer reorder once and ignores a stale pointer, Escape, and unrelated sections", () => {
    paint.items = [...items, item("d", 0, { stack: "other" })];
    render();
    const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(row("b"));
    pointer(grip("a"), "pointerdown");
    pointer(window, "pointermove", 0, -1);
    expect(row("b").dataset.drop).toBe("above");
    pointer(window, "pointerup", 0, 0, 2);
    key(window, "Escape");
    pointer(window, "pointerup");
    expect(paint.reorder).not.toHaveBeenCalled();
    pointer(grip("a"), "pointerdown");
    hit.mockReturnValue(row("d"));
    pointer(window, "pointerup");
    expect(paint.reorder).not.toHaveBeenCalled();
    pointer(grip("a"), "pointerdown");
    hit.mockReturnValue(row("c"));
    pointer(window, "pointerup", 0, -1);
    expect(paint.reorder).toHaveBeenCalledExactlyOnceWith("a", "c", "above");
  });

  it("keeps source text/images order-only instead of inventing new content", () => {
    paint.selected = "b";
    render();
    expect(get(".np-inspector .sc-dimensions")).toBeNull();
    expect(get(".np-inspector .np-ink")).toBeNull();
    key(get(".np-overlay .is-active"), "ArrowRight");
    pointer(get(".np-overlay .is-active"), "pointerdown");
    pointer(get(".np-overlay"), "pointerup", 30, 40);
    expect(paint.apply).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Text blocks keep their reading order");
    expect(grip("c").disabled).toBe(false);
    expect(get('[aria-label="Bring to front"]').hasAttribute("disabled")).toBe(false);
    expect(get('[aria-label="Bring forward"]').hasAttribute("disabled")).toBe(false);
    key(grip("b"), "Home");
    key(grip("c"), "ArrowDown");
    act(() => get('[aria-label="Send to back"]').click());
    expect(vi.mocked(paint.reorder).mock.calls).toEqual([
      ["b", "c", "above"], ["c", "b", "below"], ["b", "a", "below"],
    ]);
  });

  it("allows a moved image to pass text and other images by drag, keyboard or inspector", () => {
    paint.items = [item("photo", 0, { kind: "image", rect: { ...rect, x: 88 }, name: "Image 2" }),
      items[1], items[2], item("caption", 3, { kind: "text" })];
    paint.selected = "photo";
    render();
    expect(get(".np-inspector .sc-dimensions")).toBeNull();
    expect(get(".np-inspector .np-ink")).toBeNull();
    expect(grip("photo").getAttribute("aria-label")).toBe("Reorder Image 2");
    expect(host.textContent).toContain("Reordering keeps the image in place");
    vi.spyOn(document, "elementFromPoint").mockReturnValue(row("c"));
    pointer(grip("photo"), "pointerdown");
    pointer(window, "pointermove", 0, -1);
    expect(row("c").dataset.drop).toBe("above");
    pointer(window, "pointerup", 0, -1);
    key(grip("photo"), "Home");
    act(() => get('[aria-label="Bring forward"]').click());
    expect(vi.mocked(paint.reorder).mock.calls).toEqual([
      ["photo", "c", "above"], ["photo", "caption", "above"], ["photo", "b", "above"],
    ]);
    expect(paint.apply).not.toHaveBeenCalled();
  });

  it("cancels a layer drag when the underlying order changes, even if the target still exists", () => {
    render();
    vi.spyOn(document, "elementFromPoint").mockReturnValue(row("c"));
    pointer(grip("a"), "pointerdown");
    pointer(window, "pointermove", 0, -1);
    expect(row("c").dataset.drop).toBe("above");
    paint.items = [{ ...items[1], rank: 0 }, { ...items[0], rank: 1 }, items[2]];
    render();
    expect(row("c").dataset.drop).toBeUndefined();
    pointer(window, "pointerup", 0, -1);
    expect(paint.reorder).not.toHaveBeenCalled();
  });

  it("clamps Home, End and inspector placement to the nearest text block on each side", () => {
    paint.items = [item("bottom", 0, { kind: "text" }), item("lo", 1, { kind: "image" }), item("b", 2, { kind: "text" }),
      item("hi", 3), item("top", 4, { kind: "text" })];
    paint.selected = "b";
    render();
    expect(host.textContent).toContain("Text blocks keep their reading order");
    key(grip("b"), "Home");
    key(grip("b"), "End");
    act(() => get('[aria-label="Bring to front"]').click());
    act(() => get('[aria-label="Send to back"]').click());
    expect(vi.mocked(paint.reorder).mock.calls).toEqual([
      ["b", "hi", "above"], ["b", "lo", "below"], ["b", "hi", "above"], ["b", "lo", "below"],
    ]);
  });

  it("accepts the inner edge of another text block but never offers to drag past it", () => {
    paint.items = [item("b", 0, { kind: "text" }), item("a", 1, { kind: "image" }),
      item("c", 2, { kind: "text" }), item("d", 3)];
    render();
    const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(row("c"));
    pointer(grip("b"), "pointerdown");
    pointer(window, "pointermove");
    expect(row("c").dataset.drop).toBe("below");
    pointer(window, "pointermove", 0, -1);
    expect(row("c").dataset.drop).toBeUndefined();
    pointer(window, "pointerup", 0, -1);
    pointer(grip("b"), "pointerdown");
    hit.mockReturnValue(row("d"));
    pointer(window, "pointerup");
    expect(paint.reorder).not.toHaveBeenCalled();
    pointer(grip("b"), "pointerdown");
    hit.mockReturnValue(row("c"));
    pointer(window, "pointerup");
    expect(paint.reorder).toHaveBeenCalledExactlyOnceWith("b", "c", "below");
  });

  it("explains why displaced text cannot be restored and still lets the user restore the image order", () => {
    paint.items = [item("b", 0, { originalRank: 1, changed: true, kind: "text" }),
      item("c", 1, { originalRank: 2, changed: true, kind: "text" }),
      item("a", 2, { originalRank: 0, changed: true, kind: "image" })];
    paint.selected = "b";
    render();
    expect(get(".sc-reset-type").hasAttribute("disabled")).toBe(true);
    expect(grip("b").disabled).toBe(true);
    expect(host.textContent).toContain("Restore the order of moved images or shapes first");
    paint.selected = "a";
    render();
    expect(get(".sc-reset-type").textContent).toBe("Restore order");
    act(() => get(".sc-reset-type").click());
    expect(paint.restore).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("maps visual motion through CropBox, zoom and page rotation without committing drag previews", () => {
    render({ ...layout, cssWidth: 600, cssHeight: 400, geometry: { ...layout.geometry, rotate: 90 } });
    const svg = get(".np-overlay");
    pointer(get(".np-overlay .is-active"), "pointerdown", 100, 120);
    pointer(svg, "pointermove", 140, 130);
    expect(paint.apply).not.toHaveBeenCalled();
    pointer(svg, "pointerup", 140, 130);
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("a", { rect: { ...rect, x: rect.x + 5, y: rect.y + 20 } });
    key(get(".np-overlay .is-active"), "ArrowRight");
    expect(paint.apply).toHaveBeenLastCalledWith("a", { rect: { ...rect, y: rect.y + 0.5 } });
  });

  it("resizes from the opposite corner, with cancellation on Escape and pan", () => {
    render();
    const se = get('[data-handle="se"]');
    const svg = get(".np-overlay");
    pointer(se, "pointerdown");
    pointer(svg, "pointermove", 80, 60);
    key(window, "Escape");
    pointer(svg, "pointerup", 80, 60);
    expect(paint.apply).not.toHaveBeenCalled();
    pointer(se, "pointerdown");
    pointer(svg, "pointerup", 40, 60);
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("a", { rect: { x: 40, y: 120, w: 70, h: 100 } });
    render(layout, true);
    expect(get(".np-overlay")).toBeNull();
  });

  it("resizes a horizontal stroke without introducing a bounding-box height", () => {
    paint.items = [item("a", 0, { kind: "line", fill: null, rect: { ...rect, h: 0 } })];
    render();
    expect(host.querySelectorAll(".np-handle")).toHaveLength(2);
    expect(get('[aria-label="Fill colors"]')).toBeNull();
    pointer(get('[data-handle="se"]'), "pointerdown");
    pointer(get(".np-overlay"), "pointerup", 80, 40);
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("a", { rect: { ...rect, w: 90, h: 0 } });
  });

  it("cancels an in-flight transform if proof becomes pending or the target changes", () => {
    render();
    pointer(get(".np-overlay .is-active"), "pointerdown");
    paint = { ...paint, pending: true };
    render();
    paint = { ...paint, pending: false };
    render();
    pointer(get(".np-overlay"), "pointerup", 30, 15);
    pointer(get(".np-overlay .is-active"), "pointerdown");
    paint = { ...paint, items: [item("a", 0, { rect: { ...rect, x: 44 } })] };
    render();
    pointer(get(".np-overlay"), "pointerup", 30, 15);
    expect(paint.apply).not.toHaveBeenCalled();
  });

  it("edits only the requested paint channel or dimension and rejects out-of-page values", () => {
    render();
    act(() => get('[aria-label="Fill #ef7928"]').click());
    expect(paint.apply).toHaveBeenCalledExactlyOnceWith("a", { fill: "#ef7928" });
    const w = get('[aria-label="Width in points"]') as HTMLInputElement;
    const change = (value: string) => act(() => { w.focus(); w.value = value; w.blur(); });
    change("5000");
    expect(get('[role="alert"]').textContent).toContain("page");
    expect(paint.apply).toHaveBeenCalledTimes(1);
    change("160");
    expect(paint.apply).toHaveBeenLastCalledWith("a", { rect: { ...rect, w: expect.closeTo(80, 8) } });
  });
});
