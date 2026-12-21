/**
 * SVG overlay: select, move, resize, and create text/rect/line/ink/image drafts.
 * Resize happens in CSS space then maps back so /Rotate pages stay correct.
 */
import { useRef, useState } from "react";
import {
  cssCenter,
  isNoneFill,
  makeMapping,
  moveSelectedRects,
  normalizeDeg,
  pdfRectToViewport,
  pointerAngleDeg,
  aspectLocked,
  constrainCssBox1to1,
  cssBoxFromPoints,
  displayedSize,
  snapDeg,
  viewportToPdf,
  type ClosedShapeKind,
  type EditObject,
  type PdfRect,
  type Point,
  type ResizeHandle,
  type ShapeStyle,
  type ViewportMapping,
} from "@/lib/editor";
import type { PageLayout } from "./PageSurface";
import { shapeKindForTool, toolForces1to1 } from "./ShapePicker";
import { ClosedShapeSvg, ObjectShape } from "./EditorObjectShape";
import { addedItem, addedKey } from "@/lib/editor/canvasLayout";
import { resizeFromHandle, snapSize, type Guide } from "@/lib/editor/smartGuides";
import { dragGuides, marquee, SelectionFeedback, SourceCanvasLayer, useCanvasDrag } from "./sourceText/SourceCanvasLayer";
import type { SourceCanvas } from "./sourceText/useSourceCanvas";

export type EditorTool =
  | "select"
  | "hand"
  | "editText"
  | "text"
  | "rect"
  | "square"
  | "roundRect"
  | "ellipse"
  | "circle"
  | "triangle"
  | "star"
  | "hexagon"
  | "bubble"
  | "arrow"
  | "line"
  | "ink"
  | "image"
  | "link"
  | "note"
  | "highlight"
  | "underline"
  | "strikeout"
  | "markupInk"
  | "redact";

type Handle = ResizeHandle;

type DragMode =
  | {
      kind: "move";
      ids: string[];
      starts: Record<string, PdfRect>;
      startCss: { x: number; y: number };
    }
  | {
      kind: "resize";
      index?: ReturnType<typeof dragGuides>;
      id: string;
      handle: Handle;
      startCssRect: { x: number; y: number; w: number; h: number };
      startCss: { x: number; y: number };
      rot: number;
    }
  | {
      kind: "rotate";
      id: string;
      startAngle: number;
      center: { x: number; y: number };
      startPointerAngle: number;
    }
  | { kind: "marquee"; startCss: { x: number; y: number }; additive: boolean }
  | { kind: "create-shape"; shape: ClosedShapeKind; startCss: { x: number; y: number }; lock1to1: boolean }
  | { kind: "create-text"; startCss: { x: number; y: number } }
  | { kind: "create-link"; startCss: { x: number; y: number } }
  | { kind: "create-line"; startCss: { x: number; y: number } }
  | { kind: "create-ink"; points: { x: number; y: number }[] }
  | { kind: "create-markup"; markup: "note" | "highlight" | "underline" | "strikeout"; startCss: { x: number; y: number } }
  | { kind: "create-markup-ink"; points: { x: number; y: number }[] }
  | { kind: "create-redact"; startCss: { x: number; y: number } };

function additiveSelect(e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) {
  return e.shiftKey || e.metaKey || e.ctrlKey;
}

function cssIntersects(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function clientToLocal(
  e: { clientX: number; clientY: number },
  svg: SVGSVGElement,
): { x: number; y: number } {
  const rect = svg.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

export function EditorOverlay({
  canvas,
  artwork,
  surface,
  onLeave,
  layout,
  objects,
  baked,
  selectedIds,
  pageIndex,
  tool,
  onSelect,
  onClearSelection,
  onBeginGesture,
  onEndGesture,
  onUpdateRect,
  onUpdateRotate,
  onCreateShape,
  onCreateText,
  onCreateLink,
  onCreateLine,
  onCreateInk,
  onCreateNote,
  onCreateHighlight,
  onCreateUnderline,
  onCreateStrikeout,
  onCreateMarkupInk,
  onCreateRedact,
  onRequestImage,
  onActivateText,
  pickColor,
  onPickColor,
  onPickHover,
  createStyle,
}: {
  canvas?: SourceCanvas;
  artwork?: React.ReactNode;
  surface: HTMLCanvasElement | null;
  onLeave: () => void;
  layout: PageLayout;
  objects: EditObject[];
  /** Already drawn in the PDF proof. Keep SVG hit targets and selection handles. */
  baked?: ReadonlySet<string>;
  selectedIds: string[];
  pageIndex: number;
  tool: EditorTool;
  onSelect: (ids: string[]) => void;
  onClearSelection: () => void;
  onBeginGesture: () => void;
  onEndGesture: () => void;
  onUpdateRect: (id: string, rect: PdfRect) => void;
  onUpdateRotate: (id: string, deg: number) => void;
  onCreateShape: (kind: ClosedShapeKind, rect: PdfRect, keepAspect?: boolean) => void;
  onCreateText: (rect: PdfRect) => void;
  onCreateLink: (rect: PdfRect) => void;
  onCreateLine: (a: Point, b: Point) => void;
  onCreateInk: (points: Point[]) => void;
  onCreateNote: (rect: PdfRect) => void;
  onCreateHighlight: (rect: PdfRect) => void;
  onCreateUnderline: (rect: PdfRect) => void;
  onCreateStrikeout: (rect: PdfRect) => void;
  onCreateMarkupInk: (strokes: Point[][]) => void;
  onCreateRedact: (rect: PdfRect) => void;
  onRequestImage: (atCss: { x: number; y: number }) => void;
  onActivateText: (id: string) => void;
  /** When set, the next click samples a page color instead of editing. */
  pickColor?: boolean;
  onPickColor?: (css: { x: number; y: number }) => void;
  onPickHover?: (pos: { x: number; y: number } | null) => void;
  /** Fill/stroke used while rubber-banding a new shape. */
  createStyle?: ShapeStyle;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<DragMode | null>(null);
  const gesture = useCanvasDrag(canvas, layout);
  const [resizeGuides, setResizeGuides] = useState<Guide[]>([]);
  const [draft, setDraft] = useState<{
    kind: "box" | "shape" | "line" | "ink";
    start: { x: number; y: number };
    cur: { x: number; y: number };
    points?: { x: number; y: number }[];
    shape?: ClosedShapeKind;
  } | null>(null);
  const style: ShapeStyle = createStyle ?? {};

  const mapping = makeMapping(layout.geometry, layout.cssWidth, layout.cssHeight);
  // Text changes (sourceText) are drawn by the Edit text layer, never here: no box,
  // no handles, never hit by the marquee.
  const pageObjects = objects.filter(
    (o) => o.pageIndex === pageIndex && o.kind !== "sourceText" && o.kind !== "sourceImage" && o.kind !== "sourcePaint",
  );
  // In Edit text mode the overlay is inert: stamps stay visible, the text layer takes the pointer.
  const inert = tool === "hand" || tool === "editText";

  const onPointerDownBg = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const svg = svgRef.current;
    if (!svg) return;
    const local = clientToLocal(e, svg);

    if (pickColor) {
      onPickColor?.(local);
      e.preventDefault();
      return;
    }
    if (inert) return;

    if (tool === "image") {
      onRequestImage(local);
      return;
    }
    if (tool === "select") {
      dragRef.current = { kind: "marquee", startCss: local, additive: additiveSelect(e) };
      setDraft({ kind: "box", start: local, cur: local });
      svg.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }
    const shapeKind = shapeKindForTool(tool);
    if (shapeKind) {
      dragRef.current = {
        kind: "create-shape",
        shape: shapeKind,
        startCss: local,
        lock1to1: toolForces1to1(tool),
      };
      setDraft({ kind: "shape", shape: shapeKind, start: local, cur: local });
    } else if (tool === "text") {
      dragRef.current = { kind: "create-text", startCss: local };
      setDraft({ kind: "box", start: local, cur: local });
    } else if (tool === "link") {
      dragRef.current = { kind: "create-link", startCss: local };
      setDraft({ kind: "box", start: local, cur: local });
    } else if (tool === "line") {
      dragRef.current = { kind: "create-line", startCss: local };
      setDraft({ kind: "line", start: local, cur: local });
    } else if (tool === "ink") {
      dragRef.current = { kind: "create-ink", points: [local] };
      setDraft({ kind: "ink", start: local, cur: local, points: [local] });
    } else if (tool === "note" || tool === "highlight" || tool === "underline" || tool === "strikeout") {
      dragRef.current = { kind: "create-markup", markup: tool, startCss: local };
      setDraft({ kind: "box", start: local, cur: local });
    } else if (tool === "markupInk") {
      dragRef.current = { kind: "create-markup-ink", points: [local] };
      setDraft({ kind: "ink", start: local, cur: local, points: [local] });
    } else if (tool === "redact") {
      dragRef.current = { kind: "create-redact", startCss: local };
      setDraft({ kind: "box", start: local, cur: local });
    }
    svg.setPointerCapture(e.pointerId);
    e.preventDefault();
  };

  const onPointerDownObject = (e: React.PointerEvent, obj: EditObject) => {
    if (e.button !== 0) return;
    const svg = svgRef.current;
    if (!svg) return;
    if (inert) return;
    // Create tools (square, text, ink, …) must start a new object even if the
    // pointer is over an existing one — don't steal the event from the page.
    if (!pickColor && tool !== "select") return;
    e.stopPropagation();
    if (pickColor) {
      onPickColor?.(clientToLocal(e, svg));
      return;
    }
    if (obj.locked) return;
    if (canvas) {
      svg.focus({ preventScroll: true });
      gesture.start(e, addedItem(obj));
      return;
    }
    if (additiveSelect(e)) {
      const next = selectedIds.includes(obj.id)
        ? selectedIds.filter((id) => id !== obj.id)
        : [...selectedIds, obj.id];
      onSelect(next);
      return;
    }
    const movingIds = selectedIds.includes(obj.id) ? selectedIds : [obj.id];
    if (!selectedIds.includes(obj.id)) onSelect([obj.id]);
    if (tool !== "select") return;
    const local = clientToLocal(e, svg);
    const starts: Record<string, PdfRect> = {};
    for (const id of movingIds) {
      const o = objects.find((x) => x.id === id);
      if (o) starts[id] = { ...o.rect };
    }
    onBeginGesture();
    dragRef.current = { kind: "move", ids: movingIds, starts, startCss: local };
    svg.setPointerCapture(e.pointerId);
  };

  const onPointerDownHandle = (e: React.PointerEvent, obj: EditObject, handle: Handle) => {
    if (e.button !== 0) return;
    if (tool !== "select") return;
    e.stopPropagation();
    const svg = svgRef.current;
    if (!svg) return;
    onSelect([obj.id]);
    const local = clientToLocal(e, svg);
    const box = pdfRectToViewport(obj.rect, mapping);
    onBeginGesture();
    dragRef.current = {
      kind: "resize",
      index: canvas && !obj.objectRotate ? dragGuides(canvas, layout, [addedItem(obj)]) : null,
      id: obj.id,
      handle,
      startCssRect: box,
      startCss: local,
      rot: obj.objectRotate ?? 0,
    };
    svg.setPointerCapture(e.pointerId);
  };

  const onPointerDownRotate = (e: React.PointerEvent, obj: EditObject) => {
    if (e.button !== 0) return;
    if (tool !== "select") return;
    e.stopPropagation();
    const svg = svgRef.current;
    if (!svg) return;
    onSelect([obj.id]);
    const local = clientToLocal(e, svg);
    const box = pdfRectToViewport(obj.rect, mapping);
    const center = cssCenter(box);
    onBeginGesture();
    dragRef.current = {
      kind: "rotate",
      id: obj.id,
      startAngle: obj.objectRotate ?? 0,
      center,
      startPointerAngle: pointerAngleDeg(local, center),
    };
    svg.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    gesture.update(e);
    if (pickColor) {
      onPickHover?.({ x: e.clientX, y: e.clientY });
    }
    const drag = dragRef.current;
    const svg = svgRef.current;
    if (!drag || !svg) return;
    const local = clientToLocal(e, svg);

    if (drag.kind === "create-shape") {
      if (drag.lock1to1 || e.shiftKey) {
        const box = constrainCssBox1to1(drag.startCss, local);
        setDraft({
          kind: "shape",
          shape: drag.shape,
          start: { x: box.x, y: box.y },
          cur: { x: box.x + box.w, y: box.y + box.h },
        });
      } else {
        setDraft({ kind: "shape", shape: drag.shape, start: drag.startCss, cur: local });
      }
      return;
    }
    if (
      drag.kind === "create-text" ||
      drag.kind === "create-link" ||
      drag.kind === "create-markup" ||
      drag.kind === "create-redact" ||
      drag.kind === "marquee"
    ) {
      setDraft({ kind: "box", start: drag.startCss, cur: local });
      return;
    }
    if (drag.kind === "create-line") {
      setDraft({ kind: "line", start: drag.startCss, cur: local });
      return;
    }
    if (drag.kind === "create-ink" || drag.kind === "create-markup-ink") {
      const pts = [...drag.points, local];
      drag.points = pts;
      setDraft({ kind: "ink", start: pts[0], cur: local, points: pts });
      return;
    }

    if (drag.kind === "move") {
      const startPt = viewportToPdf(drag.startCss, mapping);
      const curPt = viewportToPdf(local, mapping);
      const dx = curPt.x - startPt.x;
      const dy = curPt.y - startPt.y;
      const fromStarts = objects.map((o) => {
        const start = drag.starts[o.id];
        return start ? ({ ...o, rect: { ...start } } as EditObject) : o;
      });
      const moved = moveSelectedRects(fromStarts, drag.ids, pageIndex, dx, dy);
      for (const o of moved) {
        const start = drag.starts[o.id];
        if (!start) continue;
        if (o.rect.x === start.x && o.rect.y === start.y) continue;
        onUpdateRect(o.id, o.rect);
      }
      return;
    }

    if (drag.kind === "rotate") {
      const delta = pointerAngleDeg(local, drag.center) - drag.startPointerAngle;
      let deg = drag.startAngle + delta;
      if (e.shiftKey) deg = snapDeg(deg);
      onUpdateRotate(drag.id, normalizeDeg(deg));
      return;
    }

    const obj = objects.find((o) => o.id === drag.id);
    const lock = obj ? aspectLocked(obj, e.shiftKey) : false;
    const page = { w: layout.cssWidth, h: layout.cssHeight };
    const size = displayedSize(layout.geometry);
    const minimum = Math.max(page.w / size.w, page.h / size.h);
    const nextCss = resizeFromHandle(drag.startCssRect, drag.handle,
      local.x - drag.startCss.x, local.y - drag.startCss.y, lock, page, minimum, drag.rot);
    const snapped = snapSize(e.altKey ? null : drag.index ?? null, nextCss, drag.handle, lock,
      page, minimum, drag.startCssRect);
    setResizeGuides(snapped.guides);
    onUpdateRect(drag.id, viewportRectFromCss(snapped.box, mapping));
  };

  const onPointerUp = (e: React.PointerEvent) => {
    gesture.end(e, e.type === "pointercancel");
    const drag = dragRef.current;
    const svg = svgRef.current;
    if (!drag || !svg) return;
    if (drag.kind === "resize") setResizeGuides([]);
    try {
      svg.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const local = clientToLocal(e, svg);

    if (drag.kind === "marquee") {
      const box = cssBoxFromPoints(drag.startCss, local);
      setDraft(null);
      dragRef.current = null;
      if (box.w < 3 && box.h < 3) {
        if (!drag.additive) onClearSelection();
        return;
      }
      const hit = pageObjects
        .filter((o) => !o.locked && cssIntersects(box, pdfRectToViewport(o.rect, mapping)))
        .map((o) => o.id);
      if (canvas && marquee(canvas, layout, box, drag.additive, hit)) return;
      if (drag.additive) {
        const set = new Set(selectedIds);
        for (const id of hit) set.add(id);
        onSelect([...set]);
      } else {
        onSelect(hit);
      }
      return;
    }
    if (drag.kind === "create-markup") {
      const box = cssBoxFromPoints(drag.startCss, local);
      setDraft(null);
      dragRef.current = null;
      const click = box.w < 4 || box.h < 4;
      const fallback = click
        ? {
            x: drag.startCss.x,
            y: drag.startCss.y,
            w: drag.markup === "note" ? 28 : 160,
            h: drag.markup === "note" ? 28 : drag.markup === "highlight" ? 18 : 12,
          }
        : box;
      const pdf = viewportRectFromCss(fallback, mapping);
      if (drag.markup === "note") onCreateNote(pdf);
      else if (drag.markup === "highlight") onCreateHighlight(pdf);
      else if (drag.markup === "underline") onCreateUnderline(pdf);
      else onCreateStrikeout(pdf);
      return;
    }
    if (
      drag.kind === "create-shape" ||
      drag.kind === "create-text" ||
      drag.kind === "create-link" ||
      drag.kind === "create-redact"
    ) {
      const lock1to1 = drag.kind === "create-shape" && (drag.lock1to1 || e.shiftKey);
      const box = lock1to1 ? constrainCssBox1to1(drag.startCss, local) : cssBoxFromPoints(drag.startCss, local);
      setDraft(null);
      dragRef.current = null;
      const click = box.w < 4 || box.h < 4;
      const fallback = click
        ? {
            x: drag.startCss.x,
            y: drag.startCss.y,
            w: drag.kind === "create-text" ? 160 : lock1to1 ? 120 : 160,
            h: drag.kind === "create-text" ? 36 : lock1to1 ? 120 : 80,
          }
        : box;
      const pdf = viewportRectFromCss(fallback, mapping);
      if (drag.kind === "create-text") onCreateText(pdf);
      else if (drag.kind === "create-link") onCreateLink(pdf);
      else if (drag.kind === "create-redact") onCreateRedact(pdf);
      else onCreateShape(drag.shape, pdf, drag.lock1to1 || undefined);
      return;
    }
    if (drag.kind === "create-line") {
      setDraft(null);
      dragRef.current = null;
      onCreateLine(viewportToPdf(drag.startCss, mapping), viewportToPdf(local, mapping));
      return;
    }
    if (drag.kind === "create-ink") {
      setDraft(null);
      dragRef.current = null;
      const pts = drag.points.map((p) => viewportToPdf(p, mapping));
      onCreateInk(pts);
      return;
    }
    if (drag.kind === "create-markup-ink") {
      setDraft(null);
      dragRef.current = null;
      const pts = drag.points.map((p) => viewportToPdf(p, mapping));
      onCreateMarkupInk([pts]);
      return;
    }

    dragRef.current = null;
    onEndGesture();
  };

  const cursor = pickColor
    ? "none"
    : tool === "hand"
      ? "grab"
      : tool === "select" || tool === "editText"
        ? "default"
        : "crosshair";
  const objectsInteractive = tool === "select" || !!pickColor;
  const shapeDraftCss =
    draft?.kind === "shape" && draft.shape ? cssBoxFromPoints(draft.start, draft.cur) : null;

  const placed: { below: number; node: React.ReactElement }[] = [];
  const foreground = pageObjects.map((obj) => {
    const node = (
        <g key={obj.id} data-canvas-key={addedKey(obj.id)} className={obj.locked ? "sc-object-locked" : undefined} onDoubleClick={(e) => {
          // PointerDown.detail is zero in WebKit/Chromium. Wait for the real
          // double-click, after pointer capture and selection have settled.
          if (tool !== "select" || pickColor || obj.locked || additiveSelect(e) ||
            selectedIds.length !== 1 || selectedIds[0] !== obj.id ||
            (canvas && (canvas.chosen.length !== 1 || canvas.canUngroup))) return;
          e.stopPropagation();
          if (obj.kind === "text") onActivateText(obj.id);
          if (obj.kind === "image" && canvas?.picture?.kind === "placed" &&
            canvas.picture.edit.id === obj.id) canvas.startCrop(layout.geometry);
        }} transform={gesture.offset && selectedIds.includes(obj.id)
          ? `translate(${gesture.offset.x} ${gesture.offset.y})` : undefined}>
        <ObjectShape
          obj={obj}
          baked={baked?.has(obj.id)}
          mapping={mapping}
          selected={!canvas?.crop && selectedIds.includes(obj.id)}
          selectedCount={canvas?.chosen.length ?? selectedIds.length}
          interactive={objectsInteractive}
          onPointerDownObject={onPointerDownObject}
          onPointerDownHandle={onPointerDownHandle}
          onPointerDownRotate={onPointerDownRotate}
        />
        </g>
    );
    if (canvas && obj.layerSlot && !canvas.crop && !canvas.draft) {
      placed.push({ below: obj.layerSlot.below, node });
      return null;
    }
    return node;
  });

  return (
    <svg
      ref={svgRef}
      className={`pdf-editor__overlay${pickColor ? " is-eyedrop" : ""}${tool === "hand" ? " is-hand" : ""}${tool === "editText" ? " is-inert" : ""}`}
      width={layout.cssWidth}
      height={layout.cssHeight}
      role="group"
      aria-label="Page editor overlay"
      tabIndex={-1}
      style={{ cursor }}
      onPointerDown={onPointerDownBg}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onLostPointerCapture={(e) => gesture.end(e, true)}
      onPointerLeave={() => onPickHover?.(null)}
    >
      <defs>
        <pattern
          id="offpdf-redact-hatch"
          width="8"
          height="8"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect width="8" height="8" fill="rgba(185,28,28,0.08)" />
          <line x1="0" y1="0" x2="0" y2="8" stroke="rgba(185,28,28,0.45)" strokeWidth="2.5" />
        </pattern>
      </defs>
      <rect x={0} y={0} width={layout.cssWidth} height={layout.cssHeight} fill="transparent" />
      {canvas && <SourceCanvasLayer canvas={canvas} layout={layout} surface={surface}
        onLeave={onLeave} gesture={gesture} placed={placed} />}
      {/* Keep the same SVG mounted through the first drag. Added foreground
          objects take priority over the generous hit areas of thin rules. */}
      {artwork}
      {foreground}
      {canvas && <SelectionFeedback canvas={canvas} layout={layout} offset={gesture.offset}
        guides={gesture.offset?.guides ?? resizeGuides} />}

      {draft?.kind === "box" && (
        <rect
          x={Math.min(draft.start.x, draft.cur.x)}
          y={Math.min(draft.start.y, draft.cur.y)}
          width={Math.abs(draft.cur.x - draft.start.x)}
          height={Math.abs(draft.cur.y - draft.start.y)}
          fill={tool === "redact" ? "url(#offpdf-redact-hatch)" : "rgba(37,99,235,0.12)"}
          stroke={tool === "redact" ? "#b91c1c" : "#2563eb"}
          strokeDasharray={tool === "redact" ? undefined : "4 3"}
          strokeWidth={tool === "redact" ? 2 : 1}
          pointerEvents="none"
        />
      )}
      {draft?.kind === "shape" && draft.shape && shapeDraftCss && (shapeDraftCss.w >= 2 || shapeDraftCss.h >= 2) && (
        <g opacity={style.opacity ?? 1} pointerEvents="none">
          <ClosedShapeSvg
            kind={draft.shape}
            css={shapeDraftCss}
            fill={isNoneFill(style.fill) ? "transparent" : (style.fill ?? "#111827")}
            stroke={style.stroke ?? "#111827"}
            strokeWidth={style.strokeWidth ?? 1.5}
            locked
            interactive={false}
            onPointerDown={() => {}}
          />
        </g>
      )}
      {draft?.kind === "line" && (
        <line
          x1={draft.start.x}
          y1={draft.start.y}
          x2={draft.cur.x}
          y2={draft.cur.y}
          stroke={style.stroke ?? "#111827"}
          strokeWidth={style.strokeWidth ?? 2}
          pointerEvents="none"
        />
      )}
      {draft?.kind === "ink" && draft.points && draft.points.length > 1 && (
        <polyline
          points={draft.points.map((p) => `${p.x},${p.y}`).join(" ")}
          fill="none"
          stroke={style.stroke ?? "#111827"}
          strokeWidth={style.strokeWidth ?? 2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          pointerEvents="none"
        />
      )}
    </svg>
  );
}

function viewportRectFromCss(
  css: { x: number; y: number; w: number; h: number },
  mapping: ViewportMapping,
): PdfRect {
  const corners = [
    { x: css.x, y: css.y },
    { x: css.x + css.w, y: css.y },
    { x: css.x + css.w, y: css.y + css.h },
    { x: css.x, y: css.y + css.h },
  ].map((p) => viewportToPdf(p, mapping));
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    w: Math.max(...xs) - Math.min(...xs),
    h: Math.max(...ys) - Math.min(...ys),
  };
}
