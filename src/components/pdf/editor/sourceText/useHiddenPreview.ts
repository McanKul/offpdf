import { useEffect, useMemo, useState } from "react";
import { makeSourceImageObject, makeSourceTextObject, previewSignature, toImageEditIn, toTextEditIn } from "@/lib/editor";
import { verifyBatch, type SourceBatch } from "@/lib/editor/sourceBatch";
import type { SourceBlock } from "@/lib/editor/sourceBlocks";
import { base64ToBytes } from "@/lib/pdfjs";
import { toAppError } from "@/lib/types";
import type { SourceTextPage } from "./SourceTextMode";
import type { LivePreview } from "./useSelectionFormat";

type Base = LivePreview["base"];

/** Only the render request sees these substitutions. In particular a hidden
 * replacement must not retain its file path, crop, spans or movement. */
function project(base: Base, hidden: SourceBlock[], live?: LivePreview | null): SourceBatch {
  const { pageIndex, sourcePageIndex, fingerprint } = base;
  if (!fingerprint) throw new Error("The page changed. Please try again.");
  const source = { sourcePageIndex, sourceFingerprint: fingerprint };
  const texts = new Map((live?.batch.texts ?? base.objects).map((o) => [o.runId, o]));
  const images = new Map((live?.batch.images ?? base.images).map((o) => [o.locator, o]));
  for (const block of hidden) {
    if (block.kind === "image") {
      const { locator, rect } = block.image;
      images.set(locator, makeSourceImageObject("preview", pageIndex, rect, {
        ...source, locator, effects: { remove: true },
      }));
    } else {
      for (const { run } of block.lines) {
        texts.set(run.id, makeSourceTextObject("preview", pageIndex, run.rect, {
          ...source, runId: run.id, originalText: run.text, text: "", style: {},
        }));
      }
    }
  }
  return { texts: [...texts.values()], images: [...images.values()] };
}

interface Answer {
  job: object;
  mask: string;
  display: LivePreview | null;
  error: string;
}

/** A second, disposable native proof. Never seed the saved-page cache with
 * masked bytes or return the masked batch to a live edit. */
export function useHiddenPreview(page: SourceTextPage, hidden: SourceBlock[], live?: LivePreview | null) {
  const { path, fingerprint, pageIndex, sourcePageIndex, objects, images, paint, duplicate, reportFault } = page;
  const model = page.pageText.page;
  const request = page.preview.request;
  const [answer, setAnswer] = useState<Answer | null>(null);
  // A layer filter may produce a fresh array on every pointer move. Depend
  // on the immutable page and exact member IDs, not that array's identity.
  const mask = hidden.length ? JSON.stringify(hidden.flatMap((b) =>
    b.kind === "image" ? [b.image.locator] : b.lines.map((l) => l.run.id))) : "";
  // Moving an added shape recreates the filtered arrays on each frame but
  // does not change any native ink. Avoid sending those frames to the engine.
  const signature = useMemo(() => mask ? previewSignature(objects, images, paint?.artwork) : "",
    [mask, objects, images, paint]);
  const job = useMemo(() => {
    if (!mask) return null;
    const base = { path, fingerprint, pageIndex, sourcePageIndex, objects, images, paint };
    const origin = live?.base;
    if (origin && (origin.path !== path || origin.fingerprint !== fingerprint || origin.pageIndex !== pageIndex ||
        origin.sourcePageIndex !== sourcePageIndex ||
        previewSignature(origin.objects, origin.images, origin.paint?.artwork) !== signature)) return null;
    return async (): Promise<LivePreview> => {
      if (!model || model.fingerprint !== fingerprint || model.pageIndex !== sourcePageIndex ||
          duplicate || model.pageReason) throw new Error("This page cannot be previewed.");
      const runs = new Set(model.runs), pictures = new Set(model.images);
      if (hidden.some((b) => b.kind === "image" ? !b.image.movable || !pictures.has(b.image) :
        !b.lines.length || b.lines.some(({ run }) => !run.editable || !runs.has(run)))) {
        throw new Error("This selection cannot be hidden.");
      }
      const batch = project(base, hidden, live);
      const preview = await request(batch.texts.map(toTextEditIn), batch.images.map(toImageEditIn));
      verifyBatch(batch, preview);
      return {
        bytes: base64ToBytes(preview.pagePdf!), verdicts: preview.verdicts, base,
        batch: live?.batch ?? { texts: objects, images },
        boxes: live?.boxes ?? new Map(), paragraphs: live?.paragraphs ?? [], warning: live?.warning,
      };
    };
  }, [mask, path, fingerprint, pageIndex, sourcePageIndex, signature, duplicate, model, live, request]);

  useEffect(() => {
    if (!job) {
      setAnswer(null);
      return;
    }
    let active = true;
    void job().then((display) => {
      if (active) setAnswer({ job, mask, display, error: "" });
    }, (e: unknown) => {
      if (!active) return;
      const err = toAppError(e);
      if (err.code === "STALE" || err.code === "PDF_NEEDS_REPAIR") reportFault(err);
      setAnswer({ job, mask, display: null, error: e instanceof Error ? e.message : err.message });
    });
    return () => { active = false; };
  }, [job, mask, reportFault]);

  const current = answer?.job === job ? answer : null;
  const pending = !!job && !current;
  // Keep only pixels while a new draft is being checked. Old glyph positions
  // must never drive the new caret or survive a page/mask change.
  const last = answer?.display?.base;
  const retained = pending && answer?.mask === mask && last?.path === path && last.fingerprint === fingerprint &&
    last.pageIndex === pageIndex && last.sourcePageIndex === sourcePageIndex &&
    previewSignature(last.objects, last.images, last.paint?.artwork) === signature ? answer.display?.bytes ?? null : null;
  return { display: current?.display ?? null, pending, retained, error: current?.error ?? "" };
}
