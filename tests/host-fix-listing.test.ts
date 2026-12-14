import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey, serializeRecord } from "../src/core/index.ts";
import { runListingFix } from "../src/host/fix-listing.ts";
import { HostError, KeyedQueue, accountLockKey, assetOwner, assetOwnerKey, changeBlock, confirmListing, forgetAccount, listingKey, listingOwner, listingOwnerKey, readListing, readRecord, releaseBatch, serializeListing, writeRecord } from "../src/host/index.ts";
import { assertListingFixed, listingRepairWorld } from "./support/fix-listing.ts";
import { IND, drop } from "./support/host-world.ts";

const noProgress = { completed: [], mappingWrite: false };

test("Fix listing recounts every affected account after the user deletes its imported rows", async () => {
  const f = await listingRepairWorld();
  const before = f.host.snapshot();
  const first = await f.review();
  assert.equal(first.ok, true);
  assert.deepEqual(first.value.accounts.map(({ id, count }) => [id, count]), f.affected.map((id) => [id, f.host.addonRows(id).length]));
  assert.deepEqual(first.value.accounts.map(({ savedHistory, otherActivities }) => [savedHistory, otherActivities]),
    [[true, true], [false, false]], "the moved trade has no history and the manual buy is in the saved PMS account");
  assert.deepEqual(await runListingFix(f.deps, first.value), { ok: false, reason: "activities-remain", ...noProgress });
  assert.equal(f.host.snapshot(), before);

  const [main, moved] = f.affected;
  const oldTrades = new Set(f.host.addonRows(main).filter(({ assetId }) => assetId === f.old.assetId).map(({ id }) => id));
  f.host.rows = f.host.rows.filter(({ id }) => !oldTrades.has(id));
  f.deleteImports(moved);
  const remaining = await f.review(first.value);
  assert.equal(remaining.ok, true);
  assert.deepEqual(remaining.value.accounts.map(({ id, count }) => [id, count]), [[main, f.host.addonRows(main).length], [moved, 0]]);
  assert.ok(f.host.addonRows(main).length > 0, "rows on the other listing and cash still need deleting");
  f.deleteImports(main);
  const clear = await f.review(remaining.value);
  assert.equal(clear.ok, true);
  assert.deepEqual(clear.value.accounts.map(({ count }) => count), [0, 0]);
  assert.equal(clear.value.accounts[0].otherActivities, true, "the manual buy still blocks re-import");
  assert.equal(clear.value.accounts[1].savedHistory, false);
  assert.equal((await runListingFix(f.deps, clear.value)).ok, true);
  await assertListingFixed(f);
});

test("Fix listing refuses a stale Check again after add-on activities return", async () => {
  const f = await listingRepairWorld();
  const first = await f.review();
  assert.equal(first.ok, true);
  for (const id of f.affected) f.deleteImports(id);
  const clear = await f.review(first.value);
  assert.equal(clear.ok, true);
  f.host.addForeignRow(f.id, { sourceRecordId: "addon:pms-importer:example-returned-deposit" });
  const before = f.host.snapshot();
  assert.deepEqual(await runListingFix(f.deps, clear.value), { ok: false, reason: "activities-remain", ...noProgress });
  assert.equal(f.host.snapshot(), before);
});

test("Fix listing rechecks approved accounts after Forget and before the mapping write", async () => {
  const f = await listingRepairWorld(false);
  const first = await f.review();
  assert.equal(first.ok, true);
  f.deleteImports(f.id);
  const clear = await f.review(first.value);
  assert.equal(clear.ok, true);
  f.host.hooks.push(({ name, phase, args }) => {
    if (name === "storageDelete" && phase === "after" && args[0] === accountKey(f.id)) {
      f.host.addForeignRow(f.id, { sourceRecordId: "addon:pms-importer:example-returned-deposit" });
    }
  });
  assert.deepEqual(await runListingFix(f.deps, clear.value), {
    ok: false, reason: "activities-remain", completed: [{ id: f.id, name: first.value.accounts[0].name }], mappingWrite: false,
  });
  assert.deepEqual(await readListing(f.host, IND), f.old);
  assert.equal(f.host.addonRows(f.id).length, 1);
});

test("Fix returns the first completed Forget when a later Forget fails", async () => {
  const f = await listingRepairWorld();
  const second = f.affected[1];
  const record = await readRecord(f.host, f.id);
  assert.equal(record.kind, "ok");
  await writeRecord(f.host, second, { ...record.record, generation: "second-example-generation", intervalDates: [] });
  const first = await f.review();
  assert.equal(first.ok, true);
  for (const id of f.affected) f.deleteImports(id);
  const clear = await f.review(first.value);
  assert.equal(clear.ok, true);
  f.host.hooks.push(({ name, phase, args }) => {
    if (name === "storageSet" && phase === "before" && args[0] === accountKey(second)) throw new Error("unreachable");
  });
  const result = await runListingFix(f.deps, clear.value);
  assert.equal(result.ok, false);
  assert.ok("error" in result);
  assert.equal(result.mappingWrite, false);
  assert.deepEqual(result.completed, [{ id: f.id, name: clear.value.accounts[0].name }]);
  assert.equal((await readRecord(f.host, f.id)).kind, "none");
  assert.equal((await readRecord(f.host, second)).kind, "ok");
  assert.deepEqual(await readListing(f.host, IND), f.old);
});

test("Fix stops before the next Forget if another tab changes the source listing", async () => {
  const f = await listingRepairWorld();
  const second = f.affected[1];
  const record = await readRecord(f.host, f.id);
  assert.equal(record.kind, "ok");
  await writeRecord(f.host, second, { ...record.record, generation: "second-example-generation", intervalDates: [] });
  const secondText = f.host.storage.get(accountKey(second));
  const first = await f.review();
  assert.equal(first.ok, true);
  for (const id of f.affected) f.deleteImports(id);
  const clear = await f.review(first.value);
  assert.equal(clear.ok, true);

  let changed: Awaited<ReturnType<typeof confirmListing>> | undefined;
  f.host.hooks.push(async ({ name, phase, args }) => {
    if (name === "storageDelete" && phase === "after" && args[0] === accountKey(f.id)) {
      changed = await confirmListing(f.host, new KeyedQueue(), IND, clear.value.option, f.deps, { mapping: f.old });
    }
  });
  const result = await runListingFix(f.deps, clear.value);
  assert.equal(changed?.ok, true);
  assert.deepEqual(result, {
    ok: false, reason: "changed", mappingWrite: false, completed: [{ id: f.id, name: clear.value.accounts[0].name }],
  });
  assert.equal((await readRecord(f.host, f.id)).kind, "none");
  assert.equal(f.host.storage.get(accountKey(second)), secondText);
  assert.deepEqual(await readListing(f.host, IND), f.option.listing);
});

for (const failure of ["refused delete", "lost delete reply", "lost delete and read-back replies"]) {
  test(`Fix reads the account record after ${failure} and keeps the original error`, async () => {
    const f = await listingRepairWorld(false);
    const first = await f.review();
    assert.equal(first.ok, true);
    f.deleteImports(f.id);
    const clear = await f.review(first.value);
    assert.equal(clear.ok, true);

    const key = accountKey(f.id);
    const deleteLands = failure !== "refused delete";
    const error = new HostError("host-call", { call: "storage.delete" });
    let deleteRejected = false;
    let readBackLocked: boolean | undefined;
    f.host.hooks.push(({ name, phase, args }) => {
      if (args[0] !== key) return;
      if (name === "storageDelete" && phase === (deleteLands ? "after" : "before")) {
        deleteRejected = true;
        throw error;
      }
      if (name === "storageGet" && phase === "before" && deleteRejected) {
        readBackLocked = f.deps.locks.busy(accountLockKey(f.id));
        if (failure === "lost delete and read-back replies") throw new Error("unreachable");
      }
    });

    const result = await runListingFix(f.deps, clear.value);
    assert.equal(result.ok, false);
    assert.ok("error" in result);
    assert.equal(result.error, error);
    assert.equal(result.mappingWrite, false);
    const account = { id: f.id, name: clear.value.accounts[0].name };
    assert.deepEqual(result.completed, failure === "lost delete reply" ? [account] : []);
    assert.deepEqual(result.pending, failure === "lost delete and read-back replies" ? account : undefined);
    assert.equal(readBackLocked, true);
    assert.equal(f.host.storage.has(key), !deleteLands);
    assert.deepEqual(await readListing(f.host, IND), f.old);
  });
}

test("Fix listing keeps the account choice and imports from inception on the replacement", async () => {
  const f = await listingRepairWorld(false);
  const first = await f.review();
  assert.equal(first.ok, true);
  f.deleteImports(f.id);
  const clear = await f.review(first.value);
  assert.equal(clear.ok, true);
  assert.equal((await runListingFix(f.deps, clear.value)).ok, true);
  await assertListingFixed(f);
  assert.equal((await drop(f.w, f.id, f.statement)).outcome.kind, "imported");
  assert.ok(f.host.addonRows(f.id).some(({ assetId }) => assetId === f.newAsset.id));
  assert.ok(!f.host.addonRows(f.id).some(({ assetId }) => assetId === f.old.assetId));
});

test("Fix checks the raw replacement owner key before Forget", async () => {
  const f = await listingRepairWorld(false);
  const first = await f.review();
  assert.equal(first.ok, true);
  f.deleteImports(f.id);
  const clear = await f.review(first.value);
  assert.equal(clear.ok, true);
  assert.equal(clear.value.option.ownerKeyValue, null);
  const listing = f.option.listing!;
  f.host.storage.set(listingOwnerKey(listing.exchangeMic, listing.symbol), IND);
  assert.equal(await listingOwner(f.host, listing), undefined, "the owner key has landed but the replacement mapping has not");
  const before = f.host.snapshot();
  assert.deepEqual(await runListingFix(f.deps, clear.value), { ok: false, reason: "changed", ...noProgress });
  assert.equal(f.host.snapshot(), before, "the record and intervals are untouched");
});

for (const mappingChanged of [false, true]) {
  test(`Fix handles obsolete owner cleanup failure ${mappingChanged ? "with a changed mapping" : "after a verified switch"}`, async () => {
    const f = await listingRepairWorld(false);
    const first = await f.review();
    assert.equal(first.ok, true);
    f.deleteImports(f.id);
    const clear = await f.review(first.value);
    assert.equal(clear.ok, true);
    const oldOwner = assetOwnerKey(f.old.assetId!);
    f.host.hooks.push(({ name, phase, args }) => {
      if (name === "storageDelete" && phase === "before" && args[0] === oldOwner) {
        if (mappingChanged) f.host.storage.set(listingKey(IND), serializeListing(f.old));
        throw new Error("unreachable");
      }
    });
    const result = await runListingFix(f.deps, clear.value);
    const progress = { mappingWrite: true, completed: [{ id: f.id, name: clear.value.accounts[0].name }] };
    if (mappingChanged) {
      assert.deepEqual(result, { ok: false, reason: "changed", ...progress });
      return;
    }
    const listing = f.option.listing!;
    assert.deepEqual(result, {
      ok: true, value: { listing, cleanupWarning: true }, ...progress,
    });
    assert.deepEqual(await readListing(f.host, IND), listing);
    assert.equal(await listingOwner(f.host, listing), IND);
    assert.equal(f.host.storage.get(oldOwner), IND);
    assert.equal(await assetOwner(f.host, f.old.assetId!), undefined, "the obsolete key has no effect");
    assert.equal((await readRecord(f.host, f.id)).kind, "none");
  });
}

test("guided Forget preserves a batch staged after Fix preflight", async () => {
  const f = await listingRepairWorld(false);
  const first = await f.review();
  assert.equal(first.ok, true);
  f.deleteImports(f.id);
  const clear = await f.review(first.value);
  assert.equal(clear.ok, true);
  const record = await readRecord(f.host, f.id);
  assert.equal(record.kind, "ok");
  const staged = serializeRecord({ ...record.record, batch: { from: record.record.to!, to: "2026-12-31", planHash: "e".repeat(64) } });
  let accountReads = 0;
  f.host.hooks.push(({ name, phase }) => {
    if (name === "listAccounts" && phase === "after" && ++accountReads === 2) {
      f.host.storage.set(accountKey(f.id), staged);
    }
  });
  assert.deepEqual(await runListingFix(f.deps, clear.value), { ok: false, reason: "open-batch", ...noProgress });
  assert.equal(f.host.storage.get(accountKey(f.id)), staged);
  assert.deepEqual(await readListing(f.host, IND), f.old);
  for (const key of f.intervals) assert.ok(f.host.storage.has(key), "guided Forget left existing interval keys alone");
  f.host.hooks.length = 0;
  assert.deepEqual(await releaseBatch(f.deps, f.id), { kind: "history-changed" });
  assert.equal((await forgetAccount(f.deps, f.id)).kind, "forgotten", "ordinary Forget can still handle an unsubmitted batch");
});

test("a recorded listing stays locked while an add-on trade remains, even without an account record", async () => {
  const f = await listingRepairWorld();
  f.deleteImports(f.id);
  assert.equal((await forgetAccount(f.deps, f.id)).kind, "forgotten");
  assert.equal(await changeBlock(f.host, f.old, f.deps), "imported");
  assert.deepEqual(await confirmListing(f.host, f.deps.locks, IND, f.option, f.deps, { mapping: f.old }), { ok: false, reason: "imported" });
  f.deleteImports(f.affected[1]);
  assert.equal(await changeBlock(f.host, f.old, f.deps), undefined);
  assert.equal((await confirmListing(f.host, f.deps.locks, IND, f.option, f.deps, { mapping: f.old })).ok, true);
  await assertListingFixed(f);
});

test("desktop can change a recorded binding after the old asset and imported rows are gone", async () => {
  const f = await listingRepairWorld(false);
  f.host.build = "desktop";
  f.deleteImports(f.id);
  f.host.deleteAsset(f.old.assetId!);
  assert.equal((await forgetAccount(f.deps, f.id)).kind, "forgotten");
  assert.equal(await changeBlock(f.host, f.old, f.deps), undefined);
  assert.equal((await confirmListing(f.host, f.deps.locks, IND, f.option, f.deps, { mapping: f.old })).ok, true);
  assert.equal(f.host.storage.has(assetOwnerKey(f.old.assetId!)), false);
  assert.equal((await readListing(f.host, IND))?.assetId, undefined);
});

for (const reason of ["open-batch", "forgetting", "unreadable", "archived", "unprovable account", "unprovable activity"] as const) {
  test(`Fix listing and Change keep their proof requirements: ${reason}`, async () => {
    const f = await listingRepairWorld(false);
    const first = await f.review();
    assert.equal(first.ok, true);
    f.deleteImports(f.id);
    const read = await readRecord(f.host, f.id);
    assert.equal(read.kind, "ok");
    if (reason === "open-batch") {
      await writeRecord(f.host, f.id, { ...read.record, batch: { from: read.record.to!, to: "2026-12-31", planHash: "e".repeat(64) } });
    } else if (reason === "forgetting") {
      f.host.storage.set(accountKey(f.id), serializeRecord({ ...read.record, forgetting: true }));
    } else if (reason === "unreadable") {
      f.host.storage.set(accountKey(f.id), "unreadable");
    } else if (reason === "archived") {
      f.host.accounts.find(({ id }) => id === f.id)!.isArchived = true;
    } else if (reason === "unprovable account") {
      f.host.accounts.find(({ id }) => id === f.id)!.name = "";
    } else {
      f.host.addForeignRow(f.id, { activityType: "BUY", assetId: undefined, sourceRecordId: "addon:pms-importer:example-unbound" });
    }
    const expected = reason === "open-batch" || reason === "forgetting" || reason === "archived" ? reason : "unprovable";
    assert.equal(await changeBlock(f.host, f.old, f.deps), expected);
    assert.deepEqual(await f.review(first.value), { ok: false, reason: reason === "archived" ? "account-hidden" : expected });
  });
}

test("Fix listing requires a known affected account to stay visible", async () => {
  const f = await listingRepairWorld();
  const moved = f.host.accounts.find(({ id }) => id === f.affected[1])!;
  const first = await f.review();
  assert.equal(first.ok, true);
  moved.isArchived = true;
  assert.deepEqual(await f.review(first.value), { ok: false, reason: "account-hidden" });
});

test("an archived destination without a record blocks plain Change and is named before the first Fix", async () => {
  const f = await listingRepairWorld();
  const dest = f.host.accounts.find(({ id }) => id === f.affected[1])!;
  dest.isArchived = true;
  f.deleteImports(f.id);
  assert.equal(await changeBlock(f.host, f.old, f.deps), "archived");
  assert.deepEqual(await confirmListing(f.host, f.deps.locks, IND, f.option, f.deps, { mapping: f.old }), { ok: false, reason: "archived" });
  const first = await f.review();
  assert.equal(first.ok, true);
  assert.deepEqual(first.value.archived, [{ id: dest.id, name: dest.name }]);
  assert.equal(first.value.archivedAcknowledged, false);
  assert.deepEqual(await runListingFix(f.deps, first.value), { ok: false, reason: "archived", ...noProgress });
  assert.equal(f.host.addonRows(dest.id).length, 1);
  dest.isArchived = false;
  const next = await f.review(first.value);
  assert.equal(next.ok, true);
  assert.deepEqual(next.value.archived, []);
  assert.deepEqual(next.value.accounts.map(({ id, count }) => [id, count]), [[dest.id, 1]]);
});

test("Forget and switch rechecks which archived accounts were acknowledged before writing the mapping", async () => {
  const f = await listingRepairWorld(false);
  f.host.addAccount({ name: "EXAMPLE ARCHIVED", isArchived: true });
  const first = await f.review();
  assert.equal(first.ok, true);
  f.deleteImports(f.id);
  const clear = await f.review({ ...first.value, archivedAcknowledged: true });
  assert.equal(clear.ok, true);
  assert.equal(clear.value.archivedAcknowledged, true);
  const { exchangeMic, symbol } = f.option.listing!;
  const ownerKey = listingOwnerKey(exchangeMic, symbol);
  const late = f.host.addAccount({ name: "EXAMPLE LATER ARCHIVED" });
  f.host.hooks.push(({ name, phase, args }) => {
    if (name === "storageSet" && phase === "after" && args[0] === ownerKey) late.isArchived = true;
  });
  assert.deepEqual(await runListingFix(f.deps, clear.value), {
    ok: false, reason: "archived", mappingWrite: false, completed: [{ id: f.id, name: clear.value.accounts[0].name }],
  });
  assert.deepEqual(await readListing(f.host, IND), f.old);
  f.host.hooks.length = 0;
  const next = await f.review(clear.value);
  assert.equal(next.ok, true);
  assert.equal(next.value.archivedAcknowledged, false);
  assert.equal(next.value.archived.length, 2);
  assert.equal((await runListingFix(f.deps, { ...next.value, archivedAcknowledged: true })).ok, true);
  await assertListingFixed(f);
});

test("Fix listing leaves history intact if the replacement disappeared before the final action", async () => {
  const f = await listingRepairWorld(false);
  const first = await f.review();
  assert.equal(first.ok, true);
  f.deleteImports(f.id);
  const clear = await f.review(first.value);
  assert.equal(clear.ok, true);
  f.host.deleteAsset(f.newAsset.id);
  const before = f.host.storage.get(accountKey(f.id));
  assert.deepEqual(await runListingFix(f.deps, clear.value), { ok: false, reason: "target-changed", ...noProgress });
  assert.equal(f.host.storage.get(accountKey(f.id)), before);
  assert.deepEqual(await readListing(f.host, IND), f.old);
});
