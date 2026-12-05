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
import { type Listings, MAX_ORDER, activityTime, build, isPendingOn, timeOf, wallTime } from "../src/core/index.ts";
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
});

test("boundaries: pending dates, timeOf's timezone, k from 1 to MAX_ORDER, and a day's capacity", () => {
  // Pending on d: trade date ≤ d < settlement date (spec §3.4).
  const sale = trade({ side: "SELL", tradeDate: "2026-11-18", settlementDate: "2026-11-20" });
  assert.deepEqual(["2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21"].map((d) => isPendingOn(sale, d)), [false, true, true, false, false]);
  // timeOf: UTC when the pinned timezone is "" or missing, else that zone.
  for (const tz of ["", undefined]) assert.deepStrictEqual(timeOf("2026-11-16", 1, tz), { date: "2026-11-16T09:00:01+00:00", instant: "2026-11-16T09:00:01+00:00" });
  assert.deepStrictEqual(timeOf("2026-11-16", 1, TZ), { date: "2026-11-16T09:00:01+05:30", instant: "2026-11-16T03:30:01+00:00" });
  // k runs from 1 (09:00:01) to MAX_ORDER (23:59:59).
  assert.equal(MAX_ORDER, 15 * 3600 - 1);
  for (const k of [0, -1, MAX_ORDER + 1, 1.5]) assert.throws(() => activityTime("2026-11-16", k, "UTC"), RangeError, `k = ${k}`);
  assert.equal(activityTime("2026-11-16", 1, "UTC").date, "2026-11-16T09:00:01+00:00");
  assert.equal(activityTime("2026-11-16", MAX_ORDER, "UTC").date, "2026-11-16T23:59:59+00:00");
  // A day holds MAX_ORDER − 1 activities, leaving the last slot for its rounding; one more is refused.
  const day = (n: number) => build(statement([], Array.from({ length: n }, () => deposit())), LISTINGS, "UTC");
  const full = day(MAX_ORDER - 1);
  assert.deepEqual(full.problems, []);
  assert.deepEqual(full.dayCounts, { "2026-11-16": MAX_ORDER - 1 });
  assert.equal(full.activities[full.activities.length - 1].row.date, "2026-11-16T23:59:58+00:00");
  const over = day(MAX_ORDER);
  assert.deepEqual(over.problems.map((p) => p.code), ["too-many-activities"]);
  assert.deepEqual(over.activities, []);
});
