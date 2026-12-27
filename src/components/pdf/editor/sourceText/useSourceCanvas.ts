import { useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { previewSignature, toImageEditIn, toTextEditIn } from "@/lib/editor";
import { blockText, canEditParagraph, lineText, sourceBlocks, type Paragraph, type Picture, type SourceBlock } from "@/lib/editor/sourceBlocks";
import { canToggleLayer, objectKey, partitionLayers, type ViewFlag } from "@/lib/editor/layerView";
import { bindArtwork, artworkAction } from "@/lib/editor/artworkSource";
import { artworkMembership, artworkSelection, paintKey, quarterTurnRect, transformShapes, turnSelection } from "@/lib/editor/artworkGroups";
import { artworkCopy, copyPdfLayers } from "@/lib/editor/artworkClipboard";
import { canTurnBlock, isTurnedParagraph } from "@/lib/editor/sourceTurn";
import { scaleContext, type ScaleAction } from "@/lib/editor/sourceScale";
import type { NativePaintEdit } from "@/lib/editor/nativePaint";
import { paintRecord, useNativePaint } from "./useNativePaint";
import { useLayerView } from "./useLayerView";
import { useHiddenPreview } from "./useHiddenPreview";
import { draftMarks, rebaseMarks } from "@/lib/editor/inlineStyle";
import { layoutParagraph, type ParagraphEdit } from "@/lib/editor/sourceReflow";
import { flowParagraph } from "@/lib/editor/paragraphFlow";
import { paragraphObstacles } from "@/lib/editor/paragraphClearance";
import { planBatch, verifyBatch, type BlockAction } from "@/lib/editor/sourceBatch";
import { addedItem, addedKey, arrangeUnits, constrainMove, indexUnits, isSource, memberKeys, type Arrange, type CanvasItem } from "@/lib/editor/canvasLayout";
import { displayDeltaToPdf } from "@/lib/editor/alignSelection";
import type { PageGeometry, PdfRect, Point } from "@/lib/editor";
import { compactImageEffects } from "@/lib/editor/serialize";
import { toAppError, type ParagraphCandidate } from "@/lib/types";
import { pickImageFile, previewImage } from "@/lib/tauriCommands";
import { beginCrop, cropPreset, setCropMargin, setCropRegion, type CropDraft, type CropSide } from "./pictureCrop";
import { cropPicture, replacePicture, transformPicture, type EditablePicture, type PictureChange, type PictureTool, type Region } from "./pictureGeometry";
import type { EditSession } from "../useEditSession";
import type { SourceTextGuard, SourceTextPage } from "./SourceTextMode";
import { useSelectionFormat, useGesturePreview } from "./useSelectionFormat";

import { useDeviceFonts } from "./useDeviceFonts";
import { useParagraphPreview, type ParagraphDraft as Draft } from "./useParagraphPreview";

// An outline requires an exact match. A movement restriction still applies if
// the selection also contains other text, a picture or a manually added object.
function inspectOnlyGuard(paragraphs: ParagraphCandidate[] | undefined, split: boolean) {
  const protectedLines: string[][] = [];
  const units = new Map<string, string[]>();
  for (const { capability, lines, unit } of paragraphs ?? []) {
    if (capability !== "inspect" || !lines.length || new Set(lines).size !== lines.length) continue;
    // In Lines mode a single fragment keeps its own permissions, but selecting
    // the whole uncertain visual unit again must not make it movable.
    if (split && unit) {
      const members = units.get(unit);
      if (members) members.push(...lines);
      else units.set(unit, [...lines]);
      if (lines.length === 1) continue;
    }
    protectedLines.push(lines);
  }
  for (const lines of units.values()) if (lines.length > 1) protectedLines.push(lines);
  return (targets: CanvasItem[]) => {
    if (!protectedLines.length || !targets.length) return false;
    const selected = new Set(targets.flatMap((item) => item.kind === "text" ? memberKeys(item) : []));
    return protectedLines.some((lines) => lines.length <= selected.size && lines.every((id) => selected.has(id)));
  };
}

export function useSourceCanvas(
  page: SourceTextPage, session: EditSession, active: boolean, original: boolean,
  guardRef: MutableRefObject<SourceTextGuard | null>, newId: () => string, ordering = false,
) {
  const [split, setSplit] = useState(false);
  const [lockRatio, setLockRatio] = useState(true);
  const [sourceKeys, setKeys] = useState<string[]>([]);
  const [snap, setSnap] = useState(true);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [crop, setCrop] = useState<CropDraft | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const transform = useRef<{ apply: () => Promise<boolean>; cancel: () => void } | null>(null);
  const [placing, setPlacing] = useState(false);
  const boxes = useRef(new Map<string, SVGGElement>());
  const model = page.pageText.page;
  const groups = useMemo(() => session.document.groups?.filter((g) => g.pageIndex === page.pageIndex) ?? [],
    [session.document.groups, page.pageIndex]);
  const membership = useMemo(() => new Map(groups.flatMap((g) => g.members.map((m) => [m, g.id] as const))), [groups]);
  const view = useLayerView(page, active, groups);
  const artworkGroups = useMemo(() => artworkMembership(groups, model?.artwork), [groups, model?.artwork]);
  // The separate line editor and object list also use these guards when the
  // Select canvas is inactive. Keep user locks separate from group membership.
  const layerGuards = useMemo(() => {
    const protectedKey = (key: string) => view.protectedKey(key) || artworkGroups.source.has(key);
    return { protectedKey, protectedObject: (object: Parameters<typeof objectKey>[0]) => protectedKey(objectKey(object)) };
  }, [view.protectedKey, artworkGroups]);
  const partitions = useMemo(() => partitionLayers(artworkGroups.source.size
    ? new Map([...membership, ...artworkGroups.source]) : membership, view.flags), [membership, view.flags, artworkGroups]);
  const rawBlocks = useMemo(() => active && model && page.fingerprint ? sourceBlocks(
    model, page.objects, page.images, split, page.duplicate, partitions,
    session.document.frames?.filter((f) => f.pageIndex === page.pageIndex),
  ) : [], [active, model, page.fingerprint, page.objects, page.images, page.duplicate, split, partitions,
    session.document.frames, page.pageIndex]);
  // PDF layers cannot represent vector members. Direct users back to Artwork
  // instead of silently moving half a group or hiding one of its members.
  const blocks = useMemo(() => artworkGroups.source.size ? rawBlocks.map((block) =>
    artworkGroups.source.has(block.key) && !block.locked
      ? { ...block, locked: "Move or ungroup this selection in Artwork." } : block) : rawBlocks,
  [rawBlocks, artworkGroups]);
  // Deleted occurrences have no hit target or layout footprint. Keep only a
  // restore action, tied to the same immutable source edit as the batch planner.
  const removed = useMemo<Picture[]>(() => {
    if (!active || original || !model || !page.fingerprint || page.duplicate || model.pageReason) return [];
    const deleted = new Map(page.images.filter((i) => i.effects?.remove).map((i) => [i.locator, i]));
    if (!deleted.size) return [];
    return model.images.flatMap((image, i) => {
      const edit = deleted.get(image.locator);
      if (!edit || !image.movable || membership.has(image.locator)) return [];
      return [{ key: image.locator, kind: "image" as const, image, edit, rect: image.rect,
        label: "Image " + (i + 1), changed: true, locked: null }];
    });
  }, [active, original, model, page.fingerprint, page.duplicate, page.images, membership]);
  const items = useMemo<CanvasItem[]>(() => [...blocks, ...session.objects.filter((o) => active &&
    o.pageIndex === page.pageIndex && o.kind !== "sourceText" && o.kind !== "sourceImage" && o.kind !== "sourcePaint").map(addedItem)],
    [blocks, session.objects, active, page.pageIndex]);
  const index = useMemo(() => indexUnits(items, groups, membership), [items, groups, membership]);
  // History may regroup a hidden object with a redaction or an unsupported
  // source occurrence. Drop that projection before the next paint.
  useLayoutEffect(() => {
    if (view.flags.hidden.size && index.units.some((u) =>
      u.items.some((i) => view.flags.hidden.has(i.key)) && !canToggleLayer(u, "hidden"))) view.showAll();
  }, [view.flags.hidden, view.showAll, index]);
  const units = useMemo(() => index.resolve([...sourceKeys, ...session.selectedIds.map(addedKey)])
    .filter((unit) => !unit.items.some((i) => view.protectedKey(i.key))),
    [index, sourceKeys, session.selectedIds, view.protectedKey]);
  const hiddenBlocks = useMemo(() => original ? [] : blocks.filter((b) => view.flags.hidden.has(b.key)),
    [blocks, original, view.flags.hidden]);
  const interactive = useMemo(() => blocks.filter((b) => !view.protectedKey(b.key)), [blocks, view.protectedKey]);
  useLayoutEffect(() => {
    // Undo/redo also restores old selections. Never hand the reducer a
    // stale selection for keyboard delete, nudge or alignment.
    const ids = new Set(session.selectedIds);
    if (ids.size && session.objects.some((o) => o.pageIndex === page.pageIndex && ids.has(o.id) && view.protectedObject(o))) {
      session.clearSelection();
      setKeys([]);
    }
  }, [session.selectedIds, session.objects, page.pageIndex, view.protectedObject, session.clearSelection]);
  const chosen = useMemo(() => units.flatMap((u) => u.items), [units]);
  const selected = useMemo(() => chosen.filter(isSource), [chosen]);
  // Match source IDs even in reverse selection order. Never reuse original bounds after a move or reflow.
  const paragraphs = original || page.duplicate ? undefined : model?.paragraphs;
  const candidate = useMemo(() => {
    if (!paragraphs?.length || !chosen.length ||
        chosen.some((b) => b.kind !== "text" || b.changed || index.byKey.get(b.key)?.group)) return;
    const ids = new Set(chosen.flatMap(memberKeys));
    const matches = paragraphs.filter((p) => p.lines.length === ids.size &&
      p.lines.every((id) => ids.has(id)) && new Set(p.lines).size === ids.size);
    if (matches.length !== 1) return;
    // In Lines mode the run keeps its own capability, even inside an uncertain visual unit.
    if (split && matches[0].unit && ids.size === 1) return;
    return matches[0];
  }, [chosen, paragraphs, index, split]);
  const containsInspectOnly = useMemo(() => inspectOnlyGuard(paragraphs, split), [paragraphs, split]);
  const inspectHint = useMemo(() => {
    if (!containsInspectOnly(chosen)) return;
    return split ? "Select one line at a time to check what you can change." : "Choose Lines to check individual lines.";
  }, [containsInspectOnly, chosen, split]);
  const keys = useMemo(() => chosen.map((item) => item.key), [chosen]);
  const keySet = useMemo(() => new Set(keys), [keys]);
  const blocked = units.some((u) => u.incomplete) ? "Wait for all group members to load." :
    chosen.find((item) => item.locked)?.locked ?? inspectHint;
  const single = active && !original && !blocked && !units[0]?.group && chosen.length === 1 ? chosen[0] : null;
  const placed = single?.kind === "added" && single.object.kind === "image" ? single.object : null;
  const inserted = useMemo<EditablePicture | null>(() => placed && ({
    kind: "placed", key: addedKey(placed.id), rect: placed.rect, edit: placed,
  }), [placed]);
  const picture = single?.kind === "image" ? single : inserted;
  const paragraph = single?.kind === "text" && canEditParagraph(single) && !isTurnedParagraph(single) && single.lines.some(lineText) ? single : null;
  const gesturePreview = useGesturePreview(page, paragraph);
  const device = useDeviceFonts(page, draft);
  const paragraphPreview = useParagraphPreview({ ...page, fonts: device.fonts }, active && !original ? draft : null,
    device.loading, device.problem);
  const tilted = picture?.kind === "image" && !!picture.image.tilted;
  const cropFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    // The normal image layer is unmounted while the crop handles are active.
    if (!crop && cropFocus.current && cropFocus.current === picture?.key) {
      boxes.current.get(cropFocus.current)?.focus({ preventScroll: true });
    }
    cropFocus.current = crop?.picture.key ?? null;
  }, [crop?.picture, picture]);
  const epoch = useRef(0);
  const before = session.objects;
  const latest = useRef(before);
  useLayoutEffect(() => { latest.current = before; }, [before]);
  useLayoutEffect(() => {
    setKeys([]);
    setDraft(null);
    setCrop(null);
    setError("");
    setPending(false);
    busy.current = false;
    return () => { epoch.current++; };
  }, [active, page.path, page.sourcePageIndex, page.pageIndex, page.fingerprint, page.duplicate, original]);
  const format = useSelectionFormat(page, selected,
    active && !original && !blocked && chosen.length === selected.length);
  const live = paragraphPreview.display ?? gesturePreview.display ?? format.display;
  const projection = useHiddenPreview(page, hiddenBlocks, live);
  useLayoutEffect(() => {
    if (projection.error) {
      view.showAll();
      setError(projection.error);
    }
  }, [projection.error, view.showAll]);
  const inProgress = ordering || pending || !!draft || placing || !!crop || !!format.change;
  const paint = useNativePaint(page, session, active && !original, inProgress,
    !!view.flags.hidden.size || [...view.flags.locked].some((key) => !key.startsWith("added:")),
    () => { setKeys([]); session.clearSelection(); setError(""); }, newId, error, setError, artworkGroups.byId);
  const frozen = inProgress || paint.pending;
  const linked = useMemo(() => {
    if (!paint.active) return null;
    const byKey = blocks === rawBlocks ? index.byKey : indexUnits(rawBlocks, groups, membership).byKey;
    return bindArtwork(paint.items, byKey);
  }, [paint.active, paint.items, index.byKey, groups, membership, blocks, rawBlocks]);
  // A Layers selection identifies a paint operation. Only expose replacement
  // when it binds to a single editable image, without changing selection mode.
  const binding = paint.selected && paint.selection?.length === 1 && !paint.blocker &&
    !artworkGroups.byId.has(paint.selected) ? linked?.bindings.get(paint.selected) : null;
  const layerPicture = binding?.item.canOpen && binding.targets[0]?.kind === "image" ? binding.targets[0] : null;
  const replaceTarget = paint.active ? layerPicture : picture;
  const canReplacePicture = !frozen && !!replaceTarget && !(replaceTarget.kind === "image" && replaceTarget.image.tilted);
  const latestPicture = useRef(replaceTarget);
  useLayoutEffect(() => { latestPicture.current = replaceTarget; }, [replaceTarget]);
  const pick = (next: string[]) => {
    if (busy.current || frozen || original) return;
    const resolved = index.resolve(next).filter((u) => !u.items.some((i) => view.protectedKey(i.key))).flatMap((u) => u.items);
    session.select(resolved.flatMap((item) => item.kind === "added" ? [item.object.id] : []));
    setKeys(resolved.filter(isSource).map((item) => item.key));
    setError("");
  };
  const toggle = (key: string, additive: boolean) => {
    if (!additive) return pick([key]);
    const unit = index.byKey.get(key);
    pick(keySet.has(key) ? keys.filter((k) => index.byKey.get(k) !== unit) : [...keys, key]);
  };
  const toggleLayer = (key: string, flag: ViewFlag) => {
    const unit = index.byKey.get(key);
    if (!unit || !active || original || frozen || busy.current || transform.current ||
        (!view.flags[flag].has(key) && !canToggleLayer(unit, flag))) return;
    pick([]);
    view.toggle(unit, flag);
  };
  const canGroup = !blocked && units.length > 1;
  const canUngroup = units.some((u) => u.group);
  const group = (ungroup: boolean) => {
    if (original || frozen || !(ungroup ? canUngroup : canGroup)) return;
    session.groupSelection(page.pageIndex, chosen.flatMap(memberKeys), ungroup);
    setError("");
  };
  const clear = () => {
    if (!busy.current && !frozen) {
      setKeys([]);
      setError("");
    }
  };

  const apply = async (targets: SourceBlock[], request: BlockAction | (() => Promise<(PictureChange & { previewUrl: string }) | null>),
    offsets?: ReadonlyMap<string, Point>, nextArtwork?: NativePaintEdit[]) => {
    if (busy.current || !active || original || targets.some((i) => view.protectedKey(i.key))) return false;
    if (format.change && (typeof request === "function" || request.type !== "format")) return false;
    const gen = epoch.current;
    const isPicture = typeof request === "function" || request.type === "picture";
    const target = typeof request === "function" ? replaceTarget : picture;
    if (isPicture && (!target || draft || transform.current ||
      (target.kind === "placed" ? targets.length !== 0 : targets.length !== 1 || targets[0] !== target))) return false;
    if (crop && !isPicture) return false;
    const current = () => {
      if (epoch.current !== gen) return false;
      if (latest.current !== before) throw new Error("The page changed. Please try again.");
      if (isPicture && latestPicture.current !== target) throw new Error("The selected image changed. Please try again.");
      return true;
    };
    busy.current = true;
    setPending(true);
    setError("");
    try {
      const action = typeof request === "function" ? await request() : request;
      if (!action || !current()) return false;
      if (target?.kind === "placed" && action.type === "picture") {
        // Inserted images are already independent objects: don't create a source
        // edit for them. Swap the preview, binding and transform in one undo step.
        const { replacement, remove, ...effects } = action.effects;
        if (remove) session.remove([target.edit.id]);
        else {
          const asset = replacement && "previewUrl" in action
            ? { path: replacement.path, sha256: replacement.sha256, previewUrl: action.previewUrl } : {};
          session.updateObject(target.edit.id, { ...asset, effects: compactImageEffects(effects), rect: action.rect });
        }
        setCrop(null);
        return true;
      }
      if (!targets.length && !nextArtwork) {
        session.applySourcePage(page.pageIndex, before, undefined, offsets);
        return true;
      }
      const ink = nextArtwork ?? page.paint?.artwork;
      let batch = targets.length ? planBatch(page, targets, action, newId)
        : { texts: page.objects, images: page.images };
      const members = targets.flatMap((b) => b.kind === "text" ? b.lines.map((l) => l.run.id) : []);
      const frame = action.type === "scale" ? scaleInfo?.frames?.map(({ members, width }) =>
        ({ members, width: width * action.scale })) : members.length && (action.type === "replace" || action.type === "restore")
        ? { members, width: action.type === "replace" ? action.width : undefined } : undefined;
      const sig = previewSignature(batch.texts, batch.images, ink);
      if (sig !== previewSignature(page.objects, page.images, page.paint?.artwork)) {
        if (batch.texts.length || batch.images.length || ink?.length) {
          const result = action.type === "format" && format.job?.signature === sig
            ? await format.job.request()
            : await ((action.type === "replace" ? paragraphPreview.request(sig) : undefined) ?? gesturePreview.request(sig) ??
              page.preview.request(batch.texts.map(toTextEditIn), batch.images.map(toImageEditIn),
                ...(nextArtwork ? [nextArtwork] as const : [])));
          if (!current()) return false;
          batch = verifyBatch(batch, result);
          page.preview.seed(sig, result);
        }
        const changes = [...batch.texts, ...batch.images];
        if (nextArtwork) session.applySourcePage(page.pageIndex, before, changes, offsets, frame,
          paintRecord(page, nextArtwork, newId));
        else session.applySourcePage(page.pageIndex, before, changes, offsets, frame);
      } else if (offsets?.size || frame) session.applySourcePage(page.pageIndex, before, undefined, offsets, frame);
      setDraft(null);
      if (action.type === "format") format.cancel();
      if (isPicture) setCrop(null);
      return true;
    } catch (e) {
      if (epoch.current === gen) {
        if (draft) paragraphPreview.retry?.();
        const err = toAppError(e);
        if (err.code === "STALE" || err.code === "PDF_NEEDS_REPAIR") page.reportFault(err);
        setError(e instanceof Error ? e.message : err.message);
      }
      return false;
    } finally {
      if (epoch.current === gen) {
        busy.current = false;
        setPending(false);
      }
    }
  };

  const place = (targets: CanvasItem[], deltas: ReadonlyMap<string, Point>) => {
    if (!deltas.size || containsInspectOnly(targets) ||
        targets.some((i) => i.locked || view.protectedKey(i.key) || index.byKey.get(i.key)?.incomplete)) {
      return Promise.resolve(false);
    }
    const offsets = new Map<string, Point>();
    for (const item of targets) {
      const delta = deltas.get(item.key);
      if (item.kind === "added" && delta) offsets.set(item.object.id, delta);
    }
    return apply(targets.filter(isSource).filter((i) => deltas.has(i.key)), { type: "arrange", deltas }, offsets);
  };
  const move = (targets: CanvasItem[], delta: Point) =>
    Math.hypot(delta.x, delta.y) < 1e-6 ? Promise.resolve(true) :
      place(targets, new Map(targets.map((i) => [i.key, delta])));
  const nudge = (targets: CanvasItem[], key: string, points: number, geometry: PageGeometry) => {
    const step = points / (geometry.userUnit ?? 1);
    return move(targets, constrainMove(targets, displayDeltaToPdf(key === "ArrowRight" ? step : key === "ArrowLeft" ? -step : 0,
      key === "ArrowUp" ? step : key === "ArrowDown" ? -step : 0, geometry.rotate), geometry));
  };
  const arrange = (command: Arrange, geometry: PageGeometry) => {
    try {
      setError("");
      return place(chosen, arrangeUnits(units, geometry, command));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not arrange the selection.");
      return Promise.resolve(false);
    }
  };

  const finish = async () => {
    if (ordering || busy.current || paint.pending) return false;
    if (transform.current) return transform.current.apply();
    if (format.change) return !format.error && apply(selected, { type: "format", change: format.change });
    if (crop) {
      if (!crop.valid) return false;
      if (crop.picture !== picture) {
        setError("The selected image changed. Cancel this crop and try again.");
        return false;
      }
      const { x, y, w, h } = crop.region;
      if (x === 0 && y === 0 && w === 1 && h === 1) {
        setCrop(null);
        return true;
      }
      return apply(picture.kind === "placed" ? [] : [picture], cropPicture(picture, crop.geometry, crop.region));
    }
    if (!draft) return true;
    if (draft.composing || device.loading) return false;
    if (!paragraphPreview.action) {
      setError(paragraphPreview.problem ?? "Check the paragraph.");
      return false;
    }
    return apply([draft.block], paragraphPreview.action);
  };

  useLayoutEffect(() => {
    if (!active) return;
    const guard = { revealForSave: view.flags.hidden.size ? view.showAll : undefined, isEditing: () => ordering || paint.pending || !!draft || !!crop || !!format.change || busy.current || !!transform.current, tryClose: finish };
    guardRef.current = guard;
    return () => {
      if (guardRef.current === guard) guardRef.current = null;
    };
  });

  const edit = (block: SourceBlock, selection = [block.key], hit?: Point, focusRun?: string) => {
    if (frozen || original || block.kind !== "text" || view.protectedKey(block.key)) return;
    const { moveUnit } = block;
    const unit = moveUnit ? index.byKey.get(block.key) : undefined;
    const parts = unit?.items.filter((b): b is Paragraph => b.kind === "text" && b.moveUnit === moveUnit) ?? [];
    const joined = parts.some((b) => view.protectedKey(b.key)) ? null : flowParagraph(parts);
    if (!joined && !canEditParagraph(block)) return;
    if (joined) {
      joined.wrapWidth = session.document.frames?.find((f) => f.pageIndex === page.pageIndex &&
        f.members.length === joined.lines.length && f.members.every((id, i) => joined.lines[i].run.id === id))?.width;
      block = joined;
    }
    pick(selection);
    // Enter and double-click can reach the editor before the selection has rendered.
    if (block.lines.length > 1 && containsInspectOnly([block])) return;
    const extent = Math.abs(block.lines[0].run.dir.x) > 0.5 ? block.rect.w : block.rect.h;
    const autoWidth = !block.flow && !block.wrapWidth && !block.moveUnit && !isTurnedParagraph(block) &&
      block.lines.length > 1 && block.lines.some((l) => /\S \S/.test(lineText(l))) &&
      !block.lines.some((l) => l.edit?.style.spans?.length) ? Math.ceil(extent) : undefined;
    const width = isTurnedParagraph(block) ? undefined : block.wrapWidth ?? block.flow?.width ?? autoWidth;
    const obstacles = paragraphObstacles(block, blocks, model, view.flags.hidden, page.paint?.artwork);
    setDraft({ block, value: blockText(block), spans: draftMarks(block), wrap: !!width, width: width ?? Math.ceil(extent),
      hit, focusRun, obstacles, autoWidth });
  };

  const ids = paint.selection ?? [];
  const multiple = ids.length > 1;
  const plan = useMemo(() => linked && ids.length ? artworkSelection(ids, linked.frames, linked.bindings) : null,
    [ids, linked, multiple]);
  const scaleInfo = useMemo(() => plan && !plan.hint
    ? scaleContext(plan.targets, session.document.frames, page.pageIndex) : null,
  [plan, session.document.frames, page.pageIndex]);
  const editable = !!linked && !paint.blocker && !frozen && !!page.fingerprint && !busy.current;
  const canMoveSelection = editable && multiple && !!plan && !plan.hint;
  const canGroupArtwork = canMoveSelection && new Set(ids.map((id) => artworkGroups.byId.get(id) ?? id)).size > 1;
  const canUngroupArtwork = editable && ids.some((id) => artworkGroups.byId.has(id));
  const rotatable = plan && !plan.hint && plan.targets.every(canTurnBlock);
  function rotateSelection(clockwise: boolean, geometry: PageGeometry) {
    if (!rotatable || !editable || !plan || !linked || !model?.artwork || busy.current) return;
    const picked = new Set(ids);
    const rotation = turnSelection(linked.frames.filter((item) => picked.has(item.locator)), geometry.box, clockwise);
    if (!rotation) return setError("The rotated selection would not fit. Reduce its size first.");
    const edits = plan.shapes.size
      ? transformShapes(model.artwork, page.paint?.artwork ?? [], plan.shapes, rotation) : undefined;
    if (edits === null) return setError("The selection changed. Please try again.");
    const photos = new Map<string, PictureChange>();
    for (const block of plan.targets) {
      if (block.kind !== "image") continue;
      const rect = quarterTurnRect(block.rect, rotation);
      rect.x += rotation.dx;
      rect.y += rotation.dy;
      const picture = transformPicture(block, geometry, clockwise ? "right" : "left");
      photos.set(block.image.locator, { ...picture, rect });
    }
    gesturePreview.cancel();
    void apply(plan.targets, { type: "turn", photos, rotation }, undefined, edits);
  }
  const canScaleSelection = canMoveSelection && !!scaleInfo && !scaleInfo.hint;
  function transformSelection(action: ScaleAction | { type: "move"; delta: Point }, preview: boolean) {
    if (!canMoveSelection || !plan || busy.current || !model?.artwork) return gesturePreview.cancel();
    if (action.type === "scale") {
      if (!canScaleSelection || ![action.scale, action.pivot.x, action.pivot.y].every(Number.isFinite) ||
        action.scale <= 0 || Math.abs(action.scale - 1) < 1e-6) return gesturePreview.cancel();
    } else {
      const { x, y } = action.delta;
      if (![x, y].every(Number.isFinite) || (Math.abs(x) < 1e-6 && Math.abs(y) < 1e-6)) return gesturePreview.cancel();
    }
    try {
      const edits = plan.shapes.size ? transformShapes(model.artwork, page.paint?.artwork ?? [], plan.shapes,
        action.type === "scale" ? action : action.delta) : undefined;
      if (edits === null) throw new Error("The selection changed. Please try again.");
      if (preview) gesturePreview.preview(action, plan.targets, edits);
      else void apply(plan.targets, action, undefined, edits).finally(gesturePreview.cancel);
    } catch (e) {
      gesturePreview.cancel();
      if (!preview) setError(e instanceof Error ? e.message : "The selection changed. Please try again.");
    }
  }

  // Source edits use the same verified batch and undo step as PDF layers.
  // A text draft temporarily takes over the panel, then restores this stack.
  const copyPlan = useMemo(() => {
    if (!active || original || frozen || !page.fingerprint || page.duplicate ||
        session.objects.some((o) => o.pageIndex === page.pageIndex && o.kind === "redact")) return null;
    if (paint.active) return editable && plan && !plan.hint && linked ? artworkCopy(linked.frames, ids, plan.targets) : null;
    if (blocked || !selected.length || chosen.some((item) => view.protectedKey(item.key))) return null;
    return copyPdfLayers(chosen, paint.items, session.objects);
  }, [active, original, frozen, page.fingerprint, page.duplicate, page.pageIndex, session.objects,
    paint.active, editable, plan, linked, ids, blocked, selected.length, chosen, view.protectedKey, paint.items]);
  function chooseReplacement(geometry: PageGeometry) {
    if (!replaceTarget || !canReplacePicture || busy.current || latestPicture.current !== replaceTarget) return Promise.resolve(false);
    const gen = epoch.current;
    return apply(replaceTarget.kind === "placed" ? [] : [replaceTarget], async () => {
      const path = await pickImageFile();
      if (!path || epoch.current !== gen || latestPicture.current !== replaceTarget || latest.current !== before) return null;
      const preview = await previewImage(path);
      return { ...replacePicture(replaceTarget, geometry, path, preview), previewUrl: preview.dataUrl };
    });
  }
  const artwork: typeof paint = {
    ...paint, active: paint.active && !draft, pending: paint.pending || pending,
    items: linked?.frames ?? paint.items, snap, lockRatio, setLockRatio,
    canMoveSelection, canGroup: canGroupArtwork, canUngroup: canUngroupArtwork, selectionHint: multiple ? plan?.hint : undefined,
    turnSelection: rotatable ? rotateSelection : undefined,
    group(ungroup) {
      if (busy.current || !(ungroup ? canUngroupArtwork : canGroupArtwork)) return;
      gesturePreview.cancel();
      setError("");
      session.groupSelection(page.pageIndex, ids.map(paintKey), ungroup);
    },
    moveSelection: (delta) => transformSelection({ type: "move", delta }, false),
    previewSelection: (delta) => transformSelection({ type: "move", delta }, true),
    canScaleSelection, scaleHint: scaleInfo?.hint,
    scaleSelection: (scale, pivot) => transformSelection({ type: "scale", scale, pivot }, false),
    previewScaleSelection: (scale, pivot) => transformSelection({ type: "scale", scale, pivot }, true),
    apply(id, patch) {
      if (multiple || artworkGroups.byId.has(id) || !linked || paint.blocker || busy.current || frozen) return;
      const source = linked.bindings.get(id);
      if (!source) return paint.apply(id, patch);
      if (!patch.rect || patch.stroke !== undefined || patch.fill !== undefined) return;
      const action = artworkAction(source, patch.rect);
      if (action) void apply(source.targets, action).finally(gesturePreview.cancel);
      else gesturePreview.cancel();
    },
    previewSource(id, rect) {
      const source = linked?.bindings.get(id);
      if (multiple || artworkGroups.byId.has(id) || !source || paint.blocker || busy.current || frozen) return gesturePreview.cancel();
      const action = artworkAction(source, rect);
      if (action) gesturePreview.preview(action, source.targets);
      else gesturePreview.cancel();
    },
    cancelPreview: gesturePreview.cancel,
    replacePicture: layerPicture && !layerPicture.image.tilted ? chooseReplacement : undefined,
    openSource(id, hit) {
      const source = linked?.bindings.get(id);
      if (multiple || artworkGroups.byId.has(id) || !source?.item.canOpen || paint.blocker || busy.current || frozen) return;
      const [block] = source.targets;
      if (block.kind === "text") {
        paint.select(id);
        edit(block, [], hit);
      } else {
        paint.setActive(false);
        pick([block.key]);
      }
    },
  };

  return {
    copyPlan,
    renameGroup: session.renameGroup,
    transformAdded(objects: import("@/lib/editor").EditObject[]) {
      if (!active || original || busy.current || pending || draft || crop || format.change ||
          paint.active || paint.pending || blocked || !objects.length || objects.length !== chosen.length) return false;
      const ids = new Set(objects.map((o) => o.id));
      if (session.selectedIds.length !== objects.length || session.selectedIds.some((id) => !ids.has(id))) return false;
      if (ids.size !== objects.length || chosen.some((item) => item.kind !== "added" ||
        !ids.has(item.object.id) || view.protectedKey(item.key))) return false;
      session.transformSelection(objects);
      setError("");
      return true;
    },
    view: { ...view, ...layerGuards }, toggleLayer, interactive, projection, live, artwork,
    items, index, units, chosen, toggle, canGroup, canUngroup, group, blocked, move, nudge, arrange, snap, setSnap,
    blocks, selected, keys, keySet, pick, clear, boxes, split, original,
    tilted, lockRatio: tilted || (placed ? placed.keepAspect !== false : lockRatio),
    setLockRatio(value: boolean) {
      if (placed) session.updateObject(placed.id, { keepAspect: value });
      else setLockRatio(value);
    },
    async resizePicture(rect: PdfRect) {
      if (!picture || busy.current || crop || draft) return false;
      if (picture.kind === "image") return apply([picture], { type: "resize", rect });
      session.updateObject(picture.edit.id, { rect });
      return true;
    },
    toggleSplit() { pick([]); setSplit(!split); },
    draft, frozen, pending, transform, setPlacing, error, edit, apply, finish,
    format: { ...format, update(patch: Parameters<typeof format.update>[0]) {
      if (busy.current || draft || crop || placing) return;
      setError("");
      format.update(patch);
    } },
    picture, removed, crop,
    paragraph, gesturePreview, device, containsInspectOnly,
    candidate: frozen || paint.active ? undefined : candidate,
    paragraphPreview: paragraphPreview.display && projection.display ?
      { ...paragraphPreview, display: projection.display } : paragraphPreview,
    measureReflow(block: Paragraph, width: number, delta: Point) {
      if (device.problem || device.loading) throw new Error(device.problem || "Reading font metrics…");
      return layoutParagraph(block, device.fonts, blockText(block), width, delta);
    },
    reflow(block: Paragraph, proposal: ParagraphEdit | string) {
      if (single !== block || busy.current || frozen) return Promise.resolve(false);
      if (typeof proposal === "string") {
        setError(proposal);
        return Promise.resolve(false);
      }
      return apply([block], proposal);
    },
    startCrop(geometry: PageGeometry) {
      if (!picture || tilted || (frozen && !crop) || busy.current) return;
      setError("");
      setCrop(beginCrop(picture, geometry));
    },
    cropPreset(ratio: number | null) {
      if (busy.current) return;
      setError("");
      setCrop((d) => d && cropPreset(d, ratio));
    },
    cropRegion(region: Region) {
      if (busy.current) return;
      setError("");
      setCrop((d) => d && setCropRegion(d, region));
    },
    cropMargin(side: CropSide, input: string) {
      if (busy.current) return;
      setError("");
      setCrop((d) => d && setCropMargin(d, side, input));
    },
    canReplacePicture, replacePicture: chooseReplacement,
    transformPicture(geometry: PageGeometry, tool: PictureTool) {
      if (!picture || tilted || frozen) return Promise.resolve(false);
      return apply(picture.kind === "placed" ? [] : [picture], transformPicture(picture, geometry, tool));
    },
    removePicture() {
      if (!picture || frozen) return Promise.resolve(false);
      // The focused SVG/button will disappear. Return focus to the editor so
      // the next keyboard command (especially Undo) still reaches this page.
      boxes.current.get(picture.key)?.closest<HTMLElement>(".pdf-editor")?.focus({ preventScroll: true });
      return apply(picture.kind === "placed" ? [] : [picture], { type: "picture", effects: { remove: true },
        rect: picture.kind === "placed" ? picture.rect : picture.image.rect });
    },
    update(patch: Partial<Draft>) {
      setError("");
      setDraft((d) => d ? {
        ...d, ...patch, spans: patch.spans ?? (patch.value === undefined ? d.spans :
          rebaseMarks(d.spans ?? [], d.value, patch.value)),
      } : null);
    },
    cancel() {
      if (busy.current) return;
      transform.current?.cancel();
      format.cancel();
      setDraft(null);
      setCrop(null);
      setError("");
      if (draft) boxes.current.get(draft.block.key)?.focus({ preventScroll: true });
    },
  };
}

export type SourceCanvas = ReturnType<typeof useSourceCanvas>;
