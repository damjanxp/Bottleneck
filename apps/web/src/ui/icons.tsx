/**
 * A small inline icon set (24 × 24, 1.75 px strokes, in the style of Lucide/Feather), so the app
 * needs no icon dependency and nothing outside the bundle (CSP). Icons are decorative: the button
 * or link that holds one carries the accessible name.
 */

import type { ReactNode, SVGProps } from "react";

function Svg({ children, ...props }: SVGProps<SVGSVGElement> & { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...props}>
      {children}
    </svg>
  );
}

type P = SVGProps<SVGSVGElement>;

export const IconPlay = (p: P) => (
  <Svg {...p}>
    <path d="M7 4.5v15l12-7.5z" fill="currentColor" stroke="none" />
  </Svg>
);
export const IconPause = (p: P) => (
  <Svg {...p}>
    <rect x="6" y="4.5" width="4" height="15" rx="1" fill="currentColor" stroke="none" />
    <rect x="14" y="4.5" width="4" height="15" rx="1" fill="currentColor" stroke="none" />
  </Svg>
);
export const IconStep = (p: P) => (
  <Svg {...p}>
    <path d="M6 5v14l9-7z" />
    <path d="M18 5v14" />
  </Svg>
);
export const IconRestart = (p: P) => (
  <Svg {...p}>
    <path d="M3 12a9 9 0 1 0 3-6.7" />
    <path d="M3 4v5h5" />
  </Svg>
);
export const IconPeak = (p: P) => (
  <Svg {...p}>
    <path d="M3 17l5-6 4 3 4-7 5 6" />
    <path d="M3 21h18" />
  </Svg>
);
export const IconExit = (p: P) => (
  <Svg {...p}>
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
    <path d="M16 17l5-5-5-5" />
    <path d="M21 12H9" />
  </Svg>
);
export const IconLayers = (p: P) => (
  <Svg {...p}>
    <path d="M12 3l9 5-9 5-9-5z" />
    <path d="M3 13l9 5 9-5" />
  </Svg>
);
export const IconFit = (p: P) => (
  <Svg {...p}>
    <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
  </Svg>
);
export const IconEyeOff = (p: P) => (
  <Svg {...p}>
    <path d="M3 3l18 18" />
    <path d="M10.6 5.1A10 10 0 0 1 12 5c6 0 9.5 7 9.5 7a17 17 0 0 1-3 3.9M6.4 6.4A17 17 0 0 0 2.5 12S6 19 12 19a9.6 9.6 0 0 0 4.2-1" />
    <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
  </Svg>
);
export const IconMore = (p: P) => (
  <Svg {...p}>
    <circle cx="5" cy="12" r="1.2" fill="currentColor" />
    <circle cx="12" cy="12" r="1.2" fill="currentColor" />
    <circle cx="19" cy="12" r="1.2" fill="currentColor" />
  </Svg>
);
export const IconChevron = (p: P) => (
  <Svg {...p}>
    <path d="M9 6l6 6-6 6" />
  </Svg>
);
export const IconMap = (p: P) => (
  <Svg {...p}>
    <path d="M9 4L3 6v14l6-2 6 2 6-2V4l-6 2z" />
    <path d="M9 4v14M15 6v14" />
  </Svg>
);
export const IconList = (p: P) => (
  <Svg {...p}>
    <path d="M8 6h13M8 12h13M8 18h13" />
    <path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01" />
  </Svg>
);
export const IconCompare = (p: P) => (
  <Svg {...p}>
    <rect x="3" y="4" width="7" height="16" rx="1.5" />
    <rect x="14" y="4" width="7" height="16" rx="1.5" />
  </Svg>
);
export const IconLog = (p: P) => (
  <Svg {...p}>
    <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
    <path d="M14 3v6h6M8 13h8M8 17h5" />
  </Svg>
);
export const IconPencil = (p: P) => (
  <Svg {...p}>
    <path d="M4 20h4L19 9l-4-4L4 16z" />
    <path d="M13.5 6.5l4 4" />
  </Svg>
);
export const IconShare = (p: P) => (
  <Svg {...p}>
    <circle cx="6" cy="12" r="2.5" />
    <circle cx="18" cy="6" r="2.5" />
    <circle cx="18" cy="18" r="2.5" />
    <path d="M8.2 10.8l7.6-3.6M8.2 13.2l7.6 3.6" />
  </Svg>
);
export const IconCheck = (p: P) => (
  <Svg {...p}>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </Svg>
);
export const IconAlert = (p: P) => (
  <Svg {...p}>
    <path d="M12 3l10 18H2z" />
    <path d="M12 10v4M12 17.5h.01" />
  </Svg>
);
/**
 * The brand mark: three flow lines converge through a gate (two posts) and leave as one stream of
 * dots; the dots run along the pressure ramp (calm cyan, amber at the gate, hot pink after it).
 */
export const IconLogo = (p: P) => (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false" {...p}>
    <defs>
      <linearGradient id="bn-logo-flow" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stopColor="var(--p0)" />
        <stop offset="0.6" stopColor="var(--accent-2)" />
        <stop offset="1" stopColor="var(--p4)" />
      </linearGradient>
    </defs>
    <rect x="0.5" y="0.5" width="23" height="23" rx="6.5" fill="var(--sunken)" stroke="var(--line-strong)" />
    <path d="M3.5 6.5C8 6.5 10 11 13.5 12M3.5 12h10M3.5 17.5C8 17.5 10 13 13.5 12" fill="none" stroke="url(#bn-logo-flow)" strokeWidth="1.6" strokeLinecap="round" />
    <path d="M14 5.5v3.5M14 15v3.5" stroke="var(--fg)" strokeWidth="1.6" strokeLinecap="round" />
    <circle cx="16.8" cy="12" r="1.15" fill="var(--p2)" />
    <circle cx="20" cy="12" r="1.15" fill="var(--p4)" />
  </svg>
);
export const IconHelp = (p: P) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M9.5 9.5a2.5 2.5 0 0 1 4.9.7c0 1.7-2.4 2.1-2.4 3.6M12 17h.01" />
  </Svg>
);
export const IconCode = (p: P) => (
  <Svg {...p}>
    <path d="M8 7l-5 5 5 5M16 7l5 5-5 5" />
  </Svg>
);
export const IconServer = (p: P) => (
  <Svg {...p}>
    <rect x="3" y="4" width="18" height="7" rx="1.5" />
    <rect x="3" y="13" width="18" height="7" rx="1.5" />
    <path d="M7 7.5h.01M7 16.5h.01" />
  </Svg>
);
export const IconInfo = (p: P) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5M12 8h.01" />
  </Svg>
);

/** An ⓘ that shows `text` on hover or focus (title) and to screen readers. */
export function InfoTip({ text, className = "" }: { text: string; className?: string }) {
  return (
    <span tabIndex={0} title={text} aria-label={text} role="img" className={`inline-flex cursor-help text-subtle hover:text-muted ${className}`}>
      <IconInfo width={14} height={14} />
    </span>
  );
}

/**
 * The signature loading / empty-state animation: dots queue at a gate and squeeze through, coloured
 * along the pressure ramp. Static (a still queue) under prefers-reduced-motion. Give it a `label`
 * when it stands for "loading" (announced to screen readers); without one it is decorative.
 */
export function QueueLoader({ label, className = "", dots = 7 }: { label?: string; className?: string; dots?: number }) {
  return (
    <span role={label ? "status" : undefined} aria-label={label} aria-hidden={label ? undefined : true} className={`queue-loader inline-block ${className}`}>
      {Array.from({ length: dots }, (_, k) => (
        <i key={k} style={{ animationDelay: `${(k * 2.4) / dots}s`, ["--y0" as string]: `${((k % 3) - 1) * 9}px`, ["--k" as string]: k }} />
      ))}
    </span>
  );
}
