// The builder's edge cases (spec §3.2, §3.3, §3.5, §3.7, §4.3), each on a made-up statement built from
// scenario 1's: exact amounts, identical tuples and deposit dates, STT wiring, order ambiguity, times
// across DST changes and skipped dates, and the day's capacity. Record IDs are hashed here with
// node:crypto, and expected times worked out by hand from the zones' known offsets.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { DATE_CEILING, DATE_FLOOR, type Listings, MAX_ORDER, activityTime, build, isPendingOn, timeOf, wallTime } from "../src/core/index.ts";
import { Decimal, type LedgerRow, type Statement, type Trade, readDrop } from "../src/wealthspectrum/index.ts";

const D = (s: string) => Decimal.parse(s);
const TZ = "Asia/Kolkata";
const LISTINGS: Listings = {
  INE000X01014: { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" },
  INE000Y01012: { symbol: "EXPOW", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" },
  INF000Z01018: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF" },
};
const S01 = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"]
  .map((n) => readFileSync(`tests/fixtures/s01-inception/${n}.csv`, "utf8"))).statement!;
/** Scenario 1's T1: EXAMPLE INDUSTRIES LTD, 7 bought on NSE 16/11 at 100.125 + 0.0633, STT 0.70. */
const T1 = S01.trades.find((t) => t.tradeDate === "2026-11-16" && t.name === "EXAMPLE INDUSTRIES LTD")!;

let record = 100;
/** A made-up Transaction Statement row: T1 with some fields changed. */
const trade = (over: Partial<Trade> = {}): Trade => ({ ...T1, source: { file: 1, record, line: 3 + record++ }, ...over });
/** A made-up Cash Deposits row of 1,000 on 16/11. */
const deposit = (over: Partial<LedgerRow> = {}): LedgerRow => ({
  kind: "Cash Deposits", tranDate: "2026-11-16", setDate: "2026-11-16", buySell: Decimal.ZERO, income: Decimal.ZERO, expenses: Decimal.ZERO,
  depWith: D("1000"), balance: D("1000"), source: { file: 2, record, line: 3 + record++ }, ...over,
});
/** Scenario 1's statement with these trades (in this file order) and ledger. */
const statement = (trades: Trade[], ledger: LedgerRow[] = []): Statement => ({ ...S01, trades: trades.map((t, position) => ({ ...t, position })), ledger });
const ws1 = (tuple: unknown[]) => "ws1:" + createHash("sha256").update(JSON.stringify(tuple), "utf8").digest("hex");

test("the net unit price is exact too: 1.001 × (100000000000000 ± 0.0001)", () => {
  // As a binary64 number, 100000000000000.0001 is 100000000000000: the brokerage would vanish.
  const r = build(statement([trade({ quantity: D("1.001"), unitPrice: D("100000000000000.0000"), brkg: D("0.0001") })]), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  const buy = r.activities.find((a) => a.role === "trade")!;
  assert.equal(buy.row.unitPrice, "100000000000000.0001");
  assert.equal(buy.row.amount, "100100000000000.0001001");
  assert.equal(buy.cash.toString(), "-100100000000000.0001001");
  // And a sale: 1.001 × (100000000000000 − 0.0001), received in full.
  const sold = build(statement([trade({ side: "SELL", quantity: D("1.001"), unitPrice: D("100000000000000.0000"), brkg: D("0.0001") })]), LISTINGS, TZ);
  assert.deepEqual(sold.problems, []);
  const sell = sold.activities.find((a) => a.role === "trade")!;
  assert.equal(sell.row.unitPrice, "99999999999999.9999");
  assert.equal(sell.row.amount, "100099999999999.9998999");
  assert.equal(sell.cash.toString(), "100099999999999.9998999");
});

test("a day's BUY comes before its SELL of the same security, whatever the file order (spec §3.7)", () => {
  // T1 and a sale of the same 7 shares on the same day, settling the same day, the sale printed first.
  const r = build(statement([trade({ side: "SELL" }), trade()]), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.activities.map((a) => [a.role, a.row.activityType, a.order]), [["trade", "BUY", 1], ["stt", "FEE", 2], ["trade", "SELL", 3], ["stt", "FEE", 4]]);
  assert.equal(r.trades[r.activities[0].trade!].trade.position, 1, "the BUY is the second row in the file");
});

test("a trade's amount is quantity × net unit price exactly: 200000.001 × 10000.0001", () => {
  // The spike's non-integral amount: binary64 can't hold it (2000000030.0000002 after toFixed(7)).
  const r = build(statement([trade({ quantity: D("200000.001"), unitPrice: D("10000"), brkg: D("0.0001") })]), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  const buy = r.activities.find((a) => a.role === "trade")!;
  assert.equal(buy.row.unitPrice, "10000.0001");
  assert.equal(buy.row.amount, "2000000030.0000001");
  assert.equal(buy.cash.toString(), "-2000000030.0000001");
  assert.equal(r.trades[0].amount.toString(), "2000000030.0000001");
});

test("trades with equal tuple fields and equal deposits on one day get n = 0, 1 in file order, and deposits their Set Date", () => {
  // Two buys equal in every tuple field but with different STT (0.70 and 0.71; STT isn't in the
  // tuple), and two deposits of 1,000 set 16/11, the first traded 15/11.
  const trades = [trade(), trade({ stt: D("0.71"), settlementAmount: D("702.03") })];
  const deposits = [deposit({ tranDate: "2026-11-15" }), deposit()];
  const r = build(statement(trades, deposits), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  const tradeTuple = (n: number) => ["trade", "INE000X01014", "2026-11-16", "2026-11-16", "BUY", "NSE", "7", "100.125", "0.0633", n];
  // Each activity with its row: n counts in file order, so the first row of each pair gets 0.
  const want = [
    ["deposit", ["deposit", "2026-11-16", "1000", 0], deposits[0].source], ["deposit", ["deposit", "2026-11-16", "1000", 1], deposits[1].source],
    ["trade", tradeTuple(0), trades[0].source], ["stt", ["stt", ...tradeTuple(0)], trades[0].source],
    ["trade", tradeTuple(1), trades[1].source], ["stt", ["stt", ...tradeTuple(1)], trades[1].source],
  ];
  assert.deepEqual(r.activities.map((a) => [a.role, a.tuple, a.source]), want);
  // Six distinct record IDs, each the SHA-256 of its tuple.
  assert.deepEqual(r.activities.map((a) => a.row.sourceRecordId), want.map(([, t]) => ws1(t as unknown[])));
  assert.equal(new Set(r.activities.map((a) => a.row.sourceRecordId)).size, 6);
  // Each STT is its own trade's, and each trade's fee points back at it.
  assert.deepEqual(r.activities.filter((a) => a.role === "stt").map((a) => a.row.amount), ["0.7", "0.71"]);
  for (const [i, t] of r.trades.entries()) {
    assert.equal(t.stt, t.activity + 1);
    assert.equal(r.activities[t.stt!].trade, i);
    assert.equal(r.activities[t.stt!].row.amount, trades[i].stt.toString());
  }
  // Deposits are dated, and reach the ledger, on their Set Date, not their Tran Date.
  for (const a of r.activities.filter((x) => x.role === "deposit")) {
    assert.equal(a.localDate, "2026-11-16");
    assert.equal(a.cashDate, "2026-11-16");
    assert.ok(a.row.date.startsWith("2026-11-16T09:00:0"), a.row.date);
  }
  // An overlapping drop that also covers 15/11 (a trade and a deposit before these rows) gives the
  // same IDs, dates and times.
  const wider = build(statement([trade({ tradeDate: "2026-11-15", settlementDate: "2026-11-15" }), ...trades],
    [deposit({ tranDate: "2026-11-15", setDate: "2026-11-15" }), ...deposits]), LISTINGS, TZ);
  assert.deepEqual(wider.problems, []);
  const on16 = (xs: typeof r.activities) => xs.filter((a) => a.localDate === "2026-11-16").map((a) => [a.row.sourceRecordId, a.order, a.instant]);
  assert.deepEqual(on16(wider.activities), on16(r.activities));
});

test("the account's first deposits are titled Initial inflow and later ones Additional inflow, whatever earlier drops imported", () => {
  const titles = (ledger: LedgerRow[], stored?: { activityType: string; localDate: string }[]) =>
    build(statement([trade()], ledger), LISTINGS, TZ, stored).activities.filter((a) => a.role === "deposit").map((a) => [a.localDate, a.row.description, a.row.comment]);
  const on = (setDate: string, amount = "1000") => deposit({ tranDate: setDate, setDate, depWith: D(amount) });
  const initial = (date: string) => [date, "Initial inflow", "WealthSpectrum import"];
  const additional = (date: string) => [date, "Additional inflow", "WealthSpectrum import"];
  // Both of the first day's, in the file's order or not.
  assert.deepEqual(titles([on("2026-11-18"), on("2026-11-16"), on("2026-11-16", "5")]), [initial("2026-11-16"), initial("2026-11-16"), additional("2026-11-18")]);
  // A later drop: an earlier deposit is stored, or the same one is, or only rows that aren't deposits are.
  assert.deepEqual(titles([on("2026-11-18")], [{ activityType: "DEPOSIT", localDate: "2026-11-16" }]), [additional("2026-11-18")]);
  assert.deepEqual(titles([on("2026-11-16"), on("2026-11-18")], [{ activityType: "DEPOSIT", localDate: "2026-11-16" }]), [initial("2026-11-16"), additional("2026-11-18")]);
  assert.deepEqual(titles([on("2026-11-18")], [{ activityType: "CREDIT", localDate: "2026-11-16" }]), [initial("2026-11-18")]);
});

test("a day's deposits get the same times whatever order the Bank Book lists them in", () => {
  // ₹9 (twice, so occurrence numbers count too) and two amounts that are one paisa apart, set on 16/11,
  // listed in different orders by two exports, and a trade. ₹9 sorts after the large amounts as a
  // string, and the large amounts are the same JavaScript number, so only an exact comparison passes.
  const nine = (tranDate: string) => deposit({ depWith: D("9"), tranDate });
  const lo = deposit({ depWith: D("100000000000000.01") });
  const hi = deposit({ depWith: D("100000000000000.02") });
  assert.equal(Number("100000000000000.01"), Number("100000000000000.02"));
  const exports = [[nine("2026-11-16"), hi, nine("2026-11-15"), lo], [lo, nine("2026-11-15"), hi, nine("2026-11-16")]];
  const times = exports.map((ledger) => {
    const r = build(statement([trade()], ledger), LISTINGS, TZ);
    assert.deepEqual(r.problems, []);
    return r.activities.map((a) => [a.row.sourceRecordId, a.role, a.row.amount, a.order, a.instant, a.row.date, a.cash.toString()]);
  });
  assert.deepStrictEqual(times[1], times[0]);
  // The deposits' cash is exact too.
  assert.deepEqual(times[0].filter(([, role]) => role === "deposit").map((x) => x[6]), ["9", "9", "100000000000000.01", "100000000000000.02"]);
  // Smallest first: the two ₹9 deposits (n 0, 1) at 09:00:01 and 09:00:02, then …01 and …02.
  assert.deepEqual(times[0].map(([id, role, amount, order]) => [role, amount, order, id]), [
    ["deposit", "9", 1, ws1(["deposit", "2026-11-16", "9", 0])], ["deposit", "9", 2, ws1(["deposit", "2026-11-16", "9", 1])],
    ["deposit", "100000000000000.01", 3, ws1(["deposit", "2026-11-16", "100000000000000.01", 0])],
    ["deposit", "100000000000000.02", 4, ws1(["deposit", "2026-11-16", "100000000000000.02", 0])],
    ["trade", "701.3181", 5, ws1(["trade", "INE000X01014", "2026-11-16", "2026-11-16", "BUY", "NSE", "7", "100.125", "0.0633", 0])],
    ["stt", "0.7", 6, ws1(["stt", "trade", "INE000X01014", "2026-11-16", "2026-11-16", "BUY", "NSE", "7", "100.125", "0.0633", 0])],
  ]);
});

test("each trade's STT is the activity right after it, even when two STT amounts are equal", () => {
  // EXAMPLE POWER (INE000Y01012) and EXAMPLE INDUSTRIES (INE000X01014) buys on 16/11, both with STT
  // 0.70, POWER first in the file: the day's order puts INDUSTRIES first (ISIN order), so linking the
  // equal fees in file order would give each trade the other's.
  const power = trade({ name: "EXAMPLE POWER LTD", quantity: D("3"), unitPrice: D("233.33"), brkg: D("0.1") });
  const r = build(statement([power, trade()]), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  assert.equal(r.trades.length, 2);
  assert.deepEqual(r.activities.map((a) => [a.role, r.trades[a.trade!].isin]),
    [["trade", "INE000X01014"], ["stt", "INE000X01014"], ["trade", "INE000Y01012"], ["stt", "INE000Y01012"]]);
  assert.deepEqual(r.trades.map((t) => [t.isin, t.activity, t.stt]), [["INE000Y01012", 2, 3], ["INE000X01014", 0, 1]]);
  for (const [i, t] of r.trades.entries()) {
    assert.equal(t.trade.stt.toString(), "0.7");
    assert.equal(t.stt, t.activity + 1, `trade ${i}: its STT follows it`);
    assert.equal(r.activities[t.stt!].role, "stt");
    assert.equal(r.activities[t.stt!].trade, i);
    assert.equal(r.activities[t.activity].trade, i);
  }
});

test("order ambiguity compares net unit prices and quantities (spec §3.7)", () => {
  // Two sales of 4 EXAMPLE INDUSTRIES on 19/11, settling 20/11 and 23/11 (the second is record r2).
  const pair = (second: Partial<Trade>) => {
    const a = trade({ side: "SELL", tradeDate: "2026-11-19", settlementDate: "2026-11-20", quantity: D("4"), unitPrice: D("105"), brkg: D("0.063") });
    const b = trade({ side: "SELL", tradeDate: "2026-11-19", settlementDate: "2026-11-23", quantity: D("4"), unitPrice: D("105"), brkg: D("0.063"), ...second });
    const r = build(statement([a, b]), LISTINGS, TZ);
    return r.problems.map((p) => [p.code, p.record === b.source.record]);
  };
  // 105 − 0.063 and 105.001 − 0.064 are the same net price, 104.937: accepted.
  assert.deepEqual(pair({ unitPrice: D("105.001"), brkg: D("0.064") }), []);
  // 105 − 0.063 and 105 − 0.064: the same gross price, but not the same net: refused at the second.
  assert.deepEqual(pair({ brkg: D("0.064") }), [["order-ambiguous", true]]);
  // The same net price, 4 and 5 shares: refused.
  assert.deepEqual(pair({ quantity: D("5") }), [["order-ambiguous", true]]);
  // Buys too: 7 and 3 at T1's prices, settling 16/11 and 18/11.
  const buys = build(statement([trade(), trade({ quantity: D("3"), settlementDate: "2026-11-18" })]), LISTINGS, TZ);
  assert.deepEqual(buys.problems.map((p) => p.code), ["order-ambiguous"]);
  // Different prices or quantities on one settlement date aren't ambiguous: they're in one section.
  assert.deepEqual(build(statement([trade(), trade({ quantity: D("3"), brkg: D("0.07") })]), LISTINGS, TZ).problems, []);
});

test("order ambiguity is reported at the first trade completing a pair that differs in settlement date and (net price, quantity)", () =>
  hegel.test((tc) => {
    // Same-day buys of one security, each drawing one of two settlement dates, prices and quantities.
    const n = tc.draw(gs.integers({ minValue: 1, maxValue: 6 }));
    const trades = Array.from({ length: n }, () => trade({
      settlementDate: tc.draw(gs.sampledFrom(["2026-11-16", "2026-11-18"])),
      brkg: D(tc.draw(gs.sampledFrom(["0.0633", "0.0634"]))),
      quantity: D(tc.draw(gs.sampledFrom(["7", "3"]))),
    }));
    // The definition, pair by pair.
    const key = (t: Trade) => `${t.unitPrice.add(t.brkg)} ${t.quantity}`;
    const first = trades.findIndex((b, j) => trades.slice(0, j).some((a) => a.settlementDate !== b.settlementDate && key(a) !== key(b)));
    const r = build(statement(trades), LISTINGS, TZ);
    assert.deepEqual(r.problems.map((p) => [p.code, p.record]), first < 0 ? [] : [["order-ambiguous", trades[first].source.record]]);
  }, { testCases: 300 }));

test("a missing ISIN is a problem with positions and a fixed message only", () => {
  const etf = trade({ name: "EXAMPLE NIFTY 50 ETF", quantity: D("48"), unitPrice: D("20.115"), brkg: D("0.0121"), stt: Decimal.ZERO });
  const st = statement([trade(), etf]);
  const r = build({ ...st, isinByName: new Map([...st.isinByName].filter(([name]) => name !== "EXAMPLE NIFTY 50 ETF")) }, LISTINGS, TZ);
  const { record, line } = etf.source;
  assert.deepStrictEqual(r.problems, [{
    code: "no-isin", file: 1, report: "transactionStatement", record, line,
    message: `File 1 (Transaction Statement), record ${record} (line ${line}) has a traded security whose ISIN isn't in the dropped files. Add a corrected report for the same period: an Open Lots report or Statement of Capital Gain/Loss that lists the security.`,
  }]);
});

test("times across DST changes are 09:00:01 local with that day's offset (worked out by hand)", () => {
  // [zone, date, offset at 09:00 local, the UTC instant], from each zone's rules:
  // Los Angeles: PDT (−07:00) from 2am on Sun 8/3/2026, PST (−08:00) from 2am on Sun 1/11/2026.
  // Anchorage: AKDT (−08:00) from 2am on 8/3/2026, AKST (−09:00) from 2am on 1/11/2026.
  // Auckland: NZST (+12:00) from 3am on Sun 5/4/2026, NZDT (+13:00) from 2am on Sun 27/9/2026.
  const cases: [string, string, string, string][] = [
    ["America/Los_Angeles", "2026-03-07", "-08:00", "2026-03-07T17:00:01+00:00"],
    ["America/Los_Angeles", "2026-03-08", "-07:00", "2026-03-08T16:00:01+00:00"],
    ["America/Los_Angeles", "2026-11-01", "-08:00", "2026-11-01T17:00:01+00:00"],
    ["America/Anchorage", "2026-03-08", "-08:00", "2026-03-08T17:00:01+00:00"],
    ["America/Anchorage", "2026-11-01", "-09:00", "2026-11-01T18:00:01+00:00"],
    ["Pacific/Auckland", "2026-04-04", "+13:00", "2026-04-03T20:00:01+00:00"],
    ["Pacific/Auckland", "2026-04-05", "+12:00", "2026-04-04T21:00:01+00:00"],
    ["Pacific/Auckland", "2026-09-26", "+12:00", "2026-09-25T21:00:01+00:00"],
    ["Pacific/Auckland", "2026-09-27", "+13:00", "2026-09-26T20:00:01+00:00"],
  ];
  for (const [zone, date, offset, instant] of cases) {
    assert.deepStrictEqual(activityTime(date, 1, zone), { date: `${date}T09:00:01${offset}`, instant }, `${zone} ${date}`);
  }
});

test("a date the pinned timezone skipped is refused with a fixed message naming no zone (Pacific/Apia, 30/12/2011)", () => {
  // Samoa went from −10:00 to +14:00 at the end of 29/12/2011: 30/12 never happened there.
  assert.equal(wallTime("2011-12-30", 1, "Pacific/Apia"), undefined);
  assert.throws(() => activityTime("2011-12-30", 1, "Pacific/Apia"), RangeError);
  assert.deepStrictEqual(activityTime("2011-12-29", 1, "Pacific/Apia"), { date: "2011-12-29T09:00:01-10:00", instant: "2011-12-29T19:00:01+00:00" });
  assert.deepStrictEqual(activityTime("2011-12-31", 1, "Pacific/Apia"), { date: "2011-12-31T09:00:01+14:00", instant: "2011-12-30T19:00:01+00:00" });
  const on = (d: string) => ({ tradeDate: d, settlementDate: d });
  const message = (kind: string, file: number, r: number, l: number) =>
    `File ${file} (${kind}), record ${r} (line ${l}) has an activity on a date or at a time the pinned timezone skips, so it can't be given its time.`;
  // A trade on 30/12: refused at its Transaction Statement row.
  const t = trade(on("2011-12-30"));
  const r = build(statement([trade(on("2011-12-29")), t]), LISTINGS, "Pacific/Apia");
  assert.deepStrictEqual(r.problems, [{
    code: "skipped-local-time", file: 1, report: "transactionStatement", record: t.source.record, line: t.source.line,
    message: message("Transaction Statement", 1, t.source.record, t.source.line),
  }]);
  assert.deepEqual(r.activities, []);
  // A deposit set 30/12: refused at its Bank Book row.
  const dep = deposit({ tranDate: "2011-12-30", setDate: "2011-12-30" });
  const rd = build(statement([], [dep]), LISTINGS, "Pacific/Apia");
  assert.deepEqual(rd.problems.map((p) => [p.code, p.report, p.record, p.message]), [["skipped-local-time", "bankBook", dep.source.record, message("Bank Book", 2, dep.source.record, dep.source.line)]]);
  // The same drops elsewhere are fine.
  assert.deepEqual(build(statement([t]), LISTINGS, TZ).problems, []);
  // timeOf, for a rounding built later, says so instead of throwing.
  assert.equal(timeOf("2011-12-30", 1, "Pacific/Apia"), undefined);
  assert.deepStrictEqual(timeOf("2011-12-31", 1, "Pacific/Apia"), { date: "2011-12-31T09:00:01+14:00", instant: "2011-12-30T19:00:01+00:00" });
});

test("activities dated before 1 January 1990 or after 31 December 2099 are refused with a fixed message (spec §3.7)", () => {
  assert.equal(DATE_FLOOR, "1990-01-01");
  assert.equal(DATE_CEILING, "2099-12-31");
  // Asia/Kolkata had +05:21:10 until 1942 and Africa/Monrovia −00:44:30 until 1972, offsets RFC 3339
  // can't write; from 1990 they're +05:30 and +00:00.
  for (const zone of ["Asia/Kolkata", "Africa/Monrovia", "UTC"]) {
    assert.equal(wallTime("1989-12-31", 1, zone), undefined, `${zone} 31/12/1989`);
    assert.equal(timeOf("1989-12-31", 1, zone), undefined);
    assert.throws(() => activityTime("1989-12-31", 1, zone), RangeError);
  }
  assert.deepStrictEqual(wallTime("1990-01-01", 1, "Asia/Kolkata"), { date: "1990-01-01T09:00:01+05:30", instant: "1990-01-01T03:30:01+00:00" });
  assert.deepStrictEqual(wallTime("1990-01-01", 1, "Africa/Monrovia"), { date: "1990-01-01T09:00:01+00:00", instant: "1990-01-01T09:00:01+00:00" });
  // Year 99, which Date.UTC would read as 1999.
  assert.equal(wallTime("0099-06-15", 1, "UTC"), undefined);
  // 31/12/2099 has times; 1/1/2100 and 31/12/9999 don't (in Etc/GMT+12, 12:00 on 31/12/9999 is
  // already year 10000 in UTC). Etc/GMT+12 is −12:00 and Pacific/Kiritimati +14:00, the extremes.
  assert.deepStrictEqual(wallTime("2099-12-31", 1, "Etc/GMT+12"), { date: "2099-12-31T09:00:01-12:00", instant: "2099-12-31T21:00:01+00:00" });
  assert.deepStrictEqual(wallTime("2099-12-31", 1, "Pacific/Kiritimati"), { date: "2099-12-31T09:00:01+14:00", instant: "2099-12-30T19:00:01+00:00" });
  assert.deepStrictEqual(wallTime("2099-12-31", MAX_ORDER, "Etc/GMT+12"), { date: "2099-12-31T20:59:59-12:00", instant: "2100-01-01T08:59:59+00:00" });
  for (const date of ["2100-01-01", "9999-12-31"]) {
    for (const zone of ["Etc/GMT+12", "Pacific/Kiritimati", "UTC"]) {
      assert.equal(wallTime(date, 1, zone), undefined, `${zone} ${date}`);
      assert.equal(timeOf(date, 1, zone), undefined);
    }
  }
  const message = (kind: string, file: number, r: number, l: number) =>
    `File ${file} (${kind}), record ${r} (line ${l}) has an activity dated before 1 January 1990 or after 31 December 2099, outside the dates this add-on handles.`;
  const old = trade({ tradeDate: "1989-12-31", settlementDate: "1989-12-31" });
  assert.deepStrictEqual(build(statement([old]), LISTINGS, TZ).problems, [{
    code: "date-out-of-range", file: 1, report: "transactionStatement", record: old.source.record, line: old.source.line,
    message: message("Transaction Statement", 1, old.source.record, old.source.line),
  }]);
  const dep = deposit({ tranDate: "0099-06-15", setDate: "0099-06-15" });
  assert.deepEqual(build(statement([], [dep]), LISTINGS, TZ).problems.map((p) => [p.code, p.report, p.record, p.message]),
    [["date-out-of-range", "bankBook", dep.source.record, message("Bank Book", 2, dep.source.record, dep.source.line)]]);
  assert.deepEqual(build(statement([trade({ tradeDate: "1990-01-01", settlementDate: "1990-01-01" })]), LISTINGS, "Africa/Monrovia").problems, []);
  // After the ceiling: a trade on 9999-12-31 and a deposit on 1/1/2100, each at its row; 31/12/2099 builds.
  const late = trade({ tradeDate: "9999-12-31", settlementDate: "9999-12-31" });
  assert.deepStrictEqual(build(statement([late]), LISTINGS, "Etc/GMT+12").problems, [{
    code: "date-out-of-range", file: 1, report: "transactionStatement", record: late.source.record, line: late.source.line,
    message: message("Transaction Statement", 1, late.source.record, late.source.line),
  }]);
  const next = deposit({ tranDate: "2100-01-01", setDate: "2100-01-01" });
  assert.deepEqual(build(statement([], [next]), LISTINGS, "Pacific/Kiritimati").problems.map((p) => [p.code, p.report, p.record]),
    [["date-out-of-range", "bankBook", next.source.record]]);
  for (const zone of ["Etc/GMT+12", "Pacific/Kiritimati"]) {
    assert.deepEqual(build(statement([trade({ tradeDate: "2099-12-31", settlementDate: "2099-12-31" })]), LISTINGS, zone).problems, [], zone);
  }
});

test("boundaries: pending dates, timeOf's timezone, k from 1 to MAX_ORDER, and a day's capacity", () => {
  // Pending on d: trade date ≤ d < settlement date (spec §3.4).
  const sale = trade({ side: "SELL", tradeDate: "2026-11-18", settlementDate: "2026-11-20" });
  assert.deepEqual(["2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21"].map((d) => isPendingOn(sale, d)), [false, true, true, false, false]);
  // timeOf: UTC when the pinned timezone is "" or missing, else that zone.
  for (const tz of ["", undefined]) assert.deepStrictEqual(timeOf("2026-11-16", 1, tz), { date: "2026-11-16T09:00:01+00:00", instant: "2026-11-16T09:00:01+00:00" });
  assert.deepStrictEqual(timeOf("2026-11-16", 1, TZ), { date: "2026-11-16T09:00:01+05:30", instant: "2026-11-16T03:30:01+00:00" });
  // k runs from 1 (09:00:01) to MAX_ORDER (20:59:59): every time more than 3 hours before the next
  // midnight, so a 3-hour disagreement between the browser's and Wealthfolio's tz rules keeps the date.
  assert.equal(MAX_ORDER, 43_199);
  for (const k of [0, -1, MAX_ORDER + 1, 1.5]) assert.throws(() => activityTime("2026-11-16", k, "UTC"), RangeError, `k = ${k}`);
  assert.equal(activityTime("2026-11-16", 1, "UTC").date, "2026-11-16T09:00:01+00:00");
  assert.equal(activityTime("2026-11-16", MAX_ORDER, "UTC").date, "2026-11-16T20:59:59+00:00");
  // A day holds MAX_ORDER − 1 activities, leaving the last slot for its rounding; one more is refused.
  const day = (n: number) => build(statement([], Array.from({ length: n }, () => deposit())), LISTINGS, "UTC");
  const full = day(MAX_ORDER - 1);
  assert.deepEqual(full.problems, []);
  assert.deepEqual(full.dayCounts, { "2026-11-16": MAX_ORDER - 1 });
  assert.equal(full.activities[full.activities.length - 1].row.date, "2026-11-16T20:59:58+00:00");
  // The slot kept for the day's rounding is still a time.
  assert.deepStrictEqual(timeOf("2026-11-16", full.dayCounts["2026-11-16"] + 1, "UTC"), { date: "2026-11-16T20:59:59+00:00", instant: "2026-11-16T20:59:59+00:00" });
  const over = day(MAX_ORDER);
  assert.deepEqual(over.problems.map((p) => p.code), ["too-many-activities"]);
  // A count, not deepEqual: a failure listing 43,199 activities would take minutes to print.
  assert.equal(over.activities.length, 0);
});
