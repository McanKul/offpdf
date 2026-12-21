import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { previewSignature, toImageEditIn, toTextEditIn } from "@/lib/editor";
import type { NativePaintEdit } from "@/lib/editor/nativePaint";
import { planBatch, verifyBatch, type BlockAction } from "@/lib/editor/sourceBatch";
import { bounds, frameBounds, lineText, type Paragraph, type SourceBlock } from "@/lib/editor/sourceBlocks";
import { selectionStyle, type FormatChange } from "@/lib/editor/sourceFormat";
import { warningCopy } from "@/lib/editor/sourceTextCopy";
import { base64ToBytes } from "@/lib/pdfjs";
import { toAppError, type TextPreview } from "@/lib/types";
import type { SourceTextPage } from "./SourceTextMode";

interface Draft {
  targets: Paragraph[];
  page: SourceTextPage;
  change: FormatChange;
}

/** Share the exact same native layout between the debounced preview and Apply,
 * even when the user presses Enter before the debounce interval has elapsed. */
export function candidate(page: SourceTextPage, targets: SourceBlock[], action: BlockAction,
  nextArtwork?: NativePaintEdit[]) {
  let pending: Promise<TextPreview> | undefined;
  // Preview signatures are based on immutable PDF run IDs, never overlay IDs.
  const artwork = nextArtwork ?? page.paint?.artwork;
  const batch = nextArtwork && !targets.length ? { texts: page.objects, images: page.images }
    : planBatch(page, targets, action, () => "preview");
  const signature = previewSignature(batch.texts, batch.images, artwork);
  const unchanged = signature === previewSignature(page.objects, page.images, page.paint?.artwork);
  const original = !batch.texts.length && !batch.images.length && !artwork?.length;
  function request() {
    return pending ??= page.preview.request(batch.texts.map(toTextEditIn), batch.images.map(toImageEditIn),
      ...(nextArtwork ? [nextArtwork] as const : []));
  }
  const textTargets = targets.filter((b): b is Paragraph => b.kind === "text");
  function project(texts: typeof batch.texts) {
    const byId = new Map(texts.map((t) => [t.runId, t]));
    return textTargets.map((block) => {
      const lines = block.lines.map((line) => ({ ...line, edit: byId.get(line.run.id) }));
      const visible = lines.filter(lineText);
      const ink = visible.length ? bounds(visible.map(({ edit, run }) => edit?.rect ?? run.rect)) : block.rect;
      const wrapWidth = action.type === "replace" ? action.width :
        action.type === "scale" && block.wrapWidth ? block.wrapWidth * action.scale : block.wrapWidth;
      const flow = block.flow && action.type === "replace" && action.flow
        ? { ...block.flow, joins: action.flow.joins } : block.flow;
      return { ...block, lines, wrapWidth, flow, rect: frameBounds(lines, ink, wrapWidth) };
    });
  }
  async function render() {
    if (unchanged) return null;
    const preview = original ? null : await request();
    const verified = preview ? verifyBatch(batch, preview) : batch;
    const paragraphs = project(verified.texts);
    const boxes = new Map(paragraphs.map((b) => [b.key, b.rect]));
    const selectedIds = new Set(textTargets.flatMap((b) => b.lines.map((l) => l.run.id)));
    const warning = preview?.warnings.find((w) => selectedIds.has(w.runId));
    const { path, fingerprint, pageIndex, sourcePageIndex, objects, images, paint } = page;
    return { bytes: preview ? base64ToBytes(preview.pagePdf!) : null, boxes, paragraphs, verdicts: preview?.verdicts,
      batch: verified, base: { path, fingerprint, pageIndex, sourcePageIndex, objects, images, paint },
      warning: warning && warningCopy(warning.code) };
  }
  return { signature, request, render, unchanged, projected: () => project(batch.texts), retry: () => { pending = undefined; } };
}

type Job = ReturnType<typeof candidate>;
export type LivePreview = NonNullable<Awaited<ReturnType<Job["render"]>>>;
type Result = { job: Job; display?: Awaited<ReturnType<Job["render"]>>; error?: string };
const message = (e: unknown) => e instanceof Error ? e.message : toAppError(e).message;

/** The pixel ghost follows the pointer. Once it pauses, replace it with the actual
 * PDF render. Keep at most one native gesture proof in flight per editor. */
export function useGesturePreview(page: SourceTextPage, block: Paragraph | null) {
  const [display, show] = useState<Result["display"]>(null);
  const running = useRef<Promise<void> | null>(null);
  const active = useRef<{ key: string; timer?: ReturnType<typeof setTimeout>; job?: Job } | null>(null);
  const cancel = useCallback(() => {
    clearTimeout(active.current?.timer);
    active.current = null;
    show(null);
  }, []);
  useLayoutEffect(() => cancel, [block, page.path, page.fingerprint, page.pageIndex, page.sourcePageIndex,
    page.objects, page.images, page.paint, cancel]);

  function preview(action: Extract<BlockAction, { type: "replace" | "move" | "resize" | "scale" }>,
    targets: SourceBlock[] = block ? [block] : [], nextArtwork?: NativePaintEdit[]) {
    if (!targets.length && !nextArtwork) return cancel();
    const key = JSON.stringify([targets.map((b) => b.key), action, nextArtwork]);
    if (key === active.current?.key) return;
    cancel();
    const entry: NonNullable<typeof active.current> = { key };
    active.current = entry;
    async function render() {
      try {
        entry.job = candidate(page, targets, action, nextArtwork);
        const next = await entry.job.render();
        if (active.current === entry) show(next);
      } catch (e) {
        // Never reuse a rejected preview. Drop validates the final position.
        entry.job = undefined;
        if (active.current === entry) page.reportFault(toAppError(e));
      }
    }
    entry.timer = setTimeout(async () => {
      if (running.current) await running.current;
      if (active.current !== entry) return;
      const task = running.current = render();
      await task;
      if (running.current === task) running.current = null;
    }, 180);
  }
  return { preview, display, cancel, request: (sig: string) =>
    active.current?.job?.signature === sig ? active.current.job.request() : undefined };
}

export function useSelectionFormat(page: SourceTextPage, selected: SourceBlock[], enabled: boolean) {
  const targets = enabled && selected.length && selected.every((b): b is Paragraph => b.kind === "text")
    ? selected : null;
  const [editing, setEditing] = useState<Draft | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const draft = editing && editing.targets === targets && editing.page.fingerprint === page.fingerprint &&
    editing.page.path === page.path && editing.page.pageIndex === page.pageIndex &&
    editing.page.sourcePageIndex === page.sourcePageIndex && editing.page.paint === page.paint &&
    editing.page.objects === page.objects && editing.page.images === page.images ? editing : null;
  useEffect(() => {
    if (editing && !draft) setEditing(null);
  }, [editing, draft]);

  const style = useMemo(() => targets && selectionStyle(targets, draft?.change), [targets, draft]);
  const { job, problem } = useMemo(() => {
    if (!draft) return {};
    try { return { job: candidate(draft.page, draft.targets, { type: "format", change: draft.change }) }; }
    catch (e) { return { problem: message(e) }; }
  }, [draft]);

  useEffect(() => {
    setResult(null);
    if (!job || !draft) return;
    let current = true;
    const timer = setTimeout(() => {
      void job.render().then((display) => {
        if (current) setResult({ job, display });
      }, (e: unknown) => {
        if (!current) return;
        draft.page.reportFault(toAppError(e));
        setResult({ job, error: message(e) });
      });
    }, 200);
    return () => { current = false; clearTimeout(timer); };
  }, [draft, job]);

  const answer = result?.job === job ? result : null;
  return {
    style, job, change: draft?.change, display: answer?.display,
    error: problem ?? answer?.error, checking: !!job && !answer,
    update(patch: FormatChange) {
      if (targets && style) setEditing({ targets, page, change: patch.reset ? patch : { ...draft?.change, ...patch } });
    },
    cancel() { setEditing(null); },
  };
}
