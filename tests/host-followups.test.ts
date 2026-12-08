// Step 7's follow-ups (PR #8's "Follow-ups"): the fake's fidelity to Wealthfolio 3.13.1 and two
// messages. Each test fails against the fake or host as PR #8 left them. Made-up accounts, assets and
// amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeHost } from "../src/host/fake.ts";
import { KeyedQueue, ensureSalt } from "../src/host/index.ts";
import { isSalt } from "../src/host/storage.ts";
import type { ImportRow } from "../src/host/port.ts";
import { readFileSync } from "node:fs";

const trade = (accountId: string, over: Record<string, unknown> = {}) => ({
  accountId, activityType: "BUY", date: "2026-11-16T04:00:00Z", symbol: "EXIND", exchangeMic: "XNSE", instrumentType: "EQUITY", quantity: "1", unitPrice: "10",
  amount: "10", fee: "0", tax: "0", currency: "INR", quoteCcy: "INR", isDraft: false, isValid: true, sourceRecordId: "made-up-1", ...over,
}) as unknown as ImportRow;
const cash = (accountId: string, over: Record<string, unknown> = {}) => ({
  accountId, activityType: "DEPOSIT", date: "2026-11-16T04:00:00Z", symbol: "", amount: "100", fee: "0", tax: "0", currency: "INR", isDraft: false, isValid: true,
  sourceRecordId: "made-up-c", ...over,
}) as unknown as ImportRow;

test("fake holdings: an account whose only activity is dated after today has none, before and after a calculation", async () => {
  const host = new FakeHost();
  host.timezoneSetting = "Asia/Kolkata";
  host.now = () => Date.parse("2026-11-15T12:00:00Z");
  host.autoRecalculate = false;
  const a = host.addAccount();
  await host.importActivities([trade(a.id)]);
  assert.deepEqual(await host.holdings(a.id), [], "a future-dated trade isn't an effective activity: nothing to calculate");
  host.now = () => Date.parse("2026-11-16T12:00:00Z");
  await assert.rejects(host.holdings(a.id), /HoldingsPending/, "once it's today, it is: withheld until calculated");
  host.now = () => Date.parse("2026-11-15T12:00:00Z");
  host.recalculate(a.id);
  assert.deepEqual(await host.holdings(a.id), [], "calculated, it still counts for nothing before its day");
});

test("fake search: a share-class suffixed query finds the dotted asset, on its exchange only", async () => {
  const host = new FakeHost();
  const dotted = host.addAsset({ symbol: "EXIND.A", name: "MADE-UP A SHARES" });
  host.addAsset({ symbol: "EXIND.A", exchangeMic: "XBOM", name: "MADE-UP A SHARES" });
  const found = await host.searchTicker("EXIND-A.NS");
  assert.deepEqual(found.map((r) => r.existingAssetId), [dotted.id]);
  assert.deepEqual([found[0].symbol, found[0].exchange, found[0].exchangeName], ["EXIND.A.NS", "NSE", "NSE"]);
  // No suffix: the rewrite alone still runs the second lookup.
  assert.deepEqual((await host.searchTicker(" exind-a ")).map((r) => r.canonicalSymbol), ["EXIND.A", "EXIND.A"]);
});

test("fake search: the query's % and _ are SQLite wildcards, matched against display code, symbol and name, ASCII case only", async () => {
  const host = new FakeHost();
  const a = host.addAsset({ symbol: "EXAB", name: "MADE-UP ALPHA" });
  const b = host.addAsset({ symbol: "EXCD", name: "MADE-UP BETA" });
  host.addAsset({ symbol: "ÉXQ", name: "MADE-UP É" });
  // `_` is one character: EXAAB has two between X and B.
  const aab = host.addAsset({ symbol: "EXAAB", name: "MADE-UP GAMMA" });
  assert.deepEqual((await host.searchTicker("EX_B")).map((r) => r.existingAssetId), [a.id]);
  assert.deepEqual((await host.searchTicker("UP%TA")).map((r) => r.existingAssetId), [b.id]);
  // In capitals by Unicode's rule ("ex" is "EX"); "ÉXQ" holds no "EX".
  assert.deepEqual((await host.searchTicker("ex%")).map((r) => r.existingAssetId), [aab.id, a.id, b.id]);
  // SQLite's UPPER folds ASCII only: a stored lower-case non-ASCII letter never matches its capital.
  host.addAsset({ symbol: "EXé", name: "MADE-UP" });
  assert.equal((await host.searchTicker("EXÉ")).some((r) => r.canonicalSymbol === "EXé"), false);
});

test("fake search: each pass takes the first 50 by display code, NULL first; FX pairs are never listed", async () => {
  const host = new FakeHost();
  for (let i = 0; i < 49; i++) host.addAsset({ symbol: `EXW${String(i).padStart(2, "0")}`, displayCode: `B${String(i).padStart(2, "0")}` });
  const nul = host.addAsset({ symbol: "EXNUL", displayCode: null });
  host.addAsset({ symbol: "EXZZZ", displayCode: "ZZZ" });
  const found = await host.searchTicker("EX");
  assert.equal(found.length, 50);
  assert.equal(found[0].existingAssetId, nul.id, "a NULL display code sorts first");
  assert.equal(found.some((r) => r.canonicalSymbol === "EXZZZ"), false, "the 51st is cut");
  // An FX pair the lookup finds isn't listed.
  const fx = new FakeHost();
  fx.addAsset({ symbol: "EXFX", quoteCcy: "USD", instrumentType: "FX", exchangeMic: "" });
  const kept = fx.addAsset({ symbol: "EXFXQ" });
  assert.deepEqual((await fx.searchTicker("EXFX")).map((r) => r.existingAssetId), [kept.id]);
  // A NULL display code shows the symbol; a display code other than the symbol shows itself, unsuffixed.
  host.addAsset({ symbol: "EXSHOW", displayCode: "SHOWN-CODE", name: "MADE-UP SHOWN" });
  const shown = (await host.searchTicker("EXSHOW"))[0];
  assert.deepEqual([shown.symbol, shown.canonicalSymbol], ["SHOWN-CODE", "EXSHOW"]);
  // Only an equity is shown with its exchange's suffix.
  host.addAsset({ symbol: "EXBOND", instrumentType: "BOND" });
  assert.equal((await host.searchTicker("EXBOND"))[0].symbol, "EXBOND");
});

test("fake profile and hydration: the display code as stored, and a blank symbol filled from it", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  const asset = host.addAsset({ symbol: "EXIND", displayCode: "EXIND-SHOWN", name: "MADE-UP LTD", quoteMode: "MANUAL" });
  const displayCode = async (id: string) => ((await host.assetProfile(id)) as unknown as { displayCode: unknown }).displayCode;
  assert.equal(await displayCode(asset.id), "EXIND-SHOWN");
  assert.equal(await displayCode(host.addAsset({ symbol: "EXNUL", displayCode: null }).id), null);
  const [c] = await host.checkImport([trade(acct.id, { assetId: asset.id, symbol: " ", exchangeMic: undefined, quoteCcy: undefined, instrumentType: undefined })]);
  assert.equal(c.symbol, "EXIND-SHOWN");
  assert.equal(c.symbolName, "MADE-UP LTD");
  assert.equal(c.quoteMode, "MANUAL", "filled when not sent");
  const [sent] = await host.checkImport([trade(acct.id, { assetId: asset.id, quoteMode: "MARKET" })]);
  assert.equal(sent.quoteMode, "MARKET", "a sent quote mode is kept");
});

test("fake check: a blank explicit asset ID is kept as sent, resolving nothing", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  host.addAsset({ symbol: "EXIND" });
  for (const blank of ["", "  "]) {
    const [c] = await host.checkImport([trade(acct.id, { assetId: blank })]);
    assert.equal(c.assetId, blank);
    assert.equal(c.symbolName, "EXIND", "named by its symbol");
    assert.equal(c.isValid, true);
  }
});

test("fake request decoding: checkImport and import refuse a wrongly typed request before doing anything", async () => {
  const host = new FakeHost();
  const acct = host.addAccount({ currency: "INR" });
  host.addAsset({ symbol: "EXMAN", quoteMode: "MANUAL", quoteCcy: "USD" });
  const manual = trade(acct.id, { symbol: "EXMAN", quoteCcy: "USD", currency: "EUR" });
  const bad: Record<string, unknown>[] = [
    { quantity: [1] }, { quantity: true }, { amount: { v: 1 } }, { isDraft: "false" }, { isValid: undefined }, { forceImport: null },
    { isExternal: "no" }, { comment: 5 }, { metadata: [] }, { lineNumber: 1.5 }, { date: undefined }, { symbol: null }, { amount: "x" },
  ];
  for (const over of bad) {
    const before = host.snapshot();
    const fx = host.fxWrites.length;
    for (const call of [() => host.checkImport([manual, trade(acct.id, over)]), () => host.importActivities([manual, trade(acct.id, { sourceRecordId: "made-up-2", ...over })])]) {
      await assert.rejects(call(), JSON.stringify(over));
    }
    assert.equal(host.snapshot(), before, `nothing done: ${JSON.stringify(over)}`);
    assert.equal(host.fxWrites.length, fx);
    assert.deepEqual(host.quotes, []);
  }
  await assert.rejects(host.checkImport({ length: 1 } as unknown as ImportRow[]));
});

test("fake request decoding: scientific and numeric decimals are read as rust_decimal reads them, and stored at their scale", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  const [c] = await host.checkImport([cash(acct.id, { amount: "1e2", fee: " 2.50 ", tax: Number.NaN })]);
  assert.deepEqual([c.amount, c.fee, c.tax], [100, 2.5, null]);
  const r = await host.importActivities([cash(acct.id, { amount: "1.5E1", fee: 0.1, tax: "0.000" })]);
  assert.equal(r.summary?.success, true);
  const stored = host.rows.find((x) => x.sourceRecordId?.endsWith("made-up-c"))!;
  assert.deepEqual([stored.amount, stored.fee, stored.tax], ["15", "0.1", "0.000"]);
  // An integer beyond a double's exact range keeps its digits as JSON gives them.
  const [big] = await host.checkImport([cash(acct.id, { amount: 2 ** 60 })]);
  assert.equal(big.amount, 2 ** 60);
});

test("messages: the salt writer refuses what the reader would, a non-string included; the pending-Create notice says how Create comes back", async () => {
  assert.equal(isSalt("a".repeat(64)), true);
  for (const v of [["a".repeat(64)], "A".repeat(64), "a".repeat(63), 7]) assert.equal(isSalt(v), false, JSON.stringify(v));
  const host = new FakeHost();
  const random = { salt: () => ["a".repeat(64)] as unknown as string, generation: () => "g", submission: () => "s" };
  await assert.rejects(ensureSalt(host, random, new KeyedQueue()), RangeError);
  assert.equal(host.storage.has("salt"), false);
  // The component's source (TSX, which Node doesn't load): its notice names the button to press.
  const source = readFileSync("src/components/first-run/first-run-questions.tsx", "utf8");
  const notice = /export const CREATE_PENDING =\s*"([^"]*)"/.exec(source)?.[1] ?? "";
  assert.ok(notice.includes("Two minutes after that attempt, press Read Wealthfolio again"), notice);
  assert.ok(source.includes('export const READ_AGAIN = "Read Wealthfolio again"'));
});
