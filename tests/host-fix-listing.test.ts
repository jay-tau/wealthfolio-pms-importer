import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { accountKey, serializeRecord } from "../src/core/index.ts";
import { manualClock } from "../src/host/fake.ts";
import { previewListingFix, readListingFix, runListingFix } from "../src/host/fix-listing.ts";
import { IMPORT_SETTLED_MS, KeyedQueue, assetOwnerKey, changeBlock, confirmListing, evaluateDrop, firstRunState, forgetAccount, importDrop, listingKey, listingNameKey, listingOwnerKey, readListing, readRecord, repairListing, searchListings, writeRecord } from "../src/host/index.ts";
import { FIX_LISTING_KEY, FIX_REVISION_KEY } from "../src/host/storage.ts";
import { assertListingFixed, listingRepairWorld } from "./support/fix-listing.ts";
import { ETF, IND, POW, TEX, answerFirstRun, drop, restart, statementOf } from "./support/host-world.ts";

const nextDrop = () => statementOf(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"]
  .map((name) => `s03-next-day/${name}.csv`));

function gate() {
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release, park: () => { entered(); return wait; } };
}

test("Fix listing scopes the reset to every account holding the old asset or listing", async () => {
  const f = await listingRepairWorld();
  const before = f.host.snapshot();
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  assert.equal(f.host.snapshot(), before, "the preview is read-only");
  assert.deepEqual(preview.value.accounts.map(({ id, count }) => [id, count]), f.affected.map((id) => [id, f.host.addonRows(id).length]));
  const trace: string[] = [];
  f.host.hooks.push(({ name, phase, args }) => {
    if (phase !== "before") return;
    if (name === "deleteActivities") {
      assert.equal(trace.at(-1), "listActivities");
      const ids = args[0] as string[];
      const account = f.host.rows.find((row) => row.id === ids[0])!.accountId;
      assert.ok(f.deps.locks.busy(accountKey(account)));
      assert.ok(f.affected.includes(account));
      assert.deepEqual(new Set(ids), new Set(f.host.addonRows(account).map((row) => row.id)));
    }
    trace.push(name);
  });
  assert.equal((await runListingFix(f.deps, preview.value)).ok, true);
  await assertListingFixed(f);
  assert.equal(await changeBlock(f.host, (await readListing(f.host, ETF))!), undefined);
  assert.equal(await changeBlock(f.host, f.unchanged), "imported");
});

test("Fix listing preserves the account choice and imports from inception on the new asset", async () => {
  const f = await listingRepairWorld(false);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  assert.equal((await runListingFix(f.deps, preview.value)).ok, true);
  await assertListingFixed(f);
  assert.equal(await changeBlock(f.host, f.unchanged), undefined);
  assert.equal((await drop(f.w, f.id, f.statement)).outcome.kind, "imported");
  assert.equal((await readListing(f.host, IND))?.assetId, f.newAsset.id);
  assert.ok(f.host.addonRows(f.id).some(({ assetId }) => assetId === f.newAsset.id));
});

for (const mode of ["reject", "lost", "partial", "short"] as const) {
  test(`Fix listing resumes after a ${mode} delete`, async () => {
    const f = await listingRepairWorld();
    const preview = await f.preview();
    assert.equal(preview.ok, true);
    f.host.deleteMode = mode;
    assert.deepEqual(await runListingFix(f.deps, preview.value), { ok: false, reason: "delete-incomplete", waitMs: undefined });
    assert.deepEqual(await readListing(f.host, IND), f.old, "no switch before all deletes are verified");
    assert.ok(await readListingFix(f.host));
    assert.deepEqual(f.host.storage.get(accountKey(f.id)), f.records.get(accountKey(f.id)));
    assert.deepEqual((await evaluateDrop(f.deps, f.id, f.statement)).blockers, [{ code: "fixing-listing" }]);
    if (mode === "lost") assert.equal((await forgetAccount(f.deps, f.id)).kind, "failed");
    f.host.deleteMode = "normal";
    assert.equal((await runListingFix(restart(f.w).deps)).ok, true);
    await assertListingFixed(f);
  });
}

test("Fix listing reads back activities even when the delete reports full success", async () => {
  const f = await listingRepairWorld(false);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  const left = f.host.addonRows(f.id).find(({ assetId }) => assetId !== f.old.assetId)!;
  f.host.hooks.push(({ name, phase }) => {
    if (name === "deleteActivities" && phase === "after") f.host.rows.push(left);
  });
  assert.equal((await runListingFix(f.deps, preview.value)).ok, false);
  assert.deepEqual(await readListing(f.host, IND), f.old);
  assert.equal((await readRecord(f.host, f.id)).kind, "ok");
  f.host.hooks.length = 0;
  assert.equal((await runListingFix(f.deps)).ok, true);
  await assertListingFixed(f);
});

test("a recorded binding unlocks only after all accounts prove the old trades are gone", async () => {
  const f = await listingRepairWorld(false);
  const { host, id, deps, old, option } = f;
  assert.equal(await changeBlock(host, old, deps), "imported");
  // The desktop's generic profile error must not obstruct Change once the activities are gone.
  host.rows = [];
  assert.equal((await forgetAccount(deps, id)).kind, "forgotten");
  host.assets = host.assets.filter(({ id }) => id !== old.assetId);
  assert.equal(await changeBlock(host, old, deps), undefined);
  assert.equal((await confirmListing(host, deps.locks, IND, option, deps, { mapping: old })).ok, true);
  assert.equal(host.storage.has(assetOwnerKey(old.assetId!)), false);
});

test("Fix listing rechecks the consent, activity IDs and account visibility before deletion", async () => {
  const f = await listingRepairWorld(false);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  f.host.addForeignRow(f.id, { sourceRecordId: f.host.addonRows(f.id)[0].sourceRecordId });
  assert.equal((await runListingFix(f.deps, preview.value)).ok, false);
  assert.equal(await readListingFix(f.host), undefined);
  assert.equal(f.host.calls.includes("deleteActivities"), false);

  const revised = await f.preview();
  assert.equal(revised.ok, true);
  f.host.hooks.push(({ name, phase }) => {
    if (name === "storageSet" && phase === "after" && f.host.storage.has("fix-listing")) f.host.accounts[0].isArchived = true;
  });
  const stopped = await runListingFix(f.deps, revised.value);
  assert.equal(!stopped.ok && stopped.reason, "account-hidden");
  assert.equal(f.host.calls.includes("deleteActivities"), false);
  f.host.hooks.length = 0;
  f.host.accounts[0].isArchived = false;
  assert.equal((await runListingFix(f.deps)).ok, true);
  await assertListingFixed(f);
});

for (const variant of ["batch", "submitted", "settled", "archived", "inactive", "unreadable", "forgetting", "unbound", "unknown-asset", "bad-account", "bad-rows"] as const) {
  test(`Fix listing refuses ${variant} before writing`, async () => {
    const f = await listingRepairWorld(false);
    const { host, id, old, deps } = f;
    const saved = await readRecord(host, id);
    assert.equal(saved.kind, "ok");
    const { record } = saved;
    if (variant === "batch" || variant === "submitted" || variant === "settled") await writeRecord(host, id, { ...record, batch: {
      from: record.to!, to: "2026-12-31", planHash: "e".repeat(64),
      ...(variant === "batch" ? {} : { submittedAt: f.w.clock.now(), submissionId: "pending", ...(variant === "settled" ? { settled: true } : {}) }),
    } });
    if (variant === "archived") host.accounts[0].isArchived = true;
    if (variant === "inactive") host.accounts[0].isActive = false;
    if (variant === "unreadable") host.storage.set(accountKey(id), "{}");
    if (variant === "forgetting") await writeRecord(host, id, { ...record, forgetting: true });
    const trade = host.rows.find(({ assetId }) => assetId === old.assetId)!;
    if (variant === "unbound") trade.assetId = null;
    if (variant === "unknown-asset") trade.assetId = "unknown";
    if (variant === "bad-account") host.addAccount({ name: null as unknown as string });
    if (variant === "bad-rows") trade.id = "";
    const before = host.snapshot();
    const preview = await f.preview();
    assert.equal(preview.ok, false);
    const block = variant === "batch" || variant === "submitted" || variant === "settled" ? "open-batch"
      : variant === "archived" || variant === "inactive" ? "account-hidden" : variant === "forgetting" ? "forgetting" : "unprovable";
    assert.equal(preview.reason, block);
    assert.equal(!!preview.waitMs, variant === "submitted");
    if (variant !== "inactive" && variant !== "bad-rows") {
      assert.equal(await changeBlock(host, old, deps), variant === "unknown-asset" ? "imported" : block === "account-hidden" ? "unprovable" : block);
    }
    assert.equal(host.snapshot(), before);
  });
}

test("Fix listing refuses a replacement asset that changed after the pick", async () => {
  const f = await listingRepairWorld(false);
  f.newAsset.quoteMode = "MANUAL";
  const r = await previewListingFix(f.deps, IND, f.old, f.option);
  assert.equal(!r.ok && r.reason, "target-changed");
  assert.equal(f.host.calls.includes("deleteActivities"), false);
});

test("Fix listing never sends an activity whose deletion could expand to a linked row", async () => {
  const f = await listingRepairWorld(false);
  const row = f.host.addonRows(f.id)[0];
  const other = f.host.addAccount();
  for (const group of ["", " ", "example-linked-activity"]) {
    const foreign = f.host.addForeignRow(other.id, { sourceGroupId: group });
    row.sourceGroupId = group;
    const checked = await f.preview();
    assert.equal(!checked.ok && checked.reason, "linked-activity");
    assert.ok(f.host.rows.includes(foreign));
    f.host.rows.pop();
  }
  row.sourceGroupId = null;
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  const change = ({ name, phase }: { name: string; phase: string }) => {
    if (name === "storageSet" && phase === "after" && f.host.storage.has(FIX_LISTING_KEY)) row.sourceGroupId = "";
  };
  f.host.hooks.push(change);
  const stopped = await runListingFix(f.deps, preview.value);
  assert.equal(!stopped.ok && stopped.reason, "linked-activity");
  assert.equal(f.host.calls.includes("deleteActivities"), false);
  row.sourceGroupId = null;
  f.host.hooks.length = 0;
  assert.equal((await runListingFix(f.deps)).ok, true);
  await assertListingFixed(f);
});

test("the fake deletes an entire non-null group across accounts and leaves null groups alone", async () => {
  const { host } = await listingRepairWorld(false);
  const first = host.addAccount();
  const second = host.addAccount();
  for (const group of ["", " ", "example-linked-activity", null]) {
    const one = host.addForeignRow(first.id, { sourceGroupId: group });
    const two = host.addForeignRow(second.id, { sourceGroupId: group });
    const result = await host.deleteActivities([one.id]);
    assert.deepEqual(result.deleted.map(({ id }) => id), group === null ? [one.id] : [one.id, two.id]);
    assert.equal(host.rows.includes(two), group === null);
  }
});

for (const submitted of [false, true]) {
  test(`Finish fixing recovers a ${submitted ? "submitted" : "staged"} batch written during the last activity read`, async () => {
    const f = await listingRepairWorld(false);
    const preview = await f.preview();
    assert.equal(preview.ok, true);
    const read = await readRecord(f.host, f.id);
    assert.equal(read.kind, "ok");
    const batch = { from: read.record.to!, to: "2026-12-31", planHash: "e".repeat(64),
      ...(submitted ? { submittedAt: f.deps.clock.now(), submissionId: "example-race" } : {}) };
    let reads = 0;
    f.host.hooks.push(({ name, phase }) => {
      if (name === "listActivities" && phase === "before" && f.host.storage.has(FIX_LISTING_KEY) && ++reads === 2) {
        assert.equal(f.host.calls.at(-2), "storageGet", "the activity read immediately follows the record check");
        f.host.storage.set(accountKey(f.id), serializeRecord({ ...read.record, batch }));
      }
    });
    assert.equal((await runListingFix(f.deps, preview.value)).ok, false);
    f.host.hooks.length = 0;
    assert.equal(f.host.addonRows(f.id).length, 0, "the cross-tab gap was exercised");
    const raced = await readRecord(f.host, f.id);
    assert.equal(raced.kind, "ok");
    assert.deepEqual(raced.record.batch, batch);
    assert.ok(await readListingFix(f.host));
    if (submitted) {
      const waiting = await runListingFix(f.deps);
      assert.equal(!waiting.ok && waiting.reason, "open-batch");
      assert.ok(!waiting.ok && waiting.waitMs);
      f.host.addForeignRow(f.id, { sourceRecordId: "addon:pms-importer:example-late-deposit" });
      f.w.clock.advance(IMPORT_SETTLED_MS + 1);
    }
    assert.equal((await runListingFix(f.deps)).ok, true);
    await assertListingFixed(f);
  });
}

test("a batch that opens in another account can finish before the repair and needs separate approval if it adds old trades", async () => {
  const f = await listingRepairWorld(false);
  const statement = { ...f.statement, clientCode: "EXAMPLE SECOND PMS CLIENT" };
  const second = await answerFirstRun(f.w, statement);
  const screen = await evaluateDrop(f.deps, second, statement);
  assert.ok(screen.importable);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  const parked = new KeyedQueue();
  f.host.importMode = "reject";
  let staged: Awaited<ReturnType<typeof importDrop>>;
  f.host.hooks.push(async ({ name, phase, args }) => {
    if (name === "storageSet" && phase === "before" && args[0] === FIX_LISTING_KEY) {
      staged = await importDrop({ ...f.deps, locks: parked }, screen);
    }
  });
  const fixed = await runListingFix(f.deps, preview.value);
  assert.equal(!fixed.ok && fixed.reason, "open-batch");
  assert.equal(staged!.kind, "failed");
  f.host.hooks.length = 0;
  f.host.importMode = "normal";
  f.w.clock.advance(IMPORT_SETTLED_MS + 1);
  const first = await firstRunState(f.deps, statement);
  assert.equal(first.done, true);
  assert.equal(first.account?.id, second);
  assert.equal((await drop(f.w, second, statement)).outcome.kind, "imported");
  const retry = await runListingFix(f.deps);
  assert.equal(!retry.ok && retry.reason, "review-accounts");
  assert.ok(f.host.addonRows(second).length);
  const pending = (await readListingFix(f.host))!;
  const added = await previewListingFix(f.deps, IND, f.old, f.option, undefined, pending.text);
  assert.equal(added.ok, true);
  assert.deepEqual(added.value.accounts.map(({ id }) => id), [second]);
  assert.equal((await runListingFix(f.deps, added.value)).ok, true);
  assert.equal(f.host.addonRows(second).length, 0);
  await assertListingFixed(f);
});

test("a saved repair can change a deleted replacement before committing the mapping", async () => {
  const f = await listingRepairWorld();
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  f.host.deleteMode = "lost";
  assert.equal((await runListingFix(f.deps, preview.value)).ok, false);
  assert.equal(f.host.addonRows(f.id).length, 0);
  f.host.deleteMode = "normal";
  f.host.deleteAsset(f.newAsset.id);
  const stopped = await runListingFix(f.deps);
  assert.equal(!stopped.ok && stopped.reason, "target-changed");
  const newlyMade = f.host.addAsset({ symbol: f.newAsset.symbol, name: f.newAsset.name });
  const option = (await searchListings(f.host, IND, newlyMade.symbol)).options.find((o) => o.result.existingAssetId === newlyMade.id)!;
  assert.notEqual(newlyMade.id, f.newAsset.id);
  const saved = (await readListingFix(f.host))!;
  assert.equal((await runListingFix(f.deps, { replacement: option, expected: saved.text })).ok, true);
  await assertListingFixed({ ...f, assets: f.host.assets, option });
});

test("a committed mapping finishes its owner cleanup even if its chosen asset disappeared", async () => {
  const f = await listingRepairWorld(false);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  f.host.hooks.push(({ name, phase, args }) => {
    if (name === "storageSet" && phase === "after" && args[0] === listingKey(IND)) throw new Error("lost mapping write reply");
  });
  await assert.rejects(runListingFix(f.deps, preview.value));
  f.host.hooks.length = 0;
  f.host.deleteAsset(f.newAsset.id);
  assert.equal((await runListingFix(f.deps)).ok, true);
  await assertListingFixed({ ...f, assets: f.host.assets });
});

test("committed resume leaves an imported trade moved into a cleared account in place", async () => {
  const f = await listingRepairWorld();
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  f.host.hooks.push(({ name, phase, args }) => {
    if (name === "storageSet" && phase === "after" && args[0] === listingKey(IND)) throw new Error("lost mapping write reply");
  });
  await assert.rejects(runListingFix(f.deps, preview.value));
  f.host.hooks.length = 0;
  const moved = f.kept.find(({ assetId }) => assetId === f.unchanged.assetId)!;
  moved.accountId = f.id;
  const calls = f.host.calls.length;
  const resumed = await runListingFix(f.deps);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.value.accountsClear, false);
  assert.equal(f.host.calls.slice(calls).includes("deleteActivities"), false);
  await assertListingFixed(f);
});

test("an import held before marking cannot send while the repair's delete is outstanding", { timeout: 3_000 }, async () => {
  const f = await listingRepairWorld(false);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  const screen = await evaluateDrop(f.deps, f.id, nextDrop());
  assert.ok(screen.importable);
  const plan = gate(), mark = gate(), deletion = gate();
  f.host.hooks.push(({ name, phase, args }) => {
    if (phase !== "before") return;
    if (name === "storageSet" && args[0] === FIX_LISTING_KEY) return plan.park();
    if (name === "storageSet" && args[0] === accountKey(f.id) && String(args[1]).includes('"submittedAt"')) return mark.park();
    if (name === "deleteActivities") return deletion.park();
  });
  const base = f.host.calls.length;
  const fixing = runListingFix(f.deps, preview.value);
  try {
    await plan.ready;
    const importing = importDrop({ ...f.deps, locks: new KeyedQueue() }, screen);
    await mark.ready;
    plan.release();
    await deletion.ready;
    mark.release();
    const outcome = await importing;
    assert.ok(outcome.kind === "failed" && outcome.error.code === "fixing-listing");
    assert.equal(f.host.calls.slice(base).includes("importActivities"), false);
  } finally {
    plan.release();
    mark.release();
    deletion.release();
  }
  assert.equal((await fixing).ok, false);
  f.host.hooks.length = 0;
  const waiting = await runListingFix(f.deps);
  assert.ok(!waiting.ok && waiting.reason === "open-batch" && waiting.waitMs);
  f.w.clock.advance(IMPORT_SETTLED_MS + 1);
  assert.equal((await runListingFix(f.deps)).ok, true);
  await assertListingFixed(f);
});

test("dispatch also requires the exact submitted record after the mark write", async () => {
  const f = await listingRepairWorld(false);
  const screen = await evaluateDrop(f.deps, f.id, nextDrop());
  assert.ok(screen.importable);
  const text = f.host.storage.get(accountKey(f.id))!;
  f.host.hooks.push(({ name, phase, args }) => {
    if (name === "storageSet" && phase === "after" && args[0] === accountKey(f.id) && String(args[1]).includes('"submittedAt"')) {
      f.host.storage.set(accountKey(f.id), text);
    }
  });
  const base = f.host.calls.length;
  const result = await importDrop(f.deps, screen);
  assert.ok(result.kind === "failed" && result.error.code === "record-changed");
  assert.equal(f.host.calls.slice(base).includes("importActivities"), false);
});

test("a stale repair cannot delete after another tab switches the mapping", { timeout: 3_000 }, async () => {
  const f = await listingRepairWorld();
  const orphan = f.affected[1];
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  const pendingWrite = gate();
  let parked = false;
  f.host.hooks.push(({ name, phase, args }) => {
    if (!parked && phase === "before" && name === "storageSet" && args[0] === FIX_LISTING_KEY &&
      JSON.parse(String(args[1]))[6]?.[0] === orphan) {
      parked = true;
      return pendingWrite.park();
    }
  });
  const stale = runListingFix(f.deps, preview.value);
  const moved = f.kept.find(({ assetId }) => assetId === f.unchanged.assetId)!;
  try {
    await pendingWrite.ready;
    assert.equal((await runListingFix({ ...f.deps, locks: new KeyedQueue() })).ok, true);
    assert.equal(await readListingFix(f.host), undefined);
    moved.accountId = orphan;
  } finally {
    pendingWrite.release();
  }
  assert.ok(!(await stale).ok);
  assert.deepEqual(f.host.addonRows(orphan), [moved]);
  const resumed = await runListingFix(f.deps);
  assert.ok(resumed.ok && !resumed.value.accountsClear);
  await assertListingFixed(f);
});

test("a disappearing delete marker stops the final activity read", async () => {
  const f = await listingRepairWorld(false);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  let marked = false;
  f.host.hooks.push(({ name, phase, args }) => {
    if (name === "storageSet" && phase === "after" && args[0] === FIX_LISTING_KEY && JSON.parse(String(args[1]))[6]) marked = true;
    if (marked && name === "storageGet" && phase === "before" && args[0] === FIX_LISTING_KEY) f.host.storage.delete(FIX_LISTING_KEY);
  });
  const result = await runListingFix(f.deps, preview.value);
  assert.ok(!result.ok && result.reason === "changed");
  assert.ok(f.host.addonRows(f.id).length > 0);
  assert.ok(!f.host.calls.includes("deleteActivities"));
});

test("Finish releases a delayed plan after another tab moves on to a different listing", async () => {
  const f = await listingRepairWorld();
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  f.host.deleteMode = "reject";
  assert.equal((await runListingFix(f.deps, preview.value)).ok, false);
  const stale = (await readListingFix(f.host))!;
  f.host.deleteMode = "normal";
  const otherTab = { ...f.deps, locks: new KeyedQueue() };
  assert.equal((await runListingFix(otherTab)).ok, true);
  const asset = f.host.addAsset({ symbol: "EXFIXTHIRD" });
  const option = (await searchListings(f.host, IND, asset.symbol)).options.find((o) => o.result.existingAssetId === asset.id)!;
  assert.equal((await confirmListing(f.host, otherTab.locks, IND, option, otherTab)).ok, true);
  const moved = f.kept.find(({ assetId }) => assetId === f.unchanged.assetId)!;
  moved.accountId = f.affected[1];
  f.host.storage.set(FIX_LISTING_KEY, stale.text);
  const calls = f.host.calls.length;
  const result = await runListingFix(f.deps);
  assert.ok(!result.ok && result.reason === "changed");
  assert.equal(await readListingFix(f.host), undefined);
  assert.ok(!f.host.calls.slice(calls).includes("deleteActivities"));
  await assertListingFixed({ ...f, assets: f.host.assets, option });
});

test("a new generation between the marker and final record read needs fresh approval", async () => {
  const f = await listingRepairWorld();
  const orphan = f.affected[1];
  const oldRecord = await readRecord(f.host, f.id);
  assert.equal(oldRecord.kind, "ok");
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  assert.equal(preview.value.accounts.find(({ id }) => id === orphan)?.generation, null);
  const generation = "example-new-generation";
  let changed = false;
  f.host.hooks.push(({ name, phase, args }) => {
    if (name !== "storageGet" || phase !== "after" || args[0] !== listingKey(IND) || changed) return;
    const plan = JSON.parse(f.host.storage.get(FIX_LISTING_KEY) ?? "[]");
    if (plan[6]?.[0] !== orphan) return;
    changed = true;
    f.host.storage.set(accountKey(orphan), serializeRecord({ ...oldRecord.record, generation, intervalDates: [] }));
  });
  const result = await runListingFix(f.deps, preview.value);
  assert.ok(changed && !result.ok && result.reason === "review-accounts");
  assert.equal(f.host.addonRows(orphan).length, 1);
  assert.equal((await readListing(f.host, IND))?.symbol, f.old.symbol);
  const pending = (await readListingFix(f.host))!;
  const review = await previewListingFix(f.deps, IND, f.old, f.option, undefined, pending.text);
  assert.equal(review.ok, true);
  assert.deepEqual(review.value.accounts.map(({ id, generation }) => [id, generation]), [[orphan, generation]]);
  assert.equal((await runListingFix(f.deps, review.value)).ok, true);
  await assertListingFixed(f);
});

test("an import held before marking cannot send after the repair has finished", { timeout: 3_000 }, async () => {
  const f = await listingRepairWorld(false);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  const screen = await evaluateDrop(f.deps, f.id, nextDrop());
  assert.ok(screen.importable);
  const plan = gate(), mark = gate();
  f.host.hooks.push(({ name, phase, args }) => {
    if (phase !== "before" || name !== "storageSet") return;
    if (args[0] === FIX_LISTING_KEY) return plan.park();
    if (args[0] === accountKey(f.id) && String(args[1]).includes('"submittedAt"')) return mark.park();
  });
  assert.equal(f.host.storage.has(FIX_REVISION_KEY), false);
  const base = f.host.calls.length;
  const fixing = runListingFix(f.deps, preview.value);
  try {
    await plan.ready;
    const started = f.host.storage.get(FIX_REVISION_KEY);
    assert.ok(started);
    const importing = importDrop({ ...f.deps, locks: new KeyedQueue() }, screen);
    await mark.ready;
    plan.release();
    assert.equal((await fixing).ok, true);
    assert.equal(f.host.storage.has(FIX_LISTING_KEY), false);
    assert.ok(f.host.storage.get(FIX_REVISION_KEY));
    assert.notEqual(f.host.storage.get(FIX_REVISION_KEY), started);
    mark.release();
    const result = await importing;
    assert.ok(result.kind === "failed" && result.error.code === "repair-changed");
    assert.ok(!f.host.calls.slice(base).includes("importActivities"));
  } finally {
    plan.release();
    mark.release();
  }
  f.host.hooks.length = 0;
  assert.equal((await forgetAccount(f.deps, f.id)).kind, "import-pending");
  f.w.clock.advance(IMPORT_SETTLED_MS + 1);
  assert.equal((await forgetAccount(f.deps, f.id)).kind, "forgotten");
  await assertListingFixed(f);
  assert.equal((await drop(f.w, f.id, f.statement)).outcome.kind, "imported");
});

test("an outside batch that stages during a delete can recover after the marker clears", { timeout: 3_000 }, async () => {
  const f = await listingRepairWorld(false);
  const statement = { ...f.statement, clientCode: "EXAMPLE OUTSIDE RECOVERY" };
  const second = await answerFirstRun(f.w, statement);
  const outside = { ...f.deps, locks: new KeyedQueue() };
  const screen = await evaluateDrop(outside, second, statement);
  assert.ok(screen.importable);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  const plan = gate(), stage = gate(), deletion = gate();
  f.host.hooks.push(({ name, phase, args }) => {
    if (phase !== "before") return;
    if (name === "storageSet" && args[0] === FIX_LISTING_KEY) return plan.park();
    if (name === "storageSet" && args[0] === accountKey(second)) return stage.park();
    if (name === "deleteActivities") return deletion.park();
  });
  f.host.deleteMode = "reject";
  const fixing = runListingFix(f.deps, preview.value);
  try {
    await plan.ready;
    const staging = importDrop(outside, screen);
    await stage.ready;
    plan.release();
    await deletion.ready;
    assert.equal((await readListingFix(f.host))?.plan.deleting?.[0], f.id);
    stage.release();
    const result = await staging;
    assert.ok(result.kind === "failed" && result.error.code === "fix-deleting");
    const checked = await evaluateDrop(outside, second, statement);
    assert.ok(!checked.importable && checked.blockers.some(({ code }) => code === "fix-deleting"));
  } finally {
    plan.release();
    stage.release();
    deletion.release();
  }
  const result = await fixing;
  assert.ok(!result.ok && result.reason === "delete-incomplete");
  f.host.hooks.length = 0;
  assert.equal((await readListingFix(f.host))?.plan.deleting, undefined);
  assert.equal((await drop(f.w, second, statement)).outcome.kind, "imported");
  const saved = (await readListingFix(f.host))!;
  const reviewed = await previewListingFix(f.deps, IND, f.old, f.option, undefined, saved.text);
  assert.equal(reviewed.ok, true);
  f.host.deleteMode = "normal";
  assert.equal((await runListingFix(f.deps, reviewed.value)).ok, true);
  assert.equal(f.host.addonRows(second).length, 0);
  await assertListingFixed(f);
});

test("a Forget that raced the repair can finish outside it, while a new Forget still waits", async () => {
  const f = await listingRepairWorld(false);
  const read = await readRecord(f.host, f.id);
  assert.equal(read.kind, "ok");
  const outside = f.host.addAccount({ name: "EXAMPLE MARKED ACCOUNT" });
  const waiting = f.host.addAccount({ name: "EXAMPLE UNMARKED ACCOUNT" });
  const history = { ...read.record, generation: "outside-history" };
  await writeRecord(f.host, outside.id, history);
  await writeRecord(f.host, waiting.id, history);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  f.host.hooks.push(({ name, phase, args }) => {
    if (name === "storageSet" && phase === "after" && args[0] === FIX_LISTING_KEY) {
      f.host.storage.set(accountKey(outside.id), serializeRecord({ ...history, forgetting: true }));
    }
  });
  const result = await runListingFix(f.deps, preview.value);
  assert.ok(!result.ok && result.reason === "forgetting");
  f.host.hooks.length = 0;
  assert.equal((await forgetAccount(f.deps, outside.id)).kind, "forgotten");
  const refused = await forgetAccount(f.deps, waiting.id);
  assert.ok(refused.kind === "failed" && refused.error.code === "fixing-listing");
  assert.equal((await readRecord(f.host, waiting.id)).kind, "ok");
  assert.equal((await runListingFix(f.deps)).ok, true);
  await assertListingFixed(f);
});

test("review re-approves an affected account's new generation without resetting a completed account again", async () => {
  const f = await listingRepairWorld();
  const orphan = f.affected[1];
  const moved = f.host.addonRows(orphan)[0];
  const read = await readRecord(f.host, f.id);
  assert.equal(read.kind, "ok");
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  assert.equal(preview.value.accounts.find(({ id }) => id === orphan)?.generation, null);
  const generation = "new-example-history";
  f.host.hooks.push(({ name, phase, args }) => {
    if (name === "storageDelete" && phase === "after" && args[0] === accountKey(f.id)) {
      f.host.rows = f.host.rows.filter((row) => row.id !== moved.id);
      f.host.addForeignRow(orphan, { activityType: "BUY", assetId: f.unchanged.assetId, sourceRecordId: "addon:pms-importer:example-new-trade" });
      f.host.storage.set(accountKey(orphan), serializeRecord({ ...read.record, generation, intervalDates: [] }));
    }
  });
  const blocked = await runListingFix(f.deps, preview.value);
  assert.ok(!blocked.ok && blocked.reason === "review-accounts");
  f.host.hooks.length = 0;
  assert.equal((await readRecord(f.host, f.id)).kind, "none");
  assert.equal(f.host.addonRows(orphan).length, 1);
  const saved = (await readListingFix(f.host))!;
  const review = await previewListingFix(f.deps, IND, f.old, f.option, undefined, saved.text);
  assert.equal(review.ok, true);
  assert.deepEqual(review.value.accounts.map(({ id, generation, count }) => ({ id, generation, count })), [{ id: orphan, generation, count: 1 }]);
  const calls = f.host.calls.length;
  assert.equal((await runListingFix(f.deps, review.value)).ok, true);
  assert.equal(f.host.calls.slice(calls).filter((name) => name === "deleteActivities").length, 1);
  await assertListingFixed(f);
});

test("first run hides questions and a racing repair of an owner key stops when the saved fix appears", async () => {
  const f = await listingRepairWorld(false);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  f.host.deleteMode = "reject";
  assert.equal((await runListingFix(f.deps, preview.value)).ok, false);
  const pending = (await readListingFix(f.host))!;
  const newcomer = { ...f.statement, clientCode: "EXAMPLE NEW CLIENT" };
  const state = await firstRunState(f.deps, newcomer);
  assert.equal(state.fixing, true);
  assert.equal(state.accountQuestion, undefined);
  assert.deepEqual(state.listingQuestions, []);
  const key = listingOwnerKey(f.unchanged.exchangeMic, f.unchanged.symbol);
  f.host.storage.delete(key);
  f.host.storage.delete(FIX_LISTING_KEY);
  let reads = 0;
  f.host.hooks.push(({ name, phase, args }) => {
    if (name === "storageGet" && phase === "after" && args[0] === listingKey(POW) && ++reads === 2) {
      f.host.storage.set(FIX_LISTING_KEY, pending.text);
    }
  });
  assert.deepEqual(await repairListing(f.host, f.deps.locks, POW, f.unchanged), { ok: false, reason: "fixing" });
  assert.equal(f.host.storage.has(key), false);
});

test("Fix waits at most 30 seconds for an ordinary confirmation's pending name and writes only after it settles", async () => {
  const f = await listingRepairWorld(false);
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  f.host.addAsset({ symbol: "EXTEX", name: "EXAMPLE TEXTILES" });
  const option = (await searchListings(f.host, TEX, "EXTEX")).options.find((o) => o.listing?.symbol === "EXTEX")!;
  let release!: () => void;
  let parked!: () => void;
  const reachedName = new Promise<void>((resolve) => { parked = resolve; });
  const heldName = new Promise<void>((resolve) => { release = resolve; });
  f.host.hooks.push(async ({ name, phase, args }) => {
    if (name === "storageSet" && phase === "before" && args[0] === listingNameKey(TEX)) { parked(); await heldName; }
  });
  const confirmation = confirmListing(f.host, f.deps.locks, TEX, option, f.deps);
  await reachedName;
  assert.equal((await confirmation).ok, true);
  const clock = manualClock(f.w.clock.now());
  try {
    const fix = runListingFix({ ...f.deps, clock }, preview.value);
    await nextTurn();
    assert.equal(clock.sleepers(), 1);
    assert.equal(f.host.storage.has(FIX_LISTING_KEY), false);
    assert.equal(f.host.calls.includes("deleteActivities"), false);
    clock.advance(30_000);
    const result = await fix;
    assert.equal(!result.ok && result.reason, "name-pending");
  } finally {
    release();
  }
  assert.equal((await runListingFix(f.deps, preview.value)).ok, true);
});

test("cancelling the repair preview stops its activity proof after the pending read", async () => {
  const f = await listingRepairWorld();
  const controller = new AbortController();
  f.host.hooks.push(({ name, phase }) => {
    if (name === "listActivities" && phase === "after") controller.abort();
  });
  await assert.rejects(previewListingFix(f.deps, IND, f.old, f.option, controller.signal), { name: "AbortError" });
  assert.equal(f.host.calls.at(-1), "listActivities");
  assert.equal(f.host.calls.includes("deleteActivities"), false);
});
