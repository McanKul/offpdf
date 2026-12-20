import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { makeMapping, pdfRectToViewport, type Point } from "@/lib/editor";
import { rebaseMarks, scalarLength } from "@/lib/editor/inlineStyle";
import { moveCaret, paragraphCarets, paragraphHit, wordAt } from "@/lib/editor/paragraphCaret";
import { fitFrameBounds, lineText } from "@/lib/editor/sourceBlocks";
import { ParagraphHandles } from "./ParagraphHandles";
import { useParagraphHandles } from "./useParagraphHandles";
import { DraftInk, draftBounds } from "./DraftInk";
import { visualRows } from "@/lib/editor/sourceReflow";
import { isTurnedParagraph } from "@/lib/editor/sourceTurn";
import { obliqueOutlines } from "@/lib/editor/obliqueText";
import { Icon } from "@/components/ui/Icon";
import type { SourceTextPage } from "./SourceTextMode";
import type { SourceCanvas } from "./useSourceCanvas";
import type { PageLayout } from "../PageSurface";
import { InlineFormat } from "./InlineFormat";
import { ParagraphSelection, type TextRange } from "./ParagraphSelection";

interface Props {
  canvas: SourceCanvas;
  layout: PageLayout;
  page: SourceTextPage;
  sheet?: HTMLElement | null;
}

export function ParagraphEditor(props: Props) {
  const draft = props.canvas.draft;
  return draft ? <DraftEditor {...props} key={draft.block.key} draft={draft} /> : null;
}

function DraftEditor({ canvas, layout, page, sheet, draft }: Props & { draft: NonNullable<SourceCanvas["draft"]> }) {
  const { paragraphPreview: proof, update, pending } = canvas;
  const turned = isTurnedParagraph(draft.block);
  const hint = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const column = useRef<Point | undefined>(undefined);
  const onPage = useRef(!!draft.hit);
  const [focus, setFocus] = useState(false);
  const [range, setRange] = useState<TextRange>({ anchor: 0, head: 0 });
  const display = proof.display;
  const block = proof.projected ?? display?.paragraphs[0] ?? draft.block;
  const unit = layout.geometry.userUnit ?? 1;
  const mapping = makeMapping(layout.geometry, layout.cssWidth, layout.cssHeight);
  const [panel, setPanel] = useState(false);
  // Keep typing upright in the panel. Only the checked PDF paints the rotated
  // text; a horizontal browser input or temporary ink would obscure its angle.
  const inline = !!sheet && !panel && !turned;
  const waiting = !!proof.projected || !!(display?.bytes && layout.painted !== display.bytes);
  const verdicts = display ? display.verdicts : page.preview.result?.verdicts;
  const error = canvas.error || proof.error;
  const busy = proof.checking || pending || !!draft.composing;
  const deferCarets = turned && waiting;
  const rows = useMemo(() => error || draft.composing || deferCarets ? [] :
    paragraphCarets(block, draft.value, canvas.device.fonts, proof.projected ? [] : verdicts),
    [error, draft.composing, deferCarets, block, draft.value, canvas.device.fonts, proof.projected, verdicts]);
  // Only cover the old ink, never the space between the source and a moved draft.
  const painted = useRef(draft.block);
  useLayoutEffect(() => {
    if (display && display.bytes === layout.painted) painted.current = display.paragraphs[0];
    else if (!display && !proof.projected) painted.current = draft.block;
  }, [layout.painted, display, draft.block, proof.projected]);
  const masks = painted.current.lines.filter(lineText).map(({ run, edit }) => edit?.rect ?? run.rect);
  const inkRows = rows.filter((row) => row.text.length > 0);
  const rect = deferCarets ? painted.current.rect : proof.projected && inkRows.length
    ? fitFrameBounds(draftBounds(inkRows), block.lines[0].run.dir, draft.wrap ? draft.width : 0)
    : block.rect;
  const box = pdfRectToViewport(rect, mapping);
  const controls = useParagraphHandles(canvas, draft, layout, box);
  const dragging = !!controls.feedback;
  const raw = inline && !rows.length && !dragging;
  const canApply = !pending && !canvas.device.loading && !draft.composing && !proof.problem && !dragging;
  const left = Math.max(0, Math.min(box.x, layout.cssWidth - 200));
  const top = Math.max(0, Math.min(box.y, layout.cssHeight - 76));
  const count = turned ? visualRows(draft.block) : block.flow ? proof.rows?.length ?? visualRows(block) :
    proof.action?.lines.reduce((n, s) => n + (s ? s.split("\n").length : 0), 0) ?? visualRows(block);

  function select(anchor: number, head: number, word = false, aim?: Point) {
    const el = input.current;
    if (!el) return;
    if (word) [anchor, head] = wordAt(draft.value, head);
    column.current = aim;
    onPage.current = !turned;
    el.focus({ preventScroll: true });
    el.setSelectionRange(Math.min(anchor, head), Math.max(anchor, head), head < anchor ? "backward" : "forward");
    setRange({ anchor, head });
  }
  function sync() {
    const el = input.current;
    if (!el) return;
    const { selectionStart: a, selectionEnd: b } = el;
    setRange(el.selectionDirection === "backward" ? { anchor: b, head: a } : { anchor: a, head: b });
  }
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const side = el.closest(".pdf-editor__sidebar");
    if (side) side.scrollTop = 0;
    const hit = draft.hit && paragraphHit(rows, draft.hit);
    if (hit != null) select(hit, hit, true);
    else if (turned) {
      // Replacing the whole selection by typing would erase the other lines.
      const lines = draft.block.lines;
      const i = Math.max(0, lines.findIndex(({ run }) => run.id === draft.focusRun));
      const start = lines.slice(0, i).reduce((n, line) => n + lineText(line).length + 1, 0);
      select(start, start + lineText(lines[i]).length);
    } else { select(0, draft.value.length); onPage.current = inline; }
    // Remember the entry point once. Repaints must never reset the user's selection.
  }, []);

  const cursor = scalarLength(draft.value.slice(0, Math.min(range.anchor, range.head)));
  const mark = draft.spans?.find((s) => s.start <= cursor && cursor < s.end) ??
    (range.anchor === range.head ? draft.spans?.find((s) => s.end === cursor) : undefined);
  const row = rows.find((r) => r.indices.includes(Math.min(range.anchor, range.head)));
  const key = mark?.fontKey ?? (row?.run ?? block.lines[0].run).metrics?.surface[0];
  const font = canvas.device.fonts.get(key ?? "");
  const mode = useRef(inline);
  useLayoutEffect(() => {
    if (mode.current === inline) return;
    mode.current = inline;
    select(range.anchor, range.head);
    onPage.current = inline;
  }, [inline]);

  async function apply() {
    if (!canApply) return;
    const editor = input.current?.closest<HTMLElement>(".pdf-editor");
    if (await canvas.finish()) editor?.focus({ preventScroll: true });
  }
  function cancel() {
    if (pending) return;
    input.current?.closest<HTMLElement>(".pdf-editor")?.focus({ preventScroll: true });
    canvas.cancel();
  }

  const field = <textarea ref={input} data-source-text="" className={inline ? "sc-page-input" + (raw ? " is-raw" : "") : undefined}
      style={inline ? {
        left: raw ? left : box.x,
        top: raw ? top : box.y,
        width: raw ? Math.min(Math.max(200, box.w + 12), layout.cssWidth - left) : Math.max(box.w, 8),
        height: raw ? Math.min(Math.max(76, box.h + 16), layout.cssHeight - top) : Math.max(8, box.h),
      } : undefined} aria-label="Paragraph text" spellCheck={false} aria-invalid={!!error}
      aria-describedby={turned ? hint : undefined} wrap={turned ? "off" : undefined}
      readOnly={pending || dragging} value={draft.value} rows={Math.max(4, Math.min(10, visualRows(draft.block) + 2))}
      onPointerDown={() => { onPage.current = inline && !raw; column.current = undefined; }}
      onKeyDown={(e) => {
        if (draft.composing || e.nativeEvent.isComposing || !onPage.current || e.altKey || e.ctrlKey) return;
        const key = !e.metaKey ? e.key : e.key === "ArrowLeft" ? "Home" : e.key === "ArrowRight" ? "End" : "";
        const step = moveCaret(rows, range.head, key, column.current);
        if (!step) { if (key !== "Shift") column.current = undefined; return; }
        e.preventDefault();
        select(e.shiftKey ? range.anchor : step.head, step.head, false, step.aim);
      }}
      onFocus={() => setFocus(true)} onBlur={() => setFocus(false)} onSelect={sync}
      onCompositionStart={() => update({ composing: true })}
      onCompositionEnd={(e) => update({ value: e.currentTarget.value, composing: false })}
      onChange={(e) => {
        const value = e.target.value;
        update({ value, spans: rebaseMarks(draft.spans ?? [], draft.value, value, range) });
        sync();
      }} />;
  return <section data-source-text="" className="sc-panel sc-edit" role="group" aria-label="Edit PDF content"
    onKeyDown={(e) => {
      if (e.nativeEvent.isComposing || draft.composing) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); }
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void apply(); }
    }}>
    <div className="sc-title"><strong>{turned ? "Edit rotated text" : "Edit paragraph"}</strong><span>{count} {count === 1 ? "line" : "lines"}</span></div>
    {font && <div className="sc-font" title={font.displayName}><Icon name="type" size={13} />
      <span>{font.displayName}</span>
    </div>}
    {turned && <div id={hint}>{count === 1 ? "Keep the text on one line to preserve its position and angle." :
      "Keep all " + count + " lines. Each line has its own position and angle on the page."}</div>}
    {sheet && !turned && <div className="sc-modes" role="group" aria-label="Typing location">
      <button type="button" disabled={pending || draft.composing} aria-pressed={inline} onClick={() =>
        inline ? select(range.anchor, range.head) : setPanel(false)}>On page</button>
      <button type="button" disabled={pending || draft.composing} aria-pressed={!inline}
        onClick={() => setPanel(true)}>In panel</button>
    </div>}
    {inline && sheet ? createPortal(field, sheet) : field}
    {!turned && <InlineFormat canvas={canvas} page={page} range={range} />}
    {!turned && <div className="sc-edit-bar">
      <label title="Wrap words to fit a width measured in PDF points">
        <input type="checkbox" checked={draft.wrap} disabled={pending}
          onChange={(e) => update({ wrap: e.target.checked })} /> Reflow
      </label>
      {draft.wrap && <label>
        <input type="number" aria-label="Paragraph width in points" min="1" step="any" value={draft.width ? Number((draft.width * unit).toFixed(2)) : ""}
          disabled={pending} onChange={(e) => update({ width: Number(e.target.value) / unit })} /> pt
      </label>}
    </div>}
    {error ? <div className="sc-error" role="alert">{error}</div> :
      <div className="sc-live-status" role="status">{busy ? "Updating preview…" :
        display?.warning || (display ? "PDF preview ready" : inline ? "Type on the page · ⌘ / Ctrl + Enter to apply" : "Select text on the page or here.")}</div>}
    <div className="sc-actions">
      <button type="button" className="btn btn--ghost btn--sm" disabled={pending} onClick={cancel}>Cancel</button>
      <button type="button" className="btn btn--primary btn--sm" disabled={!canApply}
        title="Apply (⌘ / Ctrl + Enter)" onClick={() => void apply()}>{pending ? "Checking…" : "Apply"}</button>
    </div>
    {sheet && !turned && !raw && !draft.composing && !canvas.canUngroup && createPortal(
      <ParagraphHandles controls={controls} box={box} rows={count} error={error} canApply={canApply}
        finish={() => void apply()} cancel={cancel} />, sheet)}
    {sheet && !raw && !(dragging && error) && createPortal(<ParagraphSelection rows={rows} rect={rect} masks={masks} range={range} select={select}
      outlines={turned ? obliqueOutlines(deferCarets ? painted.current : block, mapping, 2) : undefined}
      focus={focus || range.anchor !== range.head} busy={busy} invalid={!!error}
      ink={waiting && rows.length ? <DraftInk rows={rows} mapping={mapping} fonts={canvas.device.fonts} /> : null}
      mapping={mapping} />, sheet)}
  </section>;
}
