// Property tests of the made-up period generator and CSV renderer (spec §11), with Hegel. The real
// parser and checks come in later steps; here the properties are that every generated period renders
// in the exact layouts, that its printed numbers satisfy the tolerances the checks rely on, and that
// every tampered variant keeps the layout but changes the files.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type Dec, abs, addDays, dec, isTie, nextWeekday, round, units, weekday } from "./support/decimal.ts";
import { validate } from "./support/layout.ts";
import {
  type History, type Period, SECURITIES, type Trade, amount, consecutive, histories, periods, settlementDay, settlementExact, slice,
  startsWithoutGap,
} from "./support/period.ts";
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
    if (p.pending.length > 0) assert.ok(files.portfolioAppraisal);
    assert.equal(/^Cash Rec\/Payable,/m.test(files.portfolioAppraisal ?? ""), (p.appraisal?.recPayable ?? 0n) !== 0n);
  }));

/** Feasibility interval (spec §3.4) over the period's rows. A later period starts from the printed
 * opening balance ± 0.005 (which always holds the exact one), intersected with the interval `stored`
 * at the end of the last committed ledger date before `from`, when given. Undefined once empty. */
function interval(p: Period, stored?: [Dec, Dec]): [Dec, Dec] | undefined {
  let lo = p.bank.opening === undefined ? 0n : p.bank.opening - HALF;
  let hi = p.bank.opening === undefined ? 0n : p.bank.opening + HALF;
  if (stored && p.bank.opening !== undefined) {
    lo = lo > stored[0] ? lo : stored[0];
    hi = hi < stored[1] ? hi : stored[1];
  }
  if (lo > hi) return undefined;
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

/** What C11 compares on committed days, as the files print it: each committed trade's row and each
 * committed day's closing Balance (which sets its rounding). */
function committedView(p: Period, committedTo: string | undefined) {
  if (committedTo === undefined) return { trades: [], closes: [] };
  const rows = p.bank.rows;
  return {
    trades: p.ts.filter((r) => r.trade.tradeDate <= committedTo).map((r) => [r.trade.seq, r.stt, r.settlementAmount, r.settled]),
    closes: rows.filter((r, i) => r.setDate <= committedTo && (i + 1 === rows.length || rows[i + 1].setDate !== r.setDate)).map((r) => [r.setDate, r.balance]),
  };
}

test("every tampered variant keeps the layout, changes the files and names the checks it must fail", () =>
  hegel.test((tc) => {
    const p = tc.draw(periods());
    // The stored state it's dropped onto: nothing in the period committed, or committed through one
    // of its days (an overlapping drop or a re-drop).
    const days = p.history.days.filter((d) => d >= p.from && d <= p.to);
    const committedTo = tc.draw(gs.sampledFrom([undefined, ...days]));
    const original = render(p);
    const variants = tamperings(p, committedTo);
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
      // Nothing C11 compares on committed days changes, so C11 can't fail alongside.
      assert.deepEqual(committedView(v.period, committedTo), committedView(p, committedTo), `${v.check}: committed days changed`);
    }
  }));

test("a C4 tampering never picks a committed trade", () =>
  hegel.test((tc) => {
    const p = tc.draw(periods());
    const days = p.history.days.filter((d) => d >= p.from && d <= p.to);
    const committedTo = tc.draw(gs.sampledFrom(days));
    const v = tamperings(p, committedTo).find((x) => x.check === "C4");
    const uncommitted = p.ts.some((r) => r.settled && r.trade.tradeDate > committedTo);
    assert.equal(!!v, uncommitted);
    if (v) {
      const i = v.period.ts.findIndex((r, j) => r.settlementAmount !== p.ts[j].settlementAmount);
      assert.ok(v.period.ts[i].trade.tradeDate > committedTo);
    }
  }));

test("settlement holidays come from one calendar: same-day sales agree and none settles on a holiday", () =>
  hegel.test((tc) => {
    const h = tc.draw(histories());
    const holidays = new Set(h.holidays ?? []);
    const byDay = new Map<string, string>();
    for (const t of h.trades.filter((x) => x.side === "Sell")) {
      assert.equal(t.settlementDate, settlementDay(t.tradeDate, holidays));
      assert.ok(!holidays.has(t.settlementDate));
      assert.equal(byDay.get(t.tradeDate) ?? t.settlementDate, t.settlementDate, `sales on ${t.tradeDate} disagree`);
      byDay.set(t.tradeDate, t.settlementDate);
    }
    for (const d of holidays) assert.ok(!holidays.has(nextWeekday(d)), "two holidays in a row");
  }));

test("the gap rule: on or before `to` + 1 calendar day, weekends included, and monotonic", () => {
  // 2026-11-20 is a Friday.
  assert.equal(weekday("2026-11-20"), 5);
  assert.ok(startsWithoutGap("2026-11-19", "2026-11-20"), "Thu → Fri");
  assert.ok(startsWithoutGap("2026-11-20", "2026-11-21"), "Fri → Sat");
  assert.ok(!startsWithoutGap("2026-11-20", "2026-11-22"), "Fri → Sun skips Sat");
  assert.ok(!startsWithoutGap("2026-11-20", "2026-11-23"), "Fri → Mon skips the weekend");
  assert.ok(startsWithoutGap("2026-11-20", "2026-11-20"), "Fri → Fri (re-drop of the last day)");
  assert.ok(startsWithoutGap("2026-11-25", "2026-11-19"), "an overlap");
  assert.ok(!startsWithoutGap("2026-11-16", "2026-11-18"), "Mon → Wed skips Tue");
  assert.ok(!startsWithoutGap("2026-11-19", "2026-11-27"), "scenario 5's gap");
  assert.ok(startsWithoutGap("2026-11-27", "2026-11-28"), "scenario 12's Fri 27/11 → Sat 28/11");
  assert.ok(!startsWithoutGap("2026-11-27", "2026-11-30"), "Fri 27/11 → Mon 30/11 skips the weekend");
  // Monotonic: if a start is accepted, every earlier start is too.
  for (const to of ["2026-11-16", "2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22"]) {
    let accepted = true;
    for (let d = "2026-11-10"; d <= "2026-12-01"; d = addDays(d, 1)) {
      const ok = startsWithoutGap(to, d);
      assert.ok(accepted || !ok, `${to}: ${d} accepted after an earlier start was refused`);
      accepted = ok;
    }
  }
});

test("consecutive drops start the calendar day after the previous `to` (Saturday after a Friday) and carry C5's interval across every drop", () => {
  let fridayCuts = 0;
  hegel.test(
    (tc) => {
      const h = tc.draw(histories({ maxDays: 8 }));
      const starts = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 7 }), { maxSize: 4 })).sort((a, b) => a - b);
      const drops = consecutive(h, starts);
      assert.equal(drops[0].from, h.inception);
      // C5 carried over: each drop starts from the previous drop's last interval (the stored key of
      // the last ledger date before its `from`) intersected with its opening ± 0.005.
      let carried = interval(drops[0]);
      assert.ok(carried, `${drops[0].from}–${drops[0].to}: interval emptied`);
      for (let i = 1; i < drops.length; i++) {
        assert.equal(drops[i].from, addDays(drops[i - 1].to, 1));
        assert.ok(startsWithoutGap(drops[i - 1].to, drops[i].from), `${drops[i - 1].to} → ${drops[i].from}`);
        if (weekday(drops[i - 1].to) === 5) fridayCuts++;
        assert.ok(drops[i].bank.opening !== undefined);
        carried = interval(drops[i], carried);
        assert.ok(carried, `${drops[i].from}–${drops[i].to}: carried interval emptied`);
      }
      // The whole history as one drop ends at the same interval.
      assert.deepEqual(carried, interval(slice(h, h.inception, h.days[h.days.length - 1])));
    },
    { testCases: 200 },
  );
  assert.ok(fridayCuts > 0, "a Friday → Saturday cut was generated");
});

test("quantities of 1,000 or more are grouped in the Appraisal and Capital Gain/Loss", () => {
  const sec = (n: string) => SECURITIES.find((x) => x.name === n)!;
  const I = sec("EXAMPLE INDUSTRIES LTD");
  const E = sec("EXAMPLE NIFTY 50 ETF");
  const t = (seq: number, side: "Buy" | "Sell", s: typeof I, day: string, settle: string, q: string, p: string, stt: string): Trade => ({
    seq, side, security: s, exchange: "NSE", tradeDate: day, settlementDate: settle, quantity: dec(q), unitPrice: dec(p),
    brkg: dec("0.01"), sttExact: dec(stt),
  });
  const closes = { [I.isin]: dec("101"), [E.isin]: dec("20.5"), INE000Y01012: dec("100"), INE000W01016: dec("100") };
  const h: History = {
    clientCode: "ZZ0001", inception: "2026-11-16", days: ["2026-11-16", "2026-11-17"], rounding: "half-even",
    deposits: [{ seq: 100, date: "2026-11-16", amount: dec("200000") }],
    trades: [
      t(0, "Buy", E, "2026-11-16", "2026-11-16", "1500", "20", "0"),
      t(1, "Buy", I, "2026-11-16", "2026-11-16", "1200", "100", "120"),
      t(2, "Sell", I, "2026-11-17", "2026-11-18", "1100", "102", "112.2"),
    ],
    closes: { "2026-11-16": closes, "2026-11-17": closes },
  };
  const files = render(slice(h, "2026-11-16", "2026-11-17"));
  assertLayout(files);
  const lines = (k: keyof typeof files) => files[k]!.split("\n");
  assert.ok(lines("portfolioAppraisal").some((l) => l.startsWith('EXAMPLE NIFTY 50 ETF,"1,500",')), "Appraisal ETF quantity");
  assert.ok(lines("portfolioAppraisal").some((l) => l.startsWith("EXAMPLE INDUSTRIES LTD,100,")), "Appraisal INDUSTRIES quantity");
  const gain = lines("capitalGainLoss")[1];
  assert.ok(gain.includes(',"1,100.00",') && gain.includes(',16/11/2026,"1,100",'), gain);
});

test("percentages of 1,000% or more are grouped and quoted in the Appraisal", () => {
  const sec = (n: string) => SECURITIES.find((x) => x.name === n)!;
  const I = sec("EXAMPLE INDUSTRIES LTD");
  const E = sec("EXAMPLE NIFTY 50 ETF");
  const closes = { [I.isin]: dec("100"), [E.isin]: dec("210.03"), INE000Y01012: dec("100"), INE000W01016: dec("100") };
  const h: History = {
    clientCode: "ZZ0001", inception: "2026-11-16", days: ["2026-11-16", "2026-11-17"], rounding: "half-even",
    deposits: [{ seq: 100, date: "2026-11-16", amount: dec("2000") }],
    trades: [
      { seq: 0, side: "Buy", security: E, exchange: "NSE", tradeDate: "2026-11-16", settlementDate: "2026-11-16", quantity: dec("1"),
        unitPrice: dec("10"), brkg: dec("0.03"), sttExact: 0n },
      { seq: 1, side: "Buy", security: I, exchange: "NSE", tradeDate: "2026-11-16", settlementDate: "2026-11-16", quantity: dec("10"),
        unitPrice: dec("100"), brkg: dec("0.01"), sttExact: dec("1") },
      { seq: 2, side: "Sell", security: I, exchange: "NSE", tradeDate: "2026-11-17", settlementDate: "2026-11-18", quantity: dec("5"),
        unitPrice: dec("102"), brkg: dec("0.01"), sttExact: dec("0.51") },
    ],
    closes: { "2026-11-16": closes, "2026-11-17": closes },
  };
  const files = render(slice(h, "2026-11-16", "2026-11-17"));
  assertLayout(files);
  // ETF: 1 at 10.03, priced 210.03: Gain 200, % G/L = 200 / 10.03 × 100 = 1,994.0179… → 1,994.02%.
  const etf = files.portfolioAppraisal!.split("\n").find((l) => l.startsWith("EXAMPLE NIFTY 50 ETF,"));
  assert.ok(etf?.startsWith('EXAMPLE NIFTY 50 ETF,1,10.03,10.03,210.03,210.03,200,"1,994.02%",'), etf);
  // The validator checks both percentage columns: an ungrouped or unquoted one is refused.
  for (const bad of ['"1994.02%"', "1,994.02%"]) {
    const v = validate(files.portfolioAppraisal!.replace('"1,994.02%"', bad));
    assert.ok(v.problems.some((x) => /field 8 /.test(x)), `${bad}: ${v.problems}`);
  }
});

test("a period whose only trade is pending prints no Settled section (regression)", () => {
  const sec = (n: string) => SECURITIES.find((x) => x.name === n)!;
  const I = sec("EXAMPLE INDUSTRIES LTD");
  const closes = Object.fromEntries(SECURITIES.map((x) => [x.isin, dec("100")]));
  const h: History = {
    clientCode: "ZZ0001", inception: "2026-11-16", days: ["2026-11-16", "2026-11-17"], rounding: "half-even",
    deposits: [{ seq: 100, date: "2026-11-16", amount: dec("1000") }, { seq: 101, date: "2026-11-17", amount: dec("50") }],
    trades: [
      { seq: 0, side: "Buy", security: I, exchange: "NSE", tradeDate: "2026-11-16", settlementDate: "2026-11-16", quantity: dec("5"),
        unitPrice: dec("100"), brkg: dec("0.01"), sttExact: dec("0.5") },
      { seq: 1, side: "Sell", security: I, exchange: "NSE", tradeDate: "2026-11-17", settlementDate: "2026-11-18", quantity: dec("2"),
        unitPrice: dec("101"), brkg: dec("0.01"), sttExact: dec("0.202") },
    ],
    closes: { "2026-11-16": closes, "2026-11-17": closes },
  };
  const files = render(slice(h, "2026-11-17", "2026-11-17"));
  assertLayout(files);
  const ts = files.transactionStatement!;
  assert.ok(!ts.includes("Current Period Settled  Transactions"), ts);
  assert.ok(ts.includes("Current Period Not Settled Transactions\n".replace("\n", ",,,,,,,,,\n")), ts);
  assert.match(ts, /\nSell,17\/11\/2026,18\/11\/2026,EXAMPLE INDUSTRIES LTD,/);
  assert.ok(files.portfolioAppraisal, "the pending sale needs the Appraisal");
});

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
