// The builder in detail (spec §2.1, §3.2, §3.3, §3.5, §3.7, §4.1, §4.3, §5): each test pins one
// behaviour a plausible wrong builder would get wrong, on made-up statements built from scenario 1's
// or on fixture drops dropped in another file order. Record IDs and name hashes are hashed here with
// node:crypto; expected times are worked out by hand from the zones' rules.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type BuildResult, type Listings, MAX_ORDER, activityTime, build, isPendingOn, nameHash, sha256Hex, timeOf, wallTime } from "../src/core/index.ts";
import { Decimal, type LedgerRow, type Source, type Statement, type Trade, readDrop } from "../src/wealthspectrum/index.ts";
import { parseCsv } from "./support/layout.ts";

const D = (s: string) => Decimal.parse(s);
const TZ = "Asia/Kolkata";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const ws1 = (tuple: unknown[]) => "ws1:" + sha(JSON.stringify(tuple));

const ISINS = { INDUSTRIES: "INE000X01014", POWER: "INE000Y01012", ETF: "INF000Z01018", ALPHA: "INE100A01010", BETA: "INE20AA01017" };
const listing = (symbol: string, instrumentType = "EQUITY") => ({ symbol, exchangeMic: "XNSE", quoteCcy: "INR", instrumentType });
const LISTINGS: Listings = {
  [ISINS.INDUSTRIES]: listing("EXIND"), [ISINS.POWER]: listing("EXPOW"), [ISINS.ETF]: listing("EXETF", "ETF"),
  [ISINS.ALPHA]: listing("EXALP"), [ISINS.BETA]: listing("EXBET"),
};
const S01_FILES = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"]
  .map((n) => readFileSync(`tests/fixtures/s01-inception/${n}.csv`, "utf8"));
const S01 = readDrop(S01_FILES).statement!;
const NAMES = new Map([...S01.isinByName, ["EXAMPLE INDUSTRIES LIMITED", ISINS.INDUSTRIES], ["EXAMPLE ALPHA LTD", ISINS.ALPHA], ["EXAMPLE BETA LTD", ISINS.BETA]]);
/** Scenario 1's T1: EXAMPLE INDUSTRIES LTD, 7 bought on NSE 16/11 at 100.125 + 0.0633, STT 0.70. */
const T1 = S01.trades.find((t) => t.tradeDate === "2026-11-16" && t.name === "EXAMPLE INDUSTRIES LTD")!;

let record = 500;
const trade = (over: Partial<Trade> = {}): Trade => ({ ...T1, source: { file: 1, record, line: 3 + record++ }, ...over });
const deposit = (over: Partial<LedgerRow> = {}): LedgerRow => ({
  kind: "Cash Deposits", tranDate: "2026-11-16", setDate: "2026-11-16", buySell: Decimal.ZERO, income: Decimal.ZERO, expenses: Decimal.ZERO,
  depWith: D("1000"), balance: D("1000"), source: { file: 2, record, line: 3 + record++ }, ...over,
});
/** Scenario 1's statement with these trades (in this file order) and ledger, and some extra names. */
const statement = (trades: Trade[], ledger: LedgerRow[] = []): Statement =>
  ({ ...S01, trades: trades.map((t, position) => ({ ...t, position })), ledger, isinByName: NAMES });
const tupleOf = (t: Trade, isin: string, n: number) =>
  ["trade", isin, t.tradeDate, t.settlementDate, t.side, t.exchange, t.quantity.toString(), t.unitPrice.toString(), t.brkg.toString(), n];
/** Nothing is built on a refusal. (Counts, not deepEqual: a failure listing thousands of built
 * activities would take minutes and gigabytes to print.) */
const refused = (r: BuildResult) => {
  assert.equal(r.activities.length, 0, "no activities on a refusal");
  assert.equal(r.trades.length, 0, "no trades on a refusal");
  assert.equal(Object.keys(r.dayCounts).length, 0, "no dayCounts on a refusal");
};
const permutations = <T>(xs: T[]): T[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));

// ---- order

test("a BUY settling after a same-day SELL of the security still comes first, and is pending until it settles", () => {
  // Both traded 16/11: the sale, printed first, settles 17/11; the buy 18/11.
  const sell = trade({ side: "SELL", settlementDate: "2026-11-17", stt: D("0.71") });
  const buy = trade({ settlementDate: "2026-11-18" });
  const r = build(statement([sell, buy]), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.activities.map((a) => [a.role, a.row.activityType, a.cashDate, a.order]),
    [["trade", "BUY", "2026-11-18", 1], ["stt", "FEE", "2026-11-18", 2], ["trade", "SELL", "2026-11-17", 3], ["stt", "FEE", "2026-11-17", 4]]);
  assert.deepEqual(["2026-11-15", "2026-11-16", "2026-11-17", "2026-11-18"].map((d) => isPendingOn(buy, d)), [false, true, true, false]);
  assert.deepEqual(["2026-11-16", "2026-11-17"].map((d) => isPendingOn(sell, d)), [true, false]);
});

test("ISINs are ordered as strings: INE100A01010 before INE20AA01017, which numeric collation reverses", () => {
  assert.ok(ISINS.ALPHA < ISINS.BETA && ISINS.ALPHA.localeCompare(ISINS.BETA, "en", { numeric: true }) > 0);
  const beta = trade({ name: "EXAMPLE BETA LTD" });
  const alpha = trade({ name: "EXAMPLE ALPHA LTD" });
  const r = build(statement([beta, alpha]), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.activities.map((a) => [a.role, a.row.symbol, a.order]), [["trade", "EXALP", 1], ["stt", "", 2], ["trade", "EXBET", 3], ["stt", "", 4]]);
});

test("trades are taken in Transaction Statement position, not the order of the array", () => {
  // Equal tuples, told apart by STT and source: position 0 is listed second in the array.
  const first = trade({ stt: D("0.70") });
  const second = trade({ stt: D("0.71"), settlementAmount: D("702.03") });
  const r = build({ ...statement([]), trades: [{ ...second, position: 1 }, { ...first, position: 0 }] }, LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.trades.map((t) => [t.trade.position, t.trade.source.record]), [[0, first.source.record], [1, second.source.record]]);
  assert.deepEqual(r.activities.map((a) => [a.role, a.tuple.at(-1), a.source.record, a.row.amount]), [
    ["trade", 0, first.source.record, "701.3181"], ["stt", 0, first.source.record, "0.7"],
    ["trade", 1, second.source.record, "701.3181"], ["stt", 1, second.source.record, "0.71"],
  ]);
});

// ---- occurrence counting

test("n counts identical tuples only, across interleaved variants of every field, aliases and equal-value pairs", () => {
  const same = () => trade();
  // [row, ISIN, n]: three identical rows (one under another printed name with the same ISIN) among
  // rows that differ in one field each, and two that match the first in net price or in amount only.
  const rows: [Trade, string, number][] = [
    [same(), ISINS.INDUSTRIES, 0],
    [trade({ name: "EXAMPLE POWER LTD" }), ISINS.POWER, 0],
    [trade({ name: "EXAMPLE INDUSTRIES LIMITED" }), ISINS.INDUSTRIES, 1],
    [trade({ tradeDate: "2026-11-15" }), ISINS.INDUSTRIES, 0],
    [trade({ side: "SELL" }), ISINS.INDUSTRIES, 0],
    [trade({ exchange: "BSE" }), ISINS.INDUSTRIES, 0],
    [same(), ISINS.INDUSTRIES, 2],
    [trade({ quantity: D("8") }), ISINS.INDUSTRIES, 0],
    [trade({ unitPrice: D("100.126") }), ISINS.INDUSTRIES, 0],
    [trade({ brkg: D("0.0634") }), ISINS.INDUSTRIES, 0],
    [trade({ unitPrice: D("100.1"), brkg: D("0.0883") }), ISINS.INDUSTRIES, 0], // net 100.1883, as T1's
    [trade({ quantity: D("3.5"), unitPrice: D("200.3133") }), ISINS.INDUSTRIES, 0], // amount 701.3181, as T1's
    [trade({ unitPrice: D("100.1"), brkg: D("0.0883") }), ISINS.INDUSTRIES, 1],
  ];
  // Three equal deposits, each with the running balance after it.
  const deposits = ["1000", "2000", "3000"].map((balance) => deposit({ balance: D(balance) }));
  const r = build(statement(rows.map(([t]) => t), deposits), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  for (const [i, [t, isin, n]] of rows.entries()) {
    const bt = r.trades[i];
    const tuple = tupleOf(t, isin, n);
    assert.deepEqual(r.activities[bt.activity].tuple, tuple, `row ${i}`);
    assert.equal(r.activities[bt.activity].row.sourceRecordId, ws1(tuple), `row ${i}`);
    assert.deepEqual(r.activities[bt.stt!].tuple, ["stt", ...tuple]);
    assert.equal(r.activities[bt.stt!].row.sourceRecordId, ws1(["stt", ...tuple]));
    // Each fill keeps and hashes its own printed name, an alias included (not one name per ISIN).
    assert.equal(bt.trade.name, t.name, `row ${i}: name`);
    assert.equal(bt.nameHash, sha(t.name), `row ${i}: name hash`);
    assert.equal(r.activities[bt.activity].row.metadata!.nameHash, sha(t.name), `row ${i}: metadata name hash`);
  }
  const dep = r.activities.filter((a) => a.role === "deposit");
  assert.deepEqual(dep.map((a) => [a.tuple, a.row.sourceRecordId, a.source]), [0, 1, 2].map((n) => {
    const tuple = ["deposit", "2026-11-16", "1000", n];
    return [tuple, ws1(tuple), deposits[n].source];
  }));
});

// ---- exactness

test("decimals no binary64 number holds stay exact in every sent and tupled field", () => {
  // 100000000000000.001, …0001 and …01 each read as another number through Number().
  for (const s of ["100000000000000.001", "100000000000000.0001", "100000000000000.01"]) assert.notEqual(String(Number(s)), s);
  const cash = D("100000000000000.01");
  const quantity = trade({ quantity: D("100000000000000.001"), unitPrice: D("1"), brkg: D("0"), stt: cash, settlementAmount: cash });
  const price = trade({ side: "SELL", quantity: D("1"), unitPrice: D("100000000000000.0001"), brkg: D("0"), stt: cash, settlementAmount: cash });
  const brkg = trade({ quantity: D("1"), unitPrice: D("1"), brkg: D("100000000000000.0001"), stt: cash, settlementAmount: cash });
  const dep = deposit({ depWith: cash, balance: cash });
  const r = build(statement([quantity, price, brkg], [dep]), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  const want: [Trade, string, string, string, string][] = [
    // [row, quantity, net unit price, amount, signed Settlement Amount]
    [quantity, "100000000000000.001", "1", "100000000000000.001", "-100000000000000.01"],
    [price, "1", "100000000000000.0001", "100000000000000.0001", "100000000000000.01"],
    [brkg, "1", "100000000000001.0001", "100000000000001.0001", "-100000000000000.01"],
  ];
  for (const [i, [t, q, unit, amount, settlement]] of want.entries()) {
    const bt = r.trades[i];
    const a = r.activities[bt.activity];
    assert.deepEqual([a.row.quantity, a.row.unitPrice, a.row.amount], [q, unit, amount], `trade ${i}: row`);
    assert.deepEqual(a.row.metadata, { settlementDate: "2026-11-16", stt: "100000000000000.01", settlementAmount: settlement, nameHash: sha("EXAMPLE INDUSTRIES LTD") });
    assert.deepEqual(a.tuple, tupleOf(t, ISINS.INDUSTRIES, 0));
    assert.equal(a.row.sourceRecordId, ws1(tupleOf(t, ISINS.INDUSTRIES, 0)), `trade ${i}: ID`);
    assert.deepEqual([bt.unitPrice.toString(), bt.amount.toString(), bt.settlementAmount.toString()], [unit, amount, settlement], `trade ${i}: built trade`);
    assert.deepEqual(a.tuple.slice(6, 9), [t.quantity.toString(), t.unitPrice.toString(), t.brkg.toString()]);
    assert.equal(a.cash.toString(), t.side === "BUY" ? `-${amount}` : amount);
    const fee = r.activities[bt.stt!];
    assert.deepEqual([fee.row.amount, fee.cash.toString()], ["100000000000000.01", "-100000000000000.01"]);
    assert.equal(fee.row.sourceRecordId, ws1(["stt", ...tupleOf(t, ISINS.INDUSTRIES, 0)]), `trade ${i}: fee ID`);
  }
  const d = r.activities.find((a) => a.role === "deposit")!;
  assert.deepEqual([d.row.amount, d.tuple, d.cash.toString()], ["100000000000000.01", ["deposit", "2026-11-16", "100000000000000.01", 0], "100000000000000.01"]);
});

test("occurrence numbers compare quantities exactly: 100000000000000.001, .002, then .001 again give n = 0, 0, 1", () => {
  const fill = (q: string) => trade({ quantity: D(q), unitPrice: D("1"), brkg: D("0") });
  const rows = [fill("100000000000000.001"), fill("100000000000000.002"), fill("100000000000000.001")];
  const r = build(statement(rows), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  for (const [i, n] of [0, 0, 1].entries()) {
    const tuple = tupleOf(rows[i], ISINS.INDUSTRIES, n);
    const bt = r.trades[i];
    assert.deepEqual(r.activities[bt.activity].tuple, tuple, `row ${i}`);
    assert.equal(r.activities[bt.activity].row.sourceRecordId, ws1(tuple), `row ${i}: ID`);
    assert.equal(r.activities[bt.stt!].row.sourceRecordId, ws1(["stt", ...tuple]), `row ${i}: fee ID`);
  }
});

test("each fill keeps its own STT and Settlement Amount, and its fee takes its own trade's n", () => {
  // Two one-share buys at 5, equal in every tuple field: STT 0.00 and 0.01, Settlement Amounts 5.00 and 5.01.
  const one = (stt: string, settlement: string) => trade({ quantity: D("1"), unitPrice: D("5"), brkg: D("0"), stt: D(stt), settlementAmount: D(settlement) });
  const a = one("0.00", "5.00"), b = one("0.01", "5.01");
  const r = build(statement([a, b]), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  const [ta, tb] = r.trades;
  const meta = (stt: string, settlementAmount: string) => ({ settlementDate: "2026-11-16", stt, settlementAmount, nameHash: sha("EXAMPLE INDUSTRIES LTD") });
  assert.deepEqual(r.activities[ta.activity].row.metadata, meta("0", "-5"));
  assert.deepEqual(r.activities[tb.activity].row.metadata, meta("0.01", "-5.01"));
  assert.deepEqual([ta.settlementAmount.toString(), tb.settlementAmount.toString()], ["-5", "-5.01"]);
  assert.equal(ta.stt, undefined, "no fee for zero STT");
  const tuple = tupleOf(b, ISINS.INDUSTRIES, 1);
  assert.deepEqual(r.activities[tb.activity].tuple, tuple);
  assert.deepEqual(r.activities[tb.stt!].tuple, ["stt", ...tuple]);
  assert.equal(r.activities[tb.stt!].row.sourceRecordId, ws1(["stt", ...tuple]));
  assert.equal(r.activities.length, 3);
});

test("settlement dates compare as whole dates: a 30/11 settlement comes before a 1/12 one, for buys and sales", () => {
  for (const side of ["BUY", "SELL"] as const) {
    const early = trade({ side, tradeDate: "2026-11-30", settlementDate: "2026-11-30" });
    const late = trade({ side, tradeDate: "2026-11-30", settlementDate: "2026-12-01" });
    const r = build(statement([late, early]), LISTINGS, TZ);
    assert.deepEqual(r.problems, [], side);
    assert.deepEqual(r.activities.map((a) => [a.role, r.trades[a.trade!].trade.settlementDate]),
      [["trade", "2026-11-30"], ["stt", "2026-11-30"], ["trade", "2026-12-01"], ["stt", "2026-12-01"]], side);
  }
});

// ---- STT ownership

test("each fee belongs to its own trade in every file order, across BUYs and SELLs settling on different days", () => {
  // One security on 16/11: two buys and two sales, each pair at one price, settling on different
  // days, each with its own STT.
  const rows = [
    trade({ settlementDate: "2026-11-16", stt: D("0.70") }),
    trade({ settlementDate: "2026-11-18", stt: D("0.71") }),
    trade({ side: "SELL", quantity: D("3"), settlementDate: "2026-11-17", stt: D("0.31") }),
    trade({ side: "SELL", quantity: D("3"), settlementDate: "2026-11-19", stt: D("0.32") }),
  ];
  let reference: unknown;
  for (const order of permutations(rows)) {
    const r = build(statement(order), LISTINGS, TZ);
    assert.deepEqual(r.problems, []);
    for (const [i, bt] of r.trades.entries()) {
      const t = order[i];
      const fee = r.activities[bt.stt!];
      assert.equal(bt.trade.source, t.source);
      assert.equal(bt.stt, bt.activity + 1);
      assert.equal(fee.trade, i, "the fee points back at its trade");
      assert.equal(fee.role, "stt");
      assert.deepEqual(fee.tuple, ["stt", ...tupleOf(t, ISINS.INDUSTRIES, 0)]);
      assert.equal(fee.row.sourceRecordId, ws1(["stt", ...tupleOf(t, ISINS.INDUSTRIES, 0)]));
      assert.equal(fee.row.amount, t.stt.toString());
      assert.equal(fee.cash.toString(), `-${t.stt}`);
      assert.equal(fee.cashDate, t.settlementDate);
      assert.deepEqual(fee.source, t.source);
    }
    // And the day's activities are the same whatever the file order.
    const day = r.activities.map((a) => [a.row.sourceRecordId, a.order, a.instant, a.row.amount]);
    if (reference === undefined) reference = day;
    assert.deepEqual(day, reference);
  }
});

test("a fee goes with nonzero STT, whatever the security: none for a zero-STT share, one for an ETF with STT", () => {
  const share = trade({ stt: Decimal.ZERO, settlementAmount: D("701.32") });
  const etf = trade({ name: "EXAMPLE NIFTY 50 ETF", quantity: D("10"), unitPrice: D("20"), brkg: D("0.01"), stt: D("0.02") });
  const r = build(statement([share, etf]), LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.activities.map((a) => [a.role, a.row.amount, a.trade]), [["trade", "701.3181", 0], ["trade", "200.1", 1], ["stt", "0.02", 1]]);
  assert.deepEqual(r.trades.map((t) => t.stt), [undefined, 2]);
});

// ---- the ambiguity key

test("order ambiguity: exact net prices and quantities, every section, every group (spec §3.7)", () => {
  // Same-day buys of one security; the second settles 18/11, the first 16/11 unless given.
  const pair = (a: Partial<Trade>, b: Partial<Trade>) => {
    const x = trade({ ...a }), y = trade({ settlementDate: "2026-11-18", ...b });
    return { r: build(statement([x, y]), LISTINGS, TZ), x, y };
  };
  const ambiguousAt = (t: Trade) => [{
    code: "order-ambiguous", file: 1, report: "transactionStatement", record: t.source.record, line: t.source.line,
    message: `File 1 (Transaction Statement), record ${t.source.record} (line ${t.source.line}) has two same-day trades of one security on the same side with different settlement dates and different prices or quantities, so their order can't be fixed across imports.`,
  }];
  const accepted = (a: Partial<Trade>, b: Partial<Trade>) => assert.deepEqual(pair(a, b).r.problems, [], JSON.stringify([a, b]));
  const ambiguous = (a: Partial<Trade>, b: Partial<Trade>) => {
    const { r, y } = pair(a, b);
    assert.deepStrictEqual(r.problems, ambiguousAt(y), JSON.stringify([a, b]));
    refused(r);
  };
  // A buy's net price adds Brkg.: 100 + 0.06 = 100.01 + 0.05, but not 100.02 + 0.08.
  accepted({ unitPrice: D("100"), brkg: D("0.06") }, { unitPrice: D("100.01"), brkg: D("0.05") });
  ambiguous({ unitPrice: D("100"), brkg: D("0.06") }, { unitPrice: D("100.02"), brkg: D("0.08") });
  // Differences binary64 can't see: 100000000000000 + 0 against + 0.0001.
  ambiguous({ unitPrice: D("100000000000000"), brkg: D("0") }, { unitPrice: D("100000000000000"), brkg: D("0.0001") });
  ambiguous({ quantity: D("100000000000000.001"), unitPrice: D("1"), brkg: D("0") }, { quantity: D("100000000000000.002"), unitPrice: D("1"), brkg: D("0") });
  // 7 and 7.001 shares; 4 × 100 and 2 × 200 (one amount); net 10 × 23 and 102 × 3 (one string if unseparated).
  ambiguous({}, { quantity: D("7.001") });
  ambiguous({ quantity: D("4"), unitPrice: D("100"), brkg: D("0") }, { quantity: D("2"), unitPrice: D("200"), brkg: D("0") });
  ambiguous({ quantity: D("23"), unitPrice: D("9.94"), brkg: D("0.06") }, { quantity: D("3"), unitPrice: D("101.94"), brkg: D("0.06") });
  // A settled buy and a pending one; two pending ones.
  ambiguous({ settled: true }, { quantity: D("3"), settled: false });
  ambiguous({ settlementDate: "2026-11-17", settled: false }, { quantity: D("3"), settled: false });
  // A third settlement date completes it: 16/11 and 17/11 at one key, then 18/11 at another.
  const a = trade(), b = trade({ settlementDate: "2026-11-17" }), c = trade({ settlementDate: "2026-11-18", quantity: D("3") });
  const third = build(statement([a, b, c]), LISTINGS, TZ);
  assert.deepStrictEqual(third.problems, ambiguousAt(c));
  // Two independent groups: each is reported at its own first offending row.
  const p1 = trade({ name: "EXAMPLE POWER LTD" }), p2 = trade({ name: "EXAMPLE POWER LTD", settlementDate: "2026-11-18", quantity: D("3") });
  const i2 = trade({ settlementDate: "2026-11-18", quantity: D("3") });
  const two = build(statement([p1, trade(), p2, i2]), LISTINGS, TZ);
  assert.deepStrictEqual(two.problems, [...ambiguousAt(p2), ...ambiguousAt(i2)]);
  refused(two);
  // Trades without an ISIN are only no-isin: they aren't grouped.
  const m1 = trade({ name: "EXAMPLE MYSTERY LTD" }), m2 = trade({ name: "EXAMPLE MYSTERY LTD", settlementDate: "2026-11-18", quantity: D("3") });
  const missing = build(statement([m1, m2]), LISTINGS, TZ);
  assert.deepEqual(missing.problems.map((p) => [p.code, p.record]), [["no-isin", m1.source.record], ["no-isin", m2.source.record]]);
});

// ---- capacity

test("a day's capacity counts every activity, STT included, per day", () => {
  // 18,000 buys with STT and 18,000 deposits: 54,000 activities.
  const trades = (date: string, n: number) => Array.from({ length: n }, () => trade({ tradeDate: date, settlementDate: date }));
  const deposits = (date: string, n: number) => Array.from({ length: n }, () => deposit({ tranDate: date, setDate: date }));
  // Over two days, 27,000 a day: built.
  const split = build(statement([...trades("2026-11-16", 9_000), ...trades("2026-11-17", 9_000)],
    [...deposits("2026-11-16", 9_000), ...deposits("2026-11-17", 9_000)]), LISTINGS, "UTC");
  assert.deepEqual(split.problems, []);
  assert.deepEqual(split.dayCounts, { "2026-11-16": 27_000, "2026-11-17": 27_000 });
  // On one day, 54,000 > MAX_ORDER − 1: refused, with nothing built.
  assert.ok(54_000 > MAX_ORDER - 1);
  // A valid day before it (15/11) is dropped too: a refusal builds nothing.
  const oneDay = build(statement(trades("2026-11-16", 18_000), [deposit({ tranDate: "2026-11-15", setDate: "2026-11-15" }), ...deposits("2026-11-16", 18_000)]), LISTINGS, "UTC");
  assert.deepStrictEqual(oneDay.problems, [{ code: "too-many-activities", message: "The drop has more activities on one day than fit in the day's times." }]);
  refused(oneDay);
});

// ---- sources and whole problems, on fixture drops in another file order

/** Scenario 1's files in this order (indexes into S01_FILES), with the Transaction Statement and Bank Book positions. */
function shuffled(order: number[], edit: (texts: string[]) => string[] = (t) => t) {
  const texts = edit(S01_FILES);
  return { st: readDrop(order.map((i) => texts[i])).statement!, ts: order.indexOf(0) + 1, bb: order.indexOf(1) + 1, texts };
}

test("each activity's source is its own row, in whatever file the report was dropped as", () => {
  for (const order of [[5, 4, 3, 2, 1, 0], [2, 1, 4, 0, 5, 3]]) {
    const { st, ts, bb, texts } = shuffled(order);
    const r = build(st, LISTINGS, TZ);
    assert.deepEqual(r.problems, []);
    // The rows, read independently: records and first lines of each CSV.
    const csv = (text: string) => parseCsv(text);
    const tsCsv = csv(texts[0]);
    const bbCsv = csv(texts[1]);
    const cell = (rec: { value: string }[], i: number) => rec[i].value.replace(/,/g, "");
    const iso = (dmy: string) => dmy.split("/").reverse().join("-");
    const used = new Set<string>();
    const rowOf = (file: number, parsed: typeof tsCsv, match: (rec: { value: string }[]) => boolean): Source => {
      const i = parsed.records.findIndex((rec, j) => !used.has(`${file}:${j}`) && match(rec));
      assert.ok(i >= 0);
      used.add(`${file}:${i}`);
      return { file, record: i + 1, line: parsed.lines[i] };
    };
    const tradeRow = new Map<number, Source>();
    for (const [i, bt] of r.trades.entries()) {
      const [, , tradeDate, settlementDate, side, exchange, quantity, unitPrice, brkg] = r.activities[bt.activity].tuple as string[];
      tradeRow.set(i, rowOf(ts, tsCsv, (rec) => rec[0].value === (side === "BUY" ? "Buy" : "Sell") && iso(rec[1].value) === tradeDate &&
        iso(rec[2].value) === settlementDate && rec[4].value === exchange && D(cell(rec, 5)).eq(D(quantity)) && D(cell(rec, 6)).eq(D(unitPrice)) &&
        D(cell(rec, 7)).eq(D(brkg))));
    }
    for (const a of r.activities) {
      const want = a.role === "deposit"
        ? rowOf(bb, bbCsv, (rec) => rec[4].value === "Cash Deposits" && iso(rec[6].value) === a.localDate && D(cell(rec, 13)).eq(a.cash))
        : tradeRow.get(a.trade!)!;
      assert.deepStrictEqual(a.source, want, `${order}: ${a.role} ${a.localDate}`);
    }
  }
});

test("refusals in a shuffled drop name the row's file position and build nothing", () => {
  // Scenario 9 with its files reversed: X3 settling 20/11, after the period, in the Not Settled section.
  const s09 = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "capital-register"]
    .map((n) => readFileSync(`tests/fixtures/s09-same-day-lots/${n}.csv`, "utf8")).reverse();
  const st9 = readDrop(s09).statement!;
  const x3 = st9.trades.find((t) => t.exchange === "BSE" && t.tradeDate === "2026-11-18")!;
  const r9 = build({ ...st9, trades: st9.trades.map((t) => (t === x3 ? { ...t, settlementDate: "2026-11-20", settled: false } : t)) }, LISTINGS, TZ);
  assert.equal(x3.source.file, 5);
  assert.deepStrictEqual(r9.problems, [{
    code: "order-ambiguous", file: 5, report: "transactionStatement", record: x3.source.record, line: x3.source.line,
    message: `File 5 (Transaction Statement), record ${x3.source.record} (line ${x3.source.line}) has two same-day trades of one security on the same side with different settlement dates and different prices or quantities, so their order can't be fixed across imports.`,
  }]);
  refused(r9);
  // Scenario 1 dropped in another order, its 18/11 deposit moved to 1/1/2100: the days before it are
  // built first, then the deposit is refused at its Bank Book row, and nothing is returned.
  const { st, bb, ts } = shuffled([3, 5, 1, 4, 0, 2]);
  const dep = st.ledger.find((row) => row.kind === "Cash Deposits" && row.setDate === "2026-11-18")!;
  const late = { ...dep, tranDate: "2100-01-01", setDate: "2100-01-01" };
  const r = build({ ...st, ledger: st.ledger.map((row) => (row === dep ? late : row)) }, LISTINGS, TZ);
  assert.deepEqual([ts, bb], [5, 3]);
  assert.deepStrictEqual(r.problems, [{
    code: "date-out-of-range", file: 3, report: "bankBook", record: dep.source.record, line: dep.source.line,
    message: `File 3 (Bank Book), record ${dep.source.record} (line ${dep.source.line}) has an activity dated before 1 January 1990 or after 31 December 2099, outside the dates this add-on handles.`,
  }]);
  refused(r);
  // The same for a trade moved to 1/1/2100, at its Transaction Statement row in file 5.
  const tr = st.trades[0];
  const rt = build({ ...st, trades: st.trades.map((t) => (t === tr ? { ...t, tradeDate: "2100-01-01", settlementDate: "2100-01-01" } : t)) }, LISTINGS, TZ);
  assert.deepStrictEqual(rt.problems, [{
    code: "date-out-of-range", file: 5, report: "transactionStatement", record: tr.source.record, line: tr.source.line,
    message: `File 5 (Transaction Statement), record ${tr.source.record} (line ${tr.source.line}) has an activity dated before 1 January 1990 or after 31 December 2099, outside the dates this add-on handles.`,
  }]);
  refused(rt);
  // And missing listings, at each POWER trade's row in file 5.
  const { [ISINS.POWER]: _, ...noPower } = LISTINGS;
  const rl = build(st, noPower, TZ);
  assert.deepStrictEqual(rl.problems, st.trades.filter((t) => t.name === "EXAMPLE POWER LTD").map(({ source: { record, line } }) => ({
    code: "no-listing", file: 5, report: "transactionStatement", record, line,
    message: `File 5 (Transaction Statement), record ${record} (line ${line}) has a traded security without a confirmed NSE listing; confirm its listing first.`,
  })));
  assert.equal(rl.problems.length, 3);
  refused(rl);
  // A deposit on a date the zone skipped, after a valid trade a day earlier: nothing either.
  const apia = build(statement([trade({ tradeDate: "2011-12-29", settlementDate: "2011-12-29" })], [deposit({ tranDate: "2011-12-30", setDate: "2011-12-30" })]),
    LISTINGS, "Pacific/Apia");
  assert.deepEqual(apia.problems.map((p) => p.code), ["skipped-local-time"]);
  refused(apia);
});

// ---- listings

test("a listing's own instrument fields, and only those, reach the row; an inherited entry isn't a listing", () => {
  // An ETF type on an INE ISIN (so it can't be inferred from the prefix) and fields the row mustn't carry.
  const extra = { ...listing("EXIND", "ETF"), providerId: "EXAMPLE-PROVIDER", providerSymbol: "EXIND.EX" };
  const r = build(statement([trade()]), { [ISINS.INDUSTRIES]: extra } as Listings, TZ);
  assert.deepEqual(r.problems, []);
  const row = r.activities[0].row;
  assert.deepEqual(Object.keys(row).sort(), ["activityType", "amount", "comment", "currency", "date", "exchangeMic", "fee", "instrumentType",
    "isDraft", "isValid", "metadata", "quantity", "quoteCcy", "sourceRecordId", "symbol", "tax", "unitPrice"]);
  assert.deepEqual([row.symbol, row.exchangeMic, row.quoteCcy, row.instrumentType], ["EXIND", "XNSE", "INR", "ETF"]);
  // With an asset ID, it's sent too.
  const withAsset = build(statement([trade()]), { [ISINS.INDUSTRIES]: { ...listing("EXIND"), assetId: "asset-exind" } }, TZ);
  assert.equal(withAsset.activities[0].row.assetId, "asset-exind");
  // A listing found only through the prototype isn't confirmed.
  const t = trade();
  const inherited = build(statement([t]), Object.create({ [ISINS.INDUSTRIES]: listing("EXIND") }) as Listings, TZ);
  assert.deepStrictEqual(inherited.problems, [{
    code: "no-listing", file: 1, report: "transactionStatement", record: t.source.record, line: t.source.line,
    message: `File 1 (Transaction Statement), record ${t.source.record} (line ${t.source.line}) has a traded security without a confirmed NSE listing; confirm its listing first.`,
  }]);
  refused(inherited);
});

// ---- timezones

test("Africa/Khartoum skipped 12:00–12:59 on 15/1/2000: orders 10,800–14,399 have no time, 10,799 and 14,400 do", () => {
  // At 12:00 local (+02:00) clocks went to 13:00 (+03:00). Order k is 09:00:00 + k seconds.
  assert.deepStrictEqual(wallTime("2000-01-15", 10_799, "Africa/Khartoum"), { date: "2000-01-15T11:59:59+02:00", instant: "2000-01-15T09:59:59+00:00" });
  assert.equal(wallTime("2000-01-15", 10_800, "Africa/Khartoum"), undefined);
  assert.equal(wallTime("2000-01-15", 14_399, "Africa/Khartoum"), undefined);
  assert.deepStrictEqual(wallTime("2000-01-15", 14_400, "Africa/Khartoum"), { date: "2000-01-15T13:00:00+03:00", instant: "2000-01-15T10:00:00+00:00" });
  assert.deepStrictEqual(wallTime("2000-01-14", 10_800, "Africa/Khartoum"), { date: "2000-01-14T12:00:00+02:00", instant: "2000-01-14T10:00:00+00:00" });
  // A day of 10,800 deposits is refused at the 10,800th, whose time doesn't exist.
  const deps = Array.from({ length: 10_800 }, () => deposit({ tranDate: "2000-01-15", setDate: "2000-01-15", depWith: D("1") }));
  const r = build(statement([], deps), LISTINGS, "Africa/Khartoum");
  assert.deepEqual(r.problems.map((p) => [p.code, p.record]), [["skipped-local-time", deps[10_799].source.record]]);
  refused(r);
});

test("America/St_Johns: a negative half-hour offset is written as -03:30", () => {
  // Newfoundland standard time, UTC−3:30, on 1/1/2026.
  assert.deepStrictEqual(wallTime("2026-01-01", 1, "America/St_Johns"), { date: "2026-01-01T09:00:01-03:30", instant: "2026-01-01T12:30:01+00:00" });
});

test("Australia/Lord_Howe: a half-hour DST change is corrected too (4/4/2026, the day before it ends)", () => {
  // Still +11:00 at 16:00 local on 4/4; the UTC-read guess falls after the 5/4 change, at +10:30.
  assert.deepStrictEqual(wallTime("2026-04-04", 25_200, "Australia/Lord_Howe"), { date: "2026-04-04T16:00:00+11:00", instant: "2026-04-04T05:00:00+00:00" });
});

test("Pacific/Easter repeated 21:00–21:59 on 4/4/2026: those times exist (either instant), and times stay in order", () => {
  // At 22:00 local (−05:00) clocks went back to 21:00 (−06:00). Order k is 09:00:00 + k seconds.
  const at = (k: number) => wallTime("2026-04-04", k, "Pacific/Easter");
  assert.deepStrictEqual(at(43_199), { date: "2026-04-04T20:59:59-05:00", instant: "2026-04-05T01:59:59+00:00" });
  // A repeated wall time is either its first instant (−05:00) or its second (−06:00).
  const either = (k: number, wall: string, firstUtc: string, secondUtc: string) => {
    const t = at(k);
    assert.ok(t, `order ${k} exists`);
    const ok = (t.date === `2026-04-04T${wall}-05:00` && t.instant === `2026-04-05T${firstUtc}+00:00`)
      || (t.date === `2026-04-04T${wall}-06:00` && t.instant === `2026-04-05T${secondUtc}+00:00`);
    assert.ok(ok, JSON.stringify(t));
  };
  either(43_200, "21:00:00", "02:00:00", "03:00:00");
  either(43_201, "21:00:01", "02:00:01", "03:00:01");
  either(46_799, "21:59:59", "02:59:59", "03:59:59");
  assert.deepStrictEqual(at(46_800), { date: "2026-04-04T22:00:00-06:00", instant: "2026-04-05T04:00:00+00:00" });
  const instants = [43_199, 43_200, 43_201, 46_799, 46_800].map((k) => at(k)!.instant);
  assert.deepEqual([...instants].sort(), instants);
  assert.equal(new Set(instants).size, instants.length);
  // A day of deposits through 21:00:00 builds.
  const deps = Array.from({ length: 43_200 }, () => deposit({ tranDate: "2026-04-04", setDate: "2026-04-04", depWith: D("1") }));
  const r = build(statement([], deps), LISTINGS, "Pacific/Easter");
  assert.deepEqual(r.problems, []);
  assert.equal(r.activities.length, 43_200);
});

test("timezones: a blank one is refused whole, the build reports its own, and an unknown one throws", () => {
  for (const blank of [" ", "\t "]) {
    const r = build(statement([trade()]), LISTINGS, blank);
    assert.deepStrictEqual(r.problems, [{ code: "unknown-timezone", message: "The pinned timezone isn't one this device knows." }]);
    refused(r);
    assert.equal(r.timezone, blank);
  }
  for (const zone of ["Asia/Kolkata", "America/New_York"]) assert.equal(build(statement([trade()]), LISTINGS, zone).timezone, zone);
  assert.throws(() => wallTime("2026-11-16", 1, "Not/AZone"), RangeError);
  assert.throws(() => activityTime("2026-11-16", 1, "Not/AZone"), RangeError);
  assert.throws(() => timeOf("2026-11-16", 1, "Not/AZone"), RangeError);
});

// ---- hashes

test("name hashes are of the spec's normalised name: trim, collapse whitespace, ASCII upper-case only", () => {
  // ß and é aren't ASCII, so they stay; NBSP is whitespace, so it's trimmed and collapsed too.
  assert.equal(nameHash("  example ß  corp "), sha("EXAMPLE ß CORP"));
  assert.equal(nameHash("\u00a0example\u00a0ß \u00a0corp\u00a0"), sha("EXAMPLE ß CORP"));
  // No Unicode normalisation either: a decomposed é stays e + U+0301.
  assert.equal(nameHash("  Cafe\u0301   Corp "), sha("CAFE\u0301 CORP"));
  // A parsed security name with non-ASCII lower case: scenario 1 with EXAMPLE INDUSTRIES LTD printed
  // as "Example Industriés Ltd" in every file.
  const texts = S01_FILES.map((t) => t.split("EXAMPLE INDUSTRIES LTD").join("Example Industriés Ltd"));
  const st = readDrop(texts).statement!;
  assert.ok(st.isinByName.has("EXAMPLE INDUSTRIéS LTD"));
  const r = build(st, LISTINGS, TZ);
  assert.deepEqual(r.problems, []);
  const hashes = new Set(r.trades.filter((t) => t.isin === ISINS.INDUSTRIES).map((t) => r.activities[t.activity].row.metadata!.nameHash));
  assert.deepEqual([...hashes], [sha("EXAMPLE INDUSTRIéS LTD")]);
});

test("SHA-256 matches node:crypto on multi-byte text, a lone surrogate (as U+FFFD) and 8,192 bytes", () => {
  for (const s of ["é", "e\u0301", "✈️", "😀", "\uD800", "x".repeat(8_192), "x".repeat(8_191), "é".repeat(4_096)]) {
    assert.equal(sha256Hex(s), sha(s), JSON.stringify(s.slice(0, 8)));
  }
  // A lone surrogate is encoded as U+FFFD, as TextEncoder and node:crypto both do.
  assert.equal(sha256Hex("\uD800"), sha("\uFFFD"));
});
