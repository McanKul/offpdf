import { useEffect, useMemo, useRef, useState } from "react";
import { blockText, lineText, type Paragraph } from "@/lib/editor/sourceBlocks";
import { paragraphCarets } from "@/lib/editor/paragraphCaret";
import { checkParagraphClearance } from "@/lib/editor/paragraphClearance";
import { draftBounds } from "./DraftInk";
import type { Point } from "@/lib/editor";
import { layoutParagraph } from "@/lib/editor/sourceReflow";
import { toAppError, type InlineTextStyle, type TextRect } from "@/lib/types";
import { candidate } from "./useSelectionFormat";
import type { SourceTextPage } from "./SourceTextMode";

export interface ParagraphDraft {
  block: Paragraph;
  value: string;
  spans?: InlineTextStyle[];
  wrap: boolean;
  width: number;
  /** Relative to the immutable block at edit start, not the last preview. */
  delta?: Point;
  /** PDF-space double-click, used only to set the initial selection. */
  hit?: Point;
  /** Native line requested by the Edit text tool, before switching to Select. */
  focusRun?: string;
  composing?: boolean;
  obstacles?: TextRect[];
  autoWidth?: number;
}

type Job = ReturnType<typeof candidate>;
type Answer = {
  block: Paragraph;
  job: Job;
  display?: Awaited<ReturnType<Job["render"]>>;
  error?: string;
};

function message(e: unknown) {
  return e instanceof Error ? e.message : toAppError(e).message;
}

/** The input owns the draft. Only a complete, verified PDF can replace the
 * page behind the caret; applying an in-flight draft shares the same request. */
export function useParagraphPreview(page: SourceTextPage, draft: ParagraphDraft | null, loading = false, fontProblem?: string) {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const running = useRef<Promise<void> | null>(null);
  const { job, action, rows, problem } = useMemo(() => {
    if (!draft || draft.composing || loading) return {};
    if (fontProblem) return { problem: fontProblem };
    try {
      const autoIdle = draft.autoWidth === draft.width && draft.value === blockText(draft.block) &&
        !draft.spans?.length && !draft.block.lines.some((l) => l.edit?.style.spans?.length);
      const { action, rows } = layoutParagraph(draft.block, page.fonts, draft.value,
        draft.wrap && !autoIdle ? draft.width : undefined, draft.delta, draft.spans);
      action.obstacles = draft.obstacles;
      const job = candidate(page, [draft.block], action);
      if (!job.unchanged && draft.obstacles?.length && !draft.block.lines.some((l) => l.edit?.style.turn)) {
        const before = draft.block.lines.filter(lineText).map(({ run, edit }) => edit?.rect ?? run.rect);
        const next = paragraphCarets(job.projected()[0], draft.value, page.fonts);
        checkParagraphClearance(before, next.filter((row) => row.text).map((row) => draftBounds([row])), draft.obstacles);
      }
      return { action, rows, job };
    } catch (e) { return { problem: message(e) }; }
  }, [draft, loading, fontProblem, page.path, page.pageIndex, page.sourcePageIndex, page.fingerprint, page.fonts,
    page.objects, page.images, page.paint, page.duplicate, page.preview.request]);

  useEffect(() => {
    if (!draft || job?.unchanged) {
      setAnswer(null);
      return;
    }
    if (!job) return;
    let active = true;
    const timer = setTimeout(async () => {
      // At most one background render and one waiting draft. Superseded text
      // never queues a long series of expensive native renders.
      if (running.current) await running.current;
      if (!active) return;
      const block = draft.block;
      const task = job.render().then((display) => {
        if (active) setAnswer({ block, job, display });
      }, (e: unknown) => {
        if (!active) return;
        const err = toAppError(e);
        if (err.code === "STALE" || err.code === "PDF_NEEDS_REPAIR") page.reportFault(err);
        setAnswer({ block, job, error: message(e) });
      });
      running.current = task;
      await task;
      if (running.current === task) running.current = null;
    }, 220);
    return () => { active = false; clearTimeout(timer); };
  }, [draft, job]);

  const current = answer && answer.job === job ? answer : null;
  const checking = loading || !!job && !job.unchanged && !current;
  // Preserve the last good paint while typing. Never use its glyph positions
  // for another string or carry it across a page/selection change.
  const origin = answer?.display?.base;
  const display = draft && !job?.unchanged && answer?.block === draft.block && !problem &&
    origin?.path === page.path && origin.fingerprint === page.fingerprint &&
    origin.sourcePageIndex === page.sourcePageIndex && origin.pageIndex === page.pageIndex &&
    origin.paint === page.paint && origin.objects === page.objects && origin.images === page.images
    ? answer.display : undefined;
  const projected = useMemo(() => checking ? job?.projected()[0] : undefined, [job, checking]);
  return {
    action, rows, display, projected, checking, problem, error: problem ?? current?.error, retry: job?.retry,
    request: (sig: string) => job && job.signature === sig && !current?.error ? job.request() : undefined,
  };
}
