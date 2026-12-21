import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { layerStep, type layerStack, type LayerDir, type LayerPlacement, type LayerSide } from "@/lib/editor/layerOrder";

export type PlaceLayer = (id: string, targetId: string, side: LayerSide) => void;
const directions: Partial<Record<string, LayerDir>> = {
  ArrowUp: "forward", ArrowDown: "backward", Home: "front", End: "back",
};

// Use pointer events: native file drop intercepts HTML5 drag in Tauri/WKWebView.
// Resolve by stable object IDs so a render cannot retarget an in-flight drag.
export function useLayerOrder(stack: ReturnType<typeof layerStack>, onPlace?: PlaceLayer) {
  return useOrderDrag(stack, onPlace, (id, dir) => {
    const target = layerStep(stack, id, dir);
    if (target) onPlace?.(id, target.targetId, target.side);
  });
}

type DragUnit = { movable: boolean; members: { id: string; pageIndex: number }[] };

export function useOrderDrag(stack: ReadonlyMap<string, DragUnit>, onPlace: PlaceLayer | undefined,
  step: (id: string, dir: LayerDir) => void) {
  const list = useRef<HTMLUListElement>(null);
  const [drag, setDrag] = useState<{ id: string; pointerId: number } | null>(null);
  const [drop, setDrop] = useState<LayerPlacement | null>(null);

  useEffect(() => {
    if (!drag) return;
    const cancel = () => { setDrag(null); setDrop(null); };
    const from = stack.get(drag.id);
    if (!onPlace || !from?.movable) { cancel(); return; }
    const hit = (e: PointerEvent): LayerPlacement | null => {
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const row = el?.closest<HTMLElement>("[data-layer-id]");
      if (!row || !list.current?.contains(row)) return null;
      const target = stack.get(row.dataset.layerId!);
      if (!target || target.members === from.members ||
          target.members[0].pageIndex !== from.members[0].pageIndex) return null;
      const { top, height } = row.getBoundingClientRect();
      const above = e.clientY < top + height / 2;
      // The list shows the frontmost object first. Mark the actual insertion
      // edge, even when pointing at a member in the middle of a group.
      const edge = target.members[above ? target.members.length - 1 : 0];
      return { targetId: edge.id, side: above ? "above" : "below" };
    };
    const sidebar = list.current?.closest<HTMLElement>(".pdf-editor__sidebar");
    let scrollFrame = 0;
    const preview = (e: PointerEvent) => {
      const target = hit(e);
      setDrop((prev) => prev?.targetId === target?.targetId && prev?.side === target?.side ? prev : target);
      if (!sidebar || sidebar.scrollHeight <= sidebar.clientHeight) return;
      const { left, right, top, bottom } = sidebar.getBoundingClientRect();
      if (e.clientX < left || e.clientX > right || e.clientY < top || e.clientY > bottom) return;
      const amount = e.clientY < top + 28 ? -7 : e.clientY > bottom - 28 ? 7 : 0;
      const bounds = list.current?.getBoundingClientRect();
      if (!amount || !bounds || (amount < 0 ? bounds.top >= top : bounds.bottom <= bottom)) return;
      scrollFrame = requestAnimationFrame(() => {
        const before = sidebar.scrollTop;
        sidebar.scrollTop += amount;
        if (before !== sidebar.scrollTop) preview(e);
      });
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== drag.pointerId) return;
      if (scrollFrame) cancelAnimationFrame(scrollFrame);
      preview(e);
    };
    const finish = (e: PointerEvent) => {
      if (e.pointerId !== drag.pointerId) return;
      const target = e.type === "pointerup" ? hit(e) : null;
      cancel();
      if (target) onPlace(drag.id, target.targetId, target.side);
    };
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", escape, true);
    return () => {
      if (scrollFrame) cancelAnimationFrame(scrollFrame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", escape, true);
    };
  }, [drag, onPlace, stack]);

  const onKey = (e: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const dir = directions[e.key];
    if (!dir || !onPlace) return;
    e.stopPropagation();
    e.preventDefault();
    if (drag) return;
    const handle = e.currentTarget;
    step(id, dir);
    requestAnimationFrame(() => {
      if (handle === document.activeElement) handle.scrollIntoView({ block: "nearest" });
    });
  };
  return { list, drag, setDrag, drop, onKey };
}
