# Bottleneck

A browser-based simulator that shows where a venue's entrances and car parks will jam **before the event happens**.

Draw the site, or import it from OpenStreetMap. Place gates, security lanes, car parks and barriers, say how many people and cars you expect, and watch the queues form. Then change something (add a lane, open the gates earlier, swap the barrier type) and compare the results side by side.

![Demo: the welcome tour, the concert's busiest moment, 3 lanes compared with 5, and the venue editor](docs/media/demo.gif)

**Live demo:** (the Vercel link is added once the owner confirms the deployment). It runs entirely in your browser: no account, no API key.

> **Status:** Phases 0 to 6 are done. The engine simulates walking, density-dependent speed, lane choice, queues that spill back, lane failures and scan retries, and cars: roads, barriers, parking, overflow and the exit rush. Node, Chrome and the server give bit-identical results, checked in CI. What is left: a public deployment of the optional server, and the optional Phases 7 (parking layout generator) and 8 (AI draft). See [docs/PROJECT.md](docs/PROJECT.md) for the full status, decisions and roadmap.

## What you can do

- **Start with the welcome tour:** the first visit opens the concert example with three steps (the busiest moment, a comparison of 3 and 5 lanes, the venue editor). It can be reopened from the sidebar.
- **Load an example:** a concert (4,500 people, 3 or 5 turnstile lanes, or 5 lanes with a failure), a fair day (three gates, a bus burst, a gate reduced), concerts and fair days with car parks, and a stand-alone car park.
- **Ask when the gates must open:** the comparison leads with "when must the gates open?". Each scenario is run with the gates opening 2 h to 10 min before the start, and the answer is the latest opening that gets 90, 95 or 99% of the people who came on time through by the start. On the concert: **5 lanes: open by 18:45 (75 min before); 3 lanes: not even 2 h is enough.**
- **Compare scenarios** (up to 4) with common random numbers, so differences come from the change and not from luck, with the differences written out in words ("better", "worse", "no clear difference"). Run up to 5 seeds and every headline number becomes a mean with a 95% confidence interval.
- **Play, pause, seek:** change the speed, drag the scrubber, or jump to the busiest moment; backward seeks restore engine checkpoints. See the crowd, a density heatmap, lane queues, capacity against demand, and the worst lane named.
- **Cars and parking:** entry and exit barriers (ticket, plate recognition, card, pay at the barrier), pay machines on foot, a full car park that queues, diverts or turns cars away, a car park that closes, and the exit rush after the event.
- **Draw your own venue** ("Edit venue"): shapes, painted areas, roads, sources, gate lines and destinations over a map image calibrated with two clicks; checks in plain sentences, marked on the map with one-click repairs; undo and redo.
- **Import OpenStreetMap:** export an area from openstreetmap.org and the `.osm` file becomes a venue: roads with their lanes and speeds, buildings, walkable ground, suggested gates where footways cross fences, people arriving at stops or where footways leave the map, and working car parks with stalls, barriers and car sources. Click a car park to set its barriers, payment and what happens when it is full. Select a building and switch it to Destination, and it is ready to run.
- **Scan logs:** export a run's scan log as CSV, import a real one, fit the service time and the arrival pattern, and apply them to a scenario.
- **With the server** ("Share & server"): publish a venue and get a private edit link and a read-only share link (no accounts; the key stays after `#` in the link); run 20-seed batches, lane sweeps and gate-opening sweeps on the server.

![The concert example with 3 lanes: the queue builds at the turnstiles](docs/media/screenshot.png)

### Use your own numbers

Every default (walking speed, scan and screening times, barrier times, arrival curves, car occupancy…) is an **assumption, not a measurement**, labelled "assumed" in the app and stored with every run. Before trusting a result for a real event, replace them with your own: time a few hundred scans at your turnstiles (or import a scan log; the app fits the service time), and enter your own arrival pattern and lane counts. The model is only as good as these inputs.

## How it's built

```
 Browser (static site, strict CSP)                       Optional server (Docker Compose)
 ┌─────────────────────────────────────────┐            ┌────────────────────────────────────┐
 │ React UI ── PixiJS map                   │  /api      │ Caddy ── ASP.NET Core API (.NET 10) │
 │    │  snapshots (Transferable buffers)   │ ─────────▶ │            │ validation, sharing,   │
 │ Web Worker: engine (pure TypeScript)     │  same      │            │ jobs, rate limits      │
 │ Batch workers: comparisons, gate search  │  origin    │ PostgreSQL (jsonb)   Node sidecar:    │
 └─────────────────────────────────────────┘            │                      the same engine   │
                                                        └────────────────────────────────────┘
```

- **Engine** ([`packages/engine`](packages/engine)): pure TypeScript with no DOM, no network and no clock. The same code runs in a Web Worker, in Node and in the server's sidecar, and gives **bit-identical results** everywhere. It uses counter-based randomness, in-repo `ln`/`exp`, and an exact-time event queue inside a fixed 0.25 s tick.
- **Web** ([`apps/web`](apps/web)): Vite, React, TypeScript and Tailwind, deployed as a static site with a strict Content-Security-Policy (scripts and connections to its own origin only). The map is drawn with PixiJS from snapshots the engine's worker sends.
- **Schema** ([`/schema`](schema)): venue, scenario and run formats written once as JSON Schema. TypeScript and C# types are generated from it, CI fails if they are stale, and the browser validates with code generated at build time (no `eval`).
- **Examples and analysis** ([`packages/examples`](packages/examples), [`packages/analysis`](packages/analysis)): the built-in venues and scenarios; confidence intervals, paired differences and scan-log fitting.
- **Server** ([`apps/api`](apps/api), [`apps/sidecar`](apps/sidecar), optional): ASP.NET Core does **orchestration and persistence**. It stores venues, scenarios and runs; validates every write against the same schema; handles share links and edit keys (hashed, compared in constant time), concurrency (ETags), rate limits, quotas and image uploads; and runs a job queue kept in the database. It never simulates itself: a stateless Node sidecar runs the very same engine, so a server run has the same hash as a browser run.

The main decisions, each with its alternatives, are in [docs/PROJECT.md, section 2](docs/PROJECT.md#2-decisions). The security rules and threat model are in [section 9](docs/PROJECT.md#9-security-and-threat-model).

## Invariants and their tests

The specification fixes nine invariants (spec 7.1). Each has automated checks that run in CI:

| # | Invariant | Checked by |
|---|---|---|
| 1 | **Determinism:** the same venue, scenario and seed give bit-identical metrics in Node and in Chrome's Web Worker | [`e2e/determinism.spec.ts`](apps/web/e2e/determinism.spec.ts) (Node hash = Chrome worker hash), [`engine/test/run.test.ts`](packages/engine/test/run.test.ts) "determinism", [`engine/test/hash.test.ts`](packages/engine/test/hash.test.ts) (pinned self-check hash), [`api/.../JobTests.cs`](apps/api/tests/Bottleneck.Api.Tests/Jobs/JobTests.cs) (server = browser) |
| 2 | **Metres, not pixels:** translating the venue or swapping its map image gives identical metrics; rescaling by 1% changes them by under 2% | `run.test.ts` "geometry invariance" (translation bit-identical; rescale over 20 paired seeds), [`examples/test/invariants.test.ts`](packages/examples/test/invariants.test.ts) (another image, or none: same hash), `vehicles.test.ts` (translation with cars) |
| 3 | **Conservation:** at every snapshot the agents in each state sum to the number created; cars are counted separately | `run.test.ts` "conserves agents at every tick", [`examples/test/exampleRuns.test.ts`](packages/examples/test/exampleRuns.test.ts) (every example), `vehicles.test.ts` (people and cars at every tick) |
| 4 | **Physical rules:** agents stay on walkable ground, roads or aisles; a lane serves at most one agent; a failed lane serves none | `run.test.ts` "keeps every agent on walkable cells", "serves at most one agent per lane, none on a failed lane, none before the gates open"; `vehicles.test.ts` (barriers) |
| 5 | **Little's law** (L = λW) within 3% on every lane | [`engine/test/queueing.test.ts`](packages/engine/test/queueing.test.ts) (lane core), `run.test.ts`, `exampleRuns.test.ts` (every lane of every example), `vehicles.test.ts` (barrier and pay-machine lanes, below 1e-9) |
| 6 | **Engine purity:** no DOM, renderer, network or clock | the engine compiles without DOM or Node types; ESLint bans `Math.random`, `Date.now`, `new Date`, `window`, `fetch`… in the engine; `invariants.test.ts` scans the engine's imports and globals |
| 7 | **Assumptions are visible:** every default is labelled "assumed", and every run stores its full parameter set | [`e2e/smoke.spec.ts`](apps/web/e2e/smoke.spec.ts) (the "Assumptions used in this run" list), `run.test.ts` "reports the venue-wide metrics" (stored parameters, overrides applied) |
| 8 | **No paid API is required:** the app runs end to end with no key | `smoke.spec.ts` (the page loads, plays and makes no request outside its own origin); every browser test runs without a key |
| 9 | **No secrets** in the client or the repository | CI job `secrets` (gitleaks over the whole history, [`.gitleaks.toml`](.gitleaks.toml)); the API logs no keys ([D-058](docs/PROJECT.md)) |

The queueing family (D/D/1, M/D/1, M/G/1 against Pollaczek–Khinchine, with 95% confidence intervals over 20 pinned seeds) also runs on every CI run.

## Measured numbers

From the tests and the examples (development machine; your device will differ):

- **Engine speed:** 10,000 pedestrians in Node: tick mean 1.7 ms, p95 9.1 ms (target 12 ms); with 2,000 cars the vehicle step adds about 0.4 ms at p95. A whole 4,500-person concert runs in a few seconds in a browser worker.
- **Concert, 3 lanes against 5 lanes** (same seed): still outside at 20:00 1,312 → 177 people; p95 wait in the peak hour 27 min 10 s → 2 min 1 s.
- **Gates:** with 5 lanes the gates can open as late as 75 min before the start for 95% of on-time arrivals to be inside by the start; with 3 lanes no opening up to 2 h before is enough (72% at best).
- **Plate recognition against tickets** at a car-park entry, 10 paired seeds: mean entry queue 61 m → 41 m, paired difference 20.2 ± 8.6 m.
- **The owner's Belgrade Fair OpenStreetMap export:** 4 car parks with 424 stalls; a 2,000-person concert with 35% by car parks every car, nobody is left outside, and the car parks are empty 49 to 62 minutes after the event.

## Limitations

- **Defaults are assumptions** (see above). Walking is a grid flow field with density-dependent speed, not a full social-force model; people in a car park walk in a straight line.
- **2D only.** People and cars are drawn from above; a 3D view is a possible later step.
- **Map detection from screenshots** guesses from colours and needs correcting; the OpenStreetMap import is the reliable path. Imported car parks get a generated layout, not the real striping.
- **The gate-opening search** runs each opening until the start and takes about a minute in the browser; large crowds waiting at closed gates are the slow part.
- **The server** is optional and not yet publicly deployed; without it there are no share links or server jobs. Map images stay in the browser that imported them.
- **Phones:** the app works best on a laptop or larger; on a narrow screen the map is hidden by default.

## Run it locally

Requires Node.js 20.19 or newer (24 LTS recommended).

```bash
npm install
npm run dev        # http://localhost:5173
npm run check      # schema check, lint, typecheck, unit and validation tests, build
```

Browser tests (Playwright, Chromium) run against the production build:

```bash
npx playwright install chromium   # once
npm run test:e2e                  # builds, serves with `vite preview`, runs the tests
```

The full stack (PostgreSQL, sidecar, API and Caddy) runs with Docker:

```bash
npm run stack:up     # http://localhost:8080, with the "Share & server" tab
npm run stack:down
```

CI runs `npm run check`, a secret scan (gitleaks), `npm run test:e2e`, and the API tests (.NET, with Testcontainers and the real sidecar), each as its own job. The demo GIF was recorded with `RECORD_DEMO=1 npx playwright test record-demo` and cut with ffmpeg (the command is in PROJECT.md, section 8).

## Documentation

Everything lives in **[docs/PROJECT.md](docs/PROJECT.md)**: status, decisions, the acceptance checklist, the security notes and threat model, and plain-language "how it works" notes (with interview questions) for each phase. The original specification is in [docs/spec](docs/spec).

Map data in imported venues: © OpenStreetMap contributors, under the ODbL.
