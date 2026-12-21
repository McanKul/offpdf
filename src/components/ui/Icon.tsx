/**
 * Inline SVG icon set (stroke-based, 24×24). Bundled locally so the app needs
 * no icon font or network request. Add new glyphs to `PATHS`.
 */
import type { CSSProperties } from "react";

export type IconName =
  | "merge"
  | "split"
  | "delete"
  | "extract"
  | "rotate"
  | "reorder"
  | "optimize"
  | "compress"
  | "image"
  | "wrench"
  | "hash"
  | "scanText"
  | "minus"
  | "unlock"
  | "droplet"
  | "crop"
  | "badge"
  | "compare"
  | "stamp"
  | "poster"
  | "home"
  | "search"
  | "settings"
  | "info"
  | "shield"
  | "folder"
  | "folderOpen"
  | "file"
  | "fileText"
  | "upload"
  | "grip"
  | "x"
  | "check"
  | "checkCircle"
  | "chevronDown"
  | "chevronRight"
  | "alertTriangle"
  | "trash"
  | "play"
  | "stop"
  | "external"
  | "plus"
  | "sun"
  | "moon"
  | "monitor"
  | "lock"
  | "arrowRight"
  | "undo"
  | "sparkles"
  | "eyedropper"
  | "chevronUp"
  | "chevronsUp"
  | "chevronsDown"
  | "mousePointer"
  | "hand"
  | "type"
  | "textCursor"
  | "square"
  | "rectangle"
  | "squareFill"
  | "slash"
  | "pencil"
  | "alignLeft"
  | "alignCenter"
  | "alignRight"
  | "alignTop"
  | "alignMiddle"
  | "alignBottom"
  | "copy"
  | "group"
  | "ungroup"
  | "clipboard"
  | "circle"
  | "ellipse"
  | "triangle"
  | "star"
  | "roundSquare"
  | "hexagon"
  | "bubble"
  | "keyboard";

const PATHS: Record<IconName, JSX.Element> = {
  group: <>
    <rect x="2" y="2" width="20" height="20" rx="3" strokeDasharray="3 2" />
    <rect x="6" y="6" width="8" height="7" rx="1" />
    <path d="M15 11h3v7h-8v-4" />
  </>,
  ungroup: <>
    <rect x="2" y="2" width="9" height="8" rx="1.5" />
    <rect x="13" y="14" width="9" height="8" rx="1.5" />
    <path d="M15 3h6v6M3 15v6h6" strokeDasharray="2 3" />
  </>,
  merge: (
    <>
      <path d="M7 3v6a3 3 0 0 0 3 3h8" />
      <path d="M7 21v-6" />
      <path d="m15 8 3 4-3 4" />
    </>
  ),
  split: (
    <>
      <path d="M17 3h4v4" />
      <path d="M21 3 13 11" />
      <path d="M3 7V3h4" />
      <path d="M3 3l8 8" />
      <path d="M11 13v8" />
    </>
  ),
  delete: (
    <>
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <path d="M9 12h6" />
    </>
  ),
  extract: (
    <>
      <path d="M14 3v4a1 1 0 0 0 1 1h4" />
      <path d="M5 3h9l5 5v6" />
      <path d="M5 3v18h6" />
      <path d="m15 18 3 3 3-3" />
      <path d="M18 14v7" />
    </>
  ),
  rotate: (
    <>
      <path d="M21 12a9 9 0 1 1-3-6.7" />
      <path d="M21 3v5h-5" />
    </>
  ),
  reorder: (
    <>
      <path d="M3 6h13" />
      <path d="M3 12h9" />
      <path d="M3 18h13" />
      <path d="m18 9 3 3-3 3" />
    </>
  ),
  optimize: (
    <>
      <path d="M12 3v3" />
      <path d="M12 18v3" />
      <path d="M3 12h3" />
      <path d="M18 12h3" />
      <circle cx="12" cy="12" r="4" />
    </>
  ),
  compress: (
    <>
      <path d="M9 4v5H4" />
      <path d="M4 9 9 4" />
      <path d="M15 20v-5h5" />
      <path d="m20 15-5 5" />
      <path d="M20 9h-5V4" />
      <path d="m20 4-5 5" />
      <path d="M4 15h5v5" />
      <path d="m4 20 5-5" />
    </>
  ),
  image: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="8.5" cy="8.5" r="1.6" />
      <path d="m21 15-4.5-4.5L5 21" />
    </>
  ),
  wrench: (
    <path d="M14.5 6.5a4 4 0 0 0-5.3 5.3l-5.5 5.5a1.5 1.5 0 0 0 2.1 2.1l5.5-5.5a4 4 0 0 0 5.3-5.3l-2.4 2.4-2.1-2.1z" />
  ),
  hash: (
    <>
      <path d="M4 9h16" />
      <path d="M4 15h16" />
      <path d="M10 3 8 21" />
      <path d="M16 3l-2 18" />
    </>
  ),
  scanText: (
    <>
      <path d="M3 7V5a2 2 0 0 1 2-2h2" />
      <path d="M17 3h2a2 2 0 0 1 2 2v2" />
      <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
      <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
      <path d="M7 8h10" />
      <path d="M7 12h10" />
      <path d="M7 16h6" />
    </>
  ),
  unlock: (
    <>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 7.5-2" />
    </>
  ),
  droplet: <path d="M12 3s6 5.7 6 10a6 6 0 0 1-12 0c0-4.3 6-10 6-10z" />,
  crop: (
    <>
      <path d="M6 2v14a2 2 0 0 0 2 2h14" />
      <path d="M2 6h14a2 2 0 0 1 2 2v14" />
    </>
  ),
  badge: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12 2.5 2.5L16 9" />
    </>
  ),
  stamp: (
    <>
      <path d="M5 21h14" />
      <path d="M9 13a3 3 0 1 1 6 0c0 1.5-1 2-1 3h-4c0-1-1-1.5-1-3z" />
      <rect x="6" y="16" width="12" height="3" rx="1" />
    </>
  ),
  compare: (
    <>
      <rect x="3" y="4" width="7" height="16" rx="1" />
      <rect x="14" y="4" width="7" height="16" rx="1" />
      <path d="M12 2v20" />
    </>
  ),
  poster: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="1" />
      <path d="M9 3v18" />
      <path d="M15 3v18" />
      <path d="M3 9h18" />
      <path d="M3 15h18" />
    </>
  ),
  home: (
    <>
      <path d="m3 10 9-7 9 7" />
      <path d="M5 9v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-4.2-4.2" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </>
  ),
  shield: (
    <>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  folderOpen: (
    <>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2" />
      <path d="m3 9 1.6 8.2a2 2 0 0 0 2 1.8h10.8a2 2 0 0 0 2-1.8L21 9z" />
    </>
  ),
  file: (
    <>
      <path d="M14 3v4a1 1 0 0 0 1 1h4" />
      <path d="M5 3h9l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
    </>
  ),
  fileText: (
    <>
      <path d="M14 3v4a1 1 0 0 0 1 1h4" />
      <path d="M5 3h9l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
      <path d="M9 13h6" />
      <path d="M9 17h6" />
    </>
  ),
  upload: (
    <>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="m8 8 4-4 4 4" />
      <path d="M12 4v12" />
    </>
  ),
  grip: (
    <>
      <circle cx="9" cy="6" r="1" />
      <circle cx="9" cy="12" r="1" />
      <circle cx="9" cy="18" r="1" />
      <circle cx="15" cy="6" r="1" />
      <circle cx="15" cy="12" r="1" />
      <circle cx="15" cy="18" r="1" />
    </>
  ),
  x: (
    <>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </>
  ),
  check: <path d="M20 6 9 17l-5-5" />,
  checkCircle: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12 2.5 2.5L16 9" />
    </>
  ),
  chevronDown: <path d="m6 9 6 6 6-6" />,
  chevronUp: <path d="m18 15-6-6-6 6" />,
  chevronRight: <path d="m9 6 6 6-6 6" />,
  chevronsUp: (
    <>
      <path d="m17 18-5-5-5 5" />
      <path d="m17 11-5-5-5 5" />
    </>
  ),
  chevronsDown: (
    <>
      <path d="m7 6 5 5 5-5" />
      <path d="m7 13 5 5 5-5" />
    </>
  ),
  eyedropper: (
    <>
      <path d="m2 22 5-5" />
      <path d="M18.4 3.6a2.1 2.1 0 0 1 3 3L10 18H7v-3L18.4 3.6z" />
      <path d="m14 8 3 3" />
    </>
  ),
  mousePointer: <path d="M5 4 14 21l1.5-6.5L22 13z" />,
  hand: (
    <>
      <path d="M18 11V6a2 2 0 0 0-4 0v1" />
      <path d="M14 10V4a2 2 0 0 0-4 0v2" />
      <path d="M10 10.5V6a2 2 0 0 0-4 0v8" />
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
    </>
  ),
  type: (
    <>
      <path d="M4 7V5h16v2" />
      <path d="M12 5v14" />
      <path d="M9 19h6" />
    </>
  ),
  /** I-beam with a small pencil: Edit text (change words already on the page). */
  textCursor: (
    <>
      <path d="M4 4c1.9 0 3.5 1 3.5 2.4v11.2C7.5 19 5.9 20 4 20" />
      <path d="M11 4c-1.9 0-3.5 1-3.5 2.4M11 20c-1.9 0-3.5-1-3.5-2.4" />
      <path d="M5 12h5" />
      <path d="M18.6 8.4a1.6 1.6 0 0 1 2.3 2.3L15 16.6l-3 .8.8-3z" />
    </>
  ),
  square: <rect x="5" y="5" width="14" height="14" rx="1.5" />,
  rectangle: <rect x="3" y="7" width="18" height="10" rx="1.5" />,
  squareFill: <rect x="5" y="5" width="14" height="14" rx="1.5" fill="currentColor" stroke="currentColor" />,
  slash: <path d="M5 19 19 5" />,
  pencil: (
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L8 18l-4 1 1-4z" />
    </>
  ),
  alignLeft: (
    <>
      <path d="M4 6h16" />
      <path d="M4 12h10" />
      <path d="M4 18h14" />
    </>
  ),
  alignCenter: (
    <>
      <path d="M4 6h16" />
      <path d="M7 12h10" />
      <path d="M6 18h12" />
    </>
  ),
  alignRight: (
    <>
      <path d="M4 6h16" />
      <path d="M10 12h10" />
      <path d="M6 18h14" />
    </>
  ),
  alignTop: (
    <>
      <path d="M4 4h16" />
      <path d="M7 8v11h4V8" />
      <path d="M14 8v7h4V8" />
    </>
  ),
  alignMiddle: (
    <>
      <path d="M4 12h16" />
      <path d="M7 4v6h4V4" />
      <path d="M7 20v-6h4v6" />
      <path d="M14 4v4h4V4" />
      <path d="M14 20v-4h4v4" />
    </>
  ),
  alignBottom: (
    <>
      <path d="M4 20h16" />
      <path d="M7 7v9h4V7" />
      <path d="M14 10v6h4v-6" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
  ),
  clipboard: (
    <>
      <path d="M9 5h6" />
      <path d="M9 5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2" />
      <rect x="6" y="4" width="12" height="16" rx="2" />
    </>
  ),
  circle: <circle cx="12" cy="12" r="8" />,
  ellipse: <ellipse cx="12" cy="12" rx="9" ry="5.5" />,
  triangle: <path d="M12 4 20 19H4z" />,
  star: (
    <path d="M12 3.2 14.6 9l6.2.6-4.7 4 1.4 6.1L12 16.6 6.5 19.7l1.4-6.1L3.2 9.6 9.4 9z" />
  ),
  roundSquare: <rect x="5" y="5" width="14" height="14" rx="4" />,
  hexagon: <path d="M8 4h8l5 8-5 8H8l-5-8z" />,
  bubble: (
    <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-5l-3.5 3v-3H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" />
  ),
  keyboard: (
    <>
      <rect x="2" y="6" width="20" height="12" rx="2" />
      <path d="M6 10h.01" />
      <path d="M10 10h.01" />
      <path d="M14 10h.01" />
      <path d="M18 10h.01" />
      <path d="M8 14h8" />
    </>
  ),
  alertTriangle: (
    <>
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </>
  ),
  trash: (
    <>
      <path d="M3 6h18" />
      <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
      <path d="M6 6v14a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V6" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
    </>
  ),
  play: <path d="M6 4l14 8-14 8z" />,
  stop: <rect x="5" y="5" width="14" height="14" rx="2" />,
  external: (
    <>
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" />
    </>
  ),
  plus: (
    <>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </>
  ),
  minus: <path d="M5 12h14" />,
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  moon: <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />,
  monitor: (
    <>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </>
  ),
  arrowRight: (
    <>
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </>
  ),
  undo: (
    <>
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h11a5 5 0 0 1 0 10h-1" />
    </>
  ),
  sparkles: (
    <>
      <path d="M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6z" />
      <path d="M19 14l.8 2.2L22 17l-2.2.8L19 20l-.8-2.2L16 17l2.2-.8z" />
    </>
  ),
};

export interface IconProps {
  name: IconName;
  size?: number;
  strokeWidth?: number;
  className?: string;
  style?: CSSProperties;
}

export function Icon({ name, size = 18, strokeWidth = 2, className, style }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={style}
      aria-hidden="true"
    >
      {PATHS[name]}
    </svg>
  );
}
