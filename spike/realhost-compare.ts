import { isDeepStrictEqual } from "node:util";
import { instantSeconds, type FifoResult } from "../src/core/index.ts";
import { Fraction } from "../src/core/fraction.ts";
import { holdingsMatch } from "../src/host/index.ts";
import type { FakeRow } from "../src/host/fake.ts";
import { rustTrim } from "../src/host/identity.ts";
import { Decimal } from "../src/wealthspectrum/index.ts";

type Row = Record<string, unknown>;
type Section = "activities" | "lots" | "disposals" | "cash" | "holdings";
interface Failure { field: string; row?: number }

const PREFIX = "addon:pms-importer:";
const dec = (v: unknown) => Decimal.parse(String(v));
const frac = (v: unknown) => Fraction.from(dec(v));
const TOLERANCE = Fraction.from(Decimal.parse("0.0001"));
const near = (a: Fraction, b: Fraction) => a.sub(b).cmp(TOLERANCE) <= 0 && b.sub(a).cmp(TOLERANCE) <= 0;
const sameDate = (actual: unknown, expected: string) => typeof actual === "string"
  && instantSeconds(actual)?.cmp(instantSeconds(expected)!) === 0;
const sameLotDate = (actual: unknown, instant: string, day: string) =>
  actual === day || sameDate(actual, instant);
const sameDecimal = (a: unknown, b: string | null) => b === null ? a === null : dec(a).eq(dec(b));

export function comparePortfolio(
  stored: { activities: Row[]; lots: Row[]; disposals: Row[] }, holdings: unknown,
  expected: { fifo: FifoResult; sourceRecordIds: string[]; activities?: FakeRow[]; holdings?: readonly { holdingType?: unknown }[] },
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
      if (!sameDate(a.activity_date, w.date)) return { row, field: "activity_date" };
      for (const [field, value] of [["quantity", w.quantity], ["unit_price", w.unitPrice], ["amount", w.amount], ["fee", w.fee], ["tax", w.tax]] as const) {
        if (!sameDecimal(a[field], value)) return { row, field };
      }
      let metadata;
      try {
        metadata = a.metadata === null ? null : JSON.parse(String(a.metadata));
      } catch {
        return { row, field: "metadata" };
      }
      if (!isDeepStrictEqual(metadata, w.metadata)) return { row, field: "metadata" };
      if (a.notes !== w.comment) return { row, field: "notes" };
      const description = typeof a.description === "string" && rustTrim(a.description) !== "" ? a.description : null;
      if (description !== (w.description ?? null)) return { row, field: "description" };
    }
  });
  const activities = new Map(expected.activities?.map((a) => [a.sourceRecordId?.replace(PREFIX, ""), a]));
  const realAsset = (a: FakeRow) => a.assetId === null ? null : seeded[fakeSymbols[a.assetId]];
  check("lots", stored.lots.length, () => {
    if (expected.activities) {
      const openings = new Map([...activities].filter(([, a]) => a.activityType === "BUY"));
      const openById = new Map(fifo.lots.map((lot) => [lot.recordId, lot]));
      const lastDisposal = new Map(fifo.disposals.map((d) => [d.lotRecordId, d]));
      if (openings.size !== stored.lots.length) return { field: "count" };
      for (const [index, lot] of stored.lots.entries()) {
        const row = index + 1;
        const record = recordOf(lot.open_activity_id);
        const buy = openings.get(record);
        if (!buy) return { row, field: "open_activity_id" };
        openings.delete(record);
        const openLot = openById.get(record);
        const closure = openLot ? undefined : lastDisposal.get(record);
        if (lot.asset_id !== realAsset(buy)) return { row, field: "asset_id" };
        const day = openLot?.buyDate ?? closure?.purchaseDate;
        if (!day || !sameLotDate(lot.open_date, buy.date, day)) return { row, field: "open_date" };
        if (!sameDecimal(lot.original_quantity, buy.quantity)) return { row, field: "original_quantity" };
        if (!near(frac(lot.original_cost_basis), frac(buy.amount))) return { row, field: "original_cost_basis" };
        if (lot.is_closed !== (openLot ? 0 : 1)) return { row, field: "is_closed" };
        if (!dec(lot.remaining_quantity).eq(openLot?.quantity ?? Decimal.ZERO)) return { row, field: "remaining_quantity" };
        if (!near(frac(lot.remaining_cost_basis), openLot?.cost ?? Fraction.ZERO)) return { row, field: "remaining_cost_basis" };
        if (closure) {
          if (recordOf(lot.close_activity_id) !== closure.saleRecordId) return { row, field: "close_activity_id" };
          if (!sameLotDate(lot.close_date, activities.get(closure.saleRecordId)!.date, closure.saleDate)) return { row, field: "close_date" };
        } else if (lot.close_date !== null || lot.close_activity_id !== null) return { row, field: "close_date" };
      }
      return;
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
    if (stored.disposals.length !== fifo.disposals.length) return { field: "count" };
    const got = new Map(stored.disposals.map((d) => [key(recordOf(d.disposal_activity_id), String(lotRecord.get(d.lot_id))), d]));
    if (got.size !== stored.disposals.length) return { field: "lot_id" };
    for (const [i, w] of fifo.disposals.entries()) {
      const row = i + 1;
      const k = key(w.saleRecordId, w.lotRecordId);
      const d = got.get(k);
      if (!d) return { row, field: "lot_id" };
      got.delete(k);
      const sale = activities.get(w.saleRecordId);
      const asset = sale ? realAsset(sale) : seeded[symbols[w.holding]];
      if (d.asset_id !== asset) return { row, field: "asset_id" };
      if (sale ? !sameLotDate(d.disposal_date, sale.date, w.saleDate) : d.disposal_date !== w.saleDate && String(d.disposal_date).slice(0, 10) !== w.saleDate) {
        return { row, field: "disposal_date" };
      }
      if (!dec(d.quantity).eq(w.quantity)) return { row, field: "quantity" };
      if (!near(frac(d.proceeds), w.proceeds)) return { row, field: "proceeds" };
      if (!near(frac(d.cost_basis), w.cost)) return { row, field: "cost_basis" };
      if (!near(frac(d.realized_pnl), w.proceeds.sub(w.cost))) return { row, field: "realized_pnl" };
    }
  });

  const cash = Array.isArray(holdings) ? holdings.filter((h) => h?.holdingType === "cash") : holdings;
  const positions = Array.isArray(holdings) ? holdings.filter((h) => h?.holdingType !== "cash") : holdings;
  const positionCount = Array.isArray(positions) ? positions.filter((h) => h?.holdingType === "security" && h.quantity !== 0).length : 0;
  check("cash", Array.isArray(cash) ? cash.length : 0, () => {
    const expectedCount = expected.holdings?.filter((h) => h.holdingType === "cash").length ?? (fifo.cash.abs().gt(Decimal.parse("0.000000005")) ? 1 : 0);
    if (!Array.isArray(cash) || cash.length !== expectedCount) return { field: "count" };
    if (!holdingsMatch(cash, { cash: fifo.cash, securities: new Map() })) return { field: "cash" };
  });
  check("holdings", positionCount, () => {
    const securities = new Map<string, { quantity: Decimal; cost: Fraction }>();
    for (const lot of fifo.lots) {
      const id = seeded[symbols[lot.holding]];
      const h = securities.get(id) ?? { quantity: Decimal.ZERO, cost: Fraction.ZERO };
      securities.set(id, { quantity: h.quantity.add(lot.quantity), cost: h.cost.add(lot.cost) });
    }
    if (!Array.isArray(positions) || positionCount !== securities.size) return { field: "count" };
    if (!holdingsMatch(positions, { cash: Decimal.ZERO, securities })) return { field: "holdings" };
  });
  return results;
}
