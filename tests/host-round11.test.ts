// Step 7, round 11 review: a test for each fix, each failing before it. Made-up accounts, listings
// and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey, parseRecord } from "../src/core/index.ts";
import { Fraction } from "../src/core/fraction.ts";
import { FakeHost } from "../src/host/fake.ts";
import { checkedSymbol, createdSymbol } from "../src/host/identity.ts";
import { evaluateDrop, holdingsMatch, importDrop, readListing } from "../src/host/index.ts";
import type { ImportRow } from "../src/host/port.ts";
import { Decimal } from "../src/wealthspectrum/decimal.ts";
import { IND, type World, answerFirstRun, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];

const imports = (w: World, base: number) => w.host.calls.slice(base).filter((c) => c === "importActivities").length;
const D = (s: string) => Decimal.parse(s);

// ---------------------------------------------------------------------------------------------------
// agy 1, agy 2, Codex 8: the symbol as 3.13.1 rewrites it

test("agy 1: an XNSE symbol as 3.13.1's check reads it and as its import names a new asset", () => {
  const cases: [string, string, string][] = [
    ["EXIND", "EXIND", "EXIND"],
    ["exind", "exind", "EXIND"],
    ["EXIND.NS", "EXIND", "EXIND"],
    ["exind.ns", "exind", "EXIND"],
    ["EXIND.BO", "EXIND", "EXIND"],
    ["\u0085EXIND\u0085", "EXIND", "EXIND"],
    // Another currency's venue: part of the ticker. A share class, and a suffix two venues share: kept.
    ["EXIND.TO", "EXIND.TO", "EXIND.TO"],
    ["BRK.B", "BRK.B", "BRK.B"],
    ["EXIND.AE", "EXIND.AE", "EXIND.AE"],
    // Yahoo's FX and futures marks go, whatever the venue.
    ["EXIND=X", "EXIND", "EXIND"],
    ["EXIND=F", "EXIND", "EXIND"],
  ];
  for (const [symbol, checked, created] of cases) {
    assert.equal(checkedSymbol(symbol), checked, JSON.stringify(symbol));
    assert.equal(createdSymbol(symbol), created, JSON.stringify(symbol));
  }
});

/** S01's first run with IND confirmed as a migrated existing asset under `symbol`, then that asset deleted. */
async function migratedThenGone(symbol: string, replacement?: "MARKET" | "MANUAL") {
  const w = world();
  const migrated = w.host.addAsset({ symbol, name: "EXAMPLE INDUSTRIES LTD" });
  const accountId = await answerFirstRun(w, statementOf(S01), { [IND]: symbol });
  assert.equal((await readListing(w.host, IND))!.symbol, symbol);
  w.host.deleteAsset(migrated.id);
  if (replacement) w.host.addAsset({ symbol: "EXIND", name: "MADE-UP EXISTING", quoteMode: replacement });
  return { w, accountId };
}

test("agy 1: a migrated listing 3.13.1 would respell (a suffix, a case), its asset gone, is refused before the mark: no row, no asset, no quote", async () => {
  // (U+0085 around a symbol is refused when the listing is confirmed: round 15, agy 1.)
  for (const symbol of ["EXIND.NS", "exind.ns", "EXIND.BO", "exind"]) {
    const { w, accountId } = await migratedThenGone(symbol);
    const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
    const assets = w.host.assets.length;
    const base = w.host.calls.length;
    const o = await importDrop(w.deps, screen);
    // The check rewrites a suffix or the padding (a changed field); a case alone only `import` does.
    const code = symbol === "exind" ? "listing-spelling" : "check-import-changed";
    assert.ok(o.kind === "failed" && o.error.code === code, `${JSON.stringify(symbol)}: ${JSON.stringify(o)}`);
    assert.equal(imports(w, base), 0, symbol);
    // Staged, never marked: the refusal came before the mark.
    const staged = parseRecord(w.host.storage.get(accountKey(accountId))!);
    assert.ok(staged?.batch !== undefined && staged.batch.submittedAt === undefined, `${JSON.stringify(symbol)}: not marked`);
    assert.equal(w.host.addonRows(accountId).length, 0, symbol);
    assert.equal(w.host.assets.length, assets, `${symbol}: no asset made`);
    assert.equal(w.host.quotes.length, 0, symbol);
  }
});

test("agy 1: a migrated EXIND.NS listing whose asset is gone, beside an existing EXIND (market or manual), is refused before the mark: no row, no quote", async () => {
  for (const mode of ["MARKET", "MANUAL"] as const) {
    const { w, accountId } = await migratedThenGone("EXIND.NS", mode);
    const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
    const base = w.host.calls.length;
    const o = await importDrop(w.deps, screen);
    assert.ok(o.kind === "failed", `${mode}: ${JSON.stringify(o)}`);
    assert.equal(imports(w, base), 0, mode);
    assert.equal(w.host.addonRows(accountId).length, 0, mode);
    assert.equal(w.host.quotes.length, 0, mode);
  }
});

test("Codex 8: the fake's check strips a matching suffix on XNSE and XBOM, and its import names a new asset canonically", async () => {
  for (const [exchangeMic, base, suffix] of [["XNSE", "exind", ".ns"], ["XBOM", "999901", ".bo"]]) {
    const host = new FakeHost();
    const a = host.addAccount();
    const row = (symbol: string, id: string) => ({
      accountId: a.id, activityType: "BUY", date: "2026-11-16T04:00:00Z", symbol, exchangeMic, instrumentType: "EQUITY", quantity: "1", unitPrice: "10",
      amount: "10", fee: "0", tax: "0", currency: "INR", quoteCcy: "INR", isDraft: false, isValid: true, sourceRecordId: id,
    }) as unknown as ImportRow;
    const [checked] = await host.checkImport([row(base + suffix, "a")]);
    assert.equal(checked.symbol, base);
    await host.importActivities([row(base + suffix, "b")]);
    assert.deepEqual(host.assets.map((x) => x.symbol), [base.toUpperCase()]);
    // The same trade again finds that asset through the stripped symbol.
    await host.importActivities([row((base + suffix).toUpperCase(), "c")]);
    assert.equal(host.assets.length, 1);
  }
});

// ---------------------------------------------------------------------------------------------------
// C7: the fake stores the currency it resolved

test("C7: the fake stores a blank cash currency as the one it resolves, and treats a Rust-whitespace currency as blank", async () => {
  for (const blank of ["", "\u0085"]) {
    const host = new FakeHost();
    host.baseCurrency = "EUR";
    const a = host.addAccount({ currency: blank });
    const cash = { accountId: a.id, activityType: "DEPOSIT", symbol: "", amount: "1", fee: "0", tax: "0", currency: "", date: "2026-11-16T04:00:00Z", isDraft: false, isValid: true, sourceRecordId: "c" };
    const [c] = await host.checkImport([cash as unknown as ImportRow]);
    assert.equal(c.currency, "EUR", JSON.stringify(blank));
    await host.importActivities([cash as unknown as ImportRow]);
    assert.equal(host.rows[0].currency, "EUR", JSON.stringify(blank));
  }
});

// ---------------------------------------------------------------------------------------------------
// Codex 2, C5: the holdings tolerance's boundary, for a cost basis and a quantity

test("Codex 2, C5 (COST-, QUANTITY-TOLERANCE-EXCLUDES-BOUNDARY): a holding's cost basis or quantity exactly ₹0.0001 off passes", () => {
  const sec = (q: number, cost: number) => ({ holdingType: "security", instrument: { id: "asset-1" }, localCurrency: "INR", quantity: q, costBasis: { local: cost } });
  const expected = (quantity: string, cost: string) => ({ cash: Decimal.ZERO, securities: new Map([["asset-1", { quantity: D(quantity), cost: Fraction.from(D(cost)) }]]) });
  assert.ok(holdingsMatch([sec(1, 1)], expected("1", "1.0001")), "the cost basis's bound is included");
  assert.ok(holdingsMatch([sec(1, 1)], expected("1.0001", "1")), "the quantity's bound is included");
  assert.ok(!holdingsMatch([sec(1, 1)], expected("1", "1.00010000001")));
  assert.ok(!holdingsMatch([sec(1, 1)], expected("1.00010000001", "1")));
});

test("agy 1: were 3.13.1's check to keep a suffix (agy's reading), the final check's rule still refuses the new asset it would respell", async () => {
  const { w, accountId } = await migratedThenGone("EXIND.NS");
  // Every check echoes the symbol as sent.
  w.host.tamperCheck = (rows) => rows.map((r) => (r.symbol === "EXIND" ? { ...r, symbol: "EXIND.NS" } : r));
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "listing-spelling", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
});
