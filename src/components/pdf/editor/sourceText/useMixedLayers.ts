import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { base64ToBytes } from "@/lib/pdfjs";
import { previewLayerOrder } from "@/lib/tauriCommands";
import { toAppError } from "@/lib/types";
import { previewSignature, toImageEditIn, toTextEditIn, type EditObject } from "@/lib/editor";
import { toExportDocument } from "@/lib/editor/serialize";
import { isStackable, type LayerDir, type LayerPlacement } from "@/lib/editor/layerOrder";
import { mixedOrderObjects, mixedStack, planMixedOrder, type MixedInput } from "@/lib/editor/mixedLayers";
import { verifyBatch, type SourceBatch } from "@/lib/editor/sourceBatch";
import type { EditSession } from "../useEditSession";
import type { SourceTextPage } from "./SourceTextMode";
import { paintRecord } from "./useNativePaint";
import type { SourceCanvas } from "./useSourceCanvas";

type Source = Pick<SourceTextPage, "pageIndex" | "sourcePageIndex" | "path" | "fingerprint">;
type Move = LayerDir | LayerPlacement;

// Keep ordinary foreground layers live in SVG. Only ink interleaved with the
// original file needs to go back through the PDF renderer on each change.
export function layerProof(source: Source, objects: EditObject[], hidden?: (o: EditObject) => boolean,
  live?: SourceBatch) {
  const { pageIndex, sourcePageIndex, fingerprint, path } = source;
  if (!fingerprint) return null;
  const onPage = objects.filter((o) => o.pageIndex === pageIndex);
  const placed = onPage.filter((o) => o.layerSlot && isStackable(o) && !hidden?.(o));
  if (!placed.length) return null;
  const native = live ? [...live.texts, ...live.images] :
    onPage.filter((o) => o.kind === "sourceText" || o.kind === "sourceImage");
  const content = [...native, ...onPage.filter((o) => o.kind === "sourcePaint"), ...placed];
  const document = toExportDocument({ version: 1, selectedIds: [],
    objects: content.map((o) => ({ ...o, pageIndex: 0 })) });
  const key = JSON.stringify([path, sourcePageIndex, fingerprint, pageIndex, document]);
  const ids = new Set(placed.map((o) => o.id));
  return { key, ids, async render() {
    const result = await previewLayerOrder(path, sourcePageIndex, fingerprint, document);
    if (!result) throw new Error("Could not render the layer order.");
    return { key, ids, bytes: base64ToBytes(result) };
  } };
}

type Proof = Awaited<ReturnType<NonNullable<ReturnType<typeof layerProof>>["render"]>>;

export function useMixedLayers(page: SourceTextPage, session: EditSession, canvas: SourceCanvas,
  newId: () => string, enabled: boolean, ordering: boolean, setOrdering: (busy: boolean) => void) {
  const { path, fingerprint, pageIndex, sourcePageIndex, reportFault } = page;
  const { objects, document: { groups } } = session;
  const { artwork, view: { isHidden, protectedObject } } = canvas;
  const [proof, setProof] = useState<Proof | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [error, setError] = useState("");
  const current = useRef(objects);
  const ticket = useRef(0);
  const busy = useRef(false);
  const live = canvas.projection.display ?? canvas.live;
  const request = useMemo(() => !canvas.original && page.hasLayerSlots
    ? layerProof({ path, fingerprint, pageIndex, sourcePageIndex }, objects, isHidden, live?.batch) : null,
  [canvas.original, page.hasLayerSlots, path, fingerprint, pageIndex, sourcePageIndex, objects, isHidden, live?.batch]);
  const key = request?.key;
  const requestRef = useRef(request);
  useLayoutEffect(() => {
    current.current = objects;
    requestRef.current = request;
  });
  useLayoutEffect(() => {
    setOrdering(false);
    busy.current = false;
    setError("");
    setProof(null);
    setFailure(null);
    return () => { ticket.current++; };
  }, [path, fingerprint, pageIndex, sourcePageIndex, setOrdering]);

  // Do not restart a native render on focus/selection changes. A stale draft
  // must never arrive after undo, navigation, or a newer preflight.
  useEffect(() => {
    if (ordering || !key || proof?.key === key) return;
    let canceled = false;
    const handle = window.setTimeout(async () => {
      const job = requestRef.current;
      if (!job || job.key !== key || busy.current) return;
      try {
        const next = await job.render();
        if (!canceled && !busy.current && requestRef.current?.key === key) {
          setProof(next);
          setFailure(null);
        }
      } catch (err) {
        if (canceled || busy.current || requestRef.current?.key !== key) return;
        const fault = toAppError(err);
        reportFault(fault);
        setFailure({ key, message: err instanceof Error ? err.message : fault.message });
      }
    }, 110);
    return () => { canceled = true; clearTimeout(handle); };
  }, [key, ordering, proof?.key, reportFault]);

  const input = useMemo<MixedInput | null>(() => {
    if (!enabled || !fingerprint || !page.pageText.page || page.duplicate || canvas.original ||
      (!artwork.items.length && !objects.some((o) => o.pageIndex === pageIndex && isStackable(o))) ||
      objects.some((o) => o.pageIndex === pageIndex && o.kind === "redact")) return null;
    return { objects, groups, native: artwork.items, pageIndex, sourcePageIndex, sourceFingerprint: fingerprint,
      isLocked: protectedObject };
  }, [enabled, fingerprint, page.pageText.page, page.duplicate, canvas.original, objects, groups,
    artwork.items, pageIndex, sourcePageIndex, protectedObject]);
  const layers = useMemo(() => input ? mixedStack(input) : [], [input]);
  const disabled = canvas.frozen || ordering || !!artwork.blocker;
  async function move(id: string, dir: Move) {
    if (!input || disabled || busy.current || current.current !== input.objects) return;
    const plan = planMixedOrder(input, id, dir);
    if (!plan) {
      setError("This move would split a group or cross a protected PDF section.");
      return;
    }
    setError("");
    const generation = ++ticket.current;
    busy.current = true;
    setOrdering(true);
    try {
      const record = plan.artwork?.length ? paintRecord(page, plan.artwork, newId) ?? undefined : undefined;
      const candidate = mixedOrderObjects(plan, record);
      if (!candidate) throw new Error("The page changed. Try again.");
      const next = layerProof(page, candidate);
      const result = next ? await next.render() : null;
      if (generation !== ticket.current) return;
      if (current.current !== objects) throw new Error("The page changed. Try again.");

      if (plan.artwork && (page.objects.length || page.images.length || plan.artwork.length)) {
        const checked = await page.preview.request(page.objects.map(toTextEditIn),
          page.images.map(toImageEditIn), plan.artwork);
        if (generation !== ticket.current) return;
        if (current.current !== objects) throw new Error("The page changed. Try again.");
        verifyBatch({ texts: page.objects, images: page.images }, checked);
        page.preview.seed(previewSignature(page.objects, page.images, plan.artwork), checked);
      }
      setProof(result);
      setFailure(null);
      session.applyMixedOrder(plan, record);
    } catch (err) {
      if (generation !== ticket.current) return;
      const fault = toAppError(err);
      reportFault(fault);
      setError(err instanceof Error ? err.message : fault.message);
    } finally {
      if (generation === ticket.current) {
        busy.current = false;
        setOrdering(false);
      }
    }
  }
  const shown = proof?.key === key ? proof : null;
  const problem = failure?.key === key ? failure?.message : undefined;
  return {
    layers, disabled, move, ordering, proof: shown,
    canMove: (id: string, dir: Move) => !!input && !!planMixedOrder(input, id, dir),
    error: error || (problem ? "Layer preview unavailable: " + problem : ""),
    refreshing: !!key && !shown && !problem,
  };
}

export type MixedLayers = ReturnType<typeof useMixedLayers>;
