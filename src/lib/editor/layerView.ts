import { addedKey, memberKeys, type Unit } from "./canvasLayout";
import type { CanvasGroup, EditObject } from "./types";

export const objectKey = (o: EditObject) => o.kind === "sourceText" ? o.runId :
  o.kind === "sourceImage" ? o.locator : addedKey(o.id);

export type ViewFlag = "locked" | "hidden";
export type ViewFlags = Record<ViewFlag, ReadonlySet<string>>;
export const clearView: ViewFlags = { locked: new Set(), hidden: new Set() };

// History may restore a group after its members were locked separately.
// Derive the entire effective group without changing the user's stored flags.
export function groupFlags(flags: ViewFlags, groups: CanvasGroup[]): ViewFlags {
  function extend(keys: ReadonlySet<string>) {
    if (!keys.size || !groups.length) return keys;
    const result = new Set(keys);
    for (const g of groups) {
      if (g.members.some((k) => keys.has(k))) for (const k of g.members) result.add(k);
    }
    return result;
  }
  return { locked: extend(flags.locked), hidden: extend(flags.hidden) };
}

// A locked or hidden line must not be absorbed by the neighbouring paragraph
// when switching back from Lines. Real group IDs remain the selection index.
export function partitionLayers(groups: ReadonlyMap<string, string>, flags: ViewFlags) {
  if (!flags.locked.size && !flags.hidden.size) return groups;
  const partitions = new Map(groups);
  for (const key of [...flags.locked, ...flags.hidden]) {
    partitions.set(key, JSON.stringify([groups.get(key), flags.locked.has(key), flags.hidden.has(key)]));
  }
  return partitions;
}

export function canToggleLayer(unit: Unit | undefined, flag: ViewFlag) {
  return !!unit && !unit.incomplete && unit.items.every((i) =>
    !i.locked && !(flag === "hidden" && (i.kind === "added" && i.object.kind === "redact" ||
        i.kind === "text" && i.lines.some(({ run }) => run.moveOnly))));
}

export function toggleLayer(flags: ViewFlags, unit: Unit, flag: ViewFlag): ViewFlags {
  const members = unit.items.flatMap(memberKeys);
  const remove = members.some((k) => flags[flag].has(k));
  if (!remove && !canToggleLayer(unit, flag)) return flags;
  const next = new Set(flags[flag]);
  for (const k of members) {
    if (remove) next.delete(k); else next.add(k);
  }
  return { ...flags, [flag]: next };
}
