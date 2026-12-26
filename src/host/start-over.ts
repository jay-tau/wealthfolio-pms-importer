// "Start over" (spec §7.3): every account's saved import history and every confirmed listing cleared,
// once nothing the add-on imported is left in Wealthfolio, so the next drop is a first one. It deletes
// no account and no activity, and keeps each client's account choice, which is asked again by itself
// once the account is gone.
//
// 1. Read again what the screen showed: no add-on activity in any account Wealthfolio lists, and the
//    same archived accounts, whose activities 3.14.0 doesn't list and the user has answered for.
// 2. Forget each account that has a record, as "Forget this account" does (forget.ts).
// 3. On LISTINGS_LOCK, delete each confirmed listing the index names. Before each delete, as one
//    validation group (spec §7.2's tab rule): the accounts, none with a record, and their activities, none the add-on's,
//    then the index, still naming it, and the listing re-read, still the same text. Its name and owner keys go after it, and its index
//    entry last: none is believed without the listing (spec §5), so stopping anywhere leaves nothing
//    to repair, and pressing Start over again clears the rest.

import { type HostAccount } from "./port.ts";
import { listActivitiesOf, readAccounts } from "./accounts.ts";
import type { HostDeps } from "./deps.ts";
import { type HostError, asHostError } from "./errors.ts";
import { type ForgetOutcome, forgetAccount } from "./forget.ts";
import {
  INDEX_KEY, LISTINGS_LOCK, accountsChanged, assetOwnerKey, listingKey, listingNameKey, listingOwnerKey, parseListing, readIndex, unreadableAccounts,
} from "./listings.ts";
import { isAddonRow } from "./normalise.ts";
import { groupStarts } from "./probe.ts";
import { readRecord, storageDelete, storageRead, storageWrite } from "./storage.ts";

type Named = Pick<HostAccount, "id" | "name">;
export interface StartOverReview {
  /** The accounts with a saved history or the add-on's activities, and how many of those each has. */
  accounts: (Named & { count: number })[];
  /** The archived accounts: Wealthfolio doesn't list their activities. */
  archived: Named[];
  /** How many listings are confirmed. */
  listings: number;
}
/** Why it stopped: the user's to clear up first, or something that changed since the screen's reading. */
export type StartOverStop = "activities-remain" | "archived" | "unprovable" | "changed";
export type StartOverOutcome = { /** How many listings it cleared. */ cleared: number } & (
  | { kind: "done" }
  | { kind: "stopped"; reason: StartOverStop }
  /** An account's history couldn't be forgotten, as Forget says it. */
  | { kind: "account"; name: string; outcome: ForgetOutcome }
  | { kind: "failed"; error: HostError });

const named = ({ id, name }: HostAccount): Named => ({ id, name });
const archivedOf = (accounts: readonly HostAccount[]) => accounts.filter(({ isArchived }) => isArchived).map(named).sort((a, b) => (a.id < b.id ? -1 : 1));
const sameAccounts = (a: readonly Named[], b: readonly Named[]) => a.length === b.length && a.every(({ id, name }, i) => id === b[i].id && name === b[i].name);

/** Read-only. Undefined when what's left can't be shown: an account Wealthfolio lists in a form the add-on can't read. */
export async function reviewStartOver({ host, ...session }: HostDeps, signal?: AbortSignal): Promise<StartOverReview | undefined> {
  signal?.throwIfAborted();
  const list = await readAccounts(host);
  if (unreadableAccounts(list)) return undefined;
  const accounts = [];
  for (const account of list.accounts) {
    signal?.throwIfAborted();
    const saved = (await readRecord(host, account.id, session)).kind !== "none";
    const count = account.isArchived ? 0 : (await listActivitiesOf(host, account.id)).filter(isAddonRow).length;
    if (saved || count > 0) accounts.push({ ...named(account), count });
  }
  signal?.throwIfAborted();
  return { accounts, archived: archivedOf(list.accounts), listings: (await readIndex(host)).length };
}

/** `archived`: the archived accounts the user said hold no PMS trades. */
export async function startOver(deps: HostDeps, archived: readonly Named[]): Promise<StartOverOutcome> {
  let cleared = 0;
  try {
    const now = await reviewStartOver(deps);
    if (!now) return { kind: "stopped", reason: "unprovable", cleared };
    if (!sameAccounts(now.archived, archived)) return { kind: "stopped", reason: "archived", cleared };
    if (now.accounts.some(({ count }) => count > 0)) return { kind: "stopped", reason: "activities-remain", cleared };
    for (const { id, name } of now.accounts) {
      const outcome = await forgetAccount(deps, id);
      if (outcome.kind !== "forgotten" && outcome.kind !== "nothing") return { kind: "account", name, outcome, cleared };
    }
    const reason = await deps.locks.run(LISTINGS_LOCK, () => clearListings(deps, archived, () => { cleared++; }));
    return reason ? { kind: "stopped", reason, cleared } : { kind: "done", cleared };
  } catch (e) {
    return { kind: "failed", error: asHostError(e, "start-over"), cleared };
  }
}

/** Why a listing can't be cleared now: something imported may be left, or something changed. */
async function stillImported({ host, ...session }: HostDeps, archived: readonly Named[]): Promise<StartOverStop | undefined> {
  const before = await readAccounts(host);
  if (unreadableAccounts(before)) return "unprovable";
  if (!sameAccounts(archivedOf(before.accounts), archived)) return "archived";
  const scanned = new Set<string>();
  for (const account of before.accounts) {
    // A record: another tab began an import since.
    if ((await readRecord(host, account.id, session)).kind !== "none") return "changed";
    if (account.isArchived) continue;
    if ((await listActivitiesOf(host, account.id)).some(isAddonRow)) return "activities-remain";
    scanned.add(account.id);
  }
  // Archived while its activities were read, an account's would have been hidden; one listed only now had none read.
  return accountsChanged(before.accounts, scanned, await readAccounts(host)) ? "changed" : undefined;
}

async function clearListings(deps: HostDeps, archived: readonly Named[], onCleared: () => void): Promise<StartOverStop | undefined> {
  const { host } = deps;
  const index = await readIndex(host);
  for (const isin of index) {
    const text = await storageRead(host, listingKey(isin));
    if (text !== null) {
      groupStarts("start-over");
      const stop = await stillImported(deps, archived);
      if (stop) return stop;
      if (!(await readIndex(host)).includes(isin) || (await storageRead(host, listingKey(isin))) !== text) return "changed";
      await storageDelete(host, listingKey(isin));
      onCleared();
    }
    // What's left of it means nothing without the listing. Each goes while it's still this ISIN's and the listing is still gone.
    const listing = text === null ? undefined : parseListing(text);
    const owners = listing ? [listingOwnerKey(listing.exchangeMic, listing.symbol), ...(listing.assetId === undefined ? [] : [assetOwnerKey(listing.assetId)])] : [];
    for (const key of owners) {
      groupStarts("old-owner");
      if ((await storageRead(host, key)) === isin && (await storageRead(host, listingKey(isin))) === null) await storageDelete(host, key);
    }
    groupStarts("old-owner");
    if ((await storageRead(host, listingNameKey(isin))) !== null && (await storageRead(host, listingKey(isin))) === null) await storageDelete(host, listingNameKey(isin));
  }
  const gone = new Set<string>();
  for (const isin of index) if ((await storageRead(host, listingKey(isin))) === null) gone.add(isin);
  groupStarts("index");
  const left = (await readIndex(host)).filter((isin) => !gone.has(isin));
  if (left.length > 0) await storageWrite(host, INDEX_KEY, JSON.stringify(left));
  else if (gone.size > 0) await storageDelete(host, INDEX_KEY);
  return undefined;
}
