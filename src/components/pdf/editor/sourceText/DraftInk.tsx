import { pdfToViewport, type ViewportMapping } from "@/lib/editor";
import { caretPoint, type CaretRow } from "@/lib/editor/paragraphCaret";
import { bounds } from "@/lib/editor/sourceBlocks";
import type { TextFont } from "@/lib/types";

/** Provisional ink is never serialized. Keep the PDF's measured advances
 * while waiting for the real page, including vertical and rotated baselines. */
export function draftBounds(rows: CaretRow[]) {
  return bounds(rows.flatMap((row) => [0, row.offsets.length - 1].flatMap((i) =>
    [row.ascent, -row.descent].map((rise) => ({ ...caretPoint(row, i, rise), w: 0, h: 0 })))));
}

export function DraftInk({ rows, fonts, mapping }: {
  rows: CaretRow[]; fonts: Map<string, TextFont>; mapping: ViewportMapping;
}) {
  return rows.map(({ run, text, offsets, style, origin }, index) => {
    const a = pdfToViewport(origin, mapping);
    const b = pdfToViewport({ x: origin.x + run.dir.x, y: origin.y + run.dir.y }, mapping);
    const dx = b.x - a.x, dy = b.y - a.y;
    const chars = Array.from(text);
    const spans = style.spans ?? [];
    const parts = [];
    for (let i = 0, k = 0; i < chars.length;) {
      while (spans[k]?.end <= i) k++;
      const mark = spans[k]?.start <= i ? spans[k] : undefined;
      const end = Math.min(chars.length, mark?.end ?? spans[k]?.start ?? chars.length);
      const font = fonts.get(mark?.fontKey ?? run.metrics?.surface[0] ?? "");
      const family = font?.familyHint === "serif" ? "serif" : font?.familyHint === "mono" ? "monospace" : "sans-serif";
      const name = font?.displayName.replace(/^[A-Z]{6}\+/, "").replace(/["\\]/g, "");
      const face = style.face ?? run.style?.face ?? "regular";
      const width = offsets[end] - offsets[i];
      if (width > 0) parts.push(
        <text key={i} x={offsets[i]} y={0} fontSize={mark?.sizePt ?? style.sizePt ?? run.metrics?.effectiveSize ?? (run.ascent + run.descent || 12)}
          fontFamily={name ? '"' + name + '", ' + family : family}
          fontWeight={/bold/i.test(mark?.fontKey ? name ?? "" : face) ? 700 : 400}
          fontStyle={/italic|oblique/i.test(mark?.fontKey ? name ?? "" : face) ? "italic" : "normal"}
          fill={mark?.fill ?? style.fill ?? run.style?.fill ?? "#202630"}
          textLength={width} lengthAdjust="spacingAndGlyphs" style={{ whiteSpace: "pre" }}>
          {chars.slice(i, end).join("")}
        </text>
      );
      i = end;
    }
    return <g key={index} transform={`matrix(${dx} ${dy} ${-dy} ${dx} ${a.x} ${a.y})`}>{parts}</g>;
  });
}
