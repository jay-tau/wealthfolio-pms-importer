// The FIFO replay (spec §6) over the replay set, by Wealthfolio's rules: a BUY opens a lot whose
// cost is the BUY's amount; a SELL relieves the oldest lots of its holding first, prorating a
// partly relieved lot's cost by quantity, and its proceeds (the SELL's amount) across the lots it
// relieves by quantity. Exact: costs and proceeds are fractions (fraction.ts), never floats.
//
// A holding is an ISIN; a stored trade whose asset no listing names is held under its asset ID (it
// can't match an Open Lots row, so C7 reports it).

import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate } from "../wealthspectrum/types.ts";
import { Fraction } from "./fraction.ts";
import type { ReplayItem } from "./replay.ts";

export interface ReplayLot {
  /** The holding: the ISIN, or "asset:<assetId>" for a stored trade no listing names. */
  holding: string;
  /** The BUY's record ID. */
  recordId: string;
  origin: ReplayItem["origin"];
  /** The BUY's position in the replay: which lot it is, even when two stored BUYs share a record ID (round 18). */
  seq: number;
  buyDate: LocalDate;
  /** What's left of the lot. */
  quantity: Decimal;
  /** Its cost: the BUY's amount, less what earlier sales relieved. */
  cost: Fraction;
}

/**
 * A replayed trade: its record ID and where it came from. A stored trade and a rebuilt one can share
 * a record ID (a stored row edited or moved), so findings and lookups go by both (round 9).
 */
export interface TradeRef { recordId: string; origin: ReplayItem["origin"] }

export interface Disposal {
  /** The SELL's record ID. */
  saleRecordId: string;
  saleOrigin: ReplayItem["origin"];
  holding: string;
  saleDate: LocalDate;
  /** The relieved lot's BUY. */
  lotRecordId: string;
  lotOrigin: ReplayItem["origin"];
  /** The relieved lot's `seq`. */
  lotSeq: number;
  purchaseDate: LocalDate;
  quantity: Decimal;
  /** The sale's amount × quantity ÷ the sale's quantity. */
  proceeds: Fraction;
  /** The lot's cost × quantity ÷ the lot's quantity before this relief. */
  cost: Fraction;
}

export interface FifoResult {
  /**
   * Open lots after the last item, by holding in the order of its first trade with a positive
   * quantity (a BUY, or an oversold SELL before any BUY), then FIFO order.
   */
  lots: ReplayLot[];
  /** Every relief, in replay order. */
  disposals: Disposal[];
  /** SELLs of more than the holding had, each with the BUYs it did relieve (captured as replayed:
   * round 17, not joined back by record ID, which two stored SELLs may share). */
  oversold: (TradeRef & { relieved: (TradeRef & { seq: number })[] })[];
  /** BUYs and SELLs without a quantity > 0: they can't open or relieve a lot. */
  malformed: TradeRef[];
  /** The replay's cash: the sum of every item's signed cash. */
  cash: Decimal;
}

export const holdingOf = (i: ReplayItem): string => i.isin ?? `asset:${i.assetId ?? ""}`;

export function fifoReplay(replay: readonly ReplayItem[]): FifoResult {
  return replayQueues(replay).result;
}

/**
 * For tests: the replay, with each holding's queue as left: its head index and the lots it ever
 * held. Relieving a whole lot moves the head and removes nothing (PR #7, Codex 2).
 */
export function fifoQueuesForTests(replay: readonly ReplayItem[]): { result: FifoResult; queues: Record<string, { head: number; size: number }> } {
  const { result, open } = replayQueues(replay);
  return { result, queues: Object.fromEntries([...open].map(([h, q]) => [h, { head: q.head, size: q.lots.length }])) };
}

function replayQueues(replay: readonly ReplayItem[]): { result: FifoResult; open: Map<string, { lots: ReplayLot[]; head: number }> } {
  // Each holding's lots in FIFO order, from `head` on: relieving a whole lot moves the head, never
  // shifts the array (a sale of n lots is O(n), not O(n²): CodeRabbit, PR #7). A partly relieved lot
  // stays at the head with what's left.
  const open = new Map<string, { lots: ReplayLot[]; head: number }>();
  const disposals: Disposal[] = [];
  const oversold: FifoResult["oversold"] = [];
  const malformed: TradeRef[] = [];
  let cash = Decimal.ZERO;
  for (const [seq, item] of replay.entries()) {
    cash = cash.add(item.cash);
    if (item.type !== "BUY" && item.type !== "SELL") continue;
    const quantity = item.quantity;
    if (quantity === undefined || quantity.sign() <= 0) {
      malformed.push({ recordId: item.recordId, origin: item.origin });
      continue;
    }
    const holding = holdingOf(item);
    let queue = open.get(holding);
    if (!queue) open.set(holding, (queue = { lots: [], head: 0 }));
    if (item.type === "BUY") {
      queue.lots.push({ holding, recordId: item.recordId, origin: item.origin, seq, buyDate: item.localDate, quantity, cost: Fraction.from(item.amount) });
      continue;
    }
    const sold = Fraction.from(quantity);
    const amount = Fraction.from(item.amount);
    let left = quantity;
    const relieved: (TradeRef & { seq: number })[] = [];
    while (left.sign() > 0 && queue.head < queue.lots.length) {
      const lot = queue.lots[queue.head];
      // (When the lot holds exactly what's left, either branch takes the same quantity: `lt` here is
      // an equivalent mutant.)
      const take = lot.quantity.lte(left) ? lot.quantity : left;
      const cost = lot.cost.mul(Fraction.from(take)).div(Fraction.from(lot.quantity));
      disposals.push({
        saleRecordId: item.recordId, saleOrigin: item.origin, holding, saleDate: item.localDate, lotRecordId: lot.recordId, lotOrigin: lot.origin, lotSeq: lot.seq, purchaseDate: lot.buyDate,
        quantity: take, proceeds: amount.mul(Fraction.from(take)).div(sold), cost,
      });
      relieved.push({ recordId: lot.recordId, origin: lot.origin, seq: lot.seq });
      if (take.eq(lot.quantity)) queue.head++;
      else queue.lots[queue.head] = { ...lot, quantity: lot.quantity.sub(take), cost: lot.cost.sub(cost) };
      left = left.sub(take);
    }
    if (left.sign() > 0) oversold.push({ recordId: item.recordId, origin: item.origin, relieved });
  }
  return { result: { lots: [...open.values()].flatMap((q) => q.lots.slice(q.head)), disposals, oversold, malformed, cash }, open };
}
