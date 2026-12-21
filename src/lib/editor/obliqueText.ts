import { pdfToViewport, type ViewportMapping } from "./coords";
import { lineDirection, lineText, type Line, type Paragraph } from "./sourceBlocks";
import type { PdfRect, Point } from "./types";

/** CSS-space axes of a native line. A box enclosing a diagonal caption can
 * cover other lines (or much of the page); never use its empty corners as ink. */
export interface LineFrame {
  center: Point;
  along: Point;
  down: Point;
  w: number;
  h: number;
}

export function obliqueFrame(line: Line, mapping: ViewportMapping,
  rect: PdfRect = line.edit?.rect ?? line.run.rect): LineFrame | null {
  const { run, edit } = line;
  const { x, y } = lineDirection(line);
  if (!run.editable || Math.min(Math.abs(x), Math.abs(y)) < 1e-5 || !lineText(line)) return null;
  const size = run.metrics?.effectiveSize ?? 12;
  const height = (run.ascent + Math.abs(run.descent)) * (edit?.style.sizePt ?? size) / size;
  // Native rect is the union of rotated em boxes. Project its dimensions
  // back along the baseline, subtracting the projected em height. Unlike
  // inverting the two extents, this also works at exactly 45 degrees.
  const width = Math.abs(x) * rect.w + Math.abs(y) * rect.h - 2 * Math.abs(x * y) * height;
  if (!(width > 0 && height > 0)) return null;
  const middle = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  const center = pdfToViewport(middle, mapping);
  function axis(dx: number, dy: number) {
    const p = pdfToViewport({ x: middle.x + dx, y: middle.y + dy }, mapping);
    const length = Math.hypot(p.x - center.x, p.y - center.y);
    return { unit: { x: (p.x - center.x) / length, y: (p.y - center.y) / length }, length };
  }
  const u = axis(x * width, y * width), v = axis(y * height, -x * height);
  if (!(u.length > 0 && v.length > 0 && Number.isFinite(u.length + v.length))) return null;
  return { center, along: u.unit, down: v.unit, w: u.length, h: v.length };
}

export function insideLine({ center, along: u, down: v, w, h }: LineFrame, point: Point, minHeight: number) {
  const x = point.x - center.x, y = point.y - center.y;
  // Mapping can have slightly different horizontal and vertical scales.
  const det = Math.abs(u.x * v.y - u.y * v.x);
  return Math.abs(x * v.y - y * v.x) <= det * w / 2 &&
    Math.abs(y * u.x - x * u.y) <= det * Math.max(h, minHeight) / 2;
}

export function obliqueOutlines(block: Paragraph, mapping: ViewportMapping, pad = 0): Point[][] | undefined {
  const outlines: Point[][] = [];
  for (const line of block.lines) {
    if (!lineText(line)) continue;
    const frame = obliqueFrame(line, mapping);
    if (!frame) return undefined;
    const { center, along, down, w, h } = frame;
    const a = w / 2 + pad, b = h / 2 + pad;
    outlines.push([[-a, -b], [a, -b], [a, b], [-a, b]].map(([s, t]) => ({
      x: center.x + along.x * s + down.x * t, y: center.y + along.y * s + down.y * t,
    })));
  }
  return outlines.length ? outlines : undefined;
}
