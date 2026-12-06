// D1: dense pairing in a bounded heap. A child process (512 MiB heap, hard timeout) analyses 19,000
// identical ₹1 ETF buys and one deposit (tests/support/dense-pairing.ts). Identical legs share one
// candidate list, so memory stays linear; before, this ran out of a 768 MiB heap.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("D1: 19,000 identical buys pair in a 512 MiB heap", () => {
  const r = spawnSync(process.execPath, ["--max-old-space-size=512", "tests/support/dense-pairing.ts", "19000"], {
    encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL",
  });
  assert.equal(r.status, 0, `child failed: ${r.signal ?? ""} ${r.stderr.slice(-500)}`);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  assert.deepEqual(out.refusals, []);
  assert.equal(out.complete && out.eligible, true);
  assert.equal(out.matchingsChecked, 1);
  assert.equal(out.pairs, 19_000);
  // Linear work: one try per leg, about two edge visits per leg.
  assert.ok(out.searchSteps <= 19_000, `${out.searchSteps} steps`);
  assert.ok(out.edgeVisits <= 2 * 19_000, `${out.edgeVisits} edge visits`);
  assert.ok(out.peakHeapMiB < 400, `${out.peakHeapMiB} MiB`);
});
