// Step 7, round 8 review: a test for each fix, each failing before it. Made-up accounts, listings
// and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, digestOf, intervalKey, parseRecord, serializeRecord } from "../src/core/index.ts";
import { FakeHost, fakeClock, fakeRandom } from "../src/host/fake.ts";
import {
  IMPORT_SETTLED_MS, KeyedQueue, PendingHolds, chooseAccount, clientKey, evaluateDrop, firstRunState, forgetAccount, holdingsMatch, importDrop, parseAccounting,
  readListing, readRecord,
} from "../src/host/index.ts";
import type { ImportRow } from "../src/host/port.ts";
import { probe } from "../src/host/probe.ts";
import { Decimal } from "../src/wealthspectrum/decimal.ts";
import { IND, TZ, type World, answerFirstRun, statementOf, world } from "./support/host-world.ts";
import { EXCHANGE_ASSET } from "./support/tickers.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];

const imports = (w: World, base: number) => w.host.calls.slice(base).filter((c) => c === "importActivities").length;
const fx = (w: World) => w.host.assets.filter((a) => a.instrumentType === "FX");
const recordOf = (w: World, accountId: string) => parseRecord(w.host.storage.get(accountKey(accountId))!)!;

/** S01's first import, with an existing asset for IND's listing that no activity is on yet. */
async function withUnusedAsset(w = world()) {
  const accountId = await answerFirstRun(w, statementOf(S01));
  const listing = (await readListing(w.host, IND))!;
  const asset = w.host.addAsset({ symbol: listing.symbol, name: "MADE-UP INDUSTRIES" });
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.ok(screen.importable);
  return { w, accountId, asset, screen };
}
/** Runs `change` right before the import's final checkImport (its second: the first is the plan's). */
function beforeFinalCheck(w: World, change: (rows: readonly ImportRow[]) => void) {
  let checks = 0;
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "before" && ++checks === 2) change(e.args[0] as ImportRow[]);
  });
}
/** A world whose IND listing is a share class written Yahoo's way, `EXI-A`. */
function shareClassWorld(): World {
  const w = world();
  w.host.loadExchangeTable = async () => ({
    ...EXCHANGE_ASSET,
    listings: { ...EXCHANGE_ASSET.listings, [IND]: ["EXI-A", "", "share", "EXAMPLE INDUSTRIES LTD"] },
  });
  const t = w.host.tickers.find((x) => x.isins?.includes(IND))!;
  t.result = { ...t.result, symbol: "EXI-A.NS", canonicalSymbol: "EXI-A", providerSymbol: "EXI-A.NS" };
  return w;
}

// ---------------------------------------------------------------------------------------------------
// C1: the final checkImport asks no provider anything, and refuses no correct plan

test("C1: a share class written EXI-A, beside a distinct EXI.A asset, imports on its own asset, with no provider request", async () => {
  const w = shareClassWorld();
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.equal((await readListing(w.host, IND))!.symbol, "EXI-A");
  const own = w.host.addAsset({ symbol: "EXI-A", name: "MADE-UP CLASS A" });
  const other = w.host.addAsset({ symbol: "EXI.A", name: "MADE-UP OTHER" });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.equal(o.kind, "imported", JSON.stringify(o));
  const ind = w.host.rows.filter((r) => r.accountId === accountId && r.assetId === own.id);
  assert.ok(ind.length > 0);
  assert.equal(w.host.rows.some((r) => r.assetId === other.id), false);
  assert.deepEqual(w.host.providerRequests, []);
});

test("C1: a share class written EXI-A with no asset yet imports, with no provider request", async () => {
  const w = shareClassWorld();
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  assert.ok(w.host.assets.some((a) => a.symbol === "EXI-A"));
  assert.deepEqual(w.host.providerRequests, []);
});

test("C1: every round 7 case still stops the import, and none asks a provider anything", async () => {
  const cases: [string, (w: World, asset: { id: string; symbol: string }) => void, string][] = [
    ["deleted", (w, a) => w.host.deleteAsset(a.id), "check-import-asset"],
    ["deleted, a manual one in its place", (w, a) => {
      w.host.deleteAsset(a.id);
      w.host.addAsset({ symbol: a.symbol, name: "MADE-UP REPLACEMENT", quoteMode: "MANUAL" });
    }, "asset-manual"],
    ["deleted, a market one in its place", (w, a) => {
      w.host.deleteAsset(a.id);
      w.host.addAsset({ symbol: a.symbol, name: "MADE-UP REPLACEMENT" });
    }, "check-import-asset"],
    ["re-quoted in USD", (w, a) => void (w.host.assets.find((x) => x.id === a.id)!.quoteCcy = "USD"), "check-import-asset"],
    ["switched to manual pricing", (w, a) => void (w.host.assets.find((x) => x.id === a.id)!.quoteMode = "MANUAL"), "asset-manual"],
  ];
  for (const [name, change, code] of cases) {
    const { w, accountId, asset, screen } = await withUnusedAsset();
    beforeFinalCheck(w, () => change(w, asset));
    const base = w.host.calls.length;
    const o = await importDrop(w.deps, screen);
    assert.ok(o.kind === "failed" && o.error.code === code, `${name}: ${JSON.stringify(o)}`);
    assert.equal(imports(w, base), 0, name);
    assert.deepEqual(w.host.providerRequests, [], name);
    assert.deepEqual(fx(w), [], name);
    assert.equal(w.host.quotes.length, 0, name);
    assert.equal(w.host.rows.filter((r) => r.accountId === accountId).length, 0, name);
  }
});

test("C1: an asset appearing for a trade going out without one stops the import, with no provider request", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const ind = (await readListing(w.host, IND))!;
  beforeFinalCheck(w, () => w.host.addAsset({ symbol: ind.symbol, name: "MADE-UP NEW" }));
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "asset-appeared", JSON.stringify(o));
  assert.deepEqual(w.host.providerRequests, []);
});

test("C1: a check-only row that comes back changed (a by-ID copy's symbol, the cash row's type) stops the import", async () => {
  for (const what of ["by-ID copy", "cash row"] as const) {
    const { w, screen } = await withUnusedAsset();
    let checks = 0;
    w.host.tamperCheck = (rows) => (++checks === 2
      ? rows.map((r) => {
        const checkOnly = String(r.sourceRecordId).startsWith("check-only:");
        if (what === "by-ID copy" && checkOnly && r.activityType === "BUY") return { ...r, symbol: "EXOTHER" };
        if (what === "cash row" && checkOnly && r.activityType === "DEPOSIT") return { ...r, activityType: "CREDIT" };
        return r;
      })
      : rows);
    const base = w.host.calls.length;
    const o = await importDrop(w.deps, screen);
    assert.ok(o.kind === "failed" && o.error.code === "check-import-changed", `${what}: ${JSON.stringify(o)}`);
    assert.equal(imports(w, base), 0, what);
  }
});

// ---------------------------------------------------------------------------------------------------
// C1 point 5: the fake's model of 3.13.1's checkImport paths

const trade = (accountId: string, over: Record<string, unknown>) => ({
  accountId, activityType: "BUY", date: "2026-11-16T04:00:00Z", symbol: "EXI-A", exchangeMic: "XNSE", instrumentType: "EQUITY", quantity: "1", unitPrice: "10",
  amount: "10", fee: "0", tax: "0", currency: "INR", isDraft: false, isValid: true, sourceRecordId: "made-up-1", ...over,
}) as unknown as ImportRow;

test("C1: the fake: without a quote currency a trade goes through the resolver, read as the share class EXI.A, and asks a provider on a miss", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const [miss] = await host.checkImport([trade(a.id, {})]);
  assert.equal(miss.symbol, "EXI.A", "the share-class rewrite");
  assert.deepEqual(host.providerRequests, [{ kind: "symbol-search", row: 0 }, { kind: "quote-currency", row: 0 }]);
  host.providerRequests = [];
  const dotted = host.addAsset({ symbol: "EXI.A" });
  host.addAsset({ symbol: "EXI-A" });
  const [hit] = await host.checkImport([trade(a.id, {})]);
  assert.equal(hit.assetId, dotted.id, "the other listing");
  assert.deepEqual(host.providerRequests, []);
});

test("C1: the fake: with its quote currency a trade skips the resolver and is found by its own key", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  host.addAsset({ symbol: "EXI.A" });
  const own = host.addAsset({ symbol: "EXI-A" });
  const [c] = await host.checkImport([trade(a.id, { quoteCcy: "INR" })]);
  assert.equal(c.assetId, own.id);
  assert.equal(c.symbol, "EXI-A");
  assert.equal(c.quoteMode, "MARKET");
  const [none] = await host.checkImport([trade(a.id, { quoteCcy: "INR", symbol: "EXI-B" })]);
  assert.equal(none.assetId, undefined);
  assert.deepEqual(host.providerRequests, []);
});

test("C1: the fake: a trade by an asset ID that's gone asks a provider for a quote currency it lacks, not one it carries", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const [lacking] = await host.checkImport([trade(a.id, { assetId: "asset-9999" })]);
  assert.equal(lacking.quoteMode, null);
  assert.deepEqual(host.providerRequests, [{ kind: "quote-currency", row: 0 }]);
  host.providerRequests = [];
  const [carrying] = await host.checkImport([trade(a.id, { assetId: "asset-9999", quoteCcy: "INR", currency: "" })]);
  assert.equal(carrying.quoteMode, null);
  assert.equal(carrying.currency, "INR", "the account's");
  assert.equal(carrying.isValid, true);
  assert.deepEqual(host.providerRequests, []);
});

test("C1, C2: the fake fills a blank currency from the asset an ID names, and a cash row's from the account", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const usd = host.addAsset({ symbol: "EXI-A", quoteCcy: "USD" });
  const [byId] = await host.checkImport([trade(a.id, { assetId: usd.id, quoteCcy: "INR", currency: "" })]);
  assert.equal(byId.currency, "USD");
  assert.equal(byId.quoteCcy, "INR", "the one sent");
  assert.equal(byId.quoteMode, "MARKET");
  a.currency = "EUR";
  const cash = { accountId: a.id, activityType: "DEPOSIT", symbol: "", amount: "1", fee: "0", tax: "0", currency: "", date: "2026-11-16T04:00:00Z", isDraft: false, isValid: true, sourceRecordId: "c" };
  const [c] = await host.checkImport([cash as unknown as ImportRow]);
  assert.equal(c.currency, "EUR");
  assert.deepEqual(host.providerRequests, []);
});

// ---------------------------------------------------------------------------------------------------
// C2: the account's currency changed after the final guard read the account

test("C2: the account re-currencied after the guard's account read stops the import at the final check: no FX asset, no row", async () => {
  const { w, accountId, screen } = await withUnusedAsset();
  let guard = false;
  probe.group = (name) => {
    if (name === "import") guard = true;
  };
  w.host.hooks.push((e) => {
    // The first profile read of the guard: after its account read.
    if (guard && e.name === "assetProfile" && e.phase === "before") {
      guard = false;
      w.host.accounts.find((a) => a.id === accountId)!.currency = "EUR";
    }
  });
  const base = w.host.calls.length;
  let o;
  try {
    o = await importDrop(w.deps, screen);
  } finally {
    probe.group = undefined;
  }
  assert.ok(o.kind === "failed" && o.error.code === "account-changed", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
  assert.deepEqual(fx(w), []);
  assert.equal(w.host.rows.filter((r) => r.accountId === accountId).length, 0);
});

test("C2: a recovery sending cash only is checked too: the account re-currencied before its final check stops it", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  w.host.importMode = "short";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  w.host.importMode = "normal";
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.ok(screen.importable);
  const a = screen.analysis!;
  assert.ok(a.toSend.length > 0 && a.toSend.every((i) => a.plan[i].row.activityType !== "BUY" && a.plan[i].row.activityType !== "SELL"), "cash only");
  beforeFinalCheck(w, () => void (w.host.accounts.find((a) => a.id === accountId)!.currency = "EUR"));
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "account-changed", JSON.stringify(o));
  assert.equal(imports(w, base), 0);
  assert.deepEqual(fx(w), []);
});

// ---------------------------------------------------------------------------------------------------
// C3: serde_json's reserved keys

test("C3: account metadata with a key in serde_json's reserved namespace, anywhere, is unreadable", () => {
  const raw = '"$serde_json::private::RawValue"';
  const lifo = JSON.stringify(JSON.stringify({ accounting: { costBasisMethod: "LIFO" } }));
  for (const meta of [
    `{${raw}:${lifo}}`,
    `{"accounting":{${raw}:${JSON.stringify('{"costBasisMethod":"LIFO"}')}}}`,
    `{"x":[{"y":{${raw}:"{}"}}]}`,
    // Escaped, and with whitespace before its colon.
    `{"\\u0024serde_json::private::RawValue" \n : ${lifo}}`,
    // Overwritten by a later duplicate: still refused.
    `{"accounting":{${raw}:"{}"},"accounting":{}}`,
    `{"$serde_json::private::Other":1}`,
  ]) {
    assert.deepEqual(parseAccounting(meta), { ok: false }, meta);
  }
  // As a value, not a key: an ordinary string.
  assert.equal(parseAccounting('{"x":"$serde_json::private::RawValue","y":["$serde_json::private::RawValue"]}').ok, true);
});

// ---------------------------------------------------------------------------------------------------
// C4: a record's timezone the runtime doesn't know

test("C4: a record whose timezone isn't one the runtime knows is unreadable, and Forget takes the unreadable path", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  const record: AccountRecord = {
    fingerprint: "a".repeat(64), timezone: "Not/A_Zone", generation: "g", to: "2026-11-19", digest: digestOf([], "2026-11-19"), intervalDates: ["2026-11-16"],
  };
  host.storage.set(accountKey(acct.id), serializeRecord(record));
  host.storage.set(intervalKey(acct.id, "g", "2026-11-16"), '["1","1"]');
  assert.equal((await readRecord(host, acct.id)).kind, "unreadable");
  assert.equal((await readRecord(host, acct.id)).kind === "unreadable" && serializeRecord({ ...record, timezone: TZ }) !== host.storage.get(accountKey(acct.id)), true);
  const clock = fakeClock(0);
  const deps = { host, clock, random: fakeRandom(), locks: new KeyedQueue(), holds: new PendingHolds() };
  const first = await forgetAccount(deps, acct.id);
  assert.ok(first.kind === "import-pending" && first.unreadable === true, JSON.stringify(first));
  clock.advance(IMPORT_SETTLED_MS);
  assert.deepEqual(await forgetAccount(deps, acct.id), { kind: "forgotten" });
  assert.equal(host.storage.has(intervalKey(acct.id, "g", "2026-11-16")), true, "the keys it names aren't trusted");
  // The same record with a known zone is readable.
  host.storage.set(accountKey(acct.id), serializeRecord({ ...record, timezone: TZ }));
  assert.equal((await readRecord(host, acct.id)).kind, "ok");
});

// ---------------------------------------------------------------------------------------------------
// C5, C6: the survivors

test("C5 (MISSING-REVIEW-FALSE): a read-back finding an activity with no needsReview field publishes nothing", async () => {
  // The unit case is host-units.test.ts's; here, the read-back after an import.
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  let sent = false;
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "after") sent = true;
    if (sent && e.name === "listActivities" && e.phase === "after") for (const r of e.result as Record<string, unknown>[]) delete r.needsReview;
  });
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "activity-malformed", JSON.stringify(o));
  assert.equal(recordOf(w, accountId).to, null, "nothing published");
});

test("C6 (CASH-MISSING-QUANTITY-ZERO): with no cash expected, no cash row passes, and a cash row without a quantity doesn't", () => {
  const expected = { cash: Decimal.ZERO, securities: new Map() };
  assert.equal(holdingsMatch([], expected), true);
  for (const quantity of [undefined, null]) {
    const row = { holdingType: "cash", localCurrency: "INR", instrument: { currency: "INR" }, ...(quantity === undefined ? {} : { quantity }) };
    assert.equal(holdingsMatch([row], expected), false, String(quantity));
  }
  assert.equal(holdingsMatch([{ holdingType: "cash", localCurrency: "INR", instrument: { currency: "INR" }, quantity: 0 }], expected), true);
});

// ---------------------------------------------------------------------------------------------------
// C8: the fake reactivates an inactive asset as 3.13.1 does

test("C8: an import reactivates an inactive asset its rows are on before storing any, even when the row on it doesn't land", async () => {
  for (const mode of ["normal", "short"] as const) {
    const host = new FakeHost();
    const a = host.addAccount();
    const asset = host.addAsset({ symbol: "EXI-A", isActive: false });
    host.importMode = mode;
    const rows = [trade(a.id, { assetId: asset.id, quoteCcy: "INR", sourceRecordId: "made-up-1" })];
    if (mode === "short") rows.unshift({ ...trade(a.id, {}), activityType: "DEPOSIT", symbol: "", sourceRecordId: "made-up-0" } as unknown as ImportRow);
    await host.importActivities(rows);
    assert.equal(asset.isActive, true, mode);
    assert.equal(host.rows.some((r) => r.assetId === asset.id), mode === "normal", mode);
  }
});

// ---------------------------------------------------------------------------------------------------
// agy 3: the record read again after an old choice is judged

test("agy 3: a record another tab writes on the picked account while the pick judges an old saved choice stops the pick", async () => {
  const w = world();
  const state = await firstRunState(w.deps, statementOf(S01));
  const key = clientKey(state.fingerprint);
  const mine = w.host.addAccount({ name: "Made-up first" });
  w.host.storage.set(key, "acct-9999");
  let reads = 0;
  w.host.hooks.push((e) => {
    // The pick reads the saved choice, then judges it (its own read of it first): another tab's
    // import stages a record on the picked account then.
    if (e.name === "storageGet" && e.phase === "after" && e.args[0] === key && ++reads === 2) {
      w.host.storage.set(accountKey(mine.id), serializeRecord({
        fingerprint: "e".repeat(64), timezone: TZ, generation: "other-tab", to: null, digest: digestOf([], null), intervalDates: [],
        batch: { from: "2026-11-01", to: "2026-12-31", planHash: "e".repeat(64) },
      }));
    }
  });
  assert.deepEqual(await chooseAccount(w.host, w.deps.locks, state.fingerprint, mine.id, w.deps), { ok: false, reason: "changed" });
  assert.equal(w.host.storage.get(key), "acct-9999", "not saved");
});
