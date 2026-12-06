// D1, K2: dense pairing in a bounded heap. A child process (512 MiB heap, hard timeout) analyses
// 19,000 buys and one deposit (tests/support/dense-pairing.ts): all identical ₹1 buys, or half ₹1.005
// and half ₹1.00 with the −1.00 rows first. Run it alone, not alongside another heavy test. The heap
// figure is sampled between steps, not a true peak; the work counters are exact.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

function dense(mode: "identical" | "mixed") {
  const r = spawnSync(process.execPath, ["--max-old-space-size=512", "tests/support/dense-pairing.ts", "19000", mode], {
    encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL",
  });
  assert.equal(r.error, undefined, `spawn failed: ${r.error}`);
  assert.equal(r.status, 0, `child failed: ${r.signal ?? ""} ${r.stderr.slice(-500)}`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1)!);
}

for (const mode of ["identical", "mixed"] as const) {
  test(`D1, K2: 19,000 ${mode} buys pair in a 512 MiB heap with linear work`, () => {
    const out = dense(mode);
    assert.deepEqual(out.refusals, []);
    assert.equal(out.complete && out.eligible, true);
    assert.equal(out.matchingsChecked, 1);
    assert.equal(out.pairs, 19_000);
    // One try per leg (one more where the first ₹1.005 buy tries a −1.00 row), and a few edge
    // visits per leg, the interchangeable-leg scans counted.
    assert.ok(out.searchSteps <= 19_001, `${out.searchSteps} steps`);
    assert.ok(out.edgeVisits <= 4 * 19_000, `${out.edgeVisits} edge visits`);
    assert.ok(out.sampledHeapMiB < 400, `${out.sampledHeapMiB} MiB sampled`);
  });
}

for (const n of [1000, 4000]) {
  test(`G3: ${n} ₹1.00 and ₹1.0049 buys with a deep eligible matching stop on the work budget within seconds`, () => {
    const t0 = performance.now();
    const r = spawnSync(process.execPath, ["--max-old-space-size=512", "tests/support/dense-pairing.ts", String(n), "deep"], {
      encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL",
    });
    const ms = performance.now() - t0;
    assert.equal(r.error, undefined, `spawn failed: ${r.error}`);
    assert.equal(r.status, 0, `child failed: ${r.signal ?? ""} ${r.stderr.slice(-500)}`);
    const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
    assert.ok(out.complete);
    if (!out.eligible) {
      assert.equal(out.workExhausted, true);
      assert.ok(out.refusals.includes("pairing-budget"));
      // The budget is exact: no work past it.
      assert.ok(out.searchWork <= 100_000_000, `${out.searchWork} units of search work`);
    }
    assert.ok(ms < 20_000, `${ms} ms`);
  });
}
