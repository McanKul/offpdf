import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "@/components/ui/Icon";
import "./CanvasActionMenu.css";

export type CanvasAction = {
  label: string; icon: IconName; run: () => void; shortcut?: string; destructive?: boolean;
};
export type MenuAnchor = { x: number; y: number; focus: HTMLElement | SVGElement };

/** Outside the scrolling page: opening the menu must not move or zoom the PDF. */
export function CanvasActionMenu({ anchor, groups, close }: {
  anchor: MenuAnchor; groups: CanvasAction[][]; close: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const dismiss = useRef(close);
  useLayoutEffect(() => { dismiss.current = close; });
  useLayoutEffect(() => {
    const el = menu.current!;
    const margin = 8;
    const reposition = () => {
      const { width, height } = el.getBoundingClientRect();
      el.style.left = Math.max(margin, Math.min(anchor.x, window.innerWidth - width - margin)) + "px";
      el.style.top = Math.max(margin, Math.min(anchor.y, window.innerHeight - height - margin)) + "px";
    };
    reposition();
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reposition);
    watch?.observe(el);
    const outside = (e: Event) => {
      if (e.target instanceof Node && el.contains(e.target)) return;
      dismiss.current();
    };
    const blur = () => dismiss.current();
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("scroll", outside, true);
    window.addEventListener("resize", blur);
    window.addEventListener("blur", blur);
    el.querySelector("button")?.focus({ preventScroll: true });
    return () => {
      watch?.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", blur);
      window.removeEventListener("blur", blur);
    };
  }, [anchor]);

  function finish(action?: CanvasAction) {
    close();
    if (anchor.focus.isConnected) anchor.focus.focus({ preventScroll: true });
    action?.run();
  }
  function navigate(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); finish(); return; }
    const buttons = Array.from(menu.current!.querySelectorAll("button"));
    const i = buttons.findIndex((b) => b === document.activeElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 :
      e.key === "ArrowDown" ? i + 1 : e.key === "ArrowUp" ? i - 1 : null;
    if (next === null) return;
    e.preventDefault();
    buttons[(next + buttons.length) % buttons.length]?.focus();
  }
  return createPortal(<div ref={menu} role="menu" aria-label="Canvas actions" className="canvas-action-menu"
    onKeyDown={navigate} onContextMenu={(e) => e.preventDefault()} onPointerDown={(e) => e.stopPropagation()}>
    {groups.filter((g) => g.length).map((group, i) => <div role="group" key={i}>
      {group.map((action) => <button key={action.label} type="button" role="menuitem" tabIndex={-1}
        className={action.destructive ? "is-destructive" : undefined} onClick={() => finish(action)}>
        <Icon name={action.icon} size={16} /><span>{action.label}</span>
        {action.shortcut && <kbd>{action.shortcut}</kbd>}
      </button>)}
    </div>)}
  </div>, document.body);
}
