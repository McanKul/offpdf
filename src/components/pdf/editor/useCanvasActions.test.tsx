// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { useEditSession } from "./useEditSession";
import { useCanvasActions } from "./useCanvasActions";
import type { SourceCanvas } from "./sourceText/useSourceCanvas";
import type { MixedLayers } from "./sourceText/useMixedLayers";
import type { PageLayout } from "./PageSurface";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const layout = { cssWidth: 600, cssHeight: 800,
  geometry: { box: { x: 0, y: 0, w: 600, h: 800 }, rotate: 0, pageIndex: 0 } } as unknown as PageLayout;
const order = { disabled: true, layers: [], canMove: () => false } as unknown as MixedLayers;

function Harness({ preselected }: { preselected: boolean }) {
  const session = useEditSession();
  const [chosen, setChosen] = useState<string[]>(preselected ? ["k"] : []);
  const canvas = {
    original: false, frozen: false, crop: null, draft: null, picture: null, tilted: false,
    blocked: undefined, units: [], chosen: [], selected: [], keys: [], keySet: new Set(chosen),
    index: { byKey: new Map([["k", {}]]) }, view: { protectedKey: () => false },
    canGroup: false, canUngroup: false, canReplacePicture: false, snap: true, setSnap() {},
    // Picking a source block also clears the overlay selection, as the real canvas does.
    pick: (keys: string[]) => { setChosen(keys); session.select([]); },
    toggleLayer() {},
    artwork: { active: false, items: [], selection: [], blocker: undefined, disabled: false,
      setActive() {}, select() {} },
  } as unknown as SourceCanvas;
  const actions = useCanvasActions({
    canvas, layout, order, session, stack: new Map(), page: "p", enabled: true,
    canCopy: false, canPaste: false, hasLayerSlots: false, copy() {}, paste() {}, editText() {},
  });
  return (
    <div {...actions.events}>
      <div className="pdf-editor__stage"><div data-canvas-key="k" id="target">x</div></div>
      {actions.menu}
    </div>
  );
}

let host: HTMLDivElement;
let root: Root;

async function rightClick(preselected: boolean) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(<Harness preselected={preselected} />); });
  await act(async () => {
    document.getElementById("target")!.dispatchEvent(new MouseEvent("contextmenu",
      { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  });
  return document.querySelector("[role=menu]");
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("useCanvasActions", () => {
  it("opens the menu when the right-clicked block was not selected yet", async () => {
    expect(await rightClick(false)).not.toBeNull();
  });

  it("opens the menu on a block that is already selected", async () => {
    expect(await rightClick(true)).not.toBeNull();
  });
});
