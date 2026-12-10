// Test helper: the costliest pairing drop the parser lets through (spec §3.6), written as the three
// required WealthSpectrum CSVs so a test can drop it through the page. Its Bank Book has n Buy rows
// printed 1.00, 1.01, 1.02, … and its Transaction Statement two buys for each adjacent pair of rows,
// priced half a paisa between them (₹1.005 fits −1.00 and −1.01): 2(n − 1) legs on n rows, a chain
// of overlapping bands with no complete matching. The maximum matching's augmenting paths walk the
// chain, about 10⁸ edge visits at n = 9,990 (the Transaction Statement then holds 19,980 trades, as
// many as the parser's 20,000 records allow); the drop is refused at C4. Made-up figures only.

import { Decimal } from "../../src/wealthspectrum/index.ts";
import { type CsvRow, type CsvTrade, csvTexts } from "./csv-drop.ts";

export function pathologicalDrop(n = 9_990): string[] {
  const D = Decimal.parse;
  const day = "2026-11-16";
  const band = (k: number) => D("1").add(D(String(k)).mul(D("0.01")));
  const trades: CsvTrade[] = Array.from({ length: n - 1 }, (_, k) => band(k).add(D("0.005")).toString()).flatMap((price) => [{ date: day, price }, { date: day, price }]);
  let balance = D(String(n * 100));
  const rows: CsvRow[] = [{ kind: "dep", date: day, amount: balance.toString(), balance: balance.toString() }];
  for (let j = 0; j < n; j++) {
    balance = balance.sub(band(j));
    rows.push({ kind: "buy", date: day, amount: band(j).toString(), balance: balance.toString() });
  }
  // One lot is enough: the drop is refused at C4 before the Open Lots matter.
  return csvTexts({ from: day, to: day, trades, rows, lots: [{ date: day, price: "1" }] });
}
