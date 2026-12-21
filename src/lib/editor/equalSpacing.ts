import type { CssRect } from "./coords";

type Axis = "x" | "y";
export interface Spacing {
  from: number;
  to: number;
  cross: number;
  gap: number;
}

// Bound the cost of finding neighbours on dense pages. A saturated band falls
// back to ordinary edge guides: never infer an empty gap from a partial list.
const BANDS = 64;
const LIMIT = 192;
export function spacingBands(rects: CssRect[], length: number, axis: Axis) {
  const bands: (CssRect[] | null)[] = Array.from({ length: BANDS }, () => []);
  const band = (v: number) => Math.min(BANDS - 1, Math.max(0, Math.floor(v * BANDS / length)));
  const across = axis === "x" ? "y" : "x";
  const height = axis === "x" ? "h" : "w";
  const width = axis === "x" ? "w" : "h";
  if (length > 0) for (const rect of rects) {
    const top = rect[across], bottom = top + rect[height];
    if (!(bottom > 0 && top < length && rect[width] > 0 && rect[height] > 0)) continue;
    const last = band(bottom);
    for (let i = band(top); i <= last; i++) {
      const items = bands[i];
      if (!items) continue;
      if (items.length >= LIMIT) bands[i] = null;
      else items.push(rect);
    }
  }

  return (center: number, cross: number, size: number, total: number): Spacing | null => {
    const items = bands[band(cross)];
    if (!items || cross < 0 || cross > length || items.length < 2) return null;
    let from = -Infinity;
    let to = Infinity;
    for (const rect of items) {
      // Both measurements must meet real neighbours along the same sightline.
      if (rect[across] > cross || rect[across] + rect[height] < cross) continue;
      const start = rect[axis], end = start + rect[width];
      if (end <= center) from = Math.max(from, end);
      else if (start >= center) to = Math.min(to, start);
      else return null;
    }
    const gap = (to - from - size) / 2;
    return gap >= 6 && from > 0 && to < total ? { from, to, cross, gap } : null;
  };
}
