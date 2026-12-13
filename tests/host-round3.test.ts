// Step 7, round 3 review: a test for each fix, failing before it, and for every write the tab rule
// (spec §7.2) covers that Codex reproduced. Made-up accounts, listings and amounts only. Item
// numbers are the review's (C1–C26 from Codex, agy 1–4).

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, parseRecord, serializeRecord } from "../src/core/index.ts";
import { Decimal } from "../src/wealthspectrum/decimal.ts";
import { type CallEvent, FakeHost, contractMultiplier, fakeClock } from "../src/host/fake.ts";
import {
  type HostDeps, type ImportRow, HOLDINGS_TIMEOUT_MS, IMPORT_SETTLED_MS, KeyedQueue, PendingHolds, accountChoices, assetOwnerKey, changeBlock, chooseAccount, confirmListing,
  createAccount, evaluateDrop, forgetAccount, importDrop, isOne, listingKey, listingOwnerKey, multiplierIsOne, parseAccounting, rankResults, readListing,
  readSalt, recordAssetIdHeld, rustDecimalFromF64, rustDecimalFromStr, sdkPort, secureUuid, serdeJsonValue, suggestListings,
} from "../src/host/index.ts";
import { csvDrop } from "./support/csv-drop.ts";
import { IND, POW, TEX, TZ, type World, answerFirstRun, restart, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];

const recordText = (w: World, accountId: string) => w.host.storage.get(accountKey(accountId));
const recordOf = (w: World, accountId: string): AccountRecord | undefined => {
  const t = recordText(w, accountId);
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
/** IND confirmed as the existing EXIND asset (never preselected), then the rest of the first run. */
async function answerWithExisting(w: World): Promise<string> {
  const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
  const existing = s.options.findIndex((o) => o.result.existingAssetId !== undefined);
  assert.ok(existing >= 0);
  assert.equal((await confirmListing(w.host, w.deps.locks, IND, s.options[existing])).ok, true);
  return answerFirstRun(w, statementOf(S01));
}
const failCheckImport = (h: FakeHost) => h.hooks.push((e) => {
  if (e.name === "checkImport" && e.phase === "before") throw new Error("unreachable");
});
/** A record as another tab would leave it: the same generation, its batch marked submitted. */
const markedByAnotherTab = (w: World, accountId: string) => {
  const r = recordOf(w, accountId)!;
  const text = serializeRecord({ ...r, batch: { ...r.batch!, submittedAt: 1, submissionId: "sub-other" } });
  w.host.storage.set(accountKey(accountId), text);
  return text;
};
/** Two clocks a test moves separately: the wall clock (`now`) and the monotonic one. */
function splitClock(start: number) {
  const c = { wall: start, mono: 0 };
  return { c, clock: { now: () => c.wall, monotonic: () => c.mono, sleep: async () => {} } };
}

// ---------------------------------------------------------------------------------------------------
// C1: Forget compares the exact record text

test("C1: another tab marking the batch submitted after Forget saw no activities stops Forget before it writes anything", async () => {
  const { w, accountId } = await inception();
  failCheckImport(w.host);
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.hooks = [];
  let marked: string | undefined;
  w.host.hooks.push((e) => {
    if (e.name === "listActivities" && e.phase === "after" && marked === undefined) marked = markedByAnotherTab(w, accountId);
  });
  const o = await forgetAccount(w.deps, accountId);
  assert.deepEqual(o, { kind: "stopped", reason: "record-changed" });
  assert.equal(recordText(w, accountId), marked, "the other tab's record stands");
});

test("C1: a record changed after Forget's `forgetting` write stops it before the next delete", async () => {
  const { w, accountId } = await afterS01();
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  let deletes = 0;
  let changed: string | undefined;
  w.host.hooks.push((e) => {
    if (e.name === "storageDelete" && e.phase === "after" && ++deletes === 1) {
      const r = recordOf(w, accountId)!;
      changed = serializeRecord({ ...r, digest: "e".repeat(64) });
      w.host.storage.set(accountKey(accountId), changed);
    }
  });
  assert.deepEqual(await forgetAccount(w.deps, accountId), { kind: "stopped", reason: "record-changed" });
  assert.equal(deletes, 1);
  assert.equal(recordText(w, accountId), changed);
});

// ---------------------------------------------------------------------------------------------------
// C2: a mapping change against a batch staged in another tab, and the import against a changed mapping

const madeUp = (symbol: string) => ({
  symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", longName: "MADE-UP LTD",
});

test("C2: a mapping change runs its guard again right before its write: a batch staged meanwhile stops it", async () => {
  const { w, accountId } = await afterS01();
  const first = await rankResults(w.host, TEX, [madeUp("EXTEXA")]);
  assert.equal((await confirmListing(w.host, w.deps.locks, TEX, first.options[0])).ok, true);
  const before = w.host.storage.get(listingKey(TEX));
  const second = await rankResults(w.host, TEX, [madeUp("EXTEXB")]);
  w.host.hooks.push((e) => {
    // Another tab stages a batch (planned with the old listing) once the guard has scanned.
    if (e.name === "storageSet" && e.phase === "after" && e.args[0] === listingOwnerKey("XNSE", "EXTEXB")) {
      const r = recordOf(w, accountId)!;
      w.host.storage.set(accountKey(accountId), serializeRecord({ ...r, batch: { from: "2026-11-20", to: "2026-11-20", planHash: "c".repeat(64) } }));
    }
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, TEX, second.options[0]), { ok: false, reason: "open-batch" });
  assert.equal(w.host.storage.get(listingKey(TEX)), before, "the mapping the batch was planned with stands");
});

test("C2: the import re-reads mappings and owners right before submitting: a change in another tab sends nothing", async () => {
  const { w, accountId } = await inception();
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "after") w.host.storage.delete(listingOwnerKey("XNSE", "EXIND"));
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "listing-changed", JSON.stringify(o));
  assert.equal(w.host.calls.includes("importActivities"), false);
  assert.equal(recordOf(w, accountId)!.batch!.submittedAt, undefined, "not marked");
});

// ---------------------------------------------------------------------------------------------------
// C3: the hold on the monotonic clock

test("C3: a forward wall-clock jump doesn't end the hold in the session that submitted", async () => {
  const { w, accountId } = await inception();
  const { c, clock } = splitClock(w.clock.now());
  const deps: HostDeps = { ...w.deps, clock };
  w.host.importMode = "late";
  await importDrop(deps, await evaluateDrop(deps, accountId, statementOf(S01)));
  w.host.importMode = "normal";
  c.wall += 3_600_000;
  assert.deepEqual((await evaluateDrop(deps, accountId, statementOf(S01))).blockers, [{ code: "import-pending" }]);
  assert.equal((await forgetAccount(deps, accountId)).kind, "import-pending");
  c.mono += IMPORT_SETTLED_MS;
  assert.deepEqual((await evaluateDrop(deps, accountId, statementOf(S01))).blockers, []);
});

test("C3: a later session waits a full ten minutes from when it first sees the batch, and the wall clock's ten minutes too", async () => {
  const { w, accountId } = await inception();
  const { c, clock } = splitClock(w.clock.now());
  w.host.importMode = "late";
  await importDrop({ ...w.deps, clock }, await evaluateDrop({ ...w.deps, clock }, accountId, statementOf(S01)));
  w.host.importMode = "normal";
  // A reload: a new session, whose clock started later, after the wall clock jumped well past the mark.
  c.wall += 3_600_000;
  c.mono = 5_000_000;
  const later: HostDeps = { ...restart(w).deps, clock };
  assert.deepEqual((await evaluateDrop(later, accountId, statementOf(S01))).blockers, [{ code: "import-pending" }], "first seen now");
  c.mono += IMPORT_SETTLED_MS - 1;
  assert.deepEqual((await evaluateDrop(later, accountId, statementOf(S01))).blockers, [{ code: "import-pending" }]);
  c.mono += 1;
  assert.deepEqual((await evaluateDrop(later, accountId, statementOf(S01))).blockers, []);
  // Both must hold: a session that's waited ten minutes still waits for the wall clock's.
  const fresh: HostDeps = { ...restart(w).deps, clock };
  c.wall = recordOf(w, accountId)!.batch!.submittedAt! + 1_000;
  await evaluateDrop(fresh, accountId, statementOf(S01));
  c.mono += IMPORT_SETTLED_MS;
  assert.deepEqual((await evaluateDrop(fresh, accountId, statementOf(S01))).blockers, [{ code: "import-pending" }], "the wall clock's ten minutes aren't up");
});

// ---------------------------------------------------------------------------------------------------
// C4: manually priced assets

test("C4: a manually priced asset checkImport resolves to is refused before anything is sent, and no quote is written", async () => {
  const w = world();
  w.host.addAsset({ symbol: "EXIND", name: "EXAMPLE INDUSTRIES LTD", quoteMode: "MANUAL" });
  const accountId = await answerWithExisting(w);
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "asset-manual", JSON.stringify(o));
  assert.equal(w.host.calls.includes("importActivities"), false);
  assert.deepEqual(w.host.quotes, []);
});

test("C4: a recorded asset switched to manual pricing refuses the next drop; the fake writes a quote from a trade on one", async () => {
  const { w, accountId } = await afterS01();
  const assetId = (await readListing(w.host, IND))!.assetId!;
  w.host.assets.find((a) => a.id === assetId)!.quoteMode = "MANUAL";
  const e = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.ok(e.blockers.some((b) => b.code === "asset-manual"), JSON.stringify(e.blockers));
  const before = w.host.snapshot();
  assert.equal((await importDrop(w.deps, e)).kind, "refused");
  assert.equal(w.host.snapshot(), before);
  // What the refusal prevents: 3.13.1 writes the trade's price into the asset's quotes.
  w.host.addAccount({ id: "acct-x" });
  await w.host.importActivities([{
    accountId: "acct-x", activityType: "BUY", symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId, quantity: "1", unitPrice: "10",
    amount: "10", fee: "0", tax: "0", currency: "INR", date: "2026-11-16T03:30:01Z", isDraft: false, isValid: true, sourceRecordId: "x",
  } as unknown as ImportRow]);
  assert.deepEqual(w.host.quotes, [{ assetId, date: "2026-11-16", price: "10" }]);
});

// ---------------------------------------------------------------------------------------------------
// C5, C6: publication's re-reads

test("C5: a record changed before an interval key's write stops the publish there, the change kept", async () => {
  const { w, accountId } = await inception();
  let writes = 0;
  let changed: string | undefined;
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "before" && String(e.args[0]).startsWith("interval:") && ++writes === 2) {
      changed = serializeRecord({ ...recordOf(w, accountId)!, digest: "e".repeat(64) });
      w.host.storage.set(accountKey(accountId), changed);
    }
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.stage === "publish" && o.error.code === "record-changed", JSON.stringify(o));
  assert.equal(writes, 2, "no interval key after the change");
  assert.equal(recordText(w, accountId), changed);
});

test("C5: a record changed during the final validation's timezone read isn't overwritten by the checkpoint", async () => {
  const { w, accountId } = await inception();
  let publishing = false;
  let changed: string | undefined;
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("interval:")) publishing = true;
    if (publishing && e.name === "timezone" && e.phase === "after" && changed === undefined) {
      changed = serializeRecord({ ...recordOf(w, accountId)!, digest: "e".repeat(64) });
      w.host.storage.set(accountKey(accountId), changed);
    }
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "record-changed", JSON.stringify(o));
  assert.equal(recordText(w, accountId), changed);
});

test("C6: a manual activity added during checkImport stops the import before anything is sent", async () => {
  const { w, accountId } = await afterS01();
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "after") w.host.addForeignRow(accountId);
  });
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  assert.ok(o.kind === "failed" && o.error.code === "activities-changed", JSON.stringify(o));
  assert.equal(w.host.calls.slice(base).includes("importActivities"), false);
});

test("C6: a committed row edited during an interval write isn't published under a stale digest", async () => {
  const { w, accountId } = await afterS01();
  let edited = false;
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("interval:") && !edited) {
      edited = true;
      w.host.addonRows(accountId).find((r) => r.activityType === "DEPOSIT")!.amount = "10001";
    }
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  assert.ok(o.kind === "failed" && o.error.code === "read-back", JSON.stringify(o));
  assert.equal(recordOf(w, accountId)!.to, "2026-11-19", "not published");
});

// ---------------------------------------------------------------------------------------------------
// C7, C8: asset bindings and every concrete asset

test("C7: a substitute asset from the first attempt is refused on the retry: the batch keeps the asset it sent", async () => {
  const w = world();
  const existing = w.host.addAsset({ symbol: "EXIND", name: "EXAMPLE INDUSTRIES LTD" });
  const accountId = await answerWithExisting(w);
  // The asset goes away right after the mark: 3.13.1 drops the sent ID and resolves another.
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && e.args[0] === accountKey(accountId) && parseRecord(String(e.args[1]))?.batch?.submittedAt !== undefined) {
      w.host.assets = w.host.assets.filter((a) => a.id !== existing.id);
    }
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.hooks = [];
  assert.ok(o.kind === "failed" && o.error.code === "asset-unresolved", JSON.stringify(o));
  assert.deepEqual(recordOf(w, accountId)!.batch!.assets, { [IND]: existing.id }, "the binding is kept with the mark");
  const substitute = w.host.addonRows(accountId).find((r) => r.activityType === "BUY" && r.assetId !== null && r.assetId !== existing.id);
  assert.ok(substitute, "stored on another asset with the same profile");
  // The retry finds the substitute and refuses it, rather than adopting it.
  const e = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(e.blockers.some((b) => b.code === "asset-substituted" && b.security === e.isins.indexOf(IND)), JSON.stringify(e.blockers));
  const before = w.host.snapshot();
  assert.equal((await importDrop(w.deps, e)).kind, "refused");
  assert.equal(w.host.snapshot(), before);
});

test("C7: the fake drops a sent asset ID that's gone, or no longer the row's identity, and resolves by instrument key, as 3.13.1 does", async () => {
  const host = new FakeHost();
  host.addAccount({ id: "acct-x" });
  const other = host.addAsset({ symbol: "EXPOW" });
  const row = (assetId: string, id: string) => ({
    accountId: "acct-x", activityType: "BUY", symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId, quantity: "1", unitPrice: "10",
    amount: "10", fee: "0", tax: "0", currency: "INR", date: "2026-11-16T03:30:01Z", isDraft: false, isValid: true, sourceRecordId: id,
  }) as unknown as ImportRow;
  await host.importActivities([row("asset-gone", "a"), row(other.id, "b")]);
  const stored = host.rows.map((r) => r.assetId);
  const exind = host.assets.find((a) => a.symbol === "EXIND")!;
  assert.deepEqual(stored, [exind.id, exind.id], "both on the EXIND asset created by key, neither on the one sent");
});

test("C8: a recorded asset's multiplier changed during checkImport is refused before sending", async () => {
  const { w, accountId } = await afterS01();
  const assetId = (await readListing(w.host, POW))!.assetId!;
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "after") w.host.assets.find((a) => a.id === assetId)!.metadata = { contractMultiplier: 2 };
  });
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", JSON.stringify(o));
  assert.equal(w.host.calls.slice(base).includes("importActivities"), false);
});

// ---------------------------------------------------------------------------------------------------
// C9: stale holdings

/** An inception (a deposit and an ETF bought), then a fee-free round trip that leaves every compared holdings value as it was. */
function roundTrip() {
  const first = csvDrop({
    from: "2026-11-16", to: "2026-11-16", trades: [{ sec: "ETF", date: "2026-11-16", price: "100" }],
    rows: [{ kind: "dep", date: "2026-11-16", amount: "1000", balance: "1000" }, { kind: "buy", sec: "ETF", date: "2026-11-16", amount: "100", balance: "900" }],
  });
  const second = csvDrop({
    from: "2026-11-17", to: "2026-11-17", opening: "900",
    trades: [{ sec: "IND", date: "2026-11-17", price: "100" }, { sec: "IND", side: "Sell", date: "2026-11-17", price: "100" }],
    rows: [{ kind: "buy", sec: "IND", date: "2026-11-17", amount: "100", balance: "800" }, { kind: "sell", sec: "IND", date: "2026-11-17", amount: "100", balance: "900" }],
    gains: [{ sec: "IND", saleDate: "2026-11-17", qty: "1", saleAmount: "100", ref: "R1", purchaseDate: "2026-11-17", purchaseAmount: "100", gain: "0" }],
    lots: [{ sec: "ETF", date: "2026-11-16", price: "100" }],
  });
  return { first, second };
}

async function afterFirst() {
  const w = world();
  const { first, second } = roundTrip();
  const accountId = await answerFirstRun(w, first);
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, first))).kind, "imported");
  await answerFirstRun(w, second);
  return { w, accountId, second };
}

test("C9: a drop that leaves every compared holdings value unchanged passes against stale holdings (the documented limit, §6)", async () => {
  const { w, accountId, second } = await afterFirst();
  // Wealthfolio never recalculates or signals: its last holdings still read as the replay's.
  w.host.autoRecalculate = false;
  w.host.emitEvents = false;
  const start = w.clock.now();
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, second));
  assert.equal(o.kind, "imported", JSON.stringify(o));
  assert.equal(w.clock.now() - start, 2_000, "without a completion event, a second matching read one poll later decides");
});

test("C9: an error event during that second look fails the import; a completion event after import decides at once", async () => {
  {
    const { w, accountId, second } = await afterFirst();
    w.host.autoRecalculate = false;
    w.host.emitEvents = false;
    let reads = 0;
    w.host.hooks.push((e) => {
      if (e.name === "holdings" && e.phase === "after" && ++reads === 1) queueMicrotask(() => setTimeout(() => w.host.emitError(), 0));
    });
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, second));
    assert.ok(o.kind === "failed" && o.error.code === "recalculation-error", JSON.stringify(o));
  }
  {
    const { w, accountId, second } = await afterFirst();
    const start = w.clock.now();
    assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, second))).kind, "imported");
    assert.equal(w.clock.now() - start, 0, "the read after this run's completion event is fresh");
  }
});

// ---------------------------------------------------------------------------------------------------
// C10: a listing claim re-reads ownership right before the owner key's write

test("C10: another tab confirming the same listing for another ISIN while this one indexes: this one is refused, the other's owner key kept", async () => {
  const w = world();
  w.host.loadExchangeTable = async () => ({ date: "2026-12-12", listings: {} });
  const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
  const option = s.options.find((item) => item.listing?.symbol === "EXIND")!;
  let other: Promise<unknown> | undefined;
  w.host.hooks.push(async (e) => {
    if (e.name === "storageSet" && e.phase === "after" && e.args[0] === "isins" && other === undefined) {
      other = confirmListing(w.host, new KeyedQueue(), POW, option);
      assert.deepEqual(await other, { ok: true, listing: { ...option.listing, name: option.result.longName } });
    }
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, IND, option), { ok: false, reason: "listing-taken" });
  assert.equal(w.host.storage.get(listingOwnerKey("XNSE", "EXIND")), POW);
  assert.equal(w.host.storage.has(listingKey(IND)), false);
});

test("tab rule: an asset's recording re-reads the mapping right before writing it", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.ok(accountId);
  const mapping = (await readListing(w.host, IND))!;
  const asset = w.host.addAsset({ symbol: "EXIND" });
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && e.args[0] === assetOwnerKey(asset.id)) {
      w.host.storage.set(listingKey(IND), JSON.stringify({ ...mapping, providerId: "OTHER" }));
    }
  });
  await assert.rejects(recordAssetIdHeld(w.host, IND, asset.id, mapping), (e: unknown) => (e as { code?: string }).code === "listing-changed");
  assert.equal(JSON.parse(w.host.storage.get(listingKey(IND))!).assetId, undefined);
});

test("tab rule: choosing re-reads the account's record, and creating re-reads the saved choice, right before the client key's write", async () => {
  const fp = "f".repeat(64);
  {
    const host = new FakeHost();
    const acct = host.addAccount({ name: "Made-up empty" });
    host.hooks.push((e) => {
      if (e.name === "listActivities" && e.phase === "after") host.storage.set(accountKey(acct.id), "{another tab's}");
    });
    assert.deepEqual(await chooseAccount(host, new KeyedQueue(), fp, acct.id), { ok: false, reason: "changed" });
    assert.equal(host.storage.has(`client:${fp}`), false);
  }
  {
    const host = new FakeHost();
    host.hooks.push((e) => {
      if (e.name === "createAccount" && e.phase === "after") host.storage.set(`client:${fp}`, "acct-other");
    });
    const r = await createAccount(host, new KeyedQueue(), fp);
    assert.ok(!r.ok && r.reason === "not-remembered", JSON.stringify(r));
    assert.equal(host.storage.get(`client:${fp}`), "acct-other", "another tab's choice isn't overwritten");
  }
});

// ---------------------------------------------------------------------------------------------------
// C13, C14, C15, C16, C17, C18, C24: decoding and shapes

test("C13: metadata serde_json refuses is unreadable, whole-document: an out-of-range number, a lone surrogate, nesting 128 deep", () => {
  const deep = (n: number) => "[".repeat(n) + "]".repeat(n);
  assert.ok(serdeJsonValue(deep(127)));
  assert.equal(serdeJsonValue(deep(128)), undefined);
  assert.equal(serdeJsonValue('{"a":{"b":' + deep(126) + "}}"), undefined, "objects count too");
  for (const bad of ['{"accounting":{"settingsJson":1e999}}', '{"x":-1e999}', '{"x":"\\ud800"}', '{"\\udc00":1}', '{"x":"\\ud800\\u0041"}', `{"x":${deep(127)}}`]) {
    assert.equal(serdeJsonValue(bad), undefined, bad);
    assert.deepEqual(parseAccounting(bad), { ok: false }, bad);
  }
  for (const good of ['{"x":"\\ud83d\\ude00"}', '{"x":1e-999}', '{"x":123456789012345678901234567890}']) {
    assert.ok(serdeJsonValue(good), good);
    assert.equal(parseAccounting(good).ok, true, good);
  }
});

test("C14: the multiplier as rust_decimal 1.43.0 reads it, in the guard and the fake alike", () => {
  const p = (contractMultiplier: unknown) => ({ id: "a", metadata: { contractMultiplier } }) as never;
  // Numbers through Decimal::from_f64, which rounds a double's excess bits away.
  assert.ok(isOne(rustDecimalFromF64(1.0000000000000002)!));
  assert.equal(rustDecimalFromF64(0.1)!.mantissa, 1n);
  assert.equal(rustDecimalFromF64(1e30), undefined, "past 96 bits: none, so the default 1");
  for (const v of [1.0000000000000002, 1e30, 1, -2, 0]) assert.equal(multiplierIsOne(p(v)), true, String(v));
  for (const v of [1.000000000000001, 2, 0.5]) assert.equal(multiplierIsOne(p(v)), false, String(v));
  // Text through Decimal::from_str: rounded on the 29th fractional digit; anything it refuses is the default 1.
  assert.equal(rustDecimalFromStr("1.00000000000000000000000000004") !== "error" && isOne(rustDecimalFromStr("1.00000000000000000000000000004") as never), true);
  for (const v of ["1.00000000000000000000000000004", "0.99999999999999999999999999995", "1.", "+1", " 2", "2 ", "abc", "-5", "0", ""]) assert.equal(multiplierIsOne(p(v)), true, v);
  for (const v of ["1.0000000000000000000000000001", "2", ".5", "1_0", "2e0"]) assert.equal(multiplierIsOne(p(v)), false, v);
  // An exponent as the crate reads it (from_scientific_lossy): 1e0 and 10E-1 are 1.
  for (const v of ["1e0", "10E-1", "1E+0"]) assert.equal(multiplierIsOne(p(v)), true, v);
  // The fake reads it the same way.
  const asset = (v: unknown) => ({ id: "a", symbol: "S", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", metadata: { contractMultiplier: v } });
  assert.equal(contractMultiplier(asset(1.0000000000000002)).toString(), "1");
  assert.equal(contractMultiplier(asset("0.99999999999999999999999999995")).toString(), "1");
  assert.equal(contractMultiplier(asset(" 2")).toString(), "1");
  assert.equal(contractMultiplier(asset("1.0000000000000000000000000001")).toString(), "1.0000000000000000000000000001");
});

test("C15: a stored trade's profile with an empty or blank symbol or exchange proves nothing: the change is unprovable", async () => {
  for (const [symbol, mic] of [["", "XNSE"], ["  ", "XNSE"], ["EXIND", ""], ["EXIND", " XNSE"]]) {
    const host = new FakeHost();
    const acct = host.addAccount();
    host.storage.set(accountKey(acct.id), serializeRecord({ fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: "b".repeat(64), intervalDates: [] }));
    host.addForeignRow(acct.id, { activityType: "BUY", assetId: "asset-x", sourceRecordId: `addon:pms-importer:ws1:${"1".repeat(64)}` });
    host.assetProfile = async (id: string) => ({ id, instrumentSymbol: symbol, instrumentExchangeMic: mic }) as never;
    assert.equal(await changeBlock(host, { symbol: "EXOTHER", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" }), "unprovable", JSON.stringify([symbol, mic]));
  }
});

test("C16: an account whose name is blank under Wealthfolio's whitespace rule isn't offered, even with this client's record", async () => {
  const fp = "f".repeat(64);
  for (const name of ["", "   ", "\u0085", " "]) {
    const host = new FakeHost();
    const acct = host.addAccount({ name });
    host.storage.set(accountKey(acct.id), serializeRecord({ fingerprint: fp, timezone: TZ, generation: "g", to: "2026-11-19", digest: "b".repeat(64), intervalDates: [] }));
    const c = await accountChoices(host, fp);
    assert.deepEqual([c.offered.length, c.unreadable], [0, 1], JSON.stringify(name));
  }
});

test("C17: without randomUUID (plain HTTP), the generation is a version 4 UUID from getRandomValues", () => {
  let calls = 0;
  const uuid = secureUuid({
    getRandomValues: <T extends ArrayBufferView | null>(a: T) => {
      calls++;
      (a as unknown as Uint8Array).fill(0xff);
      return a;
    },
  });
  assert.equal(calls, 1);
  assert.equal(uuid, "ffffffff-ffff-4fff-bfff-ffffffffffff");
  assert.match(secureUuid({ getRandomValues: (a) => a }), /^00000000-0000-4000-8000-000000000000$/);
  assert.equal(secureUuid({ getRandomValues: () => { throw new Error("unused"); }, randomUUID: () => "from-randomUUID" }), "from-randomUUID");
});

test("C18: the fake skips a record ID repeated within one import, unless forced, and counts it a duplicate", async () => {
  const host = new FakeHost();
  host.addAccount({ id: "acct-x" });
  const row = { accountId: "acct-x", activityType: "DEPOSIT", symbol: "", amount: "1", fee: "0", tax: "0", currency: "INR", date: "2026-11-16T03:30:01Z", isDraft: false, isValid: true, sourceRecordId: "r1" } as unknown as ImportRow;
  const r = await host.importActivities([row, { ...row, amount: "2" }, { ...row, sourceRecordId: "r2" }]);
  assert.deepEqual([r.summary!.imported, r.summary!.duplicates, host.rows.map((x) => x.amount)], [2, 1, ["1", "1"]]);
  const forced = await host.importActivities([{ ...row, sourceRecordId: "r3" }, { ...row, sourceRecordId: "r3", forceImport: true } as ImportRow]);
  assert.equal(forced.summary!.imported, 2);
});

test("C24: a salt that isn't text is malformed, even one whose text form would match", async () => {
  const host = new FakeHost();
  host.storageGet = async () => ["a".repeat(64)] as never;
  await assert.rejects(readSalt(host), (e: unknown) => (e as { code?: string }).code === "salt-malformed");
});

// ---------------------------------------------------------------------------------------------------
// C19 (R20), C20 (L36), C21: the sweep's survivors

test("C19 (R20): a recovered asset renamed during checkImport so another ISIN resolves to it: refused before anything is sent", async () => {
  const { w, accountId } = await inception();
  // The first attempt stores IND's trades only (its asset unrecorded), and fails.
  const real = w.host.importActivities.bind(w.host);
  w.host.importActivities = async (rows) => real(rows.filter((r) => !(r.activityType === "BUY" || r.activityType === "SELL") || r.symbol === "EXIND"));
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed");
  delete (w.host as { importActivities?: unknown }).importActivities;
  const x = w.host.addonRows(accountId).find((r) => r.activityType === "BUY" && r.assetId !== null)!.assetId!;
  // The retry: IND's trades are all stored (none to send); during checkImport X becomes POW's listing,
  // so POW's rows resolve to X.
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const stored = w.host.addonRows(accountId).length;
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "before") {
      const a = w.host.assets.find((y) => y.id === x)!;
      a.symbol = "EXPOW";
    }
  });
  const r = await importDrop(w.deps, screen);
  assert.ok(r.kind === "failed" && r.error.code === "check-import-asset", JSON.stringify(r));
  assert.equal(w.host.addonRows(accountId).length, stored, "no row stored");
  assert.equal(w.host.calls.filter((c) => c === "importActivities").length, 1, "only the first attempt imported");
});

test("C20 (L36): an unreadable entry with a usable ID on the first read, gone on the second, still blocks a mapping change", async () => {
  const { w } = await afterS01();
  let lists = 0;
  const real = w.host.listAccounts.bind(w.host);
  w.host.listAccounts = async () => {
    const accounts = await real();
    return (++lists === 1 ? [...accounts, { id: "acct-odd", name: 5 }] : accounts) as never;
  };
  const mapping = { symbol: "EXOTHER", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" };
  assert.equal(await changeBlock(w.host, mapping), "unprovable");
});

test("C21: the SDK port's import calls activities.import with the rows as given, exact decimal and date text, and returns its summary", async () => {
  const seen: [string, unknown[]][] = [];
  const summary = { summary: { success: true, imported: 1 }, persistedRows: [{}] };
  const rec = (name: string, value: unknown = []) => async (...args: unknown[]) => {
    seen.push([name, args]);
    return value;
  };
  const api = { activities: { getAll: rec("activities.getAll"), checkImport: rec("activities.checkImport"), import: rec("activities.import", summary) } };
  const port = sdkPort(api as never);
  const row = { activityType: "BUY", amount: "1099511627000.1473", quantity: "0.001", unitPrice: "12345678901234.567", date: "2026-11-16T03:30:01.0000015Z", sourceRecordId: "r" };
  assert.equal(await port.importActivities([row as never]), summary);
  assert.deepEqual(seen, [["activities.import", [[row]]]]);
  assert.equal(typeof ((seen[0][1][0] as unknown[])[0] as { amount: unknown }).amount, "string");
});

// ---------------------------------------------------------------------------------------------------
// C25

test("C25: rows flagged for review record nothing; once deleted and the account forgotten, the mapping can change", async () => {
  const { w, accountId } = await inception();
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "after") w.host.addonRows(accountId).find((r) => r.activityType === "BUY")!.needsReview = true;
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "read-back");
  w.host.hooks = [];
  assert.equal((await readListing(w.host, IND))!.assetId, undefined);
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  w.clock.advance(IMPORT_SETTLED_MS);
  assert.deepEqual(await forgetAccount(w.deps, accountId), { kind: "forgotten" });
  const change = await rankResults(w.host, IND, [madeUp("EXINDB")]);
  assert.equal((await confirmListing(w.host, w.deps.locks, IND, change.options[0])).ok, true);
  assert.equal((await readListing(w.host, IND))!.symbol, "EXINDB");
});

// The fake's clocks and holds, as the add-on's own deps build them.
test("deps: a fresh session's holds start empty; the add-on's default deps share one record", async () => {
  const holds = new PendingHolds();
  const clock = fakeClock(1_000_000);
  const key = PendingHolds.key("a", "sub-1");
  assert.equal(holds.remaining(key, 1_000_000, clock), IMPORT_SETTLED_MS);
  clock.advance(IMPORT_SETTLED_MS);
  assert.equal(holds.remaining(key, 1_000_000, clock), undefined);
  const { hostDeps, pendingHolds } = await import("../src/host/index.ts");
  assert.equal(hostDeps(new FakeHost()).holds, pendingHolds);
  assert.ok(Decimal.parse("1"));
  void ({} as CallEvent);
});

// ---------------------------------------------------------------------------------------------------
// Edges the round 3 sweep asked for

test("C6: another tab's add-on rows appearing during checkImport stop the import before anything is sent", async () => {
  const { w, accountId } = await afterS01();
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "after") {
      const row = w.host.addonRows(accountId)[0];
      w.host.rows.push({ ...row, id: "row-other-tab", sourceRecordId: `addon:pms-importer:ws1:${"9".repeat(64)}`, date: "2026-11-20T03:30:01+00:00" });
    }
  });
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  assert.ok(o.kind === "failed" && o.error.code === "activities-changed", JSON.stringify(o));
  assert.equal(w.host.calls.slice(base).includes("importActivities"), false);
});

test("C3, Codex r14 3: the session that submitted measures its hold from the mark, not from when it next looks, however long `import` took to fail", async () => {
  const { w, accountId } = await inception();
  const { c, clock } = splitClock(w.clock.now());
  const deps: HostDeps = { ...w.deps, clock };
  w.host.importMode = "late";
  // The lost reply takes a minute to come back as a failure.
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "before") {
      c.mono += 60_000;
      c.wall += 60_000;
    }
  });
  await importDrop(deps, await evaluateDrop(deps, accountId, statementOf(S01)));
  w.host.hooks = [];
  w.host.importMode = "normal";
  w.host.abandon();
  // Nine minutes after the mark: still held.
  c.mono += IMPORT_SETTLED_MS - 120_000;
  c.wall += IMPORT_SETTLED_MS - 120_000;
  assert.deepEqual((await evaluateDrop(deps, accountId, statementOf(S01))).blockers, [{ code: "import-pending" }]);
  // Ten minutes after the mark, on both clocks: recovery and Forget both go ahead.
  c.mono += 60_000;
  c.wall += 60_000;
  assert.deepEqual((await evaluateDrop(deps, accountId, statementOf(S01))).blockers, [], "ten minutes after the mark, on both clocks");
  assert.equal((await forgetAccount(deps, accountId)).kind, "forgotten");
});

test("C9: an event from before this run's import (another account's recalculation) doesn't make a read fresh", async () => {
  const { w, accountId, second } = await afterFirst();
  w.host.autoRecalculate = false;
  w.host.emitEvents = false;
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "after") w.host.emitComplete();
  });
  const start = w.clock.now();
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, second))).kind, "imported");
  assert.equal(w.clock.now() - start, 2_000, "it waited for the second look");
});

test("C9, Codex r14 1: a completion during the last zone read before `import` doesn't make a read fresh: one stale match publishes nothing", async () => {
  const { w, accountId, second } = await afterFirst();
  w.host.autoRecalculate = false;
  w.host.emitEvents = false;
  const to = parseRecord(w.host.storage.get(accountKey(accountId))!)!.to;
  // An earlier recalculation completes as each zone read before `import` returns, the last one
  // (right before `import`) included.
  let imported = false;
  let emitted = 0;
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "before") imported = true;
    if (!imported && e.name === "timezone" && e.phase === "after") {
      w.host.emitComplete();
      emitted++;
    }
  });
  // The stale holdings match once, then never again.
  const real = w.host.holdings.bind(w.host);
  let reads = 0;
  w.host.holdings = async (id: string) => (++reads === 1 ? real(id) : []);
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, second));
  assert.ok(emitted >= 2, "a completion during the last zone read too");
  assert.ok(o.kind === "failed" && o.stage === "wait" && o.error.code === "holdings-timeout", JSON.stringify(o));
  assert.equal(parseRecord(w.host.storage.get(accountKey(accountId))!)!.to, to, "the checkpoint stays where it was");
});

test("C9: a mismatch between two matches starts the second look over", async () => {
  const { w, accountId, second } = await afterFirst();
  w.host.autoRecalculate = false;
  w.host.emitEvents = false;
  const real = w.host.holdings.bind(w.host);
  let reads = 0;
  w.host.holdings = async (id: string) => (++reads === 2 ? [] : real(id));
  const start = w.clock.now();
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, second))).kind, "imported");
  assert.equal(w.clock.now() - start, 6_000, "match, mismatch, match, match");
});

test("tab rule: confirming re-reads the owner key and the mapping right before the mapping's write", async () => {
  for (const what of ["owner", "mapping"] as const) {
    const w = world();
    const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
    const option = s.options[s.preselected!];
    w.host.hooks.push((e) => {
      if (e.name === "storageSet" && e.phase === "after" && e.args[0] === listingOwnerKey("XNSE", "EXIND")) {
        if (what === "owner") w.host.storage.set(listingOwnerKey("XNSE", "EXIND"), POW);
        else w.host.storage.set(listingKey(IND), JSON.stringify({ symbol: "EXOTHER", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" }));
      }
    });
    assert.deepEqual(await confirmListing(w.host, w.deps.locks, IND, option), { ok: false, reason: "changed" }, what);
    if (what === "mapping") assert.equal(JSON.parse(w.host.storage.get(listingKey(IND))!).symbol, "EXOTHER", "the other tab's mapping stands");
    else assert.equal(w.host.storage.has(listingKey(IND)), false);
  }
});

test("tab rule: clearing a deleted asset re-reads the mapping right before writing it", async () => {
  const { w } = await afterS01();
  w.host.build = "web";
  const mapping = (await readListing(w.host, IND))!;
  w.host.assets = w.host.assets.filter((a) => a.id !== mapping.assetId);
  w.host.hooks.push((e) => {
    // Another tab changes the mapping while the profile is read (the read itself rejects: the asset is gone).
    if (e.name === "assetProfile" && e.phase === "before") w.host.storage.set(listingKey(IND), JSON.stringify({ ...mapping, providerId: "OTHER" }));
  });
  const { clearDeletedAsset } = await import("../src/host/index.ts");
  assert.deepEqual(await clearDeletedAsset(w.host, w.deps.locks, IND), { ok: false, reason: "not-deleted" });
  assert.equal(JSON.parse(w.host.storage.get(listingKey(IND))!).assetId, mapping.assetId);
});

test("C4: a profile without a quote mode 3.13.1 gives isn't taken for a market-priced listing", async () => {
  const { w, accountId } = await afterS01();
  const real = w.host.assetProfile.bind(w.host);
  w.host.assetProfile = async (id: string) => {
    const { quoteMode: _, ...rest } = (await real(id)) as unknown as Record<string, unknown>;
    return rest as never;
  };
  const e = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.ok(e.blockers.some((b) => b.code === "asset-changed"), JSON.stringify(e.blockers));
});

// ---------------------------------------------------------------------------------------------------
// Survivors of the round 4 sweep

test("C7 (Y3): another account's import recording the substitute doesn't make it this batch's asset", async () => {
  const w = world();
  const existing = w.host.addAsset({ symbol: "EXIND", name: "EXAMPLE INDUSTRIES LTD" });
  const a = await answerWithExisting(w);
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && e.args[0] === accountKey(a) && parseRecord(String(e.args[1]))?.batch?.submittedAt !== undefined) {
      w.host.assets = w.host.assets.filter((x) => x.id !== existing.id);
    }
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, a, statementOf(S01)))).kind, "failed");
  w.host.hooks = [];
  // Another client's account imports the same security: it resolves to the substitute and records it.
  const other = csvDrop({
    code: "ZZ0002", from: "2026-11-16", to: "2026-11-16", trades: [{ sec: "IND", date: "2026-11-16", price: "100" }],
    rows: [{ kind: "dep", date: "2026-11-16", amount: "1000", balance: "1000" }, { kind: "buy", sec: "IND", date: "2026-11-16", amount: "100", balance: "900" }],
  });
  const b = await answerFirstRun(w, other);
  assert.notEqual(b, a);
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, b, other))).kind, "imported");
  const recorded = (await readListing(w.host, IND))!.assetId!;
  assert.ok(recorded !== existing.id);
  const e = await evaluateDrop(w.deps, a, statementOf(S01));
  assert.ok(e.blockers.some((x) => x.code === "asset-substituted" && x.security === e.isins.indexOf(IND)), JSON.stringify(e.blockers));
  assert.equal((await importDrop(w.deps, e)).kind, "refused");
});

test("C7 (Y5): with nothing stored yet, an ISIN's bound asset is the one planned with: gone, the drop is refused before staging", async () => {
  const w = world();
  const existing = w.host.addAsset({ symbol: "EXIND", name: "EXAMPLE INDUSTRIES LTD" });
  const accountId = await answerWithExisting(w);
  w.host.importMode = "late";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.importMode = "normal";
  w.host.abandon();
  assert.deepEqual(recordOf(w, accountId)!.batch!.assets, { [IND]: existing.id });
  w.host.deleteAsset(existing.id);
  w.clock.advance(IMPORT_SETTLED_MS);
  const e = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(e.blockers.some((x) => x.code === "asset-missing" && x.security === e.isins.indexOf(IND)), JSON.stringify(e.blockers));
  const before = w.host.snapshot();
  assert.equal((await importDrop(w.deps, e)).kind, "refused");
  assert.equal(w.host.snapshot(), before);
});

test("C2 (L57, L58): an account entry that can't be read since the guard scanned stops a mapping change; a new account is scanned again", async () => {
  for (const what of ["unreadable", "new"] as const) {
    const { w } = await afterS01();
    const first = await rankResults(w.host, TEX, [madeUp("EXTEXA")]);
    assert.equal((await confirmListing(w.host, w.deps.locks, TEX, first.options[0])).ok, true);
    const second = await rankResults(w.host, TEX, [madeUp("EXTEXB")]);
    w.host.hooks.push((e) => {
      if (e.name === "storageSet" && e.phase === "after" && e.args[0] === listingOwnerKey("XNSE", "EXTEXB")) {
        if (what === "new") w.host.addAccount({ name: "Made-up late" });
        else {
          const real = w.host.listAccounts.bind(w.host);
          w.host.listAccounts = async () => [...(await real()), { id: "acct-odd", name: 5 }] as never;
        }
      }
    });
    // The final group runs the whole guard again: an unreadable entry can't be shown empty; a new
    // account is read like the rest (no record: nothing of the add-on's on it).
    const r = await confirmListing(w.host, w.deps.locks, TEX, second.options[0]);
    if (what === "unreadable") assert.deepEqual(r, { ok: false, reason: "unprovable" }, what);
    else assert.equal(r.ok, true, what);
  }
});

test("C17 (U4): the add-on's own randomness makes a generation without randomUUID", async () => {
  const { realRandom } = await import("../src/host/port.ts");
  const c = globalThis.crypto as unknown as { randomUUID?: unknown };
  Object.defineProperty(c, "randomUUID", { value: undefined, configurable: true, writable: true });
  try {
    assert.match(realRandom.generation(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  } finally {
    delete (c as { randomUUID?: unknown }).randomUUID;
  }
  assert.equal(typeof globalThis.crypto.randomUUID, "function", "restored");
});

test("C14 (RD3, RD8): from_f64 rounds each excess digit on 5 or more; from_str rounds on the 29th place, whatever the size", () => {
  const show = (d: ReturnType<typeof rustDecimalFromF64>) => (d ? `${d.mantissa}e-${d.scale}` : "none");
  assert.equal(show(rustDecimalFromF64(8.428571701049805)), "842857170104981e-14");
  assert.equal(show(rustDecimalFromF64(10.571428298950195)), "105714282989502e-13");
  assert.equal(show(rustDecimalFromF64(0.0045000000000000005)), "4500000000000001e-18");
  assert.deepEqual(rustDecimalFromStr("0.10000000000000000000000000006"), { mantissa: 1000000000000000000000000001n, scale: 28, negative: false });
  assert.deepEqual(rustDecimalFromStr("0.10000000000000000000000000004"), { mantissa: 1000000000000000000000000000n, scale: 28, negative: false });
});

test("C7 (K1, K2): bindings are read back only with a mark and only for valid ISINs", () => {
  const base: AccountRecord = {
    fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: null, digest: "b".repeat(64), intervalDates: [],
    batch: { from: "2026-11-16", to: "2026-11-19", planHash: "c".repeat(64), submittedAt: 5, submissionId: "sub-1", assets: { [IND]: "asset-1" } },
  };
  assert.deepEqual(parseRecord(serializeRecord(base)), base);
  const { submittedAt: _, submissionId: _i, ...unmarked } = base.batch!;
  assert.equal(parseRecord(serializeRecord({ ...base, batch: unmarked })), undefined, "bindings without a mark");
  assert.equal(parseRecord(serializeRecord({ ...base, batch: { ...base.batch!, assets: { NOTANISIN: "asset-1" } } })), undefined, "a key that isn't an ISIN");
  assert.equal(parseRecord(serializeRecord({ ...base, batch: { ...base.batch!, assets: { [IND]: " asset-1" } } })), undefined, "an untidy asset ID");
});

test("C7 (K3): restaging a recovered batch keeps its bindings", async () => {
  const { w, accountId } = await afterS01();
  w.host.importMode = "short";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  w.host.importMode = "normal";
  const bindings = recordOf(w, accountId)!.batch!.assets;
  assert.ok(bindings && Object.keys(bindings).length > 0);
  failCheckImport(w.host);
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)))).kind, "failed");
  assert.deepEqual(recordOf(w, accountId)!.batch!.assets, bindings);
});

test("C2 (L58): an account gone from the list since the guard scanned: the guard run again proves absence without it", async () => {
  const { w } = await afterS01();
  const spare = w.host.addAccount({ name: "Made-up spare" });
  const first = await rankResults(w.host, TEX, [madeUp("EXTEXA")]);
  assert.equal((await confirmListing(w.host, w.deps.locks, TEX, first.options[0])).ok, true);
  const second = await rankResults(w.host, TEX, [madeUp("EXTEXB")]);
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && e.args[0] === listingOwnerKey("XNSE", "EXTEXB")) w.host.accounts = w.host.accounts.filter((a) => a.id !== spare.id);
  });
  // Nothing of the add-on's was on it, and the guard, run again, sees what's there now.
  assert.equal((await confirmListing(w.host, w.deps.locks, TEX, second.options[0])).ok, true);
});

test("C20 (R22b): the deadline is taken on the monotonic clock, whatever the wall clock reads", { timeout: 20_000 }, async () => {
  const { w, accountId } = await inception();
  const fc = w.clock;
  // A wall clock far from the monotonic one, as in a browser (epoch milliseconds against performance.now()).
  const clock = { now: () => fc.now() + 1e12, monotonic: () => fc.monotonic(), sleep: fc.sleep };
  w.host.autoRecalculate = false;
  // Two minutes of 2-second polls is about 60 reads: a wait still reading at 100 has no deadline, and
  // an error event ends it (so a broken deadline fails here, rather than polling for ever).
  let reads = 0;
  w.host.hooks.push((e) => {
    if (e.name === "holdings" && e.phase === "after" && ++reads === 100) w.host.emitError();
  });
  const deps = { ...w.deps, clock };
  const start = fc.monotonic();
  const o = await importDrop(deps, await evaluateDrop(deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "holdings-timeout", JSON.stringify(o));
  assert.ok(fc.monotonic() - start <= HOLDINGS_TIMEOUT_MS + 5_000);
});
