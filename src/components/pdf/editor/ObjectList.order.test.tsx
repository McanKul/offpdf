// @vitest-environment happy-dom
import { act, useReducer } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHistoryState, editReducer, makeNoteObject, makeRectObject } from "@/lib/editor/editReducer";
import { ObjectList } from "./ObjectList";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const box = { x: 0, y: 0, w: 50, h: 70 };
const objects = ["first", "middle", "last"].map((id) => makeRectObject(id, 0, box));
const noop = () => {};
let root: Root;
let host: HTMLDivElement;

function render(view: React.ReactNode) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(view));
}
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const row = (id: string) => host.querySelector<HTMLElement>(`li[data-layer-id="${id}"]`)!;
const grip = (id: string) => row(id).querySelector<HTMLButtonElement>(".pdf-editor__layer-grip")!;
const order = () => [...host.querySelectorAll<HTMLElement>("li")].map((el) => el.dataset.layerId);
const pointer = (el: HTMLElement | Window, type: string, pointerId = 1) => act(() => {
  el.dispatchEvent(new PointerEvent(type, { pointerId, button: 0, bubbles: true, clientY: 25 }));
});

function Editor() {
  const [state, dispatch] = useReducer(editReducer, createHistoryState({ version: 1, objects, selectedIds: [] }));
  return <ObjectList objects={state.present.objects} selectedIds={[]} onDelete={noop} onSelect={noop}
    onPlace={(id, targetId, side) => dispatch({ type: "REORDER", id, dir: { targetId, side } })} />;
}

describe("added-object layer controls", () => {
  it("shows front first and keeps reorder keys away from canvas nudge shortcuts", () => {
    render(<Editor />);
    expect(order()).toEqual(["last", "middle", "first"]);
    const key = (key: string) => act(() => {
      grip("first").dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key }));
    });
    const nudge = vi.fn();
    window.addEventListener("keydown", nudge);
    try {
      key("ArrowUp");
      expect(order()).toEqual(["last", "first", "middle"]);
      key("Home");
      expect(order()).toEqual(["first", "last", "middle"]);
      key("ArrowDown");
      expect(order()).toEqual(["last", "first", "middle"]);
      key("End");
      expect(order()).toEqual(["last", "middle", "first"]);
      expect(nudge).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", nudge);
    }
  });

  it("previews the group edge and commits exactly once on the original pointer's release", () => {
    const place = vi.fn();
    render(<ObjectList objects={objects} selectedIds={[]} onSelect={noop} onDelete={noop}
      onPlace={place} groups={[{ id: "pair", pageIndex: 0, members: ["added:middle", "added:last"] }]} />);
    vi.spyOn(document, "elementFromPoint").mockReturnValue(row("middle"));
    vi.spyOn(row("middle"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 20, 180, 40));
    pointer(grip("first"), "pointerdown");
    pointer(window, "pointermove");
    expect(row("last").dataset.drop).toBe("above");
    pointer(window, "pointerup", 2);
    expect(place).not.toHaveBeenCalled();
    pointer(window, "pointerup");
    expect(place).toHaveBeenCalledExactlyOnceWith("first", "last", "above");
    expect(host.querySelector("[data-drop]")).toBeNull();
  });

  it.each(["pointercancel", "blur", "Escape", "outside"])("aborts the drag on %s", (reason) => {
    const place = vi.fn();
    render(<ObjectList objects={objects} selectedIds={[]} onSelect={noop} onDelete={noop} onPlace={place} />);
    const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(row("middle"));
    pointer(grip("last"), "pointerdown");
    pointer(window, "pointermove");
    expect(row("middle").dataset.drop).toBe("below");
    if (reason === "outside") hit.mockReturnValue(null);
    else if (reason === "Escape") act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: reason })); });
    else pointer(window, reason);
    pointer(window, "pointerup");
    expect(place).not.toHaveBeenCalled();
    expect(host.querySelector("[data-drop]")).toBeNull();
  });

  it("keeps unlock/show actions available but no select/delete/drag for protected objects", () => {
    const items = [{ ...objects[0], locked: true }, objects[1], objects[2], makeNoteObject("note", 0, box, "me")];
    render(<ObjectList objects={items} selectedIds={["first", "middle"]} onDelete={noop} onSelect={noop}
      onPlace={noop} isHidden={(o) => o.id === "middle"} renderActions={() => <button>Show</button>} />);
    for (const id of ["first", "middle"]) {
      expect(grip(id)).toBeNull();
      expect(row(id).querySelector<HTMLButtonElement>(".pdf-editor__object-item")?.disabled).toBe(true);
      expect(row(id).querySelector(".pdf-editor__object-delete")).toBeNull();
      expect(row(id).textContent).toContain("Show");
    }
    expect(host.querySelectorAll(".pdf-editor__layer-grip")).toHaveLength(1);
  });
});
