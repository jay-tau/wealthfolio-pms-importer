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
  type AccountRecord, type Interval, type Listings, type StoredActivity, type StoredState, MAX_OFFSET, PAIRING_BUDGET, accountKey, analyseDrop, build,
  canonicalInstant, canonicalSeconds, commit, digestOf, fingerprintOf, instantSeconds, intervalKey, localDateOf, offsetText, pairSettlements, planHash,
  recordWithBatch, replaySet, tradeMetadata, walkChecker, walkInterval, walkPasses,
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
/** The spec's canonical instant, written out by hand for the whole-second "+00:00" instants stored here. */
const exactUtc = (t: string) => {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?\+00:00$/.exec(t);
  assert.ok(m, t);
  return `${m[1]}${(m[2] ?? "").replace(/0+$/, "").replace(/\.$/, "")}Z`;
};
function digestVector(rows: StoredActivity[], to: string): string {
  const fields = rows.filter((a) => a.status === "POSTED" && a.localDate <= to).sort((a, b) => (a.recordId < b.recordId ? -1 : 1)).map((a) => canon({
    recordId: a.recordId, type: a.activityType, subtype: a.subtype ?? null, asset: a.assetId ?? null, instant: exactUtc(a.instant),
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
      recordId: r.sourceRecordId, type: r.activityType, subtype: r.subtype ?? null, asset: r.exchangeMic === undefined ? null : `${r.symbol}@${r.exchangeMic}@${r.instrumentType}`,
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

// ---------------------------------------------------------------------------------------------------
// P1: the pairing search at scale (generous wall-clock bounds; the work bounds are the real check)

test("P1: 6,000 buys that pair one-to-one", () => {
  const n = 6000;
  const prices = Array.from({ length: n }, (_, i) => (100 + i / 100).toFixed(2));
  const st = withTrades(S01(), prices.map((p) => buy(ETF, "2026-11-18", p)), prices.map((p) => buyRow(ETF, "2026-11-18", "-" + p, "1")));
  const built = build(st, LISTINGS, TZ);
  assert.deepEqual(built.problems, []);
  const t0 = performance.now();
  let calls = 0;
  const p = pairSettlements(st, built, { activities: [], intervals: {} }, () => (calls++, true));
  const ms = performance.now() - t0;
  assert.ok(p.complete && p.eligible);
  assert.equal(calls, 1);
  const legs = p.pairs.length;
  assert.equal(legs, n + 10);
  // One row per leg: the matching and the in-order fixing visit each candidate edge a few times.
  assert.ok(p.searchSteps <= legs, `${p.searchSteps} steps`);
  assert.ok(p.edgeVisits <= 4 * legs, `${p.edgeVisits} edge visits`);
  console.log(`6000 one-to-one: ${ms.toFixed(0)} ms, ${p.edgeVisits} edge visits`);
  assert.ok(ms < 20_000, `${ms} ms`);
});

test("P1: 500 identical buys with STT", () => {
  const n = 500;
  const trades = Array.from({ length: n }, () => buy(IND, "2026-11-18", "100", { stt: D("0.1"), settlementAmount: D("100.1") }));
  const rows = [
    ...Array.from({ length: n }, () => buyRow(IND, "2026-11-18", "-100", "1")),
    ...Array.from({ length: n }, () => ({ kind: "Sec. Tran. Tax" as const, name: IND, tranDate: "2026-11-18", setDate: "2026-11-18", buySell: D("0"), expenses: D("0.1"), balance: D("1") })),
  ];
  const st = withTrades(S01(), trades, rows);
  const built = build(st, LISTINGS, TZ);
  const t0 = performance.now();
  const p = pairSettlements(st, built, { activities: [], intervals: {} }, () => false);
  const ms = performance.now() - t0;
  assert.ok(p.complete && !p.eligible);
  assert.equal(p.matchingsChecked, 1);
  const legs = p.pairs.length;
  // Identical legs take increasing rows: each leg's first row is right, and backtracking from the
  // one matching rejects each other row at once.
  assert.ok(p.searchSteps <= legs * (n + 1), `${p.searchSteps} steps`);
  assert.ok(p.edgeVisits <= 4 * legs * n, `${p.edgeVisits} edge visits`);
  console.log(`500 identical with STT: ${ms.toFixed(0)} ms, ${p.searchSteps} steps, ${p.edgeVisits} edge visits`);
  assert.ok(ms < 20_000, `${ms} ms`);
});

// ---------------------------------------------------------------------------------------------------
// Round 2: R1–R6, agy 2, Codex 9–17

/** s01's first import in `tz` crashes after storing the planned rows `keep` picks; `move` edits stored instants. */
function crashedIn(tz: string, keep: (date: string, order: number) => boolean, move: (a: StoredActivity) => string = (a) => a.instant) {
  const f = emptyFake();
  const first = analyse(f, S01(), LISTINGS, tz).analysis;
  assert.deepEqual(first.refusals, []);
  const rows = first.toSend.map((i) => first.plan[i]).filter((p) => keep(p.localDate, p.order)).map((p) => storedFromPlan(p, tz));
  importInto(f, first, rows, { crash: true });
  f.activities = f.activities.map((a) => ({ ...a, instant: move(a) }));
  return { f, first };
}
const recoverIn = (f: Fake, tz: string) => analyse(f, S01(), LISTINGS, tz).analysis;
/** The instant each emitted payload's `date` parses to, exactly as text. */
const payloadUtc = (date: string) => canonicalSeconds(instantSeconds(date)!);

test("R1: an implied offset beyond ±23:59 is refused (Etc/GMT+12, −24:00 and −26:00)", () => {
  const tz = "Etc/GMT+12";
  for (const [instant, label] of [["2026-11-17T09:00:01+00:00", "-24:00"], ["2026-11-17T11:00:01+00:00", "-26:00"]]) {
    const { f } = crashedIn(tz, (d, k) => d === "2026-11-16" && k === 1, () => instant);
    // Read in the zone with today's rules, the stored row is still on 16/11 (21:00:01 and 23:00:01).
    assert.equal(localDateOf(Date.parse(instant), tz), "2026-11-16", label);
    const a = recoverIn(f, tz);
    assert.deepEqual(a.refusals.map((r) => r.code), ["recovery-times"], label);
  }
  assert.equal(MAX_OFFSET, 23 * 3600 + 59 * 60);
  assert.equal(offsetText(-MAX_OFFSET), "-23:59");
});

test("R1, Codex 11, agy 3: a western negative offset, and two partly stored dates with their own offsets, from the payloads", () => {
  // New York is −05:00 in November; stored rows an hour later imply −06:00.
  const ny = "America/New_York";
  const { f } = crashedIn(ny, (d, k) => d === "2026-11-16" && k <= 2, (a) => shiftInstant(a.instant, 3_600_000));
  const a = recoverIn(f, ny);
  assert.deepEqual(a.refusals, []);
  for (const p of a.toSend.map((i) => a.plan[i]).filter((x) => x.localDate === "2026-11-16")) {
    assert.equal(p.row.date, `2026-11-16T09:00:0${p.order}-06:00`);
    assert.equal(payloadUtc(p.row.date), `2026-11-16T15:00:0${p.order}Z`);
    assert.equal(Date.parse(p.row.date), Date.parse(p.instant));
  }
  // Kolkata: 16/11's stored rows an hour later (+04:30), 17/11's an hour earlier (+06:30).
  const { f: g } = crashedIn(TZ, (d, k) => k <= 2 && d <= "2026-11-17", (x) => shiftInstant(x.instant, x.localDate === "2026-11-16" ? 3_600_000 : -3_600_000));
  const b = recoverIn(g, TZ);
  assert.deepEqual(b.refusals, []);
  const sent = b.toSend.map((i) => b.plan[i]);
  for (const p of sent.filter((x) => x.localDate === "2026-11-16")) assert.equal(payloadUtc(p.row.date), `2026-11-16T04:30:0${p.order}Z`);
  for (const p of sent.filter((x) => x.localDate === "2026-11-17")) assert.equal(payloadUtc(p.row.date), `2026-11-17T02:30:0${p.order}Z`);
  for (const p of sent.filter((x) => x.localDate === "2026-11-18")) assert.equal(payloadUtc(p.row.date), `2026-11-18T03:30:0${p.order}Z`);
});

test("R2: digests and ranks keep sub-millisecond digits", () => {
  assert.equal(canonicalInstant("2026-11-16T09:00:01.0000015+05:30"), "2026-11-16T03:30:01.0000015Z");
  assert.equal(canonicalInstant("2026-11-16T03:30:01.500+00:00"), "2026-11-16T03:30:01.5Z");
  assert.equal(canonicalInstant("2026-11-16T03:30:01+00:00"), "2026-11-16T03:30:01Z");
  // A fixed vector: one stored row with a fractional instant.
  const row: StoredActivity = {
    recordId: "ws1:x", activityType: "DEPOSIT", instant: "2026-11-16T03:30:01.0000015+00:00", localDate: "2026-11-16",
    amount: D("10"), fee: D("0"), tax: D("0"), currency: "INR", status: "POSTED",
  };
  assert.equal(digestOf([row], "2026-11-16"), sha('[{"amount":"10","asset":null,"currency":"INR","dayOrder":null,"fee":"0","instant":"2026-11-16T03:30:01.0000015Z","isExternal":null,"localDate":"2026-11-16","metadata":null,"quantity":null,"recordId":"ws1:x","subtype":null,"tax":"0","type":"DEPOSIT","unitPrice":null}]'));
  // A one-microsecond edit to a committed row fails C3.
  const f = afterS01();
  edit(f, (x) => x.localDate === "2026-11-16" && x.activityType === "BUY", { instant: "2026-11-16T03:30:02.000001+00:00" });
  assert.ok(codes(f, S03()).includes("digest"));
  // Two rows a tenth of a microsecond apart aren't a tie, and rank by their exact order.
  const g = afterS01();
  const day = g.activities.filter((x) => x.localDate === "2026-11-19");
  edit(g, (x) => x === day[0], { instant: "2026-11-19T03:30:01.0000001+00:00" });
  edit(g, (x) => x === day[1], { instant: "2026-11-19T03:30:01.0000002+00:00" });
  rehash(g);
  assert.deepEqual(codes(g, S02()), []);
  edit(g, (x) => x.recordId === day[0].recordId, { instant: "2026-11-19T03:30:01.0000003+00:00" });
  rehash(g);
  assert.ok(codes(g, S02()).includes("overlap"));
});

test("R2, Codex 12: carry-ins in exact instant order after a fractional read-back", () => {
  for (const [a1, a2] of [["2026-11-19T03:30:04.001+00:00", "2026-11-19T03:30:04+00:00"], ["2026-11-19T03:30:04.0000001+00:00", "2026-11-19T03:30:04.00000001+00:00"]]) {
    const f = afterS01();
    const [s1, s2] = f.activities.filter((x) => x.activityType === "SELL");
    edit(f, (x) => x === s1, { instant: a1 });
    edit(f, (x) => x === s2, { instant: a2 });
    const a = analyse(f, S03(), LISTINGS, TZ).analysis;
    assert.deepEqual(a.pairing.due.slice(0, 2).map((d) => d.recordId), [s2.recordId, s1.recordId], a1);
  }
});

test("R3: dates in a zone come from formatter parts, whatever the locale's order", () => {
  const ms = Date.parse("2026-11-16T20:00:00Z");
  for (const locale of ["en-US", "en-GB", "en-CA", "de-DE", "ar-EG"]) assert.equal(localDateOf(ms, "Asia/Kolkata", locale), "2026-11-17", locale);
  assert.equal(localDateOf(ms, "America/New_York"), "2026-11-16");
});

test("R5, Codex 14, agy 3: a drop whose period and activities are before 1990 is refused before the build and any key read", () => {
  const map: Record<string, string> = {};
  for (let d = 16; d <= 19; d++) map[`2026-11-${d}`] = `1989-11-${d}`;
  const st0 = S01();
  const st: Statement = {
    ...st0, period: { from: "1989-11-16", to: "1989-11-19" },
    trades: st0.trades.map((t) => ({ ...t, tradeDate: map[t.tradeDate] ?? t.tradeDate, settlementDate: map[t.settlementDate] ?? t.settlementDate })),
    ledger: st0.ledger.map((r) => ({ ...r, tranDate: map[r.tranDate] ?? r.tranDate, setDate: map[r.setDate] ?? r.setDate })),
  };
  // Its activities really are out of range: building it would fail.
  assert.ok(build(st, LISTINGS, TZ).problems.some((p) => p.code === "date-out-of-range"));
  const f = afterS01();
  reads.getKey = 0;
  reads.intervals = 0;
  reads.builds = 0;
  const a = analyse(f, st, LISTINGS, TZ).analysis;
  assert.deepEqual([reads.builds, reads.getKey, reads.intervals], [0, 0, 0]);
  assert.deepEqual(a.refusals.map((r) => r.code), ["period-out-of-range"]);
  const r = a.refusals[0];
  assert.ok(r.code === "period-out-of-range" && r.problem.file === st.files.transactionStatement && r.problem.code === "date-out-of-range");
  assert.ok(!/1989/.test(r.problem.message));
  // And analyseDrop itself returns it with a failed build in hand, rather than throwing.
  const b = analyseDrop({ statement: st, built: build(st, LISTINGS, TZ), stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.deepEqual(b.refusals.map((x) => x.code), ["period-out-of-range"]);
});

test("R6, Codex 14: the batch's plan hash covers the listing's instrument type; a changed period or plan is another drop", () => {
  const { f } = crashedIn(TZ, () => false);
  assert.equal(f.activities.length, 0);
  const etf: Listings = { ...LISTINGS, INE000X01014: { ...LISTINGS.INE000X01014, instrumentType: "ETF" } };
  const changed = analyse(f, S01(), etf, TZ).analysis;
  assert.ok(changed.refusals.some((r) => r.code === "open-batch"));
  assert.deepEqual(recoverIn(f, TZ).refusals, []);
  // A quiet day added at either end keeps the plan hash but not the period: s01 from Sun 15/11,
  // and s03 (crashed after s01) to Thu 26/11.
  const early = analyse(f, { ...S01(), period: { from: "2026-11-15", to: "2026-11-19" } }, LISTINGS, TZ).analysis;
  assert.equal(early.planHash, recoverIn(f, TZ).planHash);
  assert.ok(early.refusals.some((r) => r.code === "open-batch"));
  const g = afterS01();
  const s03 = analyse(g, S03(), LISTINGS, TZ).analysis;
  importInto(g, s03, [], { crash: true });
  const late = analyse(g, { ...S03(), period: { from: "2026-11-20", to: "2026-11-26" } }, LISTINGS, TZ).analysis;
  assert.equal(late.planHash, s03.planHash);
  assert.ok(late.refusals.some((r) => r.code === "open-batch"));
  assert.deepEqual(analyse(g, S03(), LISTINGS, TZ).analysis.refusals, []);
  // The same period with another plan (a deposit restated).
  const st = S01();
  const dep = st.ledger.findIndex((r) => r.kind === "Cash Deposits");
  const restated = { ...st, ledger: st.ledger.map((r, i) => (i === dep ? { ...r, depWith: r.depWith.add(D("1")) } : r)) };
  assert.ok(analyse(f, restated, LISTINGS, TZ).analysis.refusals.some((r) => r.code === "open-batch"));
});

test("agy 2: an Opening Balance outside the stored interval's band is refused", () => {
  const a = analyse(afterS01(), { ...S03(), openingBalance: D("6012.92") }, LISTINGS, TZ).analysis;
  assert.ok(a.refusals.some((r) => r.code === "opening-balance"));
  assert.deepEqual(a.interval!.opening, { balance: D("6012.92"), consistent: false });
  assert.ok(!walkPasses(a.interval!));
});

test("Codex 9: a ₹10 BUY and its ₹0.01 STT pending across a whole drop", () => {
  const S12 = (d: string, names: string[]) => files(`s12-pending-across/${d}`, names);
  const a12 = S12("a", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal"]);
  const b12 = S12("b", ["transaction-statement", "bank-book", "open-lots", "portfolio-appraisal"]);
  const c12 = S12("c", ["transaction-statement", "bank-book", "open-lots"]);
  // Drop a also buys ₹10 of INDUSTRIES on 26/11, settling 30/11 (pending through b).
  const pendingBuy = buy(IND, "2026-11-26", "10", { settlementDate: "2026-11-30", settled: false, stt: D("0.01"), settlementAmount: D("10.01") });
  const a = withTrades(a12, [pendingBuy], []);
  // Drop c's Bank Book has its Buy row after S4's Sell, and its STT row last; later balances are 10.01 lower.
  const sell = c12.ledger.findIndex((r) => r.kind === "Sell");
  const ledger: LedgerRow[] = [];
  for (const [i, r] of c12.ledger.entries()) {
    ledger.push(i > sell ? { ...r, balance: r.balance.sub(D("10")) } : r);
    if (i === sell) ledger.push({ ...r, kind: "Buy", name: IND, tranDate: "2026-11-26", buySell: D("-10"), balance: r.balance.sub(D("10")), source: { ...r.source, record: 700 } });
  }
  const last = ledger[ledger.length - 1];
  ledger.push({ ...last, kind: "Sec. Tran. Tax", name: IND, tranDate: "2026-11-26", buySell: D("0"), expenses: D("0.01"), balance: last.balance.sub(D("0.01")), source: { ...last.source, record: 701 } });
  const c = { ...c12, ledger };

  const f = afterDrops(S01(), S03());
  const ra = analyse(f, a, LISTINGS, TZ).analysis;
  assert.deepEqual(ra.refusals, []);
  const buyId = ra.plan.find((p) => p.role === "trade" && p.row.amount === "10")!.row.sourceRecordId;
  assert.ok(ra.pendingAtTo.some((p) => p.origin === "drop" && p.recordId === buyId));
  // The pending BUY and its STT leave 26/11's rounding as it was (−0.0076).
  assert.ok(ra.rounding.computed && ra.rounding.days[0].rounding.eq(D("-0.0076")));
  importInto(f, ra, ra.toSend.map((i) => storedFromPlan(ra.plan[i])));
  const rb = analyse(f, b12, LISTINGS, TZ).analysis;
  assert.deepEqual(rb.refusals, []);
  assert.ok(rb.pendingAtTo.some((p) => p.origin === "stored" && p.recordId === buyId));
  assert.ok(rb.rounding.computed && rb.rounding.days[0].rounding.eq(D("-0.002")));
  importInto(f, rb, rb.toSend.map((i) => storedFromPlan(rb.plan[i])));
  const rc = analyse(f, c, LISTINGS, TZ).analysis;
  assert.deepEqual(rc.refusals, []);
  assert.ok(rc.rounding.computed && rc.rounding.days[0].rounding.eq(D("0.0034")));
  const i = rc.pairing.due.findIndex((d) => d.recordId === buyId);
  assert.ok(rc.pairing.carryIns.includes(i));
  const rows = rc.pairing.pairs.filter((p) => p.due === i).map((p) => [p.kind, c.ledger[p.row].source.record, rc.pairing.due[i].nameHash === sha(c.ledger[p.row].name!)]);
  assert.deepEqual(rows, [["trade", 700, true], ["stt", 701, true]]);
});

test("Codex 10: each one-sided committed difference, an extra ID in a matching batch, and a row past the re-drop's end are refused", () => {
  const base = afterDrops(S01(), S03());
  const extra = cloneFake(base);
  extra.activities = [...extra.activities, { ...extra.activities[0], recordId: "ws1:stray", localDate: "2026-11-19", instant: "2026-11-19T03:30:30+00:00" }];
  rehash(extra);
  const a = analyse(extra, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual([a.overlap.storedUnmatched.length, a.overlap.rebuiltUnmatched.length, a.overlap.differing.length], [1, 0, 0]);
  assert.deepEqual(a.refusals.map((r) => r.code), ["overlap"]);
  const gone = cloneFake(base);
  gone.activities = gone.activities.filter((x) => !(x.localDate === "2026-11-23" && x.activityType === "BUY"));
  rehash(gone);
  const b = analyse(gone, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual([b.overlap.storedUnmatched.length, b.overlap.rebuiltUnmatched.length, b.overlap.differing.length], [0, 1, 0]);
  assert.deepEqual(b.refusals.map((r) => r.code), ["overlap"]);
  // A matching partial batch with one stored ID it doesn't plan.
  const { f } = crashedIn(TZ, (d) => d === "2026-11-16");
  f.activities = [...f.activities, { ...f.activities[0], recordId: "ws1:unplanned", instant: "2026-11-16T03:30:40+00:00" }];
  const c = recoverIn(f, TZ);
  assert.equal(c.batch.kind, "recovery");
  assert.deepEqual(c.overlap.afterToUnexplained, ["ws1:unplanned"]);
  assert.ok(c.refusals.some((r) => r.code === "overlap"));
  // After s01 (to 19/11), a row dated 23/11 and a re-drop of s01: past the drop's `to` and the record's.
  const g = afterS01();
  g.activities = [...g.activities, { ...g.activities[0], recordId: "ws1:later", localDate: "2026-11-23", instant: "2026-11-23T03:30:01+00:00" }];
  const d = analyse(g, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual(d.overlap.afterToUnexplained, ["ws1:later"]);
  assert.deepEqual(d.refusals.map((r) => r.code), ["overlap"]);
});

test("Codex 12: an inversion across UTC midnight within one local date, and a scrambled stored day in a recovery", () => {
  // Kolkata 16/11: one row at 05:40 local (00:10 UTC, 16/11), the next at 01:30 local (20:00 UTC, 15/11).
  const f = afterS01();
  const day = f.activities.filter((x) => x.localDate === "2026-11-16");
  edit(f, (x) => x === day[0], { instant: "2026-11-16T00:10:00+00:00" });
  edit(f, (x) => x === day[1], { instant: "2026-11-15T20:00:00+00:00" });
  rehash(f);
  const a = analyse(f, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.overlap.differing.map((d) => d.fields).flat().filter((x) => x === "dayOrder").length, 2);
  // Recovery: 16/11 fully stored but with two rows swapped; 17/11 onwards still to send.
  const { f: g } = crashedIn(TZ, (d) => d === "2026-11-16");
  const [x, y] = g.activities;
  g.activities = g.activities.map((r) => (r === x ? { ...r, instant: y.instant } : r === y ? { ...r, instant: x.instant } : r));
  const b = recoverIn(g, TZ);
  assert.ok(b.refusals.some((r) => r.code === "overlap"));
  assert.equal(b.overlap.differing.filter((d) => d.fields.includes("dayOrder")).length, 2);
});

test("Codex 13: assets on FEE and CREDIT rows, a CREDIT without its external flag, an unresolved trade with no asset either side", () => {
  for (const [what, pred, change, field] of [
    ["FEE asset", (x: StoredActivity) => x.activityType === "FEE", { assetId: "asset-exind" }, "asset"],
    ["CREDIT asset", (x: StoredActivity) => x.activityType === "CREDIT", { assetId: "asset-exind" }, "asset"],
    ["CREDIT flag", (x: StoredActivity) => x.activityType === "CREDIT", { isExternal: undefined }, "isExternal"],
  ] as const) {
    const f = afterS01();
    edit(f, pred, change);
    rehash(f);
    const a = analyse(f, S01(), LISTINGS, TZ).analysis;
    assert.deepEqual(a.overlap.differing.map((d) => d.fields), [[field]], what);
    // And on the read-back.
    const { a: c, record, after } = s03Commit();
    const i = after.findIndex((x, j) => j >= after.length - c.toSend.length && pred(x));
    if (i >= 0) {
      const r = commit(c, record, after.map((x, j) => (j === i ? { ...x, ...change } : x)));
      assert.ok(!r.ok && r.differing.length === 1, `read-back ${what}`);
    }
  }
  const bare: Listings = Object.fromEntries(Object.entries(LISTINGS).map(([k, { assetId: _, ...l }]) => [k, l]));
  const first = analyse(emptyFake(), S01(), bare, TZ).analysis;
  const stored = first.toSend.map((i) => storedFromPlan(first.plan[i]));
  assert.ok(stored.every((x) => x.assetId === undefined));
  const r = commit(first, recordWithBatch(first, undefined, "G1"), stored, bare);
  assert.ok(!r.ok && r.unresolvedAssets.length === 8);
});

test("Codex 15: a deleted 16/11 committed key still refuses an append that starts later", () => {
  const f = afterS01();
  deleteKey(f, f.record!.generation, "2026-11-16");
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["interval-missing"]);
  assert.deepEqual(a.interval!.missingKeys, ["2026-11-16"]);
});

test("Codex 16: replay names historical trades' ISINs even when this drop doesn't trade them", () => {
  const a = analyse(afterS01(), S03(), LISTINGS, TZ).analysis;
  const isins = new Set(a.replay.filter((x) => x.origin === "stored" && (x.type === "BUY" || x.type === "SELL")).map((x) => x.isin));
  assert.deepEqual([...isins].sort(), ["INE000X01014", "INE000Y01012", "INF000Z01018"]);
  assert.ok(!build(S03(), LISTINGS, TZ).trades.some((t) => t.isin === "INE000X01014"));
});

test("NIT 17: the host reads no interval key for a record being forgotten", () => {
  const f = afterS01();
  f.record = { ...f.record!, forgetting: true };
  reads.getKey = 0;
  reads.intervals = 0;
  const a = analyse(f, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["forgetting"]);
  assert.equal(reads.getKey, 0);
  assert.equal(reads.intervals, 0);
  // And it does read them otherwise.
  f.record = { ...f.record, forgetting: false };
  analyse(f, S01(), LISTINGS, TZ);
  assert.ok(reads.getKey > 0);
});

test("NIT 19, agy 4: a rounding's cash date is its own date; eligible implies complete", () => {
  const a = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  assert.ok(a.rounding.computed);
  for (const r of a.rounding.activities) assert.equal(r.cashDate, r.localDate);
  const st = S01();
  const built = build(st, LISTINGS, TZ);
  const noDeposit = { ...built, activities: built.activities.filter((x) => x.role !== "deposit") };
  const p = pairSettlements(st, noDeposit, { activities: [], intervals: {} }, () => true);
  assert.deepEqual([p.complete, p.eligible], [false, false]);
});

test("Codex 8: the budget is 20,000 matchings, pinned independently of the constant", () => {
  assert.equal(PAIRING_BUDGET, 20_000);
  const { st, built } = eightWay();
  const empty: StoredState = { activities: [], intervals: {} };
  for (const [at, found, calls] of [[20_000, true, 20_000], [20_001, false, 20_000], [19_999, true, 19_999]] as const) {
    let n = 0;
    const p = pairSettlements(st, built, empty, () => ++n === at);
    assert.deepEqual([p.eligible, n, p.matchingsChecked], [found, calls, calls], `at ${at}`);
  }
});

// ---------------------------------------------------------------------------------------------------
// Survivors of the round-2 mutation pass

test("search: each complete matching is checked once (identical legs in row order; fixed legs keep their rows)", () => {
  const st0 = S01();
  const empty: StoredState = { activities: [], intervals: {} };
  const count = (st: Statement) => {
    let n = 0;
    const p = pairSettlements(st, build(st, LISTINGS, TZ), empty, () => (n++, false));
    assert.ok(p.complete);
    return n;
  };
  // Two identical ETF buys of 500 and one of 500.003, three −500.00 rows: the 500.003 buy takes any
  // of the three rows, and the identical two take the others in order: 3 matchings.
  const three = withTrades(st0, [buy(ETF, "2026-11-18", "500"), buy(ETF, "2026-11-18", "500"), buy(ETF, "2026-11-18", "500.003")], [
    buyRow(ETF, "2026-11-18", "-500", "1"), buyRow(ETF, "2026-11-18", "-500", "1"), buyRow(ETF, "2026-11-18", "-500", "1"),
  ]);
  assert.equal(count(three), 3);
  // A chain with one complete matching: 499.995 fits −500.00 and −499.99, 500.005 fits −500.00 and
  // −500.01, 500 fits only −500.00.
  const chain = withTrades(st0, [buy(ETF, "2026-11-18", "499.995"), buy(ETF, "2026-11-18", "500.005"), buy(ETF, "2026-11-18", "500")], [
    buyRow(ETF, "2026-11-18", "-500", "1"), buyRow(ETF, "2026-11-18", "-500.01", "1"), buyRow(ETF, "2026-11-18", "-499.99", "1"),
  ]);
  assert.equal(count(chain), 1);
});

test("R2: a partly stored date whose stored instant has sub-millisecond digits implies no whole-minute offset", () => {
  const { f } = crashedIn(TZ, (d, k) => d === "2026-11-16" && k === 1, (a) => a.instant.replace("+00:00", "").concat(".0000005+00:00"));
  assert.deepEqual(recoverIn(f, TZ).refusals.map((r) => r.code), ["recovery-times"]);
});

// ---------------------------------------------------------------------------------------------------
// Round 3: F1–F4 and Codex 4–13, 17

test("F1: failed footers on an otherwise passing walk are a C5 refusal, and no batch can be written", () => {
  const st = S01();
  const built = build(st, LISTINGS, TZ);
  const a = analyseDrop({ statement: st, built, stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ, footersPass: false });
  assert.ok(a.pairing.complete && !a.pairing.eligible);
  assert.equal(a.interval!.empty, undefined);
  assert.deepEqual(a.refusals, [{ code: "footers", check: "C5" }]);
  assert.throws(() => recordWithBatch(a, undefined, "G1"));
});

test("F2: an implied offset a fraction off a whole minute is refused, whatever its digits", () => {
  for (const instant of ["2026-11-16T03:30:01.000000000001Z", "2026-11-16T03:30:01.0000000000001+00:00", "2026-11-16T03:30:00.9999999999999+00:00"]) {
    const { f } = crashedIn(TZ, (d, k) => d === "2026-11-16" && k === 1, () => instant);
    assert.deepEqual(recoverIn(f, TZ).refusals.map((r) => r.code), ["recovery-times"], instant);
  }
  const { f } = crashedIn(TZ, (d, k) => d === "2026-11-16" && k === 1, () => "2026-11-16T03:30:01Z");
  assert.deepEqual(recoverIn(f, TZ).refusals, []);
});

/** s01 plus 6,000 one-to-one ETF buys and 8 ambiguous ones (499.996 … 500.003 on −500.00 rows) on 19/11, after its last row. */
function bigAmbiguous(wrongFinal: boolean): Statement {
  const st = S01();
  let exact = D("6012.898775"); // the exact balance after s01's last row (s01 NOTES.md)
  const rows: Partial<LedgerRow>[] = [];
  const trades: Partial<Trade>[] = [];
  for (let i = 0; i < 6000; i++) {
    const p = (100 + i / 100).toFixed(2);
    trades.push(buy(ETF, "2026-11-19", p));
    exact = exact.sub(D(p));
    rows.push(buyRow(ETF, "2026-11-19", "-" + p, exact.round(2).toString()));
  }
  const prices = ["499.996", "499.997", "499.998", "499.999", "500", "500.001", "500.002", "500.003"];
  for (const [k, p] of prices.entries()) {
    trades.push(buy(ETF, "2026-11-19", p));
    exact = exact.sub(D(p));
    const printed = k === prices.length - 1 && wrongFinal ? exact.round(2).add(D("1")) : exact.round(2);
    rows.push(buyRow(ETF, "2026-11-19", "-500", printed.toString()));
  }
  return withTrades(st, trades, rows);
}

test("F3: each matching's walk restarts at its first changed row (6,000 unique buys, 8 ambiguous, a wrong final balance)", () => {
  const st = bigAmbiguous(true);
  const built = build(st, LISTINGS, TZ);
  assert.deepEqual(built.problems, []);
  const t0 = performance.now();
  const a = analyseDrop({ statement: st, built, stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  const ms = performance.now() - t0;
  console.log(`F3 6,000 + 8 ambiguous, wrong final balance: ${ms.toFixed(0)} ms, ${a.pairing.matchingsChecked} matchings`);
  assert.equal(a.pairing.matchingsChecked, 20_000);
  assert.ok(a.pairing.complete && !a.pairing.eligible);
  assert.ok(a.refusals.some((r) => r.code === "interval-empty"));
  assert.ok(ms < 30_000, `${ms} ms`);
});

test("F3: the incremental check agrees with a full walk on every matching the search visits", () => {
  const cases: [string, Statement, StoredState][] = [
    ["s01", S01(), { activities: [], intervals: {} }],
    ["tight", ambiguous("tight"), { activities: [], intervals: {} }],
    ["loose", ambiguous("loose"), { activities: [], intervals: {} }],
    ["eight-way", eightWay().st, { activities: [], intervals: {} }],
  ];
  const f = afterS01();
  cases.push(["s02 after s01", S02(), view(f)]);
  const g = afterS01();
  deleteKey(g, g.record!.generation, "2026-11-16");
  cases.push(["s01 again, a key missing", S01(), view(g)]);
  for (const [name, st, stored] of cases) {
    const check = walkChecker(st, stored);
    let n = 0;
    const p = pairSettlements(st, build(st, LISTINGS, TZ), stored, (due, pairs, since) => {
      n++;
      const full = walkPasses(walkInterval(st, due, pairs, stored));
      assert.equal(check(due, pairs, since), full, `${name} matching ${n}`);
      return n >= 300 ? true : false;
    });
    assert.ok(p.complete && n >= 1, name);
  }
  // Codex 17: a missing committed key makes every matching ineligible.
  assert.equal(walkChecker(S01(), view(g))([], []), false);
});

test("F4: localDateOf uses the Gregorian calendar; canonicalSeconds floors before 1970; no legs, no crash", () => {
  const ms = Date.parse("2026-11-16T20:00:00Z");
  assert.equal(localDateOf(ms, "Asia/Kolkata", "th-TH"), "2026-11-17");
  assert.equal(localDateOf(ms, "Asia/Kolkata", "fa-IR"), "2026-11-17");
  assert.equal(canonicalSeconds(D("-0.25")), "1969-12-31T23:59:59.75Z");
  assert.equal(canonicalSeconds(D("-1")), "1969-12-31T23:59:59Z");
  assert.equal(canonicalSeconds(D("0.5")), "1970-01-01T00:00:00.5Z");
  const st = { ...S01(), trades: [], ledger: S01().ledger.filter((r) => r.kind === "Cash Deposits") };
  const p = pairSettlements(st, build(st, LISTINGS, TZ), { activities: [], intervals: {} }, () => false);
  assert.deepEqual([p.complete, p.eligible, p.matchingsChecked], [true, false, 1]);
});

test("Codex 4: an STT row with another name, Tran Date or Set Date doesn't pair", () => {
  const st = S01();
  const i = st.ledger.findIndex((r) => r.kind === "Sec. Tran. Tax");
  for (const change of [{ name: "EXAMPLE OTHER LTD" }, { tranDate: "2026-11-15" }, { setDate: "2026-11-17" }]) {
    const ledger = st.ledger.map((r, j) => (j === i ? { ...r, ...change } : r));
    const a = analyse(emptyFake(), { ...st, ledger }, LISTINGS, TZ).analysis;
    assert.ok(a.refusals.some((r) => r.code === "unpaired-ledger"), JSON.stringify(change));
  }
});

test("Codex 5, agy 2: candidates keep Bank Book order after the amount index", () => {
  // Two interchangeable 500.005 buys; the Bank Book prints −500.01 then −500.00.
  const st = withTrades(S01(), [buy(ETF, "2026-11-18", "500.005"), buy(ETF, "2026-11-18", "500.005")], [buyRow(ETF, "2026-11-18", "-500.01", "1"), buyRow(ETF, "2026-11-18", "-500", "1")]);
  const p = pairSettlements(st, build(st, LISTINGS, TZ), { activities: [], intervals: {} });
  assert.ok(p.complete && p.eligible);
  const mine = p.pairs.filter((x) => p.due[x.due].amount.eq(D("500.005"))).map((x) => st.ledger[x.row].buySell.toString());
  assert.deepEqual(mine, ["-500.01", "-500"]);
  // Not interchangeable: 1.005 fits −1.01 and −1.00, two 1.00 buys fit only the −1.00 rows. The
  // 1.005 buy, first in leg order, takes the earliest row: −1.01.
  const s2 = withTrades(S01(), [buy(ETF, "2026-11-18", "1.005"), buy(ETF, "2026-11-18", "1"), buy(ETF, "2026-11-18", "1")], [
    buyRow(ETF, "2026-11-18", "-1.01", "1"), buyRow(ETF, "2026-11-18", "-1", "1"), buyRow(ETF, "2026-11-18", "-1", "1"),
  ]);
  const q = pairSettlements(s2, build(s2, LISTINGS, TZ), { activities: [], intervals: {} });
  const odd = q.pairs.find((x) => q.due[x.due].amount.eq(D("1.005")))!;
  assert.equal(s2.ledger[odd.row].buySell.toString(), "-1.01");
});

test("Codex 6: a 19/11-only re-drop after s01 has exactly its two pending sales, from the drop", () => {
  const st0 = S01();
  const st: Statement = {
    ...st0, period: { from: "2026-11-19", to: "2026-11-19" }, openingBalance: D("6763.5"),
    trades: st0.trades.filter((t) => t.tradeDate === "2026-11-19"), ledger: st0.ledger.filter((r) => r.setDate === "2026-11-19"),
  };
  const a = analyse(afterS01(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(a.pendingAtTo.map((p) => p.origin), ["drop", "drop"]);
  assert.equal(new Set(a.pendingAtTo.map((p) => p.recordId)).size, 2);
});

test("Codex 7: a DRAFT anywhere in history refuses an append", () => {
  const f = afterS01();
  f.activities = [...f.activities, { ...f.activities[0], recordId: "ws1:draft", status: "DRAFT", instant: "2026-11-16T03:30:50+00:00" }];
  assert.ok(codes(f, S03()).includes("not-posted"));
});

test("Codex 8, 9: the read-back compares rows saved before the crash, and the local date alone", () => {
  const { f } = crashedIn(TZ, (d) => d === "2026-11-16");
  const a = recoverIn(f, TZ);
  assert.deepEqual(a.refusals, []);
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i]));
  const record = recordWithBatch(a, f.record, "G9");
  assert.ok(commit(a, record, [...f.activities, ...rows]).ok);
  const savedEarlier = f.activities[0];
  const edited = f.activities.map((x) => (x === savedEarlier ? { ...x, amount: x.amount.add(D("1")) } : x));
  const r = commit(a, record, [...edited, ...rows]);
  assert.ok(!r.ok && r.differing.includes(savedEarlier.recordId));
  // First import: only the deposit's local date read back differently.
  const first = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  const stored = first.toSend.map((i) => storedFromPlan(first.plan[i]));
  const dep = stored.findIndex((x) => x.activityType === "DEPOSIT");
  const moved = commit(first, recordWithBatch(first, undefined, "G1"), stored.map((x, j) => (j === dep ? { ...x, localDate: "2026-11-15" } : x)));
  assert.ok(!moved.ok && moved.differing.length === 1);
});

test("Codex 10: one instant spelled two ways is a tie, in C11 and on read-back", () => {
  const f = afterS01();
  const day = f.activities.filter((x) => x.localDate === "2026-11-19");
  edit(f, (x) => x === day[0], { instant: "2026-11-19T03:30:01Z" });
  edit(f, (x) => x === day[1], { instant: "2026-11-19T09:00:01+05:30" });
  rehash(f);
  assert.equal(analyse(f, S02(), LISTINGS, TZ).analysis.overlap.differing.filter((d) => d.fields.includes("dayOrder")).length, 2);
  const first = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  const stored = first.toSend.map((i) => storedFromPlan(first.plan[i]));
  const [x, y] = stored.filter((r) => r.localDate === "2026-11-16");
  const tied = stored.map((r) => (r === x ? { ...r, instant: "2026-11-16T03:30:01Z" } : r === y ? { ...r, instant: "2026-11-16T09:00:01+05:30" } : r));
  const c = commit(first, recordWithBatch(first, undefined, "G1"), tied);
  assert.ok(!c.ok && c.differing.length === 2);
});

test("Codex 11: a review flag on a DEPOSIT, or on a rounding CREDIT, blocks the overlap and the read-back", () => {
  for (const type of ["DEPOSIT", "CREDIT"]) {
    const f = afterS01();
    edit(f, (x) => x.activityType === type, { needsReview: true });
    assert.ok(codes(f, S01()).includes("overlap"), type);
    const first = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
    const stored = first.toSend.map((i) => storedFromPlan(first.plan[i]));
    const i = stored.findIndex((x) => x.activityType === type);
    const r = commit(first, recordWithBatch(first, undefined, "G1"), stored.map((x, j) => (j === i ? { ...x, needsReview: true } : x)));
    assert.ok(!r.ok && r.differing.length === 1, type);
  }
});

test("Codex 12: an offset with 90 minutes doesn't parse; a one-nanosecond edit changes the digest", () => {
  assert.equal(instantSeconds("2026-11-16T09:00:01+04:90"), undefined);
  assert.equal(instantSeconds("2026-11-16T09:00:01+24:00"), undefined);
  assert.equal(instantSeconds("2026-11-31T09:00:01Z"), undefined);
  const f = afterS01();
  const ns = cloneFake(f);
  edit(ns, (x) => x.activityType === "DEPOSIT", { instant: f.activities.find((x) => x.activityType === "DEPOSIT")!.instant.replace("+00:00", ".000000001+00:00") });
  assert.notEqual(digestOf(ns.activities, "2026-11-19"), digestOf(f.activities, "2026-11-19"));
  assert.ok(codes(ns, S03()).includes("digest"));
});

test("Codex 13: historical replay ranks come from exact instants a nanosecond apart", () => {
  const s09 = files("s09-same-day-lots", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "capital-register"]);
  const f = afterDrops(s09);
  const day = f.activities.filter((x) => x.localDate === "2026-11-16").sort((x, y) => Date.parse(x.instant) - Date.parse(y.instant));
  // Same order, all within one millisecond: 03:30:00Z, then +1 ns, +2 ns, …
  const order = day.map((x) => x.recordId);
  f.activities = f.activities.map((x) => {
    const k = order.indexOf(x.recordId);
    return k < 0 ? x : { ...x, instant: k === 0 ? "2026-11-16T03:30:00Z" : `2026-11-16T03:30:00.00000000${k}+00:00` };
  });
  const r = replaySet([], build(s09, LISTINGS, TZ), [...f.activities].reverse(), "2026-11-17", "2026-11-19", LISTINGS);
  assert.deepEqual(r.filter((x) => x.localDate === "2026-11-16").map((x) => x.recordId), order);
  const buys = r.filter((x) => x.type === "BUY" && x.localDate === "2026-11-16").map((x) => x.amount.toString());
  assert.deepEqual(buys, ["1000.6", "1020.612"]);
});

test("Codex 17: each rounding day reports the printed balance it snaps to", () => {
  const a = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  assert.ok(a.rounding.computed);
  assert.deepEqual(a.rounding.days.map((d) => d.balance.toString()), ["8331.88", "4873.09", "6763.5", "6012.9"]);
});
