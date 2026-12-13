// Step 7, PR #8's review (CodeRabbit's threads and nitpicks, round 12's NITs): a test for each fix,
// each failing before it. Made-up accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, parseRecord } from "../src/core/index.ts";
import { FakeHost } from "../src/host/fake.ts";
import {
  BLOCKER_TEXTS, IMPORT_SETTLED_MS, clearDeletedAsset, confirmListing, evaluateDrop, firstRunState, importDrop, listingKey, listingOwnerKey, rankResults, readListing, recordAssetId, serializeListing,
} from "../src/host/index.ts";
import type { ImportRow } from "../src/host/port.ts";
import { IND, POW, TEX, TZ, type World, answerFirstRun, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];

const recordOf = (w: World, accountId: string): AccountRecord | undefined => {
  const t = w.host.storage.get(accountKey(accountId));
  return t === undefined ? undefined : parseRecord(t);
};
const madeUp = (symbol: string) => ({ symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", longName: "MADE-UP LTD" });

// ---------------------------------------------------------------------------------------------------
// CodeRabbit 9, 10: an owner key's repair and the old key's release read the mapping right before

const sameAgain = async () => {
  const w = world();
  const first = await rankResults(w.host, TEX, [madeUp("EXTEXA")]);
  assert.equal((await confirmListing(w.host, w.deps.locks, TEX, first.options[0])).ok, true);
  const second = (await rankResults(w.host, TEX, [madeUp("EXTEXB")])).options[0];
  const third = (await rankResults(w.host, TEX, [madeUp("EXTEXC")])).options[0];
  return { w, first: first.options[0], second, third };
};

test("CodeRabbit 9: the same listing confirmed again doesn't write its missing owner key once another tab has changed the mapping", async () => {
  const { w, first, third } = await sameAgain();
  const keyA = listingOwnerKey("XNSE", "EXTEXA");
  w.host.storage.delete(keyA);
  // Another tab changes the mapping to EXTEXC as the repair reads the (missing) owner key.
  w.host.hooks.push((e) => {
    if (e.name === "storageGet" && e.phase === "after" && e.args[0] === keyA && w.host.storage.get(listingKey(TEX))!.includes("EXTEXA")) {
      w.host.storage.set(listingKey(TEX), serializeListing(third.listing!));
      w.host.storage.set(listingOwnerKey("XNSE", "EXTEXC"), TEX);
    }
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, TEX, first), { ok: false, reason: "changed" });
  assert.equal(w.host.storage.has(keyA), false, "no owner key for a listing the ISIN no longer maps to");
});

test("CodeRabbit 9: a change's last repair doesn't write the new listing's owner key once another tab has changed the mapping again", async () => {
  const { w, second, third } = await sameAgain();
  const keyB = listingOwnerKey("XNSE", "EXTEXB");
  // Right after this tab's mapping write (EXTEXB), another tab changes it to EXTEXC and releases EXTEXB's key.
  let done = false;
  w.host.hooks.push((e) => {
    if (!done && e.name === "storageSet" && e.phase === "after" && e.args[0] === listingKey(TEX)) {
      done = true;
      w.host.storage.set(listingKey(TEX), serializeListing(third.listing!));
      w.host.storage.set(listingOwnerKey("XNSE", "EXTEXC"), TEX);
      w.host.storage.delete(keyB);
    }
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, TEX, second), { ok: false, reason: "changed" });
  assert.equal(w.host.storage.has(keyB), false);
  assert.equal((await readListing(w.host, TEX))!.symbol, "EXTEXC");
});

test("CodeRabbit 10: a change keeps the old listing's owner key once another tab has set the mapping back to it", async () => {
  const { w, first, second } = await sameAgain();
  const keyA = listingOwnerKey("XNSE", "EXTEXA");
  let done = false;
  w.host.hooks.push((e) => {
    if (!done && e.name === "storageSet" && e.phase === "after" && e.args[0] === listingKey(TEX)) {
      done = true;
      w.host.storage.set(listingKey(TEX), serializeListing(first.listing!));
    }
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, TEX, second), { ok: false, reason: "changed" });
  assert.equal(w.host.storage.get(keyA), TEX, "the mapping names EXTEXA: its owner key stays");
  // Another ISIN can't take EXTEXA.
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, IND, first), { ok: false, reason: "listing-taken" });
});

// ---------------------------------------------------------------------------------------------------
// CodeRabbit 2: an asset only the batch names, deleted since, has nothing to clear

test("CodeRabbit 2: an asset only an unfinished batch's mark names, deleted since, refuses the drop without the clear instruction; the listing has nothing to clear", async () => {
  const w = world();
  // The web build: Wealthfolio says for certain the asset is gone (desktop reads it as missing).
  w.host.build = "web";
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.equal((await readListing(w.host, IND))!.assetId, undefined);
  // An asset with the listing's identity, made in Wealthfolio before the import: the check finds it.
  const existing = w.host.addAsset({ symbol: "EXIND", name: "MADE-UP EXISTING" });
  // The zone changes right after the mark: the last read stops the send.
  w.host.hooks.push((e) => {
    if (e.name !== "storageSet" || e.phase !== "after" || e.args[0] !== accountKey(accountId)) return;
    const b = parseRecord(String(e.args[1]))?.batch;
    if (b?.submittedAt !== undefined) w.host.timezoneSetting = "UTC";
  });
  const base = w.host.calls.length;
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "failed");
  assert.equal(w.host.calls.slice(base).filter((c) => c === "importActivities").length, 0);
  assert.equal(recordOf(w, accountId)!.batch!.assets?.[IND], existing.id, "the mark binds IND's trades to it");
  assert.equal((await readListing(w.host, IND))!.assetId, undefined, "the listing doesn't");
  w.host.hooks = [];
  w.host.timezoneSetting = TZ;
  w.clock.advance(IMPORT_SETTLED_MS);
  const retry = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.equal(retry.importable, true);
  assert.equal(retry.listings[IND].assetId, existing.id);
  assert.ok(retry.unimportedIsins.includes(IND), "the batch names the asset but has no stored trades on it");
  w.host.deleteAsset(existing.id);
  const e = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.deepEqual(e.blockers, [{ code: "asset-bound-deleted", security: e.isins.indexOf(IND) }]);
  assert.ok(!/clear/.test(BLOCKER_TEXTS["asset-bound-deleted"]));
  assert.deepEqual(await clearDeletedAsset(w.host, w.deps.locks, IND), { ok: false, reason: "no-asset" });
});

test("an import reruns the listing summary before writing when another account records the same asset", async () => {
  const w = world();
  const statement = statementOf(S01);
  const accountId = await answerFirstRun(w, statement);
  const asset = w.host.addAsset({ symbol: "EXIND", name: "MADE-UP EXISTING" });
  w.host.importMode = "late";
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statement))).kind, "failed");
  w.host.abandon();
  w.host.importMode = "normal";
  w.clock.advance(IMPORT_SETTLED_MS);

  const screen = await evaluateDrop(w.deps, accountId, statement);
  assert.equal(screen.importable, true);
  assert.equal(screen.listings[IND].assetId, asset.id);
  assert.ok(screen.unimportedIsins.includes(IND));
  // Another account records the binding that this screen got from its own batch mark.
  await recordAssetId(w.host, w.deps.locks, IND, asset.id);
  const before = w.host.calls.length;
  const result = await importDrop(w.deps, screen);
  assert.ok(result.kind === "changed", result.kind);
  assert.equal(result.evaluation.importable, true);
  assert.deepEqual(result.evaluation.listings, screen.listings);
  assert.deepEqual(result.evaluation.unimportedIsins, screen.unimportedIsins.filter((isin) => isin !== IND));
  const writes = w.host.calls.slice(before).filter((call) => ["storageSet", "storageDelete", "importActivities"].includes(call));
  assert.deepEqual(writes, [], "the changed summary should return before any write");
});

// ---------------------------------------------------------------------------------------------------
// CodeRabbit 3: asset-taken covers a missing owner too

test("CodeRabbit 3: asset-taken's text says the asset isn't recorded as the security's, which a missing owner key is too", () => {
  assert.match(BLOCKER_TEXTS["asset-taken"], /isn't recorded as belonging to that security/);
  assert.doesNotMatch(BLOCKER_TEXTS["asset-taken"], /is another security's/);
});

// ---------------------------------------------------------------------------------------------------
// CodeRabbit 5, 6, 7: the fake's replies, late imports and persisted indexes

const trade = (accountId: string, id: string) => ({
  accountId, activityType: "BUY", date: "2026-11-16T04:00:00Z", symbol: "EXIND", exchangeMic: "XNSE", instrumentType: "EQUITY", quantity: "1", unitPrice: "10",
  amount: "10", fee: "0", tax: "0", currency: "INR", quoteCcy: "INR", isDraft: false, isValid: true, sourceRecordId: id,
}) as unknown as ImportRow;

test("CodeRabbit 5: a fake read's reply is the state when the call was made, not when the caller awaits it", async () => {
  const host = new FakeHost();
  host.addAccount();
  const reply = host.listAccounts();
  host.addAccount();
  assert.equal((await reply).length, 1);
  assert.equal((await host.listAccounts()).length, 2);
});

test("CodeRabbit 6: a late import that fails as it lands doesn't keep the others from landing", async () => {
  const host = new FakeHost();
  const [a, b] = [host.addAccount(), host.addAccount()];
  host.importMode = "late";
  await assert.rejects(host.importActivities([trade(a.id, "a")]));
  await assert.rejects(host.importActivities([trade(b.id, "b")]));
  host.importMode = "normal";
  host.accounts = host.accounts.filter((x) => x.id !== a.id);
  assert.throws(() => host.land(), /account lookup failed/);
  assert.deepEqual(host.rows.map((r) => r.accountId), [b.id], "the second landed");
  assert.doesNotThrow(() => host.land(), "nothing is left to land");
});

test("CodeRabbit 7: the fake's persisted rows carry each row's own index in the call, a repeated row too", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const row = { ...trade(a.id, "a"), forceImport: true } as unknown as ImportRow;
  const r = await host.importActivities([row, row]);
  assert.deepEqual((r.persistedRows ?? []).map((p) => p.index), [0, 1]);
  host.importMode = "short";
  const s = await host.importActivities([trade(a.id, "b"), row, trade(a.id, "c")]);
  assert.deepEqual((s.persistedRows ?? []).map((p) => p.index), [0, 1], "short: the last row is the one left out");
});

// ---------------------------------------------------------------------------------------------------
// Codex r12 NITs 2, 3, 4: the fake's check and import currencies, its lookup, its new asset's symbol

const row = (accountId: string, over: Record<string, unknown>) => ({ ...trade(accountId, "x"), ...over }) as unknown as ImportRow;
const cashRow = (accountId: string, currency: string) => ({
  accountId, activityType: "DEPOSIT", symbol: "", amount: "1", fee: "0", tax: "0", currency, date: "2026-11-16T04:00:00Z", isDraft: false, isValid: true, sourceRecordId: `c${currency.length}`,
}) as unknown as ImportRow;

test("Codex r12 NIT 2: the fake's check fills only an empty currency and refuses a whitespace one; its import fills either from the account", async () => {
  const host = new FakeHost();
  host.baseCurrency = "EUR";
  const a = host.addAccount({ currency: "EUR" });
  host.addAsset({ symbol: "EXIND", name: "MADE-UP INDUSTRIES" });
  // The check: a cash row's empty currency is the account's; a trade's, its asset's quote currency.
  const [cashEmpty, cashBlank, tradeEmpty, tradeBlank] = await host.checkImport([
    cashRow(a.id, ""), cashRow(a.id, " "), row(a.id, { currency: "", sourceRecordId: "t0" }), row(a.id, { currency: " ", sourceRecordId: "t1" }),
  ]);
  assert.deepEqual([cashEmpty.currency, cashEmpty.isValid], ["EUR", true]);
  assert.deepEqual([cashBlank.currency, cashBlank.isValid], [" ", false]);
  assert.deepEqual([tradeEmpty.currency, tradeEmpty.isValid], ["INR", true]);
  assert.deepEqual([tradeBlank.currency, tradeBlank.isValid], [" ", false]);
  // The import: either blank currency is the account's, before the trade is prepared.
  await host.importActivities([row(a.id, { currency: "", sourceRecordId: "i0" }), row(a.id, { currency: " ", sourceRecordId: "i1" }), cashRow(a.id, " ")]);
  assert.deepEqual(host.rows.map((r) => r.currency), ["EUR", "EUR", "EUR"]);
});

test("Codex r12 NIT 3: the fake's lookup keeps a stored symbol's padding: an EXIND trade doesn't resolve to ' EXIND '", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const padded = host.addAsset({ symbol: " EXIND ", name: "MADE-UP PADDED" });
  const [checked] = await host.checkImport([row(a.id, { sourceRecordId: "p" })]);
  assert.notEqual(checked.assetId, padded.id);
  await host.importActivities([row(a.id, { sourceRecordId: "q" })]);
  assert.notEqual(host.rows[0].assetId, padded.id);
  assert.deepEqual(host.assets.map((x) => x.symbol), [" EXIND ", "EXIND"], "a new asset beside it");
  // A case difference in the exchange is still the same asset.
  await host.importActivities([row(a.id, { sourceRecordId: "r", exchangeMic: "xnse" })]);
  assert.equal(host.assets.length, 2);
  // An asset stored with its exchange in lower case: its key doesn't match, and the fallback finds it,
  // the exchange compared ignoring ASCII case.
  const other = new FakeHost();
  const b = other.addAccount();
  const lower = other.addAsset({ symbol: "EXIND", name: "MADE-UP LOWER-CASE EXCHANGE", exchangeMic: "xnse" });
  await other.importActivities([row(b.id, { sourceRecordId: "s" })]);
  assert.equal(other.rows[0].assetId, lower.id);
  assert.equal(other.assets.length, 1);
});

test("Codex r12 NIT 4: the fake makes a new asset from the symbol parsed once, then made canonical: EXIND.NS.NS makes EXIND", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  await host.importActivities([row(a.id, { symbol: "EXIND.NS.NS", sourceRecordId: "n" })]);
  assert.deepEqual(host.assets.map((x) => x.symbol), ["EXIND"]);
});

// ---------------------------------------------------------------------------------------------------
// The round's mutation sweep: survivors given a test

test("sweep E3: a stored trade without an asset is asset-unbound's, and makes its ISIN's other stored trades no less agreed", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  // IND's asset not yet recorded on its listing (an interrupted recording), and one of its stored
  // trades without an asset.
  const { assetId, ...unrecorded } = (await readListing(w.host, IND))!;
  w.host.storage.set(listingKey(IND), serializeListing(unrecorded));
  const onIt = w.host.rows.filter((r) => r.accountId === accountId && r.assetId === assetId);
  assert.ok(onIt.length >= 2);
  onIt[0].assetId = null;
  const codes = (await evaluateDrop(w.deps, accountId, statementOf(S01))).blockers.map((b) => b.code);
  assert.ok(codes.includes("asset-unbound"), JSON.stringify(codes));
  assert.ok(!codes.includes("asset-ambiguous"), JSON.stringify(codes));
});

test("sweep F1, F2: first run's cards come in ISIN order, each named by its ISIN's first trade", async () => {
  const w = world();
  const st = {
    clientCode: "ZZ0001", period: { from: "2026-11-16", to: "2026-11-19" },
    trades: [{ name: "MADE-UP POWER" }, { name: "MADE-UP INDUSTRIES" }, { name: "MADE-UP INDUSTRIES RENAMED" }],
    isinByName: new Map([["MADE-UP POWER", POW], ["MADE-UP INDUSTRIES", IND], ["MADE-UP INDUSTRIES RENAMED", IND]]),
  } as unknown as Parameters<typeof firstRunState>[1];
  const state = await firstRunState(w.deps, st);
  assert.deepEqual(state.listingQuestions, [{ isin: IND, name: "MADE-UP INDUSTRIES" }, { isin: POW, name: "MADE-UP POWER" }]);
});
