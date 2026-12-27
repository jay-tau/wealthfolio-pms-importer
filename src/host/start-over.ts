// "Start over" (spec §7.3): the saved import history of every account Wealthfolio lists, and every
// confirmed listing, cleared once nothing the add-on imported is left in Wealthfolio, so the next drop
// is a first one. It deletes no account and no activity, and keeps each client's account choice, which
// is asked again by itself once the account is gone.
//
// 1. Read again what the screen showed: no add-on activity in any account Wealthfolio lists, the same
//    archived accounts, whose activities 3.14.0 doesn't list and the user has answered for, the same
//    listings, and no history but those it showed. Every account with a record must be one Forget can finish, before the first is forgotten.
// 2. Forget each account that has a record, as "Forget this account" does (forget.ts).
// 3. On LISTINGS_LOCK, delete each confirmed listing. Before each delete, as one validation group (spec
//    §7.2's tab rule): the accounts, none with a record, and their activities, none the add-on's, then
//    the index, still naming it, and the listing re-read, still the same text. Its name and owner keys go after it. None is believed
//    without the listing (spec §5), so failing to delete one of those isn't a failure, and stopping
//    anywhere leaves nothing to repair: pressing Start over again clears the rest.
//
// The index keeps its ISINs: one without a listing isn't listed, and another tab may be confirming one
// of them, whose entry must stay.

import type { HostAccount } from "./port.ts";
import { type AccountList, listActivitiesOf, readAccounts } from "./accounts.ts";
import type { HostDeps } from "./deps.ts";
import { type HostError, asHostError } from "./errors.ts";
import { type ForgetOutcome, forgetAccount, mayStillLand } from "./forget.ts";
import { LISTINGS_LOCK, accountsChanged, assetOwnerKey, listingKey, listingNameKey, listingOwnerKey, parseListing, readIndex } from "./listings.ts";
import { isAddonRow } from "./normalise.ts";
import type { HostPort } from "./port.ts";
import { groupStarts } from "./probe.ts";
import { type RecordRead, readRecord, storageDelete, storageRead } from "./storage.ts";

type Named = Pick<HostAccount, "id" | "name">;
export interface StartOverReview {
  /** The accounts with a saved history or the add-on's activities, and how many of those each has. */
  accounts: (Named & { count: number })[];
  /** The archived accounts: Wealthfolio doesn't list their activities. */
  archived: Named[];
  /** The confirmed listings, as saved: one the add-on can't read is cleared like the rest. */
  listings: { isin: string; text: string }[];
  /** Each account's saved history as read, or that it has none: one saved since isn't cleared. */
  records: ReadonlyMap<string, RecordRead>;
}
/**
 * Why it stopped: the user's to clear up first, or something that changed since the screen's reading.
 * "unchecked": what was shown is clear, but whether another tab confirmed a listing meanwhile couldn't be read.
 */
export type StartOverStop = "activities-remain" | "archived" | "unprovable" | "changed" | "unchecked";
export type StartOverOutcome = { /** How many listings it cleared. */ cleared: number } & (
  | { kind: "done" }
  | { kind: "stopped"; reason: StartOverStop }
  /** An account's history can't be forgotten now, as Forget says it. */
  | { kind: "account"; name: string; outcome: ForgetOutcome }
  | { kind: "failed"; error: HostError });

const named = ({ id, name }: HostAccount): Named => ({ id, name });
const archivedOf = ({ accounts }: AccountList) => accounts.filter(({ isArchived }) => isArchived).map(named).sort((a, b) => (a.id < b.id ? -1 : 1));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function readSaved(host: HostPort, signal?: AbortSignal): Promise<StartOverReview["listings"]> {
  const listings = [];
  for (const isin of await readIndex(host)) {
    signal?.throwIfAborted();
    const text = await storageRead(host, listingKey(isin));
    if (text !== null) listings.push({ isin, text });
  }
  return listings;
}

type Stopped = { kind: "stopped"; reason: StartOverStop } | { kind: "account"; name: string; outcome: ForgetOutcome };

/**
 * What's left, read-only. For the clearing (`final`), also why it can't go on: each saved account must be one Forget
 * wouldn't refuse at once. That's asked right before its activities are read, so an import that may still land has
 * had its time, and what it landed is seen; and the accounts and their records are read once more at the end, unchanged.
 */
async function readLeft(deps: HostDeps, final: boolean, signal?: AbortSignal): Promise<StartOverReview | Stopped> {
  const { host } = deps;
  signal?.throwIfAborted();
  const list = await readAccounts(host);
  // Even one whose ID the add-on could never import into: an activity can have been moved there.
  if (list.unusable > 0) return { kind: "stopped", reason: "unprovable" };
  const accounts = [];
  const scanned = new Set<string>();
  const saved = new Set<string>();
  const records = new Map<string, RecordRead>();
  for (const account of list.accounts) {
    signal?.throwIfAborted();
    const record = await readRecord(host, account.id, deps);
    signal?.throwIfAborted();
    records.set(account.id, record);
    if (record.kind !== "none") {
      saved.add(account.id);
      const outcome = !final ? undefined : isHidden(account) ? HIDDEN : mayStillLand(deps, account.id, record);
      if (outcome) return { kind: "account", name: account.name, outcome };
    }
    let count = 0;
    if (!account.isArchived) {
      count = (await listActivitiesOf(host, account.id)).filter(isAddonRow).length;
      scanned.add(account.id);
    }
    if (saved.has(account.id) || count > 0) accounts.push({ ...named(account), count });
  }
  signal?.throwIfAborted();
  const review = { accounts, archived: archivedOf(list), listings: await readSaved(host, signal), records };
  if (!final) return review;
  const after = await readAccounts(host);
  if (after.unusable > 0) return { kind: "stopped", reason: "unprovable" };
  const hidden = after.accounts.find((account) => saved.has(account.id) && isHidden(account));
  if (hidden) return { kind: "account", name: hidden.name, outcome: HIDDEN };
  if (!same(archivedOf(after), review.archived)) return { kind: "stopped", reason: "archived" };
  if (accountsChanged(list.accounts, scanned, after)) return { kind: "stopped", reason: "changed" };
  // An import another tab began into an account already read: its rows may be on their way.
  for (const { id, name } of after.accounts) {
    const record = await readRecord(host, id, deps);
    const outcome = record.kind === "none" ? undefined : mayStillLand(deps, id, record);
    if (outcome) return { kind: "account", name, outcome };
    if (!same(record, records.get(id))) return { kind: "stopped", reason: "changed" };
  }
  return review;
}

const HIDDEN = { kind: "account-hidden" } as const;
const isHidden = ({ isArchived, isActive }: HostAccount) => isArchived || !isActive;

/** Read-only. Undefined when what's left can't be shown: Wealthfolio listed an account the add-on can't read. */
export async function reviewStartOver(deps: HostDeps, signal?: AbortSignal): Promise<StartOverReview | undefined> {
  const left = await readLeft(deps, false, signal);
  return "kind" in left ? undefined : left;
}

/** Clears what `review` showed; the user has said that its archived accounts hold none of the add-on's activities. */
export async function startOver(deps: HostDeps, review: StartOverReview): Promise<StartOverOutcome> {
  let cleared = 0;
  try {
    // No history goes unless every one left can, and nothing imported is left in any account: asked before each.
    let shown = review.records;
    for (;;) {
      const now = await readLeft(deps, true);
      if ("kind" in now) return { ...now, cleared };
      if (!same(now.archived, review.archived)) return { kind: "stopped", reason: "archived", cleared };
      if (now.accounts.some(({ count }) => count > 0)) return { kind: "stopped", reason: "activities-remain", cleared };
      if (!same(now.listings, review.listings)) return { kind: "stopped", reason: "changed", cleared };
      // Only the histories shown are cleared: one saved since, in any account, is another tab's. (One forgotten since is no matter.)
      if (now.accounts.some(({ id }) => !same(now.records.get(id), shown.get(id)))) return { kind: "stopped", reason: "changed", cleared };
      const [next] = now.accounts;
      if (!next) break;
      const { id, name } = next;
      const outcome = await forgetAccount(deps, id, { expected: shown.get(id) });
      // From now on, what this pass found but this one: a history cleared, or gone by now, is another tab's if it's found again.
      shown = new Map([...now.records].filter(([other]) => other !== id));
      if (outcome.kind === "stopped") return { kind: "stopped", reason: "changed", cleared };
      // (Said as Start over says it: its panel names the account, and what to watch for before deleting anything.)
      if (outcome.kind === "activities-remain") return { kind: "stopped", reason: "activities-remain", cleared };
      const gone = outcome.kind === "forgotten" || (outcome.kind === "failed" && outcome.recordState === "gone");
      if (!gone) return { kind: "account", name, outcome, cleared };
    }
    const reason = await deps.locks.run(LISTINGS_LOCK, () => clearListings(deps, review, () => { cleared++; }));
    return reason ? { kind: "stopped", reason, cleared } : { kind: "done", cleared };
  } catch (e) {
    return { kind: "failed", error: asHostError(e, "start-over"), cleared };
  }
}

/** Why a listing can't be cleared now: something imported may be left, or something changed. */
async function stillImported({ host, ...session }: HostDeps, archived: readonly Named[]): Promise<StartOverStop | undefined> {
  const before = await readAccounts(host);
  if (before.unusable > 0) return "unprovable";
  if (!same(archivedOf(before), archived)) return "archived";
  const scanned = new Set<string>();
  for (const account of before.accounts) {
    // A record: another tab began an import since.
    if ((await readRecord(host, account.id, session)).kind !== "none") return "changed";
    if (account.isArchived) continue;
    if ((await listActivitiesOf(host, account.id)).some(isAddonRow)) return "activities-remain";
    scanned.add(account.id);
  }
  // Archived while its activities were read, an account's would have been hidden; one listed only now had none read.
  const after = await readAccounts(host);
  if (after.unusable > 0) return "unprovable";
  if (!same(archivedOf(after), archived)) return "archived";
  return accountsChanged(before.accounts, scanned, after) ? "changed" : undefined;
}

async function clearListings(deps: HostDeps, { archived, listings }: StartOverReview, onCleared: () => void): Promise<StartOverStop | undefined> {
  const { host } = deps;
  for (const { isin, text } of listings) {
    groupStarts("start-over");
    const stop = await stillImported(deps, archived);
    if (stop) return stop;
    if (!(await readIndex(host)).includes(isin) || (await storageRead(host, listingKey(isin))) !== text) return "changed";
    try {
      await storageDelete(host, listingKey(isin));
    } catch (e) {
      // Its reply was lost, perhaps: gone is gone.
      if ((await storageRead(host, listingKey(isin))) !== null) throw e;
    }
    onCleared();
    await tidy(host, isin, text);
  }
  // Confirmed meanwhile by another tab, a listing stays, and it says so, or that it couldn't look.
  const left = await readSaved(host).catch(() => undefined);
  return !left ? "unchecked" : left.length > 0 ? "changed" : undefined;
}

/** What's left of a cleared listing: each key goes while it's still this ISIN's and the listing is still gone. Nothing reads one that stays. */
async function tidy(host: HostPort, isin: string, text: string): Promise<void> {
  const listing = parseListing(text);
  const owners = listing ? [listingOwnerKey(listing.exchangeMic, listing.symbol), ...(listing.assetId === undefined ? [] : [assetOwnerKey(listing.assetId)])] : [];
  try {
    for (const key of [...owners, listingNameKey(isin)]) {
      groupStarts("old-owner");
      const value = await storageRead(host, key);
      const its = key === listingNameKey(isin) ? value !== null : value === isin;
      if (its && (await storageRead(host, listingKey(isin))) === null) await storageDelete(host, key);
    }
  } catch {
    // It stays, unread.
  }
}
