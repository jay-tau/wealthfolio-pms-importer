// Step 7, round 13 review (Codex 1–11, agy 1): a test for each fix, each failing before it. Made-up
// accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, parseRecord, serializeRecord } from "../src/core/index.ts";
import { FakeHost } from "../src/host/fake.ts";
import {
  BLOCKER_TEXTS, type HostDeps, IMPORT_SETTLED_MS, KeyedQueue, PendingHolds, evaluateDrop, forgetAccount, importDrop, listingKey, readListing, serializeListing,
} from "../src/host/index.ts";
import type { ImportRow } from "../src/host/port.ts";
import { probe } from "../src/host/probe.ts";
import { IND, type World, answerFirstRun, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];
const DAY = 86_400_000;

const recordOf = (w: World, accountId: string): AccountRecord | undefined => {
  const t = w.host.storage.get(accountKey(accountId));
  return t === undefined ? undefined : parseRecord(t);
};
const pending = async (deps: HostDeps, accountId: string) =>
  (await evaluateDrop(deps, accountId, statementOf(S01))).blockers.some((b) => b.code === "import-pending");

/** A wall clock the test sets (ahead, back, corrected) beside a monotonic one that only runs forward. */
function clocks(start: number) {
  let wall = start;
  let mono = 0;
  return {
    now: () => wall,
    monotonic: () => mono,
    sleep: async (ms: number, signal?: AbortSignal) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (signal?.aborted) return;
      wall += ms;
      mono += ms;
    },
    advance(ms: number) {
      wall += ms;
      mono += ms;
    },
    setWall(t: number) {
      wall = t;
    },
  };
}

/** S01's first run, then two sessions (tabs) on its host and on one pair of clocks from `start`. */
async function twoTabs(start?: number) {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const clock = clocks(start ?? w.clock.now());
  w.host.now = () => clock.now();
  const a: HostDeps = { ...w.deps, clock };
  const b: HostDeps = { ...w.deps, clock, locks: new KeyedQueue(), holds: new PendingHolds() };
  return { w, accountId, clock, a, b, t: w.clock.now() };
}

// ---------------------------------------------------------------------------------------------------
// Codex 1, 2: a mark's time is the wall clock's; its hold is its own submission ID's

test("Codex 1: a settled attempt made with the clock a day ahead, then a retry after the clock is corrected: the retry's hold ends ten minutes on", async () => {
  const { w, accountId, clock, a, t } = await twoTabs();
  clock.setWall(t + DAY);
  w.host.importMode = "short";
  assert.equal((await importDrop(a, await evaluateDrop(a, accountId, statementOf(S01)))).kind, "failed");
  const settled = recordOf(w, accountId)!.batch!;
  assert.ok(settled.settled === true && settled.submittedAt === t + DAY);
  // The clock is corrected; the retry's reply is lost.
  clock.setWall(t);
  w.host.importMode = "late";
  assert.equal((await importDrop(a, await evaluateDrop(a, accountId, statementOf(S01)))).kind, "failed");
  const retry = recordOf(w, accountId)!.batch!;
  assert.equal(retry.submittedAt, t, "the corrected wall clock's time");
  assert.ok(retry.settled === undefined && retry.submissionId !== undefined && retry.submissionId !== settled.submissionId);
  // Ten minutes on, the retry may no longer land: recovery and Forget go ahead.
  clock.advance(IMPORT_SETTLED_MS);
  w.host.abandon();
  w.host.importMode = "normal";
  assert.equal(await pending(a, accountId), false);
  assert.notEqual((await forgetAccount(a, accountId)).kind, "import-pending");
  assert.equal((await importDrop(a, await evaluateDrop(a, accountId, statementOf(S01)))).kind, "imported");
});

test("Codex 1: two submissions in the same millisecond keep holds of their own: another tab that saw the first waits ten minutes for the second", async () => {
  const { w, accountId, clock, a, b, t } = await twoTabs();
  // The first submission: the other tab sees its mark while `import` runs; then it answers, short.
  w.host.importMode = "short";
  let seen = false;
  w.host.hooks.push(async (e) => {
    if (seen || e.name !== "importActivities" || e.phase !== "before") return;
    seen = true;
    assert.equal(await pending(b, accountId), true, "the other tab holds for the first submission");
  });
  assert.equal((await importDrop(a, await evaluateDrop(a, accountId, statementOf(S01)))).kind, "failed");
  w.host.hooks = [];
  const first = recordOf(w, accountId)!.batch!;
  assert.ok(seen && first.settled === true);
  // Ten minutes pass on the monotonic clock while the wall clock stands (set back): the retry, its
  // reply lost, is marked in the first mark's millisecond.
  clock.advance(IMPORT_SETTLED_MS);
  clock.setWall(t);
  w.host.importMode = "late";
  assert.equal((await importDrop(a, await evaluateDrop(a, accountId, statementOf(S01)))).kind, "failed");
  const second = recordOf(w, accountId)!.batch!;
  assert.equal(second.submittedAt, first.submittedAt);
  assert.notEqual(second.submissionId, first.submissionId);
  // The clock corrected: the other tab first sees this submission now, and waits ten minutes for it.
  clock.setWall(t + IMPORT_SETTLED_MS);
  assert.equal(await pending(b, accountId), true);
  assert.equal((await forgetAccount(b, accountId)).kind, "import-pending");
  clock.advance(IMPORT_SETTLED_MS);
  w.host.abandon();
  assert.equal(await pending(b, accountId), false);
});

test("Codex 2: after Forget, the same drop marked in the same millisecond in a new generation keeps a hold of its own: the other tab doesn't forget it", async () => {
  const { w, accountId, clock, a, b, t } = await twoTabs();
  w.host.importMode = "late";
  assert.equal((await importDrop(a, await evaluateDrop(a, accountId, statementOf(S01)))).kind, "failed");
  const first = recordOf(w, accountId)!;
  assert.equal(await pending(b, accountId), true);
  // Ten minutes on, nothing landed: the other tab forgets the account.
  clock.advance(IMPORT_SETTLED_MS);
  w.host.abandon();
  assert.equal((await forgetAccount(b, accountId)).kind, "forgotten");
  // The clock set back: the same drop, a new generation, marked in the first mark's millisecond.
  clock.setWall(t);
  assert.equal((await importDrop(a, await evaluateDrop(a, accountId, statementOf(S01)))).kind, "failed");
  const second = recordOf(w, accountId)!;
  assert.notEqual(second.generation, first.generation);
  assert.equal(second.batch!.planHash, first.batch!.planHash);
  assert.equal(second.batch!.submittedAt, first.batch!.submittedAt);
  // The clock corrected: the other tab waits for this submission, and its record stays.
  clock.setWall(t + IMPORT_SETTLED_MS);
  assert.equal((await forgetAccount(b, accountId)).kind, "import-pending");
  assert.equal(recordOf(w, accountId)?.generation, second.generation);
});

test("Codex 1: a mark's submission ID is read back exactly with the mark, and only as a generation's characters", () => {
  const base: AccountRecord = {
    fingerprint: "a".repeat(64), timezone: "Asia/Kolkata", generation: "g", to: null, digest: "b".repeat(64), intervalDates: [],
    batch: { from: "2026-11-16", to: "2026-11-19", planHash: "c".repeat(64), submittedAt: 5, submissionId: "sub-1" },
  };
  assert.deepEqual(parseRecord(serializeRecord(base)), base);
  const { submissionId: _i, ...noId } = base.batch!;
  assert.equal(parseRecord(serializeRecord({ ...base, batch: noId })), undefined, "a mark without its ID");
  const { submittedAt: _t, ...noMark } = base.batch!;
  assert.equal(parseRecord(serializeRecord({ ...base, batch: noMark })), undefined, "an ID without a mark");
  for (const bad of ["", "a:b", "s".repeat(65), " sub-1"]) {
    assert.equal(parseRecord(serializeRecord({ ...base, batch: { ...base.batch!, submissionId: bad } })), undefined, JSON.stringify(bad));
  }
  assert.equal(parseRecord(serializeRecord(base).replace('"submissionId":"sub-1"', '"submissionId":7')), undefined, "not text");
  assert.ok(parseRecord(serializeRecord({ ...base, batch: { ...base.batch!, submissionId: "s".repeat(64) } })), "64 characters");
});

// ---------------------------------------------------------------------------------------------------
// Codex 3: asset-bound-deleted only for an asset the mark binds

test("Codex 3: an asset only a stored trade named, deleted with that trade after the activities were read, asks for a new drop, not Forget", async () => {
  const w = world();
  w.host.build = "web";
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  // IND's asset not recorded on its listing (an interrupted recording): its stored trades name it.
  const { assetId, ...unrecorded } = (await readListing(w.host, IND))!;
  w.host.storage.set(listingKey(IND), serializeListing(unrecorded));
  // Once the evaluation has read the activities, the user deletes IND's trades, then the asset.
  let done = false;
  w.host.hooks.push((e) => {
    if (done || e.name !== "listActivities" || e.phase !== "after") return;
    done = true;
    w.host.rows = w.host.rows.filter((r) => r.assetId !== assetId);
    w.host.deleteAsset(assetId!);
  });
  const e = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(done);
  assert.equal(recordOf(w, accountId)!.batch, undefined, "no batch: nothing bound");
  assert.deepEqual(e.blockers.filter((b) => b.code.startsWith("asset-")), [{ code: "asset-deleted-meanwhile", security: e.isins.indexOf(IND) }]);
  assert.doesNotMatch(BLOCKER_TEXTS["asset-deleted-meanwhile"], /forget/i);
  // Read again, the trades and the asset are gone: nothing about them stands.
  const again = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(!again.blockers.some((b) => b.code === "asset-deleted-meanwhile" || b.code === "asset-bound-deleted"), JSON.stringify(again.blockers));
});

// ---------------------------------------------------------------------------------------------------
// Codex 5: by-ID hydration fills a whitespace-only currency

test("Codex 5: the fake's check fills a by-ID trade's blank currency, whitespace by Rust's trim too, from the asset its ID names", async () => {
  const host = new FakeHost();
  host.baseCurrency = "EUR";
  const a = host.addAccount({ currency: "EUR" });
  const asset = host.addAsset({ symbol: "EXIND", name: "MADE-UP INDUSTRIES" });
  const byId = (currency: string, id: string) => ({
    accountId: a.id, activityType: "BUY", date: "2026-11-16T04:00:00Z", symbol: "EXIND", assetId: asset.id, quantity: "1", unitPrice: "10", amount: "10", fee: "0", tax: "0",
    currency, isDraft: false, isValid: true, sourceRecordId: id,
  }) as unknown as ImportRow;
  const checked = await host.checkImport([byId("", "a"), byId(" ", "b"), byId("\u0085", "c"), byId("\uFEFF", "d")]);
  assert.deepEqual(checked.map((c) => [c.currency, c.isValid]), [["INR", true], ["INR", true], ["INR", true], ["\uFEFF", false]]);
});

// ---------------------------------------------------------------------------------------------------
// Codex 6, 7: the fake's persisted indexes past a duplicate, a late create's completion event

const trade = (accountId: string, id: string) => ({
  accountId, activityType: "BUY", date: "2026-11-16T04:00:00Z", symbol: "EXIND", exchangeMic: "XNSE", instrumentType: "EQUITY", quantity: "1", unitPrice: "10",
  amount: "10", fee: "0", tax: "0", currency: "INR", quoteCcy: "INR", isDraft: false, isValid: true, sourceRecordId: id,
}) as unknown as ImportRow;

test("Codex 6: a duplicate in the middle of a call leaves the persisted rows naming their own indexes, 0 and 2", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  await host.importActivities([trade(a.id, "stored")]);
  const r = await host.importActivities([trade(a.id, "x"), trade(a.id, "stored"), trade(a.id, "y")]);
  assert.equal(r.summary?.duplicates, 1);
  assert.deepEqual((r.persistedRows ?? []).map((p) => p.index), [0, 2]);
});

test("Codex 7: a create that lands late fires the completion event a create fires", async () => {
  const host = new FakeHost();
  let completions = 0;
  await host.onUpdateComplete(() => completions++);
  host.createMode = "late";
  await assert.rejects(host.createAccount({ name: "PMS", accountType: "SECURITIES", currency: "INR", isDefault: false, isActive: true, trackingMode: "TRANSACTIONS" } as never));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(completions, 0, "nothing stored yet");
  host.landCreates();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(host.accounts.length, 1);
  assert.equal(completions, 1);
});

// ---------------------------------------------------------------------------------------------------
// Codex 10: the final guard names a salt or interval change as a storage change

test("Codex 10: the salt or a committed interval key changed before the final guard re-reads it: storage-changed, not listing-changed; nothing sent", async () => {
  for (const what of ["salt", "interval"] as const) {
    const w = world();
    const accountId = await answerFirstRun(w, statementOf(S01));
    assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
    const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
    let guard = false;
    probe.group = (name) => {
      if (name === "import") guard = true;
    };
    let changed = false;
    w.host.hooks.push((e) => {
      if (!guard || changed || e.name !== "storageGet" || e.phase !== "before") return;
      const key = String(e.args[0]);
      if (what === "salt" ? key === "salt" : key.startsWith("interval:")) {
        w.host.storage.set(key, what === "salt" ? "f".repeat(64) : `${w.host.storage.get(key)} `);
        changed = true;
      }
    });
    const base = w.host.calls.length;
    let o;
    try {
      o = await importDrop(w.deps, screen);
    } finally {
      probe.group = undefined;
    }
    assert.ok(changed, what);
    assert.ok(o.kind === "failed" && o.error.code === "storage-changed", `${what}: ${JSON.stringify(o)}`);
    assert.equal(w.host.calls.slice(base).filter((c) => c === "importActivities").length, 0, what);
  }
});
