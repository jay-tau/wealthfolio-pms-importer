import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { accountKey } from "../src/core/index.ts";
import {
  assetIssue, changeBlock, confirmListing, evaluateDrop, importDrop, listMappings, listingKey, listingNameKey, listingOwnerKey, readListing, readMappingDetails, readMappingStatuses,
  readRecord, readSettingsAccounts, sameListing, searchListings, serializeListing, suggestListings, writeRecord,
} from "../src/host/index.ts";
import { ETF, IND, POW, TEX, answerFirstRun, drop, statementOf, world } from "./support/host-world.ts";

const inception = () => statementOf(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal"]
  .map((name) => `s01-inception/${name}.csv`));
const nextDrop = () => statementOf(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"]
  .map((name) => `s03-next-day/${name}.csv`));
const status = async ({ host, deps }: ReturnType<typeof world>) => {
  const proof = await readMappingStatuses(host, await listMappings(host), await readSettingsAccounts(host, deps));
  const rows = new Map(proof.rows.map((row) => [row.isin, row]));
  await readMappingDetails(host, proof.rows, (row) => rows.set(row.isin, row));
  return { ...proof, rows: [...rows.values()] };
};

test("Settings reads the 0.2.1 mapping unchanged and ignores stale or unavailable display names", async () => {
  const w = world();
  const { host, deps } = w;
  const options = await suggestListings(host, IND);
  const option = options.options.find((item) => item.listing?.symbol === "EXIND" && !item.blocked.length)!;
  const { listing } = option;
  assert.ok(listing);
  const writes = host.calls.filter((call) => call === "storageSet").length;
  assert.equal((await confirmListing(host, deps.locks, IND, option, deps)).ok, true);
  await nextTurn();
  assert.equal(host.calls.filter((call) => call === "storageSet").length - writes, 4, "index, owner, mapping, optional name");
  const saved = (await readListing(host, IND))!;
  assert.deepEqual(saved, listing);
  assert.equal(host.storage.get(listingKey(IND)), serializeListing(listing));
  const nameKey = listingNameKey(IND);
  const originalName = host.storage.get(nameKey)!;
  assert.equal((await status(w)).rows[0].name, "EXAMPLE INDUSTRIES LTD");
  assert.equal(sameListing(saved, listing), true);
  assert.equal(host.storage.get(listingOwnerKey(listing.exchangeMic, listing.symbol)), IND);

  host.addAsset({ symbol: "EXNEW", name: "EXAMPLE NEW LTD" });
  const alternative = (await searchListings(host, IND, "EXNEW")).options[0];
  assert.equal((await confirmListing(host, deps.locks, IND, alternative, deps, { mapping: listing })).ok, true);
  assert.equal((await status(w)).rows[0].name, "EXAMPLE NEW LTD");
  host.storage.set(nameKey, originalName);
  assert.equal((await status(w)).rows[0].name, undefined, "name from old listing");
  host.storage.delete(nameKey);
  assert.equal((await status(w)).rows[0].name, undefined, "an old unbound mapping without display metadata");
  host.hooks.push(({ name, phase, args }) => {
    if (name === "storageSet" && phase === "before" && args[0] === nameKey) throw new Error("name save failed");
  });
  assert.deepEqual(await confirmListing(host, deps.locks, IND, option), { ok: true, listing });
  assert.equal((await status(w)).rows[0].name, undefined);
});

test("changing only a listing's display name after evaluation and after staging keeps the import intact", async () => {
  const w = world();
  const { host, deps } = w;
  const statement = inception();
  const accountId = await answerFirstRun(w, statement);
  const screen = await evaluateDrop(deps, accountId, statement);
  assert.equal(screen.importable, true);
  const key = listingNameKey(IND);
  const [identity] = JSON.parse(host.storage.get(key)!);
  host.storage.set(key, JSON.stringify([identity, "EXAMPLE DISPLAY ONE"]));
  assert.equal((await evaluateDrop(deps, accountId, statement)).digest, screen.digest);
  let renamed = false;
  host.hooks.push(({ name, phase, args }) => {
    if (!renamed && name === "storageSet" && phase === "after" && args[0] === accountKey(accountId)) {
      const record = JSON.parse(host.storage.get(accountKey(accountId))!);
      assert.ok(record.batch && record.batch.submittedAt === undefined);
      host.storage.set(key, JSON.stringify([identity, "EXAMPLE DISPLAY TWO"]));
      renamed = true;
    }
  });
  assert.equal((await importDrop(deps, screen)).kind, "imported");
  assert.equal(renamed, true);
  assert.equal(screen.reads.has(key), false);
  const saved = await readRecord(host, accountId);
  assert.equal(saved.kind, "ok");
  assert.equal(saved.record.batch, undefined);
});

for (const beforeWrite of [true, false]) {
  test(beforeWrite ? "a deferred name save skips a listing replaced before its re-read" :
    "a stalled name write releases confirmation and cannot name a replacement listing", async () => {
    const w = world();
    const { host, deps } = w;
    const option = (await suggestListings(host, IND)).options.find((item) => item.listing?.symbol === "EXIND" && !item.blocked.length)!;
    assert.ok(option.listing);
    host.addAsset({ symbol: "EXNEW", name: "EXAMPLE NEW LTD" });
    const alternative = (await searchListings(host, IND, "EXNEW")).options[0];
    assert.ok(alternative.listing);
    const key = listingNameKey(IND);
    const mappingKey = listingKey(IND);
    const original = JSON.stringify([serializeListing(option.listing), "EXAMPLE INDUSTRIES LTD"]);
    const newerName = JSON.stringify([serializeListing(alternative.listing), "EXAMPLE NEW LTD"]);
    let started!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let mappingSaved = false;
    let readsAfterSave = 0;
    let held = false;
    host.hooks.push(async ({ name, phase, args }) => {
      if (held) return;
      if (name === "storageSet" && phase === "after" && args[0] === mappingKey) mappingSaved = true;
      if (phase !== "before") return;
      // The owner verification reads the new mapping twice before the deferred name re-read.
      const nameRead = mappingSaved && name === "storageGet" && args[0] === mappingKey && ++readsAfterSave === 3;
      const nameWrite = name === "storageSet" && args[0] === key && args[1] === original;
      if (!(beforeWrite && nameRead) && !nameWrite) return;
      held = true;
      started();
      await hold;
    });
    const first = confirmListing(host, deps.locks, IND, option, deps);
    try {
      await waiting;
      assert.deepEqual(await Promise.race([first, nextTurn()]), { ok: true, listing: option.listing });
      assert.equal(host.storage.has(key), false);
      assert.equal((await confirmListing(host, deps.locks, IND, alternative, deps, { mapping: option.listing })).ok, true);
      assert.equal((await status(w)).rows[0].name, "EXAMPLE NEW LTD");
      assert.equal(host.storage.get(key), newerName);
    } finally {
      release();
    }
    await nextTurn();
    const row = (await status(w)).rows[0];
    assert.equal(row.listing.symbol, "EXNEW");
    if (beforeWrite) {
      assert.equal(host.storage.get(key), newerName, "the older confirmation leaves the newer name intact");
      assert.equal(row.name, "EXAMPLE NEW LTD");
    } else {
      assert.equal(host.storage.get(key), original, "the old write landed after the replacement");
      assert.equal(row.name, undefined);
    }
  });
}

test("Settings reads once per account and profile, including a trade whose asset hasn't been recorded yet", async () => {
  const w = world();
  const { host, deps } = w;
  const first = inception();
  const accountId = await answerFirstRun(w, first);
  assert.equal((await drop(w, accountId, first)).outcome.kind, "imported");
  const pow = (await readListing(host, POW))!;
  const { assetId, ...unbound } = pow;
  host.storage.set(listingKey(POW), serializeListing(unbound));
  const extra = await suggestListings(host, TEX);
  const tex = extra.options.find((item) => item.listing?.symbol === "EXTEX" && !item.blocked.length)!;
  assert.equal((await confirmListing(host, deps.locks, TEX, tex)).ok, true);
  await nextTurn();
  host.calls.length = 0;
  const snapshot = host.snapshot();
  const listed = await status(w);
  assert.equal(listed.block, undefined);
  assert.deepEqual(new Map(listed.rows.map((r) => [r.isin, r.locked])), new Map([[IND, true], [POW, true], [ETF, true], [TEX, false]]));
  assert.equal(host.calls.filter((call) => call === "listAccounts").length, 2);
  assert.equal(host.calls.filter((call) => call === "listActivities").length, 1);
  assert.equal(host.calls.filter((call) => call === "assetProfile").length, 3);
  assert.equal(host.snapshot(), snapshot);

  const saved = await readRecord(host, accountId);
  assert.equal(saved.kind, "ok");
  assert.ok(assetId);
  const profile = host.assets.find((a) => a.id === assetId)!;
  profile.name = "EXAMPLE INTERRUPTED BINDING";
  assert.equal((await status(w)).rows.find((row) => row.isin === POW)?.name, profile.name);
  profile.symbol = "";
  assert.equal((await status(w)).block, "unprovable");
  profile.symbol = pow.symbol;
  await writeRecord(host, accountId, { ...saved.record, forgetting: true });
  assert.equal((await status(w)).block, "forgetting");
});

test("Settings rechecks accounts after activities are read and stops an aborted scan", async () => {
  const w = world();
  const { host, deps } = w;
  const first = inception();
  const accountId = await answerFirstRun(w, first);
  assert.equal((await drop(w, accountId, first)).outcome.kind, "imported");
  const account = host.accounts.find(({ id }) => id === accountId)!;
  host.hooks.push(({ phase, name }) => {
    if (phase === "before" && name === "listActivities") account.isArchived = true;
  });
  assert.equal((await status(w)).block, "unprovable");
  host.hooks.length = 0;
  account.isArchived = false;
  const accounts = await readSettingsAccounts(host, deps);
  const mappings = (await listMappings(host)).map((row) => row.isin === POW
    ? { ...row, listing: { ...row.listing, assetId: undefined } } : row);
  const abort = new AbortController();
  host.calls.length = 0;
  host.hooks.push(({ phase, name }) => {
    if (phase === "after" && name === "assetProfile") abort.abort();
  });
  await assert.rejects(readMappingStatuses(host, mappings, accounts, abort.signal), { name: "AbortError" });
  assert.deepEqual(host.calls, ["listActivities", "assetProfile"]);
});

test("a newly unarchived account whose activities were skipped blocks both listing proofs", async () => {
  const w = world();
  const { host, deps } = w;
  const asset = host.addAsset({ symbol: "EXIND" });
  const option = (await searchListings(host, IND, asset.symbol)).options.find(({ result }) => result.existingAssetId === asset.id)!;
  assert.equal((await confirmListing(host, deps.locks, IND, option, deps)).ok, true);
  const mapping = (await readListing(host, IND))!;
  const destination = host.addAccount({ name: "EXAMPLE ARCHIVED DESTINATION", isArchived: true });
  host.addForeignRow(destination.id, {
    activityType: "BUY", assetId: asset.id, sourceRecordId: "addon:pms-importer:example-moved-trade",
  });
  assert.equal(await changeBlock(host, mapping, deps), undefined, "the unbound listing cannot see a trade while the destination stays archived");
  for (const proof of [
    () => changeBlock(host, mapping, deps),
    async () => (await status(w)).block,
  ]) {
    destination.isArchived = true;
    let reads = 0;
    host.hooks.push(({ name, phase }) => {
      if (name === "listAccounts" && phase === "before" && ++reads === 2) destination.isArchived = false;
    });
    const before = host.calls.length;
    assert.equal(await proof(), "unprovable");
    assert.equal(host.calls.slice(before).includes("listActivities"), false);
    host.hooks.length = 0;
  }
  assert.equal(await changeBlock(host, mapping, deps), "imported");
});

test("an imported asset's price override keeps the next drop importable", async () => {
  const w = world();
  const { host, deps } = w;
  const first = inception();
  const a = host.addAsset({ symbol: "EXPOW", name: "EXAMPLE POWER IN WEALTHFOLIO" });
  const accountId = await answerFirstRun(w, first, { [POW]: a.symbol });
  assert.equal((await drop(w, accountId, first)).outcome.kind, "imported");
  const listing = (await readListing(host, POW))!;
  assert.equal(listing.assetId, a.id);
  a.name = "EXAMPLE RENAMED POWER";
  a.providerConfig = {
    preferred_provider: "YAHOO",
    overrides: { OTHER: { type: "equity_symbol", symbol: "EXAMPLE-POWER" }, YAHOO: { type: "equity_symbol", symbol: "EXPOW-PRICES.NS" } },
    YAHOO: { symbol: "EXPOW-OLD.NS" },
  };
  assert.equal(await assetIssue(host, a.id, listing), undefined);
  const next = await evaluateDrop(deps, accountId, nextDrop());
  assert.equal(next.importable, true, JSON.stringify(next.blockers));
  const row = (await status(w)).rows.find((r) => r.isin === POW)!;
  assert.equal(row.name, a.name);
  assert.deepEqual(row.prices, { needsSave: false, symbols: [
    { provider: "YAHOO", symbol: "EXPOW-PRICES.NS" },
    { provider: "OTHER", symbol: "EXAMPLE-POWER" },
  ] });
  a.providerConfig = {
    preferred_provider: "CUSTOM_SCRAPER", custom_provider_code: "EXAMPLE",
    overrides: { YAHOO: { type: "equity_symbol", symbol: "EXPOW-PRICES.NS" }, "CUSTOM:EXAMPLE": { isin: POW } },
  };
  assert.deepEqual((await status(w)).rows.find((r) => r.isin === POW)!.prices, { needsSave: true, symbols: [
    { provider: "CUSTOM:EXAMPLE", symbol: POW },
    { provider: "YAHOO", symbol: "EXPOW-PRICES.NS" },
  ] });
  a.providerConfig = { preferred_provider: "YAHOO", YAHOO: { symbol: "EXPOW-OLD.NS" } };
  assert.deepEqual((await status(w)).rows.find((r) => r.isin === POW)!.prices,
    { needsSave: true, symbols: [{ provider: "YAHOO", symbol: "EXPOW-OLD.NS" }] });
  a.providerConfig = { preferred_provider: "YAHOO" };
  assert.equal((await status(w)).rows.find((r) => r.isin === POW)!.prices, undefined);
});
