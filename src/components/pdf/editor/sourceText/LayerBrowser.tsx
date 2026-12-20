import { useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { LayerActions } from "./LayerActions";
import { Icon } from "@/components/ui/Icon";
import { isPageImage } from "@/lib/editor/sourceImage";
import { blockText, type Paragraph, type SourceBlock } from "@/lib/editor/sourceBlocks";
import type { PageLayout } from "../PageSurface";
import type { SourceCanvas } from "./useSourceCanvas";

const filters = ["All", "Text", "Images", "Edited"] as const;
type Filter = typeof filters[number];

function matches(b: SourceBlock, filter: Filter) {
  return filter === "All" || (filter === "Edited" ? b.changed : filter === "Text" ? b.kind === "text" : b.kind === "image");
}

/** Owned by the page sidebar so editing a paragraph or crop doesn't reset the list. */
export function useLayerFilters() {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("All");
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  return { query, setQuery, filter, setFilter, closed, setClosed };
}

export function LayerBrowser({ canvas, layout, reveal, state }: {
  canvas: SourceCanvas; layout: PageLayout | null; reveal: (key: string) => void;
  state: ReturnType<typeof useLayerFilters>;
}) {
  const { boxes, keys, view } = canvas;
  // A font change can split one sentence into many PDF operations. Keep the
  // actual edit targets, but show and search the whole movable paragraph once.
  const { blocks, representative } = useMemo(() => {
    const representative = new Map<string, string>();
    const blocks: SourceBlock[] = [];
    for (const b of canvas.blocks) {
      if (representative.has(b.key)) continue;
      const unit = b.kind === "text" && b.moveUnit ? canvas.index.byKey.get(b.key) : null;
      if (b.kind !== "text" || !unit || unit.group || unit.items.length < 2 ||
        !unit.items.every((item): item is Paragraph => item.kind === "text")) {
        blocks.push(b);
        continue;
      }
      for (const item of unit.items) representative.set(item.key, b.key);
      blocks.push({ ...b, label: unit.items.map(blockText).join(" ").replace(/\s+/g, " ").trim() || b.label,
        locked: unit.items.find((item) => item.locked)?.locked ?? null,
        changed: unit.items.some((item) => item.changed) });
    }
    return { blocks, representative };
  }, [canvas.blocks, canvas.index]);
  const disabled = canvas.original || canvas.frozen;
  const { query, setQuery, filter, setFilter, closed, setClosed } = state;
  const anchor = useRef<string | null>(null);
  const tree = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLowerCase();
  const groups = useMemo(() => {
    const map = new Map<string, SourceBlock[]>();
    for (const b of blocks) {
      if (!matches(b, filter)) continue;
      if (needle && !b.label.toLowerCase().includes(needle) && !b.layer?.name.toLowerCase().includes(needle)) continue;
      const id = b.layer?.id ?? "page";
      const group = map.get(id);
      if (group) group.push(b);
      else map.set(id, [b]);
    }
    // Searching expands matches without changing the user's folding choices.
    const header = blocks.some((b) => !!b.layer);
    return [...map].map(([id, members]) => {
      return { id, members, header, folded: header && !needle && closed.has(id) };
    });
  }, [blocks, filter, needle, closed]);
  const visible = useMemo(() => groups.flatMap((g) => g.folded ? [] : g.members.filter((b) => !b.locked && !view.protectedKey(b.key))), [groups, view.protectedKey]);
  const listed = useMemo(() => new Set(groups.flatMap((g) => g.folded ? [] : g.members.map((b) => b.key))), [groups]);
  const hidden = new Set(canvas.selected.map((b) => representative.get(b.key) ?? b.key)
    .filter((key) => !listed.has(key))).size;
  function resetFilters() {
    setFilter("All");
    setQuery("");
  }
  const peek = useRef<SVGElement[]>([]);
  function highlight(key?: string) {
    for (const box of peek.current) box.classList.remove("is-peek");
    const members = key ? canvas.index?.byKey.get(key)?.items ?? [{ key }] : [];
    peek.current = members.flatMap((item) => boxes.current.get(item.key) ?? []);
    for (const box of peek.current) box.classList.add("is-peek");
  }
  useLayoutEffect(() => () => highlight(), [groups, disabled]);
  const single = keys.length === 1 ? keys[0] : keys.length && canvas.units?.length === 1 ? representative.get(keys[0]) : null;
  useLayoutEffect(() => {
    if (!single || !tree.current) return;
    const active = tree.current.querySelector('[aria-pressed="true"].sc-row');
    if (!active) return;
    // Scroll the layer list only, never the page the pointer is interacting with.
    const row = active.getBoundingClientRect();
    const list = tree.current.getBoundingClientRect();
    tree.current.scrollTop += Math.max(0, row.bottom - list.bottom) + Math.min(0, row.top - list.top);
  }, [single, groups]);

  function select(e: MouseEvent, block: SourceBlock) {
    const add = e.ctrlKey || e.metaKey;
    if (e.shiftKey && !block.locked) {
      const from = visible.findIndex((b) => b.key === (single ?? anchor.current));
      const to = visible.indexOf(block);
      if (from >= 0 && to >= 0) {
        anchor.current = visible[from].key;
        const range = visible.slice(Math.min(from, to), Math.max(from, to) + 1);
        canvas.pick([...(add ? keys : []), ...range.map((b) => b.key)]);
        return;
      }
    }
    anchor.current = block.key;
    canvas.toggle(block.key, add || e.shiftKey);
    if (!add && !e.shiftKey) reveal(block.key);
  }

  return <>
    <div className="sc-modes sc-filters" role="group" aria-label="Filter PDF layers">
      {filters.map((name) => <button key={name} type="button" aria-pressed={filter === name}
        onClick={() => setFilter(name)}>{name}</button>)}
    </div>
    <div className="sc-find">
      <input className="input" type="search" placeholder="Find a layer" aria-label="Find a layer"
        value={query} onChange={(e) => setQuery(e.target.value)} />
      <button type="button" disabled={disabled || !visible.length}
        title="Select movable results and their groups" onClick={() => {
          anchor.current = visible[0].key;
          canvas.pick(visible.map((b) => b.key));
        }}>Select {visible.length}</button>
    </div>
    {hidden > 0 && <div className="sc-no-match" role="status">
      {hidden} selected outside list
      <button type="button" onClick={() => { resetFilters(); setClosed(new Set()); }}>Show all</button>
    </div>}
    <div ref={tree} className="sc-tree" onMouseLeave={() => highlight()}>
      {!groups.length && <div className="sc-no-match" role="status">
        No matching layers
        <button type="button" onClick={resetFilters}>Clear filters</button>
      </div>}
      {groups.map(({ id, members, folded, header }) => {
        const name = members[0].layer?.name ?? "Page content";
        const targets = members.filter((b) => !b.locked && !view.protectedKey(b.key));
        return <div key={id}>
          {header && <div className="sc-layer-heading" onMouseEnter={() => highlight()}>
            <button type="button" className="sc-name" aria-label={(folded ? "Expand " : "Collapse ") + name}
              aria-expanded={!folded} disabled={!!needle} onClick={() => setClosed((prev) => {
                const next = new Set(prev);
                if (folded) next.delete(id); else next.add(id);
                return next;
              })}>
              <Icon name={folded ? "chevronRight" : "chevronDown"} size={14} />
            </button>
            <button type="button" className="sc-name" disabled={disabled || !targets.length}
              title={`Select ${targets.length} movable text and image items`}
              onClick={() => { canvas.pick(targets.map((b) => b.key)); reveal(targets[0].key); }}>
              <Icon name="folderOpen" size={14} /><span>{name}</span><small>{targets.length}</small>
            </button>
          </div>}
          {!folded && members.map((b) => (
            <div className="sc-layer-entry" key={b.key} data-canvas-key={b.key}>
            <button type="button" className="sc-row" disabled={disabled || view.protectedKey(b.key)}
              title={b.locked ?? b.label} aria-pressed={canvas.keySet.has(b.key)}
              onMouseEnter={() => highlight(b.key)} onMouseLeave={() => highlight()}
              onFocus={() => highlight(b.key)} onBlur={() => highlight()} onClick={(e) => select(e, b)}>
              <Icon name={b.kind === "image" ? "image" : b.moveUnit || b.lines.length > 1 ? "alignLeft" : "type"} size={14} />
              <span>{b.kind === "image" && layout && isPageImage(b.rect, layout.geometry)
                ? "Page image" : b.label}</span>
              {b.locked ? <Icon name="lock" size={13} /> : b.changed ?
                <i role="img" aria-label="Edited" /> : b.kind === "text" && b.lines.length > 1 && <small>{b.lines.length}</small>}
            </button>
            <LayerActions canvas={canvas} itemKey={b.key} label={b.label} />
            </div>
          ))}
        </div>;
      })}
    </div>
  </>;
}
