// Step 6: Hegel properties of the check report (spec §6, §11). Over made-up histories: a valid drop
// fails no check, and each tampering fails its own check (C7 always with C8) and no other. File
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
  const a = analyse(f, d.statement!, LISTINGS, TZ).analysis;
  assert.deepEqual(a.refusals, []);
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

test("a valid drop fails no check, at the first import and later", () =>
  hegel.test((tc) => {
    const { f, p } = draw(tc);
    const r = reportOf(f, p);
    assert.deepEqual(failing(r), [], describe(r));
    assert.ok(r.importable, JSON.stringify(r.other));
    assert.ok(r.checks.every((c) => c.status === "pass" || c.status === "not-applicable"));
  }));

test("each file tampering fails its own check and no other (C7 with C8)", () =>
  hegel.test((tc) => {
    const { f, p, committedTo } = draw(tc);
    const variants = tamperings(p, committedTo);
    assert.ok(variants.length >= 4);
    for (const v of variants) {
      const r = reportOf(f, v.period);
      assert.deepEqual(failing(r), [...v.mustFail].sort(byCheck), `${v.description}: ${describe(r)}`);
      assert.equal(r.importable, false);
    }
  }));

test("an activity the add-on didn't write fails C3 alone", () =>
  hegel.test((tc) => {
    const { f, p } = draw(tc);
    const n = tc.draw(gs.integers({ minValue: 1, maxValue: 5 }));
    const r = reportOf(f, p, { ...ACCOUNT, foreignActivities: n });
    assert.deepEqual(failing(r), ["C3"], describe(r));
  }));

test("a committed row edited on a day the drop overlaps (its digest recomputed) fails C11 alone", () =>
  hegel.test((tc) => {
    const { f, p, committedTo } = draw(tc);
    tc.assume(committedTo !== undefined);
    const overlapped = f.activities.map((a, i) => [a, i] as const).filter(([a]) => a.localDate >= p.from && a.localDate <= committedTo!);
    tc.assume(overlapped.length > 0);
    const [row, i] = tc.draw(gs.sampledFrom(overlapped));
    const field = tc.draw(gs.sampledFrom(["amount", "fee"] as const));
    f.activities = f.activities.map((a, j) => (j === i ? { ...a, [field]: a[field].add(Decimal.parse("0.01")) } : a));
    f.record = { ...f.record!, digest: digestOf(f.activities, f.record!.to) };
    const r = reportOf(f, p);
    assert.deepEqual(failing(r), ["C11"], `${row.activityType} ${field}: ${describe(r)}`);
  }));

const ORDER: CheckId[] = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11"];
const byCheck = (a: CheckId, b: CheckId) => ORDER.indexOf(a) - ORDER.indexOf(b);
