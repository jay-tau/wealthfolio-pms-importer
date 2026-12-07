// Listings (spec §5): the confirmed NSE listing of each ISIN, its asset, and the rules around them.
//
//   isin:<ISIN>                         { symbol, exchangeMic, quoteCcy, instrumentType, providerId?,
//                                         providerSymbol?, assetId? } as JSON, keys in that order
//   listing:<hex MIC>:<hex symbol>      the ISIN that owns a listing (each listing maps to one ISIN)
//   asset:<hex asset ID>                the ISIN that owns an asset (each asset maps to one ISIN)
//
// Storage can't list keys, so "is this listing or asset already another ISIN's?" needs the two owner
// keys. A symbol or asset ID can hold characters a storage key can't (`&` in an NSE symbol), so
// they're hex-encoded. An owner key is believed only while its ISIN's mapping still names that
// listing or asset: a mapping changed after a crash leaves no stale lock.
//
// Stored fields are Wealthfolio's canonical ones from the search result (`canonicalSymbol`,
// `canonicalExchangeMic`), never the provider's `.NS` symbol. The asset ID is recorded from the
// account's stored trades once an import has stored them (protocol.ts), so a mapping with an asset ID
// has had activities imported, and can't be changed (also when its asset was deleted since).

import type { Listing, Listings } from "../core/index.ts";
import { isIsin } from "../wealthspectrum/csv.ts";
import { HostError, asHostError } from "./errors.ts";
import type { HostAsset, HostPort, SearchResult } from "./port.ts";
import { isAddonRow } from "./normalise.ts";
import { listAccounts, listActivitiesOf } from "./accounts.ts";
import { readRecord, storageDelete, storageRead, storageWrite } from "./storage.ts";
import type { KeyedQueue } from "./lock.ts";

export const NSE_MIC = "XNSE";
export const INR = "INR";

export interface StoredListing {
  symbol: string;
  exchangeMic: string;
  quoteCcy: string;
  instrumentType: string;
  providerId?: string;
  providerSymbol?: string;
  assetId?: string;
}

const hex = (s: string) => [...new TextEncoder().encode(s)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const listingKey = (isin: string) => `isin:${isin}`;
export const listingOwnerKey = (exchangeMic: string, symbol: string) => `listing:${hex(exchangeMic)}:${hex(symbol)}`;
export const assetOwnerKey = (assetId: string) => `asset:${hex(assetId)}`;

const FIELDS = ["symbol", "exchangeMic", "quoteCcy", "instrumentType", "providerId", "providerSymbol", "assetId"] as const;
const REQUIRED = new Set(["symbol", "exchangeMic", "quoteCcy", "instrumentType"]);

export function serializeListing(l: StoredListing): string {
  const out: Record<string, string> = {};
  for (const f of FIELDS) if (l[f] !== undefined) out[f] = l[f]!;
  return JSON.stringify(out);
}

/** A stored listing, or undefined unless it's exactly what serializeListing writes. */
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
  return serializeListing(l) === text ? l : undefined;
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
// Assets

/** Why an asset isn't its ISIN's confirmed listing any more. */
export type AssetIssue = "missing" | "changed";

/**
 * An asset re-read (spec §5): it must still be the confirmed listing: the same canonical symbol,
 * exchange XNSE, quote currency INR and instrument type. A profile Wealthfolio can't give (the asset
 * was deleted) is "missing".
 */
export async function assetIssue(host: HostPort, assetId: string, listing: StoredListing): Promise<AssetIssue | undefined> {
  let profile: HostAsset;
  try {
    profile = await host.assetProfile(assetId);
  } catch {
    return "missing";
  }
  if (!profile || typeof profile !== "object" || profile.id !== assetId) return "missing";
  const fits = profile.instrumentSymbol === listing.symbol && profile.instrumentExchangeMic === NSE_MIC && listing.exchangeMic === NSE_MIC
    && profile.quoteCcy === INR && listing.quoteCcy === INR && profile.instrumentType === listing.instrumentType;
  return fits ? undefined : "changed";
}

/** The ISIN whose mapping records this asset, believed only while that mapping still names it. */
export async function assetOwner(host: HostPort, assetId: string): Promise<string | undefined> {
  const owner = await storageRead(host, assetOwnerKey(assetId));
  if (owner === null) return undefined;
  const mapping = await readListing(host, owner);
  return mapping?.assetId === assetId ? owner : undefined;
}

/** The ISIN whose mapping is this listing, believed only while that mapping still names it. */
export async function listingOwner(host: HostPort, listing: StoredListing): Promise<string | undefined> {
  const owner = await storageRead(host, listingOwnerKey(listing.exchangeMic, listing.symbol));
  if (owner === null) return undefined;
  const mapping = await readListing(host, owner);
  return mapping && mapping.symbol === listing.symbol && mapping.exchangeMic === listing.exchangeMic ? owner : undefined;
}

/**
 * Records an ISIN's asset, learned from the account's stored trades after an import (spec §5): the
 * asset's owner key first, then the mapping. Refused when the asset is another ISIN's, or the mapping
 * already records another asset.
 */
export function recordAssetId(host: HostPort, locks: KeyedQueue, isin: string, assetId: string): Promise<StoredListing> {
  return locks.run(listingKey(isin), async () => {
    const mapping = await readListing(host, isin);
    if (!mapping) throw new HostError("asset-unresolved");
    if (mapping.assetId === assetId) return mapping;
    if (mapping.assetId !== undefined) throw new HostError("asset-unresolved");
    const owner = await assetOwner(host, assetId);
    if (owner !== undefined && owner !== isin) throw new HostError("asset-taken");
    await storageWrite(host, assetOwnerKey(assetId), isin);
    const updated = { ...mapping, assetId };
    await storageWrite(host, listingKey(isin), serializeListing(updated));
    return updated;
  });
}

// ---------------------------------------------------------------------------------------------------
// Search and confirmation

/** Wealthfolio's canonical instrument types: provider aliases (an ETF, a stock) are EQUITY. */
export function canonicalInstrumentType(value: string): string {
  const type = value.trim().toUpperCase();
  if (/^(STOCK|ETF|MUTUAL[_ ]?FUND|INDEX|ECNQUOTE|FUTURES?)$/.test(type)) return "EQUITY";
  if (type === "CRYPTOCURRENCY") return "CRYPTO";
  if (/^(FOREX|CURRENCY)$/.test(type)) return "FX";
  if (type === "COMMODITY") return "METAL";
  if (/^(FIXED_?INCOME|DEBT|MONEYMARKET)$/.test(type)) return "BOND";
  return type;
}

/** Whether a result's kind fits the ISIN's: a fund ISIN (INF…) an ETF or fund, any other a share. */
export function kindFits(isin: string, result: SearchResult): boolean {
  const type = (result.quoteType ?? "").trim().toUpperCase();
  const fund = isin[2] === "F";
  return fund ? type === "ETF" || type === "MUTUALFUND" : type === "EQUITY";
}

/** Why a result can't be confirmed as the ISIN's NSE listing. */
export type OptionIssue = "not-nse" | "not-inr" | "no-canonical" | "listing-taken" | "asset-taken";

export interface ListingOption {
  result: SearchResult;
  /** What confirming it stores: Wealthfolio's canonical fields. */
  listing: StoredListing | undefined;
  /** Reasons it can't be confirmed; empty when it can. */
  blocked: OptionIssue[];
  /** Its kind doesn't fit the ISIN's (an AMC's share for its ETF): confirmable, never preselected. */
  kindMismatch: boolean;
}

export interface ListingSuggestions {
  /** NSE results first, in the order Wealthfolio ranked them; then the rest. */
  options: ListingOption[];
  /** The option preselected on the card: the top NSE INR result whose kind fits the ISIN. */
  preselected?: number;
  /** False when nothing was searched (an ISIN that isn't valid is never sent). */
  searched: boolean;
}

/** The listing a search result would store, or undefined when it lacks Wealthfolio's canonical fields. */
export function listingOf(r: SearchResult): StoredListing | undefined {
  const symbol = r.canonicalSymbol;
  const exchangeMic = r.canonicalExchangeMic;
  const quoteCcy = r.currency;
  const type = r.quoteType;
  if (!symbol || !exchangeMic || !quoteCcy || !type) return undefined;
  const out: StoredListing = { symbol, exchangeMic, quoteCcy, instrumentType: canonicalInstrumentType(type) };
  if (r.providerId) out.providerId = r.providerId;
  if (r.providerSymbol) out.providerSymbol = r.providerSymbol;
  return out;
}

/**
 * Ranks search results for an ISIN's card (spec §5): NSE INR listings first, keeping Wealthfolio's
 * order, so a BSE listing ranked first is never preselected; the preselected one is the top NSE INR
 * result whose kind fits the ISIN, so a look-alike (the asset manager's share for its ETF) isn't.
 * A listing or asset already another ISIN's can't be confirmed.
 */
export async function rankResults(host: HostPort, isin: string, results: readonly SearchResult[]): Promise<ListingSuggestions> {
  const options: ListingOption[] = [];
  for (const result of results) {
    if (!result || typeof result !== "object") continue;
    const listing = listingOf(result);
    const blocked: OptionIssue[] = [];
    if (!listing) blocked.push("no-canonical");
    else {
      if (listing.exchangeMic !== NSE_MIC) blocked.push("not-nse");
      if (listing.quoteCcy !== INR) blocked.push("not-inr");
      const owner = await listingOwner(host, listing);
      if (owner !== undefined && owner !== isin) blocked.push("listing-taken");
    }
    if (result.existingAssetId) {
      const owner = await assetOwner(host, result.existingAssetId);
      if (owner !== undefined && owner !== isin) blocked.push("asset-taken");
    }
    options.push({ result, listing, blocked, kindMismatch: !kindFits(isin, result) });
  }
  const nse = (o: ListingOption) => o.listing?.exchangeMic === NSE_MIC;
  const ordered = [...options.filter(nse), ...options.filter((o) => !nse(o))];
  const pre = ordered.findIndex((o) => o.blocked.length === 0 && !o.kindMismatch);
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

/**
 * Whether an ISIN has imported activities (spec §5), so its mapping can't change: its mapping records
 * an asset (recorded only from stored trades, so also when the asset was deleted since), or a stored
 * add-on trade in an account the add-on keeps a record for is on an asset that is this listing
 * (an import that stopped before recording it). An asset whose profile can't be read counts: what it
 * was can't be ruled out.
 */
export async function hasImportedActivities(host: HostPort, mapping: StoredListing): Promise<boolean> {
  if (mapping.assetId !== undefined) return true;
  const assets = new Set<string>();
  for (const account of await listAccounts(host)) {
    if ((await readRecord(host, account.id)).kind === "none") continue;
    for (const row of await listActivitiesOf(host, account.id)) {
      if (!isAddonRow(row)) continue;
      const r = row as Record<string, unknown>;
      if ((r.activityType === "BUY" || r.activityType === "SELL") && typeof r.assetId === "string" && r.assetId !== "") assets.add(r.assetId);
    }
  }
  for (const id of assets) {
    let profile: HostAsset;
    try {
      profile = await host.assetProfile(id);
    } catch {
      return true;
    }
    if (profile?.instrumentSymbol === mapping.symbol && profile?.instrumentExchangeMic === mapping.exchangeMic) return true;
  }
  return false;
}

export type ConfirmResult =
  | { ok: true; listing: StoredListing }
  | { ok: false; reason: OptionIssue | "imported" };

/**
 * Confirms (or changes) an ISIN's listing: the listing's owner key, then the mapping, then (on a
 * change) the old listing's owner key is released. Refused when the option can't be confirmed, when
 * the listing is another ISIN's, or when the ISIN has imported activities and the listing differs.
 */
export function confirmListing(host: HostPort, locks: KeyedQueue, isin: string, option: ListingOption): Promise<ConfirmResult> {
  return locks.run(listingKey(isin), async () => {
    const listing = option.listing;
    if (!listing) return { ok: false, reason: "no-canonical" };
    const fixed = option.blocked.find((b) => b === "not-nse" || b === "not-inr" || b === "no-canonical");
    if (fixed) return { ok: false, reason: fixed };
    if (listing.exchangeMic !== NSE_MIC) return { ok: false, reason: "not-nse" };
    if (listing.quoteCcy !== INR) return { ok: false, reason: "not-inr" };
    const existing = await readListing(host, isin);
    if (existing && sameListing(existing, listing)) return { ok: true, listing: existing };
    if (existing && (await hasImportedActivities(host, existing))) return { ok: false, reason: "imported" };
    const owner = await listingOwner(host, listing);
    if (owner !== undefined && owner !== isin) return { ok: false, reason: "listing-taken" };
    if (option.result.existingAssetId) {
      const assetHolder = await assetOwner(host, option.result.existingAssetId);
      if (assetHolder !== undefined && assetHolder !== isin) return { ok: false, reason: "asset-taken" };
    }
    await storageWrite(host, listingOwnerKey(listing.exchangeMic, listing.symbol), isin);
    await storageWrite(host, listingKey(isin), serializeListing(listing));
    if (existing && (existing.symbol !== listing.symbol || existing.exchangeMic !== listing.exchangeMic)) {
      const old = await storageRead(host, listingOwnerKey(existing.exchangeMic, existing.symbol));
      if (old === isin) await storageDelete(host, listingOwnerKey(existing.exchangeMic, existing.symbol));
    }
    return { ok: true, listing };
  });
}
