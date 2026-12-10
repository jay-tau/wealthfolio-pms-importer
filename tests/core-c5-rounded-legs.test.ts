// C5 for a PMS that keeps unprinted decimals in its trade cash (spec §3.4). Its Bank Book's printed
// Buy/Sell Amount is the rounding of the cash it posts, which is neither the trade's exact quantity ×
// (unit price + brokerage) nor the printed amount itself, so each row moves the walk by its printed
// amount ± ₹0.005, as STT rows already did. Made-up figures only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountFacts, type CheckReport, type Listings, checkDrop, relaxedWalk, walkInterval } from "../src/core/index.ts";
import { Decimal, type Statement } from "../src/wealthspectrum/index.ts";
import { type Fake, analyse, currentKeys, emptyFake, importInto, storedFromPlan } from "./support/stored-fake.ts";
import { type CsvRow, type CsvTrade, csvDrop } from "./support/csv-drop.ts";

const D = Decimal.parse;
const H = D("0.005");
const TZ = "Asia/Kolkata";
const LISTINGS: Listings = {
  INF000Z01018: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF", assetId: "asset-exetf" },
};
const ACCOUNT: AccountFacts = {
  isActive: true, isArchived: false, currency: "INR", accountType: "SECURITIES", trackingMode: "TRANSACTIONS",
  accounting: { costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null }, foreignActivities: 0,
};
const DAY = "2026-11-16";
const NEXT = "2026-11-17";
const NONE = { activities: [], intervals: {} };

const failing = (rep: CheckReport) => rep.checks.filter((c) => c.status === "fail").map((c) => [c.check, c.findings.map((f) => f.code)]);
const c5 = (rep: CheckReport) => rep.checks.find((c) => c.check === "C5")!;
const iv = (i: { lo: Decimal; hi: Decimal }) => [i.lo.toString(), i.hi.toString()];

function drop(f: Fake, st: Statement) {
  const { built, analysis } = analyse(f, st, LISTINGS, TZ);
  return { built, analysis, report: checkDrop({ statement: st, built, analysis, account: ACCOUNT }) };
}

/**
 * The walks C5 used before (here only, to show what they refused): from [0, 0], each Buy/Sell row
 * moved by one figure, `trade(row)` (its trade's exact signed amount, or its printed Buy/Sell
 * Amount), each deposit exactly and each STT row by its printed value ± ₹0.005, cut to each Balance ±
 * ₹0.005. The index of the row where it empties, or undefined.
 */
function oldWalk(st: Statement, trade: (row: number) => Decimal): number | undefined {
  let lo = D("0");
  let hi = D("0");
  for (const [r, row] of st.ledger.entries()) {
    const m = row.kind === "Cash Deposits" ? [row.depWith, row.depWith]
      : row.kind === "Sec. Tran. Tax" ? [row.expenses.neg().sub(H), row.expenses.neg().add(H)]
        : [trade(r), trade(r)];
    lo = lo.add(m[0]);
    hi = hi.add(m[1]);
    if (row.balance.sub(H).gt(lo)) lo = row.balance.sub(H);
    if (row.balance.add(H).lt(hi)) hi = row.balance.add(H);
    if (lo.gt(hi)) return r;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------
// Both residues of unprinted decimals in one day

/**
 * ₹1,000 in, then three one-share ETF buys. The PMS's cash for each (hidden) and the Balances it
 * prints, against the exact amounts the Transaction Statement gives (price, no brokerage):
 * - A: exact 100.0049 with ₹0.10 STT; the PMS posts 99.9951 (−100.00 printed): 1000 − 99.9951 =
 *   900.0049 → 900.00. Its STT is 0.0951 (0.10 printed): 900.0049 − 0.0951 = 899.9098 → 899.91.
 * - B: exact 50.0012; posted 49.9951 (−50.00): 849.9147 → 849.91.
 * - C: exact 49.9987; posted 49.9951 (−50.00): 799.9196 → 799.92, a paisa above the previous Balance
 *   plus the printed amount (849.91 − 50.00 = 799.91).
 * Every printed amount is within ₹0.005 of its exact one (C4 pairs them all). After the STT row the
 * Balance is ₹0.0149 above the exact running sum (1000 − 100.0049 − 0.10 = 899.8951).
 */
const RESIDUE_TRADES: CsvTrade[] = [{ date: DAY, price: "100.0049", stt: "0.1" }, { date: DAY, price: "50.0012" }, { date: DAY, price: "49.9987" }];
const RESIDUE_ROWS: CsvRow[] = [
  { kind: "dep", date: DAY, amount: "1000", balance: "1000" },
  { kind: "buy", date: DAY, amount: "100", balance: "900" },
  { kind: "stt", date: DAY, amount: "0.1", balance: "899.91" },
  { kind: "buy", date: DAY, amount: "50", balance: "849.91" },
  { kind: "buy", date: DAY, amount: "50", balance: "799.92" },
];
const residueDay = () => csvDrop({ from: DAY, to: DAY, trades: RESIDUE_TRADES, rows: RESIDUE_ROWS });
/** The exact signed amount of each Buy row's trade, by ledger index (the rows list the trades in order). */
const RESIDUE_EXACT: Record<number, Decimal> = { 1: D("-100.0049"), 3: D("-50.0012"), 4: D("-49.9987") };

test("C5: a day with both residues of unprinted decimals passes, which both earlier walks refused", () => {
  const st = residueDay();
  // The exact walk (each buy by its exact amount) empties at the STT row: 899.9951 − (0.10 ± 0.005)
  // = [899.8901, 899.9001] misses [899.905, 899.915].
  assert.equal(oldWalk(st, (r) => RESIDUE_EXACT[r]), 2);
  // The printed walk (each buy by its printed amount) empties at C's row: 849.905 − 50.00 = 799.905
  // misses [799.915, 799.925].
  assert.equal(oldWalk(st, (r) => st.ledger[r].buySell), 4);
  // Each row by its printed amount ± ₹0.005 holds the PMS's cash, so the walk passes every row.
  const { analysis, report } = drop(emptyFake(), st);
  assert.deepEqual(failing(report), []);
  assert.equal(c5(report).status, "pass");
  assert.ok(report.importable);
  assert.deepEqual(analysis.interval!.rows.map(iv), [
    ["1000", "1000"], ["899.995", "900.005"], ["899.905", "899.91"], ["849.905", "849.915"], ["799.915", "799.92"],
  ]);
  // The day's key: 1000 − (200.00 ± 0.015) − (0.10 ± 0.005) = [799.88, 799.92] ∩ [799.915, 799.925].
  assert.deepEqual(iv(analysis.intervals[DAY]), ["799.915", "799.92"]);
  // The rounding still snaps Wealthfolio's exact cash (1000 − 100.0049 − 0.10 − 50.0012 − 49.9987 =
  // 799.8952) to the printed close.
  const rounding = analysis.plan.filter((a) => a.role === "rounding");
  assert.deepEqual(rounding.map((a) => [a.localDate, a.cash.toString()]), [[DAY, "0.0248"]]);
});

test("C5: an overlapping drop after the residue day rebuilds its key and adds the next day's", () => {
  const f = emptyFake();
  const first = drop(f, residueDay());
  assert.ok(first.report.importable);
  importInto(f, first.analysis, first.analysis.toSend.map((i) => storedFromPlan(first.analysis.plan[i])));
  const stored = currentKeys(f);
  // The same day again, and both days (no Opening Balance: no committed key before 16/11).
  const again = drop(f, residueDay());
  assert.deepEqual([failing(again.report), again.analysis.toSend], [[], []]);
  const both = csvDrop({
    from: DAY, to: NEXT, trades: [...RESIDUE_TRADES, { date: NEXT, price: "30.0031" }],
    rows: [...RESIDUE_ROWS, { kind: "buy", date: NEXT, amount: "30", balance: "769.92" }],
  });
  const b = drop(f, both);
  assert.deepEqual(failing(b.report), []);
  assert.deepEqual(b.analysis.interval!.storedDiffers, []);
  assert.deepEqual(iv(b.analysis.intervals[DAY]), iv(stored[DAY]));
  // 17/11: [799.915, 799.92] − (30.00 ± 0.005) = [769.91, 769.925] ∩ [769.915, 769.925].
  assert.deepEqual(iv(b.analysis.intervals[NEXT]), ["769.915", "769.925"]);
});

// ---------------------------------------------------------------------------------------------------
// Drift: a day of buys whose exact amounts drift from the printed ones

/**
 * Twelve one-share ETF buys on one day, each at a made-up 4-decimal price whose Buy/Sell Amount
 * prints rounded to the paisa (each within ₹0.005 of it: C4 pairs them). The exact amount minus the
 * printed one, row by row: +0.0041, −0.0033, +0.0035, −0.0024, +0.0028, −0.0031, +0.0033, −0.0039,
 * +0.0029, −0.0018, +0.0027, +0.0018. Their running sum stays within ₹0.005 for eleven rows and
 * reaches ₹0.0066 on the twelfth.
 */
const PRINTED = ["120.00", "85.50", "64.25", "210.10", "47.80", "99.95", "150.40", "33.30", "72.65", "188.00", "56.75", "101.20"];
const EXACT = ["120.0041", "85.4967", "64.2535", "210.0976", "47.8028", "99.9469", "150.4033", "33.2961", "72.6529", "187.9982", "56.7527", "101.2018"];

/**
 * The day's books: ₹2,000 in, then the twelve buys, each Balance the previous one minus the row's
 * printed amount. `fudge` adds `by` to the Balance of the buy at index `at`, and with `carry` to
 * every one after it too (a wrong Balance carried forward to the close).
 */
function driftDay(fudge?: { at: number; by: string; carry?: boolean }): Statement {
  const trades: CsvTrade[] = EXACT.map((price) => ({ date: DAY, price }));
  const rows: CsvRow[] = [{ kind: "dep", date: DAY, amount: "2000", balance: "2000" }];
  let balance = D("2000");
  PRINTED.forEach((amount, i) => {
    balance = balance.sub(D(amount));
    const wrong = fudge && (i === fudge.at || (fudge.carry === true && i > fudge.at));
    const shown = wrong ? balance.add(D(fudge.by)) : balance;
    rows.push({ kind: "buy", date: DAY, amount, balance: shown.toFixed(2) });
  });
  return csvDrop({ from: DAY, to: DAY, trades, rows });
}

test("the made-up drift day: every printed amount within ₹0.005, their exact sum ₹0.0066 off", () => {
  let drift = D("0");
  const running: string[] = [];
  EXACT.forEach((e, i) => {
    const step = D(e).sub(D(PRINTED[i]));
    assert.ok(step.abs().lte(H), `row ${i}`);
    drift = drift.add(step);
    running.push(drift.toString());
  });
  assert.ok(running.slice(0, 11).every((x) => D(x).abs().lte(H)), running.join(" "));
  assert.equal(drift.toString(), "0.0066");
  const st = driftDay();
  assert.equal(st.ledger[st.ledger.length - 1].balance.toString(), "770.1");
  assert.equal(st.ledger.length, 13);
  // The exact walk empties at the twelfth buy (row 12).
  assert.equal(oldWalk(st, (r) => D(EXACT[r - 1]).neg()), 12);
});

test("C5: the drift day passes; its key and rounding", () => {
  const { analysis, report } = drop(emptyFake(), driftDay());
  assert.deepEqual(failing(report), []);
  assert.equal(c5(report).status, "pass");
  assert.equal(analysis.interval!.empty, undefined);
  assert.equal(analysis.interval!.rows.length, 13);
  // 2000 − (1229.90 ± 0.06) = [770.04, 770.16] ∩ [770.095, 770.105].
  assert.deepEqual(iv(analysis.intervals[DAY]), ["770.095", "770.105"]);
  const rounding = analysis.plan.filter((a) => a.role === "rounding");
  assert.deepEqual(rounding.map((a) => [a.localDate, a.cash.toString()]), [[DAY, "0.0066"]]);
});

test("C5: a Balance more than ₹0.015 off the previous Balance plus the printed amount is refused at its row", () => {
  // Two paise off (or a rupee): the interval before the row lies within the previous Balance ±
  // ₹0.005, the row moves it by its printed amount ± ₹0.005, and the new band reaches ₹0.005 more.
  const cases = [
    { at: 6, by: "-0.02" }, { at: 6, by: "0.02" }, { at: 2, by: "-0.02", carry: true }, { at: 11, by: "0.02" }, { at: 11, by: "-1" },
  ];
  for (const fudge of cases) {
    const st = driftDay(fudge);
    const { analysis, report } = drop(emptyFake(), st);
    const what = JSON.stringify(fudge);
    const row = fudge.at + 1; // the deposit is row 0
    assert.deepEqual(analysis.refusals.map((r) => r.code), ["interval-empty"], what);
    assert.deepEqual(analysis.refusals[0].code === "interval-empty" && analysis.refusals[0].row, row, what);
    assert.equal(c5(report).status, "fail");
    assert.deepEqual(c5(report).findings.map((f) => f.code), ["interval-empty"]);
    assert.equal((c5(report).findings[0].at[0] as { record: number }).record, st.ledger[row].source.record, what);
    assert.deepEqual(analysis.intervals, {}, what);
    assert.ok(!report.importable);
  }
});

test("C5: the walk and the stored walk read only the statement and the start", () => {
  // The same rows give the same walks whatever the stored activities: neither reads the pairing.
  const st = driftDay();
  const a = walkInterval(st, NONE);
  const b = relaxedWalk(st, NONE);
  assert.equal(a.empty, undefined);
  assert.deepEqual(iv(b.byDate[DAY]), iv(a.byDate[DAY]));
});

test("C5: a re-drop of the drift day, and the next day after it, rebuild and compare the same keys", () => {
  const f = emptyFake();
  const first = drop(f, driftDay());
  assert.ok(first.report.importable);
  importInto(f, first.analysis, first.analysis.toSend.map((i) => storedFromPlan(first.analysis.plan[i])));
  const stored = currentKeys(f);
  assert.deepEqual(Object.keys(stored), [DAY]);
  const again = drop(f, driftDay());
  assert.deepEqual(failing(again.report), []);
  assert.deepEqual(again.analysis.toSend, []);
  assert.deepEqual(again.analysis.interval!.storedDiffers, []);
  assert.deepEqual(iv(again.analysis.intervals[DAY]), iv(stored[DAY]));
  // The next day opens at the printed close and buys one more share at a price printed rounded.
  const next = csvDrop({
    from: NEXT, to: NEXT, opening: "770.10", trades: [{ date: NEXT, price: "70.0049" }],
    rows: [{ kind: "buy", date: NEXT, amount: "70", balance: "700.10" }],
    lots: [...EXACT.map((price) => ({ date: DAY, price })), { date: NEXT, price: "70.0049" }],
  });
  const n = drop(f, next);
  assert.deepEqual(failing(n.report), []);
  assert.equal(n.analysis.interval!.opening?.consistent, true);
});
