import { useLayoutEffect, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { Icon } from "@/components/ui/Icon";
import { paintKey } from "@/lib/editor/artworkGroups";
import { layerStep, type layerStack } from "@/lib/editor/layerOrder";
import { canToggleLayer } from "@/lib/editor/layerView";
import { canEditParagraph, selectedParagraph } from "@/lib/editor/sourceBlocks";
import type { EditSession } from "./useEditSession";
import type { PageLayout } from "./PageSurface";
import type { SourceCanvas } from "./sourceText/useSourceCanvas";
import type { MixedLayers } from "./sourceText/useMixedLayers";
import { CanvasActionMenu, type CanvasAction, type MenuAnchor } from "./CanvasActionMenu";

type Options = {
  canvas: SourceCanvas; layout: PageLayout | null; order: MixedLayers;
  session: EditSession; stack: ReturnType<typeof layerStack>; page: string;
  enabled: boolean; canCopy: boolean; canPaste: boolean; hasLayerSlots: boolean;
  copy: (duplicate?: boolean) => void; paste: () => void; editText: (id: string) => void;
};
type Anchor = MenuAnchor & { key?: string; paint?: string };
const targetSelector = "[data-canvas-key], [data-native-paint-id], [data-paint-id]";
const inputSelector = "input,textarea,select,[contenteditable=true],[role=menu]";
const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform);

export function useCanvasActions(options: Options) {
  const { canvas, layout, enabled, order, page, session } = options;
  const { artwork } = canvas;
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const ready = enabled && !!layout && !canvas.original && !canvas.frozen;
  // Close on content changes only: opening the menu on an unselected block selects
  // it first, and that selection change must not close the menu it opened.
  const { objects, groups, frames } = session.document;
  useLayoutEffect(() => { setAnchor(null); }, [ready, page, objects, groups, frames]);

  function open(e: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>, keyboard: boolean) {
    if (!ready || !(e.target instanceof Element) || e.target.closest(inputSelector)) return;
    const row = e.target.closest<HTMLElement | SVGElement>(targetSelector);
    if (!row && !e.target.closest(".pdf-editor__stage") && !(keyboard && e.target === e.currentTarget)) return;
    e.preventDefault();
    const paint = row?.dataset.nativePaintId ?? row?.dataset.paintId;
    const key = row?.dataset.canvasKey;
    if (paint) {
      if (artwork.blocker || artwork.disabled || !artwork.items.some((o) => o.locator === paint && !o.locked)) return;
      if (!artwork.active) artwork.setActive(true);
      if (!artwork.active || !artwork.selection?.includes(paint)) artwork.select(paint);
    } else if (key) {
      if (!canvas.index.byKey.has(key) || canvas.view.protectedKey(key)) return;
      if (artwork.active) artwork.setActive(false);
      if (!canvas.keySet.has(key) || artwork.active) canvas.pick([key]);
    }
    const focus = keyboard && (e.target instanceof HTMLElement || e.target instanceof SVGElement) ? e.target : e.currentTarget;
    const rect = (row ?? focus).getBoundingClientRect();
    const pointer = !keyboard && "clientX" in e && (e.clientX || e.clientY) ? e : null;
    setAnchor({ key, paint, focus, x: pointer?.clientX ?? rect.left + rect.width / 2,
      y: pointer?.clientY ?? rect.top + Math.min(rect.height, 42) });
  }
  const events = {
    onContextMenu: (e: MouseEvent<HTMLDivElement>) => open(e, false),
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "ContextMenu" || e.key === "F10" && e.shiftKey) open(e, true);
    },
    onPointerDownCapture: (e: PointerEvent<HTMLDivElement>) => {
      // macOS sends a primary pointer press before the Control-click menu.
      if (ready && e.button === 0 && e.ctrlKey && isMac() && e.target instanceof Element &&
          e.target.closest(targetSelector + ", .pdf-editor__stage")) e.stopPropagation();
    },
  };

  const paint = artwork.active;
  const selection = paint ? artwork : canvas;
  const count = paint ? artwork.selection?.length ?? 0 : canvas.units.length;
  const group = selection.canUngroup && !selection.canGroup;
  const primary: CanvasAction[] = [];
  const mod = isMac() ? "⌘" : "Ctrl+";
  if (selection.canGroup) primary.push({ label: "Group", icon: "group", shortcut: mod + "G",
    run: () => selection.group?.(false) });
  if (selection.canUngroup) primary.push({ label: "Ungroup", icon: "ungroup", shortcut: mod + "⇧G",
    run: () => selection.group?.(true) });
  if (layout && canvas.canReplacePicture) primary.push({ label: "Replace image", icon: "image",
    run: () => void canvas.replacePicture(layout.geometry) });
  if (!paint && layout && canvas.picture && !canvas.tilted)
    primary.push({ label: "Crop", icon: "crop", run: () => canvas.startCrop(layout.geometry) });

  const only = !paint && canvas.chosen.length === 1 && !canvas.blocked && !group ? canvas.chosen[0] : null;
  const current = paint && count === 1 ? artwork.items.find((i) => i.locator === artwork.selected) : null;
  if (only?.kind === "added" && only.object.kind === "text")
    primary.push({ label: "Edit text", icon: "textCursor", run: () => options.editText(only.object.id) });
  if (only?.kind === "text" && canEditParagraph(only))
    primary.push({ label: "Edit text", icon: "textCursor", run: () => canvas.edit(only) });
  if (current?.canOpen && current.kind === "text")
    primary.push({ label: "Edit text", icon: "textCursor", run: () => artwork.openSource?.(current.locator) });
  if (paint) primary.push({ label: "Back to content", icon: "mousePointer", run: () => artwork.setActive(false) });

  const quick = enabled && layout && !canvas.original && !canvas.crop && !canvas.draft && (
    <div className="canvas-quick" data-source-text="" role="group" aria-label="Selection actions">
      <span className="canvas-quick__label">{group ? "Group" : count > 1 ? count + " selected"
        : current?.kind === "line" ? "Line" : paint ? "Artwork" : canvas.picture ? "Image"
        : count ? "Selection" : "Select"}</span>
      {primary.map((a) => <button type="button" key={a.label} disabled={!ready} onClick={a.run}
        title={a.shortcut ? a.label + " · " + a.shortcut : a.label}>
        <Icon name={a.icon} size={15} />{a.label}
      </button>)}
      <span className="canvas-quick__hint">{!count ? "Shift-click to select multiple · Right-click for actions"
        : count > 1 || group ? "Drag to move together" : current?.kind === "line"
        ? "Drag to move · Drag an end to resize" : "Shift-click to add to selection"}</span>
    </div>);

  const valid = anchor && ready && (!anchor.key || !paint && canvas.keySet.has(anchor.key)) &&
    (!anchor.paint || paint && artwork.selection?.includes(anchor.paint));
  if (!valid || !anchor) return { events, quick, menu: null };
  const extras: CanvasAction[] = [], edit: CanvasAction[] = [], arrange: CanvasAction[] = [], last: CanvasAction[] = [];
  if (!paint && !group && !canvas.blocked && canvas.selected.length > 1 && canvas.selected.length === canvas.chosen.length) {
    const paragraph = selectedParagraph(canvas.selected);
    if (paragraph) extras.push({ label: "Edit as paragraph", icon: "alignLeft", run: () => canvas.edit(paragraph, canvas.keys) });
    else if (count === 1) {
      const fragment = canvas.selected.find((item) => item.key === anchor.key);
      if (fragment?.kind === "text" && canEditParagraph(fragment)) extras.push({
        label: "Edit this text", icon: "textCursor", run: () => canvas.edit(fragment),
      });
    }
  }
  if (count && options.canCopy) {
    edit.push({ label: "Copy", icon: "copy", shortcut: mod + "C", run: () => options.copy() });
    edit.push({ label: "Duplicate", icon: "copy", shortcut: mod + "D", run: () => options.copy(true) });
  }
  if (options.canPaste) edit.push({ label: "Paste", icon: "clipboard", shortcut: mod + "V", run: options.paste });

  const layer = current ? paintKey(current.locator) : only?.kind === "added" ? only.key : null;
  if (layer && !order.disabled && order.layers.some((row) => row.id === layer)) {
    for (const [direction, label, icon] of orderSteps) {
      if (order.canMove(layer, direction)) arrange.push({ label, icon, run: () => void order.move(layer, direction) });
    }
  } else if (only?.kind === "added" && !options.hasLayerSlots && !order.layers.length) {
    const id = only.object.id;
    for (const [direction, label, icon] of orderSteps) {
      if (layerStep(options.stack, id, direction)) arrange.push({ label, icon, run: () => session.reorder(id, direction) });
    }
  }
  if (!paint && canvas.units.length === 1 && canToggleLayer(canvas.units[0], "locked")) {
    last.push({ label: group ? "Lock group" : "Lock in editor", icon: "lock", run: () => canvas.toggleLayer(canvas.keys[0], "locked") });
  }
  if (current?.changed && !current.sourceChanged && !artwork.isGrouped?.(current.locator))
    last.push({ label: "Restore original", icon: "undo", run: () => artwork.restore(current.locator) });
  if (!paint && canvas.picture) last.push({ label: "Remove image", icon: "trash", destructive: true,
    run: () => void canvas.removePicture() });
  else if (only?.kind === "added") last.push({ label: "Delete", icon: "trash", destructive: true,
    run: () => session.remove([only.object.id]) });
  if (!count) {
    if (session.canUndo) last.push({ label: "Undo", icon: "undo", shortcut: mod + "Z", run: session.undo });
    if (session.canRedo) last.push({ label: "Redo", icon: "rotate", shortcut: mod + "⇧Z", run: session.redo });
  }
  if (!paint && !count && artwork.items.length && !artwork.blocker)
    extras.push({ label: "Select artwork", icon: "pencil", run: () => artwork.setActive(true) });
  if (count && !paint) last.push({ label: "Deselect", icon: "x", shortcut: "Esc", run: () => canvas.pick([]) });
  if (!count) last.push({ label: canvas.snap ? "Turn off snapping" : "Snap to guides", icon: "alignCenter", run: () => canvas.setSnap(!canvas.snap) });
  const menu = <CanvasActionMenu anchor={anchor} groups={[primary, extras, edit, arrange, last]} close={() => setAnchor(null)} />;
  return { events, quick, menu };
}

const orderSteps = [
  ["front", "Bring to front", "chevronsUp"], ["forward", "Bring forward", "chevronUp"],
  ["backward", "Send backward", "chevronDown"], ["back", "Send to back", "chevronsDown"],
] as const;
