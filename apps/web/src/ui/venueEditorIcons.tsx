/**
 * Tool icons for the venue editor (24 × 24, 1.75 px strokes, the same style as icons.tsx). Decorative:
 * the button that holds one carries the accessible name.
 */

import type { ReactNode, SVGProps } from "react";

type P = SVGProps<SVGSVGElement>;

function Svg({ children, ...props }: P & { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...props}>
      {children}
    </svg>
  );
}

const paths: Record<string, ReactNode> = {
  select: <path d="M5 3.5l13 7.2-5.6 1.6 3.4 6.2-2.3 1.2-3.4-6.2L6 17.4z" />,
  area: (
    <>
      <path d="M4 7l7-3.5 9 4.5-3 11.5H6.5z" />
      <circle cx="4" cy="7" r="1.2" fill="currentColor" />
      <circle cx="20" cy="8" r="1.2" fill="currentColor" />
    </>
  ),
  eraser: (
    <>
      <path d="M15.5 4.5l5 5-9.5 9.5H6l-2.5-2.5z" />
      <path d="M9 11l5 5M11 19h9" />
    </>
  ),
  rectangle: <rect x="4" y="6" width="16" height="12" rx="1" />,
  circle: <circle cx="12" cy="12" r="8" />,
  lshape: <path d="M5 4h5v10h9v6H5z" />,
  ushape: <path d="M4 4h5v10h6V4h5v16H4z" />,
  source: (
    <>
      <circle cx="12" cy="12" r="2.5" fill="currentColor" />
      <circle cx="12" cy="12" r="6" opacity="0.6" />
      <circle cx="12" cy="12" r="9.5" opacity="0.3" />
    </>
  ),
  gate: (
    <>
      <path d="M4 5v14M20 5v14" />
      <path d="M4 12h16" strokeDasharray="2 2.5" />
      <circle cx="9" cy="12" r="1.3" fill="currentColor" />
      <circle cx="15" cy="12" r="1.3" fill="currentColor" />
    </>
  ),
  road: (
    <>
      <path d="M8 3L4 21M16 3l4 18" />
      <path d="M12 4v3M12 10.5v3M12 17v3" />
    </>
  ),
  calibrate: (
    <>
      <rect x="2.5" y="8" width="19" height="8" rx="1" />
      <path d="M6.5 8v3M10.5 8v4M14.5 8v3M18.5 8v4" />
    </>
  ),
  trace: (
    <>
      <path d="M4 20L13 11" />
      <path d="M16 3v2.5M16 10.5V13M11 8h2.5M18.5 8H21" />
    </>
  ),
  detect: (
    <>
      <circle cx="8" cy="8" r="3" />
      <circle cx="16.5" cy="9" r="2.5" opacity="0.7" />
      <circle cx="11" cy="16" r="3.5" opacity="0.5" />
    </>
  ),
  undo: <path d="M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />,
  redo: <path d="M15 14l5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  cube: (
    <>
      <path d="M12 2.5l8.5 4.75v9.5L12 21.5l-8.5-4.75v-9.5z" />
      <path d="M3.5 7.25L12 12l8.5-4.75M12 12v9.5" />
    </>
  ),
  upload: <path d="M12 16V4M7 9l5-5 5 5M4 16v3a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 19v-3" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
};

/** The icon for a tool or editor action (by name, see `paths`). */
export function EditorIcon({ name, ...p }: P & { name: string }) {
  return <Svg {...p}>{paths[name] ?? paths.select}</Svg>;
}
