// Tests for the first local review of step 5 (PR #6): recovery times across a tz rules change (B1),
// the Opening Balance after a committed date (B2), commit's read-back (B3, S2, S3), the pairing
// search's work and budget (B4), tied instants (S1), committed interval keys (S4), footers in
// eligibility (S5), the digest and plan hash vectors (S6), periods out of range (S7), Forget (S8), and
// the test gaps its mutation probes found. Fixture data only; every number is made up.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  type AccountRecord, type Interval, type Listings, type StoredActivity, type StoredState, PAIRING_BUDGET, accountKey, analyseDrop, build, commit,
  digestOf, fingerprintOf, intervalKey, pairSettlements, planHash, recordWithBatch, tradeMetadata, walkInterval, walkPasses,
} from "../src/core/index.ts";
import { Decimal, type LedgerRow, type Statement, type Trade, readDrop } from "../src/wealthspectrum/index.ts";
import {
  type Fake, SALT, analyse, cloneFake, deleteKey, emptyFake, getKey, importInto, keysOf, reads, setKey, storedFromPlan, view,
} from "./support/stored-fake.ts";

const read = (p: string) => readFileSync("tests/fixtures/" + p, "utf8");
const files = (dir: string, names: string[]) => readDrop(names.map((n) => read(`${dir}/${n}.csv`))).statement!;
const S01 = () => files("s01-inception", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"]);
const S02 = () => files("s02-overlap", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"]);
const S03 = () => files("s03-next-day", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"]);
const TZ = "Asia/Kolkata";
const D = Decimal.parse;
const LISTINGS: Listings = {
  INE000X01014: { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: "asset-exind" },
  INE000Y01012: { symbol: "EXPOW", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: "asset-expow" },
  INF000Z01018: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF", assetId: "asset-exetf" },
};
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const iv = (i: Interval | undefined) => (i ? [i.lo.toString(), i.hi.toString()] : undefined);
const codes = (f: Fake, st: Statement) => analyse(f, st, LISTINGS, TZ).analysis.refusals.map((r) => r.code);
const shiftInstant = (instant: string, ms: number) => new Date(Date.parse(instant) + ms).toISOString().slice(0, 19) + "+00:00";
const rehash = (f: Fake) => {
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
};

function afterDrops(...sts: Statement[]): Fake {
  const f = emptyFake();
  for (const st of sts) {
    const { analysis } = analyse(f, st, LISTINGS, TZ);
    assert.deepEqual(analysis.refusals, []);
    importInto(f, analysis, analysis.toSend.map((i) => storedFromPlan(analysis.plan[i])));
  }
  return f;
}
const afterS01 = () => afterDrops(S01());
const edit = (f: Fake, pred: (a: StoredActivity) => boolean, change: Partial<StoredActivity>) => {
  const i = f.activities.findIndex(pred);
  assert.ok(i >= 0);
  f.activities = f.activities.map((a, j) => (j === i ? { ...a, ...change } : a));
  return f.activities[i];
};

/** A trade and its rows added to a statement (made-up figures; balances are the caller's). */
function withTrades(st: Statement, trades: Partial<Trade>[], rows: Partial<LedgerRow>[], at?: number): Statement {
  const tpl = st.trades[0];
  const rowTpl = st.ledger.find((r) => r.kind === "Buy")!;
  const t = trades.map((x, k) => ({ ...tpl, stt: D("0"), brkg: D("0"), settled: true, position: 500 + k, source: { ...tpl.source, record: 500 + k }, ...x }) as Trade);
  const r = rows.map((x, k) => ({ ...rowTpl, buySell: D("0"), expenses: D("0"), source: { ...rowTpl.source, record: 600 + k }, ...x }) as LedgerRow);
  const ledger = at === undefined ? [...st.ledger, ...r] : [...st.ledger.slice(0, at), ...r, ...st.ledger.slice(at)];
  return { ...st, trades: [...st.trades, ...t], ledger };
}
const ETF = "EXAMPLE NIFTY 50 ETF";
const IND = "EXAMPLE INDUSTRIES LTD";
const POW = "EXAMPLE POWER LTD";
const buy = (name: string, date: string, price: string, extra: Partial<Trade> = {}): Partial<Trade> => ({
  side: "BUY", name, tradeDate: date, settlementDate: date, exchange: "NSE", quantity: D("1"), unitPrice: D(price), settlementAmount: D(price), ...extra,
});
const buyRow = (name: string, date: string, amount: string, balance: string): Partial<LedgerRow> => ({
  kind: "Buy", name, tranDate: date, setDate: date, buySell: D(amount), balance: D(balance),
});

// ---------------------------------------------------------------------------------------------------
// B1: recovery across a tz rules change

/** s01's first import crashes after storing the planned rows `keep` picks; then the stored instants move by `ms`. */
function crashedS01(keep: (date: string, order: number) => boolean, ms: number): { f: Fake; first: ReturnType<typeof analyse>["analysis"] } {
  const f = emptyFake();
  const first = analyse(f, S01(), LISTINGS, TZ).analysis;
  const rows = first.toSend.map((i) => first.plan[i]).filter((p) => keep(p.localDate, p.order)).map((p) => storedFromPlan(p));
  importInto(f, first, rows, { crash: true });
  f.activities = f.activities.map((a) => ({ ...a, instant: shiftInstant(a.instant, ms) }));
  return { f, first };
}

for (const [ms, offset] of [[3_600_000, "+04:30"], [-3_600_000, "+06:30"]] as const) {
  test(`B1: recovery sends a partly stored date's missing rows with the stored rows' offset (${offset})`, () => {
    // 16/11 has orders 1 and 3 stored (a hole at 2, then 4 and 5 missing); 17/11 is fully missing.
    const { f, first } = crashedS01((d, k) => d === "2026-11-16" && (k === 1 || k === 3), ms);
    const a = analyse(f, S01(), LISTINGS, TZ).analysis;
    assert.deepEqual(a.refusals, []);
    assert.equal(a.planHash, first.planHash);
    const day16 = a.plan.filter((p) => p.localDate === "2026-11-16");
    for (const p of day16.filter((x) => x.order === 2 || x.order >= 4)) {
      assert.equal(p.row.date, `2026-11-16T09:00:0${p.order}${offset}`);
      assert.equal(p.instant, shiftInstant(`2026-11-16T03:30:0${p.order}+00:00`, ms));
    }
    // Dates without stored rows keep the current rules.
    for (const p of a.plan.filter((x) => x.localDate === "2026-11-17")) assert.equal(p.row.date, `2026-11-17T09:00:0${p.order}+05:30`);
    importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
    assert.equal(f.record!.batch, undefined);
    // Wealthfolio's order on 16/11 (by instant) is the planned order.
    const byInstant = f.activities.filter((x) => x.localDate === "2026-11-16").sort((x, y) => Date.parse(x.instant) - Date.parse(y.instant));
    assert.deepEqual(byInstant.map((x) => x.recordId), day16.map((p) => p.row.sourceRecordId));
  });
}

test("B1: stored rows of one date that imply different offsets, or seconds, or move off the date, are refused before import", () => {
  const { f } = crashedS01((d, k) => d === "2026-11-16" && k <= 2, 0);
  const one = cloneFake(f);
  // The later of the two rows moves an hour on: the ranks stay, the offsets differ.
  const lastRow = one.activities.reduce((m, x) => (Date.parse(x.instant) > Date.parse(m.instant) ? x : m));
  one.activities = one.activities.map((x) => (x === lastRow ? { ...x, instant: shiftInstant(x.instant, 3_600_000) } : x));
  // Only the order check could see it otherwise: the two rows keep their ranks.
  assert.deepEqual(codes(one, S01()), ["recovery-times"]);
  const secs = cloneFake(f);
  secs.activities = secs.activities.map((x) => ({ ...x, instant: shiftInstant(x.instant, 30_000) }));
  assert.deepEqual(codes(secs, S01()), ["recovery-times"]);
  // 16 hours later the missing rows would read back on 17/11 in Kolkata.
  const late = cloneFake(f);
  late.activities = late.activities.map((x) => ({ ...x, instant: shiftInstant(x.instant, 16 * 3_600_000) }));
  const r = analyse(late, S01(), LISTINGS, TZ).analysis.refusals.find((x) => x.code === "recovery-times");
  assert.ok(r && r.code === "recovery-times");
  assert.deepEqual(r.dates, ["2026-11-16"]);
});

// ---------------------------------------------------------------------------------------------------
// B2, S4, S8: the interval

test("B2: after a committed ledger date the Opening Balance row is required", () => {
  const f = afterS01();
  const { openingBalance: _, ...noOpening } = S03();
  const a = analyse(f, noOpening, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["opening-balance"]);
  assert.deepEqual(a.interval!.opening, { balance: undefined, consistent: false });
  assert.ok(!walkPasses(a.interval!));
  // With no committed date before `from` it may be absent (s01 itself, and s01 re-dropped).
  assert.deepEqual(codes(f, S01()), []);
});

test("S4: a listed committed key that's missing, and a committed key the rebuild lacks, fail C5", () => {
  const f = afterS01();
  deleteKey(f, f.record!.generation, "2026-11-19");
  const a = analyse(f, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["interval-differs", "interval-missing"]);
  assert.deepEqual(a.interval!.missingKeys, ["2026-11-19"]);
  assert.deepEqual(a.interval!.storedDiffers.map((x) => [x.date, iv(x.stored), iv(x.rebuilt)]), [["2026-11-19", undefined, ["6012.895", "6012.905"]]]);

  // A committed key on Sat 21/11, a date s02's rebuild has no ledger rows for.
  const g = afterDrops(S01(), S03());
  setKey(g, g.record!.generation, "2026-11-21", { lo: D("1"), hi: D("1") });
  g.record = { ...g.record!, intervalDates: [...g.record!.intervalDates, "2026-11-21"].sort() };
  const b = analyse(g, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(b.interval!.storedDiffers.map((x) => [x.date, iv(x.stored), iv(x.rebuilt)]), [["2026-11-21", ["1", "1"], undefined]]);

  // A key after a non-null `to`, left by an interrupted step 4, is ignored and then overwritten.
  const h = afterS01();
  const s03 = analyse(h, S03(), LISTINGS, TZ).analysis;
  importInto(h, s03, s03.toSend.map((i) => storedFromPlan(s03.plan[i])), { crashInStep4: 1 });
  assert.equal(h.record!.to, "2026-11-19");
  setKey(h, h.record!.generation, "2026-11-20", { lo: D("0"), hi: D("0") });
  const again = analyse(h, S03(), LISTINGS, TZ).analysis;
  assert.deepEqual(again.refusals, []);
  assert.equal(again.interval!.start.kind === "stored" && again.interval!.start.date, "2026-11-19");
  importInto(h, again, []);
  assert.deepEqual(iv(getKey(h, h.record!.generation, "2026-11-20")), ["8000.11", "8000.115"]);
});

test("S8: a record being forgotten is refused before any interval key is read", () => {
  const f = afterS01();
  f.record = { ...f.record!, forgetting: true };
  const stored = view({ ...f, record: { ...f.record, forgetting: false } }); // a view that would read keys
  reads.intervals = 0;
  const built = build(S01(), LISTINGS, TZ);
  const a = analyseDrop({ statement: S01(), built, stored: { ...stored, record: f.record }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.deepEqual(a.refusals.map((r) => r.code), ["forgetting"]);
  assert.equal(reads.intervals, 0);
  assert.deepEqual(a.plan, []);
  assert.equal(a.interval, undefined);
});

test("key strings: the fake stores through the core's helpers", () => {
  assert.equal(accountKey("acct-1"), "account:acct-1");
  assert.equal(intervalKey("acct-1", "G1", "2026-11-16"), "interval:acct-1:G1:2026-11-16");
  const f = afterS01();
  const g = emptyFake("acct-2");
  const { analysis } = analyse(g, S01(), LISTINGS, TZ);
  importInto(g, analysis, analysis.toSend.map((i) => storedFromPlan(analysis.plan[i])));
  assert.deepEqual(Object.keys(f.storage).sort(), [
    "account:acct-1", "interval:acct-1:G1:2026-11-16", "interval:acct-1:G1:2026-11-17", "interval:acct-1:G1:2026-11-18", "interval:acct-1:G1:2026-11-19",
  ]);
  assert.ok(Object.keys(g.storage).every((k) => k.includes("acct-2")));
  assert.deepEqual(f.storage["account:acct-1"], f.record);
  // A second generation of the same account keeps its own keys.
  setKey(f, "G2", "2026-11-16", { lo: D("1"), hi: D("1") });
  assert.ok("interval:acct-1:G2:2026-11-16" in f.storage);
  assert.deepEqual(Object.keys(keysOf(f)).sort(), ["G1", "G2"]);
});

// ---------------------------------------------------------------------------------------------------
// B3, S2, S3, item 21: the read-back after import

function s03Commit() {
  const f = afterS01();
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  const record = recordWithBatch(a, f.record, "G9");
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i]));
  return { f, a, record, after: [...f.activities, ...rows] };
}

test("B3: an edit to a committed row before `from` during the import wait stops the checkpoint", () => {
  const { a, record, after } = s03Commit();
  assert.ok(commit(a, record, after).ok);
  const dep = after.findIndex((x) => x.activityType === "DEPOSIT");
  const deleted = commit(a, record, after.filter((_, j) => j !== dep));
  assert.ok(!deleted.ok && deleted.digestChanged);
  const changed = commit(a, record, after.map((x, j) => (j === dep ? { ...x, amount: x.amount.add(D("1")) } : x)));
  assert.ok(!changed.ok && changed.digestChanged);
  const unposted = commit(a, record, after.map((x, j) => (j === dep ? { ...x, status: "DRAFT" } : x)));
  assert.ok(!unposted.ok && unposted.notPosted.length === 1);
});

test("read-back: review flags, duplicates, a non-POSTED planned row and an extra row beyond the new `to` stop the checkpoint", () => {
  const { a, record, after } = s03Commit();
  const planned = after.length - 1; // a row this drop stored
  const flagged = commit(a, record, after.map((x, j) => (j === planned ? { ...x, needsReview: true } : x)));
  assert.ok(!flagged.ok && flagged.differing.length === 1);
  const twice = commit(a, record, [...after, after[planned]]);
  assert.ok(!twice.ok && twice.duplicates.length === 1);
  const draft = commit(a, record, after.map((x, j) => (j === planned ? { ...x, status: "DRAFT" } : x)));
  assert.ok(!draft.ok && draft.differing.length === 1 && draft.notPosted.length === 1);
  const extra = commit(a, record, [...after, { ...after[planned], recordId: "ws1:later", localDate: "2026-11-27", instant: "2026-11-27T03:30:01+00:00" }]);
  assert.ok(!extra.ok && extra.extras.length === 1);
  // Shuffled read-back order changes nothing.
  assert.ok(commit(a, record, [...after].reverse()).ok);
});

test("S3: cash rows have no asset; a trade sent without one must be stored with the host-resolved asset", () => {
  const f = afterS01();
  edit(f, (x) => x.activityType === "DEPOSIT", { assetId: "asset-exetf" });
  rehash(f);
  const r = analyse(f, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual(r.overlap.differing.map((d) => d.fields), [["asset"]]);

  const bare: Listings = Object.fromEntries(Object.entries(LISTINGS).map(([k, { assetId: _, ...l }]) => [k, l]));
  const first = analyse(emptyFake(), S01(), bare, TZ).analysis;
  const record = recordWithBatch(first, undefined, "G1");
  const stored = first.toSend.map((i) => storedFromPlan(first.plan[i])).map((x) => (x.activityType === "BUY" || x.activityType === "SELL" ? { ...x, assetId: `host-${String(x.metadata!.nameHash).slice(0, 4)}` } : x));
  const resolved: Record<string, Listings[string]> = {};
  for (const x of stored.filter((y) => y.assetId)) {
    const isin = first.isinOf[x.recordId];
    resolved[isin] = { ...bare[isin], assetId: x.assetId };
  }
  assert.ok(commit(first, record, stored, resolved).ok);
  const none = commit(first, record, stored);
  assert.ok(!none.ok && none.unresolvedAssets.length === 8);
  const wrong = commit(first, record, stored.map((x, j) => (j === 1 ? { ...x, assetId: "host-other" } : x)), resolved);
  assert.ok(!wrong.ok && wrong.unresolvedAssets.length === 1);
});

// ---------------------------------------------------------------------------------------------------
// S1: tied and unparseable instants

test("S1: two stored rows of one date at one instant, or an unparseable instant, fail C11 and the read-back", () => {
  const f = afterS01();
  const day = f.activities.filter((x) => x.localDate === "2026-11-19");
  edit(f, (x) => x === day[1], { instant: day[0].instant });
  rehash(f);
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.overlap.differing.map((d) => [d.recordId, d.fields]).sort(), [[day[0].recordId, ["dayOrder"]], [day[1].recordId, ["dayOrder"]]].sort());

  const g = afterS01();
  edit(g, (x) => x.recordId === day[2].recordId, { instant: "not a time" });
  rehash(g);
  const b = analyse(g, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(b.overlap.differing.map((d) => [d.recordId, d.fields]), [[day[2].recordId, ["dayOrder"]]]);

  const { a: c, record, after } = s03Commit();
  const mine = after.filter((x) => x.localDate === "2026-11-24");
  assert.equal(mine.length, 2);
  const tied = commit(c, record, after.map((x) => (x === mine[1] ? { ...x, instant: mine[0].instant } : x)));
  assert.ok(!tied.ok && tied.differing.length === 2);
});

test("carry-ins: by stored instant, then record ID on equal instants, whatever the stored order; then this drop's legs in file order", () => {
  const f = afterS01();
  f.activities = [...f.activities].reverse();
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  const st = S03();
  const built = build(st, LISTINGS, TZ);
  const s1 = f.activities.find((x) => x.activityType === "SELL" && x.unitPrice!.eq(D("109.9341")))!;
  const s2 = f.activities.find((x) => x.activityType === "SELL" && x.unitPrice!.eq(D("249.9499")))!;
  assert.ok(Date.parse(s1.instant) < Date.parse(s2.instant));
  const dropIds = built.trades.filter((t) => t.trade.settlementDate <= st.period.to).sort((x, y) => x.trade.position - y.trade.position).map((t) => built.activities[t.activity].row.sourceRecordId);
  assert.deepEqual(a.pairing.due.map((d) => d.recordId), [s1.recordId, s2.recordId, ...dropIds]);
  assert.deepEqual(a.pairing.carryIns, [0, 1]);
  // Equal instants: by record ID.
  const g = afterS01();
  const later = edit(g, (x) => x.recordId === s2.recordId, { instant: s1.instant });
  edit(g, (x) => x.recordId === s1.recordId, { instant: later.instant });
  g.activities = [...g.activities].reverse();
  const b = analyse(g, S03(), LISTINGS, TZ).analysis;
  assert.deepEqual(b.pairing.due.slice(0, 2).map((d) => d.recordId), [s1.recordId, s2.recordId].sort());
});

// ---------------------------------------------------------------------------------------------------
// B4, item 13: the pairing search's work and budget

test("B4: 19 identical buys with STT, none eligible: one matching checked, work linear in the legs", () => {
  const st = S01();
  const n = 19;
  const trades = Array.from({ length: n }, () => buy(IND, "2026-11-18", "100", { stt: D("0.1"), settlementAmount: D("100.1") }));
  const rows = [
    ...Array.from({ length: n }, () => buyRow(IND, "2026-11-18", "-100", "1")),
    ...Array.from({ length: n }, () => ({ kind: "Sec. Tran. Tax" as const, name: IND, tranDate: "2026-11-18", setDate: "2026-11-18", buySell: D("0"), expenses: D("0.1"), balance: D("1") })),
  ];
  const s2 = withTrades(st, trades, rows);
  const built = build(s2, LISTINGS, TZ);
  assert.deepEqual(built.problems, []);
  const t0 = Date.now();
  const p = pairSettlements(s2, built, { activities: [], intervals: {} }, () => false);
  assert.ok(p.complete && !p.eligible);
  assert.equal(p.matchingsChecked, 1);
  const legs = p.pairs.length;
  // Each leg's first row is right; backtracking from the one ineligible matching then tries each
  // leg's other rows once and rejects them at once: legs × rows, not exponential.
  assert.ok(p.searchSteps <= legs * legs, `${p.searchSteps} steps for ${legs} legs`);
  assert.ok(Date.now() - t0 < 2000);
});

/** s01 plus eight distinct-cash ETF buys on 18/11 that all fit eight −500.00 rows: 8! complete matchings. */
function eightWay(): { st: Statement; built: ReturnType<typeof build> } {
  const prices = ["499.996", "499.997", "499.998", "499.999", "500", "500.001", "500.002", "500.003"];
  const st = withTrades(S01(), prices.map((p) => buy(ETF, "2026-11-18", p)), prices.map(() => buyRow(ETF, "2026-11-18", "-500", "1")));
  return { st, built: build(st, LISTINGS, TZ) };
}

test("item 13: the budget checks exactly 20,000 complete matchings; the 20,000th can be chosen, the 20,001st never", () => {
  const { st, built } = eightWay();
  const empty: StoredState = { activities: [], intervals: {} };
  const first = pairSettlements(st, built, empty, () => false);
  assert.equal(first.matchingsChecked, PAIRING_BUDGET);
  assert.ok(first.complete && !first.eligible);
  const plain = pairSettlements(st, built, empty);
  assert.deepEqual(first.pairs, plain.pairs, "the fallback is the first complete matching");
  for (const [at, found] of [[PAIRING_BUDGET, true], [PAIRING_BUDGET + 1, false]] as const) {
    let calls = 0;
    const p = pairSettlements(st, built, empty, () => ++calls === at);
    assert.equal(p.eligible, found, `eligible at ${at}`);
    assert.equal(calls, PAIRING_BUDGET);
    if (!found) assert.deepEqual(p.pairs, plain.pairs);
    else assert.notDeepEqual(p.pairs, plain.pairs);
  }
});

// ---------------------------------------------------------------------------------------------------
// Items 14, 16, 17, S5, agy 6: pairing candidates and eligibility

test("item 14: an STT leg never pairs with a Buy row; equal-cash legs of different securities pair by name", () => {
  const st = S01();
  const stt = st.ledger.findIndex((r) => r.kind === "Sec. Tran. Tax");
  const asBuy = { ...st, ledger: st.ledger.map((r, i) => (i === stt ? { ...r, kind: "Buy" as const, buySell: r.expenses.neg(), expenses: D("0") } : r)) };
  assert.equal(pairSettlements(asBuy, build(asBuy, LISTINGS, TZ), { activities: [], intervals: {} }).complete, false);

  // An ETF and a POWER buy of 100 each on 18/11; the Bank Book lists POWER's row first.
  const s2 = withTrades(st, [buy(ETF, "2026-11-18", "100"), buy(POW, "2026-11-18", "100")], [buyRow(POW, "2026-11-18", "-100", "1"), buyRow(ETF, "2026-11-18", "-100", "1")]);
  const p = pairSettlements(s2, build(s2, LISTINGS, TZ), { activities: [], intervals: {} });
  assert.ok(p.complete);
  for (const x of p.pairs) assert.equal(p.due[x.due].nameHash, sha(s2.ledger[x.row].name!));
});

/**
 * s01 plus two ETF buys on 19/11 after its last row: B 99.995 (first in file order), A 100.005; both
 * fit two −100.00 rows. Printed balances after them make only "A takes the first row" feasible
 * (`tight`), or both feasible with different 19/11 intervals (`loose`).
 */
function ambiguous(kind: "tight" | "loose"): Statement {
  const [b1, b2] = kind === "tight" ? ["5912.89", "5812.89"] : ["5912.9", "5812.9"];
  return withTrades(S01(), [buy(ETF, "2026-11-19", "99.995"), buy(ETF, "2026-11-19", "100.005")], [buyRow(ETF, "2026-11-19", "-100", b1), buyRow(ETF, "2026-11-19", "-100", b2)]);
}
const rowOfAmount = (a: ReturnType<typeof analyse>["analysis"], st: Statement, amount: string) => {
  const p = a.pairing.pairs.find((x) => x.kind === "trade" && a.pairing.due[x.due].amount.eq(D(amount)))!;
  return st.ledger[p.row].source.record;
};

test("agy 6, S5: legs with the same candidates but different cash are both tried; failing footers make none eligible", () => {
  const st = ambiguous("tight");
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.ok(a.pairing.complete && a.pairing.eligible);
  assert.equal(rowOfAmount(a, st, "100.005"), 600);
  assert.ok(!a.refusals.some((r) => r.code === "interval-empty"));
  // With C5's footers failing, the first complete matching (B on the first row) is kept and walked.
  const built = build(st, LISTINGS, TZ);
  const f = analyseDrop({ statement: st, built, stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ, footersPass: false });
  assert.ok(f.pairing.complete && !f.pairing.eligible);
  assert.equal(rowOfAmount(f, st, "99.995"), 600);
  assert.ok(f.refusals.some((r) => r.code === "interval-empty"));
});

test("item 16: on a committed overlap the matching that reproduces the stored interval (both bounds) is chosen", () => {
  const st = ambiguous("loose");
  const first = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  // In file order B takes the first row: 19/11 ends at [5812.895, 5812.9].
  assert.equal(rowOfAmount(first, st, "99.995"), 600);
  assert.deepEqual(iv(first.intervals["2026-11-19"]), ["5812.895", "5812.9"]);
  // Stored history where A took the first row: 19/11 = [5812.9, 5812.905].
  const keys: Record<string, Interval> = { ...first.intervals, "2026-11-19": { lo: D("5812.9"), hi: D("5812.905") } };
  const record: AccountRecord = { fingerprint: first.fingerprint, timezone: TZ, generation: "G1", to: "2026-11-19", digest: digestOf([], "2026-11-19"), intervalDates: Object.keys(keys).sort() };
  const built = build(st, LISTINGS, TZ);
  const a = analyseDrop({ statement: st, built, stored: { activities: [], record, intervals: keys }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.equal(rowOfAmount(a, st, "100.005"), 600);
  assert.ok(a.pairing.eligible);
  assert.deepEqual(a.interval!.storedDiffers, []);
  assert.deepEqual(iv(a.intervals["2026-11-19"]), ["5812.9", "5812.905"]);
  // Only the upper bound differing is still a difference.
  const upper = { ...keys, "2026-11-19": { lo: D("5812.9"), hi: D("5812.904") } };
  const b = analyseDrop({ statement: st, built, stored: { activities: [], record, intervals: upper }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.ok(b.refusals.some((r) => r.code === "interval-differs"));
  const lower = { ...keys, "2026-11-19": { lo: D("5812.9001"), hi: D("5812.905") } };
  const c = analyseDrop({ statement: st, built, stored: { activities: [], record, intervals: lower }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.ok(c.refusals.some((r) => r.code === "interval-differs"));
});

test("item 17: each deposit pair points at the DEPOSIT built from that Bank Book row", () => {
  const st = S01();
  const built = build(st, LISTINGS, TZ);
  const p = pairSettlements(st, built, { activities: [], intervals: {} });
  assert.equal(p.deposits.length, 2);
  for (const { row, activity } of p.deposits) {
    const r = st.ledger[row];
    const a = built.activities[activity];
    assert.deepEqual([a.role, a.row.amount, a.localDate, a.source.record], ["deposit", r.depWith.toString(), r.setDate, r.source.record]);
  }
});

// ---------------------------------------------------------------------------------------------------
// Items 19, 20: C11 fields and selection

const FIELD_EDITS: [string, Partial<StoredActivity>][] = [
  ["type", { activityType: "SELL" }], ["subtype", { subtype: "REFUND" }], ["asset", { assetId: "asset-other" }],
  ["localDate", { localDate: "2026-11-20" }], ["quantity", { quantity: D("4") }], ["unitPrice", { unitPrice: D("249.95") }],
  ["amount", { amount: D("749.85") }], ["fee", { fee: D("0.01") }], ["tax", { tax: D("0.01") }], ["currency", { currency: "USD" }],
  ["metadata", { metadata: { settlementDate: "2026-11-19", stt: "0.75", settlementAmount: "-750.6", nameHash: "x" } }],
];

test("item 19: C11 and the read-back report each field alone; metadata keys in another order are equal", () => {
  for (const [field, change] of FIELD_EDITS) {
    const f = afterDrops(S01(), S03());
    edit(f, (x) => x.localDate === "2026-11-19" && x.activityType === "BUY", change);
    rehash(f);
    const a = analyse(f, S02(), LISTINGS, TZ).analysis;
    const d = a.overlap.differing.find((x) => a.plan[x.plan].row.activityType === "BUY");
    assert.deepEqual(d?.fields, [field], field);
    assert.ok(a.refusals.some((r) => r.code === "overlap"), field);
  }
  const g = afterDrops(S01(), S03());
  const t6 = g.activities.find((x) => x.localDate === "2026-11-19" && x.activityType === "BUY")!;
  const m = t6.metadata!;
  edit(g, (x) => x === t6, { metadata: Object.fromEntries(Object.entries(m).reverse()) });
  rehash(g);
  assert.deepEqual(codes(g, S02()), []);
  // The external flag, on the 17/11 rounding CREDIT, and subtype dropped from it.
  for (const [field, change] of [["isExternal", { isExternal: true }], ["subtype", { subtype: undefined }]] as const) {
    const h = afterS01();
    edit(h, (x) => x.activityType === "CREDIT" && x.localDate === "2026-11-17", change);
    rehash(h);
    assert.deepEqual(analyse(h, S01(), LISTINGS, TZ).analysis.overlap.differing.map((x) => x.fields), [[field]]);
  }
  // The same fields on a partial batch's stored row (recovery) and on the read-back.
  for (const [field, change] of FIELD_EDITS.filter(([k]) => k !== "localDate")) {
    const { f } = crashedS01((d) => d === "2026-11-16", 0);
    edit(f, (x) => x.activityType === "BUY", change);
    const a = analyse(f, S01(), LISTINGS, TZ).analysis;
    assert.deepEqual(a.overlap.differing.map((x) => x.fields), [[field]], `recovery ${field}`);
    const { a: c, record, after } = s03Commit();
    const i = after.findIndex((x) => x.activityType === "BUY" && x.localDate === "2026-11-23");
    const r = commit(c, record, after.map((x, j) => (j === i ? { ...x, ...change } : x)));
    assert.ok(!r.ok && r.differing.length === 1, `read-back ${field}`);
  }
});

test("item 20: each C11 selection condition on its own", () => {
  const base = afterDrops(S01(), S03());
  // A stored row on a committed day that the rebuild doesn't have.
  const extra = cloneFake(base);
  extra.activities = [...extra.activities, { ...extra.activities[0], recordId: "ws1:stray", localDate: "2026-11-19", instant: "2026-11-19T03:30:30+00:00" }];
  rehash(extra);
  const a = analyse(extra, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual([a.overlap.storedUnmatched, a.overlap.rebuiltUnmatched.length], [["ws1:stray"], 0]);
  // A rebuilt row on a committed day that isn't stored.
  const gone = cloneFake(base);
  const t7 = gone.activities.find((x) => x.localDate === "2026-11-23" && x.activityType === "BUY")!;
  gone.activities = gone.activities.filter((x) => x !== t7);
  rehash(gone);
  const b = analyse(gone, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual([b.overlap.storedUnmatched.length, b.overlap.rebuiltUnmatched.map((i) => b.plan[i].row.sourceRecordId)], [0, [t7.recordId]]);
  // A review flag on a date before `from` isn't C11's business; one on a committed day is.
  const early = cloneFake(base);
  edit(early, (x) => x.localDate === "2026-11-16", { needsReview: true });
  assert.ok(!analyse(early, S02(), LISTINGS, TZ).analysis.refusals.some((r) => r.code === "overlap"));
  const late = cloneFake(base);
  edit(late, (x) => x.localDate === "2026-11-23", { needsReview: true });
  const c = analyse(late, S02(), LISTINGS, TZ).analysis;
  assert.equal(c.overlap.needsReview.length, 1);
  // Recovery compares the batch's stored rows; without the batch they're unexplained.
  const { f } = crashedS01((d) => d === "2026-11-16", 0);
  const rec = analyse(f, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual([rec.overlap.afterTo.length, rec.overlap.afterToUnexplained.length], [5, 0]);
  const nobatch = cloneFake(f);
  nobatch.record = { ...nobatch.record!, batch: undefined };
  assert.equal(analyse(nobatch, S01(), LISTINGS, TZ).analysis.overlap.afterToUnexplained.length, 5);
  // Shuffled stored rows rank the same.
  const shuffled = cloneFake(base);
  shuffled.activities = [...shuffled.activities].sort((x, y) => (x.recordId < y.recordId ? -1 : 1));
  assert.deepEqual(codes(shuffled, S02()), []);
});

// ---------------------------------------------------------------------------------------------------
// S6, items 22, 23, 25: independent hash vectors

/** The canonical JSON the spec describes: keys sorted, no whitespace. */
const canon = (o: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
const meta = (m: Record<string, unknown> | undefined) => (m === undefined ? null : canon(m));
function digestVector(rows: StoredActivity[], to: string): string {
  const fields = rows.filter((a) => a.status === "POSTED" && a.localDate <= to).sort((a, b) => (a.recordId < b.recordId ? -1 : 1)).map((a) => canon({
    recordId: a.recordId, type: a.activityType, subtype: a.subtype ?? null, asset: a.assetId ?? null, instant: new Date(Date.parse(a.instant)).toISOString(),
    localDate: a.localDate, dayOrder: null, quantity: a.quantity?.toString() ?? null, unitPrice: a.unitPrice?.toString() ?? null, amount: a.amount.toString(),
    fee: a.fee.toString(), tax: a.tax.toString(), currency: a.currency, isExternal: a.activityType === "CREDIT" ? (a.isExternal ?? null) : null, metadata: meta(a.metadata),
  }));
  return sha(`[${fields.join(",")}]`);
}

test("S6, item 22: the digest is an independent vector over exact stored fields; any one field edited fails C3", () => {
  const f = afterS01();
  assert.equal(f.record!.digest, digestVector(f.activities, "2026-11-19"));
  assert.equal(digestOf([], null), sha("[]"));
  const edits: [string, Partial<StoredActivity>][] = [
    ...FIELD_EDITS.filter(([k]) => k !== "localDate"), ["instant", { instant: "2026-11-16T03:30:01.500Z" }], ["localDate", { localDate: "2026-11-15" }],
  ];
  for (const [field, change] of edits) {
    const g = cloneFake(f);
    // A committed row before s03's `from`: the BUY on 16/11.
    edit(g, (x) => x.localDate === "2026-11-16" && x.activityType === "BUY", change);
    const a = analyse(g, S03(), LISTINGS, TZ).analysis;
    assert.ok(a.refusals.some((r) => r.code === "digest"), field);
  }
  const h = cloneFake(f);
  edit(h, (x) => x.activityType === "CREDIT", { isExternal: true });
  assert.ok(analyse(h, S03(), LISTINGS, TZ).analysis.refusals.some((r) => r.code === "digest"));
});

test("item 23: the plan hash is an independent vector; listing, amount, metadata and roundings count; row.date and instants don't", () => {
  const { analysis: a } = analyse(emptyFake(), S01(), LISTINGS, TZ);
  const rows = [...a.plan].sort((x, y) => (x.row.sourceRecordId < y.row.sourceRecordId ? -1 : 1)).map((p) => {
    const r = p.row;
    const dec = (s: string | undefined) => (s === undefined ? null : D(s).toString());
    return canon({
      recordId: r.sourceRecordId, type: r.activityType, subtype: r.subtype ?? null, asset: r.exchangeMic === undefined ? null : `${r.symbol}@${r.exchangeMic}`,
      instant: null, localDate: p.localDate, dayOrder: p.order, quantity: dec(r.quantity), unitPrice: dec(r.unitPrice), amount: dec(r.amount), fee: dec(r.fee),
      tax: dec(r.tax), currency: r.currency, isExternal: r.activityType === "CREDIT" ? (r.isExternal ?? null) : null, metadata: meta(r.metadata as Record<string, unknown> | undefined),
    });
  });
  assert.equal(a.planHash, sha(`[${rows.join(",")}]`));
  const moved = a.plan.map((p) => ({ ...p, instant: shiftInstant(p.instant, 3_600_000), row: { ...p.row, date: p.row.date.replace("+05:30", "+04:30") } }));
  assert.equal(planHash(moved), a.planHash);
  const trade = a.plan.findIndex((p) => p.role === "trade");
  const rounding = a.plan.findIndex((p) => p.role === "rounding");
  const variants = [
    a.plan.map((p, i) => (i === trade ? { ...p, row: { ...p.row, symbol: "EXOTHER" } } : p)),
    a.plan.map((p, i) => (i === trade ? { ...p, row: { ...p.row, exchangeMic: "XBOM" } } : p)),
    a.plan.map((p, i) => (i === trade ? { ...p, row: { ...p.row, metadata: { ...p.row.metadata!, settlementAmount: "-1" } } } : p)),
    a.plan.map((p, i) => (i === rounding ? { ...p, row: { ...p.row, amount: "0.0012" } } : p)),
    a.plan.map((p, i) => (i === trade ? { ...p, row: { ...p.row, sourceRecordId: "ws1:other" } } : p)),
    a.plan.filter((_, i) => i !== rounding),
  ];
  for (const v of variants) assert.notEqual(planHash(v), a.planHash);
});

test("item 25: the fingerprint is SHA-256(salt + client code)", () => {
  assert.equal(fingerprintOf("made-up-salt", "ZZ0001"), sha("made-up-saltZZ0001"));
  assert.notEqual(fingerprintOf("other-salt", "ZZ0001"), fingerprintOf("made-up-salt", "ZZ0001"));
  assert.notEqual(fingerprintOf("ZZ0001", "made-up-salt"), fingerprintOf("made-up-salt", "ZZ0001"));
  assert.equal(afterS01().record!.fingerprint, sha(SALT + "ZZ0001"));
});

// ---------------------------------------------------------------------------------------------------
// Items 27, 28, agy 11

test("item 27: pending trades name their origin and trade; firstImport holds through a recovery", () => {
  const f = afterDrops(S01(), S03());
  const st = S01();
  const a = analyse(f, st, LISTINGS, TZ).analysis;
  const built = build(st, LISTINGS, TZ);
  assert.equal(a.pendingAtTo.length, 2);
  for (const p of a.pendingAtTo) {
    assert.equal(p.origin, "drop");
    const t = built.trades[p.trade!];
    assert.equal(built.activities[t.activity].row.sourceRecordId, p.recordId);
    assert.ok(t.trade.settlementDate > st.period.to);
  }
  const { f: crashed } = crashedS01((d) => d === "2026-11-16", 0);
  assert.equal(analyse(crashed, S01(), LISTINGS, TZ).analysis.firstImport, true);
  assert.equal(analyse(f, S02(), LISTINGS, TZ).analysis.firstImport, false);
});

test("item 28: a stored trade's non-numeric settlementAmount voids its metadata without throwing", () => {
  const f = afterS01();
  const t = edit(f, (x) => x.activityType === "BUY" && x.localDate === "2026-11-16", {});
  assert.equal(tradeMetadata({ ...t, metadata: { ...t.metadata, settlementAmount: "bad" } }), undefined);
  edit(f, (x) => x === t, { metadata: { ...t.metadata, settlementAmount: "bad" } });
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.ok(a.refusals.some((r) => r.code === "digest"));
  assert.ok(a.replay.find((x) => x.recordId === t.recordId)!.settlementAmount === undefined);
});

test("agy 11: replay orders by date and rank, even when a stored instant sorts after a rebuilt one", () => {
  const f = afterS01();
  // An 18/11 row whose instant is the next day's in UTC; its local date stays 18/11.
  edit(f, (x) => x.localDate === "2026-11-18" && x.activityType === "DEPOSIT", { instant: "2026-11-19T12:00:00+00:00" });
  rehash(f);
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  const dates = a.replay.map((x) => x.localDate);
  assert.deepEqual(dates, [...dates].sort());
  const day18 = a.replay.filter((x) => x.localDate === "2026-11-18");
  assert.deepEqual(day18.map((x) => x.dayOrder), [1, 2, 3]);
  assert.equal(day18[2].type, "DEPOSIT");
});

// ---------------------------------------------------------------------------------------------------
// Survivors of the second mutation pass

test("an STT leg can't take a Buy row of its trade's amount (a ₹10 buy and its ₹0.01 STT printed as two buys)", () => {
  const st = withTrades(S01(), [buy(IND, "2026-11-18", "10", { stt: D("0.01"), settlementAmount: D("10.01") })], [
    buyRow(IND, "2026-11-18", "-10", "1"), buyRow(IND, "2026-11-18", "-10", "1"),
  ]);
  const p = pairSettlements(st, build(st, LISTINGS, TZ), { activities: [], intervals: {} });
  assert.equal(p.complete, false);
  assert.equal(p.unpairedLegs.filter((l) => l.kind === "stt").length, 1);
});

test("carry-ins follow stored instants even against record-ID order", () => {
  for (const swap of [false, true]) {
    const f = afterS01();
    const sells = f.activities.filter((x) => x.activityType === "SELL");
    assert.equal(sells.length, 2);
    const [x, y] = swap ? [sells[1], sells[0]] : [sells[0], sells[1]];
    // x gets the earlier instant.
    const early = sells[0].instant < sells[1].instant ? sells[0].instant : sells[1].instant;
    const late = early === sells[0].instant ? sells[1].instant : sells[0].instant;
    edit(f, (a) => a.recordId === x.recordId, { instant: early });
    edit(f, (a) => a.recordId === y.recordId, { instant: late });
    const a = analyse(f, S03(), LISTINGS, TZ).analysis;
    assert.deepEqual(a.pairing.due.slice(0, 2).map((d) => d.recordId), [x.recordId, y.recordId], `swap ${swap}`);
  }
});

test("replay keeps a stored trade's own settlement date", () => {
  const f = afterS01();
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  const sells = a.replay.filter((x) => x.origin === "stored" && x.type === "SELL");
  assert.equal(sells.length, 2);
  for (const s of sells) assert.deepEqual([s.localDate, s.settlementDate], ["2026-11-19", "2026-11-20"]);
});

test("B1: two stored rows implying different offsets are refused even when a hole between them would order", () => {
  // Orders 1, 3, 4 and 5 stored; order 1 an hour earlier: the one missing row, order 2, would still
  // fall between orders 1 and 3 with order 1's offset, so only the offsets show it.
  const { f } = crashedS01((d, k) => d === "2026-11-16" && k !== 2, 0);
  const firstRow = f.activities.reduce((m, x) => (Date.parse(x.instant) < Date.parse(m.instant) ? x : m));
  f.activities = f.activities.map((x) => (x === firstRow ? { ...x, instant: shiftInstant(x.instant, -3_600_000) } : x));
  assert.deepEqual(codes(f, S01()), ["recovery-times"]);
});
