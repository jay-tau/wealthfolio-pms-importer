// Step 7, round 14 review (Codex 1–12, agy 1): a test for each fix, each failing before it. Made-up
// accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, parseRecord } from "../src/core/index.ts";
import { FakeHost } from "../src/host/fake.ts";
import { evaluateDrop, importDrop, readListing } from "../src/host/index.ts";
import type { ImportRow } from "../src/host/port.ts";
import { IND, POW, type World, answerFirstRun, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];

const recordOf = (w: World, accountId: string): AccountRecord | undefined => {
  const t = w.host.storage.get(accountKey(accountId));
  return t === undefined ? undefined : parseRecord(t);
};
const imports = (w: World, base: number) => w.host.calls.slice(base).filter((c) => c === "importActivities").length;
const trade = (accountId: string, symbol: string, id: string, over: Record<string, unknown> = {}) => ({
  accountId, activityType: "BUY", date: "2026-11-16T04:00:00Z", symbol, exchangeMic: "XNSE", instrumentType: "EQUITY", quantity: "1", unitPrice: "10",
  amount: "10", fee: "0", tax: "0", currency: "INR", quoteCcy: "INR", isDraft: false, isValid: true, sourceRecordId: id, ...over,
}) as unknown as ImportRow;

// ---------------------------------------------------------------------------------------------------
// Codex 1: two securities' trades on one asset

test("Codex 1: the fake keeps one asset per preparation key: an existing asset whose ID is a new listing's instrument key takes both listings' trades", async () => {
  for (const order of ["existing first", "new first"] as const) {
    const host = new FakeHost();
    const a = host.addAccount();
    const ind = host.addAsset({ id: "EQUITY:EXPOW@XNSE", symbol: "EXIND", name: "MADE-UP INDUSTRIES" });
    const rows = [trade(a.id, "EXIND", "i"), trade(a.id, "EXPOW", "p")];
    await host.importActivities(order === "existing first" ? rows : rows.reverse());
    const [x, y] = host.rows.map((r) => r.assetId);
    assert.equal(x, y, `${order}: one asset`);
    // Whichever spec the key kept: the existing asset, or the new one made for EXPOW.
    if (order === "existing first") assert.equal(x, ind.id);
    else assert.deepEqual(host.assets.find((s) => s.id === x)?.symbol, "EXPOW");
  }
});

test("Codex 1: a drop whose existing EXIND asset's ID is EXPOW's new instrument key is refused before the mark: nothing sent", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const pow = (await readListing(w.host, POW))!;
  assert.deepEqual([pow.symbol, pow.exchangeMic, pow.instrumentType, pow.assetId], ["EXPOW", "XNSE", "EQUITY", undefined]);
  const ind = (await readListing(w.host, IND))!;
  w.host.addAsset({ id: "EQUITY:EXPOW@XNSE", symbol: ind.symbol, name: "MADE-UP INDUSTRIES" });
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(screen.importable, JSON.stringify(screen.blockers));
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "asset-key-shared", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
  assert.equal(recordOf(w, accountId)!.batch!.submittedAt, undefined, "not marked");
  // Every IND and POW trade is named.
  const a = screen.analysis!;
  const named = a.toSend.map((i) => a.plan[i].row).filter((r) => r.activityType === "BUY" || r.activityType === "SELL")
    .filter((r) => [IND, POW].includes(a.isinOf[r.sourceRecordId])).map((r) => r.sourceRecordId).sort();
  assert.deepEqual(o.kind === "failed" ? o.error.where.recordIds : [], named);
});
