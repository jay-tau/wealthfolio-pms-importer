// Step 6: the check report (spec §6) case by case: each finding, its position, and each tolerance at
// its boundary. The fixtures' statuses are asserted in core-match-fixtures.test.ts; the tampering
// properties in core-checks-properties.test.ts. Made-up figures only.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  type AccountFacts, type BuildResult, type CheckId, type CheckReport, type DropAnalysis, type Listings, type ReplayItem,
  Fraction, MATCHING_BUDGET, ORDER_SENSITIVE_NOTE, Work, assign, assignToIntervals, finding, intervalKey, matchingsForTests, checkDrop, digestOf, recordWithBatch, fifoReplay, findingDescriptions, footerMismatches, problemReport,
} from "../src/core/index.ts";
import { Decimal, type Statement, problem, readDrop } from "../src/wealthspectrum/index.ts";
import { buildProblem } from "../src/core/problems.ts";
import { type Fake, analyse, emptyFake, importInto, setKey, storedFromPlan } from "./support/stored-fake.ts";
import { type CsvLot, type CsvRow, type CsvTrade, csvDrop, csvTexts } from "./support/csv-drop.ts";

const D = Decimal.parse;
const F = (s: string) => Fraction.from(D(s));
const TZ = "Asia/Kolkata";
const read = (p: string) => readFileSync(`tests/fixtures/${p}`, "utf8");
const files = (dir: string, names: string[]) => readDrop(names.map((n) => read(`${dir}/${n}.csv`))).statement!;
const S01 = () => files("s01-inception", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"]);
const S03 = () => files("s03-next-day", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"]);
const S09 = () => files("s09-same-day-lots", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "capital-register"]);
const LISTINGS: Listings = {
  INE000X01014: { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: "asset-exind" },
  INE000Y01012: { symbol: "EXPOW", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: "asset-expow" },
  INF000Z01018: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF", assetId: "asset-exetf" },
};
const IND = "INE000X01014";
const POW = "INE000Y01012";
const ETF = "INF000Z01018";
const ACCOUNT: AccountFacts = {
  isActive: true, isArchived: false, currency: "INR", accountType: "SECURITIES", trackingMode: "TRANSACTIONS",
  accounting: { costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null }, foreignActivities: 0,
};

interface Run { st: Statement; built: BuildResult; analysis: DropAnalysis }
const run = (f: Fake, st: Statement, tz = TZ): Run => ({ st, ...analyse(f, st, LISTINGS, tz) });
const s01 = () => run(emptyFake(), S01());
function afterS01(): Fake {
  const f = emptyFake();
  const a = analyse(f, S01(), LISTINGS, TZ).analysis;
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
  return f;
}
/** The report with any part of the run replaced: the statement checks read, the build or the analysis. */
const check = (r: Run, over: Partial<Run> = {}, account = ACCOUNT) =>
  checkDrop({ statement: over.st ?? r.st, built: over.built ?? r.built, analysis: over.analysis ?? r.analysis, account });
const result = (rep: CheckReport, c: CheckId) => rep.checks.find((x) => x.check === c)!;
const codes = (rep: CheckReport, c: CheckId) => result(rep, c).findings.map((f) => f.code);
const status = (rep: CheckReport) => Object.fromEntries(rep.checks.map((c) => [c.check, c.status]));
const failing = (rep: CheckReport) => rep.checks.filter((c) => c.status === "fail").map((c) => c.check);

// ---------------------------------------------------------------------------------------------------
// Fraction

test("Fraction: exact arithmetic, kept reduced with a positive denominator", () => {
  assert.equal(F("0.5").toString(), "1/2");
  assert.equal(F("-2.50").toString(), "-5/2");
  assert.equal(F("0").toString(), "0");
  assert.equal(F("3").div(F("6")).toString(), "1/2");
  assert.equal(F("1").div(F("-3")).toString(), "-1/3");
  assert.equal(F("1").div(F("3")).add(F("1").div(F("6"))).toString(), "1/2");
  assert.equal(F("1").sub(F("1").div(F("3"))).toString(), "2/3");
  assert.equal(F("2").div(F("3")).mul(F("3").div(F("4"))).toString(), "1/2");
  assert.ok(F("1").div(F("3")).sub(F("1").div(F("3"))).isZero());
  assert.ok(!F("0.001").isZero());
  assert.throws(() => F("1").div(F("0")), RangeError);
  assert.deepEqual([F("1").cmp(F("2")), F("2").cmp(F("1")), F("1.0").cmp(F("1"))], [-1, 1, 0]);
  assert.deepEqual([F("-1").div(F("3")).cmp(F("-1").div(F("4"))), F("1").div(F("3")).cmp(F("1").div(F("4")))], [-1, 1]);
  assert.ok(F("0.5").eq(F("1").div(F("2"))));
  assert.ok(!F("0.5").eq(F("0.25")));
  // Within: |x − d| ≤ tolerance, both sides, the bound included.
  const third = F("1").div(F("3"));
  assert.ok(third.within(D("0.33"), D("0.0034")));
  assert.ok(!third.within(D("0.33"), D("0.0033")));
  assert.ok(third.within(D("0.34"), D("0.0067")));
  assert.ok(!third.within(D("0.34"), D("0.0066")));
  assert.ok(F("1.01").within(D("1"), D("0.01")) && F("0.99").within(D("1"), D("0.01")));
  assert.ok(!F("1.0101").within(D("1"), D("0.01")) && !F("0.9899").within(D("1"), D("0.01")));
});

// ---------------------------------------------------------------------------------------------------
// FIFO

const item = (x: Partial<ReplayItem> & Pick<ReplayItem, "type" | "localDate">): ReplayItem => ({
  origin: "rebuilt", recordId: `id-${x.type}-${x.localDate}-${x.amount ?? ""}`, instant: `${x.localDate}T03:30:01+00:00`, dayOrder: 1, amount: D("0"), cash: D("0"), ...x,
});

test("FIFO: s09's sales relieve the oldest lots first, prorating cost and proceeds by quantity (NOTES.md)", () => {
  const r = run(emptyFake(), S09());
  const fifo = fifoReplay(r.analysis.replay);
  const view = fifo.disposals.map((d) => [d.saleDate, d.purchaseDate, d.quantity.toString(), d.proceeds.toString(), d.cost.toString()]);
  // X1 sells 12: 10 from B1, 2 from B2. X2 sells 6 from B2. X3 sells 4: 2 from B2, 2 from B3.
  assert.deepEqual(view, [
    ["2026-11-17", "2026-11-16", "10", F("1039.376").toString(), F("1000.6").toString()],
    ["2026-11-17", "2026-11-16", "2", F("207.8752").toString(), F("204.1224").toString()],
    ["2026-11-18", "2026-11-16", "6", F("629.622").toString(), F("612.3672").toString()],
    ["2026-11-18", "2026-11-16", "2", F("210.2738").toString(), F("204.1224").toString()],
    ["2026-11-18", "2026-11-17", "2", F("210.2738").toString(), F("207.1242").toString()],
  ]);
  assert.deepEqual(fifo.lots.map((l) => [l.holding, l.buyDate, l.quantity.toString(), l.cost.toString()]), [[IND, "2026-11-17", "3", F("310.6863").toString()]]);
  assert.deepEqual([fifo.oversold, fifo.malformed], [[], []]);
  // Cash: every replayed item's, roundings included: the Bank Book's close.
  assert.equal(fifo.cash.toString(), "4753.56");
});

test("FIFO: a part-relieved lot keeps the rest of its cost; a third of a lot is exact", () => {
  const buy = item({ type: "BUY", localDate: "2026-11-16", isin: IND, quantity: D("3"), amount: D("10"), cash: D("-10"), recordId: "b" });
  const sell = item({ type: "SELL", localDate: "2026-11-17", isin: IND, quantity: D("1"), amount: D("4"), cash: D("4"), recordId: "s" });
  const fifo = fifoReplay([buy, sell]);
  assert.deepEqual(fifo.disposals.map((d) => [d.saleRecordId, d.lotRecordId, d.quantity.toString(), d.proceeds.toString(), d.cost.toString(), d.holding]), [["s", "b", "1", "4", "10/3", IND]]);
  assert.deepEqual(fifo.lots.map((l) => [l.recordId, l.quantity.toString(), l.cost.toString(), l.origin]), [["b", "2", "20/3", "rebuilt"]]);
  assert.equal(fifo.cash.toString(), "-6");
  // A sale spanning two lots splits its proceeds by quantity.
  const b2 = item({ type: "BUY", localDate: "2026-11-16", isin: IND, quantity: D("1"), amount: D("5"), cash: D("-5"), recordId: "b2", dayOrder: 2 });
  const big = item({ type: "SELL", localDate: "2026-11-17", isin: IND, quantity: D("4"), amount: D("20"), cash: D("20"), recordId: "s4" });
  const two = fifoReplay([buy, b2, big]);
  assert.deepEqual(two.disposals.map((d) => [d.lotRecordId, d.quantity.toString(), d.proceeds.toString(), d.cost.toString()]), [["b", "3", "15", "10"], ["b2", "1", "5", "5"]]);
  assert.deepEqual(two.lots, []);
});

test("FIFO: holdings by ISIN; a stored trade no listing names is held under its asset; oversold and malformed trades are listed", () => {
  const a = item({ type: "BUY", localDate: "2026-11-16", isin: IND, quantity: D("2"), amount: D("2"), recordId: "a" });
  const b = item({ type: "BUY", localDate: "2026-11-16", assetId: "asset-x", quantity: D("1"), amount: D("1"), recordId: "b", origin: "stored" });
  const c = item({ type: "BUY", localDate: "2026-11-16", isin: POW, quantity: D("1"), amount: D("1"), recordId: "c" });
  const sold = item({ type: "SELL", localDate: "2026-11-17", isin: POW, quantity: D("2"), amount: D("4"), recordId: "over" });
  const noQty = item({ type: "BUY", localDate: "2026-11-17", isin: IND, amount: D("1"), recordId: "noqty" });
  const zero = item({ type: "SELL", localDate: "2026-11-17", isin: IND, quantity: D("0"), amount: D("1"), recordId: "zero" });
  const fee = item({ type: "FEE", localDate: "2026-11-17", amount: D("1"), cash: D("-1"), recordId: "fee", quantity: D("5") });
  const fifo = fifoReplay([a, b, c, sold, noQty, zero, fee]);
  assert.deepEqual(fifo.lots.map((l) => [l.holding, l.recordId, l.origin]), [[IND, "a", "rebuilt"], ["asset:asset-x", "b", "stored"]]);
  assert.deepEqual(fifo.oversold, [{ recordId: "over", origin: "rebuilt", relieved: [{ recordId: "c", origin: "rebuilt", seq: 2 }] }]);
  assert.deepEqual(fifo.malformed, [{ recordId: "noqty", origin: "rebuilt" }, { recordId: "zero", origin: "rebuilt" }]);
  // The oversold sale relieves what there was: 1 of 2, half its proceeds.
  assert.deepEqual(fifo.disposals.map((d) => [d.lotRecordId, d.quantity.toString(), d.proceeds.toString()]), [["c", "1", "2"]]);
  assert.equal(fifo.cash.toString(), "-1");
});

// ---------------------------------------------------------------------------------------------------
// Footers (C5)

test("footers: each column within ₹0.005 × rows + ₹0.005 of the rows' sum, the bound included; the Balance exactly", () => {
  const st = S01();
  assert.deepEqual(footerMismatches(st), []);
  const n = st.ledger.length;
  assert.equal(n, 12);
  const tolerance = D("0.005").mul(D(String(n))).add(D("0.005"));
  const sums = { buySell: D("0"), income: D("0"), expenses: D("0"), depWith: D("0") };
  for (const r of st.ledger) for (const k of Object.keys(sums) as (keyof typeof sums)[]) sums[k] = sums[k].add(r[k]);
  for (const footer of ["bankTotal", "grandTotal"] as const) {
    for (const column of ["buySell", "income", "expenses", "depWith"] as const) {
      for (const [shift, ok] of [[tolerance, true], [tolerance.add(D("0.0001")), false], [tolerance.neg(), true], [tolerance.neg().sub(D("0.0001")), false]] as const) {
        const changed: Statement = { ...st, footers: { ...st.footers, [footer]: { ...st.footers[footer], [column]: sums[column].add(shift) } } };
        assert.deepEqual(footerMismatches(changed), ok ? [] : [{ footer, column }], `${footer} ${column} ${shift}`);
      }
    }
    const off: Statement = { ...st, footers: { ...st.footers, [footer]: { ...st.footers[footer], balance: st.footers[footer].balance.add(D("0.01")) } } };
    assert.deepEqual(footerMismatches(off), [{ footer, column: "balance" }]);
  }
  // No detail rows: the Balance is the Opening Balance's, or 0.00.
  const zero = { buySell: D("0"), income: D("0"), expenses: D("0"), depWith: D("0"), balance: D("0") };
  const empty: Statement = { ...st, ledger: [], footers: { bankTotal: zero, grandTotal: zero } };
  assert.deepEqual(footerMismatches(empty), []);
  assert.deepEqual(footerMismatches({ ...empty, openingBalance: D("5") }), [{ footer: "bankTotal", column: "balance" }, { footer: "grandTotal", column: "balance" }]);
  assert.deepEqual(footerMismatches({ ...empty, openingBalance: D("5"), footers: { bankTotal: { ...zero, balance: D("5") }, grandTotal: { ...zero, balance: D("5") } } }), []);
  // With no detail rows, the tolerance is ₹0.005.
  assert.deepEqual(footerMismatches({ ...empty, footers: { bankTotal: { ...zero, income: D("0.005") }, grandTotal: zero } }), []);
  assert.deepEqual(footerMismatches({ ...empty, footers: { bankTotal: { ...zero, income: D("0.0051") }, grandTotal: zero } }), [{ footer: "bankTotal", column: "income" }]);
});

test("footers: failing footers are C5's finding", () => {
  const st = S01();
  const bad: Statement = { ...st, footers: { ...st.footers, grandTotal: { ...st.footers.grandTotal, balance: D("1") } } };
  const r = run(emptyFake(), bad);
  assert.deepEqual(r.analysis.refusals.map((x) => x.code), ["footers"]);
  assert.ok(r.analysis.pairing.complete);
  const rep = check(r);
  assert.deepEqual(codes(rep, "C5"), ["footers"]);
  // At the Grand Total row, its Balance column (15), and the last detail row it's compared with (round 16).
  assert.deepEqual(result(rep, "C5").findings[0].at, [{ file: 2, report: "bankBook", ...pick(st.sources.grandTotal), column: 15 }, { file: 2, report: "bankBook", ...pick(st.ledger[st.ledger.length - 1].source) }]);
  assert.deepEqual(failing(rep), ["C5", "C6"]);
});

// ---------------------------------------------------------------------------------------------------
// The report

test("a valid drop passes every check it has; the report is in C1 … C11 order with fixed titles", () => {
  const rep = check(s01());
  assert.deepEqual(rep.checks.map((c) => [c.check, c.title]), [
    ["C1", "Files"], ["C2", "Period and identity"], ["C3", "Account"], ["C4", "Ledger legs"], ["C5", "Ledger cash"], ["C6", "Pending at the period's end"],
    ["C7", "Holdings"], ["C8", "Lots"], ["C9", "Realised gains"], ["C10", "Deposits"], ["C11", "Overlap"],
  ]);
  assert.deepEqual(status(rep), { C1: "pass", C2: "pass", C3: "pass", C4: "pass", C5: "pass", C6: "pass", C7: "pass", C8: "pass", C9: "pass", C10: "pass", C11: "not-applicable" });
  assert.deepEqual([rep.importable, rep.other], [true, []]);
  for (const c of rep.checks) assert.deepEqual(c.findings, [], c.check);
});

test("problemReport: the parser's C1 problems leave C2 unevaluated; C2's alone fail C2; securities and build problems are no check's", () => {
  const c1 = problem("row-shape", { file: 2, report: "bankBook", record: 9, line: 12 });
  const c2 = problem("as-of-differs", { file: 3, report: "openLots" });
  const sec = problem("name-two-isins", { file: 3, report: "openLots", record: 10, line: 13 });
  const one = problemReport([c1]);
  assert.deepEqual(status(one), { C1: "fail", C2: "not-evaluated", C3: "not-evaluated", C4: "not-evaluated", C5: "not-evaluated", C6: "not-evaluated", C7: "not-evaluated", C8: "not-evaluated", C9: "not-evaluated", C10: "not-evaluated", C11: "not-evaluated" });
  assert.deepEqual(result(one, "C1").findings, [{ code: "row-shape", message: c1.message, at: [{ file: 2, report: "bankBook", record: 9, line: 12 }], recordIds: [], dates: [] }]);
  assert.equal(one.importable, false);
  const two = problemReport([c2]);
  assert.deepEqual([result(two, "C1").status, result(two, "C2").status, codes(two, "C2")], ["pass", "fail", ["as-of-differs"]]);
  const both = problemReport([c1, c2]);
  // C1 comes first: C2 isn't evaluated, and its problems wait for the files to read.
  assert.deepEqual([result(both, "C1").status, result(both, "C2").status, result(both, "C2").findings], ["fail", "not-evaluated", []]);
  const other = problemReport([sec], [buildProblem("no-listing", { file: 1, report: "transactionStatement", record: 12, line: 15 })]);
  // Securities and build problems: the files read (C1 passes), but C2's rules on the stored record never ran.
  assert.deepEqual([result(other, "C1").status, result(other, "C2").status], ["pass", "not-evaluated"]);
  assert.equal(result(problemReport([]), "C2").status, "not-evaluated");
  assert.deepEqual(other.other.map((f) => [f.code, f.at]), [["name-two-isins", [{ file: 3, report: "openLots", record: 10, line: 13 }]], ["no-listing", [{ file: 1, report: "transactionStatement", record: 12, line: 15 }]]]);
  assert.equal(other.importable, false);
  // A problem with no position has none.
  assert.deepEqual(problemReport([problem("missing-bank-book")]).checks[0].findings[0].at, []);
});

test("C2: a first import may have no Opening Balance row, no lot bought and no gains purchase before `from`", () => {
  const r = s01();
  assert.ok(r.analysis.firstImport);
  const st = r.st;
  const opening = check(r, { st: { ...st, openingBalance: D("0") } });
  assert.deepEqual([codes(opening, "C2"), result(opening, "C2").findings[0].at], [["first-import-opening"], [{ file: 2, report: "bankBook" }]]);
  const lots = st.openLots.map((l, i) => (i === 1 ? { ...l, buyDate: "2026-11-15" } : l));
  const lot = check(r, { st: { ...st, openLots: lots } });
  assert.deepEqual(codes(lot, "C2"), ["first-import-lot"]);
  assert.deepEqual(result(lot, "C2").findings[0].at, [{ file: 3, report: "openLots", ...pick(st.openLots[1].source) }]);
  // Bought on `from` itself is fine.
  assert.deepEqual(codes(check(r, { st: { ...st, openLots: st.openLots.map((l) => ({ ...l, buyDate: "2026-11-16" })) } }), "C2"), []);
  const gains = st.realised.map((g, i) => (i === 2 ? { ...g, purchaseDate: "2026-11-01" } : g));
  const gain = check(r, { st: { ...st, realised: gains } });
  assert.deepEqual(codes(gain, "C2"), ["first-import-purchase"]);
  assert.deepEqual(result(gain, "C2").findings[0].at, [{ file: 4, report: "capitalGainLoss", ...pick(st.realised[2].source) }]);
  assert.deepEqual(codes(check(r, { st: { ...st, realised: st.realised.map((g) => ({ ...g, purchaseDate: "2026-11-16" })) } }), "C2"), []);
  // A later import: an Opening Balance and earlier lots are expected (s03 after s01).
  const later = run(afterS01(), S03());
  assert.ok(!later.analysis.firstImport && later.st.openingBalance !== undefined);
  assert.ok(later.st.openLots.some((l) => l.buyDate < later.st.period.from));
  assert.deepEqual(codes(check(later), "C2"), []);
});
const pick = (s: { record: number; line: number }) => ({ record: s.record, line: s.line });
/** The Transaction Statement row of the trade of `quantity` on `date`. */
const tsRow = (r: Run, quantity: number, date: string) => r.st.trades.find((t) => t.quantity.eq(D(String(quantity))) && t.tradeDate === date)!.source;

test("C2: the timezone, the client code and a gap are C2's findings, without their values", () => {
  const f = afterS01();
  const tz = check(run(f, S03(), "UTC"));
  assert.deepEqual(codes(tz, "C2"), ["timezone"]);
  assert.ok(!/UTC|Kolkata/.test(tz.checks[1].findings[0].message));
  const gap = check(run(afterS01(), { ...S03(), period: { from: "2026-11-23", to: "2026-11-25" } }));
  const g = result(gap, "C2").findings[0];
  // Fixed text only: the screen formats the day to download from from the analysis.
  assert.deepEqual([g.code, g.dates, g.at, g.message], ["gap", [], [], "The files start after the day after the last imported date, which would leave days out; download the missing days first."]);
  const cc = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"].map((n) => read(`s03-next-day/${n}.csv`).split("ZZ0001").join("ZZ0002"))).statement!;
  const other = check(run(afterS01(), cc));
  assert.deepEqual(codes(other, "C2"), ["client-code"]);
  assert.ok(!JSON.stringify(other).includes("ZZ000"));
});

test("C3: each of the account's facts, and the stored state's refusals", () => {
  const r = s01();
  const cases: [Partial<AccountFacts>, string][] = [
    [{ foreignActivities: 1 }, "foreign-activity"], [{ isActive: false }, "account-inactive"], [{ isArchived: true }, "account-archived"],
    [{ currency: "USD" }, "account-currency"], [{ accountType: "CASH" }, "account-type"], [{ trackingMode: "HOLDINGS" }, "account-tracking"],
    [{ accounting: { ...ACCOUNT.accounting, costBasisMethod: "AVERAGE" } }, "account-accounting"],
    [{ accounting: { ...ACCOUNT.accounting, costBasisProfile: "OTHER" } }, "account-accounting"],
    [{ accounting: { ...ACCOUNT.accounting, poolingScope: "PORTFOLIO" } }, "account-accounting"],
    [{ accounting: { ...ACCOUNT.accounting, lotSelectionStrategy: "HIFO" } }, "account-accounting"],
  ];
  for (const [facts, code] of cases) {
    const rep = check(r, {}, { ...ACCOUNT, ...facts });
    assert.deepEqual([codes(rep, "C3"), failing(rep), rep.importable], [[code], ["C3"], false], code);
  }
  // Absent accounting is Wealthfolio's defaults; an absent lot-selection key is no override.
  assert.deepEqual(codes(check(r, {}, { ...ACCOUNT, accounting: undefined }), "C3"), []);
  const { lotSelectionStrategy: _, ...noKey } = ACCOUNT.accounting!;
  assert.deepEqual(codes(check(r, {}, { ...ACCOUNT, accounting: noKey }), "C3"), []);
  // Several at once, each listed.
  assert.deepEqual(codes(check(r, {}, { ...ACCOUNT, foreignActivities: 3, isArchived: true }), "C3"), ["foreign-activity", "account-archived"]);
  // The stored state's: a DRAFT add-on row after `to`, by record ID.
  const f = afterS01();
  f.activities = [...f.activities, { ...f.activities[0], recordId: "ws1:draft", localDate: "2026-11-20", status: "DRAFT" }];
  const draft = check(run(f, S03()));
  const np = result(draft, "C3").findings.find((x) => x.code === "not-posted")!;
  assert.deepEqual(np.recordIds, ["ws1:draft"]);
});

test("C4: the Settlement Amount within ₹0.01 of amount ± STT, ₹0.005 without STT, the bound included", () => {
  const r = s01();
  const at = (i: number, v: string): BuildResult => ({ ...r.built, trades: r.built.trades.map((t, j) => (j === i ? { ...t, trade: { ...t.trade, settlementAmount: D(v) } } : t)) });
  const ix = (side: string, stt: string, amount: string) => r.built.trades.findIndex((t) => t.trade.side === side && t.trade.stt.eq(D(stt)) && t.amount.eq(D(amount)));
  const t1 = ix("BUY", "0.7", "701.3181"); // 701.3181 + 0.70 = 702.0181
  const s1 = ix("SELL", "0.99", "989.4069"); // 989.4069 − 0.99 = 988.4169
  const t2 = ix("BUY", "0", "966.1008"); // no STT: 966.1008
  assert.ok(t1 >= 0 && s1 >= 0 && t2 >= 0);
  const cases: [number, string, boolean][] = [
    [t1, "702.0281", true], [t1, "702.0282", false], [t1, "702.0081", true], [t1, "702.008", false],
    [s1, "988.4269", true], [s1, "988.427", false], [s1, "988.4069", true], [s1, "988.4068", false],
    [t2, "966.1058", true], [t2, "966.1059", false], [t2, "966.0958", true], [t2, "966.0957", false],
  ];
  for (const [i, v, ok] of cases) {
    const rep = check(r, { built: at(i, v) });
    assert.deepEqual(codes(rep, "C4"), ok ? [] : ["settlement-amount"], `${i} ${v}`);
    if (!ok) assert.deepEqual(result(rep, "C4").findings[0].at, [{ file: 1, report: "transactionStatement", ...pick(r.built.trades[i].trade.source) }]);
  }
});

test("C4: unpaired legs and rows, by position; a carry-in's by record ID; C5 and C6 then aren't evaluated", () => {
  // s11 a: the printed prices don't reproduce T3's Buy row.
  const a = readDrop([read("s01-inception/transaction-statement.csv"), read("s11-ledger-precision/a-prices/bank-book.csv"), read("s01-inception/open-lots.csv"), read("s01-inception/capital-gain-loss.csv"), read("s01-inception/portfolio-appraisal.csv"), read("s01-inception/capital-register.csv")]).statement!;
  const r = run(emptyFake(), a);
  const rep = check(r);
  // T3's Buy row is there by name, side and dates, its amount ₹0.0076 off: spec §3.2's printed-prices case, at both rows.
  assert.deepEqual(codes(rep, "C4"), ["printed-prices"]);
  const [pp] = result(rep, "C4").findings;
  const t3 = r.built.trades.find((t) => t.amount.eq(D("2948.3676")))!;
  const row11 = { file: 2, report: "bankBook", record: 11, line: a.ledger.find((x) => x.source.record === 11)!.source.line };
  assert.deepEqual(pp.at, [{ file: 1, report: "transactionStatement", ...pick(t3.trade.source) }, row11]);
  assert.ok(pp.message.startsWith("This PMS's printed prices don't reproduce its cash; this add-on can't match it exactly."));
  // A leg with no such row, and a row with no leg: each its own finding.
  const t3due = r.analysis.pairing.due.findIndex((d) => d.trade === r.built.trades.indexOf(t3));
  const sttRow = a.ledger.findIndex((x) => x.kind === "Sec. Tran. Tax");
  const apart = { ...r.analysis, pairing: { ...r.analysis.pairing, unpairedLegs: [{ due: t3due, kind: "stt" as const }], unpairedRows: [sttRow] } };
  assert.deepEqual(result(check(r, { analysis: apart }), "C4").findings.map((x) => [x.code, x.at]), [
    ["unpaired-leg", [{ file: 1, report: "transactionStatement", ...pick(t3.trade.source) }]], ["unpaired-row", [{ file: 2, report: "bankBook", ...pick(a.ledger[sttRow].source) }]],
  ]);
  assert.deepEqual([result(rep, "C5").status, result(rep, "C6").status], ["not-evaluated", "not-evaluated"]);
  // A carry-in that doesn't pair: named by its stored record ID.
  const carry = { ...r.analysis, pairing: { ...r.analysis.pairing, due: [{ ...r.analysis.pairing.due[0], origin: "carry-in" as const, recordId: "ws1:carried" }], unpairedLegs: [{ due: 0, kind: "trade" as const }], unpairedRows: [] } };
  const c = check(r, { analysis: carry });
  assert.deepEqual(result(c, "C4").findings.map((x) => [x.code, x.recordIds, x.at]), [["unpaired-carry-in", ["ws1:carried"], []]]);
});

test("C5: an emptied interval at its row; a different or missing stored key by its date and closing row; the opening", () => {
  // s06's C5 tampering: emptied at the 18/11 deposit (record 15, line 18).
  const tampered = readDrop([...["transaction-statement"].map((n) => read(`s01-inception/${n}.csv`)), read("s06-each-check/c05-bank-book.csv"),
    ...["open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((n) => read(`s01-inception/${n}.csv`))]).statement!;
  const e = check(run(emptyFake(), tampered));
  assert.deepEqual(result(e, "C5").findings.map((x) => [x.code, x.at]), [["interval-empty", [{ file: 2, report: "bankBook", record: 15, line: 18 }]]]);
  // A committed key that differs: s01 re-dropped with 19/11's key changed.
  const f = afterS01();
  f.storage[`interval:${f.accountId}:${f.record!.generation}:2026-11-19`] = { lo: D("1"), hi: D("1") };
  const d = check(run(f, S01()));
  const differs = result(d, "C5").findings[0];
  const close19 = S01().ledger.filter((x) => x.setDate === "2026-11-19").at(-1)!.source;
  assert.deepEqual([differs.code, differs.dates, differs.at], ["interval-differs", ["2026-11-19"], [{ file: 2, report: "bankBook", ...pick(close19) }]]);
  // A listed key that's missing: by date.
  const g = afterS01();
  delete g.storage[`interval:${g.accountId}:${g.record!.generation}:2026-11-18`];
  const m = check(run(g, S01()));
  assert.deepEqual(result(m, "C5").findings.map((x) => [x.code, x.dates]), [["interval-differs", ["2026-11-18"]], ["interval-missing", ["2026-11-18"]]]);
  // A key that differs on a date with no ledger row in the drop: the Bank Book itself.
  const r = run(afterS01(), S03());
  const noRow = check(r, { analysis: { ...r.analysis, refusals: [{ code: "interval-differs", check: "C5", dates: ["2026-11-21"] }] } });
  assert.deepEqual(result(noRow, "C5").findings.map((x) => [x.dates, x.at]), [[["2026-11-21"], [{ file: 2, report: "bankBook" }]]]);
  // The opening.
  const o = check(r, { analysis: { ...r.analysis, refusals: [{ code: "opening-balance", check: "C5" }] } });
  assert.deepEqual(result(o, "C5").findings.map((x) => [x.code, x.at]), [["opening-balance", [{ file: 2, report: "bankBook", ...pick(r.st.sources.opening!) }]]]);
  // Without an Opening Balance row, the Bank Book itself.
  const { openingBalance: _, ...noOpening } = r.st;
  const n = check(r, { st: { ...noOpening, sources: { bankTotal: r.st.sources.bankTotal, grandTotal: r.st.sources.grandTotal } }, analysis: { ...r.analysis, refusals: [{ code: "opening-balance", check: "C5" }] } });
  assert.deepEqual(result(n, "C5").findings[0].at, [{ file: 2, report: "bankBook" }]);
});

test("C6: not applicable without pending trades or an Appraisal; the Appraisal required when trades are pending", () => {
  const r03 = run(afterS01(), S03());
  assert.deepEqual([r03.analysis.pendingAtTo, r03.st.appraisal], [[], undefined]);
  assert.equal(result(check(r03), "C6").status, "not-applicable");
  // An Appraisal alone makes it apply.
  const withAppraisal = check(r03, { st: { ...r03.st, appraisal: { cash: r03.st.footers.grandTotal.balance, recPayable: D("0") } } });
  assert.deepEqual([result(withAppraisal, "C6").status, codes(withAppraisal, "C6")], ["pass", []]);
  // Pending trades without an Appraisal.
  const r = s01();
  const { appraisal: _, ...noAppraisal } = r.st;
  const missing = check(r, { st: noAppraisal });
  assert.deepEqual(codes(missing, "C6"), ["appraisal-missing"]);
  // At the pending trades that require it: s01's two 19/11 sales (round 23).
  assert.deepEqual(result(missing, "C6").findings[0].at, r.st.trades.filter((t) => !t.settled).map((t) => ({ file: 1, report: "transactionStatement", ...pick(t.source) })));
  // Not evaluated without rounding (a pairing that isn't complete).
  const noRounding = check(r, { analysis: { ...r.analysis, rounding: { computed: false, reason: "unpaired-ledger" } } });
  assert.equal(result(noRounding, "C6").status, "not-evaluated");
});

test("C6: the Appraisal's Cash exactly; its Cash Rec/Payable within ₹0.005 × n + ₹0.005; the replayed cash within ₹0.01 × n + ₹0.005", () => {
  const r = s01();
  // Pending: S1 and S2, printed 988.42 + 998.80 = 1987.22; n = 2.
  assert.equal(r.analysis.pendingAtTo.length, 2);
  const ap = r.st.appraisal!;
  const at = [{ file: 5, report: "portfolioAppraisal", ...pick(r.st.sources.appraisalCash!) }];
  const withAp = (x: Partial<NonNullable<Statement["appraisal"]>>) => check(r, { st: { ...r.st, appraisal: { ...ap, ...x } } });
  assert.deepEqual(result(withAp({ cash: ap.cash.add(D("0.01")) }), "C6").findings.map((f) => [f.code, f.at]), [["appraisal-cash", [...at, { file: 2, report: "bankBook", ...pick(r.st.sources.grandTotal), column: 15 }]]]);
  for (const [v, ok] of [["1987.235", true], ["1987.2351", false], ["1987.205", true], ["1987.2049", false]] as const) {
    assert.deepEqual(codes(withAp({ recPayable: D(v) }), "C6"), ok ? [] : ["appraisal-rec-payable"], v);
  }
  // Replayed cash: 6012.90 + 989.4069 − 0.99 + 999.7996 − 1.00 = 8000.1165. Against close + 1987.22:
  // within 0.025 either way. The Appraisal's Cash moves with the close, so only the replay differs.
  for (const [close, ok] of [["6012.8715", true], ["6012.8714", false], ["6012.9215", true], ["6012.9216", false]] as const) {
    const st = { ...r.st, footers: { ...r.st.footers, grandTotal: { ...r.st.footers.grandTotal, balance: D(close) } }, appraisal: { ...ap, cash: D(close) } };
    assert.deepEqual(codes(check(r, { st }), "C6"), ok ? [] : ["replay-cash"], close);
  }
  // A pending buy counts negative: S1 read as a buy's −988.42 moves the printed sum by 1,976.84.
  const flipped = { ...r.analysis, pendingAtTo: r.analysis.pendingAtTo.map((p, k) => (k === 0 ? { ...p, settlementAmount: p.settlementAmount.neg() } : p)) };
  assert.deepEqual(codes(check(r, { analysis: flipped }), "C6"), ["appraisal-rec-payable", "replay-cash"]);
});

test("C7: a quantity that differs, a holding Open Lots lacks, an oversold sale and a malformed trade", () => {
  const r = s01();
  const st = r.st;
  // ETF: 48 + 30 in Open Lots; one more on its 18/11 lot.
  const more = check(r, { st: { ...st, openLots: st.openLots.map((l) => (l.isin === ETF && l.buyDate === "2026-11-18" ? { ...l, quantity: D("31") } : l)) } });
  assert.deepEqual(codes(more, "C7"), ["holding-differs"]);
  // The Open Lots rows, then the replay's BUYs still holding the ETF (round 3).
  assert.deepEqual(result(more, "C7").findings[0].at.slice(0, 2), st.openLots.filter((l) => l.isin === ETF).map((l) => ({ file: 3, report: "openLots", ...pick(l.source) })));
  // Open Lots without POWER: the replay holds it.
  const noPow = check(r, { st: { ...st, openLots: st.openLots.filter((l) => l.isin !== POW) } });
  const miss = result(noPow, "C7").findings;
  assert.deepEqual(miss.map((x) => x.code), ["holding-missing"]);
  const powLots = fifoReplay(r.analysis.replay).lots.filter((l) => l.holding === POW).map((l) => l.recordId);
  // Rebuilt lots are named by their Transaction Statement rows, not their record IDs.
  const rowOf = (id: string) => r.built.trades.find((t) => r.built.activities[t.activity].row.sourceRecordId === id)!.trade.source;
  assert.deepEqual([miss[0].at, miss[0].recordIds], [powLots.map((id) => ({ file: 1, report: "transactionStatement", ...pick(rowOf(id)) })), []]);
  // A listed holding the replay doesn't have: its quantity differs from none.
  const extra = check(r, { st: { ...st, openLots: [...st.openLots, { ...st.openLots[0], isin: "INE000Q01010" }] } });
  assert.ok(codes(extra, "C7").includes("holding-differs"));
  // Oversold and malformed trades.
  const over = { ...r.analysis, replay: [...r.analysis.replay, item({ type: "SELL", localDate: "2026-11-19", isin: ETF, quantity: D("100"), amount: D("1"), recordId: "ws1:over", dayOrder: 99 })] };
  assert.ok(result(check(r, { analysis: over }), "C7").findings.some((x) => x.code === "oversold" && x.recordIds[0] === "ws1:over"));
  const bad = { ...r.analysis, replay: [...r.analysis.replay, item({ type: "BUY", localDate: "2026-11-19", isin: ETF, amount: D("1"), recordId: "ws1:noqty", dayOrder: 99 })] };
  assert.deepEqual(result(check(r, { analysis: bad }), "C7").findings.map((x) => [x.code, x.recordIds]), [["malformed", ["ws1:noqty"]]]);
});

test("C8: lots one-to-one by buy date and quantity; unit cost within half a unit of the 4th place; total within ₹0.01", () => {
  const r = s01();
  const st = r.st;
  // INDUSTRIES 17/11: 3 left of T4 @ 101.3941, cost 304.1823.
  const i = st.openLots.findIndex((l) => l.isin === IND);
  const set = (x: Partial<Statement["openLots"][number]>) => check(r, { st: { ...st, openLots: st.openLots.map((l, j) => (j === i ? { ...l, ...x } : l)) } });
  for (const [x, ok] of [
    [{ unitCost: D("101.39415") }, true], [{ unitCost: D("101.394151") }, false], [{ unitCost: D("101.39405") }, true], [{ unitCost: D("101.394049") }, false],
    [{ totalCost: D("304.1923") }, true], [{ totalCost: D("304.1924") }, false], [{ totalCost: D("304.1723") }, true], [{ totalCost: D("304.1722") }, false],
  ] as const) {
    const rep = set(x);
    assert.deepEqual(codes(rep, "C8"), ok ? [] : ["lot-cost"], JSON.stringify(x));
    // The row, and the replayed lot it was matched with: T4's BUY (round 2, Codex 6).
    if (!ok) assert.deepEqual(result(rep, "C8").findings[0].at, [{ file: 3, report: "openLots", ...pick(st.openLots[i].source) }, { file: 1, report: "transactionStatement", ...pick(tsRow(r, 5, "2026-11-17")) }]);
  }
  // Another buy date: the row matches nothing, and the replayed lot is left over.
  const date = set({ buyDate: "2026-11-16" });
  const t4 = fifoReplay(r.analysis.replay).lots.find((l) => l.holding === IND)!;
  const t4row = r.built.trades.find((t) => r.built.activities[t.activity].row.sourceRecordId === t4.recordId)!.trade.source;
  assert.deepEqual(result(date, "C8").findings.map((x) => [x.code, x.at, x.recordIds]), [
    ["lot-unmatched", [{ file: 3, report: "openLots", ...pick(st.openLots[i].source) }], []], ["replay-lot-unmatched", [{ file: 1, report: "transactionStatement", ...pick(t4row) }], []],
  ]);
  // C7 doesn't fail for that: the quantity per ISIN is the same.
  assert.deepEqual(codes(date, "C7"), []);
});

test("C8: one lot's Unit Cost printed without its last digit passes when that digit is 0 and fails when it's 1", () => {
  // One share bought at `price`; Open Lots prints its Unit Cost one digit short.
  const short = (price: string, paid: string, balance: string) => {
    const texts = csvTexts({
      from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", price }],
      rows: [{ kind: "dep", date: "2026-11-16", amount: "200", balance: "200" }, { kind: "buy", date: "2026-11-16", amount: paid, balance }],
    });
    // The row's first four-decimal price is its Unit Cost, the next its Price.
    const openLots = texts[2].replace(`,1.000,${price},`, `,1.000,${price.slice(0, -1)},`);
    assert.notEqual(openLots, texts[2]);
    const d = readDrop([texts[0], texts[1], openLots]);
    assert.deepEqual(d.problems, []);
    return check(run(emptyFake(), d.statement!));
  };
  const zero = short("100.0630", "100.06", "99.94");
  assert.deepEqual(failing(zero), []);
  assert.equal(zero.importable, true);
  // The smallest digit there is to lose: ₹0.0001, twice C8's tolerance.
  const digit = short("100.0631", "100.06", "99.94");
  assert.deepEqual([failing(digit), codes(digit, "C8")], [["C8"], ["lot-cost"]]);
});

test("C8: two replayed lots with one buy date and quantity are told apart by cost, in either order", () => {
  const r = s01();
  const a = item({ type: "BUY", localDate: "2026-11-19", isin: "INE000Q01010", quantity: D("2"), amount: D("10"), recordId: "q1", dayOrder: 98 });
  const b = item({ type: "BUY", localDate: "2026-11-19", isin: "INE000Q01010", quantity: D("2"), amount: D("12"), recordId: "q2", dayOrder: 99 });
  const row = (cost: string) => ({ ...r.st.openLots[0], isin: "INE000Q01010", buyDate: "2026-11-19", quantity: D("2"), unitCost: D(cost).mul(D("0.5")), totalCost: D(cost) });
  for (const order of [["12", "10"], ["10", "12"]]) {
    const st = { ...r.st, openLots: [...r.st.openLots, ...order.map(row)] };
    const rep = check(r, { st, analysis: { ...r.analysis, replay: [...r.analysis.replay, a, b] } });
    assert.deepEqual(codes(rep, "C8"), [], order.join());
  }
});

test("C9: each gains group matched to a sale by ISIN, sale date and quantity; rows to the replay's disposals within ₹0.01", () => {
  const r = s01();
  const st = r.st;
  // SR0001 (S1, INDUSTRIES 19/11, 9): rows 7 from 16/11 and 2 from 17/11.
  const sr1 = st.realised.filter((g) => g.saleRef === "SR0001");
  assert.equal(sr1.length, 2);
  const set = (k: number, x: Partial<Statement["realised"][number]>) => ({ ...st, realised: st.realised.map((g, j) => (j === k ? { ...g, ...x } : g)) });
  const at = (k: number) => [{ file: 4, report: "capitalGainLoss", ...pick(st.realised[k].source) }];
  // Row 0: replay sale 7 × 109.9341 = 769.5387, cost 701.3181, gain 68.2206.
  for (const [x, ok] of [
    [{ saleAmount: D("769.5487") }, true], [{ saleAmount: D("769.5488") }, false], [{ saleAmount: D("769.5287") }, true], [{ saleAmount: D("769.5286") }, false],
    [{ purchaseAmount: D("701.3281") }, true], [{ purchaseAmount: D("701.3282") }, false],
    [{ gain: D("68.2306") }, true], [{ gain: D("68.2307") }, false], [{ gain: D("68.2106") }, true], [{ gain: D("68.2105") }, false],
  ] as const) {
    const rep = check(r, { st: set(0, x) });
    assert.deepEqual(codes(rep, "C9"), ok ? [] : ["gains-row-amounts"], JSON.stringify(x));
    // The row, its sale (S1) and the relieved buy (T1) (round 2, Codex 6).
    if (!ok) assert.deepEqual(result(rep, "C9").findings[0].at, [...at(0), { file: 1, report: "transactionStatement", ...pick(tsRow(r, 9, "2026-11-19")) }, { file: 1, report: "transactionStatement", ...pick(tsRow(r, 7, "2026-11-16")) }]);
  }
  // Purchase Quantity ≠ Sale Quantity on a row.
  assert.deepEqual(codes(check(r, { st: set(0, { purchaseQuantity: D("6") }) }), "C9"), ["gains-row-quantity"]);
  // A purchase date no disposal has: the row is unmatched, and its disposal is left over.
  const moved = check(r, { st: set(0, { purchaseDate: "2026-11-18" }) });
  assert.deepEqual(result(moved, "C9").findings.map((x) => [x.code, x.at.length, x.recordIds.length]), [["gains-row-unmatched", 2, 0], ["gains-disposal-unmatched", 2, 0]]);
  // Every row of SR0001 on another sale date: no sale that day.
  const moved19 = st.realised.map((g) => (g.saleRef === "SR0001" ? { ...g, saleDate: "2026-11-18" } : g));
  assert.deepEqual(result(check(r, { st: { ...st, realised: moved19 } }), "C9").findings.map((f) => f.code), ["gains-group-unmatched", "sale-without-gains"]);
  // The group's quantity, ISIN or sale date not a sale's: the group is unmatched and the sale has no rows.
  for (const x of [{ saleQuantity: D("8"), purchaseQuantity: D("8") }, { isin: ETF }, { saleDate: "2026-11-18" }]) {
    const rep = check(r, { st: set(1, x) });
    assert.deepEqual(result(rep, "C9").findings.map((f) => [f.code, f.at.length, f.recordIds.length]), [["gains-group-unmatched", 2, 0], ["sale-without-gains", 1, 0]], JSON.stringify(x));
  }
});

test("C9: per sale, the summed amounts within ₹0.005 × rows + ₹0.005 of the replay's unrounded totals", () => {
  const r = s01();
  const st = r.st;
  const [a, b] = st.realised.map((g, k) => [g, k] as const).filter(([g]) => g.saleRef === "SR0001").map(([, k]) => k);
  // Exact: 769.5387 and 219.8682 (sum 989.4069). Each row moved by 0.0075 is within ₹0.01; the sum
  // moves 0.015, the bound for two rows; 0.008 each moves it 0.016.
  for (const [shift, ok] of [["0.0075", true], ["0.008", false], ["-0.0075", true], ["-0.008", false]] as const) {
    const realised = st.realised.map((g, k) => (k === a ? { ...g, saleAmount: D("769.5387").add(D(shift)) } : k === b ? { ...g, saleAmount: D("219.8682").add(D(shift)) } : g));
    const rep = check(r, { st: { ...st, realised } });
    assert.deepEqual(codes(rep, "C9"), ok ? [] : ["gains-sale-totals"], shift);
    // Both rows, the sale (S1) and the BUYs it relieved (16/11's and 17/11's INDUSTRIES buys: round 16).
    if (!ok) {
      assert.deepEqual(result(rep, "C9").findings[0].at.slice(2), [
        { file: 1, report: "transactionStatement", ...pick(tsRow(r, 9, "2026-11-19")) },
        { file: 1, report: "transactionStatement", ...pick(tsRow(r, 7, "2026-11-16")) }, { file: 1, report: "transactionStatement", ...pick(tsRow(r, 5, "2026-11-17")) },
      ]);
    }
  }
  // Purchase and gain sums alike.
  const exactCost = [D("701.3181"), D("202.7882")];
  // Purchase amounts alone moved (each row's gain still within ₹0.01 of the replay's).
  const costs = (shift: string) => st.realised.map((g, k) => (k === a ? { ...g, purchaseAmount: exactCost[0].add(D(shift)), gain: D("769.5387").sub(exactCost[0]) } : k === b ? { ...g, purchaseAmount: exactCost[1].add(D(shift)), gain: D("219.8682").sub(exactCost[1]) } : g));
  assert.deepEqual(codes(check(r, { st: { ...st, realised: costs("0.0075") } }), "C9"), []);
  assert.deepEqual(codes(check(r, { st: { ...st, realised: costs("0.008") } }), "C9"), ["gains-sale-totals"]);
  const gains = (shift: string) => st.realised.map((g, k) => (k === a || k === b ? { ...g, gain: (k === a ? D("68.2206") : D("17.08")).add(D(shift)) } : g));
  assert.deepEqual(codes(check(r, { st: { ...st, realised: gains("0.0075") } }), "C9"), []);
  assert.deepEqual(codes(check(r, { st: { ...st, realised: gains("0.0095") } }), "C9"), ["gains-sale-totals"]);
});

test("C9: not applicable without a sale or gains rows; gains rows without a sale fail; two sales alike take one group each", () => {
  const r = s01();
  // Sales without gains rows fail.
  assert.equal(result(check(r, { st: { ...r.st, realised: [] } }), "C9").status, "fail");
  // s13 a: no sale, no gains file.
  const s13 = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-register"].map((n) => read(`s13-start-before-ledger/a-inception/${n}.csv`))).statement!;
  assert.equal(result(check(run(emptyFake(), s13)), "C9").status, "not-applicable");
  // Gains rows but no sale in the period.
  const s13g = check(run(emptyFake(), s13), { st: { ...s13, realised: r.st.realised } });
  assert.deepEqual([...new Set(codes(s13g, "C9"))], ["gains-group-unmatched"]);
  // Two sales alike (same ISIN, date and quantity, 1 share each at ₹15 and ₹16 from lots of ₹10):
  // each group takes the sale its amounts match, in either report order (round 1, both reviewers).
  const q = "INE000Q01010";
  const replay = [
    ...r.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-18", isin: q, quantity: D("2"), amount: D("20"), recordId: "qb", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: q, quantity: D("1"), amount: D("15"), recordId: "q15", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: q, quantity: D("1"), amount: D("16"), recordId: "q16", dayOrder: 91 }),
  ];
  const g = (ref: string, sale: string) => ({ ...r.st.realised[0], saleRef: ref, isin: q, saleDate: "2026-11-19", saleQuantity: D("1"), purchaseQuantity: D("1"), purchaseDate: "2026-11-18", saleAmount: D(sale), purchaseAmount: D("10"), gain: D(sale).sub(D("10")) });
  for (const order of [["15", "16"], ["16", "15"]]) {
    const st = { ...r.st, realised: [...r.st.realised, g("SRQ1", order[0]), g("SRQ2", order[1])] };
    assert.deepEqual(codes(check(r, { st, analysis: { ...r.analysis, replay } }), "C9"), [], order.join());
  }
});

test("C10: the Capital Register's credits and the deposits are equal as multisets of (set date, amount); a Debit row fails", () => {
  const r = s01();
  const flows = r.st.capitalFlows!;
  assert.equal(flows.length, 2);
  const set = (k: number, x: Partial<(typeof flows)[number]>) => check(r, { st: { ...r.st, capitalFlows: flows.map((c, j) => (j === k ? { ...c, ...x } : c)) } });
  const dep18 = r.st.ledger.find((x) => x.kind === "Cash Deposits" && x.setDate === "2026-11-18")!;
  const amount = set(1, { credit: D("2050") });
  assert.deepEqual(result(amount, "C10").findings.map((x) => [x.code, x.at]), [
    ["capital-unmatched", [{ file: 6, report: "capitalRegister", ...pick(flows[1].source) }]], ["deposit-unmatched", [{ file: 2, report: "bankBook", ...pick(dep18.source) }]],
  ]);
  assert.deepEqual(codes(set(1, { setDate: "2026-11-17" }), "C10"), ["capital-unmatched", "deposit-unmatched"]);
  // A debit: refused, even with the credit matching.
  assert.deepEqual(codes(set(0, { debit: D("1") }), "C10"), ["capital-debit"]);
  // A row of zeros is neither a credit nor a debit.
  const zero = check(r, { st: { ...r.st, capitalFlows: [...flows, { ...flows[0], credit: D("0"), debit: D("0") }] } });
  assert.deepEqual(codes(zero, "C10"), []);
  // Two equal credits need two equal deposits.
  const twice = check(r, { st: { ...r.st, capitalFlows: [...flows, flows[1]] } });
  assert.deepEqual(codes(twice, "C10"), ["capital-unmatched"]);
  const { capitalFlows: _, ...none } = r.st;
  assert.equal(result(check(r, { st: none }), "C10").status, "not-applicable");
});

test("C11: the overlap's findings, recovery times and history order; not applicable with no committed day", () => {
  const r = run(afterS01(), S01());
  assert.equal(result(check(r), "C11").status, "pass");
  const o = r.analysis.overlap;
  const p = r.analysis.plan;
  const tradeIdx = p.findIndex((x) => x.role === "trade");
  const depIdx = p.findIndex((x) => x.role === "deposit");
  const sttIdx = p.findIndex((x) => x.role === "stt");
  const overlap = {
    ...o, ok: false, storedUnmatched: ["ws1:s"], rebuiltUnmatched: [tradeIdx, depIdx, sttIdx],
    differing: [{ recordId: p[tradeIdx].row.sourceRecordId, plan: tradeIdx, fields: ["amount" as const] }], afterToUnexplained: ["ws1:after"], duplicates: ["ws1:dup"],
  };
  // Recovery rows and history order name an unsent row by its row in the files (here the trade,
  // as if not yet stored) and a saved one by its record ID (round 2, Codex 7).
  const tradeId = p[tradeIdx].row.sourceRecordId;
  const depId = p[depIdx].row.sourceRecordId;
  const refusals = [
    { code: "overlap" as const, check: "C11" as const }, { code: "recovery-times" as const, check: "C11" as const, dates: ["2026-11-17"], rows: [tradeIdx, depIdx] },
    { code: "history-order" as const, check: "C11" as const, recordIds: [tradeId, "ws1:late"], committed: "ws1:hist" },
  ];
  const alreadyImported = r.analysis.alreadyImported.filter((i) => i !== tradeIdx);
  const rep = check(r, { analysis: { ...r.analysis, overlap, refusals, alreadyImported } });
  const tradeAt = { file: 1, report: "transactionStatement", ...pick(p[tradeIdx].source) };
  const depAt = { file: 2, report: "bankBook", ...pick(p[depIdx].source) };
  const sttAt = { file: 1, report: "transactionStatement", ...pick(p[sttIdx].source) };
  assert.deepEqual(result(rep, "C11").findings.map((x) => [x.code, x.at, x.recordIds, x.dates]), [
    ["overlap-stored-unmatched", [], ["ws1:s"], []], ["overlap-rebuilt-unmatched", [tradeAt, depAt, sttAt], [], []],
    ["overlap-differs", [tradeAt], [p[tradeIdx].row.sourceRecordId], []], ["overlap-after-to", [], ["ws1:after"], []], ["overlap-duplicate", [], ["ws1:dup"], []],
    ["recovery-times", [tradeAt], [depId], []], ["history-order", [tradeAt], ["ws1:late", "ws1:hist"], []],
  ]);
  // An overlap with nothing wrong of a kind lists nothing for it.
  const one = check(r, { analysis: { ...r.analysis, overlap: { ...o, ok: false, duplicates: ["ws1:dup"] }, refusals: [refusals[0]] } });
  assert.deepEqual(codes(one, "C11"), ["overlap-duplicate"]);
  assert.equal(result(check(s01()), "C11").status, "not-applicable");
  // History order fails even when the overlap doesn't apply.
  const s = s01();
  const late = check(s, { analysis: { ...s.analysis, refusals: [{ code: "history-order", check: "C11", recordIds: ["ws1:late"], committed: "ws1:hist" }] } });
  assert.deepEqual([result(late, "C11").status, codes(late, "C11")], ["fail", ["history-order"]]);
});

test("the identity stop: C4, C5 and C6 aren't evaluated, C11 only where it would apply; C7–C10 still run", () => {
  const tz = check(run(afterS01(), S03(), "UTC"));
  assert.deepEqual(status(tz), { C1: "pass", C2: "fail", C3: "pass", C4: "not-evaluated", C5: "not-evaluated", C6: "not-evaluated", C7: "pass", C8: "pass", C9: "pass", C10: "not-applicable", C11: "not-applicable" });
  // With pending trades (s01 re-dropped onto a moved timezone), C6 isn't evaluated; s01 overlaps, so C11 isn't either.
  const again = check(run(afterS01(), S01(), "UTC"));
  assert.deepEqual([result(again, "C6").status, result(again, "C11").status, result(again, "C7").status], ["not-evaluated", "not-evaluated", "pass"]);
  // Pending trades without an Appraisal: still not evaluated (the pending trades are known before pairing).
  const noAp = run(afterS01(), S01(), "UTC");
  assert.equal(noAp.analysis.pendingAtTo.length, 2);
  const { appraisal: _, ...withoutAppraisal } = noAp.st;
  assert.equal(result(check(noAp, { st: withoutAppraisal }), "C6").status, "not-evaluated");
  // A stored row after `to` makes C11 apply too.
  const f = afterS01();
  f.activities = [...f.activities, { ...f.activities[0], recordId: "ws1:later", localDate: "2026-11-21" }];
  const after = check(run(f, S03(), "UTC"));
  assert.equal(result(after, "C11").status, "not-evaluated");
  // C7–C9 run on the built activities: a tampered lot still fails C8.
  const r = run(afterS01(), S03(), "UTC");
  const bad = check(r, { st: { ...r.st, openLots: r.st.openLots.map((l, i) => (i === 0 ? { ...l, totalCost: l.totalCost.add(D("1")) } : l)) } });
  assert.deepEqual(codes(bad, "C8"), ["lot-cost"]);
});

test("the early stop: the period, the generation or Forget; the rest isn't evaluated", () => {
  const r = s01();
  const early = (refusal: DropAnalysis["refusals"][number]) => check(r, { analysis: { ...r.analysis, scope: "early", refusals: [refusal] } });
  const period = early({ code: "period-out-of-range", check: "C2", problem: buildProblem("date-out-of-range", { file: 1, report: "transactionStatement" }) });
  assert.deepEqual(status(period), { C1: "pass", C2: "fail", C3: "not-evaluated", C4: "not-evaluated", C5: "not-evaluated", C6: "not-evaluated", C7: "not-evaluated", C8: "not-evaluated", C9: "not-evaluated", C10: "not-evaluated", C11: "not-evaluated" });
  assert.deepEqual(result(period, "C2").findings[0].at, [{ file: 1, report: "transactionStatement" }]);
  const gen = early({ code: "generation", check: "C3" });
  assert.deepEqual([result(gen, "C2").status, result(gen, "C3").status, codes(gen, "C3")], ["not-evaluated", "fail", ["generation"]]);
  const forget = early({ code: "forgetting", check: "forget" });
  assert.deepEqual([result(forget, "C2").status, result(forget, "C3").status, forget.other.map((x) => x.code), forget.importable], ["not-evaluated", "not-evaluated", ["forgetting"], false]);
});

test("refusals that belong to no check: a rounding time and the record's size", () => {
  const r = s01();
  const time = { code: "time" as const, check: "build" as const, problem: buildProblem("skipped-local-time", { file: 2, report: "bankBook", record: 17, line: 20 }) };
  const size = { code: "record-size" as const, check: "storage" as const, bytes: 300_000, limit: 250_000 };
  const rep = check(r, { analysis: { ...r.analysis, refusals: [time, size] } });
  assert.deepEqual(rep.other.map((x) => [x.code, x.at]), [["skipped-local-time", [{ file: 2, report: "bankBook", record: 17, line: 20 }]], ["record-size", []]]);
  assert.ok(!rep.other[1].message.includes("300"));
  assert.equal(rep.importable, false);
  assert.ok(rep.checks.every((c) => c.status !== "fail"));
});

test("messages are fixed descriptions and positions only: no value from the files", () => {
  const descriptions = new Set(findingDescriptions());
  const r = s01();
  const st = r.st;
  // Many findings at once.
  const reps = [
    check(r, { st: { ...st, openingBalance: D("0"), openLots: st.openLots.map((l) => ({ ...l, totalCost: l.totalCost.add(D("7.77")) })), realised: st.realised.map((g) => ({ ...g, gain: g.gain.add(D("3.33")) })), capitalFlows: st.capitalFlows!.map((c) => ({ ...c, debit: D("4.44") })) } }, { ...ACCOUNT, foreignActivities: 2, currency: "USD" }),
  ];
  let n = 0;
  for (const rep of reps) {
    for (const f of rep.checks.flatMap((c) => c.findings)) {
      n++;
      const stripped = f.message.replace(/File \d+ \([^)]*\)(, record \d+ \(line \d+\))?/g, "").replace(/ (Also at|At) [; ]*\.$/, "").trim().replace(/\.$/, "");
      assert.ok(descriptions.has(stripped), `${f.code}: ${f.message}`);
      assert.ok(!/7\.77|3\.33|4\.44|ZZ0001|EXAMPLE|USD/.test(f.message), f.message);
    }
  }
  assert.ok(n >= 8, `${n} findings`);
  // A finding's text with a subject lists every position after it.
  const many = check(r, { st: { ...st, openLots: st.openLots.map((l) => (l.isin === ETF ? { ...l, quantity: l.quantity.add(D("1")) } : l)) } });
  const differs = result(many, "C7").findings[0];
  assert.equal(differs.at.length, 4);
  assert.match(differs.message, /^File 3 \(Open Lots\), record \d+ \(line \d+\) has a security whose quantity differs from the replay's\. Also at File 3 \(Open Lots\), record \d+ \(line \d+\); File 1 \(Transaction Statement\), record \d+ \(line \d+\); File 1 \(Transaction Statement\), record \d+ \(line \d+\)\.$/);
  const fa = check(r, {}, { ...ACCOUNT, foreignActivities: 1 });
  assert.equal(result(fa, "C3").findings[0].message, "The account has activities this add-on didn't import; use an account that only this add-on writes to.");
});

test("C9: rows go to disposals by purchase date and quantity, and between two alike, by amounts", () => {
  // s09's X1 sells 12 from 16/11: 10 from B1, 2 from B2. Rows of 9 and 3 match neither disposal.
  const r = run(emptyFake(), S09());
  const k = r.st.realised.map((g, i) => [g, i] as const).filter(([g]) => g.saleRef === "SR0101").map(([, i]) => i);
  assert.equal(k.length, 2);
  const realised = r.st.realised.map((g, i) => (i === k[0] ? { ...g, saleQuantity: D("9"), purchaseQuantity: D("9") } : i === k[1] ? { ...g, saleQuantity: D("3"), purchaseQuantity: D("3") } : g));
  const rep = check(r, { st: { ...r.st, realised } });
  assert.deepEqual(result(rep, "C9").findings.map((f) => f.code), ["gains-row-unmatched", "gains-row-unmatched", "gains-disposal-unmatched"]);
  // Two lots of one ISIN bought the same day, 2 each at ₹10 and ₹12, sold together for ₹30; the rows
  // list the ₹12 lot first.
  const s = s01();
  const q = "INE000Q01010";
  const replay = [
    ...s.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-19", isin: q, quantity: D("2"), amount: D("10"), recordId: "q1", dayOrder: 90 }),
    item({ type: "BUY", localDate: "2026-11-19", isin: q, quantity: D("2"), amount: D("12"), recordId: "q2", dayOrder: 91 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: q, quantity: D("4"), amount: D("30"), recordId: "qs", dayOrder: 92 }),
  ];
  const base = s.st.realised[0];
  const row = (cost: string, gain: string) => ({ ...base, saleRef: "SRQ", isin: q, saleDate: "2026-11-19", saleQuantity: D("2"), purchaseQuantity: D("2"), purchaseDate: "2026-11-19", saleAmount: D("15"), purchaseAmount: D(cost), gain: D(gain) });
  const st = { ...s.st, realised: [...s.st.realised, row("12", "3"), row("10", "5")] };
  assert.deepEqual(codes(check(s, { st, analysis: { ...s.analysis, replay } }), "C9"), []);
});

test("C8: a lot is matched within its own security; a cost mismatch is reported once, at its row", () => {
  // A second security with a lot like INDUSTRIES' 17/11 one (3 shares), listed first, at a cost neither has.
  const r = s01();
  const q = "INE000Q01010";
  const ind = r.st.openLots.find((l) => l.isin === IND)!;
  // Its own position (round 10), so the finding can only be at it.
  const qLot = { ...ind, isin: q, unitCost: D("50"), totalCost: D("150"), source: { file: 3, record: 99, line: 99 } };
  const replay = [...r.analysis.replay, item({ type: "BUY", localDate: "2026-11-17", isin: q, quantity: D("3"), amount: D("120"), recordId: "q", dayOrder: 90 })]
    .sort((x, y) => (x.localDate < y.localDate ? -1 : x.localDate > y.localDate ? 1 : x.dayOrder - y.dayOrder));
  const rep = check(r, { st: { ...r.st, openLots: [qLot, ...r.st.openLots] }, analysis: { ...r.analysis, replay } });
  // At the Q row, with the replayed lot it was paired with (a rebuilt BUY with no row in these files: by record ID).
  assert.deepEqual(result(rep, "C8").findings.map((f) => [f.code, f.at, f.recordIds]), [["lot-cost", [{ file: 3, report: "openLots", record: 99, line: 99 }], ["q"]]]);
  // One position: no "Also at".
  assert.equal(result(rep, "C8").findings[0].message, "File 3 (Open Lots), record 99 (line 99) has a lot whose unit cost or total cost differs from the replay's.");
});

test("C7: a stored trade whose asset no listing names is held under its asset ID, so it can't match Open Lots", () => {
  const { [IND]: _, ...noIndustries } = LISTINGS;
  const st = S03();
  const a = analyse(afterS01(), st, noIndustries, TZ);
  const fifo = fifoReplay(a.analysis.replay);
  assert.deepEqual([...new Set(fifo.lots.map((l) => l.holding))].sort(), [ETF, POW, "asset:asset-exind"].sort());
  const rep = checkDrop({ statement: st, built: a.built, analysis: a.analysis, account: ACCOUNT });
  assert.deepEqual(codes(rep, "C7"), ["holding-differs", "holding-missing"]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 1

/** Commits `st` onto `f` through the write protocol. */
function commitDrop(f: Fake, st: Statement) {
  const a = analyse(f, st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
}
const Q = "INE000Q01010";
const Q2 = "INE000R01018";
const gainsRow = (base: Statement["realised"][number], x: Partial<Statement["realised"][number]>) => ({ ...base, saleQuantity: D("1"), purchaseQuantity: D("1"), ...x });
const sorted = (items: ReplayItem[]) => [...items].sort((x, y) => (x.localDate < y.localDate ? -1 : x.localDate > y.localDate ? 1 : x.dayOrder - y.dayOrder));

test("round 1, item 2: C9 assigns rows to a sale's disposals one-to-one over every tolerance (lots at ₹10.0040 and ₹10.0140, printed 10.01 then 10.00)", () => {
  const r = s01();
  const replay = sorted([...r.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("10.004"), recordId: "qa", dayOrder: 90 }),
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("10.014"), recordId: "qb", dayOrder: 91 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("30"), recordId: "qs", dayOrder: 90 }),
  ]);
  const base = { ...r.st.realised[0], saleRef: "SRQ", isin: Q, saleDate: "2026-11-19", purchaseDate: "2026-11-18", saleAmount: D("15") };
  const rows = [gainsRow(base, { purchaseAmount: D("10.01"), gain: D("4.99") }), gainsRow(base, { purchaseAmount: D("10"), gain: D("5") })];
  const rep = check(r, { st: { ...r.st, realised: [...r.st.realised, ...rows] }, analysis: { ...r.analysis, replay } });
  assert.deepEqual(codes(rep, "C9"), []);
  // A row that matches neither: one amounts finding, at that row.
  const bad = [gainsRow(base, { purchaseAmount: D("10.01"), gain: D("4.99") }), gainsRow(base, { purchaseAmount: D("10.03"), gain: D("4.97") })];
  const b = check(r, { st: { ...r.st, realised: [...r.st.realised, ...bad] }, analysis: { ...r.analysis, replay } });
  // (Its ₹0.02 also moves the sale's summed purchase amount past ₹0.015.)
  assert.deepEqual(codes(b, "C9"), ["gains-row-amounts", "gains-sale-totals"]);
});

test("round 1, item 2: C8 assigns rows to lots one-to-one over overlapping tolerances (₹100.00005 and ₹100.0000, printed 100.0000 then 100.0001)", () => {
  const r = s01();
  const replay = sorted([...r.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("100.00005"), recordId: "qa", dayOrder: 90 }),
    item({ type: "BUY", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("100"), recordId: "qb", dayOrder: 91 }),
  ]);
  const lot = (unit: string) => ({ ...r.st.openLots[0], isin: Q, buyDate: "2026-11-19", quantity: D("1"), unitCost: D(unit), totalCost: D("100") });
  const rep = check(r, { st: { ...r.st, openLots: [...r.st.openLots, lot("100"), lot("100.0001")] }, analysis: { ...r.analysis, replay } });
  assert.deepEqual(codes(rep, "C8"), []);
  const bad = check(r, { st: { ...r.st, openLots: [...r.st.openLots, lot("100.0001"), lot("100.0001")] }, analysis: { ...r.analysis, replay } });
  assert.deepEqual(codes(bad, "C8"), ["lot-cost"]);
});

test("round 1, item 3: without the roundings, C11 isn't evaluated (s01 re-dropped with s11 a's Bank Book)", () => {
  const f = afterS01();
  const st = readDrop([read("s01-inception/transaction-statement.csv"), read("s11-ledger-precision/a-prices/bank-book.csv"),
    ...["open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((n) => read(`s01-inception/${n}.csv`))]).statement!;
  const r = run(f, st);
  assert.deepEqual(r.analysis.refusals.map((x) => x.code), ["unpaired-ledger"]);
  assert.deepEqual([r.analysis.rounding.computed, r.analysis.overlap.applicable, r.analysis.overlap.storedUnmatched], [false, true, []]);
  const rep = check(r);
  assert.deepEqual(status(rep), { C1: "pass", C2: "pass", C3: "pass", C4: "fail", C5: "not-evaluated", C6: "not-evaluated", C7: "pass", C8: "pass", C9: "pass", C10: "pass", C11: "not-evaluated" });
  // The batch hash isn't relied on: a batch staged for this period isn't called another drop's.
  const g = afterS01();
  const ok = analyse(g, S01(), LISTINGS, TZ).analysis;
  g.record = recordWithBatch(ok, g.record, "unused");
  const staged = run(g, st).analysis;
  assert.deepEqual([staged.batch.kind, staged.refusals.map((x) => x.code)], ["none", ["unpaired-ledger"]]);
  // Another period's batch still is.
  const other = { ...ok, from: "2026-11-20", to: "2026-11-25" };
  g.record = recordWithBatch(other, afterS01().record, "unused");
  assert.equal(run(g, st).analysis.batch.kind, "other");
});

test("round 1, item 8: a Bank Book with only an Opening Balance parses, and C5 checks its footers against it", () => {
  const f = emptyFake();
  commitDrop(f, S01());
  commitDrop(f, S03());
  // 26/11: one buy, pending until 27/11; nothing moves the Bank Book.
  const st = csvDrop({ from: "2026-11-26", to: "2026-11-26", trades: [{ date: "2026-11-26", settle: "2026-11-27", price: "5" }], rows: [], opening: "8972.42" });
  assert.deepEqual([st.ledger, st.openingBalance!.toString(), st.footers.grandTotal.balance.toString()], [[], "8972.42", "8972.42"]);
  const r = run(f, st);
  assert.deepEqual(r.analysis.footers, []);
  assert.equal(result(check(r), "C5").status, "pass");
  // Its footers against the Opening Balance: a Grand Total Balance a paisa off fails at its row.
  const off = { ...st, footers: { ...st.footers, grandTotal: { ...st.footers.grandTotal, balance: D("8972.43") } } };
  const o = run(f, off);
  assert.deepEqual(o.analysis.footers, [{ footer: "grandTotal", column: "balance" }]);
  // With no detail row, the Opening Balance row it's compared with (round 16).
  assert.deepEqual(result(check(o), "C5").findings.map((x) => x.at), [[{ file: 2, report: "bankBook", ...pick(st.sources.grandTotal), column: 15 }, { file: 2, report: "bankBook", ...pick(st.sources.opening!) }]]);
});

test("round 1, item 11: a sale that relieves a same-day buy notes the order in its C8 and C9 findings", () => {
  const r = s01();
  // Q: 2 bought on 18/11, 1 sold on 18/11 (BUY before SELL: it relieves that day's lot).
  const replay = sorted([...r.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("2"), amount: D("20"), recordId: "qb", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("15"), recordId: "qs", dayOrder: 91 }),
  ]);
  const lot = { ...r.st.openLots[0], isin: Q, buyDate: "2026-11-18", quantity: D("1"), unitCost: D("11"), totalCost: D("11") };
  const row = gainsRow(r.st.realised[0], { saleRef: "SRQ", isin: Q, saleDate: "2026-11-18", purchaseDate: "2026-11-17", saleAmount: D("15"), purchaseAmount: D("10"), gain: D("5") });
  const rep = check(r, { st: { ...r.st, openLots: [...r.st.openLots, lot], realised: [...r.st.realised, row] }, analysis: { ...r.analysis, replay } });
  const c8 = result(rep, "C8").findings;
  assert.deepEqual(c8.map((x) => [x.code, x.note]), [["lot-cost", "order-sensitive"]]);
  assert.ok(c8[0].message.endsWith(` ${ORDER_SENSITIVE_NOTE}.`));
  assert.deepEqual(result(rep, "C9").findings.map((x) => [x.code, x.note]), [["gains-row-unmatched", "order-sensitive"], ["gains-disposal-unmatched", "order-sensitive"]]);
  // Findings about other securities don't get the note (Q's own unlisted lot does).
  const other = check(r, { st: { ...r.st, openLots: r.st.openLots.map((l, i) => (i === 0 ? { ...l, totalCost: l.totalCost.add(D("1")) } : l)) }, analysis: { ...r.analysis, replay } });
  assert.deepEqual(result(other, "C8").findings.map((x) => [x.code, x.note]), [["lot-cost", undefined], ["replay-lot-unmatched", "order-sensitive"]]);
});

test("round 1, Codex 12: a Bank Total corruption alone (the Grand Total right) fails C5 and stages nothing", () => {
  const lines = read("s01-inception/bank-book.csv").split("\n");
  const i = lines.findIndex((l) => l.startsWith("Bank Total "));
  const edited = lines[i].replace(/^(Bank Total ,{10}(?:"[^"]*"|[^,]*)),0\.00,/, "$1,1.00,");
  assert.notEqual(edited, lines[i]);
  lines[i] = edited;
  const st = readDrop([read("s01-inception/transaction-statement.csv"), lines.join("\n"), ...["open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((n) => read(`s01-inception/${n}.csv`))]).statement!;
  assert.ok(st.footers.bankTotal.income.eq(D("1")) && st.footers.grandTotal.income.isZero());
  const r = run(emptyFake(), st);
  assert.deepEqual(r.analysis.footers, [{ footer: "bankTotal", column: "income" }]);
  assert.ok(r.analysis.refusals.some((x) => x.code === "footers"));
  assert.throws(() => recordWithBatch(r.analysis, undefined, "G1"), /refused/);
  assert.deepEqual(result(check(r), "C5").findings.map((x) => x.at), [[{ file: 2, report: "bankBook", ...pick(st.sources.bankTotal), column: 12 }]]);
});

test("round 1, Codex 13 and agy 4: an Appraisal with nothing pending: Cash exactly, Cash Rec/Payable within ₹0.005 of 0, the replayed cash within ₹0.005", () => {
  const r = run(afterS01(), S03());
  assert.equal(r.analysis.pendingAtTo.length, 0);
  const close = r.st.footers.grandTotal.balance;
  const ap = (x: Partial<NonNullable<Statement["appraisal"]>>) => ({ ...r.st, appraisal: { cash: close, recPayable: D("0"), ...x } });
  assert.deepEqual(codes(check(r, { st: ap({}) }), "C6"), []);
  assert.deepEqual(codes(check(r, { st: ap({ cash: close.add(D("0.01")) }) }), "C6"), ["appraisal-cash"]);
  for (const [v, ok] of [["0.005", true], ["-0.005", true], ["0.0051", false], ["-0.0051", false]] as const) {
    assert.deepEqual(codes(check(r, { st: ap({ recPayable: D(v) }) }), "C6"), ok ? [] : ["appraisal-rec-payable"], v);
  }
  // The close moved with the Appraisal's Cash: only the replay differs, within ₹0.005 or not.
  for (const [v, ok] of [["0.005", true], ["0.0051", false], ["-0.005", true], ["-0.0051", false]] as const) {
    const moved = close.add(D(v));
    const st = { ...ap({ cash: moved }), footers: { ...r.st.footers, grandTotal: { ...r.st.footers.grandTotal, balance: moved } } };
    assert.deepEqual(codes(check(r, { st }), "C6"), ok ? [] : ["replay-cash"], v);
  }
});

test("round 1, Codex 14: a pending buy counts negative in Cash Rec/Payable, from the drop and carried in", () => {
  // 16/11: ₹100 deposited, a ₹10 buy pending until 18/11 (made up).
  const day1 = csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", settle: "2026-11-18", price: "10" }], rows: [{ kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }] });
  const r = run(emptyFake(), day1);
  assert.deepEqual(r.analysis.pendingAtTo.map((p) => p.origin), ["drop"]);
  const ap = (st: Statement, v: string) => ({ ...st, appraisal: { cash: st.footers.grandTotal.balance, recPayable: D(v) } });
  assert.deepEqual(codes(check(r, { st: ap(day1, "-10") }), "C6"), []);
  assert.deepEqual(codes(check(r, { st: ap(day1, "10") }), "C6"), ["appraisal-rec-payable"]);
  assert.deepEqual(codes(check(r, { st: ap(day1, "0") }), "C6"), ["appraisal-rec-payable"]);
  // 17/11: a settled ₹1 buy; the 16/11 buy, stored, is still pending: the printed sum is −10.
  const f = emptyFake();
  commitDrop(f, { ...day1, appraisal: { cash: D("100"), recPayable: D("-10") } });
  const day2 = csvDrop({ from: "2026-11-17", to: "2026-11-17", trades: [{ date: "2026-11-17", price: "1" }], rows: [{ kind: "buy", date: "2026-11-17", amount: "1", balance: "99" }], opening: "100" });
  const r2 = run(f, day2);
  assert.deepEqual(r2.analysis.pendingAtTo.map((p) => p.origin), ["stored"]);
  assert.deepEqual(codes(check(r2, { st: ap(day2, "-10") }), "C6"), []);
  assert.deepEqual(codes(check(r2, { st: ap(day2, "10") }), "C6"), ["appraisal-rec-payable"]);
});

test("round 1, Codex 15 and 17: a 0.001 change to a lot's quantity alone fails C7 and C8", () => {
  const r = s01();
  const etf = r.st.openLots.findIndex((l) => l.isin === ETF && l.buyDate === "2026-11-18");
  for (const q of ["30.001", "31"]) {
    const rep = check(r, { st: { ...r.st, openLots: r.st.openLots.map((l, i) => (i === etf ? { ...l, quantity: D(q) } : l)) } });
    assert.deepEqual([codes(rep, "C7"), codes(rep, "C8")], [["holding-differs"], ["lot-unmatched", "replay-lot-unmatched"]], q);
  }
});

test("round 1, Codex 16: a stored SELL with a negative quantity is a malformed trade (C7)", () => {
  const f = afterS01();
  const sale = f.activities.find((a) => a.activityType === "SELL")!;
  f.activities = f.activities.map((a) => (a === sale ? { ...a, quantity: D("-4") } : a));
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const r = run(f, S03());
  assert.deepEqual(result(check(r), "C7").findings.filter((x) => x.code === "malformed").map((x) => x.recordIds), [[sale.recordId]]);
});

test("round 1, Codex 18: C9 matches a group to a sale of its own security, and of its exact quantity", () => {
  const r = s01();
  // Two securities, each sold 1 at ₹15 on 19/11 from a ₹10 lot; both groups labelled Q2.
  const replay = sorted([...r.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("10"), recordId: "qb", dayOrder: 90 }),
    item({ type: "BUY", localDate: "2026-11-18", isin: Q2, quantity: D("1"), amount: D("10"), recordId: "rb", dayOrder: 91 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("15"), recordId: "qs", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q2, quantity: D("1"), amount: D("15"), recordId: "rs", dayOrder: 91 }),
  ]);
  const base = { ...r.st.realised[0], saleDate: "2026-11-19", purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D("10"), gain: D("5") };
  const g = (ref: string, isin: string) => gainsRow(base, { saleRef: ref, isin });
  const right = check(r, { st: { ...r.st, realised: [...r.st.realised, g("SRQ", Q), g("SRR", Q2)] }, analysis: { ...r.analysis, replay } });
  assert.deepEqual(codes(right, "C9"), []);
  const relabelled = check(r, { st: { ...r.st, realised: [...r.st.realised, g("SRQ", Q2), g("SRR", Q2)] }, analysis: { ...r.analysis, replay } });
  assert.deepEqual(codes(relabelled, "C9"), ["gains-group-unmatched", "sale-without-gains"]);
  // An oversale: 2 sold, 1 held, 1 relieved; a 1-share group isn't that sale's.
  const over = sorted([...r.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("10"), recordId: "qb", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("30"), recordId: "qs", dayOrder: 90 }),
  ]);
  const o = check(r, { st: { ...r.st, realised: [...r.st.realised, g("SRQ", Q)] }, analysis: { ...r.analysis, replay: over } });
  assert.deepEqual(codes(o, "C9"), ["gains-group-unmatched", "sale-without-gains"]);
  assert.ok(codes(o, "C7").includes("oversold"));
});

test("step 7, PR #7 follow-up: a distinctive Sale Ref never appears in a C9 gains-group-unmatched report", () => {
  // Sale Refs are read for grouping only, in memory (spec §2.1, §10): the finding names the group's
  // rows by position, never by the reference printed on them.
  const r = s01();
  const replay = sorted([...r.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("10"), recordId: "qb", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("15"), recordId: "qs", dayOrder: 90 }),
  ]);
  const base = { ...r.st.realised[0], saleDate: "2026-11-19", purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D("10"), gain: D("5") };
  const refs = ["SR-ZQX7-UNIQUE-4419", "zz~sale ref~qq", "SALEREF-ONLY-HERE-0"];
  // One group of another security (no sale matches it), one on the wrong date, one a share too many,
  // each on a row of its own.
  const own = (i: number) => ({ source: { ...base.source, record: base.source.record + 100 + i, line: base.source.line + 100 + i } });
  const groups = [
    gainsRow(base, { saleRef: refs[0], isin: Q2, ...own(0) }),
    gainsRow(base, { saleRef: refs[1], isin: Q, saleDate: "2026-11-18", ...own(1) }),
    gainsRow(base, { saleRef: refs[2], isin: Q, saleQuantity: D("2"), purchaseQuantity: D("2"), ...own(2) }),
  ];
  const report = check(r, { st: { ...r.st, realised: [...r.st.realised, ...groups] }, analysis: { ...r.analysis, replay } });
  const unmatched = result(report, "C9").findings.filter((f) => f.code === "gains-group-unmatched");
  // Each group is reported by its own row, in whatever order.
  const rowOf = (g: (typeof groups)[number]) => JSON.stringify([{ file: g.source.file, report: "capitalGainLoss", ...pick(g.source) }]);
  assert.deepEqual(unmatched.map((f) => JSON.stringify(f.at)).sort(), groups.map(rowOf).sort());
  const text = JSON.stringify(report);
  for (const ref of refs) assert.ok(!text.includes(ref), "the Sale Ref isn't in the report");
});

test("round 1, Codex 19: two identical lots sold together give two identical gains rows, and pass", () => {
  const r = s01();
  const replay = sorted([...r.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("10"), recordId: "qa", dayOrder: 90 }),
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("10"), recordId: "qb", dayOrder: 91 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("30"), recordId: "qs", dayOrder: 90 }),
  ]);
  const row = gainsRow(r.st.realised[0], { saleRef: "SRQ", isin: Q, saleDate: "2026-11-19", purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D("10"), gain: D("5") });
  assert.deepEqual(codes(check(r, { st: { ...r.st, realised: [...r.st.realised, row, row] }, analysis: { ...r.analysis, replay } }), "C9"), []);
  // One row for two disposals: the other disposal is left over.
  assert.deepEqual(codes(check(r, { st: { ...r.st, realised: [...r.st.realised, { ...row, saleQuantity: D("2"), purchaseQuantity: D("2") }] }, analysis: { ...r.analysis, replay } }), "C9"),
    ["gains-row-unmatched", "gains-disposal-unmatched", "gains-sale-totals"]);
});

test("round 1, Codex 20: C10 matches by Set Date and exact credit, as multisets", () => {
  const r = s01();
  const flows = r.st.capitalFlows!;
  const dep = r.st.ledger.findIndex((x) => x.kind === "Cash Deposits" && x.setDate === "2026-11-18");
  // A deposit whose Tran Date is before its Set Date still matches its credit by Set Date.
  const early = { ...r.st, ledger: r.st.ledger.map((x, i) => (i === dep ? { ...x, tranDate: "2026-11-17" } : x)) };
  assert.deepEqual(codes(check(r, { st: early }), "C10"), []);
  // A credit a paisa off.
  assert.deepEqual(codes(check(r, { st: { ...r.st, capitalFlows: flows.map((c, i) => (i === 1 ? { ...c, credit: c.credit.add(D("0.01")) } : c)) } }), "C10"), ["capital-unmatched", "deposit-unmatched"]);
  // Two equal deposits on one day against one credit.
  const twice = { ...r.st, ledger: [...r.st.ledger, { ...r.st.ledger[dep], source: { ...r.st.ledger[dep].source, record: 99 } }] };
  assert.deepEqual(codes(check(r, { st: twice }), "C10"), ["deposit-unmatched"]);
  // The credit takes the first in Bank Book order: the later one (record 99) is left over (round 4).
  assert.deepEqual(result(check(r, { st: twice }), "C10").findings[0].at.map((x) => x.record), [99]);
});

test("round 1, mutation pass: the printed-prices case needs the row's kind, name, Tran Date and Set Date, and a trade leg", () => {
  const a = readDrop([read("s01-inception/transaction-statement.csv"), read("s11-ledger-precision/a-prices/bank-book.csv"), read("s01-inception/open-lots.csv"), read("s01-inception/capital-gain-loss.csv"), read("s01-inception/portfolio-appraisal.csv"), read("s01-inception/capital-register.csv")]).statement!;
  const r = run(emptyFake(), a);
  const t3 = r.built.trades.find((t) => t.amount.eq(D("2948.3676")))!;
  const due = r.analysis.pairing.due.findIndex((d) => d.trade === r.built.trades.indexOf(t3));
  const row = a.ledger.findIndex((x) => x.source.record === 11);
  const apart = (leg: "trade" | "stt", change: Partial<Statement["ledger"][number]>) => {
    const st = { ...a, ledger: a.ledger.map((x, i) => (i === row ? { ...x, ...change } : x)) };
    const analysis = { ...r.analysis, pairing: { ...r.analysis.pairing, unpairedLegs: [{ due, kind: leg }], unpairedRows: [row] } };
    return codes(check(r, { st, analysis }), "C4");
  };
  assert.deepEqual(apart("trade", {}), ["printed-prices"]);
  for (const change of [{ kind: "Sell" as const }, { name: "EXAMPLE OTHER LTD" }, { tranDate: "2026-11-16" }, { setDate: "2026-11-18" }]) {
    assert.deepEqual(apart("trade", change), ["unpaired-leg", "unpaired-row"], JSON.stringify(change));
  }
  // An STT leg is never the printed-prices case, even beside a Buy row that fits.
  assert.deepEqual(apart("stt", {}), ["unpaired-leg", "unpaired-row"]);
});

test("round 1, mutation pass: positions of the single-row figures, from the parser to the findings", () => {
  const st = S01();
  // s01's Bank Book: Bank Total on line 22, Grand Total on 23; its Appraisal: Cash on line 15, Cash Rec/Payable on 16.
  assert.deepEqual([st.sources.bankTotal.line, st.sources.grandTotal.line, st.sources.appraisalCash!.line, st.sources.appraisalRecPayable!.line], [22, 23, 15, 16]);
  assert.equal(st.sources.grandTotal.record, st.sources.bankTotal.record + 1);
  const r = s01();
  // The first-import opening at its own row (a made-up position for it).
  const opening = { file: 2, record: 7, line: 10 };
  const fi = check(r, { st: { ...st, openingBalance: D("0"), sources: { ...st.sources, opening } } });
  assert.deepEqual(result(fi, "C2").findings[0].at, [{ ...opening, report: "bankBook" }]);
  // Cash Rec/Payable and the replayed cash at their rows.
  const rp = check(r, { st: { ...st, appraisal: { ...st.appraisal!, recPayable: D("0") } } });
  assert.deepEqual(result(rp, "C6").findings.map((x) => [x.code, x.at[0], x.at.length]), [["appraisal-rec-payable", { file: 5, report: "portfolioAppraisal", ...pick(st.sources.appraisalRecPayable!) }, 3]]);
  const moved = D("6000");
  const rc = check(r, { st: { ...st, appraisal: { ...st.appraisal!, cash: moved }, footers: { ...st.footers, grandTotal: { ...st.footers.grandTotal, balance: moved } } } });
  assert.deepEqual(result(rc, "C6").findings.map((x) => [x.code, x.at[0], x.at.length]), [["replay-cash", { file: 2, report: "bankBook", ...pick(st.sources.grandTotal), column: 15 }, 3]]);
  // A footer finding's message names its column.
  const bad: Statement = { ...st, footers: { ...st.footers, grandTotal: { ...st.footers.grandTotal, balance: D("1") } } };
  assert.match(result(check(run(emptyFake(), bad)), "C5").findings[0].message, /^File 2 \(Bank Book\), record 20 \(line 23\), column 15 has a Bank Total or Grand Total column/);
});

test("round 1, mutation pass: without the roundings, history order isn't checked either", () => {
  // s01 committed, one 19/11 row read back late, on 25/11 (UTC 05:00; its stored date stays 19/11),
  // its digest recomputed: later than every s03 row, built or rounding. s03 with
  // a Bank Book row missing, so C4 fails and rounding isn't computed.
  const f = afterS01();
  const late = f.activities.find((x) => x.localDate === "2026-11-19")!;
  f.activities = f.activities.map((x) => (x === late ? { ...x, instant: "2026-11-25T05:00:00+00:00" } : x));
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const whole = S03();
  assert.ok(run(f, whole).analysis.refusals.some((x) => x.code === "history-order"));
  const short = { ...whole, ledger: whole.ledger.filter((_, i) => i !== whole.ledger.length - 1) };
  const r = run(f, short);
  assert.deepEqual([r.analysis.rounding.computed, r.analysis.refusals.map((x) => x.code)], [false, ["unpaired-ledger"]]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 2

test("round 2, item 2: an opening-only drop printing the last close's half paisa the other way: C6 compares the replay with the close it books", () => {
  // 16/11: ₹100 in, a ₹10.095 buy: exactly ₹89.905, printed 89.90.
  const f = emptyFake();
  commitDrop(f, csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", price: "10.095" }], rows: [
    { kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }, { kind: "buy", date: "2026-11-16", amount: "10.10", balance: "89.90" },
  ] }));
  // 17/11: nothing moves the Bank Book, which opens at 89.91 (the other print of ₹89.905); a buy of
  // ₹15.5165 with ₹0.01 STT (cash −₹15.5265) is pending, its Settlement Amount printed 15.52.
  const st0 = csvDrop({ from: "2026-11-17", to: "2026-11-17", trades: [{ date: "2026-11-17", settle: "2026-11-18", price: "15.5165", stt: "0.01" }], rows: [], opening: "89.91" });
  const st = { ...st0, trades: st0.trades.map((t) => ({ ...t, settlementAmount: D("15.52") })), appraisal: { cash: D("89.91"), recPayable: D("-15.52") } };
  const r = run(f, st);
  assert.deepEqual(r.analysis.refusals, []);
  assert.ok(r.analysis.rounding.computed && r.analysis.rounding.settledAtTo.eq(D("89.9")));
  // The replay books 89.90: 74.3735 − 89.90 + 15.52 = −0.0065, within ₹0.015; against the printed
  // 89.91 it would be −0.0165.
  assert.deepEqual([result(check(r), "C6").status, codes(check(r), "C6")], ["pass", []]);
  // The Appraisal's Cash is still compared with the Grand Total.
  assert.deepEqual(codes(check(r, { st: { ...st, appraisal: { ...st.appraisal, cash: D("89.90") } } }), "C6"), ["appraisal-cash"]);
  // With a detail row, the close is the Grand Total's (rounding snaps the books to it).
  assert.ok(s01().analysis.rounding.computed);
  // A booked close of ₹0.00 is a close like any other (round 24): 16/11 ends at exactly ₹0.005
  // (₹10 in, a ₹9.995 buy), booked ₹0.00; 17/11 opens at ₹0.01 (the other print) with a ₹4.999 buy and
  // ₹0.01 STT pending (cash −₹5.009), printed ₹5.00. Against the booked ₹0.00 the replay is ₹0.009 off,
  // within ₹0.015; against the printed ₹0.01 it would be ₹0.019.
  const z = emptyFake();
  commitDrop(z, csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", price: "9.995" }], rows: [
    { kind: "dep", date: "2026-11-16", amount: "10", balance: "10" }, { kind: "buy", date: "2026-11-16", amount: "10", balance: "0" },
  ] }));
  const zst = csvDrop({
    from: "2026-11-17", to: "2026-11-17", trades: [{ date: "2026-11-17", settle: "2026-11-18", price: "4.999", stt: "0.01", settlement: "5.00" }], rows: [], opening: "0.01",
    lots: [{ date: "2026-11-16", price: "9.995" }, { date: "2026-11-17", price: "4.999" }], appraisal: { cash: "0.01", recPayable: "-5.00" },
  });
  const zr = run(z, zst);
  assert.ok(zr.analysis.rounding.computed && zr.analysis.rounding.settledAtTo.isZero());
  const zrep = check(zr);
  assert.deepEqual([result(zrep, "C6").status, zrep.importable], ["pass", true], failingOf(zrep));
});

test("round 2, item 4: a carry-in sale whose row is a paisa off is C4's printed-prices case, at the row and the stored trade", () => {
  const f = afterS01();
  const lines = read("s03-next-day/bank-book.csv").split("\n");
  const i = lines.findIndex((l) => l.includes(",989.41,"));
  assert.ok(i > 0);
  lines[i] = lines[i].replace(",989.41,", ",989.42,");
  const st = readDrop([read("s03-next-day/transaction-statement.csv"), lines.join("\n"), ...["open-lots", "capital-gain-loss"].map((n) => read(`s03-next-day/${n}.csv`))]).statement!;
  const r = run(f, st);
  const s1 = f.activities.find((a) => a.activityType === "SELL" && a.amount.eq(D("989.4069")))!;
  const row = st.ledger.find((x) => x.buySell.eq(D("989.42")))!;
  assert.deepEqual(result(check(r), "C4").findings.map((x) => [x.code, x.at, x.recordIds]), [["printed-prices", [{ file: 2, report: "bankBook", ...pick(row.source) }], [s1.recordId]]]);
});

test("round 2, item 5: the identity stop still reports another period's open batch", () => {
  // s01 committed, s03 staged (two rows saved), then s01 re-dropped with Wealthfolio on UTC.
  const f = afterS01();
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  importInto(f, a, a.toSend.slice(0, 2).map((i) => storedFromPlan(a.plan[i])), { crash: true });
  const r = run(f, S01(), "UTC");
  assert.equal(r.analysis.scope, "identity");
  assert.deepEqual([r.analysis.refusals.map((x) => x.code), r.analysis.batch.kind], [["timezone", "open-batch"], "other"]);
  assert.deepEqual(codes(check(r), "C3"), ["open-batch"]);
  // This period's batch: the hash isn't known, so nothing is claimed.
  const g = afterS01();
  const b = analyse(g, S03(), LISTINGS, TZ).analysis;
  importInto(g, b, b.toSend.slice(0, 2).map((i) => storedFromPlan(b.plan[i])), { crash: true });
  const same = run(g, S03(), "UTC");
  assert.deepEqual([same.analysis.refusals.map((x) => x.code), same.analysis.batch.kind], [["timezone"], "none"]);
});

test("round 2, item 7: a saved row outside the day's margin is named by its record ID; history order names unsent rows by position", () => {
  // s03 staged after s01; its first 20/11 row saved at 02:59:59 local (21:29:59Z on 19/11).
  const f = afterS01();
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  const first = a.toSend[0];
  importInto(f, a, [{ ...storedFromPlan(a.plan[first]), instant: "2026-11-19T21:29:59+00:00" }], { crash: true });
  const r = run(f, S03());
  const rt = r.analysis.refusals.find((x) => x.code === "recovery-times");
  assert.ok(rt && rt.code === "recovery-times");
  assert.deepEqual(rt.rows, [first]);
  const finding = result(check(r), "C11").findings.find((x) => x.code === "recovery-times")!;
  assert.deepEqual([finding.at, finding.recordIds, finding.dates], [[], [a.plan[first].row.sourceRecordId], []]);
});

test("round 2, Codex 8: an opening-only Bank Book's footers have ₹0.005 of tolerance: an Income total ₹0.01 off fails C5", () => {
  const f = emptyFake();
  commitDrop(f, S01());
  commitDrop(f, S03());
  const st = csvDrop({ from: "2026-11-26", to: "2026-11-26", trades: [{ date: "2026-11-26", settle: "2026-11-27", price: "5" }], rows: [], opening: "8972.42" });
  const off = { ...st, footers: { ...st.footers, bankTotal: { ...st.footers.bankTotal, income: D("0.01") } } };
  const r = run(f, off);
  assert.deepEqual(r.analysis.footers, [{ footer: "bankTotal", column: "income" }]);
  assert.equal(result(check(r), "C5").status, "fail");
  // ₹0.005 is within it.
  assert.deepEqual(run(f, { ...st, footers: { ...st.footers, bankTotal: { ...st.footers.bankTotal, income: D("0.005") } } }).analysis.footers, []);
});

test("round 2, Codex 9 and 15: the Appraisal is required when trades are pending, whatever they net to; the replay is still compared", () => {
  // A ₹10 buy and a ₹10 sale, both pending: they net to 0, and the Appraisal is still required.
  // (A settled ₹10 buy first, so there's a holding to sell.)
  const pending = { date: "2026-11-16", settle: "2026-11-18", price: "10" };
  const day1 = csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", price: "10" }, pending, pending],
    rows: [{ kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }, { kind: "buy", date: "2026-11-16", amount: "10", balance: "90" }] });
  const st = { ...day1, trades: day1.trades.map((t, i) => (i === 2 ? { ...t, side: "SELL" as const } : t)) };
  const r = run(emptyFake(), st);
  assert.equal(r.analysis.pendingAtTo.length, 2);
  assert.ok(codes(check(r), "C6").includes("appraisal-missing"));
  // s01 without its Appraisal and its Grand Total Balance ₹0.05 up: both findings.
  const s = s01();
  const { appraisal: _, ...noAp } = s.st;
  const up = { ...noAp, footers: { ...noAp.footers, grandTotal: { ...noAp.footers.grandTotal, balance: noAp.footers.grandTotal.balance.add(D("0.05")) } } };
  assert.deepEqual(codes(check(s, { st: up }), "C6"), ["appraisal-missing", "replay-cash"]);
});

test("round 2, Codex 10: the tolerances count pending trades, not securities: three pending buys of one ISIN, ₹0.0195 apart in all", () => {
  // Each: ₹1.0065 with ₹0.01 STT (cash −₹1.0165), Settlement Amount printed 1.01 (₹0.0065 off).
  const st0 = csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [1, 2, 3].map(() => ({ date: "2026-11-16", settle: "2026-11-18", price: "1.0065", stt: "0.01" })),
    rows: [{ kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }] });
  const st = { ...st0, trades: st0.trades.map((t) => ({ ...t, settlementAmount: D("1.01") })), appraisal: { cash: D("100"), recPayable: D("-3.03") } };
  const r = run(emptyFake(), st);
  assert.equal(r.analysis.pendingAtTo.length, 3);
  // Replay: 100 − 3 × 1.0165 = 96.9505; against 100 − 3.03, −0.0195: within ₹0.01 × 3 + ₹0.005.
  assert.deepEqual(codes(check(r), "C6"), []);
});

test("round 2, Codex 11: two securities' same-day lots of one quantity at ₹10 and ₹12, printed the other way round: C7 passes, C8 fails both", () => {
  const r = s01();
  const replay = sorted([...r.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("10"), recordId: "q", dayOrder: 90 }),
    item({ type: "BUY", localDate: "2026-11-19", isin: Q2, quantity: D("1"), amount: D("12"), recordId: "r", dayOrder: 91 }),
  ]);
  const lot = (isin: string, cost: string) => ({ ...r.st.openLots[0], isin, buyDate: "2026-11-19", quantity: D("1"), unitCost: D(cost), totalCost: D(cost) });
  const rep = check(r, { st: { ...r.st, openLots: [...r.st.openLots, lot(Q, "12"), lot(Q2, "10")] }, analysis: { ...r.analysis, replay } });
  assert.deepEqual([codes(rep, "C7"), codes(rep, "C8")], [[], ["lot-cost", "lot-cost"]]);
});

test("round 2, Codex 12: s01's gains rows interleaved (SR0001, SR0002, SR0001) still group and pass", () => {
  const r = s01();
  const [a, b, c] = r.st.realised;
  assert.deepEqual([a.saleRef, b.saleRef, c.saleRef], ["SR0001", "SR0001", "SR0002"]);
  assert.deepEqual(codes(check(r, { st: { ...r.st, realised: [a, c, b] } }), "C9"), []);
});

test("round 2, Codex 13: sales at ₹15.00 and ₹15.01 against groups at ₹15.00 and ₹14.99 pass in both orders", () => {
  const r = s01();
  const replay = sorted([...r.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("2"), amount: D("20"), recordId: "qb", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("15"), recordId: "q1500", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("15.01"), recordId: "q1501", dayOrder: 91 }),
  ]);
  const g = (ref: string, sale: string) => gainsRow(r.st.realised[0], { saleRef: ref, isin: Q, saleDate: "2026-11-19", purchaseDate: "2026-11-18", saleAmount: D(sale), purchaseAmount: D("10"), gain: D(sale).sub(D("10")) });
  for (const order of [["15", "14.99"], ["14.99", "15"]]) {
    const st = { ...r.st, realised: [...r.st.realised, g("SRQ1", order[0]), g("SRQ2", order[1])] };
    assert.deepEqual(codes(check(r, { st, analysis: { ...r.analysis, replay } }), "C9"), [], order.join());
  }
});

test("round 2, Codex 14: lots of 0.999 and 1.001 sold together don't match two printed one-share rows", () => {
  const r = s01();
  const replay = sorted([...r.analysis.replay,
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("0.999"), amount: D("9.99"), recordId: "qa", dayOrder: 90 }),
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1.001"), amount: D("10.01"), recordId: "qb", dayOrder: 91 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("30"), recordId: "qs", dayOrder: 90 }),
  ]);
  const row = gainsRow(r.st.realised[0], { saleRef: "SRQ", isin: Q, saleDate: "2026-11-19", purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D("10"), gain: D("5") });
  const rep = check(r, { st: { ...r.st, realised: [...r.st.realised, row, row] }, analysis: { ...r.analysis, replay } });
  assert.deepEqual(codes(rep, "C9"), ["gains-row-unmatched", "gains-row-unmatched", "gains-disposal-unmatched"]);
});

test("round 2/3: the assignment is a maximum one where the greedy pass isn't: augmenting paths complete it", () => {
  // Left items: "wide" fits values 1 and 2, "narrow" only 1. In value order the greedy pass gives
  // "wide" the 1 and "narrow" nothing; an augmenting path moves "wide" to 2. Either left order, and
  // with several items per class.
  const fits = (l: string, r: number) => (l === "wide" ? r === 1 || r === 2 : r === 1);
  for (const lefts of [["wide", "narrow"], ["narrow", "wide"], ["wide", "wide", "narrow", "narrow"]]) {
    for (const rights of [[1, 2], [2, 1], [1, 1, 2, 2]].filter((r) => r.length === lefts.length)) {
      const a = assign(lefts, rights, { keyL: () => "", keyR: () => "", viewL: (l) => l, viewR: (r) => r, ok: fits, near: [{ range: () => [F("0"), F("9")], value: (v) => F(String(v)) }] });
      assert.deepEqual([a.pairs.filter((p) => p.ok).length, a.left, a.right], [lefts.length, [], []], `${lefts} ${rights}`);
      for (const p of a.pairs) assert.ok(fits(p.left, p.right));
    }
  }
});

test("round 2, mutation pass: the interval assignment takes intervals by their upper end", () => {
  // Rows [1, 3] then [2, 2], lots at 2 and 3: taking rows in order would give [1, 3] the 2 and
  // leave [2, 2] nothing; by upper end, both fit.
  const rows = [{ lo: "1", hi: "3" }, { lo: "2", hi: "2" }];
  const a = assignToIntervals(rows, ["2", "3"], () => "", () => "", (r) => [F(r.lo), F(r.hi)], (v) => F(v));
  assert.deepEqual([a.pairs.map((p) => [p.left.lo, p.right, p.ok]), a.left, a.right], [[["2", "2", true], ["1", "3", true]], [], []]);
  // An empty interval takes nothing, and a lot above every interval is left over.
  const b = assignToIntervals([{ lo: "1", hi: "1" }], ["2"], () => "", () => "", (r) => [F(r.lo), F(r.hi)], (v) => F(v));
  assert.deepEqual(b.pairs.map((p) => p.ok), [false]);
});

test("round 2, mutation pass: recovery names only the saved rows outside the margin, not the rest of their day", () => {
  // s03 staged after s01; the 24/11 sale saved at 02:59:59 local (21:29:59Z on 23/11), its STT unsent.
  const f = afterS01();
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  const sale = a.plan.findIndex((p) => p.localDate === "2026-11-24" && p.role === "trade");
  assert.ok(a.plan.some((p, i) => i !== sale && p.localDate === "2026-11-24"));
  importInto(f, a, [{ ...storedFromPlan(a.plan[sale]), instant: "2026-11-23T21:29:59+00:00" }], { crash: true });
  const rt = run(f, S03()).analysis.refusals.find((x) => x.code === "recovery-times");
  assert.ok(rt && rt.code === "recovery-times");
  assert.deepEqual([rt.dates, rt.rows], [["2026-11-24"], [sale]]);
});

test("round 2, mutation pass: the cash booked at `to` of an opening-only drop leaves out a stored trade still pending", () => {
  // 16/11: ₹100 in, a ₹10 buy pending until 19/11. 17/11: no Bank Book row; a ₹5 buy, pending too.
  const f = emptyFake();
  commitDrop(f, csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", settle: "2026-11-19", price: "10" }], rows: [{ kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }] }));
  const st0 = csvDrop({ from: "2026-11-17", to: "2026-11-17", trades: [{ date: "2026-11-17", settle: "2026-11-19", price: "5" }], rows: [], opening: "100" });
  const st = { ...st0, appraisal: { cash: D("100"), recPayable: D("-15") } };
  const r = run(f, st);
  assert.ok(r.analysis.rounding.computed && r.analysis.rounding.settledAtTo.eq(D("100")));
  assert.deepEqual(codes(check(r), "C6"), []);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 3: class keys cover every field the predicates read (Codex 7–9, 11; agy 1–2)

/** s01 with extra replayed items for a made-up security Q, and extra gains rows. */
function withQ(items: ReplayItem[], rows: Statement["realised"]) {
  const r = s01();
  const replay = sorted([...r.analysis.replay, ...items]);
  return check(r, { st: { ...r.st, realised: [...r.st.realised, ...rows] }, analysis: { ...r.analysis, replay } });
}
const qRow = (x: Partial<Statement["realised"][number]>) => gainsRow(s01().st.realised[0], { isin: Q, saleDate: "2026-11-19", ...x });

test("round 3: two identical one-share groups, the second printing Purchase Quantity 2, fail on that row", () => {
  const items = [
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("2"), amount: D("20"), recordId: "qb", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("15"), recordId: "qs1", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("15"), recordId: "qs2", dayOrder: 91 }),
  ];
  const g = (ref: string, pq: string) => qRow({ saleRef: ref, purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D("10"), gain: D("5"), purchaseQuantity: D(pq) });
  assert.deepEqual(codes(withQ(items, [g("SRQ1", "1"), g("SRQ2", "1")]), "C9"), []);
  assert.deepEqual(codes(withQ(items, [g("SRQ1", "1"), g("SRQ2", "2")]), "C9"), ["gains-row-quantity"]);
});

test("round 3: three like sales relieving lots of three dates, or of ₹10, ₹12 and ₹14, pass whatever order their groups print in", () => {
  const dates = ["2026-11-16", "2026-11-17", "2026-11-18"];
  const sales = [0, 1, 2].map((k) => item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("15"), recordId: `qs${k}`, dayOrder: 90 + k }));
  // Lots of three dates, ₹10 each: groups printed 1, 3, 2.
  const byDate = dates.map((d, k) => item({ type: "BUY", localDate: d, isin: Q, quantity: D("1"), amount: D("10"), recordId: `qb${k}`, dayOrder: 90 }));
  const dated = (k: number) => qRow({ saleRef: `SRD${k}`, purchaseDate: dates[k], saleAmount: D("15"), purchaseAmount: D("10"), gain: D("5") });
  assert.deepEqual(codes(withQ([...byDate, ...sales], [dated(0), dated(2), dated(1)]), "C9"), []);
  // Lots of ₹10, ₹12 and ₹14 on one date: groups printed 10, 14, 12.
  const costs = ["10", "12", "14"];
  const byCost = costs.map((c, k) => item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D(c), recordId: `qc${k}`, dayOrder: 90 + k }));
  const costed = (c: string) => qRow({ saleRef: `SRC${c}`, purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D(c), gain: D("15").sub(D(c)) });
  assert.deepEqual(codes(withQ([...byCost, ...sales], [costed("10"), costed("14"), costed("12")]), "C9"), []);
});

test("round 3: a bad Purchase Amount or gain on one row isn't hidden by a valid row beside it", () => {
  // One sale of 2 at ₹30 from two ₹10 lots of one date: rows of ₹15/₹10/₹5 each.
  const items = [
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("10"), recordId: "qa", dayOrder: 90 }),
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("10"), recordId: "qb", dayOrder: 91 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("30"), recordId: "qs", dayOrder: 90 }),
  ];
  const r = (x: Partial<Statement["realised"][number]>) => qRow({ saleRef: "SRQ", purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D("10"), gain: D("5"), ...x });
  // Purchase Amounts 10.01 and 9.98: the second is ₹0.02 off; the sums stay within ₹0.015.
  assert.deepEqual(codes(withQ(items, [r({ purchaseAmount: D("10.01"), gain: D("4.99") }), r({ purchaseAmount: D("9.98"), gain: D("5.02") })]), "C9"), ["gains-row-amounts"]);
  // Gains 4.99 and 5.02.
  assert.deepEqual(codes(withQ(items, [r({ gain: D("4.99") }), r({ gain: D("5.02") })]), "C9"), ["gains-row-amounts"]);
  // Gains with their signs swapped (round 3, Codex 12): lots of ₹8 and ₹12 sold for ₹10 each.
  const signs = [
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("8"), recordId: "qa", dayOrder: 90 }),
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("12"), recordId: "qb", dayOrder: 91 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("20"), recordId: "qs", dayOrder: 90 }),
  ];
  const s = (pa: string, gain: string) => qRow({ saleRef: "SRQ", purchaseDate: "2026-11-18", saleAmount: D("10"), purchaseAmount: D(pa), gain: D(gain) });
  assert.deepEqual(codes(withQ(signs, [s("8", "2"), s("12", "-2")]), "C9"), []);
  assert.deepEqual(codes(withQ(signs, [s("8", "-2"), s("12", "2")]), "C9"), ["gains-row-amounts", "gains-row-amounts"]);
});

test("round 3: two-share sales with proceeds of ₹30.012 and ₹32.012, printed ₹30.00 and ₹32.00, and descending ₹20/₹10 sales pass in either order", () => {
  const lots = [0, 1, 2, 3].map((k) => item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("5"), recordId: `qb${k}`, dayOrder: 90 + k }));
  const sales = [
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("30.012"), recordId: "qs30", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("32.012"), recordId: "qs32", dayOrder: 91 }),
  ];
  const group = (ref: string, each: string) => [0, 1].map(() => qRow({ saleRef: ref, purchaseDate: "2026-11-18", saleAmount: D(each), purchaseAmount: D("5"), gain: D(each).sub(D("5")) }));
  for (const order of [["15", "16"], ["16", "15"]]) {
    assert.deepEqual(codes(withQ([...lots, ...sales], [...group("SRA", order[0]), ...group("SRB", order[1])]), "C9"), [], order.join());
  }
  // agy: sales of ₹20 then ₹10 (descending), one share each from ₹5 lots.
  const down = [
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("20"), recordId: "qs20", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D("10"), recordId: "qs10", dayOrder: 91 }),
  ];
  const one = (ref: string, sale: string) => qRow({ saleRef: ref, purchaseDate: "2026-11-18", saleAmount: D(sale), purchaseAmount: D("5"), gain: D(sale).sub(D("5")) });
  for (const order of [["20", "10"], ["10", "20"]]) {
    assert.deepEqual(codes(withQ([lots[0], lots[1], ...down], [one("SRX", order[0]), one("SRY", order[1])]), "C9"), [], order.join());
  }
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 3: positions and test gaps

test("round 3, items 3 and 4: C6 and C7 findings name both sides of their comparison", () => {
  const r = s01();
  const ap = r.st.appraisal!;
  const gt = { file: 2, report: "bankBook", ...pick(r.st.sources.grandTotal), column: 15 };
  const cash = check(r, { st: { ...r.st, appraisal: { ...ap, cash: ap.cash.add(D("0.01")) } } });
  assert.deepEqual(result(cash, "C6").findings.map((f) => f.at), [[{ file: 5, report: "portfolioAppraisal", ...pick(r.st.sources.appraisalCash!) }, gt]]);
  // Cash Rec/Payable: the row and the pending trades (S1 and S2, by their Transaction Statement rows).
  const rp = check(r, { st: { ...r.st, appraisal: { ...ap, recPayable: D("0") } } });
  const pending = [tsRow(r, 9, "2026-11-19"), tsRow(r, 4, "2026-11-19")].map((s) => ({ file: 1, report: "transactionStatement", ...pick(s) }));
  const f = result(rp, "C6").findings[0];
  assert.deepEqual([f.at[0], [...f.at.slice(1)].sort((a, b) => (a.record ?? 0) - (b.record ?? 0)), f.recordIds], [{ file: 5, report: "portfolioAppraisal", ...pick(r.st.sources.appraisalRecPayable!) }, [...pending].sort((a, b) => a.record - b.record), []]);
  // C7: the Open Lots rows and the replay's BUYs still holding the ETF (T2 and T5).
  const more = check(r, { st: { ...r.st, openLots: r.st.openLots.map((l) => (l.isin === ETF && l.buyDate === "2026-11-18" ? { ...l, quantity: D("31") } : l)) } });
  const buys = [tsRow(r, 48, "2026-11-16"), tsRow(r, 30, "2026-11-18")].map((s) => ({ file: 1, report: "transactionStatement", ...pick(s) }));
  assert.deepEqual(result(more, "C7").findings[0].at.slice(2), buys);
});

test("round 3, Codex 6: three pending trades of one ISIN allow ₹0.02 on Cash Rec/Payable; a detail day with no rounding compares the replay with the Grand Total", () => {
  const st0 = csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [1, 2, 3].map(() => ({ date: "2026-11-16", settle: "2026-11-18", price: "1.0065", stt: "0.01" })),
    rows: [{ kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }] });
  const st = { ...st0, trades: st0.trades.map((t) => ({ ...t, settlementAmount: D("1.01") })) };
  const r = run(emptyFake(), st);
  for (const [v, ok] of [["-3.05", true], ["-3.01", true], ["-3.0501", false]] as const) {
    assert.deepEqual(codes(check(r, { st: { ...st, appraisal: { cash: D("100"), recPayable: D(v) } } }), "C6").filter((c) => c === "appraisal-rec-payable"), ok ? [] : ["appraisal-rec-payable"], v);
  }
  // 16/11: ₹100 in, a ₹10 buy settled the same day: exactly ₹90, no rounding. Grand Total and
  // Appraisal Cash both ₹0.05 high: the replay (90) against the Grand Total (90.05) fails.
  const d = csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", price: "10" }], rows: [{ kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }, { kind: "buy", date: "2026-11-16", amount: "10", balance: "90" }] });
  const rd = run(emptyFake(), d);
  assert.ok(rd.analysis.rounding.computed && rd.analysis.rounding.activities.length === 0);
  const high = { ...d, footers: { ...d.footers, grandTotal: { ...d.footers.grandTotal, balance: D("90.05") } }, appraisal: { cash: D("90.05"), recPayable: D("0") } };
  assert.deepEqual(codes(check(rd, { st: high }), "C6"), ["replay-cash"]);
});

test("round 3, Codex 10: two rows each a paisa low on Purchase Amount, or on gain, miss the sale's total by ₹0.02", () => {
  const r = s01();
  const k = r.st.realised.map((g, i) => [g, i] as const).filter(([g]) => g.saleRef === "SR0001").map(([, i]) => i);
  const exact = [{ sa: D("769.5387"), pa: D("701.3181") }, { sa: D("219.8682"), pa: D("202.7882") }];
  const rows = (dpa: string, dg: string) => r.st.realised.map((g, i) => {
    const j = k.indexOf(i);
    if (j < 0) return g;
    const { sa, pa } = exact[j];
    return { ...g, saleAmount: sa, purchaseAmount: pa.add(D(dpa)), gain: sa.sub(pa).add(D(dg)) };
  });
  assert.deepEqual(codes(check(r, { st: { ...r.st, realised: rows("0", "0") } }), "C9"), []);
  // Purchase Amounts low, gains as the replay's: only the purchase total fails.
  assert.deepEqual(codes(check(r, { st: { ...r.st, realised: rows("-0.01", "0") } }), "C9"), ["gains-sale-totals"]);
  // Gains low, purchases exact: only the gain total fails.
  assert.deepEqual(codes(check(r, { st: { ...r.st, realised: rows("0", "-0.01") } }), "C9"), ["gains-sale-totals"]);
});

test("round 3, Codex 13: a Register credit dated later than its deposit's Set Date fails C10 alone", () => {
  const r = s01();
  const flows = r.st.capitalFlows!.map((c, i) => (i === 1 ? { ...c, setDate: "2026-11-19" } : c));
  const rep = check(r, { st: { ...r.st, capitalFlows: flows } });
  assert.deepEqual([failing(rep), codes(rep, "C10")], [["C10"], ["capital-unmatched", "deposit-unmatched"]]);
});

test("round 3, agy 3: C8's unit-cost and total-cost bands touching at one point equal to the replay's cost pass", () => {
  // 200 at ₹100.0000: unit band [19999.99, 20000.01]; total 20000.02: band [20000.01, 20000.03].
  const r = s01();
  const replay = sorted([...r.analysis.replay, item({ type: "BUY", localDate: "2026-11-19", isin: Q, quantity: D("200"), amount: D("20000.01"), recordId: "q", dayOrder: 90 })]);
  const lot = { ...r.st.openLots[0], isin: Q, buyDate: "2026-11-19", quantity: D("200"), unitCost: D("100"), totalCost: D("20000.02") };
  assert.deepEqual(codes(check(r, { st: { ...r.st, openLots: [...r.st.openLots, lot] }, analysis: { ...r.analysis, replay } }), "C8"), []);
  // A paisa further apart, they don't meet.
  assert.deepEqual(codes(check(r, { st: { ...r.st, openLots: [...r.st.openLots, { ...lot, totalCost: D("20000.03") }] }, analysis: { ...r.analysis, replay } }), "C8"), ["lot-cost"]);
});

test("round 3, agy 4: the identity stop reports a batch sharing only `from`, or only `to`, as another period's", () => {
  for (const period of [{ from: "2026-11-16", to: "2026-11-18" }, { from: "2026-11-17", to: "2026-11-19" }]) {
    const f = afterS01();
    // A staged batch for another period over s01's days (its plan hash made up).
    f.record = { ...f.record!, batch: { ...period, planHash: "made-up" } };
    const r = run(f, S01(), "UTC");
    assert.deepEqual([r.analysis.scope, r.analysis.batch.kind, codes(check(r), "C3")], ["identity", "other", ["open-batch"]], JSON.stringify(period));
  }
});

test("round 3, mutation pass: the printed-prices case takes the first of two fitting rows, in Bank Book order", () => {
  const a = readDrop([read("s01-inception/transaction-statement.csv"), read("s11-ledger-precision/a-prices/bank-book.csv"), read("s01-inception/open-lots.csv"), read("s01-inception/capital-gain-loss.csv"), read("s01-inception/portfolio-appraisal.csv"), read("s01-inception/capital-register.csv")]).statement!;
  const r = run(emptyFake(), a);
  const t3 = r.built.trades.find((t) => t.amount.eq(D("2948.3676")))!;
  const due = r.analysis.pairing.due.findIndex((d) => d.trade === r.built.trades.indexOf(t3));
  const row = a.ledger.findIndex((x) => x.source.record === 11);
  // A second row like record 11, later in the Bank Book (a made-up record 99).
  const twin = { ...a.ledger[row], source: { ...a.ledger[row].source, record: 99, line: 102 } };
  const st = { ...a, ledger: [...a.ledger, twin] };
  const analysis = { ...r.analysis, pairing: { ...r.analysis.pairing, unpairedLegs: [{ due, kind: "trade" as const }], unpairedRows: [row, st.ledger.length - 1] } };
  assert.deepEqual(result(check(r, { st, analysis }), "C4").findings.map((x) => [x.code, x.at.map((p) => p.record)]), [["printed-prices", [t3.trade.source.record, 11]], ["unpaired-row", [99]]]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 4

test("round 4, item 2: replay-cash names the close it used and the pending trades", () => {
  const r = s01();
  const moved = D("6000");
  const st = { ...r.st, appraisal: { ...r.st.appraisal!, cash: moved }, footers: { ...r.st.footers, grandTotal: { ...r.st.footers.grandTotal, balance: moved } } };
  const f = result(check(r, { st }), "C6").findings.find((x) => x.code === "replay-cash")!;
  const pending = [tsRow(r, 9, "2026-11-19"), tsRow(r, 4, "2026-11-19")].map((s) => ({ file: 1, report: "transactionStatement", ...pick(s) }));
  assert.deepEqual([f.at[0], f.at.slice(1).sort((a, b) => (a.record ?? 0) - (b.record ?? 0))], [{ file: 2, report: "bankBook", ...pick(r.st.sources.grandTotal), column: 15 }, pending.sort((a, b) => a.record - b.record)]);
  // With no detail row: the Opening Balance row, which C5 tied to the booked close.
  const g = emptyFake();
  commitDrop(g, csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", price: "10" }], rows: [{ kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }, { kind: "buy", date: "2026-11-16", amount: "10", balance: "90" }] }));
  const o0 = csvDrop({ from: "2026-11-17", to: "2026-11-17", trades: [{ date: "2026-11-17", settle: "2026-11-18", price: "5" }], rows: [], opening: "90" });
  const o = { ...o0, trades: o0.trades.map((t) => ({ ...t, settlementAmount: D("5.5") })), appraisal: { cash: D("90"), recPayable: D("-5.5") } };
  const ro = run(g, o);
  const fo = result(check(ro), "C6").findings.find((x) => x.code === "replay-cash")!;
  assert.deepEqual(fo.at.map((x) => [x.report, x.record]), [["bankBook", o.sources.opening!.record], ["transactionStatement", o.trades[0].source.record]]);
});

test("round 4, item 3: an unmatched gains row names the sale its group was assigned to", () => {
  const r = s01();
  const k = r.st.realised.findIndex((g) => g.saleRef === "SR0001");
  const rep = check(r, { st: { ...r.st, realised: r.st.realised.map((g, i) => (i === k ? { ...g, purchaseDate: "2026-11-18" } : g)) } });
  const f = result(rep, "C9").findings.find((x) => x.code === "gains-row-unmatched")!;
  assert.deepEqual(f.at, [{ file: 4, report: "capitalGainLoss", ...pick(r.st.realised[k].source) }, { file: 1, report: "transactionStatement", ...pick(tsRow(r, 9, "2026-11-19")) }]);
});

test("round 4, Codex 5: a pending ₹10 buy without STT printed at ₹10.01 fails C4 alone, the Appraisal payable at −₹10.01", () => {
  const st0 = csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", settle: "2026-11-18", price: "10" }], rows: [{ kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }] });
  const st = { ...st0, trades: st0.trades.map((t) => ({ ...t, settlementAmount: D("10.01") })), appraisal: { cash: D("100"), recPayable: D("-10.01") } };
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), codes(rep, "C4")], [["C4"], ["settlement-amount"]]);
});

test("round 4, Codex 6: an opening-only Bank Book at −₹10 passes C5 through the parser", () => {
  const f = emptyFake();
  commitDrop(f, csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", price: "10" }], rows: [{ kind: "buy", date: "2026-11-16", amount: "10", balance: "-10" }] }));
  // With its Appraisal (round 23): Cash −₹10, Rec/Payable −₹5. C6 books the committed −₹10 close,
  // sign and all.
  const st = csvDrop({
    from: "2026-11-17", to: "2026-11-17", trades: [{ date: "2026-11-17", settle: "2026-11-18", price: "5" }], rows: [], opening: "-10",
    lots: [{ date: "2026-11-16", price: "10" }, { date: "2026-11-17", price: "5" }], appraisal: { cash: "-10", recPayable: "-5" },
  });
  assert.deepEqual([st.openingBalance!.toString(), st.footers.grandTotal.balance.toString()], ["-10", "-10"]);
  const r = run(f, st);
  assert.deepEqual(r.analysis.footers, []);
  assert.equal(r.analysis.rounding.computed && r.analysis.rounding.settledAtTo.toString(), "-10");
  const rep = check(r);
  assert.deepEqual([result(rep, "C5").status, result(rep, "C6").status, rep.importable], ["pass", "pass", true], failingOf(rep));
});

test("round 4, Codex 7: sales at ₹15.00, ₹15.01 and ₹15.02 against groups printed ₹15.00, ₹15.02 and ₹14.99 pass", () => {
  const items = [
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("3"), amount: D("30"), recordId: "qb", dayOrder: 90 }),
    ...["15", "15.01", "15.02"].map((a, k) => item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D(a), recordId: `qs${k}`, dayOrder: 90 + k })),
  ];
  const g = (ref: string, sale: string) => qRow({ saleRef: ref, purchaseDate: "2026-11-18", saleAmount: D(sale), purchaseAmount: D("10"), gain: D(sale).sub(D("10")) });
  assert.deepEqual(codes(withQ(items, [g("A", "15"), g("B", "15.02"), g("C", "14.99")]), "C9"), []);
});

test("round 4, Codex 8: same-day deposits of ₹5 and ₹7 against credits of ₹4 and ₹8 fail C10 alone", () => {
  const r = s01();
  const dep = r.st.ledger.findIndex((x) => x.kind === "Cash Deposits" && x.setDate === "2026-11-18");
  const d = r.st.ledger[dep];
  const ledger = [...r.st.ledger.slice(0, dep), { ...d, depWith: D("5") }, { ...d, depWith: D("7"), source: { ...d.source, record: 99 } }, ...r.st.ledger.slice(dep + 1)];
  const f = r.st.capitalFlows![1];
  const flows = [r.st.capitalFlows![0], { ...f, credit: D("4") }, { ...f, credit: D("8"), source: { ...f.source, record: 98 } }];
  const rep = check(r, { st: { ...r.st, ledger, capitalFlows: flows } });
  assert.deepEqual(failing(rep), ["C10"]);
});

test("round 4, Codex 9 and agy 1: a historical duplicate makes C11 'not evaluated' on an identity stop and without roundings", () => {
  const f = afterS01();
  const dep = f.activities.find((x) => x.activityType === "DEPOSIT")!;
  f.activities = [...f.activities, { ...dep }];
  // The digest not updated: an identity stop (C3), s03 starting after the checkpoint.
  const r = run(f, S03());
  assert.equal(r.analysis.scope, "identity");
  assert.deepEqual([result(check(r), "C3").status, result(check(r), "C11").status], ["fail", "not-evaluated"]);
  // The digest updated and s03's last row dropped: C4 fails, so rounding isn't computed.
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const whole = S03();
  const short = run(f, { ...whole, ledger: whole.ledger.slice(0, -1) });
  assert.deepEqual([short.analysis.rounding.computed, result(check(short), "C11").status], [false, "not-evaluated"]);
});

test("round 4, Codex 10: the spike's accounting object, settingsJson and timestamps included, passes C3", () => {
  const accounting = { costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null, settingsJson: {}, createdAt: "2026-12-05T15:44:03.4", updatedAt: "2026-12-05T15:44:03.4" };
  assert.deepEqual(codes(check(s01(), {}, { ...ACCOUNT, accounting }), "C3"), []);
});

test("round 4, mutation pass: an augmenting path moves no more than each of its steps holds", () => {
  // Views: "a" (one item) fits classes 1 and 2; "b" (four items) fits class 1 only. Class 1 has three
  // items, class 2 three. In order, "a" takes one of class 1 and "b" two; the path from "b" moves
  // "a" to class 2, freeing one item of class 1: one more for "b", not two.
  const lefts = ["a", "b", "b", "b", "b"];
  const rights = [1, 1, 1, 2, 2, 2];
  const fits = (l: string, r: number) => l === "a" || r === 1;
  const a = assign(lefts, rights, { keyL: () => "", keyR: () => "", viewL: (l) => l, viewR: (r) => r, ok: fits });
  const ok = a.pairs.filter((p) => p.ok);
  assert.equal(ok.length, 4);
  for (const p of ok) assert.ok(fits(p.left, p.right));
  assert.equal(ok.filter((p) => p.right === 1).length, 3);
  // One "b" is left over, paired (failing) with one of the two class 2 items left.
  assert.deepEqual([a.pairs.filter((p) => !p.ok).length, a.left.length, a.right.length], [1, 0, 1]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 5

test("round 5: the matching budget, one unit under and one over, for C8 and for C9", () => {
  const r = s01();
  const used = check(r).matchingWork;
  assert.ok(used.C8 > 0 && used.C9 > 0);
  assert.ok(used.C8 < MATCHING_BUDGET / 100 && used.C9 < MATCHING_BUDGET / 100);
  for (const c of ["C8", "C9"] as const) {
    const exact = checkDrop({ statement: r.st, built: r.built, analysis: r.analysis, account: ACCOUNT, matchingBudget: used[c] });
    assert.equal(result(exact, c).status, "pass", `${c} at its work`);
    assert.equal(exact.matchingWork[c], used[c]);
    const short = checkDrop({ statement: r.st, built: r.built, analysis: r.analysis, account: ACCOUNT, matchingBudget: used[c] - 1 });
    assert.deepEqual([result(short, c).status, codes(short, c), short.importable], ["fail", ["matching-budget"], false], `${c} a unit short`);
    assert.deepEqual(result(short, c).findings[0].at, [{ file: c === "C8" ? 3 : 4, report: c === "C8" ? "openLots" : "capitalGainLoss" }]);
  }
});

test("round 5, item 2: finding descriptions carry no figures, and an out-of-range date's finding no calendar bounds", () => {
  for (const d of findingDescriptions()) assert.ok(!/[0-9₹]/.test(d), d);
  assert.ok(!/[0-9₹]/.test(ORDER_SENSITIVE_NOTE));
  const r = s01();
  const out = check(r, { analysis: { ...r.analysis, scope: "early", refusals: [{ code: "period-out-of-range", check: "C2", problem: buildProblem("date-out-of-range", { file: 1, report: "transactionStatement" }) }] } });
  const f = result(out, "C2").findings[0];
  assert.deepEqual([f.code, f.at], ["period-out-of-range", [{ file: 1, report: "transactionStatement" }]]);
  assert.ok(!/1990|2099/.test(f.message), f.message);
});

test("round 5, Codex 3: an empty lot-selection setting is an override; C3 alone fails", () => {
  const rep = check(s01(), {}, { ...ACCOUNT, accounting: { ...ACCOUNT.accounting, lotSelectionStrategy: "" } });
  assert.deepEqual([failing(rep), codes(rep, "C3")], [["C3"], ["account-accounting"]]);
});

test("round 5, Codex 4: a settled ₹15.00 sale without STT printed at ₹15.01 fails C4 alone", () => {
  const r = s01();
  const s2 = r.built.trades.findIndex((t) => t.trade.side === "SELL" && t.amount.eq(D("999.7996")));
  const built = { ...r.built, trades: r.built.trades.map((t, i) => (i === s2 ? { ...t, amount: D("15"), trade: { ...t.trade, stt: D("0"), settlementAmount: D("15.01") } } : t)) };
  const rep = check(r, { built });
  assert.deepEqual([failing(rep), codes(rep, "C4")], [["C4"], ["settlement-amount"]]);
});

test("round 5, Codex 5: a −₹10 close against +₹10 Appraisal Cash fails C6 alone", () => {
  const f = emptyFake();
  const st = csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", price: "10" }], rows: [{ kind: "buy", date: "2026-11-16", amount: "10", balance: "-10" }] });
  const r = run(f, { ...st, appraisal: { cash: D("10"), recPayable: D("0") } });
  const rep = check(r);
  assert.deepEqual([failing(rep), codes(rep, "C6")], [["C6"], ["appraisal-cash"]]);
  assert.deepEqual(failing(check(r, { st: { ...r.st, appraisal: { cash: D("-10"), recPayable: D("0") } } })), []);
});

test("round 5, Codex 6: three groups all printed ₹15.01 against sales of ₹15.00, ₹15.01 and ₹15.02 (two reassignments) pass", () => {
  const items = [
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("3"), amount: D("30"), recordId: "qb", dayOrder: 90 }),
    ...["15", "15.01", "15.02"].map((a, k) => item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D(a), recordId: `qs${k}`, dayOrder: 90 + k })),
  ];
  const g = (ref: string, gain: string) => qRow({ saleRef: ref, purchaseDate: "2026-11-18", saleAmount: D("15.01"), purchaseAmount: D("10"), gain: D(gain) });
  assert.deepEqual(codes(withQ(items, [g("A", "5"), g("B", "5.02"), g("C", "4.99")]), "C9"), []);
});

test("round 5, Codex 7: an augmenting path releases one copy from a class holding two", () => {
  // Two sets of same-day one-share sales from ₹10 lots: ₹25.00, ₹25.00, ₹25.01 and ₹15.00, ₹15.00,
  // ₹15.01. Each set's groups print the lower proceeds; the third group's gain is a paisa low, so it
  // fits only a lower-proceeds sale. The ₹15 groups print first.
  const sets = [["15", "15", "15.01"], ["25", "25", "25.01"]];
  const items = [
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("6"), amount: D("60"), recordId: "qb", dayOrder: 90 }),
    ...sets.flat().map((a, k) => item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("1"), amount: D(a), recordId: `qs${k}`, dayOrder: 90 + k })),
  ];
  const rows = sets.flatMap(([low], j) => [0, 1, 2].map((k) => qRow({
    saleRef: `S${j}${k}`, purchaseDate: "2026-11-18", saleAmount: D(low), purchaseAmount: D("10"), gain: D(low).sub(D("10")).sub(D(k === 2 ? "0.01" : "0")),
  })));
  assert.deepEqual(codes(withQ(items, rows), "C9"), []);
});

test("round 5, Codex 8: same-day deposits of ₹5 and ₹7 against credits of ₹7 and ₹5 pass C10", () => {
  const r = s01();
  const dep = r.st.ledger.findIndex((x) => x.kind === "Cash Deposits" && x.setDate === "2026-11-18");
  const d = r.st.ledger[dep];
  const ledger = [...r.st.ledger.slice(0, dep), { ...d, depWith: D("5") }, { ...d, depWith: D("7"), source: { ...d.source, record: 99 } }, ...r.st.ledger.slice(dep + 1)];
  const f = r.st.capitalFlows![1];
  const flows = [r.st.capitalFlows![0], { ...f, credit: D("7") }, { ...f, credit: D("5"), source: { ...f.source, record: 98 } }];
  assert.deepEqual(codes(check(r, { st: { ...r.st, ledger, capitalFlows: flows } }), "C10"), []);
});

test("round 5, Codex 9: an interrupted first import re-dropped under another timezone leaves C11 'not evaluated', the saved row POSTED or DRAFT", () => {
  for (const status of ["POSTED", "DRAFT"]) {
    const f = emptyFake();
    const a = analyse(f, S01(), LISTINGS, TZ).analysis;
    importInto(f, a, [{ ...storedFromPlan(a.plan[a.toSend[0]]), status }], { crash: true });
    assert.equal(f.record!.to, null);
    const r = run(f, S01(), "UTC");
    assert.equal(r.analysis.scope, "identity", status);
    assert.equal(result(check(r), "C11").status, "not-evaluated", status);
  }
});

test("round 5, agy 1: the bottleneck when the end has more room than the start has items, and the reverse", () => {
  const fits = (l: string, r: number) => l === "a" || r === 1;
  const run_ = (lefts: string[], rights: number[]) => assign(lefts, rights, { keyL: () => "", keyR: () => "", viewL: (l) => l, viewR: (r) => r, ok: fits });
  // room[end] > left[i0]: "a" ×2 take both 1s first; "b" frees one by moving an "a" to a 2.
  const x = run_(["a", "a", "b"], [1, 1, 2, 2]);
  assert.deepEqual([x.pairs.filter((p) => p.ok).length, x.left.length, x.right.length + x.pairs.filter((p) => !p.ok).length], [3, 0, 1]);
  for (const p of x.pairs.filter((q) => q.ok)) assert.ok(fits(p.left, p.right));
  // left[i0] > room[end]: two "b"s, one 2 to move an "a" to.
  const y = run_(["a", "a", "b", "b"], [1, 1, 2]);
  assert.deepEqual([y.pairs.filter((p) => p.ok).length, y.left.length + y.pairs.filter((p) => !p.ok).length, y.right.length], [3, 1, 0]);
  for (const p of y.pairs.filter((q) => q.ok)) assert.ok(fits(p.left, p.right));
});

test("round 5, mutation pass: the work accounting: each item read and each candidate examined, greedy and augmenting, nested matchings too", () => {
  const fits = (l: string, r: number) => l === "a" || r === 1;
  const run_ = (lefts: string[], rights: number[], work: Work) => assign(lefts, rights, { keyL: () => "", keyR: () => "", viewL: (l) => l, viewR: (r) => r, ok: fits, work });
  // One of each: 2 items read, 1 window looked up, 1 candidate examined (round 8: the window too).
  const one = new Work(100);
  run_(["a"], [1], one);
  assert.equal(one.used, 4);
  // agy's first case: 7 items; the greedy pass looks up 2 windows and examines one candidate for "a"
  // and one for "b" (4); the augmenting path from "b" looks up its window, examines both right
  // classes, visits the one holder ("a") of the full class 1, then looks up a's window and examines
  // both right classes again (7, round 8: windows and holders): 18 units.
  const w = new Work(100);
  const a = run_(["a", "a", "b"], [1, 1, 2, 2], w);
  assert.deepEqual([w.used, w.out, a.pairs.filter((p) => p.ok).length], [18, false, 3]);
  const short = new Work(17);
  run_(["a", "a", "b"], [1, 1, 2, 2], short);
  assert.equal(short.out, true);
  // A group of two rows against a sale of two reliefs: the outer matching's 3 units, and the rows'
  // own matching inside the predicate (4 items and its candidates).
  const r = s01();
  const q = (k: number) => ({ ...r.st.realised[0], saleRef: "SRQ", isin: Q, saleDate: "2026-11-19", saleQuantity: D("1"), purchaseQuantity: D("1"), purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D(String(10 + k)), gain: D(String(5 - k)), position: k });
  const sale = item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("30"), recordId: "qs", dayOrder: 90 });
  const disposals = [0, 1].map((k) => ({ saleOrigin: "rebuilt" as const, lotOrigin: "stored" as const, lotSeq: k, saleRecordId: "qs", holding: Q, saleDate: "2026-11-19", lotRecordId: `l${k}`, purchaseDate: "2026-11-18", quantity: D("1"), proceeds: F("15"), cost: F(String(10 + k)) }));
  const nested = new Work(1000);
  const m = matchingsForTests.sales([[q(0), q(1)]], [sale], new Map([["qs", disposals]]), nested);
  assert.equal(m.pairs.filter((p) => p.ok).length, 1);
  assert.ok(nested.used >= 3 + 4 + 2, `${nested.used}`);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 6

test("round 6, item 1: a leftover group's diagnostics charge the budget, and running out there fails C9 on it", () => {
  // SR0001's Sale Amounts (and gains) each ₹0.008 high: each row within its ₹0.01 (printed 769.54 and
  // 219.87 against 769.5387 and 219.8682), the total ₹0.0191 off, past its ₹0.015 window, so the
  // predicate never runs and only the diagnostics match the rows.
  const r = s01();
  const st = { ...r.st, realised: r.st.realised.map((g) => (g.saleRef === "SR0001" ? { ...g, saleAmount: g.saleAmount.add(D("0.008")), gain: g.gain.add(D("0.008")) } : g)) };
  const full = check(r, { st });
  assert.deepEqual(codes(full, "C9"), ["gains-sale-totals"]);
  const used = full.matchingWork.C9;
  // The groups-to-sales matching alone, as checkDrop makes it: the rest is the diagnostics'.
  const sales = r.analysis.replay.filter((x) => x.type === "SELL" && x.origin === "rebuilt");
  const disposals = fifoReplay(r.analysis.replay).disposals;
  const of = new Map(sales.map((x) => [x.recordId, disposals.filter((d) => d.saleRecordId === x.recordId)]));
  const outer = new Work(MATCHING_BUDGET);
  matchingsForTests.sales(["SR0001", "SR0002"].map((ref) => st.realised.filter((g) => g.saleRef === ref)), sales, of, outer);
  assert.ok(outer.used < used, `${outer.used} < ${used}`);
  // A budget the matching fits and the diagnostics don't: they stop, and C9 fails on the budget.
  const short = checkDrop({ statement: st, built: r.built, analysis: r.analysis, account: ACCOUNT, matchingBudget: outer.used });
  assert.deepEqual(codes(short, "C9"), ["matching-budget"]);
});

test("round 6, item 1 (agy 2): a group doesn't pass when the budget runs out inside its predicate", () => {
  const r = s01();
  const sale = r.analysis.replay.find((x) => x.type === "SELL" && x.isin === IND)!;
  const disposals = fifoReplay(r.analysis.replay).disposals.filter((d) => d.saleRecordId === sale.recordId);
  const group = r.st.realised.filter((g) => g.saleRef === "SR0001");
  assert.equal(matchingsForTests.sales([group], [sale], new Map([[sale.recordId, disposals]]), new Work(1000)).pairs[0].ok, true);
  // Enough for the views' rows and disposals (4, round 7) and the outer matching (2 items, 1 window
  // lookup, 1 candidate: all 8 units spent), not for the rows inside the predicate: no pair passes.
  const tight = new Work(8);
  const m = matchingsForTests.sales([group], [sale], new Map([[sale.recordId, disposals]]), tight);
  assert.deepEqual([m.pairs.filter((p) => p.ok).length, tight.out, tight.used], [0, true, 8]);
});

test("round 6, item 2: a row with a bad Purchase Quantity doesn't take the only disposal another row fits", () => {
  // Lots of ₹10 and ₹12 sold together for ₹30; both rows print a ₹10 Purchase Amount, the first with Purchase Quantity 2.
  const items = [
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("10"), recordId: "qa", dayOrder: 90 }),
    item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D("12"), recordId: "qb", dayOrder: 91 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("30"), recordId: "qs", dayOrder: 90 }),
  ];
  const rows = [
    qRow({ saleRef: "SRQ", purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D("10"), gain: D("5"), purchaseQuantity: D("2"), source: { file: 4, record: 81, line: 81 } }),
    qRow({ saleRef: "SRQ", purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D("10"), gain: D("5"), source: { file: 4, record: 82, line: 82 } }),
  ];
  const rep = withQ(items, rows);
  const amounts = result(rep, "C9").findings.filter((f) => f.code === "gains-row-amounts");
  // The second row takes the ₹10 lot; the first, with its bad quantity, is the one left with the ₹12.
  assert.deepEqual([codes(rep, "C9").filter((c) => c !== "gains-sale-totals"), amounts.map((f) => f.at[0].record)], [["gains-row-quantity", "gains-row-amounts"], [81]]);
});

test("round 6, item 3: an Opening Balance that doesn't continue the stored key names that key's date", () => {
  const st = S03();
  const r = run(afterS01(), { ...st, openingBalance: st.openingBalance!.add(D("1")) });
  const f = result(check(r), "C5").findings.find((x) => x.code === "opening-balance")!;
  assert.deepEqual([f.at, f.dates], [[{ file: 2, report: "bankBook", ...pick(st.sources.opening!) }], ["2026-11-19"]]);
});

test("round 6, Codex 4: a settled ₹0.01 sale with ₹0.03 STT printed at ₹0.02 fails C4 alone (its expected Settlement Amount is −₹0.02)", () => {
  const r = s01();
  const s2 = r.built.trades.findIndex((t) => t.trade.side === "SELL" && t.amount.eq(D("999.7996")));
  const built = { ...r.built, trades: r.built.trades.map((t, i) => (i === s2 ? { ...t, amount: D("0.01"), trade: { ...t.trade, stt: D("0.03"), settlementAmount: D("0.02") } } : t)) };
  const rep = check(r, { built });
  assert.deepEqual([failing(rep), codes(rep, "C4")], [["C4"], ["settlement-amount"]]);
});

test("round 6, Codex 5: a carried-in pending buy counts in C6's replay-cash tolerance; both drops importable (round 7, Codex 11)", () => {
  // 16/11: ₹100 in, a ₹10 buy with ₹0.01 STT pending until 19/11, its Settlement Amount printed 10.02;
  // the Appraisal's Cash the close, its Cash Rec/Payable the pending buy's.
  const f = emptyFake();
  const pending = { date: "2026-11-16", settle: "2026-11-19", price: "10", stt: "0.01", settlement: "10.02" };
  const d1 = csvDrop({ from: "2026-11-16", to: "2026-11-16", trades: [pending], rows: [{ kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }], appraisal: { cash: "100", recPayable: "-10.02" } });
  const first = check(run(f, d1));
  assert.ok(first.importable, JSON.stringify(first.checks.filter((c) => c.status === "fail")));
  commitDrop(f, d1);
  // 17/11: a settled ₹1 buy; the 16/11 buy still pending, its lot carried in. Replay 100 − 10.01 − 1 =
  // 88.99 against the close 99 and −10.02: ₹0.01 off, within ₹0.01 × 1 + ₹0.005.
  const d2 = csvDrop({
    from: "2026-11-17", to: "2026-11-17", trades: [{ date: "2026-11-17", price: "1" }], rows: [{ kind: "buy", date: "2026-11-17", amount: "1", balance: "99" }], opening: "100",
    lots: [{ date: "2026-11-16", price: "10" }, { date: "2026-11-17", price: "1" }], appraisal: { cash: "99", recPayable: "-10.02" },
  });
  const r = run(f, d2);
  const rep = check(r);
  assert.deepEqual([r.analysis.pendingAtTo.map((p) => p.origin), codes(rep, "C6")], [["stored"], []]);
  assert.ok(rep.importable, JSON.stringify(rep.checks.filter((c) => c.status === "fail")));
});

test("round 6, Codex 6: an identity stop on an inactive account fails C2 and C3; C4–C6 aren't evaluated", () => {
  const r = run(afterS01(), S01(), "UTC");
  const rep = check(r, {}, { ...ACCOUNT, isActive: false });
  assert.deepEqual([result(rep, "C2").status, codes(rep, "C3"), result(rep, "C4").status, result(rep, "C5").status, result(rep, "C6").status],
    ["fail", ["account-inactive"], "not-evaluated", "not-evaluated", "not-evaluated"]);
});

test("round 6, agy 3: a refused charge leaves the budget out for any later charge; C8's interval assignment charges 2 per row and 1 per lot", () => {
  const w = new Work(10);
  assert.equal(w.charge(5), true);
  assert.equal(w.charge(6), false);
  assert.deepEqual([w.out, w.charge(1), w.used], [true, false, 5]);
  const lots = new Work(100);
  assignToIntervals(["r1", "r2", "r3"], ["a", "b"], () => "", () => "", () => [F("0"), F("1")], () => F("0"), lots);
  assert.equal(lots.used, 2 * 3 + 2);
});

test("round 6, agy 4: two sales in one bucket, reversed: the purchase-total, cheapest and dearest windows", () => {
  // Sales of two shares from lots (₹10, ₹12) and (₹11, ₹13), each for ₹30; their groups printed in
  // reverse, with Purchase Amounts at the edges of each window.
  const items = [
    ...[["10", "qa"], ["12", "qb"], ["11", "qc"], ["13", "qd"]].map(([c, id], k) => item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D(c), recordId: id, dayOrder: 90 + k })),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("30"), recordId: "qs1", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("30"), recordId: "qs2", dayOrder: 91 }),
  ];
  const g = (ref: string, pa: string[]) => pa.map((p) => qRow({ saleRef: ref, purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D(p), gain: D("15").sub(D(p)) }));
  // Second sale's group first: its Purchase Amounts ₹0.0075 off each (the total ₹0.015 off, the edge
  // of its window); the first sale's: its cheapest and dearest each ₹0.01 off (their windows' edges).
  const reversed = [...g("SRB", ["11.0075", "13.0075"]), ...g("SRA", ["10.01", "11.99"])];
  assert.deepEqual(codes(withQ(items, reversed), "C9"), []);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 7

test("round 7, Codex 1: C9 charges every row and disposal before reading them; a one-unit budget stops there", () => {
  // An orphan group of two rows and no sales: the views read two rows, charged before they're built.
  const r = s01();
  const rows = [qRow({ saleRef: "SRQ", source: { file: 4, record: 81, line: 81 } }), qRow({ saleRef: "SRQ", source: { file: 4, record: 82, line: 82 } })];
  const w = new Work(1);
  assert.deepEqual(matchingsForTests.sales([rows], [], new Map(), w), { pairs: [], left: [], right: [] });
  assert.deepEqual([w.out, w.used], [true, 0]);
  const st = { ...r.st, realised: [...r.st.realised, ...rows] };
  const one = checkDrop({ statement: st, built: r.built, analysis: r.analysis, account: ACCOUNT, matchingBudget: 1 });
  assert.deepEqual(codes(one, "C9"), ["matching-budget"]);
  // Alone, the group costs its two rows, itself, and its window's lookups in the greedy pass and the
  // augmenting search (round 8): five units, and C9 then finds it unmatched.
  const three = new Work(5);
  assert.deepEqual([matchingsForTests.sales([rows], [], new Map(), three).left.length, three.used, three.out], [1, 5, false]);
  // A sale's disposals are charged too: one sale of two disposals, no groups.
  const sale = item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("2"), amount: D("30"), recordId: "qs" });
  const ds = [0, 1].map((k) => ({ saleOrigin: "rebuilt" as const, lotOrigin: "stored" as const, lotSeq: k, saleRecordId: "qs", holding: Q, saleDate: "2026-11-19", lotRecordId: `l${k}`, purchaseDate: "2026-11-18", quantity: D("1"), proceeds: F("15"), cost: F("10") }));
  const one_ = new Work(1);
  assert.deepEqual([matchingsForTests.sales([], [sale], new Map([["qs", ds]]), one_).right.length, one_.out, one_.used], [0, true, 0]);
  const enough = new Work(3);
  assert.deepEqual([matchingsForTests.sales([], [sale], new Map([["qs", ds]]), enough).right.length, enough.out, enough.used], [1, false, 3]);
});

test("round 7, Codex 2: a parsed, settled ₹0.01 sale with ₹0.03 STT printed at ₹0.02 fails C4 alone", () => {
  // 16/11: ₹100 in, two ETF shares bought at ₹10. 17/11: one sold at ₹0.01 with ₹0.03 STT, settled
  // the same day: its Settlement Amount should be −₹0.02, and is printed ₹0.02.
  const st = csvDrop({
    from: "2026-11-16", to: "2026-11-17",
    trades: [{ date: "2026-11-16", qty: "2", price: "10" }, { side: "Sell", date: "2026-11-17", price: "0.01", stt: "0.03", settlement: "0.02" }],
    rows: [
      { kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }, { kind: "buy", date: "2026-11-16", amount: "20", balance: "80" },
      { kind: "sell", date: "2026-11-17", amount: "0.01", balance: "80.01" }, { kind: "stt", date: "2026-11-17", amount: "0.03", balance: "79.98" },
    ],
    lots: [{ date: "2026-11-16", price: "10" }],
    gains: [{ saleDate: "2026-11-17", qty: "1", saleAmount: "0.01", ref: "SR0001", purchaseDate: "2026-11-16", purchaseAmount: "10", gain: "-9.99" }],
  });
  assert.equal(st.trades[1].settlementAmount.toString(), "0.02");
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), codes(rep, "C4")], [["C4"], ["settlement-amount"]]);
  // (Printed −0.02 it can't be: the parser refuses a negative Settlement Amount, C1.)
});

test("round 7, Codex 3: a pending ₹10 buy and a pending ₹10 sale net to a Cash Rec/Payable of 0: C6 passes, the drop is importable", () => {
  // 16/11: ₹100 in, two ETF shares bought at ₹10, settled. 17/11: one more bought and one sold, both
  // at ₹10 and pending until 19/11: −₹10 and +₹10 receivable, 0 in all.
  const st = csvDrop({
    from: "2026-11-16", to: "2026-11-17",
    trades: [
      { date: "2026-11-16", qty: "2", price: "10" },
      { date: "2026-11-17", settle: "2026-11-19", price: "10" }, { side: "Sell", date: "2026-11-17", settle: "2026-11-19", price: "10" },
    ],
    rows: [{ kind: "dep", date: "2026-11-16", amount: "100", balance: "100" }, { kind: "buy", date: "2026-11-16", amount: "20", balance: "80" }],
    lots: [{ date: "2026-11-16", price: "10" }, { date: "2026-11-17", price: "10" }],
    gains: [{ saleDate: "2026-11-17", qty: "1", saleAmount: "10", ref: "SR0001", purchaseDate: "2026-11-16", purchaseAmount: "10", gain: "0" }],
    appraisal: { cash: "80", recPayable: "0" },
  });
  const r = run(emptyFake(), st);
  assert.equal(r.analysis.pendingAtTo.length, 2);
  const rep = check(r);
  assert.deepEqual([result(rep, "C6").status, codes(rep, "C6")], ["pass", []]);
  assert.ok(rep.importable, JSON.stringify(rep.checks.filter((c) => c.status === "fail")));
});

test("round 7, Codex 4: s01's 30-share ETF lot printed as 29 (totals updated) fails C7 and C8", () => {
  const ol = read("s01-inception/open-lots.csv")
    .replace("18/11/2026,30.000,20.3197,609.59,20.4000,612.00,2.41", "18/11/2026,29.000,20.3197,589.27,20.4000,591.60,2.33")
    .replace('Shares-Equity ETF Total,,,78.000,,"1,575.69",,"1,591.20",15.51', 'Shares-Equity ETF Total,,,77.000,,"1,555.37",,"1,570.80",15.43')
    .split('92.000,,"4,595.30",,"4,683.70",88.40').join('91.000,,"4,574.98",,"4,663.30",88.32');
  const d = readDrop(["transaction-statement", "bank-book", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((n) => read(`s01-inception/${n}.csv`)).concat(ol));
  assert.deepEqual(d.problems, []);
  const rep = check(run(emptyFake(), d.statement!));
  assert.deepEqual([failing(rep), codes(rep, "C7")], [["C7", "C8"], ["holding-differs"]]);
});

test("round 7, Codex 5: two identical ₹5 deposits on one day and two matching credits: C10 passes, the drop is importable", () => {
  const st = csvDrop({
    from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", price: "1" }],
    rows: [{ kind: "dep", date: "2026-11-16", amount: "5", balance: "5" }, { kind: "dep", date: "2026-11-16", amount: "5", balance: "10" }, { kind: "buy", date: "2026-11-16", amount: "1", balance: "9" }],
    register: [{ date: "2026-11-16", amount: "5" }, { date: "2026-11-16", amount: "5" }],
  });
  assert.equal(st.capitalFlows?.length, 2);
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([result(rep, "C10").status, codes(rep, "C10")], ["pass", []]);
  assert.ok(rep.importable, JSON.stringify(rep.checks.filter((c) => c.status === "fail")));
});

test("round 7, Codex 6: s09's sales under Sale Refs differing only in case are two groups; C9 passes", () => {
  const cg = read("s09-same-day-lots/capital-gain-loss.csv").split(",SR0102,").join(",sr0101,");
  const d = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-register"].map((n) => read(`s09-same-day-lots/${n}.csv`)).concat(cg));
  assert.deepEqual(d.problems, []);
  assert.deepEqual(d.statement!.realised.map((g) => g.saleRef), ["SR0101", "SR0101", "sr0101", "SR0103", "SR0103"]);
  const rep = check(run(emptyFake(), d.statement!));
  assert.deepEqual([result(rep, "C9").status, codes(rep, "C9")], ["pass", []]);
});

test("round 7, agy 1: two sales in one bucket, groups reversed, at the exact edges of all three windows", () => {
  // Lots of ₹10, ₹11, ₹12 then ₹13, ₹14, ₹15; two three-share sales for ₹45 each relieve them in turn.
  // The second sale's group first: Purchase Amounts 13.01, 14, 15.01 (the total ₹0.02 off, the edge of
  // its window; its cheapest and dearest each ₹0.01 off); then the first's, 10.01, 11, 12.01.
  const items = [
    ...["10", "11", "12", "13", "14", "15"].map((c, k) => item({ type: "BUY", localDate: "2026-11-18", isin: Q, quantity: D("1"), amount: D(c), recordId: `q${k}`, dayOrder: 90 + k })),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("3"), amount: D("45"), recordId: "qs1", dayOrder: 90 }),
    item({ type: "SELL", localDate: "2026-11-19", isin: Q, quantity: D("3"), amount: D("45"), recordId: "qs2", dayOrder: 91 }),
  ];
  const g = (ref: string, pa: string[]) => pa.map((p) => qRow({ saleRef: ref, purchaseDate: "2026-11-18", saleAmount: D("15"), purchaseAmount: D(p), gain: D("15").sub(D(p)) }));
  const groups = [g("SRB", ["13.01", "14", "15.01"]), g("SRA", ["10.01", "11", "12.01"])];
  const sales = items.filter((x) => x.type === "SELL");
  const disposals = fifoReplay(sorted(items)).disposals;
  const of = new Map(sales.map((x) => [x.recordId, disposals.filter((d) => d.saleRecordId === x.recordId)]));
  const m = matchingsForTests.sales(groups, sales, of);
  assert.deepEqual([m.pairs.map((p) => [p.left[0].saleRef, p.right.recordId, p.ok]).sort(), m.left, m.right], [[["SRA", "qs1", true], ["SRB", "qs2", true]], [], []]);
  assert.deepEqual(codes(withQ(items, groups.flat()), "C9"), []);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 8

const D1 = "2026-11-16";
const D2 = "2026-11-17";
const D3 = "2026-11-19";
/** ₹100 in and two ETF shares bought at ₹10 on 16/11. */
const START: CsvRow[] = [{ kind: "dep", date: D1, amount: "100", balance: "100" }, { kind: "buy", date: D1, amount: "20", balance: "80" }];
const BUY2: CsvTrade = { date: D1, qty: "2", price: "10" };
const failingOf = (rep: CheckReport) => JSON.stringify(rep.checks.filter((c) => c.status === "fail").map((c) => [c.check, c.findings.map((f) => f.code)]));

test("round 8, Codex 2: C9 charges every gains row before grouping them; a one-unit budget stops a mixed-date Sale Ref there", () => {
  // Two rows under one Sale Ref on different sale dates: an inconsistent group, no sale.
  const st = csvDrop({
    from: D1, to: D2, trades: [BUY2], rows: START,
    gains: [D1, D2].map((saleDate) => ({ saleDate, qty: "1", saleAmount: "15", ref: "R1", purchaseDate: D1, purchaseAmount: "10", gain: "5" })),
  });
  const r = run(emptyFake(), st);
  const at = (budget: number) => checkDrop({ statement: st, built: r.built, analysis: r.analysis, account: ACCOUNT, matchingBudget: budget });
  assert.deepEqual([codes(at(1), "C9"), at(1).matchingWork.C9], [["matching-budget"], 0]);
  // Two units: the two rows read, then nothing left to match (matchSales doesn't charge them again).
  assert.deepEqual([codes(at(2), "C9"), at(2).matchingWork.C9], [["gains-group-unmatched"], 2]);
  // On s01, every row and disposal belongs to a consistent group or an in-period sale: C9's work is
  // the standalone matching's, which charges them itself (each once, not twice).
  const s = s01();
  const sales = s.analysis.replay.filter((x) => x.type === "SELL" && x.origin === "rebuilt");
  const disposals = fifoReplay(s.analysis.replay).disposals;
  const alone = new Work(MATCHING_BUDGET);
  const groups = ["SR0001", "SR0002"].map((ref) => s.st.realised.filter((g) => g.saleRef === ref));
  matchingsForTests.sales(groups, sales, new Map(sales.map((x) => [x.recordId, disposals.filter((d) => d.saleRecordId === x.recordId)])), alone);
  assert.equal(check(s).matchingWork.C9, alone.used);
});

test("round 8, Codex 3: an accounting object missing any of its three required settings fails C3; no accounting object passes", () => {
  const r = s01();
  for (const key of ["costBasisMethod", "costBasisProfile", "poolingScope"] as const) {
    const accounting: Record<string, unknown> = { ...ACCOUNT.accounting };
    delete accounting[key];
    const rep = check(r, {}, { ...ACCOUNT, accounting: accounting as AccountFacts["accounting"] });
    assert.deepEqual([failing(rep), codes(rep, "C3")], [["C3"], ["account-accounting"]], key);
  }
  const none = check(r, {}, { ...ACCOUNT, accounting: undefined });
  assert.deepEqual([failing(none), none.importable], [[], true]);
});

test("round 8, Codex 4: a settled zero-STT sale of exact proceeds ₹15.005 printed ₹15.00 in both reports passes, importable", () => {
  const st = csvDrop({
    from: D1, to: D2, trades: [BUY2, { side: "Sell", date: D2, price: "15.005", settlement: "15.00" }],
    rows: [...START, { kind: "sell", date: D2, amount: "15.00", balance: "95.00" }], lots: [{ date: D1, price: "10" }],
    gains: [{ saleDate: D2, qty: "1", saleAmount: "15", ref: "R1", purchaseDate: D1, purchaseAmount: "10", gain: "5" }],
  });
  assert.equal(st.trades[1].unitPrice.toString(), "15.005");
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), rep.importable], [[], true], failingOf(rep));
});

test("round 8, Codex 5: s09's Bank Total with only its Buy/Sell Amount's sign, or only its Balance's, flipped fails C5 alone at that column", () => {
  const names = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "capital-register"];
  const bankTotal = 'Bank Total ,,,,,,,,,,-241.60,0.00,4.84,"5,000.00","4,753.56",,,,';
  for (const [changed, column] of [['Bank Total ,,,,,,,,,,241.60,0.00,4.84,"5,000.00","4,753.56",,,,', 11], ['Bank Total ,,,,,,,,,,-241.60,0.00,4.84,"5,000.00","-4,753.56",,,,', 15]] as const) {
    const texts = names.map((n) => read(`s09-same-day-lots/${n}.csv`)).map((t) => (t.includes(bankTotal) ? t.replace(bankTotal, changed) : t));
    assert.ok(texts[1].includes(changed));
    const d = readDrop(texts);
    assert.deepEqual(d.problems, []);
    const rep = check(run(emptyFake(), d.statement!));
    assert.deepEqual([failing(rep), codes(rep, "C5")], [["C5"], ["footers"]], String(column));
    assert.deepEqual(result(rep, "C5").findings[0].at.map((a) => [a.report, a.column]).slice(0, 1), [["bankBook", column]]);
  }
});

test("round 8, Codex 6: a carried-in pending buy at −₹10.02 and the suffix's Cash Rec/Payable printed −₹10.01: within one pending trade's tolerance, importable", () => {
  const f = emptyFake();
  const pending = { date: D1, settle: D3, price: "10", stt: "0.01", settlement: "10.02" };
  commitDrop(f, csvDrop({ from: D1, to: D1, trades: [pending], rows: [START[0]], appraisal: { cash: "100", recPayable: "-10.02" } }));
  const st = csvDrop({
    from: D2, to: D2, trades: [{ date: D2, price: "1" }], rows: [{ kind: "buy", date: D2, amount: "1", balance: "99" }], opening: "100",
    lots: [{ date: D1, price: "10" }, { date: D2, price: "1" }], appraisal: { cash: "99", recPayable: "-10.01" },
  });
  const r = run(f, st);
  assert.deepEqual(r.analysis.pendingAtTo.map((p) => p.origin), ["stored"]);
  const rep = check(r);
  assert.deepEqual([failing(rep), rep.importable], [[], true], failingOf(rep));
});

test("round 8, Codex 7: a pending sale of ₹0.01 with ₹0.06 STT printed +₹0.05 in its Settlement Amount and the Appraisal fails C4, and C6 on the replay's cash", () => {
  // The sale moves −₹0.05; printed +₹0.05 both places, so Cash Rec/Payable agrees with the Settlement
  // Amount, and only the replay's cash (close + Rec/Payable against the replay) tells the sign.
  const st = csvDrop({
    from: D1, to: D2, trades: [BUY2, { side: "Sell", date: D2, settle: D3, price: "0.01", stt: "0.06", settlement: "0.05" }],
    rows: START, lots: [{ date: D1, price: "10" }],
    gains: [{ saleDate: D2, qty: "1", saleAmount: "0.01", ref: "R1", purchaseDate: D1, purchaseAmount: "10", gain: "-9.99" }],
    appraisal: { cash: "80", recPayable: "0.05" },
  });
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), codes(rep, "C4"), codes(rep, "C6")], [["C4", "C6"], ["settlement-amount"], ["replay-cash"]]);
});

test("round 8, Codex 8: a stored zero-quantity BUY of an ETF already held fails C7 as malformed, at that record", () => {
  const f = afterS01();
  const buy = f.activities.find((x) => x.activityType === "BUY" && x.assetId === "asset-exetf")!;
  const recordId = `ws1:${"a".repeat(64)}`;
  f.activities.push({ ...buy, recordId, quantity: D("0"), amount: D("0") });
  const rep = check(run(f, S03()));
  const c7 = result(rep, "C7").findings;
  assert.deepEqual([c7.map((x) => x.code), c7[0].recordIds], [["malformed"], [recordId]]);
});

test("round 8, Codex 9: a sale of a security never held fails C7 as oversold (and C9, with no disposal); C8 passes", () => {
  const st = csvDrop({
    from: D1, to: D2, trades: [BUY2, { side: "Sell", sec: "IND", date: D2, price: "15" }],
    rows: [...START, { kind: "sell", sec: "IND", date: D2, amount: "15", balance: "95" }], lots: [{ date: D1, qty: "2", price: "10" }],
    gains: [{ sec: "IND", saleDate: D2, qty: "1", saleAmount: "15", ref: "R1", purchaseDate: D1, purchaseAmount: "10", gain: "5" }],
  });
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), codes(rep, "C7"), result(rep, "C8").status], [["C7", "C9"], ["oversold"], "pass"]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 9

const D0 = "2026-11-13";
const D4 = "2026-11-18";
/** A one-share ETF sale at ₹10 (no STT). */
const sell10 = (date: string): CsvTrade => ({ side: "Sell", date, price: "10" });
const gain10 = (saleDate: string) => ({ saleDate, qty: "1", saleAmount: "10", ref: "R1", purchaseDate: D1, purchaseAmount: "10", gain: "0" });
/** Commits `st` (in `zone`) as the host would: its report admits it, then every planned row (none on a crash). */
function stage(f: Fake, st: Statement, zone = TZ, crash = false) {
  const { built, analysis: a } = analyse(f, st, LISTINGS, zone);
  const rep = checkDrop({ statement: st, built, analysis: a, account: ACCOUNT });
  assert.ok(rep.importable, failingOf(rep));
  importInto(f, a, crash ? [] : a.toSend.map((i) => storedFromPlan(a.plan[i], zone)), { crash });
}
/** A stored SELL of one ETF share on `date`, under the record ID of `st`'s own (rebuilt) sale, the digest recomputed so C3 passes. */
function storedTwinSale(f: Fake, st: Statement, date: string) {
  const id = run(f, st).analysis.replay.find((x) => x.type === "SELL" && x.origin === "rebuilt")!.recordId;
  const buy = f.activities.find((x) => x.activityType === "BUY" && x.assetId === "asset-exetf")!;
  f.activities.push({ ...buy, recordId: id, activityType: "SELL", localDate: date, instant: `${date}T09:00:00+00:00`, quantity: D("1"), amount: D("10") });
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  return id;
}
/** ₹100 in on 16/11, an IND share held throughout (so Open Lots isn't empty), and `etf` ETF shares bought at ₹10. */
const prefix = (etf: string) => csvDrop({
  from: D1, to: D1, trades: [{ date: D1, qty: etf, price: "10" }, { sec: "IND", date: D1, price: "10" }],
  rows: [START[0], { kind: "buy", date: D1, amount: String(10 * Number(etf)), balance: String(100 - 10 * Number(etf)) }, { kind: "buy", sec: "IND", date: D1, amount: "10", balance: String(90 - 10 * Number(etf)) }],
});
const suffix = (opening: string, lots: CsvLot[]) => csvDrop({
  from: D2, to: D2, trades: [sell10(D2)], opening, rows: [{ kind: "sell", date: D2, amount: "10", balance: String(Number(opening) + 10) }],
  lots: [{ sec: "IND", date: D1, price: "10" }, ...lots], gains: [gain10(D2)],
});

test("round 9, Codex 1: C9 reads only this period's rebuilt sales' reliefs: a stored sale under the same record ID lends none", () => {
  // One ETF share; a stored sale before `from`, under the rebuilt sale's record ID, relieves it: the
  // rebuilt sale is oversold, and its gains row matches no relief of its own.
  const f = emptyFake();
  stage(f, prefix("1"));
  const st = suffix("80", []);
  const id = storedTwinSale(f, st, D1);
  const rep = check(run(f, st));
  assert.equal(result(rep, "C9").status, "fail");
  assert.deepEqual(result(rep, "C7").findings.filter((x) => x.code === "oversold").map((x) => [x.at.map((a) => a.report), x.recordIds]), [[["transactionStatement"], []]]);
  // Two shares: each sale relieves one, and the rebuilt sale's gains row matches its own relief.
  const g = emptyFake();
  stage(g, prefix("2"));
  const st2 = suffix("70", [{ date: D1, price: "10" }]);
  assert.equal(storedTwinSale(g, st2, D1), id);
  const rep2 = check(run(g, st2));
  assert.deepEqual([result(rep2, "C9").status, codes(rep2, "C9")], ["pass", []]);
});

test("round 9, Codex 1: a stored sale's relief before `from` adds no budget units", () => {
  // Codex's: 16/11 buys four ETF shares and sells one; 17/11 sells another. C9's work is the suffix's
  // alone: 1 row and 1 relief read, the sale matching (2 items, 1 window, 1 candidate) and the rows
  // inside its predicate (2 items, 1 window, 1 candidate): 10 units (11 when the stored relief counted).
  const f = emptyFake();
  stage(f, csvDrop({
    from: D1, to: D1, trades: [{ date: D1, qty: "4", price: "10" }, sell10(D1)],
    rows: [START[0], { kind: "buy", date: D1, amount: "40", balance: "60" }, { kind: "sell", date: D1, amount: "10", balance: "70" }],
    lots: [{ date: D1, qty: "3", price: "10" }], gains: [gain10(D1)],
  }));
  const st = csvDrop({ from: D2, to: D2, trades: [sell10(D2)], opening: "70", rows: [{ kind: "sell", date: D2, amount: "10", balance: "80" }], lots: [{ date: D1, qty: "2", price: "10" }], gains: [gain10(D2)] });
  const r = run(f, st);
  assert.ok(fifoReplay(r.analysis.replay).disposals.some((d) => d.saleOrigin === "stored"));
  const rep = checkDrop({ statement: st, built: r.built, analysis: r.analysis, account: ACCOUNT, matchingBudget: 10 });
  assert.deepEqual([rep.importable, rep.matchingWork.C9], [true, 10], failingOf(rep));
});

test("round 9, Codex 2: an oversold stored sale is cited by its record ID even when a rebuilt sale shares it", () => {
  // Two ETF shares; the stored twin moved before inception (13/11) is oversold, the rebuilt one isn't.
  const f = emptyFake();
  stage(f, prefix("2"));
  const st = suffix("70", [{ date: D1, price: "10" }]);
  const id = storedTwinSale(f, st, D0);
  const rep = check(run(f, st));
  assert.deepEqual(result(rep, "C7").findings.filter((x) => x.code === "oversold").map((x) => [x.at, x.recordIds]), [[[], [id]]]);
  // The disposals carry both origins.
  const fifo = fifoReplay(run(f, st).analysis.replay);
  assert.deepEqual([fifo.oversold, fifo.disposals.map((d) => [d.saleOrigin, d.lotOrigin])], [[{ recordId: id, origin: "stored", relieved: [] }], [["rebuilt", "stored"]]]);
});

test("round 9, Codex 3: an opening-only drop's replay-cash names the committed close it booked, by its date, the Opening Balance as context", () => {
  // 16/11 closes at ₹89.90 (a ₹10.095 buy booked at ₹10.10); 17/11 prints the Opening Balance ₹89.91,
  // C5's half paisa the other way. The pending buy's Settlement Amount ₹15.55 (₹15.5165 + ₹0.01 STT
  // is ₹15.5265): the booked ₹89.90 gives ₹0.0235 off, past ₹0.015; the printed ₹89.91 would give ₹0.0135.
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10.095" }], rows: [START[0], { kind: "buy", date: D1, amount: "10.10", balance: "89.90" }] }));
  const st = csvDrop({ from: D2, to: D2, trades: [{ date: D2, settle: D4, price: "15.5165", stt: "0.01", settlement: "15.55" }], rows: [], opening: "89.91", lots: [{ date: D1, price: "10.095" }, { date: D2, price: "15.5165" }], appraisal: { cash: "89.91", recPayable: "-15.55" } });
  const r = run(f, st);
  assert.equal(r.analysis.rounding.computed && r.analysis.rounding.settledAtTo.toString(), "89.9");
  const rep = check(r);
  assert.deepEqual(failing(rep), ["C4", "C6"]);
  const cash = result(rep, "C6").findings.find((x) => x.code === "replay-cash")!;
  assert.deepEqual([cash.at[0], cash.dates], [{ file: 2, report: "bankBook", ...pick(st.sources.opening!) }, [D1]]);
});

test("round 9, Codex 4: a carried buy printed −₹10.02, booked −₹10.01, against Cash Rec/Payable −₹10.03: C6 passes, importable", () => {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, settle: D3, price: "10", stt: "0.01", settlement: "10.02" }], rows: [START[0]], appraisal: { cash: "100", recPayable: "-10.02" } }));
  const st = csvDrop({
    from: D2, to: D2, trades: [{ date: D2, price: "1" }], rows: [{ kind: "buy", date: D2, amount: "1", balance: "99" }], opening: "100",
    lots: [{ date: D1, price: "10" }, { date: D2, price: "1" }], appraisal: { cash: "99", recPayable: "-10.03" },
  });
  const rep = check(run(f, st));
  assert.deepEqual([failing(rep), rep.importable], [[], true], failingOf(rep));
});

test("round 9, Codex 5: a Capital Register row with no credit and a ₹1 Debit fails C10 alone, at that row", () => {
  const names = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"];
  const texts = names.map((n) => read(`s01-inception/${n}.csv`));
  texts[5] = texts[5].replace("Total,,,Closing Balance", 'Cash Deposits,18/11/2026,18/11/2026,FUNDS FROM CLIENT,0.00,1.00,"12,499.00",0.00,1.00,"12,499.00"\nTotal,,,Closing Balance');
  const d = readDrop(texts);
  assert.deepEqual(d.problems, []);
  const added = d.statement!.capitalFlows!.find((x) => x.debit.eq(D("1")))!;
  const rep = check(run(emptyFake(), d.statement!));
  assert.deepEqual([failing(rep), result(rep, "C10").findings.map((x) => [x.code, x.at])], [["C10"], [["capital-debit", [{ file: 6, report: "capitalRegister", ...pick(added.source) }]]]]);
});

test("round 9, Codex 6: s09's SR0102 renamed `SR0101 ` (a trailing space) stays its own group; C9 passes", () => {
  const cg = read("s09-same-day-lots/capital-gain-loss.csv").split(",SR0102,").join(",SR0101 ,");
  const d = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-register"].map((n) => read(`s09-same-day-lots/${n}.csv`)).concat(cg));
  assert.deepEqual(d.problems, []);
  assert.ok(d.statement!.realised.some((g) => g.saleRef === "SR0101 "));
  const rep = check(run(emptyFake(), d.statement!));
  assert.deepEqual([result(rep, "C9").status, codes(rep, "C9")], ["pass", []]);
});

test("round 9, Codex 7: s09's Bank Total with only its Dep/With's sign flipped fails C5 alone at that column", () => {
  const names = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "capital-register"];
  const texts = names.map((n) => read(`s09-same-day-lots/${n}.csv`));
  const bankTotal = 'Bank Total ,,,,,,,,,,-241.60,0.00,4.84,"5,000.00","4,753.56",,,,';
  assert.ok(texts[1].includes(bankTotal));
  texts[1] = texts[1].replace(bankTotal, 'Bank Total ,,,,,,,,,,-241.60,0.00,4.84,"-5,000.00","4,753.56",,,,');
  const d = readDrop(texts);
  assert.deepEqual(d.problems, []);
  const rep = check(run(emptyFake(), d.statement!));
  assert.deepEqual([failing(rep), codes(rep, "C5"), result(rep, "C5").findings[0].at.map((a) => a.column)], [["C5"], ["footers"], [14]]);
});

test("round 9, Codex 8: an interrupted first import with a corrupted digest, re-dropped with a zero Opening Balance row, fails C3 and C2", () => {
  const f = emptyFake();
  const first = csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] });
  stage(f, first, TZ, true);
  assert.equal(f.record!.to, null);
  f.record = { ...f.record!, digest: "0".repeat(64) };
  const again = csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }], opening: "0" });
  const rep = check(run(f, again));
  assert.deepEqual(failing(rep), ["C2", "C3"], failingOf(rep));
});

test("round 9, Codex 9: a prefix ending on a quiet day, the next drop starting on it: C11 compares it and passes", () => {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D2, trades: [{ date: D1, qty: "4", price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "40", balance: "60" }] }));
  const st = csvDrop({ from: D2, to: D4, trades: [sell10(D4)], opening: "60", rows: [{ kind: "sell", date: D4, amount: "10", balance: "70" }], lots: [{ date: D1, qty: "3", price: "10" }], gains: [gain10(D4)] });
  const rep = check(run(f, st));
  assert.deepEqual([rep.importable, result(rep, "C11").status], [true, "pass"], failingOf(rep));
});

test("round 9, Codex 10: s02 overlapping a committed day, with a rounding on a date Pacific/Apia skipped: C11 isn't evaluated, skipped-local-time reported apart", () => {
  // Apia skipped 30/12/2011: the fixtures' dates moved so a rounding falls on it.
  const dates = new Map([["16/11/2026", "26/12/2011"], ["17/11/2026", "27/12/2011"], ["18/11/2026", "28/12/2011"], ["19/11/2026", "29/12/2011"], ["20/11/2026", "30/12/2011"], ["23/11/2026", "31/12/2011"], ["24/11/2026", "01/01/2012"], ["25/11/2026", "02/01/2012"]]);
  const remap = (dir: string, names: string[]) => {
    const d = readDrop(names.map((n) => read(`${dir}/${n}.csv`).replace(/\d{2}\/\d{2}\/\d{4}/g, (x) => dates.get(x) ?? x)));
    assert.deepEqual(d.problems, []);
    return d.statement!;
  };
  const f = emptyFake();
  stage(f, remap("s01-inception", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"]), "Pacific/Apia");
  const rep = check(run(f, remap("s02-overlap", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"]), "Pacific/Apia"));
  assert.deepEqual([rep.other.map((x) => x.code), result(rep, "C11").status], [["skipped-local-time"], "not-evaluated"]);
});

test("round 9, agy 1: a holder a path empties isn't charged when a later search visits its class", () => {
  // B fits classes 1 and 2, A and C only 1 (one item each). Greedy: B takes 1. A's path moves B to 2
  // and takes 1, emptying B's hold on 1. C's search then visits 1's holders: A alone.
  // 5 items; greedy 3 windows + 3 candidates; A's search 2 windows + 4 candidates + 1 holder; C's
  // search 2 windows + 4 candidates + 1 holder: 25 (26 if B's emptied hold were still counted).
  const w = new Work(100);
  const a = assign(["B", "A", "C"], [1, 2], { keyL: () => "", keyR: () => "", viewL: (l) => l, viewR: (r) => r, ok: (l, r) => r === 1 || l === "B", work: w });
  assert.deepEqual([w.used, a.pairs.map((p) => [p.left, p.right, p.ok]), a.left], [25, [["A", 1, true], ["B", 2, true]], ["C"]]);
});

test("round 9, Codex 2: a stored pending trade sharing a rebuilt trade's record ID is read as the stored one in C6", () => {
  // The carried-in pending buy (printed −₹10.02) stored under the record ID of the suffix's own ₹1 buy.
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, settle: D3, price: "10", stt: "0.01", settlement: "10.02" }], rows: [START[0]], appraisal: { cash: "100", recPayable: "-10.02" } }));
  const st = csvDrop({
    from: D2, to: D2, trades: [{ date: D2, price: "1" }], rows: [{ kind: "buy", date: D2, amount: "1", balance: "99" }], opening: "100",
    lots: [{ date: D1, price: "10" }, { date: D2, price: "1" }], appraisal: { cash: "99", recPayable: "-10.02" },
  });
  const id = run(f, st).analysis.replay.find((x) => x.origin === "rebuilt" && x.type === "BUY")!.recordId;
  const pending = f.activities.findIndex((x) => x.activityType === "BUY");
  f.activities[pending] = { ...f.activities[pending], recordId: id };
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const r = run(f, st);
  assert.deepEqual(r.analysis.pendingAtTo.map((p) => [p.origin, p.recordId]), [["stored", id]]);
  const rep = check(r);
  assert.deepEqual([result(rep, "C6").status, codes(rep, "C6")], ["pass", []]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 10

/** s01's files, edited, read back. */
function s01Edited(edit: (texts: string[]) => void): Statement {
  const texts = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((n) => read(`s01-inception/${n}.csv`));
  edit(texts);
  const d = readDrop(texts);
  assert.deepEqual(d.problems, []);
  return d.statement!;
}

test("round 10, Codex 1: a new sale sharing its record ID with a stored sale before `from` fails C11 (its local date), so it's never taken as imported", () => {
  const f = emptyFake();
  stage(f, prefix("2"));
  const st = suffix("70", []);
  const id = storedTwinSale(f, st, D1);
  const r = run(f, st);
  // Without the check, the sale counted as imported (by its record ID): only the rounding went out,
  // and the read-back refused the checkpoint. Now C11 refuses the drop before anything is staged.
  assert.deepEqual(r.analysis.alreadyImported.map((i) => r.analysis.plan[i].row.sourceRecordId), [id]);
  assert.ok(r.analysis.refusals.some((x) => x.code === "overlap"));
  assert.throws(() => recordWithBatch(r.analysis, f.record, "unused"), /a refused drop writes nothing/);
  assert.deepEqual([r.analysis.overlap.applicable, r.analysis.overlap.differing.map((d) => [d.recordId, d.fields])], [true, [[id, ["localDate"]]]]);
  const rep = check(r);
  assert.deepEqual([rep.importable, result(rep, "C11").status, result(rep, "C11").findings.map((x) => [x.code, x.recordIds])], [false, "fail", [["overlap-differs", [id]]]]);
});

test("round 10, Codex 2: two stored pending buys sharing a record ID, printed −₹10.01 and −₹10.03, each count their own: C6 passes at −₹20.04; C11 reports the duplicate", () => {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "5" }], rows: [START[0], { kind: "buy", date: D1, amount: "5", balance: "95" }] }));
  const mid = csvDrop({
    from: D2, to: D2, trades: [{ date: D2, settle: "2026-11-20", price: "10.01", stt: "0.01", settlement: "10.01" }], rows: [], opening: "95",
    lots: [{ date: D1, price: "5" }, { date: D2, price: "10.01" }], appraisal: { cash: "95", recPayable: "-10.01" },
  });
  const m = run(f, mid);
  assert.ok(check(m).importable);
  const rows = m.analysis.toSend.map((i) => storedFromPlan(m.analysis.plan[i]));
  importInto(f, m.analysis, rows, { crash: true });
  // The interrupted batch's buy saved twice, the second printed −₹10.03.
  f.activities.push(...rows.filter((a) => a.activityType === "BUY").map((a) => ({ ...a, metadata: { ...a.metadata, settlementAmount: "-10.03" } })));
  const end = csvDrop({
    from: D4, to: D4, trades: [{ date: D4, price: "1" }], opening: "95", rows: [{ kind: "buy", date: D4, amount: "1", balance: "94" }],
    lots: [{ date: D1, price: "5" }, { date: D2, price: "10.01" }, { date: D2, price: "10.01" }, { date: D4, price: "1" }], appraisal: { cash: "94", recPayable: "-20.04" },
  });
  const r = run(f, end);
  assert.deepEqual(r.analysis.pendingAtTo.map((p) => p.settlementAmount.toString()).sort(), ["-10.01", "-10.03"]);
  const rep = check(r);
  assert.ok(codes(rep, "C11").includes("overlap-duplicate"));
  assert.deepEqual([result(rep, "C6").status, codes(rep, "C6")], ["pass", []]);
});

test("round 10, Codex 3: an opening-only replay-cash names the checkpoint's last committed date even when that date's key is missing", () => {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10.095" }], rows: [START[0], { kind: "buy", date: D1, amount: "10.10", balance: "89.90" }] }));
  delete f.storage[intervalKey(f.accountId, f.record!.generation, D1)];
  const st = csvDrop({
    from: D2, to: D2, trades: [{ date: D2, settle: D4, price: "15.5165", stt: "0.01", settlement: "15.55" }], rows: [], opening: "89.91",
    lots: [{ date: D1, price: "10.095" }, { date: D2, price: "15.5165" }], appraisal: { cash: "89.91", recPayable: "-15.55" },
  });
  const r = run(f, st);
  assert.equal(r.analysis.rounding.computed && r.analysis.rounding.settledAtTo.toString(), "89.9");
  assert.equal(r.analysis.lastCommittedDate, D1);
  const rep = check(r);
  assert.ok(codes(rep, "C5").includes("interval-missing"));
  assert.deepEqual(result(rep, "C6").findings.find((x) => x.code === "replay-cash")?.dates, [D1]);
});

test("round 10, Codex 4 and agy 2: a stored sale's same-day relief puts no order note on a rebuilt sale sharing its record ID (two securities)", () => {
  // The stored twin sells an IND share bought the same day (16/11); the rebuilt ETF sale relieves a
  // 16/11 lot on 17/11, its gain printed ₹1 wrong so C9 has findings to note.
  const f = emptyFake();
  stage(f, prefix("2"));
  const st = csvDrop({ from: D2, to: D2, trades: [sell10(D2)], opening: "70", rows: [{ kind: "sell", date: D2, amount: "10", balance: "80" }], lots: [{ date: D1, price: "10" }], gains: [{ ...gain10(D2), gain: "1" }] });
  const id = run(f, st).analysis.replay.find((a) => a.origin === "rebuilt" && a.type === "SELL")!.recordId;
  const buy = f.activities.find((a) => a.activityType === "BUY" && a.assetId === "asset-exind")!;
  f.activities.push({ ...buy, recordId: id, activityType: "SELL", instant: `${D1}T09:00:00+00:00`, quantity: D("1"), amount: D("10") });
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const r = run(f, st);
  assert.deepEqual(fifoReplay(r.analysis.replay).disposals.map((d) => [d.holding, d.saleOrigin, d.saleDate, d.purchaseDate]), [[IND, "stored", D1, D1], [ETF, "rebuilt", D2, D1]]);
  const c9 = result(check(r), "C9");
  assert.equal(c9.status, "fail");
  assert.ok(c9.findings.every((x) => x.note === undefined), JSON.stringify(c9.findings));
});

test("round 10, Codex 5: s01's Bank Total with only its Expenses' sign flipped fails C5 alone, at column 13", () => {
  const st = s01Edited((t) => { t[1] = t[1].replace('0.00,4.90,"12,500.00"', '0.00,-4.90,"12,500.00"'); });
  assert.ok(st.footers.bankTotal.expenses.sign() < 0 && st.footers.grandTotal.expenses.sign() > 0);
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), codes(rep, "C5"), result(rep, "C5").findings[0].at.map((a) => a.column)], [["C5"], ["footers"], [13]]);
});

test("round 10, Codex 6: a pending sale printed with a ₹0.00 Settlement Amount and no Appraisal fails C6 alone (appraisal-missing)", () => {
  // ₹0.01 proceeds less ₹0.01 STT: ₹0.00, still a pending trade.
  const st = csvDrop({
    from: D1, to: D1, trades: [{ date: D1, qty: "2", price: "5" }, { date: D1, settle: D2, side: "Sell", price: "0.01", stt: "0.01", settlement: "0" }],
    rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }], lots: [{ date: D1, price: "5" }],
    gains: [{ ...gain10(D1), saleAmount: "0.01", purchaseAmount: "5", gain: "-4.99" }],
  });
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), codes(rep, "C6")], [["C6"], ["appraisal-missing"]]);
});

test("round 10, Codex 7: a two-relief sale with exact gains ₹0.01 and ₹0.00 printed ₹0.00 and −₹0.01 fails C9 alone on its totals", () => {
  // Each row within ₹0.01; the signed totals ₹0.02 apart, past ₹0.015.
  const st = csvDrop({
    from: D1, to: D2, trades: [{ date: D1, price: "10" }, { date: D1, price: "10.01" }, { date: D1, sec: "IND", price: "1" }, { date: D2, side: "Sell", qty: "2", price: "10.01" }],
    rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }, { kind: "buy", date: D1, amount: "10.01", balance: "79.99" }, { kind: "buy", date: D1, sec: "IND", amount: "1", balance: "78.99" }, { kind: "sell", date: D2, amount: "20.02", balance: "99.01" }],
    lots: [{ date: D1, sec: "IND", price: "1" }],
    gains: [{ ...gain10(D2), saleAmount: "10.01" }, { ...gain10(D2), saleAmount: "10.01", purchaseAmount: "10.01", gain: "-0.01" }],
  });
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), codes(rep, "C9")], [["C9"], ["gains-sale-totals"]]);
});

test("round 10, Codex 8: s01's first gains row printing Purchase Quantity 6 (not 7) parses, and fails C9 alone (gains-row-quantity)", () => {
  const st = s01Edited((t) => { t[3] = t[3].replace(",16/11/2026,7,100.1883", ",16/11/2026,6,100.1883"); });
  assert.equal(st.realised[0].purchaseQuantity.toString(), "6");
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), codes(rep, "C9")], [["C9"], ["gains-row-quantity"]]);
});

test("round 10, Codex 9: s01's second Register credit with Tran Date 17/11 and Set Date 18/11 matches by Set Date: C10 passes, importable", () => {
  const st = s01Edited((t) => { t[5] = t[5].replace("Cash Deposits,18/11/2026,18/11/2026", "Cash Deposits,17/11/2026,18/11/2026"); });
  assert.deepEqual(st.capitalFlows!.map((x) => [x.tranDate, x.setDate]), [[D1, D1], [D2, D4]]);
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), rep.importable], [[], true]);
});

test("round 10, agy 1: an unrounded full-scope drop against a staged batch sharing only `from`, or only `to`, reports open-batch", () => {
  const st = s01Edited((t) => { t[1] = read("s11-ledger-precision/a-prices/bank-book.csv"); });
  for (const period of [{ from: D1, to: D4 }, { from: D2, to: D3 }]) {
    const f = afterS01();
    f.record = { ...f.record!, batch: { ...period, planHash: "made-up" } };
    const r = run(f, st);
    assert.deepEqual([r.analysis.scope, r.analysis.rounding.computed, r.analysis.batch.kind], ["full", false, "other"]);
    assert.deepEqual(codes(check(r), "C3"), ["open-batch"], JSON.stringify(period));
  }
});

test("round 10, Codex 3: the last committed date is the checkpoint's latest listed one before `from`, not the first, not `from` itself", () => {
  // s01 lists 16/11 to 19/11; s02 starts on 19/11 (a committed day): its booked close is 18/11's.
  const f = afterS01();
  assert.deepEqual(f.record!.intervalDates, ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"]);
  const s02 = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"].map((n) => read(`s02-overlap/${n}.csv`))).statement!;
  assert.equal(run(f, s02).analysis.lastCommittedDate, "2026-11-18");
  // Nothing committed: none.
  assert.equal(s01().analysis.lastCommittedDate, undefined);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 11

test("round 11, Codex 1 and agy 1: round 10's sale collision under a timezone mismatch, or an incomplete pairing: C11 isn't evaluated", () => {
  const f = emptyFake();
  stage(f, prefix("2"));
  const st = suffix("70", []);
  storedTwinSale(f, st, D1);
  // The identity stop: another timezone.
  const tz = run(f, st, "UTC");
  assert.deepEqual([tz.analysis.scope, tz.analysis.overlap.applicable, result(check(tz), "C11").status], ["identity", true, "not-evaluated"]);
  // No roundings: the sale's Bank Book row ₹0.50 off, so it pairs with nothing.
  const off = csvDrop({ from: D2, to: D2, trades: [sell10(D2)], opening: "70", rows: [{ kind: "sell", date: D2, amount: "10.50", balance: "80.50" }], lots: [{ sec: "IND", date: D1, price: "10" }], gains: [gain10(D2)] });
  const r = run(f, off);
  assert.deepEqual([r.analysis.scope, r.analysis.rounding.computed, r.analysis.overlap.applicable, result(check(r), "C11").status], ["full", false, true, "not-evaluated"]);
  // Without the collision, both are not-applicable (the prefix ends before `from`).
  const g = emptyFake();
  stage(g, prefix("2"));
  assert.equal(result(check(run(g, st, "UTC")), "C11").status, "not-applicable");
  assert.equal(result(check(run(g, off)), "C11").status, "not-applicable");
});

test("round 11, Codex 2: a committed deposit, STT fee or rounding before `from` under a suffix row's record ID fails C11 alone; the drop can't be staged", () => {
  // 16/11: ₹100 in, a ₹10.095 buy with ₹0.01 STT (printed ₹10.10: a rounding). 17/11 the same with ₹50 in.
  const day = (d: string, opening: string | undefined, dep: string, close: number) => csvDrop({
    from: d, to: d, trades: [{ date: d, price: "10.095", stt: "0.01" }], ...(opening ? { opening } : {}),
    rows: [{ kind: "dep", date: d, amount: dep, balance: (close + 10.11).toFixed(2) }, { kind: "buy", date: d, amount: "10.10", balance: (close + 0.01).toFixed(2) }, { kind: "stt", date: d, amount: "0.01", balance: close.toFixed(2) }],
    lots: d === D1 ? [{ date: D1, price: "10.095" }] : [{ date: D1, price: "10.095" }, { date: D2, price: "10.095" }],
  });
  const first = day(D1, undefined, "100", 89.89);
  const next = day(D2, "89.89", "50", 129.78);
  for (const role of ["deposit", "stt", "rounding"] as const) {
    const f = emptyFake();
    const a = run(f, first).analysis;
    stage(f, first);
    const r0 = run(f, next);
    assert.deepEqual([check(r0).importable, result(check(r0), "C11").status], [true, "not-applicable"], role);
    const committedId = a.plan.find((p) => p.role === role)!.row.sourceRecordId;
    const nextId = r0.analysis.plan.find((p) => p.role === role)!.row.sourceRecordId;
    f.activities = f.activities.map((x) => (x.recordId === committedId ? { ...x, recordId: nextId } : x));
    f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
    const r = run(f, next);
    const rep = check(r);
    assert.deepEqual([failing(rep), result(rep, "C11").findings.map((x) => [x.code, x.recordIds])], [["C11"], [["overlap-differs", [nextId]]]], role);
    assert.throws(() => recordWithBatch(r.analysis, f.record, "unused"), /a refused drop writes nothing/, role);
  }
});

test("round 11, Codex 3 and agy 2: a recovered first batch whose saved sale moved before `from` lists it once in C11", () => {
  // The first import (16/11–17/11) crashed after saving every row; its 17/11 sale then dated 13/11,
  // and left a draft so the cash history before `from` (and so the plan, and its hash) is unchanged.
  const f = emptyFake();
  const st = csvDrop({
    from: D1, to: D2, trades: [BUY2, sell10(D2)], rows: [...START, { kind: "sell", date: D2, amount: "10", balance: "90" }],
    lots: [{ date: D1, price: "10" }], gains: [gain10(D2)],
  });
  const a = run(f, st).analysis;
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])), { crash: true });
  assert.equal(f.record!.to, null);
  const sale = f.activities.find((x) => x.activityType === "SELL")!;
  f.activities = f.activities.map((x) => (x === sale ? { ...x, localDate: D0, instant: `${D0}T09:00:00+00:00`, status: "DRAFT" } : x));
  const r = run(f, st);
  assert.equal(r.analysis.batch.kind, "recovery", JSON.stringify([r.analysis.refusals, r.analysis.rounding.computed, r.analysis.batch]));
  assert.deepEqual(r.analysis.overlap.differing.filter((d) => d.recordId === sale.recordId).length, 1);
  assert.deepEqual(result(check(r), "C11").findings.find((x) => x.code === "overlap-differs")!.recordIds.filter((x) => x === sale.recordId), [sale.recordId]);
});

test("round 11, Codex 4: a ledger date staged after the checkpoint isn't the committed close an opening-only drop books", () => {
  // 16/11 committed at ₹89.90; a batch for 17/11 staged (its key listed, uncommitted); then 18/11,
  // opening-only, with the replay-cash case of round 9.
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10.095" }], rows: [START[0], { kind: "buy", date: D1, amount: "10.10", balance: "89.90" }] }));
  const staged = csvDrop({ from: D2, to: D2, trades: [{ date: D2, price: "1" }], opening: "89.90", rows: [{ kind: "buy", date: D2, amount: "1", balance: "88.90" }], lots: [{ date: D1, price: "10.095" }, { date: D2, price: "1" }] });
  const sa = run(f, staged).analysis;
  importInto(f, sa, [], { crash: true });
  assert.deepEqual([f.record!.to, f.record!.intervalDates], [D1, [D1, D2]]);
  const st = csvDrop({
    from: D4, to: D4, trades: [{ date: D4, settle: "2026-11-20", price: "15.5165", stt: "0.01", settlement: "15.55" }], rows: [], opening: "89.91",
    lots: [{ date: D1, price: "10.095" }, { date: D4, price: "15.5165" }], appraisal: { cash: "89.91", recPayable: "-15.55" },
  });
  const r = run(f, st);
  assert.equal(r.analysis.lastCommittedDate, D1);
  const cash = result(check(r), "C6").findings.find((x) => x.code === "replay-cash");
  assert.deepEqual(cash?.dates, [D1]);
});

test("round 11, Codex 3: a saved, uncommitted row between the checkpoint and a later `from` is the after-`to` rule's alone, not listed as differing too", () => {
  // 16/11 committed; 17/11's batch saved its rows and crashed; a drop of 18/11 (a gap) builds a row
  // under the ID of one of those saved rows.
  const f = emptyFake();
  stage(f, prefix("2"));
  const mid = csvDrop({ from: D2, to: D2, trades: [{ date: D2, price: "1" }], opening: "70", rows: [{ kind: "buy", date: D2, amount: "1", balance: "69" }], lots: [{ sec: "IND", date: D1, price: "10" }, { date: D1, qty: "2", price: "10" }, { date: D2, price: "1" }] });
  const ma = run(f, mid).analysis;
  importInto(f, ma, ma.toSend.map((i) => storedFromPlan(ma.plan[i])), { crash: true });
  const later = csvDrop({ from: D4, to: D4, trades: [{ date: D4, price: "1" }], opening: "69", rows: [{ kind: "buy", date: D4, amount: "1", balance: "68" }], lots: [{ sec: "IND", date: D1, price: "10" }, { date: D1, qty: "2", price: "10" }, { date: D2, price: "1" }, { date: D4, price: "1" }] });
  const laterId = run(f, later).analysis.plan.find((p) => p.role === "trade")!.row.sourceRecordId;
  const saved = f.activities.find((x) => x.localDate === D2 && x.activityType === "BUY")!;
  f.activities = f.activities.map((x) => (x === saved ? { ...x, recordId: laterId } : x));
  const r = run(f, later);
  assert.equal(r.analysis.rounding.computed, true, JSON.stringify(r.analysis.refusals));
  assert.deepEqual([r.analysis.overlap.afterToUnexplained.includes(laterId), r.analysis.overlap.differing.map((d) => d.recordId)], [true, []]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 12

test("round 12, Codex 1: a pending 0.001-share buy at ₹5 prints Total Cost ₹0.00 (₹0.005, half-even): it parses, and the drop is importable", () => {
  const st = csvDrop({
    from: D1, to: D1, trades: [{ date: D1, settle: D2, qty: "0.001", price: "5" }], rows: [START[0]], appraisal: { cash: "100", recPayable: "0" },
  });
  assert.deepEqual(st.openLots.map((l) => [l.quantity.toString(), l.unitCost.toString(), l.totalCost.toString()]), [["0.001", "5", "0"]]);
  assert.equal(st.trades[0].settlementAmount.toString(), "0");
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), rep.importable], [[], true], failingOf(rep));
  // A negative Total Cost is still refused, and a zero unit cost.
  const texts = csvTexts({ from: D1, to: D1, trades: [{ date: D1, settle: D2, qty: "0.001", price: "5" }], rows: [START[0]] });
  for (const [from, to] of [[",5.0000,0.00,", ",5.0000,-0.01,"], [",5.0000,0.00,", ",0.0000,0.00,"]]) {
    const t = [...texts];
    t[2] = t[2].replace(from, to);
    assert.ok(t[2] !== texts[2]);
    assert.deepEqual(readDrop(t).problems.map((p) => p.code), ["row-shape"], to);
  }
});

test("round 12, Codex 2: a committed deposit or STT row sharing a rebuilt ID, under a timezone mismatch or an incomplete pairing: C11 isn't evaluated", () => {
  const day = (d: string, opening: string | undefined, dep: string, close: number, buyRow = "10.10") => csvDrop({
    from: d, to: d, trades: [{ date: d, price: "10.095", stt: "0.01" }], ...(opening ? { opening } : {}),
    rows: [{ kind: "dep", date: d, amount: dep, balance: (close + 10.11).toFixed(2) }, { kind: "buy", date: d, amount: buyRow, balance: (close + 10.11 - Number(buyRow)).toFixed(2) }, { kind: "stt", date: d, amount: "0.01", balance: (close + 10.10 - Number(buyRow)).toFixed(2) }],
    lots: d === D1 ? [{ date: D1, price: "10.095" }] : [{ date: D1, price: "10.095" }, { date: D2, price: "10.095" }],
  });
  const first = day(D1, undefined, "100", 89.89);
  const next = day(D2, "89.89", "50", 129.78);
  // The buy's row ₹0.50 off: nothing pairs it, so there are no roundings.
  const unpaired = day(D2, "89.89", "50", 129.78, "10.60");
  for (const role of ["deposit", "stt"] as const) {
    const f = emptyFake();
    const a = run(f, first).analysis;
    stage(f, first);
    const nextId = run(f, next).analysis.plan.find((p) => p.role === role)!.row.sourceRecordId;
    const committedId = a.plan.find((p) => p.role === role)!.row.sourceRecordId;
    f.activities = f.activities.map((x) => (x.recordId === committedId ? { ...x, recordId: nextId } : x));
    f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
    const tz = run(f, next, "UTC");
    const off = run(f, unpaired);
    assert.deepEqual([tz.analysis.scope, result(check(tz), "C11").status], ["identity", "not-evaluated"], role);
    assert.deepEqual([off.analysis.rounding.computed, result(check(off), "C11").status], [false, "not-evaluated"], role);
  }
});

test("round 12, Codex 3: two stored pending buys sharing an ID, each booked −₹10.01 and printed −₹10.02: C6 passes within two entries' tolerance; C11 reports the duplicate", () => {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "5" }], rows: [START[0], { kind: "buy", date: D1, amount: "5", balance: "95" }] }));
  const mid = csvDrop({
    from: D2, to: D2, trades: [{ date: D2, settle: "2026-11-20", price: "10", stt: "0.01", settlement: "10.02" }], rows: [], opening: "95",
    lots: [{ date: D1, price: "5" }, { date: D2, price: "10" }], appraisal: { cash: "95", recPayable: "-10.02" },
  });
  const m = run(f, mid);
  assert.ok(check(m).importable, failingOf(check(m)));
  const rows = m.analysis.toSend.map((i) => storedFromPlan(m.analysis.plan[i]));
  importInto(f, m.analysis, rows, { crash: true });
  f.activities.push(...rows.filter((a) => a.activityType === "BUY"));
  const end = csvDrop({
    from: D4, to: D4, trades: [{ date: D4, price: "1" }], opening: "95", rows: [{ kind: "buy", date: D4, amount: "1", balance: "94" }],
    lots: [{ date: D1, price: "5" }, { date: D2, price: "10" }, { date: D2, price: "10" }, { date: D4, price: "1" }], appraisal: { cash: "94", recPayable: "-20.04" },
  });
  const r = run(f, end);
  // The replay books −₹20.02; printed −₹20.04: ₹0.02 off, within ₹0.01 × 2 + ₹0.005.
  const buyId = rows.find((a) => a.activityType === "BUY")!.recordId;
  assert.deepEqual(r.analysis.pendingAtTo.map((p) => [p.origin, p.recordId, p.settlementAmount.toString()]), [["stored", buyId, "-10.02"], ["stored", buyId, "-10.02"]]);
  const rep = check(r);
  assert.ok(codes(rep, "C11").includes("overlap-duplicate"));
  assert.deepEqual([result(rep, "C6").status, codes(rep, "C6")], ["pass", []]);
});

test("round 12, Codex 4: two pending buys of ₹1 and ₹1.02 and a pending sale netting ₹0.00, the Appraisal printing −₹2.00: all three count, C6 passes", () => {
  // Printed −₹2.02; ₹0.02 off is within ₹0.005 × 3 + ₹0.005, not × 2. (Two ₹1 buys of one day
  // of the ETF, settling apart from its settled buy, couldn't be ordered: so INDUSTRIES.)
  const st = csvDrop({
    from: D1, to: D1,
    trades: [{ date: D1, qty: "2", price: "5" }, { date: D1, settle: D2, side: "Sell", price: "0.01", stt: "0.01", settlement: "0" }, { sec: "IND", date: D1, settle: D2, price: "1" }, { sec: "IND", date: D1, settle: D2, price: "1.02" }],
    rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }], lots: [{ date: D1, price: "5" }, { sec: "IND", date: D1, price: "1" }, { sec: "IND", date: D1, price: "1.02" }],
    gains: [{ ...gain10(D1), saleAmount: "0.01", purchaseAmount: "5", gain: "-4.99" }], appraisal: { cash: "90", recPayable: "-2.00" },
  });
  const r = run(emptyFake(), st);
  assert.equal(r.analysis.pendingAtTo.length, 3);
  const rep = check(r);
  assert.deepEqual([result(rep, "C6").status, codes(rep, "C6")], ["pass", []], failingOf(rep));
});

test("round 12, Codex 5: one lot at ₹10.00 under a group total of ₹9.99 passes C1; ₹9.98 fails it (the quantity unchanged)", () => {
  const texts = csvTexts({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] });
  const total = "Shares-Equity ETF Total,,,1.000,,10.00,";
  assert.ok(texts[2].includes(total));
  const at = (cost: string) => {
    const t = [...texts];
    t[2] = t[2].replace(total, `Shares-Equity ETF Total,,,1.000,,${cost},`);
    return readDrop(t);
  };
  assert.deepEqual(at("9.99").problems, []);
  assert.ok(check(run(emptyFake(), at("9.99").statement!)).importable);
  const bad = at("9.98");
  assert.deepEqual([bad.problems.map((p) => [p.code, p.check]), problemReport(bad.problems).checks[0].status], [[["group-total", "C1"]], "fail"]);
});

test("round 12, Codex 6, 7 and 8: a Register from a day early, a buy after `to`, a deposit set before `from`: each C2, at its file or row", () => {
  // The Capital Register's period from 15/11.
  const s01texts = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((n) => read(`s01-inception/${n}.csv`));
  s01texts[5] = s01texts[5].replace("From 16/11/2026 to 19/11/2026", "From 15/11/2026 to 19/11/2026");
  const register = readDrop(s01texts);
  assert.deepEqual(register.problems.map((p) => [p.code, p.check, p.report]), [["period-differs", "C2", "capitalRegister"]]);
  assert.deepEqual(codes(problemReport(register.problems), "C2"), ["period-differs"]);
  // A buy on 17/11 in a 16/11 drop (settling 19/11, unsettled).
  const late = readDrop(csvTexts({
    from: D1, to: D1, trades: [{ date: D1, price: "10" }, { date: D2, settle: D3, qty: "0.001", price: "1" }],
    rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }], lots: [{ date: D1, price: "10" }],
  }));
  assert.deepEqual(late.problems.map((p) => [p.code, p.check, p.report]), [["trade-date-outside", "C2", "transactionStatement"]]);
  // A deposit set on 13/11 in a drop from 16/11.
  const early = readDrop(csvTexts({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [{ kind: "dep", date: D0, amount: "100", balance: "100" }, { kind: "buy", date: D1, amount: "10", balance: "90" }] }));
  // At the deposit: the Bank Book's first detail row (record 7, after the title records and header).
  assert.deepEqual(early.problems.map((p) => [p.code, p.check, p.report, p.record]), [["set-date-outside", "C2", "bankBook", 7]]);
});

test("round 12, Codex 10: a gains-amount mismatch whose relieved lot is a stored BUY sharing a rebuilt BUY's ID cites the stored one by ID, the sale by its row", () => {
  // 16/11 buys an ETF share; 17/11 buys another and sells one (FIFO: the 16/11 lot), its gain printed ₹1 wrong.
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] }));
  const st = csvDrop({
    from: D2, to: D2, trades: [{ date: D2, price: "10" }, sell10(D2)], opening: "90",
    rows: [{ kind: "buy", date: D2, amount: "10", balance: "80" }, { kind: "sell", date: D2, amount: "10", balance: "90" }],
    lots: [{ date: D2, price: "10" }], gains: [{ ...gain10(D2), gain: "1" }],
  });
  const plan = run(f, st).analysis.plan;
  const rebuiltBuy = plan.find((p) => p.role === "trade" && p.row.activityType === "BUY")!;
  const sale = plan.find((p) => p.role === "trade" && p.row.activityType === "SELL")!;
  const storedBuy = f.activities.find((x) => x.activityType === "BUY")!;
  f.activities = f.activities.map((x) => (x === storedBuy ? { ...x, recordId: rebuiltBuy.row.sourceRecordId } : x));
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const r = run(f, st);
  assert.deepEqual(fifoReplay(r.analysis.replay).disposals.map((d) => [d.lotRecordId, d.lotOrigin]), [[rebuiltBuy.row.sourceRecordId, "stored"]]);
  const amounts = result(check(r), "C9").findings.find((x) => x.code === "gains-row-amounts")!;
  assert.deepEqual([amounts.at.filter((a) => a.report === "transactionStatement"), amounts.recordIds], [[{ file: 1, report: "transactionStatement", ...pick(st.trades[1].source) }], [rebuiltBuy.row.sourceRecordId]]);
  assert.equal(sale.source, st.trades[1].source);
});

test("round 12, Codex 9: a committed row moved before `from` whose planned row is on a committed day is listed once, as differing, not also rebuilt-unmatched", () => {
  // s01 committed (16/11–19/11); its 19/11 STT row moved to 15/11; s02 starts on 19/11.
  const f = afterS01();
  const sttId = s01().analysis.plan.find((p) => p.role === "stt" && p.localDate === "2026-11-19")!.row.sourceRecordId;
  const stt = f.activities.find((x) => x.recordId === sttId)!;
  f.activities = f.activities.map((x) => (x === stt ? { ...x, localDate: "2026-11-15", instant: "2026-11-15T03:30:00+00:00" } : x));
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const s02 = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"].map((n) => read(`s02-overlap/${n}.csv`))).statement!;
  const o = run(f, s02).analysis.overlap;
  const i = o.differing.find((d) => d.recordId === stt.recordId)!.plan;
  assert.deepEqual([o.differing.filter((d) => d.recordId === stt.recordId).length, o.rebuiltUnmatched.includes(i)], [1, false]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 13

/** The 1-based line of the first line of `text` starting with `prefix`. */
const lineOf = (text: string, prefix: string) => text.split("\n").findIndex((l) => l.startsWith(prefix)) + 1;

test("round 13, Codex 1: a buy settling tomorrow, printed under Settled, fails C2 (wrong-section) at its row", () => {
  const texts = csvTexts({ from: D1, to: D1, trades: [{ date: D1, settle: D2, price: "10" }], rows: [START[0]] });
  texts[0] = texts[0].replace("Current Period Not Settled Transactions", "Current Period Settled  Transactions");
  const d = readDrop(texts);
  assert.deepEqual(d.problems.map((p) => [p.code, p.check, p.report, p.line]), [["wrong-section", "C2", "transactionStatement", lineOf(texts[0], "Buy,")]]);
});

test("round 13, Codex 2 and 3: each Open Lots total row changed on its own (the second group's subtotal, and each overall total) fails C1 at that row", () => {
  const names = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"];
  const base = names.map((n) => read(`s01-inception/${n}.csv`));
  const edits: [string, string][] = [
    ["Shares-Equity ETF Total,,,78.000,", "Shares-Equity ETF Total,,,79.000,"],
    ["Equity Total,,,92.000,", "Equity Total,,,93.000,"],
    ["Detailed Total,,,92.000,", "Detailed Total,,,93.000,"],
    [",,,92.000,", ",,,93.000,"],
  ];
  for (const [from, to] of edits) {
    const t = [...base];
    const lines = t[2].split("\n");
    const k = lines.findIndex((l) => l.startsWith(from));
    assert.ok(k >= 0, from);
    lines[k] = to + lines[k].slice(from.length);
    t[2] = lines.join("\n");
    const d = readDrop(t);
    assert.deepEqual(d.problems.map((p) => [p.code, p.check, p.report, p.line]), [["group-total", "C1", "openLots", k + 1]], to);
  }
});

test("round 13, Codex 4 and 5: a buy at Unit Price 0 with ₹10 brokerage, a ₹0.00 deposit, a ₹0.00 Buy row: each C1 row-shape", () => {
  const spec = { from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy" as const, date: D1, amount: "10", balance: "90" }] };
  const price = csvTexts(spec);
  const row = ",1.000,10.0000,0.0000,";
  assert.ok(price[0].includes(row));
  price[0] = price[0].replace(row, ",1.000,0.0000,10.0000,");
  assert.deepEqual(readDrop(price).problems.map((p) => [p.code, p.check, p.report]), [["row-shape", "C1", "transactionStatement"]]);
  const deposit = csvTexts({ ...spec, rows: [...spec.rows, { kind: "dep", date: D1, amount: "0", balance: "90" }] });
  assert.deepEqual(readDrop(deposit).problems.map((p) => [p.code, p.check, p.report, p.line]), [["row-shape", "C1", "bankBook", lineOf(deposit[1], "ZZ0001,EXAMPLE CLIENT,000000000000,EXAMPLE BANK,Cash Deposits,16/11/2026,16/11/2026,DIRECT,CASH,FUNDS FROM CLIENT,0.00,0.00,0.00,0.00,")]]);
  const buy = csvTexts({ ...spec, rows: [...spec.rows, { kind: "buy", date: D1, amount: "0", balance: "90" }] });
  const buyLines = buy[1].split("\n");
  assert.deepEqual(readDrop(buy).problems.map((p) => [p.code, p.check, p.report, p.line]), [["row-shape", "C1", "bankBook", buyLines.findIndex((l) => l.includes(",Buy,16/11/2026,16/11/2026,EXAMPLE BROKING,EXETF,EXAMPLE NIFTY 50 ETF,0.00,")) + 1]]);
});

test("round 13, Codex 6: a one-share buy and sale at ₹0.005 each print ₹0.00 Sale and Purchase Amounts; both pending, another lot open: importable", () => {
  const st = csvDrop({
    from: D1, to: D1,
    trades: [{ date: D1, price: "10" }, { sec: "IND", date: D1, settle: D2, price: "0.005" }, { sec: "IND", side: "Sell", date: D1, settle: D2, price: "0.005" }],
    rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }], lots: [{ date: D1, price: "10" }],
    gains: [{ sec: "IND", saleDate: D1, qty: "1", saleAmount: "0", ref: "R1", purchaseDate: D1, purchaseAmount: "0", gain: "0" }],
    appraisal: { cash: "90", recPayable: "0" },
  });
  assert.deepEqual(st.realised.map((g) => [g.saleAmount.toString(), g.purchaseAmount.toString()]), [["0", "0"]]);
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), rep.importable], [[], true], failingOf(rep));
});

test("round 13, Codex 7: problemReport gives a builder date-out-of-range its code and position, with the bounds-free description", () => {
  const at = { file: 2, report: "bankBook" as const, record: 9, line: 12 };
  const rep = problemReport([], [buildProblem("date-out-of-range", at)]);
  const f = rep.other[0];
  assert.deepEqual([f.code, f.at], ["date-out-of-range", [at]]);
  assert.ok(!/1990|2099/.test(f.message), f.message);
  assert.equal(f.message, finding("period-out-of-range", [at]).message);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 14

const S01_NAMES = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"];
/** `texts` with the first line containing `from` in file `k` edited (that line only), and that line's number. */
function editLine(texts: readonly string[], k: number, from: string, to: string): { texts: string[]; line: number } {
  const lines = texts[k].split("\n");
  const i = lines.findIndex((l) => l.includes(from));
  assert.ok(i >= 0, from);
  lines[i] = lines[i].replace(from, to);
  const out = [...texts];
  out[k] = lines.join("\n");
  return { texts: out, line: i + 1 };
}
/** The parser's problems as [code, check, report, line]. */
const problemsOf = (texts: string[]) => readDrop(texts).problems.map((p) => [p.code, p.check, p.report, p.line]);
const s01Texts = () => S01_NAMES.map((n) => read(`s01-inception/${n}.csv`));

test("round 14, Codex 1: s01's Grand Total Expenses flipped alone: C5 alone fails at column 13, the drop is refused", () => {
  const { texts } = editLine(s01Texts(), 1, 'Closing Balance,"-6,482.20",0.00,4.90,', 'Closing Balance,"-6,482.20",0.00,-4.90,');
  const d = readDrop(texts);
  assert.deepEqual(d.problems, []);
  const r = run(emptyFake(), d.statement!);
  const rep = check(r);
  assert.deepEqual([failing(rep), result(rep, "C5").findings.map((f) => [f.code, f.at[0].column, f.at[0].record]), rep.importable],
    [["C5"], [["footers", 13, d.statement!.sources.grandTotal.record]], false]);
});

test("round 14, Codex 2: a settled ₹0.01 sale with ₹0.03 STT printed at ₹0.00 fails C4 alone (₹0.02 from the expected −₹0.02)", () => {
  const st = csvDrop({
    from: D1, to: D2, trades: [BUY2, { side: "Sell", date: D2, price: "0.01", stt: "0.03", settlement: "0" }],
    rows: [...START, { kind: "sell", date: D2, amount: "0.01", balance: "80.01" }, { kind: "stt", date: D2, amount: "0.03", balance: "79.98" }],
    lots: [{ date: D1, price: "10" }],
    gains: [{ saleDate: D2, qty: "1", saleAmount: "0.01", ref: "SR0001", purchaseDate: D1, purchaseAmount: "10", gain: "-9.99" }],
  });
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), codes(rep, "C4")], [["C4"], ["settlement-amount"]]);
});

test("round 14, agy 1: a Bank Book deposit of Tran 17/11, Set 18/11 matches an 18/11 credit (C10 passes) and not a 17/11 one", () => {
  for (const [credit, want] of [[D4, []], [D2, ["capital-unmatched", "deposit-unmatched"]]] as const) {
    const texts = csvTexts({
      from: D2, to: D4, trades: [{ date: D4, price: "10" }], rows: [{ kind: "dep", date: D4, amount: "100", balance: "100" }, { kind: "buy", date: D4, amount: "10", balance: "90" }],
      register: [{ date: credit, amount: "100" }],
    });
    const { texts: t } = editLine(texts, 1, "Cash Deposits,18/11/2026,18/11/2026", "Cash Deposits,17/11/2026,18/11/2026");
    const d = readDrop(t);
    assert.deepEqual(d.problems, [], credit);
    assert.deepEqual(d.statement!.ledger.map((x) => [x.tranDate, x.setDate]), [[D2, D4], [D4, D4]]);
    assert.deepEqual(codes(check(run(emptyFake(), d.statement!)), "C10"), want, credit);
  }
});

test("round 14, Codex 3: a Capital Register starting a day late (s13) or ending a day early (s01) gives C2 period-differs at the Register", () => {
  const s13 = ["transaction-statement", "bank-book", "open-lots", "capital-register"].map((n) => read(`s13-start-before-ledger/a-inception/${n}.csv`));
  assert.deepEqual(readDrop(s13).problems, []);
  for (const [texts, from, to] of [[s13, "From 13/11/2026 to 16/11/2026", "From 14/11/2026 to 16/11/2026"], [s01Texts(), "From 16/11/2026 to 19/11/2026", "From 16/11/2026 to 18/11/2026"]] as const) {
    const k = texts.length - 1;
    const { texts: t } = editLine(texts, k, from, to);
    assert.deepEqual(readDrop(t).problems.map((p) => [p.code, p.check, p.report]), [["period-differs", "C2", "capitalRegister"]], to);
  }
});

test("round 14, Codex 4: s01's ETF subtotal cost ₹0.02 high (its two lots allow ₹0.015) fails C1 at that row", () => {
  const { texts, line } = editLine(s01Texts(), 2, 'Shares-Equity ETF Total,,,78.000,,"1,575.69"', 'Shares-Equity ETF Total,,,78.000,,"1,575.71"');
  assert.deepEqual(problemsOf(texts), [["group-total", "C1", "openLots", line]]);
  // ₹0.015 is within.
  assert.deepEqual(problemsOf(editLine(s01Texts(), 2, 'Shares-Equity ETF Total,,,78.000,,"1,575.69"', 'Shares-Equity ETF Total,,,78.000,,"1,575.70"').texts), []);
});

test("round 14, Codex 5 and agy 4: a negative Brkg., STT or Settlement Amount is C1 row-shape at its trade row", () => {
  // s01's 16/11 INDUSTRIES buy at ₹100.2516 less ₹0.0633: the same net price.
  const brkg = editLine(s01Texts(), 0, "NSE,7.000,100.1250,0.0633,0.70,702.02", "NSE,7.000,100.2516,-0.0633,0.70,702.02");
  assert.deepEqual(problemsOf(brkg.texts), [["row-shape", "C1", "transactionStatement", brkg.line]]);
  // A pending ₹10 buy with −₹0.01 STT, printed ₹9.99.
  const stt = csvTexts({ from: D1, to: D1, trades: [{ date: D1, settle: D2, price: "10", stt: "-0.01", settlement: "9.99" }], rows: [START[0]] });
  assert.deepEqual(problemsOf(stt), [["row-shape", "C1", "transactionStatement", stt[0].split("\n").findIndex((l) => l.startsWith("Buy,")) + 1]]);
  // A ₹0.01 sale with ₹0.03 STT printed −₹0.02.
  const sa = csvTexts({
    from: D1, to: D2, trades: [BUY2, { side: "Sell", date: D2, price: "0.01", stt: "0.03", settlement: "-0.02" }],
    rows: [...START, { kind: "sell", date: D2, amount: "0.01", balance: "80.01" }, { kind: "stt", date: D2, amount: "0.03", balance: "79.98" }], lots: [{ date: D1, price: "10" }],
  });
  assert.deepEqual(problemsOf(sa), [["row-shape", "C1", "transactionStatement", sa[0].split("\n").findIndex((l) => l.startsWith("Sell,")) + 1]]);
});

test("round 14, Codex 6: a ₹0.00 Sell row and a ₹0.00 Sec. Tran. Tax row are each C1 row-shape", () => {
  for (const kind of ["sell", "stt"] as const) {
    const texts = csvTexts({ from: D1, to: D1, trades: [BUY2], rows: [...START, { kind, date: D1, amount: "0", balance: "80" }] });
    const lines = texts[1].split("\n");
    const line = lines.findIndex((l) => l.includes(kind === "sell" ? ",Sell,16/11/2026" : ",Sec. Tran. Tax,16/11/2026")) + 1;
    assert.deepEqual(problemsOf(texts), [["row-shape", "C1", "bankBook", line]], kind);
  }
});

test("round 14, Codex 7 and agy 3: a gains row with Purchase Quantity 0, a negative Sale Amount or a negative Purchase Amount is C1 row-shape", () => {
  for (const [from, to] of [
    [",16/11/2026,7,100.1883,701.32,", ",16/11/2026,0,100.1883,701.32,"],
    [",769.54,SR0001,", ",-769.54,SR0001,"],
    [",16/11/2026,7,100.1883,701.32,", ",16/11/2026,7,100.1883,-701.32,"],
  ]) {
    const e = editLine(s01Texts(), 3, from, to);
    assert.deepEqual(problemsOf(e.texts), [["row-shape", "C1", "capitalGainLoss", e.line]], to);
  }
});

test("round 14, agy 2: a negative Capital Register Debit is C1 row-shape", () => {
  const e = editLine(s01Texts(), 5, 'Cash Deposits,16/11/2026,16/11/2026,FUNDS FROM CLIENT,"10,000.00",0.00,', 'Cash Deposits,16/11/2026,16/11/2026,FUNDS FROM CLIENT,"10,000.00",-1.00,');
  assert.deepEqual(problemsOf(e.texts), [["row-shape", "C1", "capitalRegister", e.line]]);
});

test("round 14, agy 5: an Opening Balance after a detail row is C1 unexpected-row; one with only its Tran Date, or only its Set Date, off `from` is C2 opening-date", () => {
  const s03 = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"].map((n) => read(`s03-next-day/${n}.csv`));
  assert.deepEqual(readDrop(s03).problems, []);
  // Moved after the first detail row.
  const lines = s03[1].split("\n");
  const o = lines.findIndex((l) => l.includes(",Opening Balance,"));
  [lines[o], lines[o + 1]] = [lines[o + 1], lines[o]];
  const moved = [...s03];
  moved[1] = lines.join("\n");
  assert.deepEqual(problemsOf(moved), [["unexpected-row", "C1", "bankBook", o + 2]]);
  for (const to of ["Opening Balance,19/11/2026,20/11/2026", "Opening Balance,20/11/2026,21/11/2026"]) {
    const e = editLine(s03, 1, "Opening Balance,20/11/2026,20/11/2026", to);
    assert.deepEqual(problemsOf(e.texts), [["opening-date", "C2", "bankBook", e.line]], to);
  }
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 15

test("round 15, Codex 2: a parsed sale of 1.01 shares printed with Purchase Quantity 1 fails C9 alone (gains-row-quantity)", () => {
  const texts = csvTexts({
    from: D1, to: D2, trades: [BUY2, { side: "Sell", date: D2, qty: "1.01", price: "10" }],
    rows: [...START, { kind: "sell", date: D2, amount: "10.10", balance: "90.10" }], lots: [{ date: D1, qty: "0.99", price: "10" }],
    gains: [{ saleDate: D2, qty: "1", saleAmount: "10.10", ref: "R1", purchaseDate: D1, purchaseAmount: "10.10", gain: "0" }],
  });
  // The writer prints Sale Quantity from `qty`: the row's Sale Quantity made 1.01, its Purchase Quantity left 1.
  const e = editLine(texts, 3, ",17/11/2026,1.00,", ",17/11/2026,1.01,");
  const d = readDrop(e.texts);
  assert.deepEqual(d.problems, []);
  assert.deepEqual(d.statement!.realised.map((g) => [g.saleQuantity.toString(), g.purchaseQuantity.toString()]), [["1.01", "1"]]);
  const rep = check(run(emptyFake(), d.statement!));
  assert.deepEqual([failing(rep), codes(rep, "C9")], [["C9"], ["gains-row-quantity"]]);
});

test("round 15, Codex 3: buying 1.25 shares and selling 1 leaves exactly 0.25 open; importable", () => {
  const st = csvDrop({
    from: D1, to: D2, trades: [{ date: D1, qty: "1.25", price: "10" }, sell10(D2)],
    rows: [START[0], { kind: "buy", date: D1, amount: "12.50", balance: "87.50" }, { kind: "sell", date: D2, amount: "10", balance: "97.50" }],
    lots: [{ date: D1, qty: "0.25", price: "10" }], gains: [{ ...gain10(D2) }],
  });
  const r = run(emptyFake(), st);
  assert.deepEqual(fifoReplay(r.analysis.replay).lots.map((l) => [l.quantity.toString(), l.cost.toString()]), [["0.25", "5/2"]]);
  const rep = check(r);
  assert.deepEqual([failing(rep), rep.importable], [[], true], failingOf(rep));
});

test("round 15, Codex 4: a 0.25-share lot bought at ₹10 printed with Unit Cost ₹10.0001 (Total Cost ₹2.50) fails C8 alone (lot-cost)", () => {
  // The unit band is ₹0.00005 × 0.25 wide either side of ₹2.500025: ₹2.50 is outside it.
  const texts = csvTexts({ from: D1, to: D1, trades: [{ date: D1, qty: "0.25", price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "2.50", balance: "97.50" }] });
  const e = editLine(texts, 2, ",0.250,10.0000,2.50,", ",0.250,10.0001,2.50,");
  const d = readDrop(e.texts);
  assert.deepEqual(d.problems, []);
  const rep = check(run(emptyFake(), d.statement!));
  assert.deepEqual([failing(rep), codes(rep, "C8")], [["C8"], ["lot-cost"]]);
});

test("round 15, Codex 5: a DRAFT copy of a suffix sale, under its planned ID and dated in the committed prefix, fails C3 and C11 (overlap-differs)", () => {
  const f = emptyFake();
  stage(f, prefix("2"));
  const st = suffix("70", [{ date: D1, price: "10" }]);
  const id = run(f, st).analysis.replay.find((x) => x.type === "SELL" && x.origin === "rebuilt")!.recordId;
  const buy = f.activities.find((x) => x.activityType === "BUY" && x.assetId === "asset-exetf")!;
  f.activities.push({ ...buy, recordId: id, activityType: "SELL", instant: `${D1}T09:00:00+00:00`, quantity: D("1"), amount: D("10"), status: "DRAFT" });
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const rep = check(run(f, st));
  assert.deepEqual([result(rep, "C3").status, result(rep, "C11").status, codes(rep, "C11")], ["fail", "fail", ["overlap-differs"]]);
});

test("round 15, Codex 6: the Bank Total's Income and the Grand Total's Expenses both wrong: both footer findings, at columns 12 and 13", () => {
  let e = editLine(s01Texts(), 1, 'Bank Total ,,,,,,,,,,"-6,482.20",0.00,', 'Bank Total ,,,,,,,,,,"-6,482.20",1.00,');
  e = editLine(e.texts, 1, 'Closing Balance,"-6,482.20",0.00,4.90,', 'Closing Balance,"-6,482.20",0.00,-4.90,');
  const d = readDrop(e.texts);
  assert.deepEqual(d.problems, []);
  const st = d.statement!;
  const rep = check(run(emptyFake(), st));
  assert.deepEqual(result(rep, "C5").findings.map((f) => [f.code, f.at[0].record, f.at[0].column]), [["footers", st.sources.bankTotal.record, 12], ["footers", st.sources.grandTotal.record, 13]]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 16

test("round 16, Codex 1: a sale's summed Purchase Amount off (s01's 701.31 and 202.78) names the rows, the sale and the BUYs it relieved", () => {
  let e = editLine(s01Texts(), 3, ",100.1883,701.32,PR0001,", ",100.1883,701.31,PR0001,");
  e = editLine(e.texts, 3, ",101.3941,202.79,PR0004,", ",101.3941,202.78,PR0004,");
  const d = readDrop(e.texts);
  assert.deepEqual(d.problems, []);
  const r = run(emptyFake(), d.statement!);
  const rep = check(r);
  assert.deepEqual([failing(rep), codes(rep, "C9")], [["C9"], ["gains-sale-totals"]]);
  const f = result(rep, "C9").findings[0];
  const ts = (q: number, date: string) => ({ file: 1, report: "transactionStatement", ...pick(tsRow(r, q, date)) });
  assert.deepEqual(f.at.filter((a) => a.report === "transactionStatement"), [ts(9, "2026-11-19"), ts(7, "2026-11-16"), ts(5, "2026-11-17")]);
});

test("round 16, Codex 2: s01's Bank Total Balance a paisa off names the footer's Balance and the last detail row (record 18)", () => {
  const e = editLine(s01Texts(), 1, '"12,500.00","6,012.90",,,,', '"12,500.00","6,012.91",,,,');
  const st = readDrop(e.texts).statement!;
  const rep = check(run(emptyFake(), st));
  assert.deepEqual(result(rep, "C5").findings.map((f) => f.at.map((a) => [a.record, a.column])), [[[st.sources.bankTotal.record, 15], [18, undefined]]]);
  assert.equal(st.ledger[st.ledger.length - 1].source.record, 18);
});

test("round 16, Codex 3: on an identity stop (s01 re-dropped under another timezone), C10 still runs: it passes, and fails on a mismatched credit", () => {
  const ok = check(run(afterS01(), S01(), "UTC"));
  assert.equal(result(ok, "C3").status, "pass");
  assert.deepEqual([run(afterS01(), S01(), "UTC").analysis.scope, result(ok, "C10").status], ["identity", "pass"]);
  const e = editLine(s01Texts(), 5, "Cash Deposits,18/11/2026,18/11/2026,", "Cash Deposits,17/11/2026,17/11/2026,");
  const bad = check(run(afterS01(), readDrop(e.texts).statement!, "UTC"));
  assert.deepEqual(codes(bad, "C10"), ["capital-unmatched", "deposit-unmatched"]);
});

test("round 16, Codex 4: a pending buy booked at ₹9.999, printed ₹10.01, Rec/Payable −₹10.01: C4 alone fails; C6 allows the ₹0.011", () => {
  const st = csvDrop({ from: D1, to: D1, trades: [{ date: D1, settle: D2, price: "9.999", settlement: "10.01" }], rows: [START[0]], appraisal: { cash: "100", recPayable: "-10.01" } });
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), codes(rep, "C4"), result(rep, "C6").status], [["C4"], ["settlement-amount"], "pass"]);
});

test("round 16, the both-sides audit: an oversold sale names the BUYs it did relieve", () => {
  // Two ETF shares held; a sale of three.
  const st = csvDrop({
    from: D1, to: D2, trades: [BUY2, { side: "Sell", date: D2, qty: "3", price: "10" }],
    rows: [...START, { kind: "sell", date: D2, amount: "30", balance: "110" }], lots: [{ sec: "IND", date: D1, price: "1" }],
    gains: [{ saleDate: D2, qty: "3", saleAmount: "30", ref: "R1", purchaseDate: D1, purchaseAmount: "30", gain: "0" }],
  });
  const r = run(emptyFake(), st);
  const over = result(check(r), "C7").findings.find((x) => x.code === "oversold")!;
  assert.deepEqual(over.at, [{ file: 1, report: "transactionStatement", ...pick(st.trades[1].source) }, { file: 1, report: "transactionStatement", ...pick(st.trades[0].source) }]);
});

test("round 16, agy 1: history-order lists its committed row once, even when that ID is among the late ones (a duplicate ID)", () => {
  const s = s01();
  const late = check(s, { analysis: { ...s.analysis, refusals: [{ code: "history-order", check: "C11", recordIds: ["ws1:late", "ws1:dup"], committed: "ws1:dup" }] } });
  assert.deepEqual(result(late, "C11").findings.map((f) => f.recordIds), [["ws1:late", "ws1:dup"]]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 17

test("round 17, Codex 1: an oversold stored SELL sharing its ID with another names only the BUY it relieved", () => {
  // s09 committed; its first SELL (X1: 12 shares, relieving B1 and part of B2) stored again, after the
  // other sales (on 19/11, late), under the same ID: it relieves B3's last 3 shares and is oversold.
  const f = emptyFake();
  stage(f, S09());
  const x1 = f.activities.find((x) => x.activityType === "SELL" && x.quantity!.eq(D("12")))!;
  f.activities.push({ ...x1, localDate: "2026-11-19", instant: "2026-11-19T12:00:00+00:00" });
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const st = csvDrop({ from: "2026-11-20", to: "2026-11-20", trades: [{ date: "2026-11-20", price: "1" }], opening: "4753.56", rows: [{ kind: "buy", date: "2026-11-20", amount: "1", balance: "4752.56" }], lots: [{ date: "2026-11-20", price: "1" }] });
  const r = run(f, st);
  const fifo = fifoReplay(r.analysis.replay);
  assert.equal(fifo.oversold.length, 1);
  // B3 from the stored fixture: s09's 17/11 buy of 5 shares (round 18: not from the replay's output).
  const b3 = f.activities.find((x) => x.activityType === "BUY" && x.localDate === "2026-11-17" && x.quantity!.eq(D("5")))!.recordId;
  assert.deepEqual(fifo.oversold[0].relieved.map((x) => x.recordId), [b3]);
  const over = result(check(r), "C7").findings.find((x) => x.code === "oversold")!;
  // The SELL's ID (stored) and B3's alone: not B1 and B2, which the other copy relieved.
  assert.deepEqual([over.at, over.recordIds], [[], [x1.recordId, b3]]);
});

test("round 17, Codex 2: a ₹10.004 buy on 29/12/2011 settling ₹10.00 on Pacific/Apia's skipped 30/12: the rounding time is refused and C6 isn't evaluated", () => {
  const st = csvDrop({
    from: "2011-12-29", to: "2011-12-30", trades: [{ date: "2011-12-29", settle: "2011-12-30", price: "10.004" }],
    rows: [{ kind: "buy", date: "2011-12-29", set: "2011-12-30", amount: "10.00", balance: "-10.00" }], appraisal: { cash: "-10.00", recPayable: "0" },
  });
  const r = run(emptyFake(), st, "Pacific/Apia");
  assert.deepEqual([r.analysis.rounding.computed, r.analysis.rounding.computed ? "" : r.analysis.rounding.reason], [false, "time"]);
  const rep = check(r);
  assert.deepEqual([rep.other.map((x) => x.code), result(rep, "C6").status], [["skipped-local-time"], "not-evaluated"]);
});

test("round 17, Codex 3: one gains row printed for a sale's two reliefs (₹20.02 against ₹20.005): the totals' tolerance is the rows' (one row: ₹0.01)", () => {
  const st = csvDrop({
    from: D1, to: D2, trades: [{ date: D1, price: "10" }, { date: D1, price: "10" }, { sec: "IND", date: D1, price: "1" }, { side: "Sell", date: D2, qty: "2", price: "10.0025" }],
    rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }, { kind: "buy", date: D1, amount: "10", balance: "80" }, { kind: "buy", sec: "IND", date: D1, amount: "1", balance: "79" }, { kind: "sell", date: D2, amount: "20.00", balance: "99" }],
    lots: [{ sec: "IND", date: D1, price: "1" }],
    gains: [{ saleDate: D2, qty: "2", saleAmount: "20.02", ref: "R1", purchaseDate: D1, purchaseAmount: "20", gain: "0.02" }],
  });
  const rep = check(run(emptyFake(), st));
  // ₹0.015 off: past one row's ₹0.01, within two reliefs' ₹0.015.
  assert.ok(codes(rep, "C9").includes("gains-sale-totals"), JSON.stringify(codes(rep, "C9")));
});

test("round 17, Codex 6: stopped analyses don't share their overlap arrays", () => {
  const a = run(afterS01(), S01(), "UTC").analysis;
  const b = run(afterS01(), S01(), "UTC").analysis;
  a.overlap.duplicates.push("ws1:x");
  assert.deepEqual(b.overlap.duplicates, []);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 18

/** s09 committed, its 17/11 buy (B3, 5 shares) stored twice: the copy late on 19/11, under the same ID. */
function s09WithTwinB3() {
  const f = emptyFake();
  stage(f, S09());
  const b3 = f.activities.find((x) => x.activityType === "BUY" && x.localDate === "2026-11-17" && x.quantity!.eq(D("5")))!;
  f.activities.push({ ...b3, localDate: "2026-11-19", instant: "2026-11-19T12:00:00+00:00" });
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  return { f, b3: b3.recordId };
}
/** A 20/11 suffix: an ETF share bought at ₹1, and `qty` INDUSTRIES shares sold at ₹105. */
const s09Suffix = (qty: string, gains: Parameters<typeof csvDrop>[0]["gains"]) => csvDrop({
  from: "2026-11-20", to: "2026-11-20", trades: [{ date: "2026-11-20", price: "1" }, { side: "Sell", sec: "IND", date: "2026-11-20", qty, price: "105" }], opening: "4753.56",
  rows: [{ kind: "buy", date: "2026-11-20", amount: "1", balance: "4752.56" }, { kind: "sell", sec: "IND", date: "2026-11-20", amount: (105 * Number(qty)).toFixed(2), balance: (4752.56 + 105 * Number(qty)).toFixed(2) }],
  lots: [{ date: "2026-11-20", price: "1" }], gains,
});

test("round 18, Codex 1: two stored BUYs sharing an ID, both relieved: C7 oversold and C9's unmatched-disposal and totals findings cite each", () => {
  // B3's last 3 shares and its twin's 5: a sale of 9 is oversold by one.
  const { f, b3 } = s09WithTwinB3();
  const over = result(check(run(f, s09Suffix("9", [{ sec: "IND", saleDate: "2026-11-20", qty: "9", saleAmount: "945", ref: "R1", purchaseDate: "2026-11-17", purchaseAmount: "900", gain: "45" }]))), "C7").findings.find((x) => x.code === "oversold")!;
  assert.deepEqual(over.recordIds, [b3, b3]);
  // A sale of 8, its one gains row (8 shares) matching neither relief, its gain ₹1 off the total.
  const { f: g, b3: id } = s09WithTwinB3();
  const r = run(g, s09Suffix("8", [{ sec: "IND", saleDate: "2026-11-20", qty: "8", saleAmount: "840", ref: "R1", purchaseDate: "2026-11-17", purchaseAmount: "828", gain: "13" }]));
  assert.deepEqual(fifoReplay(r.analysis.replay).disposals.filter((d) => d.saleOrigin === "rebuilt").map((d) => [d.lotRecordId, d.quantity.toString()]), [[id, "3"], [id, "5"]]);
  const c9 = result(check(r), "C9").findings;
  for (const code of ["gains-disposal-unmatched", "gains-sale-totals"]) {
    assert.deepEqual(c9.find((x) => x.code === code)!.recordIds, [id, id], code);
  }
});

test("round 18, Codex 2: under an identity stop, a DRAFT row after the checkpoint, a DRAFT duplicate, or a committed DRAFT sharing a rebuilt ID makes C11 not-evaluated", () => {
  const st = S03();
  assert.equal(result(check(run(afterS01(), st, "UTC")), "C11").status, "not-applicable");
  // A trade this drop builds (the plan's first row is 20/11's rounding, which the identity stop doesn't build).
  const rebuiltId = run(afterS01(), st, "UTC").built.activities.find((a) => a.role === "trade")!.row.sourceRecordId;
  const cases: [string, (f: Fake) => void][] = [
    ["a DRAFT row after the checkpoint", (f) => f.activities.push({ ...f.activities[0], recordId: "ws1:draft", localDate: "2026-11-20", instant: "2026-11-20T03:30:01+00:00", status: "DRAFT" })],
    ["a DRAFT duplicate of a committed row", (f) => f.activities.push({ ...f.activities[0], status: "DRAFT" })],
    ["a committed DRAFT sharing a rebuilt ID", (f) => f.activities.push({ ...f.activities[0], recordId: rebuiltId, status: "DRAFT" })],
  ];
  for (const [name, change] of cases) {
    const f = afterS01();
    change(f);
    f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
    const r = run(f, st, "UTC");
    assert.deepEqual([r.analysis.scope, result(check(r), "C11").status], ["identity", "not-evaluated"], name);
  }
});

test("round 18, Codex 3: a three-share sale against two one-share BUYs cites both BUYs' rows in its oversold finding", () => {
  const st = csvDrop({
    from: D1, to: D2, trades: [{ date: D1, price: "10" }, { date: D1, price: "11" }, { sec: "IND", date: D1, price: "1" }, { side: "Sell", date: D2, qty: "3", price: "10" }],
    rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }, { kind: "buy", date: D1, amount: "11", balance: "79" }, { kind: "buy", sec: "IND", date: D1, amount: "1", balance: "78" }, { kind: "sell", date: D2, amount: "30", balance: "108" }],
    lots: [{ sec: "IND", date: D1, price: "1" }], gains: [{ saleDate: D2, qty: "3", saleAmount: "30", ref: "R1", purchaseDate: D1, purchaseAmount: "21", gain: "9" }],
  });
  const over = result(check(run(emptyFake(), st)), "C7").findings.find((x) => x.code === "oversold")!;
  const row = (k: number) => ({ file: 1, report: "transactionStatement", ...pick(st.trades[k].source) });
  const sale = st.trades.findIndex((t) => t.side === "SELL");
  const buys = st.trades.map((t, k) => [t, k] as const).filter(([t]) => t.side === "BUY" && t.name !== "EXAMPLE INDUSTRIES LTD").map(([, k]) => k);
  assert.equal(buys.length, 2);
  assert.deepEqual(over.at, [row(sale), ...buys.map(row)]);
});

test("round 18, Codex 4: s03's Opening Balance is at file 2, record 7, line 10", () => {
  assert.deepEqual(S03().sources.opening, { file: 2, record: 7, line: 10 });
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 21

test("round 21, Codex 3: a drop a day after a gap, its books otherwise consistent: C2 fails, C4 and C5 keep their real statuses", () => {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] }));
  // 17/11 missing: the next drop is 18/11.
  const st = csvDrop({ from: D4, to: D4, trades: [{ date: D4, price: "1" }], opening: "90", rows: [{ kind: "buy", date: D4, amount: "1", balance: "89" }], lots: [{ date: D1, price: "10" }, { date: D4, price: "1" }] });
  const rep = check(run(f, st));
  assert.deepEqual(status(rep), { C1: "pass", C2: "fail", C3: "pass", C4: "pass", C5: "pass", C6: "not-applicable", C7: "pass", C8: "pass", C9: "not-applicable", C10: "not-applicable", C11: "not-applicable" });
  assert.deepEqual(codes(rep, "C2"), ["gap"]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 22

test("round 22, Codex 1 and agy 1 (C5 rewritten): interval-empty cites the first Balance the walk can't reach, not the day's close", () => {
  // ₹100 in; buys at ₹9.995 and ₹10.005 and a ₹10 one, all printed −10.00. 89.99 is reachable (100 −
  // 10.005, either rounding of the tie); 79.97 isn't (89.995 − (10.00 ± 0.005) = [79.99, 80.00]); the
  // close 69.97 follows it. The stored walk empties too, at the close (100 − 30 ± 0.015 misses
  // [69.965, 69.975]), but the walk's row comes first.
  const st = csvDrop({
    from: D1, to: D1, trades: [{ date: D1, price: "9.995" }, { date: D1, price: "10.005" }, { date: D1, price: "10" }],
    rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "89.99" }, { kind: "buy", date: D1, amount: "10", balance: "79.97" }, { kind: "buy", date: D1, amount: "10", balance: "69.97" }],
  });
  const r = run(emptyFake(), st);
  assert.deepEqual(r.analysis.refusals.map((x) => x.code), ["interval-empty"]);
  const wrong = st.ledger[2];
  assert.equal(wrong.balance.toString(), "79.97");
  assert.equal(r.analysis.relaxed!.empty!.row, 3);
  assert.deepEqual(result(check(r), "C5").findings.map((f) => [f.code, f.at]), [["interval-empty", [{ file: 2, report: "bankBook", ...pick(wrong.source) }]]]);
});

test("round 22, Codex 2: the latest committed key before `from` missing: only interval-missing, nothing judged from an older key or zero", () => {
  // A ₹90 close committed on 16/11, its key removed; then 17/11: a ₹1 buy, Opening Balance ₹90, close ₹89.
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] }));
  delete f.storage[intervalKey(f.accountId, f.record!.generation, D1)];
  const next = csvDrop({ from: D2, to: D2, trades: [{ date: D2, price: "1" }], opening: "90", rows: [{ kind: "buy", date: D2, amount: "1", balance: "89" }], lots: [{ date: D1, price: "10" }, { date: D2, price: "1" }] });
  const r = run(f, next);
  assert.deepEqual([r.analysis.refusals.map((x) => x.code), codes(check(r), "C5")], [["interval-missing"], ["interval-missing"]]);
  assert.deepEqual(result(check(r), "C5").findings[0].dates, [D1]);
  // An overlap: 16/11 and 17/11 committed, 16/11's key removed; a drop of 17/11–18/11.
  const g = emptyFake();
  stage(g, csvDrop({
    from: D1, to: D2, trades: [{ date: D1, price: "10" }, { date: D2, price: "1" }],
    rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }, { kind: "buy", date: D2, amount: "1", balance: "89" }],
  }));
  delete g.storage[intervalKey(g.accountId, g.record!.generation, D1)];
  const over = csvDrop({
    from: D2, to: D4, trades: [{ date: D2, price: "1" }, { date: D4, price: "2" }], opening: "90",
    rows: [{ kind: "buy", date: D2, amount: "1", balance: "89" }, { kind: "buy", date: D4, amount: "2", balance: "87" }],
    lots: [{ date: D1, price: "10" }, { date: D2, price: "1" }, { date: D4, price: "2" }],
  });
  const o = run(g, over);
  assert.deepEqual([o.analysis.refusals.map((x) => x.code), codes(check(o), "C5")], [["interval-missing"], ["interval-missing"]]);
});

test("round 22, Codex 3: a ₹0 Opening Balance in an opening-only Bank Book parses and imports (C1, C5, C6 pass)", () => {
  // 16/11 closes at ₹0 (₹10 in, a ₹10 buy); 17/11: a ₹5 buy pending until 19/11, nothing in the Bank Book.
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [{ kind: "dep", date: D1, amount: "10", balance: "10" }, { kind: "buy", date: D1, amount: "10", balance: "0" }] }));
  const st = csvDrop({ from: D2, to: D2, trades: [{ date: D2, settle: D3, price: "5" }], rows: [], opening: "0", lots: [{ date: D1, price: "10" }, { date: D2, price: "5" }], appraisal: { cash: "0", recPayable: "-5" } });
  assert.equal(st.openingBalance!.toString(), "0");
  const rep = check(run(f, st));
  assert.deepEqual([result(rep, "C1").status, result(rep, "C5").status, result(rep, "C6").status, rep.importable], ["pass", "pass", "pass", true], failingOf(rep));
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 23

/** 16/11 (close ₹90) and 17/11 (close ₹89) committed in two drops; then a key deleted. */
function twoCommittedDays(deleted: string) {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] }));
  stage(f, csvDrop({ from: D2, to: D2, trades: [{ date: D2, price: "1" }], opening: "90", rows: [{ kind: "buy", date: D2, amount: "1", balance: "89" }], lots: [{ date: D1, price: "10" }, { date: D2, price: "1" }] }));
  delete f.storage[intervalKey(f.accountId, f.record!.generation, deleted)];
  return f;
}
/** 18/11: a ₹2 buy, opening at `opening`, closing at ₹87 (from the ₹89 committed close). */
const day18 = (opening: string) => csvDrop({
  from: D4, to: D4, trades: [{ date: D4, price: "2" }], opening, rows: [{ kind: "buy", date: D4, amount: "2", balance: "87" }],
  lots: [{ date: D1, price: "10" }, { date: D2, price: "1" }, { date: D4, price: "2" }],
});

test("round 23, Codex 3 and agy 1: the latest key before `from` missing (an older one intact): interval-missing alone", () => {
  const r = run(twoCommittedDays(D2), day18("89"));
  assert.deepEqual([r.analysis.refusals.map((x) => x.code), codes(check(r), "C5")], [["interval-missing"], ["interval-missing"]]);
  assert.deepEqual(result(check(r), "C5").findings[0].dates, [D2]);
});

test("round 23, Codex 3 and agy 1: an older key missing (the latest intact) leaves the opening judged: opening-balance and interval-missing", () => {
  // The Opening Balance prints ₹88 against the intact ₹89 key; the close is right.
  const r = run(twoCommittedDays(D1), day18("88"));
  assert.deepEqual(r.analysis.refusals.map((x) => x.code), ["opening-balance", "interval-missing"]);
  assert.deepEqual(codes(check(r), "C5"), ["opening-balance", "interval-missing"]);
});

test("round 23, Codex 4: a missing start key and a Grand Total Balance a paisa off: footers and interval-missing", () => {
  const st = day18("89");
  const off = { ...st, footers: { ...st.footers, grandTotal: { ...st.footers.grandTotal, balance: st.footers.grandTotal.balance.add(D("0.01")) } } };
  const r = run(twoCommittedDays(D2), off);
  assert.deepEqual(r.analysis.refusals.map((x) => x.code), ["footers", "interval-missing"]);
  assert.deepEqual(codes(check(r), "C5"), ["footers", "interval-missing"]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 25

test("round 25, Codex 1: a stored zero-quantity BUY carrying ₹10 keeps its cash in the replay (C6 passes) and is malformed (C7 fails)", () => {
  // 16/11: ₹100 in, a ₹10 ETF buy; that BUY then stored with quantity 0 (an interrupted import's row,
  // made up), its ₹10 kept. 17/11: a ₹5 buy pending until 18/11, the Appraisal Cash ₹90, Rec/Payable −₹5.
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] }));
  const buy = f.activities.find((x) => x.activityType === "BUY")!;
  f.activities = f.activities.map((x) => (x === buy ? { ...x, quantity: D("0") } : x));
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const st = csvDrop({
    from: D2, to: D2, trades: [{ date: D2, settle: D4, price: "5" }], rows: [], opening: "90",
    lots: [{ date: D1, price: "10" }, { date: D2, price: "5" }], appraisal: { cash: "90", recPayable: "-5" },
  });
  const r = run(f, st);
  assert.equal(fifoReplay(r.analysis.replay).cash.toString(), "85");
  const rep = check(r);
  assert.deepEqual([result(rep, "C6").status, result(rep, "C7").status, codes(rep, "C7").includes("malformed")], ["pass", "fail", true]);
});

test("round 25, the replay sweep: a stored DRAFT BUY before `from` (pending past `to`) is in neither the replay nor the pending trades: C3 alone fails", () => {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] }));
  const buy = f.activities.find((x) => x.activityType === "BUY")!;
  f.activities.push({ ...buy, recordId: `ws1:${"d".repeat(64)}`, status: "DRAFT", metadata: { ...buy.metadata, settlementDate: "2026-11-20" } });
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const st = csvDrop({
    from: D2, to: D2, trades: [{ date: D2, settle: D4, price: "5" }], rows: [], opening: "90",
    lots: [{ date: D1, price: "10" }, { date: D2, price: "5" }], appraisal: { cash: "90", recPayable: "-5" },
  });
  const r = run(f, st);
  assert.deepEqual([r.analysis.pendingAtTo.length, r.analysis.replay.filter((x) => x.origin === "stored" && x.type === "BUY").length], [1, 1]);
  const rep = check(r);
  assert.deepEqual([failing(rep), codes(rep, "C3")], [["C3"], ["not-posted"]]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 26

test("round 26, Codex 2: a recovered first import retried with a zero Opening Balance row added fails C2 alone (first-import-opening)", () => {
  const first = csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] });
  const f = emptyFake();
  const a = run(f, first).analysis;
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])), { crash: true });
  const retry = csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], opening: "0", rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] });
  const r = run(f, retry);
  assert.equal(r.analysis.batch.kind, "recovery");
  const rep = check(r);
  assert.deepEqual([failing(rep), codes(rep, "C2")], [["C2"], ["first-import-opening"]]);
});

test("round 26, Codex 3: a pending ₹9.999 buy with ₹0.01 STT printed ₹10.02 (₹0.011 off) fails C4 alone", () => {
  const st = csvDrop({ from: D1, to: D1, trades: [{ date: D1, settle: D2, price: "9.999", stt: "0.01", settlement: "10.02" }], rows: [START[0]], appraisal: { cash: "100", recPayable: "-10.02" } });
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([failing(rep), codes(rep, "C4")], [["C4"], ["settlement-amount"]]);
});

test("round 26, Codex 4: a pending sale of ₹0.02 less ₹0.01 STT printed ₹0.00 still counts in C6's tolerance: C6 passes", () => {
  // Its cash, +₹0.01, against the ₹0.00 printed: within ₹0.01 × 1 + ₹0.005 (not ₹0.005 alone).
  const st = csvDrop({
    from: D1, to: D2, trades: [BUY2, { side: "Sell", date: D2, settle: D3, price: "0.02", stt: "0.01", settlement: "0" }],
    rows: START, lots: [{ date: D1, price: "10" }],
    gains: [{ saleDate: D2, qty: "1", saleAmount: "0.02", ref: "R1", purchaseDate: D1, purchaseAmount: "10", gain: "-9.98" }],
    appraisal: { cash: "80", recPayable: "0" },
  });
  const rep = check(run(emptyFake(), st));
  assert.deepEqual([result(rep, "C6").status, rep.importable], ["pass", true], failingOf(rep));
});

test("round 26, Codex 5: a first import staged before any row was saved retries as importable, C11 not applicable", () => {
  const st = csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] });
  const f = emptyFake();
  importInto(f, run(f, st).analysis, [], { crash: true });
  const r = run(f, st);
  assert.deepEqual([r.analysis.batch.kind, f.activities.length], ["recovery", 0]);
  const rep = check(r);
  assert.deepEqual([rep.importable, result(rep, "C11").status], [true, "not-applicable"], failingOf(rep));
});

test("round 26, Codex 6: three ₹10 buys against ₹10, ₹11 and ₹12 rows: the printed-prices findings cite the ₹11 and ₹12 rows once each", () => {
  const st = csvDrop({
    from: D1, to: D1, trades: [{ date: D1, price: "10" }, { date: D1, price: "10" }, { date: D1, price: "10" }],
    rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }, { kind: "buy", date: D1, amount: "11", balance: "79" }, { kind: "buy", date: D1, amount: "12", balance: "67" }],
  });
  const c4 = result(check(run(emptyFake(), st)), "C4").findings;
  const rows = c4.flatMap((f) => f.at.filter((a) => a.report === "bankBook").map((a) => a.record));
  const want = st.ledger.filter((x) => x.buySell.eq(D("-11")) || x.buySell.eq(D("-12"))).map((x) => x.source.record);
  assert.deepEqual([...rows].sort(), [...want].sort(), JSON.stringify(c4.map((f) => [f.code, f.at])));
});

test("round 26, Codex 7: an empty stored walk still compares the committed keys before the date it empties on", () => {
  // s01 committed, its 16/11 key replaced with [0, 0]; s01 re-dropped with s11 b's Bank Book (whose
  // 19/11 close can't be reached). C5 names the 16/11 mismatch and the empty 19/11.
  const f = afterS01();
  setKey(f, f.record!.generation, "2026-11-16", { lo: D("0"), hi: D("0") });
  const st = s01Edited((t) => { t[1] = read("s11-ledger-precision/b-balance/bank-book.csv"); });
  const r = run(f, st);
  const refusals = r.analysis.refusals.map((x) => x.code);
  assert.ok(refusals.includes("interval-empty") && refusals.includes("interval-differs"), JSON.stringify(refusals));
  const differs = r.analysis.refusals.find((x) => x.code === "interval-differs")!;
  assert.ok(differs.code === "interval-differs");
  assert.deepEqual(differs.dates, ["2026-11-16"]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 27

/** 16/11: ₹100 in, a ₹10 buy (₹90); 17/11: ₹50 in (₹140), unless `noDeposit`; 18/11: a ₹1 buy, closing at `close`. */
const threeDays = (close: string, noDeposit = false) => csvDrop({
  from: D1, to: D4, trades: [{ date: D1, price: "10" }, { date: D4, price: "1" }],
  rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }, ...(noDeposit ? [] : [{ kind: "dep" as const, date: D2, amount: "50", balance: "140" }]), { kind: "buy", date: D4, amount: "1", balance: close }],
  lots: [{ date: D1, price: "10" }, { date: D4, price: "1" }],
});

test("round 27, Codex 1: the stored walk emptying on a one-row day still compares the day before it (17/11's replaced key)", () => {
  const f = emptyFake();
  stage(f, threeDays("139"));
  setKey(f, f.record!.generation, D2, { lo: D("0"), hi: D("0") });
  // Re-dropped with 18/11's one row closing at an unreachable ₹138.
  const r = run(f, threeDays("138"));
  const refusals = r.analysis.refusals;
  const empty = refusals.find((x) => x.code === "interval-empty");
  const differs = refusals.find((x) => x.code === "interval-differs");
  assert.ok(empty && empty.code === "interval-empty" && differs && differs.code === "interval-differs", JSON.stringify(refusals));
  assert.equal(r.st.ledger[empty.row].setDate, D4);
  assert.deepEqual(differs.dates, [D2]);
});

test("round 27, Codex 2: a committed date the rebuilt Bank Book lacks (17/11's deposit removed) is reported in interval-differs", () => {
  const f = emptyFake();
  stage(f, threeDays("139"));
  const r = run(f, threeDays("139", true));
  const differs = r.analysis.refusals.find((x) => x.code === "interval-differs");
  assert.ok(differs && differs.code === "interval-differs", JSON.stringify(r.analysis.refusals));
  assert.deepEqual(differs.dates, [D2]);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, review round 28

test("round 28, Codex 1: an overlap that also appends, with a committed BUY's instant unparseable: C11 alone fails (history-order), naming the fresh row and that BUY", () => {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D2, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }, { kind: "dep", date: D2, amount: "5", balance: "95" }] }));
  const buy = f.activities.find((x) => x.activityType === "BUY")!;
  f.activities = f.activities.map((x) => (x === buy ? { ...x, instant: "not a time" } : x));
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  // 17/11 again, then 18/11: a ₹1 buy.
  const st = csvDrop({
    from: D2, to: D4, trades: [{ date: D4, price: "1" }], opening: "90",
    rows: [{ kind: "dep", date: D2, amount: "5", balance: "95" }, { kind: "buy", date: D4, amount: "1", balance: "94" }],
    lots: [{ date: D1, price: "10" }, { date: D4, price: "1" }],
  });
  const rep = check(run(f, st));
  assert.deepEqual([failing(rep), codes(rep, "C11")], [["C11"], ["history-order"]], failingOf(rep));
  const h = result(rep, "C11").findings[0];
  // The fresh 18/11 buy by its Transaction Statement row (and its Bank Book row is the same activity),
  // and the committed BUY by its record ID.
  assert.deepEqual([h.at.map((a) => a.report), h.recordIds], [["transactionStatement"], [buy.recordId]]);
});

test("round 28, Codex 2: after a gap, an opening-only drop with a pending buy still needs its Appraisal (C6), whatever C2 says", () => {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] }));
  // 17/11 skipped; 18/11: a ₹1 buy pending until 20/11.
  const spec = { from: D4, to: D4, trades: [{ date: D4, settle: "2026-11-20", price: "1" }], rows: [], opening: "90", lots: [{ date: D1, price: "10" }, { date: D4, price: "1" }] };
  const withAppraisal = check(run(f, csvDrop({ ...spec, appraisal: { cash: "90", recPayable: "-1" } })));
  assert.deepEqual([failing(withAppraisal), codes(withAppraisal, "C2")], [["C2"], ["gap"]]);
  const without = check(run(f, csvDrop(spec)));
  assert.deepEqual([failing(without), codes(without, "C6")], [["C2", "C6"], ["appraisal-missing"]]);
});

test("round 28, Codex 3: after a gap, a book with detail rows whose Grand Total and Appraisal Cash say ₹89.01 against a last row of ₹89 fails C6 (replay-cash), with C2 and C5", () => {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] }));
  const texts = csvTexts({
    from: D4, to: D4, trades: [{ date: D4, price: "1" }], opening: "90", rows: [{ kind: "buy", date: D4, amount: "1", balance: "89" }],
    lots: [{ date: D1, price: "10" }, { date: D4, price: "1" }], appraisal: { cash: "89.01", recPayable: "0" },
  });
  const e = editLine(texts, 1, "Closing Balance,-1.00,0.00,0.00,0.00,89.00,", "Closing Balance,-1.00,0.00,0.00,0.00,89.01,");
  const d = readDrop(e.texts);
  assert.deepEqual(d.problems, []);
  const rep = check(run(f, d.statement!));
  assert.deepEqual([failing(rep), codes(rep, "C6")], [["C2", "C5", "C6"], ["replay-cash"]], failingOf(rep));
});

test("round 28, Codex 4 (NIT): a staged append whose planned BUY shares a committed BUY's ID before `from`: recovery reports overlap-differs for it, and recovery-times", () => {
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] }));
  const st = csvDrop({ from: D2, to: D2, trades: [{ date: D2, price: "1" }], opening: "90", rows: [{ kind: "buy", date: D2, amount: "1", balance: "89" }], lots: [{ date: D1, price: "10" }, { date: D2, price: "1" }] });
  const a = run(f, st).analysis;
  importInto(f, a, [], { crash: true });
  const planned = a.plan.find((p) => p.role === "trade")!.row.sourceRecordId;
  const buy = f.activities.find((x) => x.activityType === "BUY")!;
  f.activities = f.activities.map((x) => (x === buy ? { ...x, recordId: planned } : x));
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const r = run(f, st);
  assert.equal(r.analysis.batch.kind, "recovery");
  assert.deepEqual(r.analysis.refusals.map((x) => x.code).sort(), ["overlap", "recovery-times"]);
  assert.deepEqual(r.analysis.overlap.differing.map((d) => [d.recordId, d.fields]), [[planned, ["localDate"]]]);
  assert.ok(codes(check(r), "C11").includes("overlap-differs"));
});

test("round 28, the drop/periods sweep: an add-on row after the checkpoint isn't committed history: C11 reports it as after `to`, not as history order", () => {
  // 16/11 committed; an add-on deposit stored on 17/11 (after the record's `to`, no batch) at a late
  // instant; then a drop of 18/11 (a gap). The 17/11 row is unexplained, but it isn't history the
  // 18/11 rows must come after.
  const f = emptyFake();
  stage(f, csvDrop({ from: D1, to: D1, trades: [{ date: D1, price: "10" }], rows: [START[0], { kind: "buy", date: D1, amount: "10", balance: "90" }] }));
  const dep = f.activities.find((x) => x.activityType === "DEPOSIT")!;
  f.activities.push({ ...dep, recordId: `ws1:${"e".repeat(64)}`, localDate: D2, instant: "2026-11-30T12:00:00+00:00" });
  const st = csvDrop({ from: D4, to: D4, trades: [{ date: D4, price: "1" }], opening: "90", rows: [{ kind: "buy", date: D4, amount: "1", balance: "89" }], lots: [{ date: D1, price: "10" }, { date: D4, price: "1" }] });
  const rep = check(run(f, st));
  assert.deepEqual(codes(rep, "C11"), ["overlap-after-to"]);
});

test("C6 compares an omitted Appraisal Cash Rec/Payable as zero", () => {
  const dir = "s01-inception";
  const parsed = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal"].map((name) =>
    read(`${dir}/${name}.csv`).replace(/^Cash Rec\/Payable,.*\r?\n/m, "")));
  const st = parsed.statement!;
  assert.equal(st.appraisal!.recPayable.toString(), "0");
  assert.equal(st.sources.appraisalRecPayable, undefined);

  const pending = result(check(s01(), { st }), "C6").findings.find((f) => f.code === "appraisal-rec-payable")!;
  assert.deepEqual(pending.at[0], { report: "portfolioAppraisal", file: 5 });
  assert.ok(pending.at.length > 1);

  const appraisal = [
    ...read(`${dir}/portfolio-appraisal.csv`).split(/\r?\n/).slice(0, 9)
      .map((line) => line.replace(/^As of [^,]+/, "As of 25/11/2026")),
    "EXAMPLE EQUITY,1,100.00,100.00,100.00,100.00,0,0.00%,1.10%",
    ",,,100.00,,100.00,0,0.00%,1.10%",
    "Cash and Equivalent,,,,,,,,",
    'Cash,"8,972.420",1.00,"8,972.42",1.00,"8,972.42",0,0.00%,98.90%',
    ',,,"8,972.42",,"8,972.42",0,0.00%,98.90%',
    ',,,"9,072.42",,"9,072.42",0,0.00%,100.00%',
  ].join("\n");
  const parsedSettled = readDrop([...["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"].map((name) =>
    read(`s03-next-day/${name}.csv`)), appraisal]);
  assert.deepEqual(parsedSettled.problems, []);
  const runSettled = run(afterS01(), parsedSettled.statement!);
  assert.equal(runSettled.analysis.pendingAtTo.length, 0);
  assert.equal(result(check(runSettled), "C6").status, "pass");
});

test("Capital Register Opening Balance fails C2 on first import and contributes no later C10 flow", () => {
  const names = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"];
  const register = read("s01-inception/capital-register.csv");
  const addOpening = (from: string, to: string, deposits: boolean) => {
    const lines = register.split(/\r?\n/);
    const date = (day: string) => day.split("-").reverse().join("/");
    lines[3] = lines[3].replace(/From .*?(?=,)/, `From ${date(from)} to ${date(to)}`);
    const opening = `Opening Balance,${date(from)},${date(from)},,0.00,0.00,250.00,0.00,0.00,250.00`;
    return [...lines.slice(0, 6), opening, ...(deposits ? lines.slice(6) :
      ["Total,,,Closing Balance,0.00,0.00,250.00,0.00,0.00,250.00"])].join("\n");
  };
  const first = S01();
  const firstDrop = readDrop([...names.concat("portfolio-appraisal").map((name) => read(`s01-inception/${name}.csv`)),
    addOpening(first.period.from, first.period.to, true)]);
  assert.deepEqual(firstDrop.problems, []);
  const c2 = result(check(s01(), { st: firstDrop.statement! }), "C2");
  assert.equal(c2.status, "fail");
  assert.deepEqual(c2.findings.map((f) => [f.code, f.at]), [
    ["first-import-opening", [{ file: 6, report: "capitalRegister", record: 7, line: 7 }]],
  ]);

  const later = S03();
  const laterDrop = readDrop([...names.map((name) => read(`s03-next-day/${name}.csv`)), addOpening(later.period.from, later.period.to, false)]);
  assert.deepEqual(laterDrop.problems, []);
  const statement = laterDrop.statement!;
  assert.deepEqual(statement.capitalFlows, []);
  const report = check(run(afterS01(), statement));
  assert.equal(result(report, "C2").status, "pass");
  assert.equal(result(report, "C10").status, "pass");
});

test("first import can start months before the first deposit", () => {
  const spec = {
    from: "2026-04-01", to: "2026-11-17",
    register: [{ date: "2026-11-16", amount: "100" }],
    trades: [{ date: "2026-11-17", price: "10" }],
    rows: [
      { kind: "dep", date: "2026-11-16", amount: "100", balance: "100" },
      { kind: "buy", date: "2026-11-17", amount: "10", balance: "90" },
    ],
  } satisfies Parameters<typeof csvDrop>[0];
  const report = check(run(emptyFake(), csvDrop(spec)));
  assert.equal(result(report, "C10").status, "pass");
  assert.equal(report.importable, true, failingOf(report));
  const withOpening = check(run(emptyFake(), csvDrop({ ...spec, opening: "0" })));
  assert.deepEqual(codes(withOpening, "C2"), ["first-import-opening"]);
});
