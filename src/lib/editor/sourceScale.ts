import type { SourceTextStyle, TextVec } from "../types";
import { blockMove, lineText, type Line, type Paragraph, type SourceBlock } from "./sourceBlocks";
import {
  LETTER_SPACING_MAX_PT, LETTER_SPACING_MIN_PT, normaliseMove, SIZE_MAX_PT, SIZE_MIN_PT,
} from "./sourceText";
import type { ParagraphFrame, PdfRect } from "./types";

export type ScaleAction = { type: "scale"; pivot: TextVec; scale: number };

export function scaledRect(rect: PdfRect, { scale, pivot }: ScaleAction): PdfRect {
  const x = pivot.x + (rect.x - pivot.x) * scale;
  const y = pivot.y + (rect.y - pivot.y) * scale;
  const w = rect.w * scale, h = rect.h * scale;
  if (scale <= 0 || ![scale, x, y, w, h, x + w, y + h].every(Number.isFinite))
    throw new Error("Enter a valid scale.");
  return { x, y, w, h };
}

/** Local paragraph widths are not PDF ink. Transform the entire frame or
 * refuse the gesture; resizing selected lines must not damage a wider frame. */
export function scaleContext(blocks: SourceBlock[], frames: ParagraphFrame[] | undefined, pageIndex: number) {
  const ids = new Set<string>();
  for (const block of blocks) {
    if (block.kind === "image") continue;
    for (const line of block.lines) {
      ids.add(line.run.id);
      if (lineText(line) && (!line.run.style?.sizeChangeable || !line.run.metrics?.effectiveSize))
        return { hint: "A text layer has a fixed font size. You can still move this selection." };
    }
  }
  const selected = [];
  for (const frame of frames ?? []) {
    if (frame.pageIndex !== pageIndex || !frame.members.some((id) => ids.has(id))) continue;
    if (!frame.members.every((id) => ids.has(id)))
      return { hint: "Select the whole paragraph to resize its text box." };
    selected.push(frame);
  }
  return { frames: selected };
}

function fontSize(n: number) {
  if (!Number.isFinite(n) || n < SIZE_MIN_PT || n > SIZE_MAX_PT)
    throw new Error(`Keep all text between ${SIZE_MIN_PT} and ${SIZE_MAX_PT} pt.`);
  return n;
}

function scaledStyle({ run, edit }: Line, scale: number): SourceTextStyle {
  const metrics = run.metrics;
  if (!metrics || !run.style?.sizeChangeable) throw new Error("This font cannot be resized.");
  const current = edit?.style ?? {};
  const sizePt = fontSize((current.sizePt ?? metrics.effectiveSize) * scale);
  const letterSpacingPt = (current.letterSpacingPt ?? metrics.letterSpacingPt) * scale;
  if (!Number.isFinite(letterSpacingPt) || letterSpacingPt < LETTER_SPACING_MIN_PT || letterSpacingPt > LETTER_SPACING_MAX_PT)
    throw new Error("This scale would exceed the letter spacing limit.");
  const style: SourceTextStyle = { ...current, sizePt, letterSpacingPt };
  if (current.lineHeightPt !== undefined) {
    const leading = current.lineHeightPt * scale;
    if (!Number.isFinite(leading) || leading < 1 || leading > 720)
      throw new Error("This scale would exceed the line spacing limit.");
    style.lineHeightPt = leading;
  }
  if (current.spans) style.spans = current.spans.map((span) => span.sizePt === undefined
    ? span : { ...span, sizePt: fontSize(span.sizePt * scale) });
  return style;
}

/** PDF text moves by its baseline origin, not the lower left of its ink.
 * Keep the paragraph's common translation separate from line offsets, so
 * indents, custom leading and rotated baselines survive paragraph detection. */
export function scaleParagraph(block: Paragraph, action: ScaleAction) {
  const { pivot, scale } = action;
  const origin = (block.lines.find(lineText) ?? block.lines[0]).run.origin;
  const previous = blockMove(block);
  const shared = {
    x: (origin.x - pivot.x) * (scale - 1) + scale * (previous?.x ?? 0),
    y: (origin.y - pivot.y) * (scale - 1) + scale * (previous?.y ?? 0),
  };
  return block.lines.map((line) => {
    const { run, edit } = line;
    const x = (run.origin.x - origin.x) * (scale - 1) + scale * (edit?.lineOffset?.x ?? 0);
    const y = (run.origin.y - origin.y) * (scale - 1) + scale * (edit?.lineOffset?.y ?? 0);
    const move = { x: shared.x + x, y: shared.y + y };
    if (![x, y, move.x, move.y].every(Number.isFinite) || Math.max(Math.abs(move.x), Math.abs(move.y)) > 100000)
      throw new Error("This scale would move text too far.");
    const text = lineText(line);
    return {
      move: text ? normaliseMove(move) : undefined,
      offset: normaliseMove({ x, y }),
      style: text ? scaledStyle(line, scale) : { ...edit?.style },
      rect: scaledRect(edit?.rect ?? run.rect, action),
    };
  });
}
