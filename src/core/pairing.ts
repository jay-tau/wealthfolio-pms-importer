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
// Pairing is a complete matching between legs and rows if one exists. Which one doesn't matter: C5
// reads the rows, not which leg pairs which row (spec §3.4), and nothing else reads the pairs. A
// maximum matching (greedy, then augmenting paths) decides whether one is complete; without one, it
// names the unpaired legs and rows.

import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate, Statement } from "../wealthspectrum/types.ts";
import type { BuildResult } from "./build.ts";
import { nameHash } from "./record-id.ts";
import { type StoredActivity, type StoredState, byInstant, isPosted, tradeMetadata } from "./stored.ts";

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
  /** A maximum matching: complete when `complete` is, else the most legs that can pair at once. */
  pairs: Pair[];
  /** Cash Deposits rows and the index of the DEPOSIT activity built from each (into BuildResult.activities). */
  deposits: { row: number; activity: number }[];
  unpairedLegs: Leg[];
  /** Indexes into Statement.ledger of Buy, Sell, Sec. Tran. Tax and Cash Deposits rows without a pair. */
  unpairedRows: number[];
  /** A complete matching exists (C4's pairing part). */
  complete: boolean;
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
 * Pairs the due legs with the ledger rows (spec §3.6): a maximum matching, by a greedy pass and then
 * augmenting paths (Kuhn's algorithm). When every leg and every Buy/Sell and Sec. Tran. Tax row is in
 * it, and every Cash Deposits row has its DEPOSIT, the pairing is complete. Which complete matching
 * it finds doesn't matter (C5 doesn't read the pairs); it's the same for the same drop. Without one,
 * the matching's leftovers are C4's unpaired legs and rows. The augmenting search is iterative, so
 * the number of legs doesn't bound the stack.
 */
export function pairSettlements(statement: Statement, built: BuildResult, stored: StoredState): Pairing {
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
  let edges = 0;

  /** An augmenting path from the unmatched leg `start`, breadth-first and iterative. */
  const visitedRow = new Int32Array(R).fill(-1);
  const parentLeg = new Int32Array(R);
  let stamp = 0;
  // Within one search, legs sharing a list reach the same rows: expand it once.
  const expanded = new Int32Array(L).fill(-1);
  const augment = (start: number): boolean => {
    stamp++;
    const queue = [start];
    for (let q = 0; q < queue.length; q++) {
      const u = queue[q];
      if (expanded[listId[u]] === stamp) continue;
      expanded[listId[u]] = stamp;
      for (const r of cand[u]) {
        edges++;
        if (visitedRow[r] === stamp) continue;
        visitedRow[r] = stamp;
        parentLeg[r] = u;
        const owner = rowOwner[r];
        if (owner < 0) {
          // Flip the path back to `start`, its only previously unmatched leg.
          let row = r;
          for (;;) {
            const leg = parentLeg[row];
            const prev = legRow[leg];
            legRow[leg] = row;
            rowOwner[row] = leg;
            if (leg === start) return true;
            row = prev;
          }
        }
        queue.push(owner);
      }
    }
    return false;
  };

  // Greedy first: the legs with the fewest candidates first (any order gives a maximum matching after
  // the augmenting paths; this one leaves few to augment when some legs fit a subset of another's
  // rows), with one cursor per shared list (rows before it are taken), so identical legs don't
  // rescan the same rows.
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
      legRow[l] = list[k];
      rowOwner[list[k]] = l;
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
  const matched = legRow.reduce((n, r) => n + (r >= 0 ? 1 : 0), 0);
  const used = new Set<number>();
  for (let l = 0; l < L; l++) if (legRow[l] >= 0) used.add(legRow[l]);
  // Only more rows than legs needs the row count: with more legs than rows, `matched !== L` already
  // holds, so weakening the count to `L < legRows.length` is the same (round 12: an equivalent mutant).
  const complete = L === legRows.length && matched === L && unpairedDeposits.length === 0;
  return {
    due, carryIns: carry, deposits, complete, edgeVisits: edges,
    pairs: legs.flatMap((leg, l) => (legRow[l] >= 0 ? [{ ...leg, row: legRow[l] }] : [])),
    unpairedLegs: legs.filter((_, l) => legRow[l] < 0),
    unpairedRows: [...legRows.filter((r) => !used.has(r)), ...unpairedDeposits].sort((a, b) => a - b),
  };
}
