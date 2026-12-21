import { describe, expect, it } from "vitest";
import { displayedSize, makeMapping, pdfRectToViewport } from "@/lib/editor/coords";
import { makeSourceImageObject } from "@/lib/editor/sourceImage";
import type { Picture } from "@/lib/editor/sourceBlocks";
import type { ImageEffects } from "@/lib/types";
import { beginCrop, cropPreset, dragCrop, setCropMargin, setCropRegion } from "./pictureCrop";
import { cropPicture, replacePicture, transformPicture } from "./pictureGeometry";

const geometry = { pageIndex: 0, rotate: 0 as const, userUnit: 3, box: { x: 15, y: 25, w: 600, h: 800 } };
const original = { x: 140, y: 330, w: 240, h: 120 };
const image = { rect: original, locator: "photo", movable: true, reason: null };
const sha256 = "a".repeat(64);
function photo(effects?: ImageEffects, rect = original): Picture {
  const edit = effects && makeSourceImageObject("image-edit", 0, rect, {
    sourceFingerprint: "fp", sourcePageIndex: 0, locator: image.locator, effects,
  });
  return { kind: "image", rect, image, key: image.locator, changed: !!edit, edit, locked: null, label: "Image 1" };
}

describe("source picture geometry", () => {
  it.each([0, 90, 180, 270] as const)("fits a reopened crop and any new crop inside the frame at %i°", (rotate) => {
    const g = { ...geometry, rotate };
    const source: Picture = { ...photo(), image: { ...image, savedCrop: [0.5, 1] } };
    const fit = transformPicture(source, g, "fit");
    expect(fit.rect.x).toBeCloseTo(140, 8);
    expect(fit.rect.y).toBeCloseTo(360, 8);
    expect(fit.rect.w).toBeCloseTo(240, 8);
    expect(fit.rect.h).toBeCloseTo(60, 8);
    expect(fit.effects).toEqual({ revealOriginal: true });
    const turn = transformPicture(source, g, "right");
    const turned = { ...photo(turn.effects, turn.rect), image: source.image };
    const again = transformPicture(turned, g, "fit");
    expect(again.rect.w).toBeCloseTo(60);
    expect(again.rect.h).toBeCloseTo(240);
    const crop = { x: 0, y: 0, w: 0.5, h: 0.5 };
    const updated = { ...photo({ crop }), image: source.image };
    expect(transformPicture(updated, g, "fit")).toEqual(fit);
    const fresh = { ...photo({ crop, replacement: { path: "new.jpg", sha256 } }), image: source.image };
    expect(transformPicture(fresh, g, "fit").effects).toEqual({ replacement: { path: "new.jpg", sha256 } });
  });

  it.each([0, 90, 180, 270] as const)("keeps a page-space aspect ratio across all handles at %i°", (rotate) => {
    for (const ratio of [1, 4 / 3, 3 / 4, 16 / 9]) {
      const fixed = cropPreset(beginCrop(photo(), { ...geometry, rotate }), ratio);
      for (const edge of ["nw", "n", "ne", "e", "se", "s", "sw", "w", "move"] as const) {
        for (const [dx, dy] of [[-.13, .19], [.1, -.2], [-2, -2], [2, 2]]) {
          const r = dragCrop(fixed, edge, dx, dy);
          expect(r.w * fixed.frameW / (r.h * fixed.frameH)).toBeCloseTo(ratio, 8);
          expect(Math.min(r.w * fixed.frameW, r.h * fixed.frameH)).toBeGreaterThanOrEqual(1 - 1e-8);
          expect(Math.min(r.x, r.y, 1 - r.x - r.w, 1 - r.y - r.h)).toBeGreaterThanOrEqual(-1e-8);
          if (edge.includes("w")) expect(r.x + r.w).toBeCloseTo(fixed.region.x + fixed.region.w);
          if (edge.includes("n")) expect(r.y + r.h).toBeCloseTo(fixed.region.y + fixed.region.h);
        }
      }
      expect(setCropMargin(fixed, "top", "12").ratio).toBeNull();
    }
  });

  it.each([0, 90, 180, 270] as const)("keeps the visible pixels fixed when a placed image is turned on a %i° page", (rotate) => {
    const g = { ...geometry, rotate }, size = displayedSize(g), m = makeMapping(g, size.w, size.h);
    const rect = pdfRectToViewport(original, m);
    for (const angle of [-31, 0, 90, 155]) {
      const edit = { id: "photo", kind: "image" as const, rect: original, objectRotate: angle, path: "a.jpg", pageIndex: 0 };
      const result = cropPicture({ kind: "placed", edit, rect: original, key: "added:photo" }, g,
        { x: .5, y: 0, w: .5, h: 1 });
      const box = pdfRectToViewport(result.rect, m);
      const radians = angle * Math.PI / 180;
      expect(box.x + box.w / 2).toBeCloseTo(rect.x + rect.w / 2 + rect.w / 4 * Math.cos(radians), 7);
      expect(box.y + box.h / 2).toBeCloseTo(rect.y + rect.h / 2 + rect.w / 4 * Math.sin(radians), 7);
    }
  });
  it.each([0, 90, 180, 270] as const)("trims the visible edges of an existing crop in place on a %i° CropBox", (rotate) => {
    const geo = { ...geometry, rotate };
    const page = displayedSize(geo), m = makeMapping(geo, page.w, page.h);
    const prior = { crop: { x: 0.125, y: 0, w: 0.5, h: 1 }, flipX: true, turn: 3 };
    const picture = photo(prior);
    const change = cropPicture(picture, geo, { x: 0.25, y: 0.125, w: 0.5, h: 0.75 });
    expect(change.effects).toEqual({ ...prior, crop: { x: 0.25, y: 0.125, w: 0.25, h: 0.75 } });
    const before = pdfRectToViewport(original, m), after = pdfRectToViewport(change.rect, m);
    expect(after.x).toBeCloseTo(before.x + before.w / 4, 8);
    expect(after.y).toBeCloseTo(before.y + before.h / 8, 8);
    expect(after.w).toBeCloseTo(before.w / 2, 8);
    expect(after.h).toBeCloseTo(before.h * 0.75, 8);
  });
  it("fills the visible frame, retains adjustments and can reveal the whole replacement", () => {
    const preview = { width: 140, height: 140, dataUrl: "not-saved", sha256 };
    const g = { ...geometry, rotate: 90 as const };
    const result = replacePicture(photo({ turn: 2, flipX: true }), g, "/a.png", preview);
    expect(result.effects).toEqual({ replacement: { path: "/a.png", sha256 }, turn: 2, flipX: true,
      crop: { x: 0.25, y: 0, w: 0.5, h: 1 } });
    expect(result.rect).toEqual(original);
    const fit = transformPicture(photo(result.effects), g, "fit");
    expect(fit.effects).toEqual({ replacement: { path: "/a.png", sha256 }, turn: 2, flipX: true });
    expect(fit.rect.w).toBeCloseTo(120);
    expect(fit.rect.h).toBeCloseTo(120);
    expect(fit.rect.x).toBeCloseTo(200);
    expect(() => replacePicture(photo(), g, "/a.png", { ...preview, sha256: "" })).toThrow(/verify/);
  });
  it.each([0, 90, 180, 270] as const)("preserves off-centre crop on matching turned replacements at %i°", (rotate) => {
    const crop = { x: .125, y: .375, w: .5, h: .5 };
    const effects = { turn: 1, flipY: true, crop };
    const preview = { width: rotate % 180 ? 200 : 100, height: rotate % 180 ? 100 : 200, dataUrl: "new", sha256 };
    const result = replacePicture(photo({ ...effects, revealOriginal: true }), { ...geometry, rotate }, "new.jpg", preview);
    expect(result).toEqual({ type: "picture", rect: original, effects: { ...effects, replacement: { path: "new.jpg", sha256 } } });
  });
  it("preserves zoom and focus across swaps without progressively cropping the replacement", () => {
    const crop = { x: .125, y: .375, w: .5, h: .5 };
    const preview = { width: 100, height: 100, dataUrl: "new", sha256 };
    const square = replacePicture(photo({ crop }), geometry, "square.jpg", preview);
    expect(square.effects.crop).toEqual({ ...crop, y: .5, h: .25 });
    const wide = replacePicture(photo(square.effects), geometry, "wide.jpg", { ...preview, width: 200 });
    expect(wide.effects.crop).toEqual(crop);
    const edge = replacePicture(photo({ crop: { ...crop, y: .75, h: .25 } }), geometry, "edge.jpg", { ...preview, width: 200 });
    expect(edge.effects.crop).toEqual({ ...crop, y: .5 });
  });
  it("rotates flip axes and crop together and cancels inverse operations", () => {
    const effects = { turn: 3, flipX: true, crop: { x: 0.25, y: 0.125, w: 0.25, h: 0.5 } };
    const turned = transformPicture(photo(effects), geometry, "right");
    expect(turned.effects).toEqual({ flipY: true, crop: { x: 0.375, y: 0.25, w: 0.5, h: 0.25 } });
    expect(turned.rect).toEqual({ x: 200, y: 270, w: 120, h: 240 });
    const undo = transformPicture(photo(turned.effects, turned.rect), geometry, "left");
    expect(undo).toEqual({ type: "picture", effects, rect: original });
    const x = transformPicture(photo(effects), geometry, "flipX");
    expect(x.effects.crop?.x).toBe(0.5);
    expect(x.effects.flipX).toBeUndefined();
    expect(transformPicture(photo(effects), geometry, "flipY").effects.crop?.y).toBe(0.375);
  });
  it("keeps the crop inside the frame, supports all handles and retains the last valid numeric input", () => {
    const draft = beginCrop(photo(), geometry);
    for (const side of ["n", "s", "e", "w", "nw", "ne", "sw", "se"] as const) {
      const r = dragCrop(draft, side, side.includes("w") ? 2 : -2, side.includes("n") ? 2 : -2);
      expect(r.x + r.w).toBeLessThanOrEqual(1);
      expect(r.y + r.h).toBeLessThanOrEqual(1);
      expect(r.w).toBeGreaterThanOrEqual(draft.minW - 1e-8);
      expect(r.h).toBeGreaterThanOrEqual(draft.minH - 1e-8);
    }
    const crop = setCropRegion(draft, { x: 0, y: 0, w: 0.5, h: 0.75 });
    expect(dragCrop(crop, "move", 3, 5)).toEqual({ x: 0.5, y: 0.25, w: 0.5, h: 0.75 });
    const invalid = setCropMargin(crop, "left", "67");
    expect(invalid.valid).toBe(false);
    expect(invalid.region).toEqual(crop.region);
    expect(setCropMargin(invalid, "right", "10").valid).toBe(true);
  });
});
