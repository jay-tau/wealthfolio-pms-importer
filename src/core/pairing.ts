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
  /** Complete matchings checked for eligibility (at most PAIRING_BUDGET). */
  matchingsChecked: number;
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
    if (!d.stt.isZero()) legs.push({ due: i, kind: "stt" });
  }
  return { due, carryIns: carry, legs };
}

/**
 * Kuhn's augmenting paths: a maximum matching of legs `legsFrom…` to rows not in `fixedRows`,
 * trying rows in the given order. A leg only takes rows after `minRow(leg)`.
 */
function maximumMatching(
  cand: readonly number[][], fixedRows: ReadonlySet<number>, legsFrom: number, minRow: (leg: number) => number = () => -1,
): Map<number, number> {
  const rowOwner = new Map<number, number>();
  const legRow = new Map<number, number>();
  const tryLeg = (l: number, seen: Set<number>): boolean => {
    const min = minRow(l);
    for (const r of cand[l]) {
      if (r <= min || fixedRows.has(r) || seen.has(r)) continue;
      seen.add(r);
      const owner = rowOwner.get(r);
      if (owner === undefined || tryLeg(owner, seen)) {
        rowOwner.set(r, l);
        legRow.set(l, r);
        return true;
      }
    }
    return false;
  };
  for (let l = legsFrom; l < cand.length; l++) tryLeg(l, new Set());
  return legRow;
}

/** Search budget: matchings checked for eligibility before settling for the first complete one. */
export const PAIRING_BUDGET = 20_000;

/**
 * Pairs the due legs with the ledger rows. `eligible` says whether C5 passes under a complete
 * matching (the caller walks the interval); it's called only on complete matchings.
 */
export function pairSettlements(
  statement: Statement, built: BuildResult, stored: StoredState, eligible: (due: DueTrade[], pairs: Pair[]) => boolean = () => true,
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

  const fits = (leg: Leg, r: number) => {
    const row = statement.ledger[r];
    const d = due[leg.due];
    if (row.name === undefined || d.nameHash !== nameHash(row.name) || d.tradeDate !== row.tranDate || d.settlementDate !== row.setDate) return false;
    if (row.kind === "Sec. Tran. Tax") return leg.kind === "stt" && row.expenses.eq(d.stt);
    if (leg.kind !== "trade") return false;
    const side = row.buySell.sign() < 0 ? "BUY" : row.buySell.sign() > 0 ? "SELL" : undefined;
    return side === d.side && row.buySell.abs().sub(d.amount).abs().lte(HALF_PAISA);
  };
  const cand = legs.map((leg) => legRows.filter((r) => fits(leg, r)));
  const toPairs = (rowOf: ReadonlyMap<number, number>): Pair[] =>
    [...rowOf].sort((a, b) => a[0] - b[0]).map(([l, r]) => ({ ...legs[l], row: r }));

  let steps = 0;
  let checked = 0;
  const result = (rowOf: Map<number, number>, complete: boolean, isEligible: boolean): Pairing => {
    const used = new Set(rowOf.values());
    return {
      due, carryIns: carry, pairs: toPairs(rowOf), deposits,
      unpairedLegs: legs.filter((_, l) => !rowOf.has(l)),
      unpairedRows: [...legRows.filter((r) => !used.has(r)), ...unpairedDeposits].sort((a, b) => a - b),
      complete: complete && unpairedDeposits.length === 0, eligible: isEligible, searchSteps: steps, matchingsChecked: checked,
    };
  };

  const max = maximumMatching(cand, new Set(), 0);
  if (legs.length !== legRows.length || max.size !== legs.length) return result(max, false, false);

  // Interchangeable legs (same kind, candidates and cash) give the same matching up to swapping, so
  // each takes a later row than the one before it of its kind; the earliest-row choice for the
  // first of them is the one that order yields. The lookahead applies the same rule, so no prefix it
  // accepts is later forbidden.
  const signature = legs.map((leg, l) => `${leg.kind}|${cand[l].join()}|${legCash(due[leg.due], leg.kind).toString()}`);
  const lastRow = new Map<string, number>();
  const minRow = (l: number) => lastRow.get(signature[l]) ?? -1;
  const chosen = new Map<number, number>();
  const used = new Set<number>();
  let first: Map<number, number> | undefined;
  const search = (l: number): Map<number, number> | undefined => {
    if (l === legs.length) {
      const m = new Map(chosen);
      first ??= m;
      checked++;
      return eligible(due, toPairs(m)) ? m : undefined;
    }
    const sig = signature[l];
    const before = lastRow.get(sig);
    for (const r of cand[l]) {
      if (used.has(r) || r <= (before ?? -1)) continue;
      steps++;
      chosen.set(l, r);
      used.add(r);
      lastRow.set(sig, r);
      // Only rows that leave a complete matching for the remaining legs, under the same rule.
      const ok = maximumMatching(cand, used, l + 1, minRow).size === legs.length - l - 1;
      const found = ok ? search(l + 1) : undefined;
      used.delete(r);
      chosen.delete(l);
      if (before === undefined) lastRow.delete(sig);
      else lastRow.set(sig, before);
      if (found) return found;
      if (checked >= PAIRING_BUDGET) return undefined;
    }
    return undefined;
  };
  const best = search(0);
  return best ? result(best, true, true) : result(first!, true, false);
}
