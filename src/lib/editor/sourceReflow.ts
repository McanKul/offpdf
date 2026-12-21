import { isTurnedParagraph } from "./sourceTurn";
import { layoutFlow } from "./paragraphFlow";
import { paragraphStops } from "./paragraphCaret";
import { draftMarks } from "./inlineStyle";
import type { InlineTextStyle, TextFont, TextRect, TextVec } from "../types";
import { blockText, fitParagraph, lineText, type Line, type Paragraph } from "./sourceBlocks";
import { EDIT_TEXT_CHARS_MAX, SIZE_MIN_PT, SIZE_MAX_PT } from "./sourceText";

export interface ParagraphEdit {
  type: "replace";
  /** One entry per source run. New baselines live inside the last entry. */
  lines: string[];
  spans?: InlineTextStyle[][];
  width?: number;
  delta?: TextVec;
  flow?: { offsets: (TextVec | undefined)[]; joins: string[]; leading: number };
  obstacles?: TextRect[];
}

export function visualRows(block: Paragraph) {
  if (block.flow) return blockText(block).split("\n").length;
  return block.lines.reduce((n, line) => n + (lineText(line) ? lineText(line).split("\n").length : 0), 0);
}

/** Distance to the next baseline, measured in the source run's own frame. */
export function continuationHeight(block: Paragraph, reset = false): number {
  const lines = block.lines, last = lines[lines.length - 1];
  const existing = last.edit?.style.lineHeightPt;
  if (existing !== undefined && !reset) return existing;
  const size = (!reset ? last.edit?.style.sizePt : undefined) ?? last.run.metrics!.effectiveSize;
  if (lines.length === 1) return size * 1.25;
  const down = ({ run, edit }: Line) => {
    const offset = reset ? undefined : edit?.lineOffset;
    return (run.origin.x + (offset?.x ?? 0)) * last.run.dir.y -
      (run.origin.y + (offset?.y ?? 0)) * last.run.dir.x -
      (reset ? 0 : edit?.autoDropPt ?? 0);
  };
  return Math.max(size, down(last) - down(lines[lines.length - 2]));
}

export function layoutParagraph(block: Paragraph, fonts: Map<string, TextFont>,
  draft = blockText(block), width?: number, delta?: TextVec, marks = draftMarks(block)) {
  if (marks.some(({ sizePt: n }) => n !== undefined && (!Number.isFinite(n) || n < SIZE_MIN_PT || n > SIZE_MAX_PT))) {
    throw new Error(`Size must be between ${SIZE_MIN_PT} and ${SIZE_MAX_PT} pt.`);
  }
  if (isTurnedParagraph(block)) {
    const lines = draft.replace(/\r\n?|[\u2028\u2029]/g, "\n").split("\n");
    const original = blockText(block).split("\n");
    if (width !== undefined || lines.length !== original.length ||
        lines.some((line, i) => !line.trim() && original[i].trim()))
      throw new Error("Keep the original line breaks and leave text on each rotated line.");
  }
  if (block.flow) return layoutFlow(block, fonts, draft, width, delta, marks);
  const rows = fitParagraph(block, draft, fonts, width, true, marks, delta);
  const last = block.lines.length - 1;
  const tail = rows.slice(last);
  while (tail.length > 1 && !tail[tail.length - 1]) tail.pop();
  if (tail.length > 1 && tail.some((s) => !s.trim())) {
    throw new Error("Remove the empty line between the additional rows.");
  }
  const extra = tail.join("\n");
  if (Array.from(extra).length > EDIT_TEXT_CHARS_MAX) {
    throw new Error("The last part of this paragraph is too long. Try a wider box.");
  }
  const action: ParagraphEdit = { type: "replace", lines: [...rows.slice(0, last), extra], width: isTurnedParagraph(block) ? block.wrapWidth : width, delta };
  if (marks.length || block.lines.some((l) => l.edit?.style.spans?.length)) {
    action.spans = projectMarks(draft, rows, last, marks);
  }
  return { action, rows };
}

/** Map user selection through soft breaks, joined hyphens, and the final source
 * run's extra baselines. A PDF style never includes the line separator. */
function projectMarks(draft: string, rows: string[], last: number, marks: InlineTextStyle[]) {
  const result: InlineTextStyle[][] = Array.from({ length: last + 1 }, () => []);
  if (!marks.length) return result;
  const input = draft.replace(/\r\n?/g, "\n").normalize("NFC");
  const positions = paragraphStops(input, rows);
  if (!positions) throw new Error("Cannot match the selection to these lines. Check the line breaks.");
  const indices = new Map<number, number>();
  let offset = 0;
  for (const ch of input) { indices.set(offset, indices.size); offset += ch.length; }
  let at = 0, cursor = 0;
  for (const [n, row] of positions.entries()) {
    if (n <= last) at = 0;
    const spans = result[Math.min(last, n)];
    let active: InlineTextStyle | undefined;
    for (const pos of row.slice(0, -1)) {
      const i = indices.get(pos)!;
      while (marks[cursor]?.end <= i) ++cursor;
      const mark = marks[cursor]?.start <= i ? marks[cursor] : undefined;
      if (mark && mark === active) spans[spans.length - 1].end++;
      else if (mark) spans.push({ ...mark, start: at, end: at + 1 });
      active = mark;
      ++at;
    }
    if (spans.length > 64) throw new Error("Use fewer than 65 style ranges per source line.");
    ++at;
  }
  return result;
}
