import { patchMarks, scalarLength, type InlineChange } from "@/lib/editor/inlineStyle";
import { SIZE_MIN_PT, SIZE_MAX_PT, SIZE_STEP_PT, TEXT_INKS } from "@/lib/editor/sourceText";
import { UI } from "@/lib/editor/sourceTextCopy";
import type { SourceTextPage } from "./SourceTextMode";
import type { SourceCanvas } from "./useSourceCanvas";
import type { TextRange } from "./ParagraphSelection";

export function InlineFormat({ canvas, page, range }: {
  canvas: SourceCanvas; page: SourceTextPage; range: TextRange;
}) {
  const { draft, device } = canvas;
  if (!draft || range.anchor === range.head) return null;
  const a = Math.min(range.anchor, range.head), b = Math.max(range.anchor, range.head);
  const selected = draft.value.slice(a, b);
  if (!selected.trim()) return null;
  const start = scalarLength(draft.value.slice(0, a)), end = scalarLength(draft.value.slice(0, b));
  const spans = draft.spans ?? [];
  const marks = spans.filter((s) => s.end > start && s.start < end);
  const lines = draft.block.lines;
  const line = lines[Math.min(lines.length - 1, draft.value.slice(0, a).split("\n").length - 1)];
  const fonts = Array.from(page.fonts.values()).filter((f) => f.alphabet);
  const canSize = !!line.run.style?.sizeChangeable;
  const canInk = !!line.run.style?.colourChangeable;
  const originalSize = line.edit?.style.sizePt ?? line.run.metrics?.effectiveSize;
  const originalFill = line.edit?.style.fill ?? line.run.style?.fill;
  const base = marks.reduce((sum, s) => sum + Math.min(s.end, end) - Math.max(s.start, start), 0) < end - start;
  function value<T>(items: T[], fallback: T) {
    if (base) items.push(fallback);
    return items.every((s) => Object.is(s, items[0])) ? items[0] : null;
  }
  const font = value(marks.map((s) => s.fontKey ?? ""), "");
  const local = font?.startsWith("sys:") ? font : "";
  const current = device.choices?.find((f) => f.key === local);
  const size = value(marks.map((s) => s.sizePt ?? originalSize), originalSize);
  const colour = value(marks.map((s) => s.fill ?? originalFill), originalFill);
  const update = (patch: InlineChange) => canvas.update({ spans: patchMarks(spans, start, end, patch) });
  return (
    <fieldset disabled={canvas.pending || draft.composing} className="sc-inline" aria-label="Selected text style">
      <div className="sc-title"><strong>Selection</strong>
        <span className="sc-selected" title={selected}>{selected}</span>
      </div>
      <div className="sc-inline-tools">
        <select aria-label="Selection font" title="Choose a PDF or device font" disabled={!canSize}
          value={font ?? "mixed"} onChange={(e) => update({ fontKey: e.target.value || undefined })}>
          {font === null && <option disabled value="mixed">Mixed fonts</option>}
          <option value="">Line font</option>
          <optgroup label="In this PDF">
            {fonts.map((f) => <option key={f.key} value={f.key}>{f.displayName}</option>)}
          </optgroup>
          {local && !current && <option value={local}>
            {device.fonts.get(local)?.displayName ?? "Device font"}
          </option>}
          {!!device.choices?.length && <optgroup label="On this device">
            {device.choices.map((f) => <option key={f.key} value={f.key}>{f.displayName}</option>)}
          </optgroup>}
        </select>
        <label><input aria-label="Selection size in points" type="number" disabled={!canSize}
          min={SIZE_MIN_PT} max={SIZE_MAX_PT} step={SIZE_STEP_PT} placeholder={size === null ? "Mix" : ""}
          value={size != null && Number.isFinite(size) ? Number(size.toFixed(3)) : ""}
          onChange={(e) => update({ sizePt: e.target.valueAsNumber })} /> pt</label>
      </div>
      {canSize && !device.choices?.length && <button type="button" className="sc-reset-type sc-font-load"
        disabled={device.scanning} onClick={() => void device.scan()}>
        {device.scanning ? "Reading device fonts…" : "Load device fonts"}
      </button>}
      {!!device.choices?.length && <span className="sc-font-note">
        {local ? "Embeds on save" + (current ? ` · ${Math.ceil(current.bytes / 1024)} KB before compression` : "") :
          "Device fonts are embedded when you save."}
      </span>}
      {device.error && <div role="alert" className="sc-error">{device.error}</div>}
      <div className="sc-ink-row">
        <div className="sc-palette" role="group" aria-label="Selection colour">
          {TEXT_INKS.map(({ key, hex }) => (
            <button key={key} type="button" disabled={!canInk} aria-label={UI.bar[key]} title={UI.bar[key]}
              aria-pressed={colour === hex} style={{ background: hex }} onClick={() => update({ fill: hex })} />
          ))}
          <label className="sc-custom-ink" title="Custom selection colour">
            <input type="color" aria-label="Custom selection colour" disabled={!canInk}
              value={colour ?? "#000000"} onChange={(e) => update({ fill: e.target.value })} />
          </label>
        </div>
        <button type="button" className="sc-reset-type" disabled={!marks.length}
          aria-label="Reset selection style" onClick={() => update({ reset: true })}>Reset</button>
      </div>
    </fieldset>
  );
}
