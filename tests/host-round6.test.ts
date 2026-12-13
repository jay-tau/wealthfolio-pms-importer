// Step 7, round 6 review: a test for each fix (C1–C16), each failing before it. Made-up accounts,
// listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, ADDON_ID, accountKey, digestOf, intervalKey, parseRecord, serializeRecord } from "../src/core/index.ts";
import { FakeHost, fakeClock, fakeRandom } from "../src/host/fake.ts";
import {
  IMPORT_SETTLED_MS, KeyedQueue, PendingHolds, createAccount, createPending, evaluateDrop, firstRunState, forgetAccount, importDrop, readListing, readRecord,
  reconcileCreate,
} from "../src/host/index.ts";
import { probe } from "../src/host/probe.ts";
import { ETF, IND, POW, TICKERS, TZ, type World, answerFirstRun, restart, statementOf, world } from "./support/host-world.ts";
import { EXCHANGE_ASSET } from "./support/tickers.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];

const recordOf = (w: World, accountId: string): AccountRecord | undefined => {
  const t = w.host.storage.get(accountKey(accountId));
  return t === undefined ? undefined : parseRecord(t);
};
async function afterS01() {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  return { w, accountId };
}
const imports = (w: World, base: number) => w.host.calls.slice(base).filter((c) => c === "importActivities").length;
/** S03 handed to an import the client gave up on: the batch marked, never settled, no row landed. */
async function lateS03() {
  const { w, accountId } = await afterS01();
  w.host.importMode = "late";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  w.host.importMode = "normal";
  w.host.abandon();
  return { w, accountId };
}

// ---------------------------------------------------------------------------------------------------
// C1: the final checkImport

test("C1: a traded asset switched to manual pricing while the final guard reads a later asset's profile: nothing sent, no quote", async () => {
  const { w, accountId } = await afterS01();
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  const etf = (await readListing(w.host, ETF))!.assetId!;
  const pow = (await readListing(w.host, POW))!.assetId!;
  assert.ok(etf < pow, "the ETF's profile is read first");
  let guard = false;
  probe.group = (name) => {
    if (name === "import") guard = true;
  };
  w.host.hooks.push((e) => {
    if (guard && e.name === "assetProfile" && e.phase === "before" && e.args[0] === pow) w.host.assets.find((a) => a.id === etf)!.quoteMode = "MANUAL";
  });
  const base = w.host.calls.length;
  let o;
  try {
    o = await importDrop(w.deps, screen);
  } finally {
    probe.group = undefined;
  }
  assert.ok(o.kind === "failed" && o.error.code === "asset-manual", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
  assert.equal(w.host.quotes.length, 0);
});

test("C1: the last calls before import are the final checkImport, the mark, and the repair, record and zone reads", async () => {
  const { w, accountId } = await afterS01();
  const base = w.host.calls.length;
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)))).kind, "imported");
  const calls = w.host.calls.slice(base);
  const at = calls.indexOf("importActivities");
  assert.deepEqual(calls.slice(at - 6, at + 1), ["checkImport", "storageGet", "storageSet", "storageGet", "storageGet", "timezone", "importActivities"]);
});

// ---------------------------------------------------------------------------------------------------
// C2: another client's new account doesn't end a create's hold

test("C2: another client's new PMS account doesn't settle this client's lost create; no second create is sent", async () => {
  const host = new FakeHost();
  const locks = new KeyedQueue();
  const clock = { monotonic: () => 0 };
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  host.createMode = "late";
  assert.ok(!(await createAccount(host, locks, a, "PMS", clock)).ok);
  host.createMode = "normal";
  const made = await createAccount(host, locks, b, "PMS", clock);
  assert.ok(made.ok);
  const offered = { accountQuestion: { offered: [{ account: made.account, kind: "empty" }], notOffered: [] } } as never;
  assert.equal(reconcileCreate(locks, a, offered, 1), "PMS", "still pending");
  assert.deepEqual(await createAccount(host, locks, a, "PMS", clock), { ok: false, reason: "pending", name: "PMS" });
  assert.equal(host.calls.filter((c) => c === "createAccount").length, 2, "A's first and B's only");
  assert.equal(createPending(locks, a), true);
});

// ---------------------------------------------------------------------------------------------------
// C3, C4: the hold's timing

test("C3: the picker's read of an unreadable record starts its ten minutes", async () => {
  const w = world();
  const acct = w.host.addAccount({ name: "Made-up other" });
  w.host.storage.set(accountKey(acct.id), "{not a record");
  // The first run's picker reads every listed account's record.
  await firstRunState(w.deps, statementOf(S01));
  w.clock.advance(IMPORT_SETTLED_MS);
  assert.deepEqual(await forgetAccount(w.deps, acct.id), { kind: "forgotten" }, "ten minutes since the picker saw it");
});

test("C3: the listing guard's read of a marked record starts its hold", async () => {
  const { w, accountId } = await lateS03();
  const r = restart(w);
  const { changeBlock } = await import("../src/host/index.ts");
  // A listing no asset is recorded for: the guard reads every account's record, the marked one too.
  const unbound = { symbol: "EXTEXA", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" };
  assert.equal(await changeBlock(r.host, unbound, r.deps), "open-batch");
  r.clock.advance(IMPORT_SETTLED_MS);
  const screen = await evaluateDrop(r.deps, accountId, statementOf(S03));
  assert.equal(screen.blockers.some((b) => b.code === "import-pending"), false, "ten minutes since the guard read the mark");
});

test("C4: a hold that ends while the evaluation reads asset profiles doesn't refuse it", async () => {
  const { w, accountId } = await lateS03();
  const r = restart(w);
  let advanced = false;
  w.host.hooks.push((e) => {
    if (e.name === "assetProfile" && e.phase === "before" && !advanced) {
      advanced = true;
      r.clock.advance(IMPORT_SETTLED_MS);
    }
  });
  const screen = await evaluateDrop(r.deps, accountId, statementOf(S03));
  assert.ok(advanced);
  assert.equal(screen.blockers.some((b) => b.code === "import-pending"), false);
});

// ---------------------------------------------------------------------------------------------------
// C6: the period gate before the first run

test("C6: an out-of-range drop's first run makes no call to Wealthfolio", async () => {
  const w = world();
  const st = statementOf(S01);
  const out = { ...st, period: { from: "2100-01-01", to: "2100-01-05" } };
  const state = await firstRunState(w.deps, out as never);
  assert.equal(state.outOfRange, true);
  assert.deepEqual(w.host.calls, []);
  assert.equal(w.host.storage.size, 0, "not even the salt");
});

// ---------------------------------------------------------------------------------------------------
// C7–C10, C12: the survivors

test("C7 (TODAY-UTC): today is Wealthfolio's zone's: 19:00 UTC on 18 November is already the 19th in Kolkata", async () => {
  const clock = fakeClock(Date.parse("2026-11-18T19:00:00Z"));
  const host = new FakeHost();
  host.loadExchangeTable = async () => EXCHANGE_ASSET;
  host.timezoneSetting = TZ;
  host.tickers = TICKERS.map((t) => ({ ...t, result: { ...t.result } }));
  host.now = () => clock.now();
  const w: World = { host, clock, deps: { host, clock, random: fakeRandom(), locks: new KeyedQueue(), holds: new PendingHolds() } };
  const accountId = await answerFirstRun(w, statementOf(S01));
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(screen.analysis!.plan.some((p) => p.localDate === "2026-11-19"), "a row on the 19th");
  assert.deepEqual(screen.blockers.filter((b) => b.code === "future-dated"), []);
});

test("C8 (FORGET-POSTED-ONLY): an add-on draft left on the account stops Forget, which changes nothing", async () => {
  const { w, accountId } = await afterS01();
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  w.host.addForeignRow(accountId, { sourceRecordId: `addon:${ADDON_ID}:made-up-draft`, status: "DRAFT" });
  const before = w.host.snapshot();
  assert.deepEqual(await forgetAccount(w.deps, accountId), { kind: "activities-remain", count: 1 });
  assert.equal(w.host.snapshot(), before);
});

test("C9 (UTF8-ASSET-ID): a 31-character asset ID of two-byte characters (62 bytes) makes the record unreadable, and Forget deletes only it", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  const record: AccountRecord = {
    fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: digestOf([], "2026-11-19"), intervalDates: ["2026-11-16"],
    batch: { from: "2026-11-20", to: "2026-11-25", planHash: "c".repeat(64), submittedAt: 5, submissionId: "s".repeat(64), settled: true, assets: { [IND]: "é".repeat(31) } },
  };
  host.storage.set(accountKey(acct.id), serializeRecord(record));
  host.storage.set(intervalKey(acct.id, "g", "2026-11-16"), '["1","1"]');
  assert.equal((await readRecord(host, acct.id)).kind, "unreadable");
  const clock = fakeClock(0);
  const deps = { host, clock, random: fakeRandom(), locks: new KeyedQueue(), holds: new PendingHolds() };
  assert.equal((await forgetAccount(deps, acct.id)).kind, "import-pending");
  clock.advance(IMPORT_SETTLED_MS);
  assert.deepEqual(await forgetAccount(deps, acct.id), { kind: "forgotten" });
  assert.equal(host.storage.has(intervalKey(acct.id, "g", "2026-11-16")), true, "the keys it names aren't trusted");
});

test("C10 (CASH-FALLBACK-CURRENCY): a cash row with an empty instrument currency takes its local currency", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  w.host.hooks.push((e) => {
    if (e.name !== "holdings" || e.phase !== "after") return;
    for (const h of e.result as { holdingType: string; instrument: { currency: string } }[]) if (h.holdingType === "cash") h.instrument.currency = "";
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
});

test("C12 (CHECK-UNSENT-EXTERNAL): an unsolicited external flag on a returned deposit is ignored, and not sent", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  w.host.tamperCheck = (rows) => rows.map((r) => (r.activityType === "DEPOSIT" ? { ...r, isExternal: true } : r));
  let sent: Record<string, unknown>[] = [];
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "before") sent = e.args[0] as Record<string, unknown>[];
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  const deposits = sent.filter((r) => r.activityType === "DEPOSIT");
  assert.ok(deposits.length > 0);
  assert.ok(deposits.every((r) => !("isExternal" in r)));
});

// ---------------------------------------------------------------------------------------------------
// C11, C16

test("C11: an interval key the run wrote, deleted or changed before the checkpoint (a release in another tab), stops the checkpoint", async () => {
  for (const what of ["deleted", "changed"] as const) {
    const { w, accountId } = await afterS01();
    const to = recordOf(w, accountId)!.to;
    const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
    const last = Object.keys(screen.analysis!.intervals).sort().at(-1)!;
    const key = intervalKey(accountId, recordOf(w, accountId)!.generation, last);
    probe.group = (name) => {
      if (name !== "checkpoint") return;
      if (what === "deleted") w.host.storage.delete(key);
      else w.host.storage.set(key, '["0","0.01"]');
    };
    let o;
    try {
      o = await importDrop(w.deps, screen);
    } finally {
      probe.group = undefined;
    }
    assert.equal(o.kind, "failed", what);
    assert.equal(recordOf(w, accountId)!.to, to, `${what}: not published`);
  }
});

test("C16: the fake leaves out cash dust, a balance that rounds to zero at 8 places, as 3.13.1 does", async () => {
  for (const [amount, shown] of [["0.000000005", false], ["0.000000006", true]] as const) {
    const host = new FakeHost();
    const a = host.addAccount();
    host.addForeignRow(a.id, { activityType: "DEPOSIT", amount, date: "2026-11-16T03:30:00+00:00" });
    host.recalculate(a.id);
    assert.equal((await host.holdings(a.id)).some((h) => h.holdingType === "cash"), shown, amount);
  }
});

test("C1: an asset priced by the market that appears for a trade going out without one, before the final checkImport: nothing sent", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const ind = (await readListing(w.host, IND))!;
  let checks = 0;
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "before" && ++checks === 2) w.host.addAsset({ symbol: ind.symbol, name: "MADE-UP NEW" });
  });
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "asset-appeared", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
});

test("C3: a release's read of a marked record starts its hold, though it refuses the release", async () => {
  const { w, accountId } = await lateS03();
  const r = restart(w);
  const { releaseBatch } = await import("../src/host/index.ts");
  assert.equal((await releaseBatch(r.deps, accountId)).kind, "submitted");
  r.clock.advance(IMPORT_SETTLED_MS);
  const screen = await evaluateDrop(r.deps, accountId, statementOf(S03));
  assert.equal(screen.blockers.some((b) => b.code === "import-pending"), false, "ten minutes since the release read the mark");
});
