import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey, serializeRecord } from "../../src/core/index.ts";
import { IMPORT_SETTLED_MS } from "../../src/host/deps.ts";
import type { CallName } from "../../src/host/fake.ts";
import { readListingFix, runListingFix } from "../../src/host/fix-listing.ts";
import { listingKey, readListing } from "../../src/host/listings.ts";
import { FIX_LISTING_KEY, readRecord } from "../../src/host/storage.ts";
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
        if (pending.plan.deleting) {
          const waiting = await runListingFix(deps);
          assert.ok(!waiting.ok && waiting.reason === "delete-pending" && waiting.waitMs, point);
          f.w.clock.advance(IMPORT_SETTLED_MS + 1);
        }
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

test("Fix listing handles a batch racing plan creation and every edge of the final delete read", async (t) => {
  const clean = await listingRepairWorld(false);
  const trace: { name: CallName; key: unknown }[] = [];
  const preview = await clean.preview();
  assert.equal(preview.ok, true);
  clean.host.hooks.push(({ name, phase, args }) => {
    if (phase === "before") trace.push({ name, key: args[0] });
  });
  assert.equal((await runListingFix(clean.deps, preview.value)).ok, true);
  const write = trace.findIndex(({ name, key }) => name === "storageSet" && key === FIX_LISTING_KEY);
  const fromWrite = trace.slice(0, write).reverse().findIndex(({ name, key }) => name === "storageGet" && key === accountKey(clean.id));
  assert.ok(fromWrite >= 0);
  const lastPreflightRecord = write - 1 - fromWrite;
  const deletion = trace.findIndex(({ name }) => name === "deleteActivities");
  assert.deepEqual(trace.slice(deletion - 4, deletion), [
    { name: "storageGet", key: FIX_LISTING_KEY },
    { name: "storageGet", key: listingKey(IND) },
    { name: "storageGet", key: accountKey(clean.id) },
    { name: "listActivities", key: clean.id },
  ]);

  for (const index of [lastPreflightRecord, deletion - 2, deletion - 1, deletion]) {
    for (const phase of ["before", "after"]) {
      for (const submitted of [false, true]) {
        const f = await listingRepairWorld(false);
        const p = await f.preview();
        assert.equal(p.ok, true);
        const read = await readRecord(f.host, f.id);
        assert.equal(read.kind, "ok");
        const batch = { from: read.record.to!, to: "2026-12-31", planHash: "e".repeat(64),
          ...(submitted ? { submittedAt: f.deps.clock.now(), submissionId: "example-sweep-race" } : {}) };
        const call = f.host.calls.length + index + 1;
        const point = `${phase} ${trace[index].name} at ${index + 1}, submitted=${submitted}`;
        let injected = false;
        f.host.hooks.push((event) => {
          if (event.phase === phase && event.index === call && event.name === trace[index].name) {
            injected = true;
            f.host.storage.set(accountKey(f.id), serializeRecord({ ...read.record, batch }));
          }
        });
        const result = await runListingFix(f.deps, p.value);
        assert.ok(injected, point);
        const pending = await readListingFix(f.host);
        if (pending) {
          if (submitted) {
            const held = await runListingFix(f.deps);
            assert.equal(!held.ok && held.reason, "open-batch", point);
            f.w.clock.advance(IMPORT_SETTLED_MS + 1);
          }
          assert.equal((await runListingFix(f.deps)).ok, true, point);
          await assertListingFixed(f);
        } else if (result.ok) await assertListingFixed(f);
        else {
          assert.equal(index, lastPreflightRecord, point);
          assert.equal(f.host.calls.includes("deleteActivities"), false, point);
        }
      }
    }
  }
  t.diagnostic("16 interleavings of staged and submitted batches");
});
