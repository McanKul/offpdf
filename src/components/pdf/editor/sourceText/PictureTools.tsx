import { useLayoutEffect, useRef } from "react";
import { Icon } from "@/components/ui/Icon";
import type { PageGeometry } from "@/lib/editor";
import { pictureAngle, rotateOffset, type PictureTool } from "./pictureGeometry";
import { cropPreset, dragCrop, type CropSide } from "./pictureCrop";
import type { SourceCanvas } from "./useSourceCanvas";

const tools: [PictureTool, string][] = [
  ["left", "Rotate left 90°"], ["right", "Rotate right 90°"],
  ["flipX", "Flip horizontally"], ["flipY", "Flip vertically"],
];

const ratios = [["Free", null], ["1:1", 1], ["4:3", 4 / 3], ["3:4", 3 / 4], ["16:9", 16 / 9]] as const;

export function PictureTools({ canvas, geometry }: { canvas: SourceCanvas; geometry: PageGeometry }) {
  const { picture } = canvas;
  if (!picture) return null;
  if (canvas.tilted) return (
    <fieldset className="sc-picture" disabled={canvas.frozen} aria-label="Image editing">
      <div className="sc-crop-note">This rotated image can be moved or resized proportionally.</div>
      <button type="button" className="btn btn--ghost btn--sm" aria-keyshortcuts="Delete Backspace"
        onClick={() => void canvas.removePicture()}><Icon name="trash" size={16} />Delete image</button>
    </fieldset>
  );
  const effects = picture.edit?.effects;
  return (
    <fieldset className="sc-picture" disabled={canvas.frozen} aria-label="Image editing">
      <div className="sc-picture-main">
        <button type="button" className="btn btn--primary btn--sm" aria-label="Replace image"
          title="Choose another image to fill this frame"
          onClick={() => void canvas.replacePicture(geometry)}><Icon name="image" size={15} />Replace</button>
        <button type="button" className="btn btn--ghost btn--sm" title="Crop image"
          onClick={() => canvas.startCrop(geometry)}><Icon name="crop" size={15} />Crop</button>
      </div>
      <div className="sc-picture-tools">
        {tools.map(([tool, label]) => (
          <button key={tool} type="button" title={label} aria-label={label}
            aria-pressed={tool === "flipX" || tool === "flipY" ? !!effects?.[tool] : undefined}
            onClick={() => void canvas.transformPicture(geometry, tool)}>
            {tool === "left" || tool === "right"
              ? <Icon name="rotate" size={16} style={{ transform: tool === "left" ? "scaleX(-1)" : undefined }} />
              : <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth={1.8} strokeLinejoin="round"
                  style={{ transform: tool === "flipY" ? "rotate(90deg)" : undefined }}>
                  <path d="M12 2v20" strokeDasharray="3 2" />
                  <path d="M8 4v16H2zM16 4v16h6z" />
                </svg>}
          </button>
        ))}
        <button type="button" className="sc-picture-delete" aria-label="Delete image"
          aria-keyshortcuts="Delete Backspace" title="Delete image (Delete or Backspace)"
          onClick={() => void canvas.removePicture()}><Icon name="trash" size={16} /></button>
      </div>
      {(effects?.crop || (picture.kind === "image" && picture.image.savedCrop &&
        !picture.edit?.effects?.replacement && !picture.edit?.effects?.revealOriginal)) &&
        <button type="button" className="btn btn--ghost btn--sm sc-picture-fit"
        title="Reveal the entire image inside this frame" onClick={() => void canvas.transformPicture(geometry, "fit")}>
        Fit image
      </button>}
    </fieldset>
  );
}

export function PictureCropPanel({ canvas }: { canvas: SourceCanvas }) {
  const { crop, pending } = canvas;
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView?.({ block: "nearest" });
  }, []);
  if (!crop) return null;
  const { fields, valid } = crop;
  function side(name: CropSide, label: string) {
    return <label>{label}
      <input aria-label={"Crop " + name + " in percent"} type="number" min={0} max={100} step="any"
        aria-invalid={!valid} value={fields[name]} disabled={pending}
        onChange={(e) => canvas.cropMargin(name, e.target.value)} />
    </label>;
  }
  return (
    <section className="sc-panel sc-crop-panel" ref={panel} tabIndex={-1} data-source-text=""
      aria-label="Crop image" onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          canvas.cancel();
        } else if (e.key.startsWith("Arrow") && !(e.target instanceof HTMLInputElement) && valid) {
          e.stopPropagation();
          e.preventDefault();
          const unit = (e.shiftKey ? 10 : 1) / (crop.geometry.userUnit ?? 1);
          const dx = e.key === "ArrowRight" ? unit : e.key === "ArrowLeft" ? -unit : 0;
          const dy = e.key === "ArrowDown" ? unit : e.key === "ArrowUp" ? -unit : 0;
          const offset = rotateOffset(dx, dy, -pictureAngle(crop.picture));
          canvas.cropRegion(dragCrop(crop, "move", offset.x / crop.frameW, offset.y / crop.frameH));
        } else if (e.key === "Enter") {
          e.stopPropagation();
          if (!(e.target instanceof HTMLButtonElement)) {
            e.preventDefault();
            void canvas.finish();
          }
        }
      }}>
      <div className="sc-title"><strong>Crop image</strong>
        <button type="button" className="btn btn--ghost btn--sm" disabled={pending}
          onClick={() => canvas.startCrop(crop.geometry)}>Reset</button>
      </div>
      <div className="sc-modes sc-crop-presets" role="group" aria-label="Crop aspect ratio">
        {ratios.map(([label, ratio]) => (
          <button key={label} type="button" aria-pressed={crop.ratio === ratio}
            disabled={pending || (ratio !== null && cropPreset(crop, ratio).ratio !== ratio)}
            onClick={() => canvas.cropPreset(ratio)}>{label}</button>
        ))}
      </div>
      <div>Drag the corners to resize. Drag inside or use the arrow keys to move the crop.</div>
      <fieldset className="sc-dimensions">
        <legend>Trim edges · %</legend>
        <div className="sc-size-fields">{side("left", "Left")}{side("right", "Right")}</div>
        <div className="sc-size-fields">{side("top", "Top")}{side("bottom", "Bottom")}</div>
      </fieldset>
      {crop.ratio !== null && <div className="sc-crop-note">Entering margins switches to free crop.</div>}
      {!crop.valid && <div role="alert" className="sc-error">Use positive margins or zero and leave at least one PDF unit on each side.</div>}
      <div className="sc-actions">
        <button type="button" className="btn btn--primary btn--sm" disabled={pending || !crop.valid}
          onClick={() => void canvas.finish()}><Icon name="check" size={14} />Apply crop</button>
        <button type="button" className="btn btn--ghost btn--sm" disabled={pending} onClick={canvas.cancel}>Cancel</button>
      </div>
    </section>
  );
}
