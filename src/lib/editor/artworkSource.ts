import { isSource, memberKeys, type Unit } from "./canvasLayout";
import { isPaintAnchor, type NativePaintItem } from "./nativePaint";
import type { BlockAction } from "./sourceBatch";
import { canEditParagraph, lineText, type SourceBlock } from "./sourceBlocks";
import type { PdfRect } from "./types";

export interface ArtworkSource {
  item: NativePaintItem;
  targets: SourceBlock[];
}

/** A PDF text object and a user-visible paragraph need not have the same
 * boundaries. Only move a union of complete, independently movable blocks.
 * A source run ID can be the second line of a block, not necessarily its key. */
export function bindArtwork(items: readonly NativePaintItem[], byKey: ReadonlyMap<string, Unit>) {
  const bindings = new Map<string, ArtworkSource>();
  const owners = new Set<string>(), ambiguous = new Set<string>();
  for (const item of items) {
    for (const id of item.members ?? []) {
      if (owners.has(id)) ambiguous.add(id);
      owners.add(id);
    }
  }
  const frames = items.map((item) => {
    if (!isPaintAnchor(item) || item.locked) return item;
    const unavailable = (geometryHint: string): NativePaintItem => ({
      ...item, canMove: false, canOpen: false, canResize: false, geometryHint,
    });
    const members = new Set(item.members);
    const unknown = "This layer can change order, but its contents can't be moved separately.";
    const partial = "This layer contains part of a paragraph. Switch to Lines in PDF layers to move it separately.";
    if (!members.size || (item.kind === "image" && members.size !== 1)) return unavailable(unknown);
    const blocks = new Set<SourceBlock>();
    const seen = new Set<Unit>();
    for (const id of members) {
      const unit = byKey.get(id);
      if (!unit || ambiguous.has(id) || unit.incomplete) return unavailable(unknown);
      if (unit.group) return unavailable("Move this group in PDF layers, or ungroup it first.");
      if (unit.items.length > members.size) return unavailable(partial);
      if (seen.has(unit)) continue;
      seen.add(unit);
      for (const block of unit.items) {
        if (!isSource(block) || block.kind !== item.kind) return unavailable(unknown);
        if (block.locked) return unavailable(block.locked);
        if (block.kind === "text" && block.lines.some(({ run }) => !run.editable && !run.moveOnly)) return unavailable(unknown);
        blocks.add(block);
      }
    }
    const targets = [...blocks];
    const ids = targets.flatMap(memberKeys);
    if (ids.length !== members.size || ids.some((id) => !members.has(id))) {
      return unavailable(partial);
    }
    const [block] = targets;
    if (block.kind === "image" && (!block.image.movable || block.edit?.effects?.remove)) return unavailable(unknown);
    if (block.kind === "text" && !targets.some((b) => b.kind === "text" && b.lines.some(lineText))) {
      return unavailable("Restore the removed text in PDF layers first.");
    }
    const frame: NativePaintItem = {
      ...item, canMove: true, canResize: block.kind === "image",
      fixedRatio: block.kind === "image" && !!block.image.tilted,
      canOpen: targets.length === 1 && (block.kind === "image" || canEditParagraph(block)),
      geometryHint: targets.length > 1 ? "Move these lines together. Edit individual paragraphs in PDF layers." : undefined,
    };
    bindings.set(item.locator, { item: frame, targets });
    return frame;
  });
  return { frames, bindings };
}

/** Paint locators describe order, not geometry edits to source content.
 * Translate relative to the current ink (not a wider paragraph wrap frame).
 * A pure translation keeps image size, crop, replacement and other effects. */
export function artworkAction({ item }: ArtworkSource, rect: PdfRect): Extract<BlockAction, { type: "move" | "resize" }> | null {
  const from = item.rect;
  const { x, y, w, h } = rect;
  if (!item.canMove || ![x, y, w, h, x + w, y + h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  if (Math.abs(w - from.w) > 1e-6 || Math.abs(h - from.h) > 1e-6) {
    if (!item.canResize || item.kind !== "image") return null;
    if (item.fixedRatio && Math.abs(w - h * from.w / from.h) > 0.001) return null;
    return { type: "resize", rect };
  }
  if (Math.abs(x - from.x) < 1e-6 && Math.abs(y - from.y) < 1e-6) return null;
  return { type: "move", delta: { x: x - from.x, y: y - from.y } };
}
