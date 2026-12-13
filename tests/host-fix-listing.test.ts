import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey } from "../src/core/index.ts";
import { previewListingFix, readListingFix, runListingFix } from "../src/host/fix-listing.ts";
import { assetOwnerKey, changeBlock, confirmListing, evaluateDrop, forgetAccount, readListing, readRecord, writeRecord } from "../src/host/index.ts";
import { assertListingFixed, listingRepairWorld } from "./support/fix-listing.ts";
import { ETF, IND, POW, drop, restart } from "./support/host-world.ts";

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
  for (const group of ["example-linked-activity", "\ufeff"]) {
    row.sourceGroupId = group;
    const checked = await f.preview();
    assert.equal(!checked.ok && checked.reason, "linked-activity");
  }
  delete row.sourceGroupId;
  const preview = await f.preview();
  assert.equal(preview.ok, true);
  const change = ({ name, phase }: { name: string; phase: string }) => {
    if (name === "storageSet" && phase === "after" && f.host.storage.has("fix-listing")) row.sourceGroupId = "example-linked-activity";
  };
  f.host.hooks.push(change);
  const stopped = await runListingFix(f.deps, preview.value);
  assert.equal(!stopped.ok && stopped.reason, "linked-activity");
  assert.equal(f.host.calls.includes("deleteActivities"), false);
  delete row.sourceGroupId;
  f.host.hooks.length = 0;
  assert.equal((await runListingFix(f.deps)).ok, true);
  await assertListingFixed(f);
});
