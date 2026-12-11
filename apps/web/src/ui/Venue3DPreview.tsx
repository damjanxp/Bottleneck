import { useEffect, useRef, useState } from "react";
import { createRun } from "@bottleneck/engine";
import type { Scenario, Venue } from "@bottleneck/schema";
import { strings } from "../strings.ts";
import { QueueLoader } from "./icons.tsx";
import { btnIcon, overlay } from "./styles.ts";
import { EditorIcon } from "./venueEditorIcons.tsx";

const V = strings.venueEditor.preview3d;

/** A run that is only built, never stepped: its lane and road layout is what Simulate would draw. */
function previewLayout(venue: Venue) {
  const scenario: Scenario = {
    schemaVersion: 1,
    venueId: venue.id ?? "preview",
    name: "3D preview",
    eventType: "concert",
    timeline: { referenceClock: "17:00", gatesOpen: -3600, eventStart: 0, eventEnd: 3600, horizon: 3600 },
    attendance: 1,
    carShare: 0,
    arrivals: { preset: "concert" },
    seed: 1,
  };
  try {
    const run = createRun(venue, scenario);
    return { lanes: [...run.lanes], vehicleLayout: run.vehicleLayout, complete: true };
  } catch {
    // Not runnable yet (no walkable area, a gate off the ground…): show what is drawn, without lanes and roads.
    return { lanes: [], vehicleLayout: null, complete: false };
  }
}

/** The venue being edited, in the 3D view of Simulate (3D trial, D-079): no people, late-afternoon light. */
export function Venue3DPreview({ venue, onClose }: { venue: Venue; onClose(): void }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let destroy: (() => void) | null = null;
    import("../render3d/Venue3DRenderer.ts")
      .then(async ({ Venue3DRenderer }) => {
        const layout = previewLayout(venue);
        const r = await Venue3DRenderer.create(host);
        if (cancelled) {
          r.destroy();
          return;
        }
        destroy = () => r.destroy();
        r.setReferenceClock("17:00");
        r.setVenue(venue, layout.lanes, layout.vehicleLayout);
        if (!layout.complete) setNote(V.partial);
        setReady(true);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(`${V.failed} ${e instanceof Error ? e.message : String(e)}`);
      });
    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [venue]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="absolute inset-0 z-20 bg-canvas" role="dialog" aria-modal="true" aria-label={V.title} data-testid="venue-3d-preview">
      <div ref={hostRef} className="absolute inset-0" />
      {!ready && !error && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <QueueLoader label={V.loading} />
        </div>
      )}
      <div className={`${overlay} absolute top-3 left-3 flex items-center gap-2 py-1 pr-1 pl-3 text-sm`} title={V.hint}>
        <span className="eyebrow">{V.title}</span>
        <button type="button" className={`${btnIcon} size-7`} onClick={onClose} aria-label={V.close} title={V.close}>
          <EditorIcon name="close" width={14} height={14} />
        </button>
      </div>
      {note && !error && (
        <p className={`${overlay} absolute top-14 left-3 max-w-sm px-3 py-2 text-xs text-muted`} role="status">
          {note}
        </p>
      )}
      {error && (
        <p className={`${overlay} absolute top-14 left-3 px-3 py-2 text-sm text-bad`} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
