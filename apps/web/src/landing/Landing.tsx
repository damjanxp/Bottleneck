import { useEffect, useRef, useState } from "react";
import { strings } from "../strings.ts";
import { IconCode, IconLogo, QueueLoader } from "../ui/icons.tsx";
import { btn, btnPrimary, card, chip, eyebrow, kpi, panel, pressureText, pressureVar } from "../ui/styles.ts";
import { TRACES, peakOf, waitLevel } from "./model.ts";
import { StoryStage } from "./StoryStage.tsx";

const L = strings.landing;

function usePrefersReducedMotion(): boolean {
  const query = "(prefers-reduced-motion: reduce)";
  const [reduced, setReduced] = useState(() => typeof window !== "undefined" && window.matchMedia?.(query).matches === true);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setReduced(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return reduced;
}

const PEAKS = { 3: peakOf(TRACES[3]), 5: peakOf(TRACES[5]) };

/** The peak queue with 3 and with 5 lanes: the hero's proof, as pressure bars with numbers. */
function ProofPanel() {
  const max = PEAKS[3].queue || 1;
  return (
    <div className={`${panel} w-full max-w-sm`} data-testid="landing-proof">
      <p className={eyebrow}>{L.proof.label}</p>
      <div className="mt-4 flex flex-col gap-4">
        {([3, 5] as const).map((n) => {
          const p = PEAKS[n];
          const level = waitLevel(p.wait);
          return (
            <div key={n}>
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-sm text-muted">{n === 3 ? L.proof.three : L.proof.five}</span>
                <span>
                  <span className={kpi}>{p.queue.toLocaleString("en-GB")}</span>
                  <span className="ml-1 text-xs text-muted">{L.proof.people}</span>
                </span>
              </div>
              <div className="pressure-bar mt-2" style={{ ["--u" as string]: Math.max(0.04, p.queue / max) }} />
              <div className="mt-1 flex justify-between font-mono text-[10.5px]">
                <span className={pressureText[level]}>{L.levels[level]}</span>
                <span className="text-subtle">{L.proof.wait(p.wait < 10 ? p.wait.toFixed(1) : p.wait.toFixed(0))}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The landing page (redesign 2, D-082): what Bottleneck does and why, for a first-time visitor.
 * Hero, the 3D scroll story, how it works, what you can test, why it exists, and a final call to
 * action. Loaded lazily from App, so the app's own bundle does not carry it.
 */
export function Landing({ onEnter }: { onEnter(): void }) {
  const scroller = useRef<HTMLDivElement>(null);
  const story = useRef<HTMLDivElement>(null);
  const reducedMotion = usePrefersReducedMotion();
  const enterButton = (extra = "") => (
    <button type="button" className={`${btnPrimary} ${extra}`} onClick={onEnter}>
      {L.enter}
    </button>
  );

  useEffect(() => {
    scroller.current?.focus({ preventScroll: true });
  }, []);

  return (
    <div ref={scroller} tabIndex={-1} className="h-full overflow-y-auto bg-canvas scroll-thin outline-none" data-testid="landing" aria-label={L.pageLabel} role="main">
      {/* Top bar. */}
      <div className="hairline sticky top-0 z-30 border-b border-line/60 bg-canvas/80 backdrop-blur-md">
        <div className="mx-auto flex h-12 max-w-6xl items-center justify-between gap-3 px-5 sm:px-8">
          <span className="flex items-center gap-2">
            <IconLogo />
            <span className="font-display text-[15px] font-semibold tracking-tight">{strings.appName}</span>
          </span>
          <span className="flex items-center gap-1">
            <a className="hidden size-8 items-center justify-center rounded-md text-muted hover:bg-accent-soft hover:text-accent sm:inline-flex" href={strings.footer.sourceUrl} aria-label={L.source} title={L.source}>
              <IconCode />
            </a>
            <button type="button" className={btn} onClick={onEnter}>
              {L.enter}
            </button>
          </span>
        </div>
      </div>

      {/* Hero. */}
      <section className="bg-grid relative overflow-hidden border-b border-line/60">
        <div aria-hidden="true" className="bg-flow pointer-events-none absolute inset-0 opacity-90" />
        <div aria-hidden="true" className="pointer-events-none absolute -top-40 left-1/3 size-[36rem] rounded-full bg-accent/10 blur-3xl" />
        <div aria-hidden="true" className="pointer-events-none absolute -right-20 bottom-0 size-[28rem] rounded-full bg-accent-2/10 blur-3xl" />
        <div className="relative mx-auto grid max-w-6xl gap-10 px-5 pt-16 pb-20 sm:px-8 md:grid-cols-[1.25fr_1fr] md:items-center md:pt-20 md:pb-20">
          <div>
            <div className="flex items-center gap-3">
              <IconLogo width={56} height={56} />
              <QueueLoader />
            </div>
            <p className={`${eyebrow} mt-6`}>{L.hero.eyebrow}</p>
            <h1 className="mt-3 font-display text-5xl leading-[1.02] font-semibold tracking-tight text-fg md:text-6xl">
              {L.hero.titleA} <span className="text-gradient">{L.hero.titleB}</span>
            </h1>
            <p className="mt-5 max-w-xl text-base leading-relaxed text-muted md:text-lg">{L.hero.sub}</p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              {enterButton("h-10 px-5 text-[15px]")}
              <button type="button" className={`${btn} h-10 px-4 text-[15px]`} onClick={() => story.current?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth" })}>
                {L.secondary} <span aria-hidden="true">↓</span>
              </button>
            </div>
            <ul className="mt-8 flex flex-wrap gap-2">
              {L.hero.chips.map((c) => (
                <li key={c} className={chip}>
                  {c}
                </li>
              ))}
            </ul>
          </div>
          <div className="flex flex-col items-start gap-4 md:items-end">
            <ProofPanel />
            {/* The pressure ramp as a legend: colour and word together. */}
            <ul className="flex w-full max-w-sm flex-wrap justify-between gap-x-3 gap-y-1 font-mono text-[10.5px]">
              {L.levels.map((w, i) => (
                <li key={w} className="flex items-center gap-1.5 text-muted">
                  <span aria-hidden="true" className="size-2 rounded-full" style={{ background: pressureVar[i] }} />
                  {w}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      {/* The 3D scroll story. */}
      <div ref={story}>
        <StoryStage scroller={scroller} reducedMotion={reducedMotion} />
      </div>

      {/* How it works. */}
      <section className="mx-auto max-w-6xl px-5 py-20 sm:px-8" aria-labelledby="landing-how">
        <p className={eyebrow}>{L.how.eyebrow}</p>
        <h2 id="landing-how" className="mt-2 font-display text-3xl font-semibold tracking-tight">
          {L.how.title}
        </h2>
        <ol className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {L.how.steps.map((s, i) => (
            <li key={s.title} className={`${card} relative`}>
              <span className="font-mono text-xs text-accent">{String(i + 1).padStart(2, "0")}</span>
              <h3 className="mt-3 font-display text-base font-semibold">{s.title}</h3>
              <p className="mt-1 text-sm text-muted">{s.text}</p>
              {/* A flow line joining the steps, ending hotter as the story goes on. */}
              <span aria-hidden="true" className="absolute inset-x-4 bottom-0 h-px" style={{ background: `linear-gradient(90deg, transparent, ${pressureVar[Math.min(4, i + 1)]}, transparent)` }} />
            </li>
          ))}
        </ol>
      </section>

      {/* What you can test. */}
      <section className="border-y border-line/60 bg-surface/40" aria-labelledby="landing-test">
        <div className="mx-auto max-w-6xl px-5 py-20 sm:px-8">
          <p className={eyebrow}>{L.test.eyebrow}</p>
          <h2 id="landing-test" className="mt-2 font-display text-3xl font-semibold tracking-tight">
            {L.test.title}
          </h2>
          <ul className="mt-8 grid gap-x-8 gap-y-6 sm:grid-cols-2 lg:grid-cols-3">
            {L.test.items.map((it, i) => (
              <li key={it.title} className="flex gap-3">
                <span aria-hidden="true" className="mt-1.5 h-8 w-1 shrink-0 rounded-full" style={{ background: pressureVar[i % 5] }} />
                <div>
                  <h3 className="font-display text-base font-semibold">{it.title}</h3>
                  <p className="text-sm text-muted">{it.text}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* Why it exists. */}
      <section className="mx-auto max-w-6xl px-5 py-20 sm:px-8" aria-labelledby="landing-why">
        <div className="grid gap-10 md:grid-cols-[1.1fr_1fr] md:items-end">
          <div>
            <p className={eyebrow}>{L.why.eyebrow}</p>
            <h2 id="landing-why" className="mt-2 font-display text-4xl font-semibold tracking-tight">
              {L.why.title}
            </h2>
            <p className="mt-3 max-w-md text-base text-muted">{L.why.text}</p>
          </div>
          <dl className="grid grid-cols-3 gap-4">
            {L.why.points.map((p) => (
              <div key={p.label} className="border-t border-line pt-3">
                <dt className="sr-only">{p.label}</dt>
                <dd className="font-display text-3xl font-semibold text-accent tabular">{p.value}</dd>
                <dd className="mt-1 text-xs leading-snug text-muted">{p.label}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {/* Final call to action. */}
      <section className="bg-grid relative overflow-hidden border-t border-line/60">
        <div aria-hidden="true" className="bg-flow pointer-events-none absolute inset-0" />
        <div className="relative mx-auto flex max-w-6xl flex-col items-start gap-6 px-5 py-20 sm:px-8 md:flex-row md:items-center md:justify-between">
          <h2 className="max-w-xl font-display text-3xl font-semibold tracking-tight md:text-4xl">{L.final.title}</h2>
          {enterButton("h-11 px-6 text-[15px]")}
        </div>
      </section>
      <footer className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-5 py-6 text-xs text-subtle sm:px-8">
        <span>{L.final.note}</span>
        <a className="hover:text-accent" href={strings.footer.sourceUrl}>
          {L.source}
        </a>
      </footer>
    </div>
  );
}
