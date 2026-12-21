import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { Icon } from "@/components/ui/Icon";
import { makeMapping, pdfRectToViewport } from "@/lib/editor";
import type { EditObject, PdfRect, Point, VectorPath } from "@/lib/editor/types";
import { changeSegment, moveNode, pathNodes, sameNode, type NodeRef, type PathNode } from "@/lib/editor/vectorNodes";
import { vectorD, VECTOR_LIMIT, withinVectorBudget } from "@/lib/editor/vectorPath";
import type { NativePaintControls } from "./sourceText/NativePaint";
import type { PageLayout } from "./PageSurface";
import "./VectorNodes.css";

type Target = {
  id: string; path: VectorPath; rect: PdfRect; turns: number | null;
  rotation: number; commit(path: VectorPath): void; disabled: boolean; room: boolean;
};

export function nodeTarget(artwork: NativePaintControls, selected: EditObject | null, objects: EditObject[],
  update: (id: string, patch: Partial<EditObject>) => void): Target | null {
  if (artwork.active) {
    const item = artwork.items.find((i) => i.locator === artwork.selected);
    if (!item?.copyPath || item.locked || artwork.blocker || artwork.isGrouped?.(item.locator) ||
        (artwork.selection?.length ?? 1) !== 1) return null;
    return { id: item.locator, path: item.copyPath.path, rect: item.rect, turns: item.turn ?? 0, rotation: 0,
      commit: (path) => artwork.apply(item.locator, { path }), disabled: artwork.disabled || artwork.pending,
      room: artwork.items.reduce((sum, i) => sum + (i.copyPath?.path.commands.length ?? 0), 0) < VECTOR_LIMIT };
  }
  if (!selected || selected.kind !== "vector" || selected.locked) return null;
  return { id: selected.id, path: selected.path, rect: selected.rect, turns: null,
    rotation: selected.objectRotate ?? 0, disabled: false,
    commit: (path) => update(selected.id, { path }),
    room: withinVectorBudget(objects, [], 1) };
}

export function useVectorNodes(target: Target | null, layout: PageLayout | null) {
  const [open, setOpen] = useState(false);
  const [chosen, choose] = useState<NodeRef | null>(null);
  const controls = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { setOpen(false); choose(null); }, [target?.id]);
  if (!target || !layout) return {};
  const { path, disabled } = target;
  const row = chosen?.row ?? -1;
  const code = path.commands[row]?.[0];
  const split = open && target.room && changeSegment(path, row, "split");
  const remove = open && changeSegment(path, row, "remove");
  const bend = open && changeSegment(path, row, code === 1 ? "curve" : "line");
  const done = () => setOpen(false);
  // A native preview immediately disables the command buttons. Keep focus
  // in the mounted editor so Undo still reaches the document after Apply.
  const commit = (value: VectorPath) => {
    controls.current?.focus({ preventScroll: true });
    target.commit(value);
  };
  function removePoint() {
    if (!disabled && remove) { choose(null); commit(remove); }
  }
  const inspector = <div className="vn-controls" data-source-text="" ref={controls} tabIndex={-1}>
    <button type="button" className={"btn btn--sm " + (open ? "btn--primary" : "btn--ghost")}
      aria-pressed={open} disabled={disabled} onClick={() => setOpen(!open)}>
      <Icon name={open ? "check" : "pencil"} size={15} />{open ? "Done editing points" : "Edit points"}
    </button>
    {open && <>
      <div role="group" aria-label="Path segments">
        <button type="button" disabled={disabled || !split} onClick={() => split && commit(split)}>Split</button>
        <button type="button" disabled={disabled || !bend}
          onClick={() => { if (bend) { choose({ row, col: bend.commands[row].length - 2 }); commit(bend); } }}>
          {code === 2 ? "Straighten" : "Curve"}</button>
        <button type="button" disabled={disabled || !remove}
          onClick={removePoint}>Remove</button>
      </div>
      <div className="sc-detail">Drag squares to move points, circles to shape curves. Hold Option / Alt to leave handles in place.</div>
    </>}
  </div>;
  return { inspector, active: open, layer: open && <Handles key={target.id} target={target}
    layout={layout} chosen={chosen} choose={choose} done={done} removePoint={removePoint} /> };
}

type Drag = {
  pointer: number; node: PathNode; origin: Point; path: VectorPath; transform: DOMMatrix;
};

function Handles({ target, layout, chosen, choose, done, removePoint }: {
  target: Target; layout: PageLayout; chosen: NodeRef | null;
  choose: (ref: NodeRef | null) => void; done: () => void; removePoint: () => void;
}) {
  const { path, rect, disabled } = target;
  const group = useRef<SVGGElement>(null);
  const drag = useRef<Drag | null>(null);
  const [draft, setDraft] = useState<VectorPath | null>(null);
  const { cssWidth, cssHeight, geometry } = layout;
  const nativeTurns = target.turns === null ? 0 : target.turns + geometry.rotate / 90;
  const rotation = target.rotation + nativeTurns * 90;
  const box = pdfRectToViewport(rect, makeMapping(geometry, cssWidth, cssHeight));
  const midX = box.x + box.w / 2, midY = box.y + box.h / 2;
  const [w, h] = nativeTurns % 2 ? [box.h, box.w] : [box.w, box.h];
  const local = { x: -w / 2, y: -h / 2, w, h };
  const shown = draft ?? path;
  const { nodes, linked } = pathNodes(shown);
  const selected = nodes.find((n) => chosen && sameNode(n, chosen));
  const selectedRow = selected?.base?.row ?? selected?.row;
  const dots = nodes.filter((n) => n.control && (n.base?.row === selectedRow ||
    (selectedRow !== undefined && n.base?.row === linked.get(selectedRow))));
  const anchors = nodes.filter((n) => !n.control);
  const positions = new Map(anchors.map((n) => [n.row, n]));
  const x = (p: Point) => (p.x - .5) * w, y = (p: Point) => (p.y - .5) * h;
  const cancel = () => { drag.current = null; setDraft(null); };
  useLayoutEffect(cancel, [path, disabled, w, h, midX, midY, rotation]);
  useLayoutEffect(() => {
    const key = (event: KeyboardEvent) => {
      const root = group.current?.closest(".pdf-editor");
      if (!root || !(event.target instanceof Element) || !root.contains(event.target) ||
          event.target.closest("input,textarea,[contenteditable=true]")) return;
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat && !drag.current) removePoint();
        return;
      }
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (drag.current) cancel();
      else done();
    };
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", cancel);
    };
  }, [done, removePoint]);
  function start(e: PointerEvent<SVGElement>, node: PathNode) {
    if (disabled || e.button || drag.current) return;
    const matrix = group.current?.getScreenCTM();
    if (!matrix) return;
    const { a, b, c, d, e: tx, f } = matrix;
    const transform = new DOMMatrix([a, b, c, d, tx, f]).inverse();
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.focus({ preventScroll: true });
    const svg = e.currentTarget.ownerSVGElement!;
    svg.setPointerCapture(e.pointerId);
    drag.current = { pointer: e.pointerId, node, path, transform,
      origin: transform.transformPoint({ x: e.clientX, y: e.clientY }) };
    choose(node);
  }
  function move(e: PointerEvent<SVGSVGElement>, finish: boolean) {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId || disabled || d.path !== path) return;
    const p = d.transform.transformPoint({ x: e.clientX, y: e.clientY });
    const next = moveNode(path, d.node, {
      x: d.node.x + (p.x - d.origin.x) / w,
      y: d.node.y + (p.y - d.origin.y) / h,
    }, e.altKey);
    if (!finish) { setDraft(next); return; }
    cancel();
    if (next !== path) target.commit(next);
  }
  function handle(n: PathNode) {
    const active = chosen && sameNode(n, chosen);
    const pos = positions.get(n.base?.row ?? -1);
    return <g key={n.row + ":" + n.col}>
      {pos && <line x1={x(pos)} y1={y(pos)} x2={x(n)} y2={y(n)} stroke="#3168d8" strokeWidth={1.4} />}
      <g role="button" tabIndex={0}
        aria-label={n.control ? "Handle " + (n.col === 1 ? 1 : 2) + " on segment " + n.row : "Point " + (n.row + 1)}
        aria-pressed={!!active} className="vn-dot" transform={"translate(" + x(n) + " " + y(n) + ")"}
        onPointerDown={(e) => start(e, n)} onFocus={() => choose(n)}
        onKeyDown={(e) => {
          if (disabled || drag.current || !/^Arrow/.test(e.key)) return;
          e.stopPropagation();
          e.preventDefault();
          const delta = e.shiftKey ? 10 : 1;
          const dx = e.key === "ArrowLeft" ? -delta : e.key === "ArrowRight" ? delta : 0;
          const dy = e.key === "ArrowUp" ? -delta : e.key === "ArrowDown" ? delta : 0;
          const rad = rotation * Math.PI / 180;
          const next = moveNode(path, n, { x: n.x + (dx * Math.cos(rad) + dy * Math.sin(rad)) / w,
            y: n.y + (dy * Math.cos(rad) - dx * Math.sin(rad)) / h }, e.altKey);
          if (next !== path) target.commit(next);
        }}>
        <circle r={8} fill="transparent" />
        {n.control ? <circle r={4.5} className="vn-marker" /> :
          <rect x={-4.5} y={-4.5} width={9} height={9} rx={1.5} className="vn-marker" />}
      </g>
    </g>;
  }
  return <svg data-source-text="" className="vn-layer" aria-label="Edit path points" role="group"
    width={cssWidth} height={cssHeight} onPointerMove={(e) => move(e, false)} onPointerUp={(e) => move(e, true)}
    onLostPointerCapture={cancel} onPointerCancel={cancel} onPointerDown={(e) => {
      if (!e.button && !disabled && !drag.current && e.target === e.currentTarget) done();
    }}>
    <g ref={group} transform={"translate(" + midX + " " + midY + ") rotate(" + rotation + ")"}>
      <path d={vectorD(shown, local)} fill="none" stroke="white" strokeWidth={3} pointerEvents="none" />
      <path d={vectorD(shown, local)} strokeWidth={1.5} stroke="#255fd1" pointerEvents="none"
        fill={draft ? "#3677f32a" : "none"} fillRule={path.evenOdd ? "evenodd" : "nonzero"} />
      {anchors.map(handle)}{dots.map(handle)}
    </g>
  </svg>;
}
