/**
 * What the simulation view needs from a map renderer: the 2D floor plan (VenueRenderer, PixiJS)
 * and the 3D view (Venue3DRenderer, three.js) both provide it (D-079).
 */

import type { BarrierLaneLive, LaneLayout, LaneLive, VehicleLayout } from "@bottleneck/engine";
import type { Point, Venue } from "@bottleneck/schema";
import type { Snapshot } from "../sim/SimController.ts";
import type { DensityFrame, FrameStats } from "./VenueRenderer.ts";

export type MapMode = "3d" | "2d";
export type CameraPresetName = "overview" | "top" | "worstQueue";

export interface MapView {
  onLaneClick: ((laneId: number) => void) | null;
  setVenue(venue: Venue, lanes: LaneLayout[], vehicleLayout?: VehicleLayout | null): void;
  setLaneStates(states: LaneLive[]): void;
  setBarrierStates(states: readonly BarrierLaneLive[]): void;
  setSelectedLane(laneId: number | null): void;
  setSnapshot(snapshot: Snapshot | null): void;
  setPlayback(playing: boolean, speed: number): void;
  setDensity(frame: DensityFrame | null): void;
  readonly heatmapMax: number;
  fit(): void;
  frameStats(): FrameStats;
  setBackgroundImage(url: string | null, bg: { widthPx: number; heightPx: number; metresPerPixel: number; origin: Point } | null): Promise<void>;
  destroy(): void;
  /** 3D only. */
  setReferenceClock?(referenceClock: string): void;
  /** 3D only. */
  goTo?(preset: CameraPresetName): void;
  /** 3D only: the night "flow" look or daylight (render3d/look.ts). */
  setLook?(look: "flow" | "daylight"): void;
}

const KEY = "bottleneck.mapmode.v1";

/** The map mode chosen in this browser (3D unless 2D was chosen; storage may be unavailable). */
export function storedMapMode(): MapMode {
  try {
    return window.localStorage.getItem(KEY) === "2d" ? "2d" : "3d";
  } catch {
    return "3d";
  }
}

export function storeMapMode(mode: MapMode): void {
  try {
    window.localStorage.setItem(KEY, mode);
  } catch {
    // Blocked storage: the choice lasts until the page is reloaded.
  }
}

/** True if this browser can create a WebGL2 context (three.js needs it). */
export function webglAvailable(): boolean {
  try {
    const c = document.createElement("canvas");
    return !!c.getContext("webgl2");
  } catch {
    return false;
  }
}
