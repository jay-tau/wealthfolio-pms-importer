import { isIsin } from "../wealthspectrum/csv.ts";
import type { HostDeps } from "./deps.ts";
import { forgetAccount } from "./forget.ts";
import {
  type ConfirmResult, type ListingOption, type StoredListing, assetIssue, assetOwner, confirmListing,
  listingChoiceIssue, listingKey, listingOwner, listingOwnerKey, readListingActivities, readSettingsAccounts,
  sameListing, serializeListing, validAssetId,
} from "./listings.ts";
import { storageRead } from "./storage.ts";

type FixAccount = { id: string; name: string; count: number };
export type ListingFixReview = { isin: string; old: StoredListing; option: ListingOption; accounts: FixAccount[] };
type FixReason = Extract<ConfirmResult, { ok: false }>["reason"] | "account-hidden" | "activities-remain" | "target-changed";
type FixResult<T> = { ok: true; value: T } | { ok: false; reason: FixReason };

class Stop {
  readonly reason: FixReason;

  constructor(reason: FixReason) {
    this.reason = reason;
  }
}

async function attempt<T>(run: () => Promise<T>): Promise<FixResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (e) {
    if (e instanceof Stop) return { ok: false, reason: e.reason };
    throw e;
  }
}

async function checkChoice({ host }: HostDeps, { isin, old, option }: ListingFixReview, signal?: AbortSignal) {
  const { listing, result } = option;
  if (!isIsin(isin)) throw new Stop("not-isin");
  if (!listing || listing.assetId !== undefined || sameListing(old, listing)) throw new Stop("changed");
  signal?.throwIfAborted();
  const issue = await listingChoiceIssue(host, isin, option);
  if (issue) throw new Stop(issue);
  const active = () => { signal?.throwIfAborted(); return true; };
  const owner = await listingOwner(host, listing, active);
  if (owner !== undefined && owner !== isin) throw new Stop("listing-taken");
  if (result.existingAssetId != null) {
    const id = result.existingAssetId;
    if (!validAssetId(id)) throw new Stop("target-changed");
    const holder = await assetOwner(host, id, active);
    if (holder !== undefined && holder !== isin) throw new Stop("asset-taken");
    signal?.throwIfAborted();
    if (await assetIssue(host, id, listing)) throw new Stop("target-changed");
  }
  return listing;
}

async function affectedAccounts(deps: HostDeps, { isin, old, accounts }: ListingFixReview, signal?: AbortSignal) {
  const { host } = deps;
  signal?.throwIfAborted();
  if ((await storageRead(host, listingKey(isin))) !== serializeListing(old)) throw new Stop("changed");
  const snapshot = await readSettingsAccounts(host, deps, signal);
  const visible = new Map(snapshot.records.map(({ account }) => [account.id, account]));
  if (visible.size !== snapshot.records.length) throw new Stop("unprovable");
  const proof = await readListingActivities(host, snapshot, signal);
  if (proof.block) throw new Stop(proof.block);
  const affected = new Set(accounts.map(({ id }) => id));
  const counts = new Map<string, number>();
  for (const { account, count, assets } of proof.accounts) {
    counts.set(account.id, count);
    for (const id of assets) {
      const profile = proof.profiles.get(id);
      if (id === old.assetId || (profile?.instrumentSymbol === old.symbol && profile.instrumentExchangeMic === old.exchangeMic)) {
        affected.add(account.id);
      }
    }
  }
  return [...affected].sort().map((id) => {
    const account = visible.get(id);
    if (!account?.isActive || account.isArchived) throw new Stop("account-hidden");
    return { id, name: account.name, count: counts.get(id) ?? 0 };
  });
}

/** Read-only, including on Check again. Keep counting the first accounts even after their old trades are gone. */
export function reviewListingFix(deps: HostDeps, review: ListingFixReview, signal?: AbortSignal): Promise<FixResult<ListingFixReview>> {
  return attempt(async () => {
    const listing = await checkChoice(deps, review, signal);
    const accounts = await affectedAccounts(deps, review, signal);
    if (!accounts.length) throw new Stop("changed");
    signal?.throwIfAborted();
    const ownerKeyValue = await storageRead(deps.host, listingOwnerKey(listing.exchangeMic, listing.symbol));
    return { ...review, accounts, option: { ...review.option, ownerKeyValue } };
  });
}

/** The page holds its write turn for the usual Forget calls and the guarded listing change. */
export function runListingFix(deps: HostDeps, review: ListingFixReview): Promise<FixResult<StoredListing>> {
  return attempt(async () => {
    const { host, locks } = deps;
    const { isin, old, option, accounts } = review;
    if (!accounts.length || accounts.some(({ count }) => count !== 0)) throw new Stop("activities-remain");
    const check = async () => {
      const now = await affectedAccounts(deps, review);
      if (now.some(({ count }) => count !== 0)) throw new Stop("activities-remain");
      await checkChoice(deps, review);
    };
    await check();
    for (const { id } of accounts) {
      const forgotten = await forgetAccount(deps, id);
      if (forgotten.kind === "failed") throw forgotten.error;
      if (forgotten.kind === "activities-remain" || forgotten.kind === "account-hidden") throw new Stop(forgotten.kind);
      if (forgotten.kind === "import-pending") throw new Stop("open-batch");
      if (forgotten.kind !== "forgotten" && forgotten.kind !== "nothing") throw new Stop("changed");
    }
    const result = await confirmListing(host, locks, isin, option, deps, { mapping: old, checkFix: check });
    if (!result.ok) throw new Stop(result.reason);
    return result.listing;
  });
}
