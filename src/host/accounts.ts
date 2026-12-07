// The account (spec §6 C3, §8 step 2): its facts for C3, read from Wealthfolio, and the first-run
// choice. The choice offers an empty account that passes C3's account rules, or one whose record
// matches the drop's client fingerprint (an earlier import of this client, or an unfinished one to
// recover, §7.2), or creates one with the exact payload the spike confirmed. The chosen account is
// remembered under `client:<fingerprint>`, so the question appears once per client.

import { type AccountFacts, accountFindings } from "../core/index.ts";
import { HostError, asHostError } from "./errors.ts";
import { NEW_ACCOUNT, type HostAccount, type HostPort } from "./port.ts";
import { clientKey, readRecord, storageRead, storageWrite } from "./storage.ts";
import type { KeyedQueue } from "./lock.ts";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * An account ID the add-on can name keys with: 1 to 43 of A–Z a–z 0–9 _ . - (a UUID is 36), so
 * `interval:<id>:<generation>:<date>` stays within the host's 128 characters with any generation
 * the add-on makes (up to 64). An empty ID is refused: 3.13.1 reads every account for `getAll("")`.
 */
export const ACCOUNT_ID = /^[A-Za-z0-9_.-]{1,43}$/;
export const validAccountId = (id: unknown): id is string => typeof id === "string" && ACCOUNT_ID.test(id);

// ---------------------------------------------------------------------------------------------------
// meta.accounting, as Wealthfolio v3.13.1 reads it (accounts_model.rs, AccountAccountingSettingsMeta)

const ACCOUNTING_FIELDS = [
  ["costBasisMethod", "cost_basis_method", ["FIFO", "LIFO", "HIFO", "WAC"], "FIFO"],
  ["costBasisProfile", "cost_basis_profile", ["GENERIC", "CANADA_ACB"], "GENERIC"],
  ["poolingScope", "pooling_scope", ["ACCOUNT", "PORTFOLIO"], "ACCOUNT"],
  ["lotSelectionStrategy", "lot_selection_strategy", ["SPECIFIC_ID", "HIGHEST_COST", "LOWEST_COST"], null],
] as const;

export type Accounting =
  | { ok: true; costBasisMethod: string; costBasisProfile: string; poolingScope: string; lotSelectionStrategy: string | null }
  | { ok: false };

/**
 * `meta.accounting` with 3.13.1's rules: `meta` null, absent or blank, or without `accounting`, is
 * the defaults (FIFO, GENERIC, ACCOUNT, no lot selection); each field is camelCase or its snake_case
 * alias (both at once is an error), null or absent being its default; values are the enums'
 * case-sensitive names. Text that isn't JSON, an `accounting` that's null or not an object, and an
 * unknown value are errors there, so the account can't be calculated: unreadable here.
 */
export function parseAccounting(meta: unknown): Accounting {
  const defaults = { ok: true as const, costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null };
  if (meta === undefined || meta === null || (typeof meta === "string" && meta.trim() === "")) return defaults;
  let parsed: unknown = meta;
  if (typeof meta === "string") {
    try {
      parsed = JSON.parse(meta);
    } catch {
      return { ok: false };
    }
  }
  if (!isObject(parsed)) return { ok: false };
  if (!("accounting" in parsed)) return defaults;
  const a = parsed.accounting;
  if (!isObject(a)) return { ok: false };
  const out: Record<string, string | null> = {};
  for (const [camel, snake, values, fallback] of ACCOUNTING_FIELDS) {
    if (camel in a && snake in a) return { ok: false };
    const v = camel in a ? a[camel] : a[snake];
    if (v === undefined || v === null) out[camel] = fallback;
    else if (typeof v === "string" && (values as readonly string[]).includes(v)) out[camel] = v;
    else return { ok: false };
  }
  return { ok: true, ...(out as Omit<Extract<Accounting, { ok: true }>, "ok">) };
}

/**
 * C3's facts. `meta.accounting` is resolved as 3.13.1 resolves it (parseAccounting); one it can't
 * read is a cost basis that isn't FIFO, generic and per account, so C3 fails.
 */
export function accountFacts(account: HostAccount, foreignActivities: number): AccountFacts {
  if (typeof account.isActive !== "boolean" || typeof account.isArchived !== "boolean") throw new HostError("account-malformed", { field: "flags" });
  for (const field of ["currency", "accountType", "trackingMode"] as const) {
    if (typeof account[field] !== "string") throw new HostError("account-malformed", { field });
  }
  const parsed = parseAccounting(account.meta);
  const accounting = parsed.ok
    ? { costBasisMethod: parsed.costBasisMethod, costBasisProfile: parsed.costBasisProfile, poolingScope: parsed.poolingScope, lotSelectionStrategy: parsed.lotSelectionStrategy }
    : { costBasisMethod: "UNREADABLE", costBasisProfile: "UNREADABLE", poolingScope: "UNREADABLE", lotSelectionStrategy: "UNREADABLE" };
  return {
    isActive: account.isActive, isArchived: account.isArchived, currency: account.currency, accountType: account.accountType,
    trackingMode: account.trackingMode, foreignActivities, accounting,
  };
}

/** Wealthfolio's accounts, archived ones included (port.ts). */
export async function listAccounts(host: HostPort): Promise<HostAccount[]> {
  try {
    const accounts = await host.listAccounts();
    if (!Array.isArray(accounts) || accounts.some((a) => !isObject(a) || typeof a.id !== "string")) throw new HostError("account-malformed", { field: "list" });
    return accounts;
  } catch (e) {
    throw asHostError(e, "accounts.getAll");
  }
}

/** An account the add-on can work with: a usable ID and a name to show. */
const usable = (a: HostAccount) => validAccountId(a.id) && typeof a.name === "string";

/** The account by ID, as Wealthfolio lists it now; a host error when it isn't listed or usable. */
export async function findAccount(host: HostPort, accountId: string): Promise<HostAccount> {
  if (!validAccountId(accountId)) throw new HostError("account-malformed", { field: "id" });
  const account = (await listAccounts(host)).find((a) => a.id === accountId);
  if (!account) throw new HostError("account-missing");
  if (!usable(account)) throw new HostError("account-malformed", { field: "name" });
  return account;
}

/**
 * The account's activities. A result that isn't a list of objects is a host error: `[null]` must
 * never read as "no add-on activity".
 */
export async function listActivitiesOf(host: HostPort, accountId: string): Promise<unknown[]> {
  if (!validAccountId(accountId)) throw new HostError("account-malformed", { field: "id" });
  try {
    const rows = await host.listActivities(accountId);
    if (!Array.isArray(rows)) throw new HostError("activity-malformed", { field: "list" });
    const bad = rows.findIndex((r) => !isObject(r));
    if (bad >= 0) throw new HostError("activity-malformed", { row: bad + 1, field: "row" });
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
  | "account-rules"
  /** Wealthfolio returned it, or its activities, in a form this add-on can't use (its ID, name or flags). */
  | "unreadable-account";

export interface AccountChoices {
  /** Accounts the user can pick: empty ones that pass C3, and this client's (recovery included). */
  offered: { account: HostAccount; kind: "empty" | "this-client" }[];
  notOffered: { account: HostAccount; reason: NotOfferedReason }[];
}

/** One account's place on the first-run screen. */
async function choiceOf(host: HostPort, account: HostAccount, fingerprint: string): Promise<{ offered: "empty" | "this-client" } | { reason: NotOfferedReason }> {
  if (!usable(account)) return { reason: "unreadable-account" };
  const record = await readRecord(host, account.id);
  if (record.kind === "unreadable") return { reason: "unreadable-record" };
  if (record.kind === "ok") return record.record.fingerprint === fingerprint ? { offered: "this-client" } : { reason: "other-client" };
  let facts: AccountFacts;
  try {
    facts = accountFacts(account, 0);
  } catch (e) {
    if (e instanceof HostError) return { reason: "unreadable-account" };
    throw e;
  }
  // An archived account's activities aren't listed, so it can't be shown to be empty; C3 fails it anyway.
  if (accountFindings(facts).length > 0) return { reason: "account-rules" };
  let rows: unknown[];
  try {
    rows = await listActivitiesOf(host, account.id);
  } catch (e) {
    if (e instanceof HostError && e.code === "activity-malformed") return { reason: "unreadable-account" };
    throw e;
  }
  return rows.length > 0 ? { reason: "not-empty" } : { offered: "empty" };
}

/**
 * Every listed account, offered or not (spec §8 step 2). An account with this client's record is
 * offered even when it isn't empty, and even when it fails C3 (the check screen then says why). An
 * account without a record is offered only when it has no activities and passes C3's account rules.
 * One account Wealthfolio returns in a form the add-on can't use isn't offered, and doesn't stop the
 * others.
 */
export async function accountChoices(host: HostPort, fingerprint: string): Promise<AccountChoices> {
  const out: AccountChoices = { offered: [], notOffered: [] };
  for (const account of await listAccounts(host)) {
    const c = await choiceOf(host, account, fingerprint);
    if ("offered" in c) out.offered.push({ account, kind: c.offered });
    else out.notOffered.push({ account, reason: c.reason });
  }
  return out;
}

/**
 * The account remembered for this client, while Wealthfolio lists it and it isn't another client's:
 * two clients can pick one empty account before either imports, and once the other client's record
 * is there, this one's choice is asked again (spec §8 step 2).
 */
export async function rememberedAccount(host: HostPort, fingerprint: string): Promise<HostAccount | undefined> {
  const id = await storageRead(host, clientKey(fingerprint));
  // (Equivalent mutant, step 7 round 2 sweep A26: `usable` below checks the ID too; this only
  // saves listing the accounts.)
  if (id === null || !validAccountId(id)) return undefined;
  const account = (await listAccounts(host)).find((a) => a.id === id);
  if (!account || !usable(account)) return undefined;
  const record = await readRecord(host, id);
  if (record.kind === "ok" && record.record.fingerprint !== fingerprint) return undefined;
  return account;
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

export type CreateResult =
  | { ok: true; account: HostAccount }
  /** Wealthfolio didn't confirm the account (no reply, or one without an ID): it may exist. Refresh the choices first. */
  | { ok: false; reason: "uncertain" }
  /** Created, but the choice couldn't be saved (tried twice): it's listed as an empty account to pick. */
  | { ok: false; reason: "not-remembered"; account: HostAccount };

/**
 * Creates the account with the exact payload of spec §8 and remembers it for this client. Serialised
 * on the client's key: a second click while the first runs finds the account remembered and returns
 * it. When Wealthfolio's reply is lost, the account may exist, so the screen refreshes the choices
 * (where it's offered as empty) before another create; when saving the choice fails, it's retried
 * once with the known ID.
 */
export function createAccount(host: HostPort, locks: KeyedQueue, fingerprint: string): Promise<CreateResult> {
  return locks.run(clientKey(fingerprint), async () => {
    const remembered = await rememberedAccount(host, fingerprint);
    if (remembered) return { ok: true, account: remembered };
    let account: HostAccount;
    try {
      account = await host.createAccount({ ...NEW_ACCOUNT });
    } catch {
      return { ok: false, reason: "uncertain" };
    }
    if (!isObject(account) || !validAccountId(account.id)) return { ok: false, reason: "uncertain" };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await storageWrite(host, clientKey(fingerprint), account.id);
        return { ok: true, account };
      } catch {
        // Tried again once below.
      }
    }
    return { ok: false, reason: "not-remembered", account };
  });
}
