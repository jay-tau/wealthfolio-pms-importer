// Test helper: the pathological pairing drop of spec §3.6 (tests/core-match-worst.test.ts's "late"
// shape, a feasible 16,000-row block between ambiguous buys whose interval empties only at the
// penultimate balance) written as the three required WealthSpectrum CSVs, so a test can drop it
// through the page: the analysis runs the pairing search to its whole work budget, about a minute.
// Made-up figures only.

import { Decimal } from "../../src/wealthspectrum/index.ts";
import { type CsvRow, type CsvTrade, csvTexts } from "./csv-drop.ts";

export function pathologicalDrop(n = 16_000): string[] {
  const D = Decimal.parse;
  const day = "2026-11-16";
  const ambiguous = ["500", "499.9999", "499.9998", "499.9997", "499.9996", "499.9995", "499.9994", "499.9993"];
  const unique = Array.from({ length: n }, (_, i) => (100 + i / 100).toFixed(2));
  const trades: CsvTrade[] = [...ambiguous, ...unique].map((price) => ({ date: day, price }));
  const deposit = D(String(1_000_000 + 8 * 500));
  let exact = deposit;
  const rows: CsvRow[] = [{ kind: "dep", date: day, amount: deposit.toString(), balance: deposit.toString() }];
  const buy = (printed: string, cash: string, off = "0") => {
    exact = exact.sub(D(cash));
    rows.push({ kind: "buy", date: day, amount: printed, balance: exact.round(2).add(D(off)).toString() });
  };
  for (const k of [0, 1, 2, 3]) buy("500", ambiguous[k]);
  for (const p of unique) buy(p, p);
  buy("500", ambiguous[4]);
  buy("500", ambiguous[5]);
  // The penultimate balance, ₹1 off: every matching's walk empties only here.
  buy("500", ambiguous[6], "1");
  buy("500", ambiguous[7]);
  return csvTexts({ from: day, to: day, trades, rows });
}
