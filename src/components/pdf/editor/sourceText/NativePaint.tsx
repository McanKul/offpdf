import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Icon } from "@/components/ui/Icon";
import type { PdfRect, Point } from "@/lib/editor";
import { paintDestination, paintName, paintSlots, type NativePaintItem } from "@/lib/editor/nativePaint";
import { bounds } from "@/lib/editor/sourceBlocks";
import type { PageLayout } from "../PageSurface";
import { NativePaintInspector } from "./NativePaintInspector";
import "./NativePaint.css";

export { NativePaintLayer } from "./NativePaintLayer";

export interface NativePaintControls {
  active: boolean;
  setActive(enabled: boolean): void;
  items: readonly NativePaintItem[];
  selected: string | null;
  selection?: readonly string[];
  select(locator: string | null): void;
  toggle?(id: string): void;
  selectionFor?(id: string): readonly string[];
  isGrouped?(id: string): boolean;
  canGroup?: boolean;
  canUngroup?: boolean;
  group?(ungroup: boolean): void;
  selectionHint?: string;
  canMoveSelection?: boolean;
  /** Translation in unrotated PDF coordinates. */
  moveSelection?(delta: Point): void;
  previewSelection?(delta: Point): void;
  canScaleSelection?: boolean;
  turnSelection?(clockwise: boolean, page: PageLayout["geometry"]): void;
  scaleHint?: string;
  /** Relative to the current size (1 = 100%), around an unrotated PDF point. */
  scaleSelection?(scale: number, pivot: Point): void;
  previewScaleSelection?(scale: number, pivot: Point): void;
  disabled: boolean;
  pending: boolean;
  error?: string;
  blocker?: string;
  openSource?(locator: string, hit?: Point): void;
  replacePicture?(geometry: PageLayout["geometry"]): Promise<boolean>;
  previewSource?(locator: string, rect: PdfRect): void;
  cancelPreview?(): void;
  lockRatio?: boolean;
  setLockRatio?(value: boolean): void;
  snap?: boolean;
  apply(locator: string, patch: { rect?: PdfRect; fill?: string; stroke?: string; path?: import("@/lib/editor/types").VectorPath }): void;
  reorder(locator: string, targetLocator: string, side: "above" | "below"): void;
  restore(locator: string): void;
}

type Props = { tabbed?: boolean; unified?: boolean; paint: NativePaintControls; layout: PageLayout | null };
const icons = { rectangle: "rectangle", path: "pencil", gradient: "rectangle", line: "slash", image: "image", text: "type" } as const;
type Row = {
  item: NativePaintItem; name: string; grouped: boolean; peers: NativePaintItem[]; index: number; first: number; last: number;
};

// Rows display front first. Single-object moves cannot cross a group member,
// a lock or an unsupported span, even when dragging an unrelated row.
function buildRows(items: readonly NativePaintItem[], isGrouped: NativePaintControls["isGrouped"]) {
  const rows = new Map<string, Row>();
  const grouped = items.map((item) => !!isGrouped?.(item.locator));
  const fixed = (index: number) => items[index].locked || grouped[index];
  let movable = false, constrained = false;
  for (let end = items.length - 1; end >= 0;) {
    let start = end;
    while (start > 0 && !fixed(end) && !fixed(start - 1) &&
      items[start - 1].stack === items[end].stack) start--;
    // Preserve PDF order in peers for the same slot calculations as export.
    const peers = items.slice(start, end + 1);
    for (let index = peers.length - 1; index >= 0; index--) {
      const item = peers[index];
      const { first, last } = paintSlots(peers, index);
      movable ||= first !== last;
      constrained ||= first !== 0 || last !== peers.length - 1;
      const name = paintName(item, start + index);
      rows.set(item.locator, { item, name, grouped: grouped[start + index], peers, index, first, last });
    }
    end = start - 1;
  }
  return { rows, movable, constrained };
}

type Drop = { id: string; side: "above" | "below" };
function Layers({ paint, rows, selection, disabled }: {
  paint: NativePaintControls; rows: Map<string, Row>; selection: ReadonlySet<string>; disabled: boolean;
}) {
  const list = useRef<HTMLUListElement>(null);
  const [drag, setDrag] = useState<{ id: string; pointer: number; source: Row } | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const { reorder } = paint;
  const orderDisabled = disabled || selection.size > 1;

  useLayoutEffect(() => {
    if (!drag) return;
    const cancel = () => { setDrag(null); setDrop(null); };
    const source = rows.get(drag.id);
    if (orderDisabled || source !== drag.source || source.first === source.last) { cancel(); return; }
    const hit = (e: PointerEvent): Drop | null => {
      const row = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-paint-id]");
      const id = row?.dataset.paintId;
      if (!row || !id || !list.current?.contains(row) || id === drag.id) return null;
      const target = rows.get(id);
      if (target?.peers !== source.peers) return null;
      const box = row.getBoundingClientRect();
      const side = e.clientY < box.top + box.height / 2 ? "above" : "below";
      const pos = paintDestination(source.index, target.index, side);
      return pos >= source.first && pos <= source.last && pos !== source.index ? { id, side } : null;
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== drag.pointer) return;
      const el = list.current;
      if (el) {
        const box = el.getBoundingClientRect();
        if (e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom) {
          if (e.clientY < box.top + 18) el.scrollTop -= 8;
          if (e.clientY > box.bottom - 18) el.scrollTop += 8;
        }
      }
      const next = hit(e);
      setDrop((old) => old?.id === next?.id && old?.side === next?.side ? old : next);
    };
    const end = (e: PointerEvent) => {
      if (e.pointerId !== drag.pointer) return;
      const target = e.type === "pointerup" && hit(e);
      cancel();
      if (target) reorder(drag.id, target.id, target.side);
    };
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", escape, true);
    };
  }, [drag, rows, orderDisabled, reorder]);

  function keyboard(e: KeyboardEvent<HTMLButtonElement>, { item, peers, index, first, last }: Row) {
    const pos = e.key === "Home" ? last : e.key === "End" ? first :
      e.key === "ArrowUp" ? index + 1 : e.key === "ArrowDown" ? index - 1 : null;
    if (pos === null) return;
    e.stopPropagation();
    e.preventDefault();
    if (!drag && !orderDisabled && pos >= first && pos <= last && pos !== index) {
      reorder(item.locator, peers[pos].locator, pos > index ? "above" : "below");
    }
  }

  useLayoutEffect(() => {
    const selected = list.current?.querySelector<HTMLElement>("[data-primary]");
    const listBox = list.current?.getBoundingClientRect();
    const rowBox = selected?.getBoundingClientRect();
    if (!list.current || !listBox || !rowBox) return;
    list.current.scrollTop += Math.max(0, rowBox.bottom - listBox.bottom) + Math.min(0, rowBox.top - listBox.top);
  }, [paint.selected, rows]);

  return <ul className="sc-tree np-layers" ref={list} aria-label="PDF drawing order">
    {[...rows.values()].map((row) => {
      const { item, name, peers, index } = row;
      const id = item.locator;
      return <li key={id} data-paint-id={id} data-primary={paint.selected === id || undefined}
        data-dragging={drag?.id === id || undefined}
        data-drop={drop?.id === id ? drop.side : undefined} data-boundary={index === peers.length - 1 || undefined}>
        {peers.length > 1 && <button type="button" className="pdf-editor__layer-grip"
          disabled={orderDisabled || row.first === row.last}
          title={selection.size > 1 ? "Select one object to reorder it." :
            row.first === row.last ? "Text blocks keep their reading order." :
            "Drag to reorder · ↑ ↓ one step · Home / End to first / last available position"}
          aria-label={"Reorder " + name} aria-keyshortcuts="ArrowUp ArrowDown Home End"
          onKeyDown={(e) => keyboard(e, row)} onPointerDown={(e) => {
            if (e.button !== 0 || drag || orderDisabled || row.first === row.last) return;
            e.preventDefault();
            setDrag({ id, pointer: e.pointerId, source: row });
          }}><Icon name="grip" size={15} /></button>}
        <button type="button" className="sc-row" aria-pressed={selection.has(id)}
          onClick={(e) => e.shiftKey && paint.toggle ? paint.toggle(id) : paint.select(id)}
          disabled={disabled || item.locked}>
          <Icon name={icons[item.kind]} size={15} /><span dir="auto" title={name}>{name}</span>
          {row.grouped && <small className="np-grouped" title="Select the entire group">Grouped</small>}
          {item.locked ? <Icon name="lock" size={13} /> : (item.changed || item.sourceChanged) && <i role="img" aria-label="Edited" />}
          {item.fill && <span className="np-dot" aria-hidden="true" style={{ background: item.fill }} />}
        </button>
      </li>;
    })}
  </ul>;
}

// A centered resize adds half the growth to each edge. Artwork already
// clipped by the CropBox may shrink, but must not extend any farther out.
function fitsAxis(start: number, size: number, origin: number, length: number, scale: number) {
  const room = Math.max(0, Math.min(start - origin, origin + length - start - size));
  return (scale - 1) * size / 2 <= room + 1e-6;
}

function SelectionScale({ paint, disabled, box, page }: {
  paint: NativePaintControls; disabled: boolean; box: PdfRect; page: PdfRect;
}) {
  const [percent, setPercent] = useState("100");
  const scalePanel = useRef<HTMLFieldSetElement>(null);
  const messageId = useId();
  const scale = Number(percent) / 100;
  const blocked = disabled || !paint.canScaleSelection || !paint.scaleSelection;
  const problem = !Number.isFinite(scale) || scale <= 0 ? "Enter a positive percentage." :
    !fitsAxis(box.x, box.w, page.x, page.w, scale) || !fitsAxis(box.y, box.h, page.y, page.h, scale)
      ? "Use a smaller percentage to keep the selection on the page." : "";
  const allowed = !blocked && !problem && scale !== 1;
  function apply() {
    if (!allowed) return;
    // The controls are disabled while checking and remounted after resize.
    // Return focus to the canvas so Undo acts on the PDF, not the input.
    scalePanel.current?.closest<HTMLElement>(".pdf-editor")?.focus({ preventScroll: true });
    setPercent("100");
    paint.scaleSelection?.(scale, { x: box.x + box.w / 2, y: box.y + box.h / 2 });
  }
  return <fieldset ref={scalePanel} className="sc-dimensions np-scale">
    <legend>Scale from center</legend>
    <div className="sc-size-fields sc-actions">
      <label>
        <input type="number" min={0} step="any" aria-label="Scale selection in percent"
          aria-invalid={!!problem} aria-describedby={problem ? messageId : undefined}
          disabled={blocked} value={percent} onChange={(e) => setPercent(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== "Escape") return;
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Escape") setPercent("100");
            else if (!e.repeat) apply();
          }} />
        %
      </label>
      <button type="button" className="btn btn--primary btn--sm" aria-label="Apply scale"
        disabled={!allowed} onClick={apply}>Apply</button>
    </div>
    {problem && <div className="sc-error" id={messageId} role="status">{problem}</div>}
  </fieldset>;
}

export function NativePaintPanel({ paint, layout, unified, tabbed }: Props) {
  const { rows, movable, constrained } = useMemo(() => buildRows(paint.items, paint.isGrouped),
    [paint.items, paint.isGrouped]);
  const selection = new Set(paint.selection ?? (paint.selected ? [paint.selected] : []));
  const selected = paint.selected ? rows.get(paint.selected) : undefined;
  const multiple = selection.size > 1 || !!selected?.grouped;
  const disabled = paint.disabled || paint.pending || !!paint.blocker;
  const rects = multiple ? [...selection].flatMap((id) => rows.get(id)?.item.rect ?? []) : [];
  const box = rects.length > 1 && rects.length === selection.size ? bounds(rects) : null;
  if (!paint.active && (unified || (!rows.size && !paint.blocker))) return null;
  return <section className="sc-panel np-panel" data-source-text="" aria-label="Original PDF artwork">
    {!tabbed && <button type="button" className="np-toggle" aria-pressed={paint.active}
      disabled={paint.pending || (!paint.active && (paint.disabled || !!paint.blocker || !rows.size))}
      onClick={() => paint.setActive(!paint.active)}>
      <Icon name={paint.active ? "chevronDown" : "pencil"} size={15} />
      {unified ? "Back to canvas" : paint.active ? "Back to PDF layers" : "PDF artwork"}
      <small>{rows.size}</small>
    </button>}
    {!unified && paint.blocker && <div className="sc-detail">{paint.blocker}</div>}
    {paint.active && <>
      {!unified && <><div className="sc-detail">{multiple ? "Front to back · Select one ungrouped object to reorder it." : movable
        ? "Front to back · Drag a handle to reorder within a section."
        : "This page has no layers that can swap positions."}
        {paint.toggle && " Shift-click to add or remove objects."}</div>
      {!multiple && constrained && <div className="sc-detail">
        Text blocks keep their reading order.{movable && " Move images and shapes in front of or behind them."}
      </div>}
      <Layers paint={paint} rows={rows} selection={selection} disabled={disabled} /></>}
      {paint.pending && <div role="status">Checking artwork…</div>}
      {paint.error && <div className="sc-error" role="alert">{paint.error}</div>}
      {multiple && <div className="sc-title np-selection">
        <strong aria-live="polite">{selection.size} selected</strong>
        <button type="button" className="sc-reset-type" disabled={disabled}
          onClick={() => paint.select(null)}>Clear selection</button>
      </div>}
      {paint.selectionHint ? <div className="sc-detail">{paint.selectionHint}</div> :
        multiple && paint.canMoveSelection && <div className="sc-detail">
          Drag or use the arrow keys to move together.{paint.canScaleSelection && " Drag a corner to resize proportionally."}
        </div>}
      {layout && selection.size > 0 && paint.turnSelection && <div className="sc-actions" role="group" aria-label="Rotate artwork">
        {[false, true].map((clockwise) => <button type="button" key={String(clockwise)}
          className="btn btn--ghost btn--sm" disabled={disabled}
          onClick={(event) => {
            event.currentTarget.closest<HTMLElement>(".pdf-editor")?.focus({ preventScroll: true });
            paint.turnSelection?.(clockwise, layout.geometry);
          }}>
          <span aria-hidden="true" style={{ transform: clockwise ? undefined : "scaleX(-1)" }}><Icon name="rotate" size={14} /></span>
          {clockwise ? "Right 90°" : "Left 90°"}
        </button>)}
      </div>}
      {box && layout && paint.scaleSelection && <SelectionScale
        key={JSON.stringify([[...selection], box, layout.geometry.pageIndex])}
        paint={paint} disabled={disabled} box={box} page={layout.geometry.box} />}
      {multiple && !paint.canScaleSelection && paint.scaleHint && paint.scaleHint !== paint.selectionHint &&
        <div className="sc-detail">{paint.scaleHint}</div>}
      {paint.group && (!tabbed || multiple) && <div className="sc-actions" role="group" aria-label="Artwork grouping">
        <button type="button" className="btn btn--primary btn--sm" disabled={disabled || !paint.canGroup}
          title="Group (⌘ / Ctrl + G)" aria-keyshortcuts="Meta+G Control+G"
          onClick={() => paint.group?.(false)}>Group</button>
        <button type="button" className="btn btn--ghost btn--sm sc-ungroup" disabled={disabled || !paint.canUngroup}
          title="Ungroup (⌘ / Ctrl + Shift + G)" aria-keyshortcuts="Meta+Shift+G Control+Shift+G"
          onClick={() => paint.group?.(true)}>Ungroup</button>
      </div>}
      {!multiple && (selected && !selected.item.locked && layout ?
        <NativePaintInspector unified={unified} paint={paint} layout={layout} {...selected} disabled={disabled} /> :
        <div className="sc-detail">Select an object to edit it. ⌘ / Ctrl-click cycles through overlapping artwork.</div>)}
    </>}
  </section>;
}
