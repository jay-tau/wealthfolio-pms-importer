// Step 7, round 7 review: a test for each fix, each failing before it. Made-up accounts, listings
// and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, digestOf, parseRecord, serializeRecord } from "../src/core/index.ts";
import { FakeHost, fakeClock, fakeRandom } from "../src/host/fake.ts";
import {
  IMPORT_SETTLED_MS, KeyedQueue, PendingHolds, assetOwnerKey, chooseAccount, clientKey, evaluateDrop, firstRunState, forgetAccount, holdingsMatch, importDrop, listingKey,
  parseAccounting, readListing, rustDecimalFromStr, serializeListing,
} from "../src/host/index.ts";
import type { ImportRow } from "../src/host/port.ts";
import { probe } from "../src/host/probe.ts";
import { Decimal } from "../src/wealthspectrum/decimal.ts";
import { IND, TZ, type World, answerFirstRun, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];

/** A made-up ISIN no drop here trades. */
const OUTSIDE = "INE000V01018";
const imports = (w: World, base: number) => w.host.calls.slice(base).filter((c) => c === "importActivities").length;
const fingerprintOf = (w: World) => [...w.host.storage.keys()].find((k) => k.startsWith("client:"))!.slice("client:".length);

/**
 * S01's first import, with an existing asset for IND's listing that no activity is on yet: IND's
 * trades go out on it, and it can still be deleted or changed in Wealthfolio.
 */
async function withUnusedAsset() {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const listing = (await readListing(w.host, IND))!;
  const asset = w.host.addAsset({ symbol: listing.symbol, name: "MADE-UP INDUSTRIES" });
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(screen.importable);
  return { w, accountId, asset, screen };
}
/** Runs `change` right before the import's final checkImport (its second: the first is the plan's). */
function beforeFinalCheck(w: World, change: (rows: readonly ImportRow[]) => void) {
  let checks = 0;
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "before" && ++checks === 2) change(e.args[0] as ImportRow[]);
  });
}

// ---------------------------------------------------------------------------------------------------
// C1, C2: the final checkImport, a check-only copy without asset IDs or quote currency

test("C1 (as round 8 has it): the final checkImport sends each trade without its asset ID, quote currency kept, each planned asset again by its ID, and a cash row", async () => {
  const { w, accountId, screen } = await withUnusedAsset();
  let seen: readonly ImportRow[] = [];
  beforeFinalCheck(w, (rows) => (seen = rows));
  assert.equal((await importDrop(w.deps, screen)).kind, "imported");
  const trade = (r: ImportRow) => r.activityType === "BUY" || r.activityType === "SELL";
  const resolving = seen.filter((r) => trade(r) && !("assetId" in r));
  const byAsset = seen.filter((r) => trade(r) && "assetId" in r);
  assert.ok(resolving.length > 0 && resolving.every((r) => r.quoteCcy === "INR" && r.currency === "INR"));
  assert.ok(byAsset.length > 0 && byAsset.every((r) => r.quoteCcy === "INR" && (r.currency as string) === "" && r.sourceRecordId.startsWith("check-only:")));
  assert.deepEqual(seen.filter((r) => !trade(r)).map((r) => [r.activityType, r.currency]), [["DEPOSIT", ""]]);
  assert.deepEqual(w.host.providerRequests, []);
  assert.ok(w.host.rows.filter((r) => r.accountId === accountId).length > 0);
});

test("C1: the trades' asset deleted right before the final checkImport: nothing sent, no asset made", async () => {
  const { w, asset, screen } = await withUnusedAsset();
  beforeFinalCheck(w, () => w.host.deleteAsset(asset.id));
  const base = w.host.calls.length;
  const assets = w.host.assets.length;
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
  assert.equal(w.host.assets.length, assets - 1, "only the deletion");
});

test("C1: the trades' asset deleted and a manually priced one made in its place: nothing sent, no quote", async () => {
  const { w, asset, screen } = await withUnusedAsset();
  beforeFinalCheck(w, () => {
    w.host.deleteAsset(asset.id);
    w.host.addAsset({ symbol: asset.symbol, name: "MADE-UP REPLACEMENT", quoteMode: "MANUAL" });
  });
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "asset-manual", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
  assert.equal(w.host.quotes.length, 0);
});

test("C2: the trades' asset re-quoted in USD right before the final checkImport: nothing sent, no FX asset", async () => {
  const { w, accountId, asset, screen } = await withUnusedAsset();
  beforeFinalCheck(w, () => {
    w.host.assets.find((a) => a.id === asset.id)!.quoteCcy = "USD";
  });
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
  assert.equal(w.host.assets.some((a) => a.instrumentType === "FX"), false);
  assert.equal(w.host.rows.filter((r) => r.accountId === accountId).length, 0);
});

test("C2: the fake makes the FX asset 3.13.1 makes for a trade on an asset quoted in another currency, and keeps it", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const asset = host.addAsset({ symbol: "EXUSD", quoteCcy: "USD" });
  const row = {
    accountId: a.id, activityType: "BUY", date: "2026-11-16T04:00:00Z", quantity: "1", unitPrice: "10", amount: "10", currency: "INR", assetId: asset.id, symbol: "EXUSD",
    exchangeMic: "XNSE", instrumentType: "EQUITY", quoteCcy: "USD", isDraft: false, isValid: true, sourceRecordId: "made-up-1",
  } as unknown as ImportRow;
  await host.importActivities([row]);
  await host.importActivities([{ ...row, sourceRecordId: "made-up-2" }]);
  assert.deepEqual(host.assets.filter((x) => x.instrumentType === "FX").map((x) => [x.symbol, x.quoteCcy]), [["USD", "INR"]], "one, kept");
});

test("C1: the fake's checkImport reports no quote mode for a sent asset ID whose asset is gone, and echoes the ID", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const row = {
    accountId: a.id, activityType: "BUY", date: "2026-11-16T04:00:00Z", quantity: "1", unitPrice: "10", amount: "10", currency: "INR", assetId: "asset-9999", symbol: "EXIND",
    exchangeMic: "XNSE", instrumentType: "EQUITY", isDraft: false, isValid: true, sourceRecordId: "made-up-1",
  } as unknown as ImportRow;
  const [checked] = await host.checkImport([row]);
  assert.equal(checked.quoteMode, null);
  assert.equal(checked.assetId, "asset-9999");
});

test("C1: the trades' asset deleted and a market-priced one made in its place: the copy resolves to the new one, and nothing is sent", async () => {
  const { w, asset, screen } = await withUnusedAsset();
  beforeFinalCheck(w, () => {
    w.host.deleteAsset(asset.id);
    w.host.addAsset({ symbol: asset.symbol, name: "MADE-UP REPLACEMENT" });
  });
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
});

test("C1: a trade's asset the final checkImport reports with no quote mode, or one other than MARKET, stops the import", async () => {
  for (const mode of [null, "PROVIDER"]) {
    const { w, screen } = await withUnusedAsset();
    let checks = 0;
    w.host.tamperCheck = (rows) => (++checks === 2 ? rows.map((r) => (r.activityType === "BUY" && r.assetId ? { ...r, quoteMode: mode } : r)) : rows);
    const base = w.host.calls.length;
    const o = await importDrop(w.deps, screen);
    assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", `${mode}: ${JSON.stringify(o)}`);
    assert.equal(imports(w, base), 0);
  }
});

test("C1: an ISIN outside the drop claiming the trades' asset while the final guard runs stops the import before anything is sent", async () => {
  const { w, asset, screen } = await withUnusedAsset();
  // Its mapping isn't one step 1 read (OUTSIDE is traded by no drop here): only the guard's owner reads can see it.
  probe.group = (name) => {
    if (name !== "import") return;
    w.host.storage.set(listingKey(OUTSIDE), serializeListing({ symbol: "EXOUT", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: asset.id }));
    w.host.storage.set(assetOwnerKey(asset.id), OUTSIDE);
  };
  const base = w.host.calls.length;
  let o;
  try {
    o = await importDrop(w.deps, screen);
  } finally {
    probe.group = undefined;
  }
  assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
});

// ---------------------------------------------------------------------------------------------------
// C3: a stale picker

test("C3: a pick isn't saved over another account this client can use, saved meanwhile in another tab", async () => {
  const w = world();
  const state = await firstRunState(w.deps, statementOf(S01));
  const mine = w.host.addAccount({ name: "Made-up first" });
  const theirs = w.host.addAccount({ name: "Made-up second" });
  // The other tab: its own lock queue.
  assert.ok((await chooseAccount(w.host, new KeyedQueue(), state.fingerprint, theirs.id)).ok);
  assert.deepEqual(await chooseAccount(w.host, w.deps.locks, state.fingerprint, mine.id, w.deps), { ok: false, reason: "chosen-elsewhere" });
  assert.equal(w.host.storage.get(clientKey(state.fingerprint)), theirs.id);
});

test("C3: a saved choice this client can't use any more (its account gone) is replaced", async () => {
  const w = world();
  const state = await firstRunState(w.deps, statementOf(S01));
  const mine = w.host.addAccount({ name: "Made-up first" });
  const gone = w.host.addAccount({ name: "Made-up gone" });
  w.host.storage.set(clientKey(state.fingerprint), gone.id);
  w.host.accounts = w.host.accounts.filter((a) => a.id !== gone.id);
  const r = await chooseAccount(w.host, w.deps.locks, state.fingerprint, mine.id, w.deps);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(w.host.storage.get(clientKey(state.fingerprint)), mine.id);
});

test("C3: an evaluation for an account the statements' saved choice doesn't name, or with no saved choice, is refused", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const key = clientKey(fingerprintOf(w));
  const other = w.host.addAccount({ name: "Made-up other" });
  w.host.storage.set(key, other.id);
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(screen.blockers.some((b) => b.code === "chosen-elsewhere"));
  assert.equal(screen.importable, false);
  // No saved choice at all (no Wealthfolio path clears one; storage edited by hand).
  w.host.storage.delete(key);
  assert.ok((await evaluateDrop(w.deps, accountId, statementOf(S01))).blockers.some((b) => b.code === "chosen-elsewhere"));
  w.host.storage.set(key, accountId);
  assert.equal((await evaluateDrop(w.deps, accountId, statementOf(S01))).blockers.some((b) => b.code === "chosen-elsewhere"), false);
});

test("C3: a choice another tab saves while a pick checks the saved one it found unusable isn't overwritten", async () => {
  const w = world();
  const state = await firstRunState(w.deps, statementOf(S01));
  const key = clientKey(state.fingerprint);
  const mine = w.host.addAccount({ name: "Made-up first" });
  const theirs = w.host.addAccount({ name: "Made-up second" });
  // A saved choice naming an account that's gone: replaceable.
  w.host.storage.set(key, "acct-9999");
  let reads = 0;
  w.host.hooks.push((e) => {
    // The pick reads the saved choice, then judges it (its own read of it, the accounts, the
    // record): another tab saves its pick after that read.
    if (e.name === "storageGet" && e.phase === "after" && e.args[0] === key && ++reads === 2) w.host.storage.set(key, theirs.id);
  });
  assert.deepEqual(await chooseAccount(w.host, w.deps.locks, state.fingerprint, mine.id, w.deps), { ok: false, reason: "changed" });
  assert.equal(w.host.storage.get(key), theirs.id);
});

test("C3: another tab choosing another account for the statements while the final guard runs stops the import", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const other = w.host.addAccount({ name: "Made-up other" });
  const key = clientKey(fingerprintOf(w));
  probe.group = (name) => {
    if (name === "import") w.host.storage.set(key, other.id);
  };
  const base = w.host.calls.length;
  let o;
  try {
    o = await importDrop(w.deps, screen);
  } finally {
    probe.group = undefined;
  }
  assert.ok(o.kind === "failed" && o.error.code === "choice-changed", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
});

// ---------------------------------------------------------------------------------------------------
// C4: the accounting enums, externally tagged

test("C4: accounting enums in serde's externally tagged form are read as 3.13.1 reads them", () => {
  const meta = (a: object) => JSON.stringify({ accounting: a });
  const defaults = { ok: true, costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null };
  assert.deepEqual(parseAccounting(meta({ costBasisMethod: { FIFO: null } })), defaults);
  assert.deepEqual(parseAccounting(meta({ cost_basis_method: { LIFO: null } })), { ...defaults, costBasisMethod: "LIFO" });
  assert.deepEqual(parseAccounting(meta({ costBasisProfile: { CANADA_ACB: null } })), { ...defaults, costBasisProfile: "CANADA_ACB" });
  assert.deepEqual(parseAccounting(meta({ pooling_scope: { PORTFOLIO: null } })), { ...defaults, poolingScope: "PORTFOLIO" });
  assert.deepEqual(parseAccounting(meta({ lotSelectionStrategy: { SPECIFIC_ID: null } })), { ...defaults, lotSelectionStrategy: "SPECIFIC_ID" });
  // serde_json's Value keeps a duplicate key's last value: one key.
  assert.deepEqual(parseAccounting('{"accounting":{"costBasisMethod":{"FIFO":null,"FIFO":null}}}'), defaults);
  for (const v of [{ FIFO: 1 }, { FIFO: {} }, { FIFO: [] }, { FIFO: false }, { FIFO: "" }, {}, { FIFO: null, LIFO: null }, { fifo: null }, { Fifo: null }, { " FIFO": null }, ["FIFO"], { NONE: null }]) {
    assert.deepEqual(parseAccounting(meta({ costBasisMethod: v })), { ok: false }, JSON.stringify(v));
  }
});

test("C4: an empty account whose meta names FIFO in the tagged form is offered; one naming LIFO so isn't", async () => {
  const w = world();
  const fifo = w.host.addAccount({ name: "Made-up tagged FIFO", meta: JSON.stringify({ accounting: { costBasisMethod: { FIFO: null } } }) });
  const lifo = w.host.addAccount({ name: "Made-up tagged LIFO", meta: JSON.stringify({ accounting: { costBasisMethod: { LIFO: null } } }) });
  const state = await firstRunState(w.deps, statementOf(S01));
  const q = state.accountQuestion!;
  assert.ok(q.offered.some((o) => o.account.id === fifo.id));
  assert.ok(q.notOffered.some((o) => o.account.id === lifo.id));
});

// ---------------------------------------------------------------------------------------------------
// C7: the cash row's currency

test("C7: a cash row's currency falls back to its local currency only when its instrument's is absent, null or empty", () => {
  const expected = { cash: Decimal.parse("100"), securities: new Map() };
  const cash = (over: Record<string, unknown>) => [{ holdingType: "cash", quantity: 100, localCurrency: "INR", ...over }];
  for (const instrument of [undefined, null, {}, { currency: null }, { currency: "" }, { currency: "INR" }]) {
    assert.equal(holdingsMatch(cash(instrument === undefined ? {} : { instrument }), expected), true, JSON.stringify(instrument));
  }
  for (const instrument of [{ currency: 42 }, { currency: false }, { currency: ["INR"] }, { currency: "USD" }, "INR", 7]) {
    assert.equal(holdingsMatch(cash({ instrument }), expected), false, JSON.stringify(instrument));
  }
});

test("C7: a cash row whose instrument currency is a number isn't taken as INR: the import isn't confirmed", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  let changed = 0;
  w.host.hooks.push((e) => {
    if (e.name !== "holdings" || e.phase !== "after") return;
    for (const h of e.result as { holdingType: string; instrument: { currency: unknown } }[]) {
      if (h.holdingType !== "cash") continue;
      h.instrument.currency = 42;
      changed++;
    }
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(changed > 0, "a cash row's currency was made a number");
  // The rows went in; the holdings never match, so the wait runs out and nothing is published.
  assert.ok(o.kind === "failed" && o.stage === "wait" && o.error.code === "holdings-timeout", JSON.stringify(o));
  const r = parseRecord(w.host.storage.get(accountKey(accountId))!);
  assert.ok(r !== undefined && r.to === null && r.batch !== undefined, "no checkpoint: the batch stays open");
});

// ---------------------------------------------------------------------------------------------------
// C8: each end of the period alone outside the dates the add-on handles

test("C8 (FIRST-RUN-FROM-GATE, FIRST-RUN-TO-GATE): either end alone out of range: no call to Wealthfolio, from the first run or the evaluation", async () => {
  for (const period of [{ from: "1989-12-31", to: "2026-11-19" }, { from: "2026-11-16", to: "2100-01-01" }]) {
    const w = world();
    const st = { ...statementOf(S01), period };
    const state = await firstRunState(w.deps, st as never);
    assert.equal(state.outOfRange, true, JSON.stringify(period));
    const screen = await evaluateDrop(w.deps, "acct-0001", st as never);
    assert.equal(screen.importable, false);
    assert.deepEqual(w.host.calls, [], JSON.stringify(period));
    assert.equal(w.host.storage.size, 0);
  }
});

// ---------------------------------------------------------------------------------------------------
// C9: an empty returned asset ID on a trade

test("C9 (CHECK-IMPORT-EMPTY-ASSET): a BUY checkImport returns with an empty asset ID goes out unresolved, without the field", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  w.host.tamperCheck = (rows) => rows.map((r) => (r.activityType === "BUY" && (r.assetId === undefined || r.assetId === null) ? { ...r, assetId: "" } : r));
  let sent: Record<string, unknown>[] = [];
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "before") sent = e.args[0] as Record<string, unknown>[];
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  const buys = sent.filter((r) => r.activityType === "BUY");
  assert.ok(buys.length > 0);
  assert.ok(buys.every((r) => !("assetId" in r)));
});

// ---------------------------------------------------------------------------------------------------
// C10: holds started by reads that compare the record's text

test("C10: Forget's re-read of the record starts a mark's hold: ten minutes after it saw the mark, a retry goes ahead", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  const clock = fakeClock(Date.parse("2026-11-20T00:00:00Z"));
  host.now = () => clock.now();
  const deps = { host, clock, random: fakeRandom(), locks: new KeyedQueue(), holds: new PendingHolds() };
  const base: AccountRecord = {
    fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: null, digest: digestOf([], null), intervalDates: [],
    batch: { from: "2026-11-16", to: "2026-11-19", planHash: "c".repeat(64) },
  };
  host.storage.set(accountKey(acct.id), serializeRecord(base));
  let reads = 0;
  host.hooks.push((e) => {
    // Another tab marks the batch submitted between Forget's first read and its re-read.
    if (e.name === "storageGet" && e.phase === "before" && e.args[0] === accountKey(acct.id) && ++reads === 2) {
      host.storage.set(accountKey(acct.id), serializeRecord({ ...base, batch: { ...base.batch!, submittedAt: clock.now(), submissionId: "sub-other" } }));
    }
  });
  assert.deepEqual(await forgetAccount(deps, acct.id), { kind: "stopped", reason: "record-changed" });
  clock.advance(IMPORT_SETTLED_MS);
  assert.deepEqual(await forgetAccount(deps, acct.id), { kind: "forgotten" });
});

test("C10: the import's re-read of the record before its mark starts a mark another tab wrote: ten minutes on, nothing waits for it", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  let guard = false;
  probe.group = (name) => {
    if (name === "import") guard = true;
  };
  let marked = false;
  w.host.hooks.push((e) => {
    // The guard's first read of the record is the one right before the mark: another tab marked the
    // same batch (its own import of the same drop).
    if (guard && e.name === "storageGet" && e.phase === "before" && e.args[0] === accountKey(accountId)) {
      guard = false;
      marked = true;
      const record = parseRecord(w.host.storage.get(accountKey(accountId))!)!;
      assert.ok(record.batch && record.batch.submittedAt === undefined, "staged, not marked");
      // A second before this run's own mark would be stamped: a hold of its own.
      w.host.storage.set(accountKey(accountId), serializeRecord({ ...record, batch: { ...record.batch, submittedAt: w.clock.now() - 1_000, submissionId: "sub-other" } }));
    } else if (marked && e.name === "storageGet" && e.phase === "before" && e.args[0] === accountKey(accountId)) {
      // A minute passes before the record's next read (the failure's own).
      marked = false;
      w.clock.advance(60_000);
    }
  });
  let o;
  try {
    o = await importDrop(w.deps, screen);
  } finally {
    probe.group = undefined;
  }
  assert.ok(o.kind === "failed" && o.error.code === "record-changed", JSON.stringify(o));
  w.clock.advance(IMPORT_SETTLED_MS - 60_000);
  const again = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.equal(again.blockers.some((b) => b.code === "import-pending"), false, "ten minutes since the import saw the mark");
});

/** A record of this client's on an account, its batch marked submitted a second ago and never settled. */
function markedRecord(w: World, fingerprint: string): string {
  return serializeRecord({
    fingerprint, timezone: TZ, generation: "g", to: null, digest: digestOf([], null), intervalDates: [],
    batch: { from: "2026-11-16", to: "2026-11-19", planHash: "c".repeat(64), submittedAt: w.clock.now() - 1_000, submissionId: "sub-other" },
  });
}

test("C10: a choice's first read of the record starts a mark's hold: ten minutes on, Forget goes ahead", async () => {
  const w = world();
  const state = await firstRunState(w.deps, statementOf(S01));
  const acct = w.host.addAccount({ name: "Made-up marked" });
  w.host.storage.set(accountKey(acct.id), markedRecord(w, state.fingerprint));
  let reads = 0;
  w.host.hooks.push((e) => {
    // A minute passes after the choice's first read of the record, before its next read.
    if (e.name === "storageGet" && e.phase === "before" && e.args[0] === accountKey(acct.id) && ++reads === 2) w.clock.advance(60_000);
  });
  assert.ok((await chooseAccount(w.host, w.deps.locks, state.fingerprint, acct.id, w.deps)).ok);
  w.host.hooks = [];
  w.clock.advance(IMPORT_SETTLED_MS - 60_000);
  assert.deepEqual(await forgetAccount(w.deps, acct.id), { kind: "forgotten" });
});

test("C10: a choice's re-read of the record before its write starts a mark another tab wrote: ten minutes on, Forget goes ahead", async () => {
  const w = world();
  const state = await firstRunState(w.deps, statementOf(S01));
  const acct = w.host.addAccount({ name: "Made-up empty" });
  let group = false;
  probe.group = (name) => {
    if (name === "choice") group = true;
  };
  w.host.hooks.push((e) => {
    // Another tab marks a batch on it right after the choice's group judged it, before the re-read.
    if (group && e.name === "storageGet" && e.phase === "after" && e.args[0] === accountKey(acct.id)) {
      group = false;
      w.host.storage.set(accountKey(acct.id), markedRecord(w, state.fingerprint));
    }
  });
  let r;
  try {
    r = await chooseAccount(w.host, w.deps.locks, state.fingerprint, acct.id, w.deps);
  } finally {
    probe.group = undefined;
  }
  assert.deepEqual(r, { ok: false, reason: "changed" });
  w.host.hooks = [];
  w.clock.advance(IMPORT_SETTLED_MS);
  assert.deepEqual(await forgetAccount(w.deps, acct.id), { kind: "forgotten" });
});

// ---------------------------------------------------------------------------------------------------
// C12: the fake's order of activities on one date

test("C12: the fake lists one date's activities by creation time, then ID, each descending, as 3.13.1's repository does", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const date = "2026-11-16T04:00:00+00:00";
  const early = "2026-11-20T09:00:00.000+00:00";
  const r1 = host.addForeignRow(a.id, { date, createdAt: "2026-11-20T10:00:00.000+00:00" });
  const r2 = host.addForeignRow(a.id, { date, createdAt: early });
  const r3 = host.addForeignRow(a.id, { date, createdAt: early });
  assert.deepEqual((await host.listActivities(a.id)).map((r) => r.id), [r1.id, r3.id, r2.id]);
});

// ---------------------------------------------------------------------------------------------------
// C13: the decimal port's representation

test("C13: a positive exponent past the scale ends normalised, as the crate's normalize_assign leaves it", () => {
  assert.deepEqual(rustDecimalFromStr("1.2e2"), { mantissa: 120n, scale: 0, negative: false });
  assert.deepEqual(rustDecimalFromStr("12.340e5"), { mantissa: 1234000n, scale: 0, negative: false });
  assert.deepEqual(rustDecimalFromStr("-0.0e5"), { mantissa: 0n, scale: 0, negative: false });
  // At most the scale: no normalising (set_scale only).
  assert.deepEqual(rustDecimalFromStr("2.500e2"), { mantissa: 2500n, scale: 1, negative: false });
  // A zero the parse rounds to has no sign (from_parts).
  assert.deepEqual(rustDecimalFromStr("-0." + "0".repeat(29) + "1"), { mantissa: 0n, scale: 28, negative: false });
});

// S03 keeps the fixtures' import order honest: a later drop still imports after the changes above.
test("a later drop still imports after the round's changes", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)))).kind, "imported");
});
