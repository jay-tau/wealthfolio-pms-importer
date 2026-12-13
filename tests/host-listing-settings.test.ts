import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assetIssue, confirmListing, evaluateDrop, listingKey, listingOwnerKey, readListing, readMappingStatuses,
  readRecord, readSettingsAccounts, sameListing, searchListings, serializeListing, suggestListings, writeRecord,
} from "../src/host/index.ts";
import { ETF, IND, POW, TEX, answerFirstRun, drop, statementOf, world } from "./support/host-world.ts";

const inception = () => statementOf(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal"]
  .map((name) => `s01-inception/${name}.csv`));
const nextDrop = () => statementOf(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss"]
  .map((name) => `s03-next-day/${name}.csv`));
const status = ({ host, deps }: ReturnType<typeof world>) => readMappingStatuses(host, readSettingsAccounts(host, deps));

test("Settings stores a provider name in the existing mapping without changing its identity or owner", async () => {
  const w = world();
  const { host, deps } = w;
  const options = await suggestListings(host, IND);
  const option = options.options.find((item) => item.listing?.symbol === "EXIND" && !item.blocked.length)!;
  const { listing } = option;
  assert.ok(listing);
  const writes = host.calls.filter((call) => call === "storageSet").length;
  assert.equal((await confirmListing(host, deps.locks, IND, option, deps)).ok, true);
  assert.equal(host.calls.filter((call) => call === "storageSet").length - writes, 3, "index, owner, mapping");
  const saved = (await readListing(host, IND))!;
  assert.equal(saved.name, "EXAMPLE INDUSTRIES LTD");
  assert.equal((await status(w)).rows[0].name, saved.name);
  assert.equal(serializeListing(saved), serializeListing(listing));
  assert.equal(sameListing(saved, listing), true);
  assert.equal(host.storage.get(listingOwnerKey(listing.exchangeMic, listing.symbol)), IND);

  // A name alone can change without making an expected selection stale.
  host.addAsset({ symbol: "EXNEW", name: "EXAMPLE NEW LTD" });
  const alternative = (await searchListings(host, IND, "EXNEW")).options[0];
  assert.equal((await confirmListing(host, deps.locks, IND, alternative, deps, { mapping: listing })).ok, true);
  assert.equal((await status(w)).rows[0].name, "EXAMPLE NEW LTD");
  const replacement = (await readListing(host, IND))!;
  host.storage.set(listingKey(IND), serializeListing(replacement));
  assert.equal((await status(w)).rows[0].name, undefined, "an old unbound mapping has no name");
});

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
  host.calls.length = 0;
  const snapshot = host.snapshot();
  const listed = await status(w);
  assert.equal(listed.block, undefined);
  assert.deepEqual(new Map(listed.rows.map((r) => [r.isin, r.locked])), new Map([[IND, true], [POW, true], [ETF, true], [TEX, false]]));
  assert.equal(host.calls.filter((call) => call === "listAccounts").length, 1);
  assert.equal(host.calls.filter((call) => call === "listActivities").length, 1);
  assert.equal(host.calls.filter((call) => call === "assetProfile").length, 3);
  assert.equal(host.snapshot(), snapshot);

  const saved = await readRecord(host, accountId);
  assert.equal(saved.kind, "ok");
  assert.ok(assetId);
  const profile = host.assets.find((a) => a.id === assetId)!;
  profile.symbol = "";
  assert.equal((await status(w)).block, "unprovable");
  profile.symbol = pow.symbol;
  await writeRecord(host, accountId, { ...saved.record, forgetting: true });
  assert.equal((await status(w)).block, "forgetting");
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
  assert.deepEqual(row.prices, [
    { provider: "YAHOO", symbol: "EXPOW-PRICES.NS", needsSave: false },
    { provider: "OTHER", symbol: "EXAMPLE-POWER", needsSave: false },
  ]);
  a.providerConfig = { preferred_provider: "YAHOO", YAHOO: { symbol: "EXPOW-OLD.NS" } };
  assert.deepEqual((await status(w)).rows.find((r) => r.isin === POW)!.prices,
    [{ provider: "YAHOO", symbol: "EXPOW-OLD.NS", needsSave: true }]);
  a.providerConfig = { preferred_provider: "YAHOO" };
  assert.deepEqual((await status(w)).rows.find((r) => r.isin === POW)!.prices, []);
});
