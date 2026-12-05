// Property tests of the made-up period generator and CSV renderer (spec §11), with Hegel. The real
// parser and checks come in later steps; here the properties are that every generated period renders
// in the exact layouts, that its printed numbers satisfy the tolerances the checks rely on, and that
// every tampered variant keeps the layout but changes the files.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import { type Dec, abs, isTie, round, units } from "./support/decimal.ts";
import { validate } from "./support/layout.ts";
import { type Period, amount, periods, settlementExact } from "./support/period.ts";
import { type ReportKind, render } from "./support/render.ts";
import { tamperings } from "./support/tamper.ts";

const HALF = units(5, 3);
const PAISA = units(1, 2);

function assertLayout(files: Partial<Record<ReportKind, string>>) {
  for (const [kind, text] of Object.entries(files)) {
    const v = validate(text!);
    assert.equal(v.kind, kind);
    assert.deepEqual(v.problems, [], kind);
  }
}

test("every generated period renders in the exact layouts", () =>
  hegel.test((tc) => {
    const p = tc.draw(periods());
    const files = render(p);
    assertLayout(files);
    assert.ok(files.transactionStatement && files.bankBook && files.openLots);
    assert.equal(!!files.capitalGainLoss, p.gains.length > 0);
    assert.equal(!!files.portfolioAppraisal, p.pending.length > 0);
  }));

/** Feasibility interval (spec §3.4) over the period's rows. A later period starts from the printed
 * opening balance ± 0.005, which always holds the exact one. */
function interval(p: Period): [Dec, Dec] | undefined {
  let lo = p.bank.opening === undefined ? 0n : p.bank.opening - HALF;
  let hi = p.bank.opening === undefined ? 0n : p.bank.opening + HALF;
  for (const r of p.bank.rows) {
    if (r.kind === "Sec. Tran. Tax") {
      lo -= r.expenses + HALF;
      hi -= r.expenses - HALF;
    } else {
      lo += r.cash;
      hi += r.cash;
    }
    lo = lo > r.balance - HALF ? lo : r.balance - HALF;
    hi = hi < r.balance + HALF ? hi : r.balance + HALF;
    if (lo > hi) return undefined;
  }
  return [lo, hi];
}

test("generated periods are internally consistent within the checks' tolerances", () =>
  hegel.test((tc) => {
    const p = tc.draw(periods());
    // C4: Settlement Amount against amount ± printed STT.
    for (const r of p.ts) {
      const a = amount(r.trade);
      const expected = r.trade.side === "Buy" ? a + r.stt : a - r.stt;
      assert.ok(abs(r.settlementAmount - expected) <= (r.stt === 0n ? HALF : PAISA), "settlement amount");
      assert.ok(abs(round(settlementExact(r.trade), 2, p.history.rounding) - r.settlementAmount) === 0n);
    }
    // C5: the interval never empties; footers agree with the rows.
    assert.ok(interval(p), "feasibility interval emptied");
    const rows = p.bank.rows;
    const tol = HALF * BigInt(rows.length) + HALF;
    const sum = (f: (r: (typeof rows)[number]) => Dec) => rows.reduce((s, r) => s + f(r), 0n);
    assert.ok(abs(sum((r) => r.buySell) - p.bank.totals.buySell) <= tol);
    assert.ok(abs(sum((r) => r.expenses) - p.bank.totals.expenses) <= tol);
    assert.equal(p.bank.totals.balance, rows[rows.length - 1].balance);
    // C1: Open Lots totals.
    const lots = p.openLots.lots;
    const qty = lots.reduce((s, l) => s + l.quantity, 0n);
    assert.equal(p.openLots.overall.quantity, qty);
    assert.ok(abs(lots.reduce((s, l) => s + l.totalCost, 0n) - p.openLots.overall.totalCost) <= HALF * BigInt(lots.length) + HALF);
    // C6: Cash Rec/Payable against the printed Settlement Amounts of pending trades.
    if (p.appraisal) {
      const printed = p.pending.reduce((s, t) => {
        const v = round(settlementExact(t), 2, p.history.rounding);
        return s + (t.side === "Sell" ? v : -v);
      }, 0n);
      assert.ok(abs(p.appraisal.recPayable - printed) <= HALF * BigInt(p.pending.length) + HALF);
      assert.equal(p.appraisal.cash, p.bank.totals.balance);
    }
    tc.note(`ties: ${p.ts.filter((r) => isTie(amount(r.trade), 2)).length}`);
  }));

test("every tampered variant keeps the layout, changes the files and names the checks it must fail", () =>
  hegel.test((tc) => {
    const p = tc.draw(periods());
    const original = render(p);
    const variants = tamperings(p);
    for (const c of ["C1", "C2", "C7", "C8"]) assert.ok(variants.some((v) => v.check === c), `${c} always applies`);
    for (const v of variants) {
      assert.ok(v.mustFail.includes(v.check));
      const files = render(v.period);
      assertLayout(files);
      assert.notDeepEqual(files, original, `${v.check} changed nothing`);
      // The invariants above catch the tamperings they cover, and only those.
      assert.equal(interval(v.period) === undefined, v.check === "C5", `${v.check}: feasibility interval`);
      const c4 = v.period.ts.some((r) => {
        const a = amount(r.trade);
        return abs(r.settlementAmount - (r.trade.side === "Buy" ? a + r.stt : a - r.stt)) > (r.stt === 0n ? HALF : PAISA);
      });
      assert.equal(c4, v.check === "C4", `${v.check}: settlement amounts`);
    }
  }));

test("ties and pending trades are generated", () => {
  let ties = 0;
  let pending = 0;
  let carry = 0;
  hegel.test(
    (tc) => {
      const p = tc.draw(periods());
      if (p.history.trades.some((t) => isTie(amount(t), 2))) ties++;
      if (p.pending.length) pending++;
      if (p.bank.rows.some((r) => r.tranDate < p.from)) carry++;
    },
    { testCases: 200 },
  );
  assert.ok(ties > 0 && pending > 0 && carry > 0, `ties ${ties}, pending ${pending}, carry-ins ${carry}`);
});
