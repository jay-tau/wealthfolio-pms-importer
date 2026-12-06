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
// Each row then moves it by the row's exact cash as Wealthfolio holds it: a trade leg by its exact
// amount (so the walk needs every row paired, §3.6), a deposit exactly, an STT leg by its printed
// value ± ₹0.005. After each row it's intersected with [Balance − ₹0.005, Balance + ₹0.005]; the
// first row where it empties is reported. The interval at the end of each ledger date (by Set Date)
// is what storage keeps.

import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate, Statement } from "../wealthspectrum/types.ts";
import { HALF_PAISA, type DueTrade, type Pair, legCash } from "./pairing.ts";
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
   * only one of the two (C5). Not checked once the walk empties.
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

/** The committed interval of the last ledger date before `from`, or [0, 0] when there's none. */
export function intervalStart(stored: StoredState, from: LocalDate): IntervalStart {
  const committed = committedIntervals(stored);
  const dates = Object.keys(committed).filter((d) => d < from).sort();
  const date = dates[dates.length - 1];
  return date === undefined ? { kind: "inception", interval: ZERO } : { kind: "stored", date, interval: committed[date] };
}

/** The walk with each Buy/Sell row moved by its paired leg's exact amount. Every Buy/Sell row must be paired. */
export function walkInterval(statement: Statement, due: readonly DueTrade[], pairs: readonly Pair[], stored: StoredState, startOnly = false): IntervalWalk {
  const start = intervalStart(stored, statement.period.from);
  let cur = start.interval;
  let opening: IntervalWalk["opening"];
  const ob = statement.openingBalance;
  if (start.kind === "stored" && ob === undefined) opening = { balance: undefined, consistent: false };
  else if (ob !== undefined) {
    if (start.kind === "inception") opening = { balance: ob, consistent: ob.isZero() };
    else {
      const met = intersect(cur, { lo: ob.sub(HALF_PAISA), hi: ob.add(HALF_PAISA) });
      opening = { balance: ob, consistent: met !== undefined };
      if (met) cur = met;
    }
  }
  const committed = committedIntervals(stored);
  const recordTo = stored.record?.to ?? null;
  const missingKeys = recordTo === null ? [] : stored.record!.intervalDates.filter((d) => d <= recordTo && committed[d] === undefined);
  const walk: IntervalWalk = { start, from: cur, rows: [], byDate: {}, storedDiffers: [], missingKeys };
  if (opening) walk.opening = opening;

  if (startOnly) return walk;
  const pairOf = new Map(pairs.map((p) => [p.row, p]));
  for (const [r, row] of statement.ledger.entries()) {
    let move: Interval;
    if (row.kind === "Cash Deposits") move = { lo: row.depWith, hi: row.depWith };
    else if (row.kind === "Sec. Tran. Tax") move = { lo: row.expenses.neg().sub(HALF_PAISA), hi: row.expenses.neg().add(HALF_PAISA) };
    else {
      const pair = pairOf.get(r);
      if (!pair) throw new Error("walkInterval needs every Buy and Sell row paired");
      const c = legCash(due[pair.due], pair.kind);
      move = { lo: c, hi: c };
    }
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
  if (walk.empty || recordTo === null) return walk;
  const { from, to } = statement.period;
  const last = recordTo < to ? recordTo : to;
  const inRange = (d: LocalDate) => from <= d && d <= last;
  const dates = [...new Set([...Object.keys(committed), ...Object.keys(walk.byDate)])].filter(inRange).sort();
  for (const date of dates) {
    const s = committed[date];
    const rebuilt = walk.byDate[date];
    if (s === undefined || rebuilt === undefined || !intervalEquals(s, rebuilt)) walk.storedDiffers.push({ date, stored: s, rebuilt });
  }
  return walk;
}

/** C5's walk-dependent parts pass: a consistent opening, a non-empty walk, committed dates equal, no key missing. */
export const walkPasses = (w: IntervalWalk) =>
  (w.opening?.consistent ?? true) && !w.empty && w.storedDiffers.length === 0 && w.missingKeys.length === 0;

/**
 * `walkPasses(walkInterval(…))` for many matchings of one drop, as the pairing search asks it
 * (spec §3.6). Successive matchings differ in few rows, so each walk restarts from the interval just
 * before the first Buy/Sell row whose cash changed, not from the start of the Bank Book. Every
 * Buy/Sell row must be paired.
 */
export function walkChecker(statement: Statement, stored: StoredState): (due: readonly DueTrade[], pairs: readonly Pair[], since?: number) => boolean {
  const ledger = statement.ledger;
  const n = ledger.length;
  // The matching-independent parts, once: the start and the opening, the missing keys, and the
  // committed dates to compare (with the index of each date's last row).
  const base = walkInterval(statement, [], [], stored, true);
  const fixedFail = (base.opening && !base.opening.consistent) || base.missingKeys.length > 0;
  const recordTo = stored.record?.to ?? null;
  const committed = committedIntervals(stored);
  const lastRowOf = new Map<LocalDate, number>();
  ledger.forEach((row, i) => lastRowOf.set(row.setDate, i));
  const compare: { date: LocalDate; stored: Interval | undefined; row: number | undefined }[] = [];
  if (recordTo !== null) {
    const { from, to } = statement.period;
    const last = recordTo < to ? recordTo : to;
    const dates = [...new Set([...Object.keys(committed), ...lastRowOf.keys()])].filter((d) => from <= d && d <= last).sort();
    for (const date of dates) compare.push({ date, stored: committed[date], row: lastRowOf.get(date) });
  }
  const datesFail = compare.some((c) => c.stored === undefined || c.row === undefined);
  // The last walk: the interval after each row (up to where it emptied) and the cash of each Buy/Sell row.
  const after: (Interval | undefined)[] = new Array(n);
  const cashOf: (Decimal | undefined)[] = new Array(n);
  let emptyAt = -1; // no walk yet
  return (due, pairs, since = 0) => {
    if (fixedFail || datesFail) return false;
    let first = emptyAt < 0 ? 0 : n;
    // Pairs before `since` are the last call's (the pairing search says so); a first call reads all.
    for (let i = emptyAt < 0 ? 0 : since; i < pairs.length; i++) {
      const p = pairs[i];
      if (p.kind !== "trade") continue;
      const c = legCash(due[p.due], "trade");
      const old = cashOf[p.row];
      if (old === undefined || !old.eq(c)) {
        cashOf[p.row] = c;
        if (p.row < first) first = p.row;
      }
    }
    // Unchanged up to a row where the last walk had already emptied: this one does too.
    if (emptyAt >= 0 && emptyAt < n && emptyAt < first) return false;
    let cur = first === 0 ? base.from : after[first - 1]!;
    emptyAt = n;
    for (let r = first; r < n; r++) {
      const row = ledger[r];
      let move: Interval;
      if (row.kind === "Cash Deposits") move = { lo: row.depWith, hi: row.depWith };
      else if (row.kind === "Sec. Tran. Tax") move = { lo: row.expenses.neg().sub(HALF_PAISA), hi: row.expenses.neg().add(HALF_PAISA) };
      else move = { lo: cashOf[r]!, hi: cashOf[r]! };
      const next = intersect({ lo: cur.lo.add(move.lo), hi: cur.hi.add(move.hi) }, { lo: row.balance.sub(HALF_PAISA), hi: row.balance.add(HALF_PAISA) });
      after[r] = next;
      if (!next) {
        emptyAt = r;
        return false;
      }
      cur = next;
    }
    return compare.every((c) => intervalEquals(c.stored!, after[c.row!]!));
  };
}
