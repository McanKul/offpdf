import type { TextVec } from "../types";
import type { Paragraph } from "./sourceBlocks";
import { continuationHeight, type ParagraphEdit } from "./sourceReflow";
import { normaliseMove } from "./sourceText";

/** Keep the first baseline pinned. Only open gaps neighbouring larger text.
 * Always subtract our earlier contribution before recomputing it, so shrinking
 * or repeatedly wrapping a box cannot ratchet rows further down the page. */
export function paragraphSpacing(block: Paragraph, action: ParagraphEdit) {
  const { lines } = block;
  if (!action.spans?.some((row) => row.some((s) => s.sizePt)) &&
      !lines.some(({ edit }) => edit?.autoDropPt || edit?.autoLeadingPt)) return null;
  const dir = lines[0].run.dir;
  const down = ({ x, y }: TextVec) => x * dir.y - y * dir.x;
  const offsets: (TextVec | undefined)[] = [], drops: number[] = [];
  let cumulative = 0, baseline = 0, previous = 0, previousDescent = 0;
  let leading: number | undefined, extra = 0;
  for (const [i, { run, edit }] of lines.entries()) {
    const original = run.metrics!.effectiveSize;
    const size = edit?.style.sizePt ?? original;
    const manual = (edit?.lineOffset ? down(edit.lineOffset) : 0) - (edit?.autoDropPt ?? 0);
    const at = down(run.origin) + manual;
    const rows = action.lines[i].split("\n");
    let start = 0;
    const sizes = rows.map((text) => {
      const end = start + Array.from(text).length;
      let enlarged = 0;
      for (const span of action.spans?.[i] ?? []) {
        if (span.start >= end) break;
        if (span.end > start && span.sizePt && span.sizePt > size + 0.001) {
          enlarged = Math.max(enlarged, span.sizePt);
        }
      }
      start = end + 1;
      return enlarged;
    });
    const first = sizes[0];
    if (i && (previous || first)) {
      const clearance = previousDescent + Math.abs(run.ascent) * (first || size) / original;
      cumulative += Math.max(0, Math.max(clearance, 1.25 * Math.max(previous, first)) - (at - baseline));
    }
    drops.push(cumulative);
    offsets.push(normaliseMove({ x: dir.y * (manual + cumulative), y: -dir.x * (manual + cumulative) }));
    previousDescent = Math.abs(run.descent) * (first || size) / original;
    baseline = at;
    previous = first;
    if (rows.length > 1) {
      const base = continuationHeight(block) - (edit?.autoLeadingPt ?? 0);
      const ratio = Math.max(1.25, (Math.abs(run.ascent) + Math.abs(run.descent)) / original);
      leading = Math.max(base, ratio * Math.max(...sizes));
      extra = leading - base;
    }
  }
  return { offsets, drops, leading, extra };
}
