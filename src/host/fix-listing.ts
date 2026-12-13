import { isIsin } from "../wealthspectrum/csv.ts";
import { listActivitiesOf, validAccountId } from "./accounts.ts";
import type { HostDeps } from "./deps.ts";
import { HostError } from "./errors.ts";
import { forgetAccountHeld, forgetHold, visibleAccount, visibleActivities } from "./forget.ts";
import {
  type ConfirmResult, type ListingOption, type StoredListing, LISTINGS_LOCK, assetIssue, assetOwner, assetOwnerKey, confirmListing,
  listingChoiceIssue, listingKey, listingOwner, listingOwnerKey, parseListing, readListingActivities,
  readSettingsAccounts, sameListing, serializeListing, validAssetId, waitForListingNames,
} from "./listings.ts";
import { accountLockKey } from "./lock.ts";
import { isAddonRow } from "./normalise.ts";
import type { HostPort } from "./port.ts";
import { groupStarts } from "./probe.ts";
import { FIX_LISTING_KEY, readRecord, storageDelete, storageRead, storageWrite } from "./storage.ts";

type Affected = { id: string; generation: string | null; count: number };
type FixPlan = { isin: string; old: StoredListing; option: ListingOption & { listing: StoredListing }; accounts: Affected[] };
type FixPreview = Omit<FixPlan, "accounts"> & { accounts: (Affected & { name: string })[]; expected?: string };
type FixInput = FixPreview | { replacement: ListingOption; expected: string };
type FixFailure = {
  ok: false;
  reason: Extract<ConfirmResult, { ok: false }>["reason"] | "account-hidden" | "delete-incomplete" | "target-changed" | "linked-activity" | "name-pending" | "additional-accounts";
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
      // Unchecked bulk deletion in 3.13.1 cascades across any non-null group, even "".
      if (sourceGroupId != null) throw new Stop("linked-activity");
      own.push(id);
    }
  }
  return own;
}

async function repairAccounts(deps: HostDeps, saved?: FixPlan, signal?: AbortSignal) {
  const snapshot = await readSettingsAccounts(deps.host, deps, signal);
  if (new Set(snapshot.records.map(({ account }) => account.id)).size !== snapshot.records.length) throw new Stop("unprovable");
  for (const { account, read } of snapshot.records) {
    if (read.kind === "unreadable") throw new Stop("unprovable");
    if (read.kind !== "ok") continue;
    const approved = saved?.accounts.some(({ id }) => id === account.id);
    if (read.record.batch && !approved) throw new Stop("open-batch", forgetHold(deps, account.id, read)?.waitMs);
    if (account.isArchived) throw new Stop("account-hidden");
    if (read.record.forgetting && !approved) throw new Stop("forgetting");
  }
  return snapshot;
}

async function inspect(deps: HostDeps, old: StoredListing, saved?: FixPlan, signal?: AbortSignal) {
  const snapshot = await repairAccounts(deps, saved, signal);
  const proof = await readListingActivities(deps.host, { ...snapshot, block: undefined }, signal);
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

async function checkChoice(host: HostPort, isin: string, old: StoredListing, option: ListingOption, signal?: AbortSignal): Promise<FixPlan["option"]> {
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
  const name = [result.longName, result.shortName].find((value) => typeof value === "string" && value.trim() !== "");
  return { listing, kind: "unknown", blocked: [], result: { symbol: listing.symbol, existingAssetId: result.existingAssetId, longName: name } };
}

export function previewListingFix(deps: HostDeps, isin: string, old: StoredListing, choice: ListingOption, signal?: AbortSignal, expected?: string): Promise<FixResult<FixPreview>> {
  return attempt(async () => {
    const { host } = deps;
    signal?.throwIfAborted();
    const saved = await readListingFix(host);
    if (saved?.text !== expected || (saved && (saved.plan.isin !== isin || serializeListing(saved.plan.old) !== serializeListing(old)))) throw new Stop("fixing");
    signal?.throwIfAborted();
    if ((await storageRead(host, listingKey(isin))) !== serializeListing(old)) throw new Stop("changed");
    const option = await checkChoice(host, isin, old, choice, signal);
    const matches = (await inspect(deps, old, saved?.plan, signal)).filter(({ id }) => !saved?.plan.accounts.some((a) => a.id === id));
    if (!matches.length) throw new Stop("changed");
    for (const { id, count } of matches) {
      const rows = await visibleActivities(host, id, signal);
      if (!rows) throw new Stop("account-hidden");
      if (deleteIds(rows, id).length !== count) throw new Stop("changed");
    }
    return { isin, old, option, accounts: matches, expected };
  });
}

async function clearAccount(deps: HostDeps, plan: FixPlan, text: string, affected: Affected, committed: boolean) {
  const { host } = deps;
  const { id, generation } = affected;
  groupStarts("fix-delete");
  const matches = await inspect(deps, plan.old, plan);
  if (!committed && matches.some((a) => !plan.accounts.some((b) => a.id === b.id))) throw new Stop("additional-accounts");
  if (!committed) await checkChoice(host, plan.isin, plan.old, plan.option);
  if ((await storageRead(host, listingKey(plan.isin))) !== serializeListing(committed ? plan.option.listing : plan.old)) throw new Stop("changed");
  if ((await storageRead(host, FIX_LISTING_KEY)) !== text) throw new Stop("changed");
  if (!(await visibleAccount(host, id))) throw new Stop("account-hidden");
  const record = await readRecord(host, id, deps);
  if (record.kind === "unreadable") throw new Stop("unprovable");
  if (record.kind === "ok" && record.record.generation !== generation && record.record.to !== null) throw new Stop("changed");
  // Any submission that raced the repair must settle before this account is reset.
  const pending = forgetHold(deps, id, record);
  if (pending) throw new Stop("open-batch", pending.waitMs);
  const ids = deleteIds(await listActivitiesOf(host, id), id);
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

/** A confirmation supplies newly approved accounts or a replacement choice. A retry uses the saved plan. */
export function runListingFix(deps: HostDeps, input?: FixInput): Promise<FixResult<StoredListing>> {
  const { host, locks } = deps;
  return locks.run(FIX_LISTING_KEY, () => attempt(async () => {
    await locks.run(LISTINGS_LOCK, async () => {
      if (!(await waitForListingNames(deps))) throw new Stop("name-pending");
      if (!input) return;
      if ("replacement" in input) {
        const saved = await readListingFix(host);
        if (!saved || saved.text !== input.expected) throw new Stop("changed");
        const { plan } = saved;
        const option = await checkChoice(host, plan.isin, plan.old, input.replacement);
        if ((await storageRead(host, listingKey(plan.isin))) !== serializeListing(plan.old)) throw new Stop("changed");
        if ((await storageRead(host, FIX_LISTING_KEY)) !== saved.text) throw new Stop("changed");
        await storageWrite(host, FIX_LISTING_KEY, planText({ ...plan, option }));
        return;
      }
      const preview = input;
      const current = await previewListingFix(deps, preview.isin, preview.old, preview.option, undefined, preview.expected);
      if (!current.ok) throw new Stop(current.reason, current.waitMs);
      const text = planText(preview);
      if (planText(current.value) !== text || current.value.accounts.some(({ name }, i) => name !== preview.accounts[i].name)) throw new Stop("changed");
      if ((await storageRead(host, listingKey(preview.isin))) !== serializeListing(preview.old)) throw new Stop("changed");
      const saved = preview.expected ? await readListingFix(host) : undefined;
      if (saved?.text !== preview.expected) throw new Stop("changed");
      const accounts = await repairAccounts(deps, saved?.plan);
      if (accounts.unreadable) throw new Stop("unprovable");
      for (const { id, generation } of preview.accounts) {
        const entry = accounts.records.find(({ account }) => account.id === id);
        if (!entry || !entry.account.isActive || entry.account.isArchived) throw new Stop("account-hidden");
        if ((entry.read.kind === "ok" ? entry.read.record.generation : null) !== generation) throw new Stop("changed");
      }
      if ((await storageRead(host, FIX_LISTING_KEY)) !== (preview.expected ?? null)) throw new Stop("fixing");
      await storageWrite(host, FIX_LISTING_KEY, saved ? planText({ ...preview, accounts: [...saved.plan.accounts, ...preview.accounts] }) : text);
    });
    const saved = await readListingFix(host);
    if (!saved) throw new Stop("changed");
    const { plan, text } = saved;
    const { isin, old, option } = plan;
    const next = option.listing;
    const mapping = await storageRead(host, listingKey(isin));
    const committed = mapping === serializeListing(next);
    if (!committed && mapping !== serializeListing(old)) throw new Stop("changed");
    for (const account of plan.accounts) {
      await locks.run(accountLockKey(account.id), () => clearAccount(deps, plan, text, account, committed));
    }

    const result = await confirmListing(host, locks, isin, {
      ...option, ownerKeyValue: await storageRead(host, listingOwnerKey(next.exchangeMic, next.symbol)),
    }, deps, { mapping: committed ? next : old, fixText: text, replaced: old,
      checkFix: async () => {
        await checkCleared(deps, plan);
        if (!committed) await checkChoice(host, isin, old, option);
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
