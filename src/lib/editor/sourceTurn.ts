import type { TextVec } from "../types";
import { quarterTurnRect, type QuarterTurn } from "./artworkGroups";
import { blockMove, lineText, type Line, type Paragraph, type SourceBlock } from "./sourceBlocks";
import { normaliseMove } from "./sourceText";

export type SourceTurn = QuarterTurn & { dx: number; dy: number };

/** The inline editor works in a horizontal frame. Keep the original axes
 * and the in-session turn distinct, even if their combination is horizontal. */
export const isTurnedLine = ({ run, edit }: Line) =>
  !!edit?.style.turn || run.dir.x < 0.99999 || Math.abs(run.dir.y) > 0.00001;

export const isTurnedParagraph = (block: Paragraph) => block.lines.some(isTurnedLine);

export function canTurnBlock(block: SourceBlock) {
  if (block.locked) return false;
  if (block.kind === "image") return !block.image.tilted && !block.edit?.effects?.remove;
  return block.lines.length > 0 && block.lines.every((line) => line.run.editable && lineText(line) &&
    !lineText(line).includes("\n") && !line.edit?.style.spans?.length);
}

// Preserve the baseline, not the lower-left corner of the ink. Derive one
// shared translation so subsequent paragraph detection keeps the rows together.
export function turnParagraph(block: Paragraph, turn: SourceTurn) {
  if (!canTurnBlock(block)) throw new Error("This paragraph cannot be rotated as a single unit.");
  function displacement(origin: TextVec, move?: TextVec) {
    const next = quarterTurnRect({ x: origin.x + (move?.x ?? 0), y: origin.y + (move?.y ?? 0), w: 0, h: 0 }, turn);
    const x = next.x + turn.dx - origin.x, y = next.y + turn.dy - origin.y;
    if (![x, y].every(Number.isFinite) || Math.max(Math.abs(x), Math.abs(y)) > 100000)
      throw new Error("This rotation would move text too far.");
    return { x, y };
  }
  const common = displacement(block.lines[0].run.origin, blockMove(block));
  return block.lines.map(({ run, edit }) => {
    const move = displacement(run.origin, edit?.move);
    const rect = quarterTurnRect(edit?.rect ?? run.rect, turn);
    rect.x += turn.dx;
    rect.y += turn.dy;
    const style = { ...edit?.style };
    const angle = ((style.turn ?? 0) + (turn.clockwise ? 1 : 3)) % 4;
    if (angle) style.turn = angle;
    else delete style.turn;
    return { rect, style, move: normaliseMove(move),
      offset: normaliseMove({ x: move.x - common.x, y: move.y - common.y }) };
  });
}
