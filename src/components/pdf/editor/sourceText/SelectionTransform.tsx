import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { displayedSize, makeMapping, normalizeDeg, pdfRectToViewport, viewportRectToPdf, type PageGeometry } from "@/lib/editor";
import { bounds } from "@/lib/editor/sourceBlocks";
import { displayDeltaToPdf } from "@/lib/editor/alignSelection";
import { prepareSelectionRotation } from "@/lib/editor/rotateSelection";
import type { SourceCanvas } from "./useSourceCanvas";
import "./SelectionTransform.css";

type Props = { canvas: SourceCanvas; geometry: PageGeometry };
const fmt = (n: number) => String(Number(n.toFixed(3)));
const labels = {
  x: "X position in points", y: "Y position in points",
  w: "Image width in points", h: "Image height in points",
};
type Field = keyof typeof labels;

export function SelectionTransform({ canvas, geometry }: Props) {
  const box = canvas.picture?.rect ?? bounds(canvas.chosen.map((item) => item.rect));
  const key = JSON.stringify([canvas.keys, box, geometry.rotate, geometry.userUnit, geometry.box]);
  return <Fields key={key} canvas={canvas} geometry={geometry} box={box} />;
}

/** The inspector uses visible-page points (top left origin), never screen pixels.
 * Preserve untouched values at full precision instead of re-parsing the rounded display. */
function Fields({ canvas, geometry, box }: Props & { box: ReturnType<typeof bounds> }) {
  const picture = canvas.picture;
  const unit = geometry.userUnit ?? 1;
  const size = displayedSize(geometry);
  const page = { w: size.w * unit, h: size.h * unit };
  const mapping = makeMapping(geometry, page.w, page.h);
  const rect = pdfRectToViewport(box, mapping);
  const original = picture?.kind === "image" && pdfRectToViewport(picture.image.rect, mapping);
  const initial = { x: fmt(rect.x), y: fmt(rect.y), w: fmt(rect.w), h: fmt(rect.h) };
  const [fields, setFields] = useState(initial);
  const [last, setLast] = useState<"w" | "h">("w");
  const panel = useRef<HTMLFieldSetElement>(null);
  const [angle, setAngle] = useState("");
  const [turnError, setTurnError] = useState("");
  const rotate = useMemo(() => prepareSelectionRotation(canvas.units, geometry), [canvas.units, geometry]);
  const rotating = angle !== "";
  const degrees = Number(angle);
  const angleValid = Math.abs(degrees) <= 359.9 && !!normalizeDeg(degrees);
  const rotated = useMemo(() => angleValid && rotate ? rotate(degrees) : null, [angleValid, rotate, degrees]);
  const overflow = "This rotation would extend beyond the page.";
  const moving = fields.x !== initial.x || fields.y !== initial.y;
  const resizing = !!picture && (fields.w !== initial.w || fields.h !== initial.h);
  const changed = moving || resizing || rotating;
  const value = (key: Field) => fields[key] === initial[key] ? rect[key] :
    fields[key] === "" ? NaN : Number(fields[key]);
  const x = value("x"), y = value("y");
  const factor = value(last) / rect[last];
  const w = resizing && canvas.lockRatio && last === "h" ? rect.w * factor : value("w");
  const h = resizing && canvas.lockRatio && last === "w" ? rect.h * factor : value("h");
  const valid = [x,y,w,h].every(Number.isFinite) && (!resizing || (w >= unit && h >= unit));
  const fits = x >= -1e-6 && y >= -1e-6 && x + w <= page.w + 1e-6 && y + h <= page.h + 1e-6;
  const disabled = canvas.pending || !!canvas.draft || !!canvas.crop || !!canvas.format?.change;
  const allowed = changed && !disabled && (rotating ? !!rotated : valid && fits);

  function update(key: Field, input: string, lock: boolean) {
    setTurnError("");
    if (key === "x" || key === "y") return setFields({ ...fields, [key]: input });
    const other = key === "w" ? "h" : "w";
    setLast(key);
    setFields({ ...fields, [key]: input,
      [other]: lock && Number(input) > 0 ? fmt(Number(input) * rect[other] / rect[key]) : fields[other] });
  }
  const focusEditor = () => panel.current?.closest<HTMLElement>(".pdf-editor")?.focus({ preventScroll: true });
  function cancel() {
    setFields(initial);
    setTurnError("");
    setAngle("");
    if (rotating) focusEditor();
  }
  function applyRotation(objects: typeof rotated) {
    if (!objects || !canvas.transformAdded(objects)) {
      setTurnError(objects ? "The selection changed. Please try again." : overflow);
      return false;
    }
    // This inspector remounts when the envelope changes. Keep keyboard Undo
    // inside the editor even when the focused button or input disappears.
    focusEditor();
    setAngle("");
    setTurnError("");
    return true;
  }
  async function apply() {
    if (!allowed) return false;
    if (rotating) return applyRotation(rotated);
    const ok = resizing && picture
      ? await canvas.resizePicture(viewportRectToPdf({ x, y, w, h }, mapping))
      : await canvas.move(canvas.chosen, displayDeltaToPdf((x - rect.x) / unit, (rect.y - y) / unit, geometry.rotate));
    if (ok) cancel();
    return ok;
  }

  // A Save or page change commits the whole draft. Invalid entries stay visible;
  // changing selection or invoking a second gesture cannot silently discard them.
  const { transform, setPlacing } = canvas;
  useLayoutEffect(() => {
    if (!changed) return;
    setPlacing(true);
    return () => setPlacing(false);
  }, [changed, setPlacing]);
  useLayoutEffect(() => {
    if (!changed) return;
    transform.current = { apply, cancel };
    return () => { transform.current = null; };
  });

  const field = (key: Field) => (
    <label key={key}>{key.toUpperCase()}
      <input type="number" disabled={rotating} min={key === "w" || key === "h" ? unit : 0} step="any"
        aria-label={labels[key]} value={fields[key]} onChange={(e) => update(key, e.target.value, canvas.lockRatio)} />
    </label>
  );
  return (
    <fieldset ref={panel} className="sc-dimensions" disabled={disabled} onKeyDown={(e) => {
      if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.type === "number") {
        e.preventDefault();
        void apply();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        canvas.cancel();
        setTurnError("");
        canvas.boxes.current.get(canvas.keys[0])?.focus({ preventScroll: true });
      }
    }}>
      <legend title="Measured from the top-left of the visible page">{picture ? "Position & size" : "Position"} · pt</legend>
      <div className="sc-size-fields">{field("x")}{field("y")}</div>
      {rotate && <div className="sc-size-fields sc-turn" role="group" aria-label="Rotate selection">
        {[-90, 90].map((step) => {
          const label = step < 0 ? "Rotate selection left 90°" : "Rotate selection right 90°";
          return <button key={step} type="button" className="btn btn--ghost btn--sm"
            aria-label={label} title={label} disabled={changed} onClick={() => applyRotation(rotate(step))}>
            <Icon name="rotate" size={16} style={{ transform: step < 0 ? "scaleX(-1)" : undefined }} />
          </button>;
        })}
        <label title="Positive angles rotate clockwise">Rotate by
          <input type="number" step="0.1" min="-359.9" max="359.9" placeholder="0" value={angle}
            aria-label="Rotate selection by degrees clockwise" aria-invalid={rotating && !rotated}
            disabled={moving || resizing} onChange={(e) => { setAngle(e.target.value); setTurnError(""); }} />°
        </label>
      </div>}
      {picture && <>
        <div className="sc-size-fields">{field("w")}{field("h")}</div>
        <label className="sc-ratio">
          <input type="checkbox" disabled={canvas.tilted} checked={canvas.lockRatio} onChange={(e) => {
            canvas.setLockRatio(e.target.checked);
            if (e.target.checked && resizing) update(last, fields[last], true);
          }} /> Keep aspect ratio
        </label>
      </>}
      {(turnError || rotating && !rotated) && <div className="sc-error" role="status">
        {turnError || (angleValid ? overflow : "Enter a nonzero angle from −359.9° to 359.9°.")}
      </div>}
      {!rotating && changed && (!valid || !fits) && <div className="sc-error" role="status">
        {!valid ? "Enter valid coordinates and a positive size." : "This placement extends beyond the page."}
      </div>}
      <div className="sc-actions">
        {changed && <>
          <button type="button" className="btn btn--primary btn--sm" disabled={!allowed} onClick={apply}>
            {rotating ? "Rotate" : resizing ? moving ? "Apply" : "Resize" : "Move"}
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={canvas.cancel}>Cancel</button>
        </>}
        {picture && original && !changed &&
          (Math.abs(rect.w - original.w) > 0.001 || Math.abs(rect.h - original.h) > 0.001) &&
          <button type="button" className="btn btn--ghost btn--sm"
            title="Restore original dimensions at the current top-left corner"
            disabled={x + original.w > page.w + 1e-6 || y + original.h > page.h + 1e-6}
            onClick={() => void canvas.resizePicture(viewportRectToPdf({
              x, y, w: original.w, h: original.h,
            }, mapping))}>Original size</button>}
      </div>
    </fieldset>
  );
}
