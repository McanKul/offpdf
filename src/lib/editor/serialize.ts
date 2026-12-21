import type { EditDocument, EditObject, ExportDocument, SourceImageObject, SourceTextObject } from "./types";
import { layerOrderRecords } from "./layerOrder";
import type { ImageEffects, SourceTextStyle } from "../types";

/** Owned, stable field order for preview signatures, history and Save. */
export function compactImageEffects(effects?: ImageEffects): ImageEffects | undefined {
  if (!effects) return undefined;
  if (effects.remove) return { remove: true };
  const out: ImageEffects = {};
  const { replacement, turn, flipX, flipY, crop } = effects;
  if (replacement) {
    const { path, sha256 } = replacement;
    if (!path?.trim() || path.includes("\0") || !/^[a-f0-9]{64}$/i.test(sha256)) {
      throw new Error("Choose the replacement image again.");
    }
    out.replacement = { path, sha256: sha256.toLowerCase() };
  }
  if (turn !== undefined && turn !== 0) {
    if (![1, 2, 3].includes(turn)) throw new Error("Invalid image rotation.");
    out.turn = turn;
  }
  if (flipX) out.flipX = true;
  if (flipY) out.flipY = true;
  if (effects.revealOriginal && !replacement) out.revealOriginal = true;
  if (crop) {
    const { x, y, w, h } = crop;
    // Allow arithmetic round-off at the right/bottom edge, not an out-of-image crop.
    if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || x >= 1 || y >= 1 ||
        w <= 0 || h <= 0 || x + w > 1 + 1e-9 || y + h > 1 + 1e-9) {
      throw new Error("Keep the crop inside the image.");
    }
    if (x || y || w < 1 || h < 1) out.crop = { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) };
  }
  return Object.keys(out).length ? out : undefined;
}

/** A copy of a text-change style with only the fields that are set. */
export function compactSourceTextStyle(style: SourceTextStyle): SourceTextStyle {
  const out: SourceTextStyle = {};
  if (style.turn) out.turn = style.turn;
  if (style.sizePt !== undefined) out.sizePt = style.sizePt;
  if (style.face !== undefined) out.face = style.face;
  if (style.fill !== undefined) out.fill = style.fill;
  if (style.letterSpacingPt !== undefined) out.letterSpacingPt = style.letterSpacingPt;
  if (style.lineHeightPt !== undefined) out.lineHeightPt = style.lineHeightPt;
  if (style.spans?.length) out.spans = style.spans.map(({ start, end, fontKey, sizePt, fill }) => ({
    start, end, ...(fontKey !== undefined && { fontKey }), ...(sizePt !== undefined && { sizePt }),
    ...(fill !== undefined && { fill }),
  }));
  return out;
}

/** Exactly the fields Rust reads (`EditObjectIn::SourceText`; it ignores `id`/`locked`). */
function exportSourceText(o: SourceTextObject): SourceTextObject {
  return {
    id: o.id,
    kind: "sourceText",
    pageIndex: o.pageIndex,
    rect: { ...o.rect },
    locked: true,
    runId: o.runId,
    sourceFingerprint: o.sourceFingerprint,
    sourcePageIndex: o.sourcePageIndex,
    originalText: o.originalText,
    text: o.text,
    style: compactSourceTextStyle(o.style),
    ...(o.text !== "" && o.move ? { move: { x: o.move.x, y: o.move.y } } : {}),
  };
}

/** Exactly the fields Rust reads (`EditObjectIn::SourceImage`; it ignores `id`/`locked`). */
function exportSourceImage(o: SourceImageObject): SourceImageObject {
  const effects = compactImageEffects(o.effects);
  return {
    id: o.id,
    kind: "sourceImage",
    pageIndex: o.pageIndex,
    rect: { ...o.rect },
    locked: true,
    locator: o.locator,
    sourceFingerprint: o.sourceFingerprint,
    sourcePageIndex: o.sourcePageIndex,
    ...(o.move && !effects?.remove ? { move: { x: o.move.x, y: o.move.y } } : {}),
    ...(o.size && !effects?.remove ? { size: { w: o.size.w, h: o.size.h } } : {}),
    ...(effects && { effects }),
  };
}

function clonePath(path: import("./types").VectorPath) {
  return { ...path, commands: path.commands.map((row) => row.slice()),
    ...(path.dash && { dash: path.dash.slice() }) };
}

/** Deep-clone an object so history snapshots do not share point arrays. */
export function cloneObject(o: EditObject): EditObject {
  const next = { ...o, rect: { ...o.rect } } as EditObject;
  if (o.layerSlot) next.layerSlot = { ...o.layerSlot };
  if (next.kind === "vector") {
    next.path = clonePath(next.path);
  } else if (next.kind === "ink") {
    next.points = next.points.map((p) => ({ x: p.x, y: p.y }));
  } else if (next.kind === "markupInk") {
    next.strokes = next.strokes.map((s) => s.map((p) => ({ x: p.x, y: p.y })));
  } else if (next.kind === "highlight" || next.kind === "underline" || next.kind === "strikeout") {
    next.quads = next.quads.slice();
  } else if (next.kind === "sourceText") {
    next.style = compactSourceTextStyle(next.style);
    if (next.lineOffset) next.lineOffset = { ...next.lineOffset };
    if (next.move) next.move = { ...next.move };
  } else if (next.kind === "image" && next.effects) {
    next.effects = compactImageEffects(next.effects);
  } else if (next.kind === "sourcePaint") {
    next.artwork = next.artwork.map((edit) => ({ ...edit, ...(edit.rect && { rect: { ...edit.rect } }),
      ...(edit.path && { path: clonePath(edit.path) }) }));
  } else if (next.kind === "sourceImage") {
    if (next.move) next.move = { ...next.move };
    if (next.size) next.size = { ...next.size };
    if (next.effects) next.effects = compactImageEffects(next.effects);
  }
  return next;
}

/** Shift an object in PDF space (used by paste / nudge-all). A text change is
 * bound to its line and an image move to its occurrence; neither is moved or pasted, so they
 * come back unchanged. */
export function offsetObject(o: EditObject, dx: number, dy: number): EditObject {
  const next = cloneObject(o);
  if (next.kind === "sourceText" || next.kind === "sourceImage" || next.kind === "sourcePaint") return next;
  next.rect = { ...next.rect, x: next.rect.x + dx, y: next.rect.y + dy };
  if (next.kind === "line") {
    next.x1 += dx;
    next.y1 += dy;
    next.x2 += dx;
    next.y2 += dy;
  } else if (next.kind === "ink") {
    next.points = next.points.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  } else if (next.kind === "markupInk") {
    next.strokes = next.strokes.map((s) => s.map((p) => ({ x: p.x + dx, y: p.y + dy })));
  } else if (next.kind === "highlight" || next.kind === "underline" || next.kind === "strikeout") {
    next.quads = next.quads.map((n, i) => n + (i % 2 === 0 ? dx : dy));
  }
  return next;
}

export function cloneDocument(doc: EditDocument): EditDocument {
  return {
    version: 1,
    objects: doc.objects.map(cloneObject),
    selectedIds: [...doc.selectedIds],
    ...(doc.groups && { groups: doc.groups.map((g) => ({ ...g, members: [...g.members] })) }),
    ...(doc.frames && { frames: doc.frames.map((f) => ({ ...f, members: [...f.members] })) }),
  };
}

/** Drop session-only fields (image preview URLs) before sending to Rust. */
export function toExportDocument(doc: EditDocument): ExportDocument {
  const objects: ExportDocument["objects"] = doc.objects.map((o) => {
    if (o.kind === "sourceText") return exportSourceText(o);
    if (o.kind === "sourceImage") return exportSourceImage(o);
    const next = cloneObject(o);
    delete next.layerSlot;
    if (next.kind === "image") delete next.previewUrl;
    if (next.kind === "redact") delete next.objectRotate;
    return next;
  });
  return { version: 1, selectedIds: [], objects: objects.concat(layerOrderRecords(doc.objects)) };
}

export function parseHexColor(color: string | undefined, fallback = { r: 0.067, g: 0.094, b: 0.153 }): {
  r: number;
  g: number;
  b: number;
} {
  if (!color) return fallback;
  const hex = toCssHex(color, "");
  if (!hex) return fallback;
  const n = parseInt(hex.slice(1), 16);
  return {
    r: ((n >> 16) & 255) / 255,
    g: ((n >> 8) & 255) / 255,
    b: (n & 255) / 255,
  };
}

/** True when a rectangle should not paint a fill (border only). */
export function isNoneFill(fill?: string): boolean {
  if (!fill) return true;
  const v = fill.trim().toLowerCase();
  return v === "none" || v === "transparent";
}

/** Normalize #rgb / #rrggbb for `<input type="color">`. Empty string if invalid. */
export function toCssHex(color: string | undefined, fallback = "#111827"): string {
  if (!color) return fallback;
  const t = color.trim();
  const m3 = /^#([0-9a-f]{3})$/i.exec(t);
  if (m3) {
    const [a, b, c] = m3[1];
    return `#${a}${a}${b}${b}${c}${c}`.toLowerCase();
  }
  const m6 = /^#([0-9a-f]{6})$/i.exec(t);
  if (m6) return `#${m6[1]}`.toLowerCase();
  return fallback;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}
