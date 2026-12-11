/**
 * Theme constants for code that cannot read CSS variables cheaply (the 2D map, the 3D scene, uPlot).
 * Redesign 2 is dark only (D-082): renderers no longer follow prefers-color-scheme.
 */

/** Always dark since redesign 2. Pass this where a renderer or a chart takes a `dark` flag. */
export const DARK_THEME = true;

/** uPlot colours for the dark chrome. Series keep a dash pattern each, so colour is never the only cue. */
export const chartTheme = {
  axis: "#9aa8c2",
  grid: "#1a2440",
  /** Up to four compared scenarios: cyan, amber, violet, pink; solid, dashed, dotted, dash-dot. */
  series: [
    { stroke: "#22d3ee", dash: undefined },
    { stroke: "#fbbf24", dash: [8, 4] },
    { stroke: "#a78bfa", dash: [2, 3] },
    { stroke: "#f472b6", dash: [10, 3, 2, 3] },
  ] as { stroke: string; dash: number[] | undefined }[],
  /** A single measured series (queue length, throughput): the accent. */
  primary: "#22d3ee",
  /** Queues (amber: the middle of the pressure ramp). */
  queue: "#fbbf24",
  secondary: "#a78bfa",
  /** Targets and thresholds (dashed). */
  target: "#fb4d7a",
  /** Fill under a single line. */
  fill: "rgba(34, 211, 238, 0.10)",
};
