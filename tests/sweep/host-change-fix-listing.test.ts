import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey } from "../../src/core/index.ts";
import { readListingFix, runListingFix } from "../../src/host/fix-listing.ts";
import { readListing } from "../../src/host/listings.ts";
import { assertListingFixed, listingRepairWorld } from "../support/fix-listing.ts";
import { IND, restart } from "../support/host-world.ts";

test("Fix listing resumes after an interruption before or after every host call", async (t) => {
  const clean = await listingRepairWorld();
  const preview = await clean.preview();
  assert.equal(preview.ok, true);
  const start = clean.host.calls.length;
  assert.equal((await runListingFix(clean.deps, preview.value)).ok, true);
  const steps = clean.host.calls.slice(start);
  await assertListingFixed(clean);

  for (const phase of ["before", "after"]) {
    for (const [index, name] of steps.entries()) {
      const f = await listingRepairWorld();
      const preview = await f.preview();
      assert.equal(preview.ok, true);
      const originalIds = new Set(f.host.rows.map(({ id }) => id));
      const call = f.host.calls.length + index + 1;
      const point = `${phase} ${index + 1} (${name})`;
      let interrupted = false;
      f.host.hooks.push((event) => {
        if (event.phase === phase && event.index === call && event.name === name) {
          interrupted = true;
          throw new Error("interrupted");
        }
      });
      await runListingFix(f.deps, preview.value).catch(() => undefined);
      assert.ok(interrupted, point);
      assert.ok(f.host.rows.every(({ id }) => originalIds.has(id)), point);
      for (const row of f.kept) assert.deepEqual(f.host.rows.find(({ id }) => id === row.id), row, point);
      assert.deepEqual(f.host.assets, f.assets, point);
      const mapping = await readListing(f.host, IND);
      if (mapping?.symbol === f.option.listing?.symbol) {
        for (const id of f.affected) {
          assert.equal(f.host.addonRows(id).length, 0, point);
          assert.equal(f.host.storage.has(accountKey(id)), false, point);
        }
      } else assert.deepEqual(mapping, f.old, point);
      const pending = await readListingFix(f.host);
      const deps = restart(f.w).deps;
      if (pending) {
        assert.equal((await runListingFix(deps)).ok, true, point);
      } else if (mapping?.symbol === f.old.symbol) {
        assert.equal(f.host.rows.length, originalIds.size, point);
        assert.equal((await runListingFix(deps, preview.value)).ok, true, point);
      }
      await assertListingFixed(f);
    }
  }
  t.diagnostic(`${steps.length * 2} interruption points across ${steps.length} calls`);
});
