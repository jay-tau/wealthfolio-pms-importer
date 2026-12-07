// Hegel stateful tests (spec §11) over sequences of drops cut from a generated history with
// `consecutive` and `slice` (tests/support/period.ts): the next drop, overlaps, re-drops, gaps, a crash
// between `import` and the checkpoint or during step 4, other drops while that batch is open,
// recovery, and a change of the device's tz rules. Each drop
// goes through the write protocol against an in-memory fake of the host (tests/support/stored-fake.ts).
//
// The oracle for each drop is plain: refused exactly when it leaves a gap (or, at the first import,
// doesn't start at inception), or when another drop's batch is open. After every step:
// - settled cash of the stored activities equals the Bank Book's printed balance on every committed
//   ledger date, and the generator's exact balance lies in the stored interval of that date;
// - no record ID is stored twice;
// - nothing is stored while a refusal is returned;
// - the checkpoint never moves backwards;
// - the interval never empties on these untampered drops.
// - the account's lots (its committed rows replayed FIFO) are the generator's open lots at the
//   checkpoint, as an exact multiset of security, buy date, quantity and cost.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import {
  type AccountFacts, type BuildResult, type DropAnalysis, type Listings, Fraction, addDays, checkDrop, digestOf, fifoReplay, isPosted, replaySet, storedCash, tradeMetadata,
} from "../src/core/index.ts";
import { Decimal, type Statement, readDrop } from "../src/wealthspectrum/index.ts";
import { plain } from "./support/decimal.ts";
import { type History, type Period, SECURITIES, consecutive, histories, slice, startsWithoutGap } from "./support/period.ts";
import { render } from "./support/render.ts";
import { type Fake, analyse, currentKeys, emptyFake, importInto, reloadFake, storedFromPlan, writeRecord } from "./support/stored-fake.ts";
import { tamperings } from "./support/tamper.ts";

const TZ = "Asia/Kolkata";
const LISTINGS: Listings = Object.fromEntries(SECURITIES.map((s) => [s.isin, {
  symbol: s.symbolCode, exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: s.etf ? "ETF" : "EQUITY", assetId: `asset-${s.symbolCode}`,
}]));
const D = (s: string) => Decimal.parse(s);
const ACCOUNT: AccountFacts = {
  isActive: true, isArchived: false, currency: "INR", accountType: "SECURITIES", trackingMode: "TRANSACTIONS",
  accounting: { costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null }, foreignActivities: 0,
};

interface Model {
  h: History;
  /** The drops `consecutive` cut; "next" takes the one starting the day after the checkpoint. */
  pieces: Period[];
  fake: Fake;
  /** The open batch's period, after a crash. */
  batch?: [string, string];
  /** The last checkpoint seen, to check it never moves back. */
  lastTo: string | null;
  /** The checkpoint the model expects: advanced only when a drop commits (round 18, CodeRabbit). */
  expectedTo: string | null;
  /**
   * Total shift applied to stored instants by `tzRulesChange`, in hours, and the lowest and highest
   * it has been. A row saved when the shift was s has since moved by shift − s. The 6-hour cap on the
   * whole span is a bound for the histories generated here only, not a property of the add-on: their
   * days are small, so times stay near 09:00 (09:00 + k for small k), and moved by at most 6 hours
   * they stay within the day's margin, 03:00:00 … 20:59:59 (spec §3.7, §7.2).
   */
  shift: number;
  shiftLo: number;
  shiftHi: number;
  /** Printed and exact Bank Book balance at the end of each ledger date of the whole history. */
  ledger: Map<string, { balance: Decimal; exact: Decimal }>;
  statements: Map<string, Statement>;
  log: string[];
}

const recordTo = (m: Model) => m.fake.record?.to ?? null;
const toIndex = (m: Model) => {
  const to = recordTo(m);
  return to ? m.h.days.indexOf(to) : -1;
};

function statementOf(m: Model, from: string, to: string): Statement {
  const key = `${from}:${to}`;
  let st = m.statements.get(key);
  if (!st) {
    const p = m.pieces.find((x) => x.from === from && x.to === to) ?? slice(m.h, from, to);
    const d = readDrop(Object.values(render(p)));
    assert.deepEqual(d.problems, []);
    st = d.statement!;
    m.statements.set(key, st);
  }
  return st;
}

/** No gap (spec §7.2): at the first import the drop starts at inception; later, by `to` + 1 calendar day. */
function startsRight(m: Model, from: string): boolean {
  const to = recordTo(m);
  return to === null ? from === m.h.inception : startsWithoutGap(to, from);
}

/** Whether the protocol must accept the drop [from, to]. */
function accepts(m: Model, from: string, to: string): boolean {
  if (m.batch) return m.batch[0] === from && m.batch[1] === to;
  return startsRight(m, from);
}

/**
 * Drop [from, to] through the write protocol. `crash` stores only the first k new rows and stops
 * ("split-date": a k that splits one date, its last saved row and first missing row on the same
 * local date); `crashInStep4` stores every row, then writes only that many interval keys and stops.
 */
function drop(tc: TestCase, m: Model, from: string, to: string, opts: { crash?: number | "split-date"; crashInStep4?: number; checkOnly?: boolean } = {}): DropAnalysis {
  // A retry after a crash starts as the host would after a restart, from the record in storage (round 27).
  if (m.batch) m.fake = reloadFake(m.fake);
  let st = statementOf(m, from, to);
  // A refusal from the checks alone (round 1, Codex 22): the period's C8 tampering (an open lot's
  // unit cost 0.0010 higher, its totals adjusted, tests/support/tamper.ts), rendered and parsed like
  // any drop. analyseDrop doesn't read Open Lots costs, so only the report refuses it.
  if (opts.checkOnly) {
    const p = m.pieces.find((x) => x.from === from && x.to === to) ?? slice(m.h, from, to);
    const c8 = tamperings(p, recordTo(m) ?? undefined).find((v) => v.check === "C8");
    tc.assume(c8 !== undefined);
    const d = readDrop(Object.values(render(c8!.period)));
    assert.deepEqual(d.problems, []);
    st = d.statement!;
  }
  // Every value, nested ones included: cloneFake shares the stored row objects, so it couldn't see
  // a row changed in place (round 18, CodeRabbit).
  const before = JSON.stringify(m.fake);
  const { built, analysis } = analyse(m.fake, st, LISTINGS, TZ);
  // The host writes only what the check report admits (spec §6: any failed check disables Import).
  const report = checkDrop({ statement: st, built, analysis, account: ACCOUNT });
  // The model's verdict, asserted against the report's; the report alone decides what's written.
  const expected = accepts(m, from, to) && !opts.checkOnly;
  assert.equal(report.importable, expected, "the report admits exactly what the model does");
  m.log.push(`[${from},${to}] ${JSON.stringify(opts)}: ${analysis.refusals.map((r) => r.code).join(",") || "ok"}${report.importable ? "" : " (checks refuse)"}`);
  tc.note(m.log[m.log.length - 1]);
  // Every leg pairs and the interval never empties on untampered data, unless the drop leaves a gap
  // (its start interval then belongs to another day).
  if (startsRight(m, from)) {
    assert.ok(analysis.pairing.complete, "every leg and row pairs");
    assert.ok(analysis.pairing.eligible, "under a matching where C5 passes");
    assert.equal(analysis.interval!.empty, undefined, "the interval stays non-empty");
  }
  if (!report.importable) {
    if (opts.checkOnly && accepts(m, from, to)) {
      assert.deepEqual(analysis.refusals, [], "analyseDrop admits it");
      assert.deepEqual(report.checks.filter((c) => c.status === "fail").map((c) => c.check), ["C8"]);
      assert.equal(JSON.stringify(m.fake), before, "nothing is stored, or changed, while the checks refuse");
      return analysis;
    }
    // Refused: by analyseDrop (an open batch, a gap), or by the checks alone (C2's first-import rule).
    if (m.batch) assert.ok(analysis.refusals.some((r) => r.code === "open-batch"));
    // A later gap is C2's, refused by analyseDrop.
    else if (recordTo(m) !== null) assert.ok(analysis.refusals.some((r) => r.code === "gap"));
    else {
      // A first import that skips inception: C2's first-import rule fails it, whether or not pairing
      // or C5 refuses too (a skipped prefix can close at zero and pair cleanly: step 6, round 16).
      const c2 = report.checks.find((c) => c.check === "C2")!.findings.map((f) => f.code);
      assert.ok(c2.some((c) => c.startsWith("first-import")), `C2: ${c2.join(",")}`);
    }
    assert.equal(JSON.stringify(m.fake), before, "nothing is stored, or changed, while a refusal is returned");
    return analysis;
  }
  assert.deepEqual(analysis.refusals, [], "accepted");
  const rows = analysis.toSend.map((i) => storedFromPlan(analysis.plan[i]));
  if (opts.crash !== undefined) {
    let k: number;
    if (opts.crash === "split-date") {
      const dateOf = (j: number) => analysis.plan[analysis.toSend[j]].localDate;
      const splits = rows.map((_, j) => j).filter((j) => j > 0 && dateOf(j - 1) === dateOf(j));
      tc.assume(splits.length > 0);
      k = tc.draw(gs.sampledFrom(splits));
    } else k = Math.min(opts.crash, rows.length);
    importInto(m.fake, analysis, rows.slice(0, k), { crash: true });
    m.batch = [from, to];
  } else if (opts.crashInStep4 !== undefined) {
    importInto(m.fake, analysis, rows, { crashInStep4: opts.crashInStep4 });
    m.batch = [from, to];
  } else {
    importInto(m.fake, analysis, rows);
    m.batch = undefined;
    m.expectedTo = m.expectedTo !== null && m.expectedTo > to ? m.expectedTo : to;
    // Every planned row is stored exactly once.
    const ids = new Set(m.fake.activities.map((x) => x.recordId));
    for (const p of analysis.plan) assert.ok(ids.has(p.row.sourceRecordId));
  }
  return analysis;
}

const pick = (tc: TestCase, min: number, max: number) => tc.draw(gs.integers({ minValue: min, maxValue: max }));
const lastDay = (m: Model) => m.h.days.length - 1;

/** A drop start at or before the next allowed one: inception, the day after `to`, or a trading day. */
function drawStart(tc: TestCase, m: Model, maxIndex: number): string {
  const t = toIndex(m);
  const options = [m.h.inception, ...m.h.days.slice(0, maxIndex + 1)];
  if (t >= 0) options.push(addDays(m.h.days[t], 1));
  return tc.draw(gs.sampledFrom([...new Set(options)].sort()));
}

/** The device's tz rules change by `hours`, modelled by moving the stored instants (see tzRulesChange). */
function shiftRules(tc: TestCase, m: Model, hours: number) {
  const next = m.shift + hours;
  tc.assume(Math.max(m.shiftHi, next) - Math.min(m.shiftLo, next) <= 6);
  m.shift = next;
  m.shiftLo = Math.min(m.shiftLo, next);
  m.shiftHi = Math.max(m.shiftHi, next);
  m.fake.activities = m.fake.activities.map((a) => ({ ...a, instant: new Date(Date.parse(a.instant) + hours * 3_600_000).toISOString().slice(0, 19) + "+00:00" }));
  // Installed as the host would, by writing it (round 27, Codex 7): what storage holds is what a restart reads.
  writeRecord(m.fake, { ...m.fake.record!, digest: digestOf(m.fake.activities, m.fake.record!.to) });
  m.log.push(`tz rules change ${hours}h`);
  tc.note(m.log[m.log.length - 1]);
}

const machine: hegel.stateful.StateMachine<Model> = {
  rules: {
    // The next consecutive drop (or the batch's drop, when one is open: recovery).
    next: { weight: 3, apply: (tc: TestCase, m: Model) => {
      if (m.batch) {
        drop(tc, m, m.batch[0], m.batch[1]);
        return;
      }
      const to = recordTo(m);
      const p = m.pieces.find((x) => x.from === (to === null ? m.h.inception : addDays(to, 1)));
      tc.assume(p !== undefined);
      drop(tc, m, p!.from, p!.to);
    } },
    // The next drop with a C8-only tampering: refused by the checks alone, nothing written.
    checkOnly: (tc: TestCase, m: Model) => {
      const to = recordTo(m);
      const p = m.batch ? { from: m.batch[0], to: m.batch[1] } : m.pieces.find((x) => x.from === (to === null ? m.h.inception : addDays(to, 1)));
      tc.assume(p !== undefined);
      // Snapshotted outside drop()'s own guard (round 8): the fake and the model are as they were.
      const before = JSON.stringify({ fake: m.fake, batch: m.batch, expectedTo: m.expectedTo });
      drop(tc, m, p!.from, p!.to, { checkOnly: true });
      assert.equal(JSON.stringify({ fake: m.fake, batch: m.batch, expectedTo: m.expectedTo }), before, "a check-only refusal writes nothing");
    },
    // A drop starting on or before the day after the checkpoint and ending after it.
    overlap: (tc: TestCase, m: Model) => {
      const t = toIndex(m);
      tc.assume(t >= 0 && t + 1 <= lastDay(m));
      const from = drawStart(tc, m, t);
      drop(tc, m, from, m.h.days[pick(tc, t + 1, lastDay(m))]);
    },
    // A drop of committed days only: nothing new.
    redrop: (tc: TestCase, m: Model) => {
      const t = toIndex(m);
      tc.assume(t >= 0);
      const from = drawStart(tc, m, t);
      const first = m.h.days.findIndex((d) => d >= from);
      tc.assume(first >= 0 && first <= t);
      drop(tc, m, from, m.h.days[pick(tc, first, t)]);
    },
    // A drop starting after the day after the checkpoint (or not at inception, first time).
    gap: (tc: TestCase, m: Model) => {
      const to = recordTo(m);
      const later = m.h.days.filter((d) => (to === null ? d > m.h.inception : d > addDays(to, 1)));
      tc.assume(later.length > 0);
      const from = tc.draw(gs.sampledFrom(later));
      const a = m.h.days.indexOf(from);
      drop(tc, m, from, m.h.days[pick(tc, a, lastDay(m))]);
    },
    // A drop crashes after `import` stored some of its new rows, or during step 4.
    crash: (tc: TestCase, m: Model) => {
      tc.assume(m.batch === undefined);
      const t = toIndex(m);
      tc.assume(t + 1 <= lastDay(m));
      const from = t < 0 ? m.h.inception : drawStart(tc, m, t);
      const to = m.h.days[pick(tc, t + 1, lastDay(m))];
      const kind = tc.draw(gs.sampledFrom(["prefix", "split-date", "step4"]));
      if (kind === "prefix") drop(tc, m, from, to, { crash: pick(tc, 0, 40) });
      else if (kind === "split-date") drop(tc, m, from, to, { crash: "split-date" });
      else drop(tc, m, from, to, { crashInStep4: pick(tc, 0, 8) });
    },
    // The device's tz rules change: every rebuilt instant moves by an hour against the stored ones
    // (modelled by moving the stored instants; the record's digest is of the rows as stored). Dates
    // and same-day order don't change, so nothing may be refused for it (spec §6 C11).
    tzRulesChange: (tc: TestCase, m: Model) => {
      // Also while a batch is open: recovery then sends the missing rows of a partly stored date
      // with the offset its stored rows imply (spec §7.2).
      tc.assume(m.fake.record !== undefined);
      shiftRules(tc, m, tc.draw(gs.sampledFrom([-1, 1])));
    },
    // The sequence B1 is about, in one step: a crash part-way through a day's rows, a tz rules
    // change, then the recovery.
    crashMidDayShiftRecover: (tc: TestCase, m: Model) => {
      tc.assume(m.batch === undefined);
      const t = toIndex(m);
      tc.assume(t + 1 <= lastDay(m));
      const from = t < 0 ? m.h.inception : addDays(m.h.days[t], 1);
      const to = m.h.days[pick(tc, t + 1, lastDay(m))];
      const first = analyse(m.fake, statementOf(m, from, to), LISTINGS, TZ).analysis;
      tc.assume(first.refusals.length === 0 && first.toSend.length >= 2);
      // A crash that splits a date, so recovery has to infer that date's offset from its saved rows.
      drop(tc, m, from, to, { crash: "split-date" });
      shiftRules(tc, m, tc.draw(gs.sampledFrom([-1, 1])));
      drop(tc, m, from, to);
      assert.equal(m.batch, undefined, "recovered");
    },
  },
  invariants: {
    sameDayInstantsDistinct: { alwaysCheck: true, check: (_tc, m) => {
      // Wealthfolio orders a day by instant; ties would leave the order to its own tie-break.
      const seen = new Set<string>();
      for (const a of m.fake.activities) {
        const k = `${a.localDate} ${Date.parse(a.instant)}`;
        assert.ok(!seen.has(k), `two stored rows at one instant on ${a.localDate}`);
        seen.add(k);
      }
    } },
    noRecordIdTwice: { alwaysCheck: true, check: (_tc, m) => {
      const ids = m.fake.activities.map((x) => x.recordId);
      assert.equal(new Set(ids).size, ids.length, "no record ID is stored twice");
    } },
    checkpointAndBatchAsModelled: { alwaysCheck: true, check: (_tc, m) => {
      assert.equal(recordTo(m), m.expectedTo, "the checkpoint moves only when a drop commits");
      const b = m.fake.record?.batch;
      assert.deepEqual(b ? [b.from, b.to] : undefined, m.batch, "the open batch is the crashed drop's");
    } },
    checkpointNeverMovesBack: { alwaysCheck: true, check: (_tc, m) => {
      const to = recordTo(m);
      if (m.lastTo !== null) assert.ok(to !== null && to >= m.lastTo, "the checkpoint never moves back");
      m.lastTo = to;
    } },
    // Spec §11: the account's lots after each step are the generator's at the checkpoint. The fake's
    // POSTED rows dated ≤ the committed `to` are replayed (FIFO), whatever an open batch has saved
    // after it, and compared with the history's open lots on that day as an exact multiset of
    // security, buy date, quantity and cost (rounds 3 and 4: lotKeys and wantKeys below).
    lotsAreTheGenerators: { alwaysCheck: true, check: (_tc, m) => {
      const to = recordTo(m);
      if (!to) return;
      const none: BuildResult = { activities: [], trades: [], dayCounts: {}, timezone: TZ, problems: [] };
      const replay = replaySet([], none, m.fake.activities, addDays(to, 1), addDays(to, 1), LISTINGS);
      const day = [...m.h.days].reverse().find((d) => d <= to)!;
      const want = slice(m.h, m.h.inception, day).openLots.lots.map((l) => ({ isin: l.security.isin, buyDate: l.buyDate, quantity: D(plain(l.quantity)), unitCost: D(plain(l.unitCost)) }));
      assert.deepEqual(lotKeys(fifoReplay(replay).lots), wantKeys(want), `open lots at ${to}`);
    } },
    settledCashIsTheBankBook: { alwaysCheck: true, check: (_tc, m) => {
      const to = recordTo(m);
      if (!to) return;
      const posted = m.fake.activities.filter(isPosted);
      const keys = currentKeys(m.fake);
      let ledgerDates = 0;
      for (const [d, { balance, exact }] of m.ledger) {
        if (d > to) continue;
        ledgerDates++;
        let settled = Decimal.ZERO;
        for (const x of posted) {
          if (x.localDate > d) continue;
          const meta = tradeMetadata(x);
          // A trade pending on d takes its STT with it.
          if (meta && d < meta.settlementDate) settled = settled.add(D(meta.stt));
          else settled = settled.add(storedCash(x));
        }
        assert.equal(settled.toString(), balance.toString(), `settled cash on ${d} after rounding = the printed Balance`);
        const iv = keys[d];
        assert.ok(iv && iv.lo.lte(exact) && exact.lte(iv.hi), `the exact balance on ${d} is in its stored interval`);
      }
      // The committed interval keys are exactly the committed ledger dates.
      assert.equal(Object.keys(keys).filter((d) => d <= to).length, ledgerDates);
    } },
  },
};

/**
 * The lots as a sorted multiset of (security, buy date, quantity, exact cost): one-to-one, so two
 * lots of one key are each matched by their own (round 4, Codex 4). A FIFO lot's cost is exactly its
 * quantity × its unit cost, partial reliefs included (they prorate by quantity).
 */
const lotKeys = (lots: readonly { holding: string; buyDate: string; quantity: Decimal; cost: { toString(): string } }[]) =>
  lots.map((l) => `${l.holding} ${l.buyDate} ${l.quantity.toString()} ${l.cost.toString()}`).sort();
const wantKeys = (lots: readonly { isin: string; buyDate: string; quantity: Decimal; unitCost: Decimal }[]) =>
  lots.map((l) => `${l.isin} ${l.buyDate} ${l.quantity.toString()} ${Fraction.from(l.quantity.mul(l.unitCost)).toString()}`).sort();

test("stateful: the lot comparison is one-to-one: two ₹10 lots of one key don't pass against lots of ₹10 and ₹12", () => {
  const lot = (cost: string) => ({ holding: "INE000Q01010", buyDate: "2026-11-16", quantity: D("1"), cost: Fraction.from(D(cost)) });
  const want = [0, 1].map(() => ({ isin: "INE000Q01010", buyDate: "2026-11-16", quantity: D("1"), unitCost: D("10") }));
  assert.deepEqual(lotKeys([lot("10"), lot("10")]), wantKeys(want));
  assert.notDeepEqual(lotKeys([lot("10"), lot("12")]), wantKeys(want));
});

function newModel(h: History, starts: number[]): Model {
  const full = slice(h, h.inception, h.days[h.days.length - 1]);
  const ledger = new Map<string, { balance: Decimal; exact: Decimal }>();
  for (const r of full.bank.rows) ledger.set(r.setDate, { balance: D(plain(r.balance)), exact: D(plain(r.balanceExact)) });
  return { h, pieces: consecutive(h, starts), fake: emptyFake(), lastTo: null, expectedTo: null, shift: 0, shiftLo: 0, shiftHi: 0, ledger, statements: new Map(), log: [] };
}

test("stateful: drops, overlaps, re-drops, gaps, crashes and recovery keep cash, record IDs and the checkpoint right", () =>
  hegel.test((tc) => {
    const h = tc.draw(histories({ maxDays: 7 }));
    const starts = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: Math.max(1, h.days.length - 1) }), { maxSize: 3 })).sort((x: number, y: number) => x - y);
    hegel.stateful.run(tc, machine, newModel(h, starts), { stepCount: 10 });
  }, { testCases: 150 }));

test("stateful: the whole consecutive chain imports, then every piece re-drops with nothing new", () =>
  hegel.test((tc) => {
    const h = tc.draw(histories({ maxDays: 7 }));
    const starts = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: Math.max(1, h.days.length - 1) }), { maxSize: 4 })).sort((x: number, y: number) => x - y);
    const m = newModel(h, starts);
    for (const p of m.pieces) {
      const a = drop(tc, m, p.from, p.to);
      for (const inv of Object.values(machine.invariants!)) (typeof inv === "function" ? inv : inv.check)(tc, m);
      // A carry-in is any earlier piece's trade that settles in this one.
      for (const i of a.pairing.carryIns) assert.ok(a.pairing.due[i].tradeDate < p.from);
    }
    assert.equal(m.fake.record!.to, h.days[h.days.length - 1]);
    const stored = m.fake.activities.length;
    for (const p of m.pieces) {
      const a = drop(tc, m, p.from, p.to);
      assert.deepEqual(a.toSend, []);
      assert.ok(a.overlap.ok && a.overlap.applicable);
    }
    assert.equal(m.fake.activities.length, stored);
  }, { testCases: 80 }));
