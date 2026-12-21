import type { ImagePreview } from "../types";
import { addedKey, memberKeys, type CanvasItem } from "./canvasLayout";
import { vectorFromPaint } from "./vectorPath";
import { isStackable } from "./layerOrder";
import { displayedSize, makeMapping, pdfToViewport, viewportRectToPdf } from "./coords";
import type { NativePaintItem } from "./nativePaint";
import { copyOverlays } from "./overlayClipboard";
import { lineText, type Line, type SourceBlock, type Picture } from "./sourceBlocks";
import type { EditObject, PageGeometry, TextObject } from "./types";

type Part = { kind: "line"; line: Line } | { kind: "fill"; item: NativePaintItem } | { kind: "vector"; item: NativePaintItem } | Picture;
export interface ArtworkCopy { parts: Part[]; lines: string[]; extras?: EditObject[] }

/** PDF layers may split a native text object into paragraphs. Take only the
 * chosen runs, retaining paint order, then any added layers above the PDF. */
export function copyPdfLayers(chosen: CanvasItem[], stack: readonly NativePaintItem[], objects: EditObject[]) {
  const sources = chosen.filter((item): item is SourceBlock => item.kind !== "added");
  if (!sources.length || chosen.some((item) => item.locked)) return null;
  const extras = new Set(chosen.filter((item) => item.kind === "added").map((item) => item.object));
  const added = objects.filter((o) => extras.has(o));
  if (added.length !== extras.size || added.some((o) => !isStackable(o) || o.locked)) return null;
  const needed = new Set(sources.flatMap(memberKeys));
  const frames: NativePaintItem[] = [];
  if (sources.length === 1) {
    // A page does not need a reorderable paint stack for a single block.
    const [source] = sources;
    frames.push({ kind: source.kind, rect: source.rect, locator: source.key, members: [...needed],
      stack: "", rank: 0, changed: false, canMove: true });
  } else {
    for (const layer of stack) {
      const members = layer.members?.filter((id) => needed.has(id));
      if (members?.length) frames.push({ ...layer, members, canMove: true });
    }
  }
  const plan = artworkCopy(frames, frames.map((layer) => layer.locator), sources);
  return plan && added.length ? { ...plan, extras: added } : plan;
}

export function artworkCopy(items: readonly NativePaintItem[], ids: readonly string[], targets: SourceBlock[]): ArtworkCopy | null {
  if (!ids.length) return null;
  const selected = new Set(ids), parts: Part[] = [], lines: string[] = [];
  if (selected.size !== ids.length) return null;
  const members = new Map<string, Part>();
  for (const block of targets) {
    if (block.locked) return null;
    if (block.kind === "text") {
      for (const line of block.lines) {
        if (members.has(line.run.id)) return null;
        members.set(line.run.id, { kind: "line", line });
      }
    } else {
      if (members.has(block.image.locator)) return null;
      members.set(block.image.locator, block);
    }
  }
  // Reconstruct only proven occurrences, in the current back-to-front order.
  // An unsupported member must never disappear from a copied group.
  for (const item of items) {
    if (!selected.delete(item.locator)) continue;
    if (item.locked) return null;
    if (item.kind === "rectangle" && item.copyFill && item.fill && !item.stroke && item.rect.w >= 1 && item.rect.h >= 1) {
      parts.push({ kind: "fill", item });
      continue;
    }
    if (item.copyPath && ["path", "line", "rectangle"].includes(item.kind)) {
      if (!vectorFromPaint(item, 0, 0, "check")) return null;
      parts.push({ kind: "vector", item });
      continue;
    }
    if (!item.canMove || !item.members?.length) return null;
    for (const key of item.members) {
      const part = members.get(key);
      if (!part || !members.delete(key)) return null;
      if (part.kind === "line" && item.kind === "text") {
        const { run, edit } = part.line;
        const text = lineText(part.line);
        const size = edit?.style.sizePt ?? run.metrics?.effectiveSize ?? 0;
        if (!run.editable || !text.trim() || text.includes("\n") || edit?.style.spans?.length ||
          !Number.isFinite(size) || size < 6 || size > 96 || !Number.isFinite(run.dir.x + run.dir.y) ||
          Math.abs(Math.hypot(run.dir.x, run.dir.y) - 1) > 0.001) return null;
        lines.push(text);
      } else if (part.kind === "image" && item.kind === "image") {
        const fx = part.edit?.effects;
        if (part.image.tilted || fx?.remove || (part.image.savedCrop && !fx?.replacement)) return null;
      } else return null;
      parts.push(part);
    }
  }
  return !selected.size && !members.size && parts.length && parts.length <= 512 ? { parts, lines } : null;
}

// The added-text writer's first baseline is exactly 1 em below the top edge.
// Pivot the new frame around that baseline, including the page's own /Rotate.
function textLayer({ run, edit }: Line, id: string, page: PageGeometry, em: number): TextObject {
  const fontSize = edit?.style.sizePt ?? run.metrics!.effectiveSize;
  const size = displayedSize(page), map = makeMapping(page, size.w, size.h);
  const start = pdfToViewport({ x: run.origin.x + (edit?.move?.x ?? 0), y: run.origin.y + (edit?.move?.y ?? 0) }, map);
  const degrees = page.rotate + (edit?.style.turn ?? 0) * 90 - Math.atan2(run.dir.y, run.dir.x) * 180 / Math.PI;
  const theta = degrees * Math.PI / 180;
  const w = em * fontSize + Math.max(1, fontSize * 0.03), h = fontSize * 1.3;
  const x = start.x + Math.cos(theta) * w / 2 - Math.sin(theta) * (h / 2 - fontSize);
  const y = start.y + Math.sin(theta) * w / 2 + Math.cos(theta) * (h / 2 - fontSize);
  return {
    kind: "text", pageIndex: page.pageIndex, id, content: lineText({ run, edit }), fontSize,
    color: edit?.style.fill ?? run.style?.fill ?? "#000000", align: "left",
    objectRotate: ((degrees % 360) + 360) % 360,
    rect: viewportRectToPdf({ x: x - w / 2, y: y - h / 2, w, h }, map),
  };
}

export async function materializeArtwork(plan: ArtworkCopy, page: PageGeometry, io: {
  measure: (lines: string[]) => Promise<number[]>;
  extract: (locator: string) => Promise<string>;
  preview: (path: string) => Promise<ImagePreview>;
  current: () => boolean;
}) {
  if (!io.current()) return null;
  const widths = plan.lines.length ? await io.measure(plan.lines) : [];
  if (widths.length !== plan.lines.length || widths.some((em) => !Number.isFinite(em) || em <= 0)) return null;
  const objects: EditObject[] = [];
  let row = 0;
  for (const part of plan.parts) {
    if (!io.current()) return null;
    const id = "copy:" + objects.length, pageIndex = page.pageIndex;
    if (part.kind === "line") {
      objects.push(textLayer(part.line, id, page, widths[row++]));
    } else if (part.kind === "vector") {
      const vector = vectorFromPaint(part.item, pageIndex, page.rotate / 90, id);
      if (!vector) return null;
      objects.push(vector);
    } else if (part.kind === "fill") {
      objects.push({ kind: "rect", pageIndex, id, rect: part.item.rect, fill: part.item.fill!, stroke: "none" });
    } else {
      const fx = part.edit?.effects;
      const path = fx?.replacement?.path ?? await io.extract(part.image.locator);
      if (!io.current()) return null;
      const preview = await io.preview(path);
      if (!io.current()) return null;
      if (!/^[a-f0-9]{64}$/i.test(preview.sha256) || !preview.dataUrl || (fx?.replacement && preview.sha256 !== fx.replacement.sha256))
        throw new Error("The image file changed. Replace it before copying.");
      // Replacements are already upright in display coordinates; raw pixels are not.
      const turn = ((fx?.turn ?? 0) + (fx?.replacement ? 0 : page.rotate / 90)) % 4;
      objects.push({
        kind: "image", pageIndex, id, rect: part.rect, path, sha256: preview.sha256,
        previewUrl: preview.dataUrl, keepAspect: false,
        effects: { turn, flipX: fx?.flipX, flipY: fx?.flipY, crop: fx?.crop },
      });
    }
  }
  for (const extra of plan.extras ?? []) objects.push({ ...extra, id: "copy:" + objects.length });
  return io.current() ? copyOverlays(objects, page, objects.length > 1 ?
    [{ id: "copied-artwork", pageIndex: page.pageIndex, members: objects.map((o) => addedKey(o.id)) }] : []) : null;
}
