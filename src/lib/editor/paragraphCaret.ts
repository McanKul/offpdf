/// <reference lib="es2022.intl" />
import type { SourceTextStyle, TextEditVerdict, TextFont, TextRun, TextVec } from "../types";
import { clipMarks } from "./inlineStyle";
import { caretIndexAt, estimateCaretOffsets, flowAdvances } from "./sourceText";
import { lineDirection, lineText, type Paragraph } from "./sourceBlocks";

export interface CaretRow {
  run: TextRun;
  text: string;
  style: SourceTextStyle;
  origin: TextVec;
  ascent: number;
  descent: number;
  /** Parallel arrays: native PDF advances and UTF-16 indices in the input. */
  offsets: number[];
  indices: number[];
}

// PDF advances count Unicode scalars. A textarea counts UTF-16 units, and the
// user's decomposed accents must not be rewritten just to position the caret.
function scalars(value: string) {
  const input = value.replace(/[\u2028\u2029]/g, "\n");
  const chars = Array.from(input.normalize("NFC"));
  const indices = [0];
  if (input === chars.join("")) {
    for (const c of chars) indices.push(indices[indices.length - 1] + c.length);
  } else if (typeof Intl.Segmenter === "function") {
    for (const part of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(input)) {
      for (const _ of part.segment.normalize("NFC")) indices.push(part.index + part.segment.length);
    }
  } else return null;
  return { chars, indices };
}

/** Align real breaks and space-for-break substitutions in a reflowed paragraph.
 * A known separator goes before rows[i]; a tight join consumes no input, even
 * when the next fragment owns a leading space. */
export function paragraphStops(value: string, rows: string[], separators?: string[]): number[][] | null {
  const normalized = scalars(value);
  if (!normalized) return null;
  const { chars, indices } = normalized;
  let i = 0;
  const stops: number[][] = [];
  for (const text of rows) {
    if (stops.length) {
      const join = separators?.[stops.length];
      if (join === undefined) {
        if (chars[i] === "\n" || chars[i] === " ") i++;
      } else if (join !== "") {
        if (chars[i] !== join) return null;
        i++;
      }
      // Rejoining a hyphenated word below must not eat a break at a known join.
      if (join !== undefined && text && chars[i] === "\n") return null;
    }
    const row = [indices[i]];
    for (const c of text) {
      // Rejoining a hyphenated line inserts no separating space.
      if (chars[i] === "\n" && c !== " ") {
        i++;
        row[row.length - 1] = indices[i];
      }
      if (chars[i] !== c && !(chars[i] === "\n" && c === " ")) return null;
      row.push(indices[++i]);
    }
    stops.push(row);
  }
  return chars.slice(i).every((c) => c === "\n") ? stops : null;
}

export function paragraphCarets(block: Paragraph, value: string, fonts: Map<string, TextFont>,
  verdicts: TextEditVerdict[] = [], separators?: string[]): CaretRow[] {
  const lines = block.flow ? block.lines.filter(lineText) : block.lines;
  if (block.flow && !separators) {
    separators = [];
    let at = 0;
    block.lines.forEach((line, i) => {
      if (!lineText(line)) return;
      const join = block.flow!.joins[i];
      // A physical line break can still be a space in the live input.
      if (join !== "\n") separators![at] = join;
      at += lineText(line).split("\n").length;
    });
  }
  const stops = paragraphStops(value, lines.flatMap((l) => lineText(l).split("\n")), separators);
  if (!stops) return [];
  const checked = new Map(verdicts.filter((v) => v.ok).map((v) => [v.runId, v.caretOffsets]));
  const rows: CaretRow[] = [];
  for (const line of lines) {
    const { edit } = line;
    const run = edit?.style.turn ? { ...line.run, dir: lineDirection(line) } : line.run;
    const size = run.metrics?.effectiveSize ?? (run.ascent + run.descent || 12);
    const advances = edit && !run.moveOnly ? checked.get(run.id) : run.caretOffsets;
    const text = lineText(line);
    const exact = advances?.length === Array.from(text).length + 1 ? advances : null;
    let start = 0;
    for (const [index, part] of text.split("\n").entries()) {
      const indices = stops[rows.length];
      const spans = clipMarks(edit?.style.spans ?? [], start, indices.length - 1);
      const scale = Math.max(edit?.style.sizePt ?? size, ...spans.map((s) => s.sizePt ?? 0)) / size;
      const measure = block.flow ? flowAdvances : estimateCaretOffsets;
      const offsets = exact?.slice(start, start + indices.length) ?? measure(run, fonts, part, { ...edit?.style, spans });
      const distance = index * (edit?.style.lineHeightPt ?? 0);
      const origin = {
        x: run.origin.x + (edit?.move?.x ?? 0) + run.dir.y * distance,
        y: run.origin.y + (edit?.move?.y ?? 0) - run.dir.x * distance,
      };
      if (indices.length !== offsets.length || !offsets.every(Number.isFinite)) return [];
      rows.push({ run, text: part, style: { ...edit?.style, spans }, origin, offsets, indices,
        ascent: run.ascent * scale, descent: Math.abs(run.descent) * scale });
      start += indices.length;
    }
  }
  return rows;
}

export function caretPoint(row: CaretRow, stop: number, rise: number): TextVec {
  const { dir } = row.run;
  return {
    x: row.origin.x + row.offsets[stop] * dir.x - rise * dir.y,
    y: row.origin.y + row.offsets[stop] * dir.y + rise * dir.x,
  };
}

// A PDF may switch fonts, fills or text objects mid-line. Work in the
// baseline's own coordinate frame so quarter-turns behave the same way.
function baselines(rows: CaretRow[]): CaretRow[][] {
  const lines: CaretRow[][] = [];
  for (const row of rows) {
    const line = lines[lines.length - 1];
    const first = line?.[0];
    if (first) {
      const { dir } = first.run;
      const rise = (row.origin.y - first.origin.y) * dir.x - (row.origin.x - first.origin.x) * dir.y;
      const em = Math.max(first.run.metrics?.effectiveSize ?? first.ascent + first.descent,
        row.run.metrics?.effectiveSize ?? row.ascent + row.descent);
      if (row.run.dir.x * dir.x + row.run.dir.y * dir.y >= 0.99999 && Math.abs(rise) <= 0.18 * em) {
        line.push(row);
        continue;
      }
    }
    lines.push([row]);
  }
  return lines;
}

function nearestFragment(line: CaretRow[], point: TextVec): CaretRow {
  let nearest = line[0], best = Infinity;
  for (const row of line) {
    const { origin, run: { dir }, offsets } = row;
    const along = (point.x - origin.x) * dir.x + (point.y - origin.y) * dir.y;
    const distance = Math.max(0, offsets[0] - along, along - offsets[offsets.length - 1]);
    if (distance < best) {
      best = distance;
      nearest = row;
    }
  }
  return nearest;
}

export function paragraphHit(rows: CaretRow[], point: TextVec): number | null {
  let hit: number | null = null;
  let best = Infinity;
  for (const line of baselines(rows)) {
    const row = nearestFragment(line, point);
    const { run, origin, offsets, indices } = row;
    const rise = (point.y - origin.y) * run.dir.x - (point.x - origin.x) * run.dir.y;
    const distance = Math.abs(rise - (row.ascent - row.descent) / 2);
    if (distance < best) {
      best = distance;
      hit = indices[caretIndexAt(run, point, offsets, origin)];
    }
  }
  return hit;
}

export function wordAt(text: string, at: number): [number, number] {
  if (typeof Intl.Segmenter !== "function") return [at, at];
  const words = new Intl.Segmenter(undefined, { granularity: "word" }).segment(text);
  const here = words.containing(at);
  const part = here?.isWordLike ? here : words.containing(at - 1);
  return part?.isWordLike ? [part.index, part.index + part.segment.length] : [at, at];
}

/** Move between PDF baselines, which can differ from the textarea's soft wraps.
 * Preserve the initial column when traversing a shorter intermediate row. */
export function moveCaret(rows: CaretRow[], head: number, key: string, aim?: TextVec) {
  if (!["Home", "End", "ArrowUp", "ArrowDown"].includes(key)) return null;
  const lines = baselines(rows);
  const index = lines.findIndex((line) => line.some((row) =>
    row.indices[0] <= head && row.indices[row.indices.length - 1] >= head));
  if (index < 0) return null;
  const line = lines[index];
  const start = line[0].indices[0], last = line[line.length - 1].indices;
  const end = last[last.length - 1];
  if (key === "Home") return { head: start };
  if (key === "End") return { head: end };
  const row = line.find((part) => part.indices.includes(head));
  if (!row) return null;
  const stop = row.indices.indexOf(head);
  const goal = aim ?? caretPoint(row, stop, 0);
  const target = lines[index + (key === "ArrowUp" ? -1 : 1)];
  if (!target) return { head: key === "ArrowUp" ? start : end };
  const next = nearestFragment(target, goal);
  return { head: next.indices[caretIndexAt(next.run, goal, next.offsets, next.origin)], aim: goal };
}
