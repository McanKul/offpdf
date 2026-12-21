import type { PageGeometry } from "@/lib/editor/types";
import { fullFrame, type EditablePicture, type Region } from "./pictureGeometry";

export type CropSide = "left" | "top" | "right" | "bottom";
export type CropHandle = "move" | "n" | "s" | "w" | "e" | "nw" | "ne" | "sw" | "se";
export interface CropDraft {
  picture: EditablePicture;
  geometry: PageGeometry;
  region: Region;
  fields: Record<CropSide, string>;
  valid: boolean;
  /** Visible width:height; null means the four edges move independently. */
  ratio: number | null;
  frameW: number;
  frameH: number;
  minW: number;
  minH: number;
}

function fields({ x, y, w, h }: Region) {
  const percent = (n: number) => String(Number((Math.max(0, n) * 100).toFixed(4)));
  return { left: percent(x), top: percent(y), right: percent(1 - x - w), bottom: percent(1 - y - h) };
}

export function beginCrop(picture: EditablePicture, geometry: PageGeometry): CropDraft {
  const { w, h } = picture.rect;
  const swap = geometry.rotate % 180 !== 0;
  return {
    picture, geometry, region: fullFrame, fields: fields(fullFrame), valid: true, ratio: null,
    frameW: swap ? h : w, frameH: swap ? w : h,
    minW: Math.min(1, 1 / (swap ? h : w)), minH: Math.min(1, 1 / (swap ? w : h)),
  };
}

export function setCropRegion(draft: CropDraft, region: Region) {
  return { ...draft, region, fields: fields(region), valid: true };
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** A square in page points is rarely a square in normalized image space. */
export function cropPreset(d: CropDraft, ratio: number | null): CropDraft {
  if (ratio == null) return { ...d, ratio };
  const k = ratio * d.frameH / d.frameW;
  const w = Math.min(1, k), h = Math.min(1, 1 / k);
  if (w < d.minW || h < d.minH) return d;
  const x = clamp(d.region.x + (d.region.w - w) / 2, 0, 1 - w);
  const y = clamp(d.region.y + (d.region.h - h) / 2, 0, 1 - h);
  return setCropRegion({ ...d, ratio }, { x, y, w, h });
}

function lockedDrag(d: CropDraft, handle: CropHandle, dx: number, dy: number): Region {
  const { x, y, w, h } = d.region;
  const ax = handle.includes("w") ? -1 : handle.includes("e") ? 1 : 0;
  const ay = handle.includes("n") ? -1 : handle.includes("s") ? 1 : 0;
  // Anchor the opposite corner, or the midpoint of the opposite edge.
  const cx = x + w / 2, cy = y + h / 2;
  const maxW = ax < 0 ? x + w : ax > 0 ? 1 - x : 2 * Math.min(cx, 1 - cx);
  const maxH = ay < 0 ? y + h : ay > 0 ? 1 - y : 2 * Math.min(cy, 1 - cy);
  const dw = w * d.frameW, dh = h * d.frameH;
  const scale = 1 + (ax * dx * d.frameW * dw + ay * dy * d.frameH * dh) /
    (Math.abs(ax) * dw * dw + Math.abs(ay) * dh * dh);
  const s = clamp(scale, Math.max(d.minW / w, d.minH / h), Math.min(maxW / w, maxH / h));
  return {
    x: Math.max(0, x + (1 - ax) * (1 - s) * w / 2),
    y: Math.max(0, y + (1 - ay) * (1 - s) * h / 2),
    w: w * s, h: h * s,
  };
}

/** Keep partial or invalid keyboard input visible. The overlay retains the last
 * valid frame until all four margins make sense again. */
export function setCropMargin(draft: CropDraft, side: CropSide, input: string): CropDraft {
  const values = { ...draft.fields, [side]: input };
  const pct = (s: CropSide) => values[s] === "" ? NaN : Number(values[s]) / 100;
  const x = pct("left"), y = pct("top"), right = pct("right"), bottom = pct("bottom");
  const w = 1 - x - right, h = 1 - y - bottom;
  const valid = Math.min(x, y, right, bottom) >= 0 && w >= draft.minW - 1e-10 && h >= draft.minH - 1e-10;
  return { ...draft, fields: values, ratio: null, valid, region: valid ? { x, y, w, h } : draft.region };
}

export function dragCrop(d: CropDraft, handle: CropHandle, dx: number, dy: number): Region {
  const { region: r, minW, minH } = d;
  if (handle === "move") return { ...r, x: clamp(r.x + dx, 0, 1 - r.w), y: clamp(r.y + dy, 0, 1 - r.h) };
  if (d.ratio !== null) return lockedDrag(d, handle, dx, dy);
  const right = r.x + r.w, bottom = r.y + r.h;
  const x = handle.includes("w") ? clamp(r.x + dx, 0, right - minW) : r.x;
  const y = handle.includes("n") ? clamp(r.y + dy, 0, bottom - minH) : r.y;
  const w = handle.includes("e") ? clamp(r.w + dx, minW, 1 - r.x) : right - x;
  const h = handle.includes("s") ? clamp(r.h + dy, minH, 1 - r.y) : bottom - y;
  return { x, y, w, h };
}
