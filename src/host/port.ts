// The host port (spec §2, §12): a narrow typed interface over exactly the Wealthfolio SDK calls the
// add-on makes, with the field names the spike confirmed (docs/spike-results.md). Two
// implementations: the SDK adapter (sdk.ts) and an in-memory fake (fake.ts) for tests and step 8's
// browser harness. Everything Wealthfolio returns is read defensively by the host layer
// (normalise.ts and the readers beside it), so the types here document shapes, they don't trust them.

import type { ActivityRow } from "../core/index.ts";

/** `accounts.getAll` / `accounts.create`: the fields the add-on reads. */
export interface HostAccount {
  id: string;
  name: string;
  accountType: string;
  currency: string;
  isActive: boolean;
  isArchived: boolean;
  trackingMode: string;
  /** JSON text (`{"accounting":{…}}` on 3.13.1), or null/absent. */
  meta?: string | null;
}

/** The default payload for the account the first-run screen creates (spec §8). */
export const NEW_ACCOUNT = {
  name: "PMS", accountType: "SECURITIES", currency: "INR", trackingMode: "TRANSACTIONS", isDefault: false, isActive: true, isArchived: false,
} as const;
export type NewAccount = Omit<typeof NEW_ACCOUNT, "name"> & { name: string };

/** One row of `activities.getAll(accountId)`, raw (spec §4.2). */
export interface HostActivity {
  id: string;
  accountId: string;
  /** "" on cash rows (spike item 4). */
  assetId?: string | null;
  activityType: string;
  subtype?: string | null;
  status?: string | null;
  /** UTC RFC 3339 ("2026-11-16T03:30:01+00:00"). */
  date: string;
  quantity?: string | null;
  unitPrice?: string | null;
  amount?: string | null;
  fee?: string | null;
  tax?: string | null;
  currency?: string | null;
  needsReview?: boolean | null;
  /** `addon:<add-on id>:<id as sent>` for the add-on's rows. */
  sourceRecordId?: string | null;
  sourceGroupId?: string | null;
  /** `{ addons: { [id]: … }, flow: { is_external } }`, either part absent, or null. */
  metadata?: Record<string, unknown> | null;
}

/** A row sent to `checkImport` and `import`: the core's fields plus the account. */
export type ImportRow = ActivityRow & { accountId: string };

/**
 * A row `checkImport` returns: the row sent with Wealthfolio's resolved fields, decimals as JS numbers
 * (spike item 14), and its verdict.
 */
export interface CheckedRow {
  sourceRecordId?: string | null;
  isValid?: boolean;
  errors?: Record<string, string[]> | null;
  warnings?: Record<string, string[]> | null;
  duplicateOfId?: string | null;
  [field: string]: unknown;
}

/** `activities.import`'s result (spike items 5–7; `persistedRows` isn't in the SDK's types). */
export interface ImportResult {
  summary?: { success?: boolean; imported?: number; total?: number; skipped?: number; duplicates?: number; assetsCreated?: number; errorMessage?: string | null };
  persistedRows?: { index: number; activityId: string }[];
  [field: string]: unknown;
}

/** `portfolio.getHoldings(accountId)`: the fields the host check reads (spike item 11). */
export interface HostHolding {
  /** "cash" or "security". */
  holdingType: string;
  instrument?: { id?: string | null; symbol?: string | null; exchangeMic?: string | null; currency?: string | null } | null;
  localCurrency?: string;
  quantity: number;
  costBasis?: { local?: number | null } | null;
}

/** `market.searchTicker(query)`: the fields the listing cards read (spike item 13). */
export interface SearchResult {
  symbol: string;
  canonicalSymbol?: string | null;
  canonicalExchangeMic?: string | null;
  exchangeMic?: string | null;
  exchange?: string | null;
  exchangeName?: string | null;
  currency?: string | null;
  quoteType?: string | null;
  shortName?: string | null;
  longName?: string | null;
  providerId?: string | null;
  providerSymbol?: string | null;
  isExisting?: boolean | null;
  existingAssetId?: string | null;
  score?: number | null;
  /** An existing asset's quote mode ("MARKET" or "MANUAL"), as 3.13.1's summary of it carries. */
  quoteMode?: string | null;
}

/** `assets.getProfile(assetId)`: the fields checked or shown for a confirmed listing (spec §5). */
export interface HostAsset {
  id: string;
  name?: string | null;
  providerConfig?: Record<string, unknown> | null;
  instrumentSymbol?: string | null;
  instrumentExchangeMic?: string | null;
  quoteCcy?: string | null;
  instrumentType?: string | null;
  /** "MARKET" or "MANUAL": a manual asset gets a quote written from every trade's price (spec §5). */
  quoteMode?: string | null;
  /** The asset's metadata (`contractMultiplier` among it). */
  metadata?: Record<string, unknown> | null;
}

/** Each method is one SDK call (its name in the comment), and nothing else. */
export interface HostPort {
  loadExchangeTable?(): Promise<{ date: string; listings: Readonly<Record<string, readonly string[]>> }>;
  /**
   * accounts.getAll(true): archived accounts included (3.13.1 leaves them out without the flag,
   * and the bridge forwards it), so an archived account is reported as archived, not as missing.
   */
  listAccounts(): Promise<HostAccount[]>;
  /** accounts.create */
  createAccount(payload: NewAccount): Promise<HostAccount>;
  /**
   * activities.getAll(accountId). 3.13.1 leaves out the activities of archived accounts (and reads
   * every account for ""), so absence can only be proven for a listed account that isn't archived.
   */
  listActivities(accountId: string): Promise<HostActivity[]>;
  /** activities.saveMany({ deleteIds }) */
  deleteActivities(deleteIds: string[]): Promise<{ deleted: { id: string }[]; errors: unknown[] }>;
  /** activities.checkImport */
  checkImport(rows: readonly ImportRow[]): Promise<CheckedRow[]>;
  /** activities.import */
  importActivities(rows: readonly ImportRow[]): Promise<ImportResult>;
  /** portfolio.getHoldings(accountId) */
  holdings(accountId: string): Promise<HostHolding[]>;
  /**
   * events.portfolio.onUpdateComplete: resolves with the unsubscribe function, which may itself
   * return a promise (the SDK types it as returning nothing, but the host's can be async).
   */
  onUpdateComplete(handler: () => void): Promise<() => unknown>;
  /** events.portfolio.onUpdateError */
  onUpdateError(handler: () => void): Promise<() => unknown>;
  /** market.searchTicker */
  searchTicker(query: string): Promise<SearchResult[]>;
  /** assets.getProfile */
  assetProfile(assetId: string): Promise<HostAsset>;
  /** settings.get, its `timezone` ("" or absent when unset). */
  timezone(): Promise<string | undefined>;
  /** storage.get: null when the key isn't set. */
  storageGet(key: string): Promise<string | null>;
  /** storage.set */
  storageSet(key: string, value: string): Promise<void>;
  /** storage.delete */
  storageDelete(key: string): Promise<void>;
}

/** Time, injectable: the holdings check's poll and its two-minute limit, and today's date. */
export interface Clock {
  /** Wall-clock epoch milliseconds: today's date, and marks that must survive a restart. */
  now(): number;
  /** Milliseconds on a clock no wall-clock correction moves: the holdings check's deadline. */
  monotonic(): number;
  /** Resolves after `ms`, or as soon as `signal` aborts (its timer cleared). */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** Fresh random values: the storage salt and record generations (spec §7.2). */
export interface Random {
  /** 64 lowercase hex characters. */
  salt(): string;
  /** A new record generation: 1 to 64 of A–Z a–z 0–9 _ . - (a UUID). */
  generation(): string;
  /** A new submission ID, a mark's own identity (spec §7.2): 1 to 64 of A–Z a–z 0–9 _ . - (a UUID). */
  submission(): string;
}

export const realClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  sleep: (ms, signal) => new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, Math.max(0, ms));
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done);
  }),
};

/**
 * A version 4 UUID from secure random bytes: `crypto.randomUUID` when the page has it (it needs a
 * secure context, which a plain-HTTP LAN install of Wealthfolio isn't), otherwise built from
 * `getRandomValues`, as Wealthfolio's own `generateSecureUuid` does (apps/frontend/src/lib/id.ts);
 * never from Math.random.
 */
export function secureUuid(c: Pick<Crypto, "getRandomValues"> & { randomUUID?: () => string } = crypto): string {
  if (typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = c.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const realRandom: Random = {
  salt: () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join(""),
  generation: () => secureUuid(),
  submission: () => secureUuid(),
};
