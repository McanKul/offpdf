import type { SourceTextStyle, TextFace, TextRun, TextVec } from "../types";
import { patchMarks, scalarLength } from "./inlineStyle";
import { lineDirection, lineText, type Line, type Paragraph } from "./sourceBlocks";
import {
  LETTER_SPACING_MAX_PT, LETTER_SPACING_MIN_PT, normaliseMove, normaliseStyle, SIZE_MAX_PT, SIZE_MIN_PT,
} from "./sourceText";
import { problemCopy } from "./sourceTextCopy";

/** An absent property leaves that attribute alone on *each* line. In particular,
 * applying a colour to mixed text must never copy the first line's typeface. */
export interface FormatChange {
  reset?: boolean;
  sizePt?: number;
  leading?: number;
  letterSpacingPt?: number;
  fill?: string;
  bold?: boolean;
  italic?: boolean;
}

function down(line: Line, dir: TextVec, original = false) {
  const offset = original ? undefined : line.edit?.lineOffset;
  return (line.run.origin.x + (offset?.x ?? 0)) * dir.y - (line.run.origin.y + (offset?.y ?? 0)) * dir.x;
}

function checkSize(size?: number) {
  if (size !== undefined && (!Number.isFinite(size) || size < SIZE_MIN_PT || size > SIZE_MAX_PT))
    throw new Error(`Size must be between ${SIZE_MIN_PT} and ${SIZE_MAX_PT} pt.`);
}

/** Pin the first baseline, and preserve the PDF's leading-to-type ratio on
 * resize. Use the run's own normal so page rotation doesn't affect the result.
 * Always start from the original coordinates; repeated changes cannot drift. */
export function lineOffsets(block: Paragraph, change: FormatChange): (TextVec | undefined)[] {
  const { leading, sizePt, reset } = change;
  const { lines } = block;
  checkSize(sizePt);
  if (leading !== undefined && (!Number.isFinite(leading) || leading < 1 || leading > 720))
    throw new Error("Line spacing must be between 1 and 720 pt.");
  if (lines.length < 2 || (sizePt === undefined && leading === undefined && !reset))
    return lines.map((line) => line.edit?.lineOffset);
  const dir = lineDirection(lines[0]);
  const original = lines[0].run.dir;
  let at = down(lines[0], dir);
  return lines.map((line, i) => {
    if (!i) return line.edit?.lineOffset;
    const previous = lines[i - 1];
    const gap = down(line, original, true) - down(previous, original, true);
    const ratio = (l: Line) => {
      const target = sizePt ?? (!reset ? l.edit?.style.sizePt : undefined);
      return target === undefined ? 1 : target / (l.run.metrics?.effectiveSize ?? 0);
    };
    const scale = ratio(previous);
    const clearance = previous.run.descent * scale + line.run.ascent * ratio(line);
    if (leading !== undefined && leading + 0.01 < clearance && lineText(previous) && lineText(line)) {
      throw new Error(`These lines would overlap. Use at least ${Math.ceil(clearance * 100) / 100} pt of line spacing.`);
    }
    at += leading ?? (sizePt === undefined || scale === 1 ? gap : Math.max(clearance, gap * scale));
    // Correct only the normal component. The offset along the new axis
    // contains the rotated indent and must survive a leading/style reset.
    const current = line.edit?.style.turn ? line.edit.lineOffset : undefined;
    const offset = at - down(line, dir, !current);
    if (!Number.isFinite(offset)) throw new Error("Invalid line spacing.");
    if (!current) return normaliseMove({ x: dir.y * offset, y: -dir.x * offset });
    return normaliseMove({ x: current.x + dir.y * offset, y: current.y - dir.x * offset });
  });
}

export function flags(face: TextFace) {
  return { bold: face === "bold" || face === "boldItalic", italic: face === "italic" || face === "boldItalic" };
}

export function faceOf(bold: boolean, italic: boolean): TextFace {
  if (bold) return italic ? "boldItalic" : "bold";
  return italic ? "italic" : "regular";
}

export function faceProblem(run: TextRun, face: TextFace): string | null {
  if (!run.style || face === run.style.face) return null;
  if (!run.style.sizeChangeable) return problemCopy("STYLE_UNAVAILABLE", [], { field: "face" });
  if (!run.style.faces[face].available) return problemCopy("FACE_UNAVAILABLE", [], { face });
  return null;
}

export function formatLine({ run, edit }: Line, change: FormatChange): SourceTextStyle {
  if (!run.editable || !run.style || !run.metrics) throw new Error("This line cannot be formatted.");
  const { sizePt, letterSpacingPt, fill, bold, italic } = change;
  const next: SourceTextStyle = change.reset ? {} : { ...edit?.style };
  if (edit?.style.turn) next.turn = edit.style.turn;
  if (edit?.style.lineHeightPt !== undefined) {
    const was = edit.style.sizePt ?? run.metrics.effectiveSize;
    const size = sizePt ?? (change.reset ? run.metrics.effectiveSize : was);
    const gap = change.leading ?? (change.reset ? size * 1.25 : edit.style.lineHeightPt * size / was);
    if (!Number.isFinite(gap) || gap < 1 || gap > 720 ||
        gap + 0.01 < (run.ascent + run.descent) * size / run.metrics.effectiveSize)
      throw new Error("Increase line spacing so the wrapped rows do not overlap.");
    next.lineHeightPt = gap;
  }
  if (sizePt !== undefined) {
    checkSize(sizePt);
    next.sizePt = sizePt;
  }
  if (letterSpacingPt !== undefined) {
    if (!Number.isFinite(letterSpacingPt) || letterSpacingPt < LETTER_SPACING_MIN_PT || letterSpacingPt > LETTER_SPACING_MAX_PT)
      throw new Error(`Spacing must be between ${LETTER_SPACING_MIN_PT} and ${LETTER_SPACING_MAX_PT} pt.`);
    next.letterSpacingPt = letterSpacingPt;
  }
  if (fill !== undefined) {
    if (!/^#[0-9a-f]{6}$/i.test(fill)) throw new Error("Choose a valid text colour.");
    next.fill = fill;
  }
  if (bold !== undefined || italic !== undefined) {
    const current = flags(next.face ?? run.style.face);
    next.face = faceOf(bold ?? current.bold, italic ?? current.italic);
    const reason = faceProblem(run, next.face);
    if (reason) throw new Error(reason);
  }
  // A block-wide attribute overrides only the same attribute in inline runs.
  if (next.spans && edit) {
    next.spans = patchMarks(next.spans, 0, scalarLength(edit.text), {
      ...(sizePt !== undefined && { sizePt: undefined }),
      ...(fill !== undefined && { fill: undefined }),
      ...((bold !== undefined || italic !== undefined) && { fontKey: undefined }),
    });
  }
  const normalized = normaliseStyle(run, next);
  if (normalized.sizePt !== undefined && !run.style.sizeChangeable)
    throw new Error(problemCopy("STYLE_UNAVAILABLE", [], { field: "size" }));
  if (normalized.fill !== undefined && !run.style.colourChangeable)
    throw new Error(problemCopy("STYLE_UNAVAILABLE", [], { field: "colour" }));
  return normalized;
}

function common<T>(values: T[]): T | undefined {
  return values.every((v) => v === values[0]) ? values[0] : undefined;
}

/** Only offer attributes the entire selection can represent. An empty row is
 * a deletion, not text that should be restored by a formatting operation. */
export function selectionStyle(blocks: Paragraph[], change: FormatChange = {}) {
  const lines = blocks.flatMap((b) => b.lines.filter(lineText));
  if (!lines.length || blocks.some((b) => !b.lines.some(lineText)) ||
      lines.some(({ run }) => !run.editable || !run.style || !run.metrics)) return null;
  const values = lines.map(({ run, edit }) => {
    const s = change.reset ? undefined : edit?.style;
    const f = flags(s?.face ?? run.style!.face);
    return {
      size: s?.sizePt ?? run.metrics!.effectiveSize,
      spacing: s?.letterSpacingPt ?? run.metrics!.letterSpacingPt,
      fill: (s?.fill ?? run.style!.fill)?.toLowerCase(),
      bold: change.bold ?? f.bold, italic: change.italic ?? f.italic,
    };
  });
  const bold = common(values.map((v) => v.bold)), italic = common(values.map((v) => v.italic));
  const gaps = blocks.flatMap((block) => {
    const dir = change.reset ? block.lines[0].run.dir : lineDirection(block.lines[0]);
    return block.lines.slice(1).map((line, i) =>
      Number((down(line, dir, !!change.reset) - down(block.lines[i], dir, !!change.reset)).toFixed(3)));
  });
  for (const { run, edit } of lines) {
    if (edit?.style.lineHeightPt !== undefined) {
      gaps.push(Number((change.reset ? run.metrics!.effectiveSize * 1.25 : edit.style.lineHeightPt).toFixed(3)));
    }
  }
  const unavailable = (key: "bold" | "italic") => {
    for (let i = 0; i < lines.length; i++) {
      const v = values[i];
      const reason = faceProblem(lines[i].run,
        faceOf(key === "bold" ? !bold : v.bold, key === "italic" ? !italic : v.italic));
      if (reason) return reason;
    }
    return null;
  };
  return {
    bold, italic, boldReason: unavailable("bold"), italicReason: unavailable("italic"),
    hasLeading: gaps.length > 0, leading: common(gaps),
    size: common(values.map((v) => v.size)), spacing: common(values.map((v) => v.spacing)),
    fill: change.fill ?? common(values.map((v) => v.fill)),
    canSize: lines.every(({ run }) => run.style!.sizeChangeable),
    canColour: lines.every(({ run }) => run.style!.colourChangeable),
    modified: lines.some(({ edit }) => edit && Object.keys(edit.style).some((k) => k !== "lineHeightPt" && k !== "turn")) ||
      blocks.some((b) => b.lines.slice(1).some((l) => l.edit?.lineOffset)),
  };
}
