import type { NativePaintItem } from "./nativePaint";
import type { EditObject, PdfRect, VectorObject, VectorPath } from "./types";

// Same document-wide limit as edit_overlay/vector.rs. Refuse the paste
// before it could make the entire document impossible to export.
export const VECTOR_LIMIT = 32_768;
export function withinVectorBudget(existing: EditObject[], incoming: EditObject[], extra = 0) {
  let remaining = VECTOR_LIMIT - extra;
  for (const list of [incoming, existing]) {
    for (const item of list) {
      if (item.kind !== "vector") continue;
      remaining -= item.path?.commands?.length ?? Infinity;
      if (!(remaining >= 0)) return false;
    }
    if (remaining === VECTOR_LIMIT) return true;
  }
  return true;
}

const arities = [3, 3, 7, 1];
const within = (value: number, low: number, high: number) =>
  Number.isFinite(value) && value >= low && value <= high;

export function validPath(path: VectorPath) {
  if (!Array.isArray(path?.commands) || path.commands.length < 2 || path.commands.length > 2048 ||
      path.commands[0]?.[0] !== 0) return false;
  if (path.evenOdd !== undefined && typeof path.evenOdd !== "boolean") return false;
  if (![0, 1, 2].includes(path.lineCap ?? 0) || ![0, 1, 2].includes(path.lineJoin ?? 0) ||
      !within(path.miterLimit ?? 10, 1, 1000) || !within(path.dashOffset ?? 0, 0, 100000)) return false;
  if (path.dash && (!Array.isArray(path.dash) || path.dash.length > 64 ||
      path.dash.some((n) => !within(n, 0, 100000)) ||
      (path.dash.length && !path.dash.some((n) => n > 0)))) return false;
  let drawn = false, started = false;
  for (const row of path.commands) {
    if (!Array.isArray(row) || !Number.isInteger(row[0]) || arities[row[0]] !== row.length) return false;
    if (row[0] === 0) {
      if (started && !drawn) return false;
      started = true;
      drawn = false;
    } else if (row[0] === 3) {
      if (!drawn) return false;
    } else drawn = true;
    for (let i = 1; i < row.length; i++) if (!within(row[i], 0, 1)) return false;
  }
  return drawn;
}

const colored = (value?: string) => !!value && /^#[a-f\d]{6}$/i.test(value);
export function validVector(o: VectorObject) {
  return validPath(o.path) && within(o.strokeWidth ?? 1, 0.01, 2048) &&
    within(o.opacity ?? 1, 0.05, 1) && within(o.objectRotate ?? 0, -3600, 3600) &&
    (colored(o.fill) || colored(o.stroke)) &&
    (!o.fill || o.fill === "none" || colored(o.fill)) &&
    (!o.stroke || o.stroke === "none" || colored(o.stroke));
}

function quarterTurn(row: number[], turns: number): number[] {
  const out = row.slice();
  for (let i = 1; i < row.length; i += 2) {
    const x = row[i], y = row[i + 1];
    const pair = turns === 1 ? [1 - y, x] : turns === 2 ? [1 - x, 1 - y] : [y, 1 - x];
    out[i] = pair[0];
    out[i + 1] = pair[1];
  }
  return out;
}

// Strokes and dashes have dimensions in page units, independent of the
// normalized control points. Scale them once, never by the screen zoom.
export function scaleVectorPen(o: VectorObject, factor: number): VectorObject | null {
  if (!(factor > 0) || !Number.isFinite(factor)) return null;
  if (factor === 1 || !colored(o.stroke)) return validVector(o) ? o : null;
  const path = { ...o.path };
  if (path.dash) path.dash = path.dash.map((n) => n * factor);
  if (path.dashOffset) path.dashOffset *= factor;
  const next = { ...o, path, strokeWidth: (o.strokeWidth ?? 1) * factor };
  return validVector(next) ? next : null;
}

export function vectorFromPaint(item: NativePaintItem, pageIndex: number, pageTurn: number, id: string) {
  if (!item.copyPath || item.locked || !validPath(item.copyPath.path) ||
      item.rect.w < 1 || item.rect.h < 1) return null;
  const { rect, sourceRect = rect, turn = 0 } = item;
  const sx = rect.w / (turn % 2 ? sourceRect.h : sourceRect.w);
  const sy = rect.h / (turn % 2 ? sourceRect.w : sourceRect.h);
  // An anisotropic stroke is a transformed pen, not a single scalar width.
  if (item.stroke && Math.abs(sx - sy) > 1e-6 * Math.max(sx, sy)) return null;
  const turns = (pageTurn + turn) % 4;
  const { path, strokeWidth } = item.copyPath;
  return scaleVectorPen({
    kind: "vector", id, pageIndex, rect, strokeWidth, keepAspect: true,
    fill: item.fill ?? "none", stroke: item.stroke ?? "none",
    path: turns ? { ...path, commands: path.commands.map((row) => quarterTurn(row, turns)) } : path,
  }, sx);
}

/** Map numbers only; an input document never supplies SVG markup. */
export function vectorD(path: VectorPath, { x, y, w, h }: PdfRect): string {
  return path.commands.map((row) => {
    let command = "MLCZ"[row[0]];
    for (let i = 1; i < row.length; i += 2) command += " " + (x + w * row[i]) + " " + (y + h * row[i + 1]);
    return command;
  }).join(" ");
}
