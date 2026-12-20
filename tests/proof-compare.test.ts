import assert from "node:assert/strict";
import { test } from "node:test";
import { comparePortfolio } from "../spike/realhost-compare.ts";
import { Decimal } from "../src/wealthspectrum/index.ts";
import { Fraction, type FifoResult } from "../src/core/index.ts";
import type { FakeRow } from "../src/host/fake.ts";

const prefix = "addon:pms-importer:";
const d = Decimal.parse;
const f = (text: string) => Fraction.from(d(text));
const dates = ["2020-01-01", "2020-01-02", "2020-01-03"];
const ids = ["first", "second", "sale"];
const isin = "INE000X01014";
const make = () => {
  const kind = ["BUY", "BUY", "SELL"];
  const amounts = ["100", "50", "125"];
  const expectedActivities: FakeRow[] = ids.map((id, i) => ({
    id, accountId: "fixture", needsReview: false, createdAt: dates[i], seq: i,
    sourceRecordId: prefix + id, activityType: kind[i], assetId: "fake", status: "POSTED", subtype: null, currency: "INR",
    date: dates[i] + "T03:30:01Z", quantity: i === 0 ? "2" : "1", unitPrice: i === 2 ? "125" : "50", amount: amounts[i], fee: "0", tax: "0",
    metadata: { addons: { "pms-importer": { settlementAmount: amounts[i], stt: "0" } } },
    comment: "WealthSpectrum import", description: null,
  }));
  // A rounding FEE as the add-on writes one: no asset, no metadata, a title and exact notes.
  expectedActivities.push({
    id: "rounding", accountId: "fixture", needsReview: false, createdAt: dates[2], seq: 3,
    sourceRecordId: prefix + "rounding", activityType: "FEE", assetId: null, status: "POSTED", subtype: null, currency: "INR",
    date: dates[2] + "T03:30:02Z", quantity: null, unitPrice: null, amount: "0.0011", fee: "0", tax: "0", metadata: null,
    comment: "−₹0.0011 · brings cash to the PMS Bank Book balance for 03/01/2020", description: "Cash rounding",
  });
  const activities = expectedActivities.map((a) => ({
    id: a.id, source_record_id: a.sourceRecordId, activity_type: a.activityType, asset_id: a.assetId === null ? null : "real", status: a.status,
    needs_review: 0, subtype: a.subtype, currency: a.currency, activity_date: a.date, quantity: a.quantity,
    unit_price: a.unitPrice, amount: a.amount, fee: a.fee, tax: a.tax, metadata: a.metadata === null ? null : JSON.stringify(a.metadata), notes: a.comment, description: a.description,
  }));
  // The first buy has one of its two units sold. The second open lot helps catch identity swaps.
  const lots = ids.slice(0, 2).map((id, i) => ({
    id: `lot-${i}`, asset_id: "real", open_activity_id: id, open_date: dates[i],
    original_cost_basis: amounts[i], original_quantity: i === 0 ? "2" : "1",
    remaining_quantity: "1", remaining_cost_basis: "50", is_closed: 0, close_date: null, close_activity_id: null,
  }));
  const disposals = [{ lot_id: "lot-0", disposal_activity_id: "sale", asset_id: "real", disposal_date: dates[2],
    quantity: "1", proceeds: "125", cost_basis: "50", realized_pnl: "75" }];
  const holdings = [
    { holdingType: "cash", localCurrency: "INR", instrument: { currency: "INR" }, quantity: 25 },
    { holdingType: "security", instrument: { id: "real" }, quantity: 2, costBasis: { local: 100 } },
  ];
  const fifo: FifoResult = {
    cash: d("25"),
    lots: ids.slice(0, 2).map((id, i) => ({ holding: isin, recordId: id, origin: "stored", seq: i, buyDate: dates[i], quantity: d("1"), cost: f("50") })),
    disposals: [{ saleRecordId: "sale", saleOrigin: "stored", lotRecordId: "first", lotOrigin: "stored", lotSeq: 0,
      holding: isin, saleDate: dates[2], purchaseDate: dates[0], quantity: d("1"), proceeds: f("125"), cost: f("50") }],
    oversold: [], malformed: [],
  };
  const expected = { activities: expectedActivities, sourceRecordIds: expectedActivities.map((a) => a.sourceRecordId!), fifo, holdings: structuredClone(holdings) };
  return { stored: { activities, lots, disposals }, holdings, expected };
};
const compare = (fixture: ReturnType<typeof make>) =>
  comparePortfolio(fixture.stored, fixture.holdings, fixture.expected, { PROOF01: "real", PROOF02: "wrong" }, { [isin]: "PROOF01" }, { fake: "PROOF01" });

test("portfolio comparison passes a full synthetic replay and refuses individual row and field divergences", () => {
  assert.deepEqual(compare(make()).map((r) => r.verdict), Array(5).fill("PASS"));
  const cases = [
    ["activities", "count", (x: ReturnType<typeof make>) => x.stored.activities.pop()],
    ["activities", "source_record_id", (x: ReturnType<typeof make>) => x.stored.activities[0].source_record_id = "wrong"],
    ["activities", "status", (x: ReturnType<typeof make>) => x.stored.activities[0].status = "DRAFT"],
    ["activities", "needs_review", (x: ReturnType<typeof make>) => x.stored.activities[0].needs_review = 1],
    ["activities", "activity_type", (x: ReturnType<typeof make>) => x.stored.activities[0].activity_type = "SELL"],
    ["activities", "subtype", (x: ReturnType<typeof make>) => x.stored.activities[0].subtype = "REFUND"],
    ["activities", "currency", (x: ReturnType<typeof make>) => x.stored.activities[0].currency = "USD"],
    ["activities", "unit_price", (x: ReturnType<typeof make>) => x.stored.activities[0].unit_price = "49"],
    ["activities", "tax", (x: ReturnType<typeof make>) => x.stored.activities[0].tax = "1"],
    ["activities", "asset_id", (x: ReturnType<typeof make>) => x.stored.activities[0].asset_id = "wrong"],
    ["activities", "amount", (x: ReturnType<typeof make>) => x.stored.activities[0].amount = "17"],
    ["activities", "activity_date", (x: ReturnType<typeof make>) => x.stored.activities[0].activity_date = "2020-01-01T03:30:02Z"],
    ["activities", "metadata", (x: ReturnType<typeof make>) => x.stored.activities[0].metadata = "{}"],
    ["activities", "notes", (x: ReturnType<typeof make>) => x.stored.activities[0].notes = "other"],
    ["activities", "description", (x: ReturnType<typeof make>) => x.stored.activities[0].description = "other"],
    ["activities", "description", (x: ReturnType<typeof make>) => x.stored.activities[3].description = null],
    ["activities", "description", (x: ReturnType<typeof make>) => x.stored.activities[3].description = "Cash rounding "],
    ["activities", "description", (x: ReturnType<typeof make>) => x.stored.activities[0].description = ""],
    ["activities", "description", (x: ReturnType<typeof make>) => x.stored.activities[0].description = " "],
    ["activities", "description", (x: ReturnType<typeof make>) => x.stored.activities[0].description = "null"],
    ["activities", "description", (x: ReturnType<typeof make>) => delete (x.stored.activities[0] as { description?: unknown }).description],
    ["activities", "notes", (x: ReturnType<typeof make>) => x.stored.activities[3].notes = "Rounding"],
    ["activities", "notes", (x: ReturnType<typeof make>) => x.stored.activities[3].notes += " "],
    ["lots", "count", (x: ReturnType<typeof make>) => x.stored.lots.pop()],
    ["lots", "open_activity_id", (x: ReturnType<typeof make>) => x.stored.lots[0].open_activity_id = "sale"],
    ["lots", "asset_id", (x: ReturnType<typeof make>) => x.stored.lots[0].asset_id = "wrong"],
    ["lots", "open_date", (x: ReturnType<typeof make>) => x.stored.lots[0].open_date = dates[2]],
    ["lots", "original_quantity", (x: ReturnType<typeof make>) => x.stored.lots[0].original_quantity = "3"],
    ["lots", "original_cost_basis", (x: ReturnType<typeof make>) => x.stored.lots[0].original_cost_basis = "99"],
    ["lots", "is_closed", (x: ReturnType<typeof make>) => x.stored.lots[0].is_closed = 1],
    ["lots", "remaining_quantity", (x: ReturnType<typeof make>) => x.stored.lots[0].remaining_quantity = "2"],
    ["lots", "remaining_cost_basis", (x: ReturnType<typeof make>) => x.stored.lots[0].remaining_cost_basis = "49"],
    ["disposals", "count", (x: ReturnType<typeof make>) => x.stored.disposals.push({ ...x.stored.disposals[0] })],
    ["disposals", "lot_id", (x: ReturnType<typeof make>) => x.stored.disposals[0].lot_id = "lot-1"],
    ["disposals", "asset_id", (x: ReturnType<typeof make>) => x.stored.disposals[0].asset_id = "wrong"],
    ["disposals", "disposal_date", (x: ReturnType<typeof make>) => x.stored.disposals[0].disposal_date = dates[1]],
    ["disposals", "quantity", (x: ReturnType<typeof make>) => x.stored.disposals[0].quantity = "2"],
    ["disposals", "proceeds", (x: ReturnType<typeof make>) => x.stored.disposals[0].proceeds = "120"],
    ["disposals", "cost_basis", (x: ReturnType<typeof make>) => x.stored.disposals[0].cost_basis = "55"],
    ["disposals", "realized_pnl", (x: ReturnType<typeof make>) => x.stored.disposals[0].realized_pnl = "70"],
    ["cash", "count", (x: ReturnType<typeof make>) => x.holdings.push({ ...x.holdings[0], quantity: 0 })],
    ["cash", "cash", (x: ReturnType<typeof make>) => x.holdings[0].quantity = 24],
    ["holdings", "count", (x: ReturnType<typeof make>) => x.holdings.push({ holdingType: "security", instrument: { id: "extra" }, quantity: 1e-12, costBasis: { local: 0 } })],
    ["holdings", "holdings", (x: ReturnType<typeof make>) => x.holdings[1].instrument = { id: "wrong" }],
    ["holdings", "holdings", (x: ReturnType<typeof make>) => x.holdings[1].costBasis = { local: 90 }],
    ["activities", "activities", (x: ReturnType<typeof make>) => x.stored.activities[0].amount = "malformed"],
  ] as const;
  for (const [section, field, mutate] of cases) {
    const fixture = make();
    mutate(fixture);
    const row = compare(fixture).find((r) => r.section === section);
    assert.equal(row?.verdict, "FAIL", `${section} ${field}`);
    assert.equal(row.field, field, `${section} ${field}`);
  }
});

test("portfolio comparison excludes exactly-zero security rows from its count", () => {
  const fixture = make();
  fixture.holdings.push({ holdingType: "security", instrument: { id: "closed" }, quantity: 0, costBasis: { local: 0 } });
  assert.deepEqual(compare(fixture).find(({ section }) => section === "holdings"), { section: "holdings", count: 1, verdict: "PASS" });
});

test("portfolio comparison requires closed lots to identify the closing sale and hold zero balances", () => {
  const fixture = make();
  fixture.expected.fifo.lots.shift();
  fixture.expected.fifo.disposals[0].quantity = d("2");
  fixture.expected.fifo.disposals[0].cost = f("100");
  fixture.stored.disposals[0].quantity = "2";
  fixture.stored.disposals[0].cost_basis = "100";
  fixture.stored.disposals[0].realized_pnl = "25";
  fixture.holdings[1].quantity = 1;
  fixture.holdings[1].costBasis = { local: 50 };
  const lot = fixture.stored.lots[0];
  Object.assign(lot, { is_closed: 1, close_date: dates[2], close_activity_id: "sale", remaining_quantity: "0", remaining_cost_basis: "0" });
  assert.deepEqual(compare(fixture).map((r) => r.verdict), Array(5).fill("PASS"));
  for (const [field, wrong] of [["remaining_quantity", "1"], ["remaining_cost_basis", "1"], ["close_date", dates[0]], ["close_activity_id", "first"]] as const) {
    const old = lot[field];
    Object.assign(lot, { [field]: wrong });
    assert.equal(compare(fixture)[1].field, field);
    Object.assign(lot, { [field]: old });
  }
});
