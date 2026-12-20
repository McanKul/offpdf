import type { CssRect } from "./coords";
import { spacingBands, type Spacing } from "./equalSpacing";
import type { ResizeHandle } from "./resizeRect";

// A constant on-screen tolerance: zooming in gives the user finer control.
const RADIUS = 5;
const EPSILON = 1e-7;
type Axis = "x" | "y";
type Page = { w: number; h: number };
type Target = { at: number; page: boolean; center: boolean };
type GuideIndex = Record<Axis, { edges: Target[]; centers: Target[] }> & {
  spacing: Record<Axis, ReturnType<typeof spacingBands>>;
};
export type Guide = Target & { axis: Axis; spacing?: Spacing };
type Hit = Guide & { distance: number };

export function guideIndex(width: number, height: number, other: CssRect[]): GuideIndex {
  const index: GuideIndex = {
    x: { edges: [], centers: [] }, y: { edges: [], centers: [] },
    spacing: { x: spacingBands(other, height, "x"), y: spacingBands(other, width, "y") },
  };
  function insert(axis: Axis, start: number, size: number, page: boolean) {
    const limit = axis === "x" ? width : height;
    for (const fraction of [0, 0.5, 1]) {
      const at = start + fraction * size;
      const center = fraction === 0.5;
      if (at >= 0 && at <= limit) index[axis][center ? "centers" : "edges"].push({ at, page, center });
    }
  }
  insert("x", 0, width, true);
  insert("y", 0, height, true);
  for (const r of other) {
    insert("x", r.x, r.w, false);
    insert("y", r.y, r.h, false);
  }
  for (const axis of ["x", "y"] as const) {
    for (const list of Object.values(index[axis])) {
      list.sort((a, b) => a.at - b.at || Number(b.page) - Number(a.page));
      // If an object shares a page guide, approaching from either side should
      // still show a page guide. Dense text often shares thousands of edges.
      let n = 0;
      for (const t of list) if (!n || list[n - 1].at !== t.at) list[n++] = t;
      list.length = n;
    }
  }
  return index;
}

// Index the stationary edges once on pointer-down. Each frame needs at most six
// binary searches and two bounded spacing checks, with no PDF calls.
function closest(index: GuideIndex, axis: Axis, anchors: number[], min: number, max: number): Hit | null {
  let best: Hit | null = null;
  // A group midpoint can lie within a fraction of a pixel of another object's
  // edge. Never let that displace a legitimate edge-to-edge alignment.
  for (const [i, anchor] of anchors.entries()) {
    const list = anchors.length === 3 && i === 1 ? index[axis].centers : index[axis].edges;
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid].at < anchor) lo = mid + 1;
      else hi = mid;
    }
    for (const t of [list[lo - 1], list[lo]]) {
      if (!t) continue;
      const d = t.at - anchor;
      if (Math.abs(d) > RADIUS || d < min - EPSILON || d > max + EPSILON) continue;
      if (!best || Math.abs(d) < Math.abs(best.distance) ||
          (Math.abs(d) === Math.abs(best.distance) && t.page && !best.page)) {
        best = { ...t, axis, distance: d };
      }
    }
  }
  return best;
}

/** Translation limits relative to the visible page origin, in CSS or PDF units.
 * Keep zero legal for content already clipped by a CropBox. Oversized images
 * may pan within the page, but never slide completely out of view. */
export function movementRange(start: number, size: number, total: number) {
  const near = -start, far = total - size - start;
  return { min: Math.min(0, near, far), max: Math.max(0, near, far) };
}

/** A paragraph changes width on just one screen axis. Keep the opposite edge
 * fixed, including on a quarter-turned page, and snap only the moving edge. */
export function snapColumn(index: GuideIndex | null, box: CssRect, axis: Axis, low: boolean,
  distance: number, total: number, minWidth: number) {
  const size = axis === "x" ? "w" : "h";
  const fixed = box[axis] + (low ? box[size] : 0);
  const start = box[axis] + (low ? 0 : box[size]);
  const min = low ? Math.min(start, 0) : Math.min(start, fixed + minWidth);
  const max = low ? Math.max(start, fixed - minWidth) : Math.max(start, total);
  const at = Math.min(max, Math.max(min, start + distance));
  const hit = index && closest(index, axis, [at], min - at, max - at);
  const end = at + (hit?.distance ?? 0);
  const next = { ...box, [axis]: Math.min(fixed, end), [size]: Math.abs(end - fixed) };
  return { next, guides: hit ? [hit] : [], distance: end - start };
}

export function snapMove(index: GuideIndex | null, box: CssRect, dx: number, dy: number,
  page: Page, constrainAxis = false) {
  const axis = constrainAxis ? (Math.abs(dx) >= Math.abs(dy) ? "x" : "y") : null;
  const guides: Hit[] = [];
  const shift = (axis: Axis, total: number, start: number, size: number, delta: number) => {
    const { min, max } = movementRange(start, size, total);
    const value = Math.min(max, Math.max(min, delta));
    if (!index) return value;
    const at = start + value;
    const still = Math.abs(delta) < 0.5;
    const hit = closest(index, axis, [at, at + size / 2, at + size], still ? 0 : min - value, still ? 0 : max - value);
    if (!hit) return value;
    guides.push(hit);
    return still ? value : Math.min(max, Math.max(min, value + hit.distance));
  };
  const result = {
    x: axis === "y" ? 0 : shift("x", page.w, box.x, box.w, dx),
    y: axis === "x" ? 0 : shift("y", page.h, box.y, box.h, dy),
    guides,
  };
  if (!index) return result;

  // Prefer the closest target. Keep the perpendicular alignment intact so
  // both spacing marks always point to the neighbours we actually measured.
  let best: Hit | undefined;
  for (const dir of ["x", "y"] as const) {
    const x = dir === "x";
    const raw = x ? dx : dy;
    if ((axis && axis !== dir) || Math.abs(raw) < 0.5) continue;
    const cross = x ? box.y + result.y + box.h / 2 : box.x + result.x + box.w / 2;
    const size = x ? box.w : box.h;
    const center = box[dir] + raw + size / 2;
    const spacing = index.spacing[dir](center, cross, size, x ? page.w : page.h);
    if (!spacing) continue;
    const at = (spacing.from + spacing.to) / 2;
    const distance = at - center;
    const edge = guides.find((g) => g.axis === dir);
    if (Math.abs(distance) > RADIUS || (edge && Math.abs(distance) > Math.abs(edge.distance)) ||
        (best && Math.abs(distance) >= Math.abs(best.distance))) continue;
    best = { axis: dir, center: true, page: false, at, distance, spacing };
  }
  if (best) {
    const dir = best.axis;
    result[dir] = (dir === "x" ? dx : dy) + best.distance;
    result.guides = [...guides.filter((g) => g.axis !== dir), best];
  }
  return result;
}

/** Resize from the original pointer-down box. The rendered opposite corner is
 * fixed, even if the pointer crosses it or the object rotates about its center.
 * dx/dy are raw screen displacements; the returned rect is pre-SVG-rotation. */
export function resizeFromHandle(start: CssRect, handle: ResizeHandle, dx: number, dy: number,
  locked: boolean, page: Page, minimum: number, rotation = 0): CssRect {
  if (!(start.w > 0 && start.h > 0)) return start;
  const angle = rotation * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const sx = handle.endsWith("w") ? -1 : 1, sy = handle.startsWith("n") ? -1 : 1;
  // Unit vectors from the fixed corner towards the width and height handles.
  const ux = sx * cos, uy = sx * sin, vx = -sy * sin, vy = sy * cos;
  let dw = dx * ux + dy * uy, dh = dx * vx + dy * vy;
  if (locked) {
    const scale = Math.max(Math.min(0, minimum / Math.min(start.w, start.h) - 1),
      (dw * start.w + dh * start.h) / (start.w ** 2 + start.h ** 2));
    dw = start.w * scale;
    dh = start.h * scale;
  } else {
    dw = Math.max(Math.min(0, minimum - start.w), dw);
    dh = Math.max(Math.min(0, minimum - start.h), dh);
  }

  const anchorX = start.x + (start.w - ux * start.w - vx * start.h) / 2;
  const anchorY = start.y + (start.h - uy * start.w - vy * start.h) / 2;
  // Each side of the page bounds the sum of the two projected edges pointing
  // towards it. Clip growth only: shrinking a clipped shape must remain possible.
  let fw = 1, fh = 1;
  function limit(u: number, v: number, room: number) {
    const a = u > EPSILON ? u : 0, b = v > EPSILON ? v : 0;
    const spare = Math.max(0, room - a * start.w - b * start.h);
    const growth = a * Math.max(0, dw) + b * Math.max(0, dh);
    if (!growth) return;
    const factor = (spare - a * Math.min(0, dw) - b * Math.min(0, dh)) / growth;
    if (a || locked) fw = Math.min(fw, factor);
    if (b || locked) fh = Math.min(fh, factor);
  }
  limit(-ux, -vx, anchorX);
  limit(ux, vx, page.w - anchorX);
  limit(-uy, -vy, anchorY);
  limit(uy, vy, page.h - anchorY);
  dw = dw > 0 ? dw * fw : dw;
  dh = dh > 0 ? dh * fh : dh;
  return {
    x: start.x + ((ux - 1) * dw + vx * dh) / 2,
    y: start.y + (uy * dw + (vy - 1) * dh) / 2,
    w: start.w + dw, h: start.h + dh,
  };
}

/** Snap only the moving corner. If constrained, choose the nearest reachable
 * edge and scale both dimensions about the opposite (fixed) corner. */
export function snapSize(index: GuideIndex | null, box: CssRect, handle: ResizeHandle,
  locked: boolean, page: Page, minimum: number, start?: CssRect) {
  const guides: Guide[] = [];
  if (!index || box.w <= 0 || box.h <= 0) return { box, guides };
  const west = handle.endsWith("w"), north = handle.startsWith("n");
  const x = west ? box.x : box.x + box.w;
  const y = north ? box.y : box.y + box.h;
  // Filter *before* choosing the nearest line: a too-small width must not
  // discard a valid height snap, or mask a reachable width on the other side.
  let minW = minimum - box.w, minH = minimum - box.h;
  let maxW = west ? x : page.w - x, maxH = north ? y : page.h - y;
  if (locked) {
    const limit = RADIUS / Math.max(box.w, box.h);
    const shrink = Math.max(minW / box.w, minH / box.h, -limit);
    const grow = Math.min(maxW / box.w, maxH / box.h, limit);
    minW = shrink * box.w;
    minH = shrink * box.h;
    maxW = grow * box.w;
    maxH = grow * box.h;
  }
  // A purely horizontal resize must not change a nearby vertical edge.
  const a = !locked && start && Math.abs(box.w - start.w) < 0.5 ? null :
    closest(index, "x", [x], west ? -maxW : minW, west ? -minW : maxW);
  const b = !locked && start && Math.abs(box.h - start.h) < 0.5 ? null :
    closest(index, "y", [y], north ? -maxH : minH, north ? -minH : maxH);
  if (!a && !b) return { box, guides };
  let dw = (west ? -1 : 1) * (a?.distance ?? 0);
  let dh = (north ? -1 : 1) * (b?.distance ?? 0);
  if (locked) {
    if (a && (!b || Math.abs(dw * box.h) <= Math.abs(dh * box.w))) dh = dw * box.h / box.w;
    else dw = dh * box.w / box.h;
  }
  const next = { x: box.x - (west ? dw : 0), y: box.y - (north ? dh : 0), w: box.w + dw, h: box.h + dh };
  if (a && Math.abs((west ? -dw : dw) - a.distance) < 1e-5) guides.push(a);
  if (b && Math.abs((north ? -dh : dh) - b.distance) < 1e-5) guides.push(b);
  return { box: next, guides };
}
