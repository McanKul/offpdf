import type { ImageEffects, TextPreview, TextVec } from "../types";
import { makeSourceTextObject, setSourceTextAction } from "./editReducer";
import { compactImageEffects } from "./serialize";
import { makeSourceImageObject, movedImageRect } from "./sourceImage";
import { canTurnBlock, turnParagraph, type SourceTurn } from "./sourceTurn";
import { scaleParagraph, scaledRect, type ScaleAction } from "./sourceScale";
import { normaliseMove } from "./sourceText";
import { formatLine, lineOffsets, type FormatChange } from "./sourceFormat";
import { paragraphSpacing } from "./paragraphSpacing";
import { checkParagraphClearance } from "./paragraphClearance";
import { continuationHeight, type ParagraphEdit } from "./sourceReflow";
import { problemCopy } from "./sourceTextCopy";
import { baselineMove, blockMove, lineText, translation, type SourceBlock } from "./sourceBlocks";
import type { PdfRect, SourceImageObject, SourceTextObject } from "./types";

export type BlockAction =
  | ScaleAction
  | { type: "turn"; rotation: SourceTurn; photos: ReadonlyMap<string, { rect: PdfRect; effects: ImageEffects }> }
  | { type: "move"; delta: TextVec }
  | { type: "arrange"; deltas: ReadonlyMap<string, TextVec> }
  | { type: "resize"; rect: PdfRect }
  | { type: "picture"; rect: PdfRect; effects: ImageEffects }
  | ParagraphEdit
  | { type: "format"; change: FormatChange }
  | { type: "restore" };

interface SourcePage {
  pageIndex: number;
  sourcePageIndex: number;
  fingerprint: string | null;
  duplicate: boolean;
  objects: SourceTextObject[];
  images: SourceImageObject[];
}

export interface SourceBatch {
  texts: SourceTextObject[];
  images: SourceImageObject[];
  transformedRuns?: Set<string>;
  clearance?: { block: import("./sourceBlocks").Paragraph; obstacles: PdfRect[] };
}

function placement(delta: TextVec, current?: TextVec) {
  const x = (current?.x ?? 0) + delta.x, y = (current?.y ?? 0) + delta.y;
  // normaliseMove treats non-finite values as no move. Never let an overflow erase an edit.
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Invalid placement.");
  return normaliseMove({ x, y });
}

/** Build the entire page candidate without mutating the document or the current preview. */
export function planBatch(
  page: SourcePage, blocks: SourceBlock[], action: BlockAction, newId: () => string,
): SourceBatch {
  if (page.duplicate || !page.fingerprint || !blocks.length || blocks.some((b) => b.locked)) {
    throw new Error("This selection cannot be changed.");
  }
  const flow = action.type === "replace" && blocks.length === 1 && blocks[0].kind === "text" && blocks[0].flow
    ? action.flow : undefined;
  if (!flow && action.type !== "move" && action.type !== "arrange" && action.type !== "restore" &&
      blocks.some((block) => block.kind === "text" && block.lines.some(({ run }) => run.moveOnly)))
    throw new Error("This text can only be moved or restored.");
  if (action.type === "replace" && (blocks.length !== 1 || blocks[0].kind !== "text" ||
      blocks[0].lines.length !== action.lines.length)) throw new Error("Check the paragraph length.");
  if (action.type === "replace" && action.width !== undefined &&
      (!Number.isFinite(action.width) || action.width <= 0)) throw new Error("Invalid paragraph width.");
  if (action.type === "turn" && (action.photos.size !== blocks.filter((b) => b.kind === "image").length ||
      blocks.some((b) => !canTurnBlock(b) || (b.kind === "image" && !action.photos.has(b.image.locator)))))
    throw new Error("This selection cannot be rotated.");
  if (action.type === "format" && blocks.some((b) => b.kind !== "text"))
    throw new Error("Select only PDF text to format it.");
  if (action.type === "resize" || action.type === "picture") {
    if (blocks.length !== 1 || blocks[0].kind !== "image") throw new Error("Select one image.");
    const { x, y, w, h } = action.rect;
    if (!(action.type === "picture" && action.effects.remove) &&
        (![x, y, w, h, x + w, y + h].every(Number.isFinite) || w < 1 - 1e-8 || h < 1 - 1e-8)) {
      throw new Error("Enter an image size of at least 1 pt.");
    }
  }
  const { pageIndex, sourcePageIndex, fingerprint: sourceFingerprint } = page;
  const texts = new Map(page.objects.map((o) => [o.runId, o]));
  const images = new Map(page.images.map((o) => [o.locator, o]));
  if (texts.size !== page.objects.length || images.size !== page.images.length ||
      [...page.objects, ...page.images].some((o) => o.pageIndex !== pageIndex ||
        o.sourcePageIndex !== sourcePageIndex || o.sourceFingerprint !== sourceFingerprint)) {
    throw new Error("The page changed. Please try again.");
  }
  // Blocks point into the immutable page snapshot. A stale drag or draft must not
  // replace a more recent edit, even if the new edit still has the same source ID.
  const selected = new Set<string>();
  const transformedRuns = action.type === "scale" || action.type === "turn" ? new Set<string>() : undefined;
  function checkMember(key: string, current: boolean) {
    if (!current || selected.has(key)) throw new Error("The selection changed. Please try again.");
    selected.add(key);
  }
  for (const block of blocks) {
    const delta = action.type === "arrange" ? action.deltas.get(block.key) :
      action.type === "move" || action.type === "replace" ? action.delta : undefined;
    if (action.type === "arrange" && !delta) continue;
    if (delta && ![delta.x, delta.y].every(Number.isFinite)) throw new Error("Invalid placement.");
    if (block.kind === "image") {
      const { locator, rect } = block.image;
      checkMember(locator, block.image.movable && images.get(locator) === block.edit);
      images.delete(locator);
      if (action.type === "restore") continue;
      const rotation = action.type === "turn" ? action.photos.get(locator) : undefined;
      const effects = rotation ? compactImageEffects(rotation.effects) :
        action.type === "picture" ? compactImageEffects(action.effects) : block.edit?.effects;
      let move: TextVec | undefined, size: SourceImageObject["size"];
      if (action.type === "scale" && effects?.remove) throw new Error("Restore the image before resizing it.");
      if (!effects?.remove && (action.type === "resize" || action.type === "picture" || action.type === "scale" || action.type === "turn")) {
        const { x, y, w, h } = action.type === "scale" ? scaledRect(block.rect, action)
          : action.type === "turn" ? rotation!.rect : action.rect;
        if (w < 1 - 1e-8 || h < 1 - 1e-8) throw new Error("Keep each image at least 1 pt wide and high.");
        // An unchanged coordinate may be a rounded preview of an exact request.
        // Changing just the picture must not introduce a tiny move or resize.
        move = placement({
          x: x === block.rect.x ? block.edit?.move?.x ?? 0 : x - rect.x,
          y: y === block.rect.y ? block.edit?.move?.y ?? 0 : y - rect.y,
        });
        const width = w === block.rect.w ? block.edit?.size?.w ?? rect.w : w;
        const height = h === block.rect.h ? block.edit?.size?.h ?? rect.h : h;
        if (Math.abs(width - rect.w) > 0.0001 || Math.abs(height - rect.h) > 0.0001) size = { w: width, h: height };
      } else if (delta) {
        move = placement(delta, block.edit?.move);
        size = block.edit?.size;
      }
      // Match the normalized IPC request, not accumulated renderer rounding.
      if (move || size || effects) images.set(locator, makeSourceImageObject(
        block.edit?.id ?? newId(), pageIndex, movedImageRect({ ...rect, ...size }, move),
        { locator, sourceFingerprint, sourcePageIndex, move, size, effects },
      ));
      continue;
    }
    const transformed = action.type === "scale" ? scaleParagraph(block, action) :
      action.type === "turn" ? turnParagraph(block, action.rotation) : null;
    const previousMove = blockMove(block);
    const spacing = action.type === "replace" && !flow && !block.lines.some((line) => line.edit?.style.turn)
      ? paragraphSpacing(block, action) : null;
    const offsets = action.type === "format" ? lineOffsets(block, action.change) : flow?.offsets ?? spacing?.offsets;
    const manual = action.type === "format" && (action.change.reset ||
      action.change.leading !== undefined || action.change.sizePt !== undefined);
    block.lines.forEach((line, i) => {
      const { run, edit } = line;
      checkMember(run.id, (run.editable || !!run.moveOnly) && texts.get(run.id) === edit);
      texts.delete(run.id);
      if (action.type === "restore") return;
      if (run.moveOnly) {
        // Preserve the original spelling byte-for-byte, even outside NFC. The
        // normal typing path would normalize it and risk changing marked text.
        if ((!flow && !delta) || (action.type === "replace" && (action.lines[i] !== run.text || action.spans?.[i]?.length)) ||
            (edit && (edit.text !== run.text || edit.originalText !== run.text || Object.keys(edit.style).length)))
          throw new Error("This text can only be moved or restored.");
        const offset = flow ? flow.offsets[i] : edit?.lineOffset;
        const base = baselineMove(translation(line), offset);
        const move = delta ? placement(delta, base) : base;
        if (move) {
          const object = makeSourceTextObject(edit?.id ?? newId(), pageIndex, movedImageRect(run.rect, move),
            { runId: run.id, sourceFingerprint, sourcePageIndex, move, originalText: run.text, text: run.text, style: {} });
          if (offset) object.lineOffset = offset;
          texts.set(run.id, object);
        }
        return;
      }
      const text = action.type === "replace" ? action.lines[i] : lineText(line);
      const offset = transformed ? transformed[i].offset : offsets ? offsets[i] : edit?.lineOffset;
      if (transformed && text) transformedRuns!.add(run.id);
      const oldMove = baselineMove(lineText(line) ? translation(line) : previousMove, offset);
      // Removed rows have no placement in the PDF. Only inherit the paragraph
      // displacement when text is actually put back into one of those rows.
      const move = transformed ? transformed[i].move : !text ? undefined : delta ? placement(delta, oldMove) : oldMove;
      const style = transformed ? transformed[i].style : action.type === "format" && text ? formatLine(line, action.change) : { ...edit?.style };
      if (action.type === "replace" && (action.spans || text !== lineText(line))) {
        if (action.spans?.[i]?.length) style.spans = action.spans[i];
        else delete style.spans;
      }
      if (text.includes("\n")) style.lineHeightPt = flow?.leading ?? spacing?.leading ?? style.lineHeightPt ?? continuationHeight(block);
      const change = setSourceTextAction({
        pageIndex, sourceFingerprint, sourcePageIndex, run, move, text, style,
        rect: transformed ? transformed[i].rect : movedImageRect(run.rect, move),
      }, edit?.id ?? newId());
      if (change.type === "UPSERT_SOURCE_TEXT") {
        if (offset) change.object.lineOffset = offset;
        const drop = spacing ? spacing.drops[i] : !manual && edit?.autoDropPt;
        const added = spacing ? spacing.extra : !manual && edit?.autoLeadingPt;
        const factor = action.type === "scale" ? action.scale : 1;
        if (drop && offset) change.object.autoDropPt = drop * factor;
        if (added && text.includes("\n")) change.object.autoLeadingPt = added * factor;
        texts.set(run.id, change.object);
      }
    });
  }
  const block = blocks[0];
  const clearance = action.type === "replace" && action.obstacles && block.kind === "text"
    ? { block, obstacles: action.obstacles } : undefined;
  return { texts: [...texts.values()], images: [...images.values()], ...(transformedRuns && { transformedRuns }),
    ...(clearance && { clearance }) };
}

/** A partial set of verdicts must never result in a partial paragraph or layer move. */
export function verifyBatch(batch: SourceBatch, preview: TextPreview): SourceBatch {
  const byId = new Map(preview.verdicts.map((v) => [v.runId, v]));
  const refused = preview.verdicts.find((v) => !v.ok);
  if (refused) throw new Error(refused.code ? problemCopy(refused.code, refused.chars, {
    reason: refused.reason, face: refused.face, field: refused.field,
  }) : "This change was refused. Nothing was applied.");
  if (preview.pageProblem) throw new Error(problemCopy(preview.pageProblem.code));
  if (!preview.pagePdf?.trim() || byId.size !== batch.texts.length + batch.images.length ||
      preview.verdicts.length !== byId.size) {
    throw new Error("Could not verify the whole page. Nothing was applied.");
  }
  function verified<T extends SourceImageObject | SourceTextObject>(o: T): T {
    const key = o.kind === "sourceText" ? o.runId : o.locator;
    const v = byId.get(key);
    byId.delete(key); // One successful verdict may only verify one requested object.
    if (o.kind === "sourceImage" && o.effects?.remove) {
      if (!v?.ok || v.newRect !== null) throw new Error("Could not verify the image removal. Nothing was applied.");
      return o;
    }
    if (!v?.ok || (!v.newRect && !(o.kind === "sourceText" && !o.text))) {
      throw new Error("The preview is missing a selected object. Nothing was applied.");
    }
    if (!v.newRect) return o;
    const { x, y, w, h } = v.newRect;
    if (![x, y, w, h, x + w, y + h].every(Number.isFinite) || w < 0 || h < 0) {
      throw new Error("The preview contains invalid bounds. Nothing was applied.");
    }
    if (o.kind === "sourceImage") {
      const size = o.size ?? o.rect;
      if (!w || !h || Math.abs(w - size.w) > 0.01 || Math.abs(h - size.h) > 0.01 ||
          Math.abs(x - o.rect.x) > 0.01 || Math.abs(y - o.rect.y) > 0.01) {
        throw new Error("The image preview did not match the requested size or position. Nothing was applied.");
      }
    } else if (batch.transformedRuns?.has(o.runId)) {
      // A PDF's fixed word spacing or embedded metrics may not scale exactly.
      // Never silently accept a changed line length in a proportional group.
      if (Math.max(Math.abs(x - o.rect.x), Math.abs(y - o.rect.y),
        Math.abs(w - o.rect.w), Math.abs(h - o.rect.h)) > 0.05)
        throw new Error(o.style.turn ? "Rotated text did not match its preview. Nothing was applied." :
          "This text cannot be scaled proportionally. Nothing was applied.");
    } else if (o.move && o.text === o.originalText && !Object.keys(o.style).length &&
        (Math.abs(x - o.rect.x) > 0.02 || Math.abs(y - o.rect.y) > 0.02)) {
      // A pure move translates the same ink. Text or style edits can change its
      // bearings and extent, so those boxes must instead come from Rust's layout.
      throw new Error("The text preview did not match the requested position. Nothing was applied.");
    }
    return { ...o, rect: v.newRect };
  }
  const texts = batch.texts.map(verified);
  if (batch.clearance) {
    const { block, obstacles } = batch.clearance;
    const byId = new Map(texts.map((o) => [o.runId, o]));
    const after = block.lines.map(({ run }) => ({ run, edit: byId.get(run.id) })).filter(lineText);
    const rects = after.map(({ run, edit }) => edit?.rect ?? run.rect);
    checkParagraphClearance(block.lines.filter(lineText).map(({ edit, run }) => edit?.rect ?? run.rect), rects, obstacles);
    if (block.flow) {
      for (let i = 1; i < after.length; ++i) {
        const a = after[i - 1], b = after[i];
        const y = a.run.origin.y + (a.edit?.move?.y ?? 0) -
          (lineText(a).split("\n").length - 1) * (a.edit?.style.lineHeightPt ?? 0);
        if (Math.abs(y - b.run.origin.y - (b.edit?.move?.y ?? 0)) > 0.1) continue;
        const stops = preview.verdicts.find((v) => v.runId === a.run.id)?.caretOffsets ?? a.run.caretOffsets;
        const end = stops[stops.length - 1];
        if (end != null && a.run.origin.x + (a.edit?.move?.x ?? 0) + end > b.run.origin.x + (b.edit?.move?.x ?? 0) + 0.5)
          throw new Error("These PDF letters would overlap. Adjust the text or width.");
      }
    }
  }
  return { texts, images: batch.images.map(verified) };
}
