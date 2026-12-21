import { Icon } from "@/components/ui/Icon";
import type { CssRect } from "@/lib/editor";
import { SnapLines } from "./SourceCanvasLayer";
import type { useParagraphHandles } from "./useParagraphHandles";

const inside = (point: number, max: number, inset: number) => Math.max(inset, Math.min(point, max - inset));

export function ParagraphHandles({ controls, box, error, rows, finish, cancel, canApply }: {
  controls: ReturnType<typeof useParagraphHandles>; box: CssRect; error?: string; rows: number;
  finish: () => void; cancel: () => void; canApply: boolean;
}) {
  const { axis, bindings, feedback, page } = controls;
  const frame = feedback && error ? feedback.box : box;
  const horizontal = axis?.axis === "x";
  const center = frame.x + frame.w / 2;
  // At the top of a page, prefer the side over covering the next line.
  const above = frame.y >= 46;
  const side = above ? null : page.w - frame.x - frame.w >= 118 ? "right" : frame.x >= 118 ? "left" : null;
  const barX = side === "right" ? frame.x + frame.w + 66 : side ? frame.x - 66 : center;
  const barY = inside(above ? frame.y - 44 : side ? frame.y : frame.y + frame.h + 14, page.h - 30, 3);
  const meterX = side === "right" ? frame.x + frame.w + 104 : side ? frame.x - 104 : center;
  const meterY = above && frame.y + frame.h + 36 <= page.h ? frame.y + frame.h + 11 :
    above ? barY - 29 : barY + 35;
  const measuring = feedback?.guides.some((guide) => guide.axis === "y" && guide.spacing);
  return <div className="sc-frame-tools" data-source-text="" role="group" aria-label="Paragraph box">
    {feedback && <svg className="sc-frame-guides" width={page.w} height={page.h} aria-hidden="true">
      <SnapLines guides={feedback.guides} width={page.w} height={page.h} sx={controls.sx} sy={controls.sy} />
      {error && <rect x={frame.x} y={frame.y} width={frame.w} height={frame.h}
        fill="none" stroke="#c33933" strokeWidth={1.5} strokeDasharray="4 3" />}
    </svg>}
    <div className="sc-frame-bar" style={{ left: inside(barX, page.w, 51), top: barY, opacity: measuring ? 0 : 1 }}>
      <button type="button" {...bindings("move")} className="sc-frame-move" aria-label="Move paragraph"
        title="Drag to move · Shift locks direction · Arrow keys for fine adjustments">
        <Icon name="grip" size={18} />
      </button>
      <button type="button" aria-label="Apply paragraph changes" title="Apply (⌘ / Ctrl + Enter)"
        className="sc-frame-apply" disabled={!canApply || !!feedback} onClick={finish}>
        <Icon name="check" size={16} />
      </button>
      <button type="button" aria-label="Cancel paragraph changes" title="Cancel (Esc)"
        disabled={!!feedback} onClick={cancel}><Icon name="x" size={15} /></button>
    </div>
    {axis && (["low", "high"] as const).map((grip) => {
      const high = grip === "high";
      const edge = horizontal ? high ? "right" : "left" : high ? "bottom" : "top";
      return <button type="button" key={grip} {...bindings(grip)}
        className={"sc-frame-edge is-" + axis.axis} aria-label={"Resize paragraph from " + edge}
        title="Drag to reflow · Alt / Option turns off snapping" style={{
          left: inside(horizontal ? frame.x + (high ? frame.w + 5 : -5) : center, page.w, horizontal ? -4 : 13),
          top: inside(horizontal ? frame.y + frame.h / 2 : frame.y + (high ? frame.h + 5 : -5), page.h, horizontal ? 13 : -4),
        }} />;
    })}
    {feedback && !measuring && <div className={"sc-frame-meter" + (error ? " is-error" : "")} aria-hidden="true"
      style={{ left: inside(meterX, page.w, 92), top: inside(meterY, page.h - 24, 2) }}>
      {feedback.label}{error ? " · Doesn’t fit" : feedback.moving ? "" : " · " + rows + (rows === 1 ? " line" : " lines")}
    </div>}
  </div>;
}
