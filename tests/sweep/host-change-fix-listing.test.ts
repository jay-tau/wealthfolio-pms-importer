import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { runListingFix } from "../../src/host/fix-listing.ts";
import { assetOwner, confirmListing, forgetAccount, listingOwner, readListing, readRecord, searchListings } from "../../src/host/index.ts";
import { assertListingFixed, listingRepairWorld } from "../support/fix-listing.ts";
import { IND, restart } from "../support/host-world.ts";

async function clearedWorld() {
  const f = await listingRepairWorld();
  const first = await f.review();
  assert.equal(first.ok, true);
  for (const id of f.affected) f.deleteImports(id);
  const review = await f.review(first.value);
  assert.equal(review.ok, true);
  return { ...f, clear: review.value };
}

test("Forget and switch survives interruption before or after every host call", async (t) => {
  const clean = await clearedWorld();
  const start = clean.host.calls.length;
  assert.equal((await runListingFix(clean.deps, clean.clear)).ok, true);
  await nextTurn();
  const steps = clean.host.calls.slice(start);
  await assertListingFixed(clean);

  for (const phase of ["before", "after"]) {
    for (const [index, name] of steps.entries()) {
      const f = await clearedWorld();
      const call = f.host.calls.length + index + 1;
      const point = `${phase} ${index + 1} (${name})`;
      let interrupted = false;
      f.host.hooks.push((event) => {
        if (event.phase === phase && event.index === call && event.name === name) {
          interrupted = true;
          throw new Error("interrupted");
        }
      });
      await runListingFix(f.deps, f.clear).catch(() => undefined);
      // The display-name write runs after the listing confirmation returns.
      await nextTurn();
      assert.ok(interrupted, point);
      assert.deepEqual(f.host.rows, f.kept, point);
      assert.deepEqual(f.host.assets, f.assets, point);
      const mapping = await readListing(f.host, IND);
      if (mapping?.symbol === f.option.listing?.symbol) {
        for (const id of f.affected) assert.equal((await readRecord(f.host, id)).kind, "none", point);
        assert.equal(await listingOwner(f.host, f.old), undefined, point);
        assert.equal(await assetOwner(f.host, f.old.assetId!), undefined, point);
        continue;
      }

      // Reload the page, then follow Settings' standalone Forget and Change.
      assert.deepEqual(mapping, f.old, point);
      const deps = restart(f.w).deps;
      for (const id of f.affected) {
        const outcome = await forgetAccount(deps, id);
        assert.ok(outcome.kind === "forgotten" || outcome.kind === "nothing", point);
      }
      const option = (await searchListings(f.host, IND, f.newAsset.symbol)).options.find((o) => o.result.existingAssetId === f.newAsset.id)!;
      assert.equal((await confirmListing(f.host, deps.locks, IND, option, deps, { mapping })).ok, true, point);
      await assertListingFixed(f);
    }
  }
  t.diagnostic(`${steps.length * 2} interruption points across ${steps.length} calls`);
});
