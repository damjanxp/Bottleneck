import type { ReactNode } from "react";
import type { CrowdMetrics } from "@bottleneck/schema";
import { formatCount } from "../sim/format.ts";
import { strings } from "../strings.ts";
import { chip, chipAccent, chipBad, chipWarn, eyebrow, num, pressureBg, pressureStyle, pressureText } from "./styles.ts";

/**
 * Shared readout pieces (D-083 R7), the same ones the landing page's proof panel is built from:
 * a pressure bar with a level word, a big mono number with unit and caption, a clock with a segmented
 * control, a chip. Type scale: display 40, h1 24, h2 18, body 14, caption 12 mono eyebrow.
 */

/** The ramp level (0..4) for a utilisation or normalised queue, as a word: flowing … jammed. */
export const levelWord = (level: number) => strings.levels[level] ?? strings.levels[0];

/** A pressure bar with the level word on the left and a caption (a number, a wait) on the right. */
export function PressureMeter({ u, level, caption, className = "" }: { u: number; level: number; caption?: ReactNode; className?: string }) {
  return (
    <div className={className} data-level={level}>
      <div className="pressure-bar" style={pressureStyle(Math.max(0.04, u))} />
      <div className="mt-1 flex justify-between gap-2 font-mono text-[10.5px]">
        <span className={pressureText[level]}>{levelWord(level)}</span>
        {caption !== undefined && <span className="text-subtle tabular">{caption}</span>}
      </div>
    </div>
  );
}

/** A big mono number with an optional unit and an eyebrow caption. */
export function Kpi({ value, unit, label, level, small = false, className = "" }: { value: ReactNode; unit?: ReactNode; label?: ReactNode; level?: number; small?: boolean; className?: string }) {
  return (
    <div className={`min-w-0 ${className}`}>
      {label && <p className={eyebrow}>{label}</p>}
      <p className={`${label ? "mt-1.5" : ""} font-display ${small ? "text-xl" : "text-3xl"} leading-none font-semibold tracking-tight tabular ${level === undefined ? "text-fg" : pressureText[level]}`}>
        {value}
        {unit && <span className="ml-1 font-sans text-sm font-medium text-muted">{unit}</span>}
      </p>
    </div>
  );
}

/** A small label chip; `tone` colours it (accent, warn, bad). */
export function StoryChip({ children, tone, title }: { children: ReactNode; tone?: "accent" | "warn" | "bad"; title?: string }) {
  const cls = tone === "accent" ? chipAccent : tone === "warn" ? chipWarn : tone === "bad" ? chipBad : chip;
  return (
    <span className={cls} title={title}>
      {children}
    </span>
  );
}

/** A clock (mono, large) with a secondary wall-clock and an optional chip or segmented control beside it. */
export function Readout({ clock, secondary, live = false, label, children }: { clock: string; secondary?: string; live?: boolean; label?: string; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <div className="flex items-baseline gap-2.5" aria-label={label}>
        <span className={`font-mono text-2xl font-semibold tracking-tight text-fg tabular-nums ${live ? "glow-text" : ""}`}>{clock}</span>
        {secondary && <span className="font-mono text-xs text-subtle tabular-nums">{secondary}</span>}
      </div>
      {children}
    </div>
  );
}

/** Level-of-service letters and the ramp colour each maps to (A–B p0, C p1, D p2, E p3, F p4). */
const LOS = [
  { letter: "A", level: 0 },
  { letter: "B", level: 0 },
  { letter: "C", level: 1 },
  { letter: "D", level: 2 },
  { letter: "E", level: 3 },
  { letter: "F", level: 4 },
] as const;

/** Share of crowd-seconds per level of service A–F as a stacked bar. */
export function LosBar({ seconds }: { seconds: readonly number[] }) {
  const total = seconds.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return null;
  return (
    <div role="img" aria-label={LOS.map((l, i) => `${l.letter} ${Math.round(((seconds[i] ?? 0) / total) * 100)}%`).join(", ")}>
      <div className="flex h-2 gap-px overflow-hidden rounded-full bg-sunken">
        {LOS.map((l, i) => {
          const share = (seconds[i] ?? 0) / total;
          return share > 0 ? <span key={l.letter} className={`${pressureBg[l.level]} ${i === 0 ? "opacity-60" : ""}`} style={{ width: `${share * 100}%` }} /> : null;
        })}
      </div>
      <div className="mt-1 flex justify-between font-mono text-[10.5px] text-subtle">
        {LOS.map((l) => (
          <span key={l.letter} className={pressureText[l.level]}>
            {l.letter}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Pressure level of "minutes at E or worse": none is calm, up to 10 minutes busy, then rising. */
export function crowdLevel(c: CrowdMetrics): number {
  const m = c.worstMinutesAtEOrWorse;
  if (!(m > 0)) return 0;
  return m < 2 ? 1 : m < 10 ? 2 : m < 30 ? 3 : 4;
}

/** Crowd comfort of a run: LOS bar, minutes at E or worse, waiting outside, and the give-up counts. Short on purpose. */
export function CrowdSummary({ crowd, formatAt }: { crowd: CrowdMetrics; formatAt: (seconds: number) => string }) {
  const T = strings.crowd;
  const level = crowdLevel(crowd);
  const minutes = crowd.worstMinutesAtEOrWorse;
  return (
    <div className="flex flex-col gap-3" data-testid="crowd-summary">
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Kpi small label={T.worstCell} value={minutes < 10 ? minutes.toFixed(1) : formatCount(Math.round(minutes))} unit={`${T.minutes} E+`} level={level} />
        <Kpi small label={T.atEOrWorse} value={formatCount(crowd.cellsAtEOrWorse)} unit={T.cells} level={crowd.cellsAtEOrWorse > 0 ? Math.max(level, 2) : 0} />
      </div>
      <LosBar seconds={crowd.levelOfService} />
      <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted">{T.outside}</dt>
        <dd className={`${num} text-right`}>
          {formatCount(crowd.waitingOutsideMax)}
          {crowd.waitingOutsideMaxAt !== null && crowd.waitingOutsideMax > 0 && <span className="text-subtle"> {T.outsideAt} {formatAt(crowd.waitingOutsideMaxAt)}</span>}
        </dd>
        <dt className="text-muted">{T.gaveUp}</dt>
        <dd className={`${num} text-right`}>{formatCount(crowd.gaveUp)}</dd>
        <dt className="text-muted">{T.gateSwitches}</dt>
        <dd className={`${num} text-right`}>{formatCount(crowd.gateSwitches)}</dd>
      </dl>
    </div>
  );
}
