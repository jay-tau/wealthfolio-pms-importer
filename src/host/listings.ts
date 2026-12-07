// Listings (spec §5): the confirmed NSE listing of each ISIN, its asset, and the rules around them.
//
//   isin:<ISIN>                         { symbol, exchangeMic, quoteCcy, instrumentType, providerId?,
//                                         providerSymbol?, assetId? } as JSON, keys in that order
//   isins                               every ISIN with a mapping: a sorted JSON list, written before
//                                       each new mapping, so the settings panel can list them
//   listing:<hex MIC>:<hex symbol>      the ISIN that owns a listing (each listing maps to one ISIN)
//   asset:<hex asset ID>                the ISIN that owns an asset (each asset maps to one ISIN)
//
// Storage can't list keys, so "is this listing or asset already another ISIN's?" needs the two owner
// keys, and the settings panel needs the index. A symbol or asset ID can hold characters a storage
// key can't (`&` in an NSE symbol), so they're hex-encoded. An owner key is believed only while it
// names a valid ISIN whose mapping still names that listing or asset: a mapping changed after a crash
// leaves no stale lock.
//
// Ownership spans ISINs, so every read-then-write of owner keys and mappings runs on one shared
// queue key, LISTINGS_LOCK: confirmations, asset recording, and an import from its rerun through its
// asset recording (protocol.ts takes it inside the account's lock, always in that order).
//
// Stored fields are Wealthfolio's canonical ones from the search result (`canonicalSymbol`,
// `canonicalExchangeMic`), never the provider's `.NS` symbol, and only an XNSE, INR, EQUITY listing
// is ever stored or accepted back. The asset ID is recorded from the account's stored trades once an
// import has stored them, so a mapping with an asset ID has had activities imported, and can't be
// changed (also when its asset was deleted since).

import type { Listing, Listings } from "../core/index.ts";
import { isIsin } from "../wealthspectrum/csv.ts";
import { validAccountId, listAccounts, listActivitiesOf } from "./accounts.ts";
import { HostError, asHostError } from "./errors.ts";
import type { KeyedQueue } from "./lock.ts";
import { isAddonRow } from "./normalise.ts";
import type { HostAsset, HostPort, SearchResult } from "./port.ts";
import { readRecord, storageDelete, storageRead, storageWrite } from "./storage.ts";

export const NSE_MIC = "XNSE";
export const INR = "INR";
/** The instrument types a listing may have: Wealthfolio's canonical type for NSE shares and ETFs. */
export const SUPPORTED_TYPES: readonly string[] = ["EQUITY"];
/** The queue key every ownership read-then-write runs on. */
export const LISTINGS_LOCK = "listings";
export const INDEX_KEY = "isins";

export interface StoredListing {
  symbol: string;
  exchangeMic: string;
  quoteCcy: string;
  instrumentType: string;
  providerId?: string;
  providerSymbol?: string;
  assetId?: string;
}

const utf8 = (s: string) => new TextEncoder().encode(s);
const hex = (s: string) => [...utf8(s)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const listingKey = (isin: string) => `isin:${isin}`;
export const listingOwnerKey = (exchangeMic: string, symbol: string) => `listing:${hex(exchangeMic)}:${hex(symbol)}`;
export const assetOwnerKey = (assetId: string) => `asset:${hex(assetId)}`;

/** Text a field may hold: non-empty, no surrounding whitespace. */
const tidy = (v: unknown): v is string => typeof v === "string" && v !== "" && v.trim() === v;
/** At most this many UTF-8 bytes, so the owner keys stay within 128 characters. */
const MAX_SYMBOL_BYTES = 55;
const MAX_ASSET_ID_BYTES = 61;
export const validAssetId = (id: unknown): id is string => tidy(id) && utf8(id).length <= MAX_ASSET_ID_BYTES;

/**
 * Whether a listing is one the add-on may store or accept back (spec §5): a tidy symbol short enough
 * for its owner key, exchange XNSE, quote currency INR, a supported instrument type, and tidy
 * optional fields. One validator for what's confirmed and what's read back.
 */
export function validListing(l: StoredListing): boolean {
  if (!tidy(l.symbol) || utf8(l.symbol).length > MAX_SYMBOL_BYTES) return false;
  if (l.exchangeMic !== NSE_MIC || l.quoteCcy !== INR || !SUPPORTED_TYPES.includes(l.instrumentType)) return false;
  if (l.providerId !== undefined && !tidy(l.providerId)) return false;
  if (l.providerSymbol !== undefined && !tidy(l.providerSymbol)) return false;
  if (l.assetId !== undefined && !validAssetId(l.assetId)) return false;
  return true;
}

const FIELDS = ["symbol", "exchangeMic", "quoteCcy", "instrumentType", "providerId", "providerSymbol", "assetId"] as const;
const REQUIRED = new Set(["symbol", "exchangeMic", "quoteCcy", "instrumentType"]);

export function serializeListing(l: StoredListing): string {
  const out: Record<string, string> = {};
  for (const f of FIELDS) if (l[f] !== undefined) out[f] = l[f]!;
  return JSON.stringify(out);
}

/** A stored listing, or undefined unless it's exactly what serializeListing writes for a valid listing. */
export function parseListing(text: string): StoredListing | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(FIELDS as readonly string[]).includes(k) || typeof o[k] !== "string" || o[k] === "") return undefined;
  for (const k of REQUIRED) if (o[k] === undefined) return undefined;
  const l = o as unknown as StoredListing;
  return serializeListing(l) === text && validListing(l) ? l : undefined;
}

/** The core's listing (spec §4.1's sent fields): symbol, exchange, quote currency, type, asset when known. */
export const coreListing = (l: StoredListing): Listing => ({
  symbol: l.symbol, exchangeMic: l.exchangeMic, quoteCcy: l.quoteCcy, instrumentType: l.instrumentType, ...(l.assetId !== undefined ? { assetId: l.assetId } : {}),
});

/** Whether two listings are the same NSE listing (the asset ID aside). */
export const sameListing = (a: StoredListing, b: StoredListing) =>
  a.symbol === b.symbol && a.exchangeMic === b.exchangeMic && a.quoteCcy === b.quoteCcy && a.instrumentType === b.instrumentType;

export async function readListing(host: HostPort, isin: string): Promise<StoredListing | undefined> {
  const text = await storageRead(host, listingKey(isin));
  if (text === null) return undefined;
  const listing = parseListing(text);
  if (!listing) throw new HostError("listing-malformed");
  return listing;
}

/** The ISINs a drop's trades name, sorted: the ones that need a confirmed listing. */
export function tradedIsins(statement: { trades: readonly { name: string }[]; isinByName: ReadonlyMap<string, string> }): string[] {
  const out = new Set<string>();
  for (const t of statement.trades) {
    const isin = statement.isinByName.get(t.name);
    if (isin !== undefined) out.add(isin);
  }
  return [...out].sort();
}

/** The confirmed listings of `isins` as stored, ISINs without one left out. */
export async function readListings(host: HostPort, isins: readonly string[]): Promise<Record<string, StoredListing>> {
  const out: Record<string, StoredListing> = {};
  for (const isin of isins) {
    const l = await readListing(host, isin);
    if (l) out[isin] = l;
  }
  return out;
}

export const toCoreListings = (stored: Readonly<Record<string, StoredListing>>): Listings =>
  Object.fromEntries(Object.entries(stored).map(([isin, l]) => [isin, coreListing(l)]));

// ---------------------------------------------------------------------------------------------------
// The index of mapped ISINs

/** The mapped ISINs, sorted; a host error unless the index is exactly what the add-on writes. */
export async function readIndex(host: HostPort): Promise<string[]> {
  const text = await storageRead(host, INDEX_KEY);
  if (text === null) return [];
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new HostError("listing-malformed", { field: "index" });
  }
  const ok = Array.isArray(v) && v.every((x) => typeof x === "string" && isIsin(x)) && JSON.stringify([...new Set(v as string[])].sort()) === text;
  if (!ok) throw new HostError("listing-malformed", { field: "index" });
  return v as string[];
}

async function addToIndex(host: HostPort, isin: string): Promise<void> {
  const index = await readIndex(host);
  if (index.includes(isin)) return;
  await storageWrite(host, INDEX_KEY, JSON.stringify([...index, isin].sort()));
}

/** Every mapping the index names, for the settings panel; an indexed ISIN whose mapping was never written is left out. */
export async function listMappings(host: HostPort): Promise<{ isin: string; listing: StoredListing }[]> {
  const out: { isin: string; listing: StoredListing }[] = [];
  for (const isin of await readIndex(host)) {
    const listing = await readListing(host, isin);
    if (listing) out.push({ isin, listing });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Assets and owners

/** Why an asset isn't its ISIN's confirmed listing any more. */
export type AssetIssue = "missing" | "changed";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** An asset's profile, or undefined when Wealthfolio can't give one for that ID (it rejects, or returns another). */
async function profileOf(host: HostPort, assetId: string): Promise<HostAsset | undefined> {
  let profile: unknown;
  try {
    profile = await host.assetProfile(assetId);
  } catch {
    return undefined;
  }
  return isObject(profile) && profile.id === assetId ? (profile as unknown as HostAsset) : undefined;
}

/**
 * An asset re-read (spec §5): it must still be the confirmed listing: the same canonical symbol,
 * exchange XNSE, quote currency INR and instrument type. A profile Wealthfolio can't give (the asset
 * was deleted) is "missing".
 */
export async function assetIssue(host: HostPort, assetId: string, listing: StoredListing): Promise<AssetIssue | undefined> {
  const profile = await profileOf(host, assetId);
  if (!profile) return "missing";
  const fits = profile.instrumentSymbol === listing.symbol && profile.instrumentExchangeMic === NSE_MIC && listing.exchangeMic === NSE_MIC
    && profile.quoteCcy === INR && listing.quoteCcy === INR && profile.instrumentType === listing.instrumentType;
  return fits ? undefined : "changed";
}

/** The ISIN whose mapping records this asset, believed only while that valid ISIN's mapping still names it. */
export async function assetOwner(host: HostPort, assetId: string): Promise<string | undefined> {
  if (!validAssetId(assetId)) return undefined;
  const owner = await storageRead(host, assetOwnerKey(assetId));
  if (owner === null || !isIsin(owner)) return undefined;
  const mapping = await readListing(host, owner);
  return mapping?.assetId === assetId ? owner : undefined;
}

/** The ISIN whose mapping is this listing, believed only while that valid ISIN's mapping still names it. */
export async function listingOwner(host: HostPort, listing: StoredListing): Promise<string | undefined> {
  const owner = await storageRead(host, listingOwnerKey(listing.exchangeMic, listing.symbol));
  if (owner === null || !isIsin(owner)) return undefined;
  const mapping = await readListing(host, owner);
  return mapping && mapping.symbol === listing.symbol && mapping.exchangeMic === listing.exchangeMic ? owner : undefined;
}

/**
 * Records an ISIN's asset with LISTINGS_LOCK already held (the import's own hold): only while the
 * mapping is still `expected` (the listing the import was planned with), and the asset no other
 * ISIN's. The asset's owner key first, then the mapping.
 */
export async function recordAssetIdHeld(host: HostPort, isin: string, assetId: string, expected: StoredListing): Promise<StoredListing> {
  if (!validAssetId(assetId)) throw new HostError("asset-unresolved");
  const mapping = await readListing(host, isin);
  if (!mapping || !sameListing(mapping, expected)) throw new HostError("asset-unresolved");
  if (mapping.assetId === assetId) return mapping;
  if (mapping.assetId !== undefined) throw new HostError("asset-unresolved");
  const owner = await assetOwner(host, assetId);
  if (owner !== undefined && owner !== isin) throw new HostError("asset-taken");
  await storageWrite(host, assetOwnerKey(assetId), isin);
  const updated = { ...mapping, assetId };
  await storageWrite(host, listingKey(isin), serializeListing(updated));
  return updated;
}

/** recordAssetIdHeld on LISTINGS_LOCK, against the mapping as it is (or `expected`). */
export function recordAssetId(host: HostPort, locks: KeyedQueue, isin: string, assetId: string, expected?: StoredListing): Promise<StoredListing> {
  return locks.run(LISTINGS_LOCK, async () => {
    const want = expected ?? (await readListing(host, isin));
    if (!want) throw new HostError("asset-unresolved");
    return recordAssetIdHeld(host, isin, assetId, want);
  });
}

// ---------------------------------------------------------------------------------------------------
// Search and confirmation

/** Wealthfolio's canonical instrument types: provider aliases (an ETF, a stock, a fund) are EQUITY. */
export function canonicalInstrumentType(value: string): string {
  const type = value.trim().toUpperCase();
  if (/^(STOCK|ETF|MUTUAL[_ ]?FUND|INDEX|ECNQUOTE|FUTURES?)$/.test(type)) return "EQUITY";
  if (type === "CRYPTOCURRENCY") return "CRYPTO";
  if (/^(FOREX|CURRENCY)$/.test(type)) return "FX";
  if (type === "COMMODITY") return "METAL";
  if (/^(FIXED_?INCOME|DEBT|MONEYMARKET)$/.test(type)) return "BOND";
  return type;
}

/** What a security is: a share or a fund (ETFs included), or not known. */
export type SecurityClass = "share" | "fund" | "unknown";

/** An Indian ISIN's class: INE… a company's share, INF… a fund (ETFs included). */
export function isinClass(isin: string): SecurityClass {
  return isin.startsWith("INF") ? "fund" : isin.startsWith("INE") ? "share" : "unknown";
}

/**
 * A search result's class, from the provider's quote type. A result for an existing asset carries
 * that asset's stored type instead (3.13.1 stores an ETF as EQUITY and drops the provider's result
 * for it), so it's unknown.
 */
export function resultClass(r: SearchResult): SecurityClass {
  if (r.isExisting || r.existingAssetId) return "unknown";
  const type = (r.quoteType ?? "").trim().toUpperCase().replace(/[ -]/g, "_");
  if (["EQUITY", "STOCK", "COMMON_STOCK", "SHARE"].includes(type)) return "share";
  if (["ETF", "MUTUALFUND", "MUTUAL_FUND", "FUND"].includes(type)) return "fund";
  return "unknown";
}

/** "fits" when both classes are known and equal; "differs" when both are known and not; else "unknown". */
export function kindOf(isin: string, r: SearchResult): "fits" | "differs" | "unknown" {
  const a = isinClass(isin);
  const b = resultClass(r);
  return a === "unknown" || b === "unknown" ? "unknown" : a === b ? "fits" : "differs";
}

/** Why a result can't be confirmed as the ISIN's NSE listing. */
export type OptionIssue = "not-nse" | "not-inr" | "no-canonical" | "unsupported-type" | "listing-taken" | "asset-taken";

export interface ListingOption {
  result: SearchResult;
  /** What confirming it stores: Wealthfolio's canonical fields. */
  listing: StoredListing | undefined;
  /** Reasons it can't be confirmed; empty when it can. */
  blocked: OptionIssue[];
  /**
   * Whether its class fits the ISIN's: "differs" (an asset manager's share for its ETF) and "unknown"
   * (an existing asset, whose stored type doesn't say) are confirmable, never preselected.
   */
  kind: "fits" | "differs" | "unknown";
}

export interface ListingSuggestions {
  /** XNSE INR results first, in the order Wealthfolio ranked them; then the rest. */
  options: ListingOption[];
  /** The option preselected on the card: the top XNSE INR result whose class fits the ISIN's. */
  preselected?: number;
  /** False when nothing was searched (an ISIN that isn't valid is never sent). */
  searched: boolean;
}

/** The listing a search result would store, or undefined when it lacks tidy canonical fields. */
export function listingOf(r: SearchResult): StoredListing | undefined {
  const { canonicalSymbol: symbol, canonicalExchangeMic: exchangeMic, currency: quoteCcy, quoteType: type } = r;
  if (!tidy(symbol) || !tidy(exchangeMic) || !tidy(quoteCcy) || !tidy(type)) return undefined;
  const out: StoredListing = { symbol, exchangeMic, quoteCcy, instrumentType: canonicalInstrumentType(type) };
  if (tidy(r.providerId)) out.providerId = r.providerId;
  if (tidy(r.providerSymbol)) out.providerSymbol = r.providerSymbol;
  return out;
}

/** The fixed reasons a listing can't be stored, whoever owns it. */
function listingIssues(listing: StoredListing | undefined): OptionIssue[] {
  if (!listing) return ["no-canonical"];
  const out: OptionIssue[] = [];
  if (listing.exchangeMic !== NSE_MIC) out.push("not-nse");
  if (listing.quoteCcy !== INR) out.push("not-inr");
  if (!SUPPORTED_TYPES.includes(listing.instrumentType)) out.push("unsupported-type");
  if (out.length === 0 && !validListing(listing)) out.push("no-canonical");
  return out;
}

/**
 * Ranks search results for an ISIN's card (spec §5): XNSE INR listings first, keeping Wealthfolio's
 * order, so neither a BSE listing nor an XNSE listing in another currency ranked first is preselected;
 * the preselected one is the top XNSE INR result whose class fits the ISIN's, so a look-alike (the
 * asset manager's share for its ETF) or an existing asset of unknown class isn't. A listing or asset
 * already another ISIN's can't be confirmed.
 */
export async function rankResults(host: HostPort, isin: string, results: readonly SearchResult[]): Promise<ListingSuggestions> {
  const options: ListingOption[] = [];
  for (const result of results) {
    if (!isObject(result)) continue;
    const listing = listingOf(result);
    const blocked = listingIssues(listing);
    if (listing && blocked.length === 0) {
      const owner = await listingOwner(host, listing);
      if (owner !== undefined && owner !== isin) blocked.push("listing-taken");
    }
    if (result.existingAssetId) {
      const owner = await assetOwner(host, result.existingAssetId);
      if (owner !== undefined && owner !== isin) blocked.push("asset-taken");
    }
    options.push({ result, listing, blocked, kind: kindOf(isin, result) });
  }
  const top = (o: ListingOption) => o.listing?.exchangeMic === NSE_MIC && o.listing.quoteCcy === INR;
  const ordered = [...options.filter(top), ...options.filter((o) => !top(o))];
  const pre = ordered.findIndex((o) => o.blocked.length === 0 && o.kind === "fits");
  return { options: ordered, ...(pre >= 0 ? { preselected: pre } : {}), searched: true };
}

/** The card's automatic search: `searchTicker(ISIN)`, only for a valid ISIN. */
export async function suggestListings(host: HostPort, isin: string): Promise<ListingSuggestions> {
  if (!isIsin(isin)) return { options: [], searched: false };
  let results: SearchResult[];
  try {
    results = await host.searchTicker(isin);
  } catch (e) {
    throw asHostError(e, "market.searchTicker");
  }
  return rankResults(host, isin, Array.isArray(results) ? results : []);
}

/** A search the user typed on the card. */
export async function searchListings(host: HostPort, isin: string, text: string): Promise<ListingSuggestions> {
  const query = text.trim();
  if (!query) return { options: [], searched: false };
  let results: SearchResult[];
  try {
    results = await host.searchTicker(query);
  } catch (e) {
    throw asHostError(e, "market.searchTicker");
  }
  return rankResults(host, isin, Array.isArray(results) ? results : []);
}

/** Why an ISIN's mapping can't change now. */
export type ChangeBlock =
  /** It has imported activities: its mapping records an asset, or a stored add-on trade is on its listing (or on an asset that can't be read). */
  | "imported"
  /** An account the add-on keeps a record for has an unfinished import, whose plan hash names its listings. */
  | "open-batch"
  /** An account with a record can't be shown to hold none of its trades: archived (its activities aren't listed) or its record unreadable. */
  | "unprovable";

/**
 * Whether an ISIN's mapping can change (spec §5): not when it has imported activities (also when its
 * asset was deleted since: an asset is recorded only from stored trades), not while any import is
 * unfinished (its batch's plan hash names the listings it was planned with, across restarts), and
 * not when absence can't be proven: an account with a record that's archived (3.13.1 doesn't list
 * its activities) or whose record can't be read. A stored add-on trade on an asset whose profile
 * can't be read counts as this listing's.
 */
export async function changeBlock(host: HostPort, mapping: StoredListing): Promise<ChangeBlock | undefined> {
  if (mapping.assetId !== undefined) return "imported";
  const assets = new Set<string>();
  for (const account of await listAccounts(host)) {
    if (!validAccountId(account.id)) continue;
    const record = await readRecord(host, account.id);
    if (record.kind === "none") continue;
    if (record.kind === "unreadable") return "unprovable";
    if (record.record.batch) return "open-batch";
    if (account.isArchived !== false) return "unprovable";
    for (const row of await listActivitiesOf(host, account.id)) {
      if (!isAddonRow(row)) continue;
      const r = row as Record<string, unknown>;
      if ((r.activityType === "BUY" || r.activityType === "SELL") && typeof r.assetId === "string" && r.assetId !== "") assets.add(r.assetId);
    }
  }
  for (const id of [...assets].sort()) {
    const profile = await profileOf(host, id);
    if (!profile) return "imported";
    if (profile.instrumentSymbol === mapping.symbol && profile.instrumentExchangeMic === mapping.exchangeMic) return "imported";
  }
  return undefined;
}

/** Whether an ISIN has imported activities, or can't be shown not to (changeBlock's reasons). */
export const hasImportedActivities = async (host: HostPort, mapping: StoredListing) => (await changeBlock(host, mapping)) !== undefined;

export type ConfirmResult =
  | { ok: true; listing: StoredListing }
  | { ok: false; reason: OptionIssue | ChangeBlock };

/**
 * Confirms (or changes) an ISIN's listing on LISTINGS_LOCK: the index (for a new ISIN), the
 * listing's owner key, then the mapping, then (on a change) the old listing's owner key, if it's
 * still this ISIN's, is released. Refused when the option can't be confirmed, when the listing or its
 * existing asset is another ISIN's, or when the mapping can't change (changeBlock).
 */
export function confirmListing(host: HostPort, locks: KeyedQueue, isin: string, option: ListingOption): Promise<ConfirmResult> {
  return locks.run(LISTINGS_LOCK, async () => {
    const listing = option.listing;
    const fixed = listingIssues(listing)[0] ?? option.blocked.find((b) => b === "not-nse" || b === "not-inr" || b === "no-canonical" || b === "unsupported-type");
    if (fixed || !listing) return { ok: false, reason: fixed ?? "no-canonical" };
    const existing = await readListing(host, isin);
    if (existing && sameListing(existing, listing)) return { ok: true, listing: existing };
    if (existing) {
      const block = await changeBlock(host, existing);
      if (block) return { ok: false, reason: block };
    }
    const owner = await listingOwner(host, listing);
    if (owner !== undefined && owner !== isin) return { ok: false, reason: "listing-taken" };
    if (option.result.existingAssetId) {
      const assetHolder = await assetOwner(host, option.result.existingAssetId);
      if (assetHolder !== undefined && assetHolder !== isin) return { ok: false, reason: "asset-taken" };
    }
    if (!existing) await addToIndex(host, isin);
    await storageWrite(host, listingOwnerKey(listing.exchangeMic, listing.symbol), isin);
    await storageWrite(host, listingKey(isin), serializeListing(listing));
    if (existing && (existing.symbol !== listing.symbol || existing.exchangeMic !== listing.exchangeMic)) {
      const old = await storageRead(host, listingOwnerKey(existing.exchangeMic, existing.symbol));
      if (old === isin) await storageDelete(host, listingOwnerKey(existing.exchangeMic, existing.symbol));
    }
    return { ok: true, listing };
  });
}
