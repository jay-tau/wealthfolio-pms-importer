import { isIsin } from "../wealthspectrum/csv.ts";
import { validAccountId } from "./accounts.ts";
import { HostError } from "./errors.ts";
import { type ListingOption, type StoredListing, parseListing, sameListing, serializeListing, validAssetId } from "./listings.ts";
import type { HostPort } from "./port.ts";
import { FIX_LISTING_KEY, storageRead } from "./storage.ts";

export type Affected = { id: string; generation: string | null; count: number };
export type FixPlan = {
  isin: string;
  old: StoredListing;
  option: ListingOption & { listing: StoredListing };
  accounts: Affected[];
  deleting?: [accountId: string, token: string, markedAt: number];
};

export function planText({ isin, old, option, accounts, deleting }: FixPlan): string {
  return JSON.stringify([isin, serializeListing(old), serializeListing(option.listing), option.result.existingAssetId ?? null,
    option.result.longName ?? null, accounts.map(({ id, generation, count }) => [id, generation, count]),
    ...(deleting === undefined ? [] : [deleting])]);
}

export async function readListingFix(host: HostPort): Promise<{ text: string; plan: FixPlan } | undefined> {
  const text = await storageRead(host, FIX_LISTING_KEY);
  if (text === null) return;
  try {
    const [isin, before, after, assetId, name, affected, deleting] = JSON.parse(text);
    const old = parseListing(before);
    const listing = parseListing(after);
    if (typeof isin !== "string" || !isIsin(isin) || !old || !listing || listing.assetId !== undefined || sameListing(old, listing) ||
      (assetId !== null && !validAssetId(assetId)) || (name !== null && typeof name !== "string") ||
      !Array.isArray(affected) || affected.length === 0) throw new Error();
    const accounts = affected.map(([id, generation, count]) => {
      if (!validAccountId(id) || (generation !== null && (typeof generation !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(generation))) ||
        !Number.isSafeInteger(count) || count < 0) throw new Error();
      return { id, generation, count };
    });
    const plan: FixPlan = { isin, old, accounts, option: { listing, kind: "unknown", blocked: [],
      result: { symbol: listing.symbol, existingAssetId: assetId, longName: name } } };
    if (deleting !== undefined) {
      if (!Array.isArray(deleting) || deleting.length !== 3) throw new Error();
      const [id, token, at] = deleting;
      if (!accounts.some((account) => account.id === id) || typeof token !== "string" ||
        !/^[0-9a-f-]{36}$/.test(token) || !Number.isSafeInteger(at) || at < 0) throw new Error();
      plan.deleting = [id, token, at];
    }
    if (new Set(accounts.map(({ id }) => id)).size !== accounts.length || planText(plan) !== text) throw new Error();
    return { text, plan };
  } catch {
    throw new HostError("fix-plan");
  }
}
