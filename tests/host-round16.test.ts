// Step 7, round 15 review (Codex 1–8, agy 1): a test for each fix, each failing before it. Made-up
// accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeHost } from "../src/host/fake.ts";
import { confirmListing, rankResults, readListing } from "../src/host/index.ts";
import type { ImportRow } from "../src/host/port.ts";
import { IND, world } from "./support/host-world.ts";

test("Codex 4: the fake's search matches and orders by display code, and caps the suffix pass's lookup at 50 too", async () => {
  const host = new FakeHost();
  host.addAsset({ symbol: "EXZZ", displayCode: "AAA-SHOWN", name: "MADE-UP Z" });
  host.addAsset({ symbol: "EXAA", displayCode: "ZZZ-SHOWN", name: "MADE-UP A" });
  // Ordered by display code, not by symbol; a display code alone matches.
  assert.deepEqual((await host.searchTicker("EX")).map((r) => r.canonicalSymbol), ["EXZZ", "EXAA"]);
  assert.deepEqual((await host.searchTicker("SHOWN")).map((r) => r.canonicalSymbol), ["EXZZ", "EXAA"]);
  // A suffix query's own lookup of its symbol is capped too: 55 assets come before the one it names.
  const suffixed = new FakeHost();
  for (let i = 0; i < 55; i++) suffixed.addAsset({ symbol: `EXQ-${i}`, displayCode: `A${String(i).padStart(2, "0")}`, name: "MADE-UP Q" });
  suffixed.addAsset({ symbol: "EXQ", displayCode: "ZZZ", name: "MADE-UP NAMED" });
  assert.ok(!(await suffixed.searchTicker("EXQ.NS")).some((r) => r.canonicalSymbol === "EXQ"));
});

// ---------------------------------------------------------------------------------------------------
// Codex 5: the fake's check reads decimals as 3.13.1 deserializes them

const trade = (accountId: string, over: Record<string, unknown>) => ({
  accountId, activityType: "BUY", date: "2026-11-16T04:00:00Z", symbol: "EXIND", exchangeMic: "XNSE", instrumentType: "EQUITY", quantity: "1", unitPrice: "10",
  amount: "10", fee: "0", tax: "0", currency: "INR", quoteCcy: "INR", isDraft: false, isValid: true, sourceRecordId: "d", ...over,
}) as unknown as ImportRow;

test("Codex 5: the fake's check trims decimal text by Rust's rule, reads blank text as absent, and fails the request on text no decimal reads", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const [c] = await host.checkImport([trade(a.id, { fee: "\u0085 2.5 ", tax: "   " })]);
  assert.deepEqual([c.fee, c.tax], [2.5, null]);
  await assert.rejects(host.checkImport([trade(a.id, { fee: "x" })]), /Invalid decimal value 'x'/);
});

// ---------------------------------------------------------------------------------------------------
// Codex 6: an empty account's holdings are none, not pending

test("Codex 6: the fake's holdings of an account with nothing to calculate are none; with activities and nothing calculated, pending", async () => {
  const host = new FakeHost();
  host.autoRecalculate = false;
  const a = host.addAccount();
  assert.deepEqual(await host.holdings(a.id), [], "no snapshot, no activity: no holdings");
  await host.importActivities([trade(a.id, {})]);
  await assert.rejects(host.holdings(a.id), /HoldingsPending/, "an activity, nothing calculated: withheld");
  host.recalculate(a.id);
  assert.equal((await host.holdings(a.id)).filter((h) => h.holdingType === "security").length, 1);
  host.holdingsPending = true;
  await assert.rejects(host.holdings(a.id), /HoldingsPending/, "the test's own pending switch");
});

// ---------------------------------------------------------------------------------------------------
// agy 1: a listing symbol 3.13.1 would trim is refused when it's confirmed

test("agy 1: a listing whose symbol has U+0085 around it is refused at confirmation, not at checkImport", async () => {
  const w = world();
  const s = await rankResults(w.host, IND, [{
    symbol: "\u0085EXIND.NS", canonicalSymbol: "\u0085EXIND", canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", longName: "MADE-UP LTD",
  }]);
  assert.ok(s.options[0].blocked.includes("no-canonical"), JSON.stringify(s.options[0].blocked));
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, IND, s.options[0]), { ok: false, reason: "no-canonical" });
  assert.equal(await readListing(w.host, IND), undefined);
});
