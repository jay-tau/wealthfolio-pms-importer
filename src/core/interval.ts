// The feasibility interval (spec §3.4, C5): an interval [lo, hi] that must contain the PMS's exact
// settled balance after every Bank Book row.
//
// Start: if no committed interval key (dated ≤ the record's `to`) is dated before `from`, [0, 0],
// and the drop must have no Opening Balance row or one of 0.00. Otherwise the drop must have an
// Opening Balance row, [Opening − ₹0.005, Opening + ₹0.005] must overlap the stored interval of the
// last committed ledger date before `from`, and the walk starts from that overlap.
//
// On committed dates in [from, to] the rebuilt intervals must equal the stored keys: the same dates
// both ways, and both bounds. Every committed date the record lists must have its key.
//
// Each row then moves it by the cash the PMS may have posted for it: a deposit exactly; a Buy/Sell
// row by its printed Buy/Sell Amount ± ₹0.005 and an STT row by its printed Expenses ± ₹0.005 (each
// printed figure is the rounding of an amount the PMS holds with more decimals). After each row
// it's intersected with [Balance − ₹0.005, Balance + ₹0.005]; the first row where it empties is
// reported. The walk reads only the statement and the stored start, never the pairing. Storage
// keeps, per ledger date, the stored walk's key (relaxedWalk): the previous key moved by the sum of
// the date's moves and cut to its closing band.

import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate, Statement } from "../wealthspectrum/types.ts";
import { HALF_PAISA } from "./pairing.ts";
import { type Interval, type StoredState, committedIntervals } from "./stored.ts";

export type IntervalStart =
  | { kind: "inception"; interval: Interval }
  | { kind: "stored"; date: LocalDate; interval: Interval };

export interface IntervalEmpty {
  /** Index into Statement.ledger. */
  row: number;
  /** The interval before the row, moved by the row's cash. */
  moved: Interval;
  /** [Balance − ₹0.005, Balance + ₹0.005]. */
  band: Interval;
}

export interface IntervalWalk {
  start: IntervalStart;
  /**
   * The Opening Balance row and whether it's consistent with the start: absent or 0.00 after an
   * inception start; present, and within ₹0.005 of some value in the stored interval, after a
   * stored start. Undefined when there's no row and none is needed.
   */
  opening?: { balance: Decimal | undefined; consistent: boolean };
  /** Where the walk starts: the start interval, overlapped with the Opening Balance ± ₹0.005. */
  from: Interval;
  /** The interval after each row, in Bank Book order, up to (not including) the row where it empties. */
  rows: Interval[];
  empty?: IntervalEmpty;
  /** The interval at the end of each ledger date, up to the last date before it empties. */
  byDate: Record<LocalDate, Interval>;
  /**
   * Committed dates in [from, to] whose stored interval differs from the rebuilt one, or that have
   * only one of the two (C5). The stored walk's (relaxedWalk) only: storage keeps its keys, so only
   * they compare with stored ones; the row walk leaves it empty. When the walk empties, dates from
   * the one it empties on aren't checked; earlier ones still are (round 26).
   */
  storedDiffers: { date: LocalDate; stored: Interval | undefined; rebuilt: Interval | undefined }[];
  /** Committed dates the record lists in `intervalDates` whose key wasn't read (C5). */
  missingKeys: LocalDate[];
}

const ZERO: Interval = { lo: Decimal.ZERO, hi: Decimal.ZERO };

export const intervalEquals = (a: Interval, b: Interval) => a.lo.eq(b.lo) && a.hi.eq(b.hi);

/** The intersection, or undefined when it's empty. */
export function intersect(a: Interval, b: Interval): Interval | undefined {
  const i = { lo: a.lo.gt(b.lo) ? a.lo : b.lo, hi: a.hi.lt(b.hi) ? a.hi : b.hi };
  return i.lo.gt(i.hi) ? undefined : i;
}

/**
 * The committed interval of the last ledger date before `from`, or [0, 0] when there's none. A new
 * object each time (Decimals are immutable): a caller that changes it can't change the stored key
 * or another walk's start.
 */
export function intervalStart(stored: StoredState, from: LocalDate): IntervalStart {
  const committed = committedIntervals(stored);
  const dates = Object.keys(committed).filter((d) => d < from).sort();
  const date = dates[dates.length - 1];
  if (date === undefined) return { kind: "inception", interval: { lo: ZERO.lo, hi: ZERO.hi } };
  return { kind: "stored", date, interval: { lo: committed[date].lo, hi: committed[date].hi } };
}

/**
 * The row walk (spec §3.4): C5's feasibility trace, a row at a time in Bank Book order, from the
 * start overlapped with the Opening Balance band. Its `byDate` closes aren't what storage keeps, so
 * it doesn't compare them with stored keys (`storedDiffers` stays empty): relaxedWalk does.
 */
export function walkInterval(statement: Statement, stored: StoredState, startOnly = false): IntervalWalk {
  return walkWith(statement, stored, startOnly, false);
}

/**
 * The stored walk (spec §3.4): what storage keeps per ledger date, and what re-drops compare. Each
 * date's key is the previous date's key, moved by the date's total, intersected with the band of
 * the date's closing balance: [prev.lo + total.lo, prev.hi + total.hi] ∩ [close − ₹0.005,
 * close + ₹0.005]. The total is the sum of the date's row moves, so the key doesn't depend on the
 * order of the date's rows in the Bank Book, only on the previous key, the date's rows and its
 * close; and it contains the PMS's balance, as each part does, and the row walk's close.
 *
 * It starts at [0, 0], or after a stored start from the whole stored interval, not its overlap
 * with the Opening Balance band: the band depends on how the PMS printed a balance that sits
 * exactly on a half paisa (₹89.905 as 89.90 or 89.91), and a drop that starts on a later day must
 * rebuild the keys the drop that went through that day stored.
 *
 * It assumes the parser's order: Set Dates never go backwards (a Bank Book where they do is
 * refused), so each date's rows are one run. `rows` is left empty; `empty` names the date's last row.
 */
export function relaxedWalk(statement: Statement, stored: StoredState): IntervalWalk {
  return walkWith(statement, stored, false, true);
}

/**
 * A row's move: a deposit exactly; a Buy/Sell row its printed (signed) Buy/Sell Amount ± ₹0.005; an
 * STT row −(its printed Expenses ± ₹0.005). The parser gives each row one non-zero movement column
 * (spec §6 C1), so the three cases are its kinds.
 */
const rowMove = (row: Statement["ledger"][number]): Interval =>
  row.kind === "Cash Deposits" ? { lo: row.depWith, hi: row.depWith }
    : row.kind === "Sec. Tran. Tax" ? { lo: row.expenses.neg().sub(HALF_PAISA), hi: row.expenses.neg().add(HALF_PAISA) }
      : { lo: row.buySell.sub(HALF_PAISA), hi: row.buySell.add(HALF_PAISA) };

/**
 * `byDate` false: the row walk, a row at a time, starting from the stored interval ∩ the Opening
 * Balance band. True: the stored walk, a date at a time, starting from the whole stored interval
 * (spec §3.4). The opening's consistency is checked either way.
 */
function walkWith(statement: Statement, stored: StoredState, startOnly: boolean, byDate: boolean): IntervalWalk {
  const start = intervalStart(stored, statement.period.from);
  let cur = start.interval;
  let opening: IntervalWalk["opening"];
  const ob = statement.openingBalance;
  if (start.kind === "stored" && ob === undefined) opening = { balance: undefined, consistent: false };
  else if (ob !== undefined) {
    // Exactly 0.00: printed balances have two decimals, so allowing ±₹0.005 here would accept the
    // same rows (round 10, Codex 14: an equivalent mutant); the sign matters (−0.01 is refused).
    if (start.kind === "inception") opening = { balance: ob, consistent: ob.isZero() };
    else {
      const met = intersect(cur, { lo: ob.sub(HALF_PAISA), hi: ob.add(HALF_PAISA) });
      opening = { balance: ob, consistent: met !== undefined };
      if (met && !byDate) cur = met;
    }
  }
  const committed = committedIntervals(stored);
  const recordTo = stored.record?.to ?? null;
  const missingKeys = recordTo === null ? [] : stored.record!.intervalDates.filter((d) => d <= recordTo && committed[d] === undefined);
  const walk: IntervalWalk = { start, from: cur, rows: [], byDate: {}, storedDiffers: [], missingKeys };
  if (opening) walk.opening = opening;
  if (startOnly) return walk;
  const ledger = statement.ledger;
  if (byDate) {
    for (let r = 0; r < ledger.length;) {
      const date = ledger[r].setDate;
      let total = ZERO;
      let end = r;
      for (; end < ledger.length && ledger[end].setDate === date; end++) {
        const m = rowMove(ledger[end]);
        total = { lo: total.lo.add(m.lo), hi: total.hi.add(m.hi) };
      }
      const close = ledger[end - 1];
      const moved = { lo: cur.lo.add(total.lo), hi: cur.hi.add(total.hi) };
      const band = { lo: close.balance.sub(HALF_PAISA), hi: close.balance.add(HALF_PAISA) };
      const next = intersect(moved, band);
      if (!next) {
        walk.empty = { row: end - 1, moved, band };
        delete walk.byDate[date];
        break;
      }
      cur = next;
      walk.byDate[date] = cur;
      r = end;
    }
  } else {
    for (const [r, row] of ledger.entries()) {
      const move = rowMove(row);
      const moved = { lo: cur.lo.add(move.lo), hi: cur.hi.add(move.hi) };
      const band = { lo: row.balance.sub(HALF_PAISA), hi: row.balance.add(HALF_PAISA) };
      const next = intersect(moved, band);
      if (!next) {
        walk.empty = { row: r, moved, band };
        // The date the interval emptied on has no end-of-day interval.
        delete walk.byDate[row.setDate];
        break;
      }
      cur = next;
      walk.rows.push(cur);
      walk.byDate[row.setDate] = cur;
    }
  }
  // Only the stored walk's per-date keys are compared with stored ones; when it empties, those of the
  // dates strictly before the one it emptied on still are (they were rebuilt: round 26).
  if (recordTo === null || !byDate) return walk;
  const { from, to } = statement.period;
  const last = recordTo < to ? recordTo : to;
  const emptiedOn = walk.empty ? ledger[walk.empty.row].setDate : undefined;
  const inRange = (d: LocalDate) => from <= d && d <= last && (emptiedOn === undefined || d < emptiedOn);
  const dates = [...new Set([...Object.keys(committed), ...Object.keys(walk.byDate)])].filter(inRange).sort();
  for (const date of dates) {
    const s = committed[date];
    const rebuilt = walk.byDate[date];
    if (s === undefined || rebuilt === undefined || !intervalEquals(s, rebuilt)) walk.storedDiffers.push({ date, stored: s, rebuilt });
  }
  return walk;
}
