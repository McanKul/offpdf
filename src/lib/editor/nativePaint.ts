import type { VectorPath, PdfRect, Point, SourceImageObject, SourceTextObject } from "./types";
import type { TextRun } from "@/lib/types";
import { bounds } from "./sourceBlocks";
import { validPath } from "./vectorPath";

/** Back-to-front order within a proven, independent paint sequence. */
export interface NativePaint {
  locator: string;
  kind: "rectangle" | "path" | "line" | "gradient" | "image" | "text";
  rect: PdfRect;
  /** Visible page intersected with the graphics clip. Never included in an edit. */
  moveBounds?: PdfRect;
  fill?: string | null;
  stroke?: string | null;
  members?: string[];
  copyFill?: boolean;
  copyPath?: { path: VectorPath; strokeWidth?: number };
  stack: string;
  rank: number;
}

// Coordinates may be page points or CSS pixels, but must share the same space.
// Clamp each component independently. A full-width table rule still moves up
// and down, even when the pointer drifts sideways. Don't push an already
// clipped edge inward on a zero delta or when constraining a group.
export function constrainTranslation(box: PdfRect, limits: PdfRect, delta: Point): Point {
  const axis = (start: number, span: number, low: number, length: number, d: number) =>
    Math.min(Math.max(0, low + length - (start + span)), Math.max(Math.min(0, low - start), d));
  return {
    x: axis(box.x, box.w, limits.x, limits.w, delta.x),
    y: axis(box.y, box.h, limits.y, limits.h, delta.y),
  };
}

export interface NativePaintEdit {
  locator: string;
  path?: VectorPath;
  /** Absolute clockwise quarter turns from the source path. */
  turn?: number;
  rect?: PdfRect;
  fill?: string;
  stroke?: string;
  rank?: number;
}
export type NativePaintItem = NativePaint & {
  turn?: number;
  sourceRect?: PdfRect;
  changed: boolean; name?: string; locked?: boolean; ordinal?: number; originalRank?: number;
  /** Derived locally from the source selection, never sent as paint edits. */
  canMove?: boolean; canResize?: boolean; canOpen?: boolean; fixedRatio?: boolean;
  geometryHint?: string; sourceChanged?: boolean;
};
export type ArtworkCommand =
  | { type: "style"; patch: Pick<NativePaintEdit, "rect" | "fill" | "stroke" | "path"> }
  | { type: "reorder"; target: string; side: "above" | "below" }
  | { type: "restore" };

export function paintItems(source: NativePaint[], edits: NativePaintEdit[]): NativePaintItem[] {
  const byId = new Map(edits.map((e) => [e.locator, e]));
  const groups = new Map<string, NativePaintItem[]>();
  for (const [index, p] of source.entries()) {
    const group = groups.get(p.stack) ?? [];
    const e = byId.get(p.locator);
    const geometry = p.copyPath && { sourceRect: p.rect,
      copyPath: { ...p.copyPath, path: e?.path ?? p.copyPath.path }, copyFill: !e?.path && p.copyFill };
    group.push({ ...p, ...e, ...geometry, ordinal: index + 1, originalRank: p.rank, changed: !!e });
    groups.set(p.stack, group);
  }
  return [...groups.values()].flatMap((group) => group.sort((a, b) => a.rank - b.rank));
}

/** Resolve anchor frames against this page's *actual* text and photo edits.
 * Coincident photos are distinct invocations, never matched by rectangle.
 * A deleted anchor still occupies its original slot in the permutation. */
export function paintFrames(items: NativePaintItem[], runs: readonly Pick<TextRun, "id" | "rect">[],
  texts: readonly SourceTextObject[], images: readonly SourceImageObject[]): NativePaintItem[] {
  if (!items.length || (!texts.length && !images.length)) return items;
  const originals = new Map(runs.map((r) => [r.id, r.rect]));
  const changed = new Map(texts.map((t) => [t.runId, t]));
  const photos = new Map(images.map((i) => [i.locator, i]));
  return items.map((item) => {
    if (item.kind === "image" && images.length) {
      if (item.members?.length !== 1) return { ...item, locked: true };
      const edit = photos.get(item.members[0]);
      if (!edit) return item;
      return edit.effects?.remove ? { ...item, locked: true } : { ...item, rect: edit.rect, sourceChanged: true };
    }
    if (item.kind === "text" && texts.length) {
      if (!item.members?.length) return { ...item, locked: true };
      if (!item.members.some((id) => changed.has(id))) return item;
      const boxes: PdfRect[] = [];
      for (const id of item.members) {
        const edit = changed.get(id);
        if (edit && !edit.text) continue;
        const box = edit?.rect ?? originals.get(id);
        if (!box) return { ...item, locked: true };
        boxes.push(box);
      }
      return boxes.length ? { ...item, rect: bounds(boxes), sourceChanged: true } : { ...item, locked: true };
    }
    return item;
  });
}

/** Mirror the source layer panel, using the edited line instead of leaking
 * deleted text into a tooltip. Names never become part of a paint edit. */
export function paintNames(items: NativePaintItem[], runs: readonly Pick<TextRun, "id" | "text">[],
  edits: readonly Pick<SourceTextObject, "runId" | "text">[], images: readonly { locator: string }[]): NativePaintItem[] {
  if (!items.length) return items;
  const text = new Map(runs.map((r) => [r.id, r.text]));
  for (const edit of edits) text.set(edit.runId, edit.text);
  const photos = new Map(images.map((photo, i) => [photo.locator, i + 1]));
  return items.map((item) => {
    if (!item.members?.length) return item;
    if (item.kind === "image" && item.members.length === 1) {
      const index = photos.get(item.members[0]);
      if (index) return { ...item, name: "Image " + index };
    }
    if (item.kind === "text") {
      for (const id of item.members) {
        const line = text.get(id)?.trim();
        if (!line) continue;
        const lead = line.slice(0, 162).replace(/\s+/gu, " ");
        const chars = Array.from(lead);
        const name = chars.length > 80 || line.length > 162 ? chars.slice(0, 80).join("") + "…" : lead;
        return { ...item, name };
      }
    }
    return item;
  });
}

export function paintName(item: NativePaintItem, index: number): string {
  return item.name ?? item.kind[0].toUpperCase() + item.kind.slice(1) + " " + (item.ordinal ?? index + 1);
}

/** Geometry and content belong to the source editor, not the paint edit. */
export const isPaintAnchor = (item: NativePaint) => item.kind === "text" || item.kind === "image";

/** Inclusive indices in back-to-front order. Images and shapes can move
 * freely within a section. Only text blocks must retain their reading order. */
export function paintSlots(group: readonly NativePaintItem[], index: number) {
  if (group[index].kind !== "text") return { first: 0, last: group.length - 1 };
  let first = index, last = index;
  while (first > 0 && group[first - 1].kind !== "text") first--;
  while (last + 1 < group.length && group[last + 1].kind !== "text") last++;
  return { first, last };
}

/** Removing the dragged row shifts later target indices by one. */
export function paintDestination(from: number, target: number, side: "above" | "below") {
  return target + Number(side === "above") - Number(from < target);
}

function difference(base: NativePaint, item: NativePaint & { turn?: number }) {
  const edit: NativePaintEdit = { locator: base.locator };
  if (base.rank !== item.rank) edit.rank = item.rank;
  if (!isPaintAnchor(item)) {
    const path = item.copyPath?.path;
    if (path && base.copyPath && path !== base.copyPath.path &&
        JSON.stringify(path.commands) !== JSON.stringify(base.copyPath.path.commands)) edit.path = path;
    if (item.turn) edit.turn = item.turn;
    if (item.fill && base.fill && base.fill.toLowerCase() !== item.fill.toLowerCase()) edit.fill = item.fill;
    if (item.stroke && base.stroke && base.stroke.toLowerCase() !== item.stroke.toLowerCase()) edit.stroke = item.stroke;
    if ((["x", "y", "w", "h"] as const).some((k) => Math.abs(base.rect[k] - item.rect[k]) > 1e-6)) {
      edit.rect = item.rect;
    }
  }
  return Object.keys(edit).length === 1 ? [] : [edit];
}

/** Recompute the permutation, including displaced rows, from immutable source
 * positions. Restoring one row must not destroy its neighbours' colour edits. */
export function paintEdits(source: NativePaint[], items: readonly NativePaintItem[],
  id: string, command: ArtworkCommand): NativePaintEdit[] | null {
  const row = items.find((i) => i.locator === id);
  const originals = new Map(source.map((p) => [p.locator, p]));
  const base = originals.get(id);
  if (!row || !base || row.locked) return null;
  const group = items.filter((i) => i.stack === row.stack);
  // Reject stale permutations too, even when the next command only edits ink.
  let previousText = -1;
  for (const [rank, item] of group.entries()) {
    const original = originals.get(item.locator);
    if (!original || original.stack !== item.stack || original.kind !== item.kind || item.rank !== rank) return null;
    if (item.kind === "text") {
      if (original.rank <= previousText) return null;
      previousText = original.rank;
    }
  }
  if (command.type === "style") {
    if (isPaintAnchor(row)) return null;
    const { path, ...patch } = command.patch;
    if (path !== undefined && (!row.copyPath || !validPath(path))) return null;
    group[row.rank] = { ...row, ...patch, ...(path && { copyPath: { ...row.copyPath, path } }) };
  } else {
    let dest = base.rank;
    if (command.type === "reorder") {
      const target = group.find((i) => i.locator === command.target);
      if (!target || target === row) return null;
      dest = paintDestination(row.rank, target.rank, command.side);
    }
    const { first, last } = paintSlots(group, row.rank);
    if (dest < first || dest > last) return null;
    if (group.slice(Math.min(dest, row.rank), Math.max(dest, row.rank) + 1).some((i) => i.locked)) return null;
    group.splice(row.rank, 1);
    group.splice(dest, 0, command.type === "restore" ? { ...base, changed: false } : row);
  }
  const byId = new Map(items.map((p) => [p.locator, p]));
  group.forEach((p, rank) => byId.set(p.locator, { ...p, rank }));
  return source.flatMap((p) => difference(p, byId.get(p.locator) ?? p));
}
