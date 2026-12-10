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
// Each row then moves it by the row's cash as the PMS posted it. A PMS posts a trade leg's cash
// either exactly or as its row prints it, so there are two walks: the exact walk moves a trade leg by
// its exact amount (so it needs every row paired, §3.6), the printed walk by its row's printed
// Buy/Sell Amount (whatever the matching). Both move a deposit exactly and an STT leg by its printed
// value ± ₹0.005. After each row the interval is intersected with [Balance − ₹0.005, Balance +
// ₹0.005]; the first row where it empties is reported. C5 passes when either walk never empties.
// Storage keeps, per ledger date, the stored walk's key (relaxedWalk): the previous key moved by the
// date's total, which holds both walks' moves, and cut to its closing band.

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
   * only one of the two (C5). The stored walk's (relaxedWalk) only: storage keeps its keys, so only
   * they compare with stored ones; the exact walk leaves it empty. When the walk empties, dates from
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
 * The exact walk: the per-row feasibility trace of one matching, each Buy/Sell row moved by its
 * paired leg's exact amount (C5's emptiness under that matching, spec §3.4). Its `byDate` closes
 * aren't what storage keeps, so it doesn't compare them with stored keys (`storedDiffers` stays
 * empty): relaxedWalk does. Every Buy/Sell row must be paired.
 */
export function walkInterval(statement: Statement, due: readonly DueTrade[], pairs: readonly Pair[], stored: StoredState, startOnly = false): IntervalWalk {
  const pairOf = new Map(pairs.map((p) => [p.row, p]));
  return walkWith(statement, stored, (r) => {
    const pair = pairOf.get(r);
    if (!pair) throw new Error("walkInterval needs every Buy and Sell row paired");
    const c = legCash(due[pair.due], pair.kind);
    return { lo: c, hi: c };
  }, startOnly);
}

/**
 * The printed walk (spec §3.4): each Buy/Sell row moved by its own printed Buy/Sell Amount, as a PMS
 * that posts its trades' cash as printed holds it (a real export's Balance is the previous one plus
 * the row's printed amount). It reads only the statement and the stored start, so it's the same for
 * every matching: when it never empties, every complete matching passes C5's walk (§3.6). Like the
 * exact walk, it leaves `storedDiffers` empty.
 */
export function printedWalk(statement: Statement, stored: StoredState): IntervalWalk {
  return walkWith(statement, stored, (r) => ({ lo: statement.ledger[r].buySell, hi: statement.ledger[r].buySell }));
}

/**
 * The stored walk (spec §3.4): what storage keeps per ledger date, and what re-drops compare. Each
 * date's key is the previous date's key, moved by the date's total, intersected with the band of
 * the date's closing balance: [prev.lo + total.lo, prev.hi + total.hi] ∩ [close − ₹0.005,
 * close + ₹0.005]. The total is the date's deposits exactly, each STT row's printed value ± ₹0.005,
 * and its trade legs by anything from their exact total (`tradeCashByDate`, by Set Date: every
 * complete matching gives a date's rows the same legs, since a candidate's Set Date is its settlement
 * date) to the total of the date's printed Buy/Sell Amounts, whichever is lower to whichever is
 * higher. So the key depends neither on the matching nor on the order of the date's rows in the Bank
 * Book, only on the previous key, the date's legs and rows and its close; it holds both the exact and
 * the printed walk's close, and the PMS's balance however it posted its trades.
 *
 * It starts at [0, 0], or after a stored start from the whole stored interval, not its overlap
 * with the Opening Balance band: the band depends on how the PMS printed a balance that sits
 * exactly on a half paisa (₹89.905 as 89.90 or 89.91), and a drop that starts on a later day must
 * rebuild the keys the drop that went through that day stored.
 *
 * It assumes the parser's order: Set Dates never go backwards (a Bank Book where they do is
 * refused), so each date's rows are one run, and the date's trade cash is added once. `rows` is
 * left empty; `empty` names the date's last row.
 */
export function relaxedWalk(statement: Statement, stored: StoredState, tradeCashByDate: ReadonlyMap<LocalDate, Decimal>): IntervalWalk {
  return walkWith(statement, stored, () => {
    throw new Error("the stored walk moves by dates, not rows");
  }, false, false, tradeCashByDate);
}

const rowMove = (row: Statement["ledger"][number]): Interval | undefined =>
  row.kind === "Cash Deposits" ? { lo: row.depWith, hi: row.depWith }
    : row.kind === "Sec. Tran. Tax" ? { lo: row.expenses.neg().sub(HALF_PAISA), hi: row.expenses.neg().add(HALF_PAISA) }
      : undefined;

/**
 * `narrow`: after a stored start, the walk starts from the stored interval ∩ the Opening Balance
 * band (the exact walks: C5's eligibility and emptiness), or from the whole stored interval (the
 * stored walk, spec §3.4). The opening's consistency is checked either way. `byDate`: step a date
 * at a time with each date's trade cash (the stored walk) instead of a row at a time.
 */
function walkWith(
  statement: Statement, stored: StoredState, tradeMove: (row: number) => Interval, startOnly = false,
  narrow = true, byDate?: ReadonlyMap<LocalDate, Decimal>,
): IntervalWalk {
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
      if (met && narrow) cur = met;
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
      const exact = byDate.get(date) ?? Decimal.ZERO;
      let printed = Decimal.ZERO;
      let total: Interval = { lo: Decimal.ZERO, hi: Decimal.ZERO };
      let end = r;
      for (; end < ledger.length && ledger[end].setDate === date; end++) {
        const m = rowMove(ledger[end]);
        if (m) total = { lo: total.lo.add(m.lo), hi: total.hi.add(m.hi) };
        else printed = printed.add(ledger[end].buySell);
      }
      // The trade legs: from the lower of their exact and printed totals to the higher. (When they're
      // equal either order gives the same: `lte` here is an equivalent mutant.)
      total = exact.lt(printed)
        ? { lo: total.lo.add(exact), hi: total.hi.add(printed) }
        : { lo: total.lo.add(printed), hi: total.hi.add(exact) };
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
      const move = rowMove(row) ?? tradeMove(r);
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

/** C5's walk-dependent parts pass: a consistent opening, a non-empty walk, committed dates equal, no key missing. */
export const walkPasses = (w: IntervalWalk) =>
  (w.opening?.consistent ?? true) && !w.empty && w.storedDiffers.length === 0 && w.missingKeys.length === 0;

/**
 * Eligibility (spec §3.6) for many matchings of one drop, when the printed walk empties: C5 with this
 * matching's exact walk. The matching-independent parts are given once: `fixedPasses` is the opening,
 * the missing keys and the stored walk's agreement with the committed keys (§3.4). The exact walk is
 * the set of balances reachable after each row, so it stays non-empty exactly when, at any row k, the
 * forward interval after k meets the set of balances from which the rest of the Bank Book stays
 * feasible (computed backwards: after the last row, everything; before row r, (band_r ∩ that set) −
 * r's move). Both are cached and only the stale part is recomputed: successive matchings differ in a
 * few rows, so each check walks forward over the changed rows and meets the cached backward set just
 * after them. Every Buy/Sell row must be paired. Each row walked, forward or backward, is charged
 * first to `charge` (the pairing's work budget, §3.6); when it says no, the check stops and returns
 * "budget".
 */
export function walkChecker(
  statement: Statement, stored: StoredState, fixedPasses: boolean,
): (due: readonly DueTrade[], pairs: readonly Pair[], changed?: readonly number[], charge?: () => boolean) => boolean | "budget" {
  const ledger = statement.ledger;
  const n = ledger.length;
  const start = walkInterval(statement, [], [], stored, true).from;
  const moves = ledger.map(rowMove);
  const bands = ledger.map((row) => ({ lo: row.balance.sub(HALF_PAISA), hi: row.balance.add(HALF_PAISA) }));
  const cashOf: (Decimal | undefined)[] = new Array(n);
  const moveOf = (r: number): Interval => moves[r] ?? { lo: cashOf[r]!, hi: cashOf[r]! };
  // Forward: after[r] is the interval after row r (undefined once empty); valid for r < fwd.
  const after: (Interval | undefined)[] = new Array(n);
  let fwd = 0;
  // Backward: feasible[r] is the set of balances after row r from which rows r+1… stay non-empty
  // (null: empty; bounds undefined: unbounded); valid for r ≥ back.
  const feasible: ({ lo?: Decimal; hi?: Decimal } | null)[] = new Array(n);
  let back = n; // feasible[n - 1] is everything
  let seen = false;
  // Each due trade's cash, computed once; a pair whose row already holds that very cash is unchanged.
  // Keyed by the due trade itself, not its index: a caller may hand over a reindexed `due`.
  const dueCash = new Map<DueTrade, Decimal>();
  const free = () => true;
  return (due, pairs, changed, charge = free) => {
    if (!fixedPasses) return false;
    let last = -1;
    // Only the pairs the search says may have changed; a first call reads all.
    const count = seen && changed ? changed.length : pairs.length;
    for (let j = 0; j < count; j++) {
      const p = pairs[seen && changed ? changed[j] : j];
      if (p.kind !== "trade") continue;
      const d = due[p.due];
      let c = dueCash.get(d);
      if (c === undefined) dueCash.set(d, (c = legCash(d, "trade")));
      // The same Decimal object means the same cash; comparing by value below gives the same result,
      // so dropping this shortcut changes only the work (round 12: an equivalent mutant).
      if (cashOf[p.row] === c) continue;
      const old = cashOf[p.row];
      if (old === undefined || !old.eq(c)) {
        cashOf[p.row] = c;
        // (`<=` would assign fwd to itself: an equivalent mutant, round 10.)
        if (p.row < fwd) fwd = p.row;
        if (p.row > last) last = p.row;
        // Backward sets at rows before a changed row are stale (feasible[r] depends on rows after r).
        if (p.row > back) back = p.row;
      }
    }
    seen = true;
    const k = Math.max(last, 0);
    // Forward to k.
    for (let r = fwd; r <= k && r < n; r++) {
      if (!charge()) return "budget";
      const prev = r === 0 ? start : after[r - 1];
      after[r] = prev && intersect({ lo: prev.lo.add(moveOf(r).lo), hi: prev.hi.add(moveOf(r).hi) }, bands[r]);
      fwd = r + 1;
    }
    if (n === 0) return true;
    const here = after[k];
    if (!here) return false;
    // Backward down to k.
    // feasible[n − 1] is always everything, so setting it again when it's already valid is the same
    // (round 12: an equivalent mutant).
    if (back > n - 1) {
      feasible[n - 1] = {};
      back = n - 1;
    }
    for (let r = back - 1; r >= k; r--) {
      if (!charge()) return "budget";
      const nextSet = feasible[r + 1];
      const target = nextSet && intersectSet(bands[r + 1], nextSet);
      const m = moveOf(r + 1);
      feasible[r] = target ? { lo: target.lo.sub(m.hi), hi: target.hi.sub(m.lo) } : null;
      back = r;
    }
    const f = feasible[k];
    return !!f && (f.lo === undefined || f.lo.lte(here.hi)) && (f.hi === undefined || here.lo.lte(f.hi));
  };
}

/** A band intersected with a possibly unbounded set; undefined when empty. */
function intersectSet(band: Interval, set: { lo?: Decimal; hi?: Decimal }): Interval | undefined {
  const lo = set.lo !== undefined && set.lo.gt(band.lo) ? set.lo : band.lo;
  const hi = set.hi !== undefined && set.hi.lt(band.hi) ? set.hi : band.hi;
  return lo.gt(hi) ? undefined : { lo, hi };
}
