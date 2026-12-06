// Codex 4 (rounds 22–24): the work budget's worst measured case: a long feasible block between
// ambiguous buys, which the search recomputes over and over as it moves those buys. It takes about a minute, so `pnpm test` and CI skip it unless PMS_WORST=1 is set.
// Run it alone, under the memory-cap wrapper (spec §3.6):
//
//   PMS_WORST=1 systemd-run --user --scope --quiet -p MemoryMax=3G -p MemorySwapMax=0 \
//     -p OOMPolicy=continue timeout 120 node --max-old-space-size=1536 --test \
//     --test-concurrency=1 tests/core-match-worst.test.ts
//
// The analysis itself runs in a child process with a 512 MiB heap, killed at 100 s.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const skip = process.env.PMS_WORST === "1" ? false : "about a minute: run alone with PMS_WORST=1, under the memory-cap wrapper (see the top of this file)";

test("Codex 4 (rounds 22–24): a long feasible block the search recomputes over and over still stops at exactly 100,000,000 units", { skip }, () => {
  // The bracketing buys, ₹499.9993 to ₹500.0000, with balances from the PMS's own order except the
  // penultimate, ₹1 off: the stored walk passes, and as the search moves the ambiguous buys it
  // recomputes the 16,000-row block's (non-empty) intervals over and over; every matching's walk
  // empties only at that row. Initial edges as in the bracketing
  // case without its ₹50.003 buy: n for the unique buys, 1 + 2 · 7 for the ambiguous eight.
  const n = 16_000;
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ["--max-old-space-size=512", "tests/support/dense-pairing.ts", String(n), "late"], {
    encoding: "utf8", timeout: 100_000, killSignal: "SIGKILL",
  });
  const wallMs = performance.now() - t0;
  assert.equal(r.error, undefined, `spawn failed: ${r.error}`);
  assert.equal(r.status, 0, `child failed: ${r.signal ?? ""} ${r.stderr.slice(-500)}`);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  assert.deepEqual([out.complete, out.eligible, out.workExhausted, out.searchWork], [true, false, true, 100_000_000]);
  assert.deepEqual(out.refusals, ["pairing-budget", "interval-empty"]);
  assert.equal(out.searchWork, out.rowsExamined + (out.edgeVisits - (n + 15)) + out.walkSteps);
  assert.ok(out.walkSteps > 90_000_000, `${out.walkSteps} walk steps`);
  // The chosen matching's walk first empties at the penultimate row, past the whole block.
  assert.equal(out.emptyRow, out.ledgerRows - 2);
  console.log(`late-penultimate benchmark: ${Math.round(wallMs)} ms for ${out.searchWork} units`);
  assert.ok(wallMs < 100_000, `${wallMs} ms`);
});
