// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSource, type CanvasItem } from "@/lib/editor/canvasLayout";
import type { Paragraph, Picture } from "@/lib/editor/sourceBlocks";
import type { PageLayout } from "../PageSurface";
import { SourceCanvasLayer, useCanvasDrag } from "./SourceCanvasLayer";
import type { SourceCanvas } from "./useSourceCanvas";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rect = { x: 30, y: 120, w: 40, h: 20 };
const photo: Picture = { key: "photo", kind: "image", label: "Photo", changed: false, locked: null, rect,
  image: { rect, locator: "photo", reason: null, movable: true } };
const label: Paragraph = { key: "text", kind: "text", label: "Text", changed: false, locked: null,
  rect: { ...rect, y: 40 }, lines: [] };
const note: CanvasItem = { key: "added:note", kind: "added", rect, locked: null,
  object: { id: "note", kind: "image", pageIndex: 0, rect, path: "note.png" } };
const old = new Uint8Array([1]), next = new Uint8Array([2]);
const base: PageLayout = { cssWidth: 400, cssHeight: 300, painted: old, target: old,
  geometry: { pageIndex: 0, rotate: 0, box: { x: 0, y: 0, w: 400, h: 300 } } };
let root: Root, host: HTMLDivElement, surface: HTMLCanvasElement;
let chosen: CanvasItem[], layout: PageLayout, pending: boolean, proof: Uint8Array | null | undefined;
let resolve: (ok: boolean) => void;
const submit = vi.fn(() => new Promise<boolean>((done) => { resolve = done; }));
const draw = vi.fn();

function Harness() {
  const source = chosen.filter(isSource);
  const canvas = {
    chosen, selected: source, interactive: source, pending, frozen: pending, snap: false,
    picture: chosen.length === 1 ? chosen[0] : null, lockRatio: false,
    keySet: new Set(chosen.map((b) => b.key)), index: { byKey: new Map() },
    boxes: { current: new Map() }, format: {}, move: submit, apply: submit,
    gesturePreview: { preview: vi.fn(), cancel: vi.fn(), display: proof === undefined ? null : { bytes: proof } },
  } as unknown as SourceCanvas;
  const gesture = useCanvasDrag(canvas, layout);
  return <svg onPointerMove={gesture.update} onPointerUp={(e) => gesture.end(e, false)}
    onPointerCancel={(e) => gesture.end(e, true)}>
    <SourceCanvasLayer canvas={canvas} layout={layout} surface={surface} gesture={gesture} onLeave={() => {}} />
    <g id="added" data-shift={gesture.offset?.x} />
  </svg>;
}

const render = () => act(() => root.render(<Harness />));
const ghost = () => host.querySelector<HTMLCanvasElement>(".sc-ghost");
const node = (selector: string) => host.querySelector<SVGElement>(selector)!;
function pointer(type: string, selector = "svg", x = 20, y = 10) {
  act(() => { node(selector).dispatchEvent(new PointerEvent(type, {
    bubbles: true, button: 0, pointerId: 2, clientX: x, clientY: y,
  })); });
}
function begin(selector = ".is-image") {
  render();
  pointer("pointerdown", selector, 0, 0);
  pointer("pointermove");
  expect(ghost()).not.toBeNull();
}
function release() {
  pointer("pointerup");
  pending = true;
  render();
}
async function commit(target: PageLayout["target"] = next) {
  chosen = chosen.map((item) => ({ ...item, rect: { ...item.rect, x: item.rect.x + 20, y: item.rect.y - 10 } }));
  layout = { ...layout, target };
  pending = false;
  proof = undefined;
  await act(async () => { root.render(<Harness />); resolve(true); });
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  surface = document.createElement("canvas");
  const mount = document.createElement("div");
  host.append(surface, mount);
  root = createRoot(mount);
  chosen = [photo, label, note];
  layout = base;
  pending = false;
  proof = undefined;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ scale: vi.fn(), drawImage: draw } as never);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("PDF drag feedback handoff", () => {
  it("holds one capture through group verification, then removes only the offsets until the exact PDF is painted", async () => {
    begin(".is-text");
    const pixels = ghost()!;
    expect(draw).toHaveBeenCalledTimes(2);
    release();
    expect(node("#added").dataset.shift).toBe("20");
    expect(node(".is-image").getAttribute("transform")).toBe("translate(50 170)");
    expect(pixels.style.transform).toBe("translate(20px, 10px)");
    await commit(null);
    expect(node("#added").dataset.shift).toBeUndefined();
    expect(node(".is-image").getAttribute("transform")).toBe("translate(50 170)");
    expect(node(".is-text").getAttribute("transform")).toBe("translate(50 250)");
    expect(ghost()).toBe(pixels);
    expect(pixels.style.left).toBe("30px");
    expect(pixels.style.top).toBe("160px");
    layout = { ...layout, target: next, painted: next.slice() };
    render();
    expect(ghost()).toBe(pixels);
    expect(draw).toHaveBeenCalledTimes(2);
    layout = { ...layout, painted: next };
    render();
    expect(ghost()).toBeNull();
  });

  it("does not revive the ghost when an equivalent live proof was already painted", async () => {
    begin();
    proof = new Uint8Array([3]);
    layout = { ...layout, painted: proof, target: proof };
    render();
    expect(ghost()?.style.visibility).toBe("hidden");
    release();
    await commit();
    expect(ghost()?.style.visibility).toBe("hidden");
    layout = { ...layout, painted: next };
    render();
    expect(ghost()).toBeNull();
  });

  it.each([null, new Uint8Array([3])])("waits for the rendered surface when the live proof is original or projected (%s)", (bytes) => {
    begin();
    proof = bytes;
    layout = { ...layout, target: next };
    render();
    expect(ghost()?.style.visibility).not.toBe("hidden");
    layout = { ...layout, painted: next };
    render();
    expect(ghost()?.style.visibility).toBe("hidden");
  });

  it("retains the resized image at its final dimensions while the page catches up", async () => {
    chosen = [photo];
    begin('[data-corner="se"]');
    release();
    chosen = [{ ...photo, rect: { ...rect, w: 60, h: 30, y: 110 } }];
    pending = false;
    layout = { ...layout, target: next };
    await act(async () => { root.render(<Harness />); resolve(true); });
    expect(ghost()?.style.width).toBe("60px");
    expect(ghost()?.style.height).toBe("30px");
    expect(node(".is-image").classList.contains("is-dragging")).toBe(false);
    layout = { ...layout, painted: next };
    render();
    expect(ghost()).toBeNull();
  });

  it.each(["cancel", "refused", "selection", "zoom", "superseded", "standalone"])(
    "never retains a stale capture after %s", async (reason) => {
      begin();
      if (reason === "cancel") {
        pointer("pointercancel");
        expect(submit).not.toHaveBeenCalled();
      } else {
        release();
        if (reason === "refused") {
          await act(async () => resolve(false));
        } else {
          await commit();
          if (reason === "selection") chosen = [photo];
          if (reason === "zoom") layout = { ...layout, cssWidth: 800 };
          if (reason === "superseded") layout = { ...layout, target: new Uint8Array([3]) };
          if (reason === "standalone") layout = { ...layout, target: undefined };
          render();
        }
      }
      expect(ghost()).toBeNull();
      expect(node("#added").dataset.shift).toBeUndefined();
    });
});
