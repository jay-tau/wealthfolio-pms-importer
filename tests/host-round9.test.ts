// Step 7, round 9 review: a test for each fix, each failing before it. Made-up accounts, listings
// and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, digestOf, intervalKey, serializeRecord } from "../src/core/index.ts";
import { FakeHost, fakeClock, fakeRandom } from "../src/host/fake.ts";
import {
  IMPORT_SETTLED_MS, KeyedQueue, PendingHolds, clientKey, createAccount, evaluateDrop, firstRunState, forgetAccount, importDrop, readListing, readRecord,
} from "../src/host/index.ts";
import type { CheckedRow, ImportRow } from "../src/host/port.ts";
import { probe } from "../src/host/probe.ts";
import { IND, TZ, type World, answerFirstRun, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];

const imports = (w: World, base: number) => w.host.calls.slice(base).filter((c) => c === "importActivities").length;
const importFx = (h: FakeHost) => h.fxWrites.filter((x) => x.by === "import");
const checkOnly = (r: { sourceRecordId?: unknown }) => String(r.sourceRecordId ?? "").startsWith("check-only:");
const isTrade = (r: object) => ["BUY", "SELL"].includes(String((r as { activityType?: unknown }).activityType));

/** S01's first import, with an existing asset for IND's listing that no activity is on yet. */
async function withUnusedAsset() {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const listing = (await readListing(w.host, IND))!;
  const asset = w.host.addAsset({ symbol: listing.symbol, name: "MADE-UP INDUSTRIES" });
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(screen.importable);
  return { w, accountId, asset, screen };
}
/** Changes the reply to the import's final checkImport (its second: the first is the plan's). */
function tamperFinalCheck(w: World, change: (r: CheckedRow) => CheckedRow) {
  let checks = 0;
  w.host.tamperCheck = (rows) => (++checks === 2 ? rows.map(change) : rows);
}
/** S01 imported, S03 evaluated: its trades go out on the assets S01 recorded. */
async function nextDrop() {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.ok(screen.importable);
  return { w, accountId, screen };
}

// ---------------------------------------------------------------------------------------------------
// C1, C10: the by-ID copy's own quote mode; check-only IDs never reach a host error

test("C1: a by-ID copy that comes back MANUAL, or with no quote mode, while its resolving copy says MARKET, stops the import", async () => {
  for (const [mode, code] of [["MANUAL", "asset-manual"], [null, "check-import-asset"]] as const) {
    const { w, accountId, screen } = await withUnusedAsset();
    tamperFinalCheck(w, (r) => (checkOnly(r) && isTrade(r) ? { ...r, quoteMode: mode } : r));
    const base = w.host.calls.length;
    const o = await importDrop(w.deps, screen);
    assert.ok(o.kind === "failed" && o.error.code === code, `${mode}: ${JSON.stringify(o)}`);
    assert.equal(imports(w, base), 0, String(mode));
    assert.equal(w.host.quotes.length, 0);
    const trades = w.host.addonRows(accountId);
    assert.equal(trades.length, 0);
    assert.ok(o.kind === "failed" && (o.error.where.recordIds ?? []).every((id) => !id.startsWith("check-only:")), "trade hashes, not check-only IDs");
  }
});

test("C10: a check-only row's failure names the trade it stands for, or the cash row by a fixed label, never a check-only ID", async () => {
  for (const what of ["by-ID copy", "cash row"] as const) {
    const { w, screen } = await withUnusedAsset();
    let byIdOf: string | undefined;
    w.host.hooks.push((e) => {
      if (e.name !== "checkImport" || e.phase !== "before") return;
      const rows = e.args[0] as ImportRow[];
      const byId = rows.find((r) => checkOnly(r) && isTrade(r));
      // The trade a by-ID copy stands for: the one with its asset among the resolving copies' date.
      if (byId) byIdOf = rows.find((r) => !checkOnly(r) && isTrade(r) && r.date === byId.date && r.quantity === byId.quantity)?.sourceRecordId;
    });
    tamperFinalCheck(w, (r) => {
      if (what === "by-ID copy" && checkOnly(r) && isTrade(r)) return { ...r, isValid: false, errors: { symbol: ["made-up"] } };
      if (what === "cash row" && checkOnly(r) && r.activityType === "DEPOSIT") return { ...r, isValid: false, errors: { currency: ["made-up"] } };
      return r;
    });
    const o = await importDrop(w.deps, screen);
    assert.ok(o.kind === "failed" && o.error.code === "check-import-invalid", `${what}: ${JSON.stringify(o)}`);
    if (o.kind !== "failed") continue;
    const ids = o.error.where.recordIds ?? [];
    assert.ok(ids.every((id) => !id.startsWith("check-only:")), what);
    if (what === "by-ID copy") {
      assert.ok(byIdOf && ids.includes(byIdOf), "the trade's own hash");
      assert.equal(o.error.where.field, undefined);
    } else {
      assert.deepEqual(ids, []);
      assert.equal(o.error.where.field, "final check cash row");
    }
  }
});

test("C10: a check-only row that comes back changed is named by its trade, or the cash row by its label", async () => {
  for (const what of ["by-ID copy", "cash row"] as const) {
    const { w, screen } = await withUnusedAsset();
    tamperFinalCheck(w, (r) => {
      if (what === "by-ID copy" && checkOnly(r) && isTrade(r)) return { ...r, symbol: "EXOTHER" };
      if (what === "cash row" && checkOnly(r) && r.activityType === "DEPOSIT") return { ...r, activityType: "CREDIT" };
      return r;
    });
    const o = await importDrop(w.deps, screen);
    assert.ok(o.kind === "failed" && o.error.code === "check-import-changed", `${what}: ${JSON.stringify(o)}`);
    if (o.kind !== "failed") continue;
    const ids = o.error.where.recordIds ?? [];
    assert.ok(ids.every((id) => !id.startsWith("check-only:")), what);
    if (what === "by-ID copy") assert.ok(ids.length > 0);
    else assert.equal(o.error.where.field, "final check cash row");
  }
});

test("C1: an asset switched to manual pricing right before the final check names each trade on it once, though both its copies say MANUAL", async () => {
  const { w, asset, screen } = await withUnusedAsset();
  let checks = 0;
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "before" && ++checks === 2) w.host.assets.find((a) => a.id === asset.id)!.quoteMode = "MANUAL";
  });
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "asset-manual", JSON.stringify(o));
  if (o.kind !== "failed") return;
  const ids = o.error.where.recordIds ?? [];
  assert.equal(new Set(ids).size, ids.length, "each trade once");
  // Every trade going out on it: S01's three EXIND trades.
  const a = screen.analysis!;
  const onIt = a.toSend.map((i) => a.plan[i].row).filter((r) => (r.activityType === "BUY" || r.activityType === "SELL") && r.symbol === asset.symbol).map((r) => r.sourceRecordId);
  assert.equal(onIt.length, 3);
  assert.deepEqual([...ids].sort(), onIt.sort());
});

// ---------------------------------------------------------------------------------------------------
// C6: two planned assets, the later re-quoted

test("C6 (ASSET-LIVE-CURRENCY-FIRST): a later planned asset re-quoted in USD right before the final check stops the import: nothing sent, no FX", async () => {
  const { w, accountId, screen } = await nextDrop();
  let later: string | undefined;
  let first: string | undefined;
  let checks = 0;
  w.host.hooks.push((e) => {
    if (e.name !== "checkImport" || e.phase !== "before" || ++checks !== 2) return;
    const byId = (e.args[0] as ImportRow[]).filter((r) => checkOnly(r) && isTrade(r));
    first = byId[0]?.assetId;
    later = byId.find((r) => r.assetId !== first)?.assetId;
    if (later) w.host.assets.find((a) => a.id === later)!.quoteCcy = "USD";
  });
  const base = w.host.calls.length;
  const rows = w.host.addonRows(accountId).length;
  const o = await importDrop(w.deps, screen);
  assert.ok(first && later && later !== first, "two planned assets");
  assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
  assert.deepEqual(importFx(w.host), []);
  assert.equal(w.host.addonRows(accountId).length, rows);
});

// ---------------------------------------------------------------------------------------------------
// C5, C7: records the add-on can't have written are unreadable, and Forget keeps what they name

/** Forget of an unreadable record: the full hold, then the record alone deleted, the interval kept. */
async function forgetsConservatively(record: AccountRecord, label: string) {
  const host = new FakeHost();
  const acct = host.addAccount();
  host.storage.set(accountKey(acct.id), serializeRecord(record));
  const key = intervalKey(acct.id, "g", "2026-11-16");
  host.storage.set(key, '["1","1"]');
  assert.equal((await readRecord(host, acct.id)).kind, "unreadable", label);
  const clock = fakeClock(Date.parse("2026-11-30T00:00:00Z"));
  const deps = { host, clock, random: fakeRandom(), locks: new KeyedQueue(), holds: new PendingHolds() };
  const first = await forgetAccount(deps, acct.id);
  assert.ok(first.kind === "import-pending" && first.unreadable === true && first.waitMs === IMPORT_SETTLED_MS, `${label}: ${JSON.stringify(first)}`);
  clock.advance(IMPORT_SETTLED_MS - 1);
  assert.equal((await forgetAccount(deps, acct.id)).kind, "import-pending", `${label}: the full ten minutes`);
  clock.advance(1);
  assert.deepEqual(await forgetAccount(deps, acct.id), { kind: "forgotten" }, label);
  assert.equal(host.storage.has(accountKey(acct.id)), false, label);
  assert.equal(host.storage.has(key), true, `${label}: the interval it names is kept`);
}

test("C7 (BAD-ZONE-WITH-BATCH): a record with an open batch and a timezone the runtime doesn't know is unreadable: Forget holds in full and keeps its interval", async () => {
  await forgetsConservatively({
    fingerprint: "a".repeat(64), timezone: "Not/A_Zone", generation: "g", to: "2026-11-19", digest: digestOf([], "2026-11-19"), intervalDates: ["2026-11-16"],
    batch: { from: "2026-11-20", to: "2026-11-21", planHash: "c".repeat(64), submittedAt: Date.parse("2026-11-29T00:00:00Z"), submissionId: "sub-1" },
  }, "a marked batch");
  await forgetsConservatively({
    fingerprint: "a".repeat(64), timezone: "Not/A_Zone", generation: "g", to: "2026-11-19", digest: digestOf([], "2026-11-19"), intervalDates: ["2026-11-16"],
    batch: { from: "2026-11-20", to: "2026-11-21", planHash: "c".repeat(64) },
  }, "a staged batch");
});

test("C5: a submitted mark on a batch inside committed history is unreadable (step 3 never marks one), and Forget keeps its interval", async () => {
  const record: AccountRecord = {
    fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: digestOf([], "2026-11-19"), intervalDates: ["2026-11-16"],
    batch: { from: "2026-11-17", to: "2026-11-19", planHash: "c".repeat(64), submittedAt: Date.parse("2026-11-29T00:00:00Z"), submissionId: "sub-1", settled: true },
  };
  await forgetsConservatively(record, "a settled mark");
  const { settled: _s, ...unsettled } = record.batch!;
  await forgetsConservatively({ ...record, batch: unsettled }, "an unsettled mark");
  // Staged, never marked (a re-drop of committed history): readable.
  const host = new FakeHost();
  const acct = host.addAccount();
  const { submittedAt: _m, submissionId: _i, settled: _t, ...staged } = record.batch!;
  host.storage.set(accountKey(acct.id), serializeRecord({ ...record, batch: staged }));
  assert.equal((await readRecord(host, acct.id)).kind, "ok");
});

// ---------------------------------------------------------------------------------------------------
// C8, agy 1: the fake prepares every row before setting duplicates apart

const row = (accountId: string, over: Record<string, unknown>) => ({
  accountId, activityType: "BUY", date: "2026-11-16T04:00:00Z", symbol: "EXIND", exchangeMic: "XNSE", instrumentType: "EQUITY", quantity: "1", unitPrice: "10",
  amount: "10", fee: "0", tax: "0", currency: "INR", quoteCcy: "INR", isDraft: false, isValid: true, sourceRecordId: "made-up-1", ...over,
}) as unknown as ImportRow;

test("C8: an import of duplicates only still reactivates, quotes and registers FX, as 3.14.0's preparation does", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const asset = host.addAsset({ symbol: "EXIND", quoteMode: "MANUAL" });
  const rows = [row(a.id, { assetId: asset.id }), row(a.id, { activityType: "DEPOSIT", symbol: "", amount: "5", currency: "USD", sourceRecordId: "made-up-2" })];
  await host.importActivities(rows);
  assert.equal(host.rows.length, 2);
  host.quotes = [];
  host.fxWrites = [];
  host.assets = host.assets.filter((x) => x.instrumentType !== "FX");
  asset.isActive = false;
  const r = await host.importActivities(rows);
  assert.equal(r.summary?.imported, 0, "duplicates only");
  assert.equal(host.rows.length, 2);
  assert.equal(asset.isActive, true);
  assert.equal(host.quotes.length, 1);
  assert.deepEqual(host.fxWrites, [{ by: "import", from: "USD", to: "INR" }]);
});

test("agy 1: a cash row in another currency than the account's registers the pair, with no trade at all", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  await host.importActivities([row(a.id, { activityType: "DEPOSIT", symbol: "", amount: "5", currency: "EUR" })]);
  assert.deepEqual(host.fxWrites, [{ by: "import", from: "EUR", to: "INR" }]);
});

// ---------------------------------------------------------------------------------------------------
// C9: the fake's lookup order

test("C9: import puts a trade on what its instrument finds, the upper-cased key before a case-insensitive match, whatever ID was sent", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const lower = host.addAsset({ symbol: "exind" });
  // Only the lower-case (migrated) asset: found case-insensitively.
  await host.importActivities([row(a.id, { symbol: "exind", sourceRecordId: "made-up-1" })]);
  assert.equal(host.rows.at(-1)!.assetId, lower.id);
  const upper = host.addAsset({ symbol: "EXIND" });
  // An upper-case twin: its key wins over the sent ID of the lower-case one.
  await host.importActivities([row(a.id, { symbol: "exind", assetId: lower.id, sourceRecordId: "made-up-2" })]);
  assert.equal(host.rows.at(-1)!.assetId, upper.id);
  const [checked] = await host.checkImport([row(a.id, { symbol: "exind", sourceRecordId: "made-up-3" })]);
  assert.equal(checked.assetId, upper.id, "checkImport's lookup the same");
});

// ---------------------------------------------------------------------------------------------------
// C2: Create's own FX pair

test("C2: the fake registers an account currency's pair with the base at create, before the account, and keeps it when the create fails", async () => {
  for (const mode of ["normal", "reject"] as const) {
    const host = new FakeHost();
    host.baseCurrency = "USD";
    host.createMode = mode;
    const made = await createAccount(host, new KeyedQueue(), "f".repeat(64), "PMS", { monotonic: () => 0 });
    assert.equal(made.ok, mode === "normal", mode);
    assert.deepEqual(host.fxWrites, [{ by: "createAccount", from: "INR", to: "USD" }], mode);
    assert.equal(host.accounts.length, mode === "normal" ? 1 : 0);
  }
  const host = new FakeHost();
  await createAccount(host, new KeyedQueue(), "f".repeat(64), "PMS", { monotonic: () => 0 });
  assert.deepEqual(host.fxWrites, [], "an INR base: no pair");
});

// ---------------------------------------------------------------------------------------------------
// C3: Create and an old choice usable again

/** A client whose saved choice is an empty account another client's unsubmitted batch sits on. */
async function blockedChoice() {
  const w = world();
  const state = await firstRunState(w.deps, statementOf(S01));
  const old = w.host.addAccount({ name: "Made-up old" });
  w.host.storage.set(clientKey(state.fingerprint), old.id);
  w.host.storage.set(accountKey(old.id), serializeRecord({
    fingerprint: "e".repeat(64), timezone: TZ, generation: "other-client", to: null, digest: digestOf([], null), intervalDates: [],
    batch: { from: "2026-11-01", to: "2026-11-30", planHash: "e".repeat(64) },
  }));
  assert.equal((await firstRunState(w.deps, statementOf(S01))).account, undefined, "not usable");
  return { w, fp: state.fingerprint, old };
}

test("C3: the other client releasing its batch on the old choice before Create is sent stops Create: nothing made", async () => {
  const { w, fp, old } = await blockedChoice();
  probe.group = (name) => {
    if (name === "create") w.host.storage.delete(accountKey(old.id));
  };
  let r;
  try {
    r = await createAccount(w.host, w.deps.locks, fp, "PMS", w.clock, w.deps);
  } finally {
    probe.group = undefined;
  }
  assert.deepEqual(r, { ok: false, reason: "changed" });
  assert.equal(w.host.calls.includes("createAccount"), false);
  assert.equal(w.host.storage.get(clientKey(fp)), old.id);
});

test("C3: the old choice usable again after Create was sent isn't replaced: the new account is offered to pick", async () => {
  const { w, fp, old } = await blockedChoice();
  probe.group = (name) => {
    if (name === "remember") w.host.storage.delete(accountKey(old.id));
  };
  let r;
  try {
    r = await createAccount(w.host, w.deps.locks, fp, "PMS", w.clock, w.deps);
  } finally {
    probe.group = undefined;
  }
  assert.ok(!r.ok && r.reason === "not-remembered", JSON.stringify(r));
  assert.equal(w.host.storage.get(clientKey(fp)), old.id);
  assert.ok(w.host.accounts.some((a) => a.name === "PMS"));
});
