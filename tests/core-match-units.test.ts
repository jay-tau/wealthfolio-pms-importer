// Unit tests of step 5's edges that the fixtures don't reach: C11's local date, same-day order and asset comparison,
// not-POSTED and needs-review rows, rows after `to` without a batch, duplicate record IDs, the
// digest's order independence, and the commit's verification of stored rows against the plan.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  type AccountRecord, type Listings, type StoredActivity, type StoredState, batchStatus, build, commit, computeRounding, digestOf, economicOfPlanned, pairSettlements,
  checkDrop, planHash, recordId, recordWithBatch, replaySet, roundingActivity, tradeMetadata, timezoneMatches,
} from "../src/core/index.ts";

/** Hand-built statements get footers rebuilt from their rows (refoot), so C5's footers pass (step 6). */
const analyse = (f: Fake, st: Statement, l: Listings, tz: string | undefined) => analyseFake(f, refoot(st), l, tz);
/**
 * `commit` with Wealthfolio's timezone unchanged since the drop was pinned (the record's own zone):
 * the case nearly every read-back test means. The timezone check itself is tested on `commit`.
 */
const commitPinned = (a: Parameters<typeof commit>[0], record: AccountRecord, rows: readonly StoredActivity[], resolved?: Listings) =>
  commit(a, record, rows, { timezoneNow: record.timezone, ...(resolved ? { resolved } : {}) });

import { Decimal, type LedgerRow, type Statement, type Trade, readDrop } from "../src/wealthspectrum/index.ts";
import { type Fake, analyse as analyseFake, emptyFake, getKey, importInto, setKey, storedFromPlan, view } from "./support/stored-fake.ts";
import { refoot } from "./support/refoot.ts";
import { type CsvRow, csvDrop } from "./support/csv-drop.ts";

const read = (p: string) => readFileSync("tests/fixtures/" + p, "utf8");
const files = (dir: string, names: string[]) => readDrop(names.map((n) => read(`${dir}/${n}.csv`))).statement!;
const S01 = () => files("s01-inception", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"]);
const S02 = () => files("s02-overlap", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"]);
const TZ = "Asia/Kolkata";
const LISTINGS: Listings = {
  INE000X01014: { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: "asset-exind" },
  INE000Y01012: { symbol: "EXPOW", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: "asset-expow" },
  INF000Z01018: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF", assetId: "asset-exetf" },
};

function afterS01(): Fake {
  const f = emptyFake();
  const { analysis } = analyse(f, S01(), LISTINGS, TZ);
  importInto(f, analysis, analysis.toSend.map((i) => storedFromPlan(analysis.plan[i])));
  return f;
}
const on19 = (f: Fake) => f.activities.findIndex((a) => a.localDate === "2026-11-19" && a.activityType === "BUY");
const edit = (f: Fake, i: number, change: Partial<StoredActivity>) => {
  f.activities = f.activities.map((a, j) => (j === i ? { ...a, ...change } : a));
};
const codes = (f: Fake) => analyse(f, S02(), LISTINGS, TZ).analysis.refusals.map((r) => r.code);

/** Shift every stored instant by `ms`, as if the stored rows had been written under other tz rules. */
function shifted(f: Fake, ms: number): Fake {
  const out = { ...f, activities: f.activities.map((a) => ({ ...a, instant: new Date(Date.parse(a.instant) + ms).toISOString().slice(0, 19) + "+00:00" })) };
  // The record's digest covers the rows as stored.
  out.record = { ...f.record!, digest: digestOf(out.activities, f.record!.to) };
  return out;
}
const S03 = () => files("s03-next-day", ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"]);
function afterS01S03(): Fake {
  const f = afterS01();
  const { analysis } = analyse(f, S03(), LISTINGS, TZ);
  importInto(f, analysis, analysis.toSend.map((i) => storedFromPlan(analysis.plan[i])));
  return f;
}

test("C11 after a tz rules change: stored instants all an hour off still pass (same local dates and same-day order)", () => {
  for (const ms of [3_600_000, -3_600_000]) {
    const f = shifted(afterS01S03(), ms);
    // s02 compares the committed 19/11 to 25/11; s01 again compares 16/11 to 19/11.
    assert.deepEqual(codes(f), []);
    const a = analyse(f, S01(), LISTINGS, TZ).analysis;
    assert.deepEqual(a.refusals, []);
    // Replay gives each committed row its stored instant; the plan keeps the rebuilt one (round 19).
    for (const s of f.activities.filter((x) => x.localDate >= a.from && x.localDate <= a.to)) {
      const p = a.plan.find((x) => x.row.sourceRecordId === s.recordId)!;
      assert.equal(a.replay.find((x) => x.recordId === s.recordId)!.instant, s.instant);
      assert.notEqual(Date.parse(p.instant), Date.parse(s.instant));
    }
  }
});

test("C11 refuses a swapped same-day order, and an instant that crossed midnight", () => {
  const f = afterS01S03();
  const day = f.activities.filter((a) => a.localDate === "2026-11-19");
  const [x, y] = [f.activities.indexOf(day[0]), f.activities.indexOf(day[1])];
  const [ix, iy] = [day[0].instant, day[1].instant];
  edit(f, x, { instant: iy });
  edit(f, y, { instant: ix });
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["overlap"]);
  assert.deepEqual(a.overlap.differing.map((d) => [d.recordId, d.fields]).sort(), [[day[0].recordId, ["dayOrder"]], [day[1].recordId, ["dayOrder"]]].sort());

  // A 19/11 row read as 20/11 under new rules: its local date differs.
  const g = afterS01S03();
  const i = on19(g);
  edit(g, i, { localDate: "2026-11-20", instant: "2026-11-19T18:30:03+00:00" });
  g.record = { ...g.record!, digest: digestOf(g.activities, g.record!.to) };
  const b = analyse(g, S02(), LISTINGS, TZ).analysis;
  assert.ok(b.overlap.differing.some((d) => d.recordId === g.activities[i].recordId && d.fields.includes("localDate")));
});

test("C11 compares instants by local date and rank, so any offset text for the same instant passes", () => {
  const f = afterS01();
  const i = on19(f);
  const utc = f.activities[i].instant;
  edit(f, i, { instant: utc.replace("T03:30:", "T09:00:").replace("+00:00", "+05:30") });
  assert.deepEqual(codes(f), []);
});

test("C11 lists each differing field; asset is compared only when the plan has an assetId", () => {
  const f = afterS01();
  edit(f, on19(f), { assetId: "asset-other", fee: f.activities[0].fee.add(f.activities[0].amount) });
  // The digest recomputed, so the drop gets as far as C11.
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.overlap.differing.map((d) => d.fields), [["asset", "fee"]]);
  const { INE000Y01012: power, ...rest } = LISTINGS;
  const noAsset = { ...rest, INE000Y01012: { ...power, assetId: undefined } } as Listings;
  // Without the listing's assetId, only the fee differs.
  const b = analyse(f, S02(), JSON.parse(JSON.stringify(noAsset)), TZ).analysis;
  assert.deepEqual(b.overlap.differing.map((d) => d.fields), [["fee"]]);
});

test("a stored row that isn't POSTED or needs review refuses the drop", () => {
  const f = afterS01();
  edit(f, on19(f), { status: "DRAFT" });
  // A DRAFT committed row leaves the digest (POSTED rows only), which stops the drop before pairing.
  assert.deepEqual(codes(f), ["not-posted", "digest"]);
  for (const status of ["PENDING", "posted", ""]) {
    const h = afterS01();
    edit(h, on19(h), { status });
    assert.ok(codes(h).includes("not-posted"), status);
  }
  const g = afterS01();
  edit(g, on19(g), { needsReview: true });
  assert.deepEqual(codes(g), ["overlap"]);
});

test("without a batch, no add-on row may be dated after the record's `to`; none at all before the first import", () => {
  const f = afterS01();
  const extra = { ...f.activities[0], recordId: "ws1:extra", localDate: "2026-11-23", instant: "2026-11-23T03:30:09+00:00" };
  f.activities = [...f.activities, extra];
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["overlap"]);
  assert.deepEqual(a.overlap.afterToUnexplained, ["ws1:extra"]);

  const g = emptyFake();
  g.activities = [extra];
  assert.ok(analyse(g, S01(), LISTINGS, TZ).analysis.overlap.afterToUnexplained.includes("ws1:extra"));
});

test("a record ID stored twice refuses the drop", () => {
  const f = afterS01();
  f.activities = [...f.activities, f.activities[on19(f)]];
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.equal(a.overlap.duplicates.length, 1);
  assert.ok(a.refusals.some((r) => r.code === "overlap"));
});

test("the digest doesn't depend on the stored order, and covers only POSTED rows dated ≤ `to`", () => {
  const f = afterS01();
  const d = digestOf(f.activities, "2026-11-19");
  assert.equal(digestOf([...f.activities].reverse(), "2026-11-19"), d);
  assert.notEqual(digestOf(f.activities, "2026-11-18"), d);
  assert.equal(digestOf(f.activities, null), digestOf([], null));
  assert.equal(f.record!.digest, d);
  // A row that isn't POSTED, dated inside the committed period, isn't part of the digest.
  const draft: StoredActivity = { ...f.activities[0], recordId: "ws1:in-period-draft", localDate: "2026-11-17", status: "DRAFT" };
  assert.equal(digestOf([...f.activities, draft], "2026-11-19"), d);
  assert.notEqual(digestOf([...f.activities, { ...draft, status: "POSTED" }], "2026-11-19"), d);
});

test("commit verifies the stored rows: a missing, changed or extra row stops the checkpoint", () => {
  const f = emptyFake();
  const { analysis } = analyse(f, S01(), LISTINGS, TZ);
  const rows = analysis.toSend.map((i) => storedFromPlan(analysis.plan[i]));
  const record = recordWithBatch(analysis, undefined, "G1");
  assert.ok(commitPinned(analysis, record, rows).ok);
  const missing = commitPinned(analysis, record, rows.slice(1));
  assert.ok(!missing.ok && missing.missing.length === 1);
  const changed = commitPinned(analysis, record, rows.map((r, i) => (i === 0 ? { ...r, amount: r.amount.add(r.amount) } : r)));
  assert.ok(!changed.ok && changed.differing.length === 1);
  const extra = commitPinned(analysis, record, [...rows, { ...rows[0], recordId: "ws1:extra" }]);
  assert.ok(!extra.ok && extra.extras.length === 1);
  assert.throws(() => recordWithBatch({ ...analysis, refusals: [{ code: "digest", check: "C3" }] }, undefined, "G1"));
});

test("rounding activities: FEE for negative, CREDIT REFUND with isExternal false for positive, last on their day", () => {
  const { analysis } = analyse(emptyFake(), S01(), LISTINGS, TZ);
  assert.ok(analysis.rounding.computed);
  // Both kinds occur in s01, so the loop checks each.
  assert.deepEqual([...new Set(analysis.rounding.activities.map((r) => r.row.activityType))].sort(), ["CREDIT", "FEE"]);
  for (const r of analysis.rounding.activities) {
    const credit = r.cash.sign() > 0;
    assert.equal(r.row.activityType, credit ? "CREDIT" : "FEE");
    assert.equal(r.row.subtype, credit ? "REFUND" : undefined);
    assert.equal(r.row.isExternal, credit ? false : undefined);
    assert.equal(r.row.description, "Cash rounding");
    assert.equal(r.row.comment, `${credit ? "+" : "−"}₹${r.row.amount} · brings cash to the PMS Bank Book balance for ${r.localDate.slice(8)}/${r.localDate.slice(5, 7)}/${r.localDate.slice(0, 4)}`);
    assert.equal(r.row.symbol, "");
    assert.equal(r.row.amount, r.cash.abs().toString());
    // Sent as a valid, non-draft activity (round 28, Codex 6), so Wealthfolio stores it POSTED.
    assert.deepEqual([r.row.isDraft, r.row.isValid], [false, true]);
    const day = analysis.plan.filter((p) => p.localDate === r.localDate);
    assert.equal(day[day.length - 1], r);
  }
});

test("rounding labels keep exact amounts, the date's ID and time, and never enter the plan hash", () => {
  const source = S01().ledger[0].source;
  const cases = [
    ["0.0034", "CREDIT", "REFUND", "+₹0.0034 · brings cash to the PMS Bank Book balance for 16/11/2026"],
    ["-0.0034", "FEE", undefined, "−₹0.0034 · brings cash to the PMS Bank Book balance for 16/11/2026"],
    ["12.3456", "CREDIT", "REFUND", "+₹12.3456 · brings cash to the PMS Bank Book balance for 16/11/2026"],
    ["-12.3456", "FEE", undefined, "−₹12.3456 · brings cash to the PMS Bank Book balance for 16/11/2026"],
  ] as const;
  for (const [value, type, subtype, comment] of cases) {
    const r = roundingActivity("2026-11-16", D(value), 3, TZ, source)!;
    assert.deepEqual([r.row.description, r.row.comment, r.row.amount, r.row.activityType, r.row.subtype, r.row.isExternal],
      ["Cash rounding", comment, D(value).abs().toString(), type, subtype, type === "CREDIT" ? false : undefined]);
    assert.deepEqual([r.row.sourceRecordId, r.row.date, r.instant],
      [recordId(["rounding", "2026-11-16"]), "2026-11-16T09:00:03+05:30", "2026-11-16T03:30:03+00:00"]);
    const old = { ...r, row: { ...r.row, description: undefined, comment: "Rounding" } };
    assert.deepEqual(economicOfPlanned(r), economicOfPlanned(old));
    assert.equal(planHash([r]), planHash([old]));
    const alone = roundingActivity("2026-11-16", D(value), 3, TZ, source, "sales of 13/11/2026")!;
    assert.deepEqual([alone.row.description, alone.row.comment, planHash([alone])], ["Cash rounding · sales of 13/11/2026", comment, planHash([r])]);
  }
});

test("a rounding alone on its date says which earlier trades it's for; any other keeps the plain title", () => {
  const buy = (date: string, settle: string, price: string) => ({ date, settle, price });
  /** Each rounding's date and title, for these trades with their ledger rows. */
  const titles = (trades: { side?: "Buy" | "Sell"; date: string; settle: string; price: string }[]) => {
    let balance = D("1000");
    const rows: CsvRow[] = [{ kind: "dep", date: "2026-11-16", amount: "1000", balance: "1000" }];
    for (const t of trades) {
      const amount = D(t.price).round(2);
      balance = t.side === "Sell" ? balance.add(amount) : balance.sub(amount);
      rows.push({ kind: t.side === "Sell" ? "sell" : "buy", date: t.date, set: t.settle, amount: amount.toString(), balance: balance.toString() });
    }
    // (The parser wants a Capital Gain/Loss report with a sale; nothing here reads it.)
    const gains = [{ saleDate: "2026-11-18", qty: "1", saleAmount: "11", ref: "SL1", purchaseDate: "2026-11-17", purchaseAmount: "10", gain: "1" }];
    const st = csvDrop({ from: "2026-11-16", to: "2026-11-19", trades, rows, ...(trades.some((t) => t.side === "Sell") ? { gains } : {}) });
    const stored: StoredState = { activities: [], intervals: {} };
    const built = build(st, LISTINGS, TZ);
    const r = computeRounding(st, built, stored, pairSettlements(st, built, stored));
    assert.ok(r.computed);
    return r.activities.map((a) => [a.localDate, a.row.description, a.settles]);
  };
  const plain = (date: string) => [date, "Cash rounding", undefined];
  const on19 = (text: string) => ["2026-11-19", `Cash rounding · ${text}`, text];
  assert.deepEqual(titles([buy("2026-11-18", "2026-11-19", "10.001")]), [on19("buy of 18/11/2026")]);
  assert.deepEqual(titles([buy("2026-11-18", "2026-11-19", "10.001"), buy("2026-11-18", "2026-11-19", "10.002")]), [on19("buys of 18/11/2026")]);
  assert.deepEqual(titles([buy("2026-11-17", "2026-11-19", "10.001"), buy("2026-11-18", "2026-11-19", "10.002")]), [on19("buys of 17/11/2026 and 18/11/2026")]);
  assert.deepEqual(titles([buy("2026-11-16", "2026-11-19", "10.001"), buy("2026-11-17", "2026-11-19", "10.001"), buy("2026-11-18", "2026-11-19", "10.002")]),
    [on19("buys of 16/11/2026, 17/11/2026 and 18/11/2026")]);
  assert.deepEqual(titles([buy("2026-11-17", "2026-11-17", "10.001"), { side: "Sell", ...buy("2026-11-18", "2026-11-19", "11.001") }]), [plain("2026-11-17"), on19("sale of 18/11/2026")]);
  assert.deepEqual(titles([buy("2026-11-17", "2026-11-17", "10.001"), { side: "Sell", ...buy("2026-11-18", "2026-11-19", "11.001") }, buy("2026-11-18", "2026-11-19", "10.002")]),
    [plain("2026-11-17"), on19("trades of 18/11/2026")]);
  // Something else on the 19th: the rounding belongs to a day the list already explains.
  assert.deepEqual(titles([buy("2026-11-18", "2026-11-19", "10.001"), buy("2026-11-19", "2026-11-19", "10.001")]), [plain("2026-11-19")]);
  // The sales of s01 settle on the 20th: a drop that also has them (s02) and one that starts after them (s03) name them alike.
  for (const drop of [S02(), S03()]) {
    const r = analyse(afterS01(), drop, LISTINGS, TZ).analysis.plan.find((p) => p.localDate === "2026-11-20")!;
    assert.deepEqual([r.role, r.row.description], ["rounding", "Cash rounding · sales of 19/11/2026"]);
  }
});

// ---------------------------------------------------------------------------------------------------
// Pairing (spec §3.6): maximum matching.

const D = Decimal.parse;
/** s01 plus two 18/11 ETF buys (A: 609.595, B: 609.59) and their Buy rows (−609.59, then −609.60). */
function twoBuys(): { st: Statement; empty: StoredState } {
  const st = S01();
  const t5 = st.trades.find((t) => t.tradeDate === "2026-11-18")!;
  const n = st.trades.length;
  const trade = (price: string, k: number): Trade => ({
    ...t5, quantity: D("1"), unitPrice: D(price), brkg: D("0"), stt: D("0"), settlementAmount: D(price), position: n + k,
    source: { ...t5.source, record: 900 + k },
  });
  const t5row = st.ledger.find((r) => r.kind === "Buy" && r.setDate === "2026-11-18")!;
  const row = (amount: string, k: number): LedgerRow => ({ ...t5row, buySell: D(amount), source: { ...t5row.source, record: 950 + k } });
  const at = st.ledger.indexOf(t5row) + 1;
  return {
    st: { ...st, trades: [...st.trades, trade("609.595", 0), trade("609.59", 1)], ledger: [...st.ledger.slice(0, at), row("-609.59", 0), row("-609.6", 1), ...st.ledger.slice(at)] },
    empty: { activities: [], intervals: {} },
  };
}

test("pairing finds the complete matching a first-come assignment would miss", () => {
  const { st, empty } = twoBuys();
  const built = build(st, LISTINGS, TZ);
  assert.deepEqual(built.problems, []);
  const p = pairSettlements(st, built, empty);
  assert.ok(p.complete);
  // A (609.595) fits both rows but must take −609.60, leaving −609.59 for B (609.59 fits only it).
  const rowOf = (amount: string) => p.pairs.find((x) => x.kind === "trade" && p.due[x.due].amount.eq(D(amount)))!.row;
  assert.equal(st.ledger[rowOf("609.595")].buySell.toString(), "-609.6");
  assert.equal(st.ledger[rowOf("609.59")].buySell.toString(), "-609.59");
});

test("pairing finds a complete matching when two legs fit each other's rows; which one doesn't matter", () => {
  const { st, empty } = twoBuys();
  // A at 609.592 fits T5's −609.59 row and the added −609.59 row, as T5 (609.591) does; B (609.596)
  // fits only −609.60. So T5 and A can take the two −609.59 rows either way round: C5 reads the rows,
  // not the pairs (spec §3.6), so either is the drop's.
  const trades = st.trades.map((t) => (t.source.record === 900 ? { ...t, unitPrice: D("609.592") } : t.source.record === 901 ? { ...t, unitPrice: D("609.596") } : t));
  const st2 = { ...st, trades };
  const built = build(st2, LISTINGS, TZ);
  const t5Row = st2.ledger.findIndex((r) => r.kind === "Buy" && r.setDate === "2026-11-18");
  const p = pairSettlements(st2, built, empty);
  assert.ok(p.complete);
  const rowOf = (amount: string) => p.pairs.find((x) => x.kind === "trade" && p.due[x.due].amount.eq(D(amount)))!.row;
  assert.deepEqual([rowOf("609.591"), rowOf("609.592")].sort((x, y) => x - y), [t5Row, t5Row + 1]);
  assert.equal(st2.ledger[rowOf("609.596")].buySell.toString(), "-609.6");
  // The same drop pairs the same way every time.
  assert.deepEqual(pairSettlements(st2, built, empty).pairs, p.pairs);
});

test("pairing tolerates exactly ₹0.005 and no more, on either side", () => {
  const { st, empty } = twoBuys();
  for (const [price, ok] of [["609.595", true], ["609.5951", false], ["609.585", true], ["609.5849", false]] as const) {
    const trades = st.trades.filter((t) => t.source.record !== 900).map((t) => (t.source.record === 901 ? { ...t, unitPrice: D(price) } : t));
    const ledger = st.ledger.filter((r) => r.source.record !== 951);
    const s2 = { ...st, trades, ledger };
    assert.equal(pairSettlements(s2, build(s2, LISTINGS, TZ), empty).complete, ok, price);
  }
});

// ---------------------------------------------------------------------------------------------------
// Rounding on a date whose time can't be given (spec §3.7).

/** Map dates in strings (whole or as a prefix) and object keys, keeping Decimals and Maps. */
function remap<T>(x: T, dates: Record<string, string>): T {
  const r = (v: unknown): unknown => {
    if (typeof v === "string") {
      const d = v.slice(0, 10);
      return d in dates ? dates[d] + v.slice(10) : v;
    }
    if (v instanceof Decimal) return v;
    if (v instanceof Map) return new Map([...v].map(([k, w]) => [r(k), r(w)]));
    if (Array.isArray(v)) return v.map(r);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, w]) => [r(k), r(w)]));
    return v;
  };
  return r(x) as T;
}
const dayMap = (days: string[]) => Object.fromEntries(
  ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-23", "2026-11-24", "2026-11-25"].map((d, i) => [d, days[i]]),
);

test("a rounding on a date the pinned zone skipped is the builder's typed problem, and nothing is built", () => {
  // Pacific/Apia skipped 30/12/2011. s03's 20/11 (carry-in legs and a rounding only) lands on it.
  const map = dayMap(["2011-12-26", "2011-12-27", "2011-12-28", "2011-12-29", "2011-12-30", "2011-12-31", "2012-01-01", "2012-01-02"]);
  const tz = "Pacific/Apia";
  const f = emptyFake();
  const first = analyse(f, remap(S01(), map), LISTINGS, tz).analysis;
  assert.deepEqual(first.refusals, []);
  importInto(f, first, first.toSend.map((i) => storedFromPlan(first.plan[i], tz)));
  const st = remap(S03(), map);
  const { built, analysis: a } = analyse(f, st, LISTINGS, tz);
  const t = a.refusals.find((r) => r.code === "time");
  assert.ok(t && t.code === "time");
  assert.equal(t.problem.code, "skipped-local-time");
  assert.equal(t.problem.report, "bankBook");
  const last30 = st.ledger.filter((r) => r.setDate === "2011-12-30").at(-1)!;
  assert.equal(t.problem.record, last30.source.record);
  // The position in full (round 26, Codex 8): the Bank Book is the drop's second file, and the
  // physical line is 14, three past the record number: the quoted address spans four lines.
  assert.deepEqual([t.problem.file, t.problem.record, t.problem.line], [2, 11, 14]);
  assert.deepEqual([last30.source.file, last30.source.line], [2, 14]);
  assert.ok(!/Apia|2011|EXAMPLE|ZZ0001/.test(t.problem.message));
  assert.deepEqual(a.plan, []);
  assert.deepEqual(a.toSend, []);
  // The replay still holds the built trades (round 1, item 3): C7–C9 pass; C6 and C11 aren't evaluated where they would apply (here neither does).
  const account = { isActive: true, isArchived: false, currency: "INR", accountType: "SECURITIES", trackingMode: "TRANSACTIONS", foreignActivities: 0 };
  const rep = checkDrop({ statement: refoot(st), built, analysis: a, account });
  const status = Object.fromEntries(rep.checks.map((c) => [c.check, c.status]));
  assert.deepEqual([status.C7, status.C8, status.C9, status.C6, status.C11], ["pass", "pass", "pass", "not-applicable", "not-applicable"]);
  assert.deepEqual(rep.other.map((x) => x.code), ["skipped-local-time"]);
});

test("a period outside 1990 … 2099 is refused first; a rounding there would be the builder's date-out-of-range", () => {
  // s01 committed in 2026, then its stored state and s03 moved so that 20/11 is 31/12/1989.
  const map = dayMap(["1989-12-27", "1989-12-28", "1989-12-29", "1989-12-30", "1989-12-31", "1990-01-01", "1990-01-02", "1990-01-03"]);
  const f = remap(afterS01(), map);
  f.activities = f.activities.map((a) => ({ ...a, metadata: a.metadata ? remap(a.metadata, map) : undefined }));
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const st = remap(S03(), map);
  const a = analyse(f, st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["period-out-of-range"]);
  const r = a.refusals[0];
  assert.ok(r.code === "period-out-of-range" && r.problem.code === "date-out-of-range");
  assert.deepEqual(a.plan, []);
  // The rounding path itself, below the period check.
  const built = build(st, LISTINGS, TZ);
  const stored = view(f);
  const rounding = computeRounding(st, built, stored, pairSettlements(st, built, stored));
  assert.ok(!rounding.computed && rounding.reason === "time" && rounding.problem.code === "date-out-of-range");
  // A parser-valid `to` of 9999-12-31 is refused the same way, before the gap rule's next-day arithmetic.
  for (const period of [{ from: "2026-11-20", to: "9999-12-31" }, { from: "1989-12-31", to: "2026-11-25" }]) {
    const b = analyse(afterS01(), { ...S03(), period }, LISTINGS, TZ).analysis;
    assert.deepEqual(b.refusals.map((x) => x.code), ["period-out-of-range"]);
  }
  for (const period of [{ from: "1990-01-01", to: "2026-11-25" }, { from: "2026-11-20", to: "2099-12-31" }]) {
    const b = analyse(afterS01(), { ...S03(), period }, LISTINGS, TZ).analysis;
    assert.ok(!b.refusals.some((x) => x.code === "period-out-of-range"));
  }
});

// ---------------------------------------------------------------------------------------------------
// Edges found by the mutation pass.

test("tradeMetadata needs all four string fields, on BUY and SELL only", () => {
  const f = afterS01();
  const t = f.activities.find((a) => a.activityType === "BUY")!;
  assert.ok(tradeMetadata(t));
  for (const bad of [{ nameHash: 1 }, { stt: "x" }, { settlementAmount: 2 }, { settlementDate: "19/11/2026" }]) {
    assert.equal(tradeMetadata({ ...t, metadata: { ...t.metadata, ...bad } }), undefined, JSON.stringify(bad));
  }
  assert.equal(tradeMetadata({ ...t, activityType: "FEE" }), undefined);
  assert.equal(tradeMetadata({ ...t, metadata: undefined }), undefined);
});

test("C11 compares the external flag on CREDIT rows only", () => {
  const f = afterS01();
  // A FEE on 19/11 (T6's STT): a stray external flag on a FEE isn't compared.
  const fee = f.activities.findIndex((a) => a.localDate === "2026-11-19" && a.activityType === "FEE");
  edit(f, fee, { isExternal: true });
  assert.deepEqual(codes(f), []);
  // 17/11's rounding is a CREDIT; re-drop s01 with it marked external.
  const g = afterS01();
  const c = g.activities.findIndex((a) => a.activityType === "CREDIT" && a.localDate === "2026-11-17");
  edit(g, c, { isExternal: true });
  g.record = { ...g.record!, digest: digestOf(g.activities, g.record!.to) };
  const a = analyse(g, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.overlap.differing.map((d) => d.fields), [["isExternal"]]);
});

test("the plan hash ignores instants and assetIds but not the plan", () => {
  const { analysis } = analyse(emptyFake(), S01(), LISTINGS, TZ);
  const moved = analysis.plan.map((p) => ({ ...p, instant: new Date(Date.parse(p.instant) + 3_600_000).toISOString() }));
  assert.equal(planHash(moved), analysis.planHash);
  const noAsset = analysis.plan.map((p) => ({ ...p, row: { ...p.row, assetId: undefined } }));
  assert.equal(planHash(noAsset), analysis.planHash);
  const reordered = analysis.plan.map((p, i) => (i === 0 ? { ...p, order: p.order + 1 } : p));
  assert.notEqual(planHash(reordered), analysis.planHash);
  assert.notEqual(planHash(analysis.plan.slice(1)), analysis.planHash);
  // Decimals are compared canonically.
  const p = analysis.plan.find((x) => x.row.quantity)!;
  assert.equal(economicOfPlanned({ ...p, row: { ...p.row, quantity: p.row.quantity + ".000" } }).quantity, p.row.quantity);
});

test("a batch matches only the same from, to and plan hash", () => {
  const batch = { from: "2026-11-16", to: "2026-11-19", planHash: "h" };
  const rec = { fingerprint: "", timezone: TZ, generation: "G1", to: null, digest: "", intervalDates: [], batch };
  assert.equal(batchStatus(rec, "2026-11-16", "2026-11-19", "h").kind, "recovery");
  for (const [f, t, h] of [["2026-11-17", "2026-11-19", "h"], ["2026-11-16", "2026-11-18", "h"], ["2026-11-16", "2026-11-19", "other"]]) {
    assert.equal(batchStatus(rec, f, t, h).kind, "other");
  }
  assert.equal(batchStatus({ ...rec, batch: undefined }, "2026-11-16", "2026-11-19", "h").kind, "none");
});

test("a stored row after `to` that the plan has is still refused without this drop's batch", () => {
  const f = afterS01();
  const s02 = analyse(f, S02(), LISTINGS, TZ).analysis;
  const later = s02.plan.find((p) => p.localDate === "2026-11-23")!;
  f.activities = [...f.activities, storedFromPlan(later)];
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.overlap.afterToUnexplained, [later.row.sourceRecordId]);
  assert.ok(a.refusals.some((r) => r.code === "overlap"));
});

test("timezones: an empty or missing setting means UTC", () => {
  assert.ok(timezoneMatches("", "UTC"));
  assert.ok(timezoneMatches(undefined, ""));
  assert.ok(!timezoneMatches("", TZ));
});

test("C5 start: the walk starts from the overlap of the stored key and the opening band", () => {
  const f = afterS01();
  // Widen the stored 18/11 key so the opening band (6763.50 ± 0.005) cuts it.
  setKey(f, f.record!.generation, "2026-11-18", { lo: D("6763.4951"), hi: D("6763.5099") });
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual([a.interval!.from.lo.toString(), a.interval!.from.hi.toString()], ["6763.4951", "6763.505"]);
  // T6 −(749.85 ± 0.005) from there: [6013.6401, 6013.66] ∩ [6013.645, 6013.655].
  assert.deepEqual([a.interval!.rows[0].lo.toString(), a.interval!.rows[0].hi.toString()], ["6013.645", "6013.655"]);
  assert.deepEqual(a.refusals, []);
  // A committed key that differs only in its upper bound is refused.
  const g = afterS01();
  const k = getKey(g, g.record!.generation, "2026-11-19")!;
  setKey(g, g.record!.generation, "2026-11-19", { lo: k.lo, hi: k.hi.add(D("0.0001")) });
  const b = analyse(g, S02(), LISTINGS, TZ).analysis;
  assert.deepEqual(b.refusals.map((r) => r.code), ["interval-differs"]);
});

test("pairing needs name, side, dates and the STT amount to agree", () => {
  const st = S01();
  const built = build(st, LISTINGS, TZ);
  const empty: StoredState = { activities: [], intervals: {} };
  assert.ok(pairSettlements(st, built, empty).complete);
  const buy = st.ledger.findIndex((r) => r.kind === "Buy");
  const stt = st.ledger.findIndex((r) => r.kind === "Sec. Tran. Tax");
  const tampers: [number, Partial<(typeof st.ledger)[number]>][] = [
    [buy, { name: "EXAMPLE OTHER LTD" }], [buy, { buySell: st.ledger[buy].buySell.neg() }], [buy, { tranDate: "2026-11-15" }],
    [buy, { setDate: "2026-11-17" }], [stt, { expenses: st.ledger[stt].expenses.add(D("0.01")) }],
  ];
  for (const [r, change] of tampers) {
    const ledger = st.ledger.map((x, i) => (i === r ? { ...x, ...change } : x));
    assert.equal(pairSettlements({ ...st, ledger }, built, empty).complete, false, JSON.stringify(Object.keys(change)));
  }
  // A Cash Deposits row without its DEPOSIT activity isn't paired.
  const noDeposit = { ...built, activities: built.activities.filter((a) => a.role !== "deposit") };
  const p = pairSettlements(st, noDeposit, empty);
  assert.ok(!p.complete);
  assert.equal(p.unpairedRows.filter((r) => st.ledger[r].kind === "Cash Deposits").length, 2);
});

test("rounding is exact decimal arithmetic, even with large balances", () => {
  const f = afterS01();
  const dep = f.activities.find((a) => a.activityType === "DEPOSIT")!;
  f.activities = [...f.activities, { ...dep, recordId: "ws1:big", amount: D("100000000000000.0001"), instant: dep.instant.replace(":01+", ":59+") }];
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  assert.ok(a.rounding.computed);
  assert.equal(a.rounding.days[0].rounding.toString(), "-100000000000000.0004");
});

test("a recovery is still checked against the fingerprint", () => {
  const f = emptyFake();
  const first = analyse(f, S01(), LISTINGS, TZ).analysis;
  importInto(f, first, [], { crash: true });
  f.record = { ...f.record!, fingerprint: "another" };
  const a = analyse(f, S01(), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["client-code"]);
});

test("the replay set: stored rows before `from` by date and rank, then the rebuilt ones, each trade with its ISIN", () => {
  const f = afterS01();
  const a = analyse(f, S02(), LISTINGS, TZ).analysis;
  const r = a.replay;
  assert.equal(r.filter((x) => x.origin === "stored").length, 13); // 16/11 to 18/11
  assert.equal(r.filter((x) => x.origin === "rebuilt").length, a.plan.length);
  assert.ok(r.filter((x) => x.origin === "stored").every((x) => x.localDate < "2026-11-19"));
  for (let i = 1; i < r.length; i++) {
    const [p, q] = [r[i - 1], r[i]];
    assert.ok(p.localDate < q.localDate || (p.localDate === q.localDate && p.dayOrder < q.dayOrder), `order at ${i}`);
  }
  assert.deepEqual(r.filter((x) => x.origin === "stored").map((x) => x.instant), f.activities.filter((x) => x.localDate < "2026-11-19").map((x) => x.instant).sort());
  for (const x of r.filter((y) => y.type === "BUY" || y.type === "SELL")) assert.match(x.isin ?? "", /^IN[EF]000[XYZ]0101\d$/);
  // Same-day order comes from the stored rank, not the instant text, so the order survives a shift.
  const g = { ...f, activities: f.activities.map((x) => ({ ...x, instant: new Date(Date.parse(x.instant) + 3_600_000).toISOString() })) };
  const shiftedReplay = replaySet([], build(S02(), LISTINGS, TZ), g.activities, "2026-11-19", "2026-11-25", LISTINGS);
  assert.deepEqual(shiftedReplay.filter((x) => x.origin === "stored").map((x) => x.recordId), r.filter((x) => x.origin === "stored").map((x) => x.recordId));
});
