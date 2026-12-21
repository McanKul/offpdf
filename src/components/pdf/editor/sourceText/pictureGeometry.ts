import { displayedSize, makeMapping, pdfRectToViewport, viewportRectToPdf } from "@/lib/editor/coords";
import type { Picture } from "@/lib/editor/sourceBlocks";
import type { ImageObject, PageGeometry, PdfRect } from "@/lib/editor/types";
import type { ImageEffects, ImagePreview } from "@/lib/types";

export type Region = NonNullable<ImageEffects["crop"]>;
export const fullFrame: Region = { x: 0, y: 0, w: 1, h: 1 };
export type PictureTool = "left" | "right" | "flipX" | "flipY" | "fit";
export type PictureChange = { type: "picture"; effects: ImageEffects; rect: PdfRect };
/** An inserted picture uses its unrotated frame, not the selection's enclosing box. */
export type EditablePicture = Picture | { kind: "placed"; key: string; rect: PdfRect; edit: ImageObject };
export const pictureAngle = (pic: EditablePicture) => pic.kind === "placed" ? pic.edit.objectRotate ?? 0 : 0;

export function rotateOffset(x: number, y: number, degrees: number) {
  const angle = degrees * Math.PI / 180;
  const c = Math.cos(angle), s = Math.sin(angle);
  return { x: c * x - s * y, y: s * x + c * y };
}

// A scale of 1 makes percentages independent of page zoom and /UserUnit.
function mapping(geometry: PageGeometry) {
  const size = displayedSize(geometry);
  return makeMapping(geometry, size.w, size.h);
}

/** Retain the visible frame and any adjustments made in this session. A new
 * aspect ratio changes the minimum crop needed to cover that frame: preserve
 * the focal point and zoom relative to cover, without zooming in on every swap. */
export function replacePicture(picture: EditablePicture, geometry: PageGeometry, path: string,
  { width, height, sha256 }: ImagePreview): PictureChange {
  if (!(width > 0 && height > 0) || ![width, height].every(Number.isFinite) || !/^[a-f0-9]{64}$/i.test(sha256)) {
    throw new Error("Could not verify the replacement image. Please choose another file.");
  }
  const { turn, flipX, flipY, crop = fullFrame } = picture.edit?.effects ?? {};
  const effects: ImageEffects = { replacement: { path, sha256 } };
  if (turn) effects.turn = turn;
  if (flipX) effects.flipX = true;
  if (flipY) effects.flipY = true;
  const frame = picture.rect;
  const aspect = (turn ?? 0) % 2 ? height / width : width / height;
  const ratio = aspect / (geometry.rotate % 180 ? frame.h / frame.w : frame.w / frame.h);
  const zoom = Math.max(crop.w, crop.h);
  const w = zoom * Math.min(1, 1 / ratio), h = zoom * Math.min(1, ratio);
  if (Math.abs(w - crop.w) < 1e-8 && Math.abs(h - crop.h) < 1e-8) {
    if (crop !== fullFrame) effects.crop = crop;
  } else {
    const x = Math.max(0, Math.min(1 - w, crop.x + (crop.w - w) / 2));
    const y = Math.max(0, Math.min(1 - h, crop.y + (crop.h - h) / 2));
    if (w < 1 || h < 1) effects.crop = { x, y, w, h };
  }
  return { type: "picture", effects, rect: picture.rect };
}

/** Transform the visible result, including any existing crop. Since flips follow
 * the turn in the PDF contract, a quarter turn interchanges their axes. */
export function transformPicture(picture: EditablePicture, geometry: PageGeometry, tool: PictureTool): PictureChange {
  const effects: ImageEffects = { ...picture.edit?.effects };
  const crop = effects.crop;
  let rect = picture.rect;
  if (tool === "flipX" || tool === "flipY") {
    if (effects[tool]) delete effects[tool];
    else effects[tool] = true;
    if (crop) effects.crop = tool === "flipX" ? { ...crop, x: mirror(crop.x, crop.w) }
      : { ...crop, y: mirror(crop.y, crop.h) };
  } else if (tool === "fit") {
    const saved = picture.kind === "image" && !effects.replacement && !effects.revealOriginal
      ? picture.image.savedCrop : undefined;
    if (saved || crop) {
      // Reveal the entire image, fitting it *inside* the current frame.
      const m = mapping(geometry);
      const frame = pdfRectToViewport(rect, m);
      // A re-opened crop is relative to the original PDF axes, whereas
      // edits made this session are fractions of the currently visible part.
      const swap = (geometry.rotate / 90 + (effects.turn ?? 0)) % 2 !== 0;
      const x = (crop?.w ?? 1) * (saved?.[swap ? 1 : 0] ?? 1);
      const y = (crop?.h ?? 1) * (saved?.[swap ? 0 : 1] ?? 1);
      const scale = Math.min(x, y);
      const w = frame.w * scale / x, h = frame.h * scale / y;
      if (saved) effects.revealOriginal = true;
      rect = viewportRectToPdf({ x: frame.x + (frame.w - w) / 2, y: frame.y + (frame.h - h) / 2, w, h }, m);
      delete effects.crop;
    }
  } else {
    const clockwise = tool === "right";
    const turn = ((effects.turn ?? 0) + (clockwise ? 1 : 3)) % 4;
    if (turn) effects.turn = turn;
    else delete effects.turn;
    const { flipX, flipY } = effects;
    if (flipX) effects.flipY = true;
    else delete effects.flipY;
    if (flipY) effects.flipX = true;
    else delete effects.flipX;
    if (crop) effects.crop = {
      x: clockwise ? mirror(crop.y, crop.h) : crop.y,
      y: clockwise ? crop.x : mirror(crop.x, crop.w),
      w: crop.h, h: crop.w,
    };
    const { box } = geometry;
    const scale = Math.min(1, box.w / rect.h, box.h / rect.w);
    const w = rect.h * scale, h = rect.w * scale;
    rect = {
      x: Math.max(box.x, Math.min(rect.x + (rect.w - w) / 2, box.x + box.w - w)),
      y: Math.max(box.y, Math.min(rect.y + (rect.h - h) / 2, box.y + box.h - h)), w, h,
    };
  }
  return { type: "picture", effects, rect };
}

const mirror = (at: number, size: number) => Math.max(0, 1 - at - size);

/** Crop within the pixels currently visible. Compose with the previous normalized
 * crop while moving the output frame so retained features stay in place. */
export function cropPicture(picture: EditablePicture, geometry: PageGeometry, region: Region): PictureChange {
  const m = mapping(geometry);
  const frame = pdfRectToViewport(picture.rect, m);
  const portion = (r: Region) => ({
    x: r.x + region.x * r.w, y: r.y + region.y * r.h,
    w: region.w * r.w, h: region.h * r.h,
  });
  const effects = { ...picture.edit?.effects, crop: portion(picture.edit?.effects?.crop ?? fullFrame) };
  const cropped = portion(frame);
  // Rotation is about the object's centre. Move that pivot by the rotated
  // centre offset so retained pixels don't jump when the crop is committed.
  const dx = (region.x + region.w / 2 - .5) * frame.w;
  const dy = (region.y + region.h / 2 - .5) * frame.h;
  const delta = rotateOffset(dx, dy, pictureAngle(picture));
  cropped.x += delta.x - dx;
  cropped.y += delta.y - dy;
  return { type: "picture", effects, rect: viewportRectToPdf(cropped, m) };
}
