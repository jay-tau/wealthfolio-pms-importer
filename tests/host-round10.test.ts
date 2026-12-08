// Step 7, round 10 review: a test for each fix, each failing before it. Made-up accounts, listings
// and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeHost } from "../src/host/fake.ts";
import { evaluateDrop, importDrop, readListing } from "../src/host/index.ts";
import type { ImportRow } from "../src/host/port.ts";
import { IND, type World, answerFirstRun, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];

const imports = (w: World, base: number) => w.host.calls.slice(base).filter((c) => c === "importActivities").length;

// ---------------------------------------------------------------------------------------------------
// C1: a new asset Wealthfolio would make under another spelling than the confirmed listing

/**
 * S01's first run with IND confirmed as a migrated existing asset `exind` (its typed search's
 * result), kept or deleted before the import.
 */
async function migratedLowerCase(keep: boolean) {
  const w = world();
  const migrated = w.host.addAsset({ symbol: "exind", name: "EXAMPLE INDUSTRIES LTD" });
  const accountId = await answerFirstRun(w, statementOf(S01), { [IND]: "exind" });
  assert.equal((await readListing(w.host, IND))!.symbol, "exind");
  if (!keep) w.host.deleteAsset(migrated.id);
  return { w, accountId, migrated };
}

test("C1: a confirmed migrated lower-case listing whose asset is gone is refused before the mark: Wealthfolio would make EXIND", async () => {
  const { w, accountId } = await migratedLowerCase(false);
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "listing-spelling", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
  assert.equal(w.host.calls.slice(base).filter((c) => c === "storageSet").length, 1, "staged, never marked");
  assert.equal(w.host.addonRows(accountId).length, 0);
  assert.equal(w.host.assets.some((a) => a.symbol.toUpperCase() === "EXIND"), false);
});

test("C1: a confirmed migrated lower-case listing whose asset is kept imports on it", async () => {
  const { w, accountId, migrated } = await migratedLowerCase(true);
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  assert.ok(w.host.addonRows(accountId).some((r) => r.assetId === migrated.id));
  assert.equal(w.host.assets.filter((a) => a.symbol.toUpperCase() === "EXIND").length, 1, "no second asset made");
});

test("C1: the fake makes a new asset under its canonical identity: symbol and exchange in capitals", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  await host.importActivities([{
    accountId: a.id, activityType: "BUY", date: "2026-11-16T04:00:00Z", symbol: "exind", exchangeMic: "xnse", instrumentType: "EQUITY", quantity: "1", unitPrice: "10",
    amount: "10", fee: "0", tax: "0", currency: "INR", quoteCcy: "INR", isDraft: false, isValid: true, sourceRecordId: "made-up-1",
  } as unknown as ImportRow]);
  assert.deepEqual(host.assets.map((x) => [x.symbol, x.exchangeMic]), [["EXIND", "XNSE"]]);
});

// ---------------------------------------------------------------------------------------------------
// C3: a blank account currency is the base currency's

test("C3: the fake reads a blank account currency as the base currency's, in checkImport and import alike, USD the last fallback", async () => {
  for (const [base, want] of [["EUR", "EUR"], ["", "USD"]]) {
    const host = new FakeHost();
    host.baseCurrency = base;
    const a = host.addAccount({ currency: "" });
    const cash = { accountId: a.id, activityType: "DEPOSIT", symbol: "", amount: "1", fee: "0", tax: "0", currency: "", date: "2026-11-16T04:00:00Z", isDraft: false, isValid: true, sourceRecordId: "c" };
    const [c] = await host.checkImport([cash as unknown as ImportRow]);
    assert.equal(c.currency, want, `base ${JSON.stringify(base)}`);
    await host.importActivities([{ ...cash, currency: "INR", sourceRecordId: "d" } as unknown as ImportRow]);
    assert.deepEqual(host.fxWrites, [{ by: "import", from: "INR", to: want }], `base ${JSON.stringify(base)}`);
  }
});
