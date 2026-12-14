import assert from "node:assert/strict";
import { accountKey, intervalKey } from "../../src/core/index.ts";
import { type ListingFixReview, reviewListingFix } from "../../src/host/fix-listing.ts";
import { assetOwnerKey, clientKey, listingOwnerKey, readListing, readRecord, searchListings, writeRecord } from "../../src/host/index.ts";
import { IND, POW, answerFirstRun, drop, statementOf, world } from "./host-world.ts";

export const inception = () => statementOf(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal"]
  .map((name) => `s01-inception/${name}.csv`));

export async function listingRepairWorld(multiple = true) {
  const w = world();
  const { host, deps } = w;
  const statement = inception();
  const oldAsset = host.addAsset({ symbol: "EXFIXOLD", name: "EXAMPLE WRONG LISTING" });
  const newAsset = host.addAsset({ symbol: "EXIND", name: "EXAMPLE INDUSTRIES LTD" });
  const id = await answerFirstRun(w, statement, { [IND]: oldAsset.symbol });
  assert.equal((await drop(w, id, statement)).outcome.kind, "imported");
  const record = await readRecord(host, id);
  assert.equal(record.kind, "ok");
  const old = (await readListing(host, IND))!;
  const unchanged = (await readListing(host, POW))!;
  const option = (await searchListings(host, IND, newAsset.symbol)).options.find((candidate) => candidate.result.existingAssetId === newAsset.id)!;
  const affected = [id];
  let kept: typeof host.rows = [];
  if (multiple) {
    const second = host.addAccount({ name: "EXAMPLE SECOND PMS" });
    const unrelated = host.addAccount({ name: "EXAMPLE OTHER PMS" });
    affected.push(second.id);
    const manual = host.addForeignRow(id, { activityType: "BUY", assetId: old.assetId });
    // The second account's trade matches by listing identity, even though its asset ID differs.
    const otherAsset = host.addAsset({ symbol: oldAsset.symbol, name: oldAsset.name });
    const trade = host.addonRows(id).find((row) => row.assetId === old.assetId)!;
    host.addForeignRow(second.id, { ...trade, id: "example-second-trade", accountId: second.id, assetId: otherAsset.id });
    // Keep an import record and a trade on a different listing in the unrelated account.
    const otherTrade = host.addonRows(id).find((row) => row.assetId === unchanged.assetId)!;
    const untouched = host.addForeignRow(unrelated.id, { ...otherTrade, id: "example-unaffected-trade", accountId: unrelated.id });
    await writeRecord(host, unrelated.id, { ...record.record, generation: "unrelated-generation", intervalDates: [] });
    kept = [manual, untouched];
  }
  const assets = structuredClone(host.assets);
  const records = new Map([...host.storage].filter(([key]) => key.startsWith("account:") || key.startsWith("client:")));
  const intervals = record.record.intervalDates.map((date) => intervalKey(id, record.record.generation, date));
  const review = (previous?: ListingFixReview) => reviewListingFix(deps, previous ?? {
    isin: IND, old, option, accounts: [], archived: [], archivedAcknowledged: false,
  });
  const deleteImports = (accountId: string) => {
    const ids = new Set(host.addonRows(accountId).map(({ id }) => id));
    host.rows = host.rows.filter(({ id }) => !ids.has(id));
  };
  return { w, host, deps, id, old, newAsset, unchanged, option, statement, assets, records, intervals, affected, kept, review, deleteImports };
}

export async function assertListingFixed(f: Awaited<ReturnType<typeof listingRepairWorld>>) {
  const { host, affected, kept, assets, records, intervals, old, unchanged, option } = f;
  assert.deepEqual(host.rows, kept, "only the affected accounts’ add-on rows were deleted");
  assert.deepEqual(host.assets, assets);
  for (const id of affected) assert.equal((await readRecord(host, id)).kind, "none");
  for (const [key, value] of records) {
    if (!affected.some((id) => key === accountKey(id))) assert.equal(host.storage.get(key), value);
  }
  for (const key of intervals) assert.equal(host.storage.has(key), false);
  assert.deepEqual(await readListing(host, IND), option.listing);
  assert.deepEqual(await readListing(host, POW), unchanged);
  assert.equal(host.storage.get(listingOwnerKey(option.listing!.exchangeMic, option.listing!.symbol)), IND);
  assert.equal(host.storage.has(listingOwnerKey(old.exchangeMic, old.symbol)), false);
  assert.equal(host.storage.has(assetOwnerKey(old.assetId!)), false);
}
