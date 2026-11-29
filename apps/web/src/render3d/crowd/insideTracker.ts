/**
 * People who reached the destination fade out over INSIDE_FADE_SECONDS of simulated time, counted
 * from the first snapshot they were Inside (the same rule as the 2D view, VenueRenderer.trackInside).
 * After a seek or a gap, everyone already inside is hidden at once.
 */

import { AgentState, SnapshotField } from "@bottleneck/engine";
import { insideFade } from "../../render/palette.ts";
import type { Snapshot } from "../../sim/SimController.ts";

/** Snapshots further apart than this (simulated seconds) are not one continuous playback. */
export const CONTINUITY_SECONDS = 60;

export class InsideTracker {
  private since = new Float64Array(0);
  private count = -1;
  private time = 0;
  private last: Snapshot | null = null;

  /** Call with every new snapshot (calling again with the same one does nothing). */
  track(snap: Snapshot): void {
    if (snap === this.last) return;
    this.last = snap;
    const n = snap.agentCount;
    const continuous = this.count === n && snap.time >= this.time && snap.time - this.time <= CONTINUITY_SECONDS;
    if (this.since.length < n) this.since = new Float64Array(Math.max(n, this.since.length * 2));
    if (this.count !== n) this.since.fill(Number.NaN);
    this.count = n;
    const since = this.since;
    const b = snap.buffer;
    const off = SnapshotField.State * n;
    for (let i = 0; i < n; i++) {
      if (b[off + i] === AgentState.Inside) {
        if (!continuous) since[i] = -Infinity;
        else if (Number.isNaN(since[i] as number)) since[i] = snap.time;
      } else since[i] = Number.NaN;
    }
    this.time = snap.time;
  }

  /** Opacity factor for agent i at the tracked snapshot's time (1 on arrival, 0 after the fade). */
  fade(i: number): number {
    return insideFade(this.time - (this.since[i] ?? Number.NaN));
  }
}
