// Run in a child process with a bounded heap (tests/core-match-dense.test.ts): a parser-shaped drop
// of 19,000 identical ₹1 ETF buys and one deposit, analysed at inception. Prints a JSON line with
// the result and the peak heap. Made-up figures only.

import { readFileSync } from "node:fs";
import { type Listings, analyseDrop, build } from "../../src/core/index.ts";
import { Decimal, type LedgerRow, type Statement, type Trade, readDrop } from "../../src/wealthspectrum/index.ts";
import { refoot } from "./refoot.ts";

// argv: count, then a mode:
// - "identical": n ₹1 buys on n −1.00 rows;
// - "mixed": n/2 ₹1.005 buys then n/2 ₹1.00 buys; the −1.00 rows first, then −1.01 rows, balances
//   as the one complete matching gives;
// - "deep": n/2 ₹1.00 buys then n/2 ₹1.0049 buys, all on −1.00 rows, balances from an alternating
//   assignment, far from the first matching in search order;
// - "pin" (Codex 4; n = 3,500): a ₹7,010 deposit, a ₹2.0049 buy on −2.00, then n −1.00 rows for n − 1
//   ₹1 buys and one ₹1.0049 buy (last in the Transaction Statement), balances with that buy at
//   debit 3,300: one eligible matching, deep in search order;
// - "bracket" (Codex 8; n = 16,000): eight ambiguous buys (₹500.003 down to ₹499.996, all fitting
//   −500.00) on four −500.00 rows before n unique buys and four after; the second −500.00 row's
//   balance needs two ₹499.996 legs, which only the relaxed walk allows, so no matching is
//   eligible, the relaxed walk passes, and each check re-walks the unique block;
// - "short": n ₹1 buys on n/2 −1.00 rows: no complete matching (C4);
// - "late": the bracketing buys with a ₹1-off penultimate balance (see below): a long feasible prefix;
// - "chain": 2(n − 1) buys on n rows in overlapping bands: no complete matching (C4);
// - "scan": n ₹1 buys, a group of ₹2 buys and a ₹1.005 buy whose −1.01 row is first (see below).
const n = Number(process.argv[2] ?? 19_000);
const mode = process.argv[3] ?? "identical";
const read = (p: string) => readFileSync("tests/fixtures/" + p, "utf8");
const base = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((f) => read(`s01-inception/${f}.csv`))).statement!;
const D = Decimal.parse;
const ETF = "EXAMPLE NIFTY 50 ETF";
const date = "2026-11-16";
const tpl = base.trades.find((t) => t.name === ETF)!;
const half = n / 2;

// Trades in Transaction Statement order (cash), and Bank Book rows after the deposit: printed
// debit, and the exact cash the balance follows (rounded to paise unless `balance` is given).
let deposit0: Decimal;
let prices: string[];
let rows: { printed: string; cash: Decimal; balance?: (exact: Decimal) => Decimal }[];
if (mode === "pin") {
  deposit0 = D("7010");
  prices = ["2.0049", ...Array.from({ length: n - 1 }, () => "1"), "1.0049"];
  rows = [{ printed: "-2", cash: D("2.0049") }, ...Array.from({ length: n }, (_, i) => ({ printed: "-1", cash: D(i === 3299 ? "1.0049" : "1") }))];
} else if (mode === "scan") {
  // Codex 2 (round 13): n ₹1 buys, then ₹1.9993 … ₹1.9999, ₹2.004 and ₹1.005. The ₹1.005 buy's
  // −1.01 row comes first, so its list holds every −1.00 row too, and each backtrack among the
  // ₹2 group made it scan the n rows the ₹1 legs hold.
  const twos = ["1.9993", "1.9994", "1.9995", "1.9996", "1.9997", "1.9998", "1.9999", "2.004"];
  deposit0 = Decimal.of(n * 2);
  prices = [...Array.from({ length: n }, () => "1"), ...twos, "1.005"];
  rows = [
    { printed: "-1.01", cash: D("1.005") },
    ...Array.from({ length: n }, () => ({ printed: "-1", cash: D("1") })),
    // The PMS took the ₹2 group in reverse.
    ...[...twos].reverse().map((p) => ({ printed: "-2", cash: D(p) })),
  ];
} else if (mode === "late") {
  // Codex 4 (rounds 22, 23): the bracketing case with a long feasible prefix. Eight ambiguous buys
  // (₹500.0000 down to ₹499.9993, within ₹0.0007 of each other, so every order of them stays
  // feasible through the block) on four −500.00 rows before n unique buys and four after, balances
  // from the PMS taking them in order, except the penultimate row's, ₹1 off: the stored walk (each
  // day's total and close) passes, and every matching's exact walk carries a real interval through
  // the unique block and first empties at that row.
  deposit0 = D(String(1_000_000 + 8 * 500));
  const ambiguous = ["500", "499.9999", "499.9998", "499.9997", "499.9996", "499.9995", "499.9994", "499.9993"];
  const unique = Array.from({ length: n }, (_, i) => (100 + i / 100).toFixed(2));
  prices = [...ambiguous, ...unique];
  const amb = (k: number) => ({ printed: "-500", cash: D(ambiguous[k]) });
  rows = [amb(0), amb(1), amb(2), amb(3), ...unique.map((p) => ({ printed: "-" + p, cash: D(p) })), amb(4), amb(5), { ...amb(6), balance: (e: Decimal) => e.round(2).add(D("1")) }, amb(7)];
} else if (mode === "chain") {
  // Codex 9 (round 15): n rows printed −1.00, −1.01, … and two legs per adjacent pair of rows,
  // priced half a paisa between them (₹1.005 fits −1.00 and −1.01): 2(n − 1) legs on n rows, a
  // chain of overlapping bands with no complete matching (C4).
  deposit0 = Decimal.of(n * 100);
  const band = (k: number) => D("1").add(D(String(k)).mul(D("0.01")));
  prices = Array.from({ length: n - 1 }, (_, k) => band(k).add(D("0.005")).toString()).flatMap((p) => [p, p]);
  rows = Array.from({ length: n }, (_, j) => ({ printed: "-" + D("1").add(D(String(j)).mul(D("0.01"))).toString(), cash: D("1").add(D(String(j)).mul(D("0.01"))) }));
} else if (mode === "short") {
  // Codex 7 (round 9): n ₹1 buys but only n/2 −1.00 rows, so no complete matching.
  deposit0 = Decimal.of(n * 2);
  prices = Array.from({ length: n }, () => "1");
  rows = Array.from({ length: half }, () => ({ printed: "-1", cash: D("1") }));
} else if (mode === "bracket") {
  // ₹50.003 first puts the balance at …x.997, so the second −500.00 row's band can end exactly at
  // the ₹999.992 two ₹499.996 legs would take.
  deposit0 = D(String(1_000_000 + 8 * 500 + 50));
  const ambiguous = ["500.003", "500.002", "500.001", "500", "499.999", "499.998", "499.997", "499.996"];
  const unique = Array.from({ length: n }, (_, i) => (100 + i / 100).toFixed(2));
  prices = ["50.003", ...ambiguous, ...unique];
  // The made-up path: 499.996 twice, then the remaining six summing to the true total (3,999.996).
  const fake = ["499.996", "499.996", "500", "500", "500", "500", "500.002", "500.002"].map(D);
  const amb = (k: number) => ({ printed: "-500", cash: fake[k] });
  rows = [
    { printed: "-50", cash: D("50.003") },
    amb(0), { ...amb(1), balance: (e: Decimal) => e.add(D("0.005")) }, amb(2), amb(3),
    ...unique.map((p) => ({ printed: "-" + p, cash: D(p) })),
    amb(4), amb(5), amb(6), amb(7),
  ];
} else {
  const price = (i: number) => (mode === "mixed" && i < half ? "1.005" : mode === "deep" && i >= half ? "1.0049" : "1");
  deposit0 = Decimal.of(n * 2);
  prices = Array.from({ length: n }, (_, i) => price(i));
  rows = Array.from({ length: n }, (_, i) => ({
    // Mixed: the ₹1.00 buys' rows (−1.00) come first, then the ₹1.005 buys' (printed −1.01).
    printed: mode === "mixed" && i >= half ? "-1.01" : "-1",
    cash: mode === "mixed" && i >= half ? D("1.005") : mode === "deep" && i % 2 === 0 ? D("1.0049") : D("1"),
  }));
}
const trades: Trade[] = prices.map((p, i) => ({
  ...tpl, side: "BUY", tradeDate: date, settlementDate: date, settled: true, quantity: D("1"), unitPrice: D(p), brkg: D("0"), stt: D("0"),
  settlementAmount: D(p), position: i, source: { ...tpl.source, record: 100 + i },
}));
const depositRow = base.ledger.find((r) => r.kind === "Cash Deposits")!;
const buyTpl = base.ledger.find((r) => r.kind === "Buy")!;
let exact = deposit0;
const ledger: LedgerRow[] = [
  { ...depositRow, tranDate: date, setDate: date, depWith: deposit0, balance: deposit0 },
  ...rows.map((x, i): LedgerRow => {
    exact = exact.sub(x.cash);
    return {
      ...buyTpl, name: ETF, tranDate: date, setDate: date, buySell: D(x.printed), balance: x.balance ? x.balance(exact) : exact.round(2), source: { ...buyTpl.source, record: 100_000 + i },
    };
  }),
];
const statement: Statement = { ...base, period: { from: date, to: date }, trades, ledger, capitalFlows: [] };
const listings: Listings = { INF000Z01018: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF", assetId: "asset-exetf" } };

// Heap readings are samples between the steps (analysis is synchronous, so nothing samples during it).
let peak = 0;
const sample = () => (peak = Math.max(peak, process.memoryUsage().heapUsed));
const t0 = performance.now();
const built = build(statement, listings, "Asia/Kolkata");
sample();
const a = analyseDrop({ statement: refoot(statement), built, stored: { activities: [], intervals: {} }, listings, salt: "made-up-salt", timezoneNow: "Asia/Kolkata" });
sample();
console.log(JSON.stringify({
  n, mode, ms: Math.round(performance.now() - t0), sampledHeapMiB: Math.round(peak / 2 ** 20), refusals: a.refusals.map((r) => r.code),
  complete: a.pairing.complete, eligible: a.pairing.eligible, matchingsChecked: a.pairing.matchingsChecked, pairs: a.pairing.pairs.length,
  searchSteps: a.pairing.searchSteps, edgeVisits: a.pairing.edgeVisits, workExhausted: a.pairing.workExhausted, matchingCapped: a.pairing.matchingCapped, searchWork: a.pairing.searchWork,
  walkSteps: a.pairing.walkSteps, rowsExamined: a.pairing.rowsExamined, ledgerRows: statement.ledger.length, emptyRow: a.interval?.empty?.row ?? null,
}));
