import { useMemo, useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { LayerBrowser, useLayerFilters } from "./LayerBrowser";
import { ParagraphEditor } from "./ParagraphEditor";
import { canEditParagraph, selectedParagraph } from "@/lib/editor/sourceBlocks";
import { paragraphStatus } from "@/lib/editor/sourceTextCopy";
import { visualRows } from "@/lib/editor/sourceReflow";
import { isTurnedParagraph } from "@/lib/editor/sourceTurn";
import { SelectionTransform } from "./SelectionTransform";
import { SelectionFormat } from "./SelectionFormat";
import { PictureCropPanel, PictureTools } from "./PictureTools";
import type { PageLayout } from "../PageSurface";
import type { SourceCanvas } from "./useSourceCanvas";
import type { SourceTextPage } from "./SourceTextMode";

export function SourceLayers({ canvas, page, layout, onLine, sheet, unified }: {
  unified?: boolean;
  sheet?: HTMLElement | null;
  canvas: SourceCanvas;
  page: SourceTextPage;
  layout: PageLayout | null;
  onLine: (id: string) => void;
}) {
  const filters = useLayerFilters();
  const [naming, setNaming] = useState<string | null>(null);
  const { blocks, selected, keys, frozen, original, candidate } = canvas;
  const picked = canvas.chosen.length === 1 ? selected[0] : null;
  const oneParagraph = selected.length > 1 && canvas.units.length === 1 && !canvas.units[0].group && selected.every(b => b.kind === "text");
  const allSource = selected.length === canvas.chosen.length;
  const combined = useMemo(() => selectedParagraph(selected), [selected]);
  const disabled = original || frozen;
  const manual = canvas.index.units.filter((u) => u.group);
  function reveal(key: string) {
    const box = canvas.boxes.current.get(key);
    box?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    box?.focus({ preventScroll: true });
  }
  const sourceError = page.source?.status === "error" ? page.source.error : page.problem;
  const loading = page.source?.status === "loading" || page.pageText.status === "loading";
  if (canvas.draft && layout) return <ParagraphEditor canvas={canvas} layout={layout} page={page} sheet={sheet} />;
  if (canvas.crop) return <PictureCropPanel canvas={canvas} />;
  return (
    <section className="sc-panel" aria-label="PDF layers" data-source-text="">
      {!unified && <div className="sc-title"><strong>PDF layers</strong><span>{new Set(blocks.map((b) => canvas.index.byKey.get(b.key) ?? b)).size}</span></div>}
      {canvas.view.flags.hidden.size > 0 && <div className="sc-visibility" role="status">
        <span>{canvas.projection.pending ? "Updating preview…" : "Hidden layers stay in the saved PDF."}</span>
        <button type="button" disabled={disabled} onClick={canvas.view.showAll}>Show all</button>
      </div>}
      <label className="sc-ratio" title="Hold Alt / Option while dragging to bypass snapping">
        <input type="checkbox" checked={canvas.snap} onChange={(e) => canvas.setSnap(e.target.checked)} />
        Snap to guides
      </label>
      {manual.length > 0 && <div className="sc-groups" role="group" aria-label="Canvas groups">
        {manual.map((unit, i) => {
          const { id, name = "Group " + (i + 1) } = unit.group!;
          if (naming === id) return <input key={id} className="input" aria-label="Group name"
            maxLength={80} defaultValue={name} autoFocus onFocus={(e) => e.target.select()}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); }
              if (e.key === "Escape") {
                e.preventDefault();
                e.currentTarget.value = name;
                e.currentTarget.blur();
              }
            }}
            onBlur={(e) => {
              const text = e.currentTarget.value.trim();
              if (text && text !== name) canvas.renameGroup(id, text);
              setNaming(null);
            }} />;
          return <div key={id} className="sc-group-row">
          <button type="button" className="sc-row" disabled={disabled || canvas.view.protectedKey(unit.items[0].key)}
            aria-pressed={canvas.units.includes(unit)} title="Select the entire group"
            onClick={(e) => {
              canvas.toggle(unit.items[0].key, e.shiftKey || e.metaKey || e.ctrlKey);
              reveal(unit.items[0].key);
            }}>
            <Icon name="folderOpen" size={14} /><span>{name}</span><small>{unit.items.length}</small>
          </button>
          <button type="button" disabled={disabled || canvas.view.protectedKey(unit.items[0].key)} className="sc-rename" aria-label={`Rename ${name}`}
            title="Rename group" onClick={() => setNaming(id)}><Icon name="pencil" size={14} /></button>
          </div>;
        })}
      </div>}
      {loading && <div role="status">Reading page…</div>}
      {sourceError && <div role="alert">{sourceError.message}</div>}
      {!loading && !sourceError && !blocks.length && !canvas.removed.length && <div>No editable content detected on this page.</div>}
      {!!blocks.length && <>
        <div className="sc-modes" role="group" aria-label="Text grouping">
          {["Paragraphs", "Lines"].map((label, i) => (
            <button key={label} type="button" aria-pressed={Number(canvas.split) === i}
              disabled={disabled} onClick={() => { if (Number(canvas.split) !== i) canvas.toggleSplit(); }}>
              {label}
            </button>
          ))}
        </div>
        {unified ? <details className="ml-detail">
          <summary>Find text &amp; images</summary>
          <LayerBrowser state={filters} canvas={canvas} layout={layout} reveal={reveal} />
        </details> : <LayerBrowser state={filters} canvas={canvas} layout={layout} reveal={reveal} />}
      </>}
      {canvas.removed.map((pic) => (
        <div className="sc-removed" key={pic.key}>
          <span>{pic.label} deleted</span>
          <button type="button" className="btn btn--ghost btn--sm" disabled={disabled}
            aria-label={"Restore deleted " + pic.label}
            onClick={() => void canvas.apply([pic], { type: "restore" })}>Restore</button>
        </div>
      ))}
      {(!!blocks.length || canvas.chosen.length > 0) && <div className="sc-detail">
          <div role="status" aria-atomic="true" className="sc-paragraph-status">
            {candidate && paragraphStatus(candidate)}
            {!original && canvas.blocked && <div>{canvas.blocked}</div>}
          </div>
          {original ? "Showing the original PDF" : !canvas.chosen.length ?
            "Drag to move · Double-click to edit · Shift while dragging locks direction" :
            !canvas.blocked && (
              <>
                <div>{canvas.picture?.kind === "placed" ? "Added image" : oneParagraph ? "Paragraph" : picked ? picked.kind === "text" ?
                  visualRows(picked) > 1 ? `${visualRows(picked)} lines` : "Text" : "Image" :
                  `${canvas.chosen.length} selected`} · Arrow keys to move</div>
                {layout && canvas.picture && <PictureTools canvas={canvas} geometry={layout.geometry} />}
                {canvas.format.style && <SelectionFormat canvas={canvas} />}
                {layout && <SelectionTransform canvas={canvas} geometry={layout.geometry} />}
                <div className="sc-actions">
                  {allSource && combined && <button type="button" className="btn btn--primary btn--sm" disabled={disabled}
                    onClick={() => canvas.edit(combined, keys)}>{isTurnedParagraph(combined) ? "Edit lines" : "Edit as paragraph"}</button>}
                  {picked?.kind === "text" && canEditParagraph(picked) && <>
                    <button type="button" className="btn btn--primary btn--sm" disabled={disabled}
                      onClick={() => canvas.edit(picked)}>Edit text</button>
                    {picked.lines.length === 1 && !isTurnedParagraph(picked) && visualRows(picked) < 2 && <button type="button" className="btn btn--ghost btn--sm" disabled={disabled}
                      onClick={() => onLine(picked.lines[0].run.id)}>Format line</button>}
                  </>}
                  {allSource && !canvas.canUngroup && selected.some((b) => b.changed) && (
                    <button type="button" className="btn btn--ghost btn--sm" disabled={disabled}
                      onClick={() => void canvas.apply(selected, { type: "restore" })}>Restore</button>
                  )}
                </div>
              </>
            )}
        </div>}
      {(canvas.canGroup || canvas.canUngroup) && <div className="sc-actions">
        {canvas.canGroup && <button type="button" className="btn btn--primary btn--sm" disabled={disabled}
          title="Group (⌘ / Ctrl + G)" onClick={() => canvas.group(false)}>Group</button>}
        {canvas.canUngroup && <button type="button" className="btn btn--ghost btn--sm sc-ungroup" disabled={disabled}
          title="Ungroup (⌘ / Ctrl + Shift + G)" onClick={() => canvas.group(true)}>Ungroup</button>}
      </div>}
      {canvas.units.length >= 3 && layout && <div className="sc-actions">
        {(["spaceX", "spaceY"] as const).map((cmd, i) => (
          <button type="button" key={cmd} className="btn btn--ghost btn--sm" disabled={disabled || !!canvas.blocked}
            onClick={() => void canvas.arrange(cmd, layout.geometry)}>
            {i ? "Space vertically" : "Space horizontally"}
          </button>
        ))}
      </div>}
    </section>
  );
}


export { ParagraphEditor };
