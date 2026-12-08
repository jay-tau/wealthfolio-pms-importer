// Every fixture scenario (spec §11) end to end through the host layer against the in-memory fake of
// Wealthfolio (src/host/fake.ts): the first-run questions, the screen's evaluation, the write
// protocol and recovery, and Forget. Each step's check statuses and checkpoint come from the
// scenario's hand-calculated expected.json; the host must import exactly what's admitted, write
// nothing for what's refused, and call `import` only when something is new.

import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey, intervalKey, parseRecord, recordId } from "../src/core/index.ts";
import { readDrop } from "../src/wealthspectrum/index.ts";
import { type Evaluation, IMPORT_SETTLED_MS, RECORD_PREFIX, accountChoices, evaluateDrop, firstRunState, forgetAccount, importDrop, parseInterval } from "../src/host/index.ts";
import { TZ, type World, answerFirstRun, drop, read, statementOf, world } from "./support/host-world.ts";
import { type Act, type Securities, type TradeRow, expectedId, kolkataInstant, tupleTable } from "./support/stored-fake.ts";

const json = (p: string) => JSON.parse(read(p));
interface Step { drop: string; files?: Record<string, string>; checks?: Record<string, string | { result: string }> | string; checkpoint?: { to: string; intervals: Record<string, [string, string]> } }
const steps = (dir: string) => (json(`${dir}/expected.json`) as { steps: Step[] }).steps;
const step = (dir: string, name: string) => {
  const s = steps(dir).find((x) => x.drop === name || x.drop.startsWith(name + ":") || x.drop.startsWith(name + " "));
  assert.ok(s, `${dir}: ${name}`);
  return s;
};
const filesOf = (dir: string, name: string) => step(dir, name).files!;
const S01 = () => filesOf("s01-inception", "s01");
const S02 = () => filesOf("s02-overlap", "s02");
const S03 = () => filesOf("s03-next-day", "s03");
/** s10 a and b: "as scenario 1, all pass", with C11 comparing the rows already stored. */
const RECOVERED = () => ({ ...(step("s01-inception", "s01").checks as Record<string, string>), C11: "pass" });

/** The statuses expected.json lists for a step, against the screen's report. */
function expectChecks(name: string, want: Step["checks"] | string, e: Evaluation) {
  // A step that words its checks ("as scenario 1, all pass") is given them explicitly by its test.
  if (!want || typeof want === "string") return;
  const got = Object.fromEntries(e.report.checks.map((c) => [c.check, c.status]));
  const expected = Object.fromEntries(Object.entries(want).map(([k, v]) => [k, typeof v === "string" ? v : v.result]));
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((k) => [k, got[k]])), expected, `${name}: checks`);
}

/** The stored record and the interval keys under its generation, read straight from the fake. */
function storedRecord(w: World, accountId: string) {
  const text = w.host.storage.get(accountKey(accountId));
  return text === undefined ? undefined : parseRecord(text);
}
function storedKeys(w: World, accountId: string): Record<string, [string, string]> {
  const r = storedRecord(w, accountId)!;
  const out: Record<string, [string, string]> = {};
  for (const d of r.intervalDates) {
    const t = w.host.storage.get(intervalKey(accountId, r.generation, d));
    if (t !== undefined) {
      const i = parseInterval(t)!;
      out[d] = [i.lo.toString(), i.hi.toString()];
    }
  }
  return out;
}
const callsSince = (w: World, from: number) => w.host.calls.slice(from);

/** An admitted drop: imported, its checkpoint as expected, `import` called only when rows are new. */
async function imports(
  w: World, accountId: string, dir: string, name: string, opts: { files?: Record<string, string>; nothingNew?: boolean; checks?: Step["checks"] } = {},
) {
  const s = step(dir, name);
  const mark = w.host.calls.length;
  const { screen, outcome } = await drop(w, accountId, statementOf(opts.files ?? s.files!));
  expectChecks(`${dir} ${name}`, opts.checks ?? s.checks, screen);
  assert.equal(screen.importable, true, `${dir} ${name}: importable`);
  assert.equal(outcome.kind, "imported", `${dir} ${name}: ${JSON.stringify(outcome.kind === "failed" ? outcome.error : outcome.kind)}`);
  const called = callsSince(w, mark);
  assert.equal(called.includes("importActivities"), !opts.nothingNew, `${dir} ${name}: import called only when something is new`);
  assert.equal(called.includes("checkImport"), !opts.nothingNew);
  if (s.checkpoint) {
    const r = storedRecord(w, accountId)!;
    assert.equal(r.to, s.checkpoint.to, `${dir} ${name}: checkpoint`);
    assert.equal(r.batch, undefined, "no batch left open");
    const keys = storedKeys(w, accountId);
    for (const [d, iv] of Object.entries(s.checkpoint.intervals)) assert.deepEqual(keys[d], iv, `${dir} ${name}: key ${d}`);
  }
  return { screen, outcome };
}

/** A refused drop: not importable, and pressing Import anyway writes nothing. */
async function refused(w: World, accountId: string, files: Record<string, string>, name: string, want?: Step["checks"]) {
  const before = w.host.snapshot();
  const screen = await evaluateDrop(w.deps, accountId, statementOf(files));
  expectChecks(name, want, screen);
  assert.equal(screen.importable, false, `${name}: refused`);
  const outcome = await importDrop(w.deps, screen);
  assert.equal(outcome.kind, "refused", `${name}: import refused`);
  assert.equal(w.host.snapshot(), before, `${name}: nothing written`);
  return screen;
}

async function inception(files = S01()) {
  const w = world();
  const st = statementOf(files);
  const accountId = await answerFirstRun(w, st);
  return { w, accountId };
}

test("host fixtures s01, s09, s11c–d, s13: inception imports; the holdings check runs; nothing is asked twice", async () => {
  {
    const { w, accountId } = await inception();
    const { outcome } = await imports(w, accountId, "s01-inception", "s01");
    assert.ok(outcome.kind === "imported" && outcome.holdingsChecked && outcome.sent === 20);
    // What Wealthfolio stored is the hand-calculated list: record IDs (from the expected tuples, hashed
    // with node:crypto), instants (09:00 + order in Kolkata) and exact amounts.
    const acts = (step("s01-inception", "s01") as unknown as { activities: Act[] }).activities;
    const base = json("base-trades.json") as { securities: Securities; trades: Record<string, TradeRow> };
    const tuples = tupleTable(acts, base.trades, base.securities);
    const want = acts.map((a) => {
      const amount = a.rounding !== undefined ? a.rounding.replace(/^-/, "") : a.sttOf ? base.trades[a.sttOf].stt : a.trade ? base.trades[a.trade].amount : a.amount!;
      return `${RECORD_PREFIX}${expectedId(a, tuples)} ${kolkataInstant(a.date, a.order)} ${a.type} ${amount}`;
    }).sort();
    const got = w.host.addonRows(accountId).map((r) => `${r.sourceRecordId} ${r.date} ${r.activityType} ${r.amount}`).sort();
    assert.deepEqual(got, want);
    const again = await firstRunState(w.deps, statementOf(S01()));
    assert.ok(again.done && again.account?.id === accountId && again.listingQuestions.length === 0 && !again.accountQuestion, "nothing asked again");
  }
  {
    const files = filesOf("s09-same-day-lots", "s09");
    const { w, accountId } = await inception(files);
    await imports(w, accountId, "s09-same-day-lots", "s09", { files });
  }
  {
    const c = filesOf("s11-ledger-precision", "c");
    const { w, accountId } = await inception(c);
    await imports(w, accountId, "s11-ledger-precision", "c");
    await imports(w, accountId, "s11-ledger-precision", "d");
  }
  {
    const a = filesOf("s13-start-before-ledger", "a");
    const { w, accountId } = await inception(a);
    await imports(w, accountId, "s13-start-before-ledger", "a");
    await imports(w, accountId, "s13-start-before-ledger", "b", { nothingNew: true });
    await imports(w, accountId, "s13-start-before-ledger", "c", { nothingNew: true });
  }
});

test("host fixtures s02, s03, s04, s12: overlaps and carry-ins import only what's new; re-drops call nothing", async () => {
  {
    const { w, accountId } = await inception();
    await imports(w, accountId, "s01-inception", "s01");
    const { outcome } = await imports(w, accountId, "s02-overlap", "s02");
    assert.ok(outcome.kind === "imported" && outcome.sent === 6);
  }
  const { w, accountId } = await inception();
  await imports(w, accountId, "s01-inception", "s01");
  await imports(w, accountId, "s03-next-day", "s03");
  // s04: re-dropping s01 and s02 after s03: nothing new; keys rewritten equal; the checkpoint stays.
  const before = storedKeys(w, accountId);
  await imports(w, accountId, "s04-redrop", "s01 again", { files: S01(), nothingNew: true });
  await imports(w, accountId, "s04-redrop", "s02 again", { files: S02(), nothingNew: true });
  assert.deepEqual(storedKeys(w, accountId), before);
  assert.equal(storedRecord(w, accountId)!.to, "2026-11-25");
  for (const name of ["a", "b", "c"]) await imports(w, accountId, "s12-pending-across", name);
});

test("host fixtures s05: a gap, another client's files and a changed timezone are refused, writing nothing", async () => {
  const { w, accountId } = await inception();
  await imports(w, accountId, "s01-inception", "s01");
  await refused(w, accountId, filesOf("s05-refusals", "gap"), "gap", step("s05-refusals", "gap").checks);
  const other = filesOf("s05-refusals", "different client code");
  await refused(w, accountId, other, "client code", step("s05-refusals", "different client code").checks);
  // The other client's first run doesn't offer this account: its record is another client's.
  const choices = await firstRunState(w.deps, statementOf(other));
  assert.ok(choices.accountQuestion && !choices.accountQuestion.offered.some((o) => o.account.id === accountId));
  assert.deepEqual(choices.accountQuestion.notOffered.map((n) => [n.account.id, n.reason]), [[accountId, "other-client"]]);
  w.host.timezoneSetting = "UTC";
  await refused(w, accountId, S03(), "timezone", step("s05-refusals", "changed timezone").checks);
  // Unset ("" or absent) means UTC, which isn't the pinned Asia/Kolkata either.
  w.host.timezoneSetting = "";
  await refused(w, accountId, S03(), "timezone unset");
  w.host.timezoneSetting = TZ;
  await imports(w, accountId, "s03-next-day", "s03");
});

test("host fixtures s06, s07: tamperings refuse; a manual activity fails C3; the parser's refusals never reach the host", async () => {
  for (const s of steps("s06-each-check")) {
    if (!s.checks || !s.files) continue;
    const files = { ...S01(), ...s.files };
    const parsed = readDrop(Object.values(files).map(read));
    if (!parsed.statement || parsed.problems.length) {
      // C1 and C2's tamperings: the parser refuses, so the screen has no statement to evaluate.
      assert.ok(s.drop.startsWith("C1") || s.drop.startsWith("C2"), s.drop);
      continue;
    }
    const w = world();
    const accountId = await answerFirstRun(w, parsed.statement);
    if (s.drop === "C3 tampered") w.host.addForeignRow(accountId);
    const screen = await refused(w, accountId, files, s.drop, s.checks);
    if (s.drop === "C3 tampered") assert.equal(screen.facts!.foreignActivities, 1);
  }
  for (const s of steps("s07-unknown-rows")) {
    const parsed = readDrop(Object.values(s.files!).map(read));
    assert.equal(parsed.statement, undefined, s.drop);
  }
});

test("host fixtures s08: a restated overlap fails C11; a deleted earlier activity fails C3; both write nothing", async () => {
  const { w, accountId } = await inception();
  await imports(w, accountId, "s01-inception", "s01");
  await refused(w, accountId, filesOf("s08-restated", "restated overlap"), "restated", step("s08-restated", "restated overlap").checks);
  // The user deletes T1's STT FEE in Wealthfolio.
  const t1 = ["trade", "INE000X01014", "2026-11-16", "2026-11-16", "BUY", "NSE", "7", "100.125", "0.0633", 0] as const;
  const fee = w.host.addonRows(accountId).find((r) => r.sourceRecordId === RECORD_PREFIX + recordId(["stt", ...t1]));
  assert.ok(fee);
  w.host.rows = w.host.rows.filter((r) => r !== fee);
  await refused(w, accountId, filesOf("s08-restated", "deleted earlier activity"), "deleted", step("s08-restated", "deleted earlier activity").checks);
});

test("host fixtures s10 a–c: a crash mid-import recovers with the same drop, sending only what's missing; another drop is refused", async () => {
  const { w, accountId } = await inception();
  // The import stores the rows of 16/11 and 17/11 (the first 10) and the add-on stops there.
  let crashed = false;
  w.host.hooks.push((e) => {
    if (e.name !== "importActivities" || crashed) return;
    const rows = e.args[0] as { date: string }[];
    if (e.phase === "before") rows.splice(0, rows.length, ...rows.filter((r) => r.date < "2026-11-18"));
    else {
      crashed = true;
      throw new Error("crash");
    }
  });
  const first = await drop(w, accountId, statementOf(S01()));
  assert.ok(first.outcome.kind === "failed" && first.outcome.batchOpen && first.outcome.stage === "import");
  assert.equal(w.host.addonRows(accountId).length, 10);
  const staged = storedRecord(w, accountId)!;
  assert.ok(staged.batch && staged.to === null);
  // c: another drop while the batch is open.
  await refused(w, accountId, S03(), "s10 c", step("s10-interrupted", "c").checks);
  // a: the same drop again sends the 10 missing rows, once the crashed submission can't land (it
  // never answered, so it's uncertain for ten minutes).
  w.clock.advance(IMPORT_SETTLED_MS);
  const mark = w.host.calls.length;
  const { outcome } = await imports(w, accountId, "s10-interrupted", "a", { files: S01(), checks: RECOVERED() });
  assert.ok(outcome.kind === "imported" && outcome.sent === 10 && outcome.holdingsChecked);
  assert.ok(callsSince(w, mark).includes("holdings"));
  assert.equal(w.host.addonRows(accountId).length, 20);
});

test("host fixtures s10 b: every row stored, a crash in step 4: nothing is sent, the holdings are checked again, keys overwritten", async () => {
  const { w, accountId } = await inception();
  // Crash after the second interval key is written.
  let keys = 0;
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("interval:") && ++keys === 2) throw new Error("crash");
  });
  const first = await drop(w, accountId, statementOf(S01()));
  assert.ok(first.outcome.kind === "failed" && first.outcome.stage === "publish" && first.outcome.batchOpen);
  w.host.hooks = [];
  const r = storedRecord(w, accountId)!;
  // The fixture's wrong uncommitted 17/11 key.
  w.host.storage.set(intervalKey(accountId, r.generation, "2026-11-17"), JSON.stringify(["0", "0"]));
  const mark = w.host.calls.length;
  const { outcome } = await imports(w, accountId, "s10-interrupted", "b", { files: S01(), nothingNew: true, checks: RECOVERED() });
  assert.ok(outcome.kind === "imported" && outcome.sent === 0 && outcome.holdingsChecked, "a recovery that sends nothing still checks the holdings");
  assert.ok(callsSince(w, mark).includes("holdings"));
});

test("host fixtures s10 d–h: Forget, an interrupted Forget, and a fresh generation that never reads the old keys", async () => {
  const { w, accountId } = await inception();
  await imports(w, accountId, "s01-inception", "s01");
  const old = storedRecord(w, accountId)!;
  // Forget refuses while add-on activities remain.
  assert.deepEqual(await forgetAccount(w.deps, accountId), { kind: "activities-remain", count: 20 });
  // g: the user deletes the activities; Forget is interrupted after deleting two keys.
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  let deletes = 0;
  w.host.hooks.push((e) => {
    if (e.name === "storageDelete" && e.phase === "before" && ++deletes === 3) throw new Error("crash");
  });
  const interrupted = await forgetAccount(w.deps, accountId);
  assert.equal(interrupted.kind, "failed");
  w.host.hooks = [];
  assert.equal(storedRecord(w, accountId)!.forgetting, true);
  const g = await refused(w, accountId, S01(), "s10 g", step("s10-interrupted", "g").checks);
  assert.deepEqual(g.analysis!.refusals.map((x) => x.code), ["forgetting"]);
  // Pressing Forget again finishes.
  assert.deepEqual(await forgetAccount(w.deps, accountId), { kind: "forgotten" });
  assert.equal(w.host.storage.has(accountKey(accountId)), false);
  for (const d of old.intervalDates) assert.equal(w.host.storage.has(intervalKey(accountId, old.generation, d)), false);
  // d: keys left under the old generation (the fixture's three, one on a date no new drop writes).
  for (const [d, v] of Object.entries({ "2026-11-16": ["1367.6645", "1367.665"], "2026-11-18": ["9999.995", "10000.005"], "2026-11-28": ["5000", "5000.005"] })) {
    w.host.storage.set(intervalKey(accountId, old.generation, d), JSON.stringify(v));
  }
  const readsOld: string[] = [];
  w.host.hooks.push((e) => {
    if (e.name === "storageGet" && String(e.args[0]).startsWith(`interval:${accountId}:${old.generation}:`)) readsOld.push(String(e.args[0]));
  });
  // The account is offered again: it's empty, its record gone.
  const st = statementOf(S01());
  assert.ok((await accountChoices(w.host, (await firstRunState(w.deps, st)).fingerprint)).offered.some((o) => o.account.id === accountId));
  await imports(w, accountId, "s10-interrupted", "d", { files: S01() });
  const fresh = storedRecord(w, accountId)!;
  assert.notEqual(fresh.generation, old.generation, "a new generation");
  // h (an alternative to e): s02 after the reset.
  const h = { ...w, host: w.host };
  await imports(h, accountId, "s10-interrupted", "h", { files: S02() });
  assert.deepEqual(readsOld, [], "the old generation's keys are never read");
});

test("host fixtures s10 e–f: after the reset, s03 and s12 import, and 30/11 again is nothing new", async () => {
  const { w, accountId } = await inception();
  await imports(w, accountId, "s01-inception", "s01");
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  assert.deepEqual(await forgetAccount(w.deps, accountId), { kind: "forgotten" });
  await imports(w, accountId, "s10-interrupted", "d", { files: S01() });
  await imports(w, accountId, "s03-next-day", "s03");
  for (const name of ["a", "b", "c"]) await imports(w, accountId, "s12-pending-across", name);
  assert.equal(storedRecord(w, accountId)!.to, "2026-11-30");
  await imports(w, accountId, "s10-interrupted", "f", { nothingNew: true });
});

test("host fixtures s11 a, b: prices that don't reproduce the ledger and a fabricated balance are refused", async () => {
  for (const name of ["a", "b"]) {
    const files = filesOf("s11-ledger-precision", name);
    const { w, accountId } = await inception(files);
    await refused(w, accountId, files, `s11 ${name}`, step("s11-ledger-precision", name).checks);
  }
});
