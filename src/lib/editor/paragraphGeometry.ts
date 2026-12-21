import { displayedSize, pdfToViewport, viewportToPdf, type CssRect, type ViewportMapping } from "./coords";
import { snapColumn } from "./smartGuides";
import type { Paragraph } from "./sourceBlocks";

export function columnAxis(block: Paragraph, mapping: ViewportMapping) {
  const { dir, origin } = block.lines[0].run;
  const a = pdfToViewport(origin, mapping);
  const b = pdfToViewport({ x: origin.x + dir.x, y: origin.y + dir.y }, mapping);
  const dx = b.x - a.x, dy = b.y - a.y;
  if (Math.abs(dy) <= Math.abs(dx) * 0.001 && dx) return { axis: "x" as const, forward: dx > 0 };
  if (Math.abs(dx) <= Math.abs(dy) * 0.001 && dy) return { axis: "y" as const, forward: dy > 0 };
  return null;
}

export function pdfDragDelta(mapping: ViewportMapping, x: number, y: number) {
  const a = viewportToPdf({ x: 0, y: 0 }, mapping);
  const b = viewportToPdf({ x, y }, mapping);
  return { x: b.x - a.x, y: b.y - a.y };
}

/** Moving the start edge also translates the baselines. The other edge must
 * stay anchored, even for reversed text and quarter-rotated pages. */
export function resizeColumn(block: Paragraph, mapping: ViewportMapping,
  index: Parameters<typeof snapColumn>[0], box: CssRect,
  edge: { axis: "x" | "y"; forward: boolean; low: boolean }, dx: number, dy: number) {
  const { axis, forward, low } = edge;
  const horizontal = axis === "x";
  const size = displayedSize(mapping.geometry);
  const scale = horizontal ? mapping.cssWidth / size.w : mapping.cssHeight / size.h;
  const { next, guides, distance } = snapColumn(index, box, axis, low, horizontal ? dx : dy,
    horizontal ? mapping.cssWidth : mapping.cssHeight, 8 * scale);
  const width = (horizontal ? next.w : next.h) / scale;
  const along = low === forward ? (forward ? distance : -distance) / scale : 0;
  const dir = block.lines[0].run.dir;
  return { next, guides, width, delta: { x: along * dir.x, y: along * dir.y } };
}
