// Step 6, round 3: a differential property of the check report's matchings (spec §6 C8, C9). On small
// random buckets, C8's lot assignment and C9's row and sale assignments, as checkDrop makes them
// (classes, candidate search, greedy pass and augmenting paths), pair as many items as a brute-force
// maximum matching over the individual items, with a predicate written here independently; every pair
// they call passing does pass, and every item is used once. Amounts come from small pools around
// each tolerance's edge, so near-boundary values, equal views and descending values all occur; each
// draw is also run in reversed report order. Made-up figures only.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type Disposal, Fraction, type ReplayItem, type ReplayLot, matchingsForTests } from "../src/core/index.ts";
import { Decimal, type Statement } from "../src/wealthspectrum/index.ts";

const D = Decimal.parse;
const F = (s: string) => Fraction.from(D(s));
type GainsRow = Statement["realised"][number];
type OpenLot = Statement["openLots"][number];
const within = (x: Fraction, d: Decimal, t: string) => x.sub(Fraction.from(d)).cmp(F(t)) <= 0 && Fraction.from(d).sub(x).cmp(F(t)) <= 0;
const pick = <T>(tc: TestCase, xs: readonly T[]): T => tc.draw(gs.sampledFrom([...xs]));
const count = (tc: TestCase, max: number) => tc.draw(gs.integers({ minValue: 0, maxValue: max }));

/** The size of a maximum matching over individual items (augmenting paths, written plainly). */
function bruteMax(nL: number, nR: number, edge: (l: number, r: number) => boolean): number {
  const owner = new Array<number>(nR).fill(-1);
  const tryL = (l: number, seen: boolean[]): boolean => {
    for (let r = 0; r < nR; r++) {
      if (seen[r] || !edge(l, r)) continue;
      seen[r] = true;
      if (owner[r] < 0 || tryL(owner[r], seen)) {
        owner[r] = l;
        return true;
      }
    }
    return false;
  };
  let n = 0;
  for (let l = 0; l < nL; l++) if (tryL(l, new Array<boolean>(nR).fill(false))) n++;
  return n;
}

/** The assignment's passing pairs are valid and one-to-one, and as many as the brute force finds. */
function sameAsBrute<L, R>(a: { pairs: { left: L; right: R; ok: boolean }[]; left: L[]; right: R[] }, lefts: L[], rights: R[], edge: (l: L, r: R) => boolean, what: string) {
  const okPairs = a.pairs.filter((p) => p.ok);
  for (const p of okPairs) assert.ok(edge(p.left, p.right), `${what}: a passing pair that doesn't pass`);
  // Each input item exactly once, paired or left over: the identity multisets are the inputs'.
  const counts = <T>(xs: readonly T[]) => {
    const m = new Map<T, number>();
    for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
    return m;
  };
  assert.deepEqual(counts([...a.pairs.map((p) => p.left), ...a.left]), counts(lefts), `${what}: each left once`);
  assert.deepEqual(counts([...a.pairs.map((p) => p.right), ...a.right]), counts(rights), `${what}: each right once`);
  assert.equal(okPairs.length, bruteMax(lefts.length, rights.length, (l, r) => edge(lefts[l], rights[r])), `${what}: maximum`);
}

// ---------------------------------------------------------------------------------------------------
// C9: gains rows to disposals

const DATES = ["2026-11-16", "2026-11-17"];
const QTYS = ["1", "2"];
const SETTINGS = { testCases: 1000 };
/** A disposal; its proceeds and cost as decimals too, for rows printed from it. */
const disposal = (tc: TestCase, k: number): Disposal & { p: Decimal; c: Decimal } => {
  const p = D(pick(tc, ["14.988", "14.99", "14.995", "15", "15.005", "15.01", "15.011", "15.02", "20", "10"]));
  const c = D(pick(tc, ["9.99", "9.995", "10", "10.004", "10.01", "10.011", "8", "12"]));
  return { saleOrigin: "rebuilt", lotOrigin: "stored", lotSeq: k, saleRecordId: "s", holding: "INE000Q01010", saleDate: "2026-11-19", lotRecordId: `lot${k}`, purchaseDate: pick(tc, DATES), quantity: D(pick(tc, QTYS)), proceeds: Fraction.from(p), cost: Fraction.from(c), p, c };
};
const OFF = ["-0.02", "-0.01", "0", "0", "0", "0.01", "0.02"];
/** A gains row: mostly printed from one of the disposals (rounded, nudged across the tolerances), else drawn. */
const row = (tc: TestCase, k: number, from: (Disposal & { p: Decimal; c: Decimal })[]): GainsRow => {
  const base = from.length && tc.draw(gs.integers({ minValue: 0, maxValue: 3 })) > 0 ? pick(tc, from) : undefined;
  const q = base ? base.quantity : D(pick(tc, QTYS));
  const sa = base ? base.p.round(2).add(D(pick(tc, OFF))) : D(pick(tc, ["14.99", "15", "15.01"]));
  const pa = base ? base.c.round(2).add(D(pick(tc, OFF))) : D(pick(tc, ["9.99", "10", "10.01"]));
  // Purchase Quantity sometimes differs from Sale Quantity (round 7).
  const pq = tc.draw(gs.integers({ minValue: 0, maxValue: 9 })) === 0 ? q.add(D("1")) : q;
  return {
    saleRef: "SR", isin: "INE000Q01010", name: "EXAMPLE", saleDate: "2026-11-19", saleQuantity: q, purchaseQuantity: pq, position: k,
    purchaseDate: base ? base.purchaseDate : pick(tc, DATES), saleAmount: sa, purchaseAmount: pa, gain: sa.sub(pa).add(D(pick(tc, OFF))), source: { file: 4, record: k + 2, line: k + 2 },
  };
};
const rowFits = (r: GainsRow, d: Disposal) => r.purchaseDate === d.purchaseDate && r.saleQuantity.eq(d.quantity) && r.purchaseQuantity.eq(r.saleQuantity)
  && within(d.proceeds, r.saleAmount, "0.01") && within(d.cost, r.purchaseAmount, "0.01") && within(d.proceeds.sub(d.cost), r.gain, "0.01");

test("C9's row assignment pairs as many rows with disposals as a brute-force maximum matching, in either order", () =>
  hegel.test((tc) => {
    const disposals = Array.from({ length: count(tc, 6) }, (_, k) => disposal(tc, k));
    const rows = Array.from({ length: count(tc, 6) }, (_, k) => row(tc, k, disposals));
    for (const [ls, rs] of [[rows, disposals], [[...rows].reverse(), [...disposals].reverse()]] as const) {
      sameAsBrute(matchingsForTests.gainsRows(ls, rs), [...ls], [...rs], rowFits, "rows");
    }
  }, SETTINGS));

// ---------------------------------------------------------------------------------------------------
// C9: gains groups to sales

/** A group passes against a sale, brute force: quantities, a perfect row-to-disposal matching, the totals. */
function groupFits(g: GainsRow[], ds: Disposal[]): boolean {
  if (g.some((r) => !r.purchaseQuantity.eq(r.saleQuantity))) return false;
  if (g.length !== ds.length || bruteMax(g.length, ds.length, (l, r) => rowFits(g[l], ds[r])) !== g.length) return false;
  const t = D("0.005").mul(D(String(g.length))).add(D("0.005")).toString();
  const sum = (f: (r: GainsRow) => Decimal) => g.reduce((x, r) => x.add(f(r)), Decimal.ZERO);
  const proceeds = ds.reduce((x, d) => x.add(d.proceeds), Fraction.ZERO);
  const cost = ds.reduce((x, d) => x.add(d.cost), Fraction.ZERO);
  return within(proceeds, sum((r) => r.saleAmount), t) && within(cost, sum((r) => r.purchaseAmount), t) && within(proceeds.sub(cost), sum((r) => r.gain), t);
}

test("C9's sale assignment pairs as many groups with sales as a brute-force maximum matching, in either order", () =>
  hegel.test((tc) => {
    const disposalsOf = new Map<string, (Disposal & { p: Decimal; c: Decimal })[]>();
    const sales: ReplayItem[] = Array.from({ length: count(tc, 4) }, (_, k) => {
      const ds = Array.from({ length: tc.draw(gs.integers({ minValue: 1, maxValue: 2 })) }, (_, j) => ({ ...disposal(tc, j), saleRecordId: `sale${k}` }));
      disposalsOf.set(`sale${k}`, ds);
      const quantity = ds.reduce((t, d) => t.add(d.quantity), Decimal.ZERO);
      return { origin: "rebuilt", recordId: `sale${k}`, type: "SELL", localDate: "2026-11-19", instant: "", dayOrder: k, isin: "INE000Q01010", quantity, amount: D("0"), cash: D("0") };
    });
    // Groups: mostly printed from one sale's disposals, row for row (nudged across the tolerances), else drawn.
    const groups: GainsRow[][] = Array.from({ length: count(tc, 4) }, (_, k) => {
      const of = sales.length && tc.draw(gs.integers({ minValue: 0, maxValue: 3 })) > 0 ? disposalsOf.get(pick(tc, sales).recordId)! : undefined;
      const g = of ? of.map((d, j) => ({ ...row(tc, j, [d]), saleRef: `SR${k}` })) : Array.from({ length: tc.draw(gs.integers({ minValue: 1, maxValue: 2 })) }, (_, j) => ({ ...row(tc, j, []), saleRef: `SR${k}` }));
      // Purchase Quantity sometimes differs from Sale Quantity.
      if (tc.draw(gs.integers({ minValue: 0, maxValue: 9 })) === 0) g[0] = { ...g[0], purchaseQuantity: g[0].saleQuantity.add(D("1")) };
      return g;
    });
    const qty = (g: GainsRow[]) => g.reduce((t, r) => t.add(r.saleQuantity), Decimal.ZERO);
    const fits = (g: GainsRow[], s: ReplayItem) => qty(g).eq(s.quantity!) && groupFits(g, disposalsOf.get(s.recordId)!);
    for (const [gs_, ss] of [[groups, sales], [[...groups].reverse(), [...sales].reverse()]] as const) {
      sameAsBrute(matchingsForTests.sales([...gs_], [...ss], disposalsOf), [...gs_], [...ss], fits, "sales");
    }
  }, SETTINGS));

// ---------------------------------------------------------------------------------------------------
// C8: Open Lots rows to replayed lots

/** A replayed lot: unit price from a pool, its cost nudged off quantity × unit; kept as decimals too. */
const lot = (tc: TestCase, k: number): ReplayLot & { unit: Decimal; c: Decimal } => {
  const q = D(pick(tc, QTYS));
  const unit = D(pick(tc, ["10", "10.0001", "12"]));
  const c = unit.mul(q).add(D(pick(tc, ["-0.0002", "-0.0001", "0", "0.00005", "0.0001", "0.01"])));
  return { holding: "INE000Q01010", recordId: `lot${k}`, origin: "rebuilt", seq: k, buyDate: pick(tc, DATES), quantity: q, cost: Fraction.from(c), unit, c };
};
/** An Open Lots row: mostly printed from one of the lots (unit cost and total nudged across the tolerances), else drawn. */
const lotRow = (tc: TestCase, k: number, from: (ReplayLot & { unit: Decimal; c: Decimal })[]): OpenLot => {
  const base = from.length && tc.draw(gs.integers({ minValue: 0, maxValue: 3 })) > 0 ? pick(tc, from) : undefined;
  const q = base ? base.quantity : D(pick(tc, QTYS));
  const unit = (base ? base.unit : D(pick(tc, ["10", "12"]))).add(D(pick(tc, ["-0.0001", "0", "0", "0.0001"])));
  const total = (base ? base.c.round(2) : unit.mul(q)).add(D(pick(tc, ["-0.02", "-0.01", "0", "0", "0.01"])));
  return { group: "Shares-Listed", name: "EXAMPLE", isin: "INE000Q01010", buyDate: base ? base.buyDate : pick(tc, DATES), quantity: q, unitCost: unit, totalCost: total, source: { file: 3, record: k + 10, line: k + 10 } };
};
const lotFits = (r: OpenLot, l: ReplayLot) => r.isin === l.holding && r.buyDate === l.buyDate && r.quantity.eq(l.quantity)
  && within(l.cost, r.unitCost.mul(r.quantity), D("0.00005").mul(r.quantity).toString()) && within(l.cost, r.totalCost, "0.01");

test("C8's lot assignment pairs as many Open Lots rows with replayed lots as a brute-force maximum matching, in either order", () =>
  hegel.test((tc) => {
    const lots = Array.from({ length: count(tc, 6) }, (_, k) => lot(tc, k));
    const rows = Array.from({ length: count(tc, 6) }, (_, k) => lotRow(tc, k, lots));
    for (const [ls, rs] of [[rows, lots], [[...rows].reverse(), [...lots].reverse()]] as const) {
      sameAsBrute(matchingsForTests.lots(ls, rs), [...ls], [...rs], lotFits, "lots");
    }
  }, SETTINGS));
