// Host rules the mutation sweep of src/host/ showed needed their own tests (spec §5, §7.2, §7.3,
// §8): storage key checks on reads and deletes, the account's meta forms, listing owners and asset
// profiles field by field, what an evaluation reads and refuses, asset resolution after `import`,
// the wait's edges, the subscriptions, and Forget's edges. Made-up values only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ADDON_ID, type AccountRecord, accountKey, intervalKey, serializeRecord } from "../src/core/index.ts";
import { FakeHost, fakeRandom } from "../src/host/fake.ts";
import { accountFindings } from "../src/core/index.ts";
import {
  type HostAsset, type HostPort, HOLDINGS_POLL_MS, HOLDINGS_TIMEOUT_MS, HostError, KeyedQueue, RECORD_PREFIX, accountFacts, assetIssue, assetOwner, assetOwnerKey,
  confirmListing, createAccount, ensureSalt, evaluateDrop, firstRunState, forgetAccount, hasImportedActivities, importDrop, readAccounts, listingKey,
  listingOf, listingOwner, listingOwnerKey, rankResults, recordAssetId, rememberedAccount, searchListings, serializeListing, storageDelete, storageRead, suggestListings,
  PendingHolds,
  IMPORT_SETTLED_MS,
} from "../src/host/index.ts";
import { IND, POW, TZ, type World, answerFirstRun, restart, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];
const code = (c: string) => (e: unknown) => e instanceof HostError && e.code === c;
const EXIND = { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" };

async function imported(w: World, accountId: string, files: string[]) {
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(files)));
  assert.equal(o.kind, "imported", JSON.stringify(o));
}
async function afterS01() {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  await imported(w, accountId, S01);
  return { w, accountId };
}

// ---------------------------------------------------------------------------------------------------
// Storage and the account

test("storage: reads and deletes check the key before the host sees it", async () => {
  const host = new FakeHost();
  await assert.rejects(storageRead(host, "a b"), code("storage-key"));
  await assert.rejects(storageDelete(host, "a b"), code("storage-key"));
  assert.deepEqual(host.calls, []);
});

test("storage: a salt that isn't 64 hex characters is never written", async () => {
  const host = new FakeHost();
  await assert.rejects(ensureSalt(host, { salt: () => "short", generation: () => "g", submission: () => "s" }, new KeyedQueue()), RangeError);
  assert.equal(host.storage.has("salt"), false);
});

test("accountFacts: an empty meta is Wealthfolio's defaults; a null accounting is an error there, so C3 fails", () => {
  const a = { id: "a", name: "n", accountType: "SECURITIES", currency: "INR", isActive: true, isArchived: false, trackingMode: "TRANSACTIONS" };
  assert.deepEqual(accountFacts({ ...a, meta: "" }, 0).accounting, { costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null });
  assert.deepEqual(accountFindings(accountFacts({ ...a, meta: '{"accounting":null}' }, 0)).map((f) => f.code), ["account-accounting"]);
});

test("accounts: a reply that isn't a list is a host error, an entry the add-on can't use is only counted, and a malformed created account isn't remembered", async () => {
  const host0 = new FakeHost();
  host0.listAccounts = async () => ({}) as never;
  await assert.rejects(readAccounts(host0), code("account-malformed"));
  for (const bad of [[{ name: "x" }], [null]]) {
    const host = new FakeHost();
    host.listAccounts = async () => bad as never;
    assert.deepEqual({ ...(await readAccounts(host)), unusableIds: [] }, { accounts: [], unusable: 1, unusableIds: [] });
  }
  // A created account without a usable ID: Wealthfolio didn't confirm it, so it may exist; the
  // screen refreshes the choices before another create. Nothing is remembered.
  for (const reply of [{ name: "PMS" }, { id: "" }, { id: "a b" }, null]) {
    const host = new FakeHost();
    host.createAccount = async () => reply as never;
    const r = await createAccount(host, new KeyedQueue(), "f".repeat(64), "PMS");
    assert.ok(!r.ok && r.reason === "uncertain");
    assert.equal(host.storage.size, 0);
  }
  const host = new FakeHost();
  host.createAccount = async () => {
    throw new Error("lost reply");
  };
  const r = await createAccount(host, new KeyedQueue(), "f".repeat(64), "PMS");
  assert.ok(!r.ok && r.reason === "uncertain");
});

test("accounts: a remembered account Wealthfolio no longer lists is asked for again", async () => {
  const w = world();
  const st = statementOf(S01);
  const accountId = await answerFirstRun(w, st);
  const { fingerprint } = await firstRunState(w.deps, st);
  assert.equal((await rememberedAccount(w.host, fingerprint))?.id, accountId);
  w.host.accounts = w.host.accounts.filter((a) => a.id !== accountId);
  assert.equal(await rememberedAccount(w.host, fingerprint), undefined);
  const again = await firstRunState(w.deps, st);
  assert.ok(again.accountQuestion && again.oneDeviceNote && !again.done);
  // Remembered and listed: no account question, and no note.
  const w2 = world();
  await answerFirstRun(w2, st);
  const s2 = await firstRunState(w2.deps, st);
  assert.ok(!s2.accountQuestion && !s2.oneDeviceNote);
});

// ---------------------------------------------------------------------------------------------------
// Listings and assets

test("assets: each confirmed field is compared; a profile of another asset, or none, is missing", async () => {
  const host = new FakeHost();
  const a = host.addAsset({ symbol: "EXIND" });
  assert.equal(await assetIssue(host, a.id, EXIND), undefined);
  for (const [field, value] of [["symbol", "EXIND2"], ["exchangeMic", "XBOM"], ["quoteCcy", "USD"], ["instrumentType", "ETF"]] as const) {
    const changed = { ...a, [field]: value };
    host.assets = [changed];
    assert.equal(await assetIssue(host, a.id, EXIND), "changed", field);
  }
  // The mapping itself must be XNSE and INR too.
  host.assets = [a];
  assert.equal(await assetIssue(host, a.id, { ...EXIND, exchangeMic: "XBOM" }), "changed");
  assert.equal(await assetIssue(host, a.id, { ...EXIND, quoteCcy: "USD" }), "changed");
  const stub = (profile: unknown): HostPort => ({ ...host, assetProfile: async () => profile as HostAsset } as unknown as HostPort);
  assert.equal(await assetIssue(stub({ id: "other", instrumentSymbol: "EXIND", instrumentExchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" }), a.id, EXIND), "missing");
  assert.equal(await assetIssue(stub(null), a.id, EXIND), "missing");
  assert.equal(await assetIssue(host, "gone", EXIND), "missing");
});

test("listings: an owner key is believed only while its ISIN's mapping still names the listing or asset", async () => {
  const host = new FakeHost();
  host.storage.set(listingKey(IND), serializeListing({ ...EXIND, assetId: "asset-2" }));
  host.storage.set(assetOwnerKey("asset-1"), IND);
  host.storage.set(listingOwnerKey("XNSE", "OLD"), IND);
  assert.equal(await assetOwner(host, "asset-1"), undefined, "IND records asset-2 now");
  assert.equal(await listingOwner(host, { ...EXIND, symbol: "OLD" }), undefined, "IND's listing is EXIND now");
  host.storage.set(assetOwnerKey("asset-2"), IND);
  host.storage.set(listingOwnerKey("XNSE", "EXIND"), IND);
  assert.equal(await assetOwner(host, "asset-2"), IND);
  assert.equal(await listingOwner(host, EXIND), IND);
  // Same symbol, other exchange: not this listing's owner.
  host.storage.set(listingOwnerKey("XBOM", "EXIND"), IND);
  assert.equal(await listingOwner(host, { ...EXIND, exchangeMic: "XBOM" }), undefined);
});

test("listings: recording an asset again writes nothing; recording without a mapping is refused", async () => {
  const host = new FakeHost();
  const locks = new KeyedQueue();
  host.storage.set(listingKey(IND), serializeListing(EXIND));
  await recordAssetId(host, locks, IND, "asset-1");
  const writes = host.calls.filter((c) => c === "storageSet").length;
  await recordAssetId(host, locks, IND, "asset-1");
  assert.equal(host.calls.filter((c) => c === "storageSet").length, writes);
  await assert.rejects(recordAssetId(host, locks, POW, "asset-9"), code("asset-unresolved"));
});

test("listings: ranking and confirmation refuse an existing asset that's another ISIN's", async () => {
  const w = world();
  const asset = w.host.addAsset({ symbol: "EXPOW" });
  w.host.storage.set(listingKey(IND), serializeListing({ ...EXIND, assetId: asset.id }));
  w.host.storage.set(assetOwnerKey(asset.id), IND);
  const s = await suggestListings(w.host, POW, "EXAMPLE POWER LTD");
  const nse = s.options.find((o) => o.listing?.exchangeMic === "XNSE")!;
  assert.equal(nse.result.existingAssetId, asset.id);
  assert.deepEqual(nse.blocked, ["asset-taken"]);
  assert.equal(s.preselected, undefined);
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, POW, { ...nse, blocked: [] }), { ok: false, reason: "asset-taken" });
});

test("listings: confirmation refuses a blocked option, a listing off XNSE or not in INR; re-confirming writes nothing", async () => {
  const w = world();
  const s = await suggestListings(w.host, POW, "EXAMPLE POWER LTD");
  const bse = s.options.find((o) => o.listing?.exchangeMic === "XBOM")!;
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, POW, bse), { ok: false, reason: "not-nse" });
  const nse = s.options[s.preselected!];
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, POW, { ...nse, listing: { ...nse.listing!, quoteCcy: "USD" } }), { ok: false, reason: "not-inr" });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, POW, { ...nse, blocked: ["not-inr"] }), { ok: false, reason: "not-inr" });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, POW, { ...nse, listing: undefined }), { ok: false, reason: "no-canonical" });
  assert.equal(w.host.storage.size, 0);
  assert.equal((await confirmListing(w.host, w.deps.locks, POW, nse)).ok, true);
  await nextTurn();
  const writes = w.host.calls.filter((c) => c === "storageSet").length;
  assert.equal((await confirmListing(w.host, w.deps.locks, POW, nse)).ok, true);
  await nextTurn();
  assert.equal(w.host.calls.filter((c) => c === "storageSet").length, writes, "the same listing again writes nothing");
  // A result needs all of Wealthfolio's canonical fields to be stored.
  for (const missing of ["canonicalExchangeMic", "currency", "quoteType"]) {
    assert.equal(listingOf({ ...nse.result, [missing]: undefined }), undefined, missing);
  }
});

test("listings: a change releases only its own old listing, never one another ISIN owns since", async () => {
  const w = world();
  const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
  const ind = s.options[s.preselected!];
  await confirmListing(w.host, w.deps.locks, IND, ind);
  // Another ISIN took the owner key of IND's listing (as after a crash and a repair).
  w.host.storage.set(listingOwnerKey("XNSE", "EXIND"), POW);
  assert.equal((await confirmListing(w.host, w.deps.locks, IND, { ...ind, listing: { ...ind.listing!, symbol: "EXIND2" } })).ok, true);
  assert.equal(w.host.storage.get(listingOwnerKey("XNSE", "EXIND")), POW);
});

test("listings: imported activities count on the listing even without an account record", async () => {
  const host = new FakeHost();
  const mapping = { ...EXIND };
  const asset = host.addAsset({ symbol: "EXIND" });
  const bse = host.addAsset({ symbol: "EXIND", exchangeMic: "XBOM" });
  const withRecord = host.addAccount();
  host.storage.set(accountKey(withRecord.id), serializeRecord({ fingerprint: "f".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: "d".repeat(64), intervalDates: [] }));
  const without = host.addAccount();
  const id = (n: number) => `${RECORD_PREFIX}ws1:${String(n).repeat(64)}`;
  // A foreign BUY on the asset, an add-on BUY in an account without a record, one on the BSE asset.
  host.addForeignRow(withRecord.id, { activityType: "BUY", assetId: asset.id });
  host.addForeignRow(withRecord.id, { activityType: "BUY", assetId: bse.id, sourceRecordId: id(2) });
  assert.equal(await hasImportedActivities(host, mapping), false);
  host.addForeignRow(without.id, { activityType: "BUY", assetId: asset.id, sourceRecordId: id(1) });
  assert.equal(await hasImportedActivities(host, mapping), true);
  host.rows.pop();
  host.addForeignRow(withRecord.id, { activityType: "SELL", assetId: "deleted", sourceRecordId: id(3) });
  assert.equal(await hasImportedActivities(host, mapping), true, "an asset whose profile can't be read counts");
  host.rows.pop();
  host.addForeignRow(withRecord.id, { activityType: "BUY", assetId: asset.id, sourceRecordId: id(4) });
  assert.equal(await hasImportedActivities(host, mapping), true);
});

test("listings: a blank typed search isn't sent", async () => {
  const host = new FakeHost();
  assert.deepEqual(await searchListings(host, IND, "   "), { options: [], searched: false });
  assert.deepEqual(host.calls, []);
});

test("rankResults: an exact table and name match of the opposite kind needs review", async () => {
  const host = new FakeHost();
  const result = {
    symbol: "MOONWORK.NS", canonicalSymbol: "MOONWORK", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "ETF", shortName: "Moonwork Limited",
  };
  const table = { INE99ZZ01015: ["MOONWORK", "", "share"] };
  const ranked = await rankResults(host, "INE99ZZ01015", [result], "Moonwork Ltd", table);
  assert.equal(ranked.options[0]?.kind, "differs");
  assert.equal(ranked.preselected, undefined);
});

test("rankResults: the ISIN's class (INE a share, INF a fund) picks the preselection; an ISIN of neither class preselects nothing", async () => {
  const host = new FakeHost();
  const r = (quoteType: string) => ({ symbol: "X.NS", canonicalSymbol: "X", canonicalExchangeMic: "XNSE", currency: "INR", quoteType });
  assert.equal((await rankResults(host, "INF000Z01018", [r("EQUITY"), r("ETF")])).preselected, undefined);
  assert.equal((await rankResults(host, "INE000X01014", [r("ETF"), r("EQUITY")])).preselected, undefined);
  assert.equal((await rankResults(host, "IFE000Z01018", [r("EQUITY"), r("ETF")])).preselected, undefined);
  assert.equal((await rankResults(host, "INX000Z01018", [r("EQUITY"), r("ETF")])).preselected, undefined);
});

// ---------------------------------------------------------------------------------------------------
// What an evaluation reads and refuses

const keyReads = (host: FakeHost) => {
  const reads: string[] = [];
  host.hooks.push((e) => {
    if (e.name === "storageGet" && e.phase === "before") reads.push(String(e.args[0]));
  });
  return reads;
};

test("evaluate: a period out of range, or a record being forgotten, reads no listing and no interval key", async () => {
  const { w, accountId } = await afterS01();
  const st = statementOf(S03);
  const reads = keyReads(w.host);
  const out = await evaluateDrop(w.deps, accountId, { ...st, period: { from: "1989-12-30", to: st.period.to } });
  assert.deepEqual(out.analysis!.refusals.map((r) => r.code), ["period-out-of-range"]);
  assert.deepEqual(reads.filter((k) => k.startsWith("interval:") || k.startsWith("isin:")), []);
  const record = w.host.storage.get(accountKey(accountId))!;
  w.host.storage.set(accountKey(accountId), record.replace(/}$/, ',"forgetting":true}'));
  reads.length = 0;
  const forgetting = await evaluateDrop(w.deps, accountId, st);
  assert.deepEqual(forgetting.analysis!.refusals.map((r) => r.code), ["forgetting"]);
  assert.deepEqual(reads.filter((k) => k.startsWith("interval:") || k.startsWith("isin:")), []);
});

test("evaluate: a traded ISIN without a confirmed listing is the host's refusal, beside the build's", async () => {
  const w = world();
  const st = statementOf(S01);
  const accountId = await answerFirstRun(w, st);
  w.host.storage.delete(listingKey(POW));
  const e = await evaluateDrop(w.deps, accountId, st);
  assert.deepEqual(e.blockers, [{ code: "listing-needed", security: e.isins.indexOf(POW) }]);
  assert.equal(e.importable, false);
  assert.ok(e.report.other.some((f) => f.code === "no-listing"));
});

test("evaluate: a record pinned to a zone this device doesn't know is an unreadable record (round 8), refused, not a crash", async () => {
  const { w, accountId } = await afterS01();
  const text = w.host.storage.get(accountKey(accountId))!;
  w.host.storage.set(accountKey(accountId), text.replace('"Asia/Kolkata"', '"Made/Up_Zone"'));
  const e = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.equal(e.record.kind, "unreadable");
  assert.ok(e.report.checks.find((c) => c.check === "C3")!.findings.some((f) => f.code === "generation"));
  assert.equal(e.importable, false);
});

test("evaluate: the drop's trades stored on two assets, or on one that isn't the listing, before it's recorded, refuse the drop", async () => {
  for (const tamper of ["two assets", "changed asset"] as const) {
    const w = world();
    const accountId = await answerFirstRun(w, statementOf(S01));
    // The import stores the rows and stops before the read-back records the assets.
    w.host.hooks.push((e) => {
      if (e.name === "importActivities" && e.phase === "after") throw new Error("crash");
    });
    await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    w.host.hooks = [];
    const buys = w.host.addonRows(accountId).filter((r) => r.activityType === "BUY" && r.assetId === w.host.assets.find((a) => a.symbol === "EXIND")!.id);
    assert.ok(buys.length >= 2);
    if (tamper === "two assets") buys[1].assetId = w.host.addAsset({ symbol: "EXIND", exchangeMic: "XBOM" }).id;
    else w.host.assets.find((a) => a.symbol === "EXIND")!.instrumentType = "ETF";
    const e = await evaluateDrop(w.deps, accountId, statementOf(S01));
    assert.deepEqual(e.blockers.map((b) => b.code).filter((c) => c !== "asset-unmapped"), [tamper === "two assets" ? "asset-ambiguous" : "asset-changed"], tamper);
    assert.equal(e.importable, false);
  }
});

test("evaluate: a held security's asset is re-read, and a stored trade's asset no mapping owns refuses the drop", async () => {
  const { w, accountId } = await afterS01();
  // s03 doesn't trade EXAMPLE INDUSTRIES, bought and partly sold in s01, but holds it.
  const st = statementOf(S03);
  const held = w.host.assets.find((a) => a.symbol === "EXIND")!;
  const trades = w.host.addonRows(accountId).filter((r) => r.assetId === held.id).length;
  const e0 = await evaluateDrop(w.deps, accountId, st);
  assert.ok(!e0.isins.includes(IND) && e0.listings[IND]?.assetId === held.id, "held, not traded");
  held.quoteCcy = "USD";
  const changed = await evaluateDrop(w.deps, accountId, st);
  assert.deepEqual(changed.blockers.map((b) => [b.code, b.recordIds?.length]), [["asset-changed", trades]]);
  held.quoteCcy = "INR";
  w.host.storage.delete(assetOwnerKey(held.id));
  const unmapped = await evaluateDrop(w.deps, accountId, st);
  assert.deepEqual(unmapped.blockers.map((b) => b.code), ["asset-unmapped"]);
  assert.equal(unmapped.importable, false);
  assert.ok(!JSON.stringify(unmapped.blockers).includes(IND), "named by record IDs, not the ISIN");
});

test("evaluate: a traded listing's recorded asset changed is refused even when the report passes", async () => {
  const { w, accountId } = await afterS01();
  w.host.assets.find((a) => a.symbol === "EXPOW")!.symbol = "EXPOW2";
  const e = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.ok(e.isins.includes(POW));
  assert.deepEqual(e.blockers, [{ code: "asset-changed", security: e.isins.indexOf(POW) }]);
  assert.deepEqual([e.report.importable, e.importable], [true, false]);
});

test("protocol: a host refusal that appears after the screen is a change: the screen refreshes, nothing written", async () => {
  const { w, accountId } = await afterS01();
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.equal(screen.importable, true);
  w.host.assets.find((a) => a.symbol === "EXPOW")!.quoteCcy = "USD";
  const before = w.host.snapshot();
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "changed" && o.evaluation.blockers.length === 1, o.kind);
  assert.equal(w.host.snapshot(), before);
});

test("protocol: saved rows moved a minute after the screen retime the missing ones: the screen refreshes, nothing sent", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  // The import stores the first two rows of 16/11 and the add-on stops there.
  let crashed = false;
  w.host.hooks.push((e) => {
    if (e.name !== "importActivities" || crashed) return;
    const rows = e.args[0] as { date: string }[];
    if (e.phase === "before") rows.splice(0, rows.length, ...rows.filter((r) => r.date.startsWith("2026-11-16")).slice(0, 2));
    else {
      crashed = true;
      throw new Error("crash");
    }
  });
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.hooks = [];
  // The crash came before import answered: that submission waits out its ten minutes first.
  w.clock.advance(IMPORT_SETTLED_MS);
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(screen.importable && screen.analysis!.batch.kind === "recovery");
  // Both saved rows a minute later: the same date and order, so the checks still pass, but the
  // missing rows of 16/11 now go out at the offset they imply.
  for (const r of w.host.addonRows(accountId)) r.date = new Date(Date.parse(r.date) + 60_000).toISOString().replace(".000Z", "+00:00");
  const fresh = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.deepEqual(fresh.report, screen.report, "the report alone doesn't show it");
  const mark = w.host.calls.length;
  const o = await importDrop(w.deps, screen);
  assert.equal(o.kind, "changed");
  assert.ok(!w.host.calls.slice(mark).includes("importActivities"));
});

test("protocol: an error event during a holdings read that matches still fails the import", async () => {
  const { w, accountId } = await afterS01();
  w.host.hooks.push((e) => {
    if (e.name === "holdings" && e.phase === "before") w.host.emitError();
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  assert.ok(o.kind === "failed" && o.error.code === "recalculation-error" && o.stage === "wait", JSON.stringify(o));
});

test("evaluate: without a salt there's no fingerprint: a host error", async () => {
  const { w, accountId } = await afterS01();
  w.host.storage.delete("salt");
  await assert.rejects(evaluateDrop(w.deps, accountId, statementOf(S03)), code("salt-malformed"));
});

// ---------------------------------------------------------------------------------------------------
// The protocol's edges

test("protocol: subscriptions are dropped after every run, imported or failed", async () => {
  const { w, accountId } = await afterS01();
  assert.equal(w.host.subscribers(), 0);
  w.host.importMode = "reject";
  const failed = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  assert.equal(failed.kind, "failed");
  assert.equal(w.host.subscribers(), 0);
});

test("protocol: a failed stage write leaves no batch; a zone setting of another type is a host error", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "before" && String(e.args[0]).startsWith("account:")) throw new Error("refused");
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.stage === "stage" && !o.batchOpen);
  w.host.hooks = [];
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const real = w.host.timezone.bind(w.host);
  for (const [nth, stage] of [[1, "rerun"], [2, "import"]] as const) {
    let reads = 0;
    w.host.timezone = async () => (++reads === nth ? (5 as unknown as string) : real());
    const bad = await importDrop(w.deps, screen);
    assert.ok(bad.kind === "failed" && bad.error.code === "host-call" && bad.stage === stage, `${nth}: ${JSON.stringify(bad)}`);
  }
});

test("protocol: after import, an ISIN's trades on two assets, or on an asset that isn't the listing, fail with the batch open", async () => {
  for (const tamper of ["two assets", "changed asset"] as const) {
    const w = world();
    const accountId = await answerFirstRun(w, statementOf(S01));
    w.host.hooks.push((e) => {
      if (e.name !== "importActivities" || e.phase !== "after") return;
      const exind = w.host.assets.find((a) => a.symbol === "EXIND")!;
      if (tamper === "changed asset") exind.instrumentType = "ETF";
      else w.host.addonRows(accountId).filter((r) => r.assetId === exind.id)[1].assetId = w.host.addAsset({ symbol: "EXIND", exchangeMic: "XBOM" }).id;
    });
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    assert.ok(o.kind === "failed" && o.error.code === "asset-unresolved" && o.batchOpen, `${tamper}: ${JSON.stringify(o)}`);
    assert.equal(w.host.storage.get(accountKey(accountId))!.includes('"to":null'), true, "nothing published");
  }
  // A trade planned on a recorded asset, stored on another: the same failure.
  const { w, accountId } = await afterS01();
  w.host.hooks.push((e) => {
    if (e.name !== "importActivities" || e.phase !== "after") return;
    const expow = w.host.assets.find((a) => a.symbol === "EXPOW")!;
    const fresh = w.host.addAsset({ symbol: "EXPOW", exchangeMic: "XNSE" });
    for (const r of w.host.addonRows(accountId)) if (r.assetId === expow.id && r.date > "2026-11-20") r.assetId = fresh.id;
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  assert.ok(o.kind === "failed" && o.error.code === "asset-unresolved", JSON.stringify(o));
});

test("protocol: a recovered asset the read-back no longer shows isn't recorded: the trades on another asset fail it", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  // The import stores every row and stops before the read-back records the assets.
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "after") throw new Error("crash");
  });
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.hooks = [];
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const exind = w.host.assets.find((a) => a.symbol === "EXIND")!;
  assert.equal(screen.listings[IND].assetId, exind.id, "recovered from the stored trades");
  // During the recovery, before its read-back, every EXIND trade moves to a duplicate of the asset.
  let lists = 0;
  w.host.hooks.push((e) => {
    if (e.name !== "listActivities" || e.phase !== "before" || ++lists !== 2) return;
    const twin = w.host.addAsset({ symbol: "EXIND" });
    for (const r of w.host.addonRows(accountId)) if (r.assetId === exind.id) r.assetId = twin.id;
  });
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "asset-unresolved", JSON.stringify(o));
  assert.equal(JSON.parse(w.host.storage.get(listingKey(IND))!).assetId, undefined, "no asset recorded");
});

test("protocol: a getHoldings that fails is read again; the deadline is exactly two minutes of polls", { timeout: 20_000 }, async () => {
  const { w, accountId } = await afterS01();
  let failures = 0;
  w.host.hooks.push((e) => {
    if (e.name === "holdings" && e.phase === "before" && failures++ < 2) throw new Error("recalculating");
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)))).kind, "imported");
  const w2 = world();
  const a2 = await answerFirstRun(w2, statementOf(S01));
  w2.host.autoRecalculate = false;
  const start = w2.clock.now();
  const o = await importDrop(w2.deps, await evaluateDrop(w2.deps, a2, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "holdings-timeout");
  assert.equal(w2.clock.now() - start, HOLDINGS_TIMEOUT_MS, `polled every ${HOLDINGS_POLL_MS} ms up to the deadline, not past it`);
});

test("protocol: a recovery that sends nothing still listens: an error event during its wait fails it", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  w.host.autoRecalculate = false;
  const first = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(first.kind === "failed" && first.error.code === "holdings-timeout");
  const r = restart(w);
  const screen = await evaluateDrop(r.deps, accountId, statementOf(S01));
  assert.deepEqual([screen.analysis!.toSend.length, screen.analysis!.holdingsCheck], [0, true]);
  let reads = 0;
  r.host.hooks.push((e) => {
    // On the read's way in: with nothing calculated, 3.14.0's read is refused as pending.
    if (e.name === "holdings" && e.phase === "before" && ++reads === 1) queueMicrotask(() => r.host.emitError());
  });
  const o = await importDrop(r.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "recalculation-error", JSON.stringify(o));
});

// ---------------------------------------------------------------------------------------------------
// Forget's edges

test("forget: no record is nothing to do, and writes nothing; foreign rows don't count as left", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  const deps = { host, clock: { now: () => 0, monotonic: () => 0, sleep: async () => {} }, random: fakeRandom(), locks: new KeyedQueue(), holds: new PendingHolds() };
  assert.deepEqual(await forgetAccount(deps, acct.id), { kind: "nothing" });
  assert.equal(host.calls.filter((c) => c === "storageSet" || c === "storageDelete").length, 0);
  const record: AccountRecord = { fingerprint: "f".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: "d".repeat(64), intervalDates: ["2026-11-16"] };
  host.storage.set(accountKey(acct.id), serializeRecord(record));
  // The interval key the record names, as its import wrote it.
  host.storage.set(intervalKey(acct.id, "g", "2026-11-16"), "made-up interval");
  host.addForeignRow(acct.id);
  const foreign = JSON.stringify(host.rows);
  assert.deepEqual(await forgetAccount(deps, acct.id), { kind: "forgotten" });
  assert.equal(host.storage.has(intervalKey(acct.id, "g", "2026-11-16")), false, "the named interval key is deleted");
  assert.equal(host.storage.has(accountKey(acct.id)), false);
  assert.equal(JSON.stringify(host.rows), foreign, "the foreign row stays");
  assert.equal(host.rows.length, 1);
});

test("forget: an unreadable record is deleted once nothing is left, unless it changes or goes while Forget reads it", async () => {
  for (const change of ["none", "changed", "gone"] as const) {
    const host = new FakeHost();
    const acct = host.addAccount();
    let mono = 0;
    const deps = { host, clock: { now: () => 0, monotonic: () => mono, sleep: async () => {} }, random: fakeRandom(), locks: new KeyedQueue(), holds: new PendingHolds() };
    host.storage.set(accountKey(acct.id), "{not a record");
    // Whether it holds a submission can't be known: ten minutes from this session's first sight.
    assert.deepEqual(await forgetAccount(deps, acct.id), { kind: "import-pending", waitMs: 600_000, unreadable: true });
    mono += 600_000;
    let reads = 0;
    host.hooks.push((e) => {
      if (e.name === "storageGet" && e.phase === "before" && ++reads === 2) {
        if (change === "changed") host.storage.set(accountKey(acct.id), "{another}");
        if (change === "gone") host.storage.delete(accountKey(acct.id));
      }
    });
    const o = await forgetAccount(deps, acct.id);
    if (change === "none") {
      assert.deepEqual(o, { kind: "forgotten" });
      assert.equal(host.storage.has(accountKey(acct.id)), false);
    } else {
      assert.deepEqual(o, { kind: "stopped", reason: change === "gone" ? "record-gone" : "record-changed" });
      if (change === "changed") assert.equal(host.storage.get(accountKey(acct.id)), "{another}");
    }
  }
});

// The add-on's ID is in every storage payload, as the size checks assume.
test("the add-on ID the host prefixes is the manifest's", () => assert.equal(ADDON_ID, "pms-importer"));
