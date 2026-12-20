import type { ArtworkSource } from "./artworkSource";
import { isPaintAnchor, type NativePaint, type NativePaintEdit, type NativePaintItem } from "./nativePaint";
import { scaledRect, type ScaleAction } from "./sourceScale";
import { bounds, type SourceBlock } from "./sourceBlocks";
import type { CanvasGroup, PdfRect, Point } from "./types";

export const paintKey = (id: string) => "paint:" + id;

/** Groups refer to PDF occurrences, not layer names, paint ranks or array indices.
 * Keep missing members in the set so a partial reload can never split a move. */
export function artworkMembership(groups: CanvasGroup[], base: NativePaint[] = []) {
  const byId = new Map<string, string[]>();
  const source = new Map<string, string>();
  for (const group of groups) {
    if (!group.members.every((key) => key.startsWith("paint:"))) continue;
    const ids = group.members.map((key) => key.slice(6));
    for (const id of ids) byId.set(id, ids);
  }
  if (byId.size) for (const item of base) {
    if (byId.has(item.locator)) {
      // Keep separate text objects from reflowing into neighbours in paragraph view.
      for (const key of item.members ?? []) source.set(key, paintKey(item.locator));
    }
  }
  return { byId, source };
}

export function artworkSelection(ids: readonly string[], items: readonly NativePaintItem[],
  bindings: ReadonlyMap<string, ArtworkSource>) {
  const selected = new Set(ids);
  const shapes = new Map<string, NativePaintItem>();
  const targets: SourceBlock[] = [];
  let hint: string | undefined;
  for (const item of items) {
    if (!selected.delete(item.locator)) continue;
    if (item.locked || item.canMove === false) {
      hint = item.geometryHint ?? "This layer can't move with the selection.";
      break;
    }
    if (isPaintAnchor(item)) {
      const binding = bindings.get(item.locator);
      if (binding?.item !== item || !binding.targets.length) {
        hint = "This selection contains an unavailable PDF layer.";
        break;
      }
      targets.push(...binding.targets);
    } else shapes.set(item.locator, item);
  }
  if (selected.size) hint ??= "Wait for all group members to load.";
  return { targets, shapes, hint };
}

export interface QuarterTurn { type: "turn"; pivot: Point; clockwise: boolean }

/** Rotate in the PDF's y-up coordinate system. The page's own quarter turn
 * commutes with this turn, so the on-screen direction is always the same. */
export function quarterTurnRect(rect: PdfRect, { pivot, clockwise }: QuarterTurn) {
  const x = rect.x + rect.w / 2 - pivot.x, y = rect.y + rect.h / 2 - pivot.y;
  const sign = clockwise ? 1 : -1;
  return { x: pivot.x + sign * y - rect.h / 2, y: pivot.y - sign * x - rect.w / 2, w: rect.h, h: rect.w };
}

export function turnSelection(items: readonly NativePaintItem[], page: PdfRect, clockwise: boolean) {
  if (!items.length || items.some((item) => item.locked || (item.kind === "text" && !item.canMove) ||
    item.kind === "image" && (!item.canMove || item.fixedRatio))) return null;
  const { x, y, w, h } = bounds(items.map((item) => item.rect));
  const pivot = { x: x + w / 2, y: y + h / 2 };
  const turn: QuarterTurn = { type: "turn", pivot, clockwise };
  const box = quarterTurnRect({ x, y, w, h }, turn);
  if (box.w > page.w + 1e-6 || box.h > page.h + 1e-6) return null;
  // Translate the complete group just enough to fit, never clamp each member.
  const dx = Math.max(page.x, Math.min(page.x + page.w - box.w, box.x)) - box.x;
  const dy = Math.max(page.y, Math.min(page.y + page.h - box.h, box.y)) - box.y;
  return { ...turn, dx, dy };
}

/** Transform vector ink only. Text and images are moved by planBatch; their
 * ordering edits (and every unrelated edit) must survive byte-for-byte. */
export function transformShapes(base: NativePaint[], current: NativePaintEdit[],
  shapes: ReadonlyMap<string, NativePaintItem>, change: Point | ScaleAction | (QuarterTurn & { dx: number; dy: number })) {
  const edits = new Map(current.map((edit) => [edit.locator, edit]));
  let moved = 0;
  for (const { locator, rect, kind } of base) {
    const item = shapes.get(locator);
    if (!item) continue;
    if (isPaintAnchor(item) || item.kind !== kind || item.locked) return null;
    const rotation = "type" in change && change.type === "turn" ? change : null;
    const next = !("type" in change) ? { ...item.rect, x: item.rect.x + change.x, y: item.rect.y + change.y }
      : change.type === "scale" ? scaledRect(item.rect, change) : quarterTurnRect(item.rect, change);
    if (rotation) { next.x += rotation.dx; next.y += rotation.dy; }
    if (![next.x, next.y, next.x + next.w, next.y + next.h].every(Number.isFinite)) return null;
    const edit: NativePaintEdit = { ...edits.get(locator), locator };
    if (rotation) {
      const value = ((item.turn ?? 0) + (rotation.clockwise ? 1 : 3)) % 4;
      if (value) edit.turn = value;
      else delete edit.turn;
    }
    if (Math.abs(next.x - rect.x) < 1e-6 && Math.abs(next.y - rect.y) < 1e-6 &&
        Math.abs(next.w - rect.w) < 1e-6 && Math.abs(next.h - rect.h) < 1e-6) delete edit.rect;
    else edit.rect = next;
    if (Object.keys(edit).length === 1) edits.delete(locator);
    else edits.set(locator, edit);
    moved++;
  }
  return moved === shapes.size ? [...edits.values()] : null;
}
