// C5 with trade cash posted rounded (spec §3.4): a PMS whose Bank Book moves each Balance by the
// row's printed Buy/Sell Amount, not by the trade's exact amount. Each printed amount is within
// ₹0.005 of the exact one (C4), but over a day of buys the exact amounts drift away from the printed
// path; the walk must follow the PMS's cash, not refuse the statement. Made-up figures only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountFacts, type CheckReport, type Listings, checkDrop, printedWalk, walkInterval } from "../src/core/index.ts";
import { Decimal, type Statement } from "../src/wealthspectrum/index.ts";
import { type Fake, analyse, currentKeys, emptyFake, importInto, storedFromPlan } from "./support/stored-fake.ts";
import { type CsvRow, type CsvTrade, csvDrop } from "./support/csv-drop.ts";

const D = Decimal.parse;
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
 * The day's books as the PMS prints them: ₹2,000 in, then the twelve buys, each Balance the previous
 * one minus the row's printed amount (the PMS posts the rounded cash). `fudge` adds `by` to the
 * Balance of the buy at index `at`, and with `carry` to every one after it too (a wrong Balance
 * carried forward to the close).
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

const failing = (rep: CheckReport) => rep.checks.filter((c) => c.status === "fail").map((c) => [c.check, c.findings.map((f) => f.code)]);
const c5 = (rep: CheckReport) => rep.checks.find((c) => c.check === "C5")!;

function drop(f: Fake, st: Statement) {
  const { built, analysis } = analyse(f, st, LISTINGS, TZ);
  return { built, analysis, report: checkDrop({ statement: st, built, analysis, account: ACCOUNT }) };
}

test("the made-up day reproduces the drift: every printed amount within ₹0.005, their exact sum ₹0.0066 off", () => {
  let drift = D("0");
  const running: string[] = [];
  EXACT.forEach((e, i) => {
    const step = D(e).sub(D(PRINTED[i]));
    assert.ok(step.abs().lte(D("0.005")), `row ${i}`);
    drift = drift.add(step);
    running.push(drift.toString());
  });
  // Within ₹0.005 for eleven rows, then past it.
  assert.ok(running.slice(0, 11).every((x) => D(x).abs().lte(D("0.005"))), running.join(" "));
  assert.equal(drift.toString(), "0.0066");
  // The printed Balance column is exactly the running sum of printed amounts, as the PMS posts it.
  const st = driftDay();
  assert.equal(st.ledger[st.ledger.length - 1].balance.toString(), "770.1");
  assert.equal(st.ledger.length, 13);
});

test("C5: a day of buys whose exact amounts drift past ₹0.005 from the printed, rounded ones passes", () => {
  const { analysis, report } = drop(emptyFake(), driftDay());
  assert.deepEqual(failing(report), []);
  assert.equal(c5(report).status, "pass");
  assert.ok(report.importable);
  // The walk C5 reports (the printed one) reaches every row; the day's key holds the printed close.
  const walk = analysis.interval!;
  assert.equal(walk.empty, undefined);
  assert.equal(walk.rows.length, 13);
  const key = analysis.intervals[DAY];
  // [2000 − 1229.9066, 2000 − 1229.90] (from the exact to the printed total) ∩ [770.095, 770.105].
  assert.deepEqual([key.lo.toString(), key.hi.toString()], ["770.095", "770.1"]);
  // The rounding still snaps Wealthfolio's exact cash (₹2,000 − Σ exact) to the printed close.
  const rounding = analysis.plan.filter((a) => a.role === "rounding");
  assert.deepEqual(rounding.map((a) => [a.localDate, a.cash.toString()]), [[DAY, "0.0066"]]);
});

test("C5: on the drift day the exact walk empties at the twelfth buy, and the printed walk passes", () => {
  const st = driftDay();
  const { analysis } = drop(emptyFake(), st);
  const none = { activities: [], intervals: {} };
  // The exact walk (each buy by its exact amount) is a single point from the ₹2,000 deposit on, the
  // printed path minus the running drift, until the drift passes ₹0.005: at the twelfth buy (row 12).
  const exact = walkInterval(st, analysis.pairing.due, analysis.pairing.pairs, none);
  assert.deepEqual([exact.rows[1].lo.toString(), exact.rows[1].hi.toString()], ["1879.9959", "1879.9959"]);
  assert.equal(exact.rows.length, 12);
  assert.equal(exact.empty?.row, 12);
  assert.deepEqual([exact.empty!.moved.lo.toString(), exact.empty!.band.lo.toString()], ["770.0934", "770.095"]);
  // The printed walk (each buy by its printed amount) is the printed Balance itself, every row.
  const printed = printedWalk(st, none);
  assert.equal(printed.empty, undefined);
  assert.deepEqual(printed.rows.map((i) => [i.lo.toString(), i.hi.toString()]), st.ledger.map((r) => [r.balance.toString(), r.balance.toString()]));
  // So the analysis reports the printed walk, and the search stopped at the first matching.
  assert.deepEqual(analysis.interval!.rows, printed.rows);
  assert.deepEqual([analysis.pairing.matchingsChecked, analysis.pairing.eligible], [1, true]);
});

test("C5: the same day with a wrong Balance is still refused, at that row or at the close", () => {
  // A Balance two paise off, or a rupee off: neither walk reaches it (the exact walk is within ₹0.0066
  // of the printed path, the printed walk on it). One wrong Balance mid-day, the close right: both
  // walks empty at that row, and the only matching's is cited (the search ran through it). A wrong
  // close: the stored walk (the day's legs from their exact to their printed total) empties there,
  // which proves no matching passes, and its row, the close, is cited.
  const cases = [
    { fudge: { at: 6, by: "-0.02" }, row: 7 },
    { fudge: { at: 6, by: "0.02" }, row: 7 },
    { fudge: { at: 2, by: "-0.02", carry: true }, row: 12 },
    { fudge: { at: 11, by: "0.02" }, row: 12 },
    { fudge: { at: 11, by: "-1" }, row: 12 },
  ];
  for (const { fudge, row } of cases) {
    const st = driftDay(fudge);
    const { analysis, report } = drop(emptyFake(), st);
    const what = JSON.stringify(fudge);
    assert.deepEqual(analysis.refusals.map((r) => r.code), ["interval-empty"], what);
    assert.deepEqual(analysis.refusals[0].code === "interval-empty" && analysis.refusals[0].row, row, what);
    assert.equal(c5(report).status, "fail");
    assert.deepEqual(c5(report).findings.map((f) => f.code), ["interval-empty"]);
    const at = c5(report).findings[0].at[0] as { record: number };
    assert.equal(at.record, st.ledger[row].source.record, what);
    assert.deepEqual(analysis.intervals, {}, what);
    assert.ok(!report.importable);
  }
});

test("C5: a re-drop of the drift day, and the next day after it, rebuild and compare the same keys", () => {
  const f = emptyFake();
  const first = drop(f, driftDay());
  assert.ok(first.report.importable);
  importInto(f, first.analysis, first.analysis.toSend.map((i) => storedFromPlan(first.analysis.plan[i])));
  const stored = currentKeys(f);
  assert.deepEqual(Object.keys(stored), [DAY]);
  // The same files again: every row already imported, the key rebuilt equal (no interval-differs).
  const again = drop(f, driftDay());
  assert.deepEqual(failing(again.report), []);
  assert.deepEqual(again.analysis.toSend, []);
  assert.deepEqual(again.analysis.interval!.storedDiffers, []);
  const k = again.analysis.intervals[DAY];
  assert.deepEqual([k.lo.toString(), k.hi.toString()], [stored[DAY].lo.toString(), stored[DAY].hi.toString()]);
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
