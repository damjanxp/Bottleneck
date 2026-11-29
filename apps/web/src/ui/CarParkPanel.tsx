import type { Venue } from "@bottleneck/schema";
import { OVERFLOW_RULES, PAYMENT_MODES, SERVICE_TYPES, STALL_CHOICES, lotSettings, setOverflow, setPayMachines, setPaymentMode, stallCount, updateLot, updateLotBarriers, type OverflowRule, type PaymentMode, type ServiceType, type StallChoice } from "../editor/carParks.ts";
import { strings } from "../strings.ts";
import { InfoTip } from "./icons.tsx";
import { input, labelText, select } from "./styles.ts";

const L = strings.venueEditor.lot;

/** The selected car park's settings in the venue editor (D-075). */
export function CarParkPanel({ venue, lotId, readOnly, edit }: { venue: Venue; lotId: string; readOnly: boolean; edit: (next: Venue, coalesce?: string | null) => void }) {
  const s = lotSettings(venue, lotId);
  if (!s) return null;
  const { lot } = s;
  const others = (venue.parkingLots ?? []).filter((l) => l.id !== lotId);
  const payment = lot.paymentMode ?? "prepaid";
  const overflow = lot.overflow?.rule ?? "leave";
  const barrierRow = (kind: "entry" | "exit") => {
    const list = kind === "entry" ? s.entry : s.exit;
    const first = list[0];
    if (!first) return null;
    return (
      <div className="flex items-end gap-2">
        <label className={`${labelText} min-w-0 flex-1`}>
          {kind === "entry" ? L.entry : L.exit}
          <select className={select} aria-label={kind === "entry" ? L.entry : L.exit} disabled={readOnly} value={first.serviceType} onChange={(e) => edit(updateLotBarriers(venue, lotId, kind, { serviceType: e.target.value as ServiceType }))}>
            {SERVICE_TYPES.map((t) => (
              <option key={t} value={t}>
                {L.serviceTypes[t]}
              </option>
            ))}
          </select>
        </label>
        <label className={labelText}>
          {L.lanes}
          <input className={`${input} w-14`} aria-label={`${kind === "entry" ? L.entry : L.exit}: ${L.lanes}`} type="number" min={1} max={8} disabled={readOnly} value={first.laneCount} onChange={(e) => edit(updateLotBarriers(venue, lotId, kind, { laneCount: Number(e.target.value) || 1 }), `lot-lanes:${lotId}:${kind}`)} />
        </label>
      </div>
    );
  };
  return (
    <div className="flex flex-col gap-2 border-t border-line pt-2" data-testid="car-park-settings">
      <p className="flex items-center gap-1 text-xs text-muted">
        {L.stalls(stallCount(lot))}
        <InfoTip text={L.help} />
      </p>
      {barrierRow("entry")}
      {barrierRow("exit")}
      <div className="flex items-end gap-2">
        <label className={`${labelText} min-w-0 flex-1`}>
          {L.payment}
          <select className={select} aria-label={L.payment} disabled={readOnly} value={payment} onChange={(e) => edit(setPaymentMode(venue, lotId, e.target.value as PaymentMode))}>
            {PAYMENT_MODES.map((m) => (
              <option key={m} value={m}>
                {L.payments[m]}
              </option>
            ))}
          </select>
        </label>
        {payment === "payStation" && lot.payStation && (
          <label className={labelText}>
            {L.machines}
            <input className={`${input} w-14`} aria-label={L.machines} type="number" min={1} max={32} disabled={readOnly} value={lot.payStation.laneCount} onChange={(e) => edit(setPayMachines(venue, lotId, Number(e.target.value) || 1), `lot-pay:${lotId}`)} />
          </label>
        )}
      </div>
      <label className={labelText}>
        {L.stallChoice}
        <select className={select} aria-label={L.stallChoice} disabled={readOnly} value={lot.stallChoice ?? "nearestEntry"} onChange={(e) => edit(updateLot(venue, lotId, { stallChoice: e.target.value as StallChoice }))}>
          {STALL_CHOICES.map((c) => (
            <option key={c} value={c}>
              {L.stallChoices[c]}
            </option>
          ))}
        </select>
      </label>
      <label className={labelText}>
        {L.whenFull}
        <select className={select} aria-label={L.whenFull} disabled={readOnly} value={overflow} onChange={(e) => edit(setOverflow(venue, lotId, e.target.value as OverflowRule))}>
          {OVERFLOW_RULES.filter((r) => r !== "divert" || others.length > 0).map((r) => (
            <option key={r} value={r}>
              {L.overflows[r]}
            </option>
          ))}
        </select>
      </label>
      {overflow === "divert" && others.length > 0 && (
        <label className={labelText}>
          {L.divertTo}
          <select className={select} aria-label={L.divertTo} disabled={readOnly} value={lot.overflow?.divertTo ?? ""} onChange={(e) => edit(setOverflow(venue, lotId, "divert", e.target.value))}>
            {others.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
