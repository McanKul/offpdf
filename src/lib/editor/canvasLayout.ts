import { alignmentDelta, displayBounds, displayDeltaToPdf, rotatedBounds, type AlignCommand } from "./alignSelection";
import { displayedSize } from "./coords";
import { movementRange } from "./smartGuides";
import { bounds, type SourceBlock } from "./sourceBlocks";
import type { CanvasGroup, EditObject, PageGeometry, PdfRect, Point } from "./types";

export type Added = {
  kind: "added"; key: string; object: EditObject; rect: PdfRect; locked: string | null;
};
export type CanvasItem = SourceBlock | Added;
export type Arrange = AlignCommand | "spaceX" | "spaceY";
export type Unit = { items: CanvasItem[]; group?: CanvasGroup; incomplete: boolean };
export const addedKey = (id: string) => "added:" + id;
export const memberKeys = (item: CanvasItem) =>
  item.kind === "text" ? item.lines.map((line) => line.run.id) : [item.key];
export const isSource = (item: CanvasItem): item is SourceBlock => item.kind !== "added";

export function addedItem(object: EditObject): Added {
  return {
    kind: "added", key: addedKey(object.id), object,
    rect: rotatedBounds(object.rect, object.objectRotate),
    locked: object.locked ? "This object is locked." : null,
  };
}

/** Resolve stable members just once per model change. A source paragraph can be
 * rendered as one block or as several lines without losing manual membership. */
export function indexUnits(items: CanvasItem[], groups: CanvasGroup[], membership: Map<string, string>) {
  const byKey = new Map<string, Unit>();
  const manual = new Map(groups.map((group) => [group.id, { group, items: [] as CanvasItem[], incomplete: false }]));
  const paragraphs = new Map<string, Unit>();
  const units: Unit[] = [];
  for (const item of items) {
    const group = manual.get(membership.get(item.key) ?? "");
    const key = item.kind === "text" && !group ? item.moveUnit : undefined;
    const unit = group ?? (key ? paragraphs.get(key) : undefined) ?? { items: [] as CanvasItem[], incomplete: false };
    if (key) paragraphs.set(key, unit);
    if (!unit.items.length) units.push(unit);
    unit.items.push(item);
    // A selected line may no longer be the first line of its paragraph after
    // reflow. Its stable source key must still resolve to the whole unit.
    for (const key of memberKeys(item)) byKey.set(key, unit);
  }
  for (const unit of manual.values()) {
    unit.incomplete = unit.items.flatMap(memberKeys).length !== unit.group.members.length ||
      unit.group.members.some((key) => byKey.get(key) !== unit);
  }
  const resolve = (keys: string[]) => [...new Set(keys.map((k) => byKey.get(k)).filter((u): u is Unit => !!u))];
  return { units, byKey, resolve };
}

/** Apply one PDF-space translation to the visual envelope, never a different
 * clamp to each member. This is also valid for /Rotate: both rects and delta
 * are already in the unrotated page coordinate system. */
export function constrainMove(items: CanvasItem[], delta: Point, { box }: PageGeometry): Point {
  if (!items.length || !Number.isFinite(delta.x) || !Number.isFinite(delta.y)) return { x: 0, y: 0 };
  const rect = bounds(items.map((item) => item.rect));
  const x = movementRange(rect.x - box.x, rect.w, box.w);
  const y = movementRange(rect.y - box.y, rect.h, box.h);
  return { x: Math.max(x.min, Math.min(x.max, delta.x)), y: Math.max(y.min, Math.min(y.max, delta.y)) };
}

/** Display axes are what the user sees, even with /Rotate or a nonzero CropBox.
 * Never align individual members of a manual group against one another. */
export function arrangeUnits(units: Unit[], geometry: PageGeometry, command: Arrange) {
  const page = displayedSize(geometry);
  const deltas = new Map<string, Point>();
  if (!units.length) return deltas;
  const boxes = units.map((unit) => ({
    unit, box: bounds(unit.items.map((i) => displayBounds(i.rect, geometry))),
  }));
  const target = boxes.length === 1 ? { x: 0, y: 0, ...page } : bounds(boxes.map((b) => b.box));
  const place = (unit: Unit, box: PdfRect, dx: number, dy: number) => {
    if (unit.incomplete || unit.items.some((i) => i.locked)) throw new Error("This group cannot be moved.");
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || box.x + dx < -1e-5 || box.y + dy < -1e-5 ||
        box.x + dx + box.w > page.w + 1e-5 || box.y + dy + box.h > page.h + 1e-5)
      throw new Error("The selection would extend beyond the page.");
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return;
    const delta = displayDeltaToPdf(dx, dy, geometry.rotate);
    for (const item of unit.items) deltas.set(item.key, delta);
  };
  if (command === "spaceX" || command === "spaceY") {
    if (boxes.length < 3) return deltas;
    const axis = command === "spaceX" ? "x" : "y";
    const size = axis === "x" ? "w" : "h";
    // The last starting edge need not be the farthest ending edge: a small
    // object may be sitting on top of a wide photo. Pin both visual extremes.
    boxes.sort((a, b) => a.box[axis] - b.box[axis] || a.box[size] - b.box[size]);
    let last = boxes.length - 1;
    for (let i = last - 1; i > 0; i--) {
      const a = boxes[i].box, b = boxes[last].box;
      if (a[axis] + a[size] > b[axis] + b[size]) last = i;
    }
    if (last !== boxes.length - 1) boxes.push(...boxes.splice(last, 1));
    const space = target[size] - boxes.reduce((sum, { box }) => sum + box[size], 0);
    if (space < -1e-6) throw new Error("Move the outer items farther apart to make room for equal gaps.");
    const gap = Math.max(0, space) / (boxes.length - 1);
    let cursor = target[axis];
    for (const { unit, box } of boxes) {
      const delta = cursor - box[axis];
      place(unit, box, axis === "x" ? delta : 0, axis === "y" ? delta : 0);
      cursor += box[size] + gap;
    }
  } else {
    for (const { unit, box } of boxes) {
      const { dx, dy } = alignmentDelta(command, target, box);
      place(unit, box, dx, dy);
    }
  }
  return deltas;
}
