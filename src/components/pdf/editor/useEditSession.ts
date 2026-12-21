import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from "react";
import {
  canRedo,
  canUndo,
  createHistoryState,
  editReducer,
  makeClosedShape,
  makeImageObject,
  makeHighlightObject,
  makeInkObject,
  makeLineObject,
  makeLinkObject,
  makeMarkupInkObject,
  makeNoteObject,
  makeRectObject,
  makeRedactObject,
  makeStrikeoutObject,
  makeTextObject,
  makeUnderlineObject,
  mapPointsToRect,
  planKeyRebind,
  setSourceTextAction,
  type ClosedShapeKind,
  type EditDocument,
  type EditObject,
  type LinkAction,
  type ShapeStyle,
  type LayerDir,
  type PageGeometry,
  type PdfRect,
  type Point,
  type SetSourceTextInput,
  type AlignCommand,
  type SourceImageObject,
  type SourcePaintObject,
  type SourceTextObject,
} from "@/lib/editor";
import type { LayerSide } from "@/lib/editor/layerOrder";
import type { FrameChange } from "@/lib/editor/types";


function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `obj-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function useEditSession(
  pageKeys: string[] = [],
  onChange?: (doc: EditDocument) => void,
) {
  const [state, dispatch] = useReducer(editReducer, undefined, () => createHistoryState());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const stateRef = useRef(state);
  stateRef.current = state;
  const prevKeysRef = useRef<string[]>(pageKeys.slice());
  const pageKeysRef = useRef(pageKeys);
  pageKeysRef.current = pageKeys;
  const keysSig = pageKeys.join("\0");

  useEffect(() => {
    onChangeRef.current?.(state.present);
  }, [state.present]);

  useLayoutEffect(() => {
    const nextKeys = pageKeysRef.current.slice();
    const oldKeys = prevKeysRef.current;
    const plan = planKeyRebind(
      stateRef.current.present,
      stateRef.current.past,
      stateRef.current.future,
      oldKeys,
      nextKeys,
    );
    prevKeysRef.current = nextKeys;
    if (!plan) return;
    dispatch({ type: "REBIND", present: plan.present, past: plan.past, future: plan.future });
    onChangeRef.current?.(plan.present);
  }, [keysSig]);

  const addRect = useCallback((pageIndex: number, rect: PdfRect) => {
    dispatch({ type: "ADD", object: makeRectObject(newId(), pageIndex, rect) });
  }, []);

  const addShape = useCallback(
    (kind: ClosedShapeKind, pageIndex: number, rect: PdfRect, style?: ShapeStyle, keepAspect?: boolean) => {
      dispatch({ type: "ADD", object: makeClosedShape(newId(), kind, pageIndex, rect, style, keepAspect) });
    },
    [],
  );

  const addText = useCallback((pageIndex: number, rect: PdfRect, content?: string) => {
    dispatch({ type: "ADD", object: makeTextObject(newId(), pageIndex, rect, content) });
  }, []);

  /** "Add text here" from the reason popover: a new text box (from `textStampGeometry`). Returns its id. */
  const addTextStamp = useCallback((pageIndex: number, rect: PdfRect, fontSize: number): string => {
    const id = newId();
    dispatch({ type: "ADD", object: { ...makeTextObject(id, pageIndex, rect), fontSize } });
    return id;
  }, []);

  /** Commit a text change: upsert by (pageIndex, runId), or remove it when it is a no-op. One history step. */
  const setSourceText = useCallback((input: SetSourceTextInput) => {
    dispatch(setSourceTextAction(input, newId()));
  }, []);

  /** Restore the original of one line (deletes its text change). */
  const revertSourceText = useCallback((id: string) => {
    const obj = stateRef.current.present.objects.find((o) => o.id === id);
    if (!obj || obj.kind !== "sourceText") return;
    dispatch({ type: "DELETE", ids: [id] });
  }, []);

  /** Drop every text change made on one snapshot of a file (STALE recovery). One history step. */
  const removeSourceTextForFingerprint = useCallback((fingerprint: string) => {
    dispatch({ type: "REMOVE_SOURCE_TEXT_FOR_FINGERPRINT", fingerprint });
  }, []);

  const applyMixedOrder = useCallback((
    plan: import("@/lib/editor/mixedLayers").MixedPlan, object?: import("@/lib/editor").SourcePaintObject,
  ) => dispatch({ type: "APPLY_MIXED_ORDER", plan, object }), []);

  const applyArtwork = useCallback((
    pageIndex: number, before: EditObject[], object?: SourcePaintObject,
  ) => dispatch({ type: "APPLY_ARTWORK", pageIndex, before, object }), []);

  /** Commit verified text, images, artwork and overlay offsets as one undo step. */
  const applySourcePage = useCallback((
    pageIndex: number, before: EditObject[], changes?: (SourceTextObject | SourceImageObject)[],
    offsets?: ReadonlyMap<string, Point>, frame?: FrameChange | FrameChange[],
    artwork?: SourcePaintObject | null,
  ) => {
    dispatch({ type: "APPLY_SOURCE_PAGE", pageIndex, before, changes, offsets, frame, artwork });
  }, []);

  const groupSelection = useCallback((pageIndex: number, members: string[], ungroup: boolean) => {
    dispatch({ type: "GROUP", pageIndex, members, id: ungroup ? null : newId() });
  }, []);

  /** Commit one image move (upsert by page and locator). One history step. */
  const setSourceImage = useCallback((object: SourceImageObject) => {
    dispatch({ type: "UPSERT_SOURCE_IMAGE", object });
  }, []);

  /** Put one image back where the source paints it (deletes its move). */
  const revertSourceImage = useCallback((id: string) => {
    const obj = stateRef.current.present.objects.find((o) => o.id === id);
    if (!obj || obj.kind !== "sourceImage") return;
    dispatch({ type: "DELETE", ids: [id] });
  }, []);

  /** Drop every image move made on one snapshot of a file (STALE recovery). One history step. */
  const removeSourceImageForFingerprint = useCallback((fingerprint: string) => {
    dispatch({ type: "REMOVE_SOURCE_IMAGE_FOR_FINGERPRINT", fingerprint });
  }, []);

  const addImage = useCallback(
    (pageIndex: number, rect: PdfRect, path: string, previewUrl?: string, sha256?: string) => {
      dispatch({ type: "ADD", object: makeImageObject(newId(), pageIndex, rect, path, previewUrl, sha256) });
    },
    [],
  );

  const addLine = useCallback((pageIndex: number, x1: number, y1: number, x2: number, y2: number) => {
    dispatch({ type: "ADD", object: makeLineObject(newId(), pageIndex, x1, y1, x2, y2) });
  }, []);

  const addInk = useCallback((pageIndex: number, points: Point[]) => {
    if (points.length < 2) return;
    dispatch({ type: "ADD", object: makeInkObject(newId(), pageIndex, points) });
  }, []);

  const addLink = useCallback((pageIndex: number, rect: PdfRect, action?: LinkAction) => {
    dispatch({
      type: "ADD",
      object: makeLinkObject(newId(), pageIndex, rect, action ?? { type: "uri", uri: "https://" }),
    });
  }, []);

  const hydrateObjects = useCallback((objects: EditObject[]) => {
    if (objects.length === 0) return;
    dispatch({ type: "HYDRATE", objects });
  }, []);

  const addNote = useCallback((pageIndex: number, rect: PdfRect, author: string) => {
    dispatch({ type: "ADD", object: makeNoteObject(newId(), pageIndex, rect, author) });
  }, []);

  const addHighlight = useCallback((pageIndex: number, rect: PdfRect, author: string) => {
    dispatch({ type: "ADD", object: makeHighlightObject(newId(), pageIndex, rect, author) });
  }, []);

  const addUnderline = useCallback((pageIndex: number, rect: PdfRect, author: string) => {
    dispatch({ type: "ADD", object: makeUnderlineObject(newId(), pageIndex, rect, author) });
  }, []);

  const addStrikeout = useCallback((pageIndex: number, rect: PdfRect, author: string) => {
    dispatch({ type: "ADD", object: makeStrikeoutObject(newId(), pageIndex, rect, author) });
  }, []);

  const addMarkupInk = useCallback((pageIndex: number, strokes: Point[][], author: string) => {
    if (strokes.every((s) => s.length < 2)) return;
    dispatch({ type: "ADD", object: makeMarkupInkObject(newId(), pageIndex, strokes, author) });
  }, []);

  const addRedact = useCallback((pageIndex: number, rect: PdfRect) => {
    dispatch({ type: "ADD", object: makeRedactObject(newId(), pageIndex, rect) });
  }, []);

  const addMany = useCallback((objects: EditObject[], groups?: import("@/lib/editor/types").CanvasGroup[]) => {
    if (objects.length === 0) return;
    dispatch({ type: "ADD_MANY", objects, groups });
  }, []);

  const transformSelection = useCallback((objects: EditObject[]) => {
    dispatch({ type: "TRANSFORM_SELECTION", objects, before: state.present.objects });
  }, [state.present.objects]);

  const updateObject = useCallback((id: string, patch: Partial<EditObject>) => {
    dispatch({ type: "UPDATE", id, patch });
  }, []);

  const updateRect = useCallback(
    (id: string, rect: PdfRect) => {
      const obj = state.present.objects.find((o) => o.id === id);
      if (!obj) {
        dispatch({ type: "UPDATE", id, patch: { rect } });
        return;
      }
      if (obj.kind === "line") {
        const pts = mapPointsToRect(
          [
            { x: obj.x1, y: obj.y1 },
            { x: obj.x2, y: obj.y2 },
          ],
          obj.rect,
          rect,
        );
        dispatch({
          type: "UPDATE",
          id,
          patch: { rect, x1: pts[0].x, y1: pts[0].y, x2: pts[1].x, y2: pts[1].y } as Partial<EditObject>,
        });
        return;
      }
      if (obj.kind === "ink") {
        dispatch({
          type: "UPDATE",
          id,
          patch: { rect, points: mapPointsToRect(obj.points, obj.rect, rect) } as Partial<EditObject>,
        });
        return;
      }
      if (obj.kind === "markupInk") {
        dispatch({
          type: "UPDATE",
          id,
          patch: {
            rect,
            strokes: obj.strokes.map((s) => mapPointsToRect(s, obj.rect, rect)),
          } as Partial<EditObject>,
        });
        return;
      }
      dispatch({ type: "UPDATE", id, patch: { rect } });
    },
    [state.present.objects],
  );

  const remove = useCallback((ids: string[]) => {
    dispatch({ type: "DELETE", ids });
  }, []);

  const select = useCallback((ids: string[]) => {
    dispatch({ type: "SELECT", ids });
  }, []);

  const clearSelection = useCallback(() => {
    dispatch({ type: "CLEAR_SELECTION" });
  }, []);

  const beginGesture = useCallback(() => {
    dispatch({ type: "BEGIN_GESTURE" });
  }, []);

  const endGesture = useCallback(() => {
    dispatch({ type: "END_GESTURE" });
  }, []);

  const undo = useCallback(() => {
    dispatch({ type: "UNDO" });
  }, []);

  const redo = useCallback(() => {
    dispatch({ type: "REDO" });
  }, []);

  const reset = useCallback(() => {
    dispatch({ type: "RESET" });
  }, []);

  const reorder = useCallback((id: string, dir: LayerDir) => {
    dispatch({ type: "REORDER", id, dir });
  }, []);

  const placeLayer = useCallback((id: string, targetId: string, side: LayerSide) => {
    dispatch({ type: "REORDER", id, dir: { targetId, side } });
  }, []);

  /** Align the selected objects on the active page. One command is one undo step. */
  const alignSelected = useCallback(
    (command: AlignCommand, activePageIndex: number, geometry: PageGeometry) => {
      dispatch({ type: "ALIGN", command, pageIndex: activePageIndex, geometry });
    },
    [],
  );

  const nudgeSelected = useCallback(
    (dx: number, dy: number, activePageIndex: number) => {
      const ids = state.present.selectedIds;
      if (ids.length === 0) return;
      dispatch({ type: "BEGIN_GESTURE" });
      for (const id of ids) {
        const obj = state.present.objects.find((o) => o.id === id);
        if (!obj || obj.locked || obj.pageIndex !== activePageIndex) continue;
        const rect = { ...obj.rect, x: obj.rect.x + dx, y: obj.rect.y + dy };
        if (obj.kind === "line") {
          dispatch({
            type: "UPDATE",
            id,
            patch: {
              rect,
              x1: obj.x1 + dx,
              y1: obj.y1 + dy,
              x2: obj.x2 + dx,
              y2: obj.y2 + dy,
            } as Partial<EditObject>,
          });
        } else if (obj.kind === "ink") {
          dispatch({
            type: "UPDATE",
            id,
            patch: {
              rect,
              points: obj.points.map((p) => ({ x: p.x + dx, y: p.y + dy })),
            } as Partial<EditObject>,
          });
        } else if (obj.kind === "markupInk") {
          dispatch({
            type: "UPDATE",
            id,
            patch: {
              rect,
              strokes: obj.strokes.map((s) => s.map((p) => ({ x: p.x + dx, y: p.y + dy }))),
            } as Partial<EditObject>,
          });
        } else if (obj.kind === "highlight" || obj.kind === "underline" || obj.kind === "strikeout") {
          dispatch({
            type: "UPDATE",
            id,
            patch: {
              rect,
              quads: obj.quads.map((n, i) => n + (i % 2 === 0 ? dx : dy)),
            } as Partial<EditObject>,
          });
        } else {
          dispatch({ type: "UPDATE", id, patch: { rect } });
        }
      }
      dispatch({ type: "END_GESTURE" });
    },
    [state.present.objects, state.present.selectedIds],
  );

  return {
    document: state.present as EditDocument,
    objects: state.present.objects as EditObject[],
    selectedIds: state.present.selectedIds,
    past: state.past as EditDocument[],
    future: state.future as EditDocument[],
    canUndo: canUndo(state),
    canRedo: canRedo(state),
    addRect,
    addShape,
    addText,
    addTextStamp,
    setSourceText,
    applySourcePage,
    applyArtwork,
    applyMixedOrder,
    groupSelection,
    renameGroup: (id: string, name: string) => dispatch({ type: "NAME_GROUP", id, name }),
    revertSourceText,
    removeSourceTextForFingerprint,
    setSourceImage,
    revertSourceImage,
    removeSourceImageForFingerprint,
    addImage,
    addLine,
    addInk,
    addLink,
    hydrateObjects,
    addNote,
    addHighlight,
    addUnderline,
    addStrikeout,
    addMarkupInk,
    addRedact,
    addMany,
    transformSelection,
    updateRect,
    updateObject,
    remove,
    select,
    clearSelection,
    beginGesture,
    endGesture,
    undo,
    redo,
    reset,
    reorder,
    placeLayer,
    alignSelected,
    nudgeSelected,
  };
}

export type EditSession = ReturnType<typeof useEditSession>;
