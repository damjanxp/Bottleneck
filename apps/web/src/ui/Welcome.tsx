import { useState } from "react";
import { strings } from "../strings.ts";
import { btnGhost, btnSmall, overlay } from "./styles.ts";

const W = strings.welcome;

export interface WelcomeActions {
  /** Label of the two scenarios step 2 compares, or null if this venue has fewer than two. */
  compareWhat: string | null;
  onCompare(): void;
  onEdit(): void;
  onClose(): void;
}

/**
 * First-visit tour (Phase 6, D-077): three one-line steps, each a button that does it. Slimmed in
 * redesign 2 (D-082): the landing page explains what Bottleneck is, the tour only says what to try.
 */
export function Welcome({ actions, onPeak, peakReady }: { actions: WelcomeActions; onPeak(): void; peakReady: boolean }) {
  // After step 1 the card shrinks to one line, so it does not hide the queue it points at.
  const [compact, setCompact] = useState(false);
  if (compact)
    return (
      <section className={`${overlay} pointer-events-auto flex max-w-full flex-wrap items-center gap-2 px-3 py-2 text-sm`} aria-label={W.heading} data-testid="welcome">
        <span className="text-muted">{W.next}</span>
        {actions.compareWhat !== null && (
          <button type="button" className={btnSmall} onClick={actions.onCompare} title={W.step2(actions.compareWhat)}>
            {W.compare}
          </button>
        )}
        <button type="button" className={btnSmall} onClick={actions.onEdit}>
          {W.edit}
        </button>
        <button type="button" className={`${btnGhost} h-7 px-2 text-xs`} onClick={() => setCompact(false)}>
          {W.more}
        </button>
        <button type="button" className={`${btnGhost} h-7 px-2 text-xs`} onClick={actions.onClose}>
          {W.close}
        </button>
      </section>
    );
  const step = (n: number, text: string, button: string, onClick: () => void, disabled = false) => (
    <li className="flex items-start gap-2.5">
      <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border border-accent/40 bg-accent-soft font-mono text-[10.5px] font-semibold text-accent" aria-hidden="true">
        {n}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <p className="text-sm text-muted">{text}</p>
        <button type="button" className={btnSmall} onClick={onClick} disabled={disabled}>
          {button}
        </button>
      </div>
    </li>
  );
  return (
    <section className={`${overlay} pointer-events-auto hairline w-full max-w-md p-4`} aria-labelledby="welcome-heading" data-testid="welcome">
      <div className="flex items-start justify-between gap-3">
        <h2 id="welcome-heading" className="font-display text-sm font-semibold tracking-tight">
          {W.heading}
        </h2>
        <button type="button" className={`${btnGhost} -mt-1 -mr-1 h-7 px-2 text-xs`} onClick={actions.onClose}>
          {W.close}
        </button>
      </div>
      <ol className="mt-3 flex flex-col gap-2.5">
        {step(
          1,
          W.step1,
          W.peak,
          () => {
            onPeak();
            setCompact(true);
          },
          !peakReady,
        )}
        {actions.compareWhat !== null && step(2, W.step2(actions.compareWhat), W.compare, actions.onCompare)}
        {step(actions.compareWhat !== null ? 3 : 2, W.step3, W.edit, actions.onEdit)}
      </ol>
    </section>
  );
}

const KEY = "bottleneck.welcome.v1";

/** Whether the welcome was closed before in this browser (storage may be unavailable: then show it). */
export function welcomeDismissed(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "closed";
  } catch {
    return false;
  }
}

export function rememberWelcomeClosed(): void {
  try {
    window.localStorage.setItem(KEY, "closed");
  } catch {
    // Private mode or blocked storage: it shows again next time, which is fine.
  }
}
