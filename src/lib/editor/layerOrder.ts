import { addedKey } from "./canvasLayout";
import { isClosedShapeObject, type CanvasGroup, type EditObject, type LayerOrderRecord, type LayerSlot } from "./types";

export type LayerDir = "front" | "back" | "forward" | "backward";
export type LayerSide = "above" | "below";
export type LayerPlacement = { targetId: string; side: LayerSide };
export const LAYER_TOP = 0xffff_ffff;

// Only the added page-content stream paints in array order. Native edits,
// redactions and PDF annotations go through independent export paths.
export function isStackable(o: EditObject) {
  return isClosedShapeObject(o) || o.kind === "vector" || o.kind === "image" || o.kind === "text" ||
    o.kind === "line" || o.kind === "ink";
}

export function withLayerSlot(o: EditObject, slot?: LayerSlot): EditObject {
  const current = o.layerSlot;
  if (slot?.below === current?.below && slot?.sourcePageIndex === current?.sourcePageIndex &&
      slot?.sourceFingerprint === current?.sourceFingerprint) return o;
  const copy = { ...o };
  if (slot) copy.layerSlot = { ...slot };
  else delete copy.layerSlot;
  return copy;
}

/** Each entry parallels only the overlays that the PDF content writer paints.
 * No order record is needed when every overlay is in the foreground. */
export function layerOrderRecords(objects: EditObject[]) {
  const pages = new Map<number, LayerOrderRecord>();
  for (const o of objects) {
    const { pageIndex, layerSlot: slot } = o;
    if (!slot || !isStackable(o)) continue;
    const record = pages.get(pageIndex);
    if (!slot.sourceFingerprint || !Number.isSafeInteger(slot.sourcePageIndex) || slot.sourcePageIndex < 0 ||
        !Number.isInteger(slot.below) || slot.below < 0 || slot.below >= LAYER_TOP ||
        (record && (slot.sourceFingerprint !== record.sourceFingerprint || slot.sourcePageIndex !== record.sourcePageIndex))) {
      throw new Error("Layer order no longer matches the original PDF page.");
    }
    if (!record) pages.set(pageIndex, { kind: "layerOrder", pageIndex, sourceFingerprint: slot.sourceFingerprint,
      sourcePageIndex: slot.sourcePageIndex, slots: [] });
  }
  if (!pages.size) return [];
  for (const o of objects) {
    const record = pages.get(o.pageIndex);
    if (!record || !isStackable(o)) continue;
    const below = o.layerSlot?.below ?? LAYER_TOP;
    if (record.slots.length && below < record.slots[record.slots.length - 1])
      throw new Error("The added layers are no longer in paint order.");
    record.slots.push(below);
  }
  return [...pages.values()];
}

type Layer = {
  rank: number;
  count: number;
  members: EditObject[];
  movable: boolean;
};

/** Index in paint order, not group creation or selection order. Mixed groups
 * cannot be lifted out of the original PDF's content stream. */
export function layerStack(
  objects: EditObject[], groups: CanvasGroup[] = [], isHidden?: (object: EditObject) => boolean,
) {
  const membership = new Map<string, CanvasGroup>();
  for (const group of groups) for (const key of group.members) membership.set(key, group);
  const units = new Map<CanvasGroup | EditObject, EditObject[]>();
  const counts = new Map<number, number>();
  const stack = new Map<string, Layer>();
  for (const o of objects) {
    if (!isStackable(o)) continue;
    const unit = membership.get(addedKey(o.id)) ?? o;
    const members = units.get(unit) ?? [];
    members.push(o);
    units.set(unit, members);
    const rank = (counts.get(o.pageIndex) ?? 0) + 1;
    counts.set(o.pageIndex, rank);
    stack.set(o.id, { rank, count: 0, members, movable: false });
  }
  for (const [unit, members] of units) {
    const movable = (!("members" in unit) || members.length === unit.members.length) &&
      members.every((o) => o.pageIndex === unit.pageIndex && !o.locked && !isHidden?.(o));
    for (const member of members) {
      const layer = stack.get(member.id)!;
      layer.count = counts.get(member.pageIndex)!;
      layer.movable = movable;
    }
  }
  return stack;
}

/** Resolve keyboard and inspector operations using the same group edges as drag. */
export function layerStep(stack: Map<string, Layer>, id: string, dir: LayerDir): LayerPlacement | null {
  const from = stack.get(id);
  if (!from?.movable) return null;
  const above = dir === "front" || dir === "forward";
  const edge = from.members[above ? from.members.length - 1 : 0];
  const rank = stack.get(edge.id)!.rank;
  let targetId: string | undefined;
  for (const [candidate, layer] of stack) {
    if (layer.members[0].pageIndex !== edge.pageIndex || layer.members === from.members) continue;
    if (dir === "forward" && layer.rank <= rank) continue;
    if (dir === "backward" && layer.rank >= rank) continue;
    targetId = candidate;
    if (dir === "back" || dir === "forward") break;
  }
  return targetId === undefined ? null : { targetId, side: above ? "above" : "below" };
}

/** Fill only this page's overlay slots. Other pages, native edits and annotations
 * keep both their positions and identities in the document. */
export function reorderOnPage(
  objects: EditObject[], id: string, direction: LayerDir | LayerPlacement, groups?: CanvasGroup[],
): EditObject[] | null {
  const stack = layerStack(objects, groups);
  const from = stack.get(id);
  if (!from?.movable) return null;
  const placement = typeof direction === "string" ? layerStep(stack, id, direction) : direction;
  if (!placement) return null;
  const target = stack.get(placement.targetId);
  const page = from.members[0].pageIndex;
  if (!target || target.members === from.members || target.members.some((o) => o.pageIndex !== page)) return null;

  const next = objects.slice();
  const slots: number[] = [];
  const remaining: EditObject[] = [];
  objects.forEach((o, index) => {
    const layer = stack.get(o.id);
    if (!layer || o.pageIndex !== page) return;
    slots.push(index);
    if (layer.members !== from.members) remaining.push(o);
  });
  const above = placement.side === "above";
  const edge = target.members[above ? target.members.length - 1 : 0];
  const at = remaining.indexOf(edge) + (above ? 1 : 0);
  // Legacy added-only UI has no native rows to target. Match the destination
  // edge's insertion point; never change a third layer's relation to the PDF.
  const moved = from.members.map((member) => withLayerSlot(member, edge.layerSlot));
  const order = [...remaining.slice(0, at), ...moved, ...remaining.slice(at)];
  slots.forEach((slot, i) => { next[slot] = order[i]; });
  return slots.some((slot) => next[slot] !== objects[slot]) ? next : null;
}
