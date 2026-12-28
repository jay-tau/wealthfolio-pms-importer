// Hegel properties of the builder (spec §11) over generated periods (tests/support/period.ts), plus
// the SHA-256 and same-day time helpers it relies on.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type BuildResult, type BuiltActivity, type Listings, type TradeTuple, activityTime, build, effectiveTimezone, nameHash, sha256Hex } from "../src/core/index.ts";
import { Decimal, readDrop } from "../src/wealthspectrum/index.ts";
import { dec, plain, round } from "./support/decimal.ts";
import { type History, type Period, SECURITIES, amount, consecutive, histories, netUnit, slice } from "./support/period.ts";
import { render } from "./support/render.ts";

const LISTINGS: Listings = Object.fromEntries(SECURITIES.map((s) => [s.isin, {
  symbol: s.symbolCode, exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: s.etf ? "ETF" : "EQUITY",
}]));
const D = (s: string) => Decimal.parse(s);
const TZ = "Asia/Kolkata";

/** `earlier`: the activities the drops before this one built, as stored. */
function built(p: Period, tz: string | undefined = TZ, earlier: readonly BuiltActivity[] = []): BuildResult {
  const files = render(p);
  const d = readDrop(Object.values(files));
  assert.deepEqual(d.problems, []);
  const r = build(d.statement!, LISTINGS, tz, earlier.map((a) => ({ activityType: a.row.activityType, localDate: a.localDate })));
  assert.deepEqual(r.problems, []);
  return r;
}

/** Two indexes a ≤ b into the history's days. */
function drawRange(tc: TestCase, h: History, min = 0): [number, number] {
  const a = tc.draw(gs.integers({ minValue: min, maxValue: h.days.length - 1 }));
  const b = tc.draw(gs.integers({ minValue: a, maxValue: h.days.length - 1 }));
  return [a, b];
}

/** A generated period's trades in Transaction Statement file order, as render.ts prints them: the
 * Settled section, then Not Settled; in each, Shares - Listed, then Shares - Equity ETF. */
const fileOrder = (p: Period) =>
  [true, false].flatMap((settled) => [false, true].flatMap((etf) => p.ts.filter((r) => r.settled === settled && r.trade.security.etf === etf)));

/** Each built trade against the generated trade at its own file position, with the generator's exact
 * values: not one found by the built row's values, which a row with another row's values would pass. */
function assertTradesMatch(p: Period, r: BuildResult) {
  const rows = fileOrder(p);
  assert.equal(r.trades.length, rows.length);
  for (const [i, bt] of r.trades.entries()) {
    const g = rows[i];
    const row = r.activities[bt.activity].row;
    assert.equal(bt.trade.position, i, "built trades are in file order");
    assert.equal(bt.isin, g.trade.security.isin);
    assert.equal(bt.trade.tradeDate, g.trade.tradeDate);
    assert.equal(row.activityType, g.trade.side === "Buy" ? "BUY" : "SELL");
    assert.equal(row.quantity, plain(g.trade.quantity), `trade ${i}: quantity`);
    assert.equal(row.unitPrice, plain(netUnit(g.trade)), `trade ${i}: net unit price`);
    assert.ok(D(row.quantity!).mul(D(row.unitPrice!)).eq(D(row.amount)));
    assert.equal(row.amount, plain(amount(g.trade)));
    assert.equal(row.metadata!.stt, plain(g.stt));
    assert.equal(row.metadata!.settlementAmount, plain(g.trade.side === "Buy" ? -g.settlementAmount : g.settlementAmount));
    assert.equal(row.metadata!.nameHash, nameHash(g.trade.security.name));
    // The BuiltTrade's own fields, against the generator's values and node:crypto: the net unit
    // price, the exact amount (positive for a sale too), the signed Settlement Amount, the name hash.
    assert.equal(bt.unitPrice.toString(), plain(netUnit(g.trade)), `trade ${i}: BuiltTrade unitPrice`);
    assert.equal(bt.amount.toString(), plain(amount(g.trade)), `trade ${i}: BuiltTrade amount`);
    assert.equal(bt.settlementAmount.toString(), plain(g.trade.side === "Buy" ? -g.settlementAmount : g.settlementAmount));
    assert.equal(bt.nameHash, createHash("sha256").update(g.trade.security.name, "utf8").digest("hex"));
    assert.equal(bt.stt === undefined, g.stt === 0n);
    if (bt.stt !== undefined) {
      assert.equal(r.activities[bt.stt].row.amount, plain(g.stt));
      assert.equal(r.activities[bt.stt].trade, i, `trade ${i}: its STT points back at it`);
    }
  }
}

test("each trade's amount is quantity × (Unit Price ± Brkg.) exactly; STT and deposits as printed", () =>
  hegel.test((tc) => {
    const h = tc.draw(histories());
    const [a, b] = drawRange(tc, h);
    const p = slice(h, h.days[a], h.days[b]);
    const r = built(p);
    assertTradesMatch(p, r);
    const deposits = r.activities.filter((x) => x.role === "deposit").map((x) => `${x.localDate} ${x.row.amount}`);
    assert.deepEqual(deposits, p.bank.rows.filter((x) => x.kind === "Cash Deposits").map((x) => `${x.setDate} ${plain(x.depWith)}`));
  }));

test("a trade keeps its own row's values when a same-day row has equal STT and Settlement Amount", () => {
  // 1 × (20 + 0.0001) and 2 × (10 + 0.0001) of one security on 16/11: amounts 20.0001 and 20.0002,
  // STT 0.02 each, Settlement Amounts 20.02 each.
  const I = SECURITIES.find((x) => x.name === "EXAMPLE INDUSTRIES LTD")!;
  const buy = (seq: number, quantity: string, unitPrice: string) => ({
    seq, side: "Buy" as const, security: I, exchange: "NSE" as const, tradeDate: "2026-11-16", settlementDate: "2026-11-16",
    quantity: dec(quantity), unitPrice: dec(unitPrice), brkg: dec("0.0001"), sttExact: dec("0.02"),
  });
  const h: History = {
    clientCode: "ZZ0001", inception: "2026-11-16", days: ["2026-11-16"], rounding: "half-even",
    deposits: [{ seq: 100, date: "2026-11-16", amount: dec("1000") }], trades: [buy(0, "1", "20"), buy(1, "2", "10")],
    closes: { "2026-11-16": Object.fromEntries(SECURITIES.map((x) => [x.isin, dec("100")])) },
  };
  const p = slice(h, "2026-11-16", "2026-11-16");
  assert.deepEqual(p.ts.map((r) => [plain(r.stt), plain(r.settlementAmount)]), [["0.02", "20.02"], ["0.02", "20.02"]]);
  assertTradesMatch(p, built(p));
});

test("settled cash of the built activities + the printed-STT differences reproduces each day's exact balance (spec §3.4)", () =>
  hegel.test((tc) => {
    // From inception, so every leg in the Bank Book is an activity of this drop.
    const h = tc.draw(histories());
    const to = tc.draw(gs.integers({ minValue: 0, maxValue: h.days.length - 1 }));
    const p = slice(h, h.inception, h.days[to]);
    const r = built(p);
    const lastRowOf = new Map(p.bank.rows.map((row) => [row.setDate, row]));
    for (const [d, row] of lastRowOf) {
      // settled(d): activities in force on d minus those pending on d = those whose cash reaches the ledger by d.
      const settled = r.activities.filter((x) => x.cashDate <= d).reduce((s, x) => s.add(x.cash), Decimal.ZERO);
      const stts = r.activities.filter((x) => x.role === "stt" && x.cashDate <= d);
      // Wealthfolio holds printed STT, the PMS exact STT; nothing else differs.
      const drift = h.trades
        .filter((t) => t.settlementDate <= d && t.sttExact !== 0n)
        .reduce((s, t) => s + round(t.sttExact, 2, h.rounding) - t.sttExact, 0n);
      assert.equal(settled.add(D(plain(drift))).toString(), plain(row.balanceExact), `exact balance on ${d}`);
      // The interval idea without the generator's exact values: the printed Balance is within ₹0.005
      // of the exact one, and each STT leg within ₹0.005 of its exact value.
      const allowance = D("0.005").mul(Decimal.of(1 + stts.length));
      assert.ok(row.balance === round(row.balanceExact, 2, h.rounding));
      assert.ok(D(plain(row.balance)).sub(settled).abs().lte(allowance), `printed balance on ${d} within the interval`);
    }
  }));

/** An instant's local date and wall time in a zone, read with Intl: "2026-11-16 09:00:01". */
function local(instant: string, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(instant));
  const v = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${v.year}-${v.month}-${v.day} ${v.hour}:${v.minute}:${v.second}`;
}

const comparable = (x: BuiltActivity) => ({
  role: x.role, localDate: x.localDate, order: x.order, instant: x.instant, tuple: x.tuple, cash: x.cash.toString(), cashDate: x.cashDate, row: x.row,
});

test("record IDs are unique in a drop, and a day in two overlapping drops gets the same activities and times", () =>
  hegel.test((tc) => {
    const h = tc.draw(histories());
    const [a, b] = drawRange(tc, h);
    const c = tc.draw(gs.integers({ minValue: a, maxValue: b }));
    const e = tc.draw(gs.integers({ minValue: b, maxValue: h.days.length - 1 }));
    // The second drop overlaps [c, b]; a sale pending at b in the first drop may be settled in it, so
    // the same trade sits in different Transaction Statement sections.
    const first = built(slice(h, h.days[a], h.days[b])).activities;
    const second = built(slice(h, h.days[c], h.days[e]), TZ, first).activities;
    for (const xs of [first, second]) {
      const ids = xs.map((x) => x.row.sourceRecordId);
      assert.equal(new Set(ids).size, ids.length, "unique record IDs");
    }
    const shared = (xs: BuiltActivity[]) => xs.filter((x) => x.localDate >= h.days[c] && x.localDate <= h.days[b]).map(comparable);
    assert.deepEqual(shared(second), shared(first));
    // A record ID in both drops is always on a shared day, with one date.
    const dateOf = new Map(first.map((x) => [x.row.sourceRecordId, x.localDate]));
    for (const x of second) {
      const d = dateOf.get(x.row.sourceRecordId);
      if (d !== undefined) assert.equal(d, x.localDate);
    }
  }, { testCases: 200 }));

test("a history cut into consecutive drops (from the inception, Saturday after a Friday) builds what one drop of it builds", () => {
  let saturdays = 0;
  hegel.test(
    (tc) => {
      const h = tc.draw(histories({ maxDays: 8 }));
      const starts = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 7 }), { maxSize: 4 })).sort((a, b) => a - b);
      const drops = consecutive(h, starts);
      saturdays += drops.filter((p) => new Date(`${p.from}T00:00:00Z`).getUTCDay() === 6).length;
      // Each activity belongs to the one drop covering its date: the drops' activities, in order, are
      // exactly the whole history's, with the same record IDs, orders, times and titles.
      const pieces = drops.reduce<BuiltActivity[]>((earlier, p) => [...earlier, ...built(p, TZ, earlier).activities], []).map(comparable);
      const whole = built(slice(h, h.inception, h.days[h.days.length - 1])).activities.map(comparable);
      assert.deepEqual(pieces, whole);
    },
    { testCases: 200 },
  );
  assert.ok(saturdays > 0, "a drop starting on a Saturday was generated");
});

test("same-day times run 09:00:01, 09:00:02, … in spec §3.7 order, whatever the report sections", () => {
  let ties = 0;
  hegel.test((tc) => {
    const h = tc.draw(histories());
    const [a, b] = drawRange(tc, h);
    const tz = tc.draw(gs.sampledFrom([TZ, "UTC", "", "Europe/London", "America/New_York"]));
    const r = built(slice(h, h.days[a], h.days[b]), tz);
    const byDay = new Map<string, BuiltActivity[]>();
    for (const x of r.activities) byDay.set(x.localDate, [...(byDay.get(x.localDate) ?? []), x]);
    for (const [d, xs] of byDay) {
      assert.deepEqual(xs.map((x) => x.order), xs.map((_, i) => i + 1));
      assert.equal(r.dayCounts[d], xs.length);
      for (let i = 1; i < xs.length; i++) assert.ok(Date.parse(xs[i - 1].instant) < Date.parse(xs[i].instant), "strictly increasing");
      for (const x of xs) assert.equal(Date.parse(x.row.date), Date.parse(x.instant));
      // Each instant, read in the zone by Intl here, is the activity's date at 09:00:00 + order.
      for (const x of xs) {
        const s = 9 * 3600 + x.order;
        const wall = `${d} ${[Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, "0")).join(":")}`;
        assert.equal(local(x.instant, effectiveTimezone(tz)), wall, `${tz}: order ${x.order}`);
        assert.equal(x.row.date.slice(0, 19), wall.replace(" ", "T"));
      }
      // Deposits first; then trades by ISIN, BUY before SELL, settlement date, each followed by its STT.
      const kinds = xs.map((x) => x.role);
      const firstTrade = kinds.indexOf("trade");
      if (firstTrade >= 0) assert.ok(kinds.slice(firstTrade).every((k) => k !== "deposit"));
      const trades = xs.filter((x) => x.role === "trade");
      for (let i = 1; i < trades.length; i++) {
        const [p0, p1] = [trades[i - 1].tuple as TradeTuple, trades[i].tuple as TradeTuple];
        assert.ok(p0[1] < p1[1] || (p0[1] === p1[1] && (p0[4] < p1[4] || (p0[4] === p1[4] && p0[3] <= p1[3]))), "ISIN, then BUY before SELL, then settlement date");
        // The same ISIN, side and settlement date: file order.
        if (p0[1] === p1[1] && p0[4] === p1[4] && p0[3] === p1[3]) {
          assert.ok(r.trades[trades[i - 1].trade!].trade.position < r.trades[trades[i].trade!].trade.position, "then file position");
          ties++;
        }
      }
      for (const [i, x] of xs.entries()) {
        if (x.role === "stt") {
          assert.equal(xs[i - 1].role, "trade");
          assert.equal(xs[i - 1].trade, x.trade);
        }
      }
    }
  }, { testCases: 200 });
  assert.ok(ties > 0, "same-ISIN, same-side trades settling together on one day were generated");
});

test("sha256Hex equals node:crypto's SHA-256 on any text", () =>
  hegel.test((tc) => {
    const s = tc.draw(gs.text({ maxSize: 300 }));
    assert.equal(sha256Hex(s), createHash("sha256").update(s, "utf8").digest("hex"));
  }, { testCases: 300 }));

test("sha256Hex on known vectors and on lengths around the 64-byte block", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  for (let n = 50; n <= 140; n++) {
    const s = "x".repeat(n);
    assert.equal(sha256Hex(s), createHash("sha256").update(s).digest("hex"), `length ${n}`);
  }
});

test("activityTime gives 09:00:00 + k seconds of wall time in any timezone the runtime knows", () => {
  const zones = (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  return hegel.test((tc) => {
    const zone = tc.draw(gs.sampledFrom(zones));
    const day = tc.draw(gs.integers({ minValue: 0, maxValue: 3 * 365 }));
    const date = new Date(Date.UTC(2026, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
    const k = tc.draw(gs.integers({ minValue: 1, maxValue: 4000 }));
    const t = activityTime(date, k, zone);
    assert.equal(Date.parse(t.date), Date.parse(t.instant));
    const wall = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).format(new Date(t.instant));
    const s = 9 * 3600 + k;
    const hms = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((n) => String(n).padStart(2, "0")).join(":");
    assert.equal(wall, `${date}, ${hms}`);
    assert.ok(t.date.startsWith(`${date}T${hms}`));
  }, { testCases: 300 });
});
