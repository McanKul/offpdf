/**
 * Edit-document reducer with undo/redo history and gesture coalescing.
 *
 * Selection changes do not create history entries. Structural edits (add /
 * update / delete) push onto the past stack. During a drag (move/resize),
 * BEGIN_GESTURE snapshots once; END_GESTURE finalizes so one gesture = one undo.
 */

import {
  createEmptyDocument,
  lineBounds,
  normalizePdfRect,
  pointsBounds,
  type CanvasGroup,
  type EditDocument,
  type FrameChange,
  type EditObject,
  type PageGeometry,
  type PdfRect,
  type Point,
  type SourceImageObject,
  type SourcePaintObject,
  type SourceTextObject,
} from "./types";
import { cloneDocument, cloneObject, offsetObject } from "./serialize";
import { imageEditsSignature, makeSourceImageObject } from "./sourceImage";
import { alignSelectedObjects, type AlignCommand } from "./alignSelection";
import { addedKey } from "./canvasLayout";
import { isStackable, reorderOnPage, withLayerSlot, type LayerDir, type LayerPlacement } from "./layerOrder";
import { mixedOrderObjects, planMixedOrder, type MixedPlan } from "./mixedLayers";
import { validPath, withinVectorBudget } from "./vectorPath";
import { copyableOverlay } from "./overlayClipboard";
import { isNoOpEdit, normaliseStyle, normaliseTyped, textMove } from "./sourceText";
import type { SourceTextStyle, TextRect, TextRun, TextVec } from "../types";

export const MAX_HISTORY = 100;

export interface HistoryState {
  past: EditDocument[];
  present: EditDocument;
  future: EditDocument[];
  gestureActive: boolean;
  /** True after the first UPDATE inside a gesture (past already snapshotted). */
  gestureCommitted: boolean;
}

export { reorderOnPage, type LayerDir };

export type EditAction =
  | { type: "ADD"; object: EditObject }
  | { type: "ADD_MANY"; objects: EditObject[]; groups?: CanvasGroup[] }
  | { type: "TRANSFORM_SELECTION"; objects: EditObject[]; before: EditObject[] }
  | { type: "UPDATE"; id: string; patch: Partial<EditObject> }
  | { type: "DELETE"; ids: string[] }
  | { type: "SELECT"; ids: string[] }
  | { type: "CLEAR_SELECTION" }
  | { type: "GROUP"; pageIndex: number; members: string[]; id: string | null }
  | { type: "NAME_GROUP"; id: string; name: string }
  | { type: "REORDER"; id: string; dir: LayerDir | LayerPlacement }
  | { type: "APPLY_MIXED_ORDER"; plan: MixedPlan; object?: SourcePaintObject | null }
  /** Align movable objects on one page; one command is one history step. */
  | { type: "ALIGN"; command: AlignCommand; pageIndex: number; geometry: PageGeometry }
  | { type: "BEGIN_GESTURE" }
  | { type: "END_GESTURE" }
  | { type: "UNDO" }
  | { type: "REDO" }
  | { type: "REPLACE"; document: EditDocument }
  | { type: "REBIND"; present: EditDocument; past: EditDocument[]; future: EditDocument[] }
  | { type: "HYDRATE"; objects: EditObject[] }
  | { type: "RESET" }
  | { type: "APPLY_ARTWORK"; pageIndex: number; before: EditObject[]; object?: SourcePaintObject }
  /** Replace each supplied set of verified edits in one step. Omitted artwork stays; null restores it. */
  | { type: "APPLY_SOURCE_PAGE"; pageIndex: number; before: EditObject[];
      changes?: (SourceTextObject | SourceImageObject)[]; offsets?: ReadonlyMap<string, Point>; frame?: FrameChange | FrameChange[];
      artwork?: SourcePaintObject | null }
  /** Add, or replace text/style/rect of, the sourceText object for (pageIndex, runId). One step. */
  | { type: "UPSERT_SOURCE_TEXT"; object: SourceTextObject }
  /** Delete the sourceText object for (pageIndex, runId), if any. One step. */
  | { type: "REMOVE_SOURCE_TEXT"; pageIndex: number; runId: string }
  /** Delete every sourceText object of one source snapshot (STALE recovery). One step. */
  | { type: "REMOVE_SOURCE_TEXT_FOR_FINGERPRINT"; fingerprint: string }
  /** Add or replace the image edit for (pageIndex, locator). One step. */
  | { type: "UPSERT_SOURCE_IMAGE"; object: SourceImageObject }
  /** Restore the original occurrence by deleting its image edit. */
  | { type: "REMOVE_SOURCE_IMAGE"; pageIndex: number; locator: string }
  /** Delete every image edit of one source snapshot (STALE recovery). One step. */
  | { type: "REMOVE_SOURCE_IMAGE_FOR_FINGERPRINT"; fingerprint: string };

function pushPast(state: HistoryState, nextPresent: EditDocument): HistoryState {
  const past = [...state.past, cloneDocument(state.present)];
  if (past.length > MAX_HISTORY) past.splice(0, past.length - MAX_HISTORY);
  return {
    past,
    present: nextPresent,
    future: [],
    gestureActive: false,
    gestureCommitted: false,
  };
}

export function createHistoryState(doc?: EditDocument): HistoryState {
  return {
    past: [],
    present: doc ? cloneDocument(doc) : createEmptyDocument(),
    future: [],
    gestureActive: false,
    gestureCommitted: false,
  };
}

/** sourceText objects only take `text` and `style` from a patch (redact-guard pattern):
 * geometry, identity, lock and source binding are fixed at creation. */
function sourceTextPatch(o: SourceTextObject, patch: Partial<EditObject>): SourceTextObject {
  const p = patch as Partial<SourceTextObject>;
  return {
    ...o,
    ...(typeof p.text === "string" ? { text: p.text } : {}),
    ...(p.style ? { style: { ...p.style } } : {}),
  };
}

function applyUpdate(
  doc: EditDocument,
  id: string,
  patch: Partial<EditObject>,
): EditDocument {
  return {
    ...doc,
    objects: doc.objects.map((o) => {
      if (o.id !== id) return o;
      if (o.kind === "sourceText") return sourceTextPatch(o, patch);
      // An image move is bound to its occurrence: only the planner changes its geometry.
      if (o.kind === "sourceImage" || o.kind === "sourcePaint") return o;
      const nextPatch = { ...patch };
      // Only the ordering planner can bind an overlay to a source stream.
      delete nextPatch.layerSlot;
      if (o.kind === "redact") {
        delete nextPatch.objectRotate;
        delete (nextPatch as { opacity?: number }).opacity;
      }
      const next = { ...o, ...nextPatch } as EditObject;
      if (next.kind === "redact") {
        delete next.objectRotate;
        delete (next as { opacity?: number }).opacity;
      }
      if (patch.rect) {
        next.rect = normalizePdfRect(patch.rect);
        if (
          (next.kind === "highlight" || next.kind === "underline" || next.kind === "strikeout") &&
          !("quads" in patch)
        ) {
          next.quads = quadsFromRect(next.rect);
        }
      }
      return next.kind === "vector" && "path" in patch ? cloneObject(next) : next;
    }),
  };
}

/** A source line can belong to only one frame. Index the requests once so a
 * multi-paragraph resize scans existing frames just once, including no-ops. */
function applyFrames(doc: EditDocument, pageIndex: number, updates: FrameChange[]): EditDocument | null {
  if (!updates.length) return doc;
  const ids = new Set<string>();
  const pending = new Map<string, FrameChange>();
  for (const change of updates) {
    const { members, width } = change;
    if (!members.length || (width !== undefined && (!Number.isFinite(width) || width <= 0))) return null;
    for (const id of members) {
      if (!id || ids.has(id)) return null;
      ids.add(id);
    }
    if (width !== undefined) pending.set(members[0], change);
  }
  const previous = doc.frames ?? [];
  const frames = previous.filter((f) => {
    if (f.pageIndex !== pageIndex || !f.members.some((id) => ids.has(id))) return true;
    const match = pending.get(f.members[0]);
    if (!match || match.width !== f.width || match.members.length !== f.members.length ||
        !f.members.every((id, i) => id === match.members[i])) return false;
    pending.delete(f.members[0]);
    return true;
  });
  if (frames.length === previous.length && !pending.size) return doc;
  for (const { members, width } of pending.values()) {
    if (width !== undefined) frames.push({ pageIndex, width, members: [...members] });
  }
  return { ...doc, frames };
}

export function editReducer(state: HistoryState, action: EditAction): HistoryState {
  switch (action.type) {
    case "ADD": {
      const present: EditDocument = {
        ...state.present,
        objects: [...state.present.objects, { ...withLayerSlot(action.object), rect: normalizePdfRect(action.object.rect) }],
        selectedIds: [action.object.id],
      };
      return pushPast({ ...state, gestureActive: false }, present);
    }

    case "ADD_MANY": {
      // Legacy ungrouped callers skipped source records. A clipboard payload
      // always supplies its group list (possibly empty) and is all-or-nothing.
      const pasted = action.groups ? action.objects : action.objects.filter((o) =>
        o.kind !== "sourceText" && o.kind !== "sourceImage" && o.kind !== "sourcePaint");
      if (state.gestureActive || !pasted.length || !withinVectorBudget(state.present.objects, pasted)) return state;
      const page = pasted[0].pageIndex;
      if (!Number.isSafeInteger(page) || page < 0) return state;
      const incoming = action.groups ?? [];
      const ids = new Set(state.present.objects.map((o) => o.id));
      const keys = new Set<string>();
      for (const group of state.present.groups ?? []) ids.add(group.id);
      for (const o of pasted) {
        if (o.pageIndex !== page || ids.has(o.id) || !copyableOverlay(o)) return state;
        ids.add(o.id);
        keys.add(addedKey(o.id));
      }
      if (state.present.groups?.some((g) => g.members.some((key) => keys.has(key)))) return state;
      for (const g of incoming) {
        if (!g.id || ids.has(g.id) || g.pageIndex !== page || g.members.length < 2 ||
            !g.members.every((key) => keys.delete(key))) return state;
        ids.add(g.id);
      }
      let added: EditObject[];
      try {
        added = pasted.map((o) => {
          const copy = cloneObject(o);
          delete copy.layerSlot;
          if (copy.kind === "link") copy.action = { ...copy.action };
          copy.rect = normalizePdfRect(copy.rect);
          return copy;
        });
      } catch {
        // A malformed image crop or turn invalidates the entire clipboard.
        return state;
      }
      const present: EditDocument = {
        ...state.present,
        ...(incoming.length && { groups: [...state.present.groups ?? [], ...incoming.map((g) => ({ ...g, members: [...g.members] }))] }),
        objects: [...state.present.objects, ...added],
        selectedIds: added.map((o) => o.id),
      };
      return pushPast(state, present);
    }

    case "TRANSFORM_SELECTION": {
      const { objects, before } = action;
      if (state.gestureActive || !objects.length || state.present.objects !== before) return state;
      const page = objects[0].pageIndex;
      const updates = new Map(objects.map((o) => [o.id, o]));
      // SELECT does not replace the object array. Check both snapshots before
      // changing any member or pushing a history entry.
      const selected = new Set(state.present.selectedIds);
      if (!Number.isSafeInteger(page) || page < 0 || updates.size !== objects.length ||
          selected.size !== updates.size || objects.some((o) => !selected.has(o.id))) return state;
      const keys = new Set(objects.map((o) => addedKey(o.id)));
      const available = new Set(keys);
      for (const g of state.present.groups ?? []) {
        if (!g.members.some((key) => keys.has(key))) continue;
        if (g.pageIndex !== page || g.members.length < 2 || !g.members.every((key) => available.delete(key))) return state;
      }
      let changed = false;
      const next = before.map((o) => {
        const value = updates.get(o.id);
        if (!value || o.pageIndex !== page || value.pageIndex !== page || o.kind !== value.kind ||
            !isStackable(o) || !copyableOverlay(o) || !copyableOverlay(value)) return o;
        // A transform owns geometry only, never image bindings, content or style.
        const geometry = { rect: { ...value.rect }, objectRotate: value.objectRotate };
        if (o.kind === "ink" && value.kind === "ink" && o.points.length !== value.points.length) return o;
        updates.delete(o.id);
        const { x, y, w, h } = value.rect;
        changed ||= x !== o.rect.x || y !== o.rect.y || w !== o.rect.w || h !== o.rect.h ||
          (value.objectRotate ?? 0) !== (o.objectRotate ?? 0);
        if (o.kind === "line" && value.kind === "line") {
          const { x1, y1, x2, y2 } = value;
          changed ||= x1 !== o.x1 || x2 !== o.x2 || y1 !== o.y1 || y2 !== o.y2;
          return { ...o, ...geometry, x1, y1, x2, y2 };
        }
        if (o.kind === "ink" && value.kind === "ink") {
          changed ||= value.points.some((p, i) => p.x !== o.points[i].x || p.y !== o.points[i].y);
          return { ...o, ...geometry, points: value.points.map((p) => ({ ...p })) };
        }
        return { ...o, ...geometry };
      });
      if (updates.size || !changed) return state;
      return pushPast(state, { ...state.present, objects: next });
    }

    case "UPDATE": {
      if ("path" in action.patch) {
        const item = state.present.objects.find((o) => o.id === action.id);
        const path = action.patch.path;
        if (item?.kind === "vector") {
          if (!path || typeof path === "string" || !validPath(path)) return state;
          const extra = Math.max(0, path.commands.length - item.path.commands.length);
          if (!withinVectorBudget(state.present.objects, [], extra)) return state;
        } else if (item?.kind !== "image" || typeof path !== "string") return state;
      }
      if (state.gestureActive) {
        let past = state.past;
        let future = state.future;
        let committed = state.gestureCommitted;
        if (!committed) {
          past = [...state.past, cloneDocument(state.present)];
          if (past.length > MAX_HISTORY) past.splice(0, past.length - MAX_HISTORY);
          future = [];
          committed = true;
        }
        return {
          ...state,
          past,
          future,
          gestureCommitted: committed,
          present: applyUpdate(state.present, action.id, action.patch),
        };
      }
      const present = applyUpdate(state.present, action.id, action.patch);
      return pushPast(state, present);
    }

    case "DELETE": {
      const ids = new Set(action.ids);
      if (ids.size === 0) return state;
      const present: EditDocument = {
        ...state.present,
        objects: state.present.objects.filter((o) => !ids.has(o.id)),
        selectedIds: state.present.selectedIds.filter((id) => !ids.has(id)),
        ...(state.present.groups && { groups: state.present.groups.map((g) => ({
          ...g, members: g.members.filter((m) => !m.startsWith("added:") || !ids.has(m.slice(6))),
        })).filter((g) => g.members.length > 1) }),
      };
      return pushPast({ ...state, gestureActive: false }, present);
    }

    case "NAME_GROUP": {
      const groups = state.present.groups;
      const group = groups?.find((g) => g.id === action.id);
      const name = action.name.trim().slice(0, 80);
      if (!groups || !group || !name || group.name === name) return state;
      return pushPast(state, { ...state.present, groups: groups.map((g) => g === group ? { ...g, name } : g) });
    }

    case "GROUP": {
      const members = new Set(action.members);
      const current = state.present.groups ?? [];
      const groups = current.filter((g) => g.pageIndex !== action.pageIndex || !g.members.some((m) => members.has(m)));
      if (action.id !== null) {
        if (members.size < 2) return state;
        groups.push({ pageIndex: action.pageIndex, id: action.id, members: [...members] });
      } else if (groups.length === current.length) return state;
      return pushPast(state, { ...state.present, groups });
    }

    case "SELECT":
      return {
        ...state,
        present: { ...state.present, selectedIds: [...action.ids] },
      };

    case "CLEAR_SELECTION":
      if (state.present.selectedIds.length === 0) return state;
      return {
        ...state,
        present: { ...state.present, selectedIds: [] },
      };

    case "REORDER": {
      const objects = reorderOnPage(state.present.objects, action.id, action.dir, state.present.groups);
      if (!objects) return state;
      return pushPast(state, { ...state.present, objects });
    }

    case "APPLY_MIXED_ORDER": {
      const { plan, object } = action;
      const doc = state.present;
      if (state.gestureActive || plan.before !== doc.objects) return state;
      // Group/ungroup can change the movable unit without changing the object
      // array. Recompute against current membership before accepting the proof.
      const { native, id, dir } = plan.request;
      const checked = planMixedOrder({ ...plan, native, objects: doc.objects, groups: doc.groups }, id, dir);
      if (!checked || JSON.stringify(checked.overlays) !== JSON.stringify(plan.overlays) ||
          JSON.stringify(checked.artwork) !== JSON.stringify(plan.artwork)) return state;
      const objects = mixedOrderObjects(checked, object);
      if (!objects) return state;
      const kept = new Set(objects.map((o) => o.id));
      return pushPast(state, { ...doc, objects, selectedIds: doc.selectedIds.filter((id) => kept.has(id)) });
    }

    case "ALIGN": {
      const result = alignSelectedObjects(
        state.present.objects,
        state.present.selectedIds,
        action.pageIndex,
        action.geometry,
        action.command,
      );
      if (!result) return state;
      return pushPast(
        { ...state, gestureActive: false },
        { ...state.present, objects: result.objects },
      );
    }

    case "BEGIN_GESTURE": {
      if (state.gestureActive) return state;
      return { ...state, gestureActive: true, gestureCommitted: false };
    }

    case "END_GESTURE":
      return { ...state, gestureActive: false, gestureCommitted: false };

    case "UNDO": {
      if (state.past.length === 0) {
        return { ...state, gestureActive: false, gestureCommitted: false };
      }
      const past = [...state.past];
      const previous = past.pop()!;
      return {
        past,
        present: previous,
        future: [cloneDocument(state.present), ...state.future],
        gestureActive: false,
        gestureCommitted: false,
      };
    }

    case "REDO": {
      if (state.future.length === 0) {
        return { ...state, gestureActive: false, gestureCommitted: false };
      }
      const [next, ...rest] = state.future;
      return {
        past: [...state.past, cloneDocument(state.present)],
        present: next,
        future: rest,
        gestureActive: false,
        gestureCommitted: false,
      };
    }

    case "REPLACE":
      return createHistoryState(action.document);

    case "REBIND":
      return {
        present: cloneDocument(action.present),
        past: action.past.map(cloneDocument),
        future: action.future.map(cloneDocument),
        gestureActive: false,
        gestureCommitted: false,
      };

    case "HYDRATE": {
      if (action.objects.length === 0) return state;
      const added = action.objects.map((o) => {
        const next = { ...o, rect: normalizePdfRect(o.rect) } as EditObject;
        return next;
      });
      const inject = (doc: EditDocument): EditDocument => ({
        ...doc,
        objects: [...doc.objects, ...added.map(cloneObject)],
      });
      return {
        ...state,
        present: inject(state.present),
        past: state.past.map(inject),
        future: state.future.map(inject),
      };
    }

    case "RESET":
      return createHistoryState();

    case "UPSERT_SOURCE_TEXT":
      return upsertSourceText(state, action.object);

    case "REMOVE_SOURCE_TEXT": {
      const ids = state.present.objects
        .filter((o) => o.kind === "sourceText" && o.pageIndex === action.pageIndex && o.runId === action.runId)
        .map((o) => o.id);
      return ids.length === 0 ? state : editReducer(state, { type: "DELETE", ids });
    }

    case "REMOVE_SOURCE_TEXT_FOR_FINGERPRINT": {
      const ids = state.present.objects
        .filter((o) => o.kind === "sourceText" && o.sourceFingerprint === action.fingerprint)
        .map((o) => o.id);
      return ids.length === 0 ? state : editReducer(state, { type: "DELETE", ids });
    }

    case "APPLY_ARTWORK":
    case "APPLY_SOURCE_PAGE": {
      const { before, pageIndex } = action;
      const { artwork, changes, offsets, frame } = action.type === "APPLY_SOURCE_PAGE"
        ? action : { artwork: action.object ?? null };
      // A late preview cannot overwrite an intervening edit, undo, rebind or page removal.
      if (state.present.objects !== before || state.gestureActive ||
          changes?.some((o) => o.pageIndex !== pageIndex)) return state;
      const previousPaint = before.find((o): o is SourcePaintObject =>
        o.kind === "sourcePaint" && o.pageIndex === pageIndex);
      const paint = artwork ?? previousPaint;
      if (paint && changes?.some((change) => change.sourceFingerprint !== paint.sourceFingerprint ||
          change.sourcePageIndex !== paint.sourcePageIndex)) return state;
      if (artwork) {
        if (artwork.pageIndex !== pageIndex || !artwork.artwork.length) return state;
        for (const o of before) {
          if (o.pageIndex !== pageIndex) continue;
          if (o.kind === "redact") return state;
          if ((o.kind === "sourceText" || o.kind === "sourceImage" || o.kind === "sourcePaint") &&
              (o.sourceFingerprint !== artwork.sourceFingerprint || o.sourcePageIndex !== artwork.sourcePageIndex)) {
            return state;
          }
        }
      }
      const doc = frame ? applyFrames(state.present, pageIndex, Array.isArray(frame) ? frame : [frame]) : state.present;
      if (!doc) return state;
      const replacePaint = artwork !== undefined && (artwork !== null || !!previousPaint);
      if (!changes && !offsets?.size && !replacePaint) return doc === state.present ? state : pushPast(state, doc);
      // A mixed group is a single history entry. Never move just the annotations on refusal.
      let applied = 0;
      const retained = before.filter((o) => {
        if (o.pageIndex !== pageIndex) return true;
        if (o.kind === "sourcePaint") return !replacePaint;
        return !changes || (o.kind !== "sourceText" && o.kind !== "sourceImage");
      }).map((o) => {
        const delta = offsets?.get(o.id);
        if (!delta || o.locked || o.pageIndex !== pageIndex ||
            !Number.isFinite(delta.x) || !Number.isFinite(delta.y)) return o;
        applied++;
        return offsetObject(o, delta.x, delta.y);
      });
      if (applied !== (offsets?.size ?? 0)) return state;
      const kept = new Set(retained.map((o) => o.id));
      const objects = [...retained, ...(changes?.map(cloneObject) ?? [])];
      if (artwork) objects.push(cloneObject(artwork));
      return pushPast(state, {
        ...pruneRemovedImages(doc, pageIndex, changes ?? []),
        objects,
        selectedIds: action.type === "APPLY_ARTWORK" ? [] : doc.selectedIds.filter((id) => kept.has(id)),
      });
    }

    case "UPSERT_SOURCE_IMAGE":
      return upsertSourceImage(state, action.object);

    case "REMOVE_SOURCE_IMAGE": {
      const ids = state.present.objects
        .filter(
          (o) =>
            o.kind === "sourceImage" &&
            o.pageIndex === action.pageIndex &&
            o.locator === action.locator,
        )
        .map((o) => o.id);
      return ids.length === 0 ? state : editReducer(state, { type: "DELETE", ids });
    }

    case "REMOVE_SOURCE_IMAGE_FOR_FINGERPRINT": {
      const doc = state.present;
      const removed = new Set<string>();
      const objects: EditObject[] = [];
      let detached = false;
      for (const o of doc.objects) {
        if ((o.kind === "sourceImage" || o.kind === "sourcePaint") && o.sourceFingerprint === action.fingerprint)
          removed.add(o.id);
        else if (o.layerSlot?.sourceFingerprint === action.fingerprint) {
          objects.push(withLayerSlot(o));
          detached = true;
        } else objects.push(o);
      }
      if (!removed.size && !detached) return state;
      return pushPast(state, { ...doc, objects, selectedIds: doc.selectedIds.filter((id) => !removed.has(id)) });
    }

    default:
      return state;
  }
}

function sameStyle(a: SourceTextStyle, b: SourceTextStyle): boolean {
  return (
    a.sizePt === b.sizePt && a.face === b.face && a.fill === b.fill &&
    a.letterSpacingPt === b.letterSpacingPt && a.lineHeightPt === b.lineHeightPt &&
    JSON.stringify(a.spans) === JSON.stringify(b.spans)
  );
}

function sameRect(a: PdfRect, b: PdfRect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

function sameMove(a: TextVec | undefined, b: TextVec | undefined): boolean {
  return (a?.x ?? 0) === (b?.x ?? 0) && (a?.y ?? 0) === (b?.y ?? 0);
}

function upsertSourceText(state: HistoryState, object: SourceTextObject): HistoryState {
  const move = textMove(object.text, object.move);
  const incoming = {
    ...object,
    rect: normalizePdfRect(object.rect),
    style: { ...object.style },
    ...(move ? { move } : { move: undefined }),
  };
  const index = state.present.objects.findIndex(
    (o) => o.kind === "sourceText" && o.pageIndex === incoming.pageIndex && o.runId === incoming.runId,
  );
  if (index < 0) {
    return pushPast(
      { ...state, gestureActive: false },
      { ...state.present, objects: [...state.present.objects, incoming] },
    );
  }
  const existing = state.present.objects[index] as SourceTextObject;
  if (
    existing.text === incoming.text &&
    sameStyle(existing.style, incoming.style) &&
    sameRect(existing.rect, incoming.rect) &&
    sameMove(existing.move, incoming.move)
  ) {
    return state;
  }
  const replaced: SourceTextObject = {
    ...existing,
    text: incoming.text,
    style: incoming.style,
    rect: incoming.rect,
    ...(move ? { move } : { move: undefined }),
  };
  const objects = state.present.objects.map((o, i) => (i === index ? replaced : o));
  return pushPast({ ...state, gestureActive: false }, { ...state.present, objects });
}

/** Removal hides the occurrence, but its edit must survive for preview and Save.
 * Keep remaining members usable and record membership in the same undo step. */
function pruneRemovedImages(
  doc: EditDocument, pageIndex: number, changes: (SourceImageObject | SourceTextObject)[],
): EditDocument {
  if (!doc.groups?.length) return doc;
  const removed = new Set(changes.flatMap((o) => o.kind === "sourceImage" && o.effects?.remove ? [o.locator] : []));
  if (!removed.size) return doc;
  const groups = doc.groups.flatMap((group) => {
    if (group.pageIndex !== pageIndex || !group.members.some((id) => removed.has(id))) return [group];
    const members = group.members.filter((id) => !removed.has(id));
    return members.length > 1 ? [{ ...group, members }] : [];
  });
  return { ...doc, groups };
}

function upsertSourceImage(state: HistoryState, object: SourceImageObject): HistoryState {
  const index = state.present.objects.findIndex(
    (o) => o.kind === "sourceImage" && o.pageIndex === object.pageIndex && o.locator === object.locator,
  );
  const existing = state.present.objects[index] as SourceImageObject | undefined;
  const incoming = makeSourceImageObject(existing?.id ?? object.id, object.pageIndex, object.rect, object);
  if (existing && sameRect(existing.rect, incoming.rect) &&
      existing.sourceFingerprint === incoming.sourceFingerprint && existing.sourcePageIndex === incoming.sourcePageIndex &&
      imageEditsSignature([existing]) === imageEditsSignature([incoming])) return state;
  const objects = state.present.objects.slice();
  if (existing) objects[index] = incoming;
  else objects.push(incoming);
  return pushPast(state, { ...pruneRemovedImages(state.present, incoming.pageIndex, [incoming]), objects });
}

export function canUndo(state: HistoryState): boolean {
  return state.past.length > 0;
}

export function canRedo(state: HistoryState): boolean {
  return state.future.length > 0;
}

export interface SourceTextFields {
  runId: string;
  sourceFingerprint: string;
  sourcePageIndex: number;
  originalText: string;
  text: string;
  style: SourceTextStyle;
  move?: TextVec;
}

/** A text change object (locked; only `text` and `style` change later). */
export function makeSourceTextObject(
  id: string,
  pageIndex: number,
  rect: PdfRect,
  fields: SourceTextFields,
): SourceTextObject {
  const move = textMove(fields.text, fields.move);
  return {
    id,
    kind: "sourceText",
    pageIndex,
    rect: normalizePdfRect(rect),
    locked: true,
    runId: fields.runId,
    sourceFingerprint: fields.sourceFingerprint,
    sourcePageIndex: fields.sourcePageIndex,
    originalText: fields.originalText,
    text: fields.text,
    style: { ...fields.style },
    ...(move ? { move } : {}),
  };
}

export interface SetSourceTextInput {
  /** Combined (editor) page index. */
  pageIndex: number;
  run: TextRun;
  sourceFingerprint: string;
  /** 0-based page in the source file. */
  sourcePageIndex: number;
  text: string;
  style: SourceTextStyle;
  /** The line's new displacement from its source position (omitted when it stays put). */
  move?: TextVec;
  /** The committed verdict's `newRect`; the run's own box when absent. */
  rect?: TextRect | null;
}

/**
 * The single reducer action for a commit on a run: NFC text and a style
 * reduced to real changes; a no-op removes any existing change (B7), anything
 * else upserts by (pageIndex, runId). `id` is used only when a new object is added.
 */
export function setSourceTextAction(input: SetSourceTextInput, id: string): EditAction {
  const text = normaliseTyped(input.text);
  const style = normaliseStyle(input.run, input.style);
  if (!text.includes("\n")) delete style.lineHeightPt;
  if (!text) delete style.spans;
  const move = textMove(text, input.move);
  if (isNoOpEdit(input.run, text, style, move)) {
    return { type: "REMOVE_SOURCE_TEXT", pageIndex: input.pageIndex, runId: input.run.id };
  }
  return {
    type: "UPSERT_SOURCE_TEXT",
    object: makeSourceTextObject(id, input.pageIndex, input.rect ?? input.run.rect, {
      runId: input.run.id,
      sourceFingerprint: input.sourceFingerprint,
      sourcePageIndex: input.sourcePageIndex,
      originalText: input.run.text,
      text,
      style,
      ...(move ? { move } : {}),
    }),
  };
}

/** Helper to build a draft redaction object (black fill, no label). */
export function makeRedactObject(
  id: string,
  pageIndex: number,
  rect: PdfRect,
): import("./types").RedactObject {
  return {
    id,
    kind: "redact",
    pageIndex,
    rect: normalizePdfRect(rect),
    fill: "#000000",
  };
}

/** Helper to build a draft rect object. */
export function makeRectObject(
  id: string,
  pageIndex: number,
  rect: PdfRect,
  style?: Pick<import("./types").RectObject, "fill" | "stroke" | "strokeWidth" | "opacity">,
): import("./types").RectObject {
  return {
    id,
    kind: "rect",
    pageIndex,
    rect: normalizePdfRect(rect),
    fill: style?.fill ?? "none",
    stroke: style?.stroke ?? "#111827",
    strokeWidth: style?.strokeWidth ?? 1.5,
    opacity: style?.opacity ?? 1,
  };
}

export function makeTextObject(
  id: string,
  pageIndex: number,
  rect: PdfRect,
  content = "Text",
): import("./types").TextObject {
  return {
    id,
    kind: "text",
    pageIndex,
    rect: normalizePdfRect(rect),
    content,
    fontSize: 14,
    color: "#111827",
    align: "left",
    opacity: 1,
  };
}

export function makeImageObject(
  id: string,
  pageIndex: number,
  rect: PdfRect,
  path: string,
  previewUrl?: string,
  sha256?: string,
): import("./types").ImageObject {
  return {
    id,
    kind: "image",
    pageIndex,
    rect: normalizePdfRect(rect),
    path,
    ...(sha256 && { sha256 }),
    keepAspect: true,
    opacity: 1,
    previewUrl,
  };
}

export function makeClosedShape(
  id: string,
  kind: import("./types").ClosedShapeKind,
  pageIndex: number,
  rect: PdfRect,
  style?: import("./types").ShapeStyle,
  keepAspect?: boolean,
): import("./types").EditObject {
  return {
    id,
    kind,
    pageIndex,
    rect: normalizePdfRect(rect),
    fill: style?.fill ?? "none",
    stroke: style?.stroke ?? "#111827",
    strokeWidth: style?.strokeWidth ?? 1.5,
    opacity: style?.opacity ?? 1,
    keepAspect: keepAspect || undefined,
  };
}

export function makeLineObject(
  id: string,
  pageIndex: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): import("./types").LineObject {
  return {
    id,
    kind: "line",
    pageIndex,
    rect: lineBounds(x1, y1, x2, y2),
    x1,
    y1,
    x2,
    y2,
    stroke: "#111827",
    strokeWidth: 2,
    opacity: 1,
  };
}

export function makeInkObject(
  id: string,
  pageIndex: number,
  points: Point[],
): import("./types").InkObject {
  return {
    id,
    kind: "ink",
    pageIndex,
    rect: pointsBounds(points),
    points: points.map((p) => ({ ...p })),
    stroke: "#111827",
    strokeWidth: 2.5,
    opacity: 1,
  };
}

export function makeLinkObject(
  id: string,
  pageIndex: number,
  rect: PdfRect,
  action: import("./types").LinkAction,
): import("./types").LinkObject {
  return {
    id,
    kind: "link",
    pageIndex,
    rect: normalizePdfRect(rect),
    action,
  };
}

function quadsFromRect(rect: PdfRect): number[] {
  const r = normalizePdfRect(rect);
  return [r.x, r.y, r.x + r.w, r.y, r.x + r.w, r.y + r.h, r.x, r.y + r.h];
}

export function makeNoteObject(
  id: string,
  pageIndex: number,
  rect: PdfRect,
  author: string,
  color = "#f59e0b",
  comment?: string,
): import("./types").NoteObject {
  return {
    id,
    kind: "note",
    pageIndex,
    rect: normalizePdfRect(rect),
    author,
    color,
    comment,
  };
}

export function makeHighlightObject(
  id: string,
  pageIndex: number,
  rect: PdfRect,
  author: string,
  color = "#facc15",
  comment?: string,
): import("./types").HighlightObject {
  const box = normalizePdfRect(rect);
  return {
    id,
    kind: "highlight",
    pageIndex,
    rect: box,
    author,
    color,
    comment,
    quads: quadsFromRect(box),
  };
}

export function makeUnderlineObject(
  id: string,
  pageIndex: number,
  rect: PdfRect,
  author: string,
  color = "#2563eb",
  comment?: string,
): import("./types").UnderlineObject {
  const box = normalizePdfRect(rect);
  return {
    id,
    kind: "underline",
    pageIndex,
    rect: box,
    author,
    color,
    comment,
    quads: quadsFromRect(box),
  };
}

export function makeStrikeoutObject(
  id: string,
  pageIndex: number,
  rect: PdfRect,
  author: string,
  color = "#dc2626",
  comment?: string,
): import("./types").StrikeoutObject {
  const box = normalizePdfRect(rect);
  return {
    id,
    kind: "strikeout",
    pageIndex,
    rect: box,
    author,
    color,
    comment,
    quads: quadsFromRect(box),
  };
}

export function makeMarkupInkObject(
  id: string,
  pageIndex: number,
  strokes: Point[][],
  author: string,
  color = "#111827",
  comment?: string,
): import("./types").MarkupInkObject {
  const points = strokes.flat();
  return {
    id,
    kind: "markupInk",
    pageIndex,
    rect: pointsBounds(points),
    strokes: strokes.map((s) => s.map((p) => ({ ...p }))),
    author,
    color,
    comment,
  };
}
