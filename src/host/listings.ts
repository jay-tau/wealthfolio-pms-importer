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
// `canonicalExchangeMic`), using the canonical symbol and an XNSE or XBOM, INR, EQUITY listing
// is ever stored or accepted back. The asset ID is recorded from the account's stored trades once an
// import has stored them. A mapping can change once the add-on proves those trades are gone.

import { type Listing, type Listings } from "../core/index.ts";
import { isIsin } from "../wealthspectrum/csv.ts";
import { type AccountList, listActivitiesOf, readAccounts, validAccountId } from "./accounts.ts";
import { HostError, asHostError } from "./errors.ts";
import { createdSymbol, exchangeSymbol, rustTrim } from "./identity.ts";
import { utf8, validAssetId } from "./ids.ts";
import type { KeyedQueue } from "./lock.ts";
import { isAddonRow } from "./normalise.ts";
import { groupStarts } from "./probe.ts";
import { effectiveContractMultiplier, isOne } from "./rust-decimal.ts";
import type { HostAccount, HostAsset, HostPort, SearchResult } from "./port.ts";
import { type Session, readRecord, storageDelete, storageRead, storageWrite } from "./storage.ts";

export const NSE_MIC = "XNSE";
const BSE_MIC = "XBOM";
type ExchangeTable = Readonly<Record<string, readonly string[]>>;
const exchangeTables = new WeakMap<HostPort, ExchangeTable>();
const damagedExchangeData = new WeakSet<HostPort>();
const exchangeDates = new WeakMap<ExchangeTable, string>();
async function loadExchangeTable(host: HostPort): Promise<ExchangeTable | undefined> {
  const cached = exchangeTables.get(host);
  if (cached) return cached;
  if (damagedExchangeData.has(host)) return undefined;
  try {
    const asset = await host.loadExchangeTable?.();
    if (asset === undefined) return undefined;
    const table = asset?.listings;
    if (!isObject(table) || !Object.values(table).every((row) =>
      Array.isArray(row) && row.length === 3 && row.every((cell) => typeof cell === "string")) ||
      typeof asset.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(asset.date)) {
      damagedExchangeData.add(host);
      return undefined;
    }
    exchangeDates.set(table, asset.date);
    exchangeTables.set(host, table);
    return table;
  } catch (error) {
    if (error instanceof SyntaxError) damagedExchangeData.add(host);
    return undefined;
  }
}
const exchangeEntry = (isin: string, table: ExchangeTable) => Object.prototype.hasOwnProperty.call(table, isin) ? table[isin] : undefined;
export const INR = "INR";
/** The instrument types a listing may have: Wealthfolio's canonical type for shares and ETFs. */
export const SUPPORTED_TYPES: readonly string[] = ["EQUITY"];
/** Provider quote types (upper case, spaces and hyphens as underscores) of what this add-on imports: shares, and ETFs. */
export const SHARE_QUOTE_TYPES: readonly string[] = ["EQUITY", "STOCK", "COMMON_STOCK", "SHARE"];
export const FUND_QUOTE_TYPES: readonly string[] = ["ETF"];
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

export { validAssetId };
const hex = (s: string) => [...utf8(s)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const listingKey = (isin: string) => `isin:${isin}`;
export const listingNameKey = (isin: string) => `listing-name:${isin}`;
export const listingOwnerKey = (exchangeMic: string, symbol: string) => `listing:${hex(exchangeMic)}:${hex(symbol)}`;
export const assetOwnerKey = (assetId: string) => `asset:${hex(assetId)}`;

/**
 * Text a field may hold: non-empty, no surrounding whitespace by JavaScript's rule or Rust's (3.14.0
 * trims a symbol with `str::trim`, U+0085 included, so a symbol it would trim is refused when it's
 * confirmed rather than at `checkImport`).
 */
const tidy = (v: unknown): v is string => typeof v === "string" && v !== "" && v.trim() === v && rustTrim(v) === v;
/** At most this many UTF-8 bytes, so the owner keys stay within 128 characters. */
const MAX_SYMBOL_BYTES = 55;

/**
 * Whether a listing is one the add-on may store or accept back (spec §5): a tidy symbol short enough
 * for its owner key, exchange XNSE or XBOM, quote currency INR, a supported instrument type, and tidy
 * optional fields. One validator for what's confirmed and what's read back.
 */
export function validListing(l: StoredListing): boolean {
  if (!tidy(l.symbol) || utf8(l.symbol).length > MAX_SYMBOL_BYTES) return false;
  if ((l.exchangeMic !== NSE_MIC && l.exchangeMic !== BSE_MIC) || l.quoteCcy !== INR || !SUPPORTED_TYPES.includes(l.instrumentType)) return false;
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

const listingNameIdentity = (listing: StoredListing) => serializeListing({ ...listing, assetId: undefined });

async function readListingName(host: HostPort, isin: string, listing: StoredListing): Promise<string | undefined> {
  try {
    const text = await storageRead(host, listingNameKey(isin));
    const value: unknown = text === null ? undefined : JSON.parse(text);
    if (Array.isArray(value) && value.length === 2 && value[0] === listingNameIdentity(listing) && tidy(value[1])) return value[1];
  } catch {
    // The optional name may be missing or unreadable.
  }
}

/** A stored mapping, or undefined unless it has the exact saved form and a valid listing. */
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

interface ListingMapping {
  isin: string;
  listing: StoredListing;
}

/** Every mapping the index names, for the settings panel; an indexed ISIN whose mapping was never written is left out. */
export async function listMappings(host: HostPort, signal?: AbortSignal): Promise<ListingMapping[]> {
  const out: ListingMapping[] = [];
  signal?.throwIfAborted();
  for (const isin of await readIndex(host)) {
    signal?.throwIfAborted();
    const listing = await readListing(host, isin);
    if (listing) out.push({ isin, listing });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Assets and owners

/**
 * Why an asset isn't its ISIN's confirmed listing any more: "deleted" when Wealthfolio says for
 * certain it doesn't exist (its web build's `not_found`), "missing" when its profile can't be read
 * for any other reason (the desktop build reports every error alike), "changed" when it's another
 * listing now (or its contract multiplier isn't 1, or it has no quote mode 3.14.0 gives), "manual"
 * when it's priced manually: 3.14.0 writes a quote from every trade's price into a MANUAL asset
 * (activities_service.rs, "Create a quote from the activity price … for MANUAL-mode assets").
 */
export type AssetIssue = "missing" | "deleted" | "changed" | "manual";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type ProfileRead = { kind: "ok"; profile: HostAsset } | { kind: "not-found" } | { kind: "unreadable" };

/**
 * An asset's profile. "not-found" only when the call rejects with `code: "not_found"` (3.14.0's web
 * build, from the database's own not-found); any other failure, or a reply that isn't an object for
 * that ID, is "unreadable".
 */
export async function readProfile(host: HostPort, assetId: string): Promise<ProfileRead> {
  let profile: unknown;
  try {
    profile = await host.assetProfile(assetId);
  } catch (e) {
    return isObject(e) && e.code === "not_found" ? { kind: "not-found" } : { kind: "unreadable" };
  }
  return isObject(profile) && profile.id === assetId ? { kind: "ok", profile: profile as unknown as HostAsset } : { kind: "unreadable" };
}

/**
 * Whether an asset's contract multiplier is 1, as 3.14.0 reads it (rust-decimal.ts,
 * effectiveContractMultiplier: a number through `Decimal::from_f64`, which rounds 1.0000000000000002
 * to 1; text through `Decimal::from_str`, which rounds past 28 places, reads underscores and
 * exponents, and refuses what it can't read, which is the default 1). A multiplier other than 1
 * scales a trade's cash, so 3.14.0 stores the add-on's trades flagged for review.
 */
export function multiplierIsOne(profile: HostAsset): boolean {
  return isOne(effectiveContractMultiplier(profile.metadata));
}

/**
 * An asset re-read (spec §5): it must still be the confirmed listing: the same canonical symbol,
 * exchange XNSE or XBOM, quote currency INR and instrument type, with a contract multiplier of 1, priced by
 * the market (quote mode MARKET). A profile Wealthfolio can't give is "missing", or "deleted" when it
 * says so for certain.
 */
export async function assetIssue(host: HostPort, assetId: string, listing: StoredListing): Promise<AssetIssue | undefined> {
  const read = await readProfile(host, assetId);
  if (read.kind === "not-found") return "deleted";
  if (read.kind === "unreadable") return "missing";
  const profile = read.profile;
  const fits = profile.instrumentSymbol === listing.symbol && profile.instrumentExchangeMic === listing.exchangeMic
    && profile.quoteCcy === INR && listing.quoteCcy === INR && profile.instrumentType === listing.instrumentType && multiplierIsOne(profile);
  if (!fits) return "changed";
  if (profile.quoteMode === "MANUAL") return "manual";
  return profile.quoteMode === "MARKET" ? undefined : "changed";
}

/** The ISIN whose mapping records this asset, believed only while that valid ISIN's mapping still names it. */
export async function assetOwner(host: HostPort, assetId: string, active = () => true): Promise<string | undefined> {
  if (!active() || !validAssetId(assetId)) return undefined;
  const owner = await storageRead(host, assetOwnerKey(assetId));
  if (!active() || owner === null || !isIsin(owner)) return undefined;
  const mapping = await readListing(host, owner);
  return mapping?.assetId === assetId ? owner : undefined;
}

/** The ISIN whose mapping is this listing, believed only while that valid ISIN's mapping still names it. */
export async function listingOwner(host: HostPort, listing: StoredListing, active?: () => boolean): Promise<string | undefined> {
  return (await listingOwnership(host, listing, active)).owner;
}

async function listingOwnership(host: HostPort, listing: StoredListing, active = () => true): Promise<{ keyValue: string | null; owner?: string }> {
  if (!active()) return { keyValue: null };
  const keyValue = await storageRead(host, listingOwnerKey(listing.exchangeMic, listing.symbol));
  if (!active() || keyValue === null || !isIsin(keyValue)) return { keyValue };
  const mapping = await readListing(host, keyValue);
  return mapping?.symbol === listing.symbol && mapping.exchangeMic === listing.exchangeMic
    ? { keyValue, owner: keyValue } : { keyValue };
}

/**
 * Records an ISIN's asset with LISTINGS_LOCK already held (the import's own hold): only while the
 * mapping is still `expected` (the listing the import was planned with), and the asset no other
 * ISIN's. The asset's owner key first, then the mapping, each after its own validation group (spec
 * §7.2's tab rule): `proof` (the import's: its trades read back and checked, the asset's profile
 * read again), then the mapping and the asset's owner (another tab's change stops it with
 * `listing-changed` or `asset-taken`).
 */
export async function recordAssetIdHeld(
  host: HostPort, isin: string, assetId: string, expected: StoredListing, proof: () => Promise<void> = async () => {},
): Promise<StoredListing> {
  if (!validAssetId(assetId)) throw new HostError("asset-unresolved");
  groupStarts("asset-owner");
  await proof();
  const mapping = await readListing(host, isin);
  if (!mapping || !sameListing(mapping, expected)) throw new HostError("asset-unresolved");
  if (mapping.assetId === assetId) return mapping;
  if (mapping.assetId !== undefined) throw new HostError("asset-unresolved");
  const owner = await assetOwner(host, assetId);
  if (owner !== undefined && owner !== isin) throw new HostError("asset-taken");
  await storageWrite(host, assetOwnerKey(assetId), isin);
  // The tab rule (spec §7.2): the proof again, then the mapping, then the raw owner, right before the
  // mapping's write.
  groupStarts("asset-mapping");
  await proof();
  if ((await storageRead(host, listingKey(isin))) !== serializeListing(mapping)) throw new HostError("listing-changed");
  if ((await storageRead(host, assetOwnerKey(assetId))) !== isin) throw new HostError("listing-changed");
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

/** Whether a search result is for an asset Wealthfolio already has. */
const isExistingResult = (r: SearchResult) => r.isExisting === true || (typeof r.existingAssetId === "string" && r.existingAssetId !== "");

/** A result's quote type, upper case, spaces and hyphens as underscores; "" when it isn't text. */
const quoteTypeOf = (r: SearchResult) => (typeof r.quoteType === "string" ? r.quoteType.trim().toUpperCase().replace(/[ -]/g, "_") : "");

/**
 * The one decision on what a provider result is: a share or an ETF (what this add-on imports), or
 * neither (an index, a future, a mutual fund, a fund of no known kind, or no quote type at all).
 */
export function supportedKind(r: SearchResult): "share" | "fund" | undefined {
  const type = quoteTypeOf(r);
  return SHARE_QUOTE_TYPES.includes(type) ? "share" : FUND_QUOTE_TYPES.includes(type) ? "fund" : undefined;
}

/**
 * A search result's class, from the provider's quote type (supportedKind). A result for an existing
 * asset carries that asset's stored type instead (3.14.0 stores an ETF as EQUITY and drops the
 * provider's result for it), so it's unknown.
 */
export function resultClass(r: SearchResult): SecurityClass {
  if (isExistingResult(r)) return "unknown";
  return supportedKind(r) ?? "unknown";
}

/** "fits" when both classes are known and equal; "differs" when both are known and not; else "unknown". */
export function kindOf(isin: string, r: SearchResult): "fits" | "differs" | "unknown" {
  const a = isinClass(isin);
  const b = resultClass(r);
  return a === "unknown" || b === "unknown" ? "unknown" : a === b ? "fits" : "differs";
}

/** Why a result can't be confirmed as the ISIN's listing. */
export type OptionIssue = "block-deal" | "not-nse" | "not-inr" | "no-canonical" | "unsupported-type" | "listing-taken" | "asset-taken" | "other-isin" | "bse-scrip";

export interface ListingOption {
  result: SearchResult;
  /** What confirming it stores: Wealthfolio's canonical fields. */
  listing: StoredListing | undefined;
  /** Reasons it can't be confirmed; empty when it can. */
  blocked: OptionIssue[];
  ownerKeyValue?: string | null;
  /**
   * Whether its class fits the ISIN's: "differs" (an asset manager's share for its ETF) and "unknown"
   * (an existing asset, whose stored type doesn't say) are confirmable, never preselected.
   */
  kind: "fits" | "differs" | "unknown";
}

export interface ListingSuggestions {
  /** XNSE INR results first, in the order Wealthfolio ranked them; then the rest. */
  options: ListingOption[];
  /** The option preselected on the card: a unique, verified result for the preferred exchange. */
  preselected?: number;
  /** Why a result can be confirmed by hand but none was preselected. */
  manualReason?: "table-unavailable" | "no-table-row" | "several-matches" | "conflicting-results" | "different-ticker" | "different-name" | "unverified-kind";
  tableUnavailable?: boolean;
  tableDamaged?: boolean;
  tableDate?: string;
  /** False when nothing was searched (an ISIN that isn't valid is never sent). */
  searched: boolean;
}

/**
 * The listing a search result would store, or undefined when it lacks tidy canonical fields. Its
 * instrument type is EQUITY for a provider share or ETF (supportedKind) and an existing asset's own
 * stored type; any other provider quote type keeps its own name, so it's refused as unsupported
 * (Wealthfolio would file an index, a future or a mutual fund as EQUITY too).
 */
export function listingOf(r: SearchResult): StoredListing | undefined {
  const { canonicalSymbol: symbol, canonicalExchangeMic: exchangeMic, currency: quoteCcy, quoteType: type } = r;
  if (!tidy(symbol) || !tidy(exchangeMic) || !tidy(quoteCcy) || !tidy(type)) return undefined;
  const instrumentType = isExistingResult(r) ? canonicalInstrumentType(type) : supportedKind(r) ? "EQUITY" : quoteTypeOf(r);
  const out: StoredListing = { symbol, exchangeMic, quoteCcy, instrumentType };
  if (tidy(r.providerId)) out.providerId = r.providerId;
  if (tidy(r.providerSymbol)) out.providerSymbol = r.providerSymbol;
  return out;
}

/** The fixed reasons a listing can't be stored, whoever owns it. */
function listingIssues(listing: StoredListing | undefined): OptionIssue[] {
  if (!listing) return ["no-canonical"];
  const out: OptionIssue[] = [];
  if (listing.exchangeMic !== NSE_MIC && listing.exchangeMic !== BSE_MIC) out.push("not-nse");
  if (listing.quoteCcy !== INR) out.push("not-inr");
  if (!SUPPORTED_TYPES.includes(listing.instrumentType)) out.push("unsupported-type");
  if (out.length === 0 && !validListing(listing)) out.push("no-canonical");
  return out;
}

function isBlockDeal(listing: StoredListing | undefined, nseSymbol: string | undefined): boolean {
  if (listing?.exchangeMic !== NSE_MIC) return false;
  const symbol = exchangeSymbol(listing.symbol, NSE_MIC);
  return symbol.endsWith("-BL") && (!nseSymbol || symbol !== exchangeSymbol(nseSymbol, NSE_MIC));
}

export async function unboundBlockDeal(host: HostPort, isin: string, listing: StoredListing): Promise<boolean> {
  return listing.assetId === undefined && isBlockDeal(listing, undefined) &&
    isBlockDeal(listing, exchangeEntry(isin, await loadExchangeTable(host) ?? {})?.[0]);
}

const normalizeName = (name: string) => name.toUpperCase().replace(/&/g, " AND ")
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/ (?:LTD|LIMITED)$/, "");

const nameMatches = (result: SearchResult, normalized: string) => Boolean(normalized) &&
  [result.longName, result.shortName].some((value) => typeof value === "string" && normalizeName(value) === normalized);

function matchingKind(isin: string, result: SearchResult, name: string, table: ExchangeTable) {
  const [nse, bse, kind] = exchangeEntry(isin, table) ?? [];
  const listing = listingOf(result);
  const etf = isin.startsWith("INF") && (kind === "fund" || /ETF|BEES/i.test(name));
  const namedEtf = [result.longName, result.shortName].some((value) =>
    typeof value === "string" && /ETF|BEES/i.test(value)) || nameMatches(result, normalizeName(name));
  const exactEtf = listing !== undefined && matchesTableSymbol(listing, nse, bse);
  return etf && !isExistingResult(result) && (namedEtf || exactEtf) && supportedKind(result) ? "fits" : kindOf(isin, result);
}

const conflictingIdentity = new WeakSet<SearchResult>();
const identityFields = ["canonicalSymbol", "canonicalExchangeMic", "currency", "quoteType", "shortName", "longName"] as const;

function sameIdentityField(field: typeof identityFields[number], left: string, right: string): boolean {
  if (field === "shortName" || field === "longName") return normalizeName(left) === normalizeName(right);
  return left === right;
}

function sameResult(a: SearchResult, b: SearchResult): boolean {
  if (a.existingAssetId || b.existingAssetId) return Boolean(a.existingAssetId && a.existingAssetId === b.existingAssetId);
  return (a.providerSymbol ?? a.symbol) === (b.providerSymbol ?? b.symbol) && a.providerId === b.providerId;
}

function matchesTableSymbol(listing: StoredListing, nse?: string, bse?: string): boolean {
  const mic = listing.exchangeMic;
  const symbol = mic === NSE_MIC ? nse : mic === BSE_MIC ? bse : undefined;
  return Boolean(symbol && exchangeSymbol(listing.symbol, mic) === exchangeSymbol(symbol, mic));
}

const exchangeIndexes = new WeakMap<ExchangeTable, Map<string, string>>();
function exchangeIndex(table: ExchangeTable) {
  let index = exchangeIndexes.get(table);
  if (!index) {
    const owners = new Map<string, string>();
    for (const [owner, [nse, bse]] of Object.entries(table)) {
      for (const [mic, symbol] of [[NSE_MIC, nse], [BSE_MIC, bse]]) {
        if (!symbol) continue;
        const key = `${mic}:${exchangeSymbol(symbol, mic)}`;
        owners.set(key, owners.has(key) ? "" : owner);
      }
    }
    index = owners;
    exchangeIndexes.set(table, index);
  }
  return index;
}

function belongsToAnotherIsin(table: ExchangeTable, isin: string, listing: StoredListing): boolean {
  const owner = exchangeIndex(table).get(`${listing.exchangeMic}:${exchangeSymbol(listing.symbol, listing.exchangeMic)}`);
  return owner !== undefined && owner !== isin;
}

/** An existing asset the import would take as it is: priced by the market, and not one Wealthfolio would respell. */
const usableAsset = ({ listing, result }: ListingOption) => result.quoteMode !== "MANUAL" && listing !== undefined && createdSymbol(listing.symbol, listing.exchangeMic) === listing.symbol;

/** An existing asset's own names: 3.14.0 gives its ticker or display code as the name of one that has none. */
function ownName(result: SearchResult): SearchResult {
  const code = [result.symbol, result.canonicalSymbol].map((s) => s?.toUpperCase());
  const own = (name: SearchResult["shortName"]) => typeof name === "string" && code.includes(name.trim().toUpperCase()) ? undefined : name;
  return { ...result, shortName: own(result.shortName), longName: own(result.longName) };
}

/**
 * Whether the existing asset a result named is another listing now, or has another name: what the user
 * confirmed isn't what would be saved. One that can't be read is the import's to refuse (spec §6).
 */
async function assetReplaced(host: HostPort, { result }: ListingOption, listing: StoredListing): Promise<boolean> {
  const read = await readProfile(host, result.existingAssetId!);
  if (read.kind !== "ok") return read.kind === "not-found";
  const { instrumentSymbol, instrumentExchangeMic, name } = read.profile;
  const { shortName, longName } = ownName(result);
  const shown = [shortName, longName].filter(tidy);
  return instrumentSymbol !== listing.symbol || instrumentExchangeMic !== listing.exchangeMic || (shown.length > 0 && !shown.some((n) => n === name));
}

export async function rankResults(host: HostPort, isin: string, results: readonly SearchResult[], name = "", sourceTable?: ExchangeTable | null, saved?: StoredListing, active = () => true): Promise<ListingSuggestions> {
  if (!active()) return { options: [], searched: false };
  // Discovery passes null when it already tried to load the table for this search.
  const loaded = sourceTable === undefined ? await loadExchangeTable(host) : sourceTable;
  const table = loaded ?? {};
  const options: ListingOption[] = [];
  const [nse, bse] = exchangeEntry(isin, table) ?? [];
  const normalized = normalizeName(name);
  for (const result of results) {
    if (!isObject(result)) continue;
    const listing = listingOf(result);
    const blocked = listingIssues(listing);
    if (isBlockDeal(listing, nse)) blocked.push("block-deal");
    if (listing && !(saved && sameListing(saved, listing)) && belongsToAnotherIsin(table, isin, listing)) blocked.push("other-isin");
    if (listing?.exchangeMic === BSE_MIC && !(saved && sameListing(saved, listing))) {
      if (nse || !bse) blocked.push("not-nse");
      else if (!matchesTableSymbol(listing, undefined, bse)) blocked.push("bse-scrip");
    }
    if (!active()) return { options: [], searched: false };
    const ownership = listing && blocked.length === 0 ? await listingOwnership(host, listing, active) : undefined;
    if (ownership?.owner !== undefined && ownership.owner !== isin) blocked.push("listing-taken");
    if (result.existingAssetId) {
      const owner = await assetOwner(host, result.existingAssetId, active);
      if (owner !== undefined && owner !== isin) blocked.push("asset-taken");
    }
    options.push({ result, listing, blocked, ownerKeyValue: ownership?.keyValue, kind: matchingKind(isin, result, name, table) });
  }
  const top = (o: ListingOption) => o.listing?.exchangeMic === NSE_MIC && o.listing.quoteCcy === INR;
  const ordered = [...options.filter(top), ...options.filter((o) => !top(o))];
  const exactTickers = ordered.filter(({ listing }) =>
    loaded && listing && listing.exchangeMic === (nse ? NSE_MIC : BSE_MIC) &&
    matchesTableSymbol(listing, nse, bse));
  const matches = exactTickers.filter(({ result }) => nameMatches(result, normalized));
  const conflict = results.some((result, index) => conflictingIdentity.has(result) ||
    (isObject(result) && results.slice(0, index).some((other) => isObject(other) &&
      sameResult(result, other) && identityFields.some((field) => {
        const left = result[field];
        const right = other[field];
        return tidy(left) && tidy(right) && !sameIdentityField(field, left, right);
      }))));
  const match = matches[0];
  // A security Wealthfolio already has says nothing of its kind (resultClass). The exchange table gives
  // this ticker to this ISIN alone, and the name agrees, so there it needn't: if it's the only one with
  // that ticker, under a name of its own, and one an import can use.
  const existing = exactTickers.filter(({ result }) => isExistingResult(result));
  const verified = (o: ListingOption) => o.kind === "fits" || (o.kind === "unknown" && existing.length === 1 && existing[0] === o && usableAsset(o));
  const sure = (o: ListingOption) => verified(o) && (o.kind === "fits" || nameMatches(ownName(o.result), normalized));
  const pre = !conflict && matches.length === 1 && match?.blocked.length === 0 && sure(match)
    ? ordered.indexOf(match) : -1;
  const eligibleExact = exactTickers.filter((o) => o.blocked.length === 0);
  const manualReason: ListingSuggestions["manualReason"] = pre >= 0 || !ordered.some((o) => o.blocked.length === 0) ? undefined
    : !loaded ? "table-unavailable"
    : !nse && !bse ? "no-table-row"
    : eligibleExact.length === 0 ? "different-ticker"
    : !eligibleExact.some(verified) ? "unverified-kind"
    : conflict ? "conflicting-results"
    : matches.some((o) => o.blocked.length === 0 && sure(o)) ? "several-matches"
    : "different-name";
  const tableDate = exchangeDates.get(table);
  return { options: ordered, ...(tableDate ? { tableDate } : {}), ...(!loaded ? { tableUnavailable: true, ...(damagedExchangeData.has(host) ? { tableDamaged: true } : {}) } : {}), ...(pre >= 0 ? { preselected: pre } : {}), ...(manualReason ? { manualReason } : {}), searched: true };
}

export async function suggestListings(host: HostPort, isin: string, name = "", sourceTable?: ExchangeTable, saved?: StoredListing | (() => StoredListing | undefined), active = () => true): Promise<ListingSuggestions> {
  if (!isIsin(isin)) return { options: [], searched: false };
  if (!active()) return { options: [], searched: false };
  const loaded = sourceTable ?? await loadExchangeTable(host);
  const table = loaded ?? {};
  const results: SearchResult[] = [];
  const queries = new Set<string>();
  const [nse, bse] = exchangeEntry(isin, table) ?? [];
  const currentMapping = () => typeof saved === "function" ? saved() : saved;
  let rankedMapping: StoredListing | undefined;
  const rank = () => {
    rankedMapping = currentMapping();
    return rankResults(host, isin, results, name, loaded ?? null, rankedMapping, active);
  };
  const exact = (ranked: ListingSuggestions) => ranked.options.some(({ listing, blocked }) =>
    listing && blocked.length === 0 &&
    matchesTableSymbol(listing, nse, bse));
  let ranked: ListingSuggestions = { options: [], searched: true };
  const append = async (query: string) => {
    if (!active() || !query || queries.has(query)) return;
    while (rankedMapping !== currentMapping() && results.length > 0) {
      ranked = await rank();
      if (!active()) return;
      if (rankedMapping === currentMapping() && exact(ranked)) return true;
    }
    queries.add(query);
    for (const result of await queryListings(host, query)) {
      if (!isObject(result)) continue;
      const previous = results.find((r) => sameResult(r, result));
      if (!previous) {
        results.push({ ...result });
        continue;
      }
      for (const field of identityFields) {
        const value = result[field];
        if (!tidy(value)) continue;
        const earlier = previous[field];
        if (!tidy(earlier)) previous[field] = value;
        else if (!sameIdentityField(field, earlier, value)) conflictingIdentity.add(previous);
      }
    }
    ranked = await rank();
    return rankedMapping === currentMapping() && exact(ranked);
  };
  if (await append(nse || bse || "") || await append(isin)) return ranked;
  for (const result of [...results]) {
    if (!isExistingResult(result) && await append(result.canonicalSymbol ?? result.symbol)) return ranked;
  }
  await append(name);
  return ranked;
}

/** A search the user typed on the card. */
export async function searchListings(host: HostPort, isin: string, text: string, name = "", saved?: StoredListing, active = () => true): Promise<ListingSuggestions> {
  const query = text.trim();
  if (!query || !active()) return { options: [], searched: false };
  return rankResults(host, isin, await queryListings(host, query), name, undefined, saved, active);
}

async function queryListings(host: HostPort, query: string): Promise<SearchResult[]> {
  try {
    const results = await host.searchTicker(query);
    return Array.isArray(results) ? results : [];
  } catch (e) {
    throw asHostError(e, "market.searchTicker");
  }
}

/** Why an ISIN's mapping can't change now. */
export type ChangeBlock =
  /** A stored add-on trade is on its recorded asset or listing, or on an asset that can't be read. */
  | "imported"
  /** An account the add-on keeps a record for has an unfinished import, whose plan hash names its listings. */
  | "open-batch"
  | "forgetting"
  /** Plain Change needs a view of archived accounts that could hold imported trades. */
  | "archived"
  /**
   * Absence can't be shown: a record can't be read, an account was archived while its activities were read, an account entry can't be
   * read, or an add-on trade's asset can't be placed (no asset ID, or a profile without its symbol
   * and exchange).
   */
  | "unprovable";

/** Tidy identity text: non-empty, no surrounding whitespace. An empty or blank symbol establishes nothing. */
const identity = (v: unknown): v is string => tidy(v);

const unreadableAccounts = (list: AccountList) => [...list.unusableIds].some(validAccountId);

export function accountsChanged(before: readonly HostAccount[], scanned: ReadonlySet<string>, after: AccountList): boolean {
  const listed = new Set(before.map((account) => account.id));
  return unreadableAccounts(after) || before.length !== after.accounts.length
    || after.accounts.some(({ id, isArchived }) => !listed.has(id) || (scanned.has(id) ? isArchived : !isArchived));
}

/**
 * Whether an ISIN's mapping can change (spec §5): not when it has imported activities, not while any
 * import is unfinished (its batch's plan hash names the listings it was planned with, across
 * restarts), and not when absence can't be proven (ChangeBlock's "unprovable"). A stored add-on trade
 * on an asset whose profile can't be read counts as this listing's. Undefined when it can change.
 */
export async function changeBlock(host: HostPort, mapping: StoredListing, session?: Session, active = () => true): Promise<ChangeBlock | undefined> {
  if (!active()) return;
  const list = await readAccounts(host);
  // An entry the add-on can't read blocks only if it could have a record: one whose ID could name
  // storage keys (the add-on never imports into any other). Needed here, not only after the reads:
  // such an entry can be gone from the list by then, its activities never read.
  if (unreadableAccounts(list)) return "unprovable";
  const assets = new Set<string>();
  const scanned = new Set<string>();
  let archiveReview = false;
  for (const account of list.accounts) {
    if (!active()) return;
    const record = await readRecord(host, account.id, session);
    if (record.kind === "unreadable") return "unprovable";
    if (record.kind === "ok" && record.record.forgetting) return "forgetting";
    if (record.kind === "ok" && record.record.batch) return "open-batch";
    if (account.isArchived) {
      archiveReview ||= mapping.assetId !== undefined || record.kind === "ok";
      continue;
    }
    if (!active()) return;
    for (const row of await listActivitiesOf(host, account.id)) {
      if (!isAddonRow(row)) continue;
      const r = row as Record<string, unknown>;
      if (r.activityType !== "BUY" && r.activityType !== "SELL") continue;
      if (r.accountId !== account.id || !validAssetId(r.assetId)) return "unprovable";
      assets.add(r.assetId);
    }
    scanned.add(account.id);
  }
  // Archived while its activities were read, the account's rows would have been hidden; one listed
  // (or readable) only now had none of its activities read.
  if (!active()) return;
  if (accountsChanged(list.accounts, scanned, await readAccounts(host))) return "unprovable";
  if (archiveReview) return "archived";
  if (mapping.assetId !== undefined && assets.has(mapping.assetId)) return "imported";
  for (const id of [...assets].sort()) {
    if (!active()) return;
    const profile = await readProfile(host, id);
    if (profile.kind !== "ok") return "imported";
    const { instrumentSymbol: symbol, instrumentExchangeMic: mic } = profile.profile;
    if (!identity(symbol) || !identity(mic)) return "unprovable";
    if (symbol === mapping.symbol && mic === mapping.exchangeMic) return "imported";
  }
  return undefined;
}


/** Whether an ISIN has imported activities, or can't be shown not to (changeBlock's reasons). */
export const hasImportedActivities = async (host: HostPort, mapping: StoredListing, session?: Session) => (await changeBlock(host, mapping, session)) !== undefined;

type SettingsAccountBlock = "open-batch" | "forgetting";

export async function readSettingsAccounts(host: HostPort, session: Session, signal?: AbortSignal, onBlock?: (block: SettingsAccountBlock) => void) {
  signal?.throwIfAborted();
  const list = await readAccounts(host);
  const records = [];
  let block: SettingsAccountBlock | undefined;
  for (const account of list.accounts) {
    signal?.throwIfAborted();
    const read = await readRecord(host, account.id, session);
    records.push({ account, read });
    if (block === undefined && read.kind === "ok") {
      if (read.record.forgetting) block = "forgetting";
      else if (read.record.batch) block = "open-batch";
      if (block !== undefined && !signal?.aborted) onBlock?.(block);
    }
  }
  return { records, unreadable: unreadableAccounts(list), block };
}

type ListingPageBlock = Exclude<ChangeBlock, "imported" | "archived">;

export interface MappingStatus extends ListingMapping {
  name?: string;
  locked: boolean;
  archiveReview?: boolean;
  bseScrip?: string;
  prices?: { symbols: PriceSymbol[]; needsSave: boolean };
}

export interface ListingActivityAccount {
  account: HostAccount;
  count: number;
  otherActivities: boolean;
  assets: Set<string>;
}

interface MappingProof extends MappingStatus {
  profileRead: boolean;
}

interface PriceSymbol {
  provider: string;
  symbol: string;
}

// ProviderInstrument is a tagged Rust enum. One bad entry invalidates the entire nested map.
function validPriceOverride(override: unknown): boolean {
  if (!isObject(override)) return false;
  const symbol = typeof override.symbol === "string";
  switch (override.type) {
    case "equity_symbol":
    case "crypto_symbol":
    case "fx_symbol": return symbol;
    case "crypto_pair": return symbol && typeof override.market === "string";
    case "metal_symbol": return symbol && typeof override.quote === "string";
    case "fx_pair": return typeof override.from === "string" && typeof override.to === "string";
    case "bond_isin": return "isin" in override ? typeof override.isin === "string" : symbol;
    default: return false;
  }
}

function priceSymbols(profile: HostAsset | undefined): MappingStatus["prices"] {
  const config = profile?.providerConfig;
  if (profile?.quoteMode !== "MARKET" || profile.instrumentType !== "EQUITY" || !isObject(config)) return;
  const source = config.overrides ?? config;
  const pref = config.preferred_provider;
  const preferred = pref === "CUSTOM_SCRAPER" && typeof config.custom_provider_code === "string" ? `CUSTOM:${config.custom_provider_code}` : pref;
  const entries = Object.entries(source);
  const symbols: PriceSymbol[] = [];
  for (const [provider, override] of entries) {
    if (!isObject(override)) continue;
    const symbol = override.symbol ?? override.isin;
    if (typeof symbol !== "string" || !symbol) continue;
    const price = { provider, symbol };
    if (provider === preferred) symbols.unshift(price);
    else symbols.push(price);
  }
  const needsSave = source === config ? symbols.length > 0 : !isObject(source) || !entries.every(([, override]) => validPriceOverride(override));
  if (symbols.length || needsSave) return { symbols, needsSave };
}

function mappingProfileDetails(profile: HostAsset | undefined): Pick<MappingStatus, "name" | "prices"> {
  const name = profile?.name;
  return { name: tidy(name) ? name : undefined, prices: priceSymbols(profile) };
}

/** A display read shared by every row. Writes still use changeBlock's fresh proof. */
export async function readMappingStatuses(
  host: HostPort, mappings: readonly ListingMapping[], snapshot: Awaited<ReturnType<typeof readSettingsAccounts>> | undefined, signal?: AbortSignal,
  onMatch?: (ownerKey: string) => void,
): Promise<{ rows: MappingProof[]; block?: ListingPageBlock }> {
  if (!mappings.length) return { rows: [] };
  const { profiles, block } = await readListingActivities(host, snapshot, signal, onMatch);
  const archived = snapshot?.records.filter(({ account }) => account.isArchived) ?? [];
  const archivedHistory = archived.some(({ read }) => read.kind === "ok");
  const byListing = new Map<string, HostAsset | undefined>();
  for (const profile of profiles.values()) {
    const symbol = profile?.instrumentSymbol;
    const mic = profile?.instrumentExchangeMic;
    if (!identity(symbol) || !identity(mic)) continue;
    const key = listingOwnerKey(mic, symbol);
    byListing.set(key, byListing.has(key) ? undefined : profile);
  }
  const rows = mappings.map(({ isin, listing }) => {
    const { assetId } = listing;
    const key = listingOwnerKey(listing.exchangeMic, listing.symbol);
    const profileRead = assetId !== undefined && profiles.has(assetId);
    const profile = assetId === undefined ? byListing.get(key) : profiles.get(assetId);
    const locked = profileRead || byListing.has(key) || (block !== undefined && assetId !== undefined);
    const archiveReview = archivedHistory || (assetId !== undefined && archived.length > 0);
    return { isin, listing, locked, profileRead, ...(archiveReview ? { archiveReview } : {}), ...mappingProfileDetails(profile) };
  });
  return { rows, block };
}

/** One proof shared by the Settings table and the repair preview. */
export async function readListingActivities(
  host: HostPort, snapshot: Awaited<ReturnType<typeof readSettingsAccounts>> | undefined, signal?: AbortSignal,
  onMatch?: (ownerKey: string) => void,
) {
  let block: ListingPageBlock | undefined = snapshot?.block ?? (!snapshot || snapshot.unreadable ? "unprovable" : undefined);
  const accounts: ListingActivityAccount[] = [];
  for (const { account, read } of snapshot?.records ?? []) {
    if (read.kind === "unreadable") {
      block ??= "unprovable";
      continue;
    }
    if (account.isArchived) continue;
    signal?.throwIfAborted();
    const activities = await listActivitiesOf(host, account.id).catch(() => undefined);
    if (!activities) block ??= "unprovable";
    const assets = new Set<string>();
    let count = 0;
    for (const row of activities ?? []) {
      if (!isAddonRow(row)) continue;
      count++;
      const r = row as Record<string, unknown>;
      if (r.accountId !== account.id) block ??= "unprovable";
      if (r.activityType !== "BUY" && r.activityType !== "SELL") continue;
      if (!validAssetId(r.assetId)) block ??= "unprovable";
      else assets.add(r.assetId);
    }
    if (activities) accounts.push({ account, count, assets, otherActivities: activities.length > count });
  }
  const profiles = new Map<string, HostAsset | undefined>();
  const trades = new Set(accounts.flatMap(({ assets }) => [...assets]));
  for (const id of trades) {
    signal?.throwIfAborted();
    const read = await readProfile(host, id);
    const profile = read.kind === "ok" ? read.profile : undefined;
    profiles.set(id, profile);
    const symbol = profile?.instrumentSymbol;
    const mic = profile?.instrumentExchangeMic;
    if (!identity(symbol) || !identity(mic)) {
      block ??= "unprovable";
      continue;
    }
    const key = listingOwnerKey(mic, symbol);
    if (!signal?.aborted) onMatch?.(key);
  }
  if (block === undefined && snapshot) {
    signal?.throwIfAborted();
    const after = await readAccounts(host).catch(() => undefined);
    const scanned = new Set(accounts.map(({ account }) => account.id));
    if (!after || accountsChanged(snapshot.records.map(({ account }) => account), scanned, after)) block = "unprovable";
  }
  return { accounts, profiles, block };
}

/** Optional cells can arrive independently once the listing statuses have been published. */
export async function readMappingDetails(host: HostPort, rows: readonly MappingProof[], show: (row: MappingProof) => void, signal?: AbortSignal): Promise<void> {
  const profiles = new Map<string, Promise<ProfileRead>>();
  await Promise.all(rows.map(async (row) => {
    signal?.throwIfAborted();
    const { assetId } = row.listing;
    if (assetId === undefined) {
      if (row.name !== undefined) return;
      const name = await readListingName(host, row.isin, row.listing);
      if (name !== undefined && !signal?.aborted) show({ ...row, name });
    } else if (!row.profileRead) {
      const pending = profiles.get(assetId) ?? readProfile(host, assetId);
      profiles.set(assetId, pending);
      const read = await pending;
      if (read.kind === "ok" && !signal?.aborted) show({ ...row, ...mappingProfileDetails(read.profile) });
    }
  }));
}

export type ConfirmResult =
  | { ok: true; listing: StoredListing; cleanupWarning?: true }
  /** "changed": what the confirmation depends on changed while it ran (another tab, say): nothing more was written; try again. */
  | { ok: false; reason: OptionIssue | ChangeBlock | "not-isin" | "changed" };

export async function listingChoiceIssue(host: HostPort, isin: string, option: ListingOption): Promise<OptionIssue | undefined> {
  const { listing } = option;
  const table = await loadExchangeTable(host) ?? {};
  const [nse, bse] = exchangeEntry(isin, table) ?? [];
  if (isBlockDeal(listing, nse)) return "block-deal";
  if (listing?.exchangeMic === BSE_MIC) {
    if (nse || !bse) return "not-nse";
    if (!matchesTableSymbol(listing, undefined, bse)) return "bse-scrip";
  }
  if (listing && belongsToAnotherIsin(table, isin, listing)) return "other-isin";
  return listingIssues(listing)[0] ?? option.blocked.find((b) => b !== "listing-taken" && b !== "asset-taken");
}

export async function currentBseScrip(host: HostPort, isin: string, listing: StoredListing): Promise<string | undefined> {
  if (listing.exchangeMic !== BSE_MIC) return undefined;
  const table = await loadExchangeTable(host);
  const [, bse] = table ? exchangeEntry(isin, table) ?? [] : [];
  return bse && !matchesTableSymbol(listing, undefined, bse) ? bse : undefined;
}

/** Restore ownership of the saved listing without making a listing selection. */
export function repairListing(host: HostPort, locks: KeyedQueue, isin: string, listing: StoredListing): Promise<ConfirmResult> {
  return locks.run(LISTINGS_LOCK, async () => {
    if (!isIsin(isin)) return { ok: false, reason: "not-isin" };
    const saved = await readListing(host, isin);
    if (!saved || serializeListing(saved) !== serializeListing(listing)) return { ok: false, reason: "changed" };
    await addToIndex(host, isin);
    const repaired = await repairListingOwner(host, isin, saved, true);
    return repaired === "ok" ? { ok: true, listing: saved } : { ok: false, reason: repaired };
  });
}

/**
 * Confirms (or changes) an ISIN's listing on LISTINGS_LOCK: the index (for a new ISIN), the
 * listing's owner key, then the mapping, then (on a change) the old listing's owner key, if it's
 * still this ISIN's, is released. Refused when the option can't be confirmed, when the listing or its
 * existing asset is another ISIN's, or when the mapping can't change (changeBlock). Every write comes
 * right after a re-read of what it depends on (spec §7.2's tab rule): the index before the index
 * write (a confirmation of the same listing repairs a missing entry too); the listing's owner before
 * the owner key's; before the mapping's, on a change the whole guard again, then the existing
 * asset's owner and its listing and name, the index, the mapping itself and the owner key; the old owner key, then the
 * mapping (still the new listing), before the old key's delete; and the listing's owner, then the
 * mapping, before an owner key's repair. "changed" when one of them isn't what it was.
 */
export function confirmListing(host: HostPort, locks: KeyedQueue, isin: string, option: ListingOption, session?: Session, expected?: {
  mapping: StoredListing | undefined;
  /** Fix checks the affected accounts and the archived-account acknowledgement together. */
  checkFix?: () => Promise<void>;
  onMappingWrite?: () => void;
}): Promise<ConfirmResult> {
  return locks.run(LISTINGS_LOCK, async () => {
    // Only a valid ISIN is ever written to the index (readIndex refuses anything else).
    if (!isIsin(isin)) return { ok: false, reason: "not-isin" };
    const listing = option.listing;
    const existing = await readListing(host, isin);
    if (expected && (existing && serializeListing(existing)) !== (expected.mapping && serializeListing(expected.mapping))) return { ok: false, reason: "changed" };
    if (existing && listing && sameListing(existing, listing)) {
      // The same listing again: it's this ISIN's, so what an interrupted confirmation left out is
      // written again: the index entry, and the owner key if it's missing.
      await addToIndex(host, isin);
      const repaired = await repairListingOwner(host, isin, existing, true);
      return repaired === "ok" ? { ok: true, listing: existing } : { ok: false, reason: repaired };
    }
    const fixed = await listingChoiceIssue(host, isin, option);
    if (fixed || !listing) return { ok: false, reason: fixed ?? "no-canonical" };
    if (expected?.checkFix) await expected.checkFix();
    else if (existing) {
      const block = await changeBlock(host, existing, session);
      if (block) return { ok: false, reason: block };
    }
    const { owner, keyValue } = await listingOwnership(host, listing);
    if (expected && keyValue !== option.ownerKeyValue) return { ok: false, reason: "changed" };
    if (owner !== undefined && owner !== isin) return { ok: false, reason: "listing-taken" };
    if (option.result.existingAssetId) {
      const assetHolder = await assetOwner(host, option.result.existingAssetId);
      if (assetHolder !== undefined && assetHolder !== isin) return { ok: false, reason: "asset-taken" };
      if (await assetReplaced(host, option, listing)) return { ok: false, reason: "changed" };
    }
    // The tab rule (spec §7.2): each write right after a re-read of what it depends on.
    await addToIndex(host, isin);
    const ownerKey = listingOwnerKey(listing.exchangeMic, listing.symbol);
    groupStarts("listing-owner");
    // The final read and write still have the single-call race accepted in §7.2.
    if (expected && (await storageRead(host, listingKey(isin))) !== (existing ? serializeListing(existing) : null)) return { ok: false, reason: "changed" };
    const { owner: ownerNow, keyValue: keyValueNow } = await listingOwnership(host, listing);
    if (expected && keyValueNow !== option.ownerKeyValue) return { ok: false, reason: "changed" };
    if (ownerNow !== undefined && ownerNow !== isin) return { ok: false, reason: "listing-taken" };
    await storageWrite(host, ownerKey, isin);
    // The mapping's own validation group: on a change, the whole guard again (accounts, records,
    // activities, asset profiles: the proof that nothing was imported on the old listing); the
    // chosen existing asset's owner; the index, which must still list the ISIN; the mapping itself;
    // and last, immediately before the write, the raw owner key.
    groupStarts("mapping");
    if (expected?.checkFix) await expected.checkFix();
    else if (existing) {
      const block = await changeBlock(host, existing, session);
      if (block) return { ok: false, reason: block };
    }
    if (option.result.existingAssetId) {
      const assetHolder = await assetOwner(host, option.result.existingAssetId);
      if (assetHolder !== undefined && assetHolder !== isin) return { ok: false, reason: "asset-taken" };
      if (await assetReplaced(host, option, listing)) return { ok: false, reason: "changed" };
    }
    if (!(await readIndex(host)).includes(isin)) return { ok: false, reason: "changed" };
    if ((await storageRead(host, listingKey(isin))) !== (existing ? serializeListing(existing) : null)) return { ok: false, reason: "changed" };
    if ((await storageRead(host, ownerKey)) !== isin) return { ok: false, reason: "changed" };
    expected?.onMappingWrite?.();
    await storageWrite(host, listingKey(isin), serializeListing(listing));
    let cleanupWarning: true | undefined;
    if (existing) {
      try {
        await releaseListingOwners(host, isin, existing, listing);
      } catch {
        cleanupWarning = true;
      }
    }
    // Last, what a confirmation of the same listing would repair: the index entry and the listing's
    // owner key, should either have gone since they were written.
    await addToIndex(host, isin);
    if ((await repairListingOwner(host, isin, listing)) !== "ok") return { ok: false, reason: "changed" };
    const name = [option.result.longName, option.result.shortName].find(tidy);
    if (name) {
      const identity = listingNameIdentity(listing);
      void readListing(host, isin).then((current) => {
        if (current && listingNameIdentity(current) === identity) {
          return storageWrite(host, listingNameKey(isin), JSON.stringify([identity, name]));
        }
      }).catch(() => undefined);
    }
    return cleanupWarning ? { ok: true, listing, cleanupWarning } : { ok: true, listing };
  });
}

async function releaseListingOwners(host: HostPort, isin: string, old: StoredListing, next: StoredListing): Promise<void> {
  if (!sameListing(old, next)) {
    const oldKey = listingOwnerKey(old.exchangeMic, old.symbol);
    groupStarts("old-owner");
    if ((await storageRead(host, oldKey)) === isin && (await mapsTo(host, isin, next))) await storageDelete(host, oldKey);
  }
  if (old.assetId !== undefined && old.assetId !== next.assetId) {
    const oldKey = assetOwnerKey(old.assetId);
    groupStarts("old-owner");
    if ((await storageRead(host, oldKey)) === isin && (await storageRead(host, listingKey(isin))) === serializeListing(next)) await storageDelete(host, oldKey);
  }
}

/** Whether the ISIN's mapping is (still) this listing, the asset ID aside. */
async function mapsTo(host: HostPort, isin: string, listing: StoredListing): Promise<boolean> {
  const mapping = await readListing(host, isin);
  return mapping !== undefined && sameListing(mapping, listing);
}

/**
 * The listing's owner key, written again should it be missing (or name an ISIN whose mapping isn't
 * this listing), on LISTINGS_LOCK: its own validation group checks the bound asset and its owner, then the listing owner and exact mapping,
 * right before the write (spec §7.2's tab rule). "listing-taken" when another ISIN owns the listing;
 * "changed" when the mapping no longer names it (another tab changed it): nothing is written then.
 */
async function repairListingOwner(host: HostPort, isin: string, listing: StoredListing, allowDeletedAsset = false): Promise<"ok" | "listing-taken" | "asset-taken" | "changed"> {
  groupStarts("listing-owner");
  if (listing.assetId) {
    const issue = await assetIssue(host, listing.assetId, listing);
    // Keep a definitively deleted binding for the check screen's clear action.
    if (issue && !(allowDeletedAsset && issue === "deleted")) return "changed";
    const owner = await assetOwner(host, listing.assetId);
    if (owner !== undefined && owner !== isin) return "asset-taken";
  }
  const owner = await listingOwner(host, listing);
  if ((await storageRead(host, listingKey(isin))) !== serializeListing(listing)) return "changed";
  if (owner === isin) return "ok";
  if (owner !== undefined) return "listing-taken";
  await storageWrite(host, listingOwnerKey(listing.exchangeMic, listing.symbol), isin);
  return "ok";
}

export type ClearResult = { ok: true } | { ok: false; reason: "no-asset" | "not-deleted" | "changed" };

/**
 * Clears an ISIN's asset binding once Wealthfolio says for certain the asset is gone (spec §5), on
 * LISTINGS_LOCK, keeping the confirmed listing, so the next import resolves a new asset. 3.14.0
 * deletes an asset only when no activity is on it (its repository refuses otherwise), and its
 * `activities.asset_id` is `ON DELETE SET NULL` with foreign keys on, so no activity can carry the
 * old ID afterwards (one a forced delete left without an asset is refused as `asset-unbound`).
 * "Certain" is the web build's `not_found`; on desktop every failure reads alike, so this refuses
 * there ("not-deleted"). The mapping is written first, then the old owner key deleted if it's still
 * this ISIN's: a crash between leaves an owner key no mapping names, which isn't believed.
 */
export function clearDeletedAsset(host: HostPort, locks: KeyedQueue, isin: string, expected?: StoredListing): Promise<ClearResult> {
  return locks.run(LISTINGS_LOCK, async () => {
    if (!isIsin(isin)) return { ok: false, reason: "no-asset" };
    const mapping = await readListing(host, isin);
    if (expected && (!mapping || serializeListing(mapping) !== serializeListing(expected))) return { ok: false, reason: "changed" };
    if (!mapping || mapping.assetId === undefined) return { ok: false, reason: "no-asset" };
    groupStarts("clear");
    if ((await readProfile(host, mapping.assetId)).kind !== "not-found") return { ok: false, reason: "not-deleted" };
    const { assetId, ...listing } = mapping;
    // The tab rule: the mapping re-read right before it's written.
    if ((await storageRead(host, listingKey(isin))) !== serializeListing(mapping)) return { ok: false, reason: expected ? "changed" : "not-deleted" };
    await storageWrite(host, listingKey(isin), serializeListing(listing));
    if ((await storageRead(host, assetOwnerKey(assetId))) === isin) await storageDelete(host, assetOwnerKey(assetId));
    return { ok: true };
  });
}
