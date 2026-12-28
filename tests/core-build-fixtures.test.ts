// The builder (spec §3.2, §3.3, §3.5, §3.7, §4.1, §4.3) against the hand-written fixtures: for every
// drop in every expected.json that parses, build gives exactly its non-rounding activities. The
// expected rows are made here from expected.json and base-trades.json only (never from the parser's
// output), and record IDs are hashed with node:crypto, independently of src/core/sha256.ts.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { type BuiltActivity, type Listings, build, buildProblemDescriptions } from "../src/core/index.ts";
import { Decimal, type Statement, readDrop } from "../src/wealthspectrum/index.ts";

const FIX = "tests/fixtures/";
const read = (p: string) => readFileSync(FIX + p, "utf8");
const json = (p: string) => JSON.parse(read(p));
const TZ = "Asia/Kolkata"; // the fixtures' pinned timezone (s05's "changed timezone" step)

interface TradeRow {
  side: "BUY" | "SELL"; name: string; exchange: "NSE" | "BSE"; tradeDate: string; settlementDate: string; quantity: string;
  printedUnitPrice: string; brkg: string; unitPrice: string; amount: string; stt: string; settlementAmount: string;
}
interface Act {
  date: string; order: number; type: string; trade?: string; sttOf?: string; rounding?: string; amount?: string;
  record?: [string, string, string, number]; status?: string;
}
interface Step { drop: string; files?: Record<string, string>; activities?: Act[] | string }
interface Expected {
  /** The base chain's file, a table of trade IDs, or another expected file's table (`base`) plus the
   * scenario's `own` trades (a table, or IDs taken from `base`: scenario 13 reuses 11c's). */
  trades?: string | Record<string, TradeRow> | { base: string; own: Record<string, TradeRow> | string[] };
  securities?: Record<string, { isin: string; nameHash: string }>;
  steps: Step[];
}

const base = json("base-trades.json") as { securities: Record<string, { isin: string; nameHash: string }>; trades: Record<string, TradeRow> };

/** Made-up confirmed listings; one with a known assetId, to see it passed through. */
const LISTINGS: Listings = {
  INE000X01014: { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" },
  INE000Y01012: { symbol: "EXPOW", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: "asset-expow" },
  INF000Z01018: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF" },
};

/** The expected file a `trades.base` names, or undefined for the base chain's base-trades.json. */
function baseOf(e: Expected): Expected | undefined {
  const t = e.trades;
  if (t === undefined || typeof t === "string" || !("base" in t) || t.base === "base-trades.json") return undefined;
  return json(t.base as string);
}

function tradeTable(e: Expected): Record<string, TradeRow> {
  const t = e.trades;
  if (t === undefined || typeof t === "string") return base.trades;
  if (!("own" in t)) return t as Record<string, TradeRow>;
  const from = baseOf(e) ? tradeTable(baseOf(e)!) : base.trades;
  if (!Array.isArray(t.own)) return { ...from, ...(t.own as Record<string, TradeRow>) };
  for (const id of t.own) assert.ok(from[id], `trade ${id} is in ${t.base}`);
  return from;
}

function securitiesOf(e: Expected): Record<string, { isin: string; nameHash: string }> {
  const b = baseOf(e);
  return { ...(b ? securitiesOf(b) : base.securities), ...(e.securities ?? {}) };
}

const scenarios = readdirSync(FIX, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
const expectedOf = Object.fromEntries(scenarios.map((d) => [d, json(`${d}/expected.json`) as Expected]));
const listOf = (dir: string, drop: string) => expectedOf[dir].steps.find((s) => s.drop === drop)!.activities as Act[];

/**
 * A step's expected non-rounding activities with its trade table. Steps whose expected.json gives a
 * sentence instead of a list, or no list because a later check refuses them, say in their NOTES.md
 * which drop's activities they are; those are listed here.
 */
function expectedActivities(dir: string, step: Step): { acts: Act[]; table: Record<string, TradeRow> } | undefined {
  const e = expectedOf[dir];
  const table = tradeTable(e);
  if (Array.isArray(step.activities)) return { acts: step.activities, table };
  const s01 = { acts: listOf("s01-inception", "s01"), table: base.trades };
  const s02 = { acts: listOf("s02-overlap", "s02"), table: base.trades };
  const s03 = { acts: listOf("s03-next-day", "s03"), table: base.trades };
  const s12b = { acts: listOf("s12-pending-across", "b: 27/11"), table: base.trades };
  const s12c = { acts: listOf("s12-pending-across", "c: 28/11 to 30/11"), table: base.trades };
  const ts = step.files?.transactionStatement;
  switch (`${dir} / ${step.drop}`) {
    case "s04-redrop / s01 (setup)":
    case "s04-redrop / s01 again":
    case "s10-interrupted / a: s01 again (recovery)":
    case "s10-interrupted / b: s01 again (recovery, every row already stored)":
    case "s10-interrupted / d: s01 after an interrupted Forget (an older generation's interval keys, no record)":
    case "s10-interrupted / g: s01 while Forget is unfinished (record still there)":
    case "s11-ledger-precision / a: prices don't reproduce the ledger":
    case "s11-ledger-precision / b: fabricated closing balance":
      return s01;
    case "s04-redrop / s03 (setup)":
    case "s05-refusals / different client code":
    case "s05-refusals / changed timezone":
    case "s10-interrupted / c: different drop while a batch is open":
      return s03;
    case "s10-interrupted / f: 30/11 again (an overlap after the reset)":
      // Scenario 12 c's 30/11 copy: its activities are all on 30/11 (s10 NOTES.md).
      return s12c;
    case "s04-redrop / s02 again":
    case "s08-restated / deleted earlier activity":
      return s02;
    case "s05-refusals / gap":
      return s12b;
    case "s08-restated / restated overlap":
      // T6's Brkg. restated from 0.1499 to 0.1500 (s08 NOTES.md): unit price 249.95, amount 749.85.
      return {
        acts: s02.acts.map((a) => (a.trade === "T6" ? { ...a, trade: "T6'" } : a.sttOf === "T6" ? { ...a, sttOf: "T6'" } : a)),
        table: { ...base.trades, "T6'": { ...base.trades.T6, brkg: "0.15", unitPrice: "249.95", amount: "749.85" } },
      };
  }
  if (dir === "s06-each-check" && ts) {
    // Every tampering but C4's changes a file the activities don't come from.
    if (ts === "s01-inception/transaction-statement.csv") return s01;
    // C4: T3's Settlement Amount 2,951.31 → 2,951.34 (s06 NOTES.md), which only its metadata carries.
    return { acts: s01.acts, table: { ...base.trades, T3: { ...base.trades.T3, settlementAmount: "2951.34" } } };
  }
  return undefined;
}

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const pad = (n: number) => String(n).padStart(2, "0");
/** 09:00:00 + order seconds in Asia/Kolkata (+05:30), and the same instant in UTC. */
const times = (date: string, order: number) => ({
  date: `${date}T09:00:${pad(order)}+05:30`,
  instant: `${date}T03:30:${pad(order)}+00:00`,
});

/** What build must give for each expected non-rounding activity, in the same shape. */
function expectedRows(acts: Act[], table: Record<string, TradeRow>, securities: Record<string, { isin: string; nameHash: string }>) {
  const counts = new Map<string, number>();
  const n = (key: unknown[]) => {
    const k = JSON.stringify(key);
    const v = counts.get(k) ?? 0;
    counts.set(k, v + 1);
    return v;
  };
  // n counts identical trade tuples in file order; the lists are in date order, and identical tuples
  // share a date and keep their file order within it.
  const tradeTuples = new Map<string, unknown[]>();
  const tupleOf = (id: string) => {
    let tuple = tradeTuples.get(id);
    if (!tuple) {
      const t = table[id];
      const key = ["trade", securities[t.name].isin, t.tradeDate, t.settlementDate, t.side, t.exchange, t.quantity, t.printedUnitPrice, t.brkg];
      tuple = [...key, n(key)];
      tradeTuples.set(id, tuple);
    }
    return tuple;
  };
  const firstDeposit = acts.filter((a) => a.type === "DEPOSIT").map((a) => a.date).sort()[0];
  return acts.filter((a) => a.rounding === undefined).map((a) => {
    const { date, instant } = times(a.date, a.order);
    const common = { fee: "0", tax: "0", currency: "INR", date, isDraft: false, isValid: true };
    if (a.type === "DEPOSIT") {
      assert.ok(a.record && a.amount);
      return {
        role: "deposit", localDate: a.date, order: a.order, instant, tuple: a.record, cash: a.amount, cashDate: a.date,
        row: { ...common, activityType: "DEPOSIT", symbol: "", amount: a.amount, description: a.date === firstDeposit ? "Initial inflow" : "Additional inflow", comment: "WealthSpectrum import", sourceRecordId: "ws1:" + sha(JSON.stringify(a.record)) },
      };
    }
    if (a.sttOf) {
      const t = table[a.sttOf];
      assert.equal(a.amount, t.stt, `${a.sttOf}: STT amount`);
      const tuple = ["stt", ...tupleOf(a.sttOf)];
      return {
        role: "stt", localDate: a.date, order: a.order, instant, tuple, cash: "-" + t.stt, cashDate: t.settlementDate,
        row: { ...common, activityType: "FEE", symbol: "", amount: t.stt, comment: "STT", sourceRecordId: "ws1:" + sha(JSON.stringify(tuple)) },
      };
    }
    const t = table[a.trade!];
    assert.equal(a.type, t.side);
    assert.equal(a.date, t.tradeDate);
    const sec = securities[t.name];
    const listing = LISTINGS[sec.isin];
    const tuple = tupleOf(a.trade!);
    return {
      role: "trade", localDate: a.date, order: a.order, instant, tuple, cash: (t.side === "BUY" ? "-" : "") + t.amount, cashDate: t.settlementDate,
      row: {
        ...common, activityType: t.side, ...listing, quantity: t.quantity, unitPrice: t.unitPrice, amount: t.amount, comment: "WealthSpectrum import",
        metadata: { settlementDate: t.settlementDate, stt: t.stt, settlementAmount: (t.side === "BUY" ? "-" : "") + t.settlementAmount, nameHash: sec.nameHash },
        sourceRecordId: "ws1:" + sha(JSON.stringify(tuple)),
      },
    };
  });
}

const DEPOSIT_KEYS = ["cash", "cashDate", "instant", "localDate", "order", "role", "row", "source", "tuple"];
const TRADE_KEYS = ["cash", "cashDate", "instant", "localDate", "order", "role", "row", "source", "trade", "tuple"];

const actual = (a: BuiltActivity) => ({
  role: a.role, localDate: a.localDate, order: a.order, instant: a.instant, tuple: a.tuple, cash: a.cash.toString(), cashDate: a.cashDate, row: a.row,
});

function statementOf(step: Step): Statement | undefined {
  if (!step.files) return undefined;
  return readDrop(Object.values(step.files).map(read)).statement;
}

let compared = 0;
for (const dir of scenarios) {
  test(`${dir}: build gives each drop's non-rounding activities exactly`, () => {
    const e = expectedOf[dir];
    const securities = securitiesOf(e);
    for (const step of e.steps) {
      const st = statementOf(step);
      const exp = expectedActivities(dir, step);
      if (!st) {
        // Only drops without files, or ones the parser refuses (s06 C1/C2, s07), have no statement.
        assert.ok(!step.files || ["s06-each-check", "s07-unknown-rows"].includes(dir), `${dir} / ${step.drop}: parses`);
        continue;
      }
      assert.ok(exp, `${dir} / ${step.drop}: has expected activities`);
      const r = build(st, LISTINGS, TZ);
      assert.deepEqual(r.problems, [], `${dir} / ${step.drop}: no build problems`);
      assert.deepEqual(r.activities.map(actual), expectedRows(exp.acts, exp.table, securities), `${dir} / ${step.drop}`);
      // Nothing else rides along on a built activity (no parsed trade, no name): exactly these keys.
      for (const a of r.activities) assert.deepEqual(Object.keys(a).sort(), a.role === "deposit" ? DEPOSIT_KEYS : TRADE_KEYS, `${dir} / ${step.drop}: ${a.role} keys`);
      // Wiring for the later steps: each trade points at its BUY/SELL and STT, and carries the values
      // its row was checked against above (expected.json's net unit price, positive amount, signed
      // Settlement Amount and name hash).
      for (const [i, t] of r.trades.entries()) {
        assert.equal(r.activities[t.activity].trade, i);
        assert.equal(r.activities[t.activity].role, "trade");
        const row = r.activities[t.activity].row;
        assert.deepEqual([t.unitPrice.toString(), t.amount.toString(), t.settlementAmount.toString(), t.nameHash],
          [row.unitPrice, row.amount, row.metadata!.settlementAmount, row.metadata!.nameHash], `${dir} / ${step.drop}: trade ${i}`);
        if (t.trade.stt.isZero()) assert.equal(t.stt, undefined);
        else {
          assert.equal(r.activities[t.stt!].role, "stt");
          assert.equal(r.activities[t.stt!].trade, i, "the STT points back at its own trade");
          assert.equal(t.stt, t.activity + 1, "the STT is the activity right after its trade");
        }
      }
      compared++;
    }
  });
}

test("every scenario with files was compared", () => {
  // s01, s02, s03, s04 ×4, s05 ×3, s06 ×8 (C3–C10), s08 ×2, s09, s10 ×7 (a–d, f–h), s11 ×4 (a–d),
  // s12 ×3 (a, b, c), s13 ×3 (a, b, c). Not built: s06's C1 and C2 and s07's three drops, which the
  // parser refuses, and steps without files (s06 C11, s10 e, s12's setup).
  assert.equal(compared, 38);
});

// ---------------------------------------------------------------------------------------------------

const drop = (dir: string, name: string) => statementOf(expectedOf[dir].steps.find((s) => s.drop === name)!)!;

test("overlapping drops give the same day the same activities, record IDs and times", () => {
  const s01 = build(drop("s01-inception", "s01"), LISTINGS, TZ).activities;
  const s02 = build(drop("s02-overlap", "s02"), LISTINGS, TZ).activities;
  const s03 = build(drop("s03-next-day", "s03"), LISTINGS, TZ).activities;
  const on = (xs: BuiltActivity[], from: string, to: string) => xs.filter((a) => a.localDate >= from && a.localDate <= to).map(actual);
  // 19/11: S1 and S2 are pending in s01 and settled in s02 (different report sections).
  assert.equal(on(s01, "2026-11-19", "2026-11-19").length, 6);
  assert.deepEqual(on(s02, "2026-11-19", "2026-11-19"), on(s01, "2026-11-19", "2026-11-19"));
  assert.deepEqual(on(s03, "2026-11-20", "2026-11-25"), on(s02, "2026-11-20", "2026-11-25"));
  // Different days never share a record ID.
  const ids = [...s01, ...s03].map((a) => a.row.sourceRecordId);
  assert.equal(new Set(ids).size, ids.length);
});

test("dayCounts leave the next order on each day for its rounding", () => {
  const counts: Record<string, number> = build(drop("s01-inception", "s01"), LISTINGS, TZ).dayCounts;
  // expected.json's roundings have order = dayCounts + 1.
  for (const a of listOf("s01-inception", "s01").filter((x) => x.rounding)) assert.equal(a.order, counts[a.date] + 1);
  assert.deepEqual(counts, { "2026-11-16": 4, "2026-11-17": 4, "2026-11-18": 2, "2026-11-19": 6 });
});

test("an unset or empty timezone gives UTC times", () => {
  for (const tz of [undefined, ""]) {
    const r = build(drop("s01-inception", "s01"), LISTINGS, tz);
    assert.equal(r.timezone, "UTC");
    assert.equal(r.activities[0].row.date, "2026-11-16T09:00:01+00:00");
    assert.equal(r.activities[0].instant, "2026-11-16T09:00:01+00:00");
  }
  const ny = build(drop("s01-inception", "s01"), LISTINGS, "America/New_York");
  assert.equal(ny.activities[0].row.date, "2026-11-16T09:00:01-05:00");
  assert.equal(ny.activities[0].instant, "2026-11-16T14:00:01+00:00");
});

test("an unknown timezone, a missing listing and a missing ISIN are typed problems without values", () => {
  const st = drop("s01-inception", "s01");
  const tz = build(st, LISTINGS, "Not/AZone");
  assert.deepStrictEqual(tz.problems, [{ code: "unknown-timezone", message: "The pinned timezone isn't one this device knows." }]);
  assert.deepEqual(tz.activities, []);

  /** The complete problem at each of these trades' Transaction Statement rows. */
  const at = (code: string, text: string, name: string) => st.trades.filter((t) => t.name === name).map(({ source: { record, line } }) => ({
    code, file: 1, report: "transactionStatement", record, line, message: `File 1 (Transaction Statement), record ${record} (line ${line}) ${text}.`,
  }));

  const { INE000Y01012: _, ...noPower } = LISTINGS;
  const missing = build(st, noPower, TZ);
  // T3, T6 and S2 are POWER trades, each named by its Transaction Statement record, and nothing else.
  assert.equal(st.trades.filter((t) => t.name === "EXAMPLE POWER LTD").length, 3);
  assert.deepStrictEqual(missing.problems, at("no-listing", "has a traded security without a confirmed listing; confirm its listing first", "EXAMPLE POWER LTD"));
  assert.deepEqual(missing.activities, []);

  const noIsin = build({ ...st, isinByName: new Map([...st.isinByName].filter(([name]) => name !== "EXAMPLE NIFTY 50 ETF")) }, LISTINGS, TZ);
  assert.deepStrictEqual(noIsin.problems, at("no-isin",
    "has a traded security whose ISIN isn't in the dropped files. Add a corrected report for the same period: an Open Lots report or Statement of Capital Gain/Loss that lists the security", "EXAMPLE NIFTY 50 ETF"));
  assert.equal(noIsin.problems.length, 2);

  const known = buildProblemDescriptions();
  for (const p of [...tz.problems, ...missing.problems, ...noIsin.problems]) {
    assert.ok(known.some((d) => p.message.includes(d)));
    // Nothing from the files in any field: no ISIN, name, timezone or client code.
    const json = JSON.stringify(p);
    for (const leak of ["INE000Y01012", "INF000Z01018", "EXAMPLE", "Not/AZone", "ZZ0001"]) assert.ok(!json.includes(leak), `${p.code}: ${leak}`);
  }
});

test("order ambiguity (spec §3.7): same day, ISIN and side, different settlement dates and prices or quantities", () => {
  const st = drop("s09-same-day-lots", "s09");
  // X2 and X3 are both 18/11 sales of INDUSTRIES, settling 19/11, at different prices: not ambiguous.
  assert.deepEqual(build(st, LISTINGS, TZ).problems, []);
  const later = (price?: string, quantity?: string) => ({
    ...st,
    trades: st.trades.map((t) => (t.side === "SELL" && t.tradeDate === "2026-11-18" && t.exchange === "BSE"
      ? {
        // Settling after the period's 19/11, so printed in the Not Settled section: X2 and X3 sit in
        // different sections, which mustn't hide the ambiguity.
        ...t, settlementDate: "2026-11-20", settled: false,
        ...(price ? { unitPrice: Decimal.parse(price), brkg: Decimal.parse("0.063") } : {}),
        ...(quantity ? { quantity: Decimal.parse(quantity) } : {}),
      }
      : t)),
  });
  // X3 settling a day later at its own price: refused, naming X3's record.
  const r = build(later(), LISTINGS, TZ);
  assert.deepEqual(later().trades.filter((t) => t.tradeDate === "2026-11-18" && t.side === "SELL").map((t) => t.settled), [true, false]);
  assert.deepEqual(r.problems.map((p) => p.code), ["order-ambiguous"]);
  const x3 = st.trades.find((t) => t.exchange === "BSE" && t.tradeDate === "2026-11-18")!;
  assert.equal(r.problems[0].record, x3.source.record);
  // The same net price (105 − 0.063, as X2's) but X3's 4 shares against X2's 6: the order decides how
  // a later sale splits the lots, so it's refused too.
  assert.deepEqual(build(later("105"), LISTINGS, TZ).problems.map((p) => [p.code, p.record]), [["order-ambiguous", x3.source.record]]);
  // The same net price and quantity: the order changes nothing, so it's accepted.
  assert.deepEqual(build(later("105", "6"), LISTINGS, TZ).problems, []);
  // X3 printed under another name that the files map to the same ISIN: the same security, so the
  // pair is still refused (grouping is by ISIN, not by printed name).
  const aliased = later();
  const alias = "EXAMPLE INDUSTRIES LIMITED";
  const renamed = {
    ...aliased,
    isinByName: new Map([...aliased.isinByName, [alias, aliased.isinByName.get(x3.name)!]]),
    trades: aliased.trades.map((t) => (t.source.record === x3.source.record ? { ...t, name: alias } : t)),
  };
  assert.deepEqual(build(renamed, LISTINGS, TZ).problems.map((p) => [p.code, p.record]), [["order-ambiguous", x3.source.record]]);
});

test("same-day buys of one security at one net price get the same times whatever their file order and section (spec §3.7)", () => {
  // Scenario 1's T1 (EXAMPLE INDUSTRIES, 16/11, settling 16/11, 7 shares) and a second buy of 7 at the
  // same prices settling 18/11: not order-ambiguous (same net price and quantity), but the later one
  // can be printed before or after T1, settled or not, depending on the drop.
  const st = drop("s01-inception", "s01");
  const t1 = st.trades.find((t) => t.tradeDate === "2026-11-16" && t.name === "EXAMPLE INDUSTRIES LTD")!;
  const late = { ...t1, settlementDate: "2026-11-18" };
  const variant = (lateFirst: boolean, lateSettled: boolean) => {
    const others = st.trades.filter((t) => t !== t1);
    const pair = lateFirst ? [{ ...late, settled: lateSettled }, t1] : [t1, { ...late, settled: lateSettled }];
    const trades = [...pair, ...others].map((t, position) => ({ ...t, position }));
    const r = build({ ...st, trades }, LISTINGS, TZ);
    assert.deepEqual(r.problems, [], `late first: ${lateFirst}, settled: ${lateSettled}`);
    return Object.fromEntries(r.activities.map((a) => [a.row.sourceRecordId, `${a.localDate} ${a.order} ${a.instant}`]));
  };
  const reference = variant(false, false);
  for (const lateFirst of [false, true]) {
    for (const lateSettled of [false, true]) assert.deepStrictEqual(variant(lateFirst, lateSettled), reference, `late first: ${lateFirst}, settled: ${lateSettled}`);
  }
  // The earlier settlement comes first: T1 (16/11) at order 2 after the deposit, its STT at 3, then
  // the 18/11 buy at 4 and its STT at 5, before the ETF buy.
  const r = build({ ...st, trades: [{ ...late, position: 0 }, ...st.trades.map((t) => ({ ...t, position: t.position + 1 }))] }, LISTINGS, TZ);
  const day = r.activities.filter((a) => a.localDate === "2026-11-16").map((a) => [a.role, a.row.quantity ?? null, a.role === "deposit" ? null : r.trades[a.trade!].trade.settlementDate]);
  assert.deepEqual(day.slice(0, 5), [["deposit", null, null], ["trade", "7", "2026-11-16"], ["stt", null, "2026-11-16"], ["trade", "7", "2026-11-18"], ["stt", null, "2026-11-18"]]);
});

test("same-day sales of one security at one net price get the same times whatever their file order and section (spec §3.7)", () => {
  // Scenario 1's first sale and a second, equal sale settling two days later: not order-ambiguous,
  // but the later one can be printed before or after the first, settled or not, depending on the drop.
  const st = drop("s01-inception", "s01");
  const s1 = st.trades.find((t) => t.side === "SELL")!;
  const laterDay = new Date(`${s1.settlementDate}T00:00:00Z`);
  laterDay.setUTCDate(laterDay.getUTCDate() + 2);
  const late = { ...s1, settlementDate: laterDay.toISOString().slice(0, 10) };
  const variant = (lateFirst: boolean, lateSettled: boolean, firstSettled = s1.settled) => {
    const others = st.trades.filter((t) => t !== s1);
    const first = { ...s1, settled: firstSettled };
    const pair = lateFirst ? [{ ...late, settled: lateSettled }, first] : [first, { ...late, settled: lateSettled }];
    const r = build({ ...st, trades: [...pair, ...others].map((t, position) => ({ ...t, position })) }, LISTINGS, TZ);
    assert.deepEqual(r.problems, [], `late first: ${lateFirst}, settled: ${lateSettled}, first settled: ${firstSettled}`);
    return r;
  };
  const times = (r: ReturnType<typeof build>) => Object.fromEntries(r.activities.map((a) => [a.row.sourceRecordId, `${a.localDate} ${a.order} ${a.instant}`]));
  const reference = times(variant(false, false));
  // Every file order and section for both: a drop ending before either settles, one ending between
  // the two settlements, and one ending after both.
  for (const lateFirst of [false, true]) {
    for (const [firstSettled, lateSettled] of [[false, false], [true, false], [true, true]]) {
      assert.deepStrictEqual(times(variant(lateFirst, lateSettled, firstSettled)), reference, `late first: ${lateFirst}, settled: ${firstSettled}, ${lateSettled}`);
    }
  }
  // The earlier settlement comes first, each sale straight followed by its STT, even when the later
  // one is listed first.
  const r = variant(true, true, true);
  const isPair = (t: (typeof r.trades)[number]["trade"]) => t.side === "SELL" && t.name === s1.name && t.tradeDate === s1.tradeDate;
  const pair = r.activities.filter((a) => a.trade !== undefined && isPair(r.trades[a.trade].trade));
  const sttAfter = s1.stt.isZero() ? [] : ["stt"];
  assert.deepEqual(pair.map((a) => a.role), ["trade", ...sttAfter, "trade", ...sttAfter]);
  assert.deepEqual([...new Set(pair.map((a) => r.trades[a.trade!].trade.settlementDate))], [s1.settlementDate, late.settlementDate]);
  assert.ok(pair.every((a, i) => i === 0 || a.order === pair[i - 1].order + 1), "the pair's rows are consecutive");
  // Each fee belongs to the sale just before it: its tuple is that sale's with "stt" in front, and
  // it points back at that sale.
  assert.ok(!s1.stt.isZero(), "the sale has STT");
  for (const [i, a] of pair.entries()) {
    if (a.role !== "stt") continue;
    assert.deepEqual(a.tuple, ["stt", ...pair[i - 1].tuple]);
    assert.equal(a.trade, pair[i - 1].trade);
  }
});

test("amounts are quantity × net unit price exactly, never rounded", () => {
  const r = build(drop("s11-ledger-precision", "c: half-paisa ties printed half-even"), LISTINGS, TZ);
  // H1: 50 × 20.1269 = 1006.345, an exact half paisa.
  const h1 = r.activities.find((a) => a.row.activityType === "BUY" && a.row.quantity === "50")!;
  assert.equal(h1.row.amount, "1006.345");
  for (const a of r.activities.filter((x) => x.role === "trade")) {
    assert.ok(Decimal.parse(a.row.quantity!).mul(Decimal.parse(a.row.unitPrice!)).eq(Decimal.parse(a.row.amount)));
  }
});
