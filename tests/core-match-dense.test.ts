// D1, K2, G3, Codex 4 and 8: dense cases in a bounded heap. Each case runs in a child process
// (512 MiB heap, hard timeout) that analyses a parser-shaped drop (tests/support/dense-pairing.ts
// describes the modes). Run them alone, not alongside another heavy test. The heap figure is
// sampled between steps, not a true peak; the edge counts are exact.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { type ReplayItem, fifoQueuesForTests, fifoReplay } from "../src/core/index.ts";
import { Decimal } from "../src/wealthspectrum/index.ts";

interface Out {
  n: number; ms: number; sampledHeapMiB: number; refusals: string[]; complete: boolean; pairs: number; edgeVisits: number;
  ledgerRows: number; emptyRow: number | null;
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

// The matching takes legs by fewest candidates (ties in leg order), each scanning its candidate list
// from a cursor shared by every leg with that list, one edge per row looked at: the first leg on a
// list of free rows looks at one row, each later one at the row the leg before took and then the next.
// - identical: one list of n rows: 1 + 2(n − 1) = 2n − 1.
// - mixed: the ₹1.00 legs first (the −1.00 rows only): 2(n/2) − 1; then the ₹1.005 legs' list (the
//   n/2 taken −1.00 rows, then the −1.01 rows): the first skips n/2 rows and takes the next,
//   n/2 + 1, the rest 2 each, 2(n/2 − 1). In all 2.5n − 2.
for (const [mode, edges] of [["identical", (n: number) => 2 * n - 1], ["mixed", (n: number) => 2.5 * n - 2]] as const) {
  test(`D1, K2: 19,000 ${mode} buys pair in a 512 MiB heap with linear work`, () => {
    const out = dense(19_000, mode);
    assert.deepEqual(out.refusals, []);
    assert.equal(out.complete, true);
    assert.equal(out.pairs, 19_000);
    assert.equal(out.edgeVisits, edges(19_000));
    assert.ok(out.sampledHeapMiB < 400, `${out.sampledHeapMiB} MiB sampled`);
  });
}

// The shapes that once ran the eligibility search to its work budget (rounds 13–25), now one
// matching each, edges by hand:
// - deep (n ₹1.00 and ₹1.0049 buys, Balances from an alternating order): one list, 2n − 1.
// - pin (₹2.0049 on −2.00, then n − 1 ₹1 buys and a ₹1.0049 one on n −1.00 rows): 1 + (1 + 2(n − 1)) = 2n.
// - bracket (₹50.003 and n unique buys, one candidate each: n + 1; eight ambiguous ones on eight
//   −500.00 rows: 1 + 2 · 7 = 15): n + 16.
// - scan (the ₹2 group's eight legs: 15; the n ₹1 legs: 2n − 1; the ₹1.005 leg on its free −1.01
//   row: 1): 2n + 15.
// Each passes C5: every Balance is within the rounding of its row's printed amount.
for (const [mode, n, edges] of [
  ["deep", 1000, 1999], ["deep", 4000, 7999], ["pin", 3500, 7000], ["pin", 3535, 7070], ["bracket", 16_000, 16_016], ["bracket", 0, 16], ["scan", 19_000, 38_015],
] as const) {
  test(`G3, Codex 1, 2, 4, 8 (C5 rewritten): the ${mode} shape at ${n} pairs at once, its edges counted by hand, and passes`, () => {
    const out = dense(n, mode);
    assert.deepEqual([out.refusals, out.complete, out.edgeVisits], [[], true, edges]);
    assert.ok(out.wallMs < 20_000, `${out.wallMs} ms`);
  });
}

test("Codex 7 (round 9): 19,000 ₹1 buys on 9,500 rows reach the C4 refusal fast: one failed augment per shared list", () => {
  const out = dense(19_000, "short");
  assert.deepEqual(out.refusals, ["unpaired-ledger"]);
  assert.deepEqual([out.complete, out.pairs], [false, 9_500]);
  // By hand: greedy gives the first leg row 1 (1 edge), each of the next 9,499 the row after the
  // one the leg before took (2 edges each), and the 9,501st finds the cursor's last row taken (1):
  // 19,000. Then one augmenting search from the 9,501st leg expands the shared list once (9,500)
  // and fails; the 9,498 legs left share that list, so none is searched again. 28,500 in all.
  assert.equal(out.edgeVisits, 28_500);
  assert.ok(out.wallMs < 10_000, `${out.wallMs} ms`);
});

test("Codex 9 (round 15): the matching on a chain of overlapping bands (8,998 legs, 4,500 rows) stays within seconds", () => {
  // On a chain of adjacent bands the augmenting paths walk the chain, ~2 · 10⁷ edge visits here
  // (~10⁸ and under 2 s at the parser's limit, tests/support/pathological.ts). Bounded, not
  // reworked (round 15).
  const out = dense(4500, "chain");
  assert.deepEqual(out.refusals, ["unpaired-ledger"]);
  assert.deepEqual([out.complete, out.pairs], [false, 4500]);
  assert.ok(out.edgeVisits < 25_000_000, `${out.edgeVisits} edge visits`);
  assert.ok(out.wallMs < 20_000, `${out.wallMs} ms`);
});

// ---------------------------------------------------------------------------------------------------
// Step 6, round 2 (Codex 1): the check report's matching on dense drops. Before, 4,000 identical
// lots took 27.7 s in checkDrop and 19,000 ran out of heap; 9,500 one-share sales took over 2 minutes.

function denseChecks(n: number, mode: string) {
  const r = spawnSync(process.execPath, ["--max-old-space-size=512", "tests/support/dense-checks.ts", String(n), mode], {
    encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL",
  });
  assert.equal(r.error, undefined, `spawn failed: ${r.error}`);
  assert.equal(r.status, 0, `child failed: ${r.signal ?? ""} ${r.stderr.slice(-500)}`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { n: number; ms: number; statuses: Record<string, string>; findings: number };
}

test("checks: 19,000 identical pending buys and their Open Lots match in C8 within seconds, in a 512 MiB heap", () => {
  const out = denseChecks(19_000, "lots");
  assert.deepEqual([out.statuses.C7, out.statuses.C8], ["pass", "pass"]);
  assert.ok(out.ms < 5_000, `${out.ms} ms`);
});

test("checks: 9,500 identical one-share sales and their gains groups match in C9 within seconds, in a 512 MiB heap", () => {
  const out = denseChecks(9_500, "sales");
  assert.equal(out.statuses.C9, "pass");
  assert.ok(out.ms < 5_000, `${out.ms} ms`);
});

// Round 3 (Codex 1): before, 1,500 dated sales took 13.3 s and 9,500 over two minutes; 3,900
// mutually compatible sales and groups ran out of heap.
test("checks: 9,500 same-day sales, each relieving a lot of its own date, match their groups in C9 within seconds", () => {
  const out = denseChecks(9_500, "dated-sales");
  assert.equal(out.statuses.C9, "pass");
  assert.ok(out.ms < 5_000, `${out.ms} ms`);
});

test("checks: 3,900 distinct, mutually compatible sales and groups match in C9 within seconds", () => {
  const out = denseChecks(3_900, "compatible-sales");
  assert.equal(out.statuses.C9, "pass");
  assert.ok(out.ms < 5_000, `${out.ms} ms`);
});

// Round 4: Codex's shapes (equal-proceeds sales over lots of distinct costs, printed in reverse FIFO
// order: 1,500 took 6.9 s and 3,000 took 28.8 s; one sale relieving 3,000 lots of distinct costs took
// 1.1 s) and our own adversarial ones (tests/support/dense-checks.ts describes each), all valid.
for (const shape of ["equal-proceeds", "equal-costs", "diagonal", "chain", "cost-chain", "shuffled", "one-sale-distinct", "one-sale-identical", "all-compatible", "equal-totals", "equal-totals-forward"]) {
  test(`checks: C9's ${shape} shape at 9,500 sales or reliefs passes within seconds`, () => {
    const out = denseChecks(9_500, `shape:${shape}`) as ReturnType<typeof denseChecks> & { work: { C9: number } };
    assert.equal(out.statuses.C9, "pass");
    // Within a sixth of the budget, every charge included (round 8: windows and holders too).
    assert.ok(out.work.C9 < 1_000_000 / 6, `${out.work.C9}`);
    assert.ok(out.ms < 5_000, `${out.ms} ms`);
  });
}

test("checks: 19,000 lots ₹0.00001 apart, about 10 in each row's cost interval, listed in reverse, match in C8 within seconds", () => {
  const out = denseChecks(19_000, "lots-overlap");
  assert.deepEqual([out.statuses.C7, out.statuses.C8], ["pass", "pass"]);
  assert.ok(out.ms < 5_000, `${out.ms} ms`);
});

// Round 5: equal-total sales told apart only by their reliefs' costs (Codex's: 600 reversed took 2.07 s
// before) are in the loop above, both orders. A shape past every window, sales whose reliefs differ
// only in their middle costs, still grows quadratically: the matching budget stops it at about 2 s,
// and C9 fails on the budget, the drop refused.
test("checks: 1,200 sales differing only in their reliefs' middle costs run C9 out of its work budget, in seconds", () => {
  const out = denseChecks(1_200, "shape:middle-costs") as ReturnType<typeof denseChecks> & { work: { C9: number }; codes: string[] };
  assert.equal(out.statuses.C9, "fail");
  assert.ok(out.codes.includes("matching-budget"), JSON.stringify(out.codes));
  assert.ok(out.ms < 5_000, `${out.ms} ms`);
});

// Round 6 (Codex 1): a failing group's diagnostics charge the budget too. One sale of 19,000 shares
// over 201 nearby costs, every row with its own wrong gain: before, 4.6 s with 2 units charged.
test("checks: a 19,000-relief sale whose rows all fail stays within the budget's time, and fails C9", () => {
  const out = denseChecks(19_000, "shape:one-sale-diagnostics") as ReturnType<typeof denseChecks> & { work: { C9: number }; codes: string[] };
  assert.equal(out.statuses.C9, "fail");
  // Charged by the diagnostics (before, 2 units), within the budget.
  assert.ok(out.work.C9 > 10_000 && out.work.C9 <= 1_000_000, `${out.work.C9}`);
  assert.ok(out.ms < 5_000, `${out.ms} ms`);
});

// Round 8 (Codex 1): the augmenting search's visits to a full class's holders are charged. Codex's
// asymmetric-capacity shape (tests/support/dense-checks.ts): 3,600 sales passed reporting 108,000
// units while visiting another ~1.6 million holders uncharged. Charged, 600 sales pass within a
// tenth of the budget; 3,600 run it out in well under a second, and C9 fails on the budget.
test("checks: 600 sales of the asymmetric-capacity shape pass C9 within a tenth of the budget", () => {
  const out = denseChecks(300, "shape:asymmetric") as ReturnType<typeof denseChecks> & { work: { C9: number }; codes: string[] };
  assert.equal(out.statuses.C9, "pass", JSON.stringify(out.codes));
  assert.ok(out.work.C9 < 100_000, `${out.work.C9}`);
  assert.ok(out.ms < 5_000, `${out.ms} ms`);
});

test("checks: 3,600 sales of the asymmetric-capacity shape run C9 out of its work budget, in seconds", () => {
  const out = denseChecks(1_800, "shape:asymmetric") as ReturnType<typeof denseChecks> & { work: { C9: number }; codes: string[] };
  assert.deepEqual([out.statuses.C9, out.codes], ["fail", ["matching-budget"]]);
  assert.ok(out.ms < 5_000, `${out.ms} ms`);
});

// CodeRabbit (PR #7): relieving a whole lot moves the holding's head index, never shifts the array.
// Before, 19,000 one-share lots relieved by one sale took ~120 ms, 100,000 ~2.3 s (quadratic); now
// ~35 ms and ~140 ms.
test("FIFO: one holding of 19,000 one-share lots relieved by one sale, all but half a share, is linear", () => {
  const n = 19_000;
  const item = (type: string, k: number, q: string, a: string): ReplayItem => ({ origin: "rebuilt", recordId: `${type}-${k}`, type, localDate: "2026-11-16", instant: "", dayOrder: k, isin: "INE000Q01010", quantity: Decimal.parse(q), amount: Decimal.parse(a), cash: Decimal.ZERO });
  const replay = [...Array.from({ length: n }, (_, k) => item("BUY", k, "1", "1")), item("SELL", n, String(n - 0.5), String(2 * n - 1))];
  const t0 = performance.now();
  const fifo = fifoReplay(replay);
  const ms = performance.now() - t0;
  assert.equal(fifo.disposals.length, n);
  // The last lot, half relieved, stays at the head with what's left.
  assert.deepEqual(fifo.lots.map((l) => [l.recordId, l.quantity.toString(), l.cost.toString()]), [[`BUY-${n - 1}`, "0.5", "1/2"]]);
  assert.ok(ms < 2_000, `${Math.round(ms)} ms`);
  // Deterministically (PR #7, Codex 2: the time alone passes with shift() too): no lot was removed
  // from the queue; its head moved past the 18,999 lots relieved whole.
  assert.deepEqual(fifoQueuesForTests(replay).queues, { INE000Q01010: { head: n - 1, size: n } });
});
