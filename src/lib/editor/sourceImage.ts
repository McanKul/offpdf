/**
 * Edit a single existing PDF image occurrence. Rust plans and verifies each
 * change during preview and again at Save.
 */

import type { ImageEditIn, TextVec } from "../types";
import { editsSignature, normaliseMove } from "./sourceText";
import { compactImageEffects } from "./serialize";
import type { PageGeometry, PdfRect, SourceImageObject, SourceTextObject } from "./types";
import { normalizePdfRect } from "./types";
import type { CssRect } from "./coords";
import type { ResizeHandle } from "./resizeRect";

/** Treat an edge-to-edge scan as a backdrop until explicitly selected.
 * Smaller photos and images with margins stay immediately draggable. */
export function isPageImage(rect: PdfRect, { box }: PageGeometry): boolean {
  const tolerance = 1;
  return Math.abs(rect.x - box.x) <= tolerance && Math.abs(rect.y - box.y) <= tolerance &&
    Math.abs(rect.x + rect.w - box.x - box.w) <= tolerance &&
    Math.abs(rect.y + rect.h - box.y - box.h) <= tolerance;
}

/** Top-left viewport coordinates. The opposite corner stays fixed even when the
 * pointer leaves the page; crossing it shrinks the image rather than mirroring it. */
export function resizeImageBox(
  rect: CssRect, handle: ResizeHandle, dx: number, dy: number,
  page: { w: number; h: number }, locked: boolean, minimum = 1,
): CssRect {
  const west = handle.endsWith("w"), north = handle.startsWith("n");
  const anchorX = west ? rect.x + rect.w : rect.x;
  const anchorY = north ? rect.y + rect.h : rect.y;
  const maxW = west ? anchorX : page.w - anchorX;
  const maxH = north ? anchorY : page.h - anchorY;
  let w = rect.w + (west ? -dx : dx);
  let h = rect.h + (north ? -dy : dy);
  if (locked) {
    const scale = (w * rect.w + h * rect.h) / (rect.w ** 2 + rect.h ** 2);
    const factor = Math.min(maxW / rect.w, maxH / rect.h, Math.max(scale, minimum / Math.min(rect.w, rect.h)));
    w = rect.w * factor;
    h = rect.h * factor;
  } else {
    w = Math.min(maxW, Math.max(minimum, w));
    h = Math.min(maxH, Math.max(minimum, h));
  }
  return { x: west ? anchorX - w : anchorX, y: north ? anchorY - h : anchorY, w, h };
}

export interface SourceImageFields {
  locator: string;
  sourceFingerprint: string;
  /** 0-based page in the source file. */
  sourcePageIndex: number;
  move?: TextVec;
  size?: ImageEditIn["size"];
  effects?: ImageEditIn["effects"];
}

/** The moved box of an occurrence: its source box shifted by the committed displacement. */
export function movedImageRect(rect: PdfRect, move: TextVec | undefined): PdfRect {
  if (!move) return { ...rect };
  return normalizePdfRect({ ...rect, x: rect.x + move.x, y: rect.y + move.y }, 0);
}

/** A locked occurrence edit (Save reads `id`/`locked` but ignores them). */
export function makeSourceImageObject(
  id: string,
  pageIndex: number,
  rect: PdfRect,
  fields: SourceImageFields,
): SourceImageObject {
  const effects = compactImageEffects(fields.effects);
  const move = effects?.remove ? undefined : normaliseMove(fields.move);
  return {
    id,
    kind: "sourceImage",
    pageIndex,
    rect: normalizePdfRect(rect, 0),
    locked: true,
    locator: fields.locator,
    sourceFingerprint: fields.sourceFingerprint,
    sourcePageIndex: fields.sourcePageIndex,
    ...(move ? { move } : {}),
    ...(fields.size && !effects?.remove ? { size: { w: fields.size.w, h: fields.size.h } } : {}),
    ...(effects && { effects }),
  };
}

/** The IPC shape of one committed image edit. */
export function toImageEditIn(obj: SourceImageObject): ImageEditIn {
  const effects = compactImageEffects(obj.effects);
  return {
    locator: obj.locator,
    move: obj.move && !effects?.remove ? { x: obj.move.x, y: obj.move.y } : { x: 0, y: 0 },
    ...(obj.size && !effects?.remove ? { size: { w: obj.size.w, h: obj.size.h } } : {}),
    ...(effects && { effects }),
  };
}

/** Order-independent key of a page's image edits (preview cache key). */
export function imageEditsSignature(images: SourceImageObject[]): string {
  const items = images
    .map(toImageEditIn)
    .sort((a, b) => (a.locator < b.locator ? -1 : a.locator > b.locator ? 1 : 0));
  return JSON.stringify(items);
}

/** Key of a page's whole change set (text and images), for the preview cache and seeding. */
export function previewSignature(
  texts: SourceTextObject[],
  images: SourceImageObject[],
  artwork?: import("./nativePaint").NativePaintEdit[],
): string {
  const base = `${editsSignature(texts)}\u0000${imageEditsSignature(images)}`;
  return artwork?.length ? base + "\u0000artwork:" + JSON.stringify(artwork) : base;
}
