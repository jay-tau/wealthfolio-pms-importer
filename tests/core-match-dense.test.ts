// D1, K2, G3, Codex 4 and 8: dense cases in a bounded heap. Each case runs in a child process
// (512 MiB heap, hard timeout) that analyses a parser-shaped drop (tests/support/dense-pairing.ts
// describes the modes). Run them alone, not alongside another heavy test. The heap figure is
// sampled between steps, not a true peak; the work counters are exact.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { type ReplayItem, fifoQueuesForTests, fifoReplay } from "../src/core/index.ts";
import { Decimal } from "../src/wealthspectrum/index.ts";

interface Out {
  n: number; ms: number; sampledHeapMiB: number; refusals: string[]; complete: boolean; eligible: boolean; matchingsChecked: number; pairs: number;
  searchSteps: number; edgeVisits: number; workExhausted: boolean; searchWork: number; walkSteps: number; rowsExamined: number;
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

/**
 * The work identity (spec §3.6): every candidate row examined (tried or skipped), every edge visited
 * after the initial matching and every row the check walks costs one unit. `initial` is the initial
 * matching's edge visits, which aren't charged, counted by hand for each mode (see the callers).
 */
function assertWork(out: Out, initial: number) {
  assert.ok(out.rowsExamined >= out.searchSteps);
  assert.equal(out.searchWork, out.rowsExamined + (out.edgeVisits - initial) + out.walkSteps, JSON.stringify(out));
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
    // Refused on the budget, unconditionally (round 25): the eligible matching is too deep to reach.
    assert.deepEqual([out.complete, out.eligible, out.workExhausted, out.searchWork], [true, false, true, 100_000_000]);
    assert.deepEqual(out.refusals, ["pairing-budget"]);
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
  assert.deepEqual(out.refusals, ["pairing-budget"]);
  // More than one matching checked (the relaxed walk passes), and the walks are what ran out.
  assert.ok(out.matchingsChecked > 1 && out.matchingsChecked < 20_000, `${out.matchingsChecked} matchings`);
  assert.equal(out.searchWork, 100_000_000);
  assertWork(out, n + 16);
  assert.ok(out.walkSteps > 90_000_000, `${out.walkSteps} walk steps`);
  assert.ok(out.wallMs < 20_000, `${out.wallMs} ms`);
});

test("Codex 7 (round 9): 19,000 ₹1 buys on 9,500 rows reach the C4 refusal fast: one failed augment per shared list", () => {
  const out = dense(19_000, "short");
  assert.deepEqual(out.refusals, ["unpaired-ledger"]);
  assert.deepEqual([out.complete, out.pairs, out.matchingsChecked, out.searchWork], [false, 9_500, 0, 0]);
  // By hand: greedy gives the first leg row 1 (1 edge), each of the next 9,499 the row after the
  // one the leg before took (2 edges each), and the 9,501st finds the cursor's last row taken (1):
  // 19,000. Then one augmenting search from the 9,501st leg expands the shared list once (9,500)
  // and fails; the 9,498 legs left share that list, so none is searched again. 28,500 in all.
  assert.equal(out.edgeVisits, 28_500);
  assert.ok(out.wallMs < 10_000, `${out.wallMs} ms`);
});

test("Codex 2 (round 13): rescanning rows held by fixed legs is charged: 19,000 ₹1 buys behind a ₹1.005 buy's −1.01 row", () => {
  // Before round 13 the search examined ~10⁸ such rows while charging ~2 · 10⁵ units; now every row
  // examined costs one, and the drop is refused on the budget (in about two seconds).
  // Initial edges, by hand: the ₹2 group's eight legs on its eight −2.00 rows, 1 + 2 · 7 = 15; the
  // ₹1 legs on the −1.00 rows, 1 + 2 · 18,999 = 37,999; the ₹1.005 leg's own list starts at its
  // free −1.01 row, 1. In all 38,015.
  const out = dense(19_000, "scan");
  assert.equal(out.complete, true);
  assert.deepEqual([out.eligible, out.workExhausted, out.searchWork], [false, true, 100_000_000]);
  assert.deepEqual(out.refusals, ["pairing-budget"]);
  assertWork(out, 38_015);
  assert.ok(out.rowsExamined > 90_000_000, `${out.rowsExamined} rows examined`);
  assert.ok(out.wallMs < 20_000, `${out.wallMs} ms`);
});

test("Codex 1 (round 14): the start search's probes are charged: the 3,535-row pin variant is refused at the default budget", () => {
  // Before round 14 it was accepted, reporting 99,701,140 units with ~7 · 10⁵ probes uncharged.
  // Initial edges as in the 3,500 case: 1 + (1 + 2 · 3,534) = 2n.
  const n = 3535;
  const out = dense(n, "pin");
  assert.deepEqual([out.complete, out.eligible, out.workExhausted, out.searchWork], [true, false, true, 100_000_000]);
  assert.deepEqual(out.refusals, ["pairing-budget"]);
  assertWork(out, 2 * n);
});

test("Codex 9 (round 15): the initial matching on a chain of overlapping bands (8,998 legs, 4,500 rows) stays within seconds", () => {
  // The initial maximum matching isn't charged to the budget (spec §3.6); on a chain of adjacent
  // bands its augmenting paths walk the chain, ~2 · 10⁷ edge visits here (~10⁸ and ~7 s at the
  // parser's limit, 9,999 rows). Bounded, not reworked (round 15).
  const out = dense(4500, "chain");
  assert.deepEqual(out.refusals, ["unpaired-ledger"]);
  assert.deepEqual([out.complete, out.pairs, out.searchWork], [false, 4500, 0]);
  assert.ok(out.edgeVisits < 25_000_000, `${out.edgeVisits} edge visits`);
  assert.ok(out.wallMs < 20_000, `${out.wallMs} ms`);
});

test("the 20,000-matching cap truncates the search: pairing-budget alone, not interval-empty (spec §3.6; PR #7)", () => {
  // Eight ambiguous buys with no eligible matching (the bracket case without its unique block): 8! =
  // 40,320 candidate matchings, so the cap stops the search within the work budget. Before PR #7 this
  // reported interval-empty (C5's walk on the fallback matching); the cap is a truncation, so now
  // pairing-budget (the cases that exhaust every candidate are in core-checks.test.ts, round 20).
  const out = dense(0, "bracket") as ReturnType<typeof dense> & { matchingCapped: boolean };
  assert.deepEqual([out.matchingsChecked, out.workExhausted, out.matchingCapped, out.eligible], [20_000, false, true, false]);
  assert.deepEqual(out.refusals, ["pairing-budget"]);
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
