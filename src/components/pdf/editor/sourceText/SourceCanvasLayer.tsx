import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import {
  displayedSize, makeMapping, pdfRectToViewport, viewportToPdf, viewportRectToPdf,
  type CssRect, type Point, type ResizeHandle,
} from "@/lib/editor";
import { isPageImage, resizeImageBox } from "@/lib/editor/sourceImage";
import { bounds, canEditParagraph, type Paragraph, type SourceBlock } from "@/lib/editor/sourceBlocks";
import { paragraphStatus } from "@/lib/editor/sourceTextCopy";
import { obliqueOutlines } from "@/lib/editor/obliqueText";
import { continuationHeight, visualRows, type ParagraphEdit } from "@/lib/editor/sourceReflow";
import { addedKey, isSource, type CanvasItem } from "@/lib/editor/canvasLayout";
import { columnAxis, pdfDragDelta, resizeColumn } from "@/lib/editor/paragraphGeometry";
import { guideIndex, snapMove, snapSize, type Guide } from "@/lib/editor/smartGuides";
import type { PageLayout } from "../PageSurface";
import type { SourceCanvas } from "./useSourceCanvas";

export function marquee(canvas: SourceCanvas, layout: PageLayout, box: CssRect, additive: boolean, added: string[]) {
  const mapping = makeMapping(layout.geometry, layout.cssWidth, layout.cssHeight);
  const hits = canvas.interactive.filter((b) => {
    const r = pdfRectToViewport(b.rect, mapping);
    if (b.kind === "image" && isPageImage(b.rect, layout.geometry)) return false;
    return !b.locked && r.x >= box.x && r.y >= box.y &&
      r.x + r.w <= box.x + box.w && r.y + r.h <= box.y + box.h;
  });
  if (!hits.length && !added.length) return false;
  canvas.pick([...new Set([...(additive ? canvas.keys : []), ...hits.map((b) => b.key), ...added.map(addedKey)])]);
  return true;
}

interface Drag {
  pointer: number;
  targets: CanvasItem[];
  startX: number;
  startY: number;
  dx: number;
  dy: number;
  moved: boolean;
  box: CssRect;
  index: ReturnType<typeof guideIndex> | null;
  resize?: { handle: ResizeHandle; start: CssRect; next: CssRect };
  column?: { block: Paragraph; axis: "x" | "y"; forward: boolean; low: boolean; proposal?: ParagraphEdit | string };
}

const corners: ResizeHandle[] = ["nw", "ne", "sw", "se"];
type Feedback = { x: number; y: number; next?: CssRect; guides: Guide[]; flow?: { width: number; rows: number; invalid: boolean } };
type Drop = { source: SourceBlock[]; start: Map<string, CanvasItem["rect"]>; verified: boolean };

export function dragGuides(canvas: SourceCanvas, layout: PageLayout, targets: CanvasItem[]) {
  if (!canvas.snap) return null;
  const mapping = makeMapping(layout.geometry, layout.cssWidth, layout.cssHeight);
  const excluded = new Set(targets.map((i) => i.key));
  const stationary = canvas.index.units.flatMap((unit) => {
    if (unit.incomplete || unit.items.some((i) => excluded.has(i.key) || canvas.view.flags.hidden.has(i.key) ||
        (i.kind === "image" && isPageImage(i.rect, layout.geometry)))) return [];
    return [pdfRectToViewport(bounds(unit.items.map((i) => i.rect)), mapping)];
  });
  return guideIndex(layout.cssWidth, layout.cssHeight, stationary);
}

/** Both original content and added annotations follow the same drag. Nothing changes
 * in history or in the PDF until the entire selection has been checked on drop. */
export function useCanvasDrag(canvas: SourceCanvas | undefined, layout: PageLayout) {
  const drag = useRef<Drag | null>(null);
  const submitting = useRef<Drag | null>(null);
  const [feedback, setOffset] = useState<Feedback | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const paintTarget = useRef<Uint8Array | null>(null);
  const clear = () => {
    submitting.current = null;
    paintTarget.current = null;
    setDrop(null);
    setOffset(null);
  };
  const mapping = makeMapping(layout.geometry, layout.cssWidth, layout.cssHeight);
  const px = layout.cssWidth / displayedSize(layout.geometry).w;
  const page = { w: layout.cssWidth, h: layout.cssHeight };
  const start = useCallback((e: PointerEvent, block: CanvasItem) => {
    e.stopPropagation();
    if (!canvas || e.button !== 0 || canvas.frozen || drag.current) return;
    clear();
    const active = canvas.keySet.has(block.key);
    const handle = e.target instanceof SVGElement ? e.target.dataset.corner as ResizeHandle | undefined : undefined;
    const edge = e.target instanceof SVGElement ? e.target.dataset.reflow : undefined;
    if (!edge && !handle && (e.shiftKey || e.ctrlKey || e.metaKey)) {
      canvas.toggle(block.key, true);
      return;
    }
    const unit = canvas.index.byKey.get(block.key);
    const targets = active ? canvas.chosen : unit?.items ?? [block];
    if (!active) canvas.pick([block.key]);
    if (unit?.incomplete || targets.some((b) => b.locked) ||
        (active ? canvas.blocked : canvas.containsInspectOnly(targets))) return;
    const box = pdfRectToViewport(bounds(targets.map((i) => i.rect)),
      makeMapping(layout.geometry, layout.cssWidth, layout.cssHeight));
    drag.current = {
      pointer: e.pointerId, targets, startX: e.clientX, startY: e.clientY, dx: 0, dy: 0, moved: false,
      box, index: dragGuides(canvas, layout, targets),
    };
    if (handle && block.kind === "image" && targets.length === 1) {
      drag.current.resize = { handle, start: box, next: box };
    } else if (edge && block.kind === "text" && canvas.paragraph === block) {
      const direction = columnAxis(block, mapping);
      if (!direction) return cancel();
      drag.current.column = { block, ...direction, low: edge === "low" };
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }, [canvas, layout]);
  const update = (e: PointerEvent) => {
    const d = drag.current;
    if (!canvas || !d || e.pointerId !== d.pointer) return;
    const dx = e.clientX - d.startX, dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 3) return;
    d.moved = true;
    const index = e.altKey ? null : d.index;
    if (d.column) {
      const { block, axis, forward } = d.column;
      const horizontal = axis === "x";
      const { next, guides, width, delta } = resizeColumn(block, mapping, index, d.box, d.column, dx, dy);
      let rows = 0;
      try {
        const result = canvas.measureReflow(block, width, delta);
        d.column.proposal = result.action;
        canvas.gesturePreview.preview(result.action);
        rows = result.rows.filter(Boolean).length;
        const growth = (rows - visualRows(block)) * continuationHeight(block) * px;
        if (horizontal) {
          next.h = Math.max(5, next.h + growth);
          if (!forward) next.y = d.box.y + d.box.h - next.h;
        } else {
          next.w = Math.max(5, next.w + growth);
          if (forward) next.x = d.box.x + d.box.w - next.w;
        }
      } catch (error) {
        canvas.gesturePreview.cancel();
        d.column.proposal = error instanceof Error ? error.message : "Check the paragraph width.";
      }
      setOffset({ x: next.x - d.box.x, y: next.y - d.box.y, next, guides, flow: { width, rows, invalid: !rows } });
    } else if (d.resize) {
      const { start, handle } = d.resize;
      const locked = canvas.tilted || (canvas.lockRatio !== e.shiftKey);
      const raw = resizeImageBox(start, handle, dx, dy, page, locked, px);
      const { box: next, guides } = snapSize(index, raw, handle, locked, page, px, start);
      d.resize.next = next;
      canvas.gesturePreview.preview({ type: "resize", rect: viewportRectToPdf(next, mapping) }, d.targets.filter(isSource));
      setOffset({ x: next.x - start.x, y: next.y - start.y, next, guides });
    } else {
      const result = snapMove(index, d.box, dx, dy, page, e.shiftKey);
      canvas.gesturePreview.preview({ type: "move", delta: pdfDragDelta(mapping, result.x, result.y) }, d.targets.filter(isSource));
      d.dx = result.x;
      d.dy = result.y;
      setOffset(result);
    }
  };
  const cancel = () => {
    if (drag.current || submitting.current) canvas?.gesturePreview.cancel();
    drag.current = null;
    clear();
  };
  useLayoutEffect(() => {
    function escape(e: globalThis.KeyboardEvent) {
      if (e.key === "Escape" && drag.current) {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }
    }
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    cancel();
    return () => {
      submitting.current = null;
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
    };
  }, [layout.cssWidth, layout.cssHeight, layout.geometry.pageIndex, !!canvas]);
  // The reducer may commit before the promise callback runs. Stop translating
  // SVG members as soon as their real geometry moves, but keep the *same*
  // captured source pixels at the drop position until pdf.js swaps the page.
  const moved = drop && canvas?.chosen.some(({ key, rect }) => {
    const old = drop.start.get(key);
    return !old || old.x !== rect.x || old.y !== rect.y || old.w !== rect.w || old.h !== rect.h;
  });
  const settled = drop?.verified && !canvas?.pending;
  useLayoutEffect(() => {
    if (!drop || !canvas) return;
    if (canvas.chosen.length !== drop.start.size || canvas.chosen.some((item) => !drop.start.has(item.key))) {
      return cancel();
    }
    if (!settled) return;
    const { target, painted } = layout;
    if (!moved || canvas.error || target === undefined || (target && target === painted) ||
        (paintTarget.current && target !== paintTarget.current)) return clear();
    paintTarget.current = target;
  }, [drop, canvas, layout, settled, moved]);
  const end = (e: PointerEvent, abort: boolean) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    if (!canvas || !d.moved || abort) return cancel();
    drag.current = null;
    if (d.column) {
      const { block, proposal } = d.column;
      if (!proposal) return cancel();
      void canvas.reflow(block, proposal).finally(() => {
        canvas.gesturePreview.cancel();
        setOffset(null);
      });
      return;
    }
    const source = d.targets.filter(isSource);
    submitting.current = d;
    setDrop({ source, start: new Map(d.targets.map((item) => [item.key, item.rect])), verified: false });
    const committing = d.resize
      ? canvas.apply(source, { type: "resize", rect: viewportRectToPdf(d.resize.next, mapping) })
      : canvas.move(d.targets, pdfDragDelta(mapping, d.dx, d.dy));
    const finish = (ok: boolean) => {
      if (submitting.current !== d) return;
      submitting.current = null;
      canvas.gesturePreview.cancel();
      if (!ok || !source.length) return clear();
      setDrop((current) => current && { ...current, verified: true });
    };
    void committing.then(finish, () => finish(false));
  };
  return { start, update, end, offset: settled || moved ? null : feedback,
    ghostOffset: feedback, dropped: drop?.source };
}

export function SourceCanvasLayer({ canvas, layout, onLeave, surface, gesture, placed }: {
  placed?: { below: number; node: React.ReactElement }[];
  surface: HTMLCanvasElement | null;
  canvas: SourceCanvas;
  layout: PageLayout;
  onLeave: () => void;
  gesture: ReturnType<typeof useCanvasDrag>;
}) {
  const { offset, ghostOffset, dropped } = gesture;
  const candidate = !offset && !dropped ? canvas.candidate : undefined;
  const mapping = makeMapping(layout.geometry, layout.cssWidth, layout.cssHeight);
  const size = displayedSize(layout.geometry);
  const unit = layout.geometry.userUnit ?? 1;
  const rects = useMemo(() => (dropped ?? canvas.selected).map((b) => ({
    ...pdfRectToViewport(b.rect, mapping),
    clip: b.kind === "text" ? obliqueOutlines(b, mapping) : undefined,
  })),
    [dropped, canvas.selected, layout]);
  const keyDown = (e: KeyboardEvent<SVGGElement>, block: SourceBlock) => {
    // Leave Cmd/Ctrl/Alt combinations to the editor and assistive technology; Shift is the 10 pt nudge.
    if (canvas.frozen || e.metaKey || e.ctrlKey || e.altKey ||
        !/^(Arrow(Up|Right|Down|Left)|Enter| |Delete|Backspace|Escape)$/.test(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    const targets = canvas.keySet.has(block.key) ? canvas.chosen : canvas.index.byKey.get(block.key)?.items ?? [block];
    if (e.key === "Escape") {
      canvas.pick([]);
      onLeave();
    } else if (e.key === "Enter" && block.kind === "text") canvas.edit(block);
    else if (e.key === " " || e.key === "Enter") canvas.pick([block.key]);
    else if (e.key === "Delete" || e.key === "Backspace") {
      if (e.repeat) return;
      if (canvas.picture === block) void canvas.removePicture();
      else if (targets.every((b) => b.kind === "text") && targets.some((b) => b.changed) &&
          !canvas.index.byKey.get(block.key)?.group) void canvas.apply(targets.filter(isSource), { type: "restore" });
    } else {
      canvas.pick(targets.map((b) => b.key));
      void canvas.nudge(targets, e.key, e.shiftKey ? 10 : 1, layout.geometry);
    }
  };
  // Fall back to large images first if the PDF has no addressable paint order.
  const ordered = useMemo(() => {
    if (canvas.crop) return [];
    const checked = new Map(canvas.format.display?.paragraphs.map((p) => [p.key, p]));
    return [...canvas.interactive]
      .sort((a, b) => Number(a.kind === "text") - Number(b.kind === "text") ||
        (a.kind === "image" ? b.rect.w * b.rect.h - a.rect.w * a.rect.h : 0))
      .map((block) => {
        const shown = checked.get(block.key) ?? block;
        const r = pdfRectToViewport(shown.rect, mapping);
        const outlines = shown.kind === "text" ? obliqueOutlines(shown, mapping) : undefined;
        return { block, r, outlines };
      });
  }, [canvas.interactive, layout, !!canvas.crop, canvas.format.display]);
  const start = gesture.start;
  function draw({ block, r, outlines }: typeof ordered[number], shift: Feedback | null) {
    const active = canvas.keySet.has(block.key);
    if (!active && block.kind === "image" && isPageImage(block.rect, layout.geometry)) return null;
    const hint = active && candidate?.capability === "inspect" ? paragraphStatus(candidate) :
      active ? canvas.blocked : undefined;
    const resizable = canvas.picture === block;
    const column = canvas.paragraph === block && block.kind === "text" && !canvas.frozen
      ? columnAxis(block, mapping) : null;
    const w = Math.max(shift?.next?.w ?? r.w, 5), h = Math.max(shift?.next?.h ?? r.h, 5);
    return (
      <g key={block.key} className={`sc-box is-${block.kind}${active ? " is-active" : ""}${block.changed ? " is-changed" : ""}${shift ? " is-dragging" : ""}`}
        ref={(node) => { if (node) canvas.boxes.current.set(block.key, node); else canvas.boxes.current.delete(block.key); }}
        transform={`translate(${r.x + (shift?.x ?? 0)} ${r.y + (shift?.y ?? 0)})`}
        role="button" tabIndex={block.locked ? -1 : 0} aria-label={block.label} data-canvas-key={block.key}
        aria-pressed={active} aria-disabled={!!block.locked}
        onPointerDown={(e) => { e.currentTarget.focus({ preventScroll: true }); start(e, block); }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          if (block.kind === "image" && canvas.picture === block) canvas.startCrop(layout.geometry);
          else {
            const box = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
            const point = box && box.width && box.height ? viewportToPdf({
              x: (e.clientX - box.left) * layout.cssWidth / box.width,
              y: (e.clientY - box.top) * layout.cssHeight / box.height,
            }, mapping) : undefined;
            canvas.edit(block, [block.key], point);
          }
        }} onKeyDown={(e) => keyDown(e, block)}>
        <title>{block.locked ?? hint ?? (block.kind === "image" ? "Drag to move · Hold Shift while dragging to lock direction · Double-click to crop"
          : canEditParagraph(block) ? "Drag to move · Hold Shift while dragging to lock direction · Double-click to edit"
          : "Drag to move · This text cannot be rewritten")}</title>
        {outlines ? outlines.map((points, i) => <polygon key={i} className="sc-outline"
          points={points.map((p) => (p.x - r.x) + "," + (p.y - r.y)).join(" ")} />) :
          <rect className="sc-outline" width={w} height={h} rx={2}
            style={shift?.flow?.invalid ? { stroke: "var(--danger)" } : undefined} />}
        {column && (["low", "high"] as const).map((side) => {
          const x = column.axis === "x", high = side === "high";
          const length = Math.min(22, Math.max(9, (x ? h : w) * 0.65));
          const reach = Math.min(8, (x ? w : h) / 4);
          return <g key={side} transform={`translate(${x ? high ? w : 0 : w / 2} ${x ? h / 2 : high ? h : 0})`}>
            <rect className="sc-grip sc-column-grip" width={x ? 6 : length} height={x ? length : 6}
              x={x ? -3 : -length / 2} y={x ? -length / 2 : -3} rx={3} />
            <rect data-reflow={side} fill="transparent" style={{ cursor: x ? "ew-resize" : "ns-resize" }}
              x={x ? -reach : -length / 2 - 3} y={x ? -length / 2 - 3 : -reach}
              width={x ? reach * 2 : length + 6} height={x ? length + 6 : reach * 2}
              onDoubleClick={(e) => e.stopPropagation()}>
              <title>Drag to wrap text · Alt / Option turns off snapping</title>
            </rect>
          </g>;
        })}
        {shift?.flow && <g pointerEvents="none"
          transform={`translate(${Math.max(0, Math.min((w - 138) / 2, layout.cssWidth - r.x - shift.x - 138))} ${r.y + shift.y > 28 ? -27 : h + 4})`}>
          <rect width={138} height={23} rx={6} fill={shift.flow.invalid ? "#963a37" : "#163c81"} />
          <text x={69} y={15} textAnchor="middle" fill="white" fontSize={12}>
            {Math.round(shift.flow.width * unit)} pt · {shift.flow.invalid ? "Doesn’t fit" :
              shift.flow.rows === 1 ? "1 line" : shift.flow.rows + " lines"}
          </text>
        </g>}
        {resizable && corners.map((corner) => (
          <g key={corner} transform={`translate(${corner.endsWith("w") ? 0 : w} ${corner.startsWith("n") ? 0 : h})`}>
            <rect className="sc-grip" x={-4} y={-4} width={8} height={8} rx={2} />
            <rect data-corner={corner} x={-8} y={-8} width={16} height={16} fill="transparent"
              style={{ cursor: corner === "nw" || corner === "se" ? "nwse-resize" : "nesw-resize" }}>
              <title>{block.kind === "image" && block.image.tilted
                ? "Drag to resize proportionally" : "Drag to resize · Shift toggles aspect ratio"}</title>
            </rect>
          </g>
        ))}
        {resizable && shift?.next && <g pointerEvents="none"
          transform={`translate(0 ${r.y + shift.y > 28 ? -26 : 4})`}>
          <rect width={122} height={22} rx={5} fill="#163c81" />
          <text x={61} y={15} textAnchor="middle" fill="white" fontSize={12}>
            {Math.round(shift.next.w * size.w * unit / layout.cssWidth)} × {Math.round(shift.next.h * size.h * unit / layout.cssHeight)} pt
          </text>
        </g>}
      </g>
    );
  }

  // Keep element identity (including refs and captured pointers) for objects outside
  // the drag. The overlay's pointer loop updates only the selected slots.
  const still = useMemo(() => {
    const moving: number[] = [];
    const nodes = ordered.map((item, i) => {
      if (canvas.keySet.has(item.block.key)) moving.push(i);
      return draw(item, null);
    });
    return { nodes, moving };
  }, [ordered, canvas, start, onLeave, layout]);
  const proof = canvas.gesturePreview.display;
  // Returning to the unedited page has a null proof; a layer projection can
  // have different bytes. In either case the actual surface target governs.
  const shown = !!proof && (proof.bytes === layout.painted ||
    (!!layout.target && layout.target === layout.painted) || (!proof.bytes && layout.target === undefined));
  const paintedProof = useRef<Uint8Array | undefined>();
  useLayoutEffect(() => {
    if (shown) paintedProof.current = layout.painted;
    else if (!dropped) paintedProof.current = undefined;
  }, [shown, dropped, layout.painted]);
  const nodes = offset ? still.nodes.slice() : still.nodes;
  if (offset) for (const i of still.moving) nodes[i] = draw(ordered[i], offset);

  // Match hit testing to the painted page. An invisible SVG target for a
  // background shape must not swallow clicks meant for text above it.
  let hits: React.ReactNode = nodes;
  if (placed?.length) {
    const ranks = new Map<string, number>();
    canvas.artwork.items.forEach((item, i) => {
      for (const key of item.members ?? []) ranks.set(key, i);
    });
    const source = ordered.map(({ block }, i) => {
      let rank = ranks.get(block.key) ?? -1;
      if (block.kind === "text") for (const { run } of block.lines) rank = Math.max(rank, ranks.get(run.id) ?? -1);
      return { node: nodes[i], z: rank < 0 ? 1 : 2 * rank + 1 };
    });
    hits = [...source, ...placed.map(({ node, below }) => ({ node, z: 2 * below }))]
      .sort((a, b) => a.z - b.z).map(({ node }) => node);
  }
  const frame = candidate && pdfRectToViewport(candidate.bounds, mapping);
  return (
    <g data-source-text="" className="sc-layer" role="group" aria-label="PDF content" data-paragraph={candidate?.capability}
      style={canvas.draft ? { visibility: "hidden" } : undefined}>
      {surface && ghostOffset && !ghostOffset.flow && rects.length > 0 &&
        <DragGhost source={surface} rects={rects} layout={layout} offset={ghostOffset}
          hidden={shown || (!!dropped && !!layout.painted && layout.painted === paintedProof.current)} />}
      {hits}
      {frame && <rect className="sc-paragraph-outline" aria-hidden="true" pointerEvents="none"
        x={frame.x} y={frame.y} width={frame.w} height={frame.h} rx={2} />}
    </g>
  );
}

function DistanceMarks({ axis, spacing, scale }: {
  axis: "x" | "y"; spacing: NonNullable<Guide["spacing"]>; scale: number;
}) {
  const { from, to, cross, gap } = spacing;
  const vertical = axis === "y";
  const label = Number((gap * scale).toFixed(1)) + " pt";
  const width = label.length * 6.5 + 10;
  const fits = gap >= (vertical ? 26 : width + 6);
  return <g className="sc-spacing" pointerEvents="none">
    {[from, to - gap].map((at) => <g key={at}
      transform={vertical ? `translate(${cross} ${at}) rotate(90)` : `translate(${at} ${cross})`}>
      <path stroke="#c11c73" strokeWidth={1.5} fill="none"
        d={`M0 -5v10 M0 0h${gap} M${gap} -5v10`} />
      <g transform={`translate(${gap / 2} 0) rotate(${vertical ? -90 : 0})`}>
        {fits ? <>
          <rect x={-width / 2} y={-9} width={width} height={18} rx={4} fill="#ab145f" />
          <text y={4} textAnchor="middle" fill="#fff" fontSize={11} fontWeight={600}>{label}</text>
        </> : <circle r={2.5} fill="#c11c73" />}
      </g>
    </g>)}
  </g>;
}

export function SnapLines({ guides, width, height, sx, sy }: {
  guides: Guide[]; width: number; height: number; sx: number; sy: number;
}) {
  return guides.map(({ axis, at, page, spacing }) => spacing ?
    <DistanceMarks key={axis} axis={axis} spacing={spacing} scale={axis === "x" ? sx : sy} /> : (
    <line key={axis} className="sc-guide" x1={axis === "x" ? at : 0} y1={axis === "y" ? at : 0}
      x2={axis === "x" ? at : width} y2={axis === "y" ? at : height}
      stroke={page ? "#9c36e7" : "#eb2573"} strokeWidth={1.25} strokeDasharray={page ? "5 3" : undefined} />
  ));
}

export function SelectionFeedback({ canvas, layout, offset, guides }: {
  canvas: SourceCanvas; layout: PageLayout; offset: Feedback | null; guides: Guide[];
}) {
  const mapping = makeMapping(layout.geometry, layout.cssWidth, layout.cssHeight);
  const selection = !canvas.draft && canvas.chosen.length ?
    pdfRectToViewport(bounds(canvas.chosen.map((i) => canvas.format.display?.boxes.get(i.key) ?? i.rect)), mapping) : null;
  const size = displayedSize(layout.geometry);
  const unit = layout.geometry.userUnit ?? 1;
  const signed = (n: number) => {
    const v = Math.round(n * 10) / 10;
    return (v > 0 ? "+" : "") + v;
  };
  const grouped = canvas.units.length === 1 && !!canvas.units[0].group;
  return (
    <g aria-hidden="true" pointerEvents="none">
      {selection && canvas.chosen.length > 1 && <rect className="sc-envelope" x={selection.x + (offset?.x ?? 0) - 3}
        y={selection.y + (offset?.y ?? 0) - 3} width={selection.w + 6} height={selection.h + 6}
        fill="none" rx={3} stroke={grouped ? "#7140d6" : "#2864de"} strokeWidth={1.5}
        strokeDasharray={grouped ? undefined : "5 4"} />}
      <SnapLines guides={guides} width={layout.cssWidth} height={layout.cssHeight}
        sx={size.w * unit / layout.cssWidth} sy={size.h * unit / layout.cssHeight} />
      {selection && offset && !offset.next && !guides.some((g) => g.axis === "y" && g.spacing) &&
        <g className="sc-displacement"
        transform={`translate(${Math.max(3, Math.min(layout.cssWidth - 177, selection.x + offset.x))} ${Math.max(3, selection.y + offset.y - 30)})`}>
        <rect width={174} height={24} rx={6} fill="#192941" />
        <text x={87} y={16} textAnchor="middle" fill="white" fontSize={12}>
          {`ΔX ${signed(offset.x * unit * size.w / layout.cssWidth)} · ΔY ${signed(offset.y * unit * size.h / layout.cssHeight)} pt`}
        </text>
      </g>}
    </g>
  );
}

/** One bounded copy of just the selected pixels per drag. This feedback canvas is never
 * serialized: only the verified source displacements go into the PDF. */
export function DragGhost({ source, rects, layout, offset, hidden }: {
  hidden: boolean;
  source: HTMLCanvasElement; rects: (CssRect & { clip?: Point[][] })[]; layout: PageLayout; offset: Feedback;
}) {
  const dest = useRef<HTMLCanvasElement>(null);
  const captured = useRef(false);
  const area = bounds(rects);
  useLayoutEffect(() => {
    const ghost = dest.current;
    if (!ghost || !area.w || !area.h || captured.current) return;
    const scale = Math.min(2, 1600 / Math.max(area.w, area.h));
    ghost.width = Math.ceil(area.w * scale);
    ghost.height = Math.ceil(area.h * scale);
    const ctx = ghost.getContext("2d");
    if (!ctx) return;
    // Keep the original crop even after the native render moves the ink.
    captured.current = true;
    const sx = source.width / layout.cssWidth;
    const sy = source.height / layout.cssHeight;
    ctx.scale(scale, scale);
    for (const r of rects) {
      if (r.clip) {
        ctx.save();
        ctx.beginPath();
        for (const [start, ...rest] of r.clip) {
          ctx.moveTo(start.x - area.x, start.y - area.y);
          for (const point of rest) ctx.lineTo(point.x - area.x, point.y - area.y);
          ctx.closePath();
        }
        ctx.clip();
      }
      if (r.w > 0 && r.h > 0) ctx.drawImage(source, r.x * sx, r.y * sy, r.w * sx, r.h * sy,
        r.x - area.x, r.y - area.y, r.w, r.h);
      if (r.clip) ctx.restore();
    }
  }, [source, layout, rects, area.w, area.h, area.x, area.y]);
  if (!source.parentElement) return null;
  return createPortal(<canvas aria-hidden="true" className="sc-ghost" ref={dest} style={{
    visibility: hidden ? "hidden" : undefined,
    left: area.x, top: area.y, width: offset.next?.w ?? area.w, height: offset.next?.h ?? area.h,
    transform: `translate(${offset.x}px, ${offset.y}px)`,
  }} />, source.parentElement);
}
