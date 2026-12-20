import { useEffect, useMemo, useState } from "react";
import { deviceFontMetrics, listDeviceFonts, type DeviceFontChoice } from "@/lib/tauriCommands";
import { toAppError, type TextFont } from "@/lib/types";
import type { SourceTextPage } from "./SourceTextMode";
import type { ParagraphDraft } from "./useParagraphPreview";

/** A font load produces only measurements. It may never mutate a selection
 * after typing, switching pages or cancelling the draft. */
export function useDeviceFonts(page: SourceTextPage, draft: ParagraphDraft | null) {
  const [choices, setChoices] = useState<DeviceFontChoice[]>();
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState("");
  const [known, setKnown] = useState(() => new Map<string, TextFont>());
  const [failure, setFailure] = useState<{ key: string; reason: string }>();
  const keys = useMemo(() => {
    const keys = new Set<string>();
    const editing = new Set(draft?.block.lines.map(({ run }) => run.id));
    for (const o of page.objects) {
      if (editing.has(o.runId)) continue;
      for (const s of o.style.spans ?? []) if (s.fontKey?.startsWith("sys:")) keys.add(s.fontKey);
    }
    for (const s of draft?.spans ?? []) if (s.fontKey?.startsWith("sys:")) keys.add(s.fontKey);
    return [...keys];
  }, [page.objects, draft?.block, draft?.spans]);
  const missing = keys.find((key) => !known.has(key));
  const problem = missing && failure?.key === missing ? failure.reason : undefined;
  useEffect(() => {
    if (!missing || problem) return;
    let active = true;
    deviceFontMetrics(missing).then((font) => {
      if (font.key !== missing || !font.alphabet || Array.from(font.alphabet).length !== font.widths.length) {
        throw new Error("Could not measure this font.");
      }
      if (active) setKnown((old) => new Map(old).set(missing, font));
    }).catch((e) => {
      if (active) setFailure({ key: missing, reason: toAppError(e).message });
    });
    return () => { active = false; };
  }, [missing, problem]);
  const fonts = useMemo(() => known.size ? new Map([...page.fonts, ...known]) : page.fonts, [page.fonts, known]);
  async function scan() {
    if (scanning) return;
    setScanning(true);
    setError("");
    setFailure(undefined);
    try {
      const all = await listDeviceFonts();
      setChoices(all);
      if (!all.length) setError("No compatible fonts found.");
    } catch (e) { setError(toAppError(e).message); }
    finally { setScanning(false); }
  }
  return { fonts, choices, scan, scanning, error, problem, loading: !!missing && !problem };
}
