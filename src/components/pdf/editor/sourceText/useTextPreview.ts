/**
 * The real render of a page with its committed text, image and artwork changes.
 *
 * Whenever the page's set of changes differs (commit, restore, undo, redo,
 * page change) the page is previewed through `preview_text_edits` — the same
 * plan + qpdf write + checks as Save — unless that exact set is cached (LRU of
 * 8, keyed by `previewSignature`). A generation counter drops answers for a set
 * that is no longer current. No changes ⇒ no bytes (the original render).
 *
 * `request` runs a preview for a candidate set without touching the shown
 * page (the inline editor's commit); `seed` stores its answer so the page
 * shows it as soon as the commit lands, without a second call.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { NativePaintEdit } from "@/lib/editor/nativePaint";
import {
  previewSignature,
  toImageEditIn,
  toTextEditIn,
  type SourceImageObject,
  type SourceTextObject,
} from "@/lib/editor";
import { base64ToBytes } from "@/lib/pdfjs";
import { previewTextEdits } from "@/lib/tauriCommands";
import { toAppError, type AppError, type ImageEditIn, type TextEditIn, type TextPreview } from "@/lib/types";
import { lruGet, lruPut } from "./usePageText";

export const PREVIEW_CACHE_PAGES = 8;
/** Decoded preview PDFs retained across undo/redo. */
export const PREVIEW_CACHE_BYTES = 64 * 1024 * 1024;

export type TextPreviewStatus = "idle" | "pending" | "ready" | "unavailable" | "error";

export interface TextPreviewArgs {
  path: string | null;
  fingerprint: string | null;
  /** 0-based page in the source file. */
  sourcePageIndex: number | null;
  /** A source page can appear more than once in a multi-file editor. */
  pageIndex?: number;
  /** The page's committed text changes. */
  objects: SourceTextObject[];
  /** The page's committed image moves. */
  images?: SourceImageObject[];
  paint?: import("@/lib/editor").SourcePaintObject;
}

export interface TextPreviewState {
  /** One-page PDF to render instead of the original, or null. */
  bytes: Uint8Array | null;
  status: TextPreviewStatus;
  /** The answer for the current set of changes. */
  result: TextPreview | null;
  error: AppError | null;
}

export interface TextPreviewController extends TextPreviewState {
  /** Omission preserves existing images/artwork; pass [] to preview removing their edits. */
  request(edits: TextEditIn[], images?: ImageEditIn[], artwork?: NativePaintEdit[]): Promise<TextPreview>;
  seed(signature: string, preview: TextPreview): void;
}

interface Entry {
  preview: TextPreview;
  bytes: Uint8Array | null;
}

interface Snapshot {
  /** Page identity (`path`, fingerprint, page); bytes never cross pages. */
  base: string | null;
  owner: number;
  key: string | null;
  status: TextPreviewStatus;
  entry: Entry | null;
  /** Bytes shown while the current set is pending (same page only). */
  shown: Uint8Array | null;
  error: AppError | null;
}

const IDLE: Snapshot = { base: null, owner: -1, key: null, status: "idle", entry: null, shown: null, error: null };

function isPreview(value: unknown): value is TextPreview {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<TextPreview>;
  return Array.isArray(v.verdicts) && Array.isArray(v.warnings) && (v.pagePdf === null || typeof v.pagePdf === "string");
}

function unexpectedAnswer(): AppError {
  return { ...toAppError(null), details: "preview_text_edits returned an unexpected answer" };
}

function toEntry(preview: TextPreview): Entry {
  const bytes = preview.pagePdf ? base64ToBytes(preview.pagePdf) : null;
  // Keeping both forms costs roughly 2.3x the PDF size. The UI only needs the
  // decoded bytes after this point; request() still returns the original DTO.
  return { preview: { ...preview, pagePdf: null }, bytes };
}

function putEntry(cache: Map<string, Entry>, key: string, entry: Entry): void {
  lruPut(cache, key, entry, PREVIEW_CACHE_PAGES);
  let bytes = 0;
  for (const value of cache.values()) bytes += value.bytes?.byteLength ?? 0;
  while (bytes > PREVIEW_CACHE_BYTES && cache.size > 1) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const removed = cache.get(oldest);
    cache.delete(oldest);
    bytes -= removed?.bytes?.byteLength ?? 0;
  }
}

const statusOf = (entry: Entry): TextPreviewStatus => (entry.bytes ? "ready" : "unavailable");

export function useTextPreview({
  path,
  fingerprint,
  sourcePageIndex,
  pageIndex,
  objects,
  images = [],
  paint,
}: TextPreviewArgs): TextPreviewController {
  const cache = useRef(new Map<string, Entry>());
  const generation = useRef(0);
  const [snap, setSnap] = useState<Snapshot>(IDLE);

  const owner = pageIndex ?? objects[0]?.pageIndex ?? images[0]?.pageIndex ?? paint?.pageIndex ?? sourcePageIndex ?? -1;
  const base = path && fingerprint && sourcePageIndex !== null ?
    `${path}\u0000${fingerprint}\u0000${sourcePageIndex}\u0000${owner}` : null;
  const signature = previewSignature(objects, images, paint?.artwork);
  const key = base && (objects.length || images.length || paint?.artwork.length) ? `${base}\u0000${signature}` : null;
  // Bind the exact IPC inputs to their signature. Fresh arrays from moving
  // overlay shapes do not start a new request; undo/redo A → B → A does
  // invalidate old candidates and seed callbacks, even on the same page.
  const scope = useMemo(() => ({
    base, key, owner, edits: objects.map(toTextEditIn), images: images.map(toImageEditIn), artwork: paint?.artwork,
  }), [base, key, owner]);
  const active = useRef<typeof scope | null>(null);
  useLayoutEffect(() => {
    active.current = scope;
    return () => { active.current = null; };
  }, [scope]);

  useEffect(() => {
    const gen = ++generation.current;
    if (!key || !base || !path || !fingerprint || sourcePageIndex === null) {
      setSnap(IDLE);
      return;
    }
    const hit = lruGet(cache.current, key);
    if (hit) {
      setSnap({ base, owner, key, status: statusOf(hit), entry: hit, shown: hit.bytes, error: null });
      return;
    }
    setSnap((prev) => ({
      base,
      owner,
      key,
      status: "pending",
      entry: null,
      shown: prev.base === base && prev.owner === owner ? prev.shown : null,
      error: null,
    }));
    previewTextEdits(
      path,
      fingerprint,
      sourcePageIndex,
      scope.edits,
      scope.images,
      ...(scope.artwork?.length ? [scope.artwork] as const : []),
    ).then(
      (preview) => {
        if (gen !== generation.current || active.current !== scope) return;
        if (!isPreview(preview)) {
          setSnap({ base, owner, key, status: "error", entry: null, shown: null, error: unexpectedAnswer() });
          return;
        }
        const entry = toEntry(preview);
        putEntry(cache.current, key, entry);
        setSnap({ base, owner, key, status: statusOf(entry), entry, shown: entry.bytes, error: null });
      },
      (e: unknown) => {
        if (gen !== generation.current || active.current !== scope) return;
        setSnap({ base, owner, key, status: "error", entry: null, shown: null, error: toAppError(e) });
      },
    );
  }, [key, base, owner, path, fingerprint, sourcePageIndex, scope]);

  const request = useCallback(
    async (edits: TextEditIn[], nextImages?: ImageEditIn[], nextArtwork?: NativePaintEdit[]): Promise<TextPreview> => {
      if (!path || !fingerprint || sourcePageIndex === null) {
        throw { ...toAppError(null), details: "Edit source is not open" };
      }
      const ensureCurrent = () => {
        if (active.current !== scope) throw new Error("The page changed. Please try again.");
      };
      ensureCurrent();
      const artwork = nextArtwork ?? scope.artwork;
      try {
        const preview = await previewTextEdits(path, fingerprint, sourcePageIndex, edits, nextImages ?? scope.images,
          ...(artwork?.length ? [artwork] as const : []));
        if (!isPreview(preview)) throw unexpectedAnswer();
        return preview;
      } finally {
        // Don't deliver an error for a file that is no longer open, either.
        ensureCurrent();
      }
    },
    [path, fingerprint, sourcePageIndex, scope],
  );

  const seed = useCallback((sig: string, preview: TextPreview) => {
    if (active.current !== scope || !scope.base || !isPreview(preview)) return;
    const seededKey = `${scope.base}\u0000${sig}`;
    const entry = toEntry(preview);
    putEntry(cache.current, seededKey, entry);
    if (seededKey === scope.key) {
      generation.current += 1;
      setSnap({ base: scope.base, owner: scope.owner, key: seededKey, status: statusOf(entry), entry, shown: entry.bytes, error: null });
    }
  }, [scope]);

  if (!key || snap.key !== key) {
    // A verified drop seeds the next document revision before dispatching
    // it. Don't request a paint of the old page while the effect catches up.
    const seeded = key && cache.current.get(key);
    if (seeded) return { bytes: seeded.bytes, status: statusOf(seeded), result: seeded.preview, error: null, request, seed };
    return { bytes: key && snap.base === base && snap.owner === owner ? snap.shown : null, status: key ? "pending" : "idle", result: null, error: null, request, seed };
  }
  return { bytes: snap.shown, status: snap.status, result: snap.entry?.preview ?? null, error: snap.error, request, seed };
}
