import { isIsin } from "../wealthspectrum/csv.ts";
import type { HostDeps } from "./deps.ts";
import { forgetAccount } from "./forget.ts";
import {
  type ConfirmResult, type ListingOption, type StoredListing, assetIssue, assetOwner, confirmListing,
  listingChoiceIssue, listingKey, listingOwner, listingOwnerKey, readListingActivities, readSettingsAccounts,
  sameListing, serializeListing, validAssetId,
} from "./listings.ts";
import { storageRead } from "./storage.ts";

type FixAccount = { id: string; name: string; count: number; savedHistory: boolean; otherActivities: boolean };
export type ForgottenAccount = Pick<FixAccount, "id" | "name">;
export type ListingFixReview = {
  isin: string;
  old: StoredListing;
  option: ListingOption;
  accounts: FixAccount[];
  archived: Pick<FixAccount, "id" | "name">[];
  archivedAcknowledged: boolean;
};
export type FixReason = Extract<ConfirmResult, { ok: false }>["reason"] | "account-hidden" | "activities-remain" | "target-changed";
type FixResult<T> = { ok: true; value: T } | { ok: false; reason: FixReason };
type AccountsRead = (snapshot: Awaited<ReturnType<typeof readSettingsAccounts>>) => void;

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

async function affectedAccounts(deps: HostDeps, { isin, old, accounts }: ListingFixReview, signal?: AbortSignal, onAccountsRead?: AccountsRead) {
  const { host } = deps;
  signal?.throwIfAborted();
  if ((await storageRead(host, listingKey(isin))) !== serializeListing(old)) throw new Stop("changed");
  const snapshot = await readSettingsAccounts(host, deps, signal);
  signal?.throwIfAborted();
  const visible = new Map(snapshot.records.map((entry) => [entry.account.id, entry]));
  if (visible.size !== snapshot.records.length) throw new Stop("unprovable");
  onAccountsRead?.(snapshot);
  const proof = await readListingActivities(host, snapshot, signal);
  if (proof.block) throw new Stop(proof.block);
  const previous = new Map(accounts.map((account) => [account.id, account]));
  const affected = new Set(previous.keys());
  const activities = new Map(proof.accounts.map((entry) => [entry.account.id, entry]));
  for (const { account, assets } of proof.accounts) {
    for (const id of assets) {
      const profile = proof.profiles.get(id);
      if (id === old.assetId || (profile?.instrumentSymbol === old.symbol && profile.instrumentExchangeMic === old.exchangeMic)) {
        affected.add(account.id);
      }
    }
  }
  const current = [...affected].sort().map((id) => {
    const entry = visible.get(id);
    if (!entry?.account.isActive || entry.account.isArchived) throw new Stop("account-hidden");
    const rows = activities.get(id);
    return {
      id, name: entry.account.name, count: rows?.count ?? 0, otherActivities: rows?.otherActivities ?? false,
      savedHistory: entry.read.kind === "ok" || previous.get(id)?.savedHistory === true,
    };
  });
  const archived = snapshot.records.filter(({ account }) => account.isArchived)
    .map(({ account: { id, name } }) => ({ id, name })).sort((a, b) => a.id.localeCompare(b.id));
  return { accounts: current, archived };
}

function sameArchived(before: ListingFixReview["archived"], after: ListingFixReview["archived"]) {
  return before.length === after.length && after.every(({ id, name }, index) => id === before[index].id && name === before[index].name);
}

/** Read-only, including on Check again. Keep counting the first accounts even after their old trades are gone. */
export function reviewListingFix(deps: HostDeps, review: ListingFixReview, signal?: AbortSignal, onAccountsRead?: AccountsRead): Promise<FixResult<ListingFixReview>> {
  return attempt(async () => {
    const listing = await checkChoice(deps, review, signal);
    const { accounts, archived } = await affectedAccounts(deps, review, signal, onAccountsRead);
    const archivedAcknowledged = review.archivedAcknowledged && sameArchived(review.archived, archived);
    signal?.throwIfAborted();
    const ownerKeyValue = await storageRead(deps.host, listingOwnerKey(listing.exchangeMic, listing.symbol));
    return { ...review, accounts, archived, archivedAcknowledged, option: { ...review.option, ownerKeyValue } };
  });
}

/** The page holds its write turn for the usual Forget calls and the guarded listing change. */
export function runListingFix(deps: HostDeps, review: ListingFixReview, onAccountsRead?: AccountsRead) {
  const completed: ForgottenAccount[] = [];
  let pending: ForgottenAccount | undefined;
  let mappingWrite = false;
  return attempt(async () => {
    const { host, locks } = deps;
    const { isin, old, option, accounts } = review;
    if (accounts.some(({ count }) => count !== 0)) throw new Stop("activities-remain");
    const saved = new Map(accounts.filter(({ savedHistory }) => savedHistory).map(({ id, name }) => [id, name]));
    const check = async (onRead?: AccountsRead) => {
      await checkChoice(deps, review);
      const now = await affectedAccounts(deps, review, undefined, onRead);
      if (now.archived.length && (!review.archivedAcknowledged || !sameArchived(review.archived, now.archived))) throw new Stop("archived");
      if (now.accounts.some(({ count }) => count !== 0)) throw new Stop("activities-remain");
      if (now.accounts.some(({ id, savedHistory }) => savedHistory && !saved.has(id))) throw new Stop("changed");
    };
    await check(onAccountsRead);
    const { listing } = option;
    if (!listing || (await storageRead(host, listingOwnerKey(listing.exchangeMic, listing.symbol))) !== option.ownerKeyValue) throw new Stop("changed");
    for (const [id, name] of saved) {
      if ((await storageRead(host, listingKey(isin))) !== serializeListing(old)) throw new Stop("changed");
      const outcome = await forgetAccount(deps, id, { refuseBatch: true });
      if (outcome.kind === "forgotten") completed.push({ id, name });
      if (outcome.kind === "failed") {
        if (outcome.recordState === "gone") completed.push({ id, name });
        if (outcome.recordState === "unknown") pending = { id, name };
        throw outcome.error;
      }
      if (outcome.kind === "activities-remain" || outcome.kind === "account-hidden") throw new Stop(outcome.kind);
      if (outcome.kind === "import-pending" || (outcome.kind === "stopped" && outcome.reason === "open-batch")) throw new Stop("open-batch");
      if (outcome.kind !== "forgotten" && outcome.kind !== "nothing") throw new Stop("changed");
    }
    const result = await confirmListing(host, locks, isin, option, deps, {
      mapping: old, checkFix: check, onMappingWrite: () => { mappingWrite = true; },
    });
    if (!result.ok) throw new Stop(result.reason);
    return { listing: result.listing, cleanupWarning: result.cleanupWarning };
  }).then(
    (result) => ({ ...result, completed, mappingWrite }),
    (error: unknown) => ({ ok: false as const, error, completed, mappingWrite, ...(pending && { pending }) }),
  );
}
