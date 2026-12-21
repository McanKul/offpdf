import type { PageText, TextRect } from "../types";
import type { NativePaintEdit } from "./nativePaint";
import { bounds, lineText, type Paragraph, type SourceBlock } from "./sourceBlocks";
import { FIT_TOL_PT } from "./sourceText";

/** Work in page points, on actual ink rather than the (possibly much wider)
 * wrap frame. An editor selection can span only part of a source block. */
export function paragraphObstacles(
  block: Paragraph, blocks: SourceBlock[], page?: PageText | null,
  hidden?: ReadonlySet<string>, paintEdits?: readonly NativePaintEdit[],
): TextRect[] {
  const selected = new Set(block.lines.map(({ run }) => run.id));
  const obstacles: TextRect[] = [];
  for (const other of blocks) {
    if (hidden?.has(other.key)) continue;
    if (other.kind === "image") {
      if (!other.edit?.effects?.remove && other.image.reason !== "OPTIONAL_CONTENT")
        obstacles.push(other.edit?.rect ?? other.rect);
      continue;
    }
    for (const line of other.lines) {
      const { run, edit } = line;
      if (selected.has(run.id) || hidden?.has(run.id) || !lineText(line).trim() ||
          run.reason === "INVISIBLE_TEXT" || run.reason === "OPTIONAL_CONTENT") continue;
      obstacles.push(edit?.rect ?? run.rect);
    }
  }
  // A paint anchor may bound several text rows, even rows just deleted.
  // Only take rules here; large path/gradient boxes often enclose empty
  // space or an entire page. Some producers paint rules as filled rectangles.
  const moved = new Map(paintEdits?.map((edit) => [edit.locator, edit.rect]));
  for (const item of page?.artwork ?? []) {
    if (hidden?.has(item.locator)) continue;
    const rect = moved.get(item.locator) ?? item.rect;
    const short = Math.min(rect.w, rect.h), long = Math.max(rect.w, rect.h);
    if (item.kind === "line" || ((item.kind === "rectangle" || item.kind === "path") &&
        short <= 2 && long >= Math.max(4, short * 6))) obstacles.push(rect);
  }
  return obstacles;
}

// Allow rounding at adjoining edges without losing sub-point table rules.
function intersects(a: TextRect, b: TextRect) {
  const dx = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const dy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return dx > Math.min(FIT_TOL_PT, a.w / 2, b.w / 2) &&
    dy > Math.min(FIT_TOL_PT, a.h / 2, b.h / 2);
}

/** Never penalize existing overlaps (e.g. a caption on a photo). A collision
 * must involve an actual row, not the whitespace between two lines. */
export function checkParagraphClearance(before: TextRect[], after: TextRect[], obstacles: TextRect[]): void {
  if (!after.length || !obstacles.length) return;
  const area = bounds(after);
  for (const obstacle of obstacles) {
    if (intersects(area, obstacle) && after.some((r) => intersects(r, obstacle)) &&
        !before.some((r) => intersects(r, obstacle))) {
      throw new Error("This paragraph would overlap nearby content. Widen the text box, shorten the text, or move the other content first.");
    }
  }
}
