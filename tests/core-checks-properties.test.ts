// Step 6: Hegel properties of the check report (spec §6, §11). Over made-up histories: a valid drop
// fails no check, and each tampering fails its own check (C7's holding-quantity ones with C8) and no other. File
// tamperings come from tests/support/tamper.ts; the stored-state ones (C3, C11) are made here:
// an activity in the account that the add-on didn't write, and a committed row edited (its digest
// recomputed, so C3 passes) on a day the drop overlaps.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type AccountFacts, type CheckReport, type Listings, checkDrop, digestOf, problemReport } from "../src/core/index.ts";
import { Decimal, readDrop } from "../src/wealthspectrum/index.ts";
import { type History, type Period, SECURITIES, histories, slice } from "./support/period.ts";
import { render } from "./support/render.ts";
import { type Fake, analyse, emptyFake, importInto, storedFromPlan } from "./support/stored-fake.ts";
import { type CheckId, tamperings } from "./support/tamper.ts";
import { addDays } from "./support/decimal.ts";

const TZ = "Asia/Kolkata";
const LISTINGS: Listings = Object.fromEntries(SECURITIES.map((s) => [s.isin, {
  symbol: s.symbolCode, exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: s.etf ? "ETF" : "EQUITY", assetId: `asset-${s.symbolCode}`,
}]));
const ACCOUNT: AccountFacts = {
  isActive: true, isArchived: false, currency: "INR", accountType: "SECURITIES", trackingMode: "TRANSACTIONS",
  accounting: { costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null }, foreignActivities: 0,
};

/** The report of dropping `p` onto `f`. */
function reportOf(f: Fake, p: Period, account = ACCOUNT): CheckReport {
  const d = readDrop(Object.values(render(p)));
  if (!d.statement) return problemReport(d.problems);
  const { built, analysis } = analyse(f, d.statement, LISTINGS, TZ);
  return checkDrop({ statement: d.statement, built, analysis, account });
}
const failing = (r: CheckReport) => r.checks.filter((c) => c.status === "fail").map((c) => c.check);
const describe = (r: CheckReport) => JSON.stringify(r.checks.filter((c) => c.status === "fail").map((c) => [c.check, c.findings.map((f) => f.message)]));

/** The stored state the drop goes onto: empty, or a first drop from inception through `days[k]` imported. */
function stored(h: History, k: number | undefined): Fake {
  const f = emptyFake();
  if (k === undefined) return f;
  const d = readDrop(Object.values(render(slice(h, h.inception, h.days[k]))));
  assert.deepEqual(d.problems, []);
  const { built, analysis: a } = analyse(f, d.statement!, LISTINGS, TZ);
  // The prefix is staged only as the host would: its check report admits it (round 6).
  const r = checkDrop({ statement: d.statement!, built, analysis: a, account: ACCOUNT });
  assert.ok(r.importable, describe(r));
  importInto(f, a, a.toSend.map((i) => storedFromPlan(a.plan[i])));
  return f;
}

/** A history, the stored state, and a drop onto it with no gap: a first import from inception, or a later drop starting by `to` + 1. */
function draw(tc: TestCase) {
  const h = tc.draw(histories());
  const n = h.days.length;
  const first = tc.draw(gs.booleans()) || n < 2;
  if (first) {
    const b = tc.draw(gs.integers({ minValue: 0, maxValue: n - 1 }));
    return { h, f: stored(h, undefined), p: slice(h, h.inception, h.days[b]), committedTo: undefined };
  }
  const k = tc.draw(gs.integers({ minValue: 0, maxValue: n - 2 }));
  const to = h.days[tc.draw(gs.integers({ minValue: k + 1, maxValue: n - 1 }))];
  // From inception, a committed day, or the calendar day after `to`.
  const from = tc.draw(gs.sampledFrom([h.inception, ...h.days.slice(0, k + 1), addDays(h.days[k], 1)]));
  return { h, f: stored(h, k), p: slice(h, from, to), committedTo: h.days[k] };
}

function drawOverlapping(tc: TestCase) {
  const h = tc.draw(histories({ minDays: 2 }));
  const n = h.days.length;
  const k = tc.draw(gs.integers({ minValue: 0, maxValue: n - 2 }));
  const to = h.days[tc.draw(gs.integers({ minValue: k + 1, maxValue: n - 1 }))];
  const committedTo = h.days[k];
  const f = stored(h, k);
  const fromDays = [h.inception, ...h.days.slice(0, k + 1)]
    .filter((day) => f.activities.some((a) => day <= a.localDate && a.localDate <= committedTo));
  const from = tc.draw(gs.sampledFrom(fromDays));
  return { f, p: slice(h, from, to), committedTo };
}

const statusOf = (r: CheckReport) => Object.fromEntries(r.checks.map((c) => [c.check, c.status]));

test("a valid drop fails no check, at the first import and later", () =>
  hegel.test((tc) => {
    const { f, p } = draw(tc);
    const r = reportOf(f, p);
    assert.deepEqual(failing(r), [], describe(r));
    assert.ok(r.importable, JSON.stringify(r.other));
    assert.ok(r.checks.every((c) => c.status === "pass" || c.status === "not-applicable"));
  }));

test("each file tampering fails its own check and no other (C7 with C8): the rest of the report is the untampered drop's", () => {
  // Each conditional tampering seen on an empty account and on a committed prefix (round 1, Codex
  // 21), checked here, after the run that collects it (round 5).
  const seen = new Set<string>();
  hegel.test((tc) => {
    const { f, p, committedTo } = draw(tc);
    // The untampered drop, on the same draw: what every check not tampered with must still give.
    const baseline = reportOf(f, p);
    assert.deepEqual([failing(baseline), baseline.other], [[], []], describe(baseline));
    assert.ok(baseline.importable, describe(baseline));
    const variants = tamperings(p, committedTo);
    for (const v of variants) {
      seen.add(`${v.variant} ${committedTo === undefined ? "empty" : "committed"}`);
      const r = reportOf(f, v.period);
      // The parser refuses C1's and C2's tamperings: nothing after them is evaluated (spec §6).
      const parser = v.check === "C1" || v.check === "C2";
      const want = Object.fromEntries(ORDER.map((c) => [c,
        v.mustFail.includes(c) ? "fail" : !parser ? statusOf(baseline)[c] : c === "C1" ? "pass" : "not-evaluated"]));
      assert.deepEqual(statusOf(r), want, `${v.description}: ${describe(r)}`);
      assert.deepEqual(r.other, [], v.description);
      assert.equal(r.importable, false);
    }
  });
  // Every variant on both: C7 both ways, a share more and a share fewer (rounds 7, 8).
  for (const v of ["C1", "C2", "C4", "C5", "C6", "C7", "C7 fewer", "C8", "C9", "C10"]) {
    for (const where of ["empty", "committed"]) assert.ok(seen.has(`${v} ${where}`), `${v} on a ${where} account`);
  }
});

test("an activity the add-on didn't write fails C3 alone", () =>
  hegel.test((tc) => {
    const { f, p } = draw(tc);
    const n = tc.draw(gs.integers({ minValue: 1, maxValue: 5 }));
    // An importable baseline: C3 passes before the tampering (round 5).
    const before = reportOf(f, p);
    assert.ok(before.importable, describe(before));
    const baseline = statusOf(before);
    const r = reportOf(f, p, { ...ACCOUNT, foreignActivities: n });
    assert.deepEqual([statusOf(r), r.other], [{ ...baseline, C3: "fail" }, []], describe(r));
  }));

test("a committed row edited on a day the drop overlaps (its digest recomputed) fails C11 alone", () =>
  hegel.test((tc) => {
    const { f, p, committedTo } = drawOverlapping(tc);
    const overlapped = f.activities.map((a, i) => [a, i] as const).filter(([a]) => a.localDate >= p.from && a.localDate <= committedTo);
    const [row, i] = tc.draw(gs.sampledFrom(overlapped));
    // An importable baseline: C11 passes before the edit (round 5).
    const before = reportOf(f, p);
    assert.ok(before.importable, describe(before));
    assert.equal(statusOf(before).C11, "pass");
    const baseline = statusOf(before);
    const field = tc.draw(gs.sampledFrom(["amount", "fee"] as const));
    f.activities = f.activities.map((a, j) => (j === i ? { ...a, [field]: a[field].add(Decimal.parse("0.01")) } : a));
    f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
    const r = reportOf(f, p);
    assert.deepEqual([statusOf(r), r.other], [{ ...baseline, C11: "fail" }, []], `${row.activityType} ${field}: ${describe(r)}`);
  }));

const ORDER: CheckId[] = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11"];
