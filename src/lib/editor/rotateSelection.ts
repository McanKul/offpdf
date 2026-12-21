import { rotatedBounds } from "./alignSelection";
import type { Unit } from "./canvasLayout";
import { isStackable } from "./layerOrder";
import { copyableOverlay } from "./overlayClipboard";
import { cssCenter, normalizeDeg, rotateCss } from "./rotate";
import { bounds } from "./sourceBlocks";
import { lineBounds, pointsBounds, type EditObject, type PageGeometry, type Point } from "./types";

function turn(object: EditObject, pivot: Point, degrees: number): EditObject {
  const center = cssCenter(object.rect);
  const angle = object.objectRotate ?? 0;
  const next = rotateCss(center, pivot, -degrees);
  const { w, h } = object.rect;
  const rect = { x: next.x - w / 2, y: next.y - h / 2, w, h };
  if (object.kind !== "ink" && object.kind !== "line") {
    return { ...object, objectRotate: normalizeDeg(angle + degrees), rect };
  }
  // PDF user space is y-up; rotateCss assumes y-down. Bake paths into their
  // points: the exporter derives their pivot from the points, not the editor's
  // padded rect (notably for horizontal and vertical strokes).
  const point = (p: Point) => rotateCss(angle ? rotateCss(p, center, -angle) : p, pivot, -degrees);
  // Turn the minimum 1pt padding with its path. Re-padding from the lower
  // left every time would move the pivot after consecutive quarter turns.
  const frame = (angle + degrees) % 90 !== 0 ? null : (angle + degrees) % 180 === 0 ? rect :
    { x: next.x - h / 2, y: next.y - w / 2, w: h, h: w };
  if (object.kind === "line") {
    const { x: x1, y: y1 } = point({ x: object.x1, y: object.y1 });
    const { x: x2, y: y2 } = point({ x: object.x2, y: object.y2 });
    return { ...object, objectRotate: 0, x1, y1, x2, y2, rect: frame ?? lineBounds(x1, y1, x2, y2) };
  }
  const points = object.points.map(point);
  return { ...object, objectRotate: 0, points, rect: frame ?? pointsBounds(points) };
}

/** A single rotation about the visible selection, including manual groups.
 * CropBox translation, /UserUnit and quarter-turn /Rotate preserve the center
 * of a bounding box, so we can work directly in unrotated PDF coordinates. */
export function prepareSelectionRotation(units: Unit[], { box, pageIndex }: PageGeometry) {
  const items = units.flatMap((unit) => unit.items);
  if (items.length < 2 || units.some((unit) => unit.incomplete)) return null;
  const objects: EditObject[] = [];
  const ids = new Set<string>();
  for (const item of items) {
    if (item.kind !== "added" || item.locked) return null;
    const o = item.object;
    if (o.pageIndex !== pageIndex || ids.has(o.id) || !isStackable(o) || !copyableOverlay(o)) return null;
    ids.add(o.id);
    objects.push(o);
  }
  // Added items already carry their rotated visual envelopes.
  const pivot = cssCenter(bounds(items.map((item) => item.rect)));
  return (degrees: number) => {
    const delta = normalizeDeg(degrees);
    if (!delta || !Number.isFinite(delta)) return null;
    const result = objects.map((o) => turn(o, pivot, delta));
    for (const o of result) {
      const { x, y, w, h } = rotatedBounds(o.rect, o.objectRotate);
      if (!(x >= box.x - 1e-6 && y >= box.y - 1e-6 &&
          x + w <= box.x + box.w + 1e-6 && y + h <= box.y + box.h + 1e-6)) return null;
    }
    return result;
  };
}
