import { useLayoutEffect, useRef, type PointerEvent } from "react";
import { displayedSize, makeMapping, pdfRectToViewport } from "@/lib/editor/coords";
import type { PageLayout } from "../PageSurface";
import { dragCrop, type CropDraft, type CropHandle } from "./pictureCrop";
import { pictureAngle, rotateOffset } from "./pictureGeometry";
import type { SourceCanvas } from "./useSourceCanvas";

const handles: CropHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
type Drag = { pointer: number; x: number; y: number; handle: CropHandle; start: CropDraft };

export function PictureCropOverlay({ canvas, layout }: { canvas: SourceCanvas; layout: PageLayout }) {
  const { crop, pending } = canvas;
  const drag = useRef<Drag | null>(null);
  const { geometry, cssWidth, cssHeight } = layout;
  useLayoutEffect(() => {
    const clear = () => { drag.current = null; };
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("blur", clear);
      clear();
    };
  }, [crop?.picture, cssWidth, cssHeight]);
  if (!crop) return null;
  const frame = pdfRectToViewport(crop.picture.rect, makeMapping(geometry, cssWidth, cssHeight));
  const angle = pictureAngle(crop.picture);
  const cx = frame.x + frame.w / 2, cy = frame.y + frame.h / 2;
  const x = frame.x + crop.region.x * frame.w, y = frame.y + crop.region.y * frame.h;
  const w = crop.region.w * frame.w, h = crop.region.h * frame.h;
  const corners = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map(([a, b]) => {
    const p = rotateOffset(a - cx, b - cy, angle);
    return { x: cx + p.x, y: cy + p.y };
  });
  const labelX = (corners[0].x + corners[2].x) / 2;
  const labelY = Math.min(...corners.map((p) => p.y));
  // At low zoom a fixed 20 px target can cover its neighbors or the entire
  // draggable center. Keep all three hit regions distinct along each axis.
  const hitW = Math.min(20, w / 3), hitH = Math.min(20, h / 3);
  const size = displayedSize(geometry), unit = geometry.userUnit ?? 1;
  const caption = Math.round(w * size.w * unit / cssWidth) + " × " + Math.round(h * size.h * unit / cssHeight) + " pt";
  const update = (e: PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId || pending || !frame.w || !frame.h) return;
    const delta = rotateOffset(e.clientX - d.x, e.clientY - d.y, -angle);
    canvas.cropRegion(dragCrop(d.start, d.handle, delta.x / frame.w, delta.y / frame.h));
  };
  return (
    <svg className="sc-crop-overlay" data-source-text="" width={cssWidth} height={cssHeight}
      aria-label="Image crop area" role="group" onPointerDown={(e) => {
        e.stopPropagation();
        if (pending || e.button !== 0 || drag.current) return;
        const handle = (e.target as SVGElement).dataset.cropHandle as CropHandle | undefined;
        if (!handle) return;
        e.preventDefault();
        drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, handle, start: crop };
        e.currentTarget.setPointerCapture?.(e.pointerId);
      }}
      onPointerMove={update}
      onPointerUp={(e) => {
        if (drag.current?.pointer !== e.pointerId) return;
        update(e);
        drag.current = null;
      }}
      onPointerCancel={(e) => {
        if (drag.current?.pointer !== e.pointerId) return;
        canvas.cropRegion(drag.current.start.region);
        drag.current = null;
      }}
      onLostPointerCapture={(e) => { if (drag.current?.pointer === e.pointerId) drag.current = null; }}>
      <path fill="#10182a" fillOpacity=".18" fillRule="evenodd"
        d={`M0 0h${cssWidth}v${cssHeight}H0Z M${corners.map((p) => p.x + " " + p.y).join("L")}Z`} />
      <g transform={`rotate(${angle} ${cx} ${cy})`}>
      <path fill="#10182a" fillOpacity=".48" fillRule="evenodd"
        d={`M${frame.x} ${frame.y}h${frame.w}v${frame.h}H${frame.x}Z M${x} ${y}h${w}v${h}H${x}Z`} />
      <g transform={`translate(${x} ${y})`}>
        <rect width={w} height={h} fill="transparent" stroke="#141b2d" strokeWidth={3}
          data-crop-handle="move" style={{ cursor: "move" }} />
        <g pointerEvents="none" stroke="white" fill="none">
          <rect width={w} height={h} strokeWidth={1.5} />
          {w > 35 && h > 35 && [1, 2].map((n) => (
            <path key={n} className="sc-crop-grid" d={`M${w * n / 3} 0V${h}M0 ${h * n / 3}H${w}`} />
          ))}
        </g>
        {handles.map((handle) => {
          const east = handle.includes("e"), west = handle.includes("w");
          const south = handle.includes("s"), north = handle.includes("n");
          const px = east ? w : west ? 0 : w / 2, py = south ? h : north ? 0 : h / 2;
          const r = Math.min(14, w / 3, h / 3);
          const path = handle.length === 2 ? `M${west ? r : -r} 0H0V${north ? r : -r}` :
            north || south ? `M${-r / 2} 0h${r}` : `M0 ${-r / 2}v${r}`;
          return <g key={handle} transform={`translate(${px} ${py})`}>
            <path pointerEvents="none" d={path} stroke="#151927" strokeWidth={6} fill="none" />
            <path pointerEvents="none" d={path} stroke="#fff" strokeWidth={3} fill="none" />
            <rect x={-hitW / 2} y={-hitH / 2} width={hitW} height={hitH} fill="transparent" data-crop-handle={handle}
              style={{ cursor: handle + "-resize" }} />
          </g>;
        })}
      </g>
      </g>
      <g pointerEvents="none" transform={`translate(${Math.max(2, Math.min(cssWidth - 130, labelX - 64))} ${labelY > 34 ? labelY - 32 : Math.max(2, labelY + 10)})`}>
        <rect width={128} height={23} rx={6} fill="#162035" />
        <text x={64} y={16} textAnchor="middle" fill="white" fontSize={12}>{caption}</text>
      </g>
    </svg>
  );
}
