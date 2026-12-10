// Tests for the first local review of step 5 (PR #6): recovery times across a tz rules change (B1),
// the Opening Balance after a committed date (B2), commit's read-back (B3, S2, S3), the pairing
// search's work and budget (B4), tied instants (S1), committed interval keys (S4), footers in
// eligibility (S5), the digest and plan hash vectors (S6), periods out of range (S7), Forget (S8), and
// the test gaps its mutation probes found. Fixture data only; every number is made up.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  type AccountRecord, type BuildResult, type DropInput, type Interval, type Listings, type StoredActivity, type StoredState, MAX_OFFSET, PAIRING_BUDGET, accountKey, analyseDrop as analyseDropRaw, build,
  canonicalInstant, canonicalSeconds, checkDrop, commit, footerMismatches, digestOf, fingerprintOf, instantSeconds, intervalKey, localDateOf, offsetText, pairSettlements, planHash,
  intervalStart, recordWithBatch, recoveryTimes, replaySet, timeOf, timezoneMatches, tradeMetadata, walkChecker, walkInterval, walkPasses,
  type DueTrade, type Pair, type Pairing, addDays, batchStatus, byInstant, carryIns, compareInstants, compareOverlap, compareRows, dayRanks, duplicateIds, historyOrder, historyOrderViolations, parseRecord,
  MAX_GENERATION_LENGTH, MAX_ORDER, MAX_STORAGE_KEY_LENGTH, RETIMED_WINDOW, floorMs, inMargin, localSecondsOf, RANGE_DAYS, isValidGeneration, rowClassKey, STORAGE_PAYLOAD_LIMIT, decodeDays, encodeDays, recordPayloadBytes, serializeRecord, storagePayloadBytes,
} from "../src/core/index.ts";

/**
 * `commit` with Wealthfolio's timezone unchanged since the drop was pinned (the record's own zone):
 * the case nearly every read-back test means. The timezone check itself is tested on `commit`.
 */
const commitPinned = (a: Parameters<typeof commit>[0], record: AccountRecord, rows: readonly StoredActivity[], resolved?: Listings) =>
  commit(a, record, rows, { timezoneNow: record.timezone, ...(resolved ? { resolved } : {}) });

import { Decimal, type LedgerRow, type Statement, type Trade, readDrop } from "../src/wealthspectrum/index.ts";
import {
  type Fake, SALT, analyse as analyseFake, cloneFake, currentKeys, reloadFake, deleteKey, emptyFake, getKey, importInto, keysOf, reads, setKey, storedFromPlan, view,
} from "./support/stored-fake.ts";
import { type CsvRow, type CsvTrade, csvDrop } from "./support/csv-drop.ts";
import { refoot } from "./support/refoot.ts";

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
/**
 * The statements here are often built or changed by hand, Bank Book rows included. Their footers
 * are rebuilt from the rows (refoot), so C5's footers, which analyseDrop reads since step 6, pass
 * and each test probes what it means to. Tests of the footers themselves corrupt the footer cells
 * (badBankTotal) and call analyseDropRaw, which reads them from the statement.
 */
const analyse = (f: Fake, st: Statement, l: Listings, tz: string | undefined) => analyseFake(f, refoot(st), l, tz);
const analyseDrop = (input: DropInput) => analyseDropRaw({ ...input, statement: refoot(input.statement) });
/**
 * The search with C5's exact walk alone (spec §3.6): what analyseDrop runs when the printed walk
 * empties. Many cases here were built so that only some matchings' exact walks pass; their Balances
 * also follow the printed path, so analyseDrop's printed walk passes them with the first matching
 * (§3.4), and their search is checked here instead.
 */
const exactSearch = (st: Statement, stored: StoredState = { activities: [], intervals: {} }) => {
  const s = refoot(st);
  return pairSettlements(s, build(s, LISTINGS, TZ), stored, walkChecker(s, stored, true));
};
/** The statement with its rows' footers, then ₹1 more Income in the Bank Total only: C5's footers fail. */
const badBankTotal = (st: Statement): Statement => {
  const r = refoot(st);
  return { ...r, footers: { ...r.footers, bankTotal: { ...r.footers.bankTotal, income: r.footers.bankTotal.income.add(Decimal.parse("1")) } } };
};
/** A refusal list without recovery-times' plan rows (asserted where they're the point). */
const noRows = <T extends object>(xs: readonly T[]) => xs.map((x) => (("rows" in x) ? (({ rows: _, ...rest }) => rest)(x as T & { rows: unknown }) : x));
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
  assert.equal(a.pairing.eligible, false);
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
  // The exact walk is a per-row trace: it never compares its closes with stored keys (step 6).
  assert.deepEqual(walkInterval(S01(), a.pairing.due, a.pairing.pairs, view(f)).storedDiffers, []);
  assert.deepEqual(a.relaxed!.storedDiffers.map((x) => x.date), ["2026-11-19"]);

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
  assert.deepEqual(iv(getKey(h, h.record!.generation, "2026-11-20")), ["8000.105", "8000.115"]);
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
  // An early refusal imports nothing: no holdings check (round 21).
  assert.equal(a.holdingsCheck, false);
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
  assert.deepEqual(parseRecord(f.storage["account:acct-1"] as string), f.record);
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
  assert.ok(commitPinned(a, record, after).ok);
  const dep = after.findIndex((x) => x.activityType === "DEPOSIT");
  const deleted = commitPinned(a, record, after.filter((_, j) => j !== dep));
  assert.ok(!deleted.ok && deleted.digestChanged);
  const changed = commitPinned(a, record, after.map((x, j) => (j === dep ? { ...x, amount: x.amount.add(D("1")) } : x)));
  assert.ok(!changed.ok && changed.digestChanged);
  const unposted = commitPinned(a, record, after.map((x, j) => (j === dep ? { ...x, status: "DRAFT" } : x)));
  assert.ok(!unposted.ok && unposted.notPosted.length === 1);
});

test("read-back: review flags, duplicates, a non-POSTED planned row and an extra row beyond the new `to` stop the checkpoint", () => {
  const { a, record, after } = s03Commit();
  const planned = after.length - 1; // a row this drop stored
  const flagged = commitPinned(a, record, after.map((x, j) => (j === planned ? { ...x, needsReview: true } : x)));
  assert.ok(!flagged.ok && flagged.differing.length === 1);
  const twice = commitPinned(a, record, [...after, after[planned]]);
  assert.ok(!twice.ok && twice.duplicates.length === 1);
  const draft = commitPinned(a, record, after.map((x, j) => (j === planned ? { ...x, status: "DRAFT" } : x)));
  assert.ok(!draft.ok && draft.differing.length === 1 && draft.notPosted.length === 1);
  const extra = commitPinned(a, record, [...after, { ...after[planned], recordId: "ws1:later", localDate: "2026-11-27", instant: "2026-11-27T03:30:01+00:00" }]);
  assert.ok(!extra.ok && extra.extras.length === 1);
  // Shuffled read-back order changes nothing.
  assert.ok(commitPinned(a, record, [...after].reverse()).ok);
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
  assert.ok(commitPinned(first, record, stored, resolved).ok);
  const none = commitPinned(first, record, stored);
  assert.ok(!none.ok && none.unresolvedAssets.length === 8);
  const wrong = commitPinned(first, record, stored.map((x, j) => (j === 1 ? { ...x, assetId: "host-other" } : x)), resolved);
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
  const tied = commitPinned(c, record, after.map((x) => (x === mine[1] ? { ...x, instant: mine[0].instant } : x)));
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
  rehash(g);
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
const rowOfAmount = (a: { pairing: Pairing }, st: Statement, amount: string) => {
  const p = a.pairing.pairs.find((x) => x.kind === "trade" && a.pairing.due[x.due].amount.eq(D(amount)))!;
  return st.ledger[p.row].source.record;
};

test("agy 6, S5: legs with the same candidates but different cash are both tried; failing footers make none eligible", () => {
  const st = ambiguous("tight");
  // The exact walks: only A (100.005) on the first row passes, so the search tries both legs there.
  const x = exactSearch(st);
  assert.ok(x.complete && x.eligible);
  assert.equal(rowOfAmount({ pairing: x }, st, "100.005"), 600);
  // The Balances also follow the printed path (6012.895 − 100 − 100 = 5812.895, on both bands' edge),
  // so the printed walk passes and the drop takes the first complete matching (B first).
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.ok(a.pairing.complete && a.pairing.eligible);
  assert.deepEqual([rowOfAmount(a, st, "99.995"), a.pairing.matchingsChecked], [600, 1]);
  assert.deepEqual(a.refusals, []);
  // With C5's footers failing, the first complete matching (B on the first row) is kept and walked.
  const built = build(st, LISTINGS, TZ);
  const f = analyseDropRaw({ statement: badBankTotal(st), built, stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.ok(f.pairing.complete && !f.pairing.eligible);
  assert.equal(rowOfAmount(f, st, "99.995"), 600);
  // Its exact walk empties, but the search stopped early on the footers, so the emptiness proves
  // nothing about the matching that passes (step 6, round 21): C5 reports the footers alone.
  assert.ok(walkInterval(badBankTotal(st), f.pairing.due, f.pairing.pairs, { activities: [], intervals: {} }).empty);
  assert.deepEqual([f.refusals.map((r) => r.code), f.pairing.matchingsChecked, f.pairing.searchExhausted], [["footers"], 1, false]);
  // Codex's (round 21): only the Grand Total's Income changed: the same. The footers rebuilt from the
  // rows first (ambiguous() keeps S01's printed ones), so the Grand Total's Income is the one mismatch
  // (CodeRabbit, PR #7).
  const base = refoot(st);
  const gt = { ...base, footers: { ...base.footers, grandTotal: { ...base.footers.grandTotal, income: base.footers.grandTotal.income.add(D("1")) } } };
  assert.deepEqual(footerMismatches(gt), [{ footer: "grandTotal", column: "income" }]);
  const g = analyseDropRaw({ statement: gt, built, stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.deepEqual([g.refusals.map((r) => r.code), g.pairing.matchingsChecked], [["footers"], 1]);
});

test("item 16, K1: committed keys hold the relaxed interval, the same whichever matching is chosen; both bounds compared", () => {
  const st = ambiguous("loose");
  const first = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  // In file order B takes the first row; its exact walk closes 19/11 at [5812.895, 5812.9]. The
  // other matching closes at [5812.9, 5812.905]. Stored: the relaxed walk's, which holds both.
  assert.equal(rowOfAmount(first, st, "99.995"), 600);
  assert.deepEqual(iv(first.interval!.byDate["2026-11-19"]), ["5812.895", "5812.9"]);
  assert.deepEqual(iv(first.intervals["2026-11-19"]), ["5812.895", "5812.905"]);
  const keys: Record<string, Interval> = { ...first.intervals };
  const record: AccountRecord = { fingerprint: first.fingerprint, timezone: TZ, generation: "G1", to: "2026-11-19", digest: digestOf([], "2026-11-19"), intervalDates: Object.keys(keys).sort() };
  const built = build(st, LISTINGS, TZ);
  const redrop = (intervals: Record<string, Interval>) =>
    analyseDrop({ statement: st, built, stored: { activities: [], record, intervals }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  const a = redrop(keys);
  assert.ok(a.pairing.eligible);
  assert.deepEqual(a.interval!.storedDiffers, []);
  assert.equal(rowOfAmount(a, st, "99.995"), 600);
  // Only the upper bound, or only the lower, differing is still a difference, and no matching is eligible.
  for (const k of [{ lo: D("5812.895"), hi: D("5812.904") }, { lo: D("5812.8951"), hi: D("5812.905") }]) {
    const b = redrop({ ...keys, "2026-11-19": k });
    assert.ok(b.refusals.some((r) => r.code === "interval-differs"));
    assert.equal(b.pairing.eligible, false);
  }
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
    const r = commitPinned(c, record, after.map((x, j) => (j === i ? { ...x, ...change } : x)));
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
    rehash(f);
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
  // The retry starts from what reached storage: the record re-read from its serialized write.
  return { f: reloadFake(f), first };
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
    rehash(f);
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
  assert.equal(a.pairing.eligible, false);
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
      const r = commitPinned(c, record, after.map((x, j) => (j === i ? { ...x, ...change } : x)));
      assert.ok(!r.ok && r.differing.length === 1, `read-back ${what}`);
    }
  }
  const bare: Listings = Object.fromEntries(Object.entries(LISTINGS).map(([k, { assetId: _, ...l }]) => [k, l]));
  const first = analyse(emptyFake(), S01(), bare, TZ).analysis;
  const stored = first.toSend.map((i) => storedFromPlan(first.plan[i]));
  assert.ok(stored.every((x) => x.assetId === undefined));
  const r = commitPinned(first, recordWithBatch(first, undefined, "G1"), stored, bare);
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
  const a = analyseDropRaw({ statement: badBankTotal(st), built, stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.ok(a.pairing.complete && !a.pairing.eligible);
  assert.equal(a.interval!.empty, undefined);
  assert.deepEqual(a.refusals, [{ code: "footers", check: "C5" }]);
  assert.deepEqual(a.footers, [{ footer: "bankTotal", column: "income" }]);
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
function bigAmbiguous(wrongFinal: boolean, ambiguousFirst = false): Statement {
  const st = S01();
  let exact = D("6012.898775"); // the exact balance after s01's last row (s01 NOTES.md)
  const rows: Partial<LedgerRow>[] = [];
  const trades: Partial<Trade>[] = [];
  const unique = () => {
    for (let i = 0; i < 6000; i++) {
      const p = (100 + i / 100).toFixed(2);
      trades.push(buy(ETF, "2026-11-19", p));
      exact = exact.sub(D(p));
      rows.push(buyRow(ETF, "2026-11-19", "-" + p, exact.round(2).toString()));
    }
  };
  const ambiguousRows = () => {
    for (const p of ["499.996", "499.997", "499.998", "499.999", "500", "500.001", "500.002", "500.003"]) {
      trades.push(buy(ETF, "2026-11-19", p));
      exact = exact.sub(D(p));
      rows.push(buyRow(ETF, "2026-11-19", "-500", exact.round(2).toString()));
    }
  };
  if (ambiguousFirst) {
    ambiguousRows();
    unique();
  } else {
    unique();
    ambiguousRows();
  }
  if (wrongFinal) {
    const last = rows[rows.length - 1];
    last.balance = last.balance!.add(D("1"));
  }
  return withTrades(st, trades, rows);
}

for (const ambiguousFirst of [false, true]) {
  test(`F3, K4, G3: the incremental check over 20,000 matchings, and the drop stopping at the first (ambiguous rows ${ambiguousFirst ? "first" : "last"})`, () => {
    const st = bigAmbiguous(true, ambiguousFirst);
    const built = build(st, LISTINGS, TZ);
    assert.deepEqual(built.problems, []);
    const stored: StoredState = { activities: [], intervals: {} };
    // The incremental check itself, as the search's eligibility, over every matching the budget allows.
    const t0 = performance.now();
    const p = pairSettlements(st, built, stored, walkChecker(st, stored, true));
    const ms = performance.now() - t0;
    console.log(`F3 6,000 + 8 ambiguous (${ambiguousFirst ? "first" : "last"}), wrong final balance: ${ms.toFixed(0)} ms, ${p.matchingsChecked} matchings`);
    assert.equal(p.matchingsChecked, 20_000);
    assert.ok(p.complete && !p.eligible);
    // Legs with one candidate are fixed once, not re-fixed after every change to an earlier leg.
    assert.ok(p.searchSteps < 20 * 20_000, `${p.searchSteps} steps`);
    assert.ok(ms < 30_000, `${ms} ms`);
    // G3: the drop's relaxed walk already empties at the wrong balance, so no matching can be
    // eligible and the search stops at the first.
    const a = analyseDrop({ statement: st, built, stored, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
    assert.equal(a.pairing.matchingsChecked, 1);
    assert.ok(a.refusals.some((r) => r.code === "interval-empty"));
  });
}

test("F3, agy 1, agy 3: the incremental check agrees with a fresh exact walk on every matching the search visits", () => {
  const cases: [string, Statement, StoredState][] = [
    ["s01", S01(), { activities: [], intervals: {} }],
    ["tight", ambiguous("tight"), { activities: [], intervals: {} }],
    ["loose", ambiguous("loose"), { activities: [], intervals: {} }],
    ["eight-way", eightWay().st, { activities: [], intervals: {} }],
    ["four legs", fourLegs(), { activities: [], intervals: {} }],
  ];
  const f = afterS01();
  cases.push(["s02 after s01", S02(), view(f)]);
  cases.push(["s03 after s01, opening out of band", { ...S03(), openingBalance: D("6012.92") }, view(afterS01())]);
  for (const [name, st, stored] of cases) {
    const check = walkChecker(st, stored, true);
    let n = 0;
    const p = pairSettlements(st, build(st, LISTINGS, TZ), stored, (due, pairs, changed) => {
      n++;
      const full = !walkInterval(st, due, pairs, stored).empty;
      assert.equal(check(due, pairs, changed), full, `${name} matching ${n}`);
      return n >= 300;
    });
    assert.ok(p.complete && n >= 1, name);
  }
  // The fixed parts decide alone when they fail.
  assert.equal(walkChecker(S01(), { activities: [], intervals: {} }, false)([], [], []), false);
});

/**
 * agy 1: four ETF buys whose candidate rows overlap (₹1, ₹1.005, ₹1.01, ₹1 against −1.01, −1, −1,
 * −1), so successive matchings change rows in no particular order. Codex 5's balances: after a ₹10
 * deposit, 8.99, 7.98, 6.98, 5.98. Only one assignment passes.
 */
function fourLegs(): Statement {
  const st = S01();
  const dep = st.ledger.find((r) => r.kind === "Cash Deposits")!;
  const date = "2026-11-16";
  const trades = ["1", "1.005", "1.01", "1"].map((p, k) => ({ ...st.trades[0], ...buy(ETF, date, p), stt: D("0"), brkg: D("0"), settled: true, position: k, source: { ...st.trades[0].source, record: 900 + k } }) as Trade);
  const rows: LedgerRow[] = [
    { ...dep, setDate: date, tranDate: date, depWith: D("10"), balance: D("10") },
    ...[["-1.01", "8.99"], ["-1", "7.98"], ["-1", "6.98"], ["-1", "5.98"]].map(([a, b], k) => ({ ...st.ledger.find((r) => r.kind === "Buy")!, ...buyRow(ETF, date, a, b), source: { ...dep.source, record: 950 + k } }) as LedgerRow),
  ];
  return { ...st, period: { from: date, to: date }, trades, ledger: rows, capitalFlows: [] };
}

test("Codex 5: the four-buy ₹10 case pairs to the one assignment that passes and closes at [5.985, 5.985]", () => {
  const st = fourLegs();
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.ok(a.pairing.eligible);
  assert.deepEqual(iv(a.interval!.byDate["2026-11-16"]), ["5.985", "5.985"]);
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
  assert.ok(commitPinned(a, record, [...f.activities, ...rows]).ok);
  const savedEarlier = f.activities[0];
  const edited = f.activities.map((x) => (x === savedEarlier ? { ...x, amount: x.amount.add(D("1")) } : x));
  const r = commitPinned(a, record, [...edited, ...rows]);
  assert.ok(!r.ok && r.differing.includes(savedEarlier.recordId));
  // First import: only the deposit's local date read back differently.
  const first = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  const stored = first.toSend.map((i) => storedFromPlan(first.plan[i]));
  const dep = stored.findIndex((x) => x.activityType === "DEPOSIT");
  const moved = commitPinned(first, recordWithBatch(first, undefined, "G1"), stored.map((x, j) => (j === dep ? { ...x, localDate: "2026-11-15" } : x)));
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
  const c = commitPinned(first, recordWithBatch(first, undefined, "G1"), tied);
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
    const r = commitPinned(first, recordWithBatch(first, undefined, "G1"), stored.map((x, j) => (j === i ? { ...x, needsReview: true } : x)));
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

// ---------------------------------------------------------------------------------------------------
// Round 4: K1, K3 and Codex 4–17, 21

/** A one-day statement on `date` from s01's shape: trades and rows as given, an Opening Balance if any. */
function oneDay(date: string, trades: Partial<Trade>[], rows: Partial<LedgerRow>[], openingBalance?: Decimal): Statement {
  const st = S01();
  const t = trades.map((x, k) => ({ ...st.trades[0], stt: D("0"), brkg: D("0"), settled: true, position: k, source: { ...st.trades[0].source, record: 500 + k }, ...x }) as Trade);
  const r = rows.map((x, k) => ({ ...st.ledger.find((y) => y.kind === "Buy")!, buySell: D("0"), expenses: D("0"), depWith: D("0"), source: { ...st.ledger[0].source, record: 600 + k }, ...x }) as LedgerRow);
  const out: Statement = { ...st, period: { from: date, to: date }, trades: t, ledger: r, capitalFlows: [] };
  if (openingBalance === undefined) delete out.openingBalance;
  else out.openingBalance = openingBalance;
  return out;
}
const deposit = (date: string, amount: string, balance: string): Partial<LedgerRow> => ({ kind: "Cash Deposits", name: undefined, tranDate: date, setDate: date, depWith: D(amount), balance: D(balance) });
const stt = (name: string, date: string, amount: string, balance: string): Partial<LedgerRow> => ({ kind: "Sec. Tran. Tax", name, tranDate: date, setDate: date, expenses: D(amount), balance: D(balance) });

test("K1: the stored interval keeps the PMS's balance whichever matching was canonical: three drops", () => {
  // 16/11: deposit 1,000, a ₹100 buy with ₹0.10 STT (the PMS's exact STT 0.0955): exact 899.9045.
  const d1 = oneDay("2026-11-16", [buy(IND, "2026-11-16", "100", { stt: D("0.1"), settlementAmount: D("100.1") })], [
    deposit("2026-11-16", "1000", "1000"), buyRow(IND, "2026-11-16", "-100", "900"), stt(IND, "2026-11-16", "0.1", "899.9"),
  ]);
  // 17/11: buys of 149.999 (first in file order) and 150.004 on two −150.00 rows. The PMS took
  // 150.004 first: 749.9005 → 749.90, then 599.9015 → 599.90.
  const d2 = oneDay("2026-11-17", [buy(ETF, "2026-11-17", "149.999"), buy(ETF, "2026-11-17", "150.004")], [
    buyRow(ETF, "2026-11-17", "-150", "749.9"), buyRow(ETF, "2026-11-17", "-150", "599.9"),
  ], D("899.9"));
  // 18/11: a 1.0063 buy, printed −1.01: 599.9015 − 1.0063 = 598.8952 → 598.90.
  const d3 = oneDay("2026-11-18", [buy(ETF, "2026-11-18", "1.0063")], [buyRow(ETF, "2026-11-18", "-1.01", "598.9")], D("599.9"));
  const f = emptyFake();
  for (const [st, check] of [[d1, () => {}], [d2, (a: ReturnType<typeof analyse>["analysis"]) => {
    // The canonical matching (149.999 first) closes at [599.895, 599.901], without 599.9015; the
    // relaxed walk keeps it: 16/11's close [899.895, 899.905] moved by the day's legs, from their
    // exact total −300.003 to their printed −300.00, is [599.892, 599.905], cut to [599.895, 599.905].
    assert.deepEqual(iv(a.interval!.byDate["2026-11-17"]), ["599.895", "599.901"]);
    assert.deepEqual(iv(a.intervals["2026-11-17"]), ["599.895", "599.905"]);
  }], [d3, () => {}]] as const) {
    const a = analyse(f, st, LISTINGS, TZ).analysis;
    assert.deepEqual(a.refusals, [], st.period.from);
    (check as (x: typeof a) => void)(a);
    importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
  }
  assert.equal(f.record!.to, "2026-11-18");
  // Had the canonical interval been stored, 18/11 would have emptied: [598.8887, 598.8947] (exact) and
  // [598.885, 598.891] (printed) both miss [598.895, 598.905].
});

test("K3: on a day with two offsets, recovery keeps rebuilt times when the saved instants match them (Africa/Juba)", () => {
  // Juba moved from +02:00 to +03:00 at 12:00 on 15 January 2000, so one day has both offsets
  // inside the window. 12:00–12:59 doesn't exist that day, so a real build couldn't give orders
  // 10,800–14,399, and this plan is made directly from orders 1, 2 and 18,000 for recoveryTimes
  // alone. (Not the only such change: Antarctica/Vostok's 1994 rollback is another.)
  const tz = "Africa/Juba";
  const date = "2000-01-15";
  const act = (order: number) => {
    const t = timeOf(date, order, tz)!;
    return { role: "deposit", localDate: date, order, instant: t.instant, row: { sourceRecordId: `ws1:${order}`, date: t.date } } as unknown as Parameters<typeof recoveryTimes>[0][number];
  };
  const plan = [act(1), act(2), act(18_000)];
  assert.deepEqual([plan[0].row.date, plan[2].row.date], ["2000-01-15T09:00:01+02:00", "2000-01-15T14:00:00+03:00"]);
  assert.notEqual(plan[0].row.date.slice(-6), plan[2].row.date.slice(-6), "two offsets on the day");
  const saved = (p: (typeof plan)[number]): StoredActivity => ({
    // The host may spell UTC with "Z" (Codex 9): compared as instants, not text.
    recordId: p.row.sourceRecordId, activityType: "DEPOSIT", instant: p.instant.replace("+00:00", "Z"), localDate: date, amount: D("1"), fee: D("0"), tax: D("0"), currency: "INR", status: "POSTED",
  });
  // Orders 1 and 18,000 saved, 2 missing.
  const both = recoveryTimes(plan, [saved(plan[0]), saved(plan[2])], tz);
  assert.ok(both.ok);
  assert.equal(both.plan[1].row.date, plan[1].row.date);
  // Only order 1 saved: 18,000 keeps its +03:00 time, not order 1's +02:00.
  const one = recoveryTimes(plan, [saved(plan[0])], tz);
  assert.ok(one.ok);
  assert.equal(one.plan[2].row.date, plan[2].row.date);
  assert.equal(one.plan[2].instant, plan[2].instant);
});

test("Codex 9: recovery offsets in Kiritimati (+13:00 saved under +14:00 rules), a zero offset, and order 61 at 09:01:01", () => {
  const mk = (tz: string, date: string, orders: number[]) => orders.map((order) => {
    const t = timeOf(date, order, tz)!;
    return { role: "deposit", localDate: date, order, instant: t.instant, row: { sourceRecordId: `ws1:${order}`, date: t.date } } as unknown as Parameters<typeof recoveryTimes>[0][number];
  });
  const savedAt = (p: Parameters<typeof recoveryTimes>[0][number], instant: string): StoredActivity => ({
    recordId: p.row.sourceRecordId, activityType: "DEPOSIT", instant, localDate: p.localDate, amount: D("1"), fee: D("0"), tax: D("0"), currency: "INR", status: "POSTED",
  });
  const kiri = mk("Pacific/Kiritimati", "2026-11-16", [1, 2]);
  assert.equal(kiri[0].row.date, "2026-11-16T09:00:01+14:00");
  const k = recoveryTimes(kiri, [savedAt(kiri[0], "2026-11-15T20:00:01Z")], "Pacific/Kiritimati");
  assert.ok(k.ok);
  assert.equal(k.plan[1].row.date, "2026-11-16T09:00:02+13:00");
  assert.equal(k.plan[1].instant, "2026-11-15T20:00:02+00:00");
  // Paris is +01:00 in November; rows saved at +00:00 imply a zero offset.
  const paris = mk("Europe/Paris", "2026-11-16", [1, 2]);
  const z = recoveryTimes(paris, [savedAt(paris[0], "2026-11-16T09:00:01Z")], "Europe/Paris");
  assert.ok(z.ok);
  assert.equal(z.plan[1].row.date, "2026-11-16T09:00:02+00:00");
  // Order 60 saved an hour late in Kolkata: order 61 goes at 09:01:01+04:30.
  const kol = mk(TZ, "2026-11-16", [60, 61]);
  const o = recoveryTimes(kol, [savedAt(kol[0], shiftInstant(kol[0].instant, 3_600_000))], TZ);
  assert.ok(o.ok);
  assert.equal(o.plan[1].row.date, "2026-11-16T09:01:01+04:30");
});

test("Codex 4: carry-ins come before new legs in leg order, and carry-ins go by global instant", () => {
  // Two stored ETF SELLs of 19/11 settling 20/11 (100.004 and 99.996), two new ETF BUYs on 20/11
  // (the same amounts), rows +100 ×2 and −100 ×2: each group can pair either way round.
  const f = afterS01();
  const tpl = f.activities.find((x) => x.activityType === "SELL")!;
  const sell = (id: string, amount: string, instant: string): StoredActivity => ({
    ...tpl, recordId: id, amount: D(amount), unitPrice: D(amount), quantity: D("1"), instant, localDate: "2026-11-19",
    metadata: { settlementDate: "2026-11-20", stt: "0", settlementAmount: amount, nameHash: sha(ETF) },
  });
  const stored: StoredState = { activities: [sell("ws1:c1", "100.004", "2026-11-19T03:40:01+00:00"), sell("ws1:c2", "99.996", "2026-11-19T03:40:02+00:00")], intervals: {} };
  const st = oneDay("2026-11-20", [buy(ETF, "2026-11-20", "100.004"), buy(ETF, "2026-11-20", "99.996")], [
    { kind: "Sell", name: ETF, tranDate: "2026-11-19", setDate: "2026-11-20", buySell: D("100"), balance: D("1") },
    { kind: "Sell", name: ETF, tranDate: "2026-11-19", setDate: "2026-11-20", buySell: D("100"), balance: D("1") },
    buyRow(ETF, "2026-11-20", "-100", "1"), buyRow(ETF, "2026-11-20", "-100", "1"),
  ]);
  const built = build(st, LISTINGS, TZ);
  // Eligible unless both groups take their first choice: carry-ins first in leg order means the
  // second matching keeps the carry-ins' first choice and flips the new legs.
  const firstChoice = (due: DueTrade[], pairs: Pair[], origin: string) =>
    pairs.filter((x) => due[x.due].origin === origin).every((x) => (st.ledger[x.row].source.record - 600) % 2 === (due[x.due].amount.eq(D("100.004")) ? 0 : 1));
  const p = pairSettlements(st, built, stored, (due, pairs) => !(firstChoice(due, pairs, "carry-in") && firstChoice(due, pairs, "drop")));
  assert.ok(p.eligible);
  const rowOf = (origin: string, amount: string) => st.ledger[p.pairs.find((x) => p.due[x.due].origin === origin && p.due[x.due].amount.eq(D(amount)))!.row].source.record;
  assert.deepEqual([rowOf("carry-in", "100.004"), rowOf("carry-in", "99.996"), rowOf("drop", "100.004"), rowOf("drop", "99.996")], [600, 601, 603, 602]);
  // Global instant priority: a row whose local date is later can still come first by instant.
  const swapped: StoredState = { activities: [sell("ws1:c1", "100.004", "2026-11-19T03:40:09+00:00"), { ...sell("ws1:c2", "99.996", "2026-11-19T03:40:02+00:00"), localDate: "2026-11-18" }], intervals: {} };
  assert.deepEqual(carryIns(swapped, "2026-11-20", "2026-11-20").map((x) => x.recordId), ["ws1:c2", "ws1:c1"]);
  const rollback: StoredState = { activities: [{ ...sell("ws1:late-date", "1", "2026-11-01T02:40:10+00:00"), localDate: "2026-11-01" }, { ...sell("ws1:early-date", "1", "2026-11-01T02:50:00+00:00"), localDate: "2026-10-31" }], intervals: {} };
  assert.deepEqual(carryIns(rollback, "2026-11-02", "2026-11-30").map((x) => x.recordId), ["ws1:late-date", "ws1:early-date"]);
});

test("Codex 6, agy 2: a one-day committed re-drop on `from` compares both bounds of its stored key", () => {
  const f = emptyFake();
  const st = fourLegs();
  const a = analyse(f, st, LISTINGS, TZ).analysis;
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
  assert.deepEqual(analyse(f, st, LISTINGS, TZ).analysis.refusals, []);
  const k = getKey(f, f.record!.generation, "2026-11-16")!;
  for (const changed of [{ lo: k.lo.sub(D("0.0001")), hi: k.hi }, { lo: k.lo, hi: k.hi.add(D("0.0001")) }]) {
    const g = cloneFake(f);
    setKey(g, g.record!.generation, "2026-11-16", changed);
    const b = analyse(g, st, LISTINGS, TZ).analysis;
    assert.ok(b.refusals.some((r) => r.code === "interval-differs"));
    assert.equal(b.pairing.eligible, false);
  }
});

test("Codex 7: the search starts from the opening-narrowed interval", () => {
  // Stored 15/11 [999.995, 1000.005]; Opening Balance 1,000.01 narrows the start to 1000.005. Two
  // −100.00 rows printed 900.00 and 800.00: only "100.005 first" fits (99.995 first gives 900.01).
  const st = oneDay("2026-11-16", [buy(ETF, "2026-11-16", "99.995"), buy(ETF, "2026-11-16", "100.005")], [
    buyRow(ETF, "2026-11-16", "-100", "900"), buyRow(ETF, "2026-11-16", "-100", "800"),
  ], D("1000.01"));
  const record: AccountRecord = { fingerprint: fingerprintOf(SALT, "ZZ0001"), timezone: TZ, generation: "G1", to: "2026-11-15", digest: digestOf([], "2026-11-15"), intervalDates: ["2026-11-15"] };
  const stored: StoredState = { activities: [], record, intervals: { "2026-11-15": { lo: D("999.995"), hi: D("1000.005") } } };
  const a = analyseDrop({ statement: st, built: build(st, LISTINGS, TZ), stored, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(iv(a.interval!.from), ["1000.005", "1000.005"]);
  const firstRow = (p: Pairing) => p.due[p.pairs.find((x) => st.ledger[x.row].balance.eq(D("900")))!.due].amount.toString();
  // The exact search, from the same narrowed start, passes only with 100.005 first.
  assert.equal(firstRow(exactSearch(st, stored)), "100.005");
  // The printed walk from it (1000.005 − 100 − 100 = 800.005, on 800.00's band) passes too, so the drop
  // keeps the first complete matching.
  assert.deepEqual([firstRow(a.pairing), a.pairing.matchingsChecked], ["99.995", 1]);
});

test("Codex 8: a pending-only drop with an unrelated STT row fails C4", () => {
  const st = oneDay("2026-11-16", [buy(IND, "2026-11-16", "10", { side: "SELL", settlementDate: "2026-11-17", settled: false })], [
    deposit("2026-11-16", "1000", "1000"), stt(POW, "2026-11-16", "1", "999"),
  ]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.pairing.due, []);
  assert.ok(a.refusals.some((r) => r.code === "unpaired-ledger"));
});

test("Codex 10: a saved row moved off its planned date during recovery is refused before import", () => {
  const { f } = crashedIn(TZ, (d) => d === "2026-11-16");
  edit(f, (x) => x.activityType === "DEPOSIT", { localDate: "2026-11-20", instant: "2026-11-20T03:30:01+00:00" });
  const a = recoverIn(f, TZ);
  assert.ok(a.refusals.some((r) => r.code === "overlap"));
  assert.ok(a.overlap.differing.some((d) => d.fields.includes("localDate")));
});

test("Codex 11, 12: the read-back refuses a historical DRAFT, an edited row in an all-saved recovery, and an edit in a committed-only re-drop", () => {
  const { a, record, after } = s03Commit();
  const draft = commitPinned(a, record, [...after, { ...after[0], recordId: "ws1:old-draft", status: "DRAFT", localDate: "2026-11-16", instant: "2026-11-16T03:30:55+00:00" }]);
  assert.ok(!draft.ok && draft.notPosted.length === 1 && !draft.digestChanged);
  // All rows saved before the crash; one edited during the wait.
  const { f } = crashedIn(TZ, () => true);
  const rec = recoverIn(f, TZ);
  assert.deepEqual([rec.refusals, rec.toSend.length], [[], 0]);
  const recRecord = recordWithBatch(rec, f.record, "G9");
  assert.ok(commitPinned(rec, recRecord, f.activities).ok);
  const r = commitPinned(rec, recRecord, f.activities.map((x, j) => (j === 3 ? { ...x, amount: x.amount.add(D("1")) } : x)));
  assert.ok(!r.ok && r.differing.length === 1);
  // s01 re-dropped after s01 and s03: nothing to send; s03's 23/11 BUY edited during the wait.
  const g = afterDrops(S01(), S03());
  const re = analyse(g, S01(), LISTINGS, TZ).analysis;
  const reRecord = recordWithBatch(re, g.record, "G9");
  const t7 = g.activities.findIndex((x) => x.localDate === "2026-11-23" && x.activityType === "BUY");
  const c = commitPinned(re, reRecord, g.activities.map((x, j) => (j === t7 ? { ...x, amount: x.amount.add(D("1")) } : x)));
  assert.ok(!c.ok && c.digestChanged);
});

test("Codex 13: an append with an unresolved ISIN, and a read-back that swaps two known assets", () => {
  const f = afterS01();
  const bare: Listings = { ...LISTINGS, INE000Y01012: { ...LISTINGS.INE000Y01012, assetId: undefined } as unknown as Listings[string] };
  const a = analyse(f, S03(), JSON.parse(JSON.stringify(bare)), TZ).analysis;
  const record = recordWithBatch(a, f.record, "G9");
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i]));
  const r = commitPinned(a, record, [...f.activities, ...rows], JSON.parse(JSON.stringify(bare)));
  assert.ok(!r.ok && r.unresolvedAssets.length === 1);
  const ok = commitPinned(a, record, [...f.activities, ...rows.map((x) => (x.activityType === "SELL" ? { ...x, assetId: "asset-expow" } : x))], LISTINGS);
  assert.ok(ok.ok);
  // Known assets swapped on read-back: the 16/11 INDUSTRIES BUY stored under the ETF's asset.
  const first = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  const stored = first.toSend.map((i) => storedFromPlan(first.plan[i]));
  const ind = stored.findIndex((x) => x.assetId === "asset-exind");
  const s = commitPinned(first, recordWithBatch(first, undefined, "G1"), stored.map((x, j) => (j === ind ? { ...x, assetId: "asset-exetf" } : x)), LISTINGS);
  assert.ok(!s.ok && s.differing.length === 1);
});

test("Codex 14: one-field edits to metadata, FEE quantity and review flags, in overlap and read-back", () => {
  const edits: [string, (x: StoredActivity) => boolean, Partial<StoredActivity> | ((x: StoredActivity) => Partial<StoredActivity>), string][] = [
    ["BUY settlementDate", (x) => x.activityType === "BUY" && x.localDate === "2026-11-19", (x) => ({ metadata: { ...x.metadata, settlementDate: "2026-11-20" } }), "metadata"],
    ["BUY stt", (x) => x.activityType === "BUY" && x.localDate === "2026-11-19", (x) => ({ metadata: { ...x.metadata, stt: "0.76" } }), "metadata"],
    ["BUY settlementAmount", (x) => x.activityType === "BUY" && x.localDate === "2026-11-19", (x) => ({ metadata: { ...x.metadata, settlementAmount: "-750.61" } }), "metadata"],
    ["SELL metadata", (x) => x.activityType === "SELL", (x) => ({ metadata: { ...x.metadata, stt: "1.01" } }), "metadata"],
    ["DEPOSIT metadata", (x) => x.activityType === "DEPOSIT", { metadata: { note: "x" } }, "metadata"],
    ["FEE quantity", (x) => x.activityType === "FEE" && x.localDate === "2026-11-19", { quantity: D("1") }, "quantity"],
    ["SELL review", (x) => x.activityType === "SELL", { needsReview: true }, "needsReview"],
    ["STT review", (x) => x.activityType === "FEE" && x.localDate === "2026-11-19", { needsReview: true }, "needsReview"],
  ];
  for (const [what, pred, change, field] of edits) {
    const f = afterS01();
    const target = f.activities.find(pred)!;
    edit(f, (x) => x === target, typeof change === "function" ? change(target) : change);
    rehash(f);
    const a = analyse(f, S01(), LISTINGS, TZ).analysis;
    const d = a.overlap.differing.find((x) => x.recordId === target.recordId);
    assert.deepEqual(d?.fields, [field], `overlap ${what}`);
    const first = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
    const stored = first.toSend.map((i) => storedFromPlan(first.plan[i]));
    const i = stored.findIndex((x) => x.recordId === target.recordId);
    const c = commitPinned(first, recordWithBatch(first, undefined, "G1"), stored.map((x, j) => (j === i ? { ...x, ...(typeof change === "function" ? change(x) : change) } : x)));
    assert.ok(!c.ok && c.differing.includes(target.recordId), `read-back ${what}`);
  }
});

test("Codex 15: malformed instants fail a singleton day on read-back; clock fields out of range don't parse; boundaries do", () => {
  const { a, record, after } = s03Commit();
  // s03's 20/11 has one row, its rounding FEE.
  const lone = after.findIndex((x) => x.localDate === "2026-11-20");
  assert.equal(after.filter((x) => x.localDate === "2026-11-20").length, 1);
  const r = commitPinned(a, record, after.map((x, j) => (j === lone ? { ...x, instant: "2026-11-20T03:30:01" } : x)));
  assert.ok(!r.ok && r.differing.length === 1);
  const first = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  const stored = first.toSend.map((i) => storedFromPlan(first.plan[i]));
  const credit = stored.findIndex((x) => x.activityType === "CREDIT");
  const c = commitPinned(first, recordWithBatch(first, undefined, "G1"), stored.map((x, j) => (j === credit ? { ...x, instant: "2026-11-17T03:30:61Z" } : x)));
  assert.ok(!c.ok && c.differing.length === 1);
  for (const bad of ["2026-11-16T02:90:01Z", "2026-11-16T03:29:61Z", "2026-11-16T24:00:00Z", "2026-11-16T09:00:01+23:60"]) assert.equal(instantSeconds(bad), undefined, bad);
  for (const good of ["2026-11-16T23:00:00Z", "2026-11-16T09:59:59Z", "2026-11-16T09:00:01-23:59", "2026-11-16T09:00:01+23:59"]) assert.ok(instantSeconds(good), good);
});

test("Codex 16: replay for s12 b keeps the pending SELL S4 with its quantity and STT; replay cash is 8,390.8184", () => {
  const S12 = (d: string, names: string[]) => files(`s12-pending-across/${d}`, names);
  const f = afterDrops(S01(), S03(), S12("a", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal"]));
  const a = analyse(f, S12("b", ["transaction-statement", "bank-book", "open-lots", "portfolio-appraisal"]), LISTINGS, TZ).analysis;
  const s4 = a.replay.find((x) => x.type === "SELL" && x.localDate === "2026-11-26")!;
  assert.deepEqual([s4.quantity!.toString(), s4.stt!.toString(), s4.settlementDate, s4.amount.toString()], ["3", "0.34", "2026-11-30", "335.7984"]);
  // From the stored row, its settlement a receivable, not a debit (round 26, Codex 6).
  assert.deepEqual([s4.origin, s4.settlementAmount!.toString()], ["stored", "335.46"]);
  const cash = a.replay.reduce((t, x) => t.add(x.cash), D("0"));
  assert.equal(cash.toString(), "8390.8184");
});

test("Codex 17: a quiet day at the end of the period checkpoints on the period's `to`", () => {
  const f = afterS01();
  const st = { ...S03(), period: { from: "2026-11-20", to: "2026-11-26" } };
  const a = analyse(f, st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
  assert.equal(f.record!.to, "2026-11-26");
});

test("Codex 21: timezone names are compared as given; an alias of the pinned zone is a change", () => {
  assert.equal(timezoneMatches("Asia/Calcutta", "Asia/Kolkata"), false);
  const f = afterS01();
  assert.ok(analyse(f, S03(), LISTINGS, "Asia/Calcutta").analysis.refusals.some((r) => r.code === "timezone"));
});

test("k4b: the incremental check recomputes what a later row's change makes stale, in any order of matchings", () => {
  // s01 plus a loose pair (both orders feasible) then a tight pair (only its second buy first).
  const st = withTrades(S01(), [buy(ETF, "2026-11-19", "99.995"), buy(ETF, "2026-11-19", "100.005"), buy(ETF, "2026-11-19", "99.995"), buy(ETF, "2026-11-19", "100.005")], [
    buyRow(ETF, "2026-11-19", "-100", "5912.9"), buyRow(ETF, "2026-11-19", "-100", "5812.9"),
    buyRow(ETF, "2026-11-19", "-100", "5712.89"), buyRow(ETF, "2026-11-19", "-100", "5612.9"),
  ]);
  const stored: StoredState = { activities: [], intervals: {} };
  const base = pairSettlements(st, build(st, LISTINGS, TZ), stored);
  const rowOf = (record: number) => st.ledger.findIndex((r) => r.source.record === record);
  const legOf = (record: number) => base.pairs.findIndex((x) => x.row === rowOf(record));
  // Combination (early, late): 1 swaps that pair's rows.
  const combo = (early: number, late: number) => {
    const pairs = base.pairs.map((x) => ({ ...x }));
    const swap = (r1: number, r2: number) => {
      const [a, b] = [legOf(r1), legOf(r2)];
      [pairs[a].row, pairs[b].row] = [pairs[b].row, pairs[a].row];
    };
    if (early) swap(600, 601);
    if (late) swap(602, 603);
    return pairs;
  };
  const check = walkChecker(st, stored, true);
  const expect = (pairs: Pair[]) => !walkInterval(st, base.due, pairs, stored).empty;
  const verdicts: boolean[] = [];
  for (const [e, l] of [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0], [1, 1]]) {
    const pairs = combo(e, l);
    const got = check(base.due, pairs);
    assert.equal(got, expect(pairs), `combination ${e}${l}`);
    verdicts.push(got);
  }
  // The late pair decides: the two answers differ, so a stale backward set would show.
  assert.notDeepEqual(new Set(verdicts).size, 1);
});

test("G4: rounding is one chronological pass: 19,000 daily deposits and a buy", () => {
  const st0 = S01();
  const day = (k: number) => new Date(Date.UTC(1990, 0, 1) + k * 86_400_000).toISOString().slice(0, 10);
  const n = 19_000;
  const dep = st0.ledger.find((r) => r.kind === "Cash Deposits")!;
  const ledger: LedgerRow[] = Array.from({ length: n }, (_, k) => ({ ...dep, tranDate: day(k), setDate: day(k), depWith: D("1"), balance: Decimal.of(k + 1), source: { ...dep.source, record: 1000 + k } }));
  const last = day(n - 1);
  const t = st0.trades.find((x) => x.name === ETF)!;
  const trades = [{ ...t, side: "BUY" as const, tradeDate: last, settlementDate: last, settled: true, quantity: D("1"), unitPrice: D("10"), brkg: D("0"), stt: D("0"), settlementAmount: D("10"), position: 0 }];
  ledger.push({ ...st0.ledger.find((r) => r.kind === "Buy")!, name: ETF, tranDate: last, setDate: last, buySell: D("-10"), balance: Decimal.of(n - 10), source: { ...dep.source, record: 999_999 } });
  const st: Statement = { ...st0, period: { from: day(0), to: last }, trades, ledger, capitalFlows: [] };
  const built = build(st, LISTINGS, TZ);
  assert.deepEqual(built.problems, []);
  const t0 = performance.now();
  const a = analyseDrop({ statement: st, built, stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  const ms = performance.now() - t0;
  console.log(`G4 19,000 daily deposits: ${ms.toFixed(0)} ms`);
  assert.deepEqual(a.refusals, []);
  assert.ok(a.rounding.computed && a.rounding.days.length === n && a.rounding.activities.length === 0);
  assert.ok(ms < 10_000, `${ms} ms`);
});

// ---------------------------------------------------------------------------------------------------
// Round 5: G1, G2 and Codex 3–15

test("G1: rows in order on each date but inverted across dates in UTC (America/Goose_Bay, 2009-11-01) fail C11 and recovery", () => {
  const tz = "America/Goose_Bay";
  const mk = (date: string, order: number, id: string) => {
    const t = timeOf(date, order, tz)!;
    return { role: "trade", localDate: date, order, instant: t.instant, row: { sourceRecordId: id, date: t.date, activityType: "DEPOSIT", amount: "1", fee: "0", tax: "0", currency: "INR" } } as unknown as Parameters<typeof recoveryTimes>[0][number];
  };
  const plan = [mk("2009-10-31", 1, "ws1:a"), mk("2009-10-31", 2, "ws1:b"), mk("2009-11-01", 1, "ws1:c")];
  const savedAt = (p: (typeof plan)[number], instant: string): StoredActivity => ({
    recordId: p.row.sourceRecordId, activityType: "DEPOSIT", instant, localDate: p.localDate, amount: D("1"), fee: D("0"), tax: D("0"), currency: "INR", status: "POSTED",
  });
  // The clocks went back at 00:01 on 1 November: 03:20:02Z is still 31 October (23:20:02, −04:00),
  // while 03:00:01Z is already 1 November (00:00:01, −03:00).
  assert.equal(localDateOf(Date.parse("2009-11-01T03:20:02Z"), tz), "2009-10-31");
  assert.equal(localDateOf(Date.parse("2009-11-01T03:00:01Z"), tz), "2009-11-01");
  const b = savedAt(plan[1], "2009-11-01T03:20:02Z");
  const c = savedAt(plan[2], "2009-11-01T03:00:01Z");
  const record: AccountRecord = { fingerprint: "", timezone: tz, generation: "G1", to: null, digest: digestOf([], null), intervalDates: [], batch: { from: "2009-10-31", to: "2009-11-01", planHash: "" } };
  const o = compareOverlap(plan, [b, c], record, "2009-10-31", "2009-11-01", true);
  assert.deepEqual(o.differing.map((d) => [d.recordId, d.fields]).sort(), [["ws1:b", ["dayOrder"]], ["ws1:c", ["dayOrder"]]]);
  // Recovery with order 1 of 31 October still to send: refused before import.
  const r = recoveryTimes(plan, [b, c], tz);
  assert.ok(!r.ok);
  // Across dates alone (each date fully saved, the margins not checked: committed through 1 November),
  // the inversion names both rows: 31 October's and 1 November's (step 6, round 15).
  const cross = recoveryTimes([plan[1], plan[2]], [b, c], tz, "2009-11-01");
  assert.deepEqual(cross.ok ? null : [cross.dates, cross.rows], [["2009-11-01"], [0, 1]]);
  // In order across dates, the same partial batch recovers.
  const ok = recoveryTimes(plan, [savedAt(plan[1], plan[1].instant), savedAt(plan[2], plan[2].instant)], tz);
  assert.ok(ok.ok);
});

test("G2: a date's relaxed close is cut to its exact total: a fabricated close after split or combined drops is refused", () => {
  const day1 = [buy(ETF, "2026-11-16", "10.004"), buy(ETF, "2026-11-16", "9.996")];
  const rows1 = [deposit("2026-11-16", "100", "100"), buyRow(ETF, "2026-11-16", "-10", "90"), buyRow(ETF, "2026-11-16", "-10", "80")];
  const day2 = [buy(ETF, "2026-11-17", "1.006")];
  const rows2 = [buyRow(ETF, "2026-11-17", "-1.01", "79")];
  // Split: the first drop stores [80, 80] (exactly 100 − 20 under every matching), not [79.995, 80.005].
  const f = emptyFake();
  const a = analyse(f, oneDay("2026-11-16", day1, rows1), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(iv(a.intervals["2026-11-16"]), ["80", "80"]);
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
  const b = analyse(f, oneDay("2026-11-17", day2, rows2, D("80")), LISTINGS, TZ).analysis;
  assert.ok(b.refusals.some((r) => r.code === "interval-empty"));
  // Combined: the same two days in one drop.
  const both = { ...oneDay("2026-11-16", [...day1, ...day2], [...rows1, ...rows2]), period: { from: "2026-11-16", to: "2026-11-17" } };
  assert.ok(analyse(emptyFake(), both, LISTINGS, TZ).analysis.refusals.some((r) => r.code === "interval-empty"));
});

/** A ₹10 deposit on 16/11, then ETF buys against Buy rows (printed debit, balance), for the small pairing cases. */
function tenRupees(buys: string[], rows: [string, string][]) {
  return oneDay("2026-11-16", buys.map((p) => buy(ETF, "2026-11-16", p)), [
    deposit("2026-11-16", "10", "10"), ...rows.map(([a, b]) => buyRow(ETF, "2026-11-16", "-" + a, b)),
  ]);
}
/** For each leg in leg order, the 1-based position of its Buy row among the Buy rows. */
const assignment = (a: { pairing: Pairing }, st: Statement) => {
  const buyRows = st.ledger.map((r, i) => (r.kind === "Buy" ? i : -1)).filter((i) => i >= 0);
  return a.pairing.pairs.filter((x) => x.kind === "trade").map((x) => buyRows.indexOf(x.row) + 1);
};

test("Codex 3: the initial augmenting pass completes a matching greedy can't", () => {
  const st = tenRupees(["1.015", "1.005", "1.005"], [["1.01", "9"], ["1", "7.99"], ["1.02", "6.98"]]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.ok(a.pairing.complete);
  assert.deepEqual(assignment(a, st), [3, 1, 2]);
});

test("Codex 4: row classes are keyed by their lists, not how many", () => {
  const st = tenRupees(["1.005", "1", "1", "1.01"], [["1", "9"], ["1", "8"], ["1.01", "7"], ["1.01", "5.98"]]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(assignment(a, st), [3, 1, 2, 4]);
});

test("Codex 5, agy 1: a row class that failed under one choice is tried again under the next", () => {
  const st = tenRupees(["0.995", "0.995", "0.99"], [["0.99", "9.01"], ["1", "8.02"], ["0.99", "7.02"]]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(assignment(a, st), [2, 3, 1]);
});

test("Codex 6, agy 3: forward and backward sets meeting at one point pass, with changes before the end", () => {
  // Codex 5's four buys, then exact buys of 2.00 and 0.99 printed 3.98 and 3.00.
  const st = tenRupees(["1", "1.005", "1.01", "1", "2", "0.99"], [["1.01", "8.99"], ["1", "7.98"], ["1", "6.98"], ["1", "5.98"], ["2", "3.98"], ["0.99", "3"]]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.ok(a.pairing.eligible);
  assert.deepEqual(iv(a.interval!.byDate["2026-11-16"]), ["2.995", "2.995"]);
  // The incremental check agrees with a fresh walk on every matching it's asked about.
  const stored: StoredState = { activities: [], intervals: {} };
  const check = walkChecker(st, stored, true);
  pairSettlements(st, build(st, LISTINGS, TZ), stored, (due, pairs, changed) => {
    assert.equal(check(due, pairs, changed), !walkInterval(st, due, pairs, stored).empty);
    return false;
  });
});

test("Codex 7: a duplicate among the batch's saved rows is refused before import", () => {
  const { f } = crashedIn(TZ, (d) => d === "2026-11-16");
  const fee = [...f.activities].filter((x) => x.activityType === "FEE").at(-1)!;
  f.activities = [...f.activities, { ...fee, instant: shiftInstant(fee.instant, 1000) }];
  const a = recoverIn(f, TZ);
  assert.ok(a.refusals.some((r) => r.code === "overlap"));
  assert.deepEqual(a.overlap.duplicates, [fee.recordId]);
});

test("Codex 8: numeric STT, an upper-case nameHash and empty DEPOSIT metadata each block the read-back", () => {
  const first = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  const stored = first.toSend.map((i) => storedFromPlan(first.plan[i]));
  const record = recordWithBatch(first, undefined, "G1");
  const sell = stored.findIndex((x) => x.activityType === "SELL");
  const dep = stored.findIndex((x) => x.activityType === "DEPOSIT");
  for (const [what, j, change] of [
    ["numeric stt", sell, { metadata: { ...stored[sell].metadata, stt: 0.99 } }],
    ["upper-case nameHash", sell, { metadata: { ...stored[sell].metadata, nameHash: String(stored[sell].metadata!.nameHash).toUpperCase() } }],
    ["empty DEPOSIT metadata", dep, { metadata: {} }],
  ] as const) {
    const r = commitPinned(first, record, stored.map((x, k) => (k === j ? { ...x, ...change } : x)));
    assert.ok(!r.ok && r.differing.length === 1, what);
  }
});

test("Codex 9: a fully saved date needs no retiming even when its saved times moved", () => {
  const { f } = crashedIn(TZ, (d) => d === "2026-11-16");
  const fee = [...f.activities].filter((x) => x.activityType === "FEE").at(-1)!;
  edit(f, (x) => x === fee, { instant: shiftInstant(fee.instant, 3_600_000) });
  const a = recoverIn(f, TZ);
  assert.deepEqual(a.refusals, []);
});

test("Codex 10, 15: the 31st parses, second 60 doesn't (even on a singleton day), lower-case t and z do", () => {
  assert.ok(instantSeconds("2026-12-31T03:30:01Z"));
  assert.equal(instantSeconds("2026-11-20T03:29:60Z"), undefined);
  assert.equal(canonicalInstant("2026-11-16t09:00:01z"), "2026-11-16T09:00:01Z");
  const { a, record, after } = s03Commit();
  const lone = after.findIndex((x) => x.localDate === "2026-11-20");
  const r = commitPinned(a, record, after.map((x, j) => (j === lone ? { ...x, instant: "2026-11-20T03:29:60Z" } : x)));
  assert.ok(!r.ok && r.differing.length === 1);
});

test("Codex 11: the gap's next day holds on a device in America/New_York across its DST change", () => {
  const script = `import { addDays, findGap } from "./src/core/periods.ts";
const rec = { fingerprint: "", timezone: "UTC", generation: "G", to: "2026-03-08", digest: "", intervalDates: [] };
console.log(JSON.stringify([addDays("2026-03-08", 1), findGap(rec, "2026-03-09") === undefined, findGap(rec, "2026-03-10") !== undefined, addDays("2026-11-01", 1)]));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, TZ: "America/New_York" }, timeout: 30_000 });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), ["2026-03-09", true, true, "2026-11-02"]);
});

test("Codex 14: a historical DRAFT trade feeds no carry-in, pending trade, replay row or rounding", () => {
  const f = afterS01();
  const sell = f.activities.find((x) => x.activityType === "SELL")!;
  const clean = analyse(cloneFake(f), S03(), LISTINGS, TZ).analysis;
  f.activities = [...f.activities, { ...sell, recordId: "ws1:draft-sell", status: "DRAFT" }];
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.pairing.carryIns.length, clean.pairing.carryIns.length);
  assert.ok(!a.replay.some((x) => x.recordId === "ws1:draft-sell"));
  assert.ok(!a.pendingAtTo.some((x) => x.recordId === "ws1:draft-sell"));
  assert.ok(a.rounding.computed && clean.rounding.computed);
  assert.deepEqual(a.rounding.days.map((d) => d.rounding.toString()), clean.rounding.days.map((d) => d.rounding.toString()));
  assert.ok(a.refusals.some((r) => r.code === "not-posted"));
});

// ---------------------------------------------------------------------------------------------------
// Round 6: H1, H2 and Codex 4–7, 9

/** Dates in a value replaced by `map` (whole strings or prefixes), keeping Decimals and Maps. */
function redate<T>(x: T, map: Record<string, string>): T {
  const r = (v: unknown): unknown => {
    if (typeof v === "string") return v.slice(0, 10) in map ? map[v.slice(0, 10)] + v.slice(10) : v;
    if (v instanceof Decimal) return v;
    if (v instanceof Map) return new Map([...v].map(([k, w]) => [r(k), r(w)]));
    if (Array.isArray(v)) return v.map(r);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, w]) => [r(k), r(w)]));
    return v;
  };
  return r(x) as T;
}
const GOOSE = "America/Goose_Bay";
const rollback = { "2026-11-16": "2009-10-31", "2026-11-17": "2009-11-01" };
const s11c = () => redate(files("s11-ledger-precision/c-ties", ["transaction-statement", "bank-book", "open-lots", "capital-register"]), rollback);
const s11d = () => redate(files("s11-ledger-precision/d-next", ["transaction-statement", "bank-book", "open-lots"]), rollback);

test("H1: a row sent before committed history in instant order is refused, before import and on read-back (s11 c/d, America/Goose_Bay 2009)", () => {
  const f = emptyFake();
  const c = analyse(f, s11c(), LISTINGS, GOOSE).analysis;
  assert.deepEqual(c.refusals, []);
  importInto(f, c, c.toSend.map((i) => storedFromPlan(c.plan[i], GOOSE)));
  // The committed ETF buy of 31 October at 03:20:04Z: still 31 October locally (23:20:04, −04:00,
  // after the clocks went back at 00:01).
  const etf = f.activities.find((x) => x.activityType === "BUY" && x.amount.eq(D("1006.345")))!;
  assert.equal(localDateOf(Date.parse("2009-11-01T03:20:04Z"), GOOSE), "2009-10-31");
  edit(f, (x) => x === etf, { instant: "2009-11-01T03:20:04Z" });
  rehash(f);
  // 1 November's drop crashes with only its rounding saved, at 03:00:02Z (00:00:02, −03:00).
  const d = analyse(f, s11d(), LISTINGS, GOOSE).analysis;
  assert.deepEqual(d.refusals, []);
  const rounding = d.plan.find((p) => p.role === "rounding")!;
  importInto(f, d, [{ ...storedFromPlan(rounding, GOOSE), instant: "2009-11-01T03:00:02Z" }], { crash: true });
  // Recovery would send 1 November's ETF buy at 03:00:01Z (00:00:01 locally), before the committed
  // 03:20:04Z lot. Since round 11 (P2) that time is outside the retimed window, 03:00:00 … 20:59:59
  // local, so recovery refuses it and the buy keeps its rebuilt time; the saved rounding
  // (03:00:02Z) is still before history.
  const r = analyse(f, s11d(), LISTINGS, GOOSE).analysis;
  const buyRow = r.plan.find((p) => p.role === "trade")!;
  assert.deepEqual(r.refusals.map((x) => x.code), ["recovery-times", "history-order"]);
  const late = r.refusals.find((x) => x.code === "history-order");
  assert.ok(late && late.code === "history-order");
  assert.deepEqual(late.recordIds, [rounding.row.sourceRecordId]);
  // On read-back, had the buy been sent at 03:00:01Z, both. (The read-back belongs to the admitted
  // analysis whose batch the record holds, `d`: a refused one can't be committed.)
  const after = [...f.activities, { ...storedFromPlan(buyRow, GOOSE), instant: "2009-11-01T03:00:01Z" }];
  const back = commitPinned(d, f.record!, after);
  assert.ok(!back.ok);
  assert.deepEqual([...back.historyOrder].sort(), [buyRow.row.sourceRecordId, rounding.row.sourceRecordId].sort());
});

test("H2: the work budget is exact: two identical buys need ten units of search work", () => {
  const st = withTrades(S01(), [buy(ETF, "2026-11-18", "500"), buy(ETF, "2026-11-18", "500")], [buyRow(ETF, "2026-11-18", "-500", "1"), buyRow(ETF, "2026-11-18", "-500", "1")]);
  const built = build(st, LISTINGS, TZ);
  const empty: StoredState = { activities: [], intervals: {} };
  // By hand (round 14): each leg's start is a binary search over the two −500.00 rows (2 probes), its
  // row is examined (1), and fixing it searches its start again (2): 5 a leg, 10 in all. The
  // other s01 legs have one candidate each and are fixed before the search.
  const nine = pairSettlements(st, built, empty, () => true, 9);
  assert.deepEqual([nine.complete, nine.eligible, nine.workExhausted, nine.searchWork], [true, false, true, 9]);
  const ten = pairSettlements(st, built, empty, () => true, 10);
  assert.deepEqual([ten.complete, ten.eligible, ten.workExhausted, ten.searchWork, ten.searchSteps, ten.rowsExamined], [true, true, false, 10, 2, 10]);
});

test("Codex 4: a two-day import stores day one's exact close, and a day-one-only re-drop then passes", () => {
  const day1 = [buy(ETF, "2026-11-16", "10.004"), buy(ETF, "2026-11-16", "9.996")];
  const rows1 = [deposit("2026-11-16", "100", "100"), buyRow(ETF, "2026-11-16", "-10", "90"), buyRow(ETF, "2026-11-16", "-10", "80")];
  const both = { ...oneDay("2026-11-16", [...day1, buy(ETF, "2026-11-17", "1")], [...rows1, buyRow(ETF, "2026-11-17", "-1", "79")]), period: { from: "2026-11-16", to: "2026-11-17" } };
  const f = emptyFake();
  const a = analyse(f, both, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(iv(a.intervals["2026-11-16"]), ["80", "80"]);
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
  assert.deepEqual(analyse(f, oneDay("2026-11-16", day1, rows1), LISTINGS, TZ).analysis.refusals, []);
});

test("Codex 5: the backward set's upper bound subtracts the move's lower end (₹101, 49.999 and 49.995, assignment [2, 1])", () => {
  const st = oneDay("2026-11-16", [buy(ETF, "2026-11-16", "49.999", { stt: D("0.1"), settlementAmount: D("50.099") }), buy(ETF, "2026-11-16", "49.995")], [
    deposit("2026-11-16", "101", "101"), buyRow(ETF, "2026-11-16", "-50", "51.01"), buyRow(ETF, "2026-11-16", "-50", "1.01"), stt(ETF, "2026-11-16", "0.1", "0.9"),
  ]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(assignment(a, st), [2, 1]);
  const stored: StoredState = { activities: [], intervals: {} };
  const check = walkChecker(st, stored, true);
  pairSettlements(st, build(st, LISTINGS, TZ), stored, (due, pairs, changed) => {
    assert.equal(check(due, pairs, changed), !walkInterval(st, due, pairs, stored).empty);
    return false;
  });
});

test("Codex 6: the read-back checks order across dates, not per date (s11 c/d in one drop, America/Goose_Bay 2009)", () => {
  const c = s11c();
  const d = s11d();
  const both: Statement = { ...c, period: { from: "2009-10-31", to: "2009-11-01" }, trades: [...c.trades, ...d.trades.map((t) => ({ ...t, position: t.position + 100 }))], ledger: [...c.ledger, ...d.ledger], openLots: d.openLots, openLotTotals: d.openLotTotals };
  const first = analyse(emptyFake(), both, LISTINGS, GOOSE).analysis;
  assert.deepEqual(first.refusals, []);
  const stored = first.toSend.map((i) => storedFromPlan(first.plan[i], GOOSE));
  const record = recordWithBatch(first, undefined, "G1");
  assert.ok(commitPinned(first, record, stored).ok);
  // 31 October's ETF buy at 03:20:04Z, 1 November's at 03:00:01Z: each on its date, order inverted in UTC.
  const etf31 = stored.findIndex((x) => x.activityType === "BUY" && x.localDate === "2009-10-31" && x.amount.eq(D("1006.345")));
  const etf01 = stored.findIndex((x) => x.activityType === "BUY" && x.localDate === "2009-11-01");
  const r = commitPinned(first, record, stored.map((x, j) => (j === etf31 ? { ...x, instant: "2009-11-01T03:20:04Z" } : j === etf01 ? { ...x, instant: "2009-11-01T03:00:01Z" } : x)));
  assert.ok(!r.ok && r.differing.includes(stored[etf31].recordId) && r.differing.includes(stored[etf01].recordId));
});

test("Codex 7: an extra POSTED row inside the appended period is reported by ID and refused", () => {
  const { a, record, after } = s03Commit();
  const r = commitPinned(a, record, [...after, { ...after[after.length - 1], recordId: "ws1:inside", localDate: "2026-11-20", instant: "2026-11-20T03:30:30+00:00" }]);
  assert.ok(!r.ok);
  assert.deepEqual(r.extras, ["ws1:inside"]);
});

test("Codex 9: with failed footers the fallback is the canonical first matching; a missing key checks one matching", () => {
  const st = tenRupees(["1.005", "1", "1.01"], [["1", "9"], ["1", "8"], ["1.01", "6.98"]]);
  const a = analyseDropRaw({ statement: badBankTotal(st), built: build(st, LISTINGS, TZ), stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.deepEqual(assignment(a, st), [1, 2, 3]);
  assert.equal(a.pairing.matchingsChecked, 1);
  const f = afterS01();
  deleteKey(f, f.record!.generation, "2026-11-16");
  const b = analyse(f, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual([b.pairing.matchingsChecked, b.pairing.eligible], [1, false]);
});

test("H1: a fresh row at the same instant as committed history is out of order too", () => {
  const committed: StoredActivity = { recordId: "ws1:old", activityType: "DEPOSIT", instant: "2026-11-16T03:30:05Z", localDate: "2026-11-16", amount: D("1"), fee: D("0"), tax: D("0"), currency: "INR", status: "POSTED" };
  const fresh = (instant: string) => [{ recordId: "ws1:new", localDate: "2026-11-17", instant }];
  assert.deepEqual(historyOrderViolations(fresh("2026-11-16T03:30:05Z"), [committed], "2026-11-16"), ["ws1:new"]);
  assert.deepEqual(historyOrderViolations(fresh("2026-11-16T03:30:05.000001Z"), [committed], "2026-11-16"), []);
  assert.deepEqual(historyOrderViolations(fresh("2026-11-16T03:30:05Z"), [committed], null), []);
});

test("H2: the initial matching isn't charged: the search's own work is exactly enough", () => {
  // Codex 3's case: greedy leaves a leg unmatched, so the initial matching runs an augmenting path.
  const st = tenRupees(["1.015", "1.005", "1.005"], [["1.01", "9"], ["1", "7.99"], ["1.02", "6.98"]]);
  const built = build(st, LISTINGS, TZ);
  const empty: StoredState = { activities: [], intervals: {} };
  const full = pairSettlements(st, built, empty, () => true);
  // The initial matching's 8 edges aren't charged: the work is the rows examined and the 5 edges after it.
  assert.ok(full.eligible);
  assert.equal(full.searchWork, full.rowsExamined + full.edgeVisits - 8);
  const exact = pairSettlements(st, built, empty, () => true, full.searchWork);
  assert.deepEqual([exact.eligible, exact.workExhausted], [true, false]);
  const short = pairSettlements(st, built, empty, () => true, full.searchWork - 1);
  assert.deepEqual([short.eligible, short.workExhausted], [false, true]);
});

// ---------------------------------------------------------------------------------------------------
// Round 7: Codex 1–7, 9, 10; agy 2, 3

/**
 * s11 c committed in America/Goose_Bay (2009), with 31 October's ETF buy and its rounding moved to
 * 03:20:04Z and 03:20:05Z: still 31 October locally (23:20:04 and 23:20:05, −04:00, after the clocks
 * went back at 00:01 on 1 November), and still last on their date.
 */
function gooseCommitted(): Fake {
  const f = emptyFake();
  const c = analyse(f, s11c(), LISTINGS, GOOSE).analysis;
  assert.deepEqual(c.refusals, []);
  importInto(f, c, c.toSend.map((i) => storedFromPlan(c.plan[i], GOOSE)));
  const id = (role: string, order: number) => c.plan.find((p) => p.role === role && p.order === order && p.localDate === "2009-10-31")!.row.sourceRecordId;
  edit(f, (x) => x.recordId === id("trade", 4), { instant: "2009-11-01T03:20:04Z" });
  edit(f, (x) => x.recordId === id("rounding", 5), { instant: "2009-11-01T03:20:05Z" });
  for (const t of ["2009-11-01T03:20:04Z", "2009-11-01T03:20:05Z"]) assert.equal(localDateOf(Date.parse(t), GOOSE), "2009-10-31");
  rehash(f);
  return f;
}
/** A Bank Book row of `st`'s shape (made-up figures). */
const ledgerRow = (st: Statement, x: Partial<LedgerRow>): LedgerRow =>
  ({ ...st.ledger[0], buySell: D("0"), expenses: D("0"), depWith: D("0"), income: D("0"), name: undefined, source: { ...st.ledger[0].source, record: 900 }, ...x }) as LedgerRow;
/** s11 d (1 November) through 2 November, with a ₹100 deposit on 2 November. */
function s11dThrough2Nov(): Statement {
  const d = s11d();
  const last = d.ledger[d.ledger.length - 1].balance;
  return {
    ...d, period: { from: "2009-11-01", to: "2009-11-02" },
    ledger: [...d.ledger, ledgerRow(d, { kind: "Cash Deposits", tranDate: "2009-11-02", setDate: "2009-11-02", depWith: D("100"), balance: last.add(D("100")) })],
  };
}

test("Codex 1: saved rows before committed history are refused by ID, before import and on read-back (Goose_Bay, 31 Oct–2 Nov)", () => {
  const f = gooseCommitted();
  const st = s11dThrough2Nov();
  const d = analyse(f, st, LISTINGS, GOOSE).analysis;
  assert.deepEqual(d.refusals, []);
  const nov1 = d.plan.filter((p) => p.localDate === "2009-11-01");
  assert.deepEqual(nov1.map((p) => p.role), ["trade", "rounding"]);
  const ids = nov1.map((p) => p.row.sourceRecordId).sort();
  // Both 1 November rows saved at 03:00:01Z and 03:00:02Z (00:00:01 and 00:00:02, −03:00); the
  // 2 November deposit unsent.
  const g = cloneFake(f);
  importInto(g, d, nov1.map((p) => ({ ...storedFromPlan(p, GOOSE), instant: `2009-11-01T03:00:0${p.order}Z` })), { crash: true });
  const r = analyse(g, st, LISTINGS, GOOSE).analysis;
  // 1 November is fully saved, at one offset, in order; but at 00:00 local both rows are outside
  // the day's margin (round 12, Q1), and both are before history.
  assert.deepEqual(r.refusals.map((x) => x.code), ["recovery-times", "history-order"]);
  const late = r.refusals[1];
  assert.ok(late.code === "history-order");
  assert.deepEqual([...late.recordIds].sort(), ids);
  // The check report names both sides (step 6, round 15): the saved rows, by record ID, and the
  // committed row they'd come before, 31 October's rounding at 03:20:05Z, the latest committed.
  const hist = f.activities.find((x) => x.instant === "2009-11-01T03:20:05Z")!.recordId;
  assert.equal(late.committed, hist);
  const { built } = analyse(g, st, LISTINGS, GOOSE);
  const account = {
    isActive: true, isArchived: false, currency: "INR", accountType: "SECURITIES", trackingMode: "TRANSACTIONS", foreignActivities: 0,
    accounting: { costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null },
  };
  const c11 = checkDrop({ statement: st, built, analysis: r, account }).checks.find((c) => c.check === "C11")!;
  const of = (code: string) => c11.findings.find((x) => x.code === code)!;
  assert.deepEqual([of("history-order").at, [...of("history-order").recordIds].sort()], [[], [...ids, hist].sort()]);
  assert.deepEqual([of("recovery-times").at, [...of("recovery-times").recordIds].sort()], [[], ids]);
  // Analysed with the rows in order, then moved before history by the read-back: refused too.
  const record = recordWithBatch(d, f.record, "G7");
  const sent = d.toSend.map((i) => storedFromPlan(d.plan[i], GOOSE));
  assert.ok(commitPinned(d, record, [...f.activities, ...sent]).ok);
  const moved = sent.map((x) => {
    const p = nov1.find((q) => q.row.sourceRecordId === x.recordId);
    return p ? { ...x, instant: `2009-11-01T03:00:0${p.order}Z` } : x;
  });
  const back = commitPinned(d, record, [...f.activities, ...moved]);
  assert.ok(!back.ok);
  assert.deepEqual([...back.historyOrder].sort(), ids);
  assert.deepEqual([...back.outsideMargin].sort(), ids);
});

test("Codex 2: the history order covers every row, not just trades: a saved deposit before history is reported alone", () => {
  const f = gooseCommitted();
  // 1 November: a ₹100 deposit; 2 November: a ₹50 ETF buy (made-up), sent at 09:00:01 local.
  const d0 = s11d();
  const open = d0.openingBalance!;
  const st: Statement = {
    ...d0, period: { from: "2009-11-01", to: "2009-11-02" },
    trades: [{ ...d0.trades[0], side: "BUY", tradeDate: "2009-11-02", settlementDate: "2009-11-02", quantity: D("1"), unitPrice: D("50"), settlementAmount: D("50"), brkg: D("0"), stt: D("0") }],
    ledger: [
      ledgerRow(d0, { kind: "Cash Deposits", tranDate: "2009-11-01", setDate: "2009-11-01", depWith: D("100"), balance: open.add(D("100")) }),
      { ...d0.ledger.find((x) => x.kind === "Buy")!, tranDate: "2009-11-02", setDate: "2009-11-02", buySell: D("-50"), balance: open.add(D("50")) },
    ],
  };
  const d = analyse(f, st, LISTINGS, GOOSE).analysis;
  assert.deepEqual(d.refusals, []);
  assert.deepEqual(d.plan.map((p) => [p.localDate, p.role]), [["2009-11-01", "deposit"], ["2009-11-02", "trade"]]);
  const [dep, buyP] = d.plan;
  const depId = dep.row.sourceRecordId;
  const g = cloneFake(f);
  importInto(g, d, [{ ...storedFromPlan(dep, GOOSE), instant: "2009-11-01T03:00:01Z" }], { crash: true });
  const r = analyse(g, st, LISTINGS, GOOSE).analysis;
  // The buy is sent on 2 November, after history; only the deposit is out of order.
  assert.equal(r.plan[1].instant, buyP.instant);
  // (The deposit, at 00:00:01 local, is also outside the day's margin: round 12, Q1.)
  // The committed row it would come before: 31 October's rounding, moved to 03:20:05Z (round 15).
  const hist = f.activities.find((x) => x.instant === "2009-11-01T03:20:05Z")!.recordId;
  assert.deepEqual(noRows(r.refusals), [{ code: "recovery-times", check: "C11", dates: ["2009-11-01"] }, { code: "history-order", check: "C11", recordIds: [depId], committed: hist }]);
  const record = recordWithBatch(d, f.record, "G8");
  const back = commitPinned(d, record, [...f.activities, { ...storedFromPlan(dep, GOOSE), instant: "2009-11-01T03:00:01Z" }, storedFromPlan(buyP, GOOSE)]);
  assert.ok(!back.ok);
  assert.deepEqual(back.historyOrder, [depId]);
});

test("Codex 3, agy 2: the three-buy case: four row tries, 18 rows examined, five charged edges: refused at 22, accepted at 23", () => {
  // Codex 3's H2 case: ₹1.015, ₹1.005, ₹1.005 on −1.01, −1.00, −1.02.
  const st = tenRupees(["1.015", "1.005", "1.005"], [["1.01", "9"], ["1", "7.99"], ["1.02", "6.98"]]);
  const built = build(st, LISTINGS, TZ);
  const empty: StoredState = { activities: [], intervals: {} };
  // Rows examined since round 14 include the start searches' probes; the four tries are among them.
  const below = pairSettlements(st, built, empty, () => true, 22);
  assert.deepEqual([below.eligible, below.workExhausted, below.searchWork], [false, true, 22]);
  const full = pairSettlements(st, built, empty, () => true, 23);
  assert.deepEqual([full.eligible, full.workExhausted, full.searchWork, full.searchSteps, full.rowsExamined, full.walkSteps], [true, false, 23, 4, 18, 0]);
  // The initial matching's edges, by hand: ₹1.015 takes −1.01 (1 edge); the first ₹1.005 looks at
  // −1.01 (taken) and takes −1.00 (2); the second finds its shared cursor's row taken (1) and no
  // more, so an augmenting path from it expands its list (2) and ₹1.015's (2), reaching −1.02. 8.
  // Every budget, so that running out lands on each kind of unit: what's counted is what's charged.
  for (let b = 0; b <= 23; b++) {
    const r = pairSettlements(st, built, empty, () => true, b);
    assert.equal(r.searchWork, Math.min(b, 23), `budget ${b}`);
    assert.equal(r.searchWork, r.rowsExamined + (r.edgeVisits - 8), `budget ${b}`);
  }
});

test("walk charging: the check's forward and backward rows are each charged to the work budget", () => {
  // Deposit, ₹1 and ₹2 buys (one candidate each), then a second deposit: n = 4 rows. The one
  // matching's check walks forward over rows 0–2 (to the last paired row) and backward over row 2
  // (from the last row down to it): 3 + 1 = 4 walk steps.
  const st = oneDay("2026-11-16", [buy(ETF, "2026-11-16", "1"), buy(ETF, "2026-11-16", "2")], [
    deposit("2026-11-16", "10", "10"), buyRow(ETF, "2026-11-16", "-1", "9"), buyRow(ETF, "2026-11-16", "-2", "7"), deposit("2026-11-16", "1", "8"),
  ]);
  const built = build(st, LISTINGS, TZ);
  const empty: StoredState = { activities: [], intervals: {} };
  const full = pairSettlements(st, built, empty, walkChecker(st, empty, true));
  // No row tries (each leg has one candidate, so it's forced, not tried) and no edges past the
  // initial matching (one edge per leg): the walk is all the work.
  assert.deepEqual([full.eligible, full.walkSteps, full.searchSteps, full.edgeVisits, full.searchWork], [true, 4, 0, 2, 4]);
  const three = pairSettlements(st, built, empty, walkChecker(st, empty, true), 3);
  assert.deepEqual([three.eligible, three.workExhausted, three.searchWork, three.walkSteps], [false, true, 3, 3]);
  const four = pairSettlements(st, built, empty, walkChecker(st, empty, true), 4);
  assert.deepEqual([four.eligible, four.workExhausted], [true, false]);
});

test("agy 2: the interchangeable-leg scan is charged (k > from)", () => {
  // Three ₹1 buys on three −1.00 rows, then a ₹1.004 buy on a fourth: balances put the ₹1.004 buy's
  // row second, so the ₹1 legs (interchangeable) are re-fixed past a skipped row, scanning the
  // interchangeable legs before them.
  const st = tenRupees(["1", "1", "1", "1.004"], [["1", "9"], ["1", "7.996"], ["1", "6.996"], ["1", "5.996"]]);
  const built = build(st, LISTINGS, TZ);
  const empty: StoredState = { activities: [], intervals: {} };
  const full = pairSettlements(st, built, empty, walkChecker(st, empty, true));
  assert.ok(full.eligible);
  assert.equal(full.searchWork, full.rowsExamined + full.walkSteps + (full.edgeVisits - FOUR_LEG_INITIAL_EDGES));
  const exact = pairSettlements(st, built, empty, walkChecker(st, empty, true), full.searchWork);
  assert.deepEqual([exact.eligible, exact.workExhausted], [true, false]);
  const short = pairSettlements(st, built, empty, walkChecker(st, empty, true), full.searchWork - 1);
  assert.deepEqual([short.eligible, short.workExhausted, short.searchWork], [false, true, full.searchWork - 1]);
  // Every budget: running out on a scan edge counts no edge it didn't charge.
  for (let b = 0; b < full.searchWork; b++) {
    const r = pairSettlements(st, built, empty, walkChecker(st, empty, true), b);
    assert.equal(r.searchWork, b, `budget ${b}`);
    assert.equal(r.searchWork, r.rowsExamined + r.walkSteps + (r.edgeVisits - FOUR_LEG_INITIAL_EDGES), `budget ${b}`);
  }
});
// The initial matching (fewest candidates first, ties in leg order, one cursor per shared list): the
// three ₹1 legs and the ₹1.004 leg share the four −1.00 rows: 1 + 2 · 3 = 7.
const FOUR_LEG_INITIAL_EDGES = 7;

test("Codex 5: a committed [0, 0] interval isn't inception: the next drop needs its Opening Balance 0.00 row", () => {
  const f = afterDrops(oneDay("2026-11-16", [buy(ETF, "2026-11-16", "1")], [deposit("2026-11-16", "1", "1"), buyRow(ETF, "2026-11-16", "-1", "0")]));
  assert.deepEqual(iv(getKey(f, f.record!.generation, "2026-11-16")), ["0", "0"]);
  const next = (ob?: Decimal) => oneDay("2026-11-17", [buy(ETF, "2026-11-17", "1")], [deposit("2026-11-17", "2", "2"), buyRow(ETF, "2026-11-17", "-1", "1")], ob);
  assert.deepEqual(codes(f, next(D("0"))), []);
  assert.deepEqual(codes(f, next()), ["opening-balance"]);
});

test("Codex 6: a recovered row's replay instant is its recovered payload time (UTC, 08:00:02Z, not 09:00:02Z)", () => {
  const { f } = crashedIn("UTC", (d, k) => d === "2026-11-16" && k === 1, () => "2026-11-16T08:00:01Z");
  const a = recoverIn(f, "UTC");
  assert.deepEqual(a.refusals, []);
  const p = a.plan.find((x) => x.localDate === "2026-11-16" && x.order === 2)!;
  assert.equal(payloadUtc(p.row.date), "2026-11-16T08:00:02Z");
  const item = a.replay.find((x) => x.recordId === p.row.sourceRecordId)!;
  assert.equal(canonicalInstant(item.instant), "2026-11-16T08:00:02Z");
});

test("Codex 7: a key missing before `from` (the predecessor intact) stops the search at one matching", () => {
  // S03 plus two buys on 25/11: ₹99.995 first in the Transaction Statement, but the balances need
  // ₹100.005 first, so the first matching fails C5 and the second passes.
  const st = withTrades(S03(), [buy(ETF, "2026-11-25", "99.995"), buy(ETF, "2026-11-25", "100.005")], [buyRow(ETF, "2026-11-25", "-100", "8872.41"), buyRow(ETF, "2026-11-25", "-100", "8772.42")]);
  const x = exactSearch(st, view(afterS01()));
  assert.deepEqual([x.matchingsChecked, x.eligible], [2, true]);
  // The printed walk (8972.42's band − 100 − 100) also meets 8872.41 and 8772.42, so the drop keeps
  // the first matching.
  const whole = analyse(afterS01(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(whole.refusals, []);
  assert.deepEqual([whole.pairing.matchingsChecked, whole.pairing.eligible], [1, true]);
  const f = afterS01();
  deleteKey(f, f.record!.generation, "2026-11-16");
  assert.ok(getKey(f, f.record!.generation, "2026-11-19"));
  const a = analyse(f, st, LISTINGS, TZ).analysis;
  // The search stops at the first matching, whose own exact walk then empties on 25/11: an early
  // stop, so that emptiness isn't reported (step 6, round 21), only the missing key.
  assert.ok(walkInterval(refoot(st), a.pairing.due, a.pairing.pairs, view(f)).empty);
  assert.deepEqual(a.refusals.map((r) => r.code), ["interval-missing"]);
  assert.deepEqual([a.pairing.matchingsChecked, a.pairing.eligible], [1, false]);
  assert.deepEqual(a.interval!.missingKeys, ["2026-11-16"]);
  assert.deepEqual(a.interval!.storedDiffers, []);
});

test("Codex 9: a record ID stored once POSTED and once DRAFT is both a duplicate and not posted", () => {
  const { a, record, after } = s03Commit();
  const x = after[after.length - 1];
  const r = commitPinned(a, record, [...after, { ...x, status: "DRAFT" }]);
  assert.ok(!r.ok);
  assert.deepEqual(r.duplicates, [x.recordId]);
  assert.deepEqual(r.notPosted, [x.recordId]);
  assert.deepEqual(duplicateIds([x, { ...x, status: "DRAFT" }]), [x.recordId]);
});

test("Codex 10: invalid calendar dates don't parse at the instant parser", () => {
  for (const bad of ["2026-02-29T09:00:01Z", "2026-04-31T09:00:01Z", "2026-02-30T09:00:01+05:30", "2026-13-01T09:00:01Z", "2026-00-10T09:00:01Z", "2026-11-00T09:00:01Z"]) {
    assert.equal(instantSeconds(bad), undefined, bad);
  }
  assert.ok(instantSeconds("2028-02-29T09:00:01Z"));
});

test("agy 3: a committed instant that doesn't parse fails every fresh row (closed, not skipped)", () => {
  const committed = (instant: string): StoredActivity => ({ recordId: "ws1:old", activityType: "DEPOSIT", instant, localDate: "2026-11-16", amount: D("1"), fee: D("0"), tax: D("0"), currency: "INR", status: "POSTED" });
  const fresh = [{ recordId: "ws1:a", localDate: "2026-11-17", instant: "2026-11-17T03:30:01Z" }, { recordId: "ws1:b", localDate: "2026-11-17", instant: "2026-11-17T03:30:02Z" }];
  assert.deepEqual(historyOrderViolations(fresh, [committed("2026-11-16T03:30:01Z")], "2026-11-16"), []);
  assert.deepEqual(historyOrderViolations(fresh, [committed("not a time")], "2026-11-16"), ["ws1:a", "ws1:b"]);
  // C11's finding names the unreadable committed row too: the side they can't be ordered against (step 6, round 16).
  assert.deepEqual(historyOrder(fresh, [committed("not a time")], "2026-11-16"), { late: ["ws1:a", "ws1:b"], committed: "ws1:old" });
  // Rows on or after the earliest fresh date, and after the record's `to`, aren't history.
  assert.deepEqual(historyOrderViolations(fresh, [{ ...committed("not a time"), localDate: "2026-11-17" }], "2026-11-17"), []);
});

// ---------------------------------------------------------------------------------------------------
// Round 8: L1 (the record's size), Codex 2–15, agy 1

/** s11 c and d on their own dates (16 and 17 November 2026). */
const S11C = () => files("s11-ledger-precision/c-ties", ["transaction-statement", "bank-book", "open-lots", "capital-register"]);
const S11D = () => files("s11-ledger-precision/d-next", ["transaction-statement", "bank-book", "open-lots"]);
/** Every day in DATE_FLOOR … DATE_CEILING. */
const everyDay = () => Array.from({ length: RANGE_DAYS }, (_, k) => addDays("1990-01-01", k));

test("L1: the record stores its interval dates as a bitmap; the worst case is a few kilobytes and round-trips", () => {
  const dates = everyDay();
  assert.equal(dates.length, 40_177);
  assert.equal(dates.at(-1), "2099-12-31");
  // Every field at its largest: the longest key the host allows, the longest generation, a long
  // zone name, a batch and `forgetting`.
  const record: AccountRecord = {
    fingerprint: sha("fp"), timezone: "America/Argentina/ComodRivadavia", generation: "g".repeat(MAX_GENERATION_LENGTH), to: "2099-12-30", digest: sha("d"),
    intervalDates: dates, batch: { from: "2099-12-31", to: "2099-12-31", planHash: sha("p") }, forgetting: true,
  };
  const text = serializeRecord(record);
  // Compared in parts, the dates one at a time, so a failure doesn't print a 40,177-date diff.
  const back = parseRecord(text)!;
  assert.ok(back);
  assert.equal(back.intervalDates.length, dates.length);
  for (const [k, d] of dates.entries()) if (back.intervalDates[k] !== d) assert.fail(`date ${k}: ${back.intervalDates[k]} ≠ ${d}`);
  assert.deepEqual({ ...back, intervalDates: [] }, { ...record, intervalDates: [] });
  const accountId = "a".repeat(MAX_STORAGE_KEY_LENGTH - "account:".length);
  const bytes = recordPayloadBytes(accountId, record);
  assert.equal(bytes, storagePayloadBytes(`account:${accountId}`, text));
  // 40,177 bits: 5,023 bytes, 6,700 base64 characters.
  assert.equal((JSON.parse(text) as { intervalDays: string }).intervalDays.length, 6_700);
  assert.ok(bytes < 7_500, `${bytes} bytes`);
  assert.ok(bytes <= STORAGE_PAYLOAD_LIMIT);
  // As a list of dates, the same record would be over the host's limit (the round 8 finding: 19,000
  // ledger dates gave about 285 KB).
  const listed = JSON.stringify({ ...JSON.parse(text), intervalDays: undefined, intervalDates: dates.slice(0, 19_000) });
  assert.ok(storagePayloadBytes(`account:${accountId}`, listed) > STORAGE_PAYLOAD_LIMIT);
});

test("L1: the host's payload count: the JSON text of {addon_id, key, value}, escapes included, in UTF-8 bytes", () => {
  // {"addon_id":"pms-importer","key":"k","value":"v"}: 27 + 10 + 12 = 49 bytes. A quote in the
  // value is escaped (2 bytes), ₹ is 3 bytes of UTF-8.
  assert.equal(storagePayloadBytes("k", "v"), 49);
  assert.equal(storagePayloadBytes("k", '"'), 50);
  assert.equal(storagePayloadBytes("k", "₹"), 51);
});

test("L1: the day bitmap is exact, canonical and in range", () => {
  assert.equal(encodeDays([]), "");
  assert.deepEqual(decodeDays(""), []);
  const some = ["1990-01-01", "1990-01-08", "2026-11-16", "2099-12-31"];
  assert.deepEqual(decodeDays(encodeDays(some)), some);
  // Duplicates and order don't matter in, and never come out.
  assert.deepEqual(decodeDays(encodeDays(["2026-11-17", "2026-11-16", "2026-11-17"])), ["2026-11-16", "2026-11-17"]);
  // Bit 0 is 1 January 1990, least significant bit first: 1 and 8 January set bits 0 of bytes 0 and 1.
  assert.equal(encodeDays(["1990-01-01", "1990-01-09"]), btoa("\x01\x01"));
  for (const bad of ["1989-12-31", "2100-01-01", "2026-02-30", "26-11-16"]) assert.throws(() => encodeDays([bad]), bad);
  // Not canonical: a trailing zero byte, a bit past 2099-12-31, padding missing, not base64.
  for (const bad of [btoa("\x01\x00"), btoa("\x00".repeat(5022) + "\xff"), "AQ", "!!!!"]) assert.equal(decodeDays(bad), undefined, bad);
  // Codex 6, agy 1 (round 9): only bit 40,177 (1 January 2100), the first past the range.
  assert.equal(decodeDays(btoa("\x00".repeat(5022) + "\x02")), undefined);
  assert.deepEqual(decodeDays(btoa("\x00".repeat(5022) + "\x01")), ["2099-12-31"]);
  // Codex 12 (round 9): unsorted dates in different bytes: 10 January (bit 9) then 1 January (bit 0).
  assert.equal(encodeDays(["1990-01-10", "1990-01-01"]), btoa("\x01\x02"));
});

test("L1: parseRecord reads only what serializeRecord writes", () => {
  const ok = { fingerprint: "f", timezone: "Asia/Kolkata", generation: "G1", to: null, digest: "d", intervalDays: "" };
  assert.deepEqual(parseRecord(JSON.stringify(ok)), { fingerprint: "f", timezone: "Asia/Kolkata", generation: "G1", to: null, digest: "d", intervalDates: [] });
  for (const bad of [
    { ...ok, intervalDates: ["2026-11-16"] }, { ...ok, to: "2026-02-30" }, { ...ok, intervalDays: "!!" }, { ...ok, forgetting: false },
    { ...ok, batch: { from: "2026-11-16", to: "2026-11-16" } }, { ...ok, digest: 1 },
    // Codex 14 (round 9): all three batch fields and a fourth.
    { ...ok, batch: { from: "2026-11-16", to: "2026-11-16", planHash: "h", extra: 1 } },
    // M2: generations no storage key can carry.
    { ...ok, generation: "" }, { ...ok, generation: "g".repeat(65) }, { ...ok, generation: "abc=" }, { ...ok, generation: "a:b" },
    // Step 6: a batch whose `from` is after its `to`.
    { ...ok, batch: { from: "2026-11-17", to: "2026-11-16", planHash: "h" } },
  ]) assert.equal(parseRecord(JSON.stringify(bad)), undefined, JSON.stringify(bad));
  assert.equal(parseRecord("not json"), undefined);
  // A one-day batch is a batch.
  assert.ok(parseRecord(JSON.stringify({ ...ok, batch: { from: "2026-11-16", to: "2026-11-16", planHash: "h" } }))?.batch);
});

test("L1: a record over the host's limit is refused before step 2 (record-size)", () => {
  const st = S01();
  const input = { statement: st, built: build(st, LISTINGS, TZ), stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ };
  assert.deepEqual(analyseDrop(input).refusals, []);
  assert.deepEqual(analyseDrop({ ...input, accountId: "acct-1" }).refusals, []);
  // An account ID no host would make, only to reach the limit.
  const r = analyseDrop({ ...input, accountId: "a".repeat(STORAGE_PAYLOAD_LIMIT) }).refusals;
  assert.equal(r.length, 1);
  assert.ok(r[0].code === "record-size" && r[0].bytes > STORAGE_PAYLOAD_LIMIT && r[0].limit === STORAGE_PAYLOAD_LIMIT);
});

test("Codex 13: the record lists each interval date once, after an overlap re-drop and after recovery", () => {
  const days = ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"];
  const f = afterS01();
  assert.deepEqual(f.record!.intervalDates, days);
  const again = analyse(f, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual(again.refusals, []);
  assert.deepEqual(recordWithBatch(again, f.record, "G9").intervalDates, days);
  const { f: g } = crashedIn(TZ, (d, k) => d === "2026-11-16" && k === 1);
  assert.deepEqual(g.record!.intervalDates, days);
  const r = recoverIn(g, TZ);
  assert.deepEqual(r.refusals, []);
  assert.deepEqual(recordWithBatch(r, g.record, "G9").intervalDates, days);
});

test("Codex 2: backward sets are recomputed from just after the changed row: accepted with pairs [6, 5, 2, 1, 4, 3] in 144 units", () => {
  const sttBuy = (p: string) => buy(ETF, "2026-11-16", p, { stt: D("0.01"), settlementAmount: D(p).add(D("0.01")) });
  const st = oneDay("2026-11-16", [buy(ETF, "2026-11-16", "1.0149"), sttBuy("0.9999"), sttBuy("1.0099"), buy(ETF, "2026-11-16", "1.0049")], [
    deposit("2026-11-16", "20", "20"), buyRow(ETF, "2026-11-16", "-1.01", "18.99"), stt(ETF, "2026-11-16", "0.01", "18.98"), buyRow(ETF, "2026-11-16", "-1", "17.97"),
    stt(ETF, "2026-11-16", "0.01", "17.97"), buyRow(ETF, "2026-11-16", "-1", "16.97"), buyRow(ETF, "2026-11-16", "-1.01", "15.95"),
  ]);
  // The printed walk passes (its Balances are the printed path's, on its bands' edges): the drop takes
  // the first matching without walking. The exact search is the case.
  const d = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual([d.refusals, d.pairing.matchingsChecked, d.pairing.walkSteps], [[], 1, 0]);
  const a = { pairing: exactSearch(st) };
  assert.ok(a.pairing.eligible);
  assert.deepEqual(a.pairing.pairs.map((p) => p.row), [6, 5, 2, 1, 4, 3]);
  // Four matchings; each check re-walks only the rows its changes made stale (21 walk steps in all).
  assert.deepEqual([a.pairing.matchingsChecked, a.pairing.searchWork, a.pairing.walkSteps], [4, 144, 21]);
  const empty: StoredState = { activities: [], intervals: {} };
  const built = build(st, LISTINGS, TZ);
  const at = (b: number) => pairSettlements(st, built, empty, walkChecker(st, empty, true), b);
  assert.deepEqual([at(144).eligible, at(143).eligible, at(143).workExhausted], [true, false, true]);
  // With a deposit after the last Buy row, the later checks change rows before a valid suffix:
  // only the backward sets before the changed row are recomputed, not the deposit's.
  const tail = { ...st, ledger: [...st.ledger, { ...st.ledger[0], depWith: D("1"), balance: D("16.95"), source: { ...st.ledger[0].source, record: 700 } }] };
  assert.deepEqual(analyse(emptyFake(), tail, LISTINGS, TZ).analysis.refusals, []);
  const t = { pairing: exactSearch(tail) };
  assert.deepEqual(t.pairing.pairs.map((p) => p.row), [6, 5, 2, 1, 4, 3]);
  assert.deepEqual([t.pairing.matchingsChecked, t.pairing.searchWork, t.pairing.walkSteps], [4, TAIL_WORK, TAIL_WORK - 123]);
  const tb = build(tail, LISTINGS, TZ);
  const tat = (b: number) => pairSettlements(tail, tb, empty, walkChecker(tail, empty, true), b);
  assert.deepEqual([tat(TAIL_WORK).eligible, tat(TAIL_WORK - 1).eligible, tat(TAIL_WORK - 1).workExhausted], [true, false, true]);
});
// The same 123 units of search (113 rows examined, 10 edges past the initial matching) and 21 walk steps, plus one: the first check's backward walk now
// starts at the deposit (row 7) and computes row 6's set from it. Later checks change only rows
// before 6, so nothing after them is walked again.
const TAIL_WORK = 145;

test("Codex 3: the last forward row and the last backward row are charged (2 and 4 units, hand-counted)", () => {
  const empty: StoredState = { activities: [], intervals: {} };
  // A deposit, then a forced ₹1 buy: forward over rows 0 and 1, nothing after the buy: 2 units.
  const two = oneDay("2026-11-16", [buy(ETF, "2026-11-16", "1")], [deposit("2026-11-16", "10", "10"), buyRow(ETF, "2026-11-16", "-1", "9")]);
  // The same, then two deposits: forward over rows 0 and 1, backward over rows 2 and 1: 4 units.
  const four = oneDay("2026-11-16", [buy(ETF, "2026-11-16", "1")], [
    deposit("2026-11-16", "10", "10"), buyRow(ETF, "2026-11-16", "-1", "9"), deposit("2026-11-16", "1", "10"), deposit("2026-11-16", "1", "11"),
  ]);
  for (const [st, units] of [[two, 2], [four, 4]] as const) {
    const built = build(st, LISTINGS, TZ);
    const at = (b: number) => pairSettlements(st, built, empty, walkChecker(st, empty, true), b);
    assert.deepEqual([at(units).eligible, at(units).searchWork, at(units).walkSteps], [true, units, units]);
    assert.deepEqual([at(units - 1).eligible, at(units - 1).workExhausted], [false, true]);
  }
});

test("Codex 4: a backward step is charged even when the cached set after it is empty: accepted at 88, refused at 87", () => {
  const st = oneDay("2026-11-16", [buy(ETF, "2026-11-16", "1.005", { stt: D("0.02"), settlementAmount: D("1.025") }), buy(ETF, "2026-11-16", "0.995"), buy(ETF, "2026-11-16", "1.0149"), buy(ETF, "2026-11-16", "1.0099")], [
    deposit("2026-11-16", "20", "20"), buyRow(ETF, "2026-11-16", "-1.01", "18.99"), buyRow(ETF, "2026-11-16", "-1.01", "17.98"), stt(ETF, "2026-11-16", "0.02", "17.96"),
    buyRow(ETF, "2026-11-16", "-1", "16.97"), buyRow(ETF, "2026-11-16", "-1", "15.96"),
  ]);
  // The drop passes on the printed walk; the exact search is the case.
  assert.deepEqual(analyse(emptyFake(), st, LISTINGS, TZ).analysis.refusals, []);
  assert.deepEqual([exactSearch(st).eligible, exactSearch(st).searchWork], [true, 88]);
  const empty: StoredState = { activities: [], intervals: {} };
  const built = build(st, LISTINGS, TZ);
  const at = (b: number) => pairSettlements(st, built, empty, walkChecker(st, empty, true), b);
  assert.deepEqual([at(88).eligible, at(87).eligible, at(87).workExhausted], [true, false, true]);
});

/** `st`'s first import in `tz` crashes after storing the planned rows `keep` picks; `move` edits stored instants. */
function crashedWith(st: Statement, tz: string, keep: (date: string, order: number) => boolean, move: (a: StoredActivity) => string = (a) => a.instant) {
  const f = emptyFake();
  const first = analyse(f, st, LISTINGS, tz).analysis;
  assert.deepEqual(first.refusals, []);
  const rows = first.toSend.map((i) => first.plan[i]).filter((p) => keep(p.localDate, p.order)).map((p) => storedFromPlan(p, tz));
  importInto(f, first, rows, { crash: true });
  f.activities = f.activities.map((a) => ({ ...a, instant: move(a) }));
  // The retry starts from what reached storage: the record re-read from its serialized write.
  return { f: reloadFake(f), first };
}

test("Codex 6: history order is exact at the nanosecond across UTC midnight (s11 c/d read-back)", () => {
  const f = emptyFake();
  const c = analyse(f, S11C(), LISTINGS, "UTC").analysis;
  assert.deepEqual(c.refusals, []);
  importInto(f, c, c.toSend.map((i) => storedFromPlan(c.plan[i], "UTC")));
  const lastId = c.plan.find((p) => p.order === 5)!.row.sourceRecordId;
  edit(f, (x) => x.recordId === lastId, { instant: "2026-11-16T23:59:59.999999999Z" });
  rehash(f);
  const d = analyse(f, S11D(), LISTINGS, "UTC").analysis;
  assert.deepEqual(d.refusals, []);
  const record = recordWithBatch(d, f.record, "G5");
  const sent = d.toSend.map((i) => storedFromPlan(d.plan[i], "UTC"));
  const firstId = d.plan.find((p) => p.order === 1)!.row.sourceRecordId;
  const back = commitPinned(d, record, [...f.activities, ...sent.map((x) => (x.recordId === firstId ? { ...x, instant: "2026-11-17T00:00:00.000000001Z" } : x))]);
  // History order passes at the nanosecond; the row, at midnight, is outside the day's margin
  // (round 12, Q1), which is the only thing the read-back reports.
  assert.ok(!back.ok);
  assert.deepEqual([back.historyOrder, back.outsideMargin, back.differing], [[], [firstId], []]);
});

test("Codex 6: recovery order is exact at the nanosecond: an all-saved s01 batch whose first rows are 1 ns apart", () => {
  const { f } = crashedIn(TZ, () => true, (a) => (a.instant === "2026-11-16T03:30:02+00:00" ? "2026-11-16T03:30:01.000000001Z" : a.instant));
  assert.ok(f.activities.some((a) => a.instant === "2026-11-16T03:30:01.000000001Z"));
  assert.deepEqual(recoverIn(f, TZ).refusals, []);
});

test("Codex 7: the recovery offset bound is inclusive: −23:59 is sent as such (s11 c, Etc/GMT+12)", () => {
  const tz = "Etc/GMT+12";
  const { f } = crashedWith(S11C(), tz, (d, k) => d === "2026-11-16" && k === 1, () => "2026-11-17T08:59:01Z");
  // 20:59:01 on 16/11 at −12:00.
  assert.equal(f.activities[0].localDate, "2026-11-16");
  const a = analyse(f, S11C(), LISTINGS, tz).analysis;
  assert.deepEqual(a.refusals, []);
  assert.equal(a.plan.find((p) => p.order === 2)!.row.date, "2026-11-16T09:00:02-23:59");
});

test("Codex 8: a saved row that goes missing after preflight is reported and refused at commit", () => {
  const { f } = crashedIn(TZ, (d, k) => d === "2026-11-16" && k <= 2);
  const a = recoverIn(f, TZ);
  assert.deepEqual(a.refusals, []);
  const gone = f.activities[0].recordId;
  const r = commitPinned(a, f.record!, [...f.activities.slice(1), ...a.toSend.map((i) => storedFromPlan(a.plan[i]))]);
  assert.ok(!r.ok);
  assert.deepEqual(r.missing, [gone]);
});

test("Codex 9: a buy saved earlier under the wrong asset, its listing unresolved at preflight, is in unresolvedAssets", () => {
  const first = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  const buyP = first.plan.find((p) => p.role === "trade" && p.localDate === "2026-11-16")!;
  const id = buyP.row.sourceRecordId;
  const isin = first.isinOf[id];
  const { assetId: _, ...unresolvedListing } = LISTINGS[isin];
  const unresolved: Listings = { ...LISTINGS, [isin]: unresolvedListing };
  const { f } = crashedIn(TZ, (d) => d === "2026-11-16");
  edit(f, (x) => x.recordId === id, { assetId: "asset-wrong" });
  const a = analyse(f, S01(), unresolved, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.ok(!a.toSend.some((i) => a.plan[i].row.sourceRecordId === id));
  const sent = a.toSend.map((i) => ({ ...storedFromPlan(a.plan[i]), ...(a.isinOf[a.plan[i].row.sourceRecordId] === isin ? { assetId: LISTINGS[isin].assetId } : {}) }));
  const r = commitPinned(a, f.record!, [...f.activities, ...sent], LISTINGS);
  assert.ok(!r.ok);
  assert.deepEqual(r.unresolvedAssets, [id]);
});

test("Codex 10: an overlap row flagged for review during the wait differs at read-back; the digest doesn't change", () => {
  const f = afterS01();
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const record = recordWithBatch(a, f.record, "G4");
  const sent = a.toSend.map((i) => storedFromPlan(a.plan[i]));
  assert.ok(commitPinned(a, record, [...f.activities, ...sent]).ok);
  const overlapRow = f.activities.find((x) => x.localDate >= a.from && x.localDate <= f.record!.to!)!;
  const r = commitPinned(a, record, [...f.activities.map((x) => (x === overlapRow ? { ...x, needsReview: true } : x)), ...sent]);
  assert.ok(!r.ok);
  assert.deepEqual([r.differing, r.digestChanged], [[overlapRow.recordId], false]);
});

test("Codex 11: the timezone check applies while `to` is null: a crashed first batch re-dropped under UTC is refused", () => {
  const { f } = crashedIn(TZ, (d, k) => d === "2026-11-16" && k === 1);
  assert.equal(f.record!.to, null);
  assert.deepEqual(analyse(f, S01(), LISTINGS, "UTC").analysis.refusals.map((r) => r.code), ["timezone"]);
});

test("Codex 12: the forgetting refusal comes before build validation: a failed build gives it, with no interval read", () => {
  const f = afterS01();
  f.record = { ...f.record!, forgetting: true };
  const built = build(S01(), {}, TZ);
  assert.ok(built.problems.length > 0);
  reads.intervals = 0;
  reads.getKey = 0;
  const a = analyseDrop({ statement: S01(), built, stored: view(f), listings: {}, salt: SALT, timezoneNow: TZ });
  assert.deepEqual(a.refusals, [{ code: "forgetting", check: "forget" }]);
  assert.deepEqual([reads.intervals, reads.getKey], [0, 0]);
});

test("Codex 14: two walk units for a report of two deposits and a pending buy", () => {
  const st = oneDay("2026-11-16", [buy(ETF, "2026-11-16", "1", { settlementDate: "2026-11-17", settled: false })], [
    deposit("2026-11-16", "10", "10"), deposit("2026-11-16", "5", "15"),
  ]);
  const { built, analysis: a } = analyse(emptyFake(), st, LISTINGS, TZ);
  assert.deepEqual(a.refusals, []);
  // The exact walk's check: forward over row 0 (nothing paired: k = 0), backward over row 0 from the
  // last row: 2. The drop's printed walk (the same, with no Buy or Sell row) passes before the search
  // walks anything: it's computed once, outside the budget, as the stored walk is.
  const x = exactSearch(st);
  assert.deepEqual([x.matchingsChecked, x.walkSteps, x.searchWork], [1, 2, 2]);
  assert.deepEqual([a.pairing.matchingsChecked, a.pairing.walkSteps, a.pairing.searchWork], [1, 0, 0]);
  // Codex 9 (round 9): each same-day deposit row pairs with its own deposit, by source and amount.
  const pairs = a.pairing.deposits.map((d) => [d.row, built.activities[d.activity].source.record, built.activities[d.activity].row.amount!.toString()]);
  assert.deepEqual(pairs, [[0, st.ledger[0].source.record, "10"], [1, st.ledger[1].source.record, "5"]]);
  assert.notEqual(st.ledger[0].source.record, st.ledger[1].source.record);
});

test("Codex 14: a walk that empties on day two's first row keeps day one's trace", () => {
  const st = { ...oneDay("2026-11-16", [], [deposit("2026-11-16", "10", "10"), deposit("2026-11-17", "5", "99")]), period: { from: "2026-11-16", to: "2026-11-17" } };
  const w = analyse(emptyFake(), st, LISTINGS, TZ).analysis.interval!;
  assert.equal(w.empty!.row, 1);
  assert.deepEqual(w.rows.map(iv), [["10", "10"]]);
  assert.deepEqual(Object.fromEntries(Object.entries(w.byDate).map(([d, i]) => [d, iv(i)])), { "2026-11-16": ["10", "10"] });
});

test("Codex 14: the budget-3 fallback of the three-buy ₹1.005 / ₹1 / ₹1.01 case is [2, 1, 3], not the initial matching", () => {
  const st = tenRupees(["1.005", "1", "1.01"], [["1", "9"], ["1", "8"], ["1.01", "6.98"]]);
  const empty: StoredState = { activities: [], intervals: {} };
  const p = pairSettlements(st, build(st, LISTINGS, TZ), empty, () => false, 3);
  assert.equal(p.workExhausted, true);
  const buyRows = st.ledger.map((r, i) => (r.kind === "Buy" ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(p.pairs.filter((x) => x.kind === "trade").map((x) => buyRows.indexOf(x.row) + 1), [2, 1, 3]);
});

test("Codex 15: a pre-1970 fraction that isn't binary-exact: −0.9 s is 1969-12-31T23:59:59.1Z", () => {
  assert.equal(canonicalSeconds(D("-0.9")), "1969-12-31T23:59:59.1Z");
  assert.equal(canonicalSeconds(D("-0.25")), "1969-12-31T23:59:59.75Z");
});

// ---------------------------------------------------------------------------------------------------
// Round 9: M1 (the day's window), M2 (generations), Codex 3–6, 8–14

test("M1: recovery's retimed rows use the same wall times, so the last slot is 20:59:59 at the stored offset", () => {
  // Two planned rows of one date, orders 1 and MAX_ORDER; order 1 stored an hour earlier than
  // today's rules give (+06:30 in Kolkata), order MAX_ORDER missing.
  const a = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  const [p1, p2] = a.plan.filter((p) => p.localDate === "2026-11-16");
  const last = { ...p2, order: MAX_ORDER, instant: timeOf("2026-11-16", MAX_ORDER, TZ)!.instant };
  const stored = [{ ...storedFromPlan(p1), instant: shiftInstant(p1.instant, -3_600_000) }];
  const r = recoveryTimes([p1, last], stored, TZ);
  assert.ok(r.ok);
  assert.equal(r.plan[1].row.date, "2026-11-16T20:59:59+06:30");
  assert.equal(payloadUtc(r.plan[1].row.date), "2026-11-16T14:29:59Z");
  // An hour later (+04:30) instead, it would read 21:59:59 in Kolkata: past the window (round 11, P2).
  const later = recoveryTimes([p1, last], [{ ...storedFromPlan(p1), instant: shiftInstant(p1.instant, 3_600_000) }], TZ);
  assert.deepEqual(noRows([later]), [{ ok: false, dates: ["2026-11-16"] }]);
  assert.equal(timeOf("2026-11-16", MAX_ORDER, TZ)!.date, "2026-11-16T20:59:59+05:30");
});

test("M2: a generation is 1 to 64 of A–Z a–z 0–9 _ . -: new ones are checked, stored ones refused", () => {
  for (const g of ["G1", "g".repeat(64), "a-b_c.D9", "0f8fad5b-d9cb-469f-a165-70867728950e"]) assert.ok(isValidGeneration(g), g);
  for (const g of ["", "g".repeat(65), "abc=", "a:b", "a/b", "a+b", "a b", "é"]) assert.ok(!isValidGeneration(g), g);
  const st = S01();
  const a = analyseDrop({ statement: st, built: build(st, LISTINGS, TZ), stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.deepEqual(a.refusals, []);
  assert.equal(recordWithBatch(a, undefined, "g".repeat(64)).generation, "g".repeat(64));
  for (const g of ["g".repeat(65), "q83vEjRWeJ+rzc3vEjRWeA=="]) assert.throws(() => recordWithBatch(a, undefined, g), RangeError, g);
  // A stored record with a bad generation: refused before anything else is read.
  const f = afterS01();
  for (const g of ["g".repeat(65), "abc="]) {
    f.record = { ...f.record!, generation: g };
    // Counted from before the host builds its view (round 11, Codex 10): no key is named at all.
    reads.intervals = 0;
    reads.getKey = 0;
    const stored = view(f);
    const b = analyseDrop({ statement: S02(), built: build(S02(), LISTINGS, TZ), stored, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
    assert.deepEqual(b.refusals, [{ code: "generation", check: "C3" }], g);
    assert.deepEqual([reads.intervals, reads.getKey], [0, 0], g);
  }
});

test("Codex 3: the interchangeable-leg signature includes the candidate list: INDUSTRIES and ETF ₹1.005 buys differ", () => {
  const st = oneDay("2026-11-16", [buy(IND, "2026-11-16", "1.005"), buy(IND, "2026-11-16", "0.995"), buy(ETF, "2026-11-16", "1.005"), buy(ETF, "2026-11-16", "1.005")], [
    deposit("2026-11-16", "20", "20"), buyRow(IND, "2026-11-16", "-1", "19.01"), buyRow(IND, "2026-11-16", "-1", "18"),
    buyRow(ETF, "2026-11-16", "-1.01", "17"), buyRow(ETF, "2026-11-16", "-1.01", "15.99"),
  ]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(assignment(a, st), [2, 1, 3, 4]);
});

test("Codex 4: the initial matching augments every unmatched leg of a shared list that can be: [5, 6, 1, 2, 3, 4]", () => {
  const st = tenRupees(["1.015", "1.015", "1.005", "1.005", "1.005", "1.005"], [["1.01", "9"], ["1.01", "7.99"], ["1", "6.99"], ["1", "5.98"], ["1.02", "4.97"], ["1.02", "3.95"]]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.ok(a.pairing.complete);
  assert.deepEqual(assignment(a, st), [5, 6, 1, 2, 3, 4]);
});

test("Codex 5: the relaxed daily total allows each STT row ±₹0.005 once: the key is [79.985, 79.992]", () => {
  const st = oneDay("2026-11-16", [buy(ETF, "2026-11-16", "10.004", { stt: D("0.01"), settlementAmount: D("10.014") }), buy(ETF, "2026-11-16", "9.999")], [
    deposit("2026-11-16", "100", "100"), buyRow(ETF, "2026-11-16", "-10", "90"), buyRow(ETF, "2026-11-16", "-10", "80"), stt(ETF, "2026-11-16", "0.01", "79.99"),
  ]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  // By hand: the day moves +100, its legs from their exact −20.003 to their printed −20.00, and the
  // STT row −0.01 ± 0.005, so from [0, 0] it closes in [79.982, 79.995]; the last balance's band is
  // [79.985, 79.995].
  assert.deepEqual(iv(a.intervals["2026-11-16"]), ["79.985", "79.995"]);
  // The same with legs whose exact and printed totals agree (₹10.01 with ₹0.01 STT and ₹9.99), closing
  // at 79.98 (the PMS's exact STT ₹0.015, its balance 79.985 printed half-even): +100 − 20 − (0.01 ±
  // 0.005) = [79.985, 79.995] ∩ [79.975, 79.985] = the one point 79.985. With the STT's ± ₹0.005
  // counted twice it would be [79.98, 79.985].
  const once = oneDay("2026-11-16", [buy(ETF, "2026-11-16", "10.01", { stt: D("0.01"), settlementAmount: D("10.02") }), buy(ETF, "2026-11-16", "9.99")], [
    deposit("2026-11-16", "100", "100"), buyRow(ETF, "2026-11-16", "-10.01", "89.99"), buyRow(ETF, "2026-11-16", "-9.99", "80"), stt(ETF, "2026-11-16", "0.01", "79.98"),
  ]);
  const b = analyse(emptyFake(), once, LISTINGS, TZ).analysis;
  assert.deepEqual(b.refusals, []);
  assert.deepEqual(iv(b.intervals["2026-11-16"]), ["79.985", "79.985"]);
});

test("Codex 8: the augmenting path's lower bound: accepted at 169 units, refused at 168", () => {
  const st = oneDay("2026-11-16", ["1", "0.995", "0.995", "1.005"].map((p) => buy(ETF, "2026-11-16", p)), [
    deposit("2026-11-16", "20", "20"), buyRow(ETF, "2026-11-16", "-1", "19.01"), buyRow(ETF, "2026-11-16", "-0.99", "18.01"),
    buyRow(ETF, "2026-11-16", "-1", "17"), buyRow(ETF, "2026-11-16", "-1", "16.01"),
  ]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual([a.refusals, a.pairing.searchWork], [[], 169]);
  const empty: StoredState = { activities: [], intervals: {} };
  const built = build(st, LISTINGS, TZ);
  const at = (b: number) => pairSettlements(st, built, empty, walkChecker(st, empty, true), b);
  assert.deepEqual([at(169).eligible, at(168).eligible, at(168).workExhausted], [true, false, true]);
});

test("Codex 10: row classes key their list memberships exactly: [1, 23] and [1, 2, 3] differ", () => {
  assert.notEqual(rowClassKey([1, 23]), rowClassKey([1, 2, 3]));
  assert.notEqual(rowClassKey([12, 3]), rowClassKey([1, 23]));
  assert.equal(rowClassKey([1, 23]), rowClassKey([1, 23]));
});

// The batch at its largest, by hand: marked at the latest instant, settled, and every ISIN of the
// drop bound to a 61-byte asset ID of control characters (7 payload bytes each, escaped twice).
const markedBatch = (a: { from: string; to: string; planHash: string; isinOf: Record<string, string> }) => {
  const isins = [...new Set(Object.values(a.isinOf))].sort();
  assert.ok(isins.length > 0);
  return {
    from: a.from, to: a.to, planHash: a.planHash, submittedAt: 9007199254740991, submissionId: "s".repeat(64),
    assets: Object.fromEntries(isins.map((isin) => [isin, "\u0001".repeat(61)])), settled: true,
  };
};

test("Codex 13, agy 2: the size gate's exact boundary, its fallback key and its Forget flag", () => {
  const st = S01();
  const input = { statement: st, built: build(st, LISTINGS, TZ), stored: { activities: [], intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ };
  const a = analyseDrop(input);
  // The payload checked, built here by hand: the first import's record at its largest.
  const largest = (accountId: string) => storagePayloadBytes(`account:${accountId}`, JSON.stringify({
    fingerprint: a.fingerprint, timezone: TZ, generation: "g".repeat(64), to: null, digest: digestOf([], null),
    intervalDays: encodeDays(Object.keys(a.intervals)), batch: markedBatch(a), forgetting: true,
  }));
  // Without an account ID, the longest key the host allows: "account:" and 120 characters.
  assert.equal(a.recordBytes, largest("a".repeat(120)));
  assert.equal(analyseDrop({ ...input, accountId: "acct-1" }).recordBytes, largest("acct-1"));
  // Each character of the account ID is one byte of the payload: pick the length that lands on 250,000.
  const at = largest("") ;
  const fits = "a".repeat(STORAGE_PAYLOAD_LIMIT - at);
  const exact = analyseDrop({ ...input, accountId: fits });
  assert.deepEqual([exact.recordBytes, exact.refusals], [250_000, []]);
  const over = analyseDrop({ ...input, accountId: fits + "a" });
  assert.deepEqual([over.recordBytes, over.refusals], [250_001, [{ code: "record-size", check: "storage", bytes: 250_001, limit: 250_000 }]]);
});

test("Codex 5 (round 8): recovery order between a saved row and an unsent one across local dates (Antarctica/Casey, 2010)", () => {
  // Casey went from +11 to +8 at 02:00 on 5 March 2010, local, so 4 March's 23:00–23:59 came again
  // after 5 March 00:00–01:59 (+11). One deposit on 4 March is saved in the repeated hour, at
  // 23:00:01 +08:00 (15:00:01Z): 4 March's missing second deposit is retimed to 15:00:02Z. The
  // 5 March deposit is saved at 00:00:01 +11:00 (13:00:01Z), before it.
  const tz = "Antarctica/Casey";
  const base = oneDay("2010-03-04", [], [deposit("2010-03-04", "1", "1"), deposit("2010-03-04", "1", "2"), deposit("2010-03-05", "1", "3")]);
  const st: Statement = { ...base, period: { from: "2010-03-04", to: "2010-03-05" } };
  const { f, first } = crashedWith(st, tz, (d, k) => (d === "2010-03-04" && k === 1) || d === "2010-03-05", (x) =>
    x.localDate === "2010-03-04" ? "2010-03-04T15:00:01Z" : "2010-03-04T13:00:01Z");
  assert.deepEqual(f.activities.map((x) => localDateOf(Date.parse(x.instant), tz)), ["2010-03-04", "2010-03-05"]);
  assert.equal(first.plan.length, 3);
  const r = analyse(f, st, LISTINGS, tz).analysis;
  // Both saved rows are outside the day's margin (23:00:01 and 00:00:01 local: round 12, Q1), the
  // retimed 4 March row too (round 11, P2), and the two saved rows are themselves out of order, so
  // C11's global rank refuses as well.
  assert.deepEqual(r.refusals.map((x) => x.code), ["overlap", "recovery-times"]);
  assert.deepEqual(noRows([r.refusals[1]]), [{ code: "recovery-times", check: "C11", dates: ["2010-03-04", "2010-03-05"] }]);
  // With each date's orders contiguous, the day's window and C11, a saved row can't sit between two
  // of another date's rows in a drop (rounds 9 and 11): the cross-date check over saved and unsent
  // rows is a second line, pinned here on recoveryTimes itself with a 4 March row planned at 23:00
  // +08:00 (as the old 23:59:59 window allowed), unsent, against the saved 5 March deposit. Both
  // dates are passed as committed (committedTo 5 March), so the saved rows' margin isn't checked
  // and only the cross-date order decides.
  const plan = [{ ...first.plan[1], instant: "2010-03-04T15:00:00+00:00" }, first.plan[2]];
  const cross = recoveryTimes(plan, [f.activities[1]], tz, "2010-03-05");
  assert.deepEqual(noRows([cross]), [{ ok: false, dates: ["2010-03-05"] }]);
  // It names both rows of the inversion (step 6, round 15): the unsent 4 March row and the saved
  // 5 March deposit (before round 15, the deposit alone: round 2).
  assert.deepEqual(cross.ok ? [] : cross.rows, [0, 1]);
  assert.ok(recoveryTimes(plan, [{ ...f.activities[1], instant: "2010-03-04T16:00:01Z" }], tz, "2010-03-05").ok);
  // As the batch's (nothing committed), the saved 5 March row at 00:00:01 is outside the margin itself.
  assert.deepEqual(noRows([recoveryTimes(plan, [{ ...f.activities[1], instant: "2010-03-04T16:00:01Z" }], tz)]), [{ ok: false, dates: ["2010-03-05"] }]);
});

// ---------------------------------------------------------------------------------------------------
// Round 10: N1 (20:59:59), N2 (the relaxed walk's seed), Codex 3–14, agy 1

test("N1: an exact 3-hour rules difference keeps every time on its date, first import and recovery (Casey, 1 Dec 2018)", () => {
  // Codex's case: Antarctica/Casey on 1 December 2018, the browser on older rules (+08:00), the host
  // on +11:00. Fixed zones stand in for the two rule sets.
  const browser = "Etc/GMT-8";
  const host = "Etc/GMT-11";
  const date = "2018-12-01";
  const hostDate = (instant: string) => localDateOf(Date.parse(instant), host);
  // A first import's times run 09:00:01 … 20:59:59 at +08:00: 12:00:01 … 23:59:59 at +11:00.
  for (const k of [1, MAX_ORDER - 1, MAX_ORDER]) assert.equal(hostDate(timeOf(date, k, browser)!.instant), date, `k = ${k}`);
  assert.equal(timeOf(date, MAX_ORDER, browser)!.date, "2018-12-01T20:59:59+08:00");
  // One second later, 21:00:00 +08:00, would be midnight at +11:00: the next date.
  assert.equal(hostDate("2018-12-01T13:00:00Z"), "2018-12-02");
  // The other way round (browser +11:00, host +08:00), 09:00:01 is 06:00:01: still the date.
  assert.equal(localDateOf(Date.parse(timeOf(date, 1, host)!.instant), browser), date);
  // A whole drop planned with the browser's rules: every row on its date under the host's.
  const st = oneDay(date, [buy(ETF, date, "1")], [deposit(date, "10", "10"), buyRow(ETF, date, "-1", "9")]);
  const a = analyse(emptyFake(), st, LISTINGS, browser).analysis;
  assert.deepEqual(a.refusals, []);
  for (const p of a.plan) assert.equal(hostDate(p.instant), date);
  // Recovery: order 1 saved at the host's +11:00 (09:00:01 +11:00 is 22:00:01Z the day before),
  // the day's last slot missing; it's retimed at that offset, 20:59:59 +11:00, still the date. And
  // saved at the browser's own +08:00 time, the last slot keeps its rebuilt 20:59:59 +08:00, on the
  // date at +11:00.
  const [p1] = a.plan;
  const lastTime = timeOf(date, MAX_ORDER, browser)!;
  const last = { ...a.plan[1], order: MAX_ORDER, instant: lastTime.instant, row: { ...a.plan[1].row, date: lastTime.date } };
  for (const [savedAt, offset, utc] of [["2018-11-30T22:00:01Z", "+11:00", "2018-12-01T09:59:59Z"], ["2018-12-01T01:00:01Z", "+08:00", "2018-12-01T12:59:59Z"]]) {
    const r = recoveryTimes([p1, last], [{ ...storedFromPlan(p1, browser), instant: savedAt }], browser);
    assert.ok(r.ok, savedAt);
    assert.equal(r.plan[1].row.date, `2018-12-01T20:59:59${offset}`);
    assert.equal(payloadUtc(r.plan[1].row.date), utc);
    assert.equal(hostDate(r.plan[1].instant), date);
  }
});

test("N2: a day closing exactly on a half paisa, printed either way, re-drops the next day with either opening", () => {
  // 16/11: ₹100 deposit, a ₹10 buy with ₹0.10 STT whose exact value (₹0.095) closes the day at
  // exactly ₹89.905, which the PMS may print as 89.90 or 89.91. 17/11: a ₹9 deposit, ₹98.905, printed 98.90.
  const d1 = "2026-11-16";
  const d2 = "2026-11-17";
  const twoDays = (close: string) => ({
    ...oneDay(d1, [buy(ETF, d1, "10", { stt: D("0.1"), settlementAmount: D("10.1") })], [
      deposit(d1, "100", "100"), buyRow(ETF, d1, "-10", "90"), stt(ETF, d1, "0.1", close), deposit(d2, "9", "98.9"),
    ]),
    period: { from: d1, to: d2 },
  });
  const day2 = (opening: string) => oneDay(d2, [], [deposit(d2, "9", "98.9")], D(opening));
  for (const close of ["89.9", "89.91"]) {
    const f = afterDrops(twoDays(close));
    const key1 = iv(getKey(f, f.record!.generation, d1));
    const key2 = iv(getKey(f, f.record!.generation, d2));
    // By hand: 100 − 10 − (0.10 ± 0.005) = [89.895, 89.905], within 89.90's band, or [89.905] in 89.91's.
    assert.deepEqual(key1, close === "89.9" ? ["89.895", "89.905"] : ["89.905", "89.905"]);
    assert.deepEqual(key2, close === "89.9" ? ["98.895", "98.905"] : ["98.905", "98.905"]);
    for (const opening of ["89.9", "89.91"]) {
      const a = analyse(f, day2(opening), LISTINGS, TZ).analysis;
      assert.deepEqual(a.refusals, [], `close ${close}, opening ${opening}`);
      assert.deepEqual(iv(a.intervals[d2]), key2);
      // The exact walk still starts from the overlap with the opening's band.
      assert.deepEqual(iv(a.interval!.from), close === "89.9" && opening === "89.9" ? ["89.895", "89.905"] : ["89.905", "89.905"]);
    }
    // An opening that doesn't overlap the stored interval is still refused.
    assert.deepEqual(codes(f, day2("89.92")), ["opening-balance"]);
  }
});

test("Codex 3: commit's history check covers saved rows: an all-saved recovery whose rows move before history", () => {
  const f = gooseCommitted();
  const d = analyse(f, s11d(), LISTINGS, GOOSE).analysis;
  assert.deepEqual(d.refusals, []);
  const nov1 = d.plan.filter((p) => p.localDate === "2009-11-01");
  const ids = nov1.map((p) => p.row.sourceRecordId).sort();
  // Both 1 November rows saved at their planned times (after history), then a crash.
  const g = cloneFake(f);
  importInto(g, d, nov1.map((p) => storedFromPlan(p, GOOSE)), { crash: true });
  const r = analyse(g, s11d(), LISTINGS, GOOSE).analysis;
  assert.deepEqual([r.refusals, r.toSend], [[], []]);
  // During the wait both move before the committed 31 October rows, keeping their date and order.
  const moved = g.activities.map((x) => {
    const p = nov1.find((q) => q.row.sourceRecordId === x.recordId);
    return p ? { ...x, instant: `2009-11-01T03:00:0${p.order}Z` } : x;
  });
  const back = commitPinned(r, g.record!, moved);
  assert.ok(!back.ok);
  assert.deepEqual([...back.historyOrder].sort(), ids);
  assert.deepEqual(back.differing, []);
});

test("Codex 4: replay dates are the zone's local dates, not the UTC date of the instant (s01, Pacific/Kiritimati)", () => {
  const tz = "Pacific/Kiritimati";
  const a = analyse(emptyFake(), S01(), LISTINGS, tz).analysis;
  assert.deepEqual(a.refusals, []);
  const rebuilt = a.replay.filter((x) => x.origin === "rebuilt");
  const dateOf = new Map(a.plan.map((p) => [p.row.sourceRecordId, p.localDate]));
  assert.ok(rebuilt.length > 0);
  for (const x of rebuilt) assert.equal(x.localDate, dateOf.get(x.recordId), x.recordId);
  // 16 November at 09:00 +14:00 is 15 November in UTC.
  const first = rebuilt.find((x) => x.localDate === "2026-11-16")!;
  assert.equal(first.instant.slice(0, 10), "2026-11-15");
});

test("Codex 5: a −00:30 offset is negative: as an instant, and as a recovery's emitted time (s01, UTC)", () => {
  assert.equal(canonicalSeconds(instantSeconds("2026-11-16T09:00:02-00:30")!), "2026-11-16T09:30:02Z");
  assert.equal(canonicalSeconds(instantSeconds("2026-11-16T09:00:02+00:30")!), "2026-11-16T08:30:02Z");
  assert.equal(offsetText(-1800), "-00:30");
  // The first row saved half an hour late, at 09:30:01Z: the next goes out at 09:00:02 −00:30.
  const { f } = crashedIn("UTC", (d, k) => d === "2026-11-16" && k === 1, () => "2026-11-16T09:30:01Z");
  const a = recoverIn(f, "UTC");
  assert.deepEqual(a.refusals, []);
  const p = a.plan.find((x) => x.localDate === "2026-11-16" && x.order === 2)!;
  assert.equal(p.row.date, "2026-11-16T09:00:02-00:30");
  assert.equal(payloadUtc(p.row.date), "2026-11-16T09:30:02Z");
});

test("agy 1, Codex 7: the gates come in order, before any interval is read: period, then generation, then Forget, then the build", () => {
  const f = afterS01();
  f.record = { ...f.record!, generation: "abc=", forgetting: true };
  const failed = build(S01(), {}, TZ);
  assert.ok(failed.problems.length > 0);
  // A bad generation, `forgetting` and a failed build: the generation.
  reads.intervals = 0;
  reads.getKey = 0;
  const stored = view(f);
  const a = analyseDrop({ statement: S01(), built: failed, stored, listings: {}, salt: SALT, timezoneNow: TZ });
  assert.deepEqual(a.refusals, [{ code: "generation", check: "C3" }]);
  assert.deepEqual([reads.intervals, reads.getKey], [0, 0]);
  // An out-of-range period as well: the period first.
  const old = redate(S01(), { "2026-11-16": "1989-11-16", "2026-11-17": "1989-11-17", "2026-11-18": "1989-11-18", "2026-11-19": "1989-11-19" });
  const none: BuildResult = { activities: [], trades: [], dayCounts: {}, timezone: TZ, problems: [] };
  const b = analyseDrop({ statement: old, built: none, stored: view(f), listings: {}, salt: SALT, timezoneNow: TZ });
  assert.deepEqual(b.refusals.map((r) => r.code), ["period-out-of-range"]);
  assert.deepEqual([reads.intervals, reads.getKey], [0, 0]);
  // A good generation with `forgetting` and a failed build: Forget.
  f.record = { ...f.record!, generation: "G1" };
  const c = analyseDrop({ statement: S01(), built: failed, stored: view(f), listings: {}, salt: SALT, timezoneNow: TZ });
  assert.deepEqual(c.refusals, [{ code: "forgetting", check: "forget" }]);
  assert.deepEqual([reads.intervals, reads.getKey], [0, 0]);
});

test("Codex 8: recordBytes on an append counts the record's own generation, `to`, digest and history's dates", () => {
  const f = afterS01();
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const r = f.record!;
  const dates = [...new Set([...r.intervalDates, ...Object.keys(a.intervals)])].sort();
  assert.ok(dates.length > Object.keys(a.intervals).length);
  const expected = storagePayloadBytes(`account:${"a".repeat(120)}`, JSON.stringify({
    fingerprint: r.fingerprint, timezone: r.timezone, generation: r.generation, to: r.to, digest: r.digest,
    intervalDays: encodeDays(dates), batch: markedBatch(a), forgetting: true,
  }));
  assert.equal(a.recordBytes, expected);
});

/** One-day ETF buys at `prices` (in Transaction Statement order) against −`printed` Buy rows, balances from `cash` row by row after a ₹`start` deposit. */
function walked(start: string, prices: string[], rows: [string, string][]): Statement {
  let exact = D(start);
  return oneDay("2026-11-16", prices.map((p) => buy(ETF, "2026-11-16", p)), [
    deposit("2026-11-16", start, start),
    ...rows.map(([printed, cash]) => {
      exact = exact.sub(D(cash));
      return buyRow(ETF, "2026-11-16", "-" + printed, exact.round(2).toString());
    }),
  ]);
}

test("Codex 9: the matcher keys row classes exactly: rows in lists [1, 23] and [1, 2, 3] stay apart", () => {
  // List IDs follow leg order. A ₹5 buy (list 0), then ₹1.005 (list 1: −1.00, −1.01, −1.01),
  // ₹1.01 (list 2: −1.01, −1.01), ₹1.015 (list 3: −1.01, −1.01, −1.02), 19 more single-row buys
  // (lists 4–22), ₹0.995 (list 23: −0.99, −1.00) and ₹0.99 (list 24: −0.99). The −1.00 row is in
  // lists [1, 23], each −1.01 row in [1, 2, 3]: keyed without a separator, both are "123".
  const fill = (i: number) => String(5 + i);
  const prices = [fill(0), "1.005", "1.01", "1.015", ...Array.from({ length: 19 }, (_, i) => fill(i + 1)), "0.995", "0.99"];
  // Bank Book: −0.99 (₹0.99), −1.00 (₹0.995), −1.01 (₹1.005), −1.01 (₹1.01), −1.02 (₹1.015), then the ₹5–₹24 rows.
  const st = walked("400", prices, [["0.99", "0.99"], ["1", "0.995"], ["1.01", "1.005"], ["1.01", "1.01"], ["1.02", "1.015"], ...Array.from({ length: 20 }, (_, i): [string, string] => [fill(i), fill(i)])]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  // ₹1.005 tries −1.00 first, which ₹0.995 needs (₹0.99 holds −0.99): that class fails, and the
  // next row, −1.01, is another class. (Buy rows 1–5 are the ambiguous ones; ₹5's is the 6th.)
  assert.deepEqual(assignment(a, st).slice(0, 4), [6, 3, 4, 5]);
  assert.deepEqual(assignment(a, st).slice(-2), [2, 1]);
});

test("Codex 10: an initial augment that fails doesn't stop the others: only the ₹2 leg and the −3.00 row are unmatched", () => {
  const st = tenRupees(["2", "1.015", "1.005", "1.005"], [["1.01", "8.99"], ["1", "7.99"], ["1.02", "6.97"], ["3", "3.97"]]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["unpaired-ledger"]);
  assert.deepEqual(a.pairing.unpairedLegs.map((l) => a.pairing.due[l.due].amount.toString()), ["2"]);
  assert.deepEqual(a.pairing.unpairedRows.map((r) => st.ledger[r].buySell.toString()), ["-3"]);
});

/** A ₹20 deposit, then ETF buys against Buy rows (printed debit, balance), for the work cutoffs. */
const twenty = (prices: string[], rows: [string, string][]) =>
  oneDay("2026-11-16", prices.map((p) => buy(ETF, "2026-11-16", p)), [deposit("2026-11-16", "20", "20"), ...rows.map(([a, b]) => buyRow(ETF, "2026-11-16", "-" + a, b))]);

test("Codex 11: three work cutoffs: repair re-matches every freed leg, in order, and a leg remembers every failed row class", () => {
  const empty: StoredState = { activities: [], intervals: {} };
  const cutoff = (st: Statement, units: number) => {
    const built = build(st, LISTINGS, TZ);
    const at = (b: number) => pairSettlements(st, built, empty, walkChecker(st, empty, true), b);
    assert.deepEqual([at(units).eligible, at(units).searchWork], [true, units]);
    assert.deepEqual([at(units - 1).eligible, at(units - 1).workExhausted], [false, true]);
    assert.deepEqual(analyse(emptyFake(), st, LISTINGS, TZ).analysis.refusals, []);
  };
  // Found by a search over small random drops (made-up figures); each cutoff moves under one
  // mutation (round 10; re-measured in round 13, when skipped rows began to be charged). A freed
  // interchangeable leg left out of repair: 200 units (round 14, probes charged).
  cutoff(twenty(["1.004", "0.999", "1.001", "1.004", "1.004"], [["1", "19"], ["1", "17.99"], ["1", "16.99"], ["1", "15.99"], ["1", "14.99"]]), 200);
  // The freed legs repaired in reverse: 831.
  cutoff(twenty(["1.001", "1", "1", "1.006", "1.001", "0.999"], [["1", "19"], ["1.01", "17.99"], ["1", "17"], ["1", "15.99"], ["1", "14.99"], ["1", "13.99"]]), 831);
  // Only a leg's first failed row class remembered: 4,458.
  cutoff(twenty(["1.005", "1.005", "1.001", "1.006", "0.999", "1.005", "0.995", "1.02", "1.005"], [
    ["1.02", "18.98"], ["1", "17.98"], ["1.01", "16.98"], ["1.01", "15.97"], ["1.01", "14.97"], ["1", "13.96"], ["1", "12.96"], ["1", "11.96"], ["1", "10.96"],
  ]), 4458);
});

test("Codex 12: an empty walk reports no key differences for dates it never reached", () => {
  const f = afterS01();
  const st = S01();
  // The last 16/11 row's balance off by ₹1: the walk empties there.
  const r = st.ledger.map((x) => x.setDate).lastIndexOf("2026-11-16");
  const broken = { ...st, ledger: st.ledger.map((x, j) => (j === r ? { ...x, balance: x.balance.add(D("1")) } : x)) };
  const w = analyse(f, broken, LISTINGS, TZ).analysis.interval!;
  assert.equal(w.empty!.row, r);
  assert.deepEqual([w.storedDiffers, w.missingKeys, Object.keys(w.byDate)], [[], [], []]);
});

test("Codex 12: a DRAFT row after the checkpoint is named in C11's after-`to` lists, as well as by C3", () => {
  const f = afterS01();
  const draft: StoredActivity = { recordId: "ws1:draft-after", activityType: "DEPOSIT", instant: "2026-11-20T03:30:01Z", localDate: "2026-11-20", amount: D("1"), fee: D("0"), tax: D("0"), currency: "INR", status: "DRAFT" };
  f.activities.push(draft);
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.ok(a.refusals.some((x) => x.code === "not-posted"));
  assert.deepEqual([a.overlap.afterTo, a.overlap.afterToUnexplained], [["ws1:draft-after"], ["ws1:draft-after"]]);
});

// ---------------------------------------------------------------------------------------------------
// Round 11: P1 (the stored key per date), P2 (recovery's margin), Codex 3–14

test("P1: two exports that list one day's deposits in a different order store the same key, and re-drop each other", () => {
  // 16/11 closes at exactly ₹89.905 (a ₹10 buy with ₹0.10 STT, exact ₹0.095), printed 89.90 (half-even).
  // 17/11: deposits of ₹0.01 and ₹0.02 either side of a ₹1.002 buy (−1.00), in either order; both close at ₹88.933, 88.93.
  const d1 = "2026-11-16";
  const d2 = "2026-11-17";
  const exportOf = (first: string, second: string, balances: [string, string, string]) => ({
    ...oneDay(d1, [buy(ETF, d1, "10", { stt: D("0.1"), settlementAmount: D("10.1") }), buy(ETF, d2, "1.002")], [
      deposit(d1, "100", "100"), buyRow(ETF, d1, "-10", "90"), stt(ETF, d1, "0.1", "89.9"),
      deposit(d2, first, balances[0]), buyRow(ETF, d2, "-1", balances[1]), deposit(d2, second, balances[2]),
    ]),
    period: { from: d1, to: d2 },
  });
  // Half-even: 89.915 → 89.92, 88.913 → 88.91; 89.925 → 89.92, 88.923 → 88.92.
  const a = exportOf("0.01", "0.02", ["89.92", "88.91", "88.93"]);
  const b = exportOf("0.02", "0.01", ["89.92", "88.92", "88.93"]);
  for (const [x, y] of [[a, b], [b, a]]) {
    const f = afterDrops(x);
    // By hand: [89.895, 89.905] + 0.01 + 0.02, then the buy from its exact −1.002 to its printed
    // −1.00: [88.923, 88.935] ∩ [88.925, 88.935].
    assert.deepEqual(iv(getKey(f, f.record!.generation, d2)), ["88.925", "88.935"]);
    const again = analyse(f, y, LISTINGS, TZ).analysis;
    assert.deepEqual(again.refusals, []);
    assert.deepEqual(again.toSend, []);
    assert.deepEqual(iv(again.intervals[d2]), ["88.925", "88.935"]);
  }
});

test("P2: recovery's retimed rows keep the day's 3-hour margin: 03:00:00 … 20:59:59 in the pinned zone (UTC)", () => {
  // n ₹1 deposits on 16/11 (made up); the first saved, then moved during the wait. Order k goes out
  // at the saved instant + (k − 1) seconds.
  const day = (n: number) => oneDay("2026-11-16", [], Array.from({ length: n }, (_, k) => deposit("2026-11-16", "1", String(k + 1))));
  const at = (n: number, savedAt: string) => {
    const st = day(n);
    const { f } = crashedWith(st, "UTC", (d, k) => k === 1, () => savedAt);
    return analyse(f, st, LISTINGS, "UTC").analysis;
  };
  // Codex's case: saved at 20:59:01, the offset is −11:59; with 70 rows, order 60 goes out at 21:00:00.
  assert.deepEqual(noRows(at(70, "2026-11-16T20:59:01Z").refusals), [{ code: "recovery-times", check: "C11", dates: ["2026-11-16"] }]);
  // With 59, the last goes out at 20:59:59, the window's end: accepted.
  const edge = at(59, "2026-11-16T20:59:01Z");
  assert.deepEqual(edge.refusals, []);
  assert.equal(edge.plan.find((p) => p.order === 59)!.row.date, "2026-11-16T09:00:59-11:59");
  assert.equal(payloadUtc(edge.plan.find((p) => p.order === 59)!.row.date), "2026-11-16T20:59:59Z");
  // Early: saved at 02:59:01 (+06:01), order 2 would go out at 02:59:02: refused. At 03:00:01 (+06:00), 03:00:02: accepted.
  assert.deepEqual(at(3, "2026-11-16T02:59:01Z").refusals.map((r) => r.code), ["recovery-times"]);
  const early = at(3, "2026-11-16T03:00:01Z");
  assert.deepEqual(early.refusals, []);
  assert.equal(payloadUtc(early.plan.find((p) => p.order === 2)!.row.date), "2026-11-16T03:00:02Z");
  // The exact 03:00:00 edge, on recoveryTimes itself: orders 60 (missing) and 61 (saved at
  // 03:00:01, so +06:01): 60 goes out at exactly 03:00:00, accepted.
  const two = analyse(emptyFake(), day(2), LISTINGS, "UTC").analysis.plan;
  const at60 = (p: (typeof two)[number], k: number) => {
    const t = timeOf("2026-11-16", k, "UTC")!;
    return { ...p, order: k, instant: t.instant, row: { ...p.row, date: t.date } };
  };
  const [sixty, sixtyOne] = [at60(two[0], 60), at60(two[1], 61)];
  const r60 = recoveryTimes([sixty, sixtyOne], [{ ...storedFromPlan(sixtyOne, "UTC"), instant: "2026-11-16T03:00:01Z" }], "UTC");
  assert.ok(r60.ok);
  assert.equal(payloadUtc(r60.plan[0].row.date), "2026-11-16T03:00:00Z");
  // The window, read in the pinned zone with today's rules.
  assert.deepEqual(RETIMED_WINDOW, { from: 10_800, to: 75_599 });
  assert.equal(localSecondsOf(Date.parse("2026-11-16T20:59:59Z"), "UTC"), 75_599);
  assert.equal(localSecondsOf(Date.parse("2026-11-16T20:59:59Z"), "Asia/Kolkata"), 2 * 3600 + 29 * 60 + 59);
});

test("Codex 3: the checker tracks changed Buy/Sell rows only, not STT rows: 31 units, refused at 30", () => {
  // Found by a search over small random drops (made up): ₹1.006, ₹1.004 and a ₹0.995 buy with
  // ₹0.01 STT (exact ₹0.006), after a ₹20 and a ₹1 deposit. Tracking the STT row's leg as a changed
  // row would start a walk at the last row, one unit more.
  const d = "2026-11-16";
  const st = oneDay(d, [buy(ETF, d, "1.006"), buy(ETF, d, "1.004"), buy(ETF, d, "0.995", { stt: D("0.01"), settlementAmount: D("1.005") })], [
    deposit(d, "20", "20"), deposit(d, "1", "21"), buyRow(ETF, d, "-1", "20"), buyRow(ETF, d, "-1.01", "19"), buyRow(ETF, d, "-1", "18"), stt(ETF, d, "0.01", "17.99"),
  ]);
  const empty: StoredState = { activities: [], intervals: {} };
  const built = build(st, LISTINGS, TZ);
  const at = (b: number) => pairSettlements(st, built, empty, walkChecker(st, empty, true), b);
  assert.deepEqual([at(31).eligible, at(31).searchWork, at(30).eligible, at(30).workExhausted], [true, 31, false, true]);
  assert.deepEqual(analyse(emptyFake(), st, LISTINGS, TZ).analysis.refusals, []);
});

const KIRI = "Pacific/Kiritimati";
/** s01 committed in `tz`. */
function afterS01In(tz: string): Fake {
  const f = emptyFake();
  const a = analyse(f, S01(), LISTINGS, tz).analysis;
  assert.deepEqual(a.refusals, []);
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i], tz)));
  return f;
}

test("Codex 4: the digest takes committed rows by local date: a saved 20/11 rounding is 19/11 in UTC (Kiritimati)", () => {
  const f = afterS01In(KIRI);
  const s03 = analyse(f, S03(), LISTINGS, KIRI).analysis;
  assert.deepEqual(s03.refusals, []);
  const rounding = s03.plan.find((p) => p.role === "rounding" && p.localDate === "2026-11-20")!;
  // 09:00 + k on 20/11 at +14:00 is 19/11 in UTC.
  assert.equal(rounding.instant.slice(0, 10), "2026-11-19");
  const digest = f.record!.digest;
  importInto(f, s03, [storedFromPlan(rounding, KIRI)], { crash: true });
  assert.equal(digestOf(f.activities, "2026-11-19"), digest);
  assert.deepEqual(analyse(f, S03(), LISTINGS, KIRI).analysis.refusals, []);
});

test("Codex 5: carry-ins are taken by local date: s02 over s01 in Kiritimati has none, and passes", () => {
  const f = afterS01In(KIRI);
  const a = analyse(f, S02(), LISTINGS, KIRI).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(a.pairing.carryIns, []);
});

test("Codex 6: earlier pending trades are taken by local date: a 19/11-only re-drop in Kiritimati has the rebuilt two", () => {
  const f = afterS01In(KIRI);
  const s = S01();
  const day = "2026-11-19";
  const st: Statement = {
    ...s, period: { from: day, to: day }, openingBalance: s.ledger.filter((r) => r.setDate === "2026-11-18").at(-1)!.balance,
    trades: s.trades.filter((t) => t.tradeDate === day), ledger: s.ledger.filter((r) => r.setDate === day), capitalFlows: (s.capitalFlows ?? []).filter((c) => c.setDate === day),
  };
  const a = analyse(f, st, LISTINGS, KIRI).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(a.pendingAtTo.map((p) => p.origin), ["drop", "drop"]);
});

test("Codex 7: the plan hash uses local dates: s01 under +10:00 and +08:00 rules hashes the same", () => {
  // Fixed zones stand in for two rule sets of one zone: each row keeps its local date and order,
  // and the early rows cross UTC midnight under +10:00 (09:00:01 is 23:00:01 the day before).
  const ten = analyse(emptyFake(), S01(), LISTINGS, "Etc/GMT-10").analysis;
  const eight = analyse(emptyFake(), S01(), LISTINGS, "Etc/GMT-8").analysis;
  assert.equal(ten.plan[0].instant.slice(0, 10), "2026-11-15");
  assert.equal(ten.planHash, eight.planHash);
  // A batch crashed under the first rules recovers under the second (the record's zone renamed to
  // stand for the new rules).
  const { f } = crashedIn("Etc/GMT-10", (d, k) => d === "2026-11-16" && k <= 2);
  f.record = { ...f.record!, timezone: "Etc/GMT-8" };
  const r = analyse(f, S01(), LISTINGS, "Etc/GMT-8").analysis;
  assert.deepEqual(r.refusals, []);
  assert.equal(r.batch.kind, "recovery");
});

test("Codex 8: commit's fresh rows are taken by local date: Casey 2010, 5 March rows read back on 4 March in UTC", () => {
  const casey = "Antarctica/Casey";
  const march = { "2026-11-16": "2010-03-04", "2026-11-17": "2010-03-05" };
  const c = redate(S11C(), march);
  const d = redate(S11D(), march);
  const f = emptyFake();
  const first = analyse(f, c, LISTINGS, casey).analysis;
  assert.deepEqual(first.refusals, []);
  importInto(f, first, first.toSend.map((i) => storedFromPlan(first.plan[i], casey)));
  // 4 March's last two rows (orders 4 and 5) moved into the repeated hour: 23:00:04 and 23:00:05 at +08:00.
  for (const k of [4, 5]) edit(f, (x) => x.recordId === first.plan.find((p) => p.order === k)!.row.sourceRecordId, { instant: `2010-03-04T15:00:0${k}Z` });
  rehash(f);
  const a = analyse(f, d, LISTINGS, casey).analysis;
  assert.deepEqual(a.refusals, []);
  const sent = a.toSend.map((i) => storedFromPlan(a.plan[i], casey));
  // Read back at 00:00:0k +11:00 on 5 March: 13:00:0kZ on 4 March, before the committed lot.
  const moved = sent.map((x) => {
    const p = a.plan.find((q) => q.row.sourceRecordId === x.recordId)!;
    return { ...x, instant: `2010-03-04T13:00:0${p.order}Z` };
  });
  for (const x of moved) assert.equal(localDateOf(Date.parse(x.instant), casey), "2010-03-05");
  const back = commitPinned(a, recordWithBatch(a, f.record, "G6"), [...f.activities, ...moved]);
  assert.ok(!back.ok);
  assert.deepEqual([...back.historyOrder].sort(), moved.map((x) => x.recordId).sort());
});

test("Codex 9: instants either side of 1,000,000,000 s order by value, in C11 and in replay ranks (Asia/Taipei)", () => {
  const tz = "Asia/Taipei";
  const date = "2001-09-09";
  const st = oneDay(date, [], [deposit(date, "1", "1"), deposit(date, "1", "2")]);
  const a = analyse(emptyFake(), st, LISTINGS, tz).analysis;
  assert.deepEqual(a.refusals, []);
  // 01:46:39Z is 999,999,999 s, 01:46:40Z 1,000,000,000 s: as text they sort the other way.
  const [p1, p2] = a.plan;
  const stored = [{ ...storedFromPlan(p2, tz), instant: "2001-09-09T01:46:40Z" }, { ...storedFromPlan(p1, tz), instant: "2001-09-09T01:46:39Z" }];
  assert.equal(compareInstants(stored[1].instant, stored[0].instant), -1);
  assert.deepEqual(compareRows(a.plan, [{ s: stored[0], i: 1 }, { s: stored[1], i: 0 }]), []);
  const ranks = dayRanks(stored);
  assert.deepEqual([ranks.get(stored[1]), ranks.get(stored[0])], [1, 2]);
  const replay = replaySet([], build(st, LISTINGS, tz), stored, "2001-09-10", "2001-09-10", LISTINGS);
  assert.deepEqual(replay.map((x) => x.recordId), [p1.row.sourceRecordId, p2.row.sourceRecordId]);
});

test("Codex 11: a one-character generation round-trips; a bitmap with non-zero padding bits isn't canonical", () => {
  const r: AccountRecord = { fingerprint: "f", timezone: TZ, generation: "g", to: null, digest: "d", intervalDates: ["1990-01-01"] };
  assert.deepEqual(parseRecord(serializeRecord(r)), r);
  // "AR==" decodes to the same byte as "AQ==" (1 January 1990), but btoa writes "AQ==".
  assert.equal(encodeDays(["1990-01-01"]), "AQ==");
  assert.equal(decodeDays("AR=="), undefined);
});

test("Codex 12: the plan hash keeps a listing symbol's case; a stored batch hash must match exactly", () => {
  const isin = "INF000Z01018";
  const mixed: Listings = { ...LISTINGS, [isin]: { ...LISTINGS[isin], symbol: "ExEtf" } };
  const a = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  const b = analyse(emptyFake(), S01(), mixed, TZ).analysis;
  assert.notEqual(a.planHash, b.planHash);
  const record: AccountRecord = { fingerprint: "f", timezone: TZ, generation: "G1", to: null, digest: "d", intervalDates: [], batch: { from: a.from, to: a.to, planHash: a.planHash.toUpperCase() } };
  assert.equal(batchStatus(record, a.from, a.to, a.planHash).kind, "other");
  assert.equal(batchStatus({ ...record, batch: { ...record.batch!, planHash: a.planHash } }, a.from, a.to, a.planHash).kind, "recovery");
});

test("Codex 13: a DRAFT row after the drop's `to` is in both status diagnostics, and an existing DRAFT row isn't sent again", () => {
  const { a, record, after } = s03Commit();
  const later: StoredActivity = { ...after[after.length - 1], recordId: "ws1:later-draft", localDate: "2026-11-27", instant: "2026-11-27T03:30:01Z", status: "DRAFT" };
  const r = commitPinned(a, record, [...after, later]);
  assert.ok(!r.ok);
  assert.deepEqual([r.notPosted, r.extras], [["ws1:later-draft"], ["ws1:later-draft"]]);
  const f = afterS01();
  f.activities.push(later);
  const b = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.deepEqual(b.refusals.find((x) => x.code === "not-posted"), { code: "not-posted", check: "C3", recordIds: ["ws1:later-draft"] });
  // A crashed first import whose one saved row came back DRAFT: refused, and that row isn't in the send list.
  const { f: g, first } = crashedIn(TZ, (d, k) => d === "2026-11-16" && k === 1);
  g.activities = g.activities.map((x) => ({ ...x, status: "DRAFT" }));
  const c = recoverIn(g, TZ);
  assert.ok(c.refusals.some((x) => x.code === "not-posted"));
  const savedId = g.activities[0].recordId;
  assert.deepEqual(c.alreadyImported.map((i) => c.plan[i].row.sourceRecordId), [savedId]);
  assert.equal(c.toSend.length, first.toSend.length - 1);
  assert.ok(!c.toSend.some((i) => c.plan[i].row.sourceRecordId === savedId));
});

// ---------------------------------------------------------------------------------------------------
// Round 12: Q1 (saved rows keep the margin), Codex 2–11, agy 1

test("Q1: every saved row of an unfinished batch keeps the day's margin, before recovery sends anything and on read-back (UTC)", () => {
  // 16/11: three ₹1 deposits; 17/11: one (made up). The 16/11 rows are saved, the last then moved to
  // 21:00:00Z, still 16/11 under the browser's rules but past the margin.
  const d1 = "2026-11-16";
  const d2 = "2026-11-17";
  const st: Statement = { ...oneDay(d1, [], [deposit(d1, "1", "1"), deposit(d1, "1", "2"), deposit(d1, "1", "3"), deposit(d2, "1", "4")]), period: { from: d1, to: d2 } };
  const crashed = (both: boolean, lastAt: string) => crashedWith(st, "UTC", (d) => both || d === d1, (x) => (x.instant === "2026-11-16T09:00:03+00:00" ? lastAt : x.instant));
  for (const both of [false, true]) {
    // Partly saved (17/11 still to send) or fully saved: refused before anything is sent.
    const { f } = crashed(both, "2026-11-16T21:00:00Z");
    const a = analyse(f, st, LISTINGS, "UTC").analysis;
    assert.deepEqual(noRows(a.refusals), [{ code: "recovery-times", check: "C11", dates: [d1] }], `both ${both}`);
    // At 20:59:59 it's accepted.
    const { f: g } = crashed(both, "2026-11-16T20:59:59Z");
    assert.deepEqual(analyse(g, st, LISTINGS, "UTC").analysis.refusals, [], `both ${both}`);
  }
  // On read-back: planned and sent in order, then the last 16/11 row found at 21:00:00Z.
  const f = emptyFake();
  const a = analyse(f, st, LISTINGS, "UTC").analysis;
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i], "UTC"));
  const record = recordWithBatch(a, undefined, "G1");
  assert.ok(commitPinned(a, record, rows).ok);
  const lastId = a.plan.find((p) => p.localDate === d1 && p.order === 3)!.row.sourceRecordId;
  const back = commitPinned(a, record, rows.map((x) => (x.recordId === lastId ? { ...x, instant: "2026-11-16T21:00:00Z" } : x)));
  assert.ok(!back.ok);
  assert.deepEqual([back.outsideMargin, back.differing, back.historyOrder], [[lastId], [], []]);
  // And the helper itself.
  assert.equal(inMargin("2026-11-16T20:59:59Z", d1, "UTC"), true);
  assert.equal(inMargin("2026-11-16T21:00:00Z", d1, "UTC"), false);
  assert.equal(inMargin("2026-11-16T02:59:59Z", d1, "UTC"), false);
  assert.equal(inMargin("2026-11-16T03:00:00Z", d1, "UTC"), true);
  assert.equal(inMargin("2026-11-17T03:00:00Z", d1, "UTC"), false);
  assert.equal(inMargin("not a time", d1, "UTC"), false);
});

test("Codex 2: the backward feasible set keeps its upper bound: the third matching is accepted", () => {
  // A ₹100 deposit, a ₹10 buy with ₹0.10 STT, then buys of ₹1.005, ₹0.995, ₹0.995 on three −1.00
  // rows, ₹2.001 on −2.00 and ₹3.003 on −3.00 (made up, after Codex).
  const d = "2026-11-16";
  const st = oneDay(d, [buy(ETF, d, "10", { stt: D("0.1"), settlementAmount: D("10.1") }), ...["1.005", "0.995", "0.995", "2.001", "3.003"].map((p) => buy(ETF, d, p))], [
    deposit(d, "100", "100"), buyRow(ETF, d, "-10", "90"), stt(ETF, d, "0.1", "89.9"),
    buyRow(ETF, d, "-1", "88.91"), buyRow(ETF, d, "-1", "87.91"), buyRow(ETF, d, "-1", "86.91"), buyRow(ETF, d, "-2", "84.91"), buyRow(ETF, d, "-3", "81.9"),
  ]);
  // The drop passes on the printed walk; the exact search is the case.
  assert.deepEqual(analyse(emptyFake(), st, LISTINGS, TZ).analysis.refusals, []);
  const a = { pairing: exactSearch(st) };
  assert.ok(a.pairing.eligible);
  assert.equal(a.pairing.matchingsChecked, 3);
  // The ₹10 buy, then ₹1.005 on the third −1.00 row, the ₹0.995s on the first two.
  assert.deepEqual(assignment(a, st), [1, 4, 2, 3, 5, 6]);
});

test("Codex 3: a stored BUY with no asset ID is unresolved, whatever the resolution map has", () => {
  const isin = "INF000Z01018";
  const { assetId: _, ...noAsset } = LISTINGS[isin];
  const unresolved: Listings = { ...LISTINGS, [isin]: noAsset };
  const a = analyse(emptyFake(), S01(), unresolved, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const etf = a.plan.find((p) => p.role === "trade" && a.isinOf[p.row.sourceRecordId] === isin)!;
  // Every ETF trade stored with the resolved asset except this one, stored with none.
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i])).map((x) => (a.isinOf[x.recordId] === isin && x.recordId !== etf.row.sourceRecordId ? { ...x, assetId: LISTINGS[isin].assetId } : x));
  assert.equal(rows.find((x) => x.recordId === etf.row.sourceRecordId)!.assetId, undefined);
  const r = commitPinned(a, recordWithBatch(a, undefined, "G1"), rows, LISTINGS);
  assert.ok(!r.ok);
  assert.deepEqual(r.unresolvedAssets, [etf.row.sourceRecordId]);
});

test("Codex 4: replay's upper bound is the trade date: s01's pending sales and their STT replay, cash ₹8,000.1165", () => {
  const a = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  // S1 and S2 (traded 19/11, settling 20/11), with their settlement dates, and every 19/11 FEE.
  const sells = a.replay.filter((x) => x.localDate === "2026-11-19" && x.type === "SELL");
  assert.deepEqual(sells.map((x) => x.settlementDate), ["2026-11-20", "2026-11-20"]);
  assert.equal(a.replay.filter((x) => x.localDate === "2026-11-19" && x.type === "FEE").length, 4);
  assert.equal(a.replay.reduce((t, x) => t.add(x.cash), D("0")).toString(), "8000.1165");
});

test("Codex 5: a rounding of ₹0.0000001 is written exactly, and replays", () => {
  // A ₹100 deposit, then 0.001 units at ₹10.0001 (₹0.0100001) printed −0.01: the close 99.99 needs
  // a CREDIT of 99.99 − 99.9899999 = 0.0000001.
  const d = "2026-11-16";
  const st = oneDay(d, [buy(ETF, d, "10.0001", { quantity: D("0.001"), settlementAmount: D("0.0100001") })], [deposit(d, "100", "100"), buyRow(ETF, d, "-0.01", "99.99")]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const rounding = a.plan.find((p) => p.role === "rounding")!;
  assert.deepEqual([rounding.row.activityType, rounding.row.amount], ["CREDIT", "0.0000001"]);
  assert.equal(a.replay.find((x) => x.recordId === rounding.row.sourceRecordId)!.amount.toString(), "0.0000001");
});

test("Codex 6: the fingerprint keeps the client code's case: zz0001 after ZZ0001 is another client", () => {
  const f = afterS01();
  const lower = { ...S02(), clientCode: S02().clientCode.toLowerCase() };
  assert.notEqual(lower.clientCode, S02().clientCode);
  assert.deepEqual(codes(f, lower), ["client-code"]);
});

test("Codex 7: the committed side of the history check covers every row: a committed rounding as the only later row (Goose_Bay)", () => {
  // s11 c committed with only its 31 October rounding moved late, to 03:20:05Z (23:20:05 −04:00, still 31 October).
  const f = emptyFake();
  const c = analyse(f, s11c(), LISTINGS, GOOSE).analysis;
  importInto(f, c, c.toSend.map((i) => storedFromPlan(c.plan[i], GOOSE)));
  const roundingId = c.plan.find((p) => p.role === "rounding" && p.localDate === "2009-10-31")!.row.sourceRecordId;
  edit(f, (x) => x.recordId === roundingId, { instant: "2009-11-01T03:20:05Z" });
  rehash(f);
  const d = analyse(f, s11d(), LISTINGS, GOOSE).analysis;
  assert.deepEqual(d.refusals, []);
  const ids = d.plan.map((p) => p.row.sourceRecordId).sort();
  // Both 1 November rows saved at 03:00:01Z and 03:00:02Z (00:00:0k −03:00, 1 November): after every
  // committed trade, before the rounding. (Outside the day's margin too, round 12: recovery-times.)
  const g = cloneFake(f);
  importInto(g, d, d.plan.map((p) => ({ ...storedFromPlan(p, GOOSE), instant: `2009-11-01T03:00:0${p.order}Z` })), { crash: true });
  for (const x of g.activities.filter((y) => y.localDate === "2009-11-01")) assert.equal(localDateOf(Date.parse(x.instant), GOOSE), "2009-11-01");
  const r = analyse(g, s11d(), LISTINGS, GOOSE).analysis;
  const late = r.refusals.find((x) => x.code === "history-order");
  assert.ok(late && late.code === "history-order");
  assert.deepEqual([...late.recordIds].sort(), ids);
  const back = commitPinned(d, g.record!, g.activities);
  assert.ok(!back.ok);
  assert.deepEqual([...back.historyOrder].sort(), ids);
});

test("Codex 9: timezone names match by exact spelling; a stored batch of null or false is malformed", () => {
  assert.equal(timezoneMatches("Asia/kolkata", "Asia/Kolkata"), false);
  assert.equal(timezoneMatches("Asia/Kolkata", "Asia/Kolkata"), true);
  const ok = { fingerprint: "f", timezone: TZ, generation: "G1", to: null, digest: "d", intervalDays: "" };
  for (const batch of [null, false]) assert.equal(parseRecord(JSON.stringify({ ...ok, batch })), undefined, String(batch));
});

test("Codex 10: a historical duplicate ID is reported by C11 and the read-back, with the digest including it", () => {
  const f = afterS01();
  const dup = f.activities.find((x) => x.localDate === "2026-11-16")!;
  f.activities.push({ ...dup });
  rehash(f);
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.ok(!a.refusals.some((x) => x.code === "digest"));
  assert.deepEqual(a.overlap.duplicates, [dup.recordId]);
  assert.ok(a.refusals.some((x) => x.code === "overlap"));
  // s03 starts after the checkpoint: the duplicate alone makes C11 apply (step 6, round 3).
  assert.equal(a.overlap.applicable, true);
  const g = afterS01();
  const b = analyse(g, S03(), LISTINGS, TZ).analysis;
  const rows = [...g.activities, { ...g.activities.find((x) => x.localDate === "2026-11-16")! }, ...b.toSend.map((i) => storedFromPlan(b.plan[i]))];
  g.record = { ...g.record!, digest: digestOf(rows, g.record!.to) };
  const r = commitPinned(b, recordWithBatch(b, g.record, "G9"), rows);
  assert.ok(!r.ok && !r.digestChanged);
  assert.deepEqual(r.duplicates, [dup.recordId]);
});

test("Q1: the margin is the batch's, not history's: a committed row at 22:00 on an overlap day doesn't stop a recovery", () => {
  // s01 committed, its last 19/11 row since at 22:00 local (16:30Z, still last that day: older
  // imports could be late in the day). s02 (19/11–25/11) crashes after saving one row, and recovers.
  const f = afterS01();
  const day = f.activities.filter((x) => x.localDate === "2026-11-19").sort(byInstant);
  edit(f, (x) => x.recordId === day[day.length - 1].recordId, { instant: "2026-11-19T16:30:00Z" });
  rehash(f);
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  importInto(f, a, [storedFromPlan(a.plan[a.toSend[0]])], { crash: true });
  const r = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.equal(r.batch.kind, "recovery");
  assert.deepEqual(r.refusals, []);
});

// ---------------------------------------------------------------------------------------------------
// Round 13: R1 (exact instants in the margin), Codex 3–15

test("R1: the margin reads the exact second: 02:59:59.9999999 is before 03:00:00, 20:59:59.9999999 inside", () => {
  const d1 = "2026-11-16";
  assert.equal(inMargin("2026-11-16T02:59:59.9999999Z", d1, "UTC"), false);
  assert.equal(inMargin("2026-11-16T02:59:59.999999999Z", d1, "UTC"), false);
  assert.equal(inMargin("2026-11-16T03:00:00Z", d1, "UTC"), true);
  assert.equal(inMargin("2026-11-16T20:59:59.9999999Z", d1, "UTC"), true);
  assert.equal(inMargin("2026-11-16T21:00:00Z", d1, "UTC"), false);
  // Floored exactly, before 1970 too.
  assert.deepEqual([floorMs(D("1794797999.9999999")), floorMs(D("-0.5")), floorMs(D("-1"))], [1_794_797_999_000, -1000, -1000]);
  // In a recovery: s01's first 16/11 row saved at 02:59:59.999999999 (UTC), every row saved.
  const { f } = crashedIn("UTC", () => true, (a) => (a.instant === "2026-11-16T09:00:01+00:00" ? "2026-11-16T02:59:59.999999999Z" : a.instant));
  assert.deepEqual(noRows(recoverIn(f, "UTC").refusals), [{ code: "recovery-times", check: "C11", dates: ["2026-11-16"] }]);
});

/** ₹500 trillion and more: exact in Decimal, not in a float (made up; within the parser's 15 integer digits). */
const BIG = "500000000000000";
const big = (x: string) => D(BIG).add(D(x)).toString();
const minus = (a: string, b: string) => D(a).sub(D(b)).toString();
/** A one-day drop on `d`, written as CSV and read back by the parser (round 14, S4). */
const parsedDay = (d: string, trades: CsvTrade[], rows: CsvRow[], opening?: string) =>
  csvDrop({ from: d, to: d, trades, rows, ...(opening === undefined ? {} : { opening }) });
const NOV16 = "2026-11-16";
const NOV17 = "2026-11-17";

test("Codex 3: the C4 candidate band is exact at ₹500 trillion: ₹0.01 off either way is unpaired", () => {
  const dep = "900000000000000";
  for (const [price, printed] of [[big("0.01"), big("0.02")], [big("0.02"), big("0.01")]]) {
    const st = parsedDay(NOV16, [{ date: NOV16, price }], [{ kind: "dep", date: NOV16, amount: dep, balance: dep }, { kind: "buy", date: NOV16, amount: printed, balance: minus(dep, printed) }]);
    assert.deepEqual(codes(emptyFake(), st), ["unpaired-ledger"], price);
  }
});

test("Codex 4: the interval's emptiness is exact at ₹500 trillion", () => {
  // ₹500,000,000,000,001 deposited, ₹1 bought: exactly ₹500 trillion, printed ₹500 trillion and a paisa.
  const st = parsedDay(NOV16, [{ date: NOV16, price: "1" }], [{ kind: "dep", date: NOV16, amount: big("1"), balance: big("1") }, { kind: "buy", date: NOV16, amount: "1", balance: big("0.01") }]);
  assert.deepEqual(codes(emptyFake(), st), ["interval-empty"]);
});

test("Codex 5: the forward and backward comparisons are exact at ₹500 trillion: the third matching, both ways", () => {
  const thirds = (prices: string[], balances: string[]) => parsedDay(NOV16, [{ date: NOV16, price: "10", stt: "0.1" }, ...prices.map((price) => ({ date: NOV16, price }))], [
    { kind: "dep", date: NOV16, amount: big("100"), balance: big("100") }, { kind: "buy", date: NOV16, amount: "10", balance: big("90") }, { kind: "stt", date: NOV16, amount: "0.1", balance: big("89.9") },
    ...["1", "1", "1", "2", "3"].map((amount, k): CsvRow => ({ kind: "buy", date: NOV16, amount, balance: big(balances[k]) })),
  ]);
  // Round 12's case, and its reflection about the printed amounts.
  for (const st of [thirds(["1.005", "0.995", "0.995", "2.001", "3.003"], ["88.91", "87.91", "86.91", "84.91", "81.9"]), thirds(["0.995", "1.005", "1.005", "1.999", "2.997"], ["88.89", "87.89", "86.89", "84.89", "81.9"])]) {
    assert.deepEqual(analyse(emptyFake(), st, LISTINGS, TZ).analysis.refusals, []);
    const a = { pairing: exactSearch(st) };
    assert.ok(a.pairing.eligible);
    assert.equal(a.pairing.matchingsChecked, 3);
    assert.deepEqual(assignment(a, st), [1, 4, 2, 3, 5, 6]);
  }
});

test("Codex 6: stored and rebuilt keys compare exactly at ₹500 trillion: ₹0.001 on either bound differs", () => {
  // ₹500 trillion deposited, ₹1 bought: the key is exactly ₹499,999,999,999,999.
  const st = parsedDay(NOV16, [{ date: NOV16, price: "1" }], [{ kind: "dep", date: NOV16, amount: BIG, balance: BIG }, { kind: "buy", date: NOV16, amount: "1", balance: big("-1") }]);
  const f = afterDrops(st);
  const k = big("-1");
  assert.deepEqual(iv(getKey(f, f.record!.generation, NOV16)), [k, k]);
  for (const [lo, hi] of [[minus(k, "0.001"), k], [k, D(k).add(D("0.001")).toString()]]) {
    const g = cloneFake(f);
    setKey(g, g.record!.generation, NOV16, { lo: D(lo), hi: D(hi) });
    assert.deepEqual(codes(g, st), ["interval-differs"], `${lo} ${hi}`);
  }
});

/** A ₹500,000,000,000,000.01 ETF buy after a ₹900 trillion deposit (made up). */
const BIG_DEP = "900000000000000";
const BIG_CLOSE = minus(BIG_DEP, big("0.01"));
const bigBuy = (d: string) => parsedDay(d, [{ date: d, price: big("0.01") }], [{ kind: "dep", date: d, amount: BIG_DEP, balance: BIG_DEP }, { kind: "buy", date: d, amount: big("0.01"), balance: BIG_CLOSE }]);

test("Codex 7: read-back amounts compare exactly at ₹500 trillion", () => {
  const st = bigBuy(NOV16);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i]));
  const record = recordWithBatch(a, undefined, "G1");
  assert.ok(commitPinned(a, record, rows).ok);
  const b = rows.find((x) => x.activityType === "BUY")!;
  assert.equal(b.amount.toString(), big("0.01"));
  const r = commitPinned(a, record, rows.map((x) => (x === b ? { ...x, amount: D(big("0.02")) } : x)));
  assert.ok(!r.ok);
  assert.deepEqual(r.differing, [b.recordId]);
});

test("Codex 8: a historical replay amount keeps the paisa at ₹500 trillion", () => {
  const f = afterDrops(bigBuy(NOV16));
  // The successor: a small settled ₹1 buy (round 14, S4).
  const next = parsedDay(NOV17, [{ date: NOV17, price: "1" }], [{ kind: "buy", date: NOV17, amount: "1", balance: minus(BIG_CLOSE, "1") }], BIG_CLOSE);
  const a = analyse(f, next, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const b = a.replay.find((x) => x.origin === "stored" && x.type === "BUY")!;
  assert.equal(b.amount.toString(), big("0.01"));
});

test("Codex 9: every saved row is held to the margin: the first of a fully saved date, and a partly saved date's saved rows", () => {
  // Fully saved s01 (UTC), its first 16/11 row moved to 02:59:59.
  const { f } = crashedIn("UTC", () => true, (a) => (a.instant === "2026-11-16T09:00:01+00:00" ? "2026-11-16T02:59:59Z" : a.instant));
  assert.deepEqual(noRows(recoverIn(f, "UTC").refusals), [{ code: "recovery-times", check: "C11", dates: ["2026-11-16"] }]);
  // 65 deposits on 16/11, orders 1–59 saved at 02:59:01 … 02:59:59 (+06:01): 60–65 would go out at
  // 03:00:00 … 03:00:05, inside the margin; the saved rows aren't.
  const st = oneDay("2026-11-16", [], Array.from({ length: 65 }, (_, k) => deposit("2026-11-16", "1", String(k + 1))));
  const { f: g } = crashedWith(st, "UTC", (_d, k) => k <= 59, (a) => new Date(Date.parse(a.instant) - (6 * 3600 + 60) * 1000).toISOString().slice(0, 19) + "Z");
  assert.equal(g.activities.length, 59);
  const r = analyse(g, st, LISTINGS, "UTC").analysis;
  assert.deepEqual(noRows(r.refusals), [{ code: "recovery-times", check: "C11", dates: ["2026-11-16"] }]);
});

test("Codex 10: the margin check takes the batch's rows by local date, before sending and on read-back (Kiritimati)", () => {
  const f = afterS01In(KIRI);
  const d = analyse(f, S03(), LISTINGS, KIRI).analysis;
  assert.deepEqual(d.refusals, []);
  // The first 20/11 row moved to 12:59:59Z on 19/11: 02:59:59 on 20/11 locally, after history.
  const first = d.plan.find((p) => p.localDate === "2026-11-20" && p.order === 1)!;
  const moved = { ...storedFromPlan(first, KIRI), instant: "2026-11-19T12:59:59Z" };
  assert.equal(localDateOf(Date.parse(moved.instant), KIRI), "2026-11-20");
  const g = cloneFake(f);
  importInto(g, d, [moved], { crash: true });
  assert.deepEqual(noRows(analyse(g, S03(), LISTINGS, KIRI).analysis.refusals), [{ code: "recovery-times", check: "C11", dates: ["2026-11-20"] }]);
  // On read-back: everything sent, that row found at 12:59:59Z.
  const rows = d.toSend.map((i) => storedFromPlan(d.plan[i], KIRI)).map((x) => (x.recordId === first.row.sourceRecordId ? moved : x));
  const back = commitPinned(d, recordWithBatch(d, f.record, "G5"), [...f.activities, ...rows]);
  assert.ok(!back.ok);
  assert.deepEqual([back.outsideMargin, back.historyOrder], [[first.row.sourceRecordId], []]);
});

test("Codex 11: an all-saved recovery's read-back holds every row to the margin, a FEE at 21:00 included", () => {
  const { f, first } = crashedIn(TZ, () => true);
  const r = recoverIn(f, TZ);
  assert.deepEqual([r.refusals, r.toSend], [[], []]);
  const fee = first.plan.find((p) => p.localDate === "2026-11-16" && p.role === "rounding")!;
  assert.equal(fee.row.activityType, "FEE");
  // 21:00:00 in Kolkata, still last on 16/11.
  const back = commitPinned(r, f.record!, f.activities.map((x) => (x.recordId === fee.row.sourceRecordId ? { ...x, instant: "2026-11-16T15:30:00Z" } : x)));
  assert.ok(!back.ok);
  assert.deepEqual([back.outsideMargin, back.differing], [[fee.row.sourceRecordId], []]);
});

test("Codex 12, agy 2: the recovery over a committed 22:00 row commits", () => {
  const f = afterS01();
  const day = f.activities.filter((x) => x.localDate === "2026-11-19").sort(byInstant);
  edit(f, (x) => x.recordId === day[day.length - 1].recordId, { instant: "2026-11-19T16:30:00Z" });
  rehash(f);
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  importInto(f, a, [storedFromPlan(a.plan[a.toSend[0]])], { crash: true });
  const r = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(r.refusals, []);
  const back = commitPinned(r, f.record!, [...f.activities, ...r.toSend.map((i) => storedFromPlan(r.plan[i]))]);
  assert.ok(back.ok, JSON.stringify(!back.ok && back));
  importInto(f, r, r.toSend.map((i) => storedFromPlan(r.plan[i])));
  assert.equal(f.record!.to, "2026-11-25");
});

test("Codex 13: assets are verified at read-back even when the recovery sends nothing", () => {
  const isin = "INF000Z01018";
  const { assetId: _, ...noAsset } = LISTINGS[isin];
  const unresolved: Listings = { ...LISTINGS, [isin]: noAsset };
  const first = analyse(emptyFake(), S01(), unresolved, TZ).analysis;
  const etf = first.plan.filter((p) => p.role === "trade" && first.isinOf[p.row.sourceRecordId] === isin);
  const wrong = etf[0].row.sourceRecordId;
  // Fully saved: the ETF buys under the right asset, one under a wrong one.
  const f = emptyFake();
  const a = analyse(f, S01(), unresolved, TZ).analysis;
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])).map((x) => (a.isinOf[x.recordId] === isin ? { ...x, assetId: x.recordId === wrong ? "asset-wrong" : LISTINGS[isin].assetId } : x)), { crash: true });
  const r = analyse(f, S01(), unresolved, TZ).analysis;
  assert.deepEqual([r.refusals, r.toSend], [[], []]);
  const back = commitPinned(r, f.record!, f.activities, LISTINGS);
  assert.ok(!back.ok);
  assert.deepEqual(back.unresolvedAssets, [wrong]);
});

test("Codex 15: commit names a missing committed row; a saved DRAFT row that matches differs in status", () => {
  // s02 over s01: a committed 19/11 row it overlaps goes missing during the wait. The digest changes
  // too; the read-back still names the row.
  const g = afterS01();
  const s02 = analyse(g, S02(), LISTINGS, TZ).analysis;
  const overlapId = s02.plan.find((p) => p.localDate === "2026-11-19")!.row.sourceRecordId;
  const r2 = commitPinned(s02, recordWithBatch(s02, g.record, "G3"), [...g.activities.filter((x) => x.recordId !== overlapId), ...s02.toSend.map((i) => storedFromPlan(s02.plan[i]))]);
  assert.ok(!r2.ok && r2.digestChanged);
  assert.deepEqual(r2.missing, [overlapId]);
  // A crashed first import whose saved row came back DRAFT: C11 says "status", it isn't unexplained.
  const { f } = crashedIn(TZ, (d, k) => d === "2026-11-16" && k === 1);
  f.activities = f.activities.map((x) => ({ ...x, status: "DRAFT" }));
  const c = recoverIn(f, TZ);
  assert.deepEqual(c.overlap.differing.map((x) => [x.recordId, x.fields]), [[f.activities[0].recordId, ["status"]]]);
  assert.deepEqual(c.overlap.afterToUnexplained, []);
});

// ---------------------------------------------------------------------------------------------------
// Round 14: S1 (probes charged: tests/core-match-dense.test.ts), S2 (tests/core-float-guard.test.ts),
// S3, S4 and representative parsed cases

test("S2: a parsed ₹400-trillion drop end to end: two buys a paisa apart, the larger debit first, pair [2, 1]", () => {
  const dep = "900000000000000";
  const [a1, a2] = ["400000000000000.01", "400000000000000.02"];
  const st = parsedDay(NOV16, [{ date: NOV16, price: a1 }, { date: NOV16, price: a2 }], [
    { kind: "dep", date: NOV16, amount: dep, balance: dep }, { kind: "buy", date: NOV16, amount: a2, balance: minus(dep, a2) }, { kind: "buy", date: NOV16, amount: a1, balance: minus(minus(dep, a2), a1) },
  ]);
  const f = emptyFake();
  const a = analyse(f, st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(assignment(a, st), [2, 1]);
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
  assert.deepEqual(f.activities.filter((x) => x.activityType === "BUY").map((x) => x.amount.toString()).sort(), [a1, a2]);
  assert.deepEqual(iv(getKey(f, f.record!.generation, NOV16)), [minus(minus(dep, a2), a1), minus(minus(dep, a2), a1)]);
});

test("Codex 4: a pending buy with no STT is pending at `to`", () => {
  // Bought 16/11, settling 18/11, no STT; the drop ends 17/11.
  const st = csvDrop({ from: NOV16, to: NOV17, trades: [{ date: NOV16, settle: "2026-11-18", price: "5" }], rows: [{ kind: "dep", date: NOV16, amount: "10", balance: "10" }] });
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(a.pendingAtTo.map((p) => p.origin), ["drop"]);
  assert.equal(a.pendingAtTo[0].recordId, a.plan.find((p) => p.role === "trade")!.row.sourceRecordId);
});

test("S3: replay orders a day's rows by number: a deposit and ten buys, at inception and from storage", () => {
  // Orders 1 … 11 on 16/11; as text, 10 and 11 would come before 2.
  const prices = Array.from({ length: 10 }, (_, k) => String(k + 1));
  let bal = D("100");
  const rows: CsvRow[] = [{ kind: "dep", date: NOV16, amount: "100", balance: "100" }];
  for (const p of prices) {
    bal = bal.sub(D(p));
    rows.push({ kind: "buy", date: NOV16, amount: p, balance: bal.toString() });
  }
  const day1 = parsedDay(NOV16, prices.map((price) => ({ date: NOV16, price })), rows);
  const f = emptyFake();
  const a = analyse(f, day1, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const planned = a.plan.filter((p) => p.localDate === NOV16).sort((x, y) => x.order - y.order).map((p) => p.row.sourceRecordId);
  assert.equal(planned.length, 11);
  assert.deepEqual(a.replay.filter((x) => x.localDate === NOV16).map((x) => x.recordId), planned);
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
  // The next day replays them from storage, by rank.
  const day2 = parsedDay(NOV17, [{ date: NOV17, price: "1" }], [{ kind: "buy", date: NOV17, amount: "1", balance: bal.sub(D("1")).toString() }], bal.toString());
  const b = analyse(f, day2, LISTINGS, TZ).analysis;
  assert.deepEqual(b.refusals, []);
  const stored = b.replay.filter((x) => x.localDate === NOV16);
  assert.deepEqual(stored.map((x) => x.recordId), planned);
  assert.deepEqual(stored.map((x) => x.dayOrder), Array.from({ length: 11 }, (_, k) => k + 1));
});

// ---------------------------------------------------------------------------------------------------
// Round 15: T1 (the caller's record), T2 (unary minus: tests/core-float-guard.test.ts), T3
// (tests/core-device-tz.test.ts), Codex 1, 2, 6, 7, agy 1

test("T1: a refused preview leaves the caller's record as it was; a later append and its re-drop have no phantom key", () => {
  const f = afterDrops(parsedDay(NOV16, [{ date: NOV16, price: "1" }], [{ kind: "dep", date: NOV16, amount: "10", balance: "10" }, { kind: "buy", date: NOV16, amount: "1", balance: "9" }]));
  const record = f.record!;
  const snapshot = JSON.stringify(record);
  const dates = [...record.intervalDates];
  // Another client's drop with a 17/11 ledger row, analysed against the record itself (not a copy).
  const other = csvDrop({ from: NOV17, to: NOV17, code: "ZZ0002", trades: [{ date: NOV17, price: "1" }], rows: [{ kind: "buy", date: NOV17, amount: "1", balance: "8" }], opening: "9" });
  const preview = analyseDrop({ statement: other, built: build(other, LISTINGS, TZ), stored: { activities: f.activities, record, intervals: {} }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.ok(preview.refusals.some((r) => r.code === "client-code"));
  assert.equal(JSON.stringify(record), snapshot);
  assert.deepEqual(record.intervalDates, dates);
  // A valid append through 18/11 with no 17/11 ledger rows commits, and re-drops cleanly.
  const append = csvDrop({ from: NOV17, to: "2026-11-18", trades: [{ date: "2026-11-18", price: "1" }], rows: [{ kind: "buy", date: "2026-11-18", amount: "1", balance: "8" }], opening: "9" });
  const a = analyse(f, append, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
  assert.deepEqual(f.record!.intervalDates, [NOV16, "2026-11-18"]);
  assert.deepEqual(codes(f, append), []);
});

test("T2: a parsed ₹500-trillion append: the historical buy's replay cash keeps the paisa, and the rounding is a ₹0.0016 CREDIT", () => {
  // 16/11: ₹500,000,000,003,000.01 deposited, a ₹500,000,000,000,000.01 buy: ₹3,000 left.
  const dep = big("3000.01");
  const f = afterDrops(parsedDay(NOV16, [{ date: NOV16, price: big("0.01") }], [{ kind: "dep", date: NOV16, amount: dep, balance: dep }, { kind: "buy", date: NOV16, amount: big("0.01"), balance: "3000" }]));
  // 17/11: a ₹1.0016 buy printed −1.00: settled 2,998.9984, printed 2,999.00.
  const next = parsedDay(NOV17, [{ date: NOV17, price: "1.0016" }], [{ kind: "buy", date: NOV17, amount: "1", balance: "2999" }], "3000");
  const a = analyse(f, next, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const hist = a.replay.find((x) => x.origin === "stored" && x.type === "BUY")!;
  assert.deepEqual([hist.amount.toString(), hist.cash.toString()], [big("0.01"), "-" + big("0.01")]);
  const rounding = a.plan.find((p) => p.role === "rounding")!;
  assert.deepEqual([rounding.row.activityType, rounding.row.amount], ["CREDIT", "0.0016"]);
});

test("Codex 1: STT legs of buys and sales with one security, dates and amount are interchangeable: the second matching", () => {
  // ₹200 deposited; buys of ₹1.004, ₹2.004 and ₹0.996 on debits −2, −1, −1 (balances 198, 197,
  // 196: ₹0.996 must come first), six more buys and nine sales, each with ₹0.01 STT (made up).
  const d = NOV16;
  const buys = ["1.004", "2.004", "0.996", "3", "4", "5", "6", "7", "8"];
  const sells = ["11", "12", "13", "14", "15", "16", "17", "18", "19"];
  const trades = [
    ...buys.map((p) => buy(ETF, d, p, { stt: D("0.01"), settlementAmount: D(p).add(D("0.01")) })),
    ...sells.map((p) => buy(ETF, d, p, { side: "SELL", stt: D("0.01"), settlementAmount: D(p).sub(D("0.01")) })),
  ];
  let exact = D("200");
  const rows: Partial<LedgerRow>[] = [deposit(d, "200", "200")];
  const step = (r: Partial<LedgerRow>, cash: Decimal) => {
    exact = exact.add(cash);
    rows.push({ ...r, balance: exact.round(2) });
  };
  step(buyRow(ETF, d, "-2", "0"), D("-2.004"));
  step(buyRow(ETF, d, "-1", "0"), D("-0.996"));
  step(buyRow(ETF, d, "-1", "0"), D("-1.004"));
  assert.deepEqual(rows.slice(1).map((r) => r.balance!.toString()), ["198", "197", "196"]);
  for (const p of buys.slice(3)) step(buyRow(ETF, d, "-" + p, "0"), D(p).neg());
  for (const p of sells) step({ ...buyRow(ETF, d, p, "0"), kind: "Sell" }, D(p));
  for (let k = 0; k < 18; k++) step(stt(ETF, d, "0.01", "0"), D("-0.01"));
  const st = oneDay(d, trades, rows);
  // The drop passes on the printed walk (198, 197, 196 are the printed path too); the exact search is
  // the case.
  assert.deepEqual(analyse(emptyFake(), st, LISTINGS, TZ).analysis.refusals, []);
  const x = exactSearch(st);
  assert.deepEqual([x.eligible, x.matchingsChecked], [true, 2]);
});

test("Codex 2: a stored buy with no STT is pending with origin `stored`, and leaves no rounding", () => {
  // 16/11: ₹10 deposited, a ₹5 buy settling 18/11. 17/11: a ₹1 buy settled that day: 10 → 9.
  const f = afterDrops(csvDrop({ from: NOV16, to: NOV16, trades: [{ date: NOV16, settle: "2026-11-18", price: "5" }], rows: [{ kind: "dep", date: NOV16, amount: "10", balance: "10" }] }));
  const pendingId = f.activities.find((x) => x.activityType === "BUY")!.recordId;
  const next = parsedDay(NOV17, [{ date: NOV17, price: "1" }], [{ kind: "buy", date: NOV17, amount: "1", balance: "9" }], "10");
  const a = analyse(f, next, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(a.pendingAtTo.filter((p) => p.origin === "stored").map((p) => p.recordId), [pendingId]);
  assert.ok(a.rounding.computed && a.rounding.days.every((x) => x.rounding.isZero()));
  assert.equal(a.plan.filter((p) => p.role === "rounding").length, 0);
});

test("Codex 6: row classes key every list a row is in: [1, 4, 3, 2]", () => {
  // ₹5 deposited; debits −1, −1, −1.01, −1.01 (balances 4, 3, 2, 0.98); buys ₹1, ₹1.01, ₹1.005, ₹1.
  const d = NOV16;
  const st = oneDay(d, ["1", "1.01", "1.005", "1"].map((p) => buy(ETF, d, p)), [
    deposit(d, "5", "5"), buyRow(ETF, d, "-1", "4"), buyRow(ETF, d, "-1", "3"), buyRow(ETF, d, "-1.01", "2"), buyRow(ETF, d, "-1.01", "0.98"),
  ]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(assignment(a, st), [1, 4, 3, 2]);
});

test("Codex 7: 29 February 2000 is a valid calendar date (a century leap year)", () => {
  assert.ok(instantSeconds("2000-02-29T09:00:01Z"));
  assert.ok(instantSeconds("2000-02-29T21:00:01+05:30"));
  assert.equal(instantSeconds("2100-02-29T09:00:01Z"), undefined);
});

test("agy 1: a committed row on `from` whose stored date moved before `from` fails C11 (differing on its date; since step 6 round 12, not also rebuilt-unmatched)", () => {
  // s02 over s01 starts 19/11; one committed 19/11 row now reads 18/11 (its digest recomputed).
  const f = afterS01();
  const a0 = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(a0.refusals, []);
  // T6's STT fee (0.75): moving it changes no pairing.
  const g = cloneFake(f);
  const moved = f.activities.find((x) => x.localDate === "2026-11-19" && x.activityType === "FEE" && x.amount.eq(D("0.75")))!;
  edit(f, (x) => x.recordId === moved.recordId, { localDate: "2026-11-18" });
  rehash(f);
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  const i = a.plan.findIndex((p) => p.row.sourceRecordId === moved.recordId);
  assert.equal(a.overlap.ok, false);
  // (The 19/11 rounding differs too: the fee's cash moved a day.)
  assert.deepEqual([a.overlap.rebuiltUnmatched, a.overlap.differing.filter((d) => d.recordId === moved.recordId)], [[], [{ recordId: moved.recordId, plan: i, fields: ["localDate"] }]]);
  assert.ok(a.refusals.some((r) => r.code === "overlap"));
  // A committed sale moved the same way becomes a carry-in whose leg is already paired: C4 fails, so
  // rounding isn't computed and C11 isn't compared (step 6, round 1).
  const sale = g.activities.find((x) => x.localDate === "2026-11-19" && x.activityType === "SELL")!;
  edit(g, (x) => x.recordId === sale.recordId, { localDate: "2026-11-18" });
  rehash(g);
  const b = analyse(g, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(b.refusals.map((r) => r.code), ["unpaired-ledger"]);
  assert.deepEqual([b.rounding.computed, b.overlap.applicable, b.overlap.rebuiltUnmatched, b.overlap.storedUnmatched], [false, true, [], []]);
});

// ---------------------------------------------------------------------------------------------------
// Round 16: Codex 1–9 (Decimal rounding: tests/core-float-guard.test.ts)

test("Codex 1: a retimed row below the margin is refused on its own: only order 61 saved, at 03:00:01 (UTC)", () => {
  // 60 ₹1 deposits and a ₹1 buy on 16/11; only order 61 saved, at 03:00:01 (inside the margin):
  // +06:01, so missing order 1 would go out at 02:59:01.
  const rows: CsvRow[] = Array.from({ length: 60 }, (_, k): CsvRow => ({ kind: "dep", date: NOV16, amount: "1", balance: String(k + 1) }));
  rows.push({ kind: "buy", date: NOV16, amount: "1", balance: "59" });
  const st = parsedDay(NOV16, [{ date: NOV16, price: "1" }], rows);
  const { f } = crashedWith(st, "UTC", (_d, k) => k === 61, () => "2026-11-16T03:00:01Z");
  assert.equal(f.activities.length, 1);
  assert.ok(inMargin(f.activities[0].instant, NOV16, "UTC"));
  const a = analyse(f, st, LISTINGS, "UTC").analysis;
  assert.deepEqual(noRows(a.refusals), [{ code: "recovery-times", check: "C11", dates: [NOV16] }]);
  // It names orders 1–59, retimed below the margin; order 60 retimes to 03:00:00, inside it, and
  // isn't named for following one without a usable time (step 6, round 23).
  const times = a.refusals[0];
  assert.ok(times.code === "recovery-times");
  assert.deepEqual(times.rows.map((i) => a.plan[i].order), Array.from({ length: 59 }, (_, k) => k + 1));
});

test("Codex 2: the start is the latest committed key before `from`, whatever order the keys come in", () => {
  // 16/11: ₹10 deposited ([10, 10]); 17/11: a ₹1 buy ([9, 9]); 18/11: another ₹1 buy, opening ₹9.
  const f = afterDrops(
    parsedDay(NOV16, [{ date: NOV16, price: "0.5" }], [{ kind: "dep", date: NOV16, amount: "10.5", balance: "10.5" }, { kind: "buy", date: NOV16, amount: "0.5", balance: "10" }]),
    parsedDay(NOV17, [{ date: NOV17, price: "1" }], [{ kind: "buy", date: NOV17, amount: "1", balance: "9" }], "10"),
  );
  const keys = currentKeys(f);
  assert.deepEqual([iv(keys[NOV16]), iv(keys[NOV17])], [["10", "10"], ["9", "9"]]);
  const next = parsedDay("2026-11-18", [{ date: "2026-11-18", price: "1" }], [{ kind: "buy", date: "2026-11-18", amount: "1", balance: "8" }], "9");
  // The keys handed over newest first.
  const reversed = { [NOV17]: keys[NOV17], [NOV16]: keys[NOV16] };
  const a = analyseDrop({ statement: next, built: build(next, LISTINGS, TZ), stored: { activities: f.activities, record: f.record!, intervals: reversed }, listings: LISTINGS, salt: SALT, timezoneNow: TZ });
  assert.deepEqual(a.refusals, []);
  assert.ok(a.interval!.start.kind === "stored" && a.interval!.start.date === NOV17);
});

test("Codex 3: trade cash is exact to every digit: 0.001 units at ₹1,005.0001 is ₹1.0050001", () => {
  const tiny = { qty: "0.001", price: "1005.0001" };
  // C4, same drop: a ₹1.00 debit is ₹0.0050001 away: unpaired.
  const same = parsedDay(NOV16, [{ date: NOV16, ...tiny }], [{ kind: "dep", date: NOV16, amount: "100", balance: "100" }, { kind: "buy", date: NOV16, amount: "1", balance: "99" }]);
  assert.deepEqual(codes(emptyFake(), same), ["unpaired-ledger"]);
  // C4, carry-in: bought 16/11, settling 17/11; 17/11's Bank Book has its ₹1.00 debit (Tran Date
  // 16/11, Set Date 17/11) and a ₹1 buy of the day: the carry-in fits no row.
  const f = afterDrops(csvDrop({ from: NOV16, to: NOV16, trades: [{ date: NOV16, settle: NOV17, ...tiny }], rows: [{ kind: "dep", date: NOV16, amount: "100", balance: "100" }] }));
  const carried = parsedDay(NOV17, [{ date: NOV17, price: "1" }], [{ kind: "buy", date: NOV16, set: NOV17, amount: "1", balance: "99" }, { kind: "buy", date: NOV17, amount: "1", balance: "98" }], "100");
  const c = analyse(f, carried, LISTINGS, TZ).analysis;
  assert.equal(c.pairing.carryIns.length, 1);
  assert.deepEqual(c.refusals.map((r) => r.code), ["unpaired-ledger"]);
  assert.deepEqual(c.pairing.unpairedLegs.map((l) => c.pairing.due[l.due].origin), ["carry-in"]);
  // The same carry-in at exactly ₹1 pairs (a control: the rows are right).
  const g = afterDrops(csvDrop({ from: NOV16, to: NOV16, trades: [{ date: NOV16, settle: NOV17, price: "1" }], rows: [{ kind: "dep", date: NOV16, amount: "100", balance: "100" }] }));
  assert.deepEqual(codes(g, carried), []);
  // C5: a ₹1.01 debit fits, but 100 − 1.0050001 = 98.9949999 is outside 99.00's band.
  const walk = parsedDay(NOV16, [{ date: NOV16, ...tiny }], [{ kind: "dep", date: NOV16, amount: "100", balance: "100" }, { kind: "buy", date: NOV16, amount: "1.01", balance: "99" }]);
  assert.deepEqual(codes(emptyFake(), walk), ["interval-empty"]);
});

/** ₹100 deposited, then 0.001 units at `price`, printed −0.01, closing at ₹99.99 (made up). */
const tinyBuy = (price: string) => parsedDay(NOV16, [{ date: NOV16, qty: "0.001", price }], [{ kind: "dep", date: NOV16, amount: "100", balance: "100" }, { kind: "buy", date: NOV16, amount: "0.01", balance: "99.99" }]);
/** The next day: a ₹1 buy, 99.99 → 98.99. */
const afterTiny = parsedDay(NOV17, [{ date: NOV17, price: "1" }], [{ kind: "buy", date: NOV17, amount: "1", balance: "98.99" }], "99.99");

test("Codex 4: historical BUY, CREDIT and FEE cash keep every digit: the append after a ₹0.0000001 rounding has none", () => {
  for (const [price, type] of [["10.0001", "CREDIT"], ["9.9999", "FEE"]]) {
    const f = afterDrops(tinyBuy(price));
    const rounding = f.activities.find((x) => x.activityType === "CREDIT" || x.activityType === "FEE")!;
    assert.deepEqual([rounding.activityType, rounding.amount.toString()], [type, "0.0000001"], price);
    const a = analyse(f, afterTiny, LISTINGS, TZ).analysis;
    assert.deepEqual(a.refusals, [], price);
    assert.ok(a.rounding.computed && a.rounding.days.every((d) => d.rounding.isZero()), price);
    assert.equal(a.plan.filter((p) => p.role === "rounding").length, 0, price);
  }
});

test("Codex 5, 6: replay keeps a trade's exact quantity and amount, and a stored row's full instant", () => {
  const st = tinyBuy("10.0001");
  const f = emptyFake();
  const a = analyse(f, st, LISTINGS, "UTC").analysis;
  const fresh = a.replay.find((x) => x.type === "BUY")!;
  assert.deepEqual([fresh.origin, fresh.quantity!.toString(), fresh.amount.toString()], ["rebuilt", "0.001", "0.0100001"]);
  // Stored with sub-millisecond digits (still second on its date).
  const buyId = a.plan.find((p) => p.role === "trade")!.row.sourceRecordId;
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i], "UTC")).map((x) => (x.recordId === buyId ? { ...x, instant: "2026-11-16T09:00:02.0000015+00:00" } : x));
  assert.equal(a.plan.find((p) => p.role === "trade")!.order, 2);
  importInto(f, a, rows);
  const b = analyse(f, afterTiny, LISTINGS, "UTC").analysis;
  assert.deepEqual(b.refusals, []);
  const hist = b.replay.find((x) => x.origin === "stored" && x.type === "BUY")!;
  assert.deepEqual([hist.quantity!.toString(), hist.amount.toString(), hist.instant], ["0.001", "0.0100001", "2026-11-16T09:00:02.0000015+00:00"]);
});

test("Codex 7: a due leg's `trade` indexes built.trades, not built.activities", () => {
  // A deposit, then one buy: the buy is activity 1 but trade 0.
  const st = parsedDay(NOV16, [{ date: NOV16, price: "1" }], [{ kind: "dep", date: NOV16, amount: "10", balance: "10" }, { kind: "buy", date: NOV16, amount: "1", balance: "9" }]);
  const built = build(st, LISTINGS, TZ);
  const p = pairSettlements(st, built, { activities: [], intervals: {} });
  const due = p.due.find((x) => x.origin === "drop")!;
  assert.ok(due.origin === "drop");
  assert.equal(due.trade, 0);
  assert.equal(built.activities[built.trades[due.trade].activity].row.sourceRecordId, due.recordId);
});

test("Codex 9: step 4 rewrites every key of the drop's ledger dates, committed ones included", () => {
  // s02 over s01: 19/11 is committed and rebuilt equal; commit's writes include it.
  const f = afterS01();
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  const r = commitPinned(a, recordWithBatch(a, f.record, "G2"), [...f.activities, ...a.toSend.map((i) => storedFromPlan(a.plan[i]))]);
  assert.ok(r.ok);
  assert.deepEqual(iv(r.intervals["2026-11-19"]), iv(getKey(f, f.record!.generation, "2026-11-19")));
  assert.deepEqual(Object.keys(r.intervals).sort(), ["2026-11-19", "2026-11-20", "2026-11-23", "2026-11-25"]);
});

// ---------------------------------------------------------------------------------------------------
// Round 17: Codex 1, 2; agy NITs

test("Codex 1: negative balances keep their sign: the walk, the key, the rounding and the next opening", () => {
  // ₹0.50 deposited; buys of ₹0.104, ₹1.004 and ₹0.996 on debits 0.10, 1.00, 1.00; balances 0.40,
  // −0.60, −1.60 (₹0.996 first: 0.396 − 0.996 = −0.600, then −1.604).
  const st = parsedDay(NOV16, ["0.104", "1.004", "0.996"].map((price) => ({ date: NOV16, price })), [
    { kind: "dep", date: NOV16, amount: "0.5", balance: "0.5" }, { kind: "buy", date: NOV16, amount: "0.1", balance: "0.4" },
    { kind: "buy", date: NOV16, amount: "1", balance: "-0.6" }, { kind: "buy", date: NOV16, amount: "1", balance: "-1.6" },
  ]);
  const f = emptyFake();
  const a = analyse(f, st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  // The exact search needs ₹0.996 first; the printed walk (0.5 − 0.1 − 1 − 1 = −1.6) passes the drop
  // with the first matching.
  assert.deepEqual(assignment({ pairing: exactSearch(st) }, st), [1, 3, 2]);
  assert.deepEqual(assignment(a, st), [1, 2, 3]);
  // By hand: 0.5, then the legs from their exact −2.104 to their printed −2.10: [−1.604, −1.6],
  // inside −1.60's band.
  assert.deepEqual(iv(a.intervals[NOV16]), ["-1.604", "-1.6"]);
  const rounding = a.plan.find((p) => p.role === "rounding")!;
  assert.deepEqual([rounding.row.activityType, rounding.row.amount], ["CREDIT", "0.004"]);
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
  // The next day opens at −1.60 and a ₹1 buy takes it to −2.60.
  const next = parsedDay(NOV17, [{ date: NOV17, price: "1" }], [{ kind: "buy", date: NOV17, amount: "1", balance: "-2.6" }], "-1.6");
  const b = analyse(f, next, LISTINGS, TZ).analysis;
  assert.deepEqual(b.refusals, []);
  assert.deepEqual(iv(b.intervals[NOV17]), ["-2.604", "-2.6"]);
});

test("Codex 2: with carry-ins first, each current trade's `trade` still indexes built.trades (s03 after s01)", () => {
  const f = afterS01();
  const { built, analysis: a } = analyse(f, S03(), LISTINGS, TZ);
  assert.deepEqual(a.refusals, []);
  assert.equal(a.pairing.carryIns.length, 2);
  const current = a.pairing.due.filter((d) => d.origin === "drop");
  assert.equal(current.length, built.trades.filter((t) => t.trade.settlementDate <= a.to).length);
  for (const d of current) {
    if (d.origin !== "drop" || d.trade === undefined) assert.fail("a current trade without its index");
    assert.equal(built.activities[built.trades[d.trade].activity].row.sourceRecordId, d.recordId);
  }
});

test("agy 1: C11 applies with stored rows after `to` and no committed overlap (a first-import recovery)", () => {
  const { f } = crashedIn(TZ, (d, k) => d === "2026-11-16" && k === 1);
  const a = recoverIn(f, TZ);
  assert.equal(a.overlap.committed, undefined);
  assert.equal(a.overlap.applicable, true);
});

test("agy 2: a stored row on a committed date matching a planned row after `to` is stored-unmatched", () => {
  // s02 over s01 (to = 19/11): a 20/11 planned row's ID stored on 19/11 (digest recomputed).
  const f = afterS01();
  const s02 = analyse(f, S02(), LISTINGS, TZ).analysis;
  const later = s02.plan.find((p) => p.localDate === "2026-11-20")!;
  f.activities.push({ ...storedFromPlan(later), localDate: "2026-11-19", instant: "2026-11-19T10:00:00Z" });
  rehash(f);
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.ok(a.overlap.storedUnmatched.includes(later.row.sourceRecordId));
  assert.ok(!a.overlap.differing.some((x) => x.recordId === later.row.sourceRecordId));
});

test("agy 3: an unparseable instant sorts after every parseable one", () => {
  assert.ok(compareInstants("bad", "2026-11-16T00:00:00Z") > 0);
  assert.ok(compareInstants("2026-11-16T00:00:00Z", "bad") < 0);
  assert.equal(compareInstants("bad", "worse"), 0);
});

// ---------------------------------------------------------------------------------------------------
// PR #6, CodeRabbit (round 18)

test("CodeRabbit 2: intervalStart returns a new interval each time; changing it changes nothing stored", () => {
  const empty: StoredState = { activities: [], intervals: {} };
  const s1 = intervalStart(empty, NOV16);
  (s1.interval as { lo: Decimal }).lo = D("5");
  assert.deepEqual(iv(intervalStart(empty, NOV16).interval), ["0", "0"]);
  const f = afterS01();
  const stored = view(f);
  const s2 = intervalStart(stored, "2026-11-20");
  assert.ok(s2.kind === "stored" && s2.date === "2026-11-19");
  const before = iv(stored.intervals["2026-11-19"]);
  (s2.interval as { hi: Decimal }).hi = D("99");
  assert.deepEqual(iv(stored.intervals["2026-11-19"]), before);
  assert.deepEqual(iv(intervalStart(stored, "2026-11-20").interval), before);
});

test("CodeRabbit 3: walkChecker reads each pair's cash from the due trade it names, however `due` is indexed", () => {
  // ₹1 and ₹2 buys on −1.00 and −2.00 rows: one matching.
  const st = oneDay(NOV16, [buy(ETF, NOV16, "1"), buy(ETF, NOV16, "2")], [deposit(NOV16, "10", "10"), buyRow(ETF, NOV16, "-1", "9"), buyRow(ETF, NOV16, "-2", "7")]);
  const empty: StoredState = { activities: [], intervals: {} };
  const p = pairSettlements(st, build(st, LISTINGS, TZ), empty);
  assert.ok(p.eligible);
  const check = walkChecker(st, empty, true);
  assert.equal(check(p.due, p.pairs), true);
  // The same trades, `due` reversed and the pairs renumbered to match.
  const n = p.due.length;
  const due = [...p.due].reverse();
  const pairs = p.pairs.map((x) => ({ ...x, due: n - 1 - x.due }));
  assert.equal(walkInterval(st, due, pairs, empty).empty, undefined);
  assert.equal(check(due, pairs, pairs.map((_, j) => j)), true);
});

test("CodeRabbit 4: a deposit row without its deposit makes the drop incomplete before any eligibility check", () => {
  const st = oneDay(NOV16, [buy(ETF, NOV16, "1")], [deposit(NOV16, "10", "10"), buyRow(ETF, NOV16, "-1", "9")]);
  // Built from the statement without its deposit row: the ledger's deposit has no activity.
  const built = build({ ...st, ledger: st.ledger.filter((r) => r.kind !== "Cash Deposits") }, LISTINGS, TZ);
  let calls = 0;
  const p = pairSettlements(st, built, { activities: [], intervals: {} }, () => (calls++, true));
  assert.deepEqual([p.complete, p.eligible, calls], [false, false, 0]);
  assert.deepEqual(p.unpairedRows, [0]);
  assert.equal(p.pairs.length, 1);
});

test("CodeRabbit 7: commit takes only an admitted drop, against the record whose batch is that drop's", () => {
  const f = afterS01();
  // A refused drop (a gap): it has a plan, and its `to` is later than the record's; still refused.
  const later = { ...S03(), period: { from: "2026-11-23", to: "2026-11-25" } };
  const refused = analyse(f, later, LISTINGS, TZ).analysis;
  assert.ok(refused.refusals.length > 0);
  assert.throws(() => commitPinned(refused, f.record!, f.activities), /refused drop/);
  // An admitted drop needs step 2's record: none, another drop's, or another plan's is refused.
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const rows = [...f.activities, ...a.toSend.map((i) => storedFromPlan(a.plan[i]))];
  assert.throws(() => commitPinned(a, f.record!, rows), /batch is this drop's/);
  const staged = recordWithBatch(a, f.record, "G9");
  assert.throws(() => commitPinned(a, { ...staged, batch: { ...staged.batch!, to: "2026-11-26" } }, rows), /batch is this drop's/);
  assert.throws(() => commitPinned(a, { ...staged, batch: { ...staged.batch!, planHash: "0".repeat(64) } }, rows), /batch is this drop's/);
  assert.ok(commitPinned(a, staged, rows).ok);
  // A drop with nothing to send commits the same way (a re-drop of committed days).
  const again = analyse(f, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual([again.refusals, again.toSend], [[], []]);
  assert.ok(commitPinned(again, recordWithBatch(again, f.record, "G9"), f.activities).ok);
});

test("CodeRabbit 8: replay gives each row its instant in Wealthfolio: saved rows their stored one, retimed rows theirs", () => {
  // UTC, s01: only 16/11's order 2 saved, at 10:00:02 (an hour late): order 1 is retimed to 10:00:01.
  const { f, first } = crashedIn("UTC", (d, k) => d === "2026-11-16" && k === 2, () => "2026-11-16T10:00:02Z");
  const r = recoverIn(f, "UTC");
  assert.deepEqual(r.refusals, []);
  const at = (k: number) => first.plan.find((p) => p.localDate === "2026-11-16" && p.order === k)!.row.sourceRecordId;
  const replayed = (k: number) => r.replay.find((x) => x.recordId === at(k))!.instant;
  assert.equal(canonicalInstant(replayed(1)), "2026-11-16T10:00:01Z");
  assert.equal(replayed(2), "2026-11-16T10:00:02Z");
  // The plan and what's sent are as before: order 2 isn't sent; order 1 goes out at 10:00:01.
  assert.ok(!r.toSend.some((i) => r.plan[i].row.sourceRecordId === at(2)));
  const one = r.plan.find((p) => p.row.sourceRecordId === at(1))!;
  assert.equal(payloadUtc(one.row.date), "2026-11-16T10:00:01Z");
  assert.equal(r.plan.find((p) => p.row.sourceRecordId === at(2))!.instant, first.plan.find((p) => p.row.sourceRecordId === at(2))!.instant);
});

// ---------------------------------------------------------------------------------------------------
// Round 19: Codex 1–3, agy 1–3

const S13 = "s13-start-before-ledger";
const s13a = (map: (t: string) => string = (t) => t) =>
  readDrop(["transaction-statement", "bank-book", "open-lots", "capital-register"].map((n) => map(read(`${S13}/a-inception/${n}.csv`)))).statement!;
const s13b = (map: (t: string) => string = (t) => t) =>
  readDrop(["transaction-statement", "bank-book", "open-lots"].map((n) => map(read(`${S13}/b-redrop/${n}.csv`)))).statement!;

test("Codex 1, agy 1: commit's batch check covers `from`, and holds when nothing is sent", () => {
  const f = afterDrops(s13a());
  // The two re-drops: 14/11–16/11 and 13/11–16/11, the same plan, nothing to send.
  const b = analyse(f, s13b(), LISTINGS, TZ).analysis;
  const c = analyse(f, s13a(), LISTINGS, TZ).analysis;
  assert.deepEqual([b.refusals, c.refusals, b.toSend, c.toSend], [[], [], [], []]);
  assert.deepEqual([b.from, c.from, b.to === c.to, b.planHash === c.planHash], ["2026-11-14", "2026-11-13", true, true]);
  const stagedB = recordWithBatch(b, f.record, "G9");
  assert.throws(() => commitPinned(c, stagedB, f.activities), /batch is this drop's/);
  assert.ok(commitPinned(b, stagedB, f.activities).ok);
  // Without a batch, neither commits.
  for (const x of [b, c]) assert.throws(() => commitPinned(x, f.record!, f.activities), /batch is this drop's/);
  // And directly: the same batch with another `from`.
  assert.throws(() => commitPinned(b, { ...stagedB, batch: { ...stagedB.batch!, from: "2026-11-13" } }, f.activities), /batch is this drop's/);
});

test("Codex 2: a refused re-drop whose batch matches still can't be staged or committed", () => {
  const f = afterDrops(s13a());
  const b = analyse(f, s13b(), LISTINGS, TZ).analysis;
  const staged = recordWithBatch(b, f.record, "G9");
  // The same files with another client code throughout: the same plan, nothing to send.
  const other = s13b((t) => t.split("ZZ0001").join("ZZ0002"));
  const g = cloneFake(f);
  g.record = staged;
  const r = analyse(g, other, LISTINGS, TZ).analysis;
  assert.deepEqual(r.refusals.map((x) => x.code), ["client-code"]);
  // Stopped before pairing (step 6): no plan, so nothing to send and no batch status.
  assert.deepEqual([r.scope, r.plan, r.from, r.to, r.toSend, r.batch.kind], ["identity", [], b.from, b.to, [], "none"]);
  assert.throws(() => recordWithBatch(r, staged, "G9"), /refused drop/);
  // A refused drop over the staged batch's period isn't checked either (round 21).
  assert.equal(r.holdingsCheck, false);
  assert.throws(() => commitPinned(r, staged, g.activities), /refused drop/);
});

test("agy 2: a stored batch with an impossible date doesn't parse", () => {
  const ok = { fingerprint: "f", timezone: TZ, generation: "G1", to: null, digest: "d", intervalDays: "" };
  for (const batch of [{ from: "2026-02-30", to: "2026-11-16", planHash: "h" }, { from: "2026-11-16", to: "2026-13-01", planHash: "h" }]) {
    assert.equal(parseRecord(JSON.stringify({ ...ok, batch })), undefined, JSON.stringify(batch));
  }
  assert.ok(parseRecord(JSON.stringify({ ...ok, batch: { from: "2026-11-16", to: "2026-11-16", planHash: "h" } })));
});

test("agy 3: when the exact walk empties but the stored walk doesn't, the drop writes no keys", () => {
  // ₹10 deposited, a ₹1 buy printed at a wrong 99 mid-day, ₹90 deposited closing at 99: the day's
  // total and close agree (the stored walk passes), the row after the buy doesn't (the exact walk empties).
  const st = oneDay(NOV16, [buy(ETF, NOV16, "1")], [deposit(NOV16, "10", "10"), buyRow(ETF, NOV16, "-1", "99"), deposit(NOV16, "90", "99")]);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.ok(a.refusals.some((r) => r.code === "interval-empty"));
  assert.equal(a.interval!.empty!.row, 1);
  assert.equal(a.relaxed!.empty, undefined);
  assert.deepEqual(iv(a.relaxed!.byDate[NOV16]), ["99", "99"]);
  assert.deepEqual(a.intervals, {});
});

// ---------------------------------------------------------------------------------------------------
// PR #6, CodeRabbit: the holdings check after import

test("holdingsCheck: rows sent, or an open batch completed, with `to` the account's latest date", () => {
  // A first import that sends rows: checked.
  const first = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  assert.ok(first.toSend.length > 0);
  assert.equal(first.holdingsCheck, true);
  // A crashed first import that had saved every row: the retry sends nothing and still checks.
  const { f } = crashedIn(TZ, () => true);
  const r = recoverIn(f, TZ);
  assert.deepEqual([r.refusals, r.toSend, r.batch.kind], [[], [], "recovery"]);
  assert.equal(r.holdingsCheck, true);
  // A plain re-drop with nothing new: not checked.
  const g = afterS01();
  const again = analyse(g, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual([again.refusals, again.toSend, again.batch.kind], [[], [], "none"]);
  assert.equal(again.holdingsCheck, false);
  // A recovered re-drop of earlier days (s01 after s01 and s03): `to` isn't the latest date, so not checked.
  const h = afterDrops(S01(), S03());
  const early = analyse(h, S01(), LISTINGS, TZ).analysis;
  importInto(h, early, [], { crash: true });
  const rec = analyse(h, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual([rec.refusals, rec.batch.kind, rec.to < h.record!.to!], [[], "recovery", true]);
  assert.equal(rec.holdingsCheck, false);
  // A recovered re-drop ending on the checkpoint itself (s01 after s01): `to` is the latest date, so checked.
  const k = afterS01();
  const same = analyse(k, S01(), LISTINGS, TZ).analysis;
  importInto(k, same, [], { crash: true });
  const recSame = analyse(k, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual([recSame.refusals, recSame.batch.kind, recSame.to === k.record!.to], [[], "recovery", true]);
  assert.equal(recSame.holdingsCheck, true);
  // An append that sends rows past the checkpoint: checked; a refused drop: never.
  assert.equal(analyse(afterS01(), S03(), LISTINGS, TZ).analysis.holdingsCheck, true);
  const refused = analyse(afterS01(), { ...S03(), period: { from: "2026-11-23", to: "2026-11-25" } }, LISTINGS, TZ).analysis;
  assert.ok(refused.refusals.length > 0);
  assert.equal(refused.holdingsCheck, false);
});

test("holdingsCheck: an all-saved recovery that moves an existing checkpoint on still checks (s03 after s01)", () => {
  // s03 staged after s01, all six of its rows saved, then a crash before the checkpoint.
  const f = afterS01();
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.equal(a.toSend.length, 6);
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])), { crash: true });
  assert.equal(f.record!.to, "2026-11-19");
  const r = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.deepEqual([r.refusals, r.toSend, r.batch.kind, r.to], [[], [], "recovery", "2026-11-25"]);
  assert.equal(r.holdingsCheck, true);
});

// ---------------------------------------------------------------------------------------------------
// Round 22: Codex 1–3

test("Codex 1: a change of Wealthfolio's timezone during the import stops the checkpoint; the batch stays open", () => {
  // A ₹10 deposit and a ₹1 buy on 16/11, pinned to Asia/Kolkata (09:00:0k there, 03:30:0kZ).
  const st = parsedDay(NOV16, [{ date: NOV16, price: "1" }], [{ kind: "dep", date: NOV16, amount: "10", balance: "10" }, { kind: "buy", date: NOV16, amount: "1", balance: "9" }]);
  const f = emptyFake();
  const a = analyse(f, st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const staged = recordWithBatch(a, undefined, "G1");
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i]));
  // In Los Angeles those instants are on 15/11.
  assert.deepEqual(rows.map((x) => localDateOf(Date.parse(x.instant), "America/Los_Angeles")), ["2026-11-15", "2026-11-15"]);
  for (const now of ["America/Los_Angeles", "UTC", undefined, "Asia/Calcutta"]) {
    assert.throws(() => commit(a, staged, rows, { timezoneNow: now }), /timezone/, String(now));
  }
  assert.ok(commit(a, staged, rows, { timezoneNow: TZ }).ok);
  // Through the write protocol: the read-back throws, nothing is published, the batch stays open.
  assert.throws(() => importInto(f, a, rows, { timezoneNow: "America/Los_Angeles" }), /timezone/);
  assert.equal(f.record!.to, null);
  assert.deepEqual(f.record!.batch, { from: a.from, to: a.to, planHash: a.planHash });
});

test("Codex 2: one row sent is enough for the holdings check (a ₹1 append, no rounding)", () => {
  const f = afterDrops(bigBuy(NOV16));
  const next = parsedDay(NOV17, [{ date: NOV17, price: "1" }], [{ kind: "buy", date: NOV17, amount: "1", balance: minus(BIG_CLOSE, "1") }], BIG_CLOSE);
  const a = analyse(f, next, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.deepEqual(a.toSend.map((i) => a.plan[i].row.activityType), ["BUY"]);
  assert.equal(a.holdingsCheck, true);
});

test("Codex 3: a re-drop extended over a quiet day sends nothing, has no batch, and isn't checked", () => {
  // s01 and s03 committed (to 25/11); s03 again through Thu 26/11, which has no rows.
  const f = afterDrops(S01(), S03());
  const a = analyse(f, { ...S03(), period: { from: "2026-11-20", to: "2026-11-26" } }, LISTINGS, TZ).analysis;
  assert.deepEqual([a.refusals, a.toSend, a.batch.kind, a.to > f.record!.to!], [[], [], "none", true]);
  assert.equal(a.holdingsCheck, false);
  // Committed with nothing sent, it still moves the checkpoint to 26/11 (round 24) …
  importInto(f, a, []);
  assert.deepEqual([f.record!.to, f.record!.batch], ["2026-11-26", undefined]);
  // … so a drop starting Fri 27/11 isn't a gap.
  const next = parsedDay("2026-11-27", [{ date: "2026-11-27", price: "1" }], [{ kind: "buy", date: "2026-11-27", amount: "1", balance: "8971.42" }], "8972.42");
  assert.ok(!codes(f, next).includes("gap"), codes(f, next).join(","));
});

// ---------------------------------------------------------------------------------------------------
// Round 23: Codex 1–4, agy 1–2

test("Codex 4: the eligibility check is told exactly which legs changed: every leg from the first that moved", () => {
  // Four buys within half a paisa of ₹1 on four −1.00 rows: 24 matchings, none eligible here.
  const st = tenRupees(["0.997", "0.998", "0.999", "1"], [["1", "9"], ["1", "8"], ["1", "7"], ["1", "6"]]);
  const seen: { rows: number[]; changed: number[] | undefined }[] = [];
  const p = pairSettlements(st, build(st, LISTINGS, TZ), { activities: [], intervals: {} }, (_due, pairs, changed) => {
    seen.push({ rows: pairs.map((x) => x.row), changed: changed && [...changed] });
    return false;
  });
  assert.equal(p.matchingsChecked, 24);
  assert.equal(seen[0].changed, undefined);
  // Independently of the search: from the previous matching's rows, the legs from the first that differs.
  for (let i = 1; i < seen.length; i++) {
    const first = seen[i].rows.findIndex((r, l) => r !== seen[i - 1].rows[l]);
    assert.ok(first >= 0);
    assert.deepEqual(seen[i].changed, Array.from({ length: 4 - first }, (_, k) => first + k), `matching ${i + 1}`);
  }
  // Successive matchings that share a prefix: the second changes only the last two legs.
  assert.deepEqual(seen[1].changed, [2, 3]);
});

test("Codex 1: the timezone is read again right before the record write: a change after the keys leaves the batch open", () => {
  const st = parsedDay(NOV16, [{ date: NOV16, price: "1" }], [{ kind: "dep", date: NOV16, amount: "10", balance: "10" }, { kind: "buy", date: NOV16, amount: "1", balance: "9" }]);
  const f = emptyFake();
  const a = analyse(f, st, LISTINGS, TZ).analysis;
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i]));
  // The read-back passes in Kolkata; the setting changes to Los Angeles before the record write.
  assert.throws(() => importInto(f, a, rows, { timezoneNow: TZ, timezoneBeforeRecord: "America/Los_Angeles" }), /timezone/);
  // The keys were written, the record wasn't: `to` stays null, the batch open, the keys uncommitted.
  assert.ok(getKey(f, f.record!.generation, NOV16));
  assert.equal(f.record!.to, null);
  assert.deepEqual(f.record!.batch, { from: a.from, to: a.to, planHash: a.planHash });
  // Back in Kolkata, the recovery completes.
  const r = analyse(f, st, LISTINGS, TZ).analysis;
  assert.deepEqual([r.refusals, r.toSend, r.batch.kind], [[], [], "recovery"]);
  importInto(f, r, []);
  assert.deepEqual([f.record!.to, f.record!.batch], [NOV16, undefined]);
});

test("Codex 2, agy 1: an unset timezone means UTC at analysis and at commit: s01 from CSV to checkpoint", () => {
  for (const raw of ["", undefined]) {
    const f = emptyFake();
    const a = analyse(f, S01(), LISTINGS, raw).analysis;
    assert.deepEqual([a.refusals, a.timezone], [[], "UTC"], String(raw));
    importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i], "UTC")), { timezoneNow: raw });
    assert.deepEqual([f.record!.timezone, f.record!.to, f.record!.batch], ["UTC", "2026-11-19", undefined], String(raw));
  }
  // On a UTC-pinned record: undefined, "" and "UTC" all commit; Asia/Kolkata doesn't.
  const g = emptyFake();
  const a = analyse(g, S01(), LISTINGS, "UTC").analysis;
  const staged = recordWithBatch(a, undefined, "G1");
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i], "UTC"));
  for (const now of [undefined, "", "UTC"]) assert.ok(commit(a, staged, rows, { timezoneNow: now }).ok, String(now));
  assert.throws(() => commit(a, staged, rows, { timezoneNow: TZ }), /timezone/);
});

test("agy 2: with an existing record, recordWithBatch keeps its generation (an empty one passed is ignored)", () => {
  const f = afterS01();
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  const staged = recordWithBatch(a, f.record, "");
  assert.equal(staged.generation, f.record!.generation);
  assert.deepEqual(staged.batch, { from: a.from, to: a.to, planHash: a.planHash });
});

// ---------------------------------------------------------------------------------------------------
// Round 25: Codex 1, 2, 5

/** s01 committed, then s03 staged and crashed after saving its first `saved` new rows; reloaded from storage. */
function crashedS03(saved: number) {
  const f = afterS01();
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  importInto(f, a, a.toSend.slice(0, saved).map((i) => storedFromPlan(a.plan[i])), { crash: true });
  return { f: reloadFake(f), a };
}
/** The committed 16/11 deposit moved by one nanosecond (its digest not recomputed). */
const nudgeDeposit = (f: Fake) => edit(f, (x) => x.activityType === "DEPOSIT" && x.localDate === NOV16, { instant: "2026-11-16T03:30:01.000000001+00:00" });

test("Codex 1: a committed row edited during recovery: refused at preview while rows remain, at read-back when all were saved", () => {
  // Two of s03's six rows saved; the 16/11 deposit then moved by a nanosecond: the preview refuses.
  const { f } = crashedS03(2);
  nudgeDeposit(f);
  const r = analyse(f, S03(), LISTINGS, TZ).analysis;
  // Refused on the digest before pairing (step 6): no plan, no batch status.
  assert.deepEqual([r.scope, r.refusals.map((x) => x.code), r.batch.kind], ["identity", ["digest"], "none"]);
  // With the digest recomputed, the same state is a recovery with rows still to send.
  const same = reloadFake(f);
  same.record = { ...same.record!, digest: digestOf(same.activities, same.record!.to) };
  const s = analyse(same, S03(), LISTINGS, TZ).analysis;
  assert.equal(s.batch.kind, "recovery");
  assert.ok(s.toSend.length > 0);
  // All six saved: the preview passes; the edit lands after it, and the read-back refuses.
  const { f: g, a } = crashedS03(6);
  const ok = analyse(g, S03(), LISTINGS, TZ).analysis;
  assert.deepEqual([ok.refusals, ok.toSend, ok.batch.kind], [[], [], "recovery"]);
  assert.equal(a.planHash, ok.planHash);
  nudgeDeposit(g);
  const back = commitPinned(ok, g.record!, g.activities);
  assert.ok(!back.ok);
  assert.equal(back.digestChanged, true);
});

test("Codex 2: a historical row not POSTED (DRAFT, PENDING, VOID) added during an all-saved recovery is listed by the read-back and refused", () => {
  // Round 27 (Codex 4): every status but POSTED, not just DRAFT.
  for (const status of ["DRAFT", "PENDING", "VOID"]) {
    const { f } = crashedS03(6);
    const r = analyse(f, S03(), LISTINGS, TZ).analysis;
    assert.deepEqual([r.refusals, r.toSend], [[], []]);
    const row: StoredActivity = { recordId: `ws1:historical-${status}`, activityType: "DEPOSIT", instant: "2026-11-18T03:30:09Z", localDate: "2026-11-18", amount: D("1"), fee: D("0"), tax: D("0"), currency: "INR", status };
    const back = commitPinned(r, f.record!, [...f.activities, row]);
    assert.ok(!back.ok, status);
    assert.deepEqual(back.notPosted, [row.recordId], status);
  }
});

test("Codex 5: a timezone change before import sends nothing and writes no keys; the batch is durable and open", () => {
  const f = emptyFake();
  const a = analyse(f, S01(), LISTINGS, TZ).analysis;
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i]));
  assert.throws(() => importInto(f, a, rows, { timezoneBeforeImport: "America/Los_Angeles" }), /timezone/);
  assert.deepEqual([f.activities, keysOf(f)], [[], {}]);
  // What reached storage: the staged record, its batch open.
  const stored = reloadFake(f);
  assert.deepEqual([stored.record!.to, stored.record!.batch], [null, { from: a.from, to: a.to, planHash: a.planHash }]);
});

test("Codex 3: a reloaded fake holds only what reached storage", () => {
  const f = emptyFake();
  const a = analyse(f, S01(), LISTINGS, TZ).analysis;
  // A batch held in memory only: the reload drops it.
  const memoryOnly: Fake = { ...f, record: { fingerprint: "x", timezone: TZ, generation: "g1", to: null, digest: "", intervalDates: [], batch: { from: a.from, to: a.to, planHash: a.planHash } } };
  assert.equal(reloadFake(memoryOnly).record, undefined);
  // A crashed append reloads with its staged batch, read back from storage.
  const { f: g } = crashedS03(1);
  assert.ok(g.record?.batch);
  assert.equal(serializeRecord(g.record), g.storage[accountKey(g.accountId)]);
});

// ---------------------------------------------------------------------------------------------------
// Round 26

/** ₹10 deposited on 16/11 and a ₹5 ETF buy that settles on 17/11 (made up): A is 16/11 alone, B is 16/11–17/11. */
const FIVE: CsvTrade = { date: NOV16, settle: NOV17, price: "5" };
const fiveA = () => parsedDay(NOV16, [FIVE], [{ kind: "dep", date: NOV16, amount: "10", balance: "10" }]);
const fiveB = (extra: CsvRow[] = []) => csvDrop({
  from: NOV16, to: NOV17, trades: [FIVE],
  rows: [{ kind: "dep", date: NOV16, amount: "10", balance: "10" }, { kind: "buy", date: NOV16, set: NOV17, amount: "5", balance: "5" }, ...extra],
});

test("Codex 1 (round 26): an overlapping drop that sends nothing still stages, writes and checks its settlement date's key", () => {
  const f = afterDrops(fiveA());
  assert.equal(f.record!.to, NOV16);
  const b = analyse(f, fiveB(), LISTINGS, TZ).analysis;
  assert.deepEqual([b.refusals, b.toSend], [[], []]);
  assert.deepEqual(iv(b.intervals[NOV17]), ["5", "5"]);
  // Staging lists the date.
  const staged = recordWithBatch(b, f.record, "unused");
  assert.ok(staged.intervalDates.includes(NOV17));
  // The checkpoint writes the key.
  importInto(f, b, []);
  assert.deepEqual([f.record!.to, f.record!.batch], [NOV17, undefined]);
  assert.ok(f.record!.intervalDates.includes(NOV17));
  assert.deepEqual(iv(getKey(f, f.record!.generation, NOV17)), ["5", "5"]);
  // A re-drop passes C5 against it.
  assert.deepEqual(codes(f, fiveB()), []);
});

test("agy 1 (round 26): history order on an overlapping drop takes only the rows after `to` as fresh (Goose_Bay, 31 Oct–1 Nov)", () => {
  // Round 27 (Codex 6): s11 c committed in America/Goose_Bay with its last 31 October rows at
  // 03:20:04Z and 03:20:05Z; then s11 c and d in one drop, overlapping the committed 31 October.
  const f = gooseCommitted();
  assert.equal(f.record!.to, "2009-10-31");
  const c = s11c();
  const d = s11d();
  const both: Statement = { ...c, period: { from: "2009-10-31", to: "2009-11-01" }, trades: [...c.trades, ...d.trades.map((t) => ({ ...t, position: t.position + 100 }))], ledger: [...c.ledger, ...d.ledger], openLots: d.openLots, openLotTotals: d.openLotTotals };
  const b = analyse(f, both, LISTINGS, GOOSE).analysis;
  assert.deepEqual(b.refusals, []);
  const buy = b.plan.find((p) => p.localDate === "2009-11-01" && p.role === "trade")!;
  assert.ok(b.toSend.includes(b.plan.indexOf(buy)));
  // 1 November's buy read back at 03:00:01Z: 00:00:01 on 1 November (−03:00, before the clocks went
  // back), earlier than the committed 31 October rows at 03:20:04Z, 23:20:04 on 31 October (−04:00).
  const early = "2009-11-01T03:00:01Z";
  const committed = f.activities.find((x) => x.instant === "2009-11-01T03:20:04Z")!;
  assert.deepEqual([localDateOf(Date.parse(early), GOOSE), localDateOf(Date.parse(committed.instant), GOOSE), committed.localDate], ["2009-11-01", "2009-10-31", "2009-10-31"]);
  const sent = b.toSend.map((i) => storedFromPlan(b.plan[i], GOOSE)).map((x) => (x.recordId === buy.row.sourceRecordId ? { ...x, instant: early } : x));
  const moved = sent.find((x) => x.recordId === buy.row.sourceRecordId)!;
  assert.equal(moved.localDate, "2009-11-01");
  const back = commitPinned(b, recordWithBatch(b, f.record, "unused"), [...f.activities, ...sent]);
  assert.ok(!back.ok);
  // Fresh rows only (dated after `to`): with the committed 31 October rows counted as fresh too,
  // nothing would be dated before the earliest, and the buy would go unreported here.
  assert.deepEqual(back.historyOrder, [moved.recordId]);
});

/** An all-saved s03 recovery after s01, past its preview: the analysis, the record and the stored rows. */
function allSavedS03() {
  const { f } = crashedS03(6);
  const r = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.deepEqual([r.refusals, r.toSend, r.batch.kind], [[], [], "recovery"]);
  assert.ok(commitPinned(r, f.record!, f.activities).ok);
  const saved = f.activities.filter((a) => a.localDate >= "2026-11-20");
  assert.equal(saved.length, 6);
  return { f, r, saved };
}

test("Codex 2 (round 26): a POSTED add-on row on 24/11 added during an all-saved recovery is an extra", () => {
  const { f, r } = allSavedS03();
  const extra: StoredActivity = { recordId: "ws1:round-26-extra", activityType: "DEPOSIT", instant: "2026-11-24T03:30:30+00:00", localDate: "2026-11-24", amount: D("1"), fee: D("0"), tax: D("0"), currency: "INR", status: "POSTED" };
  const back = commitPinned(r, f.record!, [...f.activities, extra]);
  assert.ok(!back.ok);
  assert.deepEqual(back.extras, [extra.recordId]);
});

test("Codex 3 (round 26): a second copy of a saved row added during an all-saved recovery is a duplicate", () => {
  const { f, r, saved } = allSavedS03();
  const back = commitPinned(r, f.record!, [...f.activities, { ...saved[2] }]);
  assert.ok(!back.ok);
  assert.deepEqual(back.duplicates, [saved[2].recordId]);
});

test("Codex 4 (round 26): a saved row flagged for review during an all-saved recovery differs", () => {
  const { f, r, saved } = allSavedS03();
  const back = commitPinned(r, f.record!, f.activities.map((a) => (a === saved[1] ? { ...a, needsReview: true } : a)));
  assert.ok(!back.ok);
  assert.deepEqual(back.differing, [saved[1].recordId]);
});

test("Codex 5 (round 26): an all-saved recovery's read-back throws when Wealthfolio's timezone moved", () => {
  const { f, r } = allSavedS03();
  assert.equal(f.record!.timezone, "Asia/Kolkata");
  assert.throws(() => commit(r, f.record!, f.activities, { timezoneNow: "America/Los_Angeles" }), /timezone/);
});

test("Codex 7 (round 26): an unset timezone (UTC) at each gate of the write protocol, on a Kolkata-pinned record", () => {
  const first = () => {
    const f = emptyFake();
    const a = analyse(f, S01(), LISTINGS, TZ).analysis;
    return { f, a, rows: a.toSend.map((i) => storedFromPlan(a.plan[i])) };
  };
  const durable = (f: Fake) => reloadFake(f).record!;
  const gates: ["timezoneBeforeImport" | "timezoneNow" | "timezoneBeforeRecord", boolean, boolean][] = [
    // gate, rows stored, keys written
    ["timezoneBeforeImport", false, false],
    ["timezoneNow", true, false],
    ["timezoneBeforeRecord", true, true],
  ];
  for (const [gate, rowsStored, keysWritten] of gates) {
    const { f, a, rows } = first();
    assert.throws(() => importInto(f, a, rows, { [gate]: undefined }), /timezone/, gate);
    assert.equal(f.activities.length, rowsStored ? rows.length : 0, gate);
    const keys = keysOf(f)[durable(f).generation] ?? {};
    assert.deepEqual(Object.keys(keys).sort(), keysWritten ? Object.keys(a.intervals).sort() : [], gate);
    assert.deepEqual([durable(f).to, durable(f).batch], [null, { from: a.from, to: a.to, planHash: a.planHash }], gate);
  }
});

// ---------------------------------------------------------------------------------------------------
// Round 27

test("Codex 1 (round 27): a saved sale's settlement date changed during an all-saved recovery differs", () => {
  const { f, r } = allSavedS03();
  const sale = f.activities.find((a) => a.activityType === "SELL" && a.localDate === "2026-11-24")!;
  assert.equal(sale.metadata!.settlementDate, "2026-11-25");
  const back = commitPinned(r, f.record!, f.activities.map((a) => (a === sale ? { ...a, metadata: { ...a.metadata!, settlementDate: "2026-11-26" } } : a)));
  assert.ok(!back.ok);
  assert.deepEqual(back.differing, [sale.recordId]);
});

test("Codex 2 (round 27): a saved sale and its STT fee swapped in time during an all-saved recovery both differ", () => {
  const { f, r } = allSavedS03();
  const sale = f.activities.find((a) => a.activityType === "SELL" && a.localDate === "2026-11-24")!;
  const fee = f.activities.find((a) => a.activityType === "FEE" && a.localDate === "2026-11-24")!;
  assert.ok(Date.parse(sale.instant) < Date.parse(fee.instant));
  const swapped = f.activities.map((a) => (a === sale ? { ...a, instant: fee.instant } : a === fee ? { ...a, instant: sale.instant } : a));
  const back = commitPinned(r, f.record!, swapped);
  assert.ok(!back.ok);
  assert.deepEqual([...back.differing].sort(), [sale.recordId, fee.recordId].sort());
});

test("Codex 3 (round 27): a listed committed key missing during an all-saved recovery fails C5", () => {
  const { f } = allSavedS03();
  assert.ok(getKey(f, f.record!.generation, "2026-11-19"));
  deleteKey(f, f.record!.generation, "2026-11-16");
  const r = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.equal(r.batch.kind, "recovery");
  assert.deepEqual(r.refusals, [{ code: "interval-missing", check: "C5", dates: ["2026-11-16"] }]);
});

test("Codex 5 (round 27): a BUY read back VOID on a first import blocks the checkpoint", () => {
  const a = analyse(emptyFake(), S01(), LISTINGS, TZ).analysis;
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i]));
  const record = recordWithBatch(a, undefined, "G1");
  assert.ok(commitPinned(a, record, rows).ok);
  const buy = rows.find((x) => x.activityType === "BUY")!;
  const back = commitPinned(a, record, rows.map((x) => (x === buy ? { ...x, status: "VOID" } : x)));
  assert.ok(!back.ok);
  assert.deepEqual(back.notPosted, [buy.recordId]);
});

test("agy 1 (round 27): a stored trade that isn't POSTED is left out of pendingAtTo", () => {
  // A ₹5 buy on 16/11 settling on 18/11, committed; then a drop of 17/11 alone with a settled ₹1 buy (made up).
  const trade: CsvTrade = { date: NOV16, settle: "2026-11-18", price: "5" };
  const f = afterDrops(parsedDay(NOV16, [trade], [{ kind: "dep", date: NOV16, amount: "10", balance: "10" }]));
  const next = () => parsedDay(NOV17, [{ date: NOV17, price: "1" }], [{ kind: "buy", date: NOV17, amount: "1", balance: "9" }], "10");
  const buy = f.activities.find((x) => x.activityType === "BUY")!;
  const posted = analyse(f, next(), LISTINGS, TZ).analysis;
  assert.deepEqual(posted.refusals, []);
  assert.deepEqual(posted.pendingAtTo.map((p) => [p.origin, p.recordId, p.settlementAmount.toString()]), [["stored", buy.recordId, "-5"]]);
  edit(f, (x) => x === buy, { status: "DRAFT" });
  const draft = analyse(f, next(), LISTINGS, TZ).analysis;
  assert.ok(draft.refusals.some((x) => x.code === "not-posted"));
  assert.deepEqual(draft.pendingAtTo, []);
});

test("agy 2 (round 27): history order counts only POSTED committed rows", () => {
  const fresh = [{ recordId: "ws1:fresh", localDate: NOV17, instant: "2026-11-17T03:30:01+00:00" }];
  const later: StoredActivity = { recordId: "ws1:committed", activityType: "DEPOSIT", instant: "2026-11-17T04:00:00+00:00", localDate: NOV16, amount: D("1"), fee: D("0"), tax: D("0"), currency: "INR", status: "POSTED" };
  assert.deepEqual(historyOrderViolations(fresh, [later], NOV16), ["ws1:fresh"]);
  assert.deepEqual(historyOrderViolations(fresh, [{ ...later, status: "DRAFT" }], NOV16), []);
});

// ---------------------------------------------------------------------------------------------------
// Round 28

const ETF_ISIN = "INF000Z01018";
const IND_ISIN = "INE000X01014";
/** LISTINGS with the ETF's asset not yet known (to be resolved by the host after `import`). */
const ETF_UNRESOLVED: Listings = { ...LISTINGS, [ETF_ISIN]: { ...LISTINGS[ETF_ISIN], assetId: undefined } };
/** At commit, the ETF "resolved" to the INDUSTRIES asset. */
const ETF_AS_IND: Listings = { ...LISTINGS, [ETF_ISIN]: { ...LISTINGS[ETF_ISIN], assetId: LISTINGS[IND_ISIN].assetId } };

test("Codex 1 (round 28): a saved sale gone from an all-saved recovery's read-back is missing; history is unchanged", () => {
  const { f, r } = allSavedS03();
  const sale = f.activities.find((a) => a.activityType === "SELL" && a.localDate === "2026-11-24")!;
  const back = commitPinned(r, f.record!, f.activities.filter((a) => a !== sale));
  assert.ok(!back.ok);
  assert.deepEqual([back.missing, back.digestChanged], [[sale.recordId], false]);
});

test("Codex 2 (round 28): each unresolved trade is checked against the host-resolved asset, not just the first per ISIN", () => {
  const a = analyse(emptyFake(), S01(), ETF_UNRESOLVED, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const rows = a.toSend.map((i) => storedFromPlan(a.plan[i]));
  const etf = rows.filter((x) => x.activityType === "BUY" && a.isinOf[x.recordId] === ETF_ISIN);
  assert.equal(etf.length, 2);
  assert.ok(etf.every((x) => x.assetId === undefined));
  const record = recordWithBatch(a, undefined, "G1");
  const as = (ids: Record<string, string>) => rows.map((x) => (x.recordId in ids ? { ...x, assetId: ids[x.recordId] } : x));
  assert.ok(commitPinned(a, record, as({ [etf[0].recordId]: "asset-exetf", [etf[1].recordId]: "asset-exetf" }), LISTINGS).ok);
  const back = commitPinned(a, record, as({ [etf[0].recordId]: "asset-exetf", [etf[1].recordId]: "asset-exind" }), LISTINGS);
  assert.ok(!back.ok);
  assert.deepEqual(back.unresolvedAssets, [etf[1].recordId]);
});

test("Codex 3 (round 28): a re-drop's committed trades are checked against the host-resolved asset too", () => {
  const f = afterS01();
  const a = analyse(f, S01(), ETF_UNRESOLVED, TZ).analysis;
  assert.deepEqual([a.refusals, a.toSend], [[], []]);
  const staged = recordWithBatch(a, f.record, "unused");
  assert.ok(commitPinned(a, staged, f.activities, LISTINGS).ok);
  const etf = f.activities.filter((x) => x.activityType === "BUY" && x.assetId === "asset-exetf").map((x) => x.recordId).sort();
  assert.equal(etf.length, 2);
  const back = commitPinned(a, staged, f.activities, ETF_AS_IND);
  assert.ok(!back.ok);
  assert.deepEqual([[...back.unresolvedAssets].sort(), back.digestChanged], [etf, false]);
});

test("Codex 4 (round 28): replay keeps a historical trade whose asset the drop's listings don't name", () => {
  const f = afterS01();
  // s03 trades the ETF and POWER only; the listings name nothing else.
  const { [IND_ISIN]: _, ...noIndustries } = LISTINGS;
  const a = analyse(f, S03(), noIndustries, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  const t1 = f.activities.find((x) => x.activityType === "BUY" && x.assetId === "asset-exind" && x.localDate === NOV16)!;
  const item = a.replay.find((x) => x.recordId === t1.recordId);
  assert.ok(item);
  assert.deepEqual([item.origin, item.type, item.localDate, item.cash.toString()], ["stored", "BUY", NOV16, "-701.3181"]);
});

test("Codex 5 (round 28): an append after history with an unparseable committed instant refuses every fresh row's order", () => {
  const f = afterS01();
  edit(f, (x) => x.localDate === "2026-11-18", { instant: "not an instant" });
  rehash(f);
  const a = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.equal(a.batch.kind, "none");
  const late = a.refusals.find((x) => x.code === "history-order");
  assert.ok(late && late.code === "history-order");
  assert.deepEqual([...late.recordIds].sort(), a.plan.map((p) => p.row.sourceRecordId).sort());
});

// ---------------------------------------------------------------------------------------------------
// Step 6: the early refusal (CodeRabbit, PR #6)

test("step 6: a changed timezone, another client code or an edited history stops the drop before pairing, with the same codes", () => {
  const cases: [string, Fake, Statement, string | undefined, string[]][] = [];
  // Timezone: Wealthfolio now on UTC.
  cases.push(["timezone", afterS01(), S03(), "UTC", ["timezone"]]);
  // Client code: the same drop with another client's code throughout.
  const other = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"].map((n) => read(`s03-next-day/${n}.csv`).split("ZZ0001").join("ZZ0002"))).statement!;
  cases.push(["client-code", afterS01(), other, TZ, ["client-code"]]);
  // Digest: a committed deposit's amount edited.
  const f = afterS01();
  edit(f, (x) => x.activityType === "DEPOSIT", { amount: D("1") });
  cases.push(["digest", f, S03(), TZ, ["digest"]]);
  // All three at once, with a gap and a DRAFT row: every cheap refusal is still listed.
  const g = afterS01();
  edit(g, (x) => x.activityType === "DEPOSIT", { status: "DRAFT" });
  const gap = { ...other, period: { from: "2026-11-23", to: "2026-11-25" } };
  cases.push(["all", g, gap, "UTC", ["timezone", "gap", "client-code", "not-posted", "digest"]]);
  for (const [name, fake, st, tz, want] of cases) {
    const builds = reads.builds;
    const a = analyse(fake, st, LISTINGS, tz).analysis;
    assert.equal(reads.builds, builds + 1, name);
    assert.deepEqual(a.refusals.map((r) => r.code), want, name);
    assert.equal(a.scope, "identity", name);
    // No pairing or C5 work at all, no rounding and no plan.
    assert.deepEqual([a.pairing.due, a.pairing.searchWork, a.pairing.rowsExamined, a.pairing.complete, a.interval, a.relaxed, a.rounding.computed], [[], 0, 0, false, undefined, undefined, false], name);
    assert.deepEqual([a.plan, a.toSend, a.intervals, a.holdingsCheck, a.recordBytes], [[], [], {}, false, 0], name);
    // The replay still holds the built activities (C7–C9 run), but no rounding.
    const built = build(st, LISTINGS, f.record!.timezone);
    const rebuilt = a.replay.filter((x) => x.origin === "rebuilt").map((x) => x.recordId).sort();
    assert.deepEqual(rebuilt, built.activities.map((x) => x.row.sourceRecordId).sort(), name);
    assert.throws(() => recordWithBatch(a, fake.record, "G9"), /refused drop/, name);
  }
});

test("step 6: a gap, a DRAFT row or an open batch alone doesn't stop the drop before pairing", () => {
  const gap = analyse(afterS01(), { ...S03(), period: { from: "2026-11-23", to: "2026-11-25" } }, LISTINGS, TZ).analysis;
  assert.equal(gap.scope, "full");
  assert.equal(gap.refusals[0].code, "gap");
  assert.ok(gap.pairing.due.length > 0);
  // Another drop's batch open (s03 staged, two rows saved): refused on it, after the full analysis.
  const { f: open } = crashedS03(2);
  const other = analyse(open, S02(), LISTINGS, TZ).analysis;
  assert.equal(other.scope, "full");
  assert.ok(other.refusals.some((r) => r.code === "open-batch"));
  assert.ok(other.pairing.due.length > 0);
  const f = afterS01();
  f.activities = [...f.activities, { ...f.activities[0], recordId: "ws1:later-draft", localDate: "2026-11-20", status: "DRAFT" }];
  const draft = analyse(f, S03(), LISTINGS, TZ).analysis;
  assert.equal(draft.scope, "full");
  assert.ok(draft.refusals.some((r) => r.code === "not-posted"));
  assert.ok(draft.pairing.due.length > 0);
});
