// The real-host verdicts (spike/realhost-expected.ts's probeItems), offline: each item that rests on
// the probe's first drop fails with that drop's own failure when it didn't import, and the order items
// can't pass or fail on an empty or undated list. Made-up observations only; no Docker.

import assert from "node:assert/strict";
import { test } from "node:test";
import { compareStored, expectations, probeItems } from "../spike/realhost-expected.ts";

type Row = Record<string, unknown>;
const ZONE = { fresh: "", setting: "", activity: "2026-11-15T19:30:00+00:00", valuation: "2026-11-15" };
const SEEDED = { EXIND: "a1", EXPOW: "a2", EXETF: "a3" };
const noQuery = () => [];
const verdicts = (probe: Row, persistence: Row[] = []) => new Map(probeItems(probe, persistence, {}, SEEDED, ZONE, noQuery).map((i) => [i.item, i]));

const FIRST = "The full first drop (s01) imports through the host layer on the real SDK";
const WORKER = "The analysis worker runs in Wealthfolio's add-on frame";
const MARK = "The mark-to-resolution time of a representative full first drop (§7.2's first stated assumption)";
const PERSIST = "Every row import reports persisted is in the first read after its resolution, and still a minute later (on §7.2's second stated assumption)";
const EVENTS = "How soon onUpdateComplete follows an import whose holdings it reflects";
const ORDER = "activities.getAll returns an account's activities newest first (by date)";
const TIE = "activities.getAll lists activities on the same instant newest created first";
const STORED = "Every activity stored once, posted and not flagged for review; the ETF's trades on its existing EQUITY asset";
const HOLDINGS = "Cash and holdings (/holdings) equal the replay's within ₹0.0001";
const PRICE_OVERRIDE = "A Yahoo price symbol saved in Wealthfolio leaves the next drop importable";

const imported = (over: Row = {}) => ({
  ok: true,
  value: {
    outcome: { kind: "imported" }, sent: 3, importMs: 5, worker: { spawned: 4, results: 4 }, markToResolveMs: 100, importCallMs: 50, persistenceLagMs: 20,
    firstEventAfterImportMs: 10, firstMatchingHoldingsReadMs: 30, holdingsReads: 2, expectedError: null,
    newestFirst: [
      ["2026-11-17T03:30:02+00:00", "2026-12-09T14:02:27.3Z", "c"],
      ["2026-11-16T03:30:01+00:00", "2026-12-09T14:02:27.2Z", "b"],
      ["2026-11-16T03:30:01+00:00", "2026-12-09T14:02:27.1Z", "a"],
    ],
    ...over,
  },
});
const persisted = [
  { when: "at resolution", found: ["a", "b", "c"], persisted: ["a", "b", "c"] },
  { when: "a minute later", found: ["a", "b", "c"], persisted: ["a", "b", "c"] },
];

test("realhost verdicts: a first drop that failed fails every item resting on it, each naming that failure", () => {
  const v = verdicts({ firstDrop: { ok: false, error: { name: "HostError", code: "asset-unresolved", httpStatus: null } } });
  for (const name of [FIRST, WORKER, MARK, PERSIST, ORDER, PRICE_OVERRIDE]) {
    assert.equal(v.get(name)!.verdict, "FAIL", name);
    assert.match(v.get(name)!.evidence, /the first drop failed: .*asset-unresolved/, name);
  }
  assert.equal(v.get(EVENTS)!.verdict, "OBSERVED");
  assert.match(v.get(EVENTS)!.evidence, /the first drop failed/);
  assert.equal(v.get(PERSIST)!.limits, undefined, "no limits line for a check that didn't run");
  // A drop that wasn't importable says which checks and blockers stopped it.
  const blocked = verdicts({ firstDrop: { ok: true, value: { importable: false, blockers: ["future-dated"], report: [["C1", "pass"], ["C6", "fail"]] } } });
  assert.equal(blocked.get(ORDER)!.verdict, "FAIL");
  assert.match(blocked.get(FIRST)!.evidence, /wasn't importable: blockers \["future-dated"\], checks \[\["C6","fail"\]\]/);
});

test("realhost requires the saved override, stable profile fields and an importable next drop", () => {
  const good = { saved: true, fieldsUnchanged: true, assetIssue: null, importable: true };
  const verdict = (value: Row) => verdicts({ firstDrop: imported(), priceOverride: { ok: true, value } }).get(PRICE_OVERRIDE)!.verdict;
  assert.equal(verdict(good), "PASS");
  for (const bad of [{ saved: false }, { fieldsUnchanged: false }, { assetIssue: "changed" }, { importable: false }]) {
    assert.equal(verdict({ ...good, ...bad }), "FAIL");
  }
  const error = { message: "The frame requested a different asset than the recorded EXPOW asset." };
  const refused = verdicts({ firstDrop: imported(), priceOverride: { ok: false, error } }).get(PRICE_OVERRIDE)!;
  assert.equal(refused.verdict, "FAIL");
  assert.match(refused.evidence, /different asset than the recorded EXPOW asset/);
});

test("realhost verdicts: an imported first drop passes only with every sent row listed, dated and newest first", () => {
  const good = verdicts({ firstDrop: imported() }, persisted);
  for (const name of [FIRST, WORKER, MARK, PERSIST, ORDER]) assert.equal(good.get(name)!.verdict, "PASS", name);
  const listed = imported().value.newestFirst;
  for (const [what, over] of [
    ["a row not listed", { newestFirst: listed.slice(0, 2) }],
    ["nothing listed", { newestFirst: [] }],
    ["one row sent and listed", { sent: 1, newestFirst: listed.slice(0, 1) }],
    ["a date missing (in order otherwise)", { newestFirst: [listed[0], listed[1], ["", listed[2][1], "a"]] }],
    ["a creation time missing (in order otherwise)", { newestFirst: [listed[0], listed[1], [listed[2][0], "", "a"]] }],
    ["oldest first", { newestFirst: [...listed].reverse() }],
    ["a tie listed oldest created first", { newestFirst: [listed[0], listed[2], listed[1]] }],
  ] as const) assert.equal(verdicts({ firstDrop: imported(over) }, persisted).get(ORDER)!.verdict, "FAIL", what);
  // The worker item needs four jobs, each delivered by its own worker: a fifth started that never
  // delivered (its job run in the frame) fails it.
  assert.equal(verdicts({ firstDrop: imported({ worker: { spawned: 5, results: 4 } }) }, persisted).get(WORKER)!.verdict, "FAIL");
  assert.equal(verdicts({ firstDrop: imported({ worker: { spawned: 3, results: 3 } }) }, persisted).get(WORKER)!.verdict, "FAIL");
  // No read at the resolution, or one that differs: persistence fails.
  assert.equal(verdicts({ firstDrop: imported() }, persisted.slice(1)).get(PERSIST)!.verdict, "FAIL");
  assert.equal(verdicts({ firstDrop: imported() }, [{ ...persisted[0], found: ["a", "b"] }, persisted[1]]).get(PERSIST)!.verdict, "FAIL");
  const failedRead = verdicts({ firstDrop: imported() }, [persisted[0], { when: "a minute later", failed: true, persisted: ["a", "b", "c"] }]).get(PERSIST)!;
  assert.equal(failedRead.verdict, "FAIL");
  assert.match(failedRead.evidence, /read a minute later failed/);
  // A failed import, with its stage: every item resting on it fails.
  const failed = verdicts({ firstDrop: imported({ outcome: { kind: "failed", stage: "import", error: "import-rejected" } }) }, persisted);
  for (const name of [FIRST, WORKER, MARK, PERSIST, ORDER]) assert.equal(failed.get(name)!.verdict, "FAIL", name);
});

test("realhost verdicts: the same-instant order passes only with both rows dated alike and the later one first", () => {
  const tie = (listed: string[][]) => verdicts({ tie: { ok: true, value: { older: "o", newer: "n", listed } } }).get(TIE)!.verdict;
  const date = "2026-11-16T03:30:00+00:00";
  const older = ["o", date, "2026-12-09T14:02:27.000001Z"];
  const newer = ["n", date, "2026-12-09T14:02:27.000002Z"];
  assert.equal(tie([newer, older]), "PASS");
  assert.equal(tie([older, newer]), "FAIL");
  assert.equal(tie([["n", "", newer[2]], ["o", "", older[2]]]), "FAIL", "booking dates missing");
  assert.equal(tie([newer]), "FAIL");
  for (const created of ["", "invalid", older[2], "2026-12-09T14:02:27Z"]) {
    assert.equal(tie([["n", date, created], older]), "FAIL");
  }
  assert.equal(tie([newer, ["o", date, "invalid"]]), "FAIL");
});

test("realhost verdicts: wrong record IDs and invalid holdings each fail their required item", () => {
  const activities = expectations.sourceRecordIds.map((source_record_id, i) => ({
    id: i, source_record_id, status: "POSTED", needs_review: 0, activity_type: i === 0 ? "DEPOSIT" : "BUY", asset_id: SEEDED.EXETF,
  }));
  const stored = { activities, lots: [], disposals: [] };
  const compare = (current: typeof activities, holdings: unknown) =>
    new Map(compareStored({ ...stored, activities: current }, holdings, [], SEEDED).map((row) => [row.item, row]));
  const missingHoldings = compare(activities, null);
  assert.equal(missingHoldings.get(STORED)!.verdict, "PASS");
  assert.equal(compare(activities.map((a) => ({ ...a, asset_id: SEEDED.EXIND })), null).get(STORED)!.verdict, "FAIL");
  assert.equal(compare(activities.map((a, i) => i ? a : { ...a, activity_type: "BUY", asset_id: "unseeded" }), null).get(STORED)!.verdict, "FAIL");
  assert.equal(missingHoldings.get(HOLDINGS)!.verdict, "FAIL");
  assert.equal(compare(activities, [null]).get(HOLDINGS)!.verdict, "FAIL");
  const cashItem = "Holdings floats are rust_decimal's to_f64 of the exact value";
  for (const quantity of [{ toString: null }, "10", Infinity, NaN]) {
    const invalidCash = compare(activities, [{ holdingType: "cash", quantity }]);
    assert.equal(invalidCash.get(HOLDINGS)!.verdict, "FAIL");
    assert.equal(invalidCash.get(cashItem)!.evidence, "no finite numeric cash quantity");
  }
  assert.match(compare(activities, [{ holdingType: "cash", quantity: 10 }]).get(cashItem)!.evidence, /to_f64/);
  const wrongIds = [{ ...activities[0], source_record_id: "unrelated" }, ...activities.slice(1)];
  assert.match(compare(wrongIds, null).get(STORED)!.evidence, /record IDs differ/);
});

test("realhost verdicts: the unset zone passes only with the activity stored at its UTC instant, as UTC, and the valuation on that day", () => {
  const UTC = "An unset timezone (\"\") stores an activity at its UTC instant on its UTC day, and dates the account's first valuation that UTC day";
  const verdict = (zone: Row) => probeItems({ unsetZone: { ok: true, value: {} } }, [], {}, SEEDED, zone, noQuery).find((i) => i.item === UTC)!.verdict;
  assert.equal(verdict(ZONE), "PASS");
  assert.equal(verdict({ ...ZONE, activity: "2026-11-15T19:30:00Z" }), "PASS");
  assert.equal(verdict({ ...ZONE, activity: null }), "FAIL", "no stored activity");
  assert.equal(verdict({ ...ZONE, activity: "2026-11-16T01:00:00+05:30" }), "FAIL", "the same instant, not written as UTC");
  assert.equal(verdict({ ...ZONE, activity: "2026-11-15T19:31:00+00:00" }), "FAIL", "another instant");
  assert.equal(verdict({ ...ZONE, activity: "2026-11-15T19:30:00" }), "FAIL", "no offset: local time wherever it's read");
  assert.equal(verdict({ ...ZONE, activity: "2026-11-15T19:30:00.0009Z" }), "FAIL", "a fraction of a second past the instant");
  assert.equal(verdict({ ...ZONE, activity: "2026-11-15T19:30:00.000+00:00" }), "PASS", "zero fractional digits");
  assert.equal(verdict({ ...ZONE, valuation: "2026-11-16" }), "FAIL", "the valuation on the zone's day");
  assert.equal(verdict({ ...ZONE, setting: "Asia/Kolkata" }), "FAIL", "read with a zone set");
});

test("realhost verdicts: the loopback randomUUID observation says what it doesn't show", () => {
  const item = probeItems({ frame: { ok: true, value: { locks: "missing", randomUUID: "function", secureContext: true } } }, [], {}, SEEDED, ZONE, noQuery)
    .find((i) => i.item === "crypto.randomUUID in the add-on's frame")!;
  assert.equal(item.verdict, "OBSERVED");
  assert.match(item.limits ?? "", /plain-HTTP install/);
});
