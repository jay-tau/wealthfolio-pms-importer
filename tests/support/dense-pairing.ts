// Run in a child process with a bounded heap (tests/core-match-dense.test.ts): a parser-shaped drop
// of 19,000 identical ₹1 ETF buys and one deposit, analysed at inception. Prints a JSON line with
// the result and the peak heap. Made-up figures only.

import { readFileSync } from "node:fs";
import { type Listings, analyseDrop, build } from "../../src/core/index.ts";
import { Decimal, type LedgerRow, type Statement, type Trade, readDrop } from "../../src/wealthspectrum/index.ts";

const n = Number(process.argv[2] ?? 19_000);
const read = (p: string) => readFileSync("tests/fixtures/" + p, "utf8");
const base = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((f) => read(`s01-inception/${f}.csv`))).statement!;
const D = Decimal.parse;
const ETF = "EXAMPLE NIFTY 50 ETF";
const date = "2026-11-16";
const tpl = base.trades.find((t) => t.name === ETF)!;
const trades: Trade[] = Array.from({ length: n }, (_, i) => ({
  ...tpl, side: "BUY", tradeDate: date, settlementDate: date, settled: true, quantity: D("1"), unitPrice: D("1"), brkg: D("0"), stt: D("0"),
  settlementAmount: D("1"), position: i, source: { ...tpl.source, record: 100 + i },
}));
const deposit = base.ledger.find((r) => r.kind === "Cash Deposits")!;
const buyTpl = base.ledger.find((r) => r.kind === "Buy")!;
const start = Decimal.of(n);
const ledger: LedgerRow[] = [
  { ...deposit, tranDate: date, setDate: date, depWith: start, balance: start },
  ...Array.from({ length: n }, (_, i): LedgerRow => ({
    ...buyTpl, name: ETF, tranDate: date, setDate: date, buySell: D("-1"), balance: Decimal.of(n - i - 1), source: { ...buyTpl.source, record: 100_000 + i },
  })),
];
const statement: Statement = { ...base, period: { from: date, to: date }, trades, ledger, capitalFlows: [] };
const listings: Listings = { INF000Z01018: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF", assetId: "asset-exetf" } };

let peak = 0;
const sample = () => (peak = Math.max(peak, process.memoryUsage().heapUsed));
const timer = setInterval(sample, 5);
const t0 = performance.now();
const built = build(statement, listings, "Asia/Kolkata");
sample();
const a = analyseDrop({ statement, built, stored: { activities: [], intervals: {} }, listings, salt: "made-up-salt", timezoneNow: "Asia/Kolkata" });
sample();
clearInterval(timer);
console.log(JSON.stringify({
  n, ms: Math.round(performance.now() - t0), peakHeapMiB: Math.round(peak / 2 ** 20), refusals: a.refusals.map((r) => r.code),
  complete: a.pairing.complete, eligible: a.pairing.eligible, matchingsChecked: a.pairing.matchingsChecked, pairs: a.pairing.pairs.length,
  searchSteps: a.pairing.searchSteps, edgeVisits: a.pairing.edgeVisits,
}));
