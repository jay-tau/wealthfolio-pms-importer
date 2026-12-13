// Round 1 of the step 7 review (Codex and agy), one test per finding's path, against the fake host
// as it models Wealthfolio v3.13.1. Made-up values only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, digestOf, fifoReplay, parseRecord, serializeRecord } from "../src/core/index.ts";
import { Fraction } from "../src/core/fraction.ts";
import { Decimal } from "../src/wealthspectrum/decimal.ts";
import { FakeHost, manualClock } from "../src/host/fake.ts";
import {
  type ImportRow, type ListingOption, HOLDINGS_POLL_MS, canonical, HOLDINGS_TIMEOUT_MS, HOLDINGS_VERIFIABLE, IMPORT_SETTLED_MS, INDEX_KEY, KeyedQueue, accountChoices, changeBlock,
  confirmListing, createAccount, evaluateDrop, findAccount, firstRunState, forgetAccount, holdingsMatch, holdingsVerifiable, importDrop, listMappings,
  listingKey, listingOwnerKey, rankResults, readListing, recordAssetIdHeld, releaseBatch, rememberedAccount, serializeListing, suggestListings,
} from "../src/host/index.ts";
import { csvDrop } from "./support/csv-drop.ts";
import { ETF, IND, POW, TEX, TZ, type World, answerFirstRun, restart, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S02 = ["s02-overlap/transaction-statement.csv", "s02-overlap/bank-book.csv", "s02-overlap/open-lots.csv", "s02-overlap/capital-gain-loss.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];
const D = Decimal.parse;
const EXIND = { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" };
const recordOf = (w: World, accountId: string) => {
  const t = w.host.storage.get(accountKey(accountId));
  return t === undefined ? undefined : (JSON.parse(t) as { to: string | null; batch?: unknown; generation: string });
};
async function inception() {
  const w = world();
  return { w, accountId: await answerFirstRun(w, statementOf(S01)) };
}
async function afterS01() {
  const { w, accountId } = await inception();
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  return { w, accountId };
}

// ---------------------------------------------------------------------------------------------------
// Codex 1, agy 3: the zone right before import (the call sweep is in host-protocol.test.ts)

test("review: a zone change during checkImport sends nothing", async () => {
  const { w, accountId } = await inception();
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "after") w.host.timezoneSetting = "UTC";
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "timezone-changed" && o.batchOpen === true);
  assert.equal(w.host.addonRows(accountId).length, 0, "no row written");
  assert.ok(!w.host.calls.includes("importActivities"));
});

// ---------------------------------------------------------------------------------------------------
// Codex 2: Forget can only prove absence for a listed, active, unarchived account

test("review: Forget refuses an archived, inactive or unlisted account, whose activities Wealthfolio may not list", async () => {
  for (const change of ["archived", "inactive", "gone"] as const) {
    const { w, accountId } = await afterS01();
    const a = w.host.accounts.find((x) => x.id === accountId)!;
    if (change === "archived") a.isArchived = true;
    if (change === "inactive") a.isActive = false;
    if (change === "gone") w.host.accounts = w.host.accounts.filter((x) => x !== a);
    if (change === "archived") assert.deepEqual(await w.host.listActivities(accountId), [], "3.13.1 lists none of an archived account's activities");
    const before = w.host.snapshot();
    assert.deepEqual(await forgetAccount(w.deps, accountId), { kind: "account-hidden" }, change);
    assert.equal(w.host.snapshot(), before, `${change}: nothing deleted`);
  }
});

test("review: an activity list with a null in it is a host error, never 'no add-on activity left'", async () => {
  const { w, accountId } = await afterS01();
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  w.host.listActivities = async () => [null] as never;
  const o = await forgetAccount(w.deps, accountId);
  assert.ok(o.kind === "failed" && o.error.code === "activity-malformed");
  assert.ok(w.host.storage.has(accountKey(accountId)));
});

// ---------------------------------------------------------------------------------------------------
// Codex 3, agy 11: ownership across ISINs under one lock

test("review: two ISINs confirming one listing at once: one wins, the other is told it's taken", async () => {
  const w = world();
  w.host.loadExchangeTable = async () => ({ date: "2026-12-12", listings: {} });
  const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
  const option = s.options.find((item) => item.listing?.symbol === "EXIND")!;
  const [a, b] = await Promise.all([confirmListing(w.host, w.deps.locks, IND, option), confirmListing(w.host, w.deps.locks, POW, { ...option, blocked: [] })]);
  assert.deepEqual([a.ok, b.ok ? "ok" : b.reason], [true, "listing-taken"]);
  assert.equal(w.host.storage.get(listingOwnerKey("XNSE", "EXIND")), IND);
  assert.equal(w.host.storage.has(listingKey(POW)), false);
});

// ---------------------------------------------------------------------------------------------------
// Codex 4: a mapping change during the import waits for it, and is refused

test("review: a listing change during an import waits for the import, which records its own listing's asset, and is refused", async () => {
  const { w, accountId } = await inception();
  const other = { ...EXIND, symbol: "EXIND2" };
  let change: Promise<unknown> | undefined;
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "before" && !change) {
      const option: ListingOption = { result: { symbol: "EXIND2.NS", canonicalSymbol: "EXIND2", canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY" }, listing: other, blocked: [], kind: "fits" };
      change = confirmListing(w.host, w.deps.locks, IND, option);
    }
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.equal(o.kind, "imported");
  const r = await change;
  assert.deepEqual(r, { ok: false, reason: "open-batch" }, "after asset recording but before the checkpoint");
  const mapping = await readListing(w.host, IND);
  assert.equal(mapping?.symbol, "EXIND");
  assert.equal(w.host.assets.find((a) => a.id === mapping?.assetId)?.symbol, "EXIND");
  assert.equal((await evaluateDrop(w.deps, accountId, statementOf(S02))).importable, true);
});

test("review: an asset is recorded only while the mapping is the planned one", async () => {
  const host = new FakeHost();
  host.storage.set(listingKey(IND), serializeListing({ ...EXIND, symbol: "OTHER" }));
  await assert.rejects(recordAssetIdHeld(host, IND, "asset-1", EXIND), (e: unknown) => (e as { code?: string }).code === "asset-unresolved");
  assert.equal(JSON.parse(host.storage.get(listingKey(IND))!).assetId, undefined);
  host.storage.set(listingKey(IND), serializeListing(EXIND));
  assert.equal((await recordAssetIdHeld(host, IND, "asset-1", EXIND)).assetId, "asset-1");
});

// ---------------------------------------------------------------------------------------------------
// Codex 5, 6, 7, agy 1, 2: checkImport's resolutions and the payload

test("review: checkImport resolving a security to an existing asset in another currency imports nothing", async () => {
  const { w, accountId } = await inception();
  // 3.13.1 resolves EQUITY:EXIND@XNSE to this asset though it's quoted in USD.
  const usd = w.host.addAsset({ symbol: "EXIND", quoteCcy: "USD" });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "check-import-asset" && o.batchOpen === true, JSON.stringify(o));
  assert.equal(w.host.addonRows(accountId).length, 0);
  assert.ok(!w.host.calls.includes("importActivities"));
  // Fixed in Wealthfolio, the same drop recovers.
  usd.quoteCcy = "INR";
  assert.equal((await importDrop(restart(w).deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
});

test("review: checkImport resolving one security's rows to two assets, or to another ISIN's asset, imports nothing", async () => {
  {
    const { w, accountId } = await inception();
    const a = w.host.addAsset({ symbol: "EXIND" });
    const b = w.host.addAsset({ symbol: "EXIND", name: "twin" });
    let n = 0;
    w.host.tamperCheck = (rows) => rows.map((r) => (r.symbol === "EXIND" ? { ...r, assetId: ++n === 1 ? a.id : b.id } : r));
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", JSON.stringify(o));
    assert.equal(w.host.addonRows(accountId).length, 0);
  }
  {
    // An asset that is EXIND's listing, but that another ISIN's mapping records (one this drop
    // doesn't trade or hold, so the evaluation never reads it): checkImport resolves EXIND to it.
    const { w, accountId } = await inception();
    const theirs = w.host.addAsset({ symbol: "EXIND" });
    w.host.storage.set(listingKey(TEX), serializeListing({ ...EXIND, symbol: "EXTEX", assetId: theirs.id }));
    w.host.storage.set(`asset:${Buffer.from(theirs.id).toString("hex")}`, TEX);
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", JSON.stringify(o).slice(0, 300));
    assert.equal(w.host.addonRows(accountId).length, 0);
  }
});

test("review: a draft flag, forceImport, comment or quote currency from checkImport never reaches import; reordered metadata is no change", async () => {
  const { w, accountId } = await inception();
  w.host.tamperCheck = (rows) => rows.map((r) => ({
    ...r, isDraft: true, forceImport: true, comment: "changed", quoteCcy: "USD", fxRate: 2, quantity: 1, amount: 1,
    ...(r.metadata ? { metadata: Object.fromEntries(Object.entries(r.metadata as object).reverse()) } : {}),
  }));
  let sent: ImportRow[] = [];
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "before") sent = e.args[0] as ImportRow[];
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.equal(o.kind, "imported", JSON.stringify(o));
  assert.ok(sent.length === 20 && sent.every((r) => r.isDraft === false && !("forceImport" in r) && (r.comment as string) !== "changed" && (r.quoteCcy === undefined || r.quoteCcy === "INR")));
  assert.ok(w.host.addonRows(accountId).every((r) => r.status === "POSTED"));
});

test("review: the fake stores a draft as DRAFT and lets forceImport past the duplicate check, as 3.13.1 does", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  const row = (id: string, over: Partial<ImportRow> = {}) => ({
    accountId: a.id, activityType: "DEPOSIT", symbol: "", amount: "-10.50", fee: "0", tax: "0", currency: "INR", date: "2026-11-16T09:00:01+05:30",
    comment: "WealthSpectrum import", sourceRecordId: id, isDraft: false, isValid: true, ...over,
  }) as ImportRow;
  await host.importActivities([row("ws1:a", { isDraft: true } as unknown as Partial<ImportRow>)]);
  assert.equal(host.rows[0].status, "DRAFT");
  assert.equal(host.rows[0].amount, "10.50", "the sign dropped, the scale kept");
  const again = await host.importActivities([row("ws1:a"), row("ws1:a", { forceImport: true } as Partial<ImportRow>)]);
  assert.deepEqual([again.summary?.imported, again.summary?.duplicates], [1, 1]);
});

test("review: recovered rows of a partly stored security go out with its stored asset; checkImport moving them elsewhere is a change", async () => {
  const { w, accountId } = await inception();
  // The import stores 16/11's rows only, then stops: EXIND's 16/11 buy is stored, its 17/11 buy isn't.
  let crashed = false;
  w.host.hooks.push((e) => {
    if (e.name !== "importActivities" || crashed) return;
    const rows = e.args[0] as { date: string }[];
    if (e.phase === "before") rows.splice(0, rows.length, ...rows.filter((r) => r.date.startsWith("2026-11-16")));
    else {
      crashed = true;
      throw new Error("crash");
    }
  });
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.hooks = [];
  const exind = w.host.assets.find((a) => a.symbol === "EXIND")!;
  // The crash came before import's reply: that submission is uncertain, so its missing rows wait.
  w.clock.advance(IMPORT_SETTLED_MS);
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const missing = screen.analysis!.toSend.map((i) => screen.analysis!.plan[i].row).filter((r) => r.symbol === "EXIND");
  assert.ok(missing.length > 0 && missing.every((r) => r.assetId === exind.id), "sent with the stored trades' asset");
  const twin = w.host.addAsset({ symbol: "EXIND", name: "twin" });
  w.host.tamperCheck = (rows) => rows.map((r) => (r.symbol === "EXIND" ? { ...r, assetId: twin.id } : r));
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && o.error.code === "check-import-changed", JSON.stringify(o));
});

// ---------------------------------------------------------------------------------------------------
// Codex 8: foreign rows in the read-back

test("review: a manual activity added before the final read-back isn't published into history", async () => {
  const { w, accountId } = await afterS01();
  let lists = 0;
  w.host.hooks.push((e) => {
    // The screen's read, the rerun's, the check before submitting, then the read-back after import.
    if (e.name === "listActivities" && e.phase === "before" && ++lists === 4) w.host.addForeignRow(accountId, { status: "DRAFT" });
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  assert.ok(o.kind === "failed" && o.error.code === "foreign-activity" && o.batchOpen === true, JSON.stringify(o));
  assert.equal(recordOf(w, accountId)!.to, "2026-11-19", "not published");
});

// ---------------------------------------------------------------------------------------------------
// Codex 9: mappings referenced by open batches, archived accounts, and releasing a batch

test("review: no mapping changes while any batch is open or an account with a record is archived; a batch that wrote nothing can be released", async () => {
  const { w, accountId } = await inception();
  // checkImport fails: the batch is staged, never handed to import.
  const failCheck = (h: FakeHost) => h.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "before") throw new Error("unreachable");
  });
  failCheck(w.host);
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.batchOpen === true);
  w.host.hooks = [];
  const mapping = (await readListing(w.host, POW))!;
  assert.equal(await changeBlock(w.host, mapping), "open-batch");
  // Released: it wrote no row; before the first checkpoint the record goes with it.
  assert.deepEqual(await releaseBatch(w.deps, accountId), { kind: "released" });
  assert.equal(recordOf(w, accountId), undefined);
  assert.equal(await changeBlock(w.host, mapping), undefined);
  // After a checkpoint, a released batch leaves the record without it.
  {
    const c = await afterS01();
    failCheck(c.w.host);
    await importDrop(c.w.deps, await evaluateDrop(c.w.deps, c.accountId, statementOf(S03)));
    c.w.host.hooks = [];
    assert.ok(recordOf(c.w, c.accountId)!.batch);
    assert.deepEqual(await releaseBatch(c.w.deps, c.accountId), { kind: "released" });
    assert.deepEqual([recordOf(c.w, c.accountId)!.to, recordOf(c.w, c.accountId)!.batch], ["2026-11-19", undefined]);
    // Archived, an account with a record can't show it holds none of this listing's trades.
    c.w.host.accounts.find((a) => a.id === c.accountId)!.isArchived = true;
    assert.equal(await changeBlock(c.w.host, { ...(await readListing(c.w.host, TEX)) ?? { ...EXIND, symbol: "EXTEX" } }), "unprovable");
    assert.deepEqual(await releaseBatch(c.w.deps, c.accountId), { kind: "nothing" });
  }
  // A batch that wrote rows can't be released.
  const short = await (async () => {
    w.host.importMode = "short";
    const r = await importDrop(restart(w).deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    w.host.importMode = "normal";
    return r;
  })();
  assert.ok(short.kind === "failed" && short.batchOpen === true);
  // Handed to import, it's never released: only the same drop recovers it.
  assert.deepEqual(await releaseBatch(w.deps, accountId), { kind: "submitted" });
  // Without the mark (as a record from before it), the rows it wrote still keep it.
  const marked = parseRecord(w.host.storage.get(accountKey(accountId))!)!;
  w.host.storage.set(accountKey(accountId), serializeRecord({ ...marked, batch: { from: marked.batch!.from, to: marked.batch!.to, planHash: marked.batch!.planHash } }));
  assert.deepEqual(await releaseBatch(w.deps, accountId), { kind: "rows-written", count: 19 });
  assert.deepEqual(await releaseBatch(w.deps, "acct-none"), { kind: "nothing" });
});

test("review: an asset whose profile comes back null or as another asset counts as the listing's", async () => {
  const w = world();
  const acct = w.host.addAccount();
  const rec: AccountRecord = { fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: "b".repeat(64), intervalDates: [] };
  w.host.storage.set(accountKey(acct.id), serializeRecord(rec));
  w.host.addForeignRow(acct.id, { activityType: "BUY", assetId: "odd", sourceRecordId: `addon:pms-importer:ws1:${"1".repeat(64)}` });
  for (const profile of [null, 5, { id: "other" }]) {
    w.host.assetProfile = async () => profile as never;
    assert.equal(await changeBlock(w.host, EXIND), "imported", JSON.stringify(profile));
  }
});

// ---------------------------------------------------------------------------------------------------
// Codex 10: one validator for listings, owners as ISINs

test("review: a stored foreign exchange, USD or non-equity mapping, or one with untidy fields, is never read as a listing", async () => {
  const host = new FakeHost();
  for (const bad of [{ ...EXIND, exchangeMic: "XNYS" }, { ...EXIND, quoteCcy: "USD" }, { ...EXIND, instrumentType: "BOND" }, { ...EXIND, symbol: " EXIND" }, { ...EXIND, providerId: " " }]) {
    host.storage.set(listingKey(IND), serializeListing(bad));
    await assert.rejects(readListing(host, IND), (e: unknown) => (e as { code?: string }).code === "listing-malformed", JSON.stringify(bad));
  }
  // A search result with untidy or unsupported fields can't be confirmed.
  const r = (over: object) => ({ symbol: "X.NS", canonicalSymbol: "X", canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", ...over });
  const ranked = await rankResults(host, IND, [r({ canonicalSymbol: " X" }), r({ quoteType: "BOND" }), r({ currency: "INR " })]);
  // The BOND listing is on XNSE in INR, so it's ranked first, but can't be confirmed.
  assert.deepEqual(ranked.options.map((o) => o.blocked), [["unsupported-type"], ["no-canonical"], ["no-canonical"]]);
  // An owner key that doesn't name an ISIN isn't believed.
  host.storage.set(listingKey(IND), serializeListing(EXIND));
  host.storage.set(listingOwnerKey("XNSE", "EXIND"), "not an isin");
  assert.equal((await rankResults(host, POW, [r({ canonicalSymbol: "EXIND" })])).options[0].blocked.length, 0);
});

// ---------------------------------------------------------------------------------------------------
// Codex 11, 26, agy 10: the wait, with a clock that moves only when told

async function manualWorld() {
  const w = world();
  const clock = manualClock(Date.parse("2027-06-01T00:00:00Z"));
  w.host.now = () => clock.now();
  const deps = { ...w.deps, clock };
  const accountId = await answerFirstRun(w, statementOf(S01));
  return { w, deps, clock, accountId };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

test("review: a completion event prompts a read before the next poll", { timeout: 15_000 }, async () => {
  const { w, deps, clock, accountId } = await manualWorld();
  w.host.autoRecalculate = false;
  const run = importDrop(deps, await evaluateDrop(deps, accountId, statementOf(S01)));
  for (let i = 0; i < 20 && !w.host.calls.includes("holdings"); i++) await settle();
  await settle();
  const reads = w.host.calls.filter((c) => c === "holdings").length;
  assert.equal(reads, 1, "the first read, stale");
  w.host.recalculate(accountId);
  w.host.emitComplete();
  for (let i = 0; i < 20; i++) await settle();
  const o = await Promise.race([run, settle().then(() => "pending")]);
  assert.ok(typeof o === "object" && o.kind === "imported", "done without the clock moving");
  assert.equal(clock.sleepers(), 0, "no timer left behind");
  assert.equal(w.host.subscribers(), 0);
});

test("review: a holdings read that never returns doesn't hold the lock past an error event, or past the deadline", { timeout: 15_000 }, async () => {
  for (const ending of ["error", "deadline"] as const) {
    const { w, deps, clock, accountId } = await manualWorld();
    w.host.hooks.push((e) => (e.name === "holdings" && e.phase === "before" ? new Promise(() => {}) : undefined));
    const run = importDrop(deps, await evaluateDrop(deps, accountId, statementOf(S01)));
    for (let i = 0; i < 40 && !w.host.calls.includes("holdings"); i++) await settle();
    if (ending === "error") w.host.emitError();
    else clock.advance(HOLDINGS_TIMEOUT_MS);
    const o = await run;
    assert.ok(o.kind === "failed" && o.error.code === (ending === "error" ? "recalculation-error" : "holdings-timeout"), JSON.stringify(o));
    assert.equal(clock.sleepers(), 0);
    // The lock is free: Forget gets its turn. The import answered, so its submission settled and
    // nothing of it can still land: no wait.
    w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
    assert.equal((await forgetAccount(deps, accountId)).kind, "forgotten");
  }
});

test("review: a matching reply that arrives after the deadline isn't accepted", { timeout: 15_000 }, async () => {
  const { w, deps, clock, accountId } = await manualWorld();
  w.host.hooks.push(async (e) => {
    if (e.name === "holdings" && e.phase === "after") clock.advance(HOLDINGS_TIMEOUT_MS + 1);
  });
  const o = await importDrop(deps, await evaluateDrop(deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.error.code === "holdings-timeout", JSON.stringify(o));
  assert.ok(recordOf(w, accountId)!.batch, "not published");
});

test("review: polls stop at the deadline exactly, never sleeping past it", { timeout: 15_000 }, async () => {
  const { w, deps, clock, accountId } = await manualWorld();
  w.host.autoRecalculate = false;
  const start = clock.now();
  const run = importDrop(deps, await evaluateDrop(deps, accountId, statementOf(S01)));
  for (let i = 0; i < 40 && !w.host.calls.includes("holdings"); i++) await settle();
  let reads = 0;
  for (let t = 0; t < HOLDINGS_TIMEOUT_MS / HOLDINGS_POLL_MS + 5; t++) {
    await settle();
    clock.advance(HOLDINGS_POLL_MS);
    await settle();
    reads = w.host.calls.filter((c) => c === "holdings").length;
  }
  const o = await run;
  assert.ok(o.kind === "failed" && o.error.code === "holdings-timeout");
  assert.equal(reads, HOLDINGS_TIMEOUT_MS / HOLDINGS_POLL_MS, "one read per poll up to the deadline");
  assert.ok(clock.now() - start >= HOLDINGS_TIMEOUT_MS);
  assert.equal(clock.sleepers(), 0);
});

test("review: a subscription that registers and then fails: a restart drops its listener, and the same drop recovers", async () => {
  const { w, accountId } = await inception();
  w.host.hooks.push((e) => {
    if (e.name === "onUpdateComplete" && e.phase === "after") throw new Error("crash");
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(o.kind === "failed" && o.batchOpen === true);
  assert.equal(w.host.subscribers(), 1, "the listener registered before the failure");
  w.host.hooks = [];
  const r = restart(w);
  assert.equal(r.host.subscribers(), 0);
  assert.equal((await importDrop(r.deps, await evaluateDrop(r.deps, accountId, statementOf(S01)))).kind, "imported");
});

// ---------------------------------------------------------------------------------------------------
// Codex 12, agy 4: the holdings comparison

test("review: holdings: an unexpected tiny or negative position, a position without a cost, and foreign cash all mismatch", () => {
  const expected = { cash: D("100"), securities: new Map([["a", { quantity: D("1"), cost: Fraction.from(D("10")) }]]) };
  const cash = (over: object = {}) => ({ holdingType: "cash", instrument: { id: "cash:INR", currency: "INR" }, localCurrency: "INR", quantity: 100, ...over });
  const sec = (id: string, quantity: number, cost?: number) => ({ holdingType: "security", instrument: { id }, quantity, ...(cost === undefined ? {} : { costBasis: { local: cost } }) });
  assert.ok(holdingsMatch([cash(), sec("a", 1, 10)], expected));
  assert.ok(!holdingsMatch([cash(), sec("a", 1, 10), sec("b", 0.00001, 1000)], expected), "a tiny unexpected position");
  assert.ok(!holdingsMatch([cash(), sec("a", 1, 10), sec("b", -0.5, 5)], expected), "a negative unexpected position");
  assert.ok(holdingsMatch([cash(), sec("a", 1, 10), sec("b", 0, 0)], expected), "a closed one");
  assert.ok(!holdingsMatch([cash(), sec("a", 1)], expected), "no cost basis");
  assert.ok(!holdingsMatch([cash({ instrument: { id: "cash:USD", currency: "USD" }, localCurrency: "INR" }), sec("a", 1, 10)], expected), "USD cash, INR local");
  assert.ok(holdingsMatch([cash({ instrument: { id: "cash:INR" } }), sec("a", 1, 10)], expected), "no instrument currency: the local one");
});

// ---------------------------------------------------------------------------------------------------
// Codex 13: values the floats can't verify

test("review: holdings at or past 2^40 can't be verified to ₹0.0001: refused before anything is staged", async () => {
  const lot = (q: string, cost: string) => ({ holding: IND, recordId: "r", origin: "rebuilt" as const, seq: 0, buyDate: "2026-11-16", quantity: D(q), cost: Fraction.from(D(cost)) });
  const fifo = (cash: string, lots: ReturnType<typeof lot>[]) => ({ lots, disposals: [], oversold: [], malformed: [], cash: D(cash) });
  const under = HOLDINGS_VERIFIABLE.sub(D("0.0001")).toString();
  assert.ok(holdingsVerifiable(fifo(under, [lot("1", under)])));
  assert.ok(holdingsVerifiable(fifo(`-${under}`, [])));
  assert.ok(!holdingsVerifiable(fifo(HOLDINGS_VERIFIABLE.toString(), [])));
  assert.ok(!holdingsVerifiable(fifo("0", [lot("1", HOLDINGS_VERIFIABLE.toString())])));
  assert.ok(!holdingsVerifiable(fifo("0", [lot(HOLDINGS_VERIFIABLE.toString(), "1")])));
  // A drop the parser reads, a buy of ₹2 lakh crore: the screen refuses it, and nothing is staged.
  const w = world();
  const st = csvDrop({
    from: "2026-11-16", to: "2026-11-16", trades: [{ date: "2026-11-16", price: "2000000000000" }],
    rows: [{ kind: "dep", date: "2026-11-16", amount: "2000000000100", balance: "2000000000100" }, { kind: "buy", date: "2026-11-16", amount: "2000000000000", balance: "100" }],
  });
  const accountId = await answerFirstRun(w, st);
  const e = await evaluateDrop(w.deps, accountId, st);
  assert.equal(e.report.importable, true, "the checks themselves pass");
  assert.ok(!holdingsVerifiable(fifoReplay(e.analysis!.replay)));
  assert.deepEqual(e.blockers.map((b) => b.code), ["holdings-unverifiable"]);
  const before = w.host.snapshot();
  assert.equal((await importDrop(w.deps, e)).kind, "refused");
  assert.equal(w.host.snapshot(), before);
});

// ---------------------------------------------------------------------------------------------------
// Codex 14: future-dated activities

test("review: an activity dated after today in Wealthfolio's zone is refused before anything is staged; its holdings wouldn't count it", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  // Today is 17/11 in Kolkata: s01's rows of 18/11 and 19/11 are in the future.
  w.clock.advance(Date.parse("2026-11-17T12:00:00Z") - w.clock.now());
  const e = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.equal(e.today, "2026-11-17");
  const future = e.blockers.find((b) => b.code === "future-dated")!;
  assert.equal(future.recordIds!.length, e.analysis!.plan.filter((p) => p.localDate > "2026-11-17").length);
  const before = w.host.snapshot();
  assert.equal((await importDrop(w.deps, e)).kind, "refused");
  assert.equal(w.host.snapshot(), before);
  // The fake's holdings read the same day: a deposit dated tomorrow doesn't count yet.
  const h = new FakeHost();
  const acct = h.addAccount();
  h.now = () => Date.parse("2026-11-16T12:00:00Z");
  h.timezoneSetting = TZ;
  h.addForeignRow(acct.id, { date: "2026-11-16T03:30:00+00:00", amount: "5" });
  h.addForeignRow(acct.id, { date: "2026-11-17T03:30:00+00:00", amount: "7" });
  h.recalculate(acct.id);
  assert.deepEqual((await h.holdings(acct.id)).map((x) => x.quantity), [5]);
});

// ---------------------------------------------------------------------------------------------------
// Codex 16: early refusals before unrelated reads

test("review: the period, an unreadable record and an unfinished Forget are refused even when reading activities would fail", async () => {
  const { w, accountId } = await afterS01();
  w.host.listActivities = async () => {
    throw new Error("unreadable");
  };
  w.host.listAccounts = async () => {
    throw new Error("unreadable");
  };
  const st = statementOf(S03);
  const period = await evaluateDrop(w.deps, accountId, { ...st, period: { from: "1989-12-30", to: st.period.to } });
  assert.deepEqual(period.analysis!.refusals.map((r) => r.code), ["period-out-of-range"]);
  const text = w.host.storage.get(accountKey(accountId))!;
  w.host.storage.set(accountKey(accountId), text.replace(/}$/, ',"forgetting":true}'));
  assert.deepEqual((await evaluateDrop(w.deps, accountId, st)).analysis!.refusals.map((r) => r.code), ["forgetting"]);
  w.host.storage.set(accountKey(accountId), text.replace(/"digest":"[0-9a-f]+"/, '"digest":"short"'));
  assert.deepEqual((await evaluateDrop(w.deps, accountId, st)).analysis!.refusals.map((r) => r.code), ["generation"]);
});

// ---------------------------------------------------------------------------------------------------
// Codex 17: a malformed record goes the exact-text way through Forget

test("review: Forget of a record in a state the add-on never writes deletes only that record", async () => {
  const { w, accountId } = await afterS01();
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  const text = w.host.storage.get(accountKey(accountId))!.replace(/"fingerprint":"[0-9a-f]+"/, '"fingerprint":"f"');
  w.host.storage.set(accountKey(accountId), text);
  const keys = [...w.host.storage.keys()].filter((k) => k.startsWith("interval:"));
  assert.equal((await forgetAccount(w.deps, accountId)).kind, "import-pending", "unreadable: it waits");
  w.clock.advance(600_000);
  assert.deepEqual(await forgetAccount(w.deps, accountId), { kind: "forgotten" });
  assert.equal(w.host.storage.has(accountKey(accountId)), false);
  assert.ok(keys.every((k) => w.host.storage.has(k)), "its claimed keys aren't trusted: left, unread");
});

// ---------------------------------------------------------------------------------------------------
// Codex 18: batchOpen after a write whose reply is lost

test("review: batchOpen is read back after a write lands and its reply is lost", async () => {
  {
    const { w, accountId } = await inception();
    w.host.hooks.push((e) => {
      if (e.name === "storageSet" && e.phase === "after" && e.args[0] === accountKey(accountId)) throw new Error("lost reply");
    });
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    assert.ok(o.kind === "failed" && o.stage === "stage" && o.batchOpen === true, JSON.stringify(o));
  }
  {
    const { w, accountId } = await inception();
    let writes = 0;
    w.host.hooks.push((e) => {
      if (e.name === "storageSet" && e.phase === "after" && e.args[0] === accountKey(accountId) && ++writes === 2) throw new Error("lost reply");
    });
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    // The second write is the submitted mark: it landed, so the batch is open (and marked).
    assert.ok(o.kind === "failed" && o.stage === "import" && o.batchOpen === true, JSON.stringify(o));
    assert.ok(parseRecord(w.host.storage.get(accountKey(accountId))!)!.batch!.submittedAt !== undefined, "marked");
  }
  {
    const { w, accountId } = await inception();
    let writes = 0;
    w.host.hooks.push((e) => {
      // Staged, marked, settled, then the checkpoint.
      if (e.name === "storageSet" && e.phase === "after" && e.args[0] === accountKey(accountId) && ++writes === 4) throw new Error("lost reply");
    });
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    assert.ok(o.kind === "failed" && o.stage === "publish" && o.batchOpen === false, JSON.stringify(o));
    assert.equal(recordOf(w, accountId)!.to, "2026-11-19", "published");
  }
  {
    const { w, accountId } = await inception();
    let reads = 0;
    w.host.hooks.push((e) => {
      if (e.name === "importActivities" && e.phase === "before") throw new Error("crash");
      if (e.name === "storageGet" && e.phase === "before" && e.args[0] === accountKey(accountId) && w.host.calls.includes("importActivities") && ++reads) throw new Error("unreadable");
    });
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    assert.ok(o.kind === "failed" && o.batchOpen === "unknown", JSON.stringify(o));
  }
});

// ---------------------------------------------------------------------------------------------------
// Codex 19, 20, 21: account IDs, the remembered account, an uncertain create

test("review: an account with an empty, unsafe or too long ID, or no name, is never offered or found", async () => {
  const host = new FakeHost();
  for (const over of [{ id: "" }, { id: "a b" }, { id: "x".repeat(44) }, { id: "a:b" }, { name: 5 as unknown as string }]) host.addAccount(over);
  const ok = host.addAccount({ id: "x".repeat(43) });
  const c = await accountChoices(host, "f".repeat(64));
  assert.deepEqual(c.offered.map((o) => o.account.id), [ok.id]);
  assert.ok(c.notOffered.every((n) => n.reason === "unreadable-account"));
  for (const id of ["", "a b", "x".repeat(44)]) await assert.rejects(findAccount(host, id), (e: unknown) => (e as { code?: string }).code === "account-malformed");
  // An ID no key can carry is refused before the list is even read.
  const calls = host.calls.length;
  await assert.rejects(findAccount(host, "not listed?"), (e: unknown) => (e as { code?: string }).code === "account-malformed");
  assert.equal(host.calls.length, calls);
});

test("review: one account Wealthfolio returns malformed doesn't stop the picker", async () => {
  const host = new FakeHost();
  host.addAccount({ name: "Broken", meta: "{" });
  host.addAccount({ name: "Flags", isActive: "yes" as unknown as boolean });
  host.addAccount({ name: "Fine" });
  const c = await accountChoices(host, "f".repeat(64));
  assert.deepEqual(c.offered.map((o) => o.account.name), ["Fine"]);
  // An entry whose flags aren't booleans isn't an account the add-on can use: counted only.
  assert.deepEqual(c.notOffered.map((o) => [o.account.name, o.reason]), [["Broken", "account-rules"]]);
  assert.equal(c.unreadable, 1);
});

test("review: two clients pick one empty account; once one imports, the other is asked again", async () => {
  const w = world();
  const s01 = statementOf(S01);
  const other = statementOf(["s05-refusals/client-code/transaction-statement.csv", "s05-refusals/client-code/bank-book.csv", "s05-refusals/client-code/open-lots.csv", "s05-refusals/client-code/capital-gain-loss.csv"]);
  const accountId = await answerFirstRun(w, s01);
  const theirs = await firstRunState(w.deps, other);
  const { chooseAccount } = await import("../src/host/index.ts");
  assert.equal((await chooseAccount(w.host, w.deps.locks, theirs.fingerprint, accountId)).ok, true);
  assert.equal((await rememberedAccount(w.host, theirs.fingerprint))?.id, accountId);
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, s01))).kind, "imported");
  assert.equal(await rememberedAccount(w.host, theirs.fingerprint), undefined, "now another client's");
  const again = await firstRunState(w.deps, other);
  assert.ok(again.accountQuestion && !again.done);
});

test("review: a create whose choice can't be saved is retried once, then reported with the account to pick", async () => {
  for (const failures of [1, 2]) {
    const host = new FakeHost();
    let n = 0;
    host.hooks.push((e) => {
      if (e.name === "storageSet" && e.phase === "before" && String(e.args[0]).startsWith("client:") && n++ < failures) throw new Error("refused");
    });
    const r = await createAccount(host, new KeyedQueue(), "f".repeat(64), "PMS");
    if (failures === 1) assert.ok(r.ok);
    else {
      assert.ok(!r.ok && r.reason === "not-remembered");
      assert.equal(host.accounts.length, 1);
      const c = await accountChoices(host, "f".repeat(64));
      assert.deepEqual(c.offered.map((o) => o.account.id), [r.account.id], "listed as an empty account to pick");
    }
  }
});

// ---------------------------------------------------------------------------------------------------
// Codex 25, agy 5: ranking

test("review: ranking puts XNSE INR first (an XNSE USD result ranked first isn't), and an existing asset of unknown class isn't preselected", async () => {
  const host = new FakeHost();
  const r = (over: object) => ({ symbol: "X.NS", canonicalSymbol: "X", canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", ...over });
  const s = await rankResults(host, IND, [r({ canonicalSymbol: "XUSD", currency: "USD" }), r({})]);
  assert.deepEqual(s.options.map((o) => o.listing?.symbol), ["X", "XUSD"]);
  assert.equal(s.preselected, undefined);
  // 3.13.1 returns an existing ETF as EQUITY and drops the provider's ETF result: the fake does too.
  const w = world();
  w.host.addAsset({ symbol: "EXETF", name: "EXAMPLE NIFTY ETF" });
  const etf = await suggestListings(w.host, ETF);
  const existing = etf.options.find((o) => o.result.isExisting)!;
  assert.equal(existing.result.quoteType, "EQUITY");
  assert.equal(existing.kind, "unknown");
  assert.equal(etf.options.filter((o) => o.listing?.symbol === "EXETF").length, 1, "the provider's result is gone");
  assert.equal(etf.preselected, undefined, "nothing preselected: the user checks the name");
});

// ---------------------------------------------------------------------------------------------------
// Codex 27, 28: step 1's comparison

test("review: step 1 refreshes when the record is recreated under another generation, a listing's provider fields change, or the report alone changes", async () => {
  {
    const { w, accountId } = await inception();
    w.host.importMode = "reject";
    await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    w.host.importMode = "normal";
    const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
    const text = w.host.storage.get(accountKey(accountId))!;
    // A generation of the same length: the plan, its sizes and its analysis are all the same; only
    // the record differs.
    const gen = JSON.parse(text).generation as string;
    const other = gen.replace(/.$/, (c) => (c === "9" ? "8" : "9"));
    w.host.storage.set(accountKey(accountId), text.replace(`"generation":"${gen}"`, `"generation":"${other}"`));
    const fresh = await evaluateDrop(w.deps, accountId, statementOf(S01));
    assert.equal(canonical(fresh.analysis), canonical(screen.analysis), "the analysis alone doesn't show it");
    assert.equal((await importDrop(w.deps, screen)).kind, "changed", "a same-plan batch under another generation");
  }
  {
    const { w, accountId } = await afterS01();
    const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
    const pow = JSON.parse(w.host.storage.get(listingKey(POW))!);
    w.host.storage.set(listingKey(POW), serializeListing({ ...pow, providerSymbol: "OTHER.NS" }));
    assert.equal((await importDrop(w.deps, screen)).kind, "changed", "a provider field");
  }
  {
    const { w, accountId } = await inception();
    const st = statementOf(S01);
    const screen = await evaluateDrop(w.deps, accountId, st);
    // The statement object changes under the screen: without its Capital Register, C10 doesn't apply.
    (st as { capitalFlows?: unknown }).capitalFlows = undefined;
    const fresh = await evaluateDrop(w.deps, accountId, st);
    assert.notEqual(fresh.report.checks.find((c) => c.check === "C10")!.status, screen.report.checks.find((c) => c.check === "C10")!.status);
    assert.equal((await importDrop(w.deps, screen)).kind, "changed");
  }
});

// ---------------------------------------------------------------------------------------------------
// Codex 29: the index of mapped ISINs

test("review: every confirmed ISIN is in the index, written before its mapping, and listed for the settings panel", async () => {
  const w = world();
  await answerFirstRun(w, statementOf(S01));
  assert.deepEqual(JSON.parse(w.host.storage.get(INDEX_KEY)!), [IND, POW, ETF].sort());
  assert.deepEqual((await listMappings(w.host)).map((m) => [m.isin, m.listing.symbol]), [[IND, "EXIND"], [POW, "EXPOW"], [ETF, "EXETF"]].sort());
  // The index first: a crash after it leaves an ISIN without a mapping, left out of the list.
  const host = new FakeHost();
  host.loadExchangeTable = w.host.loadExchangeTable;
  host.tickers = w.host.tickers;
  host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "before" && String(e.args[0]).startsWith("listing:")) throw new Error("crash");
  });
  const s = await suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD");
  await assert.rejects(confirmListing(host, new KeyedQueue(), IND, s.options[s.preselected!]));
  assert.deepEqual(JSON.parse(host.storage.get(INDEX_KEY)!), [IND]);
  assert.deepEqual(await listMappings(host), []);
  host.storage.set(INDEX_KEY, '["INE000X01014","INE000X01014"]');
  await assert.rejects(listMappings(host), (e: unknown) => (e as { code?: string }).code === "listing-malformed");
});

// ---------------------------------------------------------------------------------------------------
// agy 7: a recovered asset another ISIN owns, and one asset under two listings

test("review: a recovered asset owned by another ISIN is refused before anything is staged", async () => {
  const { w, accountId } = await inception();
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "after") throw new Error("crash");
  });
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.hooks = [];
  const exind = w.host.assets.find((a) => a.symbol === "EXIND")!;
  const pow = JSON.parse(w.host.storage.get(listingKey(POW))!);
  w.host.storage.set(listingKey(POW), serializeListing({ ...pow, assetId: exind.id }));
  w.host.storage.set(`asset:${Buffer.from(exind.id).toString("hex")}`, POW);
  const e = await evaluateDrop(restart(w).deps, accountId, statementOf(S01));
  assert.ok(e.blockers.some((b) => b.code === "asset-taken" && b.security === e.isins.indexOf(IND)), JSON.stringify(e.blockers));
  assert.equal(e.importable, false);
});

test("review: the digest of no rows stays the empty one", () => assert.equal(digestOf([], null).length, 64));

test("review: a record with no checkpoint and no batch isn't one the add-on writes, even with the empty digest", async () => {
  const host = new FakeHost();
  const acct = host.addAccount();
  const rec: AccountRecord = { fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: null, digest: digestOf([], null), intervalDates: [] };
  host.storage.set(accountKey(acct.id), serializeRecord(rec));
  const { readRecord } = await import("../src/host/index.ts");
  assert.equal((await readRecord(host, acct.id)).kind, "unreadable");
});

test("review: every host refusal has a fixed text with no figure", async () => {
  const { BLOCKER_TEXTS } = await import("../src/host/index.ts");
  assert.equal(BLOCKER_TEXTS["holdings-unverifiable"], "This drop's values are too large for Wealthfolio's holdings to be checked to the paisa");
  for (const t of Object.values(BLOCKER_TEXTS)) assert.ok(!/\d/.test(t), t);
});
