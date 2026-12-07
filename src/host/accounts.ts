// The account (spec §6 C3, §8 step 2): its facts for C3, read from Wealthfolio, and the first-run
// choice. The choice offers an empty account that passes C3's account rules, or one whose record
// matches the drop's client fingerprint (an earlier import of this client, or an unfinished one to
// recover, §7.2), or creates one with the exact payload the spike confirmed. The chosen account is
// remembered under `client:<fingerprint>`, so the question appears once per client.

import { type AccountFacts, accountFindings } from "../core/index.ts";
import { HostError, asHostError } from "./errors.ts";
import { isAddonRow } from "./normalise.ts";
import { NEW_ACCOUNT, type HostAccount, type HostPort } from "./port.ts";
import { clientKey, readRecord, storageRead, storageWrite } from "./storage.ts";
import type { KeyedQueue } from "./lock.ts";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * C3's facts. `meta` is JSON text on 3.13.1 (`{"accounting":{…}}`); absent, null or without
 * `accounting` means Wealthfolio's defaults. Text that isn't a JSON object, or an `accounting` that
 * isn't one, is a host error.
 */
export function accountFacts(account: HostAccount, foreignActivities: number): AccountFacts {
  if (typeof account.isActive !== "boolean" || typeof account.isArchived !== "boolean") throw new HostError("account-malformed", { field: "flags" });
  for (const field of ["currency", "accountType", "trackingMode"] as const) {
    if (typeof account[field] !== "string") throw new HostError("account-malformed", { field });
  }
  const facts: AccountFacts = {
    isActive: account.isActive, isArchived: account.isArchived, currency: account.currency, accountType: account.accountType,
    trackingMode: account.trackingMode, foreignActivities,
  };
  const meta = account.meta;
  if (meta === undefined || meta === null || meta === "") return facts;
  if (typeof meta !== "string") throw new HostError("account-malformed", { field: "meta" });
  let parsed: unknown;
  try {
    parsed = JSON.parse(meta);
  } catch {
    throw new HostError("account-malformed", { field: "meta" });
  }
  if (!isObject(parsed)) throw new HostError("account-malformed", { field: "meta" });
  const accounting = parsed.accounting;
  if (accounting === undefined || accounting === null) return facts;
  if (!isObject(accounting)) throw new HostError("account-malformed", { field: "meta" });
  const { costBasisMethod, costBasisProfile, poolingScope, lotSelectionStrategy } = accounting;
  return { ...facts, accounting: { costBasisMethod, costBasisProfile, poolingScope, lotSelectionStrategy } };
}

export async function listAccounts(host: HostPort): Promise<HostAccount[]> {
  try {
    const accounts = await host.listAccounts();
    if (!Array.isArray(accounts) || accounts.some((a) => !isObject(a) || typeof a.id !== "string")) throw new HostError("account-malformed", { field: "list" });
    return accounts;
  } catch (e) {
    throw asHostError(e, "accounts.getAll");
  }
}

/** The account by ID, as Wealthfolio lists it now; a host error when it isn't listed. */
export async function findAccount(host: HostPort, accountId: string): Promise<HostAccount> {
  const account = (await listAccounts(host)).find((a) => a.id === accountId);
  if (!account) throw new HostError("account-missing");
  return account;
}

export async function listActivitiesOf(host: HostPort, accountId: string): Promise<unknown[]> {
  try {
    const rows = await host.listActivities(accountId);
    if (!Array.isArray(rows)) throw new HostError("activity-malformed", { field: "list" });
    return rows;
  } catch (e) {
    throw asHostError(e, "activities.getAll");
  }
}

/** Why an account isn't offered on the first-run screen. */
export type NotOfferedReason =
  /** It has activities (foreign or this add-on's) and no record of this client. */
  | "not-empty"
  /** Its add-on record is another client's. */
  | "other-client"
  /** Its add-on record can't be read (spec §7.2: not one this add-on wrote). */
  | "unreadable-record"
  /** It fails C3's account rules: inactive, archived, not INR, not securities, not tracking transactions, or not FIFO. */
  | "account-rules";

export interface AccountChoices {
  /** Accounts the user can pick: empty ones that pass C3, and this client's (recovery included). */
  offered: { account: HostAccount; kind: "empty" | "this-client" }[];
  notOffered: { account: HostAccount; reason: NotOfferedReason }[];
}

/**
 * Every listed account, offered or not (spec §8 step 2). An account with this client's record is
 * offered even when it isn't empty, and even when it fails C3 (the check screen then says why). An
 * account without a record is offered only when it has no activities and passes C3's account rules.
 */
export async function accountChoices(host: HostPort, fingerprint: string): Promise<AccountChoices> {
  const out: AccountChoices = { offered: [], notOffered: [] };
  for (const account of await listAccounts(host)) {
    const record = await readRecord(host, account.id);
    if (record.kind === "unreadable") {
      out.notOffered.push({ account, reason: "unreadable-record" });
      continue;
    }
    if (record.kind === "ok") {
      if (record.record.fingerprint === fingerprint) out.offered.push({ account, kind: "this-client" });
      else out.notOffered.push({ account, reason: "other-client" });
      continue;
    }
    const rows = await listActivitiesOf(host, account.id);
    if (rows.length > 0) {
      out.notOffered.push({ account, reason: "not-empty" });
      continue;
    }
    if (accountFindings(accountFacts(account, 0)).length > 0) {
      out.notOffered.push({ account, reason: "account-rules" });
      continue;
    }
    out.offered.push({ account, kind: "empty" });
  }
  return out;
}

/** The account remembered for this client, if Wealthfolio still lists it. */
export async function rememberedAccount(host: HostPort, fingerprint: string): Promise<HostAccount | undefined> {
  const id = await storageRead(host, clientKey(fingerprint));
  if (id === null) return undefined;
  return (await listAccounts(host)).find((a) => a.id === id);
}

export type ChooseResult = { ok: true; account: HostAccount } | { ok: false; reason: NotOfferedReason | "not-listed" };

/**
 * Remembers the user's pick for this client, once it's checked to be offered now. Serialised on the
 * client's key, so two clicks can't race.
 */
export function chooseAccount(host: HostPort, locks: KeyedQueue, fingerprint: string, accountId: string): Promise<ChooseResult> {
  return locks.run(clientKey(fingerprint), async () => {
    const choices = await accountChoices(host, fingerprint);
    const offered = choices.offered.find((c) => c.account.id === accountId);
    if (!offered) {
      const not = choices.notOffered.find((c) => c.account.id === accountId);
      return { ok: false, reason: not ? not.reason : "not-listed" };
    }
    await storageWrite(host, clientKey(fingerprint), accountId);
    return { ok: true, account: offered.account };
  });
}

/**
 * Creates the account with the exact payload of spec §8 and remembers it for this client. Serialised
 * on the client's key: a second click while the first runs finds the account remembered and returns
 * it instead of creating another.
 */
export function createAccount(host: HostPort, locks: KeyedQueue, fingerprint: string): Promise<HostAccount> {
  return locks.run(clientKey(fingerprint), async () => {
    const remembered = await rememberedAccount(host, fingerprint);
    if (remembered) return remembered;
    let account: HostAccount;
    try {
      account = await host.createAccount({ ...NEW_ACCOUNT });
    } catch (e) {
      throw asHostError(e, "accounts.create");
    }
    if (!isObject(account) || typeof account.id !== "string" || account.id === "") throw new HostError("account-malformed", { field: "created" });
    await storageWrite(host, clientKey(fingerprint), account.id);
    return account;
  });
}

/** How many of a raw activity list are this add-on's (Forget's "none left" check). */
export const addonRowCount = (rows: readonly unknown[]) => rows.filter(isAddonRow).length;
