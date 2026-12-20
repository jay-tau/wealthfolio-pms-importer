import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { checks, summarize } from "../spike/checks.mjs";

// A recorded `pnpm spike` run (made-up data only), trimmed: the holdings' asset classifications
// and valuations after the last activity day dropped. The 3.13.1 recording's new 3.14 description
// fields are projected to match spike/addon.tsx; the source and real host checks are separate.
const recorded = JSON.parse(await readFile("tests/fixtures/spike-run.json", "utf8"));
const fresh = () => structuredClone(recorded);
const verdicts = (run) => Object.fromEntries(checks(run.seen, run.stored).map((r) => [r.item.split(" ")[0], r.verdict]));
const findSent = (run, id) => run.seen.getAll.value.find((r) => r.sourceRecordId === `addon:pms-importer:${id}`);
const checkedRow = (run, id) => run.seen.checked.value.find((r) => r.sourceRecordId === id);
const dbRow = (run, id) => run.stored.activities.find((a) => a.source_record_id === `addon:pms-importer:${id}`);

test("the recorded run passes every required check; observations are never PASS", () => {
  const results = checks(recorded.seen, recorded.stored);
  for (const r of results.filter((r) => r.required)) assert.equal(r.verdict, "PASS", `${r.item}: ${r.evidence}`);
  const observations = results.filter((r) => !r.required);
  assert.ok(observations.length > 0);
  for (const r of observations) assert.equal(r.verdict, "OBSERVED", r.item);
  assert.deepEqual(summarize(results), { ok: true, line: "15 of 15 required checks passed; 2 observations." });
});

// Each tampering, and the checks it must fail.
const tamperings = {
  "the stored BUY amount is quantity × price": [(run) => (dbRow(run, "ws1:spike-buy-1").amount = "700.4431"), ["1."]],
  "getAll's SELL amount is quantity × price": [(run) => (findSent(run, "ws1:spike-sell").amount = "989.4069"), ["1."]],
  "the lot cost follows quantity × price": [(run) => (run.stored.lots.find((l) => l.original_quantity === "7").original_cost_basis = "700.4431"), ["1."]],
  "no disposals": [(run) => (run.stored.disposals = []), ["1.", "2.", "8."]],
  "no lots": [(run) => (run.stored.lots = []), ["1.", "2.", "8.", "12."]],
  "a CREDIT without the flag counts as external": [(run) => {
    for (const v of run.stored.valuations) if (v.valuation_date >= "2026-11-18") v.net_contribution = String(Number(v.net_contribution) + 0.03);
  }, ["3."]],
  "an internal CREDIT's flag is lost": [(run) => (findSent(run, "ws1:spike-rounding-fee-refund").metadata = null), ["3.", "5."]],
  "a CREDIT's flow sits inside its add-on metadata": [(run) => {
    const row = findSent(run, "ws1:spike-rounding-refund");
    row.metadata = { addons: { "pms-importer": { ...row.metadata.addons["pms-importer"], flow: row.metadata.flow } } };
  }, ["3.", "5."]],
  "the database loses a CREDIT's add-on metadata": [(run) => {
    const row = dbRow(run, "ws1:spike-rounding-refund");
    row.metadata = JSON.stringify({ flow: JSON.parse(row.metadata).flow });
  }, ["3.", "5."]],
  "no CREDIT carries both add-on metadata and the flag": [(run) => {
    for (const row of run.seen.sent) if (row.activityType === "CREDIT") delete row.metadata;
  }, ["3.", "5."]],
  "the sent rounding has no title": [(run) => delete run.seen.sent.find((r) => r.sourceRecordId === "ws1:spike-rounding-refund").description, ["3."]],
  "the sent rounding has other notes": [(run) => (run.seen.sent.find((r) => r.sourceRecordId === "ws1:spike-rounding-refund").comment = "Rounding"), ["3."]],
  "the sent rounding's notes gain a trailing space": [(run) => (run.seen.sent.find((r) => r.sourceRecordId === "ws1:spike-rounding-refund").comment += " "), ["3."]],
  "the database's rounding notes gain a trailing space": [(run) => (dbRow(run, "ws1:spike-rounding-refund").notes += " "), ["3."]],
  "checkImport drops a rounding's title": [(run) => delete checkedRow(run, "ws1:spike-rounding-refund").description, ["3."]],
  "getAll changes a rounding's title": [(run) => (findSent(run, "ws1:spike-rounding-refund").description = "Cash  rounding"), ["3."]],
  "the database loses a rounding's title": [(run) => (dbRow(run, "ws1:spike-rounding-refund").description = null), ["3."]],
  "checkImport changes a rounding's notes": [(run) => (checkedRow(run, "ws1:spike-rounding-refund").comment = "Rounding"), ["3."]],
  "getAll changes a rounding's notes": [(run) => (findSent(run, "ws1:spike-rounding-refund").comment = "+₹0.010 · brings cash to the PMS Bank Book balance for 16/11/2026"), ["3."]],
  "the database changes a rounding's notes": [(run) => (dbRow(run, "ws1:spike-rounding-refund").notes = "Rounding"), ["3."]],
  "the FEE keeps its symbol": [(run) => (dbRow(run, "ws1:spike-stt-with-symbol").asset_id = "x"), ["4."]],
  "getAll's record IDs aren't prefixed": [(run) => {
    for (const r of run.seen.getAll.value) r.sourceRecordId = r.sourceRecordId.replace("addon:pms-importer:", "");
  }, ["1.", "2.", "3.", "4.", "5.", "6b.", "13.", "14."]],
  "import returns the wrapped metadata": [(run) => {
    const row = run.seen.imported.value.activities.find((r) => r.metadata);
    row.metadata = { addons: { "pms-importer": row.metadata } };
  }, ["5."]],
  "the import fails": [(run) => (run.seen.imported.value.summary.success = false), ["6."]],
  "no completion event after the import": [(run) => (run.seen.eventsAfterImport = []), ["6.", "10."]],
  "account creation hadn't settled": [(run) => (run.seen.eventsBeforeImport = []), ["6."]],
  "the duplicate-only import stores a row": [(run) => (run.seen.reimport.value.summary.imported = 1), ["6b."]],
  "the empty import succeeds": [(run) => (run.seen.emptyImport.value.summary.success = true), ["7."]],
  "the empty import throws": [(run) => (run.seen.emptyImport = { ok: false, error: "Error: boom" }), ["7."]],
  "an activity ID changes across the empty import": [(run) => {
    run.seen.idsAfterEmpty.value[3] = "00000000-0000-4000-8000-000000000000";
  }, ["7."]],
  "an activity is swapped before the empty import": [(run) => {
    run.seen.idsBeforeEmpty.value[0] = "00000000-0000-4000-8000-000000000000";
    run.seen.idsAfterEmpty.value = [...run.seen.idsBeforeEmpty.value];
  }, ["7."]],
  "the import payload carries checkImport's numbers": [(run) => {
    run.seen.importPayload.value.find((r) => r.sourceRecordId === "ws1:spike-buy-1").amount = 700.4458;
  }, ["14."]],
  "the import payload rounds a string": [(run) => {
    run.seen.importPayload.value.find((r) => r.sourceRecordId === "ws1:spike-sell").unitPrice = "109.934";
  }, ["14."]],
  "the import payload misses a row": [(run) => run.seen.importPayload.value.pop(), ["14."]],
  "accounting isn't FIFO": [(run) => (run.stored.lots[0].cost_basis_method = "LIFO"), ["8."]],
  "the undeclared getHolding is allowed": [(run) => (run.seen.undeclaredGetHolding = { ok: true, value: null }), ["10."]],
  "cash is the earlier read": [(run) => (run.seen.holdings.value.find((h) => h.holdingType === "cash").quantity = 7787.9938), ["11."]],
  "getHolding's lots differ from the database": [(run) => (run.stored.holding.lots[0].quantity += 1), ["12."]],
  "the ticker is another exchange's": [(run) => (run.seen.searchTicker.value[0].canonicalExchangeMic = "XBOM"), ["13."]],
  "dates come back in local time": [(run) => (findSent(run, "ws1:spike-buy-1").date = "2026-11-16T09:00:01+05:30"), ["14."]],
};

for (const [name, [tamper, failing]] of Object.entries(tamperings)) {
  test(`fails when ${name}`, () => {
    const run = fresh();
    tamper(run);
    const got = verdicts(run);
    const notPassed = Object.entries(got).filter(([, v]) => v !== "PASS" && v !== "OBSERVED").map(([k]) => k);
    assert.deepEqual(notPassed.sort(), [...failing].sort());
    assert.equal(summarize(checks(run.seen, run.stored)).ok, false);
  });
}

test("a run with no required checks doesn't pass", () => {
  assert.equal(summarize([{ item: "x", required: false, verdict: "OBSERVED" }]).ok, false);
  assert.equal(summarize([{ item: "1. x", required: true, verdict: "ERROR" }]).ok, false);
});
