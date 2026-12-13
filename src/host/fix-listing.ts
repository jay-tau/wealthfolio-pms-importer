import { isIsin } from "../wealthspectrum/csv.ts";
import { listActivitiesOf, validAccountId } from "./accounts.ts";
import type { HostDeps } from "./deps.ts";
import { HostError } from "./errors.ts";
import { forgetAccountHeld, forgetHold, visibleAccount, visibleActivities } from "./forget.ts";
import { rustTrim } from "./identity.ts";
import {
  type ConfirmResult, type ListingOption, type StoredListing, LISTINGS_LOCK, assetIssue, assetOwner, assetOwnerKey, confirmListing,
  listingChoiceIssue, listingKey, listingOwner, listingOwnerKey, parseListing, readListingActivities,
  readSettingsAccounts, sameListing, serializeListing, validAssetId,
} from "./listings.ts";
import { accountLockKey } from "./lock.ts";
import { isAddonRow } from "./normalise.ts";
import type { HostPort } from "./port.ts";
import { groupStarts } from "./probe.ts";
import { FIX_LISTING_KEY, readRecord, storageDelete, storageRead, storageWrite } from "./storage.ts";

type Affected = { id: string; generation: string | null; count: number };
type FixPlan = { isin: string; old: StoredListing; option: ListingOption & { listing: StoredListing }; accounts: Affected[] };
type FixPreview = Omit<FixPlan, "accounts"> & { accounts: (Affected & { name: string })[] };
type FixFailure = {
  ok: false;
  reason: Extract<ConfirmResult, { ok: false }>["reason"] | "account-hidden" | "delete-incomplete" | "target-changed" | "linked-activity";
  waitMs?: number;
};
type FixResult<T> = { ok: true; value: T } | FixFailure;

class Stop {
  readonly reason: FixFailure["reason"];
  readonly waitMs?: number;

  constructor(reason: FixFailure["reason"], waitMs?: number) {
    this.reason = reason;
    this.waitMs = waitMs;
  }
}

async function attempt<T>(run: () => Promise<T>): Promise<FixResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (e) {
    if (e instanceof Stop) return { ok: false, reason: e.reason, waitMs: e.waitMs };
    throw e;
  }
}

function planText({ isin, old, option, accounts }: FixPlan): string {
  return JSON.stringify([isin, serializeListing(old), serializeListing(option.listing), option.result.existingAssetId ?? null,
    option.result.longName ?? null, accounts.map(({ id, generation, count }) => [id, generation, count])]);
}

export async function readListingFix(host: HostPort): Promise<{ text: string; plan: FixPlan } | undefined> {
  const text = await storageRead(host, FIX_LISTING_KEY);
  if (text === null) return;
  try {
    const [isin, before, after, assetId, name, affected] = JSON.parse(text);
    const old = parseListing(before);
    const listing = parseListing(after);
    if (typeof isin !== "string" || !isIsin(isin) || !old || !listing || listing.assetId !== undefined || sameListing(old, listing) ||
      (assetId !== null && !validAssetId(assetId)) || (name !== null && typeof name !== "string") ||
      !Array.isArray(affected) || affected.length === 0) throw new Error();
    const accounts = affected.map(([id, generation, count]) => {
      if (!validAccountId(id) || (generation !== null && (typeof generation !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(generation))) ||
        !Number.isSafeInteger(count) || count < 1) throw new Error();
      return { id, generation, count };
    });
    const plan: FixPlan = { isin, old, accounts, option: { listing, kind: "unknown", blocked: [],
      result: { symbol: listing.symbol, existingAssetId: assetId, longName: name } } };
    if (new Set(accounts.map(({ id }) => id)).size !== accounts.length || planText(plan) !== text) throw new Error();
    return { text, plan };
  } catch {
    throw new HostError("fix-plan");
  }
}

function deleteIds(rows: unknown[], accountId: string): string[] {
  const ids = new Set<string>();
  const own: string[] = [];
  for (const raw of rows) {
    const { id, accountId: owner, sourceGroupId } = raw as Record<string, unknown>;
    if (typeof id !== "string" || !id || id.trim() !== id || ids.has(id) || owner !== accountId) throw new Stop("unprovable");
    ids.add(id);
    if (isAddonRow(raw)) {
      // 3.13.1 expands a delete to both legs of a linked transfer or conversion.
      if (sourceGroupId != null && (typeof sourceGroupId !== "string" || rustTrim(sourceGroupId) !== "")) throw new Stop("linked-activity");
      own.push(id);
    }
  }
  return own;
}

async function inspect(deps: HostDeps, old: StoredListing, saved?: FixPlan) {
  const { host } = deps;
  const snapshot = await readSettingsAccounts(host, deps);
  if (new Set(snapshot.records.map(({ account }) => account.id)).size !== snapshot.records.length) throw new Stop("unprovable");
  for (const { account, read } of snapshot.records) {
    if (read.kind === "unreadable") throw new Stop("unprovable");
    if (read.kind !== "ok") continue;
    const pending = forgetHold(deps, account.id, read);
    if (read.record.batch) throw new Stop("open-batch", pending?.waitMs);
    if (account.isArchived) throw new Stop("account-hidden");
    if (read.record.forgetting && !saved?.accounts.some(({ id, generation }) => id === account.id && generation === read.record.generation)) throw new Stop("forgetting");
  }
  // Any Forget carrying this plan's accounts and generations is this plan's own work.
  const proof = await readListingActivities(host, { ...snapshot, block: undefined });
  if (proof.block) throw new Stop(proof.block);
  const matches = proof.accounts.filter(({ assets }) => [...assets].some((id) => {
    const profile = proof.profiles.get(id);
    return id === old.assetId || (profile?.instrumentSymbol === old.symbol && profile.instrumentExchangeMic === old.exchangeMic);
  }));
  if (matches.some(({ account }) => !account.isActive)) throw new Stop("account-hidden");
  return matches.map(({ account, count }) => {
    const record = snapshot.records.find(({ account: a }) => a.id === account.id)?.read;
    return { name: account.name, id: account.id, generation: record?.kind === "ok" ? record.record.generation : null, count };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

async function checkChoice(host: HostPort, isin: string, old: StoredListing, option: ListingOption) {
  const { listing, result } = option;
  if (!isIsin(isin)) throw new Stop("not-isin");
  if (!listing || listing.assetId !== undefined || sameListing(old, listing)) throw new Stop("changed");
  const issue = await listingChoiceIssue(host, isin, option);
  if (issue) throw new Stop(issue);
  const owner = await listingOwner(host, listing);
  if (owner !== undefined && owner !== isin) throw new Stop("listing-taken");
  if (result.existingAssetId != null) {
    const id = result.existingAssetId;
    if (!validAssetId(id)) throw new Stop("target-changed");
    const holder = await assetOwner(host, id);
    if (holder !== undefined && holder !== isin) throw new Stop("asset-taken");
    if (await assetIssue(host, id, listing)) throw new Stop("target-changed");
  }
  return listing;
}

export function previewListingFix(deps: HostDeps, isin: string, old: StoredListing, choice: ListingOption): Promise<FixResult<FixPreview>> {
  return attempt(async () => {
    const { host } = deps;
    if ((await storageRead(host, FIX_LISTING_KEY)) !== null) throw new Stop("fixing");
    if ((await storageRead(host, listingKey(isin))) !== serializeListing(old)) throw new Stop("changed");
    const listing = await checkChoice(host, isin, old, choice);
    const matches = await inspect(deps, old);
    if (!matches.length) throw new Stop("changed");
    for (const { id, count } of matches) {
      const rows = await visibleActivities(host, id);
      if (!rows) throw new Stop("account-hidden");
      if (deleteIds(rows, id).length !== count) throw new Stop("changed");
    }
    const { result } = choice;
    const name = [result.longName, result.shortName].find((value) => typeof value === "string" && value.trim() !== "");
    const option: FixPlan["option"] = { listing, kind: "unknown", blocked: [], result: { symbol: listing.symbol,
      existingAssetId: result.existingAssetId, longName: name } };
    return { isin, old, option, accounts: matches };
  });
}

async function clearAccount(deps: HostDeps, plan: FixPlan, text: string, affected: Affected) {
  const { host } = deps;
  const { id, generation } = affected;
  groupStarts("fix-delete");
  const matches = await inspect(deps, plan.old, plan);
  if (matches.some((a) => !plan.accounts.some((b) => a.id === b.id && a.generation === b.generation))) throw new Stop("changed");
  await checkChoice(host, plan.isin, plan.old, plan.option);
  if ((await storageRead(host, listingKey(plan.isin))) !== serializeListing(plan.old)) throw new Stop("changed");
  if ((await storageRead(host, FIX_LISTING_KEY)) !== text) throw new Stop("changed");
  if (!(await visibleAccount(host, id))) throw new Stop("account-hidden");
  const record = await readRecord(host, id, deps);
  if (record.kind === "unreadable") throw new Stop("unprovable");
  if (record.kind === "ok" && (record.record.generation !== generation || record.record.batch)) throw new Stop("changed");
  const ids = deleteIds(await listActivitiesOf(host, id), id);
  if (ids.length > affected.count) throw new Stop("changed");
  if (ids.length && record.kind === "none" && generation !== null) throw new Stop("changed");
  if (ids.length) {
    let complete = false;
    try {
      const { deleted, errors } = await host.deleteActivities(ids);
      const returned = new Set(deleted.map(({ id }) => id));
      complete = Array.isArray(errors) && errors.length === 0 && deleted.length === ids.length && ids.every((id) => returned.has(id));
    } catch {
      // A lost reply can arrive after the delete landed. Read back before offering to resume.
    }
    const left = await visibleActivities(host, id);
    if (!left) throw new Stop("account-hidden");
    const remaining = deleteIds(left, id);
    if (!complete || remaining.length > 0) throw new Stop("delete-incomplete");
  }
  const outcome = await forgetAccountHeld(deps, id, text, record.kind === "none" ? null : record.text);
  if (outcome.kind === "account-hidden") throw new Stop("account-hidden");
  if (outcome.kind === "activities-remain") throw new Stop("delete-incomplete");
  if (outcome.kind === "failed") throw outcome.error;
  if (outcome.kind !== "forgotten" && outcome.kind !== "nothing") throw new Stop("changed");
}

async function checkCleared(deps: HostDeps, plan: FixPlan) {
  for (const { id } of plan.accounts) {
    const left = await visibleActivities(deps.host, id);
    if (!left) throw new Stop("account-hidden");
    if (deleteIds(left, id).length || (await readRecord(deps.host, id, deps)).kind !== "none") throw new Stop("delete-incomplete");
  }
}

/** A new confirmation supplies a preview. A reload supplies only the saved plan. */
export function runListingFix(deps: HostDeps, preview?: FixPreview): Promise<FixResult<StoredListing>> {
  const { host, locks } = deps;
  return locks.run(FIX_LISTING_KEY, () => attempt(async () => {
    if (preview) {
      await locks.run(LISTINGS_LOCK, async () => {
        const current = await previewListingFix(deps, preview.isin, preview.old, preview.option);
        if (!current.ok) throw new Stop(current.reason, current.waitMs);
        const text = planText(preview);
        if (planText(current.value) !== text || current.value.accounts.some(({ name }, i) => name !== preview.accounts[i].name)) throw new Stop("changed");
        if ((await storageRead(host, listingKey(preview.isin))) !== serializeListing(preview.old)) throw new Stop("changed");
        if ((await storageRead(host, FIX_LISTING_KEY)) !== null) throw new Stop("fixing");
        await storageWrite(host, FIX_LISTING_KEY, text);
      });
    }
    const saved = await readListingFix(host);
    if (!saved) throw new Stop("changed");
    const { plan, text } = saved;
    const { isin, old, option } = plan;
    const next = option.listing;
    const mapping = await storageRead(host, listingKey(isin));
    if (mapping === serializeListing(old)) {
      for (const account of plan.accounts) {
        await locks.run(accountLockKey(account.id), () => clearAccount(deps, plan, text, account));
      }
    } else if (mapping !== serializeListing(next)) throw new Stop("changed");

    const result = await confirmListing(host, locks, isin, {
      ...option, ownerKeyValue: await storageRead(host, listingOwnerKey(next.exchangeMic, next.symbol)),
    }, deps, { mapping: mapping === serializeListing(old) ? old : next, fixText: text, replaced: old,
      checkFix: async () => {
        await checkCleared(deps, plan);
        await checkChoice(host, isin, old, option);
      },
    });
    if (!result.ok) throw new Stop(result.reason);
    await checkCleared(deps, plan);
    if ((await listingOwner(host, next)) !== isin ||
      (await storageRead(host, listingOwnerKey(old.exchangeMic, old.symbol))) === isin ||
      (old.assetId !== undefined && (await storageRead(host, assetOwnerKey(old.assetId))) === isin) ||
      (await storageRead(host, listingKey(isin))) !== serializeListing(next)) throw new Stop("changed");
    if ((await storageRead(host, FIX_LISTING_KEY)) !== text) throw new Stop("changed");
    try {
      await storageDelete(host, FIX_LISTING_KEY);
    } catch (e) {
      if ((await storageRead(host, FIX_LISTING_KEY)) !== null) throw e;
    }
    if ((await storageRead(host, FIX_LISTING_KEY)) !== null) throw new Stop("changed");
    return result.listing;
  }));
}
