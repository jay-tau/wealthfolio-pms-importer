// D1, K2, G3, Codex 4 and 8, and round 8's Codex 5: dense cases in a bounded heap. Each case runs in a child process
// (512 MiB heap, hard timeout) that analyses a parser-shaped drop (tests/support/dense-pairing.ts
// describes the modes). Run them alone, not alongside another heavy test. The heap figure is
// sampled between steps, not a true peak; the work counters are exact.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

interface Out {
  n: number; ms: number; sampledHeapMiB: number; refusals: string[]; complete: boolean; eligible: boolean; matchingsChecked: number; pairs: number;
  searchSteps: number; edgeVisits: number; workExhausted: boolean; searchWork: number; walkSteps: number;
}

function dense(n: number, mode: string): Out & { wallMs: number } {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ["--max-old-space-size=512", "tests/support/dense-pairing.ts", String(n), mode], {
    encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL",
  });
  const wallMs = performance.now() - t0;
  assert.equal(r.error, undefined, `spawn failed: ${r.error}`);
  assert.equal(r.status, 0, `child failed: ${r.signal ?? ""} ${r.stderr.slice(-500)}`);
  return { ...JSON.parse(r.stdout.trim().split("\n").at(-1)!), wallMs };
}

/**
 * The work identity (spec §3.6): every row tried, every edge visited after the initial matching and
 * every row the check walks costs one unit. `initial` is the initial matching's edge visits, which
 * aren't charged, counted by hand for each mode (see the callers).
 */
function assertWork(out: Out, initial: number) {
  assert.equal(out.searchWork, out.searchSteps + (out.edgeVisits - initial) + out.walkSteps, JSON.stringify(out));
  assert.ok(out.searchWork <= 100_000_000, `${out.searchWork} units of search work`);
}

// The initial matching takes legs by fewest candidates (ties in leg order), each scanning its
// candidate list from a cursor shared by every leg with that list, one edge per row looked at:
// the first leg on a list of free rows looks at one row, each later one at the row the leg before
// took and then the next.
// - identical: one list of n rows: 1 + 2(n − 1) = 2n − 1.
// - mixed: the ₹1.00 legs first (the −1.00 rows only): 2(n/2) − 1; then the ₹1.005 legs' list (the
//   n/2 taken −1.00 rows, then the −1.01 rows): the first skips n/2 rows and takes the next,
//   n/2 + 1, the rest 2 each, 2(n/2 − 1). In all 2.5n − 2.
for (const [mode, initial] of [["identical", (n: number) => 2 * n - 1], ["mixed", (n: number) => 2.5 * n - 2]] as const) {
  test(`D1, K2: 19,000 ${mode} buys pair in a 512 MiB heap with linear work`, () => {
    const out = dense(19_000, mode);
    assert.deepEqual(out.refusals, []);
    assert.equal(out.complete && out.eligible, true);
    assert.equal(out.matchingsChecked, 1);
    assert.equal(out.pairs, 19_000);
    // One try per leg (one more where the first ₹1.005 buy tries a −1.00 row), and a few edge
    // visits per leg, the interchangeable-leg scans counted.
    assert.ok(out.searchSteps <= 19_001, `${out.searchSteps} steps`);
    assert.ok(out.edgeVisits <= 4 * 19_000, `${out.edgeVisits} edge visits`);
    assertWork(out, initial(19_000));
    assert.ok(out.sampledHeapMiB < 400, `${out.sampledHeapMiB} MiB sampled`);
  });
}

// deep: every leg has the one list of n −1.00 rows: 2n − 1, as identical.
for (const n of [1000, 4000]) {
  test(`G3: ${n} ₹1.00 and ₹1.0049 buys with a deep eligible matching stop on the work budget within seconds`, () => {
    const out = dense(n, "deep");
    assert.ok(out.complete);
    if (!out.eligible) {
      assert.equal(out.workExhausted, true);
      assert.ok(out.refusals.includes("pairing-budget"));
    }
    assertWork(out, 2 * n - 1);
    assert.ok(out.wallMs < 20_000, `${out.wallMs} ms`);
  });
}

test("Codex 4: a feasible drop that needs over 50,000,000 units of work is accepted under the 100,000,000 default", () => {
  // ₹2.0049 has one candidate (−2.00): 1 edge. The 3,499 ₹1 legs then the ₹1.0049 leg share the
  // 3,500 −1.00 rows: 1 + 2 · 3,499 = 6,999. In all 7,000.
  const out = dense(3500, "pin");
  assert.deepEqual(out.refusals, []);
  assert.equal(out.complete && out.eligible, true);
  assert.equal(out.workExhausted, false);
  assertWork(out, 7000);
  // Pinned between half the default and the default.
  assert.ok(out.searchWork > 50_000_000 && out.searchWork <= 100_000_000, `${out.searchWork} units`);
});

test("Codex 8: eight ambiguous buys bracketing 16,000 unique ones are refused on the work budget, the checks' walks charged", () => {
  // ₹50.003 and the 16,000 unique buys have one candidate each: n + 1 edges; then the eight
  // ambiguous legs share eight rows: 1 + 2 · 7 = 15. In all n + 16.
  const n = 16_000;
  const out = dense(n, "bracket");
  assert.equal(out.complete, true);
  assert.equal(out.eligible, false);
  assert.equal(out.workExhausted, true);
  assert.deepEqual(out.refusals, ["pairing-budget", "interval-empty"]);
  // More than one matching checked (the relaxed walk passes), and the walks are what ran out.
  assert.ok(out.matchingsChecked > 1 && out.matchingsChecked < 20_000, `${out.matchingsChecked} matchings`);
  assert.equal(out.searchWork, 100_000_000);
  assertWork(out, n + 16);
  assert.ok(out.walkSteps > 90_000_000, `${out.walkSteps} walk steps`);
  assert.ok(out.wallMs < 20_000, `${out.wallMs} ms`);
});

test("Codex 5 (round 8): recovery order between a saved row and an unsent one across local dates (Antarctica/Casey, 2010)", () => {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ["--max-old-space-size=512", "tests/support/casey-recovery.ts", "50400"], {
    encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL",
  });
  const wallMs = performance.now() - t0;
  assert.equal(r.error, undefined, `spawn failed: ${r.error}`);
  assert.equal(r.status, 0, `child failed: ${r.signal ?? ""} ${r.stderr.slice(-500)}`);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  assert.deepEqual(out.firstRefusals, []);
  // 4 March's last row, at 23:00:00 +08:00, after the saved 5 March deposit (13:00:01Z, +11:00).
  assert.deepEqual([out.lastOrder, out.lastInstant, out.savedLocalDate], [50_400, "2010-03-04T15:00:00+00:00", "2010-03-05"]);
  assert.deepEqual(out.refusals, [{ code: "recovery-times", check: "C11", dates: ["2010-03-05"] }]);
  assert.ok(wallMs < 30_000, `${wallMs} ms`);
});
