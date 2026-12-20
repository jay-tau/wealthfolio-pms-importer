// Step 7, round 2 review: a test for each fix, failing before it. Made-up accounts, listings and
// amounts only. Item numbers are the review's (C1–C33 from Codex, agy 1–6).

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, digestOf, intervalKey, parseRecord, serializeRecord } from "../src/core/index.ts";
import { Fraction } from "../src/core/fraction.ts";
import { Decimal } from "../src/wealthspectrum/decimal.ts";
import type { Statement } from "../src/wealthspectrum/types.ts";
import {
  type CallEvent, FakeHost, FakeLockManager, contractMultiplier, fakeClock, manualClock, refusingLockManager, rustDecimalF64, rustDecimalOf,
} from "../src/host/fake.ts";
import {
  type HostDeps, type ImportRow, type ListingOption, HOLDINGS_TIMEOUT_MS, HOLDINGS_VERIFIABLE, IMPORT_SETTLED_MS, KeyedQueue, accountChoices, assetOwnerKey,
  changeBlock, clearDeletedAsset, confirmListing, createAccount, evaluateDrop, floatDecimal, forgetAccount, holdingsMatch, importDrop, importPayload, listingKey,
  listingOf, listingOwnerKey, multiplierIsOne, rankResults, readIndex, readListing, readRecord, rememberedAccount, releaseBatch, sdkPort, serializeListing, suggestListings, webLockName,
  PendingHolds,
} from "../src/host/index.ts";
import { csvDrop } from "./support/csv-drop.ts";
import { ETF, IND, POW, TZ, type World, answerFirstRun, restart, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];
const D = (s: string) => Decimal.parse(s);
const ADDON = "addon:pms-importer:ws1:";

const recordOf = (w: World, accountId: string): AccountRecord | undefined => {
  const t = w.host.storage.get(accountKey(accountId));
  return t === undefined ? undefined : parseRecord(t);
};
async function inception() {
  const w = world();
  return { w, accountId: await answerFirstRun(w, statementOf(S01)) };
}
async function afterS01() {
  const { w, accountId } = await inception();
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  return { w, accountId };
}
/** IND confirmed as the existing EXIND asset (an existing asset is never preselected), then the rest of the first run. */
async function answerWithExisting(w: World): Promise<string> {
  const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
  const existing = s.options.findIndex((o) => o.result.existingAssetId !== undefined);
  assert.ok(existing >= 0);
  assert.equal((await confirmListing(w.host, w.deps.locks, IND, s.options[existing])).ok, true);
  return answerFirstRun(w, statementOf(S01));
}

/** checkImport fails: a batch staged, never handed to import. */
const failCheckImport = (h: FakeHost) => h.hooks.push((e) => {
  if (e.name === "checkImport" && e.phase === "before") throw new Error("unreachable");
});
const settle = () => new Promise((r) => setTimeout(r, 0));

// ---------------------------------------------------------------------------------------------------
// C1: release deletes the batch's interval keys, then clears its dates and the batch

/** A checkpoint at 2026-11-19 with no rows, a batch [11-20, 11-25] and its keys, two committed keys too. */
function staleBatch() {
  const host = new FakeHost();
  host.timezoneSetting = TZ;
  const acct = host.addAccount();
  const deps: HostDeps = { host, clock: fakeClock(0), random: { salt: () => "0".repeat(64), generation: () => "g", submission: () => "s" }, locks: new KeyedQueue(), holds: new PendingHolds() };
  const record: AccountRecord = {
    fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: digestOf([], "2026-11-19"),
    intervalDates: ["2026-11-16", "2026-11-19", "2026-11-20", "2026-11-23"], batch: { from: "2026-11-20", to: "2026-11-25", planHash: "c".repeat(64) },
  };
  host.storage.set(accountKey(acct.id), serializeRecord(record));
  for (const d of record.intervalDates) host.storage.set(intervalKey(acct.id, "g", d), '["1","1"]');
  return { host, acct, deps };
}
const released = (host: FakeHost, accountId: string) => JSON.stringify({
  record: host.storage.get(accountKey(accountId)) ?? null, keys: [...host.storage.keys()].filter((k) => k.startsWith("interval:")).sort(),
});

test("C1: release deletes the batch's interval keys while the batch names them, then writes the record without its dates or the batch", async () => {
  const { host, acct, deps } = staleBatch();
  assert.deepEqual(await releaseBatch(deps, acct.id), { kind: "released" });
  const r = await readRecord(host, acct.id);
  assert.ok(r.kind === "ok", "the record left is one the add-on can read");
  assert.deepEqual([r.record.intervalDates, r.record.batch], [["2026-11-16", "2026-11-19"], undefined]);
  assert.deepEqual([...host.storage.keys()].filter((k) => k.startsWith("interval:")).sort(), [intervalKey(acct.id, "g", "2026-11-16"), intervalKey(acct.id, "g", "2026-11-19")]);
});

test("C1: a crash before or after any call of a release leaves a record the next release finishes from", async () => {
  const clean = staleBatch();
  const base0 = clean.host.calls.length;
  await releaseBatch(clean.deps, clean.acct.id);
  const calls = clean.host.calls.length - base0;
  const final = released(clean.host, clean.acct.id);
  for (let k = 1; k <= calls; k++) {
    for (const phase of ["before", "after"] as const) {
      const { host, acct, deps } = staleBatch();
      const base = host.calls.length;
      host.hooks.push((e) => {
        if (e.index === base + k && e.phase === phase) throw new Error("crash");
      });
      await releaseBatch(deps, acct.id);
      host.hooks = [];
      assert.notEqual((await readRecord(host, acct.id)).kind, "unreadable", `crash ${phase} call ${k}: still readable`);
      const again = await releaseBatch(deps, acct.id);
      assert.ok(again.kind === "released" || again.kind === "nothing", `crash ${phase} call ${k}: ${again.kind}`);
      assert.equal(released(host, acct.id), final, `crash ${phase} call ${k}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------------
// C2: the submitted mark

test("C2: the batch is marked submitted, with the instant, right before the last timezone read and import", async () => {
  const { w, accountId } = await inception();
  const marks: (number | undefined)[] = [];
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "before" && e.args[0] === accountKey(accountId)) marks.push(parseRecord(String(e.args[1]))!.batch?.submittedAt);
  });
  const base = w.host.calls.length;
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  // Staged without a mark, then marked with the clock's instant, settled once import answered, then
  // published without a batch.
  assert.deepEqual(marks, [undefined, w.clock.now(), w.clock.now(), undefined]);
  const calls = w.host.calls.slice(base);
  const imp = calls.indexOf("importActivities");
  assert.deepEqual(calls.slice(imp - 3, imp + 1), ["storageGet", "storageSet", "timezone", "importActivities"], "record re-read, mark, zone, import");
});

test("C2: a batch handed to import is never released: only the same drop recovers it", async () => {
  const { w, accountId } = await inception();
  w.host.importMode = "reject";
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "failed");
  w.host.importMode = "normal";
  assert.deepEqual(await releaseBatch(w.deps, accountId), { kind: "submitted" });
  w.clock.advance(IMPORT_SETTLED_MS);
  assert.deepEqual(await releaseBatch(w.deps, accountId), { kind: "submitted" }, "not after ten minutes either");
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
});

test("C2: an import that lands after the client gives up, before the user retries: the retry sends nothing and finishes", async () => {
  const { w, accountId } = await inception();
  w.host.importMode = "late";
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "import-rejected" && o.batchOpen === true, JSON.stringify(o));
  w.host.importMode = "normal";
  assert.equal(w.host.addonRows(accountId).length, 0, "nothing shows yet");
  w.host.land();
  const r = restart(w);
  const screen = await evaluateDrop(r.deps, accountId, statementOf(S01));
  assert.deepEqual([screen.blockers, screen.analysis!.toSend.length], [[], 0], "its rows show: no wait, nothing to send");
  assert.equal((await importDrop(r.deps, screen)).kind, "imported");
  assert.equal(w.host.addonRows(accountId).length, 20, "no row twice");
});

test("C2: an import that lands after the user retries: the retry within ten minutes waits, storing nothing; once it lands, the retry finishes", async () => {
  const { w, accountId } = await inception();
  w.host.importMode = "late";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.importMode = "normal";
  w.clock.advance(IMPORT_SETTLED_MS - 1);
  const r = restart(w);
  const screen = await evaluateDrop(r.deps, accountId, statementOf(S01));
  assert.deepEqual(screen.blockers, [{ code: "import-pending" }]);
  const before = w.host.snapshot();
  assert.equal((await importDrop(r.deps, screen)).kind, "refused");
  assert.equal(w.host.snapshot(), before, "nothing stored while it may land");
  w.host.land();
  const after = await evaluateDrop(r.deps, accountId, statementOf(S01));
  assert.deepEqual(after.blockers, []);
  assert.equal((await importDrop(r.deps, after)).kind, "imported");
  assert.equal(w.host.addonRows(accountId).length, 20, "no row twice");
});

test("C2: an import that never lands: after ten minutes the same drop sends its rows", async () => {
  const { w, accountId } = await inception();
  w.host.importMode = "late";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.importMode = "normal";
  w.host.abandon();
  assert.deepEqual((await evaluateDrop(w.deps, accountId, statementOf(S01))).blockers, [{ code: "import-pending" }]);
  w.clock.advance(IMPORT_SETTLED_MS);
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.deepEqual([screen.blockers, screen.analysis!.toSend.length], [[], 20]);
  assert.equal((await importDrop(w.deps, screen)).kind, "imported");
});

test("C2: Forget waits for a submitted batch whose rows are gone, and a crash after the mark makes the same drop wait too", async () => {
  {
    const { w, accountId } = await inception();
    w.host.importMode = "late";
    await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    w.host.importMode = "normal";
    const before = w.host.snapshot();
    const o = await forgetAccount(w.deps, accountId);
    assert.deepEqual(o, { kind: "import-pending", waitMs: IMPORT_SETTLED_MS });
    assert.equal(w.host.snapshot(), before, "Forget wrote nothing");
    w.host.abandon();
    w.clock.advance(IMPORT_SETTLED_MS);
    assert.deepEqual(await forgetAccount(w.deps, accountId), { kind: "forgotten" });
  }
  {
    const { w, accountId } = await inception();
    let writes = 0;
    w.host.hooks.push((e) => {
      if (e.name === "storageSet" && e.phase === "after" && e.args[0] === accountKey(accountId) && ++writes === 2) throw new Error("crash");
    });
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    assert.ok(o.kind === "failed" && o.stage === "import");
    w.host.hooks = [];
    assert.equal(w.host.calls.includes("importActivities"), false, "nothing was sent");
    assert.deepEqual((await evaluateDrop(w.deps, accountId, statementOf(S01))).blockers, [{ code: "import-pending" }]);
    w.clock.advance(IMPORT_SETTLED_MS);
    assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  }
});

test("C2: restaging a recovered batch keeps its submitted mark whole: its time, submission ID, settled flag and bindings", async () => {
  const { w, accountId } = await inception();
  w.host.importMode = "short";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.importMode = "normal";
  const batch = recordOf(w, accountId)!.batch!;
  assert.ok(batch.submittedAt !== undefined && batch.submissionId !== undefined && batch.settled === true);
  // The recovery's checkImport fails: it restaged the batch and sent nothing; the mark stays.
  w.clock.advance(1_000);
  failCheckImport(w.host);
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "failed");
  assert.deepEqual(recordOf(w, accountId)!.batch, batch);
});

test("C2, Codex r14 2: a restage that sends nothing leaves an unsettled mark's expired hold expired", async () => {
  const { w, accountId } = await inception();
  w.host.importMode = "late";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.importMode = "normal";
  w.host.abandon();
  const batch = recordOf(w, accountId)!.batch!;
  assert.ok(batch.submissionId !== undefined && batch.settled === undefined);
  // Ten minutes on, the hold is over; a retry restages the batch and stops at checkImport.
  w.clock.advance(IMPORT_SETTLED_MS);
  failCheckImport(w.host);
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "failed");
  w.host.hooks = [];
  assert.deepEqual(recordOf(w, accountId)!.batch, batch, "the same submission");
  // No new submission, so no new hold: the drop goes ahead now, in this session and in a new one.
  assert.ok(!(await evaluateDrop(w.deps, accountId, statementOf(S01))).blockers.some((b) => b.code === "import-pending"));
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
});

// ---------------------------------------------------------------------------------------------------
// C3: visibility re-checked after the reads that authorise a write

test("C3: an account archived while Forget or a release reads its activities: refused, nothing deleted", async () => {
  for (const op of ["forget", "release"] as const) {
    const { w, accountId } = await inception();
    failCheckImport(w.host);
    await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    w.host.hooks = [];
    w.host.hooks.push((e) => {
      if (e.name === "listActivities" && e.phase === "after") w.host.accounts.find((a) => a.id === accountId)!.isArchived = true;
    });
    const before = w.host.snapshot();
    const o = op === "forget" ? await forgetAccount(w.deps, accountId) : await releaseBatch(w.deps, accountId);
    assert.equal(o.kind, "account-hidden", op);
    w.host.hooks = [];
    assert.equal(w.host.snapshot().replace(/"isArchived":true/, '"isArchived":false'), before, `${op}: nothing deleted`);
  }
});

test("C3: a release needs the committed rows to still give the record's digest", async () => {
  const { w, accountId } = await afterS01();
  failCheckImport(w.host);
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  w.host.hooks = [];
  assert.ok(recordOf(w, accountId)!.batch && recordOf(w, accountId)!.batch!.submittedAt === undefined);
  // A committed row is changed: the batch's "nothing written" can't be shown against this history.
  const row = w.host.addonRows(accountId).find((r) => r.activityType === "DEPOSIT")!;
  row.amount = "10001";
  assert.deepEqual(await releaseBatch(w.deps, accountId), { kind: "history-changed" });
  row.amount = "10000";
  assert.deepEqual(await releaseBatch(w.deps, accountId), { kind: "released" });
});

test("C3: the mapping guard can't prove absence for an account archived while its activities are read", async () => {
  const { w, accountId } = await afterS01();
  w.host.hooks.push((e) => {
    if (e.name === "listActivities" && e.phase === "after") w.host.accounts.find((a) => a.id === accountId)!.isArchived = true;
  });
  const mapping = { ...(await readListing(w.host, IND))!, symbol: "EXOTHER" };
  delete mapping.assetId;
  assert.equal(await changeBlock(w.host, mapping), "unprovable");
  w.host.hooks = [];
  w.host.accounts.find((a) => a.id === accountId)!.isArchived = false;
  assert.equal(await changeBlock(w.host, mapping), undefined);
});

// ---------------------------------------------------------------------------------------------------
// C4: two tabs

/** Two sessions of the add-on (two tabs) on one Wealthfolio, each with its own lock queue. */
function twoTabs(w: World, manager?: FakeLockManager) {
  const a = { ...w.deps, locks: new KeyedQueue(manager) };
  const b = { ...w.deps, locks: new KeyedQueue(manager) };
  return { a, b };
}

/** Holds tab A's import just before its step 2 (its second read of the record), until `release()`. */
function holdBeforeStaging(w: World, accountId: string) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reads = 0;
  let held = false;
  w.host.hooks.push(async (e) => {
    if (e.name === "storageGet" && e.phase === "before" && e.args[0] === accountKey(accountId) && ++reads === 2) {
      held = true;
      await gate;
    }
  });
  return { release, held: () => held };
}

test("C4: two tabs sharing Web Locks: the second tab's import waits for the first, then finds the screen changed", async () => {
  const { w, accountId } = await inception();
  const manager = new FakeLockManager();
  const { a, b } = twoTabs(w, manager);
  const screenA = await evaluateDrop(a, accountId, statementOf(S01));
  const hold = holdBeforeStaging(w, accountId);
  const runA = importDrop(a, screenA);
  for (let i = 0; i < 50 && !hold.held(); i++) await settle();
  assert.ok(hold.held());
  const screenB = await evaluateDrop(b, accountId, statementOf(S01));
  const calls = w.host.calls.length;
  const runB = importDrop(b, screenB);
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(w.host.calls.length, calls, "tab B hasn't started: tab A holds the account's lock");
  hold.release();
  assert.equal((await runA).kind, "imported");
  assert.equal((await runB).kind, "changed", "tab B's rerun sees tab A's import");
  assert.equal(recordOf(w, accountId)!.to, "2026-11-19");
  // Named with the add-on's ID, the account's lock before the listings lock.
  assert.deepEqual(manager.requests.slice(0, 2), [webLockName(`account:${accountId}`), webLockName("listings")]);
  assert.equal(webLockName("listings"), "pms-importer:listings");
});

test("C4: two tabs without Web Locks: a stage write finds the record changed and stops, never replacing the other tab's checkpoint", async () => {
  const { w, accountId } = await inception();
  const { a, b } = twoTabs(w);
  const screenA = await evaluateDrop(a, accountId, statementOf(S01));
  const hold = holdBeforeStaging(w, accountId);
  const runA = importDrop(a, screenA);
  for (let i = 0; i < 50 && !hold.held(); i++) await settle();
  // Tab B completes the drop while tab A is paused before staging.
  w.host.hooks = [];
  assert.equal((await importDrop(b, await evaluateDrop(b, accountId, statementOf(S01)))).kind, "imported");
  const checkpoint = w.host.storage.get(accountKey(accountId));
  hold.release();
  const o = await runA;
  assert.ok(o.kind === "failed" && o.error.code === "record-changed" && o.batchOpen === false, JSON.stringify(o));
  assert.equal(w.host.storage.get(accountKey(accountId)), checkpoint, "tab B's checkpoint stands");
  assert.equal(w.host.addonRows(accountId).length, 20, "no row twice");
});

test("C4: a page whose lock manager refuses (an opaque origin) falls back to the queue; a task's own error isn't mistaken for that", async () => {
  const refusing = refusingLockManager();
  const q = new KeyedQueue(refusing);
  assert.equal(q.shared, true);
  assert.equal(await q.run("k", async () => 7), 7);
  assert.equal(q.shared, false, "set aside after the refusal");
  assert.equal(await q.run("k", async () => 8), 8);
  assert.equal(refusing.requests, 1);
  const shared = new KeyedQueue(new FakeLockManager());
  await assert.rejects(shared.run("k", async () => {
    throw new Error("task");
  }), /task/);
  assert.equal(shared.shared, true);
});

// ---------------------------------------------------------------------------------------------------
// C5 and agy 2, 5: the size bound, against rust_decimal 1.43.0's conversion

test("C5: rust_decimal 1.43.0's Decimal-to-f64 conversion, as the fake does it", () => {
  const f = (s: string) => rustDecimalF64(rustDecimalOf(Fraction.from(D(s))));
  // Codex's vector: below 2^40, and off by more than ₹0.0001.
  assert.equal(f("1099511627000.1473"), 1099511627000.1474609375);
  assert.ok(floatDecimal(f("1099511627000.1473"))!.sub(D("1099511627000.1473")).abs().gt(D("0.0001")));
  assert.equal(f("-2.5"), -2.5);
  assert.equal(f("12345"), 12345);
  assert.equal(f("0.1"), 0.1);
  // A value with no exact Decimal is rounded to 28 places when it fits 96 bits.
  assert.deepEqual(rustDecimalOf(Fraction.from(D("1")).div(Fraction.from(D("3")))), { mantissa: 3333333333333333333333333333n, scale: 28, negative: false });
});

test("C5: below 2^36 the conversion's error stays under 5u·x + 7u, well inside ₹0.0001 (2,000 made-up values, every scale)", () => {
  let seed = 0x2545f4914f6cdd1dn;
  const next = () => {
    seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return seed;
  };
  const u = Fraction.from(D("1")).div(Fraction.from(Decimal.of(2n ** 53n)));
  const bound = Fraction.from(HOLDINGS_VERIFIABLE);
  for (let i = 0; i < 2_000; i++) {
    const scale = Number(next() % 29n);
    const limit = (bound.num * 10n ** BigInt(scale)) / bound.den;
    const cap = limit < (1n << 96n) ? limit : (1n << 96n) - 1n;
    // Near the top half the time, anywhere the rest.
    const r = (next() << 64n) | next();
    const mantissa = i % 2 === 0 ? cap - (r % (cap / 1000n + 1n)) : r % cap;
    const x = Fraction.from(Decimal.of(mantissa, scale));
    const got = Fraction.from(floatDecimal(rustDecimalF64({ mantissa, scale, negative: false }))!);
    const err = got.sub(x);
    const abs = err.num < 0n ? Fraction.ZERO.sub(err) : err;
    const allowed = u.mul(x.mul(Fraction.from(D("5"))).add(Fraction.from(D("7"))));
    assert.ok(abs.cmp(allowed) <= 0, `scale ${scale}`);
    assert.ok(abs.cmp(Fraction.from(D("0.00004"))) < 0, `scale ${scale}: under ₹0.00004`);
  }
});

test("C5: Codex's vector is refused before staging; a buy just under 2^36 imports and its holdings check passes", async () => {
  const buy = (price: string, deposit: string, balance: string) => csvDrop({
    from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", price }],
    rows: [{ kind: "dep", date: "2026-11-16", amount: deposit, balance: deposit }, { kind: "buy", date: "2026-11-16", amount: price, balance }],
  });
  {
    const w = world();
    const st = buy("1099511627000.1473", "1099511627100.1473", "100");
    const accountId = await answerFirstRun(w, st);
    const e = await evaluateDrop(w.deps, accountId, st);
    assert.equal(e.report.importable, true);
    assert.deepEqual(e.blockers.map((b) => b.code), ["holdings-unverifiable"]);
    const before = w.host.snapshot();
    assert.equal((await importDrop(w.deps, e)).kind, "refused");
    assert.equal(w.host.snapshot(), before);
  }
  {
    const w = world();
    const st = buy("68719476735.9999", "68719476736.0999", "0.1");
    const accountId = await answerFirstRun(w, st);
    const e = await evaluateDrop(w.deps, accountId, st);
    assert.deepEqual(e.blockers, []);
    const o = await importDrop(w.deps, e);
    assert.ok(o.kind === "imported" && o.holdingsChecked, JSON.stringify(o));
  }
});

// ---------------------------------------------------------------------------------------------------
// C6, C7: the assets the read-back shows

test("C6: a trade sent with the asset checkImport found, stored on another asset with the same profile, fails the read-back", async () => {
  const w = world();
  // An asset for EXIND exists before the first import; checkImport resolves IND's trades to it.
  const existing = w.host.addAsset({ symbol: "EXIND", name: "EXAMPLE INDUSTRIES LTD" });
  const accountId = await answerWithExisting(w);
  let other: string | undefined;
  w.host.hooks.push((e) => {
    if (e.name !== "importActivities" || e.phase !== "after") return;
    const sent = (e.args[0] as ImportRow[]).filter((r) => r.assetId === existing.id);
    assert.ok(sent.length > 0, "sent with the resolved asset");
    // Wealthfolio dropped the sent ID and put the trades on a new asset with the same profile.
    other = w.host.addAsset({ symbol: "EXIND", name: "EXAMPLE INDUSTRIES LTD" }).id;
    for (const r of w.host.rows) if (r.assetId === existing.id) r.assetId = other;
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "asset-unresolved", JSON.stringify(o));
  assert.equal((await readListing(w.host, IND))!.assetId, undefined, "nothing recorded");
  assert.equal(w.host.storage.has(assetOwnerKey(other!)), false);
});

test("C7: rows flagged for review fail the read-back before any asset is recorded; once deleted, the mapping can still change", async () => {
  const { w, accountId } = await inception();
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "after") {
      const row = w.host.addonRows(accountId).find((r) => r.activityType === "BUY" && r.assetId !== null)!;
      row.needsReview = true;
    }
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.stage === "read-back" && o.error.code === "read-back", JSON.stringify(o));
  for (const isin of [IND, POW, ETF]) assert.equal((await readListing(w.host, isin))!.assetId, undefined, `${isin}: no asset recorded`);
  assert.equal([...w.host.storage.keys()].filter((k) => k.startsWith("asset:")).length, 0);
});

// ---------------------------------------------------------------------------------------------------
// C8: the account's C3 settings re-read before sending and before publishing

test("C8: an account archived during checkImport sends nothing; settings changed during the wait publish nothing", async () => {
  {
    const { w, accountId } = await inception();
    w.host.hooks.push((e) => {
      if (e.name === "checkImport" && e.phase === "after") w.host.accounts.find((a) => a.id === accountId)!.isArchived = true;
    });
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    assert.ok(o.kind === "failed" && o.error.code === "account-changed", JSON.stringify(o));
    assert.equal(w.host.calls.includes("importActivities"), false);
    assert.equal(recordOf(w, accountId)!.batch!.submittedAt, undefined, "not marked: nothing was handed to import");
  }
  {
    const { w, accountId } = await inception();
    w.host.hooks.push((e) => {
      if (e.name === "holdings" && e.phase === "after") w.host.accounts.find((a) => a.id === accountId)!.meta = '{"accounting":{"costBasisMethod":"LIFO"}}';
    });
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    assert.ok(o.kind === "failed" && o.error.code === "account-changed" && o.batchOpen === true, JSON.stringify(o));
    assert.equal(recordOf(w, accountId)!.to, null, "nothing published");
  }
});

// ---------------------------------------------------------------------------------------------------
// C9: checkImport's verdicts, by shape

test("C9: a verdict of a shape 3.14.0 doesn't return, or with any duplicate marker, imports nothing", () => {
  const sent: ImportRow[] = [
    { activityType: "DEPOSIT", accountId: "a", symbol: "", amount: "1", fee: "0", tax: "0", currency: "INR", date: "2026-11-16T03:30:01Z", sourceRecordId: "r1", isDraft: false, isValid: true } as ImportRow,
  ];
  const ok = { ...sent[0], isValid: true, errors: null, warnings: null };
  assert.equal(importPayload(sent, [ok]).length, 1);
  const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;
  for (const bad of [{ errors: ["invalid"] }, { errors: "x" }, { errors: { a: "x" } }, { errors: { a: [1] } }, { warnings: [] }, { warnings: { a: "x" } }, { warnings: { a: [1] } }, { assetId: {} }, { assetId: 5 }]) {
    assert.throws(() => importPayload(sent, [{ ...ok, ...bad }]), code("check-import-invalid"), JSON.stringify(bad));
  }
  for (const dup of [{ duplicateOfLineNumber: 1 }, { duplicateOfLineNumber: 0 }, { duplicateOfId: "x" }, { warnings: { _duplicate: [] } }]) {
    assert.throws(() => importPayload(sent, [{ ...ok, ...dup }]), code("check-import-duplicate"), JSON.stringify(dup));
  }
  // Shapes 3.14.0 does return: maps of field to messages, empty; no asset.
  assert.equal(importPayload(sent, [{ ...ok, errors: {}, warnings: { amount: [] }, assetId: "" }]).length, 1);
});

// ---------------------------------------------------------------------------------------------------
// C10, C11, E26: stored trades without an asset, listings and assets under two ISINs

test("C10: stored trades with no asset (a delete that cleared it) refuse the next drop before anything is staged", async () => {
  const { w, accountId } = await afterS01();
  const assetId = (await readListing(w.host, IND))!.assetId!;
  // A delete that skipped 3.14.0's guard (a sync, say): ON DELETE SET NULL clears the trades' asset.
  w.host.deleteAsset(assetId, true);
  // Even with an asset checkImport would resolve the rows to.
  w.host.addAsset({ symbol: "EXIND" });
  const e = await evaluateDrop(w.deps, accountId, statementOf(S03));
  const unbound = e.blockers.find((b) => b.code === "asset-unbound");
  assert.ok(unbound && unbound.recordIds!.length === w.host.addonRows(accountId).filter((r) => r.activityType !== "DEPOSIT" && r.assetId === null && (r.activityType === "BUY" || r.activityType === "SELL")).length);
  const before = w.host.snapshot();
  assert.equal((await importDrop(w.deps, e)).kind, "refused");
  assert.equal(w.host.snapshot(), before);
});

test("C11: two ISINs whose mappings name one listing: only the one its owner key names may trade on it", async () => {
  const { w, accountId } = await inception();
  // POW's mapping is overwritten with IND's listing (storage changed by hand).
  w.host.storage.set(listingKey(POW), w.host.storage.get(listingKey(IND))!);
  const e = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.deepEqual(e.blockers.filter((b) => b.code === "listing-taken"), [{ code: "listing-taken", security: e.isins.indexOf(POW) }]);
  const before = w.host.snapshot();
  assert.equal((await importDrop(w.deps, e)).kind, "refused");
  assert.equal(w.host.snapshot(), before);
  // A listing's owner key that went missing is claimed again by confirming the same listing.
  const { w: w2, accountId: a2 } = await inception();
  const indListing = (await readListing(w2.host, IND))!;
  w2.host.storage.delete([...w2.host.storage.keys()].find((k) => k.startsWith("listing:") && w2.host.storage.get(k) === IND)!);
  assert.deepEqual((await evaluateDrop(w2.deps, a2, statementOf(S01))).blockers, [{ code: "listing-taken", security: 0 }]);
  const s = await suggestListings(w2.host, IND, "EXAMPLE INDUSTRIES LTD");
  assert.deepEqual(await confirmListing(w2.host, w2.deps.locks, IND, s.options[s.preselected!]), { ok: true, listing: indListing });
  assert.deepEqual((await evaluateDrop(w2.deps, a2, statementOf(S01))).blockers, []);
});

test("C11 (E26): an asset recovered for one ISIN and recorded, without its owner key, under another: each claim is checked", async () => {
  const { w, accountId } = await afterS01();
  const ind = (await readListing(w.host, IND))!;
  const pow = (await readListing(w.host, POW))!;
  const x = ind.assetId!;
  // IND's mapping lost its asset (its trades on X recover it); POW's names X; X's owner key is gone.
  const { assetId: _, ...indNoAsset } = ind;
  w.host.storage.set(listingKey(IND), JSON.stringify(indNoAsset));
  w.host.storage.set(listingKey(POW), JSON.stringify({ ...pow, assetId: x }));
  w.host.storage.delete(assetOwnerKey(x));
  const e = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const ix = (isin: string) => e.isins.indexOf(isin);
  const codes = e.blockers.filter((b) => b.security !== undefined).map((b) => `${b.code}:${b.security}`).sort();
  assert.deepEqual(codes, [`asset-shared:${ix(IND)}`, `asset-shared:${ix(POW)}`, `asset-taken:${ix(POW)}`].sort());
});

// ---------------------------------------------------------------------------------------------------
// C12: an asset whose contract multiplier isn't 1

test("C12: the contract multiplier: 3.14.0's effective value, and an asset with one other than 1 isn't the listing", async () => {
  const p = (metadata: unknown) => ({ id: "a", metadata }) as never;
  for (const m of [undefined, null, 5, [], {}, { contractMultiplier: 1 }, { contractMultiplier: "1" }, { contractMultiplier: "1.00" }, { contractMultiplier: " 01 " },
    { contractMultiplier: 0 }, { contractMultiplier: -3 }, { contractMultiplier: "-2" }, { contractMultiplier: "0.0" }, { contractMultiplier: null }, { contractMultiplier: true }]) {
    assert.equal(multiplierIsOne(p(m)), true, JSON.stringify(m));
  }
  for (const m of [{ contractMultiplier: 2 }, { contractMultiplier: 0.5 }, { contractMultiplier: "10" }, { contractMultiplier: "1_0" }]) {
    assert.equal(multiplierIsOne(p(m)), false, JSON.stringify(m));
  }
  assert.equal(contractMultiplier({ id: "a", symbol: "S", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", metadata: { contractMultiplier: "2" } }).toString(), "2");
  // An existing asset for EXIND with a multiplier of 2: checkImport resolves IND's trades to it; nothing is sent.
  const w = world();
  w.host.addAsset({ symbol: "EXIND", name: "EXAMPLE INDUSTRIES LTD", metadata: { contractMultiplier: 2 } });
  const accountId = await answerWithExisting(w);
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", JSON.stringify(o));
  assert.equal(w.host.calls.includes("importActivities"), false);
  // The fake stores a trade on it flagged for review, as 3.14.0 does.
  const asset = w.host.assets.find((a) => a.symbol === "EXIND")!;
  w.host.addAccount({ id: "acct-x" });
  await w.host.importActivities([{
    accountId: "acct-x", activityType: "BUY", symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: asset.id, quantity: "2", unitPrice: "10",
    amount: "20", fee: "0", tax: "0", currency: "INR", date: "2026-11-16T03:30:01Z", isDraft: false, isValid: true, sourceRecordId: "x",
  } as unknown as ImportRow]);
  assert.equal(w.host.rows.find((r) => r.accountId === "acct-x")!.needsReview, true);
});

// ---------------------------------------------------------------------------------------------------
// C13, C22: the mapping guard's reads, and accounts it can't read

test("C13: an add-on trade with no usable asset, or an asset profile without its symbol and exchange, makes a mapping change unprovable", async () => {
  for (const variant of ["no-asset", "profile"] as const) {
    const host = new FakeHost();
    const acct = host.addAccount();
    host.storage.set(accountKey(acct.id), serializeRecord({ fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: "b".repeat(64), intervalDates: [] }));
    host.addForeignRow(acct.id, { activityType: "BUY", assetId: variant === "no-asset" ? null : "asset-x", sourceRecordId: `${ADDON}${"1".repeat(64)}` });
    if (variant === "profile") host.assetProfile = async (id: string) => ({ id }) as never;
    const mapping = { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" };
    assert.equal(await changeBlock(host, mapping), "unprovable", variant);
  }
});

test("C22: entries the add-on can't read are counted and don't stop the picker; one that could have a record blocks the mapping guard", async () => {
  const host = new FakeHost();
  host.addAccount({ name: "Fine" });
  const real = host.listAccounts.bind(host);
  host.listAccounts = async () => [...(await real()), null, { id: 5 }, { id: "acct-odd", name: 7 }] as never;
  const c = await accountChoices(host, "f".repeat(64));
  assert.deepEqual([c.offered.map((o) => o.account.name), c.unreadable], [["Fine"], 3]);
  // "acct-odd" could hold this add-on's trades: no proof of absence while it can't be read.
  assert.equal(await changeBlock(host, { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" }), "unprovable");
});

test("C22: this client's record doesn't make a malformed account usable; a created account must be well-formed to be remembered", async () => {
  const fp = "f".repeat(64);
  const host = new FakeHost();
  const acct = host.addAccount({ isArchived: "no" as unknown as boolean });
  host.storage.set(accountKey(acct.id), serializeRecord({ fingerprint: fp, timezone: TZ, generation: "g", to: null, digest: digestOf([], null), intervalDates: [], batch: { from: "2026-11-16", to: "2026-11-19", planHash: "c".repeat(64) } }));
  host.storage.set(`client:${fp}`, acct.id);
  const c = await accountChoices(host, fp);
  assert.deepEqual([c.offered.length, c.unreadable], [0, 1]);
  assert.equal(await rememberedAccount(host, fp), undefined);
  for (const reply of [{ id: "acct-new" }, { id: "acct-new", name: "PMS", isActive: true }]) {
    const h = new FakeHost();
    h.createAccount = async () => reply as never;
    const r = await createAccount(h, new KeyedQueue(), fp, "PMS");
    assert.ok(!r.ok && r.reason === "uncertain", JSON.stringify(reply));
    assert.equal(h.storage.size, 0, "nothing remembered");
  }
});

// ---------------------------------------------------------------------------------------------------
// C14: an asset Wealthfolio deleted

async function deletedAsset(build: "web" | "desktop") {
  const { w, accountId } = await afterS01();
  w.host.build = build;
  const old = (await readListing(w.host, IND))!.assetId!;
  // The user deletes the activities, then the asset (3.14.0 refuses while any activity is on it), then Forgets.
  assert.throws(() => w.host.deleteAsset(old), /existing activities/);
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  w.host.deleteAsset(old);
  assert.deepEqual(await forgetAccount(w.deps, accountId), { kind: "forgotten" });
  return { w, accountId, old };
}

test("C14: on the web build a definite not-found clears only the asset binding; the next import resolves a new asset", async () => {
  const { w, accountId, old } = await deletedAsset("web");
  const e = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.deepEqual(e.blockers, [{ code: "asset-deleted", security: e.isins.indexOf(IND) }]);
  const listing = (await readListing(w.host, IND))!;
  assert.deepEqual(await clearDeletedAsset(w.host, w.deps.locks, IND), { ok: true });
  const { assetId: _, ...kept } = listing;
  assert.deepEqual(await readListing(w.host, IND), kept, "the confirmed listing stays");
  assert.equal(w.host.storage.has(assetOwnerKey(old)), false);
  assert.deepEqual(await clearDeletedAsset(w.host, w.deps.locks, IND), { ok: false, reason: "no-asset" });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  const now = (await readListing(w.host, IND))!.assetId!;
  assert.ok(now !== undefined && now !== old, "a new asset");
  assert.equal(w.host.storage.get(assetOwnerKey(now)), IND);
});

test("C14: on desktop every failure reads alike, so the binding is never cleared; an asset that exists isn't either", async () => {
  const { w, accountId } = await deletedAsset("desktop");
  const e = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.deepEqual(e.blockers, [{ code: "asset-missing", security: e.isins.indexOf(IND) }]);
  const before = w.host.snapshot();
  assert.deepEqual(await clearDeletedAsset(w.host, w.deps.locks, IND), { ok: false, reason: "not-deleted" });
  assert.deepEqual(await clearDeletedAsset(w.host, w.deps.locks, POW), { ok: false, reason: "not-deleted" });
  assert.equal(w.host.snapshot(), before);
});

// ---------------------------------------------------------------------------------------------------
// C15, C16

test("C15: a record whose dates no write could have left is unreadable, and Forget deletes only the record", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  const base: AccountRecord = { fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: null, digest: digestOf([], null), intervalDates: [] };
  const batch = { from: "2026-11-16", to: "2026-11-19", planHash: "c".repeat(64) };
  const bad: AccountRecord[] = [
    { ...base, batch, intervalDates: ["2026-11-15"] },
    { ...base, batch, intervalDates: ["2026-11-20"] },
    { ...base, to: "2026-11-19", digest: "b".repeat(64), batch: { ...batch, from: "2026-11-21", to: "2026-11-25" } },
    { ...base, to: "2026-11-19", digest: "b".repeat(64), intervalDates: ["2026-11-20"] },
  ];
  for (const r of bad) {
    host.storage.set(accountKey(acct.id), serializeRecord(r));
    assert.equal((await readRecord(host, acct.id)).kind, "unreadable", JSON.stringify(r));
  }
  const ok: AccountRecord[] = [{ ...base, batch, intervalDates: ["2026-11-16", "2026-11-19"] }, { ...base, to: "2026-11-19", digest: "b".repeat(64), batch: { ...batch, from: "2026-11-20", to: "2026-11-25" }, intervalDates: ["2026-11-18", "2026-11-22"] }];
  for (const r of ok) {
    host.storage.set(accountKey(acct.id), serializeRecord(r));
    assert.equal((await readRecord(host, acct.id)).kind, "ok", JSON.stringify(r));
  }
  host.storage.set(accountKey(acct.id), serializeRecord(bad[1]));
  host.storage.set(intervalKey(acct.id, "g", "2026-11-20"), '["1","1"]');
  const clock = manualClock(0);
  const deps = { host, clock, random: { salt: () => "0".repeat(64), generation: () => "g", submission: () => "s" }, locks: new KeyedQueue(), holds: new PendingHolds() };
  assert.equal((await forgetAccount(deps, acct.id)).kind, "import-pending", "unreadable: it waits");
  clock.advance(IMPORT_SETTLED_MS);
  assert.deepEqual(await forgetAccount(deps, acct.id), { kind: "forgotten" });
  assert.equal(host.storage.has(accountKey(acct.id)), false);
  assert.equal(host.storage.has(intervalKey(acct.id, "g", "2026-11-20")), true, "a date the record can't be trusted for isn't deleted");
});

test("C16: a recovery whose rerun fails reports the earlier batch still open", async () => {
  const { w, accountId } = await inception();
  failCheckImport(w.host);
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.hooks = [];
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  w.host.hooks.push((e) => {
    if (e.name === "listActivities" && e.phase === "before") throw new Error("unreachable");
  });
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.stage === "rerun" && o.batchOpen === true, JSON.stringify(o));
});

// ---------------------------------------------------------------------------------------------------
// C17, C31: what step 1 compares

test("C17: a statement figure changed within the checks' tolerance still reads as a change", async () => {
  const { w, accountId } = await inception();
  const st = statementOf(S01);
  const screen = await evaluateDrop(w.deps, accountId, st);
  const changed: Statement = { ...st, realised: [{ ...st.realised[0], gain: st.realised[0].gain.add(D("0.01")) }, ...st.realised.slice(1)] };
  assert.equal((await evaluateDrop(w.deps, accountId, changed)).importable, true, "the checks pass either way");
  const o = await importDrop(w.deps, { ...screen, statement: changed });
  assert.equal(o.kind, "changed");
  assert.equal(w.host.storage.has(accountKey(accountId)), false, "nothing staged");
});

test("C31 (E27, E33, E34): a new day, another failing currency, and UTC for an unset zone each read as a change", async () => {
  {
    const { w, accountId } = await inception();
    const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
    w.clock.advance(24 * 3_600_000);
    assert.equal((await importDrop(w.deps, screen)).kind, "changed", "today");
  }
  {
    const { w, accountId } = await inception();
    const account = w.host.accounts.find((a) => a.id === accountId)!;
    account.currency = "USD";
    const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
    assert.equal(screen.importable, false);
    account.currency = "EUR";
    assert.equal((await importDrop(w.deps, screen)).kind, "changed", "facts");
  }
  {
    const w = world();
    w.host.timezoneSetting = "";
    const accountId = await answerFirstRun(w, statementOf(S01));
    const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
    w.host.timezoneSetting = "UTC";
    assert.equal((await importDrop(w.deps, screen)).kind, "changed", "the zone setting");
  }
});

// ---------------------------------------------------------------------------------------------------
// C18 (P77), C19, C20, agy 6: the wait

test("C18 (P77): an error event that arrives after a matching read settles, before the wait resumes, still fails the import", async () => {
  const { w, accountId } = await inception();
  const real = w.host.holdings.bind(w.host);
  w.host.holdings = async (id: string) => {
    const h = await real(id);
    queueMicrotask(() => w.host.emitError());
    return h;
  };
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "recalculation-error", JSON.stringify(o));
  assert.equal(recordOf(w, accountId)!.to, null, "nothing published");
});

test("C19: a nonzero position too small for toFixed is still a position", () => {
  const expected = { cash: D("0"), securities: new Map() };
  const sec = (quantity: number, cost: number) => ({ holdingType: "security", instrument: { id: "a" }, quantity, costBasis: { local: cost } });
  assert.equal(holdingsMatch([sec(0, 0)], expected), true, "exactly zero is closed");
  assert.equal(holdingsMatch([sec(-0, 500)], expected), true);
  assert.equal(holdingsMatch([sec(1e-21, 500)], expected), false);
  assert.equal(holdingsMatch([sec(-1e-30, 500)], expected), false);
});

test("C20: an unsubscribe that returns a rejected promise is awaited and can't escape", async () => {
  const { w, accountId } = await inception();
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => rejections.push(e);
  process.on("unhandledRejection", onRejection);
  try {
    for (const name of ["onUpdateComplete", "onUpdateError"] as const) {
      const real = w.host[name].bind(w.host);
      w.host[name] = async (h: () => void) => {
        const off = await real(h);
        return async () => {
          off();
          throw new Error("unsubscribe failed");
        };
      };
    }
    assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
    for (let i = 0; i < 5; i++) await settle();
    assert.deepEqual(rejections, []);
    assert.equal(w.host.subscribers(), 0);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("C20: the two-minute deadline is on the monotonic clock: setting the wall clock back doesn't extend it", { timeout: 20_000 }, async () => {
  const { w, accountId } = await inception();
  const fc = w.clock;
  let back = 0;
  const clock = { now: () => fc.now() - back, monotonic: () => fc.monotonic(), sleep: fc.sleep };
  w.host.autoRecalculate = false;
  w.host.hooks.push((e) => {
    if (e.name === "holdings" && e.phase === "after") back = 3_600_000;
  });
  const deps = { ...w.deps, clock };
  const start = fc.monotonic();
  const o = await importDrop(deps, await evaluateDrop(deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "holdings-timeout", JSON.stringify(o));
  assert.ok(fc.monotonic() - start <= HOLDINGS_TIMEOUT_MS + 5_000, `${fc.monotonic() - start} ms`);
});

// ---------------------------------------------------------------------------------------------------
// C25, C26, C27, C28, agy 3: search, the fake's search and checkImport, the SDK port, confirmation

test("C25: one decision on kinds: an index, a mutual fund or a fund of no known kind is unsupported, and a numeric quote type doesn't throw", async () => {
  const host = new FakeHost();
  const r = (quoteType: unknown) => ({ symbol: "EXIDX.NS", canonicalSymbol: "EXIDX", canonicalExchangeMic: "XNSE", currency: "INR", quoteType }) as never;
  for (const t of ["INDEX", "MUTUALFUND", "FUND", "FUTURES", "ECNQUOTE"]) {
    assert.equal(listingOf(r(t))!.instrumentType, t);
    assert.deepEqual((await rankResults(host, IND, [r(t)])).options[0].blocked, ["unsupported-type"], t);
  }
  for (const t of ["EQUITY", "Common Stock", "share"]) assert.deepEqual((await rankResults(host, IND, [r(t)])).options[0].blocked, [], t);
  const numeric = await rankResults(host, IND, [r(5), r("EQUITY")]);
  assert.deepEqual(numeric.options.map((o) => o.blocked), [[], ["no-canonical"]]);
  // An existing asset's stored type stands for it: EQUITY, confirmable, never preselected.
  const existing = await rankResults(host, IND, [{ ...(r("EQUITY") as object), isExisting: true, existingAssetId: "asset-1" } as never]);
  assert.deepEqual([existing.options[0].blocked, existing.options[0].kind, existing.preselected], [[], "unknown", undefined]);
});

test("C26: the fake searches as 3.14.0: existing assets first, then by score; an exchange suffix or an alias finds an existing asset", async () => {
  const host = new FakeHost();
  const t = (symbol: string, score: number) => ({ result: { symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", shortName: `ZQ ${symbol}`, score } });
  host.tickers = [t("LOW", 1), t("HIGH", 9), t("MID", 5)];
  assert.deepEqual((await host.searchTicker("ZQ")).map((r) => r.canonicalSymbol), ["HIGH", "MID", "LOW"]);
  const a = host.addAsset({ symbol: "EXIND", aliases: ["EXIND.BSE"] });
  host.searchFails = true;
  assert.deepEqual((await host.searchTicker("exind.ns")).map((r) => r.existingAssetId), [a.id], "a suffix query, no provider hit");
  assert.deepEqual((await host.searchTicker("EXIND.BSE")).map((r) => r.existingAssetId), [a.id], "an alias");
  assert.deepEqual(await host.searchTicker("EXIND.BO"), [], "the suffix names the exchange");
  host.searchFails = false;
  host.tickers.push(t("EXZZ", 50));
  const merged = await host.searchTicker("EX");
  assert.deepEqual(merged.map((r) => [r.canonicalSymbol, r.isExisting === true]), [["EXIND", true], ["EXZZ", false]]);
});

test("C26: the fake's checkImport flags a repeated record ID within one submission; the add-on imports nothing", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  const row = { accountId: acct.id, activityType: "DEPOSIT", symbol: "", amount: "1", fee: "0", tax: "0", currency: "INR", date: "2026-11-16T03:30:01Z", isDraft: false, isValid: true, sourceRecordId: "r1" } as unknown as ImportRow;
  const checked = await host.checkImport([row, { ...row }, { ...row, sourceRecordId: "r2" }]);
  assert.deepEqual(checked.map((c) => [c.warnings, (c as Record<string, unknown>).duplicateOfLineNumber]), [
    [null, undefined], [{ _duplicate: ["Duplicate of line 1 in this import batch"] }, 1], [null, undefined],
  ]);
  assert.throws(() => importPayload([row], checked.slice(0, 2)), (e: unknown) => (e as { code?: string }).code === "check-import-ids");
});

test("3.14: a stored source record ID still matches despite changed notes and description; distinct IDs with the same text stay distinct", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  const row = { accountId: acct.id, activityType: "DEPOSIT", symbol: "", amount: "1", fee: "0", tax: "0", currency: "INR", date: "2026-11-16T03:30:01Z", isDraft: false, isValid: true, sourceRecordId: "r1", comment: "STT", description: "Cash rounding" } as ImportRow;
  assert.equal((await host.importActivities([row])).summary?.imported, 1);
  const [stored] = host.addonRows(acct.id);
  const checked = await host.checkImport([{ ...row, comment: "changed notes", description: "changed title" }, { ...row, sourceRecordId: "r2" }]);
  assert.equal(checked[0].duplicateOfId, stored.id);
  assert.deepEqual(checked[0].warnings, { _duplicate: ["Duplicate activity already exists"] });
  const second = checked[1] as Record<string, unknown>;
  assert.equal(second.duplicateOfId, undefined);
  assert.equal(second.duplicateOfLineNumber, undefined);
  assert.equal(second.warnings ?? null, null);
  assert.equal((await host.importActivities([{ ...row, comment: "changed notes", description: "changed title" }, { ...row, sourceRecordId: "r2" }])).summary?.imported, 1);
  assert.deepEqual(host.addonRows(acct.id).map((r) => [r.sourceRecordId, r.comment, r.description]), [
    ["addon:pms-importer:r1", "STT", "Cash rounding"], ["addon:pms-importer:r2", "STT", "Cash rounding"],
  ]);
});

test("C27: the SDK port forwards includeArchived and each account's scope as 3.14.0's bridge expects", async () => {
  const seen: [string, unknown[]][] = [];
  const rec = (name: string, value: unknown = []) => async (...args: unknown[]) => {
    seen.push([name, args]);
    return value;
  };
  const api = {
    accounts: { getAll: rec("accounts.getAll"), create: rec("accounts.create", {}) },
    activities: { getAll: rec("activities.getAll"), checkImport: rec("activities.checkImport"), import: rec("activities.import", {}) },
    portfolio: { getHoldings: rec("portfolio.getHoldings") },
    events: { portfolio: { onUpdateComplete: rec("onUpdateComplete", () => {}), onUpdateError: rec("onUpdateError", () => {}) } },
    market: { searchTicker: rec("market.searchTicker") },
    assets: { getProfile: rec("assets.getProfile", {}) },
    settings: { get: rec("settings.get", { timezone: "Asia/Kolkata" }) },
    storage: { get: rec("storage.get", null), set: rec("storage.set"), delete: rec("storage.delete") },
  };
  const port = sdkPort(api as never);
  await port.listAccounts();
  await port.listActivities("acct-1");
  await port.holdings("acct-1");
  // 3.14.0's bridge reads the plain string "TOTAL" as every account; a scope names this one.
  await port.holdings("TOTAL");
  await port.checkImport([{ sourceRecordId: "r" } as ImportRow]);
  assert.equal(await port.timezone(), "Asia/Kolkata");
  await port.assetProfile("asset-1");
  assert.deepEqual(seen.map(([n, a]) => [n, a.length ? a : null]), [
    ["accounts.getAll", [true]], ["activities.getAll", ["acct-1"]],
    ["portfolio.getHoldings", [{ type: "account", accountId: "acct-1" }]], ["portfolio.getHoldings", [{ type: "account", accountId: "TOTAL" }]],
    ["activities.checkImport", [[{ sourceRecordId: "r" }]]], ["settings.get", null], ["assets.getProfile", ["asset-1"]],
  ]);
});

test("C28: confirming stores Wealthfolio's canonical symbol, the provider's ID and the provider's own symbol, exactly", async () => {
  const host = new FakeHost();
  const result = {
    symbol: "EXIND.NS", canonicalSymbol: "EXIND", canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY",
    providerId: "MADEUP_PROVIDER", providerSymbol: "EXIND-XNSE-MU", longName: "EXAMPLE INDUSTRIES LTD",
  };
  const s = await rankResults(host, IND, [result]);
  assert.deepEqual(await confirmListing(host, new KeyedQueue(), IND, s.options[0]), {
    ok: true, listing: { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", providerId: "MADEUP_PROVIDER", providerSymbol: "EXIND-XNSE-MU" },
  });
  assert.equal(host.storage.get(listingKey(IND)), '{"symbol":"EXIND","exchangeMic":"XNSE","quoteCcy":"INR","instrumentType":"EQUITY","providerId":"MADEUP_PROVIDER","providerSymbol":"EXIND-XNSE-MU"}');
});

test("agy 3: confirming for a text that isn't an ISIN writes nothing, so the index stays readable", async () => {
  const host = new FakeHost();
  const option: ListingOption = {
    result: { symbol: "EXIND.NS", canonicalSymbol: "EXIND", canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY" },
    listing: { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" }, blocked: [], kind: "fits",
  };
  assert.deepEqual(await confirmListing(host, new KeyedQueue(), "NOT-AN-ISIN", option), { ok: false, reason: "not-isin" });
  assert.equal(host.storage.size, 0);
  assert.deepEqual(await readIndex(host), []);
});

// ---------------------------------------------------------------------------------------------------
// Edges the round 2 sweep asked for

test("C4: a record another tab changed during the wait isn't overwritten by the publish", async () => {
  const { w, accountId } = await inception();
  let changed: string | undefined;
  w.host.hooks.push((e) => {
    if (e.name === "holdings" && e.phase === "after" && changed === undefined) {
      const r = parseRecord(w.host.storage.get(accountKey(accountId))!)!;
      changed = serializeRecord({ ...r, batch: { ...r.batch!, submittedAt: r.batch!.submittedAt! + 1 } });
      w.host.storage.set(accountKey(accountId), changed);
    }
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.stage === "publish" && o.error.code === "record-changed", JSON.stringify(o));
  assert.equal(w.host.storage.get(accountKey(accountId)), changed, "the other tab's write stands");
});

test("C4: the add-on's own queue takes the page's Web Locks (Node has them; 3.14.0's iframe refuses them)", async () => {
  const { accountLocks, pageLocks } = await import("../src/host/lock.ts");
  assert.equal(pageLocks(), (globalThis as { navigator?: { locks?: unknown } }).navigator?.locks);
  assert.ok(pageLocks() !== undefined, "Node 26 has navigator.locks");
  assert.equal(accountLocks.shared, true);
});

test("C10: a stored trade whose asset ID the add-on can't use is unbound too", async () => {
  const { w, accountId } = await afterS01();
  const row = w.host.addonRows(accountId).find((r) => r.activityType === "BUY")!;
  row.assetId = "x".repeat(62);
  const e = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.deepEqual(e.blockers.find((b) => b.code === "asset-unbound")?.recordIds, [row.sourceRecordId!.slice("addon:pms-importer:".length)]);
});

test("C22: an entry with an ID and name but no currency, type or tracking mode is counted, not offered", async () => {
  for (const field of ["currency", "accountType", "trackingMode"] as const) {
    const host = new FakeHost();
    host.addAccount({ name: "Fine" });
    const odd = host.addAccount({ name: "Odd" });
    delete (odd as unknown as Record<string, unknown>)[field];
    const c = await accountChoices(host, "f".repeat(64));
    assert.deepEqual([c.offered.map((o) => o.account.name), c.unreadable], [["Fine"], 1], field);
  }
});

test("C11: confirming a listing a mapping already holds is refused while its owner key is another ISIN's", async () => {
  const { w } = await inception();
  const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
  const ranked = s.options[s.preselected!];
  const option = { ...ranked, listing: { ...ranked.listing!, symbol: "EXSHARED" } };
  w.host.storage.set(listingKey(IND), serializeListing(option.listing));
  w.host.storage.set(listingKey(POW), serializeListing(option.listing));
  w.host.storage.set(listingOwnerKey("XNSE", "EXSHARED"), IND);
  const before = w.host.snapshot();
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, POW, option), { ok: false, reason: "listing-taken" });
  assert.equal(w.host.snapshot(), before);
});

test("C1: a record changed between a release's key deletions stops it, the change kept", async () => {
  const { host, acct, deps } = staleBatch();
  let deletes = 0;
  let changed: string | undefined;
  host.hooks.push((e) => {
    if (e.name === "storageDelete" && e.phase === "after" && ++deletes === 1) {
      const r = parseRecord(host.storage.get(accountKey(acct.id))!)!;
      changed = serializeRecord({ ...r, batch: { ...r.batch!, planHash: "d".repeat(64) } });
      host.storage.set(accountKey(acct.id), changed);
    }
  });
  assert.deepEqual(await releaseBatch(deps, acct.id), { kind: "stopped" });
  assert.equal(deletes, 1, "no key deleted after the change");
  assert.equal(host.storage.get(accountKey(acct.id)), changed);
});

test("R2: an import for an account ID the add-on can't use fails with no batch open, not unknown", async () => {
  const { w, accountId } = await inception();
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const o = await importDrop(w.deps, { ...screen, accountId: "a b" });
  assert.ok(o.kind === "failed" && o.stage === "rerun" && o.error.code === "account-malformed" && o.batchOpen === false, JSON.stringify(o));
});

test("C2 (E47): after a checkpoint, a submitted batch none of whose rows shows waits too; committed rows don't count", async () => {
  const { w, accountId } = await afterS01();
  w.host.importMode = "late";
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  assert.ok(o.kind === "failed" && o.error.code === "import-rejected", JSON.stringify(o));
  w.host.importMode = "normal";
  assert.deepEqual((await evaluateDrop(w.deps, accountId, statementOf(S03))).blockers, [{ code: "import-pending" }]);
  w.host.land();
  assert.deepEqual((await evaluateDrop(w.deps, accountId, statementOf(S03))).blockers, []);
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)))).kind, "imported");
});

test("C14 (L48): clearing for a text that isn't an ISIN reads nothing and clears nothing", async () => {
  const host = new FakeHost();
  assert.deepEqual(await clearDeletedAsset(host, new KeyedQueue(), "a b"), { ok: false, reason: "no-asset" });
  assert.deepEqual(host.calls, []);
});

test("C3: an account listed (or readable) only after the guard read activities makes a mapping change unprovable", async () => {
  const { w } = await afterS01();
  const mapping = { ...(await readListing(w.host, IND))!, symbol: "EXOTHER" };
  delete mapping.assetId;
  assert.equal(await changeBlock(w.host, mapping), undefined);
  let lists = 0;
  const real = w.host.listAccounts.bind(w.host);
  w.host.listAccounts = async () => {
    const accounts = await real();
    // The second read lists an account the first didn't.
    return ++lists === 2 ? [...accounts, { ...accounts[0], id: "acct-late", name: "Made-up late" }] : accounts;
  };
  assert.equal(await changeBlock(w.host, mapping), "unprovable");
});
