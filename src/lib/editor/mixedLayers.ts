import { paintKey } from "./artworkGroups";
import { addedKey } from "./canvasLayout";
import { isStackable, LAYER_TOP, withLayerSlot, type LayerDir, type LayerPlacement } from "./layerOrder";
import type { NativePaintEdit, NativePaintItem } from "./nativePaint";
import { cloneObject } from "./serialize";
import type { CanvasGroup, EditObject, SourcePaintObject } from "./types";

export { LAYER_TOP };

interface PageBinding {
  pageIndex: number;
  sourcePageIndex: number;
  sourceFingerprint: string;
}
export interface MixedInput extends PageBinding {
  objects: EditObject[];
  groups?: readonly CanvasGroup[];
  native: readonly NativePaintItem[];
  isLocked?: (o: EditObject) => boolean;
}
export interface MixedLayer {
  id: string;
  locked: boolean;
  native?: NativePaintItem;
  added?: EditObject;
  original?: true;
}
type Direction = LayerDir | LayerPlacement;
export interface MixedPlan extends PageBinding {
  before: EditObject[];
  overlays: { id: string; below: number }[];
  /** Omitted when the native permutation stays intact. Empty restores it. */
  artwork?: NativePaintEdit[];
  /** Enough to check a delayed proof again, without storing UI callbacks. */
  request: Pick<MixedInput, "native" | "groups"> & { id: string; dir: Direction };
}

const validIndex = (n: number) => Number.isSafeInteger(n) && n >= 0 && n < LAYER_TOP;
const samePage = (a: PageBinding, b: Omit<PageBinding, "pageIndex">) =>
  a.sourcePageIndex === b.sourcePageIndex && a.sourceFingerprint === b.sourceFingerprint;

/** Validate the current permutation, including its correspondence with the
 * page's committed edits. Stacks are independent PDF paint sequences. */
function validNative(items: readonly NativePaintItem[], edits: NativePaintEdit[]) {
  const ids = new Set<string>(), stacks = new Set<string>();
  const changed = new Map(edits.map((edit) => [edit.locator, edit]));
  if (changed.size !== edits.length) return false;
  const ranks = new Set<number>();
  let stack: string | undefined, text = -1, max = -1;
  for (const item of items) {
    if (!item.locator || ids.has(item.locator)) return false;
    ids.add(item.locator);
    if (item.stack !== stack) {
      if (max >= ranks.size || stacks.has(item.stack)) return false;
      stacks.add(item.stack);
      stack = item.stack;
      ranks.clear();
      text = max = -1;
    }
    const original = item.originalRank ?? item.rank;
    if (item.rank !== ranks.size || !validIndex(original) || ranks.has(original) ||
        (changed.get(item.locator)?.rank ?? original) !== item.rank) return false;
    ranks.add(original);
    max = Math.max(max, original);
    if (item.kind === "text") {
      if (original <= text) return false;
      text = original;
    }
  }
  return max < ranks.size && edits.every((e) => ids.has(e.locator));
}

/** Groups can refer to artwork locators, overlay ids, or underlying text
 * runs and photo occurrences. A partial native text block cannot be lifted. */
function membership(rows: MixedLayer[], input: MixedInput) {
  const byKey = new Map(rows.map((r) => [r.id, r]));
  const units = new Map<MixedLayer, Set<MixedLayer>>();
  for (const row of rows) for (const key of row.native?.members ?? []) byKey.set(key, row);
  for (const group of input.groups ?? []) {
    if (group.pageIndex !== input.pageIndex) continue;
    const keys = new Set(group.members);
    const members = new Set<MixedLayer>();
    let incomplete = keys.size < 2 || keys.size !== group.members.length;
    for (const key of keys) {
      const row = byKey.get(key);
      if (!row || row.original) { incomplete = true; continue; }
      members.add(row);
    }
    for (const row of members) {
      if (row.native && !keys.has(row.id) && row.native.members?.some((key) => !keys.has(key))) incomplete = true;
      const previous = units.get(row);
      if (previous) {
        incomplete = true;
        for (const other of previous) other.locked = true;
      }
      units.set(row, members);
    }
    if (incomplete || [...members].some((r) => r.locked)) for (const row of members) row.locked = true;
  }
  return units;
}

function buildStack(input: MixedInput) {
  const { objects, native, pageIndex, sourceFingerprint, sourcePageIndex } = input;
  if (!sourceFingerprint || !validIndex(pageIndex) || !validIndex(sourcePageIndex)) return null;
  let paint: SourcePaintObject | undefined;
  const overlays: MixedLayer[] = [], ids = new Set<string>();
  let last = 0;
  for (const o of objects) {
    if (o.pageIndex !== pageIndex) continue;
    if (o.kind === "sourcePaint" || o.kind === "sourceText" || o.kind === "sourceImage") {
      if (!samePage(input, o)) return null;
      if (o.kind === "sourcePaint") {
        if (paint) return null;
        paint = o;
      }
    }
    if (!isStackable(o)) continue;
    if (!o.id || ids.has(o.id)) return null;
    ids.add(o.id);
    const slot = o.layerSlot;
    if (slot && (!samePage(input, slot) || !validIndex(slot.below) || slot.below > native.length)) return null;
    const below = slot?.below ?? LAYER_TOP;
    if (below < last) return null;
    last = below;
    overlays.push({ id: addedKey(o.id), added: o, locked: !!o.locked || !!input.isLocked?.(o) });
  }
  if (!validNative(native, paint?.artwork ?? [])) return null;
  const rows: MixedLayer[] = [];
  let cursor = 0;
  // A page without addressable paint still has two sides: behind the
  // original program, or above it. The boundary itself cannot be dragged.
  for (let i = 0; i < Math.max(1, native.length); i++) {
    while (overlays[cursor]?.added?.layerSlot?.below === i) rows.push(overlays[cursor++]);
    const item = native[i];
    rows.push(item ? { id: paintKey(item.locator), native: item, locked: !!item.locked } :
      { id: "original", original: true, locked: false });
  }
  while (cursor < overlays.length) rows.push(overlays[cursor++]);
  return { rows, units: membership(rows, input), paint };
}

/** IDs are addedKey(id), paintKey(locator), or "original". Back to front. */
export function mixedStack(input: MixedInput): MixedLayer[] {
  return buildStack(input)?.rows ?? [];
}

/** Move one whole selection unit. Positions inside the target unit are not
 * drop zones, even if the drag landed on a middle member of that group. */
export function planMixedOrder(input: MixedInput, id: string, dir: Direction): MixedPlan | null {
  const stack = buildStack(input);
  if (!stack || input.objects.some((o) => o.pageIndex === input.pageIndex && o.kind === "redact")) return null;
  const { rows, units, paint } = stack;
  const from = rows.find((row) => row.id === id);
  if (!from || from.locked || from.original) return null;
  const moving = units.get(from) ?? new Set([from]);
  const members = rows.filter((r) => moving.has(r));
  const remaining = rows.filter((r) => !moving.has(r));
  let at: number;
  if (dir === "front" || dir === "back") at = dir === "front" ? remaining.length : 0;
  else {
    const above = typeof dir === "string" ? dir === "forward" : dir.side === "above";
    const target = typeof dir === "string"
      ? rows[above ? rows.indexOf(members[members.length - 1]) + 1 : rows.indexOf(members[0]) - 1]
      : remaining.find((r) => r.id === dir.targetId);
    if (!target) return null;
    const group = units.get(target);
    const edge = group ? remaining.filter((r) => group.has(r)) : [target];
    at = above ? remaining.indexOf(edge[edge.length - 1]) + 1 : remaining.indexOf(edge[0]);
  }
  const order = [...remaining.slice(0, at), ...members, ...remaining.slice(at)];
  if (order.every((r, i) => rows[i] === r) || order.some((r, i) => r.locked && rows[i] !== r)) return null;
  const { pageIndex, sourceFingerprint, sourcePageIndex, native, groups } = input;
  const overlays: MixedPlan["overlays"] = [];
  let below = 0, changed = false, lastText = -1;
  const ranks = new Map<string, number>();
  for (const row of order) {
    if (row.added) {
      overlays.push({ id: row.added.id, below: below === Math.max(1, native.length) ? LAYER_TOP : below });
    } else if (row.native) {
      const dest = native[below++];
      if (row.native.stack !== dest.stack) return null;
      if (!dest.rank) lastText = -1;
      if (row.native.kind === "text") {
        if (row.native.rank <= lastText) return null;
        lastText = row.native.rank;
      }
      ranks.set(row.native.locator, dest.rank);
      changed ||= dest !== row.native;
    } else below++;
  }
  const plan: MixedPlan = { before: input.objects, pageIndex, sourceFingerprint, sourcePageIndex,
    request: { id, dir, native, groups }, overlays };
  if (changed) {
    const edits = new Map(paint?.artwork.map((e) => [e.locator, e]));
    // Keep the source's stable order for signatures, and keep all unrelated
    // path, colour, turn and placement edits verbatim when ranks change.
    plan.artwork = [...native].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0)).flatMap((item) => {
      const { locator } = item;
      const next: NativePaintEdit = { ...edits.get(locator), locator };
      const rank = ranks.get(locator)!;
      if (rank !== (item.originalRank ?? item.rank)) next.rank = rank;
      else delete next.rank;
      return Object.keys(next).length > 1 ? [next] : [];
    });
  }
  return plan;
}

/** Build the same document for preview and commit. Fill only this page's
 * added slots; unrelated pages and annotations retain their identities. */
export function mixedOrderObjects(plan: MixedPlan, object?: SourcePaintObject | null): EditObject[] | null {
  const { before, pageIndex, sourcePageIndex, sourceFingerprint, artwork, overlays } = plan;
  if (!!artwork?.length !== !!object || (object && (!object.locked || object.kind !== "sourcePaint" ||
      object.pageIndex !== pageIndex || !samePage(plan, object) || !object.id ||
      JSON.stringify(object.artwork) !== JSON.stringify(artwork)))) return null;
  const byId = new Map(before.filter((o) => o.pageIndex === pageIndex && isStackable(o)).map((o) => [o.id, o]));
  const next: EditObject[] = [];
  let index = 0, replaced = false;
  for (const current of before) {
    if (current.pageIndex === pageIndex && isStackable(current)) {
      const slot = overlays[index++];
      const item = slot && byId.get(slot.id);
      if (!item || !byId.delete(item.id)) return null;
      next.push(withLayerSlot(item, slot.below === LAYER_TOP ? undefined :
        { sourceFingerprint, sourcePageIndex, below: slot.below }));
    } else if (artwork && current.pageIndex === pageIndex && current.kind === "sourcePaint") {
      if (object && object.id !== current.id) return null;
      if (object) next.push(cloneObject(object));
      replaced = true;
    } else next.push(current);
  }
  if (object && !replaced) {
    if (before.some((o) => o.id === object.id)) return null;
    next.push(cloneObject(object));
  }
  return index === overlays.length && !byId.size ? next : null;
}
