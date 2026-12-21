// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VectorPath } from "@/lib/editor/types";
import { useVectorNodes } from "./VectorNodes";

const path: VectorPath = { commands: [[0, .1, .1], [2, .2, .1, .8, .4, .9, .8], [1, .5, .9], [3]] };
const rect = { x: 20, y: 30, w: 100, h: 60 };
const layout = { cssWidth: 400, cssHeight: 600,
  geometry: { pageIndex: 0, box: { x: 0, y: 0, w: 400, h: 600 }, rotate: 0 as const } };
const record = vi.fn<(next: VectorPath) => void>();
function Harness() {
  const [value, change] = useState(path);
  const nodes = useVectorNodes({ id: "layer", rect, path: value, turns: 1, rotation: 0, room: true, disabled: false,
    commit(next) { record(next); change(next); } }, layout);
  return <div className="pdf-editor" tabIndex={0}>{nodes.inspector}{nodes.layer}<input /></div>;
}

let host: HTMLDivElement;
let root: Root;
function button(name: string) {
  return [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(name))!;
}
function key(el: Element, key: string) {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  act(() => { el.dispatchEvent(e); });
  return e;
}
function pick() {
  const point = host.querySelector('[aria-label="Point 2"]')!;
  act(() => { point.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
  return point;
}
beforeEach(() => {
  record.mockClear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<Harness />));
  act(() => button("Edit points").click());
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
describe("Vector node inspector", () => {
  it("keeps focus inside the editor after splitting a segment", () => {
    pick();
    act(() => button("Split").click());
    expect(record.mock.calls[0][0].commands).toHaveLength(5);
    expect(document.activeElement?.className).toBe("vn-controls");
  });

  it("consumes deletion only in the active node surface, not in other inputs", () => {
    expect(key(host.querySelector("input")!, "Backspace").defaultPrevented).toBe(false);
    expect(key(pick(), "Delete").defaultPrevented).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0].commands).toHaveLength(3);
    expect(key(host.firstElementChild!, "Backspace").defaultPrevented).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    key(host.firstElementChild!, "Escape");
    expect(host.querySelector(".vn-layer")).toBeNull();
    expect(key(host.firstElementChild!, "Delete").defaultPrevented).toBe(false);
  });

  it("maps a horizontal nudge back through the selected path's quarter turn", () => {
    expect(key(pick(), "ArrowLeft").defaultPrevented).toBe(true);
    const row = record.mock.calls[0][0].commands[1];
    expect(row[5]).toBeCloseTo(.9);
    expect(row[6]).toBeCloseTo(.81);
    expect(row[4]).toBeCloseTo(.41);
  });
});
