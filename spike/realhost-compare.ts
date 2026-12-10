import { instantSeconds, type FifoResult } from "../src/core/index.ts";
import { Fraction } from "../src/core/fraction.ts";
import { holdingsMatch } from "../src/host/index.ts";
import type { FakeRow } from "../src/host/fake.ts";
import { Decimal } from "../src/wealthspectrum/index.ts";

type Row = Record<string, unknown>;
type Section = "activities" | "lots" | "disposals" | "cash" | "holdings";
interface Failure { field: string; row?: number }

const PREFIX = "addon:pms-importer:";
const dec = (v: unknown) => Decimal.parse(String(v));
const frac = (v: unknown) => Fraction.from(dec(v));
const TOLERANCE = Fraction.from(Decimal.parse("0.0001"));
const near = (a: Fraction, b: Fraction) => a.sub(b).cmp(TOLERANCE) <= 0 && b.sub(a).cmp(TOLERANCE) <= 0;
const sameDecimal = (a: unknown, b: string | null) => b === null ? a === null : dec(a).eq(dec(b));

export function comparePortfolio(
  stored: { activities: Row[]; lots: Row[]; disposals: Row[] }, holdings: unknown,
  expected: { fifo: FifoResult; sourceRecordIds: string[]; activities?: FakeRow[] },
  seeded: Record<string, string>, symbols: Record<string, string>, fakeSymbols: Record<string, string> = {},
) {
  const results: { section: Section; verdict: "PASS" | "FAIL"; count: number; field?: string; row?: number }[] = [];
  const check = (section: Section, count: number, compare: () => Failure | undefined) => {
    let failure: Failure | undefined;
    try {
      failure = compare();
    } catch {
      failure = { field: section };
    }
    results.push({ section, count, verdict: failure ? "FAIL" : "PASS", ...failure });
  };
  const { fifo } = expected;
  const byId = new Map(stored.activities.map((a) => [a.id, a]));
  const recordOf = (id: unknown) => String(byId.get(id)?.source_record_id ?? "").replace(PREFIX, "");
  check("activities", stored.activities.length, () => {
    if (stored.activities.length !== expected.sourceRecordIds.length) return { field: "count" };
    const byRecord = new Map(stored.activities.map((a) => [a.source_record_id, a]));
    if (byRecord.size !== stored.activities.length) return { field: "source_record_id" };
    const seedIds = new Set(Object.values(seeded));
    for (const [i, id] of expected.sourceRecordIds.entries()) {
      const row = i + 1;
      const a = byRecord.get(id);
      if (!a) return { row, field: "source_record_id" };
      if (a.status !== "POSTED") return { row, field: "status" };
      if (a.needs_review !== 0) return { row, field: "needs_review" };
      if ((a.activity_type === "BUY" || a.activity_type === "SELL") && !seedIds.has(String(a.asset_id))) return { row, field: "asset_id" };
      const w = expected.activities?.[i];
      if (!w) continue;
      const asset = w.assetId === null ? null : seeded[fakeSymbols[w.assetId]];
      if (a.asset_id !== asset) return { row, field: "asset_id" };
      for (const [field, value] of [["activity_type", w.activityType], ["subtype", w.subtype], ["currency", w.currency]] as const) {
        if (a[field] !== value) return { row, field };
      }
      const gotDate = typeof a.activity_date === "string" ? instantSeconds(a.activity_date) : undefined;
      if (gotDate?.cmp(instantSeconds(w.date)!) !== 0) return { row, field: "activity_date" };
      for (const [field, value] of [["quantity", w.quantity], ["unit_price", w.unitPrice], ["amount", w.amount], ["fee", w.fee], ["tax", w.tax]] as const) {
        if (!sameDecimal(a[field], value)) return { row, field };
      }
    }
  });
  check("lots", stored.lots.length, () => {
    if (expected.activities) {
      const openings = new Set(expected.activities.filter((a) => a.activityType === "BUY").map((a) => a.sourceRecordId?.replace(PREFIX, "")));
      if (openings.size !== stored.lots.length) return { field: "count" };
      for (const [index, lot] of stored.lots.entries()) {
        if (!openings.delete(recordOf(lot.open_activity_id))) return { row: index + 1, field: "open_activity_id" };
      }
    }
    const open = stored.lots.filter((l) => l.is_closed === 0 && !dec(l.remaining_quantity).isZero());
    if (open.length !== fifo.lots.length) return { field: "count" };
    const byRecord = new Map(open.map((l) => [recordOf(l.open_activity_id), l]));
    for (const [i, lot] of fifo.lots.entries()) {
      const row = i + 1;
      const got = byRecord.get(lot.recordId);
      if (!got) return { row, field: "open_activity_id" };
      if (!dec(got.remaining_quantity).eq(lot.quantity)) return { row, field: "remaining_quantity" };
      if (!near(frac(got.remaining_cost_basis), lot.cost)) return { row, field: "remaining_cost_basis" };
    }
  });
  check("disposals", stored.disposals.length, () => {
    const lotRecord = new Map(stored.lots.map((l) => [l.id, recordOf(l.open_activity_id)]));
    const key = (sale: string, lot: string) => `${sale}|${lot}`;
    const want = new Map<string, { q: Decimal; p: Fraction; c: Fraction }>();
    for (const d of fifo.disposals) {
      const k = key(d.saleRecordId, d.lotRecordId);
      const w = want.get(k) ?? { q: Decimal.ZERO, p: Fraction.ZERO, c: Fraction.ZERO };
      want.set(k, { q: w.q.add(d.quantity), p: w.p.add(d.proceeds), c: w.c.add(d.cost) });
    }
    const got = new Map<string, { q: Decimal; p: Fraction; c: Fraction }>();
    for (const d of stored.disposals) {
      const k = key(recordOf(d.disposal_activity_id), String(lotRecord.get(d.lot_id)));
      const g = got.get(k) ?? { q: Decimal.ZERO, p: Fraction.ZERO, c: Fraction.ZERO };
      got.set(k, { q: g.q.add(dec(d.quantity)), p: g.p.add(frac(d.proceeds)), c: g.c.add(frac(d.cost_basis)) });
    }
    if (got.size !== want.size) return { field: "count" };
    let row = 0;
    for (const [k, w] of want) {
      row++;
      const g = got.get(k);
      if (!g) return { row, field: "lot_id" };
      if (!g.q.eq(w.q)) return { row, field: "quantity" };
      if (!near(g.p, w.p)) return { row, field: "proceeds" };
      if (!near(g.c, w.c)) return { row, field: "cost_basis" };
    }
  });

  const cash = Array.isArray(holdings) ? holdings.filter((h) => h?.holdingType === "cash") : holdings;
  const positions = Array.isArray(holdings) ? holdings.filter((h) => h?.holdingType !== "cash") : holdings;
  check("cash", Array.isArray(cash) ? cash.length : 0, () => {
    if (!holdingsMatch(cash, { cash: fifo.cash, securities: new Map() })) return { field: "cash" };
  });
  check("holdings", Array.isArray(positions) ? positions.length : 0, () => {
    const securities = new Map<string, { quantity: Decimal; cost: Fraction }>();
    for (const lot of fifo.lots) {
      const id = seeded[symbols[lot.holding]];
      const h = securities.get(id) ?? { quantity: Decimal.ZERO, cost: Fraction.ZERO };
      securities.set(id, { quantity: h.quantity.add(lot.quantity), cost: h.cost.add(lot.cost) });
    }
    if (!holdingsMatch(positions, { cash: Decimal.ZERO, securities })) return { field: "holdings" };
  });
  return results;
}
