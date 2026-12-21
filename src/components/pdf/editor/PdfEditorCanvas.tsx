/**
 * Reusable visual PDF editor canvas.
 * Renders a page, hosts an SVG draft overlay, object list, zoom/page chrome.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Icon } from "@/components/ui/Icon";
import { useCanvasActions } from "./useCanvasActions";
import { Spinner } from "@/components/ui/Spinner";
import { Alert } from "@/components/ui/Alert";
import { useToast } from "@/components/ui/Toast";
import { copyPdfPicture, measureCopiedText, listPdfAnnots, pagePdf, pickImageFile, previewImage } from "@/lib/tauriCommands";
import { toAppError } from "@/lib/types";
import { base64ToBytes } from "@/lib/pdfjs";
import type { EditObject, FormField, Point, ShapeStyle } from "@/lib/editor";
import type { ListedMarkup } from "@/lib/types";
import type { TextStamp } from "@/lib/editor/sourceText";
import { UI } from "@/lib/editor/sourceTextCopy";
import type { TextSources } from "@/features/edit-pdf/useTextSources";
import {
  isAlignableObject,
  isClosedShapeObject,
  makeMapping,
  pdfRectToViewport,
  placeImagePdfRect,
  previewSignature,
  rgbToHex,
  selectedIdsOnPage,
  stageJustify,
} from "@/lib/editor";
import { PageSurface, type PageLayout } from "./PageSurface";
import { EditorOverlay, type EditorTool } from "./EditorOverlay";
import { FormFieldsOverlay } from "./FormFieldsOverlay";
import { withinVectorBudget } from "@/lib/editor/vectorPath";
import { materializeArtwork } from "@/lib/editor/artworkClipboard";
import { copyOverlays, pasteOverlays, type OverlayClipboard } from "@/lib/editor/overlayClipboard";
import { MixedLayerPanel } from "./sourceText/MixedLayerPanel";
import { useMixedLayers } from "./sourceText/useMixedLayers";
import { isStackable, layerStack } from "@/lib/editor/layerOrder";
import { NativePaintLayer, NativePaintPanel } from "./sourceText/NativePaint";
import { LayerActions } from "./sourceText/LayerActions";
import { ObjectList } from "./ObjectList";
import { ObjectInspector, type ColorPickTarget } from "./ObjectInspector";
import type { SHAPE_TOOLS } from "./ShapePicker";
import type { EditSession } from "./useEditSession";
import { DEFAULT_EDITOR_TOOL, EditorToolbar, editorShortcut } from "./EditorToolbar";
import {
  PreviewStatusChip,
  SourceTextBanners,
  SourceTextMode,
  useSourceTextPage,
  type SourceTextGuard,
  type TextRequest,
} from "./sourceText/SourceTextMode";
import { addedKey } from "@/lib/editor/canvasLayout";
import { SourceLayers } from "./sourceText/SourceLayers";
import { useSourceCanvas } from "./sourceText/useSourceCanvas";
import { PictureCropOverlay } from "./sourceText/PictureCropOverlay";
import { nodeTarget, useVectorNodes } from "./VectorNodes";

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const STEP = 0.25;

function newObjectId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `obj-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/** Inside the Edit text layer, the image layer, inline editor, format bar or reason popover. */
function inSourceText(t: EventTarget | null): boolean {
  return t instanceof Element && !!t.closest("[data-source-text], [data-source-image]");
}

function isTextEntryTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!el.isContentEditable;
}

/** What the canvas needs for Edit text (owned by `EditPdfPage`). */
export interface CanvasTextProps {
  sources: TextSources;
  /** Display name of `sourcePath`. */
  fileName: string;
  /** The shown source page is listed more than once. */
  duplicatePage: boolean;
  guardRef: { current: SourceTextGuard | null }; // the open line edit, so Save can finish it first
}

export function PdfEditorCanvas({
  sourcePath,
  sourcePage,
  pageIndex,
  pageCount,
  session,
  onPageChange,
  formFields = [],
  formValues = {},
  onFormChange,
  text,
}: {
  sourcePath: string;
  /** 1-based page number inside `sourcePath` (pagePdf). */
  sourcePage: number;
  /** 0-based index in the combined editor session. */
  pageIndex: number;
  pageCount: number;
  session: EditSession;
  onPageChange?: (pageIndex: number) => void;
  formFields?: FormField[];
  formValues?: Record<string, string>;
  onFormChange?: (name: string, value: string) => void;
  text: CanvasTextProps;
}) {
  const { toast } = useToast();
  const [zoom, setZoom] = useState(1);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // PDF.js paints into a buffer before swapping canvases. Switch the SVG ink
  // off on that same frame, not when the PDF request is first submitted.
  const [layout, setLayout] = useState<(PageLayout & { baked?: ReadonlySet<string> }) | null>(null);
  const [tool, setTool] = useState<EditorTool>(DEFAULT_EDITOR_TOOL);
  /** Show original is on for one set of changes; a commit, restore or undo turns it off. */
  const [originalFor, setOriginalFor] = useState<string | null>(null);
  const [modeDismissed, setModeDismissed] = useState(false);
  const [textRequest, setTextRequest] = useState<TextRequest | null>(null);
  const textGuard = text.guardRef;
  const [spacePan, setSpacePan] = useState(false);
  const [panning, setPanning] = useState(false);
  const [shapeOpen, setShapeOpen] = useState(false);
  const [lastShape, setLastShape] = useState<(typeof SHAPE_TOOLS)[number]["id"]>("rect");
  const [surfaceKey, setSurfaceKey] = useState(0);
  const [fitWidth, setFitWidth] = useState(640);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [colorPick, setColorPick] = useState<ColorPickTarget | null>(null);
  const [markupAuthor, setMarkupAuthor] = useState("");
  const [leftovers, setLeftovers] = useState<ListedMarkup[]>([]);
  const [pickCursor, setPickCursor] = useState<{ x: number; y: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pageCanvasRef = useRef<HTMLCanvasElement>(null);
  const panRef = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  const clipboardRef = useRef<OverlayClipboard | null>(null);
  const pasteGen = useRef(new Map<number, number>());
  const [canPaste, setCanPaste] = useState(false);
  const lastShapeStyle = useRef<ShapeStyle>({
    fill: "none",
    stroke: "#111827",
    strokeWidth: 1.5,
    opacity: 1,
  });
  const st = useSourceTextPage({
    objects: session.objects,
    path: sourcePath,
    fileName: text.fileName,
    sourcePage,
    pageIndex,
    sources: text.sources,
    active: tool === "editText",
    inspect: true,
    duplicate: text.duplicatePage,
  });
  const hasSourceChanges = !!st.hasLayerSlots || !!st.paint || st.objects.length > 0 || st.images.length > 0;
  const model = st.pageText.page;
  const viewKey = JSON.stringify([sourcePath, sourcePage]);
  const [earlyView, setEarlyView] = useState<{ key: string; failed: boolean } | null>(null);
  const early = earlyView?.key === viewKey ? earlyView : null;
  const inspecting = !early && !model && !st.staleFingerprint && !st.problem && st.source?.status !== "error";
  // Keep an early render on screen when analysis finishes. Only retry a large catalog
  // as a compact extraction once the inspector has ruled out hidden PDF layers.
  const keepLayers = (early && !early.failed) || (model?.hasOptionalContent ?? true);
  const textSig = previewSignature(st.objects, st.images, st.paint?.artwork);
  const original = st.canShowOriginal && originalFor === textSig;
  const [ordering, setOrdering] = useState(false);
  const canvas = useSourceCanvas(st, session, tool === "select", original, textGuard, newObjectId, ordering);
  const order = useMixedLayers(st, session, canvas, newObjectId, tool === "select", ordering, setOrdering);
  const unified = order.layers.length > 0;
  const rulesOnly = unified && canvas.blocks.length > 0 &&
    order.layers.every((l) => l.native && !l.native.members?.length);
  const { artwork } = canvas;
  useLayoutEffect(() => {
    // The current page can change without a toolbar action (navigation, redo).
    if ((st.paint || st.hasLayerSlots) && tool === "redact") setTool("select");
    if (artwork.active) {
      setEditingTextId(null);
      setColorPick(null);
    }
  }, [tool, st.paint, st.hasLayerSlots, artwork.active]);
  const { protectedObject, protectedKey, isHidden } = canvas.view;
  const pageObjects = useMemo(
    () => session.objects.filter((o) => o.pageIndex === pageIndex && o.kind !== "sourcePaint").map((o) =>
      protectedObject(o) && !o.locked ? { ...o, locked: true } : o),
    [pageIndex, session.objects, protectedObject],
  );
  const pageSelectedIds = useMemo(() => {
    const ids = selectedIdsOnPage(session.objects, session.selectedIds, pageIndex);
    return pageObjects.some((o) => protectedObject(o) && ids.includes(o.id)) ? [] : ids;
  }, [pageObjects, pageIndex, session.objects, session.selectedIds, protectedObject]);
  const canAlign = !!layout && pageObjects.some((o) => pageSelectedIds.includes(o.id) && isAlignableObject(o));
  const stack = useMemo(() => layerStack(pageObjects, session.document.groups, isHidden),
    [pageObjects, session.document.groups, isHidden]);
  useLayoutEffect(() => {
    if (editingTextId && protectedKey(addedKey(editingTextId))) setEditingTextId(null);
  }, [editingTextId, protectedKey]);
  const paragraphRequest = useRef<{ runId: string; viewKey: string; pageIndex: number; hit?: Point } | null>(null);
  const openParagraph = useCallback((runId: string, hit?: Point) => {
    paragraphRequest.current = { runId, viewKey, pageIndex, hit };
    setOriginalFor(null);
    setTool("select");
  }, [viewKey, pageIndex]);
  useLayoutEffect(() => {
    const request = paragraphRequest.current;
    if (!request || tool !== "select") return;
    paragraphRequest.current = null;
    if (request.viewKey !== viewKey || request.pageIndex !== pageIndex) return;
    const block = canvas.blocks.find((b) => b.kind === "text" &&
      b.lines.some(({ run }) => run.id === request.runId));
    if (block) canvas.edit(block, undefined, request.hit, request.runId);
  }, [canvas, tool, viewKey, pageIndex]);
  const arranging = tool === "select" && !original && canvas.chosen.length > 0;
  const mixed = arranging && canvas.selected.length > 0 && canvas.selected.length < canvas.chosen.length;
  const toggleOriginal = useCallback(() => {
    if (!canvas.frozen) setOriginalFor((at) => (at === textSig ? null : textSig));
  }, [canvas.frozen, textSig]);
  const live = canvas.projection.display ?? canvas.live;
  const displayedPreview = order.proof?.bytes ?? canvas.projection.retained ?? (live ? live.bytes : st.preview.bytes);
  const surfaceBytes = bytes && (original || !displayedPreview ? bytes : displayedPreview);
  // Both hit layers must wait for the same pixels that PageSurface will
  // paint, including ordered artwork and temporary hidden-layer projections.
  const waiting = artwork.pending || canvas.pending || order.refreshing || canvas.projection.pending ||
    st.preview.status === "pending";
  const target = order.error || canvas.error || canvas.projection.error ||
    st.preview.status === "error" || st.preview.status === "unavailable"
    ? undefined : waiting ? null : surfaceBytes ?? undefined;
  const overlayLayout = useMemo(() => layout && { ...layout, target }, [layout, target]);
  const pageError = order.error || (!canvas.draft && !artwork.active && canvas.error);

  useEffect(() => {
    setEditingTextId(null);
    setColorPick(null);
    setPickCursor(null);
    setOriginalFor(null);
    setTextRequest(null);
  }, [pageIndex]);

  /** An open line edit must finish (or stay, with its message) before the page or tool changes. */
  const finishTextEdit = async (): Promise<boolean> => {
    const guard = textGuard.current;
    if (!guard?.isEditing() || (await guard.tryClose())) return true;
    toast({ title: UI.navBlocked, variant: "error" });
    return false;
  };

  const requestTool = async (next: EditorTool) => {
    if ((st.paint || st.hasLayerSlots) && next === "redact") {
      toast({ title: "Save and reopen the PDF before redacting this page." });
      return;
    }
    if (next !== tool && (await finishTextEdit())) setTool(next);
  };

  /** Switch to Edit text and focus (or open) one line, from the sidebar or inspector. */
  const showTextLine = (runId: string, open: boolean) => {
    if (canvas.frozen || protectedKey(runId)) return;
    setTool("editText");
    setTextRequest((r) => ({ runId, open, tick: (r?.tick ?? 0) + 1 }));
  };

  /** A drawn object is placed: back to Select. */
  const thenSelect = <A extends unknown[]>(place: (...args: A) => void) => (...args: A) => {
    place(...args);
    setTool("select");
  };

  const addTextHere = (stamp: TextStamp) => {
    const id = session.addTextStamp(pageIndex, stamp.rect, stamp.fontSize);
    session.select([id]);
    setTool("text");
    setEditingTextId(id);
  };

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const style = getComputedStyle(el);
      const pad =
        (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      setFitWidth(Math.max(Math.floor(el.clientWidth - pad), 280));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loading, bytes]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    setBytes(null);
    setLayout(null);
    if (inspecting) {
      // Most inspections finish quickly. On large documents start rendering independently
      // and preserve the catalog so even hidden vector-only layers stay hidden.
      const timer = setTimeout(() => setEarlyView({ key: viewKey, failed: false }), 150);
      return () => clearTimeout(timer);
    }
    pagePdf(sourcePath, sourcePage, keepLayers)
      .then((b64) => {
        if (!active) return;
        if (!b64) {
          if (keepLayers) setEarlyView({ key: viewKey, failed: true });
          setLoadError("Could not open this page.");
          setLoading(false);
          return;
        }
        const raw = base64ToBytes(b64);
        setBytes(raw.slice());
        setSurfaceKey((k) => k + 1);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (!active) return;
        const msg = e instanceof Error ? e.message : "Could not load this page.";
        setLoadError(msg);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [sourcePath, sourcePage, viewKey, keepLayers, inspecting]);

  useEffect(() => {
    let active = true;
    listPdfAnnots(sourcePath)
      .then((items) => {
        if (active) setLeftovers(items);
      })
      .catch(() => {
        if (active) setLeftovers([]);
      });
    return () => {
      active = false;
    };
  }, [sourcePath]);

  const clampZoom = (z: number) =>
    Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(z * 100) / 100));

  const setZoomSafe = (next: number | ((z: number) => number)) => {
    setZoom((prev) => {
      const z = typeof next === "function" ? next(prev) : next;
      return clampZoom(z);
    });
  };

  const go = async (delta: number) => {
    if (!onPageChange) return;
    const next = Math.min(pageCount - 1, Math.max(0, pageIndex + delta));
    if (next !== pageIndex && (await finishTextEdit())) onPageChange(next);
  };

  const insertion = useRef(0);
  useLayoutEffect(() => () => { insertion.current++; }, [pageIndex, sourcePath, sourcePage]);
  const placeImage = async (atCss?: { x: number; y: number }) => {
    if (!layout) return;
    const ticket = ++insertion.current;
    try {
      const path = await pickImageFile();
      if (!path || ticket !== insertion.current) return;
      const preview = await previewImage(path);
      if (ticket !== insertion.current) return;
      const rect = placeImagePdfRect(
        layout.geometry,
        layout.cssWidth,
        layout.cssHeight,
        preview.width,
        preview.height,
        atCss,
      );
      canvas.clear();
      session.addImage(pageIndex, rect, path, preview.dataUrl, preview.sha256);
      setTool("select");
    } catch (e) {
      if (ticket !== insertion.current) return;
      const err = toAppError(e);
      toast({ title: err.title, description: err.message, variant: "error" });
    }
  };

  const copiedSelection = useMemo(() => {
    if (!layout || layout.geometry.pageIndex !== pageIndex || artwork.active || original ||
        canvas.frozen || mixed || !pageSelectedIds.length) return null;
    const ids = new Set(pageSelectedIds);
    const objects = session.objects.filter((o) => ids.has(o.id) && o.pageIndex === pageIndex);
    if (objects.length !== ids.size || objects.some(protectedObject)) return null;
    return copyOverlays(objects, layout.geometry, session.document.groups);
  }, [pageSelectedIds, layout, pageIndex, session.objects, session.document.groups,
    artwork.active, original, canvas.frozen, mixed, protectedObject]);

  const copyEpoch = useRef(0);
  const [copying, setCopying] = useState(false);
  const selectionKey = JSON.stringify(artwork.active ? artwork.selection : canvas.keys);
  useLayoutEffect(() => {
    setCopying(false);
    return () => { copyEpoch.current++; };
  }, [viewKey, pageIndex, st.fingerprint, original, tool, artwork.active, selectionKey, session.document, canvas.frozen]);
  const canCopy = !!copiedSelection || !!(canvas.copyPlan && st.fingerprint && layout &&
    layout.geometry.pageIndex === pageIndex && !copying);

  const placeCopy = useCallback((clip: OverlayClipboard, duplicate = false) => {
    if (!layout || layout.geometry.pageIndex !== pageIndex || original || canvas.frozen) return;
    const generation = duplicate ? 1 : (pasteGen.current.get(pageIndex) ?? 0) + 1;
    const pasted = pasteOverlays(clip, layout.geometry, newObjectId, generation);
    if (!pasted) {
      toast({ title: "Cannot paste here", description: "The entire selection must fit on the destination page.", variant: "error" });
      return;
    }
    if (!withinVectorBudget(session.objects, pasted.objects)) {
      toast({ title: "Too many vector details", description: "Copy fewer paths or simplify this selection.", variant: "error" });
      return;
    }
    if (artwork.active) artwork.setActive(false);
    canvas.clear();
    setTool("select");
    if (!duplicate) pasteGen.current.set(pageIndex, generation);
    session.addMany(pasted.objects, pasted.groups);
    rootRef.current?.focus({ preventScroll: true });
  }, [session, pageIndex, layout, original, canvas.frozen, canvas.clear, artwork, toast]);

  const pasteClipboard = useCallback(() => {
    if (!copying && clipboardRef.current) placeCopy(clipboardRef.current);
  }, [copying, placeCopy]);

  const copySelection = useCallback(async (duplicate = false) => {
    if (!canCopy || !layout) return;
    const ticket = ++copyEpoch.current;
    const current = () => copyEpoch.current === ticket;
    const accept = (clip: OverlayClipboard) => {
      if (duplicate) return placeCopy(clip, true);
      clipboardRef.current = clip;
      pasteGen.current.clear();
      setCanPaste(true);
    };
    if (copiedSelection) return accept(copiedSelection);
    const plan = canvas.copyPlan, fingerprint = st.fingerprint;
    if (!plan || !fingerprint) return;
    if (!duplicate) {
      clipboardRef.current = null;
      setCanPaste(false);
    }
    setCopying(true);
    try {
      const clip = await materializeArtwork(plan, layout.geometry, {
        measure: measureCopiedText, preview: previewImage, current,
        extract: (locator) => copyPdfPicture(st.path, fingerprint, st.sourcePageIndex, locator),
      });
      if (!current()) return;
      if (!clip) throw new Error("This selection cannot be copied intact.");
      accept(clip);
      if (plan.lines.length) toast({ title: "Copied as editable layers", description: "New text boxes use the editor font." });
    } catch (error) {
      if (!current()) return;
      toast({ title: "Cannot copy this selection", variant: "error",
        description: error instanceof Error ? error.message : toAppError(error).message });
    } finally {
      if (current()) setCopying(false);
    }
  }, [canCopy, layout, copiedSelection, placeCopy, canvas.copyPlan, st.fingerprint, st.path, st.sourcePageIndex, toast]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (isTextEntryTarget(t)) return;
      if (!root.contains(t) && document.activeElement && !root.contains(document.activeElement)) {
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      if (canvas.frozen) {
        if (e.key === "Escape") canvas.cancel();
        if (canvas.crop && e.key === "Enter" && !t?.closest?.("button")) {
          e.preventDefault();
          if (!e.repeat) void canvas.finish();
        }
        return;
      }
      if (artwork.active && e.key === "Escape") {
        if (artwork.selected) artwork.select(null);
        else artwork.setActive(false);
        return;
      }
      if (artwork.active && mod && e.key.toLowerCase() === "g" && !e.altKey) {
        e.preventDefault();
        if (!e.repeat) artwork.group?.(e.shiftKey);
        return;
      }
      if (artwork.active && (!mod || !/^[zycdv]$/i.test(e.key))) return;
      if (arranging && canvas.picture && (e.key === "Delete" || e.key === "Backspace")) {
        e.preventDefault();
        if (!e.repeat) void canvas.removePicture();
        return;
      }
      if (arranging && mod && e.key.toLowerCase() === "g" && !e.altKey) {
        e.preventDefault();
        if (!e.repeat) canvas.group(e.shiftKey);
        return;
      }
      if (arranging && layout && /^Arrow(Left|Right|Up|Down)$/.test(e.key)) {
        e.preventDefault();
        void canvas.nudge(canvas.chosen, e.key, e.shiftKey ? 10 : 1, layout.geometry);
        return;
      }
      // Copy/delete of a mixed selection must never silently affect just the added objects.
      if (mixed && ((!canCopy && mod && /^(c|d)$/i.test(e.key)) || e.key === "Delete" || e.key === "Backspace")) {
        e.preventDefault();
        return;
      }
      if (arranging && e.key === "Escape") {
        e.preventDefault();
        canvas.pick([]);
        root.focus({ preventScroll: true });
        return;
      }
      const shortcut = t?.closest?.(".st-editor, .st-popover") ? null : editorShortcut(e, st.canShowOriginal);
      if (shortcut) {
        e.preventDefault();
        if (shortcut.kind === "tool") void requestTool(shortcut.tool);
        else toggleOriginal();
        return;
      }
      if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        session.undo();
        return;
      }
      if (mod && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) {
        e.preventDefault();
        session.redo();
        return;
      }
      // Bare shortcuts only: Shift or Alt variants (paste as plain text…) belong to the system.
      const bare = !e.shiftKey && !e.altKey;
      if (mod && bare && e.key.toLowerCase() === "c") {
        if (!canCopy) return;
        e.preventDefault();
        if (!e.repeat) void copySelection();
        return;
      }
      if (mod && bare && e.key.toLowerCase() === "v") {
        if (!clipboardRef.current) return;
        e.preventDefault();
        pasteClipboard();
        return;
      }
      if (mod && bare && e.key.toLowerCase() === "d") {
        if (!canCopy) return;
        e.preventDefault();
        if (!e.repeat) void copySelection(true);
        return;
      }
      // The Edit text layer owns arrows, Enter, Delete and Esc while it has focus.
      if (inSourceText(t) && /^(Arrow|Enter$|Escape$|Delete$|Backspace$|Home$|End$|Page)/.test(e.key)) return;
      if (e.key === "Escape") {
        if (shapeOpen) {
          setShapeOpen(false);
          return;
        }
        if (colorPick) {
          setColorPick(null);
          setPickCursor(null);
          return;
        }
        session.clearSelection();
        canvas.clear();
        setEditingTextId(null);
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        if (pageSelectedIds.length === 0) return;
        e.preventDefault();
        session.remove(pageSelectedIds);
        return;
      }
      if (pageSelectedIds.length === 0) return;
      const step = e.shiftKey ? 10 : 1;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        session.nudgeSelected(-step, 0, pageIndex);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        session.nudgeSelected(step, 0, pageIndex);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        session.nudgeSelected(0, step, pageIndex);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        session.nudgeSelected(0, -step, pageIndex);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [session, colorPick, canCopy, copySelection, pageIndex, pageSelectedIds, pasteClipboard, shapeOpen,
    st.canShowOriginal, requestTool, toggleOriginal, canvas, arranging, layout, mixed]);

  useEffect(() => {
    const stopSpacePan = () => {
      setSpacePan(false);
      panRef.current = null;
      setPanning(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space" && e.key !== " ") return;
      if (isTextEntryTarget(e.target) || isTextEntryTarget(document.activeElement)) return;
      // Space activates a focused line or button of Edit text; it never pans there.
      if (inSourceText(e.target) || inSourceText(document.activeElement)) return;
      const ae = document.activeElement;
      const root = rootRef.current;
      const stage = stageRef.current;
      // Only when the editor shell or the page stage is focused — not toolbar buttons.
      if (ae !== root && !(ae instanceof Node && !!stage?.contains(ae))) return;
      e.preventDefault();
      if (e.repeat) return;
      setSpacePan(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== "Space" && e.key !== " ") return;
      stopSpacePan();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", stopSpacePan);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", stopSpacePan);
    };
  }, []);

  const selected = mixed ? null : pageObjects.find((object) => object.id === pageSelectedIds[0]) ?? null;
  const layer = selected && stack.get(selected.id);
  const layerObjects = pageObjects.filter(
    (object) => object.kind !== "sourceText" && object.kind !== "sourceImage" && (!unified || !isStackable(object)),
  );
  const panMode = !colorPick && (tool === "hand" || spacePan);
  const nodes = useVectorNodes(tool === "select" && !original && !mixed && !colorPick &&
    (!canvas.frozen || artwork.pending) && (artwork.active || (pageSelectedIds.length === 1 && !canvas.canUngroup))
      ? nodeTarget(artwork, selected, session.objects, session.updateObject) : null, layout);

  const onStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // The inline editor and the reason popover keep their own focus.
    if (!inSourceText(e.target)) rootRef.current?.focus({ preventScroll: true });
    if (!panMode) return;
    if (e.button !== 0) return;
    const el = stageRef.current;
    if (!el) return;
    panRef.current = { x: e.clientX, y: e.clientY, sl: el.scrollLeft, st: el.scrollTop };
    setPanning(true);
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* capture is best-effort */
    }
    e.preventDefault();
  };

  const onStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = stageRef.current;
    const drag = panRef.current;
    if (!el || !drag) return;
    el.scrollLeft = drag.sl - (e.clientX - drag.x);
    el.scrollTop = drag.st - (e.clientY - drag.y);
  };

  const onStagePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!panRef.current) return;
    panRef.current = null;
    setPanning(false);
    const el = stageRef.current;
    if (el?.hasPointerCapture(e.pointerId)) {
      try {
        el.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }
  };

  const applyPickedColor = (hex: string) => {
    if (!selected || !colorPick) return;
    if (colorPick === "color") session.updateObject(selected.id, { color: hex } as Partial<EditObject>);
    else if (colorPick === "fill") session.updateObject(selected.id, { fill: hex } as Partial<EditObject>);
    else session.updateObject(selected.id, { stroke: hex } as Partial<EditObject>);
    setColorPick(null);
    setPickCursor(null);
  };

  const samplePageColor = (css: { x: number; y: number }) => {
    const canvas = pageCanvasRef.current;
    if (!canvas || canvas.width < 1 || canvas.height < 1) return;
    const scaleX = canvas.width / Math.max(canvas.clientWidth, 1);
    const scaleY = canvas.height / Math.max(canvas.clientHeight, 1);
    const x = Math.min(canvas.width - 1, Math.max(0, Math.floor(css.x * scaleX)));
    const y = Math.min(canvas.height - 1, Math.max(0, Math.floor(css.y * scaleY)));
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    const data = ctx.getImageData(x, y, 1, 1).data;
    applyPickedColor(rgbToHex(data[0], data[1], data[2]));
  };

  const actions = useCanvasActions({
    canvas, layout, order, session, stack, page: viewKey, hasLayerSlots: !!st.hasLayerSlots,
    enabled: tool === "select" && !panMode && !colorPick && !editingTextId && !nodes.active && !loading,
    canCopy, canPaste: canPaste && !copying && layout?.geometry.pageIndex === pageIndex,
    copy: copySelection, paste: pasteClipboard, editText: setEditingTextId,
  });
  return (
    <div className="pdf-editor" ref={rootRef} tabIndex={0} {...actions.events}>
      {actions.menu}
      {tool === "redact" && (
        <div className="pdf-editor__redact-note">
          <Alert variant="info">
            Redaction permanently removes content on Save. Only pages with a
            redaction region become images; text on those pages will not stay
            selectable.
            {hasSourceChanges && ` ${UI.redactionConflict}`}
          </Alert>
        </div>
      )}
      <EditorToolbar
        tool={tool}
        onTool={(next) => void requestTool(next)}
        onImage={() => void finishTextEdit().then((ok) => (ok ? placeImage() : undefined))}
        shapeOpen={shapeOpen}
        onShapeOpenChange={setShapeOpen}
        lastShape={lastShape}
        onPickShape={(id) => {
          setLastShape(id);
          void requestTool(id);
        }}
        history={{
          canUndo: session.canUndo && !canvas.frozen,
          canRedo: session.canRedo && !canvas.frozen,
          onUndo: session.undo,
          onRedo: session.redo,
          canCopy,
          onCopy: () => void copySelection(),
          onDuplicate: () => void copySelection(true),
          canPaste: canPaste && !copying && !canvas.frozen && !original && layout?.geometry.pageIndex === pageIndex,
          onPaste: pasteClipboard,
        }}
        showOriginal={{ visible: st.canShowOriginal && !canvas.frozen, pressed: original, onToggle: toggleOriginal }}
        align={{
          canAlign: !artwork.active && !canvas.frozen && (arranging ? !!layout && !canvas.blocked : canAlign),
          onAlign: (command) => {
            if (!layout) return;
            if (arranging) void canvas.arrange(command, layout.geometry);
            else session.alignSelected(command, pageIndex, layout.geometry);
          },
        }}
        zoom={zoom}
        onZoom={(step) => setZoomSafe(step === 0 ? 1 : (z) => z + step * STEP)}
        pageIndex={pageIndex}
        pageCount={pageCount}
        onPage={(delta) => void go(delta)}
      />

      <div className="pdf-editor__body">
        <aside className="pdf-editor__sidebar">
          {nodes.inspector}
          {tool === "select" && !canvas.draft && !canvas.crop &&
            <>
              {rulesOnly && <div className="sc-modes studio-views" role="group" aria-label="Layer view">
                <button type="button" aria-pressed={!artwork.active} disabled={canvas.frozen}
                  onClick={() => artwork.setActive(false)}>Content</button>
                <button type="button" aria-pressed={artwork.active} disabled={canvas.frozen || !!artwork.blocker}
                  title={artwork.blocker} onClick={() => artwork.setActive(true)}>Artwork ({order.layers.length})</button>
              </div>}
              {unified && (!rulesOnly || artwork.active) && <MixedLayerPanel order={order} canvas={canvas} session={session} pageIndex={pageIndex} />}
              <NativePaintPanel tabbed={rulesOnly} unified={unified} paint={artwork} layout={layout} />
            </>}
          {tool === "select" && !artwork.active && (
            <SourceLayers unified={unified && !rulesOnly} key={`${sourcePath}:${pageIndex}`} canvas={canvas} page={st} layout={layout}
              sheet={pageCanvasRef.current?.parentElement} onLine={(id) => showTextLine(id, true)} />
          )}
          {!artwork.active && (tool !== "select" || (!canvas.draft && layerObjects.length > 0)) && <>
            <div className="pdf-editor__sidebar-title">{unified ? "Annotations & links" : tool === "select" ? "Added objects" : "Objects"}</div>
            <fieldset className="sc-overlays" disabled={canvas.frozen || original}>
              <ObjectList
                objects={tool === "select" ? layerObjects : pageObjects.filter((o) => o.kind !== "sourceImage" &&
                  !(o.kind === "sourceText" && protectedObject(o)))}
                groups={session.document.groups}
                isHidden={isHidden}
                renderActions={tool === "select" ? (o) => <LayerActions canvas={canvas} itemKey={addedKey(o.id)}
                  label={o.kind === "text" ? o.content || "text" : o.kind} /> : undefined}
                onPlace={tool === "select" && !original && !canvas.frozen ? session.placeLayer : undefined}
                selectedIds={pageSelectedIds}
                onPick={tool === "select" && !original ? (id, add) => canvas.toggle(addedKey(id), add) : undefined}
                hideDelete={mixed || canvas.canUngroup}
                onSelect={(ids) => {
                  canvas.clear();
                  session.select(ids);
                  const picked = ids.length === 1 ? pageObjects.find((o) => o.id === ids[0]) : undefined;
                  if (picked?.kind === "sourceText") showTextLine(picked.runId, false);
                }}
                onDelete={(ids) => {
                  if (!pageObjects.some((o) => ids.includes(o.id) && protectedObject(o))) session.remove(ids);
                }}
              />
            </fieldset>
          </>}
          {leftovers.filter((a) => a.pageIndex === sourcePage - 1).length > 0 && (
            <div className="pdf-editor__leftovers" style={{ marginTop: 12 }}>
              <div className="pdf-editor__sidebar-title">Existing annotations</div>
              <ul className="pdf-editor__object-list" aria-label="Existing annotations">
                {leftovers
                  .filter((a) => a.pageIndex === sourcePage - 1)
                  .map((a, i) => (
                    <li key={`${a.subtype}-${i}`} className="muted" style={{ fontSize: 12.5 }}>
                      {a.subtype}
                      {a.contents ? `: ${a.contents.slice(0, 24)}` : ""}
                      {a.author ? ` · ${a.author}` : ""}
                    </li>
                  ))}
              </ul>
            </div>
          )}
          {["note", "highlight", "underline", "strikeout", "markupInk"].includes(tool) && (
            <label className="field__label" style={{ marginTop: 10 }}>
              Annotation author
              <input className="input" type="text" value={markupAuthor} placeholder="Author"
                onChange={(e) => setMarkupAuthor(e.target.value)} />
            </label>
          )}
          {!artwork.active && selected && pageSelectedIds.length > 1 && (
            <div className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>
              {pageSelectedIds.length} selected — drag to move together
            </div>
          )}
          {!artwork.active && selected && pageSelectedIds.length === 1 && !canvas.frozen && !mixed && !canvas.canUngroup && (
            <ObjectInspector
              obj={selected}
              hideSize={canvas.picture?.kind === "placed"}
              picking={colorPick}
              pageCount={pageCount}
              layerIndex={layer?.rank ?? 0}
              layerCount={layer?.count ?? 0}
              onChange={(patch) => {
                session.updateObject(selected.id, patch);
                if (isClosedShapeObject(selected)) {
                  lastShapeStyle.current = { ...lastShapeStyle.current, ...patch };
                }
              }}
              onPickFromPage={(target) => {
                setColorPick((cur) => (cur === target ? null : target));
                setPickCursor(null);
              }}
              onReorder={!unified && !st.hasLayerSlots && layer?.movable && !original ? (dir) => session.reorder(selected.id, dir) : undefined}
              sourceText={
                selected.kind === "sourceText"
                  ? {
                      run: st.pageText.page?.runs.find((r) => r.id === selected.runId) ?? null,
                      fonts: st.fonts,
                      onEditLine: () => showTextLine(selected.runId, true),
                      onRestore: () => session.revertSourceText(selected.id),
                    }
                  : undefined
              }
            />
          )}
        </aside>

        <div className="pdf-editor__main">
          {actions.quick}
          {pageError ? <div className="sc-error sc-check--floating" role="alert">{pageError}</div> :
            (canvas.pending || (order.refreshing && !ordering)) && (
            <div className="sc-check sc-check--floating" role="status">
              <Spinner />{canvas.pending ? "Checking PDF changes…" : "Updating layer preview…"}
            </div>
          )}
          <SourceTextBanners
            page={st}
            onRemoveStale={(fingerprint) => {
              session.removeSourceTextForFingerprint(fingerprint);
              session.removeSourceImageForFingerprint(fingerprint);
            }}
            modeDismissed={modeDismissed}
            onDismissMode={() => setModeDismissed(true)}
          />
          <div
            className={`pdf-editor__stage${colorPick ? " is-eyedrop" : ""}${panMode ? " is-hand" : ""}${panning ? " is-panning" : ""}${stageJustify(layout?.cssWidth ?? 0, fitWidth) === "start" ? " is-start" : ""}`}
            ref={stageRef}
            onPointerDown={onStagePointerDown}
            onPointerMove={onStagePointerMove}
            onPointerUp={onStagePointerUp}
            onPointerCancel={onStagePointerUp}
          >
            {loading && (
              <div className="pdf-editor__status">
                <Spinner /> Loading page…
              </div>
            )}
            {loadError && <Alert variant="danger">{loadError}</Alert>}
            {colorPick && (
              <div className="muted" style={{ fontSize: 12.5, padding: "8px 12px 0" }}>
                Click the page to sample a color · Esc cancels
              </div>
            )}
            {bytes && !loadError && (
              <div
                className="pdf-editor__page-wrap"
                style={
                  layout
                    ? { width: layout.cssWidth, height: layout.cssHeight }
                    : { width: fitWidth, minHeight: 200 }
                }
              >
                <PageSurface
                  key={`${sourcePath}:${sourcePage}:${surfaceKey}`}
                  bytes={surfaceBytes ?? bytes}
                  zoom={zoom}
                  fitWidth={fitWidth}
                  pageIndex={pageIndex}
                  canvasRef={pageCanvasRef}
                  onLayout={(next) => setLayout({
                    ...next, baked: next.painted === order.proof?.bytes ? order.proof?.ids : undefined,
                  })}
                  onFail={(reason) => setLoadError(reason ?? "Could not render this page.")}
                />
                {layout && onFormChange && (
                  <FormFieldsOverlay
                    layout={layout}
                    fields={formFields}
                    values={formValues}
                    sourcePage={sourcePage}
                    onChange={onFormChange}
                  />
                )}
                {overlayLayout && layout && (
                  <EditorOverlay
                    artwork={!nodes.active && <NativePaintLayer paint={artwork} layout={overlayLayout} inert={panMode || !!colorPick}
                      directLines={tool === "select" && !original && !canvas.frozen && !editingTextId}
                      surface={pageCanvasRef.current} proof={canvas.gesturePreview.display?.bytes} />}
                    baked={layout.baked}
                    layout={overlayLayout}
                    objects={original ? pageObjects : pageObjects.filter((o) => !isHidden(o))}
                    selectedIds={nodes.active ? [] : pageSelectedIds}
                    pageIndex={pageIndex}
                    tool={panMode || artwork.active || canvas.frozen ? "hand" : tool}
                    createStyle={lastShapeStyle.current}
                    pickColor={!!colorPick}
                    onPickColor={samplePageColor}
                    onPickHover={colorPick ? (p) => setPickCursor(p) : undefined}
                    onSelect={(ids) => { canvas.clear(); session.select(ids); }}
                    onClearSelection={() => { canvas.clear(); session.clearSelection(); }}
                    canvas={tool === "select" && !artwork.active && !original && !panMode && !colorPick ? canvas : undefined}
                    surface={pageCanvasRef.current}
                    onLeave={() => rootRef.current?.focus({ preventScroll: true })}
                    onBeginGesture={session.beginGesture}
                    onEndGesture={session.endGesture}
                    onUpdateRect={session.updateRect}
                    onUpdateRotate={(id, deg) => session.updateObject(id, { objectRotate: deg })}
                    onCreateShape={thenSelect((kind, rect, keepAspect) => session.addShape(kind, pageIndex, rect, lastShapeStyle.current, keepAspect))}
                    onCreateText={thenSelect((rect) => session.addText(pageIndex, rect))}
                    onCreateLink={thenSelect((rect) => session.addLink(pageIndex, rect))}
                    onCreateLine={(a, b) => {
                      session.addLine(pageIndex, a.x, a.y, b.x, b.y);
                      setLastShape("line");
                      setTool("select");
                    }}
                    onCreateInk={thenSelect((pts) => session.addInk(pageIndex, pts))}
                    onCreateNote={thenSelect((rect) => session.addNote(pageIndex, rect, markupAuthor))}
                    onCreateHighlight={thenSelect((rect) => session.addHighlight(pageIndex, rect, markupAuthor))}
                    onCreateUnderline={thenSelect((rect) => session.addUnderline(pageIndex, rect, markupAuthor))}
                    onCreateStrikeout={thenSelect((rect) => session.addStrikeout(pageIndex, rect, markupAuthor))}
                    onCreateMarkupInk={thenSelect((strokes) => session.addMarkupInk(pageIndex, strokes, markupAuthor))}
                    onCreateRedact={thenSelect((rect) => session.addRedact(pageIndex, rect))}
                    onRequestImage={(at) => void placeImage(at)}
                    onActivateText={(id) => setEditingTextId(id)}
                  />
                )}
                {!panMode && nodes.layer}
                {layout && tool === "select" && <PictureCropOverlay canvas={canvas} layout={layout} />}
                {layout && tool === "editText" && (
                  <SourceTextMode
                    isLayerLocked={protectedKey}
                    key={`${pageIndex}:${sourcePath}:${sourcePage}`}
                    page={st}
                    layout={layout}
                    session={session}
                    stage={stageRef.current}
                    inert={panMode}
                    guardRef={textGuard}
                    request={textRequest}
                    onRequestHandled={() => setTextRequest(null)}
                    onLeave={() => rootRef.current?.focus({ preventScroll: true })}
                    onAddTextHere={addTextHere}
                    onEditParagraph={openParagraph}
                  />
                )}
                {layout && !canvas.draft && <PreviewStatusChip page={st} showOriginal={original} />}
                {editingTextId && layout && (
                  <TextEditor
                    obj={pageObjects.find((object) => object.id === editingTextId)}
                    layout={layout}
                    onChange={(content) => session.updateObject(editingTextId, { content } as Partial<EditObject>)}
                    onClose={() => setEditingTextId(null)}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      {colorPick && pickCursor && (
        <div className="pdf-editor__pick-cursor" style={{ left: pickCursor.x, top: pickCursor.y }} aria-hidden>
          <Icon name="eyedropper" size={20} />
        </div>
      )}
    </div>
  );
}

function TextEditor({
  obj,
  layout,
  onChange,
  onClose,
}: {
  obj: EditObject | undefined;
  layout: PageLayout;
  onChange: (content: string) => void;
  onClose: () => void;
}) {
  if (!obj || obj.kind !== "text") return null;
  const mapping = makeMapping(layout.geometry, layout.cssWidth, layout.cssHeight);
  const css = pdfRectToViewport(obj.rect, mapping);
  const rot = obj.objectRotate ?? 0;
  return (
    <textarea
      className="pdf-editor__text-edit"
      style={{
        left: css.x,
        top: css.y,
        width: Math.max(css.w, 80),
        height: Math.max(css.h, 28),
        transform: rot ? `rotate(${rot}deg)` : undefined,
        transformOrigin: "center center",
      }}
      value={obj.content}
      autoFocus
      onChange={(e) => onChange(e.target.value)}
      onBlur={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    />
  );
}
