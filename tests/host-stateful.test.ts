// Hegel stateful test (spec §11) of the host layer: sequences of drops cut from a generated history
// (tests/support/period.ts) go through the first-run answers, the screen's evaluation, the write
// protocol, recovery and Forget, against the in-memory fake of Wealthfolio. Drops are interrupted at a
// call drawn from every call the write protocol makes (counted first on a copy of the world; the
// injection is asserted to land): a crash before or after it, a timezone change, another writer
// storing a row before `checkImport`, an invalid row, a short or rejected import, an import the
// client gives up on that lands later (before the retry, or after a retry the submitted mark makes
// wait) or never, a recalculation that never comes, an edit to a committed row during the wait;
// Forget is interrupted at any of its calls too. A batch handed to import with none of its rows visible
// makes drops and Forget wait until ten minutes after its mark; by the stated assumption (spec §7.2)
// a late import has landed or been abandoned by then. After every step:
// - settled cash of the stored rows equals the Bank Book's printed balance on every committed ledger
//   date, and the generator's exact balance lies in that date's stored interval;
// - the account's lots (its committed rows replayed FIFO) are the generator's open lots;
// - no record ID is stored twice;
// - nothing is stored, or changed, while a check fails (the report refuses);
// - nothing is published while anything fails: a failed run leaves its batch open, or the record as
//   it was, unless it was stopped after the very write that published it;
// - the checkpoint and the open batch are the model's, and the checkpoint never moves backwards (but
//   for a Forget, which resets it).

import assert from "node:assert/strict";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import {
  type AccountRecord, type BuildResult, type Listings, Fraction, accountKey, addDays, fifoReplay, intervalKey, isPosted, parseRecord, replaySet, storedCash, tradeMetadata,
} from "../src/core/index.ts";
import { Decimal, type Statement, readDrop } from "../src/wealthspectrum/index.ts";
import { type CallEvent, type FakeRandom, fakeClock } from "../src/host/fake.ts";
import {
  type Evaluation, type HostDeps, type ImportOutcome, type ImportRow, IMPORT_SETTLED_MS, KeyedQueue, coreListing, evaluateDrop, forgetAccount, importDrop, normaliseActivities, parseInterval, parseListing, confirmListing, suggestListings, listingKey,
} from "../src/host/index.ts";
import { plain } from "./support/decimal.ts";
import { type History, type Period, SECURITIES, consecutive, histories, slice, startsWithoutGap } from "./support/period.ts";
import { render } from "./support/render.ts";
import { TZ, type World, answerFirstRun, restart, world } from "./support/host-world.ts";

const D = (s: string) => Decimal.parse(s);

/** What the runs did, so the test can show it exercised each path. */
const stats = new Map<string, number>();
const count = (k: string) => stats.set(k, (stats.get(k) ?? 0) + 1);

interface Model {
  h: History;
  pieces: Period[];
  w: World;
  accountId: string;
  batch?: [string, string];
  lastTo: string | null;
  expectedTo: string | null;
  ledger: Map<string, { balance: Decimal; exact: Decimal }>;
  statements: Map<string, Statement>;
  log: string[];
}

const recordOf = (m: Model): AccountRecord | undefined => {
  const t = m.w.host.storage.get(accountKey(m.accountId));
  return t === undefined ? undefined : parseRecord(t);
};
const recordTo = (m: Model) => recordOf(m)?.to ?? null;
/**
 * Ten minutes from the batch's mark pass: a batch marked again in the same millisecond is marked a
 * millisecond on (its own hold key), ahead of the clock.
 */
const tenMinutesFromTheMark = (m: Model) => {
  const mark = recordOf(m)?.batch?.submittedAt ?? Number.NEGATIVE_INFINITY;
  m.w.clock.advance(IMPORT_SETTLED_MS + Math.max(0, mark - m.w.clock.now()));
};
const toIndex = (m: Model) => {
  const to = recordTo(m);
  return to ? m.h.days.indexOf(to) : -1;
};
const note = (tc: TestCase, m: Model, line: string) => {
  m.log.push(line);
  tc.note(line);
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

const startsRight = (m: Model, from: string) => {
  const to = recordTo(m);
  return to === null ? from === m.h.inception : startsWithoutGap(to, from);
};
const accepts = (m: Model, from: string, to: string) => (m.batch ? m.batch[0] === from && m.batch[1] === to : startsRight(m, from));

/** At a call of the write protocol drawn from its actual calls (counted on a copy of the world first). */
type Interruption =
  | { kind: "crash"; phase: "before" | "after" }
  | { kind: "timezone" }
  | { kind: "duplicate" | "invalid" | "short" | "reject" | "late" | "no-recalculation" | "edit-during-wait" };

/**
 * A submitted batch none of whose rows shows is waited for (spec §7.2): an import the client gave up
 * on lands now, or it's abandoned and the ten minutes pass.
 */
function settleLateImport(tc: TestCase, m: Model): void {
  if (m.w.host.late.length && tc.draw(gs.booleans())) {
    m.w.host.land();
    count("late import landed");
  } else {
    m.w.host.abandon();
    tenMinutesFromTheMark(m);
  }
}

/** Drop [from, to] through the host layer, interrupted as drawn; check the outcome against the model. */
async function drop(tc: TestCase, m: Model, from: string, to: string, interruption?: Interruption): Promise<ImportOutcome | undefined> {
  // After an interruption the host starts afresh, as after a restart.
  m.w = restart(m.w);
  const { w } = m;
  const st = statementOf(m, from, to);
  // An import the client gave up on may land before the user retries.
  if (w.host.late.length && tc.draw(gs.booleans())) {
    w.host.land();
    count("late import landed before the retry");
  }
  let screen = await evaluateDrop(w.deps, m.accountId, st);
  if (screen.blockers.some((b) => b.code === "import-pending")) {
    // Handed to import less than ten minutes ago and none of its rows shows: the drop waits, and
    // stores nothing meanwhile; then the late import lands, or the ten minutes pass.
    assert.ok(recordOf(m)?.batch?.submittedAt !== undefined, "only a submitted batch waits");
    const before = w.host.snapshot();
    assert.equal((await importDrop(w.deps, screen)).kind, "refused");
    assert.equal(w.host.snapshot(), before, "a waiting drop stores nothing");
    count("import pending");
    settleLateImport(tc, m);
    screen = await evaluateDrop(w.deps, m.accountId, st);
  }
  const expected = accepts(m, from, to);
  note(tc, m, `[${from},${to}] ${interruption ? JSON.stringify(interruption) : ""}: ${screen.analysis?.refusals.map((r) => r.code).join(",") || (screen.importable ? "ok" : "checks refuse")}`);
  assert.equal(screen.importable, expected, "the screen admits exactly what the model does");
  if (startsRight(m, from)) assert.ok(screen.analysis?.pairing.complete && screen.analysis.interval?.empty === undefined, "untampered drops pair and never empty");
  const before = w.host.snapshot();
  if (!expected) {
    assert.equal((await importDrop(w.deps, screen)).kind, "refused");
    assert.equal(w.host.snapshot(), before, "nothing is stored, or changed, while a check fails");
    count("refused");
    return undefined;
  }
  const recordBefore = w.host.storage.get(accountKey(m.accountId));
  const base = w.host.calls.length;
  let crashedAt: CallEvent | undefined;
  let edited: { row: { date: string }; date: string } | undefined;
  const i = interruption;
  /** The call the interruption lands on, drawn from every call this import makes; whether it did. */
  let landed = false;
  if (i?.kind === "crash" || i?.kind === "timezone") {
    const at = pick(tc, 1, await importCalls(w, screen));
    note(tc, m, `  interrupted at call ${at}`);
    w.host.hooks.push((e) => {
      if (e.index !== base + at) return;
      if (i.kind === "timezone" && e.phase === "before") {
        landed = true;
        w.host.timezoneSetting = "UTC";
      }
      if (i.kind === "crash" && e.phase === i.phase) {
        landed = true;
        crashedAt = e;
        throw new Error("crash");
      }
    });
  }
  if (i?.kind === "duplicate" || i?.kind === "invalid") {
    w.host.hooks.push(async (e) => {
      if (e.name !== "checkImport" || e.phase !== "before") return;
      const rows = e.args[0] as ImportRow[];
      const victim = rows[tc.draw(gs.integers({ minValue: 0, maxValue: rows.length - 1 }))];
      if (i.kind === "invalid") w.host.invalid.add(victim.sourceRecordId);
      else {
        w.host.hooks = [];
        await w.host.importActivities([{ ...victim }]);
      }
    });
  }
  if (i?.kind === "short" || i?.kind === "reject" || i?.kind === "late") w.host.importMode = i.kind;
  if (i?.kind === "no-recalculation") w.host.autoRecalculate = false;
  if (i?.kind === "edit-during-wait") {
    const committed = recordTo(m);
    w.host.hooks.push((e) => {
      if (e.name !== "holdings" || e.phase !== "before" || edited || committed === null) return;
      const row = w.host.addonRows(m.accountId).find((r) => r.date.slice(0, 10) <= committed);
      if (!row) return;
      edited = { row, date: row.date };
      row.date = row.date.replace("+00:00", ".5+00:00");
    });
  }
  const outcome = await importDrop(w.deps, screen);
  if (i?.kind === "crash" || i?.kind === "timezone") assert.ok(landed, "the drawn interruption happened");
  // Undo the interruption: the zone set back, the injections cleared, Wealthfolio caught up, the edit undone.
  w.host.hooks = [];
  w.host.timezoneSetting = TZ;
  w.host.invalid.clear();
  w.host.importMode = "normal";
  if (!w.host.autoRecalculate) {
    w.host.autoRecalculate = true;
    w.host.recalculate(m.accountId);
  }
  const wasEdited = edited !== undefined;
  if (edited) edited.row.date = edited.date;
  note(tc, m, `  → ${outcome.kind}${outcome.kind === "failed" ? ` ${outcome.stage} ${outcome.error.code}` : ""}`);
  count(outcome.kind === "failed" ? `failed ${outcome.stage} ${outcome.error.code}` : outcome.kind);
  if (i) count(`interrupted ${i.kind}`);
  if (screen.analysis?.batch.kind === "recovery") count(`recovery ${outcome.kind}`);

  const r = recordOf(m);
  const published = r !== undefined && r.batch === undefined && w.host.storage.get(accountKey(m.accountId)) !== recordBefore;
  if (outcome.kind === "imported") assert.ok(published || recordBefore === w.host.storage.get(accountKey(m.accountId)) || r?.batch === undefined);
  if (outcome.kind === "changed") assert.equal(w.host.snapshot(), before, "a changed screen writes nothing");
  if (outcome.kind === "failed") {
    // Nothing is published while anything fails, unless the run stopped after the write that published.
    const afterPublish = crashedAt?.name === "storageSet" && crashedAt.phase === "after" && crashedAt.args[0] === accountKey(m.accountId)
      && !parseRecord(String(crashedAt.args[1]))?.batch;
    if (published) assert.ok(afterPublish, "published only by the write that publishes");
    else assert.ok(r?.batch !== undefined || w.host.storage.get(accountKey(m.accountId)) === recordBefore, "the batch stays open, or nothing was staged");
  }
  if (wasEdited) assert.notEqual(outcome.kind, "imported", "an edit to committed history during the wait isn't published");
  if (r?.batch) {
    assert.deepEqual([r.batch.from, r.batch.to], [from, to]);
    m.batch = [from, to];
  } else if (published || outcome.kind === "imported") {
    m.batch = undefined;
    m.expectedTo = m.expectedTo !== null && m.expectedTo > to ? m.expectedTo : to;
  }
  return outcome;
}

const pick = (tc: TestCase, min: number, max: number) => tc.draw(gs.integers({ minValue: min, maxValue: max }));
const lastDay = (m: Model) => m.h.days.length - 1;
function drawStart(tc: TestCase, m: Model, maxIndex: number): string {
  const t = toIndex(m);
  const options = [m.h.inception, ...m.h.days.slice(0, maxIndex + 1)];
  if (t >= 0) options.push(addDays(m.h.days[t], 1));
  return tc.draw(gs.sampledFrom([...new Set(options)].sort()));
}
/** The next drop: the open batch's (a recovery), or the piece starting the day after the checkpoint. */
function nextDrop(tc: TestCase, m: Model): [string, string] {
  if (m.batch) return m.batch;
  const to = recordTo(m);
  const p = m.pieces.find((x) => x.from === (to === null ? m.h.inception : addDays(to, 1)));
  tc.assume(p !== undefined);
  return [p!.from, p!.to];
}
const interruption = (tc: TestCase): Interruption => {
  const kind = tc.draw(gs.sampledFrom(["crash", "crash", "crash", "timezone", "timezone", "duplicate", "invalid", "short", "reject", "late", "late", "no-recalculation", "edit-during-wait"] as const));
  if (kind === "crash") return { kind, phase: tc.draw(gs.sampledFrom(["before", "after"] as const)) };
  return { kind };
};

/**
 * The same session on a copy of the world (the host forked, its randomness and holds too, a clock at
 * the same time): what an operation run there does is what it would do here, so its calls can be
 * counted before the real run, and an interruption drawn from all of them.
 */
function forkedDeps(w: World): HostDeps {
  const host = w.host.fork();
  const clock = fakeClock(w.clock.now());
  host.now = () => clock.now();
  return { host, clock, random: (w.deps.random as FakeRandom).fork(), locks: new KeyedQueue(), holds: w.deps.holds.fork() };
}
/** How many calls an import of `screen` makes, on a copy of the world. */
async function importCalls(w: World, screen: Evaluation): Promise<number> {
  const deps = forkedDeps(w);
  await importDrop(deps, screen);
  return (deps.host as typeof w.host).calls.length;
}

const machine: hegel.stateful.StateMachine<Model> = {
  rules: {
    next: { weight: 3, apply: async (tc: TestCase, m: Model) => {
      const [from, to] = nextDrop(tc, m);
      await drop(tc, m, from, to);
    } },
    interrupted: { weight: 3, apply: async (tc: TestCase, m: Model) => {
      const t = toIndex(m);
      let from: string;
      let to: string;
      if (m.batch || tc.draw(gs.booleans())) [from, to] = nextDrop(tc, m);
      else {
        tc.assume(t + 1 <= lastDay(m));
        from = t < 0 ? m.h.inception : drawStart(tc, m, t);
        to = m.h.days[pick(tc, t + 1, lastDay(m))];
      }
      await drop(tc, m, from, to, interruption(tc));
    } },
    overlap: async (tc: TestCase, m: Model) => {
      const t = toIndex(m);
      tc.assume(t >= 0 && t + 1 <= lastDay(m));
      await drop(tc, m, drawStart(tc, m, t), m.h.days[pick(tc, t + 1, lastDay(m))]);
    },
    redrop: async (tc: TestCase, m: Model) => {
      const t = toIndex(m);
      tc.assume(t >= 0);
      const from = drawStart(tc, m, t);
      const first = m.h.days.findIndex((d) => d >= from);
      tc.assume(first >= 0 && first <= t);
      await drop(tc, m, from, m.h.days[pick(tc, first, t)]);
    },
    gap: async (tc: TestCase, m: Model) => {
      const to = recordTo(m);
      const later = m.h.days.filter((d) => (to === null ? d > m.h.inception : d > addDays(to, 1)));
      tc.assume(later.length > 0);
      const from = tc.draw(gs.sampledFrom(later));
      await drop(tc, m, from, m.h.days[pick(tc, m.h.days.indexOf(from), lastDay(m))]);
    },
    // The user deletes the account's activities and presses Forget, which may be interrupted; while
    // its record remains, drops are refused, and pressing Forget again finishes. Then the history is
    // imported afresh from inception.
    forget: async (tc: TestCase, m: Model) => {
      tc.assume(recordOf(m) !== undefined);
      m.w = restart(m.w);
      const { w } = m;
      // The user deletes the account's activities once any late import has landed (or won't).
      if (w.host.late.length) settleLateImport(tc, m);
      w.host.rows = w.host.rows.filter((r) => r.accountId !== m.accountId);
      // A submitted batch whose rows are gone may still be landing them: each session (a reload
      // starts a new one) waits ten minutes from when it first sees it, writing nothing.
      const waitOut = async (deps: typeof w.deps) => {
        const b = recordOf(m)?.batch;
        if (b?.submittedAt === undefined || b.settled === true) return;
        const before = w.host.snapshot();
        assert.equal((await forgetAccount(deps, m.accountId)).kind, "import-pending");
        assert.equal(w.host.snapshot(), before, "a waiting Forget changes nothing");
        count("forget import-pending");
        tenMinutesFromTheMark(m);
      };
      await waitOut(w.deps);
      // A crash at any of the calls Forget makes (counted on a copy of the world), or none.
      const counted = forkedDeps(w);
      await forgetAccount(counted, m.accountId);
      const call = pick(tc, 0, (counted.host as typeof w.host).calls.length);
      const base = w.host.calls.length;
      let crashed = false;
      if (call > 0) {
        const phase = tc.draw(gs.sampledFrom(["before", "after"] as const));
        w.host.hooks.push((e) => {
          if (e.index === base + call && e.phase === phase) {
            crashed = true;
            throw new Error("crash");
          }
        });
      }
      const first = await forgetAccount(w.deps, m.accountId);
      w.host.hooks = [];
      assert.equal(crashed, call > 0, "the drawn crash happened");
      note(tc, m, `forget (crash at ${call}): ${first.kind}`);
      count(`forget ${first.kind}`);
      const left = recordOf(m);
      if (left?.forgetting) {
        const refused = await evaluateDrop(w.deps, m.accountId, statementOf(m, m.h.inception, m.h.days[0]));
        assert.deepEqual(refused.analysis?.refusals.map((r) => r.code), ["forgetting"], "drops are refused while the forgotten record remains");
      }
      // Stopped before it wrote anything, or part-way: pressing Forget again (after a reload) finishes.
      if (left) {
        const again = restart(w).deps;
        await waitOut(again);
        assert.deepEqual(await forgetAccount(again, m.accountId), { kind: "forgotten" });
      }
      assert.equal(recordOf(m), undefined);
      m.batch = undefined;
      m.expectedTo = null;
      m.lastTo = null;
    },
  },
  invariants: {
    noRecordIdTwice: { alwaysCheck: true, check: (_tc, m) => {
      const ids = m.w.host.addonRows(m.accountId).map((r) => r.sourceRecordId);
      assert.equal(new Set(ids).size, ids.length, "no record ID is stored twice");
    } },
    checkpointAndBatchAsModelled: { alwaysCheck: true, check: (_tc, m) => {
      assert.equal(recordTo(m), m.expectedTo, "the checkpoint moves only when a drop publishes");
      const b = recordOf(m)?.batch;
      assert.deepEqual(b ? [b.from, b.to] : undefined, m.batch, "the open batch is the interrupted drop's");
    } },
    checkpointNeverMovesBack: { alwaysCheck: true, check: (_tc, m) => {
      const to = recordTo(m);
      if (m.lastTo !== null) assert.ok(to !== null && to >= m.lastTo, "the checkpoint never moves back");
      m.lastTo = to;
    } },
    settledCashAndLots: { alwaysCheck: true, check: (_tc, m) => {
      const r = recordOf(m);
      const to = r?.to ?? null;
      if (!r || !to) return;
      const raw = m.w.host.rows.filter((x) => x.accountId === m.accountId).map(({ seq: _, ...x }) => ({ ...x, assetId: x.assetId ?? "" }));
      const stored = normaliseActivities(raw, m.accountId, TZ).activities;
      const posted = stored.filter(isPosted);
      let ledgerDates = 0;
      for (const [d, { balance, exact }] of m.ledger) {
        if (d > to) continue;
        ledgerDates++;
        let settled = Decimal.ZERO;
        for (const x of posted) {
          if (x.localDate > d) continue;
          const meta = tradeMetadata(x);
          settled = meta && d < meta.settlementDate ? settled.add(D(meta.stt)) : settled.add(storedCash(x));
        }
        assert.equal(settled.toString(), balance.toString(), `settled cash on ${d} = the printed Balance`);
        const text = m.w.host.storage.get(intervalKey(m.accountId, r.generation, d));
        const iv = text === undefined ? undefined : parseInterval(text);
        assert.ok(iv && iv.lo.lte(exact) && exact.lte(iv.hi), `the exact balance on ${d} is in its stored interval`);
      }
      assert.equal(r.intervalDates.filter((d) => d <= to).length, ledgerDates, "the committed keys are the committed ledger dates");
      // Lots: the committed rows replayed FIFO, by the ISINs the stored mappings give their assets.
      const listings: Listings = Object.fromEntries(SECURITIES.flatMap((s) => {
        const t = m.w.host.storage.get(listingKey(s.isin));
        const l = t === undefined ? undefined : parseListing(t);
        return l ? [[s.isin, coreListing(l)]] : [];
      }));
      const none: BuildResult = { activities: [], trades: [], dayCounts: {}, timezone: TZ, problems: [] };
      const replay = replaySet([], none, stored, addDays(to, 1), addDays(to, 1), listings);
      const day = [...m.h.days].reverse().find((d) => d <= to)!;
      const want = slice(m.h, m.h.inception, day).openLots.lots
        .map((l) => `${l.security.isin} ${l.buyDate} ${D(plain(l.quantity)).toString()} ${Fraction.from(D(plain(l.quantity)).mul(D(plain(l.unitCost)))).toString()}`).sort();
      const got = fifoReplay(replay).lots.map((l) => `${l.holding} ${l.buyDate} ${l.quantity.toString()} ${l.cost.toString()}`).sort();
      assert.deepEqual(got, want, `open lots at ${to}`);
    } },
  },
};

async function newModel(h: History, starts: number[]): Promise<Model> {
  const full = slice(h, h.inception, h.days[h.days.length - 1]);
  const ledger = new Map<string, { balance: Decimal; exact: Decimal }>();
  for (const r of full.bank.rows) ledger.set(r.setDate, { balance: D(plain(r.balance)), exact: D(plain(r.balanceExact)) });
  const pieces = consecutive(h, starts);
  const m: Model = { h, pieces, w: world(), accountId: "", lastTo: null, expectedTo: null, ledger, statements: new Map(), log: [] };
  // The first run: the account, and every security the history trades (later drops may trade more).
  m.accountId = await answerFirstRun(m.w, statementOf(m, pieces[0].from, pieces[0].to));
  for (const s of SECURITIES) {
    if (m.w.host.storage.has(listingKey(s.isin))) continue;
    const sug = await suggestListings(m.w.host, s.isin);
    assert.equal((await confirmListing(m.w.host, m.w.deps.locks, s.isin, sug.options[sug.preselected!])).ok, true);
  }
  return m;
}

/** One run of the machine on a drawn history and drop starts. */
async function property(tc: TestCase): Promise<void> {
  const h = tc.draw(histories({ maxDays: 6 }));
  const starts = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: Math.max(1, h.days.length - 1) }), { maxSize: 3 })).sort((x: number, y: number) => x - y);
  await hegel.stateful.runAsync(tc, machine, await newModel(h, starts), { stepCount: 8 });
}

/**
 * A fixed seed whose 150 cases hit every path the test asserts happened below. Random cases find
 * what they find, and only this batch's paths are counted: a rare path (`forget forgotten`) that a
 * random batch happens to miss can't fail the check, and one this batch stops reaching can't be
 * masked by a random batch that happens to hit it. A change that stops these cases reaching a path
 * fails every run, never now and then.
 */
const COVERAGE_SEED = 1n;

test("host stateful: drops, overlaps, gaps and Forget, interrupted at any call, keep cash, lots, record IDs and the checkpoint right", () =>
  hegel.testAsync(property, { testCases: 150 }).then(() => {
    stats.clear();
    return hegel.testAsync(property, { testCases: 150, seed: COVERAGE_SEED });
  }).then(() => {
    // The seeded batch's paths alone.
    const seen = Object.fromEntries([...stats].sort());
    if (process.env.PMS_STATS) console.log(JSON.stringify(seen, null, 1));
    // The broad paths happened (every stage's failures are swept call by call in host-protocol.test.ts).
    for (const k of ["imported", "refused", "recovery imported", "forget forgotten", "interrupted late", "import pending"]) assert.ok(seen[k] > 0, k);
    assert.ok(seen["late import landed"] > 0 || seen["late import landed before the retry"] > 0, "a late import landed");
    assert.ok(Object.keys(seen).some((k) => k.startsWith("failed ")), "some run failed");
  }));
