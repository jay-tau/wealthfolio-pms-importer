// Step 7, round 15 review (Codex 1–8, agy 1): a test for each fix, each failing before it. Made-up
// accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeHost } from "../src/host/fake.ts";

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
