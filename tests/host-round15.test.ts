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

// ---------------------------------------------------------------------------------------------------
// Codex 4: an open batch that doesn't bind the deleted asset

test("Codex 4: with an open, marked batch that binds no asset, an asset only stale stored trades named, deleted since, asks for the files again, not Forget", async () => {
  const w = world();
  w.host.build = "web";
  const accountId = await answerFirstRun(w, statementOf(S01));
  // A short import: IND's new asset made and most of its trades stored, the batch open, marked and
  // settled, IND's trades sent without an asset ID, so bound to none.
  w.host.importMode = "short";
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "failed");
  w.host.importMode = "normal";
  const batch = recordOf(w, accountId)!.batch!;
  assert.ok(batch.submissionId !== undefined && batch.assets?.[IND] === undefined, JSON.stringify(batch));
  assert.equal((await readListing(w.host, IND))!.assetId, undefined);
  const made = w.host.assets.find((a) => a.symbol === "EXIND")!;
  assert.ok(w.host.rows.some((r) => r.assetId === made.id));
  // Once the evaluation has read the activities, the user deletes IND's trades, then the asset.
  let done = false;
  w.host.hooks.push((e) => {
    if (done || e.name !== "listActivities" || e.phase !== "after") return;
    done = true;
    w.host.rows = w.host.rows.filter((r) => r.assetId !== made.id);
    w.host.deleteAsset(made.id);
  });
  const e = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(done);
  assert.deepEqual(e.blockers.filter((b) => b.code.startsWith("asset-")), [{ code: "asset-deleted-meanwhile", security: e.isins.indexOf(IND) }]);
});

// ---------------------------------------------------------------------------------------------------
// Codex 6, agy 1: a mark's values checked before it's written

test("Codex 6, agy 1: a submission ID or a mark time the record reader would refuse is never written: nothing is marked or sent", async () => {
  for (const bad of ["id", "null id", "time"] as const) {
    const w = world();
    const accountId = await answerFirstRun(w, statementOf(S01));
    const deps = bad === "id"
      ? { ...w.deps, random: { ...w.deps.random, submission: () => "not a:valid id" } }
      : bad === "null id"
        ? { ...w.deps, random: { ...w.deps.random, submission: () => null as unknown as string } }
        : { ...w.deps, clock: { ...w.deps.clock, now: () => w.clock.now() + 0.5 } };
    const screen = await evaluateDrop(deps, accountId, statementOf(S01));
    const base = w.host.calls.length;
    const o = await importDrop(deps, screen);
    assert.equal(o.kind, "failed", bad);
    assert.equal(imports(w, base), 0, bad);
    const r = recordOf(w, accountId);
    assert.ok(r?.batch !== undefined && r.batch.submittedAt === undefined, `${bad}: staged, readable, never marked`);
  }
});

// ---------------------------------------------------------------------------------------------------
// Codex 8: an asset ID 3.13.1 would trim to another

test("Codex 8: the fake reads a sent asset ID, and a blank symbol, trimmed by Rust's rule (U+0085 too)", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const asset = host.addAsset({ symbol: "EXIND", name: "MADE-UP INDUSTRIES" });
  const sent = `\u0085${asset.id}\u0085`;
  const [c] = await host.checkImport([trade(a.id, "\u0085", "x", { assetId: sent })]);
  assert.equal(c.symbol, "EXIND", "hydrated from the asset the trimmed ID names");
  assert.equal(c.assetId, sent, "the ID kept and returned as sent");
});

test("Codex 8: an existing asset whose ID 3.13.1 would trim to another's is refused before the mark, not read as the other's manual pricing", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const ind = (await readListing(w.host, IND))!;
  w.host.addAsset({ id: "\u0085asset-m", symbol: ind.symbol, name: "MADE-UP INDUSTRIES" });
  w.host.addAsset({ id: "asset-m", symbol: "EXOTHER", name: "MADE-UP OTHER", quoteMode: "MANUAL" });
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
  assert.equal(recordOf(w, accountId)!.batch!.submittedAt, undefined);
  assert.equal(w.host.quotes.length, 0);
});

// ---------------------------------------------------------------------------------------------------
// Codex 9: the fake's check replies with rust_decimal's floats

test("Codex 9: the fake's check replies with each decimal as rust_decimal reads the text and turns it into a float", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const [c] = await host.checkImport([trade(a.id, "EXIND", "d", { quantity: "1", unitPrice: "1099511627000.1473", amount: "1099511627000.1473" })]);
  assert.equal(c.unitPrice, 1099511627000.1474609375);
  assert.notEqual(c.unitPrice, Number("1099511627000.1473"));
  assert.equal(c.amount, 1099511627000.1474609375);
  assert.equal(c.quantity, 1);
});

// ---------------------------------------------------------------------------------------------------
// Codex 10: the fake's local hits in display-code order, the first 50

test("Codex 10: the fake's search lists existing assets' substring hits by display code, the first 50", async () => {
  const host = new FakeHost();
  for (let i = 60; i > 0; i--) host.addAsset({ symbol: `EXQ${String(i).padStart(2, "0")}`, name: "MADE-UP Q" });
  const results = await host.searchTicker("EXQ");
  assert.equal(results.length, 50);
  assert.deepEqual(results.slice(0, 3).map((r) => r.canonicalSymbol), ["EXQ01", "EXQ02", "EXQ03"]);
  assert.equal(results.at(-1)?.canonicalSymbol, "EXQ50");
});
