import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { displayedSize, makeMapping, pdfRectToViewport, viewportRectToPdf, viewportToPdf, type CssRect, type Point, type ResizeHandle } from "@/lib/editor";
import { constrainTranslation, isPaintAnchor, paintName, type NativePaintItem } from "@/lib/editor/nativePaint";
import { bounds } from "@/lib/editor/sourceBlocks";
import { resizeImageBox } from "@/lib/editor/sourceImage";
import { displayDeltaToPdf } from "@/lib/editor/alignSelection";
import { guideIndex, resizeFromHandle, snapColumn, snapMove, snapSize, type Guide } from "@/lib/editor/smartGuides";
import type { PageLayout } from "../PageSurface";
import type { NativePaintControls } from "./NativePaint";
import { DragGhost, SnapLines } from "./SourceCanvasLayer";

type Page = { w: number; h: number };
type Preview = { box: CssRect; guides: Guide[]; drop?: { from: CssRect; members: Target[] } };
type Target = { item: NativePaintItem; rect: CssRect; limits: CssRect | undefined; index: number };
type Drag = {
  item: NativePaintItem; pointer: number; x: number; y: number; handle?: ResizeHandle;
  members: Target[]; clientScale: Point; activating: boolean;
  start: CssRect; snap: ReturnType<typeof guideIndex> | null; moved: boolean; lockRatio: boolean;
};

const corners: ResizeHandle[] = ["nw", "ne", "se", "sw"];
const ends: ResizeHandle[] = ["nw", "se"];
// Nested SVG bounds describe the painted ink, not the page. A handful of
// table rules can occupy only a third of the sheet and move as we drag.
const pageViewport = (svg: SVGSVGElement) =>
  (svg.closest("svg.pdf-editor__overlay") ?? svg).getBoundingClientRect();
const canMove = (item: NativePaintItem) => !isPaintAnchor(item) || !!item.canMove;
const canResize = (item: NativePaintItem) => !isPaintAnchor(item) || (item.kind === "image" && !!item.canResize);

// A diagonal stroke's bounding box can cover a whole paragraph. Only give
// hairline rules a direct hit area; other paths stay in Artwork.
const directRule = (item: NativePaintItem) =>
  item.kind === "line" && !item.locked && Math.min(item.rect.w, item.rect.h) <= 3;
const soloRule = (drag: Drag) => drag.members.length === 1 && directRule(drag.item);

function allowedDelta(targets: Target[], delta: Point) {
  // Each layer may have its own clip. Clamp one shared translation, without
  // sacrificing motion along the free axis when the other reaches an edge.
  for (const { rect, limits } of targets) if (limits) delta = constrainTranslation(rect, limits, delta);
  return delta;
}

// A table can have dozens of coincident edges. Let a short drag pull away
// from the starting guides, and attract a rule only in the last two pixels.
function fineSnap(raw: number, snapped: number, scale: number) {
  return Math.abs(raw) < 4 * scale || Math.abs(snapped - raw) > 2 * scale ? raw : snapped;
}

function change(drag: Drag, dx: number, dy: number, page: Page, minimum: number, shift: boolean, alt: boolean): Preview {
  const { start, handle } = drag;
  const index = alt ? null : drag.snap;
  if (!handle) {
    const snap = snapMove(index, start, dx, dy, page, shift);
    const raw = index && snap.guides.length && drag.members.every(({ item }) => directRule(item))
      ? snapMove(null, start, dx, dy, page, shift) : null;
    const delta = allowedDelta(drag.members, raw ? {
      x: fineSnap(raw.x, snap.x, drag.clientScale.x), y: fineSnap(raw.y, snap.y, drag.clientScale.y),
    } : { x: snap.x, y: snap.y });
    return { box: { ...start, x: start.x + delta.x, y: start.y + delta.y },
      guides: snap.guides.filter((g) => Math.abs(delta[g.axis] - snap[g.axis]) < 1e-5) };
  }
  if (drag.members.length === 1 && drag.item.kind === "image") {
    const locked = !!drag.item.fixedRatio || drag.lockRatio !== shift;
    const raw = resizeImageBox(start, handle, dx, dy, page, locked, minimum);
    return snapSize(index, raw, handle, locked, page, minimum, start);
  }
  // PDF rules may be real strokes (zero height/width) or thin filled
  // rectangles. Endpoint dragging changes length, never the thickness.
  if (!start.w || !start.h || soloRule(drag)) {
    const axis = start.w >= start.h ? "x" : "y";
    const horizontal = axis === "x";
    const low = horizontal ? handle.endsWith("w") : handle.startsWith("n");
    const distance = horizontal ? dx : dy, total = horizontal ? page.w : page.h;
    const edge = snapColumn(index, start, axis, low, distance, total, minimum);
    if (soloRule(drag)) {
      const { limits } = drag.members[0];
      const length = horizontal ? "w" : "h";
      let move = fineSnap(distance, edge.distance, drag.clientScale[axis]);
      if (limits) move = low ? Math.max(move, Math.min(0, limits[axis] - start[axis]))
        : Math.min(move, Math.max(0, limits[axis] + limits[length] - start[axis] - start[length]));
      if (Math.abs(move - edge.distance) > 1e-5)
        return { box: snapColumn(null, start, axis, low, move, total, minimum).next, guides: [] };
    }
    return { box: edge.next, guides: edge.guides };
  }
  const locked = drag.members.length > 1 || shift;
  const next = resizeFromHandle(start, handle, dx, dy, locked, page, minimum);
  return snapSize(index, next, handle, locked, page, minimum, start);
}

// Use the longer axis so even a selection of collinear strokes has a scale.
const scaleBetween = (from: CssRect, to: CssRect) => from.w >= from.h ? to.w / from.w : to.h / from.h;

function grips(handles: ResizeHandle[], box: CssRect, hint: string, padX: number, padY = padX) {
  return handles.map((handle) => <rect key={handle} data-handle={handle} className="np-handle"
    x={(handle.endsWith("w") ? -padX : box.w + padX) - 5} y={(handle.startsWith("n") ? -padY : box.h + padY) - 5}
    width={10} height={10} rx={2} style={{ cursor: !box.w ? "ns-resize" : !box.h ? "ew-resize" :
      handle === "nw" || handle === "se" ? "nwse-resize" : "nesw-resize" }}>
    <title>{hint}</title>
  </rect>);
}

function ruleGrips(box: CssRect) {
  const horizontal = box.w >= box.h;
  // Even the shortest rule needs an unobstructed move target in the middle.
  const pad = Math.max(0, (32 - Math.max(box.w, box.h)) / 2);
  return ends.map((handle, i) => {
    const x = horizontal ? (i ? box.w + pad : -pad) : box.w / 2;
    const y = horizontal ? box.h / 2 : (i ? box.h + pad : -pad);
    return <g key={handle} data-handle={handle} className="np-handle np-rule-grip"
      transform={`translate(${x} ${y})`} style={{ cursor: horizontal ? "ew-resize" : "ns-resize" }}>
      <title>Drag to change line length</title>
      <rect fill="transparent" stroke="none" x={-8} y={-8} width={16} height={16} />
      <circle r={4.5} pointerEvents="none" />
    </g>;
  });
}

const different = (a: CssRect, b: CssRect) =>
  Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h)) > 1e-5;

// Resolve the whole selection in paint order, including when pointer-down
// selects a previously unselected group. Never move a subset of a stale group.
function resolve(targets: Target[], ids: readonly string[]) {
  const keys = new Set(ids);
  const members = targets.filter(({ item }) => keys.has(item.locator));
  const box = members.length === 1 ? members[0].rect : members.length ? bounds(members.map((m) => m.rect)) : null;
  return { keys, members, box, multi: keys.size > 1,
    movable: members.length === keys.size && members.every(({ item }) => canMove(item)) };
}

function sameMembers(before: Target[], after: Target[], activating = false) {
  return before.length === after.length && before.every(({ item, rect }, i) => {
    const next = after[i].item;
    if (different(rect, after[i].rect)) return false;
    // Entering Artwork binds text/photo permissions to the existing anchors.
    // Only accept that one handoff, never an undo or a new source occurrence.
    return item === next || (activating && isPaintAnchor(item) && item.canMove === undefined &&
      !!next.canMove && item.kind === next.kind && item.locator === next.locator && item.rect === next.rect &&
      !!item.members?.length && item.members === next.members);
  });
}

const hasProof = (d: Drag) => d.members.length > 1 || isPaintAnchor(d.item);

type Feedback = { directLines?: boolean; surface?: HTMLCanvasElement | null; proof?: Uint8Array | null };

export function NativePaintLayer({ paint, layout, inert, ...feedback }: Feedback & {
  paint: NativePaintControls; layout: PageLayout | null; inert?: boolean;
}) {
  if (!layout || inert || layout.cssWidth <= 0 || layout.cssHeight <= 0) return null;
  if (!paint.active && (!feedback.directLines || paint.blocker || paint.disabled ||
    !paint.items.some(directRule))) return null;
  return <Artwork key={JSON.stringify([layout.geometry, layout.cssWidth, layout.cssHeight])} paint={paint} layout={layout} {...feedback} />;
}

function Artwork({ paint, layout, surface, proof }: Feedback & { paint: NativePaintControls; layout: PageLayout }) {
  const { geometry, cssWidth: w, cssHeight: h } = layout;
  const page = { w, h };
  const size = displayedSize(geometry), unit = geometry.userUnit ?? 1;
  const sx = size.w * unit / w, sy = size.h * unit / h;
  const minimum = Math.min(w / size.w, h / size.h);
  const mapping = makeMapping(geometry, w, h);
  const drag = useRef<Drag | null>(null);
  const nudge = useRef<{ members: Target[]; delta: Point; activating: boolean } | null>(null);
  const [feedback, setPreview] = useState<Preview | null>(null);
  const disabled = paint.disabled || paint.pending || !!paint.blocker;
  const targets = useMemo(() => paint.items.flatMap((item, index) => {
    const rect = pdfRectToViewport(item.rect, mapping);
    const limits = item.moveBounds && pdfRectToViewport(item.moveBounds, mapping);
    return item.locked || (!rect.w && !rect.h) ? [] : [{ item, rect, index, limits }];
  }), [paint.items, geometry, w, h]);
  const selection = useMemo(() => resolve(targets, paint.selection ?? (paint.selected ? [paint.selected] : [])),
    [targets, paint.selection, paint.selected]);
  const { keys, members, box: extent, multi } = selection;
  const active = members.find((t) => t.item.locator === paint.selected) ?? members[0];
  // Pointer-up ends the gesture, not the handoff. The engine first checks the
  // edit, then PDF.js paints into an offscreen buffer. Keep the last absolute
  // destination through both steps; a changed model is not yet a painted PDF.
  const drop = feedback?.drop;
  const held = drop && paint.active && !paint.error && !paint.blocker && extent &&
    drop.members.length === members.length &&
    drop.members.every((m, i) => m.item.locator === members[i].item.locator) &&
    (paint.pending || (layout.target !== undefined && layout.target !== layout.painted &&
      !different(extent, feedback.box)));
  const preview = drop && !held ? null : feedback;
  useLayoutEffect(() => {
    if (drop && !held) setPreview(null);
  }, [drop, held]);
  const canMoveMany = selection.movable && !!paint.moveSelection && paint.canMoveSelection !== false;
  const canScaleMany = multi && selection.movable && !!paint.scaleSelection && !!paint.canScaleSelection;
  function validDrag(d: Drag) {
    return paint.active && !disabled && sameMembers(d.members, members) && (!multi || (d.handle ? canScaleMany : canMoveMany));
  }
  function selectionFor(id: string) {
    return keys.has(id) ? selection : resolve(targets, paint.selectionFor?.(id) ?? [id]);
  }
  function canTranslate(next: typeof selection, id: string) {
    if (!next.keys.has(id)) return false;
    if (!paint.active && next.multi) return !!paint.moveSelection && next.keys.size === next.members.length &&
      next.members.every(({ item }) => !isPaintAnchor(item) || item.canMove !== false);
    if (!next.movable) return false;
    if (!next.multi) return !paint.isGrouped?.(id);
    // canMoveSelection describes the *current* selection. For a fresh pick
    // recheck that permission when the new selection reaches this layer.
    return next === selection ? canMoveMany : !!paint.moveSelection;
  }
  function pdfDelta(dx: number, dy: number) {
    return displayDeltaToPdf(dx * sx / unit, -dy * sy / unit, geometry.rotate);
  }
  function moved(item: NativePaintItem, delta: Point) {
    return { ...item.rect, x: item.rect.x + delta.x, y: item.rect.y + delta.y };
  }
  const clear = () => {
    if (drag.current?.moved && hasProof(drag.current)) paint.cancelPreview?.();
    drag.current = null;
    setPreview(null);
  };
  useLayoutEffect(() => {
    const d = drag.current;
    if (d?.activating) {
      if (paint.active && sameMembers(d.members, members, true)) d.members = members;
      d.activating = false;
    }
    // A history change can swap members or permissions without moving the frame.
    if (d && !validDrag(d)) clear();
    // Tab can focus an unselected item. When switching to or from a group,
    // wait until the edit callbacks are bound to the intended selection.
    const queued = nudge.current;
    nudge.current = null;
    if (queued && paint.active && !disabled && active && sameMembers(queued.members, members, queued.activating) &&
        canTranslate(selection, active.item.locator)) {
      if (multi) paint.moveSelection?.(queued.delta);
      else paint.apply(active.item.locator, { rect: moved(active.item, queued.delta) });
    }
  });
  useLayoutEffect(() => {
    const cancel = (e: globalThis.KeyboardEvent) => {
      if (!drag.current || e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      clear();
    };
    window.addEventListener("keydown", cancel, true);
    const blur = () => { if (drag.current) clear(); };
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", cancel, true);
      window.removeEventListener("blur", blur);
      if (drag.current?.moved && hasProof(drag.current)) paint.cancelPreview?.();
    };
  }, [paint.cancelPreview]);

  function start(e: PointerEvent<SVGGElement>, target: Target) {
    if (e.button !== 0 || drag.current || disabled) return;
    if (drop) setPreview(null);
    e.stopPropagation();
    e.preventDefault();
    if (!paint.active) paint.setActive(true);
    const svg = e.currentTarget.ownerSVGElement;
    const handle = (e.target as SVGElement).closest<SVGElement>("[data-handle]")?.dataset.handle as ResizeHandle | undefined;
    const focusMember = ({ index }: Target) =>
      svg?.querySelector<SVGGElement>('[data-paint-index="' + index + '"]')?.focus({ preventScroll: true });
    // A page-sized background or an opaque top shape must not trap the
    // pointer. Cycle front to back without changing the PDF drawing order.
    if (svg && !handle && (e.metaKey || e.ctrlKey)) {
      const bounds = pageViewport(svg);
      const x = e.clientX - bounds.left, y = e.clientY - bounds.top;
      const hits = targets.filter(({ rect }) => x >= rect.x && x <= rect.x + rect.w &&
        y >= rect.y && y <= rect.y + rect.h).reverse();
      if (hits.length > 1) {
        // Selecting another member would keep the same group and trap the
        // cycle on overlapping shapes. Advance to the next distinct pick.
        const from = hits.indexOf(active ?? target);
        for (let i = 1; i <= hits.length; i++) {
          const next = hits[(from + i) % hits.length];
          if (keys.has(next.item.locator)) continue;
          focusMember(next);
          paint.select(next.item.locator);
          break;
        }
        return;
      }
    }
    // The shared handles disappear during verification. Keep keyboard focus
    // on the persistent primary member so undo still reaches the editor.
    if (multi && handle) focusMember(target);
    else e.currentTarget.focus({ preventScroll: true });
    const { item } = target;
    const id = item.locator;
    if (!handle && e.shiftKey && paint.toggle) return paint.toggle(id);
    const next = selectionFor(id);
    if (!keys.has(id)) paint.select(id);
    const resizable = next.multi ? canScaleMany : canResize(item);
    if (!next.box || !(handle ? resizable : canTranslate(next, id))) return;
    const viewport = svg && pageViewport(svg);
    drag.current = { item, members: next.members, pointer: e.pointerId, x: e.clientX, y: e.clientY, handle, start: next.box, moved: false,
      clientScale: { x: viewport?.width ? w / viewport.width : 1, y: viewport?.height ? h / viewport.height : 1 },
      lockRatio: paint.lockRatio !== false, activating: !paint.active,
      snap: paint.snap === false ? null : guideIndex(w, h,
        targets.filter((t) => !next.keys.has(t.item.locator)).map((t) => t.rect)) };
    // Capturing on the SVG root would retarget the double-click away from
    // the exact source occurrence. Moves and releases still bubble to it.
    (item.canOpen && !next.multi ? e.currentTarget : svg)?.setPointerCapture?.(e.pointerId);
  }

  function update(e: PointerEvent<SVGSVGElement>, finish: boolean) {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    if (!validDrag(d)) return clear();
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < (soloRule(d) ? 1.5 : 3)) {
      if (finish) clear();
      return;
    }
    d.moved = true;
    const next = change(d, dx * d.clientScale.x, dy * d.clientScale.y, page, minimum, e.shiftKey, e.altKey);
    if (finish) {
      if (!different(next.box, d.start)) return clear();
      // Let the commit reuse the preview for this exact destination, even
      // if the pointer was released while Rust was still checking the PDF.
      drag.current = null;
      setPreview({ box: next.box, guides: [], drop: { from: d.start, members: d.members } });
    } else setPreview(next);
    if (multi && d.handle) {
      const pivot = viewportToPdf({
        x: d.start.x + (d.handle.endsWith("w") ? d.start.w : 0),
        y: d.start.y + (d.handle.startsWith("n") ? d.start.h : 0),
      }, mapping);
      const scale = scaleBetween(d.start, next.box);
      return (finish ? paint.scaleSelection : paint.previewScaleSelection)?.(scale, pivot);
    }
    const delta = pdfDelta(next.box.x - d.start.x, next.box.y - d.start.y);
    if (multi) return (finish ? paint.moveSelection : paint.previewSelection)?.(delta);
    const rect = d.handle ? viewportRectToPdf(next.box, mapping) : moved(d.item, delta);
    if (d.handle && soloRule(d)) {
      // Do not round-trip the undragged axis, especially for sub-point strokes.
      const from = d.item.rect;
      if (from.w >= from.h) { rect.y = from.y; rect.h = from.h; }
      else { rect.x = from.x; rect.w = from.w; }
    }
    if (finish) paint.apply(d.item.locator, { rect });
    else if (isPaintAnchor(d.item)) paint.previewSource?.(d.item.locator, rect);
  }

  function keyDown(e: KeyboardEvent<SVGGElement>, { item }: Target) {
    if (!/^(Arrow(Up|Down|Left|Right)|Enter| |Escape|Delete|Backspace)$/.test(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    if (disabled || drag.current) return;
    if (e.key === "Escape") return paint.setActive(false);
    if (!paint.active) paint.setActive(true);
    const id = item.locator;
    if (e.key === " " && e.shiftKey && paint.toggle) return paint.toggle(id);
    if (e.key === "Enter" && item.canOpen && paint.openSource && !multi && !paint.isGrouped?.(id)) return paint.openSource(id);
    if (e.key === "Enter" || e.key === " ") return paint.select(id);
    if (!e.key.startsWith("Arrow")) return;
    const next = selectionFor(id);
    if (!next.box || !canTranslate(next, id)) return;
    if (!keys.has(id)) paint.select(id);
    const step = e.shiftKey ? 10 : 1;
    const dx = (e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0) / sx;
    const dy = (e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0) / sy;
    const { x, y } = allowedDelta(next.members, snapMove(null, next.box, dx, dy, page));
    if (!x && !y) return;
    const delta = pdfDelta(x, y);
    if (!paint.active || (next !== selection && (multi || next.multi)))
      nudge.current = { members: next.members, delta, activating: !paint.active };
    else if (next.multi) paint.moveSelection?.(delta);
    else paint.apply(id, { rect: moved(item, delta) });
  }

  const envelope = preview?.box ?? extent;
  const scale = multi && preview && extent ? scaleBetween(extent, preview.box) : 1;
  const grouped = multi && !paint.canGroup && members.every(({ item }) => paint.isGrouped?.(item.locator));
  function frame(target: Target) {
    if (!paint.active && !directRule(target.item)) return null;
    const { item, rect, index } = target;
    const selected = keys.has(item.locator);
    const box = selected && preview && extent ? multi ? {
      x: preview.box.x + (rect.x - extent.x) * scale, y: preview.box.y + (rect.y - extent.y) * scale,
      w: rect.w * scale, h: rect.h * scale,
    } : preview.box : rect;
    const movable = selected && multi ? canMoveMany : canMove(item);
    const single = !multi && !paint.isGrouped?.(item.locator);
    const openable = single && item.canOpen && paint.openSource;
    const rule = directRule(item);
    const hit = rule ? 14 : 8;
    const handles = selected && single && canResize(item) && !disabled ? (!rule && rect.w >= 11 && rect.h >= 11 ? corners : ends) : [];
    const label = paintName(item, index);
    const hint = movable ? "Drag or use arrow keys to move · Hold Shift while dragging to lock direction" : "Select to change drawing order";
    const toggleHint = paint.toggle ? " · Shift-click to toggle selection" : "";
    const openHint = openable ? " · Double-click or press Enter to " + (item.kind === "image" ? "open image tools" : "edit text") : "";
    const pad = Math.max(0, (24 - Math.max(box.w, box.h)) / 2);
    return <g key={item.locator} data-paint-index={index} data-native-paint-id={item.locator}
      className={"sc-box" + (selected ? " is-active" : "") +
      (selected && preview && !drop ? " is-dragging" : "") + (movable ? "" : " np-static")}
      transform={"translate(" + box.x + " " + box.y + ")"} role="button" tabIndex={disabled ? -1 : 0}
      aria-label={label} aria-pressed={selected} aria-disabled={disabled}
      aria-keyshortcuts={"Enter Space" + (paint.toggle ? " Shift+Space" : "") + (movable ? " ArrowUp ArrowDown ArrowLeft ArrowRight" : "")}
      onPointerDown={(e) => start(e, target)} onKeyDown={(e) => keyDown(e, target)}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (!openable || disabled || drag.current || e.metaKey || e.ctrlKey || e.shiftKey || (e.target as SVGElement).dataset.handle) return;
        const owner = e.currentTarget.ownerSVGElement;
        const bounds = owner && pageViewport(owner);
        if (item.kind !== "text" || !bounds?.width || !bounds.height) return openable(item.locator);
        openable(item.locator, viewportToPdf({
          x: (e.clientX - bounds.left) * w / bounds.width,
          y: (e.clientY - bounds.top) * h / bounds.height,
        }, mapping));
      }}>
      <title>{hint + toggleHint + openHint}</title>
      <rect className="sc-outline" width={box.w || 1} height={box.h || 1} />
      {rule && selected && preview && !multi && <rect className="np-rule-preview" pointerEvents="none"
        width={Math.max(1, box.w)} height={Math.max(1, box.h)} fill={item.fill ?? item.stroke ?? "currentColor"} />}
      {(box.w < hit || box.h < hit) && <rect fill="transparent"
        x={Math.min(0, (box.w - hit) / 2)} y={Math.min(0, (box.h - hit) / 2)}
        width={Math.max(hit, box.w)} height={Math.max(hit, box.h)} />}
      {rule && handles.length ? ruleGrips(box) : grips(handles, box, item.kind === "image" ? item.fixedRatio ? "Resize proportionally" :
        "Resize · Shift toggles proportions" : "Resize · Shift keeps proportions", pad)}
    </g>;
  }

  // Drag feedback changes every frame. Only redraw the selected hit targets;
  // leave the rest of a potentially dense illustration alone.
  const still = useMemo(() => targets.filter((t) => !keys.has(t.item.locator)).map(frame),
    [targets, keys, paint, disabled]);
  return <svg className={paint.active ? "sc-layer np-overlay" : "sc-layer np-overlay np-direct-lines"} data-source-text="" width={w} height={h}
    role="group" aria-label="PDF artwork on page" onPointerDown={(e) => {
      // The surrounding selection layer must not start its own marquee or
      // clear a selection while the user opens the native context menu.
      e.stopPropagation();
      if (!disabled && e.button === 0 && (e.target === e.currentTarget || (e.target as SVGElement).classList.contains("np-backdrop")))
        paint.setActive(false);
    }} onPointerMove={(e) => update(e, false)} onPointerUp={(e) => update(e, true)}
    onPointerCancel={(e) => { if (e.pointerId === drag.current?.pointer) clear(); }}
    onLostPointerCapture={(e) => { if (e.pointerId === drag.current?.pointer) clear(); }}>
    {/* A nested SVG does not reliably hit-test its own unpainted viewport. */}
    {paint.active && <rect className="np-backdrop" width={w} height={h} fill="transparent" />}
    {preview && active && extent && surface && (multi || isPaintAnchor(active.item)) &&
      <DragGhost source={surface} layout={layout} rects={(drop?.members ?? members).map((m) => m.rect)}
        hidden={proof === null || (!!proof && proof === layout.painted)}
        offset={{ x: preview.box.x - (drop?.from ?? extent).x, y: preview.box.y - (drop?.from ?? extent).y,
          next: preview.box, guides: preview.guides }} />}
    {members.length ? [...still, ...members.map(frame)] : still}
    {multi && envelope && <rect className="sc-envelope" aria-hidden="true" pointerEvents="none"
      x={envelope.x - 3} y={envelope.y - 3} width={envelope.w + 6} height={envelope.h + 6}
      fill="none" rx={3} stroke={grouped ? "#7140d6" : "#2864de"} strokeWidth={1.5}
      strokeDasharray={grouped ? undefined : "5 4"} />}
    {canScaleMany && !disabled && active && envelope && <g role="group" aria-label="Resize selection proportionally"
      transform={"translate(" + envelope.x + " " + envelope.y + ")"} onPointerDown={(e) => start(e, active)}>
      {grips(corners, envelope, "Resize selection proportionally", Math.max(3, (12 - envelope.w) / 2),
        Math.max(3, (12 - envelope.h) / 2))}
    </g>}
    {preview && <SnapLines guides={preview.guides} width={w} height={h} sx={sx} sy={sy} />}
  </svg>;
}
