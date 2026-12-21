import { useLayoutEffect, useMemo } from "react";
import { Icon } from "@/components/ui/Icon";
import { paintName } from "@/lib/editor/nativePaint";
import { paintKey } from "@/lib/editor/artworkGroups";
import type { MixedLayer } from "@/lib/editor/mixedLayers";
import type { EditSession } from "../useEditSession";
import { useOrderDrag } from "../useLayerOrder";
import { LayerActions } from "./LayerActions";
import type { SourceCanvas } from "./useSourceCanvas";
import type { MixedLayers } from "./useMixedLayers";
import "./MixedLayerPanel.css";

const controls = [
  ["front", "Bring to front", "chevronsUp"],
  ["forward", "Bring forward", "chevronUp"],
  ["backward", "Send backward", "chevronDown"],
  ["back", "Send to back", "chevronsDown"],
] as const;

function label(row: MixedLayer, index: number) {
  if (row.native) return paintName(row.native, index);
  const o = row.added;
  if (!o) return "Original PDF";
  if (o.kind === "text") return o.content.trim() || "Text";
  if (o.kind === "rect") return "Rectangle";
  return o.kind[0].toUpperCase() + o.kind.slice(1);
}

function iconFor(row: MixedLayer) {
  const kind = row.native?.kind ?? row.added?.kind;
  if (kind === "text") return "type";
  if (kind === "image") return "image";
  if (kind === "ink" || kind === "vector" || kind === "path") return "pencil";
  return kind === "line" ? "slash" : "rectangle";
}

export function MixedLayerPanel({ order, canvas, session, pageIndex }: {
  order: MixedLayers; canvas: SourceCanvas; session: EditSession; pageIndex: number;
}) {
  const { layers, disabled, move } = order;
  const paint = canvas.artwork;
  const stack = useMemo(() => new Map(layers.map((row) => [row.id, {
    movable: !row.locked && !row.original, members: [{ id: row.id, pageIndex }],
  }])), [layers, pageIndex]);
  const { list, drag, drop, onKey, setDrag } = useOrderDrag(stack, disabled ? undefined :
    (id, targetId, side) => void move(id, { targetId, side }), (id, dir) => void move(id, dir));
  const keys = new Set(paint.active ? paint.selection?.map(paintKey) : canvas.chosen.map((o) => o.key));
  const selected = layers.filter((r) => keys.has(r.id) || r.native?.members?.some((k) => keys.has(k)));
  const selectedSet = new Set(selected);
  const primary = selected.length === 1 || canvas.canUngroup || paint.active && paint.canUngroup ? selected[0] : null;
  const focusId = primary?.id ?? (paint.active && paint.selected ? paintKey(paint.selected) : undefined);
  useLayoutEffect(() => {
    const tree = list.current;
    if (!tree || !focusId || drag) return;
    const row = Array.from(tree.children).find((el) => el.getAttribute("data-layer-id") === focusId);
    if (!row) return;
    const bounds = tree.getBoundingClientRect(), rect = row.getBoundingClientRect();
    tree.scrollTop += Math.max(0, rect.bottom - bounds.bottom) + Math.min(0, rect.top - bounds.top);
  }, [focusId, list, layers, drag]);
  const names = useMemo(() => layers.map(label), [layers]);
  function pick(row: MixedLayer, add: boolean) {
    if (row.added) {
      if (paint.active) paint.setActive(false);
      canvas.toggle(row.id, add && !paint.active);
    } else if (row.native) {
      if (!paint.active) paint.setActive(true);
      if (paint.active && add && paint.toggle) paint.toggle(row.native.locator);
      else paint.select(row.native.locator);
    }
  }

  return <section className="sc-panel np-panel ml-panel" data-selection={focusId ? "active" : undefined} data-source-text="" aria-label="Layers">
    <div className="sc-title"><strong>Layers</strong><span>{layers.length}</span></div>
    <div className="ml-tools">
      <span>Front to back</span>
      <div role="group" aria-label="Layer order">
        {controls.map(([dir, name, icon]) =>
          <button key={dir} type="button" className="btn btn--ghost btn--sm"
            title={name} aria-label={name} disabled={!primary || disabled || !order.canMove(primary.id, dir)}
            onClick={() => primary && void move(primary.id, dir)}><Icon name={icon} size={15} /></button>)}
      </div>
    </div>
    <ul ref={list} className="sc-tree np-layers" aria-label="Page drawing order">
      {layers.map((row, i) => {
        const name = names[i];
        const active = selectedSet.has(row);
        const o = row.added;
        return <li key={row.id} data-layer-id={row.id} data-dragging={drag?.id === row.id || undefined}
          data-native-paint-id={row.native?.locator} data-canvas-key={o ? row.id : undefined}
          data-drop={drop?.targetId === row.id ? drop.side : undefined}>
          <button type="button" className="pdf-editor__layer-grip" aria-label={"Reorder " + name}
            aria-keyshortcuts="ArrowUp ArrowDown Home End" disabled={disabled || row.original || row.locked}
            title="Drag to reorder · ↑ ↓ one step · Home / End to front / back"
            onKeyDown={(e) => onKey(e, row.id)}
            onPointerDown={(e) => {
              if (drag || e.button !== 0) return;
              e.preventDefault();
              setDrag({ id: row.id, pointerId: e.pointerId });
            }}><Icon name="grip" size={15} /></button>
          <button type="button" className="sc-row" aria-pressed={active}
            disabled={canvas.frozen || !!row.original || (o ? canvas.view.protectedObject(o) : !!paint.blocker || row.native?.locked)}
            onClick={(e) => pick(row, e.shiftKey || e.metaKey || e.ctrlKey)}>
            <Icon name={iconFor(row)} size={15} /><span title={name} dir="auto">{name}</span>
            {!o && <small className="ml-source">PDF</small>}
            {row.native?.fill && <span className="np-dot" aria-hidden="true" style={{ background: row.native.fill }} />}
          </button>
          {o && <LayerActions canvas={canvas} itemKey={row.id} label={name} />}
          {o && !row.locked && !canvas.index.byKey.get(row.id)?.group &&
            <button type="button" className="ml-delete" aria-label={"Delete " + name} disabled={canvas.frozen}
              onClick={() => session.remove([o.id])}>×</button>}
        </li>;
      }).reverse()}
    </ul>
    {paint.blocker && <div className="sc-detail">{paint.blocker}</div>}
    {order.ordering && <div role="status" className="sc-detail">Checking layer order…</div>}
  </section>;
}
