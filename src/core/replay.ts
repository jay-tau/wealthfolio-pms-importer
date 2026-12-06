// Replay input (spec §6): the activities the FIFO replay (step 6) runs over: stored POSTED add-on
// activities dated before `from`, plus every rebuilt activity (including rounding) in [from, to].
// Stored rows in [from, to] aren't replayed; C11 compares them with the rebuild instead.

import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate } from "../wealthspectrum/types.ts";
import type { BuildResult, BuiltActivity, Listings } from "./build.ts";
import { type StoredActivity, dayRanks, isPosted, storedCash, tradeMetadata } from "./stored.ts";

export interface ReplayItem {
  origin: "stored" | "rebuilt";
  recordId: string;
  type: string;
  localDate: LocalDate;
  /** UTC instant, as stored or rebuilt. */
  instant: string;
  /** 1-based same-day order: a stored row's rank among its date's stored rows by instant, a rebuilt one's order. */
  dayOrder: number;
  /** BUY and SELL: the ISIN, from the build or, for stored rows, from the listing with that assetId. */
  isin?: string;
  /** A stored row's Wealthfolio asset, when it has one (its holding when no listing names its ISIN). */
  assetId?: string;
  quantity?: Decimal;
  /** BUY and SELL: the exact amount (lot cost or proceeds). */
  amount: Decimal;
  /** Signed cash. */
  cash: Decimal;
  /** BUY and SELL. */
  settlementDate?: LocalDate;
  stt?: Decimal;
  settlementAmount?: Decimal;
}

/**
 * Wealthfolio's order: by date, then same-day order. Stored rows (before `from`) and rebuilt ones (from
 * `from`) never share a date. Ordering by local date and rank rather than instant keeps the order
 * right when a tz database update moves rebuilt instants (spec §3.7).
 */
const byDay = (a: ReplayItem, b: ReplayItem) => (a.localDate < b.localDate ? -1 : a.localDate > b.localDate ? 1 : a.dayOrder - b.dayOrder);

function fromStored(a: StoredActivity, dayOrder: number, isinOfAsset: Map<string, string>): ReplayItem {
  const m = tradeMetadata(a);
  const item: ReplayItem = {
    origin: "stored", recordId: a.recordId, type: a.activityType, localDate: a.localDate, instant: a.instant, dayOrder, amount: a.amount, cash: storedCash(a),
  };
  // A committed trade always has its metadata (the digest pins it), and a valid historical trade
  // with an asset always has a quantity, so gating quantity or ISIN on the metadata as well would
  // leave every valid committed row unchanged (rounds 12 and 14: equivalent mutants).
  if (a.quantity !== undefined) item.quantity = a.quantity;
  if (a.assetId !== undefined) item.assetId = a.assetId;
  if (a.assetId !== undefined && isinOfAsset.has(a.assetId)) item.isin = isinOfAsset.get(a.assetId);
  if (m) {
    item.settlementDate = m.settlementDate;
    item.stt = Decimal.parse(m.stt);
    item.settlementAmount = Decimal.parse(m.settlementAmount);
  }
  return item;
}

function fromPlan(a: BuiltActivity, built: BuildResult): ReplayItem {
  const item: ReplayItem = {
    origin: "rebuilt", recordId: a.row.sourceRecordId, type: a.row.activityType, localDate: a.localDate, instant: a.instant, dayOrder: a.order,
    amount: Decimal.parse(a.row.amount), cash: a.cash,
  };
  if (a.role === "trade") {
    const t = built.trades[a.trade!];
    item.isin = t.isin;
    item.quantity = t.trade.quantity;
    item.settlementDate = t.trade.settlementDate;
    item.stt = t.trade.stt;
    item.settlementAmount = t.settlementAmount;
  }
  return item;
}

/** The replay set, in Wealthfolio's order. */
export function replaySet(
  plan: readonly BuiltActivity[], built: BuildResult, stored: readonly StoredActivity[], from: LocalDate, to: LocalDate, listings: Listings,
): ReplayItem[] {
  const isinOfAsset = new Map<string, string>();
  for (const [isin, l] of Object.entries(listings)) if (l.assetId !== undefined) isinOfAsset.set(l.assetId, isin);
  const before = stored.filter((a) => isPosted(a) && a.localDate < from);
  const ranks = dayRanks(before);
  return [
    ...before.map((a) => fromStored(a, ranks.get(a)!, isinOfAsset)),
    // The parser keeps every rebuilt row in [from, to], so the lower bound here only guards; dropping
    // it is an equivalent mutant (round 11, Codex 14).
    ...plan.filter((a) => from <= a.localDate && a.localDate <= to).map((a) => fromPlan(a, built)),
  ].sort(byDay);
}
