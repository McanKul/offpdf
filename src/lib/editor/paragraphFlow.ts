import type { InlineTextStyle, TextFont, TextVec } from "../types";
import { clipMarks, draftMarks, scalarLength } from "./inlineStyle";
import { blockText, bounds, lineText, type Line, type Paragraph } from "./sourceBlocks";
import { EDIT_TEXT_CHARS_MAX, estimateCaretOffsets, flowAdvances, normaliseMove } from "./sourceText";
import { isTurnedLine } from "./sourceTurn";
import type { ParagraphEdit } from "./sourceReflow";

const pitch = (l: Line) => l.run.metrics?.effectiveSize ?? l.run.ascent + l.run.descent;
const advance = (l: Line) => l.run.metrics?.originalWidth ?? l.run.rect.w;

/** Only join the touching prose already recognized as one movement unit. Never
 * borrow a cell, a hanging bullet, another layer, or a differently styled run. */
export function flowParagraph(parts: Paragraph[]): Paragraph | null {
  if (parts.length < 2 || !parts[0].moveUnit || parts.some((p) => p.locked || p.moveUnit !== parts[0].moveUnit)) return null;
  const lines = parts.flatMap((p) => p.lines).sort((a, b) => {
    const dy = b.run.origin.y - a.run.origin.y;
    return Math.abs(dy) < 0.05 ? a.run.origin.x - b.run.origin.x : dy;
  });
  const first = lines[0], head = first.run, em = pitch(first);
  if (!head.metrics || !em || lines.some(isTurnedLine)) return null;
  const face = ({ run, edit }: Line) => [
    run.metrics?.surface.join(","), edit?.style.face ?? run.style?.face, edit?.style.fill ?? run.style?.fill,
    edit?.style.sizePt ?? run.metrics?.effectiveSize, edit?.style.letterSpacingPt ?? run.metrics?.letterSpacingPt,
    run.metrics?.spaceMode, run.metrics?.hScale,
  ].join(":");
  const joins: string[] = [];
  let last: Line | undefined, leading = 0, across = false;
  for (const [i, l] of lines.entries()) {
    const { run } = l;
    if (run.moveOnly ? !run.text || /\s/.test(run.text) : !run.editable || !run.metrics || face(l) !== face(first)) return null;
    if (i) {
      const prev = lines[i - 1];
      const dy = prev.run.origin.y - run.origin.y;
      if (Math.abs(dy) < 0.05) {
        const gap = run.origin.x - prev.run.origin.x - advance(prev);
        if (gap > em * 0.6 || gap < -em * 0.12) return null;
        across = true;
      } else {
        if (Math.abs(head.origin.x - run.origin.x) > em * 0.5 || dy < em * 0.8 || dy > em * 1.6) return null;
        leading ||= dy;
      }
    }
    let join = "";
    if (last && lineText(l)) {
      const at = (a: Line) => a.run.origin.y + (a.edit?.move?.y ?? 0);
      const end = at(last) - (lineText(last).split("\n").length - 1) * (last.edit?.style.lineHeightPt ?? 0);
      const gap = (l.edit?.rect ?? run.rect).x - (last.edit?.rect ?? last.run.rect).x -
        (last.edit?.rect ?? last.run.rect).w;
      if (Math.abs(end - at(l)) > em * 0.5) join = "\n";
      else if (gap > em * 0.14 && !/\s$/.test(lineText(last)) && !/^\s/.test(lineText(l))) join = " ";
    }
    joins.push(join);
    if (lineText(l)) last = l;
  }
  if (!across) return null;
  const original = bounds(lines.map(({ run }) => run.rect));
  const rect = bounds(parts.map((p) => p.rect));
  return { ...parts[0], key: head.id, rect, lines, wrapWidth: undefined,
    flow: { joins, width: Math.ceil(original.w), leading: leading || em * 1.25 } };
}

type Anchor = { slot: number; at: number; end: number };

/** Keep ActualText ligatures as their original PDF shows. Match unchanged
 * prefix/suffix first so inserting another "fi" doesn't steal the original. */
function anchors(block: Paragraph, draft: string): Anchor[] {
  const before = blockText(block).normalize("NFC");
  let left = 0, right = 0, pos = 0, floor = 0;
  while (left < before.length && before[left] === draft[left]) left++;
  while (right < before.length - left && before[before.length - 1 - right] === draft[draft.length - 1 - right]) right++;
  const result: Anchor[] = [];
  for (const [slot, l] of block.lines.entries()) {
    pos += block.flow!.joins[slot].length;
    const text = lineText(l).normalize("NFC");
    if (l.run.moveOnly) {
      let index = pos + text.length <= left ? pos :
        pos >= before.length - right ? pos + draft.length - before.length : -1;
      if (index < 0) {
        const start = Math.max(floor, left - text.length + 1);
        const found = draft.indexOf(text, start);
        if (found >= 0 && draft.indexOf(text, found + 1) < 0) index = found;
      }
      if (index < floor || !draft.startsWith(text, index))
        throw new Error("The PDF protects “" + text + "”. Keep those letters and edit the surrounding text.");
      const at = scalarLength(draft.slice(0, index));
      result.push({ slot, at, end: at + scalarLength(text) });
      floor = index + text.length;
    }
    pos += text.length;
  }
  return result;
}

interface Row { from: number; to: number }

/** Treat a PDF line ending as a soft break. Measure words in the embedded
 * font; a protected glyph advances by its own width, not by two new letters. */
function wrap(block: Paragraph, draft: string, width: number | undefined, fonts: Map<string, TextFont>,
  marks: InlineTextStyle[], fixed: Anchor[]) {
  if (width !== undefined && (!Number.isFinite(width) || width <= 0)) throw new Error("Enter a positive width in points.");
  const first = block.lines[0];
  const chars = Array.from(draft);
  const offsets = estimateCaretOffsets(first.run, fonts, draft.replace(/\n/g, " "), { ...first.edit?.style, spans: marks });
  const widths = chars.map((_, i) => offsets[i + 1] - offsets[i]);
  for (const { at, end, slot } of fixed) {
    if (marks.some((s) => s.start < end && s.end > at)) throw new Error("Leave the protected PDF letters in their original style.");
    widths.fill(0, at, end);
    widths[at] = advance(block.lines[slot]);
  }
  const rows: Row[] = [];
  let from = 0, gap = -1, used = 0;
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "\n" && width === undefined) {
      rows.push({ from, to: i });
      from = i + 1; gap = -1; used = 0;
      continue;
    }
    if ((chars[i] === " " || chars[i] === "\n") && i > from) gap = i;
    used += widths[i];
    if (width !== undefined && used > width + 0.01) {
      if (gap <= from) throw new Error("A word is wider than the box. Increase its width.");
      rows.push({ from, to: gap });
      i = gap; from = gap + 1; gap = -1; used = 0;
    }
  }
  if (from < chars.length) rows.push({ from, to: chars.length });
  if (rows.length > block.lines.length + 31) throw new Error("Widen the box or shorten the paragraph.");
  return { rows, chars };
}

export function layoutFlow(block: Paragraph, fonts: Map<string, TextFont>, value: string,
  width: number | undefined, delta: TextVec | undefined, marks: InlineTextStyle[]) {
  const flow = block.flow!, source = block.lines, head = source[0].run.origin;
  const draft = value.replace(/\r\n?|[\u2028\u2029]/g, "\n").normalize("NFC");
  if (draft.length > 2 * EDIT_TEXT_CHARS_MAX * source.length) throw new Error("This paragraph is too long.");
  // Opening a paragraph or moving its box must never rewrite the PDF by itself.
  if (value === blockText(block) && width === (block.wrapWidth ?? flow.width) &&
      JSON.stringify(marks) === JSON.stringify(draftMarks(block))) {
    const action: ParagraphEdit = { type: "replace", lines: source.map(lineText), width: block.wrapWidth, delta,
      flow: { offsets: source.map((l) => l.edit?.lineOffset), joins: flow.joins, leading: flow.leading } };
    return { action, rows: value.split("\n") };
  }
  const fixed = anchors(block, draft);
  const { rows, chars } = wrap(block, draft, width, fonts, marks, fixed);
  const lines = source.map(() => ""), joins = source.map(() => "");
  const offsets = source.map((): TextVec | undefined => undefined);
  const spans = source.map((): InlineTextStyle[] => []);
  const leading = Math.max(flow.leading, ...marks.map((m) => (m.sizePt ?? 0) * 1.25));
  const slice = (from: number, to: number) => chars.slice(from, to).join("").replace(/\n/g, " ");
  let slot = 0, anchor = 0, lastRow = -1;
  for (const [row, { from, to }] of rows.entries()) {
    let x = head.x;
    for (let pos = from; pos < to;) {
      const pin = fixed[anchor];
      const protectedShow = pin?.at === pos;
      const end = protectedShow ? pin.end : Math.min(to, pin?.at ?? to);
      if (protectedShow) { slot = pin.slot; anchor++; }
      const limit = pin?.slot ?? source.length;
      // The last editable show in a range can carry additional baselines, but
      // only when it starts at the same left edge as those baselines.
      const append = !protectedShow && slot === limit;
      const i = append ? slot - 1 : slot++;
      const line = source[i];
      if (!line || !!line.run.moveOnly !== protectedShow || end <= pos ||
          (append && (Math.abs(line.run.origin.x + (offsets[i]?.x ?? 0) - head.x) > 0.01 || x !== head.x))) {
        throw new Error("This PDF segment needs more room. Widen the paragraph or shorten the text.");
      }
      const text = slice(pos, end);
      const local = clipMarks(marks, pos, end - pos);
      if (!append) {
        offsets[i] = normaliseMove({ x: x - line.run.origin.x, y: head.y - row * leading - line.run.origin.y });
        joins[i] = lastRow >= 0 && lastRow !== row ? "\n" : "";
      }
      const start = append ? scalarLength(lines[i]) + 1 : 0;
      lines[i] += (append ? "\n" : "") + text;
      spans[i].push(...local.map((s) => ({ ...s, start: s.start + start, end: s.end + start })));
      if (scalarLength(lines[i]) > EDIT_TEXT_CHARS_MAX || lines[i].split("\n").length > 32)
        throw new Error("Widen the box or shorten the paragraph.");
      const style = { ...line.edit?.style, spans: local };
      x += protectedShow ? advance(line) : flowAdvances(line.run, fonts, text, style)[end - pos];
      lastRow = row;
      pos = end;
    }
  }
  if (anchor !== fixed.length) throw new Error("Keep the protected PDF letters in this paragraph.");
  const action: ParagraphEdit = { type: "replace", lines, spans, width, delta, flow: { offsets, joins, leading } };
  return { action, rows: rows.map(({ from, to }) => slice(from, to)) };
}
