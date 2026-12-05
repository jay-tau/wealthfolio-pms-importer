// Test helper: tampered variants of a generated period, each tagged with the checks (spec §6) it must
// fail. A tampering edits the printed statement data and is rendered like any period, so the files
// keep the exact layout; only the numbers disagree. Checks that depend on stored state rather than
// files (C3, C11, and C2's gap and fingerprint) are made by the stateful tests, not here.

import { type Dec, addDays, mul, round, units } from "./decimal.ts";
import type { OpenLotRow, Period, Totals } from "./period.ts";

export type CheckId = "C1" | "C2" | "C3" | "C4" | "C5" | "C6" | "C7" | "C8" | "C9" | "C10" | "C11";

export interface Tampered {
  /** The check this tampering targets. */
  check: CheckId;
  /** Every check it must fail: its own, plus any it can't avoid (C7 always takes C8 with it). */
  mustFail: CheckId[];
  description: string;
  period: Period;
}

type Tamper = (p: Period) => Omit<Tampered, "check" | "period"> | undefined;

const PAISA = units(1, 2);

/** Re-derives a lot's printed costs after its quantity or unit cost changed, and moves the totals
 * by the same amounts so C1 still passes. */
function relot(p: Period, lot: OpenLotRow, quantity: Dec, unitCost: Dec) {
  const before = { quantity: lot.quantity, totalCost: lot.totalCost, marketValue: lot.marketValue, gain: lot.gain };
  lot.quantity = quantity;
  lot.unitCost = unitCost;
  lot.totalCost = round(mul(quantity, unitCost), 2);
  lot.marketValue = round(mul(quantity, lot.price), 2);
  lot.gain = round(mul(quantity, lot.price) - mul(quantity, unitCost), 2);
  const shift = (t: Totals | undefined) => {
    if (!t) return;
    t.quantity += lot.quantity - before.quantity;
    t.totalCost += lot.totalCost - before.totalCost;
    t.marketValue += lot.marketValue - before.marketValue;
    t.gain += lot.gain - before.gain;
  };
  shift(lot.security.etf ? p.openLots.etf : p.openLots.listed);
  shift(p.openLots.overall);
}

const TAMPERS: Record<CheckId, Tamper | undefined> = {
  C1: (p) => {
    const group = p.openLots.listed ?? p.openLots.etf!;
    group.quantity += units(1, 0);
    return { mustFail: ["C1"], description: "an Open Lots group total's quantity is 1 more than its lots" };
  },
  C2: (p) => {
    p.openLots.asOf = addDays(p.to, -1);
    return { mustFail: ["C2"], description: "Open Lots is as of the day before `to`" };
  },
  C3: undefined,
  C4: (p) => {
    const row = p.ts.find((r) => r.settled);
    if (!row) return undefined;
    row.settlementAmount += 3n * PAISA;
    return { mustFail: ["C4"], description: "a settled trade's Settlement Amount is 0.03 off" };
  },
  C5: (p) => {
    if (p.bank.rows.length < 2) return undefined;
    p.bank.rows[0].balance += 10n * PAISA;
    return { mustFail: ["C5"], description: "the first Bank Book detail row's Balance is 0.10 too high" };
  },
  C6: (p) => {
    if (!p.appraisal) return undefined;
    p.appraisal.recPayable += 20n * PAISA;
    p.appraisal.recPayableQuantity += 20n * PAISA;
    return { mustFail: ["C6"], description: "Cash Rec/Payable is 0.20 more than the pending trades" };
  },
  C7: (p) => {
    const lot = p.openLots.lots.find((l) => l.security.etf) ?? p.openLots.lots[0];
    relot(p, lot, lot.quantity + units(1, 0), lot.unitCost);
    return { mustFail: ["C7", "C8"], description: "an open lot holds one share more (totals adjusted)" };
  },
  C8: (p) => {
    const lot = p.openLots.lots[0];
    relot(p, lot, lot.quantity, lot.unitCost + units(10, 4));
    return { mustFail: ["C8"], description: "an open lot's unit cost is 0.0010 higher (totals adjusted)" };
  },
  C9: (p) => {
    if (p.gains.length === 0) return undefined;
    p.gains[0].gain += 20n * PAISA;
    return { mustFail: ["C9"], description: "a Capital Gain/Loss row's Realized Gain/Loss is 0.20 higher" };
  },
  C10: (p) => {
    if (!p.capital) return undefined;
    p.capital[0].credit += units(10, 0);
    for (const r of p.capital) r.balance += units(10, 0);
    return { mustFail: ["C10"], description: "the first Capital Register credit is 10 more than the deposit" };
  },
  C11: undefined,
};

/** Every file tampering that applies to this period. */
export function tamperings(p: Period): Tampered[] {
  const out: Tampered[] = [];
  for (const [check, tamper] of Object.entries(TAMPERS) as [CheckId, Tamper | undefined][]) {
    if (!tamper) continue;
    const copy = structuredClone(p);
    const t = tamper(copy);
    if (t) out.push({ check, period: copy, ...t });
  }
  return out;
}
