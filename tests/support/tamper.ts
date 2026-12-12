// Test helper: tampered variants of a generated period, each tagged with the checks (spec §6) it must
// fail. A tampering edits the printed statement data and is rendered like any period, so the files
// keep the exact layout; only the numbers disagree. Checks that depend on stored state rather than
// files (C3, C11, and C2's gap and fingerprint) are made by the stateful tests, not here.
//
// The stored state a period is dropped onto may already have committed some of its days (an
// overlapping drop). A tampering must not change anything C11 compares on those days: a committed
// trade's fields (its Settlement Amount is in its metadata) or a committed day's closing Balance
// (which sets its rounding). Otherwise C11 would fail too, and "fails its check and no other" would
// be false.

import { type Day, type Dec, addDays, mul, round, units } from "./decimal.ts";
import type { OpenLotRow, Period, Totals } from "./period.ts";

export type CheckId = "C1" | "C2" | "C3" | "C4" | "C5" | "C6" | "C7" | "C8" | "C9" | "C10" | "C11";

export interface Tampered {
  /** The check this tampering targets. */
  check: CheckId;
  /** Which of the check's tamperings: the check's id, or "C7 fewer" (round 8: coverage per variant). */
  variant: string;
  /** Every check it must fail: its own, plus any it can't avoid (a holding-quantity tampering of C7 takes C8 with it). */
  mustFail: CheckId[];
  description: string;
  period: Period;
}

/** `committedTo`: the stored record's `to`; days ≤ it are committed. */
type Tamper = (p: Period, committedTo: Day | undefined) => Omit<Tampered, "check" | "variant" | "period"> | undefined;

const committed = (d: Day, committedTo: Day | undefined) => committedTo !== undefined && d <= committedTo;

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

/** C7's other direction (round 7): an open lot of two or more shares holds one share fewer. */
const fewer: Tamper = (p) => {
  const lot = p.openLots.lots.find((l) => l.quantity >= units(2, 0));
  if (!lot) return undefined;
  relot(p, lot, lot.quantity - units(1, 0), lot.unitCost);
  return { mustFail: ["C7", "C8"], description: "an open lot holds one share fewer (totals adjusted)" };
};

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
  C4: (p, committedTo) => {
    // A settled trade that isn't committed: changing a committed one would fail C11 too.
    const row = p.ts.find((r) => r.settled && !committed(r.trade.tradeDate, committedTo));
    if (!row) return undefined;
    row.settlementAmount += 3n * PAISA;
    return { mustFail: ["C4"], description: "a settled trade's Settlement Amount is 0.03 off" };
  },
  C5: (p, committedTo) => {
    // A row that isn't its day's last (so the day's closing Balance, its rounding and the footers
    // stay), or else the last row of a day that isn't committed (its rounding changes, but nothing
    // is stored to compare it with).
    const rows = p.bank.rows;
    const lastOfDay = (i: number) => i + 1 === rows.length || rows[i + 1].setDate !== rows[i].setDate;
    let i = rows.findIndex((_, j) => !lastOfDay(j));
    if (i < 0) i = rows.findIndex((r, j) => j + 1 < rows.length && !committed(r.setDate, committedTo));
    if (i < 0) return undefined;
    rows[i].balance += 10n * PAISA;
    return { mustFail: ["C5"], description: `Bank Book detail row ${i + 1}'s Balance is 0.10 too high` };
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
    if (!p.capital?.length) return undefined;
    p.capital[0].credit += units(10, 0);
    for (const r of p.capital) r.balance += units(10, 0);
    return { mustFail: ["C10"], description: "the first Capital Register credit is 10 more than the deposit" };
  },
  C11: undefined,
};

/** Every file tampering that applies to this period, dropped onto a stored state whose record ends
 * at `committedTo` (undefined: nothing in the period is committed). */
export function tamperings(p: Period, committedTo?: Day): Tampered[] {
  const out: Tampered[] = [];
  const all = [...Object.entries(TAMPERS).map(([c, t]) => [c, c, t]), ["C7", "C7 fewer", fewer]] as [CheckId, string, Tamper | undefined][];
  for (const [check, variant, tamper] of all) {
    if (!tamper) continue;
    const copy = structuredClone(p);
    const t = tamper(copy, committedTo);
    if (t) out.push({ check, variant, period: copy, ...t });
  }
  return out;
}
