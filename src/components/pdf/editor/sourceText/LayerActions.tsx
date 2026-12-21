import { Icon } from "@/components/ui/Icon";
import { canToggleLayer } from "@/lib/editor/layerView";
import type { SourceCanvas } from "./useSourceCanvas";

export function LayerActions({ canvas, itemKey, label }: {
  canvas: SourceCanvas; itemKey: string; label: string;
}) {
  const unit = canvas.index.byKey.get(itemKey);
  if (!unit) return null;
  const { locked, hidden } = canvas.view.flags;
  const lock = locked.has(itemKey);
  const hide = hidden.has(itemKey);
  const name = unit.group ? "group containing " + label : label;
  const disabled = canvas.frozen || canvas.original;
  if (!lock && !hide && !canToggleLayer(unit, "locked")) return null;
  return <span className="sc-layer-actions">
    <button type="button" aria-label={(lock ? "Unlock " : "Lock ") + name} aria-pressed={lock}
      title={lock ? "Unlock in editor" : "Lock in editor"} disabled={disabled}
      onClick={() => canvas.toggleLayer(itemKey, "locked")}>
      <Icon name={lock ? "lock" : "unlock"} size={14} />
    </button>
    {(hide || canToggleLayer(unit, "hidden")) && <button type="button" aria-pressed={hide}
      aria-label={(hide ? "Show " : "Hide ") + name + " in editor"}
      title={hide ? "Show in editor" : "Hide in editor only · Included in saved PDF"} disabled={disabled}
      onClick={() => canvas.toggleLayer(itemKey, "hidden")}>
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
        <circle cx="12" cy="12" r="3" />
        {hide && <path d="M3 3l18 18" />}
      </svg>
    </button>}
  </span>;
}
