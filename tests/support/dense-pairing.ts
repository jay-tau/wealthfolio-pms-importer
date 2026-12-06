// Run in a child process with a bounded heap (tests/core-match-dense.test.ts): a parser-shaped drop
// of 19,000 identical ₹1 ETF buys and one deposit, analysed at inception. Prints a JSON line with
// the result and the peak heap. Made-up figures only.

import { readFileSync } from "node:fs";
import { type Listings, analyseDrop, build } from "../../src/core/index.ts";
import { Decimal, type LedgerRow, type Statement, type Trade, readDrop } from "../../src/wealthspectrum/index.ts";

// argv: count, then "identical" (n ₹1 buys on n −1.00 rows), "mixed" (n/2 ₹1.005 buys then n/2
// ₹1.00 buys; the −1.00 rows first, then −1.01 rows, balances as the one complete matching gives) or
// "deep" (n/2 ₹1.00 buys then n/2 ₹1.0049 buys, all on −1.00 rows, balances from an alternating
// assignment, far from the first matching in search order).
const n = Number(process.argv[2] ?? 19_000);
const mode = process.argv[3] ?? "identical";
const read = (p: string) => readFileSync("tests/fixtures/" + p, "utf8");
const base = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((f) => read(`s01-inception/${f}.csv`))).statement!;
const D = Decimal.parse;
const ETF = "EXAMPLE NIFTY 50 ETF";
const date = "2026-11-16";
const tpl = base.trades.find((t) => t.name === ETF)!;
const half = n / 2;
const price = (i: number) => (mode === "mixed" && i < half ? "1.005" : mode === "deep" && i >= half ? "1.0049" : "1");
const trades: Trade[] = Array.from({ length: n }, (_, i) => ({
  ...tpl, side: "BUY", tradeDate: date, settlementDate: date, settled: true, quantity: D("1"), unitPrice: D(price(i)), brkg: D("0"), stt: D("0"),
  settlementAmount: D(price(i)), position: i, source: { ...tpl.source, record: 100 + i },
}));
const deposit = base.ledger.find((r) => r.kind === "Cash Deposits")!;
const buyTpl = base.ledger.find((r) => r.kind === "Buy")!;
const start = Decimal.of(n * 2);
let exact = start;
const rows = Array.from({ length: n }, (_, i) => {
  // Mixed: the ₹1.00 buys' rows (−1.00) come first, then the ₹1.005 buys' (printed −1.01).
  const printed = mode === "mixed" && i >= half ? "-1.01" : "-1";
  exact = exact.sub(mode === "mixed" && i >= half ? D("1.005") : mode === "deep" && i % 2 === 0 ? D("1.0049") : D("1"));
  return { printed, balance: exact.round(2) };
});
const ledger: LedgerRow[] = [
  { ...deposit, tranDate: date, setDate: date, depWith: start, balance: start },
  ...rows.map((x, i): LedgerRow => ({
    ...buyTpl, name: ETF, tranDate: date, setDate: date, buySell: D(x.printed), balance: x.balance, source: { ...buyTpl.source, record: 100_000 + i },
  })),
];
const statement: Statement = { ...base, period: { from: date, to: date }, trades, ledger, capitalFlows: [] };
const listings: Listings = { INF000Z01018: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF", assetId: "asset-exetf" } };

// Heap readings are samples between the steps (analysis is synchronous, so nothing samples during it).
let peak = 0;
const sample = () => (peak = Math.max(peak, process.memoryUsage().heapUsed));
const t0 = performance.now();
const built = build(statement, listings, "Asia/Kolkata");
sample();
const a = analyseDrop({ statement, built, stored: { activities: [], intervals: {} }, listings, salt: "made-up-salt", timezoneNow: "Asia/Kolkata" });
sample();
console.log(JSON.stringify({
  n, mode, ms: Math.round(performance.now() - t0), sampledHeapMiB: Math.round(peak / 2 ** 20), refusals: a.refusals.map((r) => r.code),
  complete: a.pairing.complete, eligible: a.pairing.eligible, matchingsChecked: a.pairing.matchingsChecked, pairs: a.pairing.pairs.length,
  searchSteps: a.pairing.searchSteps, edgeVisits: a.pairing.edgeVisits, workExhausted: a.pairing.workExhausted, searchWork: a.pairing.searchWork,
}));
