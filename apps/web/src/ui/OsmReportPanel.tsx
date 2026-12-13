import type { Point } from "@bottleneck/schema";
import type { ReportItem, ReportKind } from "../editor/osmDetail.ts";
import { strings } from "../strings.ts";
import { btnSmall } from "./styles.ts";
import { IconChevron } from "./icons.tsx";
import { StoryChip } from "./kit.tsx";

/** What the OpenStreetMap import did, per group, with a button that shows the group on the map (D-083 R10 item 14). */
const TEXT = strings.osmReport;
const TONE = { imported: "accent", approximated: "warn", skipped: "bad" } as const satisfies Record<ReportKind, "accent" | "warn" | "bad">;

const GROUPS: ReportKind[] = ["imported", "approximated", "skipped"];

export function OsmReportPanel({ items, shown, onShow }: { items: ReportItem[]; shown: string | null; onShow: (id: string | null, shapes: Point[][] | null) => void }) {
  return (
    <details className="group border-b border-line" data-testid="osm-report" open={items.some((i) => i.kind !== "imported")}>
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-3">
        <IconChevron className="chevron text-subtle transition-transform duration-200" width={12} height={12} />
        <span className="eyebrow">{TEXT.title}</span>
        <span className="ml-auto font-mono text-xs text-subtle tabular">{items.length}</span>
      </summary>
      <div className="flex flex-col gap-2 px-3 pb-3 text-xs">
        {GROUPS.map((kind) => {
          const rows = items.filter((i) => i.kind === kind);
          if (rows.length === 0) return null;
          return (
            <section key={kind} aria-label={TEXT.heading[kind]}>
              <h4 className="mb-1.5">
                <StoryChip tone={TONE[kind]}>
                  {TEXT.heading[kind]} · {rows.reduce((n, r) => n + r.count, 0)}
                </StoryChip>
              </h4>
              <ul className="flex flex-col gap-1.5">
                {rows.map((i) => (
                  <li key={i.id} className="flex flex-col gap-0.5" data-testid={`osm-report-${i.id}`}>
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 text-muted">{i.label}</span>
                      <span className="font-mono text-subtle tabular">{i.count}</span>
                      {i.shapes.length > 0 && (
                        <button type="button" className={btnSmall} aria-pressed={shown === i.id} onClick={() => (shown === i.id ? onShow(null, null) : onShow(i.id, i.shapes))}>
                          {shown === i.id ? TEXT.hide : TEXT.show}
                        </button>
                      )}
                    </div>
                    {i.note && <p className="text-subtle">{i.note}</p>}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </details>
  );
}
