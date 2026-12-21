import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { paintEdits, paintFrames, paintItems, paintNames, type ArtworkCommand } from "@/lib/editor/nativePaint";
import type { NativePaintEdit } from "@/lib/editor/nativePaint";
import type { SourcePaintObject } from "@/lib/editor";
import { previewSignature, toImageEditIn, toTextEditIn } from "@/lib/editor";
import { verifyBatch } from "@/lib/editor/sourceBatch";
import { toAppError } from "@/lib/types";
import type { EditSession } from "../useEditSession";
import type { SourceTextPage } from "./SourceTextMode";
import type { NativePaintControls } from "./NativePaint";

export function paintRecord(page: SourceTextPage, artwork: NativePaintEdit[], newId: () => string): SourcePaintObject | null {
  if (!artwork.length) return null;
  const first = page.pageText.page?.artwork?.[0];
  if (!first || !page.fingerprint) throw new Error("The page changed. Please try again.");
  return {
    id: page.paint?.id ?? newId(), kind: "sourcePaint", locked: true,
    pageIndex: page.pageIndex, sourceFingerprint: page.fingerprint, sourcePageIndex: page.sourcePageIndex,
    rect: first.rect, artwork,
  };
}

export function useNativePaint(page: SourceTextPage, session: EditSession, enabled: boolean,
  disabled: boolean, protectedContent: boolean, clear: () => void, newId: () => string,
  error: string, setError: (message: string) => void, groups: ReadonlyMap<string, string[]>): NativePaintControls {
  const { path, fingerprint, pageIndex, sourcePageIndex, paint } = page;
  const base = page.pageText.page?.artwork;
  const runs = page.pageText.page?.runs;
  const pictures = page.pageText.page?.images;
  const items = useMemo(() => {
    const frames = paintFrames(paintItems(base ?? [], paint?.artwork ?? []),
      runs ?? [], page.objects, page.images);
    return paintNames(frames, runs ?? [], page.objects, pictures ?? []);
  }, [base, paint, runs, pictures, page.objects, page.images]);
  const key = JSON.stringify([path, fingerprint, pageIndex, sourcePageIndex]);
  const [open, setOpen] = useState<string | null>(null);
  const [selection, setSelection] = useState<readonly string[]>([]);
  const expanded = useMemo(() => {
    if (!groups.size || !selection.length) return selection;
    const next = new Set(selection);
    // An entire group shares the same array. Visit it only once even on a
    // dense illustration where the selection already includes every member.
    const units = new Set(selection.map((id) => groups.get(id)));
    for (const unit of units) if (unit) for (const member of unit) next.add(member);
    return next.size === selection.length ? selection : [...next];
  }, [groups, selection]);
  const selected = expanded[0] ?? null;
  const isGrouped = useMemo(() => (id: string) => groups.has(id), [groups]);
  const selectionFor = (id: string) => expanded.includes(id) ? expanded : groups.get(id) ?? [id];
  function select(id: string | null) { setSelection(id === null ? [] : selectionFor(id)); }
  const [pending, setPending] = useState(false);
  const active = enabled && key === open && !!base?.length;
  const ticket = useRef(0);
  const busy = useRef(false);
  const objects = session.objects;
  const current = useRef(objects);
  useLayoutEffect(() => { current.current = objects; }, [objects]);
  useLayoutEffect(() => {
    setOpen(null);
    select(null);
    setError("");
    setPending(false);
    busy.current = false;
    return () => { ticket.current++; };
  }, [enabled, key]);
  const blocker = !base?.length ? undefined :
    page.duplicate ? "Artwork is read-only on repeated pages." :
    objects.some((o) => o.pageIndex === pageIndex && o.kind === "redact") ? "This page has redactions." :
    protectedContent ? "Show and unlock PDF layers before editing artwork." : undefined;

  async function change(id: string, command: ArtworkCommand) {
    if (!active || disabled || blocker || !base || !fingerprint || busy.current) return;
    if (groups.has(id) || expanded.length > 1) return;
    const bounded = groups.size ? items.map((item) => groups.has(item.locator) ? { ...item, locked: true } : item) : items;
    const edits = paintEdits(base, bounded, id, command);
    if (!edits || JSON.stringify(edits) === JSON.stringify(paint?.artwork ?? [])) return;
    setError("");
    select(id);
    if (!edits.length && !page.objects.length && !page.images.length) {
      session.applyArtwork(pageIndex, objects);
      return;
    }
    const generation = ++ticket.current;
    busy.current = true;
    setPending(true);
    try {
      const result = await page.preview.request(
        page.objects.map(toTextEditIn), page.images.map(toImageEditIn), edits,
      );
      if (ticket.current !== generation) return;
      if (current.current !== objects) throw new Error("Page changed. Try the edit again.");
      verifyBatch({ texts: page.objects, images: page.images }, result);
      const object = paintRecord(page, edits, newId) ?? undefined;
      page.preview.seed(previewSignature(page.objects, page.images, edits), result);
      session.applyArtwork(pageIndex, objects, object);
    } catch (e) {
      if (ticket.current !== generation) return;
      const fault = toAppError(e);
      if (fault.code === "STALE" || fault.code === "PDF_NEEDS_REPAIR") page.reportFault(fault);
      setError(e instanceof Error ? e.message : fault.message);
    } finally {
      if (ticket.current === generation) {
        busy.current = false;
        setPending(false);
      }
    }
  }

  return {
    active, selected, items, blocker, error, disabled, pending,
    selection: expanded, selectionFor, isGrouped,
    toggle(id) {
      if (busy.current || disabled) return;
      const unit = groups.get(id) ?? [id];
      const next = new Set(expanded);
      const remove = next.has(id);
      for (const member of unit) remove ? next.delete(member) : next.add(member);
      setSelection([...next]);
      setError("");
    },
    select(id) { if (!busy.current && !disabled) { select(id); setError(""); } },
    setActive(value) {
      if (busy.current || disabled || (value && (blocker || !enabled))) return;
      clear();
      select(null);
      setError("");
      setOpen(value ? key : null);
    },
    apply: (id, patch) => void change(id, { type: "style", patch }),
    reorder: (id, target, side) => void change(id, { type: "reorder", target, side }),
    restore: (id) => void change(id, { type: "restore" }),
  };
}
