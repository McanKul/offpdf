import type { InlineTextStyle as Span } from "../types";
import type { Paragraph } from "./sourceBlocks";

export type InlineChange = Omit<Span, "start" | "end"> & { reset?: boolean };
export const scalarLength = (s: string) => Array.from(s.normalize("NFC")).length;

function append(out: Span[], start: number, end: number, style?: InlineChange) {
  if (!style || start >= end) return;
  const { sizePt, fontKey, fill } = style;
  if (sizePt == null && !fontKey && !fill) return;
  const last = out[out.length - 1];
  if (last && last.end === start && last.sizePt === sizePt && last.fontKey === fontKey && last.fill === fill) {
    last.end = end;
    return;
  }
  out.push({ start, end, ...(fontKey && { fontKey }), ...(sizePt != null && { sizePt }), ...(fill && { fill }) });
}

/** The draft and native encoder share half-open NFC scalar offsets, not JS string indices. */
export function patchMarks(spans: Span[], start: number, end: number, change: InlineChange): Span[] {
  if (end <= start) return spans;
  const stops = [...new Set([start, end, ...spans.flatMap((s) => [s.start, s.end])])].sort((a, b) => a - b);
  const out: Span[] = [];
  let index = 0;
  for (let i = 1; i < stops.length; ++i) {
    const a = stops[i - 1], b = stops[i];
    while (spans[index]?.end <= a) ++index;
    const prev = spans[index]?.start <= a ? spans[index] : undefined;
    append(out, a, b, a >= start && b <= end ? (change.reset ? undefined : { ...prev, ...change }) : prev);
  }
  return out;
}

/** Ignore explicit choices that would only split a run into identical PDF shows. */
export function normaliseMarks(spans: Span[], base: InlineChange, epsilon: number) {
  const out: Span[] = [];
  for (const { start, end, fontKey, fill, sizePt } of spans) {
    const colour = fill?.toLowerCase();
    append(out, start, end, {
      fontKey: fontKey !== base.fontKey ? fontKey : undefined,
      fill: colour !== base.fill?.toLowerCase() ? colour : undefined,
      sizePt: sizePt != null && base.sizePt != null && Math.abs(sizePt - base.sizePt) <= epsilon ? undefined : sizePt,
    });
  }
  return out;
}

export function draftMarks(block: Paragraph) {
  const out: Span[] = [];
  let at = 0;
  for (const [i, { run, edit }] of block.lines.entries()) {
    if (i) at += block.flow?.joins[i]?.length ?? 1;
    const line = Array.from((edit?.text ?? run.text).normalize("NFC"));
    for (const s of edit?.style.spans ?? []) {
      const prev = out[out.length - 1];
      const start = at + s.start;
      // The PDF splits styles at LF. A continuous selection in the editor
      // must still be replaceable as a single formatted phrase.
      if (prev && prev.end + 1 === start && (s.start === 0 || line[s.start - 1] === "\n") &&
          prev.sizePt === s.sizePt && prev.fontKey === s.fontKey && prev.fill === s.fill) {
        prev.end = at + s.end;
      } else append(out, start, at + s.end, s);
    }
    at += line.length;
  }
  return out;
}

export function clipMarks(spans: Span[], at: number, length: number) {
  const out: Span[] = [];
  for (const s of spans) {
    if (s.start >= at + length) break;
    append(out, Math.max(0, s.start - at), Math.min(length, s.end - at), s);
  }
  return out;
}

/** Keep untouched text anchored. Replacing part of a single styled word inherits
 * its style. Keep the user's old selection to disambiguate repeated letters. */
export function rebaseMarks(spans: Span[], before: string, after: string,
  selection?: { anchor: number; head: number }) {
  if (!spans.length || before === after) return spans;
  const a = Array.from(before.normalize("NFC")), b = Array.from(after.normalize("NFC"));
  let from = 0, end = a.length, to = b.length;
  const left = selection ? scalarLength(before.slice(0, Math.min(selection.anchor, selection.head))) : end;
  const right = selection ? scalarLength(before.slice(0, Math.max(selection.anchor, selection.head))) : 0;
  while (from < left && a[from] === b[from]) from++;
  while (end > right && end > from && to > from && a[end - 1] === b[to - 1]) { end--; to--; }
  // Deleting backward / forward and IME can change text outside the old range.
  while (from < end && from < to && a[from] === b[from]) from++;
  const extendsWord = from === end && from > 0 && to > from &&
    /[\p{L}\p{M}\p{N}]/u.test(b[from - 1]) && b.slice(from, to).every((c) => /[\p{L}\p{M}\p{N}]/u.test(c));
  const out: Span[] = [];
  for (const s of spans) {
    append(out, s.start, Math.min(s.end, from), s);
    if (s.start <= from && end <= s.end &&
        (end !== from || (s.start < from && (from < s.end || extendsWord)))) {
      append(out, from, to, s);
    }
    append(out, Math.max(end, s.start) + to - end, s.end + to - end, s);
  }
  return out;
}
