import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { clearView, groupFlags, objectKey, toggleLayer, type ViewFlag, type ViewFlags } from "@/lib/editor/layerView";
import type { Unit } from "@/lib/editor/canvasLayout";
import type { CanvasGroup, EditObject } from "@/lib/editor/types";
import type { SourceTextPage } from "./SourceTextMode";

// Locks survive navigation within the document. Visibility is deliberately
// transient: changing page/tool always leaves the full page visible.
export function useLayerView(page: SourceTextPage, active: boolean, groups: CanvasGroup[]) {
  const scope = JSON.stringify([page.path, page.sourcePageIndex, page.pageIndex, page.fingerprint]);
  const [locks, setLocks] = useState(() => new Map<string, ViewFlags["locked"]>());
  const [peek, setPeek] = useState<{ scope: string; hidden: ViewFlags["hidden"] } | null>(null);
  const showAll = useCallback(() => setPeek(null), []);
  useLayoutEffect(() => {
    if (peek && (!active || peek.scope !== scope)) showAll();
  }, [scope, active, peek, showAll]);
  const hidden = active && peek?.scope === scope ? peek.hidden : clearView.hidden;
  const locked = locks.get(scope) ?? clearView.locked;
  const flags = useMemo(() => groupFlags({ locked, hidden }, groups), [locked, hidden, groups]);
  const protectedKey = useCallback((key: string) => flags.locked.has(key) || flags.hidden.has(key), [flags]);
  const protectedObject = useCallback((obj: EditObject) => protectedKey(objectKey(obj)), [protectedKey]);
  const isHidden = useCallback((obj: EditObject) => flags.hidden.has(objectKey(obj)), [flags]);

  function toggle(unit: Unit, flag: ViewFlag) {
    const next = toggleLayer({ locked, hidden }, unit, flag);
    if (flag === "hidden") setPeek(next.hidden.size ? { scope, hidden: next.hidden } : null);
    else setLocks((prev) => {
      const map = new Map(prev);
      if (next.locked.size) map.set(scope, next.locked); else map.delete(scope);
      return map;
    });
  }
  return { flags, protectedKey, protectedObject, isHidden, toggle, showAll };
}
