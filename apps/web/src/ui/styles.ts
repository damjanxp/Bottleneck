/**
 * Shared Tailwind class strings (redesign 2, "Flow control"). Colours come from the semantic tokens in
 * index.css (surface, line, muted, accent, the pressure ramp p0..p4), so restyles change in one place.
 * Rules of use are in the design brief and docs/PROJECT.md (D-082): one primary button per view,
 * glow only for focus/active/live, numbers in mono, labels as eyebrows, prose kept to one line.
 */

import type { CSSProperties } from "react";

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const base = `inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-[color,background-color,border-color,box-shadow] duration-150 disabled:pointer-events-none disabled:opacity-40 ${focus}`;

/** Secondary button: quiet, hairline border, lights up on hover. */
export const btn = `${base} h-8 border border-line bg-raised/60 px-3 text-sm text-fg hover:border-accent/50 hover:bg-raised hover:text-fg`;
/** The one main action in a view: solid cyan, soft glow. */
export const btnPrimary = `${base} h-8 bg-accent px-3.5 text-sm font-semibold text-accent-fg shadow-[var(--glow-soft)] hover:brightness-110 hover:shadow-[var(--glow)]`;
/** Small secondary button (tables, inline actions). */
export const btnSmall = `${base} h-6 border border-line bg-raised/60 px-2 text-xs text-fg hover:border-accent/50 hover:bg-raised`;
/** Borderless button for toolbars and overlays. */
export const btnGhost = `${base} h-8 px-2.5 text-sm text-muted hover:bg-accent-soft hover:text-fg`;
/** Square icon button (give it an aria-label). */
export const btnIcon = `${base} size-8 text-muted hover:bg-accent-soft hover:text-accent`;
/** Destructive action (delete): quiet until hovered. */
export const btnDanger = `${base} h-8 border border-bad/30 px-3 text-sm text-bad hover:border-bad/60 hover:bg-bad-soft`;
/** A text link inside a sentence. */
export const link = "font-medium text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent";

/** A content panel on a page: translucent, hairline border. */
export const card = "rounded-xl border border-line bg-surface/80 p-4";
/** A hero panel (one per page at most): glass with a luminous top edge. */
export const panel = "hairline glass rounded-xl p-5";
/** A card's heading row. */
export const cardTitle = "font-display text-sm font-semibold tracking-tight text-fg";
/** One short line under a heading. Longer explanations go in an InfoTip or a Details disclosure. */
export const cardHint = "mt-1 text-xs leading-relaxed text-muted";
/** Section label above a group: mono, uppercase, quiet (the `eyebrow` utility). */
export const eyebrow = "eyebrow";

/** A big number and its label (headline/KPI tiles). */
export const kpi = "font-display text-3xl font-semibold leading-none tracking-tight text-fg tabular";
export const kpiUnit = "ml-1 font-sans text-sm font-medium text-muted";
export const kpiLabel = "eyebrow";
/** Inline numbers in text and tables. */
export const num = "font-mono text-[0.95em] tabular";

export const input = `h-8 rounded-md border border-line bg-sunken px-2.5 text-sm text-fg placeholder:text-subtle hover:border-line-strong focus-visible:border-accent/60 ${focus}`;
export const select = input;
export const labelText = "flex flex-col gap-1 text-xs font-medium text-muted";

/** Small rounded label: status, phase, counts. */
export const chip = "inline-flex items-center gap-1 rounded-full border border-line bg-sunken px-2 py-0.5 text-[11px] font-medium text-muted";
export const chipAccent = "inline-flex items-center gap-1 rounded-full border border-accent/30 bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent";
export const chipOk = "inline-flex items-center gap-1 rounded-full border border-ok/30 bg-ok-soft px-2 py-0.5 text-[11px] font-medium text-ok";
export const chipWarn = "inline-flex items-center gap-1 rounded-full border border-warn/30 bg-warn-soft px-2 py-0.5 text-[11px] font-medium text-warn";
export const chipBad = "inline-flex items-center gap-1 rounded-full border border-bad/30 bg-bad-soft px-2 py-0.5 text-[11px] font-medium text-bad";

/** Segmented control (2–4 options, e.g. 3D/2D): wrap buttons in `segmented`, give each `segment`, the chosen one also `segmentOn`. */
export const segmented = "inline-flex items-center gap-0.5 rounded-lg border border-line bg-sunken p-0.5";
export const segment = `${base} h-7 rounded-md px-2.5 text-xs text-muted hover:text-fg`;
export const segmentOn = "bg-raised text-accent shadow-[inset_0_0_0_1px_rgb(34_211_238/0.35)]";

/** Main navigation tabs in the header. */
export const navTab = `${base} relative h-9 rounded-md px-3 text-sm text-muted hover:bg-accent-soft/60 hover:text-fg`;
export const navTabOn = "text-fg after:absolute after:inset-x-2.5 after:-bottom-[7px] after:h-0.5 after:rounded-full after:bg-accent after:shadow-[0_0_10px_rgb(34_211_238/0.8)]";

/**
 * Floating panels over the map. Nearly opaque and without backdrop blur: a blur over the animating
 * WebGL canvas would be recomposited every frame (expensive, especially without a GPU).
 */
export const overlay = "rounded-xl border border-line bg-surface/95 shadow-lg shadow-black/50";

/** A page section (everything except the simulation's full-screen map). */
export const page = "mx-auto flex w-full max-w-6xl flex-col gap-5 px-6 py-6";
export const pageTitle = "font-display text-xl font-semibold tracking-tight text-fg";
/** One sentence under a page title, at most. */
export const pageIntro = "mt-1 max-w-2xl text-sm leading-relaxed text-muted";

/** A collapsible "Details" disclosure: <details className={details}><summary className={detailsSummary}>…</summary>…</details>. */
export const details = "group rounded-lg border border-line/70 bg-sunken/40";
export const detailsSummary = "flex cursor-pointer select-none items-center gap-1.5 px-3 py-2 text-xs font-medium text-muted hover:text-fg";

/** Notices. */
export const notice = "rounded-lg border px-3 py-2 text-sm";
export const noticeInfo = `${notice} border-info/30 bg-info-soft text-fg`;
export const noticeWarn = `${notice} border-warn/40 bg-warn-soft text-fg`;
export const noticeOk = `${notice} border-ok/30 bg-ok-soft text-fg`;

/** Tables. */
export const table = "w-full text-sm tabular";
export const th = "py-1.5 pr-2 text-left font-mono text-[10.5px] font-medium uppercase tracking-[0.12em] text-subtle";
export const td = "border-t border-line/70 py-1.5 pr-2";

/** Better/worse marking: colour plus a symbol and a word, never colour alone. */
export const verdictClass: Record<string, string> = {
  better: "text-ok",
  worse: "text-bad",
  same: "text-subtle",
  unclear: "text-subtle",
};
export const verdictSymbol: Record<string, string> = { better: "✓", worse: "✗", same: "=", unclear: "≈" };

// ---- The pressure ramp (signature element): one scale from flowing to jammed, used everywhere.

/** Pressure level 0..4 from a utilisation or a normalised queue (0 = empty, 1 = at capacity or worst). */
export function pressureLevel(u: number): 0 | 1 | 2 | 3 | 4 {
  if (!(u > 0.25)) return 0;
  if (u <= 0.5) return 1;
  if (u <= 0.75) return 2;
  if (u <= 0.9) return 3;
  return 4;
}
/** CSS colour (a var) for a pressure level or utilisation, for inline SVG fills and chart series. */
export const pressureVar = ["var(--p0)", "var(--p1)", "var(--p2)", "var(--p3)", "var(--p4)"] as const;
/** Text classes per pressure level. */
export const pressureText = ["text-p0", "text-p1", "text-p2", "text-p3", "text-p4"] as const;
/** Background classes per pressure level (dots, bar fills). */
export const pressureBg = ["bg-p0", "bg-p1", "bg-p2", "bg-p3", "bg-p4"] as const;
/** Inline style for the `pressure-bar` utility: <div className="pressure-bar" style={pressureStyle(0.7)} />. */
export function pressureStyle(u: number): CSSProperties {
  return { ["--u" as string]: Math.max(0, Math.min(1, u)) } as CSSProperties;
}
