// Tests for the mutants of src/host/ that survived the round 2 sweep (after review round 1), each
// a path no other test pinned. Made-up values only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, digestOf, serializeRecord } from "../src/core/index.ts";
import { Fraction } from "../src/core/fraction.ts";
import { Decimal } from "../src/wealthspectrum/decimal.ts";
import { FakeHost, fakeClock } from "../src/host/fake.ts";
import {
  HOLDINGS_TIMEOUT_MS, HOLDINGS_VERIFIABLE, INDEX_KEY, KeyedQueue, accountChoices, assetOwner, assetOwnerKey, changeBlock, clientKey, confirmListing, evaluateDrop,
  findAccount, forgetAccount, holdingsMatch, holdingsVerifiable, importDrop, kindOf, listActivitiesOf, listingKey, rankResults, readIndex, recordAssetIdHeld,
  releaseBatch, rememberedAccount, serializeListing, suggestListings, validListing,
  PendingHolds,
} from "../src/host/index.ts";
import { IND, POW, TZ, type World, answerFirstRun, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];
const D = Decimal.parse;
const EXIND = { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" };
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;
const record0 = (over: Partial<AccountRecord> = {}): AccountRecord => ({
  fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: "b".repeat(64), intervalDates: [], ...over,
});

async function afterS01() {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  return { w, accountId };
}
const recordOf = (w: World, accountId: string) => JSON.parse(w.host.storage.get(accountKey(accountId))!) as { batch?: unknown; to: string | null };

// ---------------------------------------------------------------------------------------------------
// Accounts (A16, A17, A24, A27, E3, F1)

test("survivors: an account found without a name is refused; activities are never read for an unsafe ID, '' above all", async () => {
  const host = new FakeHost();
  const nameless = host.addAccount({ name: 5 as unknown as string });
  await assert.rejects(findAccount(host, nameless.id), code("account-malformed"));
  for (const id of ["", "a b", "x".repeat(44)]) await assert.rejects(listActivitiesOf(host, id), code("account-malformed"));
  assert.ok(!host.calls.includes("listActivities"), "getAll(\"\") would read every account");
});

test("survivors: an empty account whose activities come back malformed isn't offered, and the others still are", async () => {
  const host = new FakeHost();
  const odd = host.addAccount({ name: "Odd" });
  host.addAccount({ name: "Fine" });
  const real = host.listActivities.bind(host);
  host.listActivities = async (id) => (id === odd.id ? ([null] as never) : real(id));
  const c = await accountChoices(host, "f".repeat(64));
  assert.deepEqual(c.offered.map((o) => o.account.name), ["Fine"]);
  assert.deepEqual(c.notOffered.map((o) => [o.account.name, o.reason]), [["Odd", "unreadable-account"]]);
});

test("survivors: a remembered account that's listed but unusable is asked for again", async () => {
  const host = new FakeHost();
  const nameless = host.addAccount({ name: 5 as unknown as string });
  host.storage.set(clientKey("f".repeat(64)), nameless.id);
  assert.equal(await rememberedAccount(host, "f".repeat(64)), undefined);
  // A remembered ID no key can carry, even listed, is asked for again, without a storage read under it.
  host.addAccount({ id: "a b" });
  host.storage.set(clientKey("f".repeat(64)), "a b");
  assert.equal(await rememberedAccount(host, "f".repeat(64)), undefined);
});

test("survivors: evaluation and Forget refuse an unsafe account ID as malformed, before any storage read under it", async () => {
  const w = world();
  await answerFirstRun(w, statementOf(S01));
  await assert.rejects(evaluateDrop(w.deps, "a b", statementOf(S01)), code("account-malformed"));
  const o = await forgetAccount(w.deps, "a b");
  assert.ok(o.kind === "failed" && o.error.code === "account-malformed");
});

// ---------------------------------------------------------------------------------------------------
// Listings (L2, L7, L8, L13, L14, L22, L23, L27, L40, L45, L55, L56)

test("survivors: the listing validator's bounds: a 55-byte symbol, tidy provider symbol, a storage-safe asset ID", () => {
  assert.ok(validListing({ ...EXIND, symbol: "X".repeat(55) }));
  assert.ok(!validListing({ ...EXIND, symbol: "X".repeat(56) }));
  assert.ok(!validListing({ ...EXIND, providerSymbol: "EXIND.NS " }));
  assert.ok(!validListing({ ...EXIND, assetId: " a" }));
  assert.ok(!validListing({ ...EXIND, assetId: "a".repeat(62) }));
  assert.ok(validListing({ ...EXIND, assetId: "a".repeat(61), providerSymbol: "EXIND.NS" }));
});

test("survivors: the index holds ISINs only, and a confirmation after one interrupted past the index adds it once", async () => {
  const host = new FakeHost();
  host.storage.set(INDEX_KEY, '["NOT-AN-ISIN"]');
  await assert.rejects(readIndex(host), code("listing-malformed"));
  host.storage.delete(INDEX_KEY);
  const w = world();
  host.loadExchangeTable = w.host.loadExchangeTable;
  host.tickers = w.host.tickers;
  const s = await suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD");
  let crash = true;
  host.hooks.push((e) => {
    if (crash && e.name === "storageSet" && e.phase === "before" && String(e.args[0]).startsWith("listing:")) throw new Error("crash");
  });
  await assert.rejects(confirmListing(host, new KeyedQueue(), IND, s.options[s.preselected!]));
  crash = false;
  assert.equal((await confirmListing(host, new KeyedQueue(), IND, s.options[s.preselected!])).ok, true);
  assert.deepEqual(await readIndex(host), [IND]);
});

test("survivors: an asset owner key naming something storage can't key, or an asset ID too long for one, is just not believed", async () => {
  const host = new FakeHost();
  host.storage.set(assetOwnerKey("asset-1"), "a b");
  assert.equal(await assetOwner(host, "asset-1"), undefined);
  const calls = host.calls.length;
  assert.equal(await assetOwner(host, "a".repeat(100)), undefined);
  assert.equal(host.calls.length, calls, "no read under a key the host would refuse");
});

test("survivors: an asset ID that isn't storage-safe and tidy is never recorded", async () => {
  const host = new FakeHost();
  host.storage.set(listingKey(IND), serializeListing(EXIND));
  for (const id of [" a", "a".repeat(62)]) {
    await assert.rejects(recordAssetIdHeld(host, IND, id, EXIND), code("asset-unresolved"));
  }
  assert.equal(JSON.parse(host.storage.get(listingKey(IND))!).assetId, undefined);
  assert.equal([...host.storage.keys()].filter((k) => k.startsWith("asset:")).length, 0);
});

test("survivors: two unknown classes don't fit; a symbol too long for its owner key can't be confirmed", async () => {
  assert.equal(kindOf("US0000000001", { symbol: "X", quoteType: "" }), "unknown");
  const host = new FakeHost();
  const r = { symbol: "X.NS", canonicalSymbol: "X".repeat(60), canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY" };
  const s = await rankResults(host, IND, [r]);
  assert.deepEqual(s.options[0].blocked, ["no-canonical"]);
  assert.equal(s.preselected, undefined);
});

test("survivors: the change guard skips accounts no key can name, and an unreadable record blocks", async () => {
  const host = new FakeHost();
  host.addAccount({ id: "a b" });
  assert.equal(await changeBlock(host, EXIND), undefined);
  const acct = host.addAccount();
  host.storage.set(accountKey(acct.id), "{not a record");
  assert.equal(await changeBlock(host, EXIND), "unprovable");
});

// ---------------------------------------------------------------------------------------------------
// Evaluation (E18, E21, E28)

test("survivors: a negative cash balance of 2^40 can't be verified either", () => {
  assert.ok(!holdingsVerifiable({ lots: [], disposals: [], oversold: [], malformed: [], cash: HOLDINGS_VERIFIABLE.neg() }));
});

test("survivors: a traded listing's recorded asset must be owned by its ISIN", async () => {
  const { w, accountId } = await afterS01();
  const pow = JSON.parse(w.host.storage.get(listingKey(POW))!);
  w.host.storage.delete(assetOwnerKey(pow.assetId));
  const e = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.deepEqual(e.blockers[0], { code: "asset-taken", security: e.isins.indexOf(POW) });
  assert.equal(e.importable, false);
});

// ---------------------------------------------------------------------------------------------------
// The wait and the holdings (P64, P72, P76, P80)

test("survivors: a position without a cost basis mismatches even when its expected cost is under the tolerance", () => {
  const expected = { cash: D("0"), securities: new Map([["a", { quantity: D("0.001"), cost: Fraction.from(D("0.00005")) }]]) };
  assert.ok(holdingsMatch([{ holdingType: "security", instrument: { id: "a" }, quantity: 0.001, costBasis: { local: 0.00005 } }], expected));
  assert.ok(!holdingsMatch([{ holdingType: "security", instrument: { id: "a" }, quantity: 0.001 }], expected));
  assert.ok(!holdingsMatch([{ holdingType: "security", instrument: { id: "a" }, quantity: 0.001, costBasis: {} }], expected));
});

test("survivors: an error event before the wait starts still fails it, though the holdings match", { timeout: 20_000 }, async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  w.host.failRecalculation = true;
  w.host.hooks.push((e) => {
    if (e.name === "listActivities" && e.phase === "before" && w.host.calls.includes("importActivities")) w.host.recalculate(accountId);
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "recalculation-error" && o.stage === "wait", JSON.stringify(o));
});

test("survivors: a matching reply that arrives after the deadline isn't accepted, even when no timer fired", { timeout: 20_000 }, async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  // The machine slept: time jumps past the deadline during the read, and no timer has fired.
  let now = w.clock.now();
  const clock = { now: () => now, monotonic: () => now, sleep: (_ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve())) };
  w.host.now = () => now;
  w.host.hooks.push((e) => {
    if (e.name === "holdings" && e.phase === "after") now += HOLDINGS_TIMEOUT_MS + 1;
  });
  const deps = { ...w.deps, clock };
  const o = await importDrop(deps, await evaluateDrop(deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "holdings-timeout", JSON.stringify(o));
  assert.ok(recordOf(w, accountId).batch, "not published");
});

test("survivors: when reads take time, the last pause ends at the deadline, not a whole poll past it", { timeout: 20_000 }, async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const clock = fakeClock(w.clock.now());
  w.host.now = () => clock.now();
  w.host.autoRecalculate = false;
  w.host.hooks.push((e) => {
    if (e.name === "holdings" && e.phase === "after") clock.advance(700);
  });
  const deps = { ...w.deps, clock };
  const screen = await evaluateDrop(deps, accountId, statementOf(S01));
  const o = await importDrop(deps, screen);
  // Reads of 0.7 s and pauses of 2 s: the 45th read ends at 119.5 s, and the pause after it is cut
  // to 0.5 s, ending at the deadline.
  assert.ok(o.kind === "failed" && o.error.code === "holdings-timeout");
  assert.equal(clock.now() - w.clock.now(), HOLDINGS_TIMEOUT_MS, "exactly two minutes");
});

// ---------------------------------------------------------------------------------------------------
// Releasing a batch (F17, F19, F22)

test("survivors: a batch isn't released while Forget is unfinished, for an archived account, or when the record changes meanwhile", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  const deps = { host, clock: fakeClock(0), random: { salt: () => "0".repeat(64), generation: () => "g", submission: () => "s" }, locks: new KeyedQueue(), holds: new PendingHolds() };
  const batch = { from: "2026-11-20", to: "2026-11-25", planHash: "c".repeat(64) };
  // The account has no row, so its committed digest is the empty one.
  const record = (over: Partial<AccountRecord> = {}) => record0({ digest: digestOf([], "2026-11-19"), ...over });
  host.storage.set(accountKey(acct.id), serializeRecord(record({ batch, forgetting: true })));
  assert.deepEqual(await releaseBatch(deps, acct.id), { kind: "nothing" });
  host.storage.set(accountKey(acct.id), serializeRecord(record({ batch })));
  acct.isArchived = true;
  assert.deepEqual(await releaseBatch(deps, acct.id), { kind: "account-hidden" });
  acct.isArchived = false;
  let reads = 0;
  host.hooks.push((e) => {
    if (e.name === "storageGet" && e.phase === "before" && e.args[0] === accountKey(acct.id) && ++reads === 2) {
      host.storage.set(accountKey(acct.id), serializeRecord(record0({ batch, digest: "e".repeat(64) })));
    }
  });
  assert.deepEqual(await releaseBatch(deps, acct.id), { kind: "stopped" });
  assert.ok(JSON.parse(host.storage.get(accountKey(acct.id))!).batch, "the batch is left as it was");
});
