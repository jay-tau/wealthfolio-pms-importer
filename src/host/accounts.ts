// The account (spec §6 C3, §8 step 2): its facts for C3, read from Wealthfolio, and the first-run
// choice. The choice offers an empty account that passes C3's account rules, or one whose record
// matches the drop's client fingerprint (an earlier import of this client, or an unfinished one to
// recover, §7.2), or creates one with the exact payload the spike confirmed. The chosen account is
// remembered under `client:<fingerprint>`, so the question appears once per client.

import { type AccountFacts, accountFindings } from "../core/index.ts";
import { canonical } from "./canonical.ts";
import { RUST_TRIM, rustTrim } from "./identity.ts";
import { HostError, asHostError } from "./errors.ts";
import { groupStarts } from "./probe.ts";
import { type Clock, NEW_ACCOUNT, type HostAccount, type HostPort, realClock } from "./port.ts";
import { FIX_LISTING_KEY, type Session, clientKey, readRecord, readRecordText, storageRead, storageWrite } from "./storage.ts";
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
// meta.accounting, as Wealthfolio v3.13.1 reads it (accounts_model.rs, `accounting_settings` and
// AccountAccountingSettingsMeta)

const ACCOUNTING_FIELDS = [
  ["costBasisMethod", "cost_basis_method", ["FIFO", "LIFO", "HIFO", "WAC"], "FIFO"],
  ["costBasisProfile", "cost_basis_profile", ["GENERIC", "CANADA_ACB"], "GENERIC"],
  ["poolingScope", "pooling_scope", ["ACCOUNT", "PORTFOLIO"], "ACCOUNT"],
  ["lotSelectionStrategy", "lot_selection_strategy", ["SPECIFIC_ID", "HIGHEST_COST", "LOWEST_COST"], null],
] as const;
/** The struct's other fields: any JSON value, and two texts. Each with its alias, too. */
const OTHER_FIELDS = [
  ["settingsJson", "settings_json", "any"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
] as const;


/** serde_json's recursion limit (1.0.154, the version 3.13.1 pins): the 128th nested array or object is an error. */
const SERDE_MAX_DEPTH = 128;

/**
 * serde_json's reserved key prefix: with its `raw_value` feature, which 3.13.1's build enables (the
 * market-data crate asks for it, and Cargo turns it on for every crate), an object whose first key is
 * `$serde_json::private::RawValue` is read as the JSON its string holds, not as an object.
 */
const SERDE_PRIVATE = "$serde_json::private::";

/**
 * Whether JSON text, already valid to `JSON.parse`, passes what serde_json 1.0.154 also refuses,
 * checked on the raw tokens, so a value a duplicate key later overwrites (`{"x":1e999,"x":0}`,
 * which serde parses, and refuses, before keeping the last) counts too: a number out of a double's
 * range, a lone surrogate (an escaped high surrogate not followed by an escaped low one, or a low
 * one alone), and the 128th nested array or object. Failing closed, it also refuses any key that
 * starts with serde_json's reserved prefix (SERDE_PRIVATE), at any depth, overwritten or not: such a
 * document isn't read here as 3.13.1 reads it. (Duplicate keys themselves aren't seen here: both
 * readers keep a key's last value.)
 */
function serdeTokensOk(text: string): boolean {
  let depth = 0;
  const NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const start = i;
      /** An escaped high surrogate waiting for its escaped low one; a raw one for its raw low one. */
      let escHigh = false;
      let rawHigh = false;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\") {
          if (rawHigh) return false;
          if (text[i + 1] !== "u") {
            if (escHigh) return false;
            i++;
            continue;
          }
          const code = parseInt(text.slice(i + 2, i + 6), 16);
          i += 5;
          if (code >= 0xd800 && code <= 0xdbff) {
            if (escHigh) return false;
            escHigh = true;
          } else if (code >= 0xdc00 && code <= 0xdfff) {
            if (!escHigh) return false;
            escHigh = false;
          } else if (escHigh) return false;
          continue;
        }
        if (escHigh) return false;
        const c = text.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          if (rawHigh) return false;
          rawHigh = true;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          if (!rawHigh) return false;
          rawHigh = false;
        } else if (rawHigh) return false;
      }
      if (escHigh || rawHigh) return false;
      // A key (a string a colon follows) in serde_json's reserved namespace, however it's escaped.
      let next = i + 1;
      while (next < text.length && " \t\n\r".includes(text[next])) next++;
      if (text[next] === ":" && (JSON.parse(text.slice(start, i + 1)) as string).startsWith(SERDE_PRIVATE)) return false;
      continue;
    }
    if (ch === "[" || ch === "{") {
      if (++depth >= SERDE_MAX_DEPTH) return false;
    } else if (ch === "]" || ch === "}") depth--;
    else if (ch === "-" || (ch >= "0" && ch <= "9")) {
      NUMBER.lastIndex = i;
      const m = NUMBER.exec(text)!;
      if (!Number.isFinite(Number(m[0]))) return false;
      i += m[0].length - 1;
    }
  }
  return true;
}

/**
 * JSON text as `serde_json::from_str::<Value>` reads it in 3.13.1, or undefined where it refuses:
 * what `JSON.parse` refuses, and what serdeTokensOk finds. Duplicate keys keep the last, in both.
 */
export function serdeJsonValue(text: string): { value: unknown } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return serdeTokensOk(text) ? { value } : undefined;
}

export type Accounting =
  | { ok: true; costBasisMethod: string; costBasisProfile: string; poolingScope: string; lotSelectionStrategy: string | null }
  | { ok: false };

/**
 * A unit variant's name as serde_json 1.0.154's `Value` deserializer reads one (value/de.rs's
 * deserialize_enum and unit_variant): a string, or the externally tagged form, an object with one
 * key and a null payload (`{"FIFO":null}`); undefined for anything else (an empty object, two keys, a
 * payload that isn't null).
 */
function unitVariant(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (!isObject(v)) return undefined;
  const keys = Object.keys(v);
  return keys.length === 1 && v[keys[0]] === null ? keys[0] : undefined;
}

/**
 * `meta.accounting` with 3.13.1's rules. `meta` is text: absent, null or blank (after Rust's trim) is
 * the defaults (FIFO, GENERIC, ACCOUNT, no lot selection); text that isn't JSON as serde_json reads
 * it (serdeJsonValue: the whole document, before any default applies) is an error; JSON
 * with no `accounting` member (an object without one, or `[]`, `null`, a number or a string, where
 * serde's `get` finds nothing) is the defaults; an `accounting` that's null or not an object is an
 * error. Inside it, each field is camelCase or its snake_case alias (both at once is an error, for
 * every field the struct has); a null or absent field is its default; the enums take their exact
 * names, as text or externally tagged (unitVariant: `{"FIFO":null}`); `settingsJson` may be any
 * value and `createdAt`/`updatedAt` must be text; other members are ignored. An error means Wealthfolio can't calculate the account: unreadable here. A `meta`
 * that isn't text isn't one 3.13.1 returns: unreadable too.
 */
export function parseAccounting(meta: unknown): Accounting {
  const defaults = { ok: true as const, costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null };
  if (meta === undefined || meta === null) return defaults;
  if (typeof meta !== "string") return { ok: false };
  const raw = meta.replace(RUST_TRIM, "");
  if (raw === "") return defaults;
  const json = serdeJsonValue(raw);
  if (!json) return { ok: false };
  const parsed = json.value;
  if (!isObject(parsed) || !Object.prototype.hasOwnProperty.call(parsed, "accounting")) return defaults;
  const a = parsed.accounting;
  if (!isObject(a)) return { ok: false };
  const has = (k: string) => Object.prototype.hasOwnProperty.call(a, k);
  for (const [camel, snake, kind] of OTHER_FIELDS) {
    if (has(camel) && has(snake)) return { ok: false };
    const v = has(camel) ? a[camel] : a[snake];
    if (kind === "text" && v !== undefined && v !== null && typeof v !== "string") return { ok: false };
  }
  const out: Record<string, string | null> = {};
  for (const [camel, snake, values, fallback] of ACCOUNTING_FIELDS) {
    if (has(camel) && has(snake)) return { ok: false };
    const v = has(camel) ? a[camel] : a[snake];
    const name = unitVariant(v);
    if (v === undefined || v === null) out[camel] = fallback;
    else if (name !== undefined && (values as readonly string[]).includes(name)) out[camel] = name;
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

/**
 * An account entry the add-on can use: an object with a usable ID, a name to show (not blank), the two flags as
 * booleans, and its currency, type and tracking mode as text. Whether it passes C3 is another matter.
 */
export function wellFormedAccount(a: unknown): a is HostAccount {
  // A name blank under Rust's trim (Wealthfolio's) labels nothing.
  return isObject(a) && validAccountId(a.id) && typeof a.name === "string" && a.name.replace(RUST_TRIM, "") !== "" && typeof a.isActive === "boolean"
    && typeof a.isArchived === "boolean"
    && typeof a.currency === "string" && typeof a.accountType === "string" && typeof a.trackingMode === "string";
}

export interface AccountList {
  /** The well-formed entries. */
  accounts: HostAccount[];
  /** How many entries aren't (shown as a count; never offered). */
  unusable: number;
  /** The text IDs those entries carry, so a lookup can tell "malformed" from "not listed". */
  unusableIds: Set<string>;
}

/**
 * Wealthfolio's accounts, archived ones included (port.ts), split into the well-formed and a count
 * of the rest: one entry the add-on can't use doesn't hide the others. A reply that isn't a list is
 * a host error. What needs proof that an account has no add-on trades (the mapping guard) counts an
 * unusable entry against it.
 */
export async function readAccounts(host: HostPort): Promise<AccountList> {
  let reply: unknown;
  try {
    reply = await host.listAccounts();
  } catch (e) {
    throw asHostError(e, "accounts.getAll");
  }
  if (!Array.isArray(reply)) throw new HostError("account-malformed", { call: "accounts.getAll", field: "list" });
  const out: AccountList = { accounts: [], unusable: 0, unusableIds: new Set() };
  for (const a of reply) {
    if (wellFormedAccount(a)) out.accounts.push(a);
    else {
      out.unusable++;
      if (isObject(a) && typeof a.id === "string") out.unusableIds.add(a.id);
    }
  }
  return out;
}

/** The account by ID, as Wealthfolio lists it now; a host error when it isn't listed, or isn't well-formed. */
export async function findAccount(host: HostPort, accountId: string): Promise<HostAccount> {
  if (!validAccountId(accountId)) throw new HostError("account-malformed", { field: "id" });
  const list = await readAccounts(host);
  const account = list.accounts.find((a) => a.id === accountId);
  if (account) return account;
  throw list.unusableIds.has(accountId) ? new HostError("account-malformed", { field: "entry" }) : new HostError("account-missing");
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
  /** Entries Wealthfolio returned that the add-on can't read (no usable ID, name or flags): counted, not shown. */
  unreadable: number;
}

/** One account's place on the first-run screen. */
async function choiceOf(host: HostPort, account: HostAccount, fingerprint: string, session?: Session): Promise<{ offered: "empty" | "this-client" } | { reason: NotOfferedReason }> {
  const record = await readRecord(host, account.id, session);
  if (record.kind === "unreadable") return { reason: "unreadable-record" };
  if (record.kind === "ok") return record.record.fingerprint === fingerprint ? { offered: "this-client" } : { reason: "other-client" };
  const facts = accountFacts(account, 0);
  // An archived account's activities aren't listed, so it can't be shown to be empty; C3 fails it anyway.
  if (accountFindings(facts).length > 0) return { reason: "account-rules" };
  let rows: unknown[];
  try {
    rows = await listActivitiesOf(host, account.id);
  } catch (e) {
    if (e instanceof HostError && e.code === "activity-malformed") return { reason: "unreadable-account" };
    throw e;
  }
  if (rows.length > 0) return { reason: "not-empty" };
  // An empty read proves emptiness only for an account still listed, active and not archived (3.13.1
  // hides an archived account's rows) with the facts C3 passed: archived while the rows were read,
  // it would read as empty.
  const again = (await readAccounts(host)).accounts.find((a) => a.id === account.id);
  if (!again || canonical(accountFacts(again, 0)) !== canonical(facts)) return { reason: "account-rules" };
  return { offered: "empty" };
}

/**
 * Every listed account, offered or not (spec §8 step 2). An account with this client's record is
 * offered even when it isn't empty, and even when it fails C3 (the check screen then says why). An
 * account without a record is offered only when it has no activities and passes C3's account rules.
 * An entry Wealthfolio returns in a form the add-on can't use (wellFormedAccount) is only counted,
 * and doesn't stop the others.
 */
export async function accountChoices(host: HostPort, fingerprint: string, session?: Session): Promise<AccountChoices> {
  const list = await readAccounts(host);
  const out: AccountChoices = { offered: [], notOffered: [], unreadable: list.unusable };
  for (const account of list.accounts) {
    const c = await choiceOf(host, account, fingerprint, session);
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
export async function rememberedAccount(host: HostPort, fingerprint: string, session?: Session): Promise<HostAccount | undefined> {
  const id = await storageRead(host, clientKey(fingerprint));
  // (Equivalent mutant, step 7 round 2 sweep A26: only well-formed accounts, whose IDs are valid,
  // are looked through below; this only saves listing the accounts.)
  if (id === null || !validAccountId(id)) return undefined;
  const account = (await readAccounts(host)).accounts.find((a) => a.id === id);
  if (!account) return undefined;
  const record = await readRecord(host, id, session);
  if (record.kind === "ok" && record.record.fingerprint !== fingerprint) return undefined;
  return account;
}

export type ChooseResult =
  | { ok: true; account: HostAccount }
  /** "chosen-elsewhere": this client already has another account it can use, saved meanwhile (another tab): it isn't replaced. */
  | { ok: false; reason: NotOfferedReason | "not-listed" | "changed" | "chosen-elsewhere" };

/**
 * Remembers the user's pick for this client, once it's checked to be offered now. Serialised on the
 * client's key, so two clicks can't race.
 */
export function chooseAccount(host: HostPort, locks: KeyedQueue, fingerprint: string, accountId: string, session?: Session): Promise<ChooseResult> {
  return locks.run(clientKey(fingerprint), async () => {
    if (!validAccountId(accountId)) return { ok: false, reason: "not-listed" };
    const record = await readRecordText(host, accountId, session);
    const choices = await accountChoices(host, fingerprint, session);
    const offered = choices.offered.find((c) => c.account.id === accountId);
    if (!offered) {
      const not = choices.notOffered.find((c) => c.account.id === accountId);
      return { ok: false, reason: not ? not.reason : "not-listed" };
    }
    // The final validation (spec §7.2's tab rule): the account read again and judged again (its
    // record, facts, emptiness and the re-check after an empty read), then its record re-read right
    // before the write it decided.
    groupStarts("choice");
    const now = (await readAccounts(host)).accounts.find((a) => a.id === accountId);
    const again = now ? await choiceOf(host, now, fingerprint, session) : undefined;
    // Either offer still allows the choice (an empty account that became this client's, or this
    // client's that was forgotten and is empty now): only one no longer offered stops it.
    if (!again || !("offered" in again)) return { ok: false, reason: "changed" };
    if ((await readRecordText(host, accountId, session)) !== record) return { ok: false, reason: "changed" };
    // This client's saved choice: another account it can still use (listed, not another client's),
    // saved by another tab since this screen read it, isn't replaced; two accounts each importing
    // the same statements would follow whichever was saved last. Read last, right before the write;
    // judging an old choice reads other things, so then the record and the choice are read again.
    const saved = await storageRead(host, clientKey(fingerprint));
    if (saved !== null && saved !== accountId) {
      const usable = await rememberedAccount(host, fingerprint, session);
      if (usable && usable.id !== accountId) return { ok: false, reason: "chosen-elsewhere" };
      if ((await readRecordText(host, accountId, session)) !== record) return { ok: false, reason: "changed" };
      if ((await storageRead(host, clientKey(fingerprint))) !== saved) return { ok: false, reason: "changed" };
    }
    if ((await storageRead(host, FIX_LISTING_KEY)) !== null) throw new HostError("fixing-listing");
    await storageWrite(host, clientKey(fingerprint), accountId);
    return { ok: true, account: offered.account };
  });
}

export type CreateResult =
  /** The account created and remembered; `chosenBefore`: a choice saved before this create (another tab's), which stands: nothing was created. */
  | { ok: true; account: HostAccount; chosenBefore?: true }
  /**
   * Wealthfolio didn't confirm the account (no reply, or not a well-formed account): it may exist,
   * and may still appear (3.13.1's client gives up after 60 s without cancelling). `dispatchedAt`:
   * when the create was sent (monotonic).
   */
  | { ok: false; reason: "uncertain"; dispatchedAt: number }
  /** Created, but the choice couldn't be saved (tried twice): it's listed as an empty account to pick. */
  | { ok: false; reason: "not-remembered"; account: HostAccount }
  /** Created, but another client's record is on it already (that client picked it, empty, meanwhile): not remembered. */
  | { ok: false; reason: "other-client"; account: HostAccount }
  /** Created, but no longer one the first run offers (archived, its facts changed, or not empty since): not remembered. */
  | { ok: false; reason: "unusable"; account: HostAccount }
  /** An earlier create for this client may still land (createPending): none is sent until it's settled. */
  | { ok: false; reason: "pending"; name: string }
  | { ok: false; reason: "invalid-name" }
  /** This client's choice was saved meanwhile (another tab): nothing was created; the screen reads it. */
  | { ok: false; reason: "changed" };

/**
 * How long after a create whose reply was lost its account may still appear: twice the 60 s that
 * Wealthfolio 3.13.1's client gives `create_account` (the "interactive" budget, config/timeouts.json).
 */
export const CREATE_SETTLED_MS = 120_000;

interface PendingCreate {
  /** When it was sent, on the monotonic clock. */
  at: number;
  name: string;
}

/**
 * Creates sent and not known to be settled, by client, kept with the lock queue the creates take
 * turns on: the page's (spec §8), so a new drop's questions share it, a reload starts afresh, and the
 * check and the registration both run inside the client's queue.
 */
const pendingCreates = new WeakMap<KeyedQueue, Map<string, PendingCreate>>();
const pendingOf = (locks: KeyedQueue) => {
  let m = pendingCreates.get(locks);
  if (!m) pendingCreates.set(locks, (m = new Map()));
  return m;
};

/** The name of the create awaiting reconciliation for this client. */
export const pendingCreateName = (locks: KeyedQueue, fingerprint: string): string | undefined => pendingCreates.get(locks)?.get(fingerprint)?.name;

/** Whether a create for this client may still land: Create stays off. */
export const createPending = (locks: KeyedQueue, fingerprint: string): boolean => pendingCreateName(locks, fingerprint) !== undefined;

/**
 * After a read of the first-run state begun at `startedAt` (monotonic): a pending create is settled
 * only by this client's saved choice, or by expiry: the read began CREATE_SETTLED_MS or more after
 * the create was sent. A new account with the same name proves nothing (another client may have made it, and
 * 3.13.1 picks an account's ID itself, so none can be matched to this create): it's offered to pick
 * like any empty account, while Create stays off. Returns the name of a create still pending.
 */
export function reconcileCreate(
  locks: KeyedQueue, fingerprint: string, state: { account?: unknown }, startedAt: number,
): string | undefined {
  const m = pendingOf(locks);
  const p = m.get(fingerprint);
  if (!p) return undefined;
  if (state.account !== undefined || startedAt - p.at >= CREATE_SETTLED_MS) {
    m.delete(fingerprint);
    return undefined;
  }
  return p.name;
}

/** A trimmed name that fits Wealthfolio 3.13.1's account editor (spec §8). */
export function newAccountName(entered: string): string | undefined {
  const name = rustTrim(entered);
  return name.length >= 2 && name.length <= 50 ? name : undefined;
}

/**
 * Creates the account with the exact payload of spec §8 and remembers it for this client. Serialised
 * on the client's key: a second click while the first runs finds the account remembered and returns
 * it. A create is registered as pending when it's sent; a reply that is a well-formed account settles
 * it at once, and otherwise it stays pending (the account may still land) until reconcileCreate
 * settles it: until then no other create for this client is sent (`pending`). When saving the choice
 * fails, it's retried once with the known ID.
 */
export function createAccount(
  host: HostPort, locks: KeyedQueue, fingerprint: string, enteredName: string, clock: Pick<Clock, "monotonic"> = realClock, session?: Session,
): Promise<CreateResult> {
  const name = newAccountName(enteredName);
  if (name === undefined) return Promise.resolve({ ok: false, reason: "invalid-name" });
  return locks.run(clientKey(fingerprint), async () => {
    const choice = await storageRead(host, clientKey(fingerprint));
    const remembered = await rememberedAccount(host, fingerprint, session);
    if (remembered) return { ok: true, account: remembered, chosenBefore: true };
    // An earlier create that may still land (a new drop's questions share the queue): no second one.
    const pending = pendingOf(locks).get(fingerprint);
    if (pending) return { ok: false, reason: "pending", name: pending.name };
    // This client's choice judged again (one usable again meanwhile, another client's batch on it
    // released, is this client's account) and read again last, right before the create, so one saved
    // meanwhile (another tab) stops it.
    groupStarts("create");
    if (await rememberedAccount(host, fingerprint, session)) return { ok: false, reason: "changed" };
    if ((await storageRead(host, clientKey(fingerprint))) !== choice) return { ok: false, reason: "changed" };
    if ((await storageRead(host, FIX_LISTING_KEY)) !== null) throw new HostError("fixing-listing");
    const dispatchedAt = clock.monotonic();
    // Pending from the moment it's sent, before anything can await.
    pendingOf(locks).set(fingerprint, { at: dispatchedAt, name });
    let account: HostAccount;
    try {
      account = await host.createAccount({ ...NEW_ACCOUNT, name });
    } catch {
      return { ok: false, reason: "uncertain", dispatchedAt };
    }
    if (!wellFormedAccount(account)) return { ok: false, reason: "uncertain", dispatchedAt };
    // Its reply is the account: nothing more can land.
    pendingOf(locks).delete(fingerprint);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // The tab rule, as one group right before the write: the new account listed again and judged
        // as a choice is (its record: another client that picked it, empty, meanwhile keeps it; its
        // facts and emptiness: changed or used meanwhile, it can't be remembered), then this client's
        // choice: one saved meanwhile (another tab) isn't overwritten, and the account is offered to
        // pick; one that already names this account is this create's own write, which landed and lost
        // its reply.
        groupStarts("remember");
        const listed = (await readAccounts(host)).accounts.find((a) => a.id === account.id);
        const judged = listed ? await choiceOf(host, listed, fingerprint, session) : undefined;
        if (judged && "reason" in judged && judged.reason === "other-client") return { ok: false, reason: "other-client", account };
        if (!judged || !("offered" in judged)) return { ok: false, reason: "unusable", account };
        // An old choice usable again meanwhile isn't replaced; the new account is offered to pick.
        if (choice !== null && (await rememberedAccount(host, fingerprint, session))?.id === choice) return { ok: false, reason: "not-remembered", account };
        const now = await storageRead(host, clientKey(fingerprint));
        if (now === account.id) return { ok: true, account };
        if (now !== choice) return { ok: false, reason: "not-remembered", account };
        if ((await storageRead(host, FIX_LISTING_KEY)) !== null) return { ok: false, reason: "not-remembered", account };
        await storageWrite(host, clientKey(fingerprint), account.id);
        return { ok: true, account };
      } catch {
        // Tried again once below.
      }
    }
    return { ok: false, reason: "not-remembered", account };
  });
}
