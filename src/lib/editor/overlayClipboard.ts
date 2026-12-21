import { displayBounds, displayDeltaToPdf } from "./alignSelection";
import { addedKey } from "./canvasLayout";
import { displayedSize, displayToUnrotated, unrotatedToDisplay } from "./coords";
import { isStackable } from "./layerOrder";
import { cssCenter } from "./rotate";
import { scaleVectorPen, validVector } from "./vectorPath";
import { cloneObject, offsetObject } from "./serialize";
import { bounds } from "./sourceBlocks";
import {
  isClosedShapeObject, isMarkupObject, isPageRotation,
  type CanvasGroup, type EditObject, type PageGeometry, type PdfRect, type Point,
} from "./types";

export interface OverlayClipboard {
  origin: PageGeometry;
  objects: EditObject[];
  groups: CanvasGroup[];
}

const EPS = 1e-6;

function validRect({ x, y, w, h }: PdfRect) {
  return [x, y, w, h, x + w, y + h].every(Number.isFinite) && w > 0 && h > 0;
}

function validPage(page: PageGeometry) {
  return Number.isSafeInteger(page.pageIndex) && page.pageIndex >= 0 && isPageRotation(page.rotate) &&
    validRect(page.box) && Number.isFinite(page.userUnit ?? 1) && (page.userUnit ?? 1) > 0;
}

export function copyableOverlay(o: EditObject) {
  if (o.locked || !o.id || !validRect(o.rect) || !Number.isFinite(o.objectRotate ?? 0)) return false;
  if (!isStackable(o)) {
    if (o.objectRotate || !(isMarkupObject(o) || o.kind === "link" || o.kind === "redact")) return false;
  }
  if (o.kind === "vector" && !validVector(o)) return false;
  if (o.kind === "image" && (!o.path.trim() || o.path.includes("\0"))) return false;
  if (o.kind === "text" && (!Number.isFinite(o.fontSize) || o.fontSize <= 0)) return false;
  if ("strokeWidth" in o && o.strokeWidth !== undefined && (!Number.isFinite(o.strokeWidth) || o.strokeWidth < 0)) return false;
  // Point geometry must travel with the same frame used to clamp the selection.
  const r = o.rect;
  const inside = ({ x, y }: Point) => x >= r.x - EPS && x <= r.x + r.w + EPS &&
    y >= r.y - EPS && y <= r.y + r.h + EPS;
  const stroke = (points: Point[]) => points.length >= 2 && points.every(inside);
  if (o.kind === "line") return inside({ x: o.x1, y: o.y1 }) && inside({ x: o.x2, y: o.y2 });
  if (o.kind === "ink") return stroke(o.points);
  if (o.kind === "markupInk") return o.strokes.length > 0 && o.strokes.every(stroke);
  if ("quads" in o) return o.quads.length > 0 && o.quads.length % 8 === 0 &&
    o.quads.every((x, i) => i % 2 === 1 || inside({ x, y: o.quads[i + 1] }));
  return true;
}

/** Take the entire selection in paint order, or nothing. A missing group member
 * may be locked, unavailable, or bound to the original PDF. Never drop it. */
export function copyOverlays(
  objects: readonly EditObject[], origin: PageGeometry, groups: readonly CanvasGroup[] = [],
): OverlayClipboard | null {
  if (!objects.length || !validPage(origin)) return null;
  const keys = new Set<string>();
  for (const o of objects) {
    const key = addedKey(o.id);
    if (o.pageIndex !== origin.pageIndex || keys.has(key) || !copyableOverlay(o)) return null;
    keys.add(key);
  }
  const selected = groups.filter((g) => g.members.some((key) => keys.has(key)));
  const groupIds = new Set<string>();
  for (const g of selected) {
    if (!g.id || groupIds.has(g.id) || g.pageIndex !== origin.pageIndex || g.members.length < 2 ||
        !g.members.every((key) => keys.delete(key))) return null;
    groupIds.add(g.id);
  }
  try {
    return {
      origin: { ...origin, box: { ...origin.box } },
      objects: objects.map((o) => o.kind === "link"
        ? { ...o, rect: { ...o.rect }, action: { ...o.action } } : cloneObject(o)),
      groups: selected.map((g) => ({ ...g, members: [...g.members] })),
    };
  } catch {
    // cloneObject rejects a malformed image crop/turn. Keep the clipboard atomic.
    return null;
  }
}

function mapGeometry(o: EditObject, map: (p: Point) => Point, swap: boolean, scale: number) {
  const center = map(cssCenter(o.rect));
  const w = (swap ? o.rect.h : o.rect.w) * scale;
  const h = (swap ? o.rect.w : o.rect.h) * scale;
  // The reducer normalizes frames to at least 1 unit. Only a stroke's empty
  // axis may be padded without changing what is drawn. Keep its pivot fixed.
  if ((w < 1 - EPS || h < 1 - EPS) && !["line", "ink", "markupInk"].includes(o.kind)) return false;
  o.rect = { x: center.x - Math.max(1, w) / 2, y: center.y - Math.max(1, h) / 2,
    w: Math.max(1, w), h: Math.max(1, h) };
  if (o.kind === "line") {
    const a = map({ x: o.x1, y: o.y1 }), b = map({ x: o.x2, y: o.y2 });
    o.x1 = a.x; o.y1 = a.y; o.x2 = b.x; o.y2 = b.y;
  } else if (o.kind === "ink") {
    o.points = o.points.map(map);
  } else if (o.kind === "markupInk") {
    o.strokes = o.strokes.map((stroke) => stroke.map(map));
  } else if ("quads" in o) {
    for (let i = 0; i < o.quads.length; i += 2) {
      const p = map({ x: o.quads[i], y: o.quads[i + 1] });
      o.quads[i] = p.x;
      o.quads[i + 1] = p.y;
    }
  }
  // Save clamps these ranges. Decline a paste that would change the layout.
  if (o.kind === "text") {
    o.fontSize *= scale;
    if (!(o.fontSize >= 6 && o.fontSize <= 96)) return false;
  } else if (o.kind === "vector") {
    const scaled = scaleVectorPen(o, scale);
    if (!scaled) return false;
    Object.assign(o, scaled);
  } else if (isClosedShapeObject(o) || o.kind === "line" || o.kind === "ink") {
    const width = (o.strokeWidth ?? (o.kind === "line" ? 2 : o.kind === "ink" ? 2.5 : 1.5)) * scale;
    if (!(width >= 0.2 && width <= 24)) return false;
    if (scale !== 1) o.strokeWidth = width;
  }
  return validRect(o.rect);
}

/** Placement is in displayed points, never zoom pixels. Preserve physical size
 * and the selection's relative center; shrink as one only when it cannot fit.
 * Object angles already live in the displayed frame and must not be rotated again. */
export function pasteOverlays(
  clipboard: OverlayClipboard, target: PageGeometry, newId: () => string, generation = 1,
): { objects: EditObject[]; groups: CanvasGroup[] } | null {
  if (!validPage(target) || !Number.isSafeInteger(generation) || generation < 1) return null;
  const draft = copyOverlays(clipboard.objects, clipboard.origin, clipboard.groups);
  if (!draft) return null;
  const { origin, objects, groups } = draft;
  const from = displayedSize(origin), to = displayedSize(target);
  const frame = bounds(objects.map((o) => displayBounds(o.rect, origin, o.objectRotate)));
  if (!validRect(frame)) return null;
  const unit = (origin.userUnit ?? 1) / (target.userUnit ?? 1);
  const scale = Math.min(unit, to.w / frame.w, to.h / frame.h);
  if (!Number.isFinite(unit) || !(scale > 0)) return null;
  if (scale < unit - EPS && objects.some((o) => o.kind === "redact" || o.kind === "note")) return null;
  const nudge = 14 * (generation - (origin.pageIndex === target.pageIndex ? 0 : 1)) / (target.userUnit ?? 1);
  const center = cssCenter(frame);
  const dx = center.x * (to.w / from.w - scale) + nudge;
  const dy = center.y * (to.h / from.h - scale) - nudge;
  const map = (p: Point) => {
    const a = origin.box, b = target.box;
    const d = unrotatedToDisplay(p.x - a.x, p.y - a.y, a.w, a.h, origin.rotate);
    const q = displayToUnrotated(d.x * scale + dx, d.y * scale + dy, b.w, b.h, target.rotate);
    return { x: q.x + b.x, y: q.y + b.y };
  };
  const swap = (origin.rotate - target.rotate) % 180 !== 0;
  for (const o of objects) {
    if (!mapGeometry(o, map, swap, scale)) return null;
  }
  // Clamp the complete visual envelope once, including rotated objects and
  // the minimum-size frame around thin strokes. Never move members separately.
  const box = bounds(objects.map((o) => displayBounds(o.rect, target, o.objectRotate)));
  if (!validRect(box) || box.w > to.w + EPS || box.h > to.h + EPS) return null;
  const delta = displayDeltaToPdf(
    Math.max(-box.x, Math.min(0, to.w - box.x - box.w)),
    Math.max(-box.y, Math.min(0, to.h - box.y - box.h)), target.rotate,
  );
  if (delta.x || delta.y) {
    for (let i = 0; i < objects.length; i++) objects[i] = offsetObject(objects[i], delta.x, delta.y);
  }
  const ids = new Set([...objects, ...groups].map((item) => item.id));
  const members = new Map<string, string>();
  for (const o of objects) {
    const id = newId();
    if (!id || ids.has(id)) return null;
    ids.add(id);
    members.set(addedKey(o.id), addedKey(id));
    // A pasted object is new page content, not an insertion into the source
    // page's original paint sequence (even when duplicating on that page).
    delete o.layerSlot;
    o.id = id;
    o.pageIndex = target.pageIndex;
  }
  for (const g of groups) {
    const id = newId();
    if (!id || ids.has(id)) return null;
    ids.add(id);
    g.id = id;
    g.pageIndex = target.pageIndex;
    g.members = g.members.map((key) => members.get(key)!);
  }
  return { objects, groups };
}
