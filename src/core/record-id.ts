// Record IDs (spec §4.3) and name hashes (spec §2.1, §3.2).
//
// A canonical tuple is serialised with JSON.stringify and hashed: `ws1:` + hex SHA-256. Every field
// is a string (dates ISO, decimals in their shortest form, ISINs upper-case) except the trailing
// occurrence count `n`, which is a JSON integer. The spec says "a JSON array of strings"; the
// fixtures (tests/fixtures/README.md, assumption 1) write `n` as an integer, and this follows them.
// An STT's tuple is "stt" followed by its trade's tuple, flattened, as the fixtures write it.

import { normaliseName } from "../wealthspectrum/csv.ts";
import type { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate } from "../wealthspectrum/types.ts";
import { sha256Hex } from "./sha256.ts";

export type TradeTuple = [
  kind: "trade", isin: string, tradeDate: LocalDate, settlementDate: LocalDate, side: "BUY" | "SELL",
  exchange: "NSE" | "BSE", quantity: string, unitPrice: string, brkg: string, n: number,
];
export type SttTuple = ["stt", ...TradeTuple];
export type DepositTuple = [kind: "deposit", setDate: LocalDate, amount: string, n: number];
export type RoundingTuple = [kind: "rounding", date: LocalDate];
export type RecordTuple = TradeTuple | SttTuple | DepositTuple | RoundingTuple;

export const RECORD_ID_PREFIX = "ws1:";

/** `ws1:` + hex SHA-256 of the tuple's JSON. */
export function recordId(tuple: RecordTuple): string {
  return RECORD_ID_PREFIX + sha256Hex(JSON.stringify(tuple));
}

/** Hex SHA-256 of the normalised printed name (spec §2.1). */
export function nameHash(name: string): string {
  return sha256Hex(normaliseName(name));
}

/** Decimal text for a tuple: no grouping, no trailing zeros. */
export const tupleDecimal = (d: Decimal): string => d.toString();

/**
 * Numbers identical tuples in order: `n` is 0 for the first tuple with a given key, 1 for the next,
 * and so on. Call it with the tuples' keys (the tuple without `n`) in file order.
 */
export function occurrenceCounter(): (key: readonly string[]) => number {
  const seen = new Map<string, number>();
  return (key) => {
    const k = JSON.stringify(key);
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return n;
  };
}
