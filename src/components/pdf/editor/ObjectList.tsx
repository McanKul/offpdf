import { useMemo, type ReactNode } from "react";
import { Icon } from "@/components/ui/Icon";
import { isNearlySquare, type EditObject } from "@/lib/editor";
import { layerStack } from "@/lib/editor/layerOrder";
import { listLabel } from "@/lib/editor/sourceTextCopy";
import type { CanvasGroup } from "@/lib/editor/types";
import { useLayerOrder, type PlaceLayer } from "./useLayerOrder";
import "./ObjectList.css";

function labelFor(obj: EditObject, layer: string): string {
  const page = `p${obj.pageIndex + 1}`;
  // A text change is not a layer object: no layer number, never "Rectangle".
  if (obj.kind === "sourceText") return listLabel(obj.text, obj.pageIndex + 1);
  if (obj.kind === "text") {
    const t = obj.content.trim() || "Text";
    return `Text: ${t.length > 18 ? `${t.slice(0, 18)}…` : t} · ${page} · ${layer}`;
  }
  if (obj.kind === "image") return `Image · ${page} · ${layer}`;
  if (obj.kind === "roundRect") return `Round rect · ${page} · ${layer}`;
  if (obj.kind === "ellipse") {
    return `${isNearlySquare(obj.rect) ? "Circle" : "Ellipse"} · ${page} · ${layer}`;
  }
  if (obj.kind === "triangle") return `Triangle · ${page} · ${layer}`;
  if (obj.kind === "star") return `Star · ${page} · ${layer}`;
  if (obj.kind === "vector") return `Vector · ${page} · ${layer}`;
  if (obj.kind === "hexagon") return `Hexagon · ${page} · ${layer}`;
  if (obj.kind === "bubble") return `Bubble · ${page} · ${layer}`;
  if (obj.kind === "arrow") return `Arrow · ${page} · ${layer}`;
  if (obj.kind === "line") return `Line · ${page} · ${layer}`;
  if (obj.kind === "ink") return `Drawing · ${page} · ${layer}`;
  if (obj.kind === "link") {
    if (obj.action.type === "uri") {
      const u = obj.action.uri.trim() || "Link";
      return `Link: ${u.length > 22 ? `${u.slice(0, 22)}…` : u} · ${page}`;
    }
    return `Link: page ${obj.action.destPageIndex + 1} · ${page}`;
  }
  if (obj.kind === "note") return `Note · ${page}`;
  if (obj.kind === "highlight") return `Highlight · ${page}`;
  if (obj.kind === "underline") return `Underline · ${page}`;
  if (obj.kind === "strikeout") return `Strikeout · ${page}`;
  if (obj.kind === "markupInk") return `Ink annot · ${page}`;
  if (obj.kind === "redact") return `Redaction · ${page}`;
  return `${isNearlySquare(obj.rect) ? "Square" : "Rectangle"} · ${page} · ${layer}`;
}

export function ObjectList({
  objects,
  selectedIds,
  groups,
  onPlace,
  isHidden,
  renderActions,
  onPick,
  hideDelete,
  onSelect,
  onDelete,
}: {
  objects: EditObject[];
  selectedIds: string[];
  groups?: CanvasGroup[];
  onPlace?: PlaceLayer;
  isHidden?: (obj: EditObject) => boolean;
  renderActions?: (obj: EditObject) => ReactNode;
  onPick?: (id: string, additive: boolean) => void;
  hideDelete?: boolean;
  onSelect: (ids: string[]) => void;
  onDelete: (ids: string[]) => void;
}) {
  const stack = useMemo(() => layerStack(objects, groups, isHidden), [objects, groups, isHidden]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const { list, drag, setDrag, drop, onKey } = useLayerOrder(stack, onPlace);
  if (objects.length === 0) {
    return (
      <div className="pdf-editor__object-list muted" style={{ fontSize: 12.5 }}>
        No objects yet. Choose a tool and draw on the page.
      </div>
    );
  }

  return (
    <ul className="pdf-editor__object-list" ref={list} aria-label="Edit objects">
      {(onPlace || renderActions ? objects.slice().reverse() : objects).map((obj) => {
        const selected = selectedSet.has(obj.id);
        const layer = stack.get(obj.id);
        const label = labelFor(obj, layer ? `${layer.rank}/${layer.count}` : "");
        const disabled = obj.kind !== "sourceText" && (obj.locked || isHidden?.(obj));
        const dragging = drag && layer && layer.members === stack.get(drag.id)?.members;
        return (
          <li key={obj.id} data-layer-id={layer && obj.id} data-dragging={dragging || undefined}
            data-drop={drop?.targetId === obj.id ? drop.side : undefined}>
            {onPlace && layer?.movable && layer.count > layer.members.length && (
              <button type="button" className="pdf-editor__layer-grip"
                aria-label={`Reorder ${layer.members.length > 1 ? "group containing " : ""}${label}`}
                aria-keyshortcuts="ArrowUp ArrowDown Home End"
                title="Drag to reorder · ↑ ↓ one step · Home / End to front / back"
                onPointerDown={(e) => {
                  if (drag || e.button !== 0) return;
                  e.preventDefault();
                  setDrag({ id: obj.id, pointerId: e.pointerId });
                }}
                onKeyDown={(e) => onKey(e, obj.id)}
              >
                <Icon name="grip" size={15} />
              </button>
            )}
            <button
              type="button"
              aria-pressed={selected}
              disabled={disabled}
              className={`pdf-editor__object-item${selected ? " is-selected" : ""}`}
              onClick={(e) => {
                if (onPick) return onPick(obj.id, e.shiftKey || e.metaKey || e.ctrlKey);
                if (e.shiftKey || e.metaKey || e.ctrlKey) {
                  onSelect(
                    selected
                      ? selectedIds.filter((id) => id !== obj.id)
                      : [...selectedIds, obj.id],
                  );
                  return;
                }
                onSelect([obj.id]);
              }}
            >
              {label}
            </button>
            {renderActions?.(obj)}
            {selected && !disabled && !hideDelete && (
              <button
                type="button"
                className="pdf-editor__object-delete"
                aria-label={`Delete ${label}`}
                onClick={() => onDelete([obj.id])}
              >
                ✕
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
