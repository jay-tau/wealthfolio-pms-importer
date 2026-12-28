// Step 5 of the core (spec §3.4, §3.6, §7) against the hand-written fixtures: settlement pairing,
// rounding, the feasibility interval, matching existing activities, periods, batches, generations and
// overlaps. Each drop runs against an in-memory fake of the stored state made from the previous drops'
// expected activities (tests/support/stored-fake.ts), never from the core's own output; the
// checkpoint is written by the core's commit, which first verifies the stored rows against the plan.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  type AccountFacts, type CheckReport, type DropAnalysis, type Interval, type Listings, build, checkDrop, digestOf, findGap, problemReport,
} from "../src/core/index.ts";
import { Decimal, type Statement, readDrop } from "../src/wealthspectrum/index.ts";
import {
  type Act, type Fake, type Securities, type TradeRow, analyse, cloneFake, currentKeys, deleteKey, emptyFake, expectedId, importInto, keysOf, setKey, kolkataInstant,
  storedFromExpected, tupleTable,
} from "./support/stored-fake.ts";

/** "19/11", as the screen will write short dates (the core no longer exports it: round 10). */
const shortDate = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

const FIX = "tests/fixtures/";
const read = (p: string) => readFileSync(FIX + p, "utf8");
const json = (p: string) => JSON.parse(read(p));
const TZ = "Asia/Kolkata";
const D = Decimal.parse;

/** Made-up listings, each with a known assetId so stored trades carry one. */
const LISTINGS: Listings = {
  INE000X01014: { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: "asset-exind" },
  INE000Y01012: { symbol: "EXPOW", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: "asset-expow" },
  INF000Z01018: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF", assetId: "asset-exetf" },
};

type Pair = [string, string];
interface C5 { start?: { storedDate: string | null; stored: Pair; opening: string | null; overlap: Pair }; rebuiltCommitted?: Record<string, Pair> }
interface Step {
  drop: string; files?: Record<string, string>; activities?: Act[] | string; pendingAtTo?: string[]; carryIns?: string[];
  newCount?: number; alreadyImportedCount?: number; holdingsCheck?: boolean; checkpoint?: { to: string; intervals: Record<string, Pair> };
  state?: { record?: { to: string | null; intervals?: Record<string, Pair> } | null } | string;
  checks?: { C5?: C5 | string; C2?: { message?: string } | string };
}
interface Expected { trades?: unknown; securities?: Securities; steps: Step[] }

const base = json("base-trades.json") as { securities: Securities; trades: Record<string, TradeRow> };
const expectedOf = (dir: string) => json(`${dir}/expected.json`) as Expected;
const stepOf = (dir: string, drop: string) => {
  const s = expectedOf(dir).steps.find((x) => x.drop === drop || x.drop.startsWith(drop + ":") || x.drop.startsWith(drop + " "));
  assert.ok(s, `${dir}: no step ${drop}`);
  return s;
};
const tableOf = (e: Expected): Record<string, TradeRow> => {
  const t = e.trades as { base?: string; own?: Record<string, TradeRow> | string[] } | Record<string, TradeRow> | string | undefined;
  if (t === undefined || typeof t === "string") return base.trades;
  // { base: "<other expected.json>", own: [ids] }: trades defined in another scenario (s13 uses 11c's).
  if ("own" in t && Array.isArray(t.own)) return { ...base.trades, ...tableOf(json(t.base as string) as Expected) };
  if ("own" in t) return { ...base.trades, ...(t.own as Record<string, TradeRow>) };
  return t as Record<string, TradeRow>;
};
const securitiesOf = (e: Expected): Securities => {
  const t = e.trades as { base?: string; own?: unknown } | undefined;
  const other = t && typeof t === "object" && Array.isArray(t.own) ? securitiesOf(json(t.base as string) as Expected) : {};
  return { ...base.securities, ...other, ...(e.securities ?? {}) };
};
const statementOf = (files: Record<string, string>): Statement => {
  const d = readDrop(Object.values(files).map(read));
  assert.deepEqual(d.problems, []);
  return d.statement!;
};

/** A drop: its files and its expected activity list (with statuses), and the tables to read it with. */
interface Drop { name: string; files: Record<string, string>; acts: Act[]; table: Record<string, TradeRow>; securities: Securities }

function dropOf(dir: string, name: string, acts?: Act[], files?: Record<string, string>): Drop {
  const e = expectedOf(dir);
  const step = stepOf(dir, name);
  return {
    name: `${dir} / ${name}`, files: files ?? step.files!, acts: acts ?? (step.activities as Act[]), table: tableOf(e),
    securities: securitiesOf(e),
  };
}
const withStatus = (acts: Act[], status: (a: Act) => string) => acts.map((a) => ({ ...a, status: status(a) }));

const S01 = () => dropOf("s01-inception", "s01");
const S02 = () => dropOf("s02-overlap", "s02");
const S03 = () => dropOf("s03-next-day", "s03");
const S12 = (n: "a" | "b" | "c") => dropOf("s12-pending-across", n);
const S11 = (n: "c" | "d") => dropOf("s11-ledger-precision", n);

/** The expected activity's record ID, with the drop's tuples. */
const idsOf = (d: Drop) => {
  const tuples = tupleTable(d.acts, d.table, d.securities);
  return (a: Act) => expectedId(a, tuples);
};
const tradeId = (d: Drop, trade: string) => idsOf(d)(d.acts.find((a) => a.trade === trade)!);

/** A base-chain trade's record ID (n is 0 for every base trade). */
function tradeIdAnywhere(trade: string): string {
  for (const d of [S01(), S02(), S12("a"), S12("b"), S12("c")]) if (d.acts.some((a) => a.trade === trade)) return tradeId(d, trade);
  throw new Error(trade);
}

/** The plan in expected.json's terms. */
const planView = (a: DropAnalysis) =>
  a.plan.map((p, i) => ({
    date: p.localDate, order: p.order, instant: p.instant, rowDate: p.row.date, type: p.row.activityType, subtype: p.row.subtype, isExternal: p.row.isExternal,
    amount: p.row.amount, comment: p.row.comment, description: p.row.description, recordId: p.row.sourceRecordId, status: a.alreadyImported.includes(i) ? "already-imported" : "new",
  }));
/** What the fixtures' ledger books on the dates that have no other activity: sales of the trading day before. */
const ALONE: Record<string, string> = { "2026-11-19": "sales of 18/11/2026", "2026-11-20": "sales of 19/11/2026", "2026-11-25": "sale of 24/11/2026" };
const roundingTitle = (d: Drop, date: string) => {
  if (d.acts.some((a) => a.date === date && a.rounding === undefined)) return "Cash rounding";
  assert.ok(ALONE[date], `${date}: a rounding alone, for what?`);
  return `Cash rounding · ${ALONE[date]}`;
};
/** `stored`: what the fake held when the drop was analysed; its deposits say whether one here is the first. */
const expectedPlanView = (d: Drop, stored: Fake["activities"]) => {
  const id = idsOf(d);
  const firstDeposit = [...d.acts.filter((a) => a.type === "DEPOSIT").map((a) => a.date), ...stored.filter((a) => a.activityType === "DEPOSIT").map((a) => a.localDate)].sort()[0];
  return d.acts.map((a) => {
    const amount = a.rounding !== undefined ? D(a.rounding).abs().toString() : a.sttOf ? d.table[a.sttOf].stt : a.trade ? d.table[a.trade].amount : a.amount!;
    const comment = a.rounding !== undefined
      ? `${a.rounding.startsWith("-") ? "−" : "+"}₹${amount} · brings cash to the PMS Bank Book balance for ${a.date.slice(8)}/${a.date.slice(5, 7)}/${a.date.slice(0, 4)}`
      : a.sttOf ? "STT" : "WealthSpectrum import";
    if (a.amount !== undefined) assert.equal(a.amount, amount, `${a.date} ${a.order}: amount`);
    return {
      date: a.date, order: a.order, instant: kolkataInstant(a.date, a.order), rowDate: `${a.date}T09:00:${String(a.order).padStart(2, "0")}+05:30`, type: a.type, subtype: a.subtype, isExternal: a.isExternal,
      amount, comment, description: a.rounding !== undefined ? roundingTitle(d, a.date) : a.type === "DEPOSIT" ? (a.date === firstDeposit ? "Initial inflow" : "Additional inflow") : undefined, recordId: id(a), status: a.status!,
    };
  });
};

const iv = (i: Interval | undefined) => (i ? [i.lo.toString(), i.hi.toString()] : undefined);
const ivs = (r: Record<string, Interval>) => Object.fromEntries(Object.entries(r).sort().map(([d, i]) => [d, iv(i)]));

/** Expected rows as the host would read them back. */
const storedRows = (d: Drop, filter: (x: Act) => boolean) => {
  const tuples = tupleTable(d.acts, d.table, d.securities);
  return d.acts.filter(filter).map((x) => storedFromExpected(x, d.table, d.securities, tuples, LISTINGS));
};

/** Analyse a drop that should import cleanly, compare its plan, then store its expected new rows and checkpoint. */
function cleanDrop(f: Fake, d: Drop, timezoneNow = TZ): DropAnalysis {
  const { analysis } = analyse(f, statementOf(d.files), LISTINGS, timezoneNow);
  assert.deepEqual(analysis.refusals, [], `${d.name}: no refusal`);
  assert.deepEqual(planView(analysis), expectedPlanView(d, f.activities), `${d.name}: plan`);
  importInto(f, analysis, storedRows(d, (x) => x.status === "new"));
  return analysis;
}

/** What expected.json says about a step: counts, pending trades, C5's start and the checkpoint. */
function checkStep(f: Fake, a: DropAnalysis, name: string, step: Step) {
  if (step.newCount !== undefined) assert.equal(a.toSend.length, step.newCount, `${name}: new`);
  if (step.holdingsCheck !== undefined) assert.equal(a.holdingsCheck, step.holdingsCheck, `${name}: holdings check`);
  if (step.alreadyImportedCount !== undefined) assert.equal(a.alreadyImported.length, step.alreadyImportedCount, `${name}: already imported`);
  if (step.pendingAtTo) {
    const want = step.pendingAtTo.map((x) => `${x.includes("stored") ? "stored" : "drop"} ${tradeIdAnywhere(x.split(" ")[0])}`);
    assert.deepEqual(a.pendingAtTo.map((p) => `${p.origin} ${p.recordId}`).sort(), want.sort(), `${name}: pending at to`);
  }
  if (step.carryIns) assert.deepEqual(a.pairing.carryIns.map((i) => a.pairing.due[i].recordId), step.carryIns.map(tradeIdAnywhere), `${name}: carry-ins`);
  const c5 = typeof step.checks?.C5 === "object" ? step.checks.C5 : undefined;
  if (c5?.start) {
    const s = a.interval!.start;
    assert.equal(s.kind === "stored" ? s.date : null, c5.start.storedDate, `${name}: C5 start date`);
    assert.deepEqual(iv(s.interval), c5.start.stored, `${name}: C5 stored start`);
    assert.equal(a.interval!.opening?.balance?.toString() ?? null, c5.start.opening, `${name}: opening`);
    assert.deepEqual(iv(a.interval!.from), c5.start.overlap, `${name}: C5 overlap`);
  }
  // The stored walk's keys (spec §3.4), which C5 compares with the stored ones.
  if (c5?.rebuiltCommitted) for (const [d, v] of Object.entries(c5.rebuiltCommitted)) assert.deepEqual(iv(a.relaxed!.byDate[d]), v, `${name}: rebuilt committed ${d}`);
  if (step.checkpoint) {
    assert.equal(f.record?.to, step.checkpoint.to, `${name}: checkpoint to`);
    assert.deepEqual(ivs(a.intervals), step.checkpoint.intervals, `${name}: interval keys written`);
    const keys = currentKeys(f);
    for (const [d, v] of Object.entries(step.checkpoint.intervals)) assert.deepEqual(iv(keys[d]), v, `${name}: stored key ${d}`);
    assert.equal(f.record?.batch, undefined);
  }
}

/** The state before a step, as expected.json states it. */
function checkState(f: Fake, step: Step, name: string) {
  if (typeof step.state !== "object" || !step.state.record) return;
  assert.equal(f.record?.to, step.state.record.to, `${name}: state to`);
  if (step.state.record.intervals) assert.deepEqual(ivs(currentKeys(f)), step.state.record.intervals, `${name}: state keys`);
}

/** A drop that imports cleanly, checked against its own step. */
function run(f: Fake, dir: string, name: string, d: Drop) {
  const step = stepOf(dir, name);
  checkState(f, step, `${dir} / ${name}`);
  const a = cleanDrop(f, d);
  checkStep(f, a, `${dir} / ${name}`, step);
  return a;
}

const after = (...drops: Drop[]) => {
  const f = emptyFake();
  for (const d of drops) cleanDrop(f, d);
  return f;
};

// ---------------------------------------------------------------------------------------------------

test("s01: inception: roundings −0.0011, +0.0081, +0.001, −0.0003; S1 and S2 pending; the interval trace of NOTES.md", () => {
  const f = emptyFake();
  const a = run(f, "s01-inception", "s01", S01());
  assert.equal(a.firstImport, true);
  assert.equal(a.overlap.applicable, false);
  assert.equal(a.interval!.start.kind, "inception");
  assert.ok(a.rounding.computed);
  assert.deepEqual(a.rounding.days.map((x) => [x.date, x.settled.toString(), x.rounding.toString()]), [
    ["2026-11-16", "8331.8811", "-0.0011"], ["2026-11-17", "4873.0819", "0.0081"], ["2026-11-18", "6763.499", "0.001"], ["2026-11-19", "6012.9003", "-0.0003"],
  ]);
  // NOTES.md's "Interval after the row" column, row by row.
  assert.deepEqual(a.interval!.rows.map(iv), [
    ["10000", "10000"], ["9298.675", "9298.685"], ["8332.575", "8332.585"], ["8331.875", "8331.885"],
    ["5383.505", "5383.515"], ["4876.535", "4876.545"], ["4873.595", "4873.6"], ["4873.085", "4873.095"],
    ["7373.085", "7373.095"], ["6763.495", "6763.505"], ["6013.645", "6013.655"], ["6012.895", "6012.905"],
  ]);
  // Every Buy/Sell and STT row pairs with this drop's own settled trades; S1 and S2 aren't due.
  assert.equal(a.pairing.pairs.length, 6 + 4);
  assert.ok(a.pairing.complete);
  assert.deepEqual(a.pairing.carryIns, []);
  assert.equal(a.pairing.due.length, 6);
  assert.equal(a.pairing.deposits.length, 2);
  // The record, as the first import writes it.
  assert.equal(f.record!.timezone, TZ);
  assert.equal(f.record!.fingerprint, a.fingerprint);
  assert.equal(f.record!.generation, "G1");
  assert.deepEqual(f.record!.intervalDates, ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"]);
  assert.ok(!JSON.stringify(f.record).includes("ZZ0001"));
});

test("s02: overlapping by a day: 7 already imported, 6 new; the walk starts from 18/11's key overlapped with the opening", () => {
  const f = after(S01());
  const a = run(f, "s02-overlap", "s02", S02());
  assert.ok(a.overlap.applicable && a.overlap.ok);
  assert.deepEqual(a.overlap.committed, { from: "2026-11-19", to: "2026-11-19" });
  assert.deepEqual(a.interval!.storedDiffers, []);
  assert.deepEqual(a.pairing.carryIns, []);
});

test("s03: the day after: S1 and S2 are carry-ins, paired by nameHash with their Sell and STT rows", () => {
  const f = after(S01());
  const d = S03();
  const st = statementOf(d.files);
  const a = run(f, "s03-next-day", "s03", d);
  assert.equal(a.pairing.carryIns.length, 2);
  for (const i of a.pairing.carryIns) {
    const rows = a.pairing.pairs.filter((p) => p.due === i).map((p) => [p.kind, st.ledger[p.row].kind, st.ledger[p.row].tranDate, st.ledger[p.row].setDate]);
    assert.deepEqual(rows, [["trade", "Sell", "2026-11-19", "2026-11-20"], ["stt", "Sec. Tran. Tax", "2026-11-19", "2026-11-20"]]);
  }
  assert.deepEqual(a.interval!.opening, { balance: D("6012.9"), consistent: true });
  assert.equal(a.overlap.applicable, false);
  // NOTES.md's trace.
  assert.deepEqual(a.interval!.rows.map(iv), [
    ["7002.305", "7002.315"], ["8002.105", "8002.115"], ["8001.115", "8001.125"], ["8000.11", "8000.115"],
    ["7444.865", "7444.87"], ["8973.945", "8973.955"], ["8972.415", "8972.425"],
  ]);
});

test("s04: re-dropping s01 and s02 after s01 and s03: nothing new, keys rewritten equal, the checkpoint stays at 25/11", () => {
  const f = after(S01(), S03());
  for (const [name, d] of [["s01 again", S01()], ["s02 again", S02()]] as const) {
    const all = { ...d, acts: withStatus(d.acts, () => "already-imported") };
    const before = cloneFake(f);
    const a = run(f, "s04-redrop", name, all);
    assert.deepEqual(a.toSend, []);
    assert.ok(a.overlap.applicable && a.overlap.ok);
    assert.deepEqual(f.activities, before.activities);
    assert.deepEqual(ivs(currentKeys(f)), ivs(currentKeys(before)));
    assert.equal(f.record!.digest, before.record!.digest);
    assert.equal(f.record!.generation, before.record!.generation);
  }
  const again = analyse(f, statementOf(S01().files), LISTINGS, TZ).analysis;
  assert.equal(again.interval!.start.kind, "inception");
});

test("s05: a gap, another client code and a changed timezone are each refused; the client-code and timezone drops fail nothing else", () => {
  const f = after(S01());
  const gapStep = stepOf("s05-refusals", "gap");
  const gap = analyse(f, statementOf(gapStep.files!), LISTINGS, TZ).analysis;
  const g = gap.refusals.find((r) => r.code === "gap");
  assert.ok(g && g.code === "gap");
  // The screen's text, worded from the gap's typed dates (the report's finding is fixed text only).
  const screen = `Your last import ended ${shortDate(g.gap.lastTo)}. These files start ${shortDate(g.gap.from)}. Download them from ${shortDate(g.gap.downloadFrom)}.`;
  assert.equal(screen, (gapStep.checks!.C2 as { screenMessage: string }).screenMessage);
  assert.equal(g.gap.downloadFrom, "2026-11-20");

  const cc = analyse(f, statementOf(stepOf("s05-refusals", "different client code").files!), LISTINGS, TZ).analysis;
  assert.deepEqual(cc.refusals, [{ code: "client-code", check: "C2" }]);
  // Stopped before settlement pairing and C5 (step 6): another client's files are refused whatever their ledger says.
  assert.deepEqual([cc.scope, cc.pairing.complete, cc.interval, cc.plan], ["identity", false, undefined, []]);
  assert.ok(!JSON.stringify({ ...cc, replay: undefined }).includes("ZZ0002"), "the client code isn't in the result");

  const tz = analyse(f, statementOf(S03().files), LISTINGS, "UTC").analysis;
  assert.deepEqual(tz.refusals, [{ code: "timezone", check: "timezone", pinned: TZ, now: "UTC" }]);
  assert.equal(tz.scope, "identity");
  assert.deepEqual(analyse(f, statementOf(S03().files), LISTINGS, TZ).analysis.refusals, []);
});

test("s06: only the C5 tampering empties the interval (at the 18/11 deposit, record 15); the others pass these parts", () => {
  let parsedSteps = 0;
  for (const step of expectedOf("s06-each-check").steps) {
    if (!step.files) continue;
    const parsed = readDrop(Object.values({ ...S01().files, ...step.files }).map(read));
    if (!parsed.statement) continue; // C1 and C2 are the parser's
    parsedSteps++;
    const a = analyse(emptyFake(), parsed.statement, LISTINGS, TZ).analysis;
    if (step.drop === "C5 tampered") {
      assert.deepEqual(a.refusals.map((r) => r.code), ["interval-empty"]);
      const row = parsed.statement.ledger[a.interval!.empty!.row];
      assert.deepEqual([row.kind, row.setDate, row.source.record, row.source.line], ["Cash Deposits", "2026-11-18", 15, 18]);
      assert.deepEqual(iv(a.interval!.empty!.moved), ["7373.085", "7373.095"]);
      assert.deepEqual(iv(a.interval!.empty!.band), ["7373.185", "7373.195"]);
      assert.ok(a.pairing.complete);
    } else {
      assert.deepEqual(a.refusals, [], step.drop);
    }
  }
  assert.ok(parsedSteps >= 7);
});

const idsOfTuple = (t: unknown[]) => "ws1:" + createHash("sha256").update(JSON.stringify(t)).digest("hex");

test("s08a: a restated T6 on a committed day fails C11, naming the unmatched rows on both sides", () => {
  const f = after(S01());
  const step = stepOf("s08-restated", "restated overlap");
  const s01 = S01();
  const id = idsOf(s01);
  const a = analyse(f, statementOf(step.files!), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["overlap"]);
  const storedId = (pred: (x: Act) => boolean) => id(s01.acts.find(pred)!);
  assert.deepEqual(a.overlap.storedUnmatched.sort(), [
    storedId((x) => x.trade === "T6"), storedId((x) => x.sttOf === "T6"), storedId((x) => x.date === "2026-11-19" && x.rounding !== undefined),
  ].sort());
  const t6 = base.trades.T6;
  const tuple = ["trade", "INE000Y01012", t6.tradeDate, t6.settlementDate, "BUY", "NSE", "3", "249.8", "0.15", 0];
  assert.deepEqual(a.overlap.rebuiltUnmatched.map((i) => a.plan[i].row.sourceRecordId).sort(), [tuple, ["stt", ...tuple]].map(idsOfTuple).sort());
  // The surviving 19/11 rows (S1, its STT, S2, its STT) keep their relative order: no "dayOrder" difference.
  assert.deepEqual(a.overlap.differing, []);
  assert.ok(a.rounding.computed);
  assert.deepEqual(a.rounding.days.map((x) => [x.date, x.rounding.toString()]), [
    ["2026-11-19", "0"], ["2026-11-20", "-0.0065"], ["2026-11-23", "-0.0004"], ["2026-11-25", "0.008"],
  ]);
  assert.deepEqual(a.rounding.activities.map((x) => [x.localDate, x.row.activityType, x.row.amount]), [
    ["2026-11-20", "FEE", "0.0065"], ["2026-11-23", "FEE", "0.0004"], ["2026-11-25", "CREDIT", "0.008"],
  ]);
  assert.deepEqual(iv(a.intervals["2026-11-19"]), ["6012.895", "6012.905"]);
  assert.deepEqual(iv(a.intervals["2026-11-20"]), ["8000.105", "8000.115"]);
  assert.deepEqual(iv(a.intervals["2026-11-25"]), ["8972.415", "8972.425"]);
});

test("s08b: a deleted earlier STT FEE: the digest refusal (C3) stops C11; with the digest recomputed, C11 fails on the 19/11 rounding", () => {
  const f = after(S01());
  const s01 = S01();
  const sttT1 = idsOf(s01)(s01.acts.find((x) => x.sttOf === "T1")!);
  f.activities = f.activities.filter((x) => x.recordId !== sttT1);
  const refused = analyse(f, statementOf(S02().files), LISTINGS, TZ).analysis;
  // The digest stops the drop before pairing (step 6), so C11 isn't evaluated.
  assert.deepEqual([refused.scope, refused.refusals.map((r) => r.code)], ["identity", ["digest"]]);
  assert.notEqual(refused.digest!.recomputed, refused.digest!.recorded);
  // Had the digest been recomputed after the deletion, C11 would still fail on the 19/11 rounding.
  f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
  const a = analyse(f, statementOf(S02().files), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["overlap"]);
  assert.deepEqual(a.overlap.differing.map((x) => [x.recordId, x.fields]), [[idsOfTuple(["rounding", "2026-11-19"]), ["amount"]]]);
  assert.equal(a.plan[a.overlap.differing[0].plan].row.amount, "0.7003");
  assert.deepEqual(a.overlap.storedUnmatched, []);
  assert.deepEqual(a.overlap.rebuiltUnmatched, []);
});

test("s09: same-day lots at inception: roundings +0.002, +0.0005, −0.0012, +0.0004", () => {
  const a = run(emptyFake(), "s09-same-day-lots", "s09", dropOf("s09-same-day-lots", "s09"));
  assert.deepEqual(a.pendingAtTo, []);
});

test("s10 a, c: an interrupted first import recovers with the same drop; another drop is refused while the batch is open", () => {
  const f = emptyFake();
  const d = S01();
  const first = analyse(f, statementOf(d.files), LISTINGS, TZ).analysis;
  const early = (x: Act) => x.date <= "2026-11-17";
  importInto(f, first, storedRows(d, early), { crash: true });
  assert.deepEqual(f.record!.batch, { from: "2026-11-16", to: "2026-11-19", planHash: first.planHash });
  assert.equal(f.record!.to, null);
  assert.deepEqual(f.record!.intervalDates, ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"]);
  assert.equal(f.activities.length, 10);

  const other = analyse(f, statementOf(S03().files), LISTINGS, TZ).analysis;
  const refusal = other.refusals.find((r) => r.code === "open-batch");
  assert.ok(refusal && refusal.code === "open-batch");
  assert.deepEqual(refusal.batch, { from: "2026-11-16", to: "2026-11-19" });

  const recovery = { ...d, acts: withStatus(d.acts, (x) => (early(x) ? "already-imported" : "new")) };
  const before = cloneFake(f);
  const a = analyse(f, statementOf(d.files), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
  assert.equal(a.batch.kind, "recovery");
  assert.equal(a.planHash, first.planHash);
  assert.deepEqual(planView(a), expectedPlanView(recovery, f.activities));
  assert.equal(a.overlap.afterTo.length, 10);
  assert.deepEqual(a.overlap.afterToUnexplained, []);
  assert.deepEqual(f, before);
  importInto(f, a, storedRows(recovery, (x) => x.status === "new"));
  checkStep(f, a, "s10 a", stepOf("s10-interrupted", "a"));
  assert.equal(f.activities.length, 20);
});

test("s10 b: every row stored, two uncommitted keys (one wrong): nothing is sent, and step 4 overwrites the keys", () => {
  const f = emptyFake();
  const d = S01();
  const first = analyse(f, statementOf(d.files), LISTINGS, TZ).analysis;
  importInto(f, first, storedRows(d, () => true), { crashInStep4: 2 });
  // The interrupted step 4 wrote 16/11 and 17/11; make 17/11 the fixture's wrong [0, 0].
  setKey(f, f.record!.generation, "2026-11-17", { lo: D("0"), hi: D("0") });
  assert.equal(f.record!.to, null);
  const all = { ...d, acts: withStatus(d.acts, () => "already-imported") };
  const a = analyse(f, statementOf(d.files), LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, [], "uncommitted keys are ignored");
  assert.equal(a.interval!.start.kind, "inception");
  assert.deepEqual(a.interval!.storedDiffers, []);
  assert.deepEqual(planView(a), expectedPlanView(all, f.activities));
  importInto(f, a, []);
  checkStep(f, a, "s10 b", stepOf("s10-interrupted", "b"));
});

/** s10's state before d: no record, three G0 keys left by an interrupted Forget. */
function afterForget(): Fake {
  const f = emptyFake();
  setKey(f, "G0", "2026-11-16", { lo: D("1367.6645"), hi: D("1367.665") });
  setKey(f, "G0", "2026-11-18", { lo: D("9999.995"), hi: D("10000.005") });
  setKey(f, "G0", "2026-11-28", { lo: D("5000"), hi: D("5000.005") });
  return f;
}

test("s10 d–h: after an interrupted Forget, old generation keys are never read; a remaining forgetting record refuses drops", () => {
  // d: a fresh first import gets a new generation and writes its keys beside G0's.
  const f = afterForget();
  const d = run(f, "s10-interrupted", "d", S01());
  assert.equal(d.interval!.start.kind, "inception");
  assert.equal(f.record!.generation, "G1");
  const storedKeys = (x: Fake) => Object.fromEntries(Object.entries(keysOf(x)).map(([g, k]) => [g, Object.keys(k).sort()]));
  assert.deepEqual(storedKeys(f), (stepOf("s10-interrupted", "d") as unknown as { storedKeysAfter: unknown }).storedKeysAfter);

  // h (from d): s02 starts from G1's 18/11, not G0's.
  const h = cloneFake(f);
  run(h, "s10-interrupted", "h", S02());
  assert.deepEqual(storedKeys(h), (stepOf("s10-interrupted", "h") as unknown as { storedKeysAfter: unknown }).storedKeysAfter);

  // e: s03 and s12 a, b, c, then f: 30/11 alone starts from G1's 27/11, not G0's 28/11.
  for (const x of [S03(), S12("a"), S12("b"), S12("c")]) cleanDrop(f, x);
  const e = stepOf("s10-interrupted", "e");
  assert.equal(f.record!.to, e.checkpoint!.to);
  for (const [date, v] of Object.entries(e.checkpoint!.intervals)) assert.deepEqual(iv(currentKeys(f)[date]), v);
  const s12c = S12("c");
  const step = stepOf("s10-interrupted", "f");
  const fd = { ...s12c, files: step.files!, acts: withStatus(s12c.acts, () => "already-imported") };
  const fa = run(f, "s10-interrupted", "f", fd);
  assert.deepEqual(fa.interval!.start, { kind: "stored", date: "2026-11-27", interval: { lo: D("8055.355"), hi: D("8055.365") } });
  assert.deepEqual(storedKeys(f), (step as unknown as { storedKeysAfter: unknown }).storedKeysAfter);

  // g: the record is still there with `forgetting`: refused.
  const g = afterS01WithForgetting();
  const ga = analyse(g, statementOf(S01().files), LISTINGS, TZ).analysis;
  assert.deepEqual(ga.refusals.map((r) => r.code), ["forgetting"]);
});

function afterS01WithForgetting(): Fake {
  const f = after(S01());
  f.activities = [];
  f.record = { ...f.record!, forgetting: true };
  deleteKey(f, f.record.generation, "2026-11-16");
  deleteKey(f, f.record.generation, "2026-11-17");
  return f;
}

test("s11a: printed prices that don't reproduce the ledger: no complete matching, so C5 isn't evaluated and rounding isn't computed", () => {
  const st = statementOf(stepOf("s11-ledger-precision", "a").files!);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["unpaired-ledger"]);
  assert.deepEqual(a.pairing.unpairedLegs.map((l) => [a.pairing.due[l.due].recordId, l.kind]), [[tradeIdAnywhere("T3"), "trade"]]);
  assert.deepEqual(a.pairing.unpairedRows.map((r) => st.ledger[r].source.record), [11]);
  assert.ok(!a.pairing.complete);
  assert.equal(a.interval, undefined);
  assert.deepEqual(a.rounding, { computed: false, reason: "unpaired-ledger" });
  assert.deepEqual(a.intervals, {});
});

test("s11b: a fabricated closing balance empties the interval at the last row (record 18)", () => {
  const st = statementOf(stepOf("s11-ledger-precision", "b").files!);
  const a = analyse(emptyFake(), st, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals.map((r) => r.code), ["interval-empty"]);
  assert.equal(st.ledger[a.interval!.empty!.row].source.record, 18);
  assert.deepEqual(iv(a.interval!.empty!.moved), ["6012.89", "6012.91"]);
  // 19/11 emptied part-way: it has no end-of-day interval; the dates before it do.
  assert.deepEqual(Object.keys(a.interval!.byDate).sort(), ["2026-11-16", "2026-11-17", "2026-11-18"]);
  assert.deepEqual(a.intervals, {});
});

test("s11c, d: half-paisa ties pair on the bound; the next drop opens at the printed close", () => {
  const f = emptyFake();
  const c = S11("c");
  const st = statementOf(c.files);
  const a = run(f, "s11-ledger-precision", "c", c);
  const h1 = a.pairing.pairs.find((p) => p.kind === "trade" && st.ledger[p.row].buySell.eq(D("-1006.34")));
  assert.ok(h1);
  assert.deepEqual(iv(a.interval!.rows[1]), ["1993.665", "1993.665"]);
  const d = run(f, "s11-ledger-precision", "d", S11("d"));
  assert.ok(d.rounding.computed);
  assert.deepEqual(d.rounding.activities.map((x) => [x.row.activityType, x.row.amount]), [["CREDIT", "0.0084"]]);
});

test("s12: a sale pending across a whole drop: pending at b's `to`, a carry-in in c (28/11 to 30/11, no gap after Fri 27/11)", () => {
  const f = after(S01(), S03());
  for (const name of ["a", "b", "c"] as const) {
    const a = run(f, "s12-pending-across", name, S12(name));
    assert.equal(a.overlap.applicable, false);
  }
});

test("s13: no committed key before `from`: the walk starts at [0, 0], and the Opening Balance must be absent or 0.00", () => {
  const f = emptyFake();
  const dir = "s13-start-before-ledger";
  run(f, dir, "a", dropOf(dir, "a"));
  for (const name of ["b", "c"] as const) {
    const before = cloneFake(f);
    const a = run(f, dir, name, dropOf(dir, name));
    assert.deepEqual(a.toSend, []);
    assert.equal(a.interval!.start.kind, "inception");
    assert.deepEqual(f.activities, before.activities);
  }
  // A non-zero Opening Balance with no committed key before `from` is refused, either sign
  // (round 10, Codex 6: "0.00" exactly, not "≤ 0").
  const st = statementOf(stepOf(dir, "b").files!);
  for (const ob of ["0.01", "-0.01"]) {
    const bad = analyse(f, { ...st, openingBalance: D(ob) }, LISTINGS, TZ).analysis;
    assert.ok(bad.refusals.some((r) => r.code === "opening-balance"), ob);
  }
});

test("the gap rule: `to` + 1 calendar day, weekends included", () => {
  const rec = (to: string) => ({ fingerprint: "", timezone: TZ, generation: "G", to, digest: "", intervalDates: [] });
  assert.equal(findGap(rec("2026-11-27"), "2026-11-28"), undefined); // Fri → Sat
  assert.equal(findGap(rec("2026-11-27")!, "2026-11-30")?.downloadFrom, "2026-11-28"); // Fri → Mon skips the weekend
  assert.ok(findGap(rec("2026-11-25"), "2026-11-27"));
  assert.equal(findGap(rec("2026-11-25"), "2026-11-26"), undefined);
  assert.equal(findGap(rec("2026-11-25"), "2026-11-16"), undefined); // a re-drop
  assert.equal(findGap(rec("2026-12-31"), "2027-01-01"), undefined); // across a year
  assert.ok(findGap(rec("2026-12-31"), "2027-01-02"));
  assert.equal(findGap(undefined, "2026-11-27"), undefined);
});

test("same-day buys of one ISIN with different settlement dates get the same times in either file order (spec §3.7)", () => {
  const st = statementOf(S01().files);
  // Two 17/11 buys of POWER at one net price and quantity, one settling 17/11 and one 18/11.
  const t3 = st.trades.find((t) => t.tradeDate === "2026-11-17" && t.side === "BUY" && t.exchange === "BSE")!;
  const later = { ...t3, settlementDate: "2026-11-18", exchange: "NSE" as const };
  const others = st.trades.filter((t) => t !== t3).map((t, i) => ({ ...t, position: i + 2 }));
  const timesOf = (trades: typeof st.trades) => {
    const r = build({ ...st, trades: [...trades, ...others] }, LISTINGS, TZ);
    assert.deepEqual(r.problems, []);
    return r.activities.filter((x) => x.localDate === "2026-11-17").map((x) => [x.row.sourceRecordId, x.instant, x.role, x.row.symbol, x.row.metadata?.settlementDate]);
  };
  const first = timesOf([{ ...t3, position: 0 }, { ...later, position: 1 }]);
  const second = timesOf([{ ...later, position: 0 }, { ...t3, position: 1 }]);
  assert.deepEqual(first, second);
  // The one settling first comes first.
  assert.deepEqual(first.filter((x) => x[2] === "trade" && x[3] === "EXPOW").map((x) => x[4]), ["2026-11-17", "2026-11-18"]);
});

test("the replay set of s02 after s01: every field from the expected activities, whatever order the stored rows come in", () => {
  const f = after(S01());
  f.activities = [...f.activities].sort((x, y) => (x.recordId < y.recordId ? 1 : -1));
  const a = analyse(f, statementOf(S02().files), LISTINGS, TZ).analysis;
  const view = (d: Drop, origin: string, keep: (x: Act) => boolean) => {
    const id = idsOf(d);
    return d.acts.filter(keep).map((x) => {
      const out: Record<string, string | number> = { origin, recordId: id(x), type: x.type, localDate: x.date, instant: kolkataInstant(x.date, x.order), dayOrder: x.order };
      if (x.trade) {
        const t = d.table[x.trade];
        Object.assign(out, {
          isin: d.securities[t.name].isin, quantity: t.quantity, amount: t.amount, cash: (t.side === "BUY" ? "-" : "") + t.amount,
          settlementDate: t.settlementDate, stt: t.stt, settlementAmount: (t.side === "BUY" ? "-" : "") + t.settlementAmount,
        });
      } else if (x.sttOf) Object.assign(out, { amount: d.table[x.sttOf].stt, cash: "-" + d.table[x.sttOf].stt });
      else if (x.rounding !== undefined) Object.assign(out, { amount: D(x.rounding).abs().toString(), cash: x.rounding });
      else Object.assign(out, { amount: x.amount!, cash: x.amount! });
      return out;
    });
  };
  const actual = a.replay.map((r) => {
    const out: Record<string, string | number> = { origin: r.origin, recordId: r.recordId, type: r.type, localDate: r.localDate, instant: r.instant, dayOrder: r.dayOrder };
    if (r.isin !== undefined) out.isin = r.isin;
    if (r.quantity !== undefined) out.quantity = r.quantity.toString();
    out.amount = r.amount.toString();
    out.cash = r.cash.toString();
    if (r.settlementDate !== undefined) out.settlementDate = r.settlementDate;
    if (r.stt !== undefined) out.stt = r.stt.toString();
    if (r.settlementAmount !== undefined) out.settlementAmount = r.settlementAmount.toString();
    return out;
  });
  const expected = [...view(S01(), "stored", (x) => x.date < "2026-11-19"), ...view(S02(), "rebuilt", () => true)];
  assert.equal(actual.length, expected.length);
  assert.deepEqual(actual, expected);
});

// ---------------------------------------------------------------------------------------------------
// Step 6: every step's checks (C1–C11) as expected.json gives them

/** A Wealthfolio account as the add-on needs it (C3). */
const ACCOUNT: AccountFacts = {
  isActive: true, isArchived: false, currency: "INR", accountType: "SECURITIES", trackingMode: "TRANSACTIONS",
  accounting: { costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null }, foreignActivities: 0,
};

/** The check report of a drop of `files` onto `f`: the parser's problems, or the analysed drop's checks. */
function reportOf(f: Fake, files: Record<string, string>, tz = TZ, account = ACCOUNT): CheckReport {
  const d = readDrop(Object.values(files).map(read));
  if (!d.statement) return problemReport(d.problems);
  const { built, analysis } = analyse(f, d.statement, LISTINGS, tz);
  return checkDrop({ statement: d.statement, built, analysis, account });
}

type Want = Record<string, string | { result: string; message?: string; at?: unknown[] }>;
const statusOf = (r: CheckReport) => Object.fromEntries(r.checks.map((c) => [c.check, c.status]));

/** The report's status for every check the step lists. */
function expectChecks(name: string, want: Want, r: CheckReport, other: string[] = []) {
  const statuses = statusOf(r);
  // The findings that belong to no check, explicitly (round 21): a refused drop's importable flag
  // alone wouldn't show an unexpected one.
  assert.deepEqual(r.other.map((f) => f.code), other, `${name}: other findings`);
  const expected = Object.fromEntries(Object.entries(want).map(([k, v]) => [k, typeof v === "string" ? v : v.result]));
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((k) => [k, statuses[k]])), expected, name);
  // A step that gives a check's message: one of its findings says it.
  for (const [k, v] of Object.entries(want)) {
    if (typeof v === "object" && v.message) {
      const msgs = r.checks.find((c) => c.check === k)!.findings.map((f) => f.message);
      assert.ok(msgs.some((m) => m.startsWith(v.message!)), `${name}: ${k} says "${v.message}": ${JSON.stringify(msgs)}`);
    }
    // And where: the finding with that message names exactly these rows.
    if (typeof v === "object" && v.at) {
      const f = r.checks.find((c) => c.check === k)!.findings.find((x) => !v.message || x.message.startsWith(v.message));
      assert.deepEqual(f?.at, v.at, `${name}: ${k} positions`);
    }
  }
  // Every failing check names where; nothing else fails.
  for (const c of r.checks) assert.equal(c.status === "fail", c.findings.length > 0, `${name}: ${c.check} findings`);
  assert.equal(r.importable, other.length === 0 && Object.values(expected).every((v) => v === "pass" || v === "not-applicable"), `${name}: importable`);
}
const checksOf = (dir: string, name: string) => stepOf(dir, name).checks as Want;

test("checks: s01, s02, s03 and s04's re-drops", () => {
  expectChecks("s01", checksOf("s01-inception", "s01"), reportOf(emptyFake(), S01().files));
  expectChecks("s02", checksOf("s02-overlap", "s02"), reportOf(after(S01()), S02().files));
  expectChecks("s03", checksOf("s03-next-day", "s03"), reportOf(after(S01()), S03().files));
  const f = after(S01(), S03());
  expectChecks("s04 s01 again", checksOf("s04-redrop", "s01 again"), reportOf(f, S01().files));
  expectChecks("s04 s02 again", checksOf("s04-redrop", "s02 again"), reportOf(f, S02().files));
});

test("checks: s05's gap, client code and timezone each fail C2", () => {
  const f = after(S01());
  for (const name of ["gap", "different client code"]) expectChecks(name, checksOf("s05-refusals", name), reportOf(f, stepOf("s05-refusals", name).files!));
  expectChecks("changed timezone", checksOf("s05-refusals", "changed timezone"), reportOf(f, S03().files, "UTC"));
});

test("checks: s06, each tampering fails its own check (C7 with C8) and no other", () => {
  let n = 0;
  for (const step of expectedOf("s06-each-check").steps) {
    if (!step.checks) continue;
    n++;
    const files = { ...S01().files, ...(step.files ?? {}) };
    // C3's tampering is the account's: a manual deposit, an activity without this add-on's record ID.
    const account = step.drop === "C3 tampered" ? { ...ACCOUNT, foreignActivities: 1 } : ACCOUNT;
    expectChecks(step.drop, step.checks as Want, reportOf(emptyFake(), files, TZ, account));
  }
  assert.equal(n, 10);
});

test("checks: s07's unknown rows fail C1", () => {
  for (const step of expectedOf("s07-unknown-rows").steps) expectChecks(step.drop, step.checks as Want, reportOf(emptyFake(), step.files!));
});

test("checks: s08's restated overlap fails C11; a deleted earlier activity fails C3", () => {
  expectChecks("restated", checksOf("s08-restated", "restated overlap"), reportOf(after(S01()), stepOf("s08-restated", "restated overlap").files!));
  const f = after(S01());
  const s01 = S01();
  const sttT1 = idsOf(s01)(s01.acts.find((x) => x.sttOf === "T1")!);
  f.activities = f.activities.filter((x) => x.recordId !== sttT1);
  expectChecks("deleted", checksOf("s08-restated", "deleted earlier activity"), reportOf(f, stepOf("s08-restated", "deleted earlier activity").files!));
});

test("checks: s09, s11, s12 and s13", () => {
  expectChecks("s09", checksOf("s09-same-day-lots", "s09"), reportOf(emptyFake(), dropOf("s09-same-day-lots", "s09").files));
  for (const name of ["a", "b"]) expectChecks(`s11 ${name}`, checksOf("s11-ledger-precision", name), reportOf(emptyFake(), stepOf("s11-ledger-precision", name).files!));
  const c = emptyFake();
  expectChecks("s11 c", checksOf("s11-ledger-precision", "c"), reportOf(c, S11("c").files));
  cleanDrop(c, S11("c"));
  expectChecks("s11 d", checksOf("s11-ledger-precision", "d"), reportOf(c, S11("d").files));
  const f = after(S01(), S03());
  for (const name of ["a", "b", "c"] as const) {
    expectChecks(`s12 ${name}`, checksOf("s12-pending-across", name), reportOf(f, S12(name).files));
    cleanDrop(f, S12(name));
  }
  const dir = "s13-start-before-ledger";
  const g = emptyFake();
  expectChecks("s13 a", checksOf(dir, "a"), reportOf(g, dropOf(dir, "a").files));
  cleanDrop(g, dropOf(dir, "a"));
  for (const name of ["b", "c"]) expectChecks(`s13 ${name}`, checksOf(dir, name), reportOf(g, dropOf(dir, name).files));
});

test("checks: s10's recoveries pass as s01 does, with C11 comparing the stored rows; after a Forget, d, f and h", () => {
  // a and b: "as scenario 1, all pass", with C11 evaluated on the rows already stored.
  const recovered = { ...checksOf("s01-inception", "s01"), C11: "pass" };
  const a = emptyFake();
  const d = S01();
  const first = analyse(a, statementOf(d.files), LISTINGS, TZ).analysis;
  importInto(a, first, storedRows(d, (x) => x.date <= "2026-11-17"), { crash: true });
  expectChecks("s10 a", recovered, reportOf(a, d.files));
  const b = emptyFake();
  importInto(b, analyse(b, statementOf(d.files), LISTINGS, TZ).analysis, storedRows(d, () => true), { crashInStep4: 2 });
  // The fixture's wrong uncommitted 17/11 key, [0, 0] (round 15), as the step 5 test stages it.
  setKey(b, b.record!.generation, "2026-11-17", { lo: D("0"), hi: D("0") });
  expectChecks("s10 b", recovered, reportOf(b, d.files));
  // d, h, f after an interrupted Forget.
  const f = afterForget();
  expectChecks("s10 d", checksOf("s10-interrupted", "d"), reportOf(f, d.files));
  cleanDrop(f, S01());
  const h = cloneFake(f);
  expectChecks("s10 h", checksOf("s10-interrupted", "h"), reportOf(h, S02().files));
  for (const x of [S03(), S12("a"), S12("b"), S12("c")]) cleanDrop(f, x);
  expectChecks("s10 f", checksOf("s10-interrupted", "f"), reportOf(f, stepOf("s10-interrupted", "f").files!));
});

test("checks round 2, Codex 9: s12 b without its Appraisal, while a stored sale is pending, fails C6 (appraisal-missing)", () => {
  const f = after(S01(), S03(), S12("a"));
  const { portfolioAppraisal: _, ...files } = S12("b").files;
  const r = reportOf(f, files);
  const c6 = r.checks.find((c) => c.check === "C6")!;
  assert.deepEqual([c6.status, c6.findings.map((x) => x.code)], ["fail", ["appraisal-missing"]]);
  // Naming the pending trade that requires it: S4, stored, by its record ID (round 23).
  assert.deepEqual([c6.findings[0].at, c6.findings[0].recordIds], [[], [tradeIdAnywhere("S4")]]);
  // With it, C6 passes (the pending trade is a stored one, carried from a).
  assert.equal(reportOf(f, S12("b").files).checks.find((c) => c.check === "C6")!.status, "pass");
});

test("checks round 3, item 3: a Cash Rec/Payable mismatch names a stored pending trade by its record ID", () => {
  const f = after(S01(), S03(), S12("a"));
  const st = statementOf(S12("b").files);
  const { built, analysis } = analyse(f, { ...st, appraisal: { ...st.appraisal!, recPayable: D("0") } }, LISTINGS, TZ);
  const r = checkDrop({ statement: { ...st, appraisal: { ...st.appraisal!, recPayable: D("0") } }, built, analysis, account: ACCOUNT });
  const finding = r.checks.find((c) => c.check === "C6")!.findings.find((x) => x.code === "appraisal-rec-payable")!;
  assert.deepEqual([finding.at.map((x) => x.report), finding.recordIds], [["portfolioAppraisal"], [tradeIdAnywhere("S4")]]);
});
