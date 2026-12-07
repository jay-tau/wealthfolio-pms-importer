// Settlement pairing (spec §3.6): the trade and STT legs a drop's Bank Book must contain, matched
// one-to-one with its Buy, Sell and Sec. Tran. Tax rows. The result is typed; C4 (step 6) turns it
// into a check.
//
// Due legs are this drop's trades that settle by `to` (its settled section) and carry-ins: stored
// POSTED add-on trades with trade date < from ≤ settlement date ≤ to, matched by the nameHash in
// their metadata. A leg and a row are candidates when they agree on name, side (sign of Buy/Sell
// Amount), Tran Date = trade date, Set Date = settlement date and |Buy/Sell Amount| within ₹0.005 of
// the exact amount (either rounding of a half-paisa tie); STT rows on name, dates and Expenses = STT.
//
// Pairing is a complete matching between legs and rows if one exists. Among complete matchings, the
// eligible ones are those under which C5 passes; if none is eligible, all complete ones are
// considered. The order chooses among the considered ones: legs in order (carry-ins first, by their
// stored trade's time then record ID, then this drop's legs in Transaction Statement order), each
// leg takes the earliest row in Bank Book order that still leaves a considered matching for the
// rest. With no complete matching, a maximum matching names the unpaired legs and rows.

import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate, Statement } from "../wealthspectrum/types.ts";
import type { BuildResult } from "./build.ts";
import { nameHash } from "./record-id.ts";
import { type Interval, type StoredActivity, type StoredState, byInstant, isPosted, tradeMetadata } from "./stored.ts";

export const HALF_PAISA = Decimal.parse("0.005");

/** A trade whose cash must reach this drop's Bank Book. */
export interface DueTrade {
  origin: "drop" | "carry-in";
  /** Index into BuildResult.trades (origin "drop"). */
  trade?: number;
  /** The stored trade's record ID (origin "carry-in") or the built one's. */
  recordId: string;
  side: "BUY" | "SELL";
  nameHash: string;
  tradeDate: LocalDate;
  settlementDate: LocalDate;
  /** quantity × net unit price, exact and positive. */
  amount: Decimal;
  /** Printed STT; zero means there's no STT leg. */
  stt: Decimal;
}

export interface Leg {
  /** Index into Pairing.due. */
  due: number;
  kind: "trade" | "stt";
}

export interface Pair extends Leg {
  /** Index into Statement.ledger. */
  row: number;
}

export interface Pairing {
  /** Carry-ins first (stored order), then this drop's due trades in file order. */
  due: DueTrade[];
  /** Indexes into `due` of the carry-ins. */
  carryIns: number[];
  /** The chosen complete matching, or a maximum one when there's none. */
  pairs: Pair[];
  /** Cash Deposits rows and the index of the DEPOSIT activity built from each (into BuildResult.activities). */
  deposits: { row: number; activity: number }[];
  unpairedLegs: Leg[];
  /** Indexes into Statement.ledger of Buy, Sell, Sec. Tran. Tax and Cash Deposits rows without a pair. */
  unpairedRows: number[];
  /** A complete matching exists (C4's pairing part). */
  complete: boolean;
  /** The chosen matching is eligible (C5 passes under it); false when none is, or it isn't complete. */
  eligible: boolean;
  /** Rows tried by the search, rejected prefixes included (a measure of its work). */
  searchSteps: number;
  /** Candidate rows the search looked at (tried, skipped, or probed by a binary search); each was charged one unit. */
  rowsExamined: number;
  /** The search stopped on its work budget before finding an eligible matching. */
  workExhausted: boolean;
  /**
   * The search stopped at PAIRING_BUDGET matchings before finding an eligible one: like the work
   * budget, a truncation, not a proof that none is (CodeRabbit and Codex, PR #7). Set only when a
   * further complete matching would have needed checking: a search whose last matching is the
   * cap's is exhaustive (round 21).
   */
  matchingCapped: boolean;
  /**
   * The search ran out of candidate matchings without finding an eligible one: no cap, no early stop
   * on C5's fixed parts (finding one exits before this is set). Only then does the chosen matching's
   * empty interval prove that none is feasible (round 21).
   */
  searchExhausted: boolean;
  /**
   * Work charged to the search: candidate rows examined (rowsExamined: tried or skipped), edges visited after the initial matching, and rows the
   * eligibility check walked (walkSteps); never over the budget.
   */
  searchWork: number;
  /** Rows walked by the eligibility check, as charged to it. */
  walkSteps: number;
  /** Complete matchings checked for eligibility (at most PAIRING_BUDGET). */
  matchingsChecked: number;
  /** Candidate edges examined by the matching and its augmenting paths (a measure of its work). */
  edgeVisits: number;
}

/** Stored POSTED trades with trade date < from ≤ settlement date ≤ to (spec §3.6), in stored order. */
export function carryIns(stored: StoredState, from: LocalDate, to: LocalDate): StoredActivity[] {
  return stored.activities
    .filter((a) => {
      const m = isPosted(a) ? tradeMetadata(a) : undefined;
      return m !== undefined && a.localDate < from && from <= m.settlementDate && m.settlementDate <= to;
    })
    .sort(byInstant);
}

/** The exact signed cash of a leg as Wealthfolio holds it: ± amount, or −STT. */
export function legCash(d: DueTrade, kind: "trade" | "stt"): Decimal {
  if (kind === "stt") return d.stt.neg();
  return d.side === "BUY" ? d.amount.neg() : d.amount;
}

/** The legs and the drop's due trades, before matching. */
export function dueLegs(statement: Statement, built: BuildResult, stored: StoredState): { due: DueTrade[]; carryIns: number[]; legs: Leg[] } {
  const { from, to } = statement.period;
  const due: DueTrade[] = [];
  const carry: number[] = [];
  for (const a of carryIns(stored, from, to)) {
    const m = tradeMetadata(a)!;
    carry.push(due.length);
    due.push({
      origin: "carry-in", recordId: a.recordId, side: a.activityType as "BUY" | "SELL", nameHash: m.nameHash,
      tradeDate: a.localDate, settlementDate: m.settlementDate, amount: a.amount, stt: Decimal.parse(m.stt),
    });
  }
  for (const [i, b] of built.trades.entries()) {
    if (b.trade.settlementDate > to) continue;
    due.push({
      origin: "drop", trade: i, recordId: built.activities[b.activity].row.sourceRecordId, side: b.trade.side, nameHash: b.nameHash,
      tradeDate: b.trade.tradeDate, settlementDate: b.trade.settlementDate, amount: b.amount, stt: b.trade.stt,
    });
  }
  const legs: Leg[] = [];
  for (const [i, d] of due.entries()) {
    legs.push({ due: i, kind: "trade" });
    // (The parser takes STT as a non-negative amount, so `isZero` and "positive" agree: round 16, an
    // equivalent mutant.)
    if (!d.stt.isZero()) legs.push({ due: i, kind: "stt" });
  }
  return { due, carryIns: carry, legs };
}

/** Search budget: complete matchings (counted up to swapping interchangeable legs) checked for eligibility. */
export const PAIRING_BUDGET = 20_000;

/**
 * Work budget for the search after a complete matching is known: candidate rows examined (tried or skipped), candidate edges
 * visited, and rows the eligibility check walks, so it bounds the whole search's work, checks
 * included, at 100,000,000 operations (spec §3.6: about 2 s in the bracketing benchmark, about a
 * minute in the long-prefix one, tests/core-match-worst.test.ts). When it runs out the search stops as when the matching budget
 * does: the first complete matching found (or, before any, the one the maximum matching gave) is
 * taken as not eligible, and the drop is refused (spec §3.6).
 */
export const PAIRING_WORK_BUDGET = 100_000_000;

/**
 * Ledger rows a leg can pair with, in Bank Book order, found through an index, not a scan. Legs
 * with the same index key and amount range share one list (`listId` names it), so many identical
 * legs cost one list, not one each.
 */
function candidates(statement: Statement, due: readonly DueTrade[], legs: readonly Leg[], legRows: readonly number[]): { cand: number[][]; listId: Int32Array } {
  const hashOf = new Map<string, string>();
  const hash = (name: string) => {
    let h = hashOf.get(name);
    if (h === undefined) hashOf.set(name, (h = nameHash(name)));
    return h;
  };
  // Trade rows by (name, side, Tran Date, Set Date), sorted by |Buy/Sell Amount|; STT rows by
  // (name, Tran Date, Set Date, Expenses).
  const trades = new Map<string, { abs: Decimal; row: number }[]>();
  const stts = new Map<string, number[]>();
  for (const r of legRows) {
    const row = statement.ledger[r];
    if (row.name === undefined) continue;
    const h = hash(row.name);
    // The parser gives an STT row a zero Buy/Sell Amount and a Buy/Sell row a non-zero one, so
    // telling them apart by that amount instead of the kind is the same (round 12: an equivalent mutant).
    if (row.kind === "Sec. Tran. Tax") {
      const k = JSON.stringify([h, row.tranDate, row.setDate, row.expenses.toString()]);
      const list = stts.get(k);
      if (list) list.push(r);
      else stts.set(k, [r]);
    } else {
      const side = row.buySell.sign() < 0 ? "BUY" : row.buySell.sign() > 0 ? "SELL" : undefined;
      if (side === undefined) continue;
      const k = JSON.stringify([h, side, row.tranDate, row.setDate]);
      const list = trades.get(k);
      if (list) list.push({ abs: row.buySell.abs(), row: r });
      else trades.set(k, [{ abs: row.buySell.abs(), row: r }]);
    }
  }
  for (const list of trades.values()) list.sort((a, b) => a.abs.cmp(b.abs) || a.row - b.row);
  const shared = new Map<string, { id: number; rows: number[] }>();
  const share = (key: string, make: () => number[]) => {
    let s = shared.get(key);
    if (!s) shared.set(key, (s = { id: shared.size, rows: make() }));
    return s;
  };
  const listId = new Int32Array(legs.length);
  const cand = legs.map((leg, l) => {
    const d = due[leg.due];
    if (leg.kind === "stt") {
      const key = JSON.stringify(["stt", d.nameHash, d.tradeDate, d.settlementDate, d.stt.toString()]);
      const s = share(key, () => stts.get(JSON.stringify([d.nameHash, d.tradeDate, d.settlementDate, d.stt.toString()])) ?? []);
      listId[l] = s.id;
      return s.rows;
    }
    const tkey = JSON.stringify([d.nameHash, d.side, d.tradeDate, d.settlementDate]);
    const list = trades.get(tkey) ?? [];
    // |Buy/Sell Amount| within ₹0.005 of the amount: a binary search for the range's start…
    const lo = d.amount.sub(HALF_PAISA);
    const hi = d.amount.add(HALF_PAISA);
    let a = 0;
    let b = list.length;
    while (a < b) {
      const mid = (a + b) >> 1;
      if (list[mid].abs.lt(lo)) a = mid + 1;
      else b = mid;
    }
    // …and for its end: the first row above amount + ₹0.005.
    let end = a;
    let c = list.length;
    while (end < c) {
      const mid = (end + c) >> 1;
      if (list[mid].abs.lte(hi)) end = mid + 1;
      else c = mid;
    }
    // The rows in Bank Book order again (the index sorts them by amount).
    const s = share(JSON.stringify(["trade", tkey, a, end]), () => list.slice(a, end).map((x) => x.row).sort((x, y) => x - y));
    listId[l] = s.id;
    return s.rows;
  });
  return { cand, listId };
}

/**
 * Says whether C5 passes under a complete matching. `pairs` lists every leg's pair in leg order; it
 * is reused between calls (read it, don't keep it). `changed` lists the legs (indexes into `pairs`)
 * that may differ from the previous call; undefined means all of them (the first call). `charge`
 * charges one unit of the search's work budget and says whether it was available: the check charges
 * its own work (each row it walks) before doing it, and returns "budget" once it's refused.
 */
/** A row's class: the lists it's in, as one key ("1,23" and "1,2,3" differ). */
export const rowClassKey = (listIds: readonly number[]): string => listIds.join(",");

export type Eligible = (due: DueTrade[], pairs: Pair[], changed: readonly number[] | undefined, charge: () => boolean) => boolean | "never" | "budget";

/**
 * Pairs the due legs with the ledger rows. `eligible` says whether C5 passes under a complete
 * matching (the caller walks the interval); it's called only on complete matchings.
 *
 * The search (spec §3.6): a maximum matching by augmenting paths decides whether a complete one
 * exists. Then legs are fixed in order, each to its earliest row that still leaves a complete
 * matching for the rest; trying a row moves the current matching along one alternating path rather
 * than recomputing it. Complete matchings are visited in that order, and the first eligible one is
 * taken; after PAIRING_BUDGET of them, the first. Interchangeable legs (same kind, candidates and
 * cash) take increasing rows, so each matching is counted once up to swapping them. The search is
 * iterative, so the number of legs doesn't bound the stack.
 */
export function pairSettlements(
  statement: Statement, built: BuildResult, stored: StoredState, eligible: Eligible = () => true,
  /** The search's work budget (default PAIRING_WORK_BUDGET); tests use small ones. */
  workBudget: number = PAIRING_WORK_BUDGET,
): Pairing {
  const { due, carryIns: carry, legs } = dueLegs(statement, built, stored);
  const deposits: { row: number; activity: number }[] = [];
  const unpairedDeposits: number[] = [];
  const depositOf = new Map<number, number>();
  for (const [i, a] of built.activities.entries()) if (a.role === "deposit") depositOf.set(a.source.record, i);
  const legRows: number[] = [];
  for (const [r, row] of statement.ledger.entries()) {
    if (row.kind !== "Cash Deposits") {
      legRows.push(r);
      continue;
    }
    const activity = depositOf.get(row.source.record);
    if (activity === undefined) unpairedDeposits.push(r);
    else deposits.push({ row: r, activity });
  }

  // Rows are numbered by ledger index; `cand` lists ledger indexes in Bank Book order.
  const { cand, listId } = candidates(statement, due, legs, legRows);
  const L = legs.length;
  const R = statement.ledger.length;
  const legRow = new Int32Array(L).fill(-1);
  const rowOwner = new Int32Array(R).fill(-1);
  let steps = 0;
  let examined = 0;
  let workExhausted = false;
  let matchingCapped = false;
  let searchExhausted = false;
  // Work is charged before it's spent: each candidate row the search examines (tried or skipped), each candidate edge visited and
  // each row the eligibility check walks (`walkCharge`), once the search starts (the initial matching
  // isn't charged). `charge` says no when it's spent.
  let workLeft = Infinity;
  let searchWork = 0;
  const charge = (): boolean => {
    if (workLeft <= 0) {
      workExhausted = true;
      return false;
    }
    workLeft--;
    if (workLeft !== Infinity) searchWork++;
    return true;
  };
  let edges = 0;
  let checked = 0;
  let walkSteps = 0;
  const walkCharge = (): boolean => {
    if (!charge()) return false;
    walkSteps++;
    return true;
  };

  // Changes to the matching are logged so a rejected try, or a backtrack, can be undone.
  const undo: number[] = []; // triples: 0 = legRow, 1 = rowOwner, 2 = lastRow, 3 = fixed; index; old value
  // Legs whose row is settled for the rest of the search (fixed by it, or forced).
  const fixed = new Uint8Array(L);
  const setFixed = (l: number, v: number) => {
    undo.push(3, l, fixed[l]);
    fixed[l] = v;
  };
  const setLeg = (l: number, r: number) => {
    undo.push(0, l, legRow[l]);
    legRow[l] = r;
  };
  const setRow = (r: number, l: number) => {
    undo.push(1, r, rowOwner[r]);
    rowOwner[r] = l;
  };
  // Interchangeable legs share a signature; each signature's last fixed row.
  const sigOf = new Map<string, number>();
  // (A list holds rows of one side only, so legs sharing it have cash of one sign: keying the
  // signature by the cash's absolute value gives the same groups; round 13, an equivalent mutant.)
  const sig = legs.map((leg, l) => {
    const k = `${leg.kind}|${listId[l]}|${legCash(due[leg.due], leg.kind).toString()}`;
    let id = sigOf.get(k);
    if (id === undefined) sigOf.set(k, (id = sigOf.size));
    return id;
  });
  const members: number[][] = Array.from({ length: sigOf.size }, () => []);
  for (let l = 0; l < L; l++) members[sig[l]].push(l);
  // How many interchangeable legs come after each leg.
  const after = new Int32Array(L);
  for (const m of members) m.forEach((l, k) => (after[l] = m.length - k - 1));
  const lastRow = new Int32Array(sigOf.size).fill(-1);
  // Rows in the same lists are interchangeable for feasibility: if a leg can't take one, it can't
  // take a later one of the same class either (a matching with the later row gives one with the
  // earlier by swapping them), so after a failed try the search skips the rest of that class.
  const classKey = new Map<number, number[]>();
  const seenList = new Set<number>();
  for (const [l, list] of cand.entries()) {
    if (seenList.has(listId[l])) continue;
    seenList.add(listId[l]);
    for (const r of list) {
      const k = classKey.get(r);
      if (k) k.push(listId[l]);
      else classKey.set(r, [listId[l]]);
    }
  }
  const classIds = new Map<string, number>();
  const rowClass = new Int32Array(R).fill(-1);
  for (const [r, ids] of classKey) {
    const k = rowClassKey(ids);
    let c = classIds.get(k);
    if (c === undefined) classIds.set(k, (c = classIds.size));
    rowClass[r] = c;
  }
  const setLast = (g: number, r: number) => {
    undo.push(2, g, lastRow[g]);
    lastRow[g] = r;
  };
  const rollback = (mark: number) => {
    while (undo.length > mark) {
      const old = undo.pop()!;
      const i = undo.pop()!;
      const kind = undo.pop()!;
      if (kind === 0) legRow[i] = old;
      else if (kind === 1) rowOwner[i] = old;
      else if (kind === 2) lastRow[i] = old;
      // A logged fixed flag is always set from 0 (a leg is fixed once per try), so restoring 0
      // instead of the logged value is the same (round 13: an equivalent mutant).
      else fixed[i] = old;
    }
  };

  /**
   * An augmenting path from the unmatched leg `start` through legs that aren't fixed, each taking
   * only rows after its signature's last fixed row. Breadth-first, iterative.
   */
  const visitedRow = new Int32Array(R).fill(-1);
  const parentLeg = new Int32Array(R);
  let stamp = 0;
  // Within one search, legs sharing a list and a lower bound reach the same rows: expand it once.
  const expanded = new Map<string, number>();
  const augment = (start: number): boolean => {
    stamp++;
    const queue = [start];
    for (let q = 0; q < queue.length; q++) {
      const u = queue[q];
      const min = lastRow[sig[u]];
      const key = `${listId[u]}:${min}`;
      if (expanded.get(key) === stamp) continue;
      expanded.set(key, stamp);
      for (const r of cand[u]) {
        if (!charge()) return false;
        edges++;
        // Rows at or before the signature's last fixed row are never this leg's in a matching the
        // search counts: its signature's members take increasing rows, and that row is the last
        // fixed member's. Such a row may be held by a fixed leg, or free, or held by an unfixed leg
        // of another signature; the bound keeps the path off all of them, and saves visiting them
        // (round 10's test pins its work, refused one unit below).
        if (r <= min || visitedRow[r] === stamp) continue;
        const owner = rowOwner[r];
        if (owner >= 0 && fixed[owner]) continue;
        visitedRow[r] = stamp;
        parentLeg[r] = u;
        if (owner < 0) {
          // Flip the path back to `start`.
          let row = r;
          for (;;) {
            const leg = parentLeg[row];
            const prev = legRow[leg];
            setLeg(leg, row);
            setRow(row, leg);
            if (leg === start) return true;
            row = prev;
          }
        }
        queue.push(owner);
      }
    }
    return false;
  };

  // A maximum matching: greedy, then augmenting paths for the rest. Greedy takes the legs with the
  // fewest candidates first (any order gives a maximum matching after the augmenting paths; this one
  // leaves few to augment when some legs fit a subset of another's rows) and keeps one cursor per
  // shared list (rows before it are taken), so identical legs don't rescan the same rows.
  const byFewest = Array.from({ length: L }, (_, l) => l).sort((a, b) => cand[a].length - cand[b].length || a - b);
  const cursor = new Map<number, number>();
  for (const l of byFewest) {
    const list = cand[l];
    let k = cursor.get(listId[l]) ?? 0;
    while (k < list.length && rowOwner[list[k]] >= 0) {
      edges++;
      k++;
    }
    cursor.set(listId[l], k);
    if (k < list.length) {
      edges++;
      setLeg(l, list[k]);
      setRow(list[k], l);
    }
  }
  // A leg with no augmenting path never gets one after other paths are augmented (Kuhn's algorithm),
  // and legs sharing a candidate list have the same neighbours, so once one leg of a list fails the
  // rest of that list are skipped: 19,000 legs for 9,500 rows fail once, not 9,500 times. Any
  // maximum matching serves the C4 diagnostic (which legs and rows are left over), so the order of
  // the augmenting passes may change which of several identical legs is reported, not how many
  // (round 13: reversing it is an equivalent mutant).
  const noPath = new Set<number>();
  for (let l = 0; l < L; l++) {
    if (legRow[l] >= 0 || noPath.has(listId[l])) continue;
    if (!augment(l)) noPath.add(listId[l]);
  }
  undo.length = 0;
  const matched = legRow.reduce((n, r) => n + (r >= 0 ? 1 : 0), 0);

  const toPairs = (rows: ArrayLike<number>): Pair[] => legs.flatMap((leg, l) => (rows[l] >= 0 ? [{ ...leg, row: rows[l] }] : []));
  const result = (rows: ArrayLike<number>, complete: boolean, isEligible: boolean): Pairing => {
    const used = new Set<number>();
    for (let l = 0; l < L; l++) if (rows[l] >= 0) used.add(rows[l]);
    const isComplete = complete && unpairedDeposits.length === 0;
    return {
      due, carryIns: carry, pairs: toPairs(rows), deposits,
      unpairedLegs: legs.filter((_, l) => rows[l] < 0),
      unpairedRows: [...legRows.filter((r) => !used.has(r)), ...unpairedDeposits].sort((a, b) => a - b),
      complete: isComplete, eligible: isComplete && isEligible, searchSteps: steps, rowsExamined: examined, matchingsChecked: checked, edgeVisits: edges, workExhausted, matchingCapped, searchExhausted, searchWork, walkSteps,
    };
  };
  // Only more rows than legs needs the row count: with more legs than rows, `matched !== L` already
  // holds, so weakening the count to `L < legRows.length` is the same (round 12: an equivalent mutant).
  // Incomplete (a leg or row left over, or a deposit row without its deposit): no matching is
  // complete, so eligibility is never asked; the diagnostics keep the maximum matching.
  if (L !== legRows.length || matched !== L || unpairedDeposits.length > 0) return result(legRow, false, false);

  /**
   * Fix leg `l` (legs before it are fixed) to row `r`, keeping a complete matching of the rest:
   * free r's owner and l's old row, drop rows of l's kind at or before r from l's interchangeable
   * successors, and re-match whatever that unmatched by augmenting paths. False (and the matching
   * is left to be rolled back) when no complete matching remains.
   */
  const tryFix = (l: number, r: number, k: number): boolean => {
    // Later interchangeable legs hold rows after this signature's last fixed row, and from now on
    // they must hold rows after r: any that don't sit at list positions before k, from here on.
    // Rows before `from` are at or before the signature's fixed bound, held by fixed legs (or
    // free), never by an interchangeable leg to free, so the scan starts there. Scanning from 0
    // would free the same legs but charge every row before `from` too (a cost, not a different
    // matching: the two-identical-buy case's exact cutoff would no longer hold).
    const from = startAt(l);
    // The start lookup can spend the last of the budget: stop here, before changing anything.
    // (The caller would stop on workExhausted anyway before using the result, so this is for
    // clarity; removing it is an equivalent mutant, round 15.)
    if (workExhausted) return false;
    const owner = rowOwner[r];
    // (Leg 0 is either the leg being fixed or fixed already, so `owner > 0` would give the same
    // result here: round 16, an equivalent mutant.)
    if (owner >= 0 && fixed[owner]) return false;
    setFixed(l, 1);
    const loose: number[] = [];
    if (owner !== l) {
      const old = legRow[l];
      if (owner >= 0) {
        setLeg(owner, -1);
        loose.push(owner);
      }
      if (old >= 0) setRow(old, -1);
      setLeg(l, r);
      setRow(r, l);
    }
    const list = cand[l];
    for (let p = from; p < k; p++) {
      if (!charge()) return false;
      edges++;
      const j = rowOwner[list[p]];
      if (j < 0 || fixed[j] || sig[j] !== sig[l]) continue;
      setRow(list[p], -1);
      // Clearing rowOwner alone already frees the row, and augment, started at j, never reads j's
      // old row before it gives j a new one; resetting legRow keeps the two arrays consistent
      // for everything else that reads them.
      setLeg(j, -1);
      loose.push(j);
    }
    setLast(sig[l], r);
    for (const j of loose) if (!augment(j)) return false;
    return true;
  };

  // A leg with one candidate row has that row in every complete matching: it's fixed before the
  // search, which then goes over the other legs only, in leg order. This leaves the matchings and
  // their order as they are, and saves re-fixing such legs after every change to an earlier one.
  // (Equivalent mutants, round 11, Codex 14: this runs before work is charged, so charging it
  // changes nothing; and a forced leg's signature has no later member in a complete matching, since
  // a member sharing its one-row list would need the same row, so leaving lastRow alone changes
  // nothing either.)
  for (let l = 0; l < L; l++) {
    if (cand[l].length !== 1) continue;
    fixed[l] = 1;
    lastRow[sig[l]] = cand[l][0];
  }
  undo.length = 0;
  // The complete matching to fall back on if the work budget runs out before the first leaf.
  const initial = legRow.slice();
  workLeft = workBudget;
  const order: number[] = [];
  for (let l = 0; l < L; l++) if (!fixed[l]) order.push(l);
  const D = order.length;

  // Depth-first over the remaining legs, iteratively: frame d holds the next candidate index to try
  // for leg order[d] and the undo mark from before that try.
  const next = new Int32Array(D + 1);
  const marks = new Int32Array(D + 1);
  let first: Int32Array | undefined;
  let best: Int32Array | undefined;
  // The pairs handed to `eligible`, updated in place from the lowest-numbered leg that changed.
  const shown: Pair[] = [];
  let since = 0;
  // Where leg l's tries start: after its signature's last fixed row (a binary search in its list).
  // Each probe reads a candidate row, so it's charged like any other row examined (round 14); when
  // the budget is spent the search has no row left to start from.
  const startAt = (l: number) => {
    const list = cand[l];
    const min = lastRow[sig[l]];
    let a = 0;
    let b = list.length;
    while (a < b) {
      if (!charge()) return list.length;
      examined++;
      const mid = (a + b) >> 1;
      if (list[mid] <= min) a = mid + 1;
      else b = mid;
    }
    return a;
  };
  const failed: Set<number>[] = Array.from({ length: D + 1 }, () => new Set());
  let depth = 0;
  if (D > 0) next[0] = startAt(order[0]);
  while (depth >= 0) {
    if (depth === D) {
      // A complete matching past the cap: the search is truncated here, not before (round 21).
      if (checked >= PAIRING_BUDGET) {
        matchingCapped = true;
        break;
      }
      checked++;
      let changed: number[] | undefined;
      if (!first) {
        first = legRow.slice();
        for (let l = 0; l < L; l++) shown[l] = { ...legs[l], row: legRow[l] };
      } else {
        // Only searched legs change; those from `since` on in leg order.
        let a = 0;
        let b = D;
        while (a < b) {
          const mid = (a + b) >> 1;
          if (order[mid] < since) a = mid + 1;
          else b = mid;
        }
        changed = order.slice(a);
        for (const l of changed) shown[l] = { ...legs[l], row: legRow[l] };
      }
      const verdict = eligible(due, shown, changed, walkCharge);
      // "never": nothing can be eligible (C5's fixed parts fail), so stop at the first matching.
      // "budget": the check ran out of the work budget (workExhausted is set).
      if (verdict === "never" || verdict === "budget") break;
      const ok = verdict;
      since = L;
      if (ok) {
        best = legRow.slice();
        break;
      }
      depth--;
      if (depth >= 0) {
        rollback(marks[depth]);
        // `since` is L here (just reset above), so this is order[depth]; the min only matters on
        // the backtrack below (round 10, Codex 14: assigning directly is an equivalent mutant).
        since = Math.min(since, order[depth]);
      }
      continue;
    }
    const leg = order[depth];
    const list = cand[leg];
    let advanced = false;
    while (next[depth] < list.length) {
      // Every candidate row the search looks at is charged before it's looked at, even one it then
      // skips (held by a fixed leg, a failed class, …): a backtrack that rescans thousands of fixed
      // rows costs as many units, so the budget bounds the time (round 13).
      if (!charge()) break;
      examined++;
      const k = next[depth]++;
      const r = list[k];
      // startAt already began past the fixed bound, so this only guards (an equivalent mutant,
      // round 11, Codex 14).
      if (r <= lastRow[sig[leg]]) continue;
      // The interchangeable legs after this one need rows after r from the same list: when fewer
      // are left than they are, no later row can do either.
      if (list.length - k - 1 < after[leg]) {
        next[depth] = list.length;
        break;
      }
      const owner = rowOwner[r];
      if (owner >= 0 && fixed[owner]) continue;
      if (failed[depth].has(rowClass[r])) continue;
      steps++;
      marks[depth] = undo.length;
      if (tryFix(leg, r, k)) {
        depth++;
        if (depth < D) {
          next[depth] = startAt(order[depth]);
          failed[depth].clear();
        }
        advanced = true;
        break;
      }
      // A rejected try rolls back to the state before it; `since` was lowered on the way here.
      rollback(marks[depth]);
      if (workExhausted) break;
      failed[depth].add(rowClass[r]);
    }
    if (workExhausted) break;
    if (advanced) continue;
    // Leg order[depth] has no row left: back to the leg before, undoing its try.
    depth--;
    if (depth >= 0) {
      rollback(marks[depth]);
      // (tryFix keeps a complete matching at every node, so each branch reaches a leaf, which
      // resets `since` to L, before backtracking; order[depth] then only decreases along a
      // backtrack chain, and assigning it directly would be the same: an equivalent mutant,
      // rounds 10 and 17.)
      since = Math.min(since, order[depth]);
    }
  }
  // Every break above leaves depth ≥ 0; only running out of candidates ends with depth < 0.
  searchExhausted = depth < 0;
  return best ? result(best, true, true) : result(first ?? initial, true, false);
}
