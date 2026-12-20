import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { displayedSize, makeMapping, type CssRect } from "@/lib/editor";
import { columnAxis, pdfDragDelta, resizeColumn } from "@/lib/editor/paragraphGeometry";
import { snapMove, type Guide } from "@/lib/editor/smartGuides";
import type { PageLayout } from "../PageSurface";
import { dragGuides } from "./SourceCanvasLayer";
import type { ParagraphDraft } from "./useParagraphPreview";
import type { SourceCanvas } from "./useSourceCanvas";

type Grip = "move" | "low" | "high";
type Placement = Pick<ParagraphDraft, "delta" | "width" | "wrap">;
type Start = {
  pointer: number; grip: Grip; x: number; y: number; box: CssRect;
  geometry: Placement; guides: ReturnType<typeof dragGuides>; moved: boolean;
};
type Feedback = { moving: boolean; box: CssRect; guides: Guide[]; label: string };
const pt = (n: number) => Number(n.toFixed(1)) + " pt";

/** Changes only the draft. The checked text, line breaks and translation
 * leave the editor together through the same Apply / save guard. */
export function useParagraphHandles(canvas: SourceCanvas, draft: ParagraphDraft, layout: PageLayout, box: CssRect) {
  const start = useRef<Start | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const mapping = makeMapping(layout.geometry, layout.cssWidth, layout.cssHeight);
  const axis = columnAxis(draft.block, mapping);
  const unit = layout.geometry.userUnit ?? 1;
  const size = displayedSize(layout.geometry);
  const sx = unit * size.w / layout.cssWidth, sy = unit * size.h / layout.cssHeight;
  const page = { w: layout.cssWidth, h: layout.cssHeight };
  const disabled = canvas.pending || !!draft.composing || canvas.device.loading;
  const { update } = canvas;

  function begin(grip: Grip, pointer: number, x: number, y: number): Start {
    const { delta, width, wrap } = draft;
    return { grip, pointer, x, y, box, geometry: { delta, width, wrap }, moved: false,
      guides: pointer < 0 ? null : dragGuides(canvas, layout, canvas.chosen) };
  }

  function change(d: Start, dx: number, dy: number, shift: boolean, alt: boolean) {
    const index = alt ? null : d.guides;
    const old = d.geometry.delta ?? { x: 0, y: 0 };
    const add = (v: typeof old) => ({ x: old.x + v.x, y: old.y + v.y });
    if (d.grip === "move") {
      const m = snapMove(index, d.box, dx, dy, page, shift);
      update({ delta: add(pdfDragDelta(mapping, m.x, m.y)) });
      return { moving: true, box: { ...d.box, x: d.box.x + m.x, y: d.box.y + m.y }, guides: m.guides,
        label: "ΔX " + pt(m.x * sx) + " · ΔY " + pt(m.y * sy) };
    }
    if (!axis) return null;
    const proposal = resizeColumn(draft.block, mapping, index, d.box, { ...axis, low: d.grip === "low" }, dx, dy);
    update({ wrap: true, width: proposal.width, delta: add(proposal.delta) });
    return { moving: false, box: proposal.next, guides: proposal.guides, label: pt(proposal.width * unit) };
  }

  function end(abort: boolean, pointer?: number) {
    const d = start.current;
    if (!d || (pointer !== undefined && pointer !== d.pointer)) return;
    start.current = null;
    if (d.moved && abort) update(d.geometry);
    setFeedback(null);
  }

  useLayoutEffect(() => {
    const cancel = () => end(true);
    function key(e: globalThis.KeyboardEvent) {
      if (!start.current) return;
      if (e.key === "Escape") cancel();
      else if (e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();
    }
    cancel();
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", key, true);
    };
  }, [page.w, page.h, layout.geometry.rotate]);

  function bindings(grip: Grip) {
    return {
      disabled,
      onPointerDown(e: PointerEvent<HTMLButtonElement>) {
        if (e.button !== 0 || disabled || start.current) return;
        e.preventDefault();
        e.stopPropagation();
        start.current = begin(grip, e.pointerId, e.clientX, e.clientY);
        e.currentTarget.setPointerCapture?.(e.pointerId);
      },
      onPointerMove(e: PointerEvent<HTMLButtonElement>) {
        const d = start.current;
        if (d?.pointer !== e.pointerId) return;
        const dx = e.clientX - d.x, dy = e.clientY - d.y;
        if (!d.moved && Math.hypot(dx, dy) < 3) return;
        d.moved = true;
        setFeedback(change(d, dx, dy, e.shiftKey, e.altKey));
      },
      onPointerUp: (e: PointerEvent) => end(!!canvas.paragraphPreview.error, e.pointerId),
      onPointerCancel: (e: PointerEvent) => end(true, e.pointerId),
      onLostPointerCapture: (e: PointerEvent) => end(true, e.pointerId),
      onKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
        if (disabled || start.current || !/^Arrow(Left|Right|Up|Down)$/.test(e.key)) return;
        const dx = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
        const dy = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
        if (grip !== "move" && !(axis?.axis === "x" ? dx : dy)) return;
        e.preventDefault();
        e.stopPropagation();
        const step = e.shiftKey ? 10 : 1;
        change(begin(grip, -1, 0, 0), dx * step / sx, dy * step / sy, false, true);
      },
    };
  }
  return { axis, bindings, feedback, page, sx, sy };
}
