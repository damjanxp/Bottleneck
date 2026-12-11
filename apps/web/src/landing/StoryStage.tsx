import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { strings } from "../strings.ts";
import { QueueLoader } from "../ui/icons.tsx";
import { overlay, pressureText, segment, segmented, segmentOn } from "../ui/styles.ts";
import type { LandingScene, SceneLabel } from "./LandingScene.ts";
import { CONCERT, SERVICE_SECONDS, STORY, TRACES, clock, sampleTrace, storyAt, sum, waitFill, waitLevel, waitMinutes, type LaneChoice } from "./model.ts";

const L = strings.landing;
const S = L.story;

/**
 * The 3D scroll story (D-082): a tall section whose sticky stage holds the three.js scene, the
 * step text and a small live readout. Scrolling through it plays the concert evening: the empty
 * venue, the crowd arriving, the jam at the turnstiles with three lanes, and the fix with five.
 */
export function StoryStage({ scroller, reducedMotion }: { scroller: RefObject<HTMLElement | null>; reducedMotion: boolean }) {
  const section = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const labelRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const sceneRef = useRef<LandingScene | null>(null);
  const [progress, setProgress] = useState(0);
  const [sceneState, setSceneState] = useState<"loading" | "ready" | "none">("loading");
  const [override, setOverride] = useState<{ step: number; lanes: LaneChoice } | null>(null);

  const { step, t } = storyAt(progress);
  const story = STORY[step] ?? STORY[0];
  const lanes: LaneChoice = override && override.step === step ? override.lanes : story.lanes;
  const crowd = story.crowd;

  // Scroll position → story progress (0 at the top of the section, 1 when its end reaches the bottom).
  useEffect(() => {
    const root = scroller.current;
    const el = section.current;
    if (!root || !el) return;
    let pending = 0;
    const measure = () => {
      pending = 0;
      const total = el.offsetHeight - root.clientHeight;
      const top = el.getBoundingClientRect().top - root.getBoundingClientRect().top;
      setProgress(total > 0 ? Math.max(0, Math.min(1, -top / total)) : 0);
    };
    const onScroll = () => {
      if (!pending) pending = requestAnimationFrame(measure);
    };
    measure();
    root.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      root.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (pending) cancelAnimationFrame(pending);
    };
  }, [scroller]);

  // The scene: loaded on demand (its own chunk), never on the main app's path.
  useEffect(() => {
    const el = canvas.current;
    const box = stage.current;
    const venue = CONCERT;
    if (!el || !box || !venue) {
      setSceneState("none");
      return;
    }
    let disposed = false;
    let scene: LandingScene | null = null;
    let observer: IntersectionObserver | null = null;
    let resizer: ResizeObserver | null = null;
    let onScreen = false;
    const sync = () => scene?.setActive(onScreen && document.visibilityState === "visible");
    void import("./LandingScene.ts")
      .then(({ createLandingScene }) => {
        if (disposed) return;
        const labels: SceneLabel[] = [];
        const anchors = [
          { x: 185, y: 52, h: 2.4 },
          { x: 210, y: 88, h: 2.4 },
          { x: 270, y: 26, h: 3.6 },
        ];
        anchors.forEach((a, i) => {
          const node = labelRefs.current[i];
          if (node) labels.push({ el: node, ...a });
        });
        scene = createLandingScene(el, venue, labels, reducedMotion);
        if (!scene) {
          setSceneState("none");
          return;
        }
        sceneRef.current = scene;
        scene.resize(box.clientWidth, box.clientHeight);
        resizer = new ResizeObserver(() => scene?.resize(box.clientWidth, box.clientHeight));
        resizer.observe(box);
        observer = new IntersectionObserver(([entry]) => {
          onScreen = entry?.isIntersecting ?? false;
          sync();
        });
        observer.observe(box);
        document.addEventListener("visibilitychange", sync);
        setSceneState("ready");
      })
      .catch(() => setSceneState("none"));
    return () => {
      disposed = true;
      observer?.disconnect();
      resizer?.disconnect();
      document.removeEventListener("visibilitychange", sync);
      scene?.dispose();
      sceneRef.current = null;
    };
  }, [reducedMotion]);

  const cameraPos = Math.min(STORY.length - 0.001, progress * STORY.length);
  useEffect(() => {
    sceneRef.current?.setFrame({ t, lanes, crowd, camera: cameraPos });
  }, [t, lanes, crowd, cameraPos, sceneState]);

  const onPointer = (e: React.PointerEvent) => {
    if (reducedMotion || e.pointerType !== "mouse") return;
    const r = e.currentTarget.getBoundingClientRect();
    sceneRef.current?.setPointer(((e.clientX - r.left) / r.width) * 2 - 1, ((e.clientY - r.top) / r.height) * 2 - 1);
  };

  // The readout follows the same numbers as the scene (rounded, without the scene's easing).
  const moment = useMemo(() => sampleTrace(TRACES[lanes], t), [lanes, t]);
  const rows = [
    { name: S.bagCheck, queues: crowd ? moment.screening : [], service: SERVICE_SECONDS.screening },
    { name: S.turnstiles, queues: crowd ? moment.gate : [], service: SERVICE_SECONDS.gate },
  ];

  return (
    <section ref={section} aria-label={S.label} className="relative" style={{ height: `${STORY.length * 100 + 60}vh` }} data-testid="story">
      <div ref={stage} className="sticky top-0 h-screen w-full overflow-hidden" onPointerMove={onPointer} data-testid="story-stage" data-scene={sceneState} data-motion={reducedMotion ? "still" : "live"} data-step={step}>
        <canvas ref={canvas} className="absolute inset-0 block size-full" aria-hidden="true" />
        {sceneState === "loading" && (
          <div className="absolute inset-0 grid place-items-center">
            <QueueLoader />
          </div>
        )}
        {sceneState === "none" && <div aria-hidden="true" className="bg-flow absolute inset-0 opacity-70" />}
        {/* Labels placed by the scene over the venue. */}
        {[S.bagCheck, S.turnstiles, S.hall].map((name, i) => (
          <span
            key={name}
            ref={(n) => {
              labelRefs.current[i] = n;
            }}
            aria-hidden="true"
            className={`pointer-events-none absolute top-0 left-0 rounded-full border border-line bg-surface/85 px-2 py-0.5 font-mono text-[10.5px] tracking-wide whitespace-nowrap text-muted transition-opacity duration-300 ${sceneState === "ready" ? "" : "hidden"}`}
          >
            {name}
          </span>
        ))}
        {/* Fades the scene into the page above and below. */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-24 bg-gradient-to-b from-canvas to-transparent" />
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-canvas to-transparent" />

        <div className="pointer-events-none absolute inset-0 mx-auto flex max-w-6xl flex-col justify-between gap-4 px-5 py-20 sm:px-8 md:flex-row md:items-center md:py-0">
          {/* Step text: every step stays in the document; only the current one is shown. */}
          <ol className="relative min-h-[9.5rem] w-full max-w-sm md:min-h-[12rem]">
            {S.steps.map((s, i) => (
              <li
                key={s.title}
                aria-current={i === step ? "step" : undefined}
                className={`absolute inset-x-0 top-0 transition-all duration-500 ${i === step ? "translate-y-0 opacity-100" : i < step ? "-translate-y-3 opacity-0" : "translate-y-3 opacity-0"}`}
              >
                <p className="eyebrow flex items-center gap-2">
                  <span className="text-accent">{String(i + 1).padStart(2, "0")}</span>
                  {s.eyebrow}
                </p>
                <h2 className="mt-2 font-display text-3xl font-semibold tracking-tight text-fg md:text-4xl">{s.title}</h2>
                <p className="mt-2 max-w-xs text-sm leading-relaxed text-muted">{s.text}</p>
              </li>
            ))}
          </ol>

          {/* Live readout and the 3 / 5 lanes toggle. */}
          <div className={`${overlay} pointer-events-auto w-full max-w-[19rem] self-end p-3.5 md:mb-16`} data-testid="story-readout">
            <div className="flex items-center justify-between gap-3">
              <span className="font-mono text-lg text-fg tabular" aria-label={`${S.stepOf(step + 1, STORY.length)}, ${clock(t)}`}>
                {clock(t)}
              </span>
              <div className={segmented} role="group" aria-label={S.lanes}>
                {([3, 5] as const).map((n) => (
                  <button key={n} type="button" aria-pressed={lanes === n} className={`${segment} ${lanes === n ? segmentOn : ""}`} onClick={() => setOverride({ step, lanes: n })}>
                    {S.lanesOption(n)}
                  </button>
                ))}
              </div>
            </div>
            <div className="mt-3 flex flex-col gap-2.5">
              {rows.map((r) => {
                const wait = waitMinutes(r.queues, r.service);
                const level = waitLevel(wait);
                return (
                  <div key={r.name} data-testid="readout-row">
                    <div className="flex items-baseline justify-between gap-2 text-xs">
                      <span className="text-muted">{r.name}</span>
                      <span className="font-mono tabular text-fg">
                        {Math.round(sum(r.queues)).toLocaleString("en-GB")} <span className="text-subtle">{S.queuing}</span>
                      </span>
                    </div>
                    <div className="pressure-bar mt-1" style={{ ["--u" as string]: crowd ? Math.max(0.03, waitFill(wait)) : 0 }} />
                    <div className="mt-0.5 flex justify-between font-mono text-[10.5px]">
                      <span className={pressureText[level]}>{L.levels[level]}</span>
                      <span className="text-subtle tabular">{S.wait(wait < 10 ? wait.toFixed(1) : wait.toFixed(0))}</span>
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="mt-3 border-t border-line pt-2 font-mono text-[10.5px] text-subtle">
              <span className="text-fg tabular">{Math.round(crowd ? moment.inside : 0).toLocaleString("en-GB")}</span> / {TRACES[lanes].people.toLocaleString("en-GB")} {S.inside}
            </p>
            {sceneState === "none" && <p className="mt-2 text-[11px] text-muted">{S.noWebgl}</p>}
          </div>
        </div>

        {/* Step ticks. */}
        <div aria-hidden="true" className="absolute right-3 bottom-6 flex gap-1.5 sm:right-6">
          {STORY.map((_, i) => (
            <span key={i} className={`h-1 w-6 rounded-full transition-colors duration-300 ${i <= step ? "bg-accent" : "bg-line-strong"}`} />
          ))}
        </div>
        <p className="absolute bottom-5 left-5 hidden max-w-xs font-mono text-[10.5px] text-subtle sm:left-8 md:block">{S.source}</p>
      </div>
    </section>
  );
}
