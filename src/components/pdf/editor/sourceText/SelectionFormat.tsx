import {
  LETTER_SPACING_MAX_PT, LETTER_SPACING_MIN_PT, SIZE_MAX_PT, SIZE_MIN_PT, TEXT_INKS,
} from "@/lib/editor/sourceText";
import { UI } from "@/lib/editor/sourceTextCopy";
import type { SourceCanvas } from "./useSourceCanvas";

const shown = (n?: number) => n === undefined || !Number.isFinite(n) ? "" : Number(n.toFixed(3));

export function SelectionFormat({ canvas }: { canvas: SourceCanvas }) {
  const { format, pending } = canvas;
  const { style, change, update } = format;
  if (!style) return null;
  const busy = pending || (canvas.frozen && !change);
  const disabled = busy || !!format.error;
  const controls = (["bold", "italic"] as const).map((key) => {
    const reason = key === "bold" ? style.boldReason : style.italicReason;
    const title = key === "bold" ? "Bold" : "Italic";
    return <button key={key} className="sc-face" type="button"
      title={reason ?? title} aria-label={title} disabled={!!reason}
      aria-pressed={style[key] ?? "mixed"} onClick={() => update({ [key]: !style[key] })}>
      {key === "bold" ? <b>B</b> : <i>I</i>}
    </button>;
  });
  return (
    <fieldset className="sc-dimensions sc-format" disabled={busy} onKeyDown={(e) => {
      if (e.key === "Escape" && change) {
        e.preventDefault();
        e.stopPropagation();
        canvas.cancel();
        canvas.boxes.current.get(canvas.keys[0])?.focus({ preventScroll: true });
      } else if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.type === "number") {
        e.preventDefault();
        if (change && !disabled) void canvas.finish();
      }
    }}>
      <legend>Typography · pt</legend>
      <div className="sc-size-fields">
        <label title={style.canSize ? "Font size" : "The PDF fixes the size of a selected line."}>Size
          <input type="number" aria-label="Font size in points" step="any" min={SIZE_MIN_PT} max={SIZE_MAX_PT}
            disabled={!style.canSize} placeholder={change?.sizePt === undefined ? "Mixed" : ""}
            value={shown(change?.sizePt ?? style.size)} onChange={(e) => update({ sizePt: e.target.valueAsNumber })} />
        </label>
        <label title="Extra space between letters">Letters
          <input type="number" aria-label="Letter spacing in points" step="any"
            min={LETTER_SPACING_MIN_PT} max={LETTER_SPACING_MAX_PT}
            placeholder={change?.letterSpacingPt === undefined ? "Mixed" : ""}
            value={shown(change?.letterSpacingPt ?? style.spacing)}
            onChange={(e) => update({ letterSpacingPt: e.target.valueAsNumber })} />
        </label>
      </div>
      {style.hasLeading && <div className="sc-size-fields">
        <label title="Distance between baselines. Changing the font size adjusts this automatically.">
          Line spacing
          <input type="number" aria-label="Line spacing in points" step="any" min={1} max={720}
            placeholder={change?.sizePt !== undefined ? "Auto" : "Mixed"}
            value={shown(change?.leading ?? (change?.sizePt !== undefined ? undefined : style.leading))}
            onChange={(e) => update({ leading: e.target.valueAsNumber })} />
        </label>
      </div>}
      <div className="sc-ink-row">
        {controls}
        <div className="sc-palette" role="group" aria-label="Text colour"
          title={!style.canColour ? "The PDF fixes the colour of a selected line." : undefined}>
          {TEXT_INKS.map(({ key, hex }) => (
            <button key={key} type="button" disabled={!style.canColour}
              title={UI.bar[key]} aria-label={UI.bar[key]} aria-pressed={style.fill === hex}
              style={{ background: hex }} onClick={() => update({ fill: hex })} />
          ))}
          <label className="sc-custom-ink" title={style.fill ?? "Mixed colours"}>
            <input type="color" aria-label="Custom text colour" disabled={!style.canColour}
              value={style.fill ?? "#000000"} onChange={(e) => update({ fill: e.target.value })} />
          </label>
        </div>
      </div>
      {format.error && <div className="sc-error" role="alert">{format.error}</div>}
      {format.display?.warning && <div role="status">{format.display.warning}</div>}
      {change && <div className="sc-actions">
        <button className="btn btn--primary btn--sm" type="button" disabled={disabled}
          onClick={() => void canvas.finish()}>Apply style</button>
        <button className="btn btn--ghost btn--sm" type="button" onClick={canvas.cancel}>Cancel</button>
        {format.checking ? <span role="status">Checking…</span> :
          format.display && <span role="status">Preview</span>}
      </div>}
      {!change && style.modified && <button type="button" className="sc-reset-type"
        title="Keep the edited words and position" onClick={() => update({ reset: true })}>Reset typography</button>}
    </fieldset>
  );
}
