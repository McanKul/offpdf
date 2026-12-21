import { useRef, type MouseEvent, type ReactNode } from "react";
import { pdfToViewport, viewportToPdf, pdfRectToViewport, type ViewportMapping, type PdfRect, type Point } from "@/lib/editor";
import { caretPoint, paragraphHit, type CaretRow } from "@/lib/editor/paragraphCaret";

export interface TextRange { anchor: number; head: number }

/** The temporary ink is replaced by the real PDF as soon as that proof is on screen. */
export function ParagraphSelection({ rows, rect, mapping, range, select, focus, busy, invalid, ink, masks, outlines }: {
  rows: CaretRow[];
  rect: PdfRect;
  mapping: ViewportMapping;
  range: TextRange;
  select: (anchor: number, head: number, word?: boolean) => void;
  focus: boolean;
  busy: boolean;
  invalid: boolean;
  ink?: ReactNode;
  masks: PdfRect[];
  outlines?: Point[][];
}) {
  const drag = useRef<{ pointer: number; anchor: number } | null>(null);
  const box = pdfRectToViewport(rect, mapping);
  const from = Math.min(range.anchor, range.head), to = Math.max(range.anchor, range.head);
  const hit = (e: MouseEvent<SVGSVGElement>) => {
    const b = e.currentTarget.getBoundingClientRect();
    if (!b.width || !b.height || invalid) return null;
    return paragraphHit(rows, viewportToPdf({
      x: (e.clientX - b.left) * mapping.cssWidth / b.width,
      y: (e.clientY - b.top) * mapping.cssHeight / b.height,
    }, mapping));
  };
  let caret = false;
  return <svg data-source-text="" className="sc-cursor" width={mapping.cssWidth} height={mapping.cssHeight}
    aria-hidden="true" onPointerDown={(e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const index = hit(e);
      if (index === null) return;
      const anchor = e.shiftKey ? range.anchor : index;
      select(anchor, index);
      drag.current = { pointer: e.pointerId, anchor };
      e.currentTarget.setPointerCapture(e.pointerId);
    }} onDoubleClick={(e) => {
      e.preventDefault();
      e.stopPropagation();
      const index = hit(e);
      if (index !== null) select(index, index, true);
    }} onPointerMove={(e) => {
      if (drag.current?.pointer !== e.pointerId) return;
      const index = hit(e);
      if (index !== null) select(drag.current.anchor, index);
    }} onLostPointerCapture={() => { drag.current = null; }}>
    {ink && <g className="sc-draft-ink" pointerEvents="none">
      {masks.map((r, i) => {
        const old = pdfRectToViewport(r, mapping);
        return <rect key={i} x={old.x - 1} y={old.y - 1} width={old.w + 2} height={old.h + 2} fill="#fff" />;
      })}
      {ink}
    </g>}
    <g fill="transparent" stroke={invalid ? "var(--danger)" : "#2767ed"} strokeDasharray={busy ? "4 3" : undefined}>
      {outlines ? outlines.map((points, i) => <polygon key={i} className="sc-cursor-frame"
        points={points.map((p) => p.x + "," + p.y).join(" ")} />) :
        <rect className="sc-cursor-frame" x={box.x - 4} y={box.y - 4} width={Math.max(8, box.w) + 8}
          height={box.h + 8} rx={3} />}
    </g>
    {focus && !invalid && rows.map((row, i) => {
      const { indices, ascent, descent } = row;
      if (indices[0] > to || indices[indices.length - 1] < from) return null;
      const first = indices.findIndex((n) => n >= from);
      const end = indices.findIndex((n) => n >= to);
      const last = end === -1 ? indices.length - 1 : end;
      const point = (k: number, rise: number) => pdfToViewport(caretPoint(row, k, rise), mapping);
      const a = point(first, ascent), b = point(first, -descent);
      if (from === to && !caret) {
        caret = true;
        return <line key={i + ":" + from} className="sc-insertion" x1={a.x} y1={a.y} x2={b.x} y2={b.y} />;
      }
      if (last <= first) return null;
      return <polygon key={i} fill="#367df3" fillOpacity={0.3}
        points={[a, b, point(last, -descent), point(last, ascent)].map((p) => p.x + "," + p.y).join(" ")} />;
    })}
  </svg>;
}
