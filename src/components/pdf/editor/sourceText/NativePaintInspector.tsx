import { useRef, useState, type FocusEvent } from "react";
import { Icon } from "@/components/ui/Icon";
import { displayedSize, makeMapping, pdfRectToViewport, viewportRectToPdf, type CssRect } from "@/lib/editor";
import { isPaintAnchor, type NativePaintItem } from "@/lib/editor/nativePaint";
import type { PageLayout } from "../PageSurface";
import type { NativePaintControls } from "./NativePaint";

type Props = {
  paint: NativePaintControls; item: NativePaintItem; name: string; layout: PageLayout;
  unified?: boolean; disabled: boolean; peers: NativePaintItem[]; index: number; first: number; last: number;
};
const colors = ["#111827", "#ffffff", "#275ee8", "#129567", "#ef7928", "#d33451"];
const fmt = (n: number) => String(Number(n.toFixed(3)));
const names = { x: "X position", y: "Y position", w: "Width", h: "Height" };

function Ink({ channel, value, commit }: { channel: string; value: string; commit: (color: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState(value);
  return <div className="np-ink">
    <div className="sc-title"><strong>{channel}</strong>
      <button type="button" className="np-color" onClick={() => input.current?.click()}
        aria-label={"Choose custom " + channel.toLowerCase()}>
        <span style={{ backgroundColor: picked }} className="np-dot" />{picked.toUpperCase()}
      </button>
    </div>
    <div className="sc-palette" role="group" aria-label={channel + " colors"}>
      {colors.map((color) => <button type="button" key={color} style={{ backgroundColor: color }}
        title={color} aria-label={channel + " " + color} aria-pressed={value.toLowerCase() === color}
        onClick={() => { setPicked(color); if (color !== value.toLowerCase()) commit(color); }} />)}
      <label className="sc-custom-ink">
        <input ref={input} aria-label={channel + " color"} type="color" value={picked}
          onChange={(e) => setPicked(e.currentTarget.value)} />
      </label>
    </div>
    {picked.toLowerCase() !== value.toLowerCase() && <div className="sc-actions">
      <button type="button" className="btn btn--primary btn--sm" onClick={() => commit(picked)}>
        Apply {channel.toLowerCase()}
      </button>
      <button type="button" className="btn btn--ghost btn--sm" onClick={() => setPicked(value)}>Cancel</button>
    </div>}
  </div>;
}

function Geometry({ item, paint, layout, disabled }: Pick<Props, "paint" | "item" | "layout" | "disabled">) {
  const [problem, setProblem] = useState("");
  const { geometry } = layout;
  const unit = geometry.userUnit ?? 1;
  const size = displayedSize(geometry);
  const width = size.w * unit, height = size.h * unit;
  const mapping = makeMapping(geometry, width, height);
  const rect = pdfRectToViewport(item.rect, mapping);
  const limits = item.moveBounds && pdfRectToViewport(item.moveBounds, mapping);
  const fixedX = !!limits && rect.w >= limits.w - 1e-6;
  const fixedY = !!limits && rect.h >= limits.h - 1e-6;
  const image = item.kind === "image";
  const resize = !isPaintAnchor(item) || (image && item.canResize);
  const proportional = image && (item.fixedRatio || (paint.lockRatio ?? true));
  function finish(key: keyof CssRect, e: FocusEvent<HTMLInputElement>) {
    const input = e.currentTarget;
    const old = fmt(rect[key]);
    if (input.value === old) return;
    const value = input.valueAsNumber;
    input.value = old;
    if (disabled || Math.abs(value - rect[key]) <= 1e-6) return;
    const dimension = key === "w" || key === "h";
    if (!Number.isFinite(value) || value < 0 || (dimension && value <= 0)) {
      setProblem("Enter a valid position and positive size.");
      return;
    }
    const next = { ...rect, [key]: value };
    if (proportional && dimension) {
      const other = key === "w" ? "h" : "w";
      next[other] = rect[other] * value / rect[key];
    }
    if (image && dimension && (next.w < unit - 1e-8 || next.h < unit - 1e-8)) {
      setProblem("Both image dimensions must be at least " + fmt(unit) + " pt.");
      return;
    }
    if (next.x + next.w > width + 1e-6 || next.y + next.h > height + 1e-6) {
      setProblem("Keep the selection on the page.");
      return;
    }
    if (limits && (next.x < limits.x - 1e-6 || next.y < limits.y - 1e-6 ||
      next.x + next.w > limits.x + limits.w + 1e-6 || next.y + next.h > limits.y + limits.h + 1e-6)) {
      setProblem("Outside the PDF clip. Drag on the page to stop at its edge.");
      return;
    }
    setProblem("");
    // Only change the edited component. Re-parsing all four rounded fields
    // would slightly move or resize artwork every time the user pressed Enter.
    const proposed = viewportRectToPdf(next, mapping);
    // The image planner distinguishes an exact request from a rounded
    // preview. Keep untouched axes identical across the viewport round trip.
    for (const axis of ["x", "y", "w", "h"] as const) {
      if (Math.abs(proposed[axis] - item.rect[axis]) < 1e-9) proposed[axis] = item.rect[axis];
    }
    paint.apply(item.locator, { rect: proposed });
  }
  function field(key: keyof CssRect) {
    const dimension = key === "w" || key === "h";
    return <label>{key.toUpperCase()}
      <input type="number" aria-label={names[key] + " in points"} min={dimension && image ? unit : 0} step="any"
        defaultValue={fmt(rect[key])} disabled={dimension ? !rect[key] : key === "x" ? fixedX : fixedY}
        onChange={() => setProblem("")} onBlur={(e) => finish(key, e)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Escape") e.currentTarget.value = fmt(rect[key]);
          e.currentTarget.blur();
        }} />
    </label>;
  }
  return <fieldset className="sc-dimensions">
    <legend title="From the top left of the visible page">{resize ? "Position & size" : "Position"} · pt</legend>
    <div className="sc-size-fields">{field("x")}{field("y")}</div>
    {(fixedX || fixedY) && <div className="sc-detail">{fixedX && fixedY ? "Fills the PDF clip. Resize to move."
      : fixedX ? "Full width · Drag up or down." : "Full height · Drag left or right."}</div>}
    {resize && <div className="sc-size-fields">{field("w")}{field("h")}</div>}
    {image && resize && <label className="sc-ratio">
      <input type="checkbox" checked={proportional} disabled={item.fixedRatio || !paint.setLockRatio}
        onChange={(e) => paint.setLockRatio?.(e.currentTarget.checked)} /> Keep aspect ratio
    </label>}
    {problem && <div className="sc-error" role="alert">{problem}</div>}
  </fieldset>;
}

export function NativePaintInspector({ unified, paint, item, name, layout, index, peers, first, last, disabled }: Props) {
  const id = item.locator;
  const vector = !isPaintAnchor(item);
  const blocked = item.changed && item.originalRank !== undefined &&
    (item.originalRank < peers[first].rank || item.originalRank > peers[last].rank);
  const acrossLock = item.originalRank !== undefined &&
    (item.originalRank < peers[0].rank || item.originalRank > peers[peers.length - 1].rank);
  return <fieldset className="np-inspector" disabled={disabled}>
    <div className="sc-title"><strong>{name}</strong>
      {item.changed && <button type="button" className="sc-reset-type" disabled={blocked} onClick={() => paint.restore(id)}>
        {vector ? "Restore original" : "Restore order"}
      </button>}
    </div>
    {blocked && <div className="sc-detail">{acrossLock ? "A locked layer or group blocks the original position." :
      "Restore the order of moved images or shapes first so that text stays in reading order."}</div>}
    {!unified && peers.length > 1 && <div className="sc-actions" role="group" aria-label="Drawing order">
      {([["Bring to front", "chevronsUp", last], ["Bring forward", "chevronUp", index + 1],
        ["Send backward", "chevronDown", index - 1], ["Send to back", "chevronsDown", first]] as const)
        .map(([label, icon, i]) => <button key={label} type="button" className="btn btn--ghost btn--sm"
          title={label} aria-label={label} disabled={i < first || i > last || index === i}
          onClick={() => paint.reorder(id, peers[i].locator, i > index ? "above" : "below")}>
          <Icon name={icon} size={15} />
        </button>)}
    </div>}
    {(vector || item.canMove) && <Geometry key={JSON.stringify([id, item.rect, layout.geometry])}
      paint={paint} item={item} layout={layout} disabled={disabled} />}
    {vector ? <>
      {item.fill && <Ink key={id + ":fill:" + item.fill} channel="Fill" value={item.fill}
        commit={(fill) => paint.apply(id, { fill })} />}
      {item.stroke && <Ink key={id + ":stroke:" + item.stroke} channel="Stroke" value={item.stroke}
        commit={(stroke) => paint.apply(id, { stroke })} />}
      <div className="sc-detail">Shift constrains a drag. Alt / Option turns off snapping.</div>
    </> : <>
      {item.canOpen && paint.openSource && <div className="sc-actions">
        {item.kind === "image" && paint.replacePicture &&
          <button type="button" className="btn btn--primary btn--sm" aria-label="Replace image"
            title="Choose another image to fill this frame" onClick={() => void paint.replacePicture?.(layout.geometry)}>
            <Icon name="image" size={14} />Replace
          </button>}
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => paint.openSource?.(id)}>
          <Icon name="pencil" size={14} />{item.kind === "image" ? "Edit image" : "Edit text"}
        </button>
      </div>}
      {(item.geometryHint || !item.canMove) && <div className="sc-detail">{item.geometryHint ??
        (item.kind === "image" ? "Reordering keeps the image in place." : "Only the drawing order can be changed here.")}
      </div>}
    </>}
  </fieldset>;
}
