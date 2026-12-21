/** Page content is immutable. A block is a view over source IDs, never a new overlay. */
import type { ImageOccurrence, PageText, TextFont, TextRect, TextRun, TextVec } from "../types";
import type { ParagraphFrame, SourceImageObject, SourceTextObject } from "./types";
import { EDIT_TEXT_CHARS_MAX, FIT_TOL_PT, estimateCaretOffsets, estimateDeltaPt, normaliseMove, normaliseTyped } from "./sourceText";
import { clipMarks, scalarLength, draftMarks } from "./inlineStyle";
import { reasonCopy } from "./sourceTextCopy";
import { movedImageRect } from "./sourceImage";

interface Layer {
  id: string;
  name: string;
}
interface Block {
  key: string;
  rect: TextRect;
  label: string;
  layer?: Layer;
  changed: boolean;
  locked: string | null;
}
export interface Line {
  run: TextRun;
  edit?: SourceTextObject;
}
export type Paragraph = Block & {
  kind: "text";
  lines: Line[];
  wrapWidth?: number;
  /** Related editable blocks move together without becoming one reflow surface. */
  moveUnit?: string;
  /** A single draft over neighbouring PDF shows. The stored runs remain independent. */
  flow?: { joins: string[]; width: number; leading: number };
};
export type Picture = Block & { kind: "image"; image: ImageOccurrence; edit?: SourceImageObject };
export type SourceBlock = Paragraph | Picture;

export const lineText = ({ run, edit }: Line) => edit?.text ?? run.text;
export const blockText = (block: Paragraph) => block.lines.map((line, i) =>
  (block.flow?.joins[i] ?? (i ? "\n" : "")) + lineText(line)).join("");
export const canEditParagraph = (block: Paragraph) =>
  !block.locked && block.lines.length > 0 && block.lines.every(({ run }) => run.editable && !run.moveOnly);
/** Leading displaces individual baselines within a paragraph. Compare the user's
 * translation only, so a drag still splits a line but typesetting never does. */
export function translation(line?: Line): TextVec | undefined {
  const move = line?.edit?.move, offset = line?.edit?.lineOffset;
  return offset ? normaliseMove({ x: (move?.x ?? 0) - offset.x, y: (move?.y ?? 0) - offset.y }) : move;
}
export const blockMove = (block: Paragraph) => translation(block.lines.find(lineText));

export function baselineMove(move?: TextVec, offset?: TextVec): TextVec | undefined {
  return offset ? normaliseMove({ x: (move?.x ?? 0) + offset.x, y: (move?.y ?? 0) + offset.y }) : move;
}

export function bounds(rects: TextRect[]): TextRect {
  let x = Infinity, y = Infinity, right = -Infinity, top = -Infinity;
  for (const r of rects) {
    x = Math.min(x, r.x);
    y = Math.min(y, r.y);
    right = Math.max(right, r.x + r.w);
    top = Math.max(top, r.y + r.h);
  }
  return { x, y, w: right - x, h: top - y };
}

interface Row extends Line {
  layer?: Layer;
  group?: string;
  left: number;
  down: number;
  em: number;
  startsItem?: boolean;
  cell?: boolean;
  fragment?: boolean;
  moveUnit?: string;
}

const listMarker = /^\s*(?:[•‣▪◦●○■□☐☑☒✓✔◆▶]|(?:[–—-]|\(?(?:\p{Nd}{1,3}|\p{L}|[ivxlcdm]{2,6})[.)])(?=\s|$))/iu;
const amount = /^[\s+−(\p{Sc}-]*\p{Nd}[\p{Nd}.,'’:/\s%\p{Sc})-]*$/u;

// Require repeated, aligned, compact cells with real gutters. Two aligned columns
// alone are common in prose; require a numeric field before treating two as a ledger.
function tablePair(above: Row[], below: Row[]): boolean {
  if (above.length < 2 || above.length !== below.length) return false;
  let numeric = false;
  for (let i = 0; i < above.length; i++) {
    const a = above[i], b = below[i];
    const w = a.run.metrics?.originalWidth, v = b.run.metrics?.originalWidth;
    const em = Math.max(a.em, b.em);
    if (!w || !v || Math.max(w, v) > 12 * em || b.down - a.down > 1.8 * em ||
        a.run.dir.x * b.run.dir.x + a.run.dir.y * b.run.dir.y < 0.99999 ||
        Math.min(Math.abs(a.left - b.left), Math.abs(a.left + w - b.left - v)) > 0.5 * em) return false;
    if (i + 1 < above.length && (above[i + 1].left - a.left - w < em ||
        below[i + 1].left - b.left - v < em)) return false;
    if (above.length === 2 && amount.test(a.run.text) && amount.test(b.run.text)) numeric = true;
  }
  return above.length >= 3 || numeric;
}

// Scan neighbouring baselines only. The source stream can interleave columns,
// and list markers are often painted independently in another font.
function markBoundaries(rows: Row[]) {
  let previous: Row[] = [];
  const bands: Row[][] = [];
  for (let start = 0; start < rows.length;) {
    const first = rows[start];
    let end = start + 1;
    const tolerance = Math.max(1, first.em * 0.18);
    while (end < rows.length && rows[end].down - first.down <= tolerance) end++;
    const band = rows.slice(start, end);
    if (band.length > 1) {
      if (band[band.length - 1].down !== first.down) band.sort((a, b) => a.left - b.left);
      for (let i = 1; i < band.length; i++) {
        const marker = band[i - 1], body = band[i];
        if (body.left - marker.left > body.em * 4) continue;
        const text = marker.run.text.trim();
        if (listMarker.exec(text)?.[0] === text) body.startsItem = true;
      }
      if (!band[1].startsItem && !previous[1]?.startsItem && tablePair(previous, band)) {
        for (const cell of previous) cell.cell = true;
        for (const cell of band) cell.cell = true;
      }
    }
    bands.push(band);
    previous = band;
    start = end;
  }
  return bands;
}

// Work in the original baseline frame, not screen pixels or stream order. A move of the
// whole paragraph should never change its membership; an individually moved line splits it.
interface Tail<T extends Row = Row> {
  lines: T[];
  visible?: Row;
}

function samePlane(a: Row, b: Row): boolean {
  return a.layer === b.layer && a.group === b.group && (a.edit?.style.turn ?? 0) === (b.edit?.style.turn ?? 0) &&
    a.run.dir.x * b.run.dir.x + a.run.dir.y * b.run.dir.y >= 0.99999;
}

function continues({ lines, visible }: Tail, b: Row): boolean {
  const a = lines[lines.length - 1];
  const m = a.run.metrics, n = b.run.metrics;
  if (!m || !n || !a.run.editable || !b.run.editable || !samePlane(a, b)) return false;
  if (a.cell || b.cell || b.startsItem || a.fragment || b.fragment || a.moveUnit !== b.moveUnit) return false;
  const gap = (b.down - a.down) / a.em;
  if (gap < 0.84 || gap > 1.65 || Math.abs(a.em - b.em) > a.em * 0.06) return false;
  if (m.surface[0] !== n.surface[0] || a.run.style?.face !== b.run.style?.face ||
      a.run.style?.fill !== b.run.style?.fill || listMarker.test(b.run.text)) return false;
  if (Math.max(Math.abs(a.left - b.left), Math.abs(lines[0].left - b.left)) > a.em * 0.5) return false;
  if (m.originalWidth < a.em * 2 || n.originalWidth < b.em * 2) return false;
  // A cleared line has no displacement. It must not bridge two different moves.
  if (visible && lineText(b) && !sameMove(translation(visible), translation(b))) return false;
  return true;
}

function sameMove(a?: TextVec, b?: TextVec): boolean {
  return Math.hypot((a?.x ?? 0) - (b?.x ?? 0), (a?.y ?? 0) - (b?.y ?? 0)) < 0.01;
}

function columns<T extends Row>(rows: T[], joins: (tail: Tail<T>, next: T) => boolean): T[][] {
  // A bounded spatial index keeps dense pages from doing pairwise comparisons.
  const tails = new Map<number, Tail<T>>();
  const groups: T[][] = [];
  for (const row of rows) {
    const pitch = Math.max(1, row.em * 0.5);
    const bucket = Math.floor(row.left / 8);
    const radius = Math.min(8, Math.ceil(pitch / 8));
    let match: Tail<T> | undefined;
    let index = bucket;
    // Step a small offset, not the PDF coordinate: at very large coordinates
    // adding one to a floating-point bucket may not advance it.
    for (let offset = -radius; offset <= radius; offset++) {
      const i = bucket + offset;
      const candidate = tails.get(i);
      if (!candidate || !joins(candidate, row)) continue;
      if (match) { match = undefined; break; } // ambiguous predecessor
      match = candidate;
      index = i;
    }
    if (match) {
      match.lines.push(row);
      tails.delete(index);
    } else {
      match = { lines: [row] };
      groups.push(match.lines);
    }
    if (!match.visible && lineText(row)) match.visible = row;
    tails.set(bucket, match);
  }
  return groups;
}

// A PDF can change text objects several times in a single *visual* line.
// Stitch only neighbouring advances, not all runs sharing the extractor's
// line number (which can include an entire row of a table).
type VisualLine = Row & { parts: Row[] };

// A marker may also be painted inside the first run. Use its measured prefix
// only if a following line actually starts there; a flush-left list still
// uses its normal left edge. Baseline bands are sorted, even across columns.
function hangingIndent(first: Row, following?: Row[]) {
  const prefix = listMarker.exec(first.run.text)?.[0];
  if (!prefix || !following) return first.left;
  const rest = first.run.text.slice(prefix.length).trimStart();
  if (!rest) return first.left;
  const offset = first.run.caretOffsets[scalarLength(first.run.text.slice(0, -rest.length))];
  if (!(offset > first.em * 0.5 && offset <= first.em * 4)) return first.left;
  const near = (x: number) => {
    let lo = 0, hi = following.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (following[mid].left < x - first.em * 0.5) lo = mid + 1; else hi = mid;
    }
    return lo < following.length && following[lo].left <= x + first.em * 0.5;
  };
  return !near(first.left) && near(first.left + offset) ? first.left + offset : first.left;
}

function visualLines(band: Row[], following?: Row[]): VisualLine[] {
  const result: VisualLine[] = [];
  for (let i = 0; i < band.length;) {
    const first = band[i++];
    const parts = [first];
    let em = first.em, visible = lineText(first) ? first : undefined;
    while (i < band.length) {
      const a = parts[parts.length - 1], b = band[i];
      if (a.cell || b.cell || !samePlane(first, b) ||
          (visible && lineText(b) && !sameMove(translation(visible), translation(b)))) break;
      const size = Math.max(em, b.em);
      const { dir, rect, metrics } = a.run;
      const advance = metrics?.originalWidth ?? Math.abs(dir.x) * rect.w + Math.abs(dir.y) * rect.h;
      const gap = b.left - a.left - advance;
      const marker = parts.length === 1 && b.startsItem;
      if (!size || Math.abs(first.down - b.down) > size * 0.18 || gap < -size * 0.12 ||
          (!marker && gap > size * 0.6)) break;
      parts.push(b);
      em = size;
      if (!visible && lineText(b)) visible = b;
      i++;
    }
    // A hanging list item's continuation aligns with its body, not its number.
    const marker = parts[1]?.startsItem;
    const body = marker ? parts[1] : first;
    if (parts.length > (marker ? 2 : 1)) {
      // Do not wrap a prefix into a lower line across intervening styled ink.
      for (const part of parts) part.fragment = true;
    }
    const left = marker ? body.left : hangingIndent(first, following);
    result.push({ ...(visible ?? body), parts, left, down: body.down, em,
      startsItem: !!marker || first.startsItem || listMarker.test(first.run.text) });
  }
  return result;
}

function continuesVisual({ lines, visible }: Tail<VisualLine>, b: VisualLine): boolean {
  const a = lines[lines.length - 1];
  if (a.cell || b.cell || b.startsItem || !samePlane(a, b)) return false;
  const em = Math.max(a.em, b.em), gap = b.down - a.down;
  if (!em || gap < 0.84 * em || gap > 1.54 * em || Math.min(a.em, b.em) < 0.75 * em) return false;
  if (Math.max(Math.abs(a.left - b.left), Math.abs(lines[0].left - b.left)) > em * 0.5) return false;
  return !visible || !lineText(b) || sameMove(translation(visible), translation(b));
}

function groupRows(rows: Row[]): Row[][] {
  rows.sort((a, b) => a.down - b.down || a.left - b.left || a.run.order - b.run.order);
  const bands = markBoundaries(rows);
  const visual = bands.flatMap((band, i) => visualLines(band, bands[i + 1]));
  const compound = (l: VisualLine) => l.parts.length > 1 || l.left !== l.parts[0].left;
  if (visual.some(compound)) {
    for (const lines of columns(visual, continuesVisual)) {
      if (!lines.some(compound)) continue;
      const id = lines[0].parts[0].run.id;
      for (const line of lines) for (const part of line.parts) part.moveUnit = id;
    }
  }
  return columns(rows, continues).sort((a, b) => a[0].run.order - b[0].run.order);
}

/** A reopened PDF already encodes its orientation in run.dir. Compose only
 * the current session's clockwise quarter-turns, in PDF (y-up) space. */
export function lineDirection({ run, edit }: Line): TextVec {
  const { x, y } = run.dir;
  switch (edit?.style.turn) {
    case 1: return { x: y, y: -x };
    case 2: return { x: -x, y: -y };
    case 3: return { x: -y, y: x };
    default: return run.dir;
  }
}

/** Keep the chosen wrap width even when no word ends exactly on that edge.
 * A frame is canvas-only; the export contains only glyphs and their positions. */
export function frameBounds(lines: Line[], ink: TextRect, width?: number): TextRect {
  if (!width) return ink;
  const active = lines.filter(lineText);
  if (!active.length) return ink;
  const rect = bounds(active.map(({ run, edit }) => edit?.rect ?? run.rect));
  return fitFrameBounds(rect, lineDirection(lines[0]), width);
}

export function fitFrameBounds(rect: TextRect, { x, y }: TextVec, width: number): TextRect {
  if (Math.abs(x) > 0.99999 && width > rect.w)
    return { ...rect, x: x > 0 ? rect.x : rect.x + rect.w - width, w: width };
  if (Math.abs(y) > 0.99999 && width > rect.h)
    return { ...rect, y: y > 0 ? rect.y : rect.y + rect.h - width, h: width };
  return rect;
}

export function sourceBlocks(
  page: PageText, texts: SourceTextObject[], images: SourceImageObject[], split: boolean, duplicate: boolean,
  groupByMember?: ReadonlyMap<string, string>, frames?: ParagraphFrame[],
): SourceBlock[] {
  const layers = new Map<string, Layer>();
  page.layers?.forEach(({ name, members }, i) => {
    const layer = { name, id: String(i) };
    for (const id of members) layers.set(id, layer);
  });
  const byRun = new Map(texts.map((o) => [o.runId, o]));
  const byImage = new Map(images.map((o) => [o.locator, o]));
  const pageLock = duplicate ? "This page is included more than once." :
    page.pageReason ? reasonCopy(page.pageReason).body : null;
  const rows: Row[] = page.runs.filter((r) =>
    r.reason !== "OPTIONAL_CONTENT" && r.reason !== "INVISIBLE_TEXT" && !!r.text.trim())
    .map((run) => ({
      run, edit: byRun.get(run.id), layer: layers.get(run.id),
      group: groupByMember?.get(run.id),
      em: run.metrics?.effectiveSize ?? run.ascent + run.descent,
      left: run.origin.x * run.dir.x + run.origin.y * run.dir.y,
      down: run.origin.x * run.dir.y - run.origin.y * run.dir.x,
    }));
  const groups = split ? rows.map((row) => [row]) : groupRows(rows);
  const byFirst = new Map(frames?.map((f) => [f.members[0], f]));
  const blocks: SourceBlock[] = groups.map((lines) => {
    const first = lines[0];
    const frame = byFirst.get(first.run.id);
    const wrapWidth = frame && frame.members.length === lines.length &&
      lines.every((l, i) => l.run.id === frame.members[i]) ? frame.width : undefined;
    const move = translation(lines.find(lineText));
    return {
      key: first.run.id, kind: "text", layer: first.layer, lines,
      ...(first.moveUnit && { moveUnit: first.moveUnit }),
      label: lines.map(lineText).join(" ").trim() || "Removed text",
      changed: !!wrapWidth || lines.some((l) => !!l.edit), wrapWidth,
      locked: pageLock ?? (first.run.editable || first.run.moveOnly ? null : reasonCopy(first.run.reason).body),
      rect: frameBounds(lines, bounds(lines.map(({ run, edit }) => edit?.text === "" ?
        movedImageRect(run.rect, baselineMove(move, edit.lineOffset)) : edit?.rect ?? run.rect)), wrapWidth),
    };
  });
  page.images.forEach((image, i) => {
    if (image.reason === "OPTIONAL_CONTENT") return;
    const edit = byImage.get(image.locator);
    if (edit?.effects?.remove) return;
    blocks.push({
      key: image.locator, kind: "image", image, edit, changed: !!edit,
      rect: edit?.rect ?? image.rect, layer: layers.get(image.locator), label: "Image " + (i + 1),
      locked: pageLock ?? (image.movable ? null : reasonCopy(image.reason).body),
    });
  });
  return blocks;
}

/** An explicit selection can join indented or differently styled lines that automatic
 * grouping leaves apart. Keep their own fonts and source IDs, and never join columns. */
export function selectedParagraph(blocks: SourceBlock[]): Paragraph | null {
  if (blocks.length < 2 || !blocks.every((b): b is Paragraph =>
    b.kind === "text" && canEditParagraph(b) && b.layer?.id === blocks[0].layer?.id)) return null;
  const lines = blocks.flatMap((b) => b.lines);
  const { dir } = lines[0].run;
  const down = ({ run: r }: Line) => r.origin.x * dir.y - r.origin.y * dir.x;
  const left = ({ run: r }: Line) => r.origin.x * dir.x + r.origin.y * dir.y;
  lines.sort((a, b) => down(a) - down(b));
  const move = translation(lines.find(lineText));
  for (const [i, line] of lines.entries()) {
    const r = line.run;
    if (!r.metrics || dir.x * r.dir.x + dir.y * r.dir.y < 0.99999 ||
        (lineText(line) && !sameMove(translation(line), move))) return null;
    if (!i) continue;
    const prev = lines[i - 1];
    const em = Math.max(r.metrics.effectiveSize, prev.run.metrics!.effectiveSize);
    const gap = down(line) - down(prev);
    if (gap < em * 0.55 || gap > em * 3 || Math.abs(left(line) - left(lines[0])) > em * 3) return null;
    // Staggered cells can be less than three em apart but share no text column.
    if (left(line) >= left(prev) + prev.run.metrics!.originalWidth ||
        left(prev) >= left(line) + r.metrics.originalWidth) return null;
  }
  return {
    ...blocks[0], lines, key: lines[0].run.id, changed: blocks.some((b) => b.changed),
    rect: bounds(blocks.map((b) => b.rect)), label: lines.map(lineText).join(" "),
  };
}

// Only a single separating space can become a soft break. All other spaces
// belong to the text. A blank source row (no join) occupies a baseline of its own.
// Scan non-space spans once; searching for / *[^ ]+/ backtracks on long padding.
function* reflowWords(parts: string[]): Generator<{ text: string; join?: string; at: number }> {
  let at = 0;
  let join = "";
  for (const part of parts) {
    let end = part.length;
    while (end && part[end - 1] === " ") end--;
    if (!end) {
      yield { text: part, at };
      at += part.length + 1;
      join = "";
      continue;
    }
    let from = 0;
    for (const word of part.matchAll(/[^ ]+/gu)) {
      const to = word.index! + word[0].length;
      const text = part.slice(from, to === end ? part.length : to);
      yield { text, join, at };
      at += scalarLength(text) + 1;
      from = to + 1;
      join = " ";
    }
    // A hyphen at a source break can stay there or join without an extra space.
    if (part.endsWith("-") || end < part.length) join = "";
  }
}

/** Preserve authored line breaks by default. Reflow is explicit: no lost words, no new
 * lines over unrelated content and no browser-font measurements in the saved file. */
export function fitParagraph(
  block: Paragraph, draft: string, fonts: Map<string, TextFont>, wrapWidth?: number, extend = false, marks = draftMarks(block), delta?: TextVec,
): string[] {
  const { lines } = block;
  const tooLong = () => new Error("Each source line can contain up to " + EDIT_TEXT_CHARS_MAX + " characters.");
  if (draft.length > (EDIT_TEXT_CHARS_MAX * 2 + 2) * lines.length) throw tooLong();
  const parts = normaliseTyped(draft).replace(/\r\n?|[\u2028\u2029]/g, "\n").split("\n");
  const capacity = lines.length + (extend ? 31 : 0);
  const overflow = () => new Error("This text needs more than " + capacity +
    " lines. Widen the box or shorten the text.");
  if (wrapWidth === undefined) {
    if (parts.length > capacity) throw overflow();
    if (parts.some((part) => part.length > EDIT_TEXT_CHARS_MAX * 2 ||
        (part.length > EDIT_TEXT_CHARS_MAX && Array.from(part).length > EDIT_TEXT_CHARS_MAX))) throw tooLong();
    return Array.from({ length: Math.max(lines.length, parts.length) }, (_, i) => parts[i] ?? "");
  }
  if (!Number.isFinite(wrapWidth) || wrapWidth <= 0) {
    throw new Error("Enter a positive width in points.");
  }
  // Previously cleared trailing source rows are free space for reflow.
  while (parts.length && parts[parts.length - 1] === "") parts.pop();
  const words = reflowWords(parts);
  let next = words.next();
  const result: string[] = [];
  const before = blockMove(block);
  const move = delta ? normaliseMove({ x: (before?.x ?? 0) + delta.x, y: (before?.y ?? 0) + delta.y }) : before;
  for (let i = 0; i < capacity && (i < lines.length || !next.done); i++) {
    const { run, edit } = lines[Math.min(i, lines.length - 1)];
    if (next.done) { result.push(""); continue; }
    let line = "";
    let count = 0;
    const style = edit?.style ?? {};
    const m = run.metrics;
    // A neighbour measured at the original position is not a reliable obstacle
    // after a move. The verifier still checks the final placement and clip.
    const along = move ? move.x * run.dir.x + move.y * run.dir.y : 0;
    const obstacle = move ? Infinity : m?.nextObstacle ?? Infinity;
    const limit = m ? Math.min(wrapWidth, Math.max(m.originalWidth,
      Math.min(m.visibleExtent - along, obstacle))) : wrapWidth;
    let width = (m?.originalWidth ?? 0) + estimateDeltaPt(run, fonts, "", style);
    while (!next.done) {
      const { join, text } = next.value;
      if (line && join === undefined) break;
      const part = line && join ? join + text : text;
      if (text.length > EDIT_TEXT_CHARS_MAX * 2) throw tooLong();
      const spans = marks.length ? clipMarks(marks, next.value.at - (part.length - text.length), scalarLength(part)) : undefined;
      const offsets = estimateCaretOffsets(run, fonts, part, { ...style, spans });
      count += offsets.length - 1;
      if (count > EDIT_TEXT_CHARS_MAX) {
        if (!line) throw tooLong();
        break;
      }
      width += offsets[offsets.length - 1];
      if (width > limit + FIT_TOL_PT) {
        if (!line) throw new Error("A word is wider than the box. Increase its width.");
        break;
      }
      line += part;
      next = words.next();
      if (join === undefined) break;
    }
    result.push(line);
  }
  if (!next.done) throw overflow();
  return result;
}
