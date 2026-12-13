// An in-memory fake of Wealthfolio, behind the host port, for tests and step 8's browser harness. It
// models what the spec, the spike (docs/spike-results.md) and Wealthfolio v3.13.1's source say the
// host does:
//
// - accounts: `getAll(true)`, archived accounts included; `create` stores the payload with the
//   default `meta.accounting` (as JSON text) and fires one `onUpdateComplete` (spike items 6, 8, 9),
//   after registering the pair of a currency other than the base currency (an FX asset that stays,
//   the create failing or not: accounts_service.rs, `create_account`);
// - activities: `getAll(accountId)` gives the stored rows with `sourceRecordId` prefixed
//   `addon:<id>:` and the add-on's metadata still wrapped under `metadata.addons[<id>]` (the bridge
//   unwraps it only for `checkImport` and `import`), a CREDIT's external flag at
//   `metadata.flow.is_external` beside it, `metadata: null` with neither, dates in UTC RFC 3339,
//   decimals as strings and `assetId: ""` on cash rows. An archived account's rows are left out
//   (3.13.1 joins accounts and drops archived ones), and `""` reads every account. JSON objects keep
//   their keys' order (3.13.1 builds serde_json with `preserve_order`);
// - `checkImport` returns the rows with decimals as numbers, a new `id`, the subtype canonicalised,
//   cash rows' symbol, exchange, quote currency and type cleared and a blank currency filled with
//   the account's, a sent asset ID kept as sent, a blank one too (and what the row leaves out filled
//   from its asset when one exists: a blank symbol from the display code, the quote currency and
//   mode, a blank currency: `hydrate_import_activity_from_asset_id`), and a trade
//   without one resolved by its instrument key (`TYPE:SYMBOL@MIC`), whatever the existing asset's
//   quote currency. A trade without an asset ID whose metadata isn't enough to skip resolution (no
//   valid quote currency, or an equity with neither an exchange nor a known suffix:
//   `reviewed_metadata_is_sufficient`) goes through the resolver instead: its symbol rewritten as
//   Yahoo's share class (`ABC-A` is `ABC.A`), looked up locally, and on a miss searched for at a
//   provider; and a trade still without a quote currency or an asset to take one from asks a
//   provider for it (`fetch_provider_quote_ccy`). Both provider requests are recorded in
//   `providerRequests` (no call the add-on makes should ever need one). A blank currency on a row
//   that ends without one is an error. `isDraft`, `forceImport`, `isExternal`, `metadata` and
//   `comment` are echoed. Rows whose record ID is stored are flagged duplicates; tests can mark
//   rows invalid or tamper;
// - `import([])` resolves with `success: false` ("Account is required for all activities."); a row
//   with `isDraft: true` is stored DRAFT; `forceImport: true` skips the duplicate check; decimal
//   strings are stored as given less any sign; a row for an account that doesn't exist rejects the
//   call; new trades create their asset; tests can make it reject or come back short;
// - an import that inserts rows recalculates the account's holdings, then fires `onUpdateComplete`;
//   `getHoldings` reads that calculation as of today in Wealthfolio's zone (UTC when the setting is
//   ""): only POSTED rows dated today or earlier count, closed positions and a zero cash balance
//   aren't listed, and floats are returned; with nothing calculated yet, it rejects as pending only
//   when the account has an effective activity (POSTED, dated today or earlier), and otherwise has
//   none; tests can hold the recalculation or its event back, or make the read reject as pending;
// - `checkImport` also flags a row repeating an earlier row's record ID in the same submission
//   (`_duplicate` and `duplicateOfLineNumber`, the earlier row's 1-based line), and `import` skips
//   such a row as a duplicate unless forced; `import` checks a trade's amount against quantity ×
//   unit price × the asset's contract multiplier (its `metadata.contractMultiplier` as rust_decimal
//   reads it, 1 by default) and stores it flagged `needsReview` when it's more than half a paisa off;
//   a trade goes on the asset its instrument finds (the upper-cased key, then a case-insensitive
//   match; 3.13.1's fallback to a sent asset ID still naming the row's identity, symbol, exchange
//   and type, never applies here, the lookup finding any such asset itself), and a new asset is
//   made under its canonical identity (an equity's symbol and exchange in capitals); a blank
//   account currency is the base currency's, USD the last fallback;
//   every row is prepared before duplicates are set apart (`apply_import_writer_policy`): its asset
//   found or made, an inactive one made active again, an FX asset for a row's currency other than
//   the account's (cash rows too) or an asset's quote currency other than both, and a quote from
//   each trade on a manually priced asset (`quoteMode: "MANUAL"`, into `quotes`), all of which stay
//   whatever happens next; `fxWrites` says which call made each FX asset;
// - `createMode: "late"`: `create` throws as the client gives up, and the account lands at
//   `landCreates()`;
// - `searchTicker` answers existing assets first (FX pairs left out), as 3.13.1's
//   search_symbol_with_currency does: the repository's lookup of the query (a SQLite `LIKE` on the
//   display code, symbol and name, the query's own `%` and `_` acting as wildcards, ordered by
//   display code, a NULL one first, the first 50); then, when the query's local identity differs
//   from it (trimmed, a `.NS` or `.BO` suffix split off, Yahoo's share class `ABC-A` read as
//   `ABC.A`), the same lookup of that symbol, its own first 50, keeping assets with exactly that
//   symbol and exchange; then provider aliases equal to the query; then a table of made-up provider
//   results (none while `searchFails`), sorted by score, highest first, as 3.13.1 sorts them. A
//   provider result whose instrument key is an existing asset's is replaced by that asset's own
//   summary (its stored type, so an ETF reads EQUITY; its symbol suffixed when its display code is
//   its symbol, else the display code; the registry's exchange name), and one with an existing
//   result's exact symbol and exchange is left out. `getProfile` returns the display code as stored
//   and rejects an unknown ID: with `code: "not_found"` on the web build, and `code:
//   "internal_error"` on desktop, where 3.13.1's Tauri commands turn every error into text (the
//   default);
// - `checkImport` and `import` decode the whole request first, as 3.13.1's commands do
//   (decodeRequest): a row of the wrong shape, a field of the wrong type or a decimal no decimal
//   reads refuses the whole call before anything is done; decimals are read as rust_decimal reads
//   them (scientific notation included) and stored at their own scale;
// - holdings floats are what rust_decimal 1.43.0's Decimal-to-f64 conversion gives (`rustDecimalF64`);
// - storage refuses a key outside `[A-Za-z0-9_.:-]{1,128}` and a write whose {addon_id, key, value}
//   payload is over 250,000 bytes; a missing key reads null and deletes quietly; the timezone
//   setting starts as "" (unset, which means UTC).
//
// Every call goes through `hooks` before and after it takes effect, so a test can crash (throw) or
// change any state between any two calls. Results are copies: nothing the caller does to them
// reaches the fake's state. `restart()` drops event listeners, as a page reload does. FakeLockManager
// is a Web Locks stand-in two sessions (two KeyedQueues, as two tabs) can share.

import { ADDON_ID, STORAGE_PAYLOAD_LIMIT, canonicalSeconds, effectiveTimezone, floorMs, instantSeconds, localDateOf, storagePayloadBytes } from "../core/index.ts";
import { Fraction } from "../core/fraction.ts";
import { Decimal } from "../wealthspectrum/decimal.ts";
import { type RustDecimal, effectiveContractMultiplier, rustDecimalF64, rustDecimalFromStr } from "./rust-decimal.ts";
import { checkedSymbol, createdSymbol, rustTrim, shareClassSymbol } from "./identity.ts";
import type {
  CheckedRow, HostAccount, HostActivity, HostAsset, HostHolding, HostPort, ImportResult, ImportRow, NewAccount, SearchResult,
} from "./port.ts";

export type CallName = keyof HostPort;

export interface CallEvent {
  name: CallName;
  /** 1-based: the how-many-th call this is. */
  index: number;
  phase: "before" | "after";
  args: readonly unknown[];
  result?: unknown;
}

/** Runs before and after every call; throwing stops the caller there (a crash or a failed call). */
export type Hook = (e: CallEvent) => void | Promise<void>;

export interface FakeAsset {
  id: string;
  symbol: string;
  exchangeMic: string;
  quoteCcy: string;
  instrumentType: string;
  name?: string;
  providerConfig?: HostAsset["providerConfig"];
  /**
   * The ticker it's shown with (3.13.1's `display_code`): the symbol when absent, as `import` makes an
   * asset (build_asset_spec sets it to the symbol); `null` for a NULL column (an asset made another way).
   */
  displayCode?: string | null;
  /** The asset's metadata as 3.13.1 stores it (`contractMultiplier` among it). */
  metadata?: Record<string, unknown>;
  /** Provider symbols the asset is known by (3.13.1's provider aliases), matched exactly by search. */
  aliases?: string[];
  /** "MANUAL": every trade's price is written into its quotes (`quotes`), as 3.13.1 does. Default MARKET. */
  quoteMode?: "MARKET" | "MANUAL";
  /** False: deactivated; an import of a row on it makes it active again, as 3.13.1 does. Default active. */
  isActive?: boolean;
}

/** An FX asset Wealthfolio made (3.13.1's `ensure_fx_pairs` or `register_currency_pair`), and which call made it. */
export interface FxWrite {
  by: "import" | "createAccount";
  from: string;
  to: string;
}

/** A request `checkImport` would have made to a market data provider (3.13.1), recorded instead. */
export interface ProviderRequest {
  /** "symbol-search": the resolver's search after a local miss; "quote-currency": `fetch_provider_quote_ccy`. */
  kind: "symbol-search" | "quote-currency";
  /** The row's position in its call. */
  row: number;
}

/** A quote 3.13.1 wrote into a manually priced asset from a trade. */
export interface FakeQuote {
  assetId: string;
  date: string;
  price: string;
}

/** A row as Wealthfolio stores it. */
export interface FakeRow {
  id: string;
  accountId: string;
  assetId: string | null;
  activityType: string;
  subtype: string | null;
  status: string;
  date: string;
  quantity: string | null;
  unitPrice: string | null;
  amount: string | null;
  fee: string | null;
  tax: string | null;
  currency: string;
  needsReview: boolean;
  comment: string | null;
  sourceRecordId: string | null;
  sourceGroupId?: string | null;
  metadata: Record<string, unknown> | null;
  /** When it was stored (3.13.1: `Utc::now().to_rfc3339()` per row, as text): the listing's tie-break after the date, then the ID. */
  createdAt: string;
  /** Insertion order: the holdings' tie-break after the instant. */
  seq: number;
}

/** A made-up provider search result and the queries that find it. */
export interface FakeTicker {
  result: SearchResult;
  /** Exact queries (ISINs) that return it, beside a text search of its names and symbol. */
  isins?: string[];
}

export const DEFAULT_ACCOUNTING = {
  costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null, settingsJson: {},
};

const KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
const PREFIX = `addon:${ADDON_ID}:`;
const copy = <T>(v: T): T => (v === undefined ? v : structuredClone(v));
const TRADES = new Set(["BUY", "SELL"]);
/** Wealthfolio's instrument type for a provider quote type: ETFs and funds are EQUITY. */
const instrumentTypeOf = (quoteType: unknown) => (/^(STOCK|ETF|MUTUAL[_ ]?FUND|EQUITY)$/i.test(String(quoteType ?? "")) ? "EQUITY" : String(quoteType ?? "").toUpperCase());
const instrumentKey = (type: unknown, symbol: unknown, mic: unknown) => `${String(type ?? "")}:${String(symbol ?? "")}@${String(mic ?? "")}`;
/** The instrument types 3.13.1's import parses (`parse_instrument_type`); anything else is none. */
const INSTRUMENT_TYPES = new Set(["EQUITY", "CRYPTO", "FX", "OPTION", "METAL", "BOND"]);
/**
 * 3.13.1's `reviewed_metadata_is_sufficient` for a row without an asset ID: a known instrument type,
 * a quote currency of 3 to 5 letters, and then a manual quote mode, or for an equity an exchange or
 * a known exchange suffix; other types need nothing more.
 */
function sufficientMetadata(r: Record<string, unknown>): boolean {
  const type = String(r.instrumentType ?? "").trim().toUpperCase();
  if (!INSTRUMENT_TYPES.has(type)) return false;
  if (!/^[A-Za-z]{3,5}$/.test(String(r.quoteCcy ?? "").trim())) return false;
  if (String(r.quoteMode ?? "").trim().toUpperCase() === "MANUAL") return true;
  if (type !== "EQUITY") return true;
  return String(r.exchangeMic ?? "").trim() !== "" || /\.(NS|BO)$/i.test(String(r.symbol ?? "").trim());
}
/** ASCII letters in capitals, others as they are (SQLite's UPPER, and Rust's `eq_ignore_ascii_case`). */
const asciiUpper = (v: string) => v.replace(/[a-z]/g, (c) => c.toUpperCase());

/**
 * SQLite's LIKE on text already in capitals: `%` any run of characters, `_` any one, every other
 * character itself (ASCII letters compare without case, which the capitals settle).
 */
function sqliteLike(pattern: string): (value: string) => boolean {
  return (value) => {
    const chars = [...value];
    // Each cell says whether the pattern so far matches that prefix of the value.
    const matches = new Array<boolean>(chars.length + 1).fill(false);
    matches[0] = true;
    for (const token of pattern) {
      if (token === "%") {
        for (let i = 1; i <= chars.length; i++) matches[i] = matches[i] || matches[i - 1];
      } else {
        for (let i = chars.length; i > 0; i--) matches[i] = matches[i - 1] && (token === "_" || token === chars[i - 1]);
        matches[0] = false;
      }
    }
    // searchBySymbol always appends %, so accepting a matched prefix would give the same result.
    return matches[chars.length];
  };
}

/** The display code as stored: the symbol when the fake gives none (import's own), null for NULL. */
const displayCodeOf = (a: FakeAsset): string | null => (a.displayCode === undefined ? a.symbol : a.displayCode);

/** The exchanges 3.13.1's registry names, with their Yahoo suffix (the ones the add-on meets). */
const EXCHANGES: Record<string, { name: string; suffix: string }> = { XNSE: { name: "NSE", suffix: ".NS" }, XBOM: { name: "BSE", suffix: ".BO" } };

/** An asset the search lists: not an FX pair (3.13.1 leaves FX and alternative assets out). */
const searchable = (a: FakeAsset) => a.instrumentType !== "FX";

/**
 * 3.13.1's local_search_identity: a known exchange suffix split off (`.NS`, `.BO`, either case), and
 * Yahoo's single-letter share class read as a dot (yahoo_equity_provider_symbol_to_canonical).
 */
function localSearchIdentity(trimmed: string): { symbol: string; mic?: string } {
  const m = /^(.+)\.(NS|BO)$/i.exec(trimmed);
  const base = m ? m[1] : trimmed;
  const mic = m ? (m[2].toUpperCase() === "NS" ? "XNSE" : "XBOM") : undefined;
  return { symbol: shareClassSymbol(base), ...(mic ? { mic } : {}) };
}

/**
 * An existing asset as 3.13.1's search lists it (asset_to_quote_summary): an equity whose stored
 * display (its display code, else its symbol) is its symbol (trimmed, ignoring ASCII case) shows the
 * symbol with its exchange's suffix; any other shows that display as stored. The exchange's name
 * comes from the registry ("" when unknown); the names are the asset's, else the display.
 */
function localResult(a: FakeAsset): SearchResult {
  const display = displayCodeOf(a) ?? a.symbol;
  const exchange = EXCHANGES[a.exchangeMic];
  const suffixed = a.instrumentType === "EQUITY" && exchange !== undefined && asciiUpper(rustTrim(display)) === asciiUpper(a.symbol);
  return {
    symbol: suffixed ? `${rustTrim(a.symbol)}${exchange.suffix}` : display, canonicalSymbol: a.symbol, canonicalExchangeMic: a.exchangeMic,
    exchangeMic: a.exchangeMic, exchange: exchange?.name ?? "", ...(exchange ? { exchangeName: exchange.name } : {}), currency: a.quoteCcy, quoteType: a.instrumentType,
    shortName: a.name ?? display, longName: a.name ?? display, isExisting: true, existingAssetId: a.id, score: 100, quoteMode: a.quoteMode ?? "MARKET",
  };
}

/** The decimal fields of 3.13.1's ActivityImport (`deserialize_option_decimal`). */
const DECIMAL_FIELDS = ["quantity", "unitPrice", "amount", "fee", "tax", "fxRate"] as const;
type DecimalField = (typeof DECIMAL_FIELDS)[number];
/** Its required text fields, and the optional ones (`Option<String>`): null or absent is none. */
const REQUIRED_TEXT = ["date", "symbol", "activityType", "currency"] as const;
const OPTIONAL_TEXT = ["id", "accountId", "accountName", "assetId", "subtype", "comment", "sourceRecordId", "sourceSystem", "exchangeMic", "quoteCcy", "instrumentType", "quoteMode", "symbolName", "isin"] as const;

/** A row of a request as 3.13.1 decodes it: the row as sent, and each decimal as rust_decimal reads it (null when absent). */
interface DecodedRow {
  row: Record<string, unknown>;
  decimals: Record<DecimalField, RustDecimal | null>;
}

/** The request failed to decode: 3.13.1 refuses the whole call before its command runs. */
const invalidRequest = (what: string) => new Error(`invalid args \`activities\`: ${what}`);

/**
 * A decimal as `deserialize_option_decimal` reads it: absent or null is none; text trimmed by Rust's
 * rule, blank text none, else `Decimal::from_str` (scientific notation included, read losslessly as
 * far as it can be: rust_decimal's own fallback); a JSON number by its text (an integer's digits, a
 * float's shortest form; NaN and the infinities reach the host as null); anything else refuses.
 */
function decodeDecimal(v: unknown): RustDecimal | null {
  if (v === undefined || v === null) return null;
  let text: string;
  if (typeof v === "string") {
    text = rustTrim(v);
    if (text === "") return null;
  } else if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    text = Number.isInteger(v) && Math.abs(v) < 2 ** 64 ? BigInt(v).toString() : String(v);
  } else throw invalidRequest("data did not match any variant of untagged enum DecimalInput");
  const d = rustDecimalFromStr(text);
  if (d === "error") throw new Error(`Invalid decimal value '${text}'`);
  return d;
}

/** A decimal's digits at its own scale, without its sign: how Wealthfolio stores one. */
export function decimalText(d: RustDecimal): string {
  const digits = d.mantissa.toString().padStart(d.scale + 1, "0");
  return d.scale === 0 ? digits : `${digits.slice(0, digits.length - d.scale)}.${digits.slice(digits.length - d.scale)}`;
}

/**
 * The whole request decoded as 3.13.1's commands take it (`Vec<ActivityImport>`, camelCase), before
 * anything runs: every row an object; `date`, `symbol`, `activityType` and `currency` text;
 * `isDraft` and `isValid` booleans; `forceImport` a boolean when present (absent is false; null
 * refuses); `isExternal` a boolean or null; the optional text fields text or null; `lineNumber` a
 * whole number or null; `metadata` an object or null; each decimal as decodeDecimal reads it. Any
 * failure refuses the whole call, with nothing done (types are checked before any value is read).
 */
function decodeRequest(rows: unknown): DecodedRow[] {
  if (!Array.isArray(rows)) throw invalidRequest("invalid type: expected a sequence");
  const typed = rows.map((r, i) => {
    if (typeof r !== "object" || r === null || Array.isArray(r)) throw invalidRequest(`row ${i}: invalid type: expected struct ActivityImport`);
    const row = r as Record<string, unknown>;
    for (const k of REQUIRED_TEXT) if (typeof row[k] !== "string") throw invalidRequest(`row ${i}: ${k in row ? "invalid type" : "missing field"} \`${k}\``);
    for (const k of ["isDraft", "isValid"] as const) if (typeof row[k] !== "boolean") throw invalidRequest(`row ${i}: ${k in row ? "invalid type" : "missing field"} \`${k}\``);
    if ("forceImport" in row && typeof row.forceImport !== "boolean") throw invalidRequest(`row ${i}: invalid type \`forceImport\``);
    if (row.isExternal !== undefined && row.isExternal !== null && typeof row.isExternal !== "boolean") throw invalidRequest(`row ${i}: invalid type \`isExternal\``);
    for (const k of OPTIONAL_TEXT) if (row[k] !== undefined && row[k] !== null && typeof row[k] !== "string") throw invalidRequest(`row ${i}: invalid type \`${k}\``);
    if (row.lineNumber !== undefined && row.lineNumber !== null && !Number.isInteger(row.lineNumber)) throw invalidRequest(`row ${i}: invalid type \`lineNumber\``);
    if (row.metadata !== undefined && row.metadata !== null && (typeof row.metadata !== "object" || Array.isArray(row.metadata))) throw invalidRequest(`row ${i}: invalid type \`metadata\``);
    for (const k of DECIMAL_FIELDS) {
      const v = row[k];
      if (v !== undefined && v !== null && typeof v !== "string" && typeof v !== "number") throw invalidRequest(`row ${i}: data did not match any variant of untagged enum DecimalInput`);
    }
    return row;
  });
  return typed.map((row) => ({ row, decimals: Object.fromEntries(DECIMAL_FIELDS.map((k) => [k, decodeDecimal(row[k])])) as Record<DecimalField, RustDecimal | null> }));
}

export class FakeHost implements HostPort {
  /** Wealthfolio's timezone setting: "" on a fresh install. */
  timezoneSetting: string | undefined = "";
  /** The host's clock, for its "today" (holdings are read as of today in its zone). */
  now: () => number = () => Date.now();
  accounts: (HostAccount & { isDefault?: boolean })[] = [];
  rows: FakeRow[] = [];
  assets: FakeAsset[] = [];
  storage = new Map<string, string>();
  tickers: FakeTicker[] = [];
  hooks: Hook[] = [];
  /** Every call made, in order. */
  calls: CallName[] = [];
  /** Record IDs (as sent) `checkImport` marks invalid. */
  invalid = new Set<string>();
  /** Changes `checkImport`'s result before it's returned. */
  tamperCheck?: (rows: CheckedRow[]) => CheckedRow[];
  /**
   * "reject": `import` throws; "short": it stores all but the last new row and says so; "late": the
   * client gives up (`import` throws, as 3.13.1's does after its 300 s), but the command goes on:
   * its rows are kept, to land when the test calls `land()` (or never, after `abandon()`).
   */
  importMode: "normal" | "reject" | "short" | "late" = "normal";
  deleteMode: "normal" | "reject" | "lost" | "partial" | "short" = "normal";
  /** Imports the client gave up on that haven't landed yet. */
  late: ImportRow[][] = [];
  /** "late": `create` throws as the client gives up, and the account lands at `landCreates()`; "reject": it fails, no account made. */
  createMode: "normal" | "late" | "reject" = "normal";
  /** Creates the client gave up on that haven't landed yet. */
  lateCreates: NewAccount[] = [];
  /** Quotes written into manually priced assets from trades (3.13.1, for MANUAL assets only). */
  quotes: FakeQuote[] = [];
  /** Requests `checkImport` would have sent to a market data provider (none is expected of the add-on). */
  providerRequests: ProviderRequest[] = [];
  /** FX assets made, by the call that made them. */
  fxWrites: FxWrite[] = [];
  /** Wealthfolio's base currency setting. */
  baseCurrency = "INR";
  /** An import that inserts rows recalculates the holdings; false leaves them as they were. */
  autoRecalculate = true;
  /** After a recalculation, `onUpdateComplete` fires; false: it never does. */
  emitEvents = true;
  /** Fire `onUpdateError` after each import that inserts rows. */
  failRecalculation = false;
  /** `getHoldings` rejects as pending (a recalculation is required). */
  holdingsPending = false;
  /** Which build's errors: "web" keeps 3.13.1's error codes (`not_found`); "desktop" turns every one into `internal_error`. */
  build: "desktop" | "web" = "desktop";
  /** The search provider fails: only existing assets are found. */
  searchFails = false;

  private seq = 0;
  private ids = new Map<string, number>();
  private complete: (() => void)[] = [];
  private error: (() => void)[] = [];
  /** Each account's rows as its last recalculation saw them. */
  private calculated = new Map<string, FakeRow[]>();

  // -------------------------------------------------------------------------------------------------
  // Test helpers (not calls)

  /** A row's creation time as 3.13.1 writes it (RFC 3339, UTC as +00:00), from the fake's clock. */
  private createdAt(): string {
    return new Date(this.now()).toISOString().replace(/Z$/, "+00:00");
  }

  /** IDs numbered per kind, so an asset's ID doesn't depend on how many rows were checked first. */
  newId(kind: string): string {
    const n = (this.ids.get(kind) ?? 0) + 1;
    this.ids.set(kind, n);
    return `${kind}-${String(n).padStart(4, "0")}`;
  }

  addAccount(over: Partial<HostAccount> = {}): HostAccount & { isDefault?: boolean } {
    const a = {
      id: this.newId("acct"), name: "Made-up", accountType: "SECURITIES", currency: "INR", isActive: true, isArchived: false,
      trackingMode: "TRANSACTIONS", isDefault: false, meta: JSON.stringify({ accounting: DEFAULT_ACCOUNTING }), ...over,
    };
    this.accounts.push(a);
    return a;
  }

  addAsset(over: Partial<FakeAsset> & Pick<FakeAsset, "symbol">): FakeAsset {
    const a: FakeAsset = { id: this.newId("asset"), exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", ...over };
    this.assets.push(a);
    return a;
  }

  /**
   * Deletes an asset as 3.13.1 does: refused while any activity is on it (its repository counts
   * them first). `force` is a delete that skips that guard (as a sync might): every activity on it
   * keeps no asset (`ON DELETE SET NULL`).
   */
  deleteAsset(assetId: string, force = false): void {
    if (!force && this.rows.some((r) => r.assetId === assetId)) throw new Error("Cannot delete asset: it has existing activities");
    this.assets = this.assets.filter((a) => a.id !== assetId);
    for (const r of this.rows) if (r.assetId === assetId) r.assetId = null;
  }

  /** A row not from this add-on (a manual activity). */
  addForeignRow(accountId: string, over: Partial<FakeRow> = {}): FakeRow {
    const r: FakeRow = {
      id: this.newId("row"), accountId, assetId: null, activityType: "DEPOSIT", subtype: null, status: "POSTED", date: "2026-11-10T03:30:00+00:00",
      quantity: null, unitPrice: null, amount: "100", fee: "0", tax: "0", currency: "INR", needsReview: false, comment: null,
      sourceRecordId: null, metadata: null, createdAt: this.createdAt(), seq: ++this.seq, ...over,
    };
    this.rows.push(r);
    return r;
  }

  /** The account's rows of this add-on, by record ID as sent. */
  addonRows(accountId: string): FakeRow[] {
    return this.rows.filter((r) => r.accountId === accountId && r.sourceRecordId?.startsWith(PREFIX));
  }

  emitComplete(): void {
    for (const h of [...this.complete]) h();
  }

  emitError(): void {
    for (const h of [...this.error]) h();
  }

  /** How many portfolio-event handlers are subscribed now. */
  subscribers(): number {
    return this.complete.length + this.error.length;
  }

  /**
   * The host as it is now, in a new fake of its own (for a test's reference run started at this
   * point): every piece of state copied; no hooks, no calls, no listeners.
   */
  fork(): FakeHost {
    const f = new FakeHost();
    const data = {
      timezoneSetting: this.timezoneSetting, accounts: this.accounts, rows: this.rows, assets: this.assets, storage: this.storage, tickers: this.tickers,
      invalid: this.invalid, importMode: this.importMode, deleteMode: this.deleteMode, late: this.late, createMode: this.createMode, lateCreates: this.lateCreates, quotes: this.quotes,
      autoRecalculate: this.autoRecalculate, emitEvents: this.emitEvents, failRecalculation: this.failRecalculation, holdingsPending: this.holdingsPending,
      build: this.build, searchFails: this.searchFails, seq: this.seq, ids: this.ids, calculated: this.calculated, providerRequests: this.providerRequests,
      fxWrites: this.fxWrites, baseCurrency: this.baseCurrency,
    };
    Object.assign(f, structuredClone(data), { now: this.now, tamperCheck: this.tamperCheck });
    return f;
  }

  /** An FX asset for a currency pair, made once (3.13.1's `ensure_fx_pairs`). */
  private ensureFx(from: string, to: string, by: FxWrite["by"]): void {
    if (this.assets.some((a) => a.instrumentType === "FX" && a.symbol === from && a.quoteCcy === to)) return;
    this.addAsset({ symbol: from, quoteCcy: to, instrumentType: "FX", exchangeMic: "", name: `${from}/${to}` });
    this.fxWrites.push({ by, from, to });
  }

  /** A page reload: every event listener is gone. */
  restart(): void {
    this.complete = [];
    this.error = [];
  }

  /** Wealthfolio's recalculation of the account: its holdings now reflect the stored rows. */
  recalculate(accountId: string): void {
    this.calculated.set(accountId, copy(this.rows.filter((r) => r.accountId === accountId)));
  }

  /** Whatever the host could see of the fake's state, as text (for "nothing changed" assertions). */
  snapshot(): string {
    return JSON.stringify({
      timezone: this.timezoneSetting ?? null, accounts: this.accounts, rows: this.rows, assets: this.assets,
      storage: [...this.storage.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
    });
  }

  // -------------------------------------------------------------------------------------------------
  // The calls

  private async around<T>(name: CallName, args: readonly unknown[], body: () => T | Promise<T>): Promise<T> {
    this.calls.push(name);
    const index = this.calls.length;
    for (const h of [...this.hooks]) await h({ name, index, phase: "before", args });
    // The reply is copied as it's given, before anything yields: a change to the host's state after
    // the call (a hook's, as another tab's would be, or the caller's own before it awaits the reply)
    // can't reach back into a reply already given; a hook that means to tamper with the reply itself
    // changes this copy. An unsubscribe function is returned as it is.
    const given = (r: T): T => (typeof r === "function" ? r : copy(r));
    const raw = body();
    const result = raw instanceof Promise ? given(await raw) : await given(raw);
    for (const h of [...this.hooks]) await h({ name, index, phase: "after", args, result });
    return result;
  }

  listAccounts(): Promise<HostAccount[]> {
    return this.around("listAccounts", [], () => this.accounts);
  }

  createAccount(payload: NewAccount): Promise<HostAccount> {
    return this.around("createAccount", [payload], () => {
      // 3.13.1 (accounts_service.rs, create_account): an account in another currency than the base
      // has its pair registered first, an FX asset that stays whatever happens to the create.
      if (payload.currency !== this.baseCurrency) this.ensureFx(payload.currency, this.baseCurrency, "createAccount");
      if (this.createMode === "reject") throw new Error("Failed to create account");
      if (this.createMode === "late") {
        // The client gives up (60 s, 3.13.1's interactive budget); the command lands later.
        this.lateCreates.push({ ...payload });
        throw new Error("Command create_account timed out");
      }
      return this.storeCreated(payload);
    });
  }

  /**
   * A create's command storing the account, now or late: 3.13.1 emits the account change after
   * storing it, and the portfolio's completion follows (the spike recorded it).
   */
  private storeCreated(payload: NewAccount): HostAccount {
    const a = this.addAccount({ ...payload });
    queueMicrotask(() => {
      if (this.emitEvents) this.emitComplete();
    });
    return a;
  }

  listActivities(accountId: string): Promise<HostActivity[]> {
    return this.around("listActivities", [accountId], () => {
      const visible = new Set(this.accounts.filter((a) => !a.isArchived).map((a) => a.id));
      // Newest first, as 3.13.1's repository orders them (repository.rs: activity date, creation
      // time, ID, each descending, as text). Rows stored in one call share the fake's clock time, so
      // their IDs decide.
      const desc = (x: string, y: string) => (x === y ? 0 : x < y ? 1 : -1);
      return this.rows
        .filter((r) => visible.has(r.accountId) && (accountId === "" || r.accountId === accountId))
        .sort((a, b) => desc(a.date, b.date) || desc(a.createdAt, b.createdAt) || desc(a.id, b.id))
        .map(({ seq: _, ...r }) => ({ ...r, assetId: r.assetId ?? "" }) as HostActivity);
    });
  }

  deleteActivities(deleteIds: string[]): Promise<{ deleted: { id: string }[]; errors: unknown[] }> {
    return this.around("deleteActivities", [deleteIds], () => {
      if (this.deleteMode === "reject") throw new Error("delete refused");
      const ids = new Set(this.deleteMode === "partial" || this.deleteMode === "short" ? deleteIds.slice(0, -1) : deleteIds);
      const groups = new Set(this.rows.filter((row) => ids.has(row.id) && row.sourceGroupId != null).map((row) => row.sourceGroupId));
      for (const row of this.rows) if (groups.has(row.sourceGroupId)) ids.add(row.id);
      const deleted = this.rows.filter((row) => ids.has(row.id));
      this.rows = this.rows.filter((row) => !ids.has(row.id));
      if (this.autoRecalculate) for (const id of new Set(deleted.map((row) => row.accountId))) this.recalculate(id);
      if (this.deleteMode === "lost") throw new Error("delete reply lost");
      return { deleted, errors: this.deleteMode === "partial" ? [{ id: deleteIds.at(-1), action: "delete" }] : [] };
    });
  }

  checkImport(rows: readonly ImportRow[]): Promise<CheckedRow[]> {
    return this.around("checkImport", [rows], () => {
      // The whole request is decoded first: a row that doesn't decode refuses the call, nothing done.
      const decoded = decodeRequest(rows);
      const first = new Map<string, number>();
      const out = decoded.map((d, i) => {
        const r = d.row as unknown as ImportRow;
        const c = this.checkRow(d, i);
        // A record ID an earlier row of this submission (same account) has: a duplicate of that line,
        // unless the row is already stored (that marker wins).
        const key = `${r.accountId}\u0000${String(r.sourceRecordId ?? "").trim()}`;
        const line = first.get(key);
        if (line === undefined) first.set(key, i + 1);
        else if (c.duplicateOfId === undefined) {
          c.warnings = { _duplicate: [`Duplicate of line ${line} in this import batch`] };
          (c as Record<string, unknown>).duplicateOfLineNumber = line;
        }
        return c;
      });
      return this.tamperCheck ? this.tamperCheck(out) : out;
    });
  }

  importActivities(rows: readonly ImportRow[]): Promise<ImportResult> {
    return this.around("importActivities", [rows], () => {
      // A request that doesn't decode is refused before the command runs, late or not.
      const decoded = decodeRequest(rows);
      if (this.importMode === "late" && rows.length > 0) {
        this.late.push(copy([...rows]));
        throw new Error("Command import_activities timed out");
      }
      return this.doImport(decoded);
    });
  }

  /** The creates the client gave up on land now. */
  landCreates(): void {
    const pending = this.lateCreates;
    this.lateCreates = [];
    for (const payload of pending) this.storeCreated(payload);
  }

  /**
   * The imports the client gave up on land now, in order (their rows stored, their events fired),
   * each on its own: one that fails (its account gone, say) doesn't stop the rest, and the failures
   * are thrown after they've all run.
   */
  land(): void {
    const pending = this.late;
    this.late = [];
    const failures: unknown[] = [];
    for (const rows of pending) {
      try {
        this.doImport(decodeRequest(rows));
      } catch (e) {
        failures.push(e);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw Object.assign(new Error("late imports failed"), { failures });
  }

  /** The imports the client gave up on never land. */
  abandon(): void {
    this.late = [];
  }

  holdings(accountId: string): Promise<HostHolding[]> {
    return this.around("holdings", [accountId], () => {
      // 3.13.1 (holdings_read.rs, `require_complete`): an account with nothing calculated yet is
      // withheld (HoldingsPending, CALCULATION_REQUIRED); one pending with a calculation shows that.
      // An account with nothing to calculate (no snapshot, no effective activity, no open lot) has
      // no holdings: an empty list, not a pending one.
      if (this.holdingsPending) throw new Error("HoldingsPending");
      const calculated = this.calculated.get(accountId);
      if (calculated === undefined) {
        // An effective activity (holdings_read.rs, `has_effective_activities`): POSTED and dated
        // today or earlier in Wealthfolio's zone. A future-dated one alone leaves nothing to calculate.
        const zone = effectiveTimezone(this.timezoneSetting);
        const today = localDateOf(this.now(), zone);
        const effective = this.rows.some((r) => r.accountId === accountId && r.status === "POSTED" && localDateOf(floorMs(instantSeconds(r.date)!), zone) <= today);
        if (!effective) return [];
        throw new Error("HoldingsPending");
      }
      return this.computeHoldings(calculated);
    });
  }

  onUpdateComplete(handler: () => void): Promise<() => void> {
    return this.around("onUpdateComplete", [], () => {
      this.complete.push(handler);
      return () => {
        this.complete = this.complete.filter((h) => h !== handler);
      };
    });
  }

  onUpdateError(handler: () => void): Promise<() => void> {
    return this.around("onUpdateError", [], () => {
      this.error.push(handler);
      return () => {
        this.error = this.error.filter((h) => h !== handler);
      };
    });
  }

  async loadExchangeTable(): ReturnType<NonNullable<HostPort["loadExchangeTable"]>> {
    return (await import("./exchange-listings.json", { with: { type: "json" } })).default;
  }

  searchTicker(query: string): Promise<SearchResult[]> {
    return this.around("searchTicker", [query], () => {
      // 3.13.1's search_symbol_with_currency (quotes/service.rs): existing assets first, from up to
      // four passes, then the provider's results.
      const existing: SearchResult[] = [];
      const seen = new Set<string>();
      const addLocal = (a: FakeAsset) => {
        if (seen.has(a.id) || !searchable(a)) return;
        seen.add(a.id);
        existing.push(localResult(a));
      };
      // 1. The repository's lookup of the query as given (search_by_symbol, the first 50).
      for (const a of this.searchBySymbol(query)) addLocal(a);
      // 2. The query's local identity (local_search_identity): trimmed, a known exchange suffix split
      //    off, and Yahoo's share class read as a dot (`EXIND-A.NS` is EXIND.A on XNSE). Looked up
      //    again (its own first 50) when that changed the symbol or named an exchange, keeping the
      //    assets with exactly that symbol (ignoring ASCII case) and, given a suffix, that exchange.
      const trimmed = rustTrim(query);
      const identity = localSearchIdentity(trimmed);
      // 3.13.1's own condition, both halves (Equivalent mutant, step 8 sweep F5: a split-off suffix
      // always changes the symbol too, so the second half never decides alone).
      if (asciiUpper(identity.symbol) !== asciiUpper(trimmed) || identity.mic !== undefined) {
        for (const a of this.searchBySymbol(identity.symbol)) {
          if (asciiUpper(a.symbol) === asciiUpper(identity.symbol) && (identity.mic === undefined || a.exchangeMic === identity.mic)) addLocal(a);
        }
      }
      // 3. A provider alias equal to the trimmed query, ignoring ASCII case (no cap).
      for (const a of this.assets) if (trimmed !== "" && (a.aliases ?? []).some((x) => asciiUpper(x) === asciiUpper(trimmed))) addLocal(a);
      // 4. The provider's results; one whose instrument key is an existing asset's is that asset.
      const q = trimmed.toUpperCase();
      const provider: SearchResult[] = [];
      for (const t of this.searchFails ? [] : this.tickers) {
        if (!(t.isins?.includes(q) || [t.result.symbol, t.result.shortName, t.result.longName].some((x) => (x ?? "").toUpperCase().includes(q)))) continue;
        const key = instrumentKey(instrumentTypeOf(t.result.quoteType), t.result.canonicalSymbol, t.result.canonicalExchangeMic);
        const asset = this.assets.find((a) => instrumentKey(a.instrumentType, a.symbol, a.exchangeMic) === key);
        if (asset && searchable(asset)) addLocal(asset);
        else provider.push(t.result);
      }
      // A provider result with an existing result's exact symbol and exchange is left out.
      const kept = provider.filter((p) => !existing.some((e) => e.symbol === p.symbol && e.exchangeMic === p.exchangeMic));
      // 3.13.1: existing first, then by score, highest first (a stable sort).
      const score = (r: SearchResult) => (typeof r.score === "number" ? r.score : 0);
      return [...existing, ...kept].sort((a, b) => Number(b.isExisting === true) - Number(a.isExisting === true) || score(b) - score(a));
    });
  }

  /**
   * 3.13.1's search_by_symbol (storage-sqlite assets repository): `UPPER(display_code) LIKE p OR
   * UPPER(instrument_symbol) LIKE p OR UPPER(name) LIKE p` with p = `%` + the query in capitals
   * (Unicode's rule, untrimmed) + `%`, its own `%` and `_` left as wildcards (only `'` is escaped);
   * SQLite folds ASCII letters only. Ordered by display code, a NULL one first, the first 50.
   */
  private searchBySymbol(query: string): FakeAsset[] {
    const like = sqliteLike(`%${query.toUpperCase()}%`);
    const code = (a: FakeAsset) => displayCodeOf(a);
    const order = (x: FakeAsset, y: FakeAsset) => {
      const a = code(x);
      const b = code(y);
      if (a === null || b === null) return a === b ? 0 : a === null ? -1 : 1;
      return a < b ? -1 : a > b ? 1 : 0;
    };
    return this.assets.filter((a) => [code(a), a.symbol, a.name].some((x) => typeof x === "string" && like(asciiUpper(x))))
      .sort(order)
      .slice(0, 50);
  }

  assetProfile(assetId: string): Promise<HostAsset> {
    return this.around("assetProfile", [assetId], () => {
      const a = this.assets.find((x) => x.id === assetId);
      if (!a) throw Object.assign(new Error("Record not found"), { code: this.build === "web" ? "not_found" : "internal_error" });
      return {
        id: a.id, kind: "INVESTMENT", name: a.name ?? null, displayCode: displayCodeOf(a), instrumentSymbol: a.symbol, instrumentExchangeMic: a.exchangeMic,
        instrumentKey: instrumentKey(a.instrumentType, a.symbol, a.exchangeMic), quoteCcy: a.quoteCcy, instrumentType: a.instrumentType, quoteMode: a.quoteMode ?? "MARKET",
        metadata: a.metadata ?? null, providerConfig: a.providerConfig ?? null,
      } as HostAsset;
    });
  }

  timezone(): Promise<string | undefined> {
    return this.around("timezone", [], () => this.timezoneSetting);
  }

  storageGet(key: string): Promise<string | null> {
    return this.around("storageGet", [key], () => {
      if (!KEY.test(key)) throw new Error("invalid storage key");
      return this.storage.get(key) ?? null;
    });
  }

  storageSet(key: string, value: string): Promise<void> {
    return this.around("storageSet", [key, value], () => {
      if (!KEY.test(key)) throw new Error("invalid storage key");
      if (typeof value !== "string") throw new Error("storage values are strings");
      if (storagePayloadBytes(key, value) > STORAGE_PAYLOAD_LIMIT) throw new Error("storage value too large");
      this.storage.set(key, value);
    });
  }

  storageDelete(key: string): Promise<void> {
    return this.around("storageDelete", [key], () => {
      if (!KEY.test(key)) throw new Error("invalid storage key");
      this.storage.delete(key);
    });
  }

  // -------------------------------------------------------------------------------------------------
  // Wealthfolio's behaviour

  /**
   * The existing asset `import` puts a trade on (3.13.1, build_asset_spec): what the instrument finds
   * (find_existing_asset_id, assetByKey). 3.13.1 falls back to a sent asset ID still naming the
   * row's identity (symbol, exchange and type: resolved_submitted_asset_id), but in this fake the
   * lookup always finds such an asset itself, so the fallback is left out.
   */
  private importAsset(r: Record<string, unknown>): FakeAsset | undefined {
    // The symbol as build_asset_spec reads it: on XNSE or XBOM, a matching suffix stripped.
    const symbol = (r.exchangeMic === "XNSE" || r.exchangeMic === "XBOM") && typeof r.symbol === "string" ? checkedSymbol(r.symbol, r.exchangeMic) : r.symbol;
    return this.assetByKey(r.instrumentType, symbol, r.exchangeMic);
  }

  /** An account's currency, or the base currency for an account without one, USD the last fallback (3.13.1's `resolve_currency`). */
  private accountCurrency(account: { currency?: unknown } | undefined): string {
    for (const c of [account?.currency, this.baseCurrency]) if (typeof c === "string" && rustTrim(c) !== "") return c;
    return "USD";
  }

  /**
   * 3.13.1's find_existing_asset_id for an equity: the instrument key with the symbol upper-cased and
   * the exchange trimmed and upper-cased, matched exactly against each asset's stored key (which
   * keeps its asset's own case); then each asset's stored symbol upper-cased against the symbol, and
   * its exchange against the exchange ignoring ASCII case, neither stored field trimmed, the type
   * equal.
   */
  private assetByKey(type: unknown, symbol: unknown, mic: unknown): FakeAsset | undefined {
    const upperSymbol = String(symbol ?? "").toUpperCase();
    const key = instrumentKey(type, upperSymbol, String(mic ?? "").trim().toUpperCase());
    const ascii = (v: unknown) => String(v ?? "").replace(/[A-Z]/g, (c) => c.toLowerCase());
    return this.assets.find((a) => instrumentKey(a.instrumentType, a.symbol, a.exchangeMic) === key)
      ?? this.assets.find((a) => a.instrumentType === type && a.symbol.toUpperCase() === upperSymbol && ascii(a.exchangeMic) === ascii(mic));
  }

  private storedId(accountId: string, sourceRecordId: unknown): FakeRow | undefined {
    if (typeof sourceRecordId !== "string" || sourceRecordId.trim() === "") return undefined;
    const id = PREFIX + sourceRecordId.trim();
    return this.rows.find((r) => r.accountId === accountId && r.sourceRecordId === id);
  }

  private checkRow(decoded: DecodedRow, row: number): CheckedRow {
    const r = decoded.row as unknown as ImportRow & { quoteMode?: string | null; symbolName?: string | null };
    // 3.13.1 reads a decimal as decodeDecimal does, and replies with the decimal's float (`to_f64`,
    // the serde-float feature), which isn't one correctly rounded conversion.
    const num = (k: DecimalField) => {
      const d = decoded.decimals[k];
      return d === null ? null : rustDecimalF64(d);
    };
    const trade = TRADES.has(r.activityType);
    const account = this.accounts.find((a) => a.id === r.accountId);
    const subtype = typeof r.subtype === "string" && r.subtype.trim() !== "" && r.subtype.toUpperCase() !== r.activityType ? r.subtype.toUpperCase() : null;
    const out: CheckedRow = {
      ...copy(r) as unknown as Record<string, unknown>,
      id: this.newId("check"), accountName: account?.name ?? null, subtype, date: String(r.date).trim(),
      symbol: trade ? r.symbol : "", exchangeMic: trade ? (r.exchangeMic ?? null) : null, quoteCcy: trade ? (r.quoteCcy ?? null) : null,
      instrumentType: trade ? (r.instrumentType ?? null) : null, quoteMode: trade ? (r.quoteMode ?? null) : null, symbolName: r.symbolName ?? null,
      quantity: num("quantity"), unitPrice: num("unitPrice"), amount: num("amount"), fee: num("fee"), tax: num("tax"),
      forceImport: (r as { forceImport?: boolean }).forceImport ?? false,
      errors: null, warnings: null, isValid: true, lineNumber: null, fxRate: null,
    };
    const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === "";
    const empty = (v: unknown) => v === undefined || v === null || v === "";
    const accountCcy = this.accountCurrency(account);
    if (trade) {
      // A sent ID as sent, a blank one too: 3.13.1 keeps and returns it so (`existing_id` is the
      // sent ID first, so a blank one is neither resolved nor looked up by instrument key). Only its
      // hydration reads the asset, by the ID trimmed with Rust's `str::trim` (U+0085 included), and
      // returns early on a blank one.
      const sentId = typeof r.assetId === "string" ? r.assetId : undefined;
      // hydrate_import_activity_from_asset_id: what the row leaves out (none), from the asset its ID
      // names, when that asset exists (a sent ID whose asset is gone hydrates nothing); a blank
      // symbol from its display code, else its symbol.
      const named = sentId === undefined || rustTrim(sentId) === "" ? undefined : this.assets.find((a) => a.id === rustTrim(sentId));
      if (named) {
        if (rustTrim(String(out.symbol ?? "")) === "") out.symbol = displayCodeOf(named) ?? named.symbol;
        if (out.symbolName === null && named.name !== undefined) out.symbolName = named.name;
        if (out.exchangeMic === null) out.exchangeMic = named.exchangeMic;
        if (out.quoteCcy === null) out.quoteCcy = named.quoteCcy;
        if (out.instrumentType === null) out.instrumentType = named.instrumentType;
        if (out.quoteMode === null) out.quoteMode = named.quoteMode ?? "MARKET";
        // A blank currency, whitespace-only by Rust's trim too, is this asset's quote currency.
        if (rustTrim(String(out.currency ?? "")) === "") out.currency = named.quoteCcy;
      }
      // The symbol as 3.13.1's check reads it (activities_service.rs: trimmed, then
      // parse_symbol_with_known_exchange): on XNSE or XBOM, a matching suffix stripped (identity.ts).
      if ((out.exchangeMic === "XNSE" || out.exchangeMic === "XBOM") && typeof out.symbol === "string") out.symbol = checkedSymbol(out.symbol, out.exchangeMic);
      // A trade without an ID: metadata enough to skip the resolver (reviewed_metadata_is_sufficient)
      // is looked up by its instrument key (find_existing_asset_id); otherwise the resolver rewrites
      // the symbol as Yahoo's share class, looks it up locally, and on a miss asks a provider.
      let resolved: FakeAsset | undefined;
      if (sentId === undefined) {
        if (sufficientMetadata(out)) resolved = this.assetByKey(out.instrumentType, out.symbol, out.exchangeMic);
        else {
          const canonical = shareClassSymbol(String(out.symbol ?? ""));
          resolved = this.assetByKey(out.instrumentType ?? "EQUITY", canonical, out.exchangeMic) ?? this.assets.find((a) => (a.aliases ?? []).includes(String(out.symbol ?? "")));
          if (!resolved) this.providerRequests.push({ kind: "symbol-search", row });
          out.symbol = resolved?.symbol ?? canonical;
        }
      }
      // A sent asset ID is kept (an unknown one too), and an existing asset's own quote mode reported
      // (one may be priced manually).
      const existingId = sentId ?? resolved?.id;
      if (existingId !== undefined) out.assetId = existingId;
      const existing = existingId === undefined ? undefined : this.assets.find((a) => a.id === existingId);
      if (existing) {
        out.symbolName = existing.name ?? null;
        if (out.quoteMode === null) out.quoteMode = existing.quoteMode ?? "MARKET";
      } else if (existingId !== undefined) {
        // An ID no asset has (a blank one included): kept as sent, named by its symbol.
        out.symbolName = out.symbol;
      }
      // A quote currency still missing: the asset's, or else a provider's (with the exchange's as a fallback).
      if (out.quoteCcy === null) {
        if (existing) out.quoteCcy = existing.quoteCcy;
        else {
          this.providerRequests.push({ kind: "quote-currency", row });
          out.quoteCcy = out.exchangeMic === "XNSE" || out.exchangeMic === "XBOM" ? "INR" : blank(out.currency) ? accountCcy : out.currency;
        }
      }
      // An empty currency (`is_empty`: whitespace isn't) is the asset's quote currency, or the
      // account's (resolve_activity_currency).
      if (empty(out.currency)) out.currency = existing && !blank(existing.quoteCcy) ? existing.quoteCcy : accountCcy;
    } else if (empty(out.currency)) out.currency = accountCcy;
    // validate_currency: a row still without a currency is an error, and so is one other than the
    // account's unless both are three letters (a whitespace-only currency, say).
    const code = (c: string) => new TextEncoder().encode(c).length === 3 && /^\p{Alphabetic}+$/u.test(c);
    if (empty(out.currency)) {
      out.isValid = false;
      out.errors = { currency: ["Activity currency is missing in the import data."] };
    } else if (out.currency !== accountCcy && (!code(accountCcy) || !code(String(out.currency)))) {
      out.isValid = false;
      out.errors = { currency: [`Invalid currency code: ${accountCcy} or ${String(out.currency)}`] };
    }
    if (!account) {
      out.isValid = false;
      out.errors = { accountId: ["Account not found"] };
    }
    if (this.invalid.has(r.sourceRecordId)) {
      out.isValid = false;
      out.errors = { symbol: ["Not a valid row"] };
    }
    const dup = this.storedId(r.accountId, r.sourceRecordId);
    if (dup) {
      out.warnings = { _duplicate: ["Duplicate activity already exists"] };
      out.duplicateOfId = dup.id;
    }
    return out;
  }

  private doImport(request: readonly DecodedRow[]): ImportResult {
    const rows = request.map((d) => d.row);
    const decimalsOf = new Map(request.map((d) => [d.row, d.decimals]));
    const failed = (errorMessage: string): ImportResult => ({
      persistedRows: [], activities: [], importRunId: "",
      summary: { total: rows.length, imported: 0, skipped: 0, duplicates: 0, assetsCreated: 0, success: false, errorMessage },
    });
    if (rows.length === 0) return failed("Account is required for all activities.");
    if (this.importMode === "reject") throw new Error("import refused");
    for (const r of rows) if (!this.accounts.some((a) => a.id === r.accountId)) throw new Error("account lookup failed");
    // Validation errors write nothing.
    for (const r of rows) {
      if (instantSeconds(String(r.date)) === undefined) return failed("Validation errors found");
      if (TRADES.has(String(r.activityType)) && (!r.quoteCcy || !r.instrumentType)) return failed("Validation errors found");
    }
    // 3.13.1's preparation (activities_service.rs, apply_import_writer_policy), on every row before
    // duplicates are set apart: each trade's asset found (the instrument first, a sent ID after) or
    // made, an inactive one made active again; an FX asset for each row's currency other than the
    // account's, cash rows included, and for an asset's quote currency other than both; a quote from
    // each trade on a manually priced asset. All stay, even when no row lands.
    let assetsCreated = 0;
    const assetOf = new Map<Record<string, unknown>, FakeAsset>();
    // 3.13.1 keeps one asset spec per key, the asset found's ID or else the new asset's instrument
    // key (`{TYPE}:{SYMBOL}@{MIC}`, the symbol as parsed, in capitals), and gives every trade of a
    // key that spec's asset (activities_service.rs, the dedupe before ensure_assets): an existing
    // asset whose ID is another listing's new instrument key takes both listings' trades.
    const byKey = new Map<string, FakeAsset>();
    const currencyOf = new Map<Record<string, unknown>, string>();
    for (const r of rows) {
      const accountCcy = this.accountCurrency(this.accounts.find((a) => a.id === r.accountId));
      const sent = String(r.currency ?? "");
      let asset: FakeAsset | undefined;
      if (TRADES.has(String(r.activityType))) {
        const found = this.importAsset(r);
        const mic = rustTrim(String(r.exchangeMic)).toUpperCase();
        const parsed = (mic === "XNSE" || mic === "XBOM") ? checkedSymbol(String(r.symbol), mic) : rustTrim(String(r.symbol));
        const key = found?.id ?? `${String(r.instrumentType)}:${parsed.toUpperCase()}@${mic}`;
        asset = byKey.get(key) ?? found;
        if (!asset) {
          // Made under its canonical identity (assets_model.rs, canonicalize_market_identity): the
          // symbol trimmed and in capitals, on XNSE or XBOM a matching suffix stripped (identity.ts), from
          // the symbol build_asset_spec already parsed once (so `EXIND.NS.NS` makes `EXIND`); the
          // exchange in capitals.
          asset = this.addAsset({
            symbol: (mic === "XNSE" || mic === "XBOM") ? createdSymbol(parsed, mic) : parsed.toUpperCase(), exchangeMic: mic, quoteCcy: String(r.quoteCcy),
            instrumentType: String(r.instrumentType), ...(typeof r.symbolName === "string" ? { name: r.symbolName } : {}),
          });
          assetsCreated++;
        }
        if (!byKey.has(key)) byKey.set(key, asset);
        if (asset.isActive === false) asset.isActive = true;
        assetOf.set(r, asset);
      }
      // A blank currency, whitespace-only too, is the account's: normalize_for_insert fills it
      // (`trim().is_empty()`) before anything is prepared, so prepare_activities_internal's own
      // fill from the asset (`is_empty`) never applies.
      const rowCcy = rustTrim(sent) !== "" ? sent : accountCcy;
      currencyOf.set(r, rowCcy);
      if (rowCcy !== accountCcy) this.ensureFx(rowCcy, accountCcy, "import");
      if (asset && asset.quoteCcy !== accountCcy && asset.quoteCcy !== rowCcy) this.ensureFx(asset.quoteCcy, accountCcy, "import");
      const price = decimalsOf.get(r)!.unitPrice;
      if (asset?.quoteMode === "MANUAL" && price !== null) {
        const day = canonicalSeconds(instantSeconds(String(r.date))!).slice(0, 10);
        this.quotes.push({ assetId: asset.id, date: day, price: decimalText(price) });
      }
    }
    // A row already stored, or repeating an earlier row's record ID in this call, is a duplicate,
    // unless forced.
    const seen = new Set<string>();
    // Each row keeps its index in the call, which the reply's persisted rows name.
    const fresh = rows.map((r, index) => ({ r, index })).filter(({ r }) => {
      const key = `${String(r.accountId)}\u0000${typeof r.sourceRecordId === "string" ? r.sourceRecordId.trim() : ""}`;
      const repeat = typeof r.sourceRecordId === "string" && r.sourceRecordId.trim() !== "" && seen.has(key);
      seen.add(key);
      return r.forceImport === true || (!repeat && !this.storedId(r.accountId as string, r.sourceRecordId));
    });
    const stored = this.importMode === "short" && fresh.length > 0 ? fresh.slice(0, -1) : fresh;
    const persisted: { index: number; activityId: string }[] = [];
    const touched = new Set<string>();
    for (const { r, index } of stored) {
      const trade = TRADES.has(String(r.activityType));
      const assetId = trade ? assetOf.get(r)!.id : null;
      // 3.13.1 checks a supplied trade amount against quantity × unit price × the asset's contract
      // multiplier, with the charges (the add-on sends none): over half a paisa off, it's flagged.
      const dec = decimalsOf.get(r)!;
      // Each decimal as decoded, its sign dropped (Wealthfolio stores magnitudes), at its own scale.
      const exact = (d: RustDecimal | null) => (d === null ? undefined : Decimal.parse(decimalText(d)));
      let needsReview = false;
      const [quantity, unitPrice, amount] = [exact(dec.quantity), exact(dec.unitPrice), exact(dec.amount)];
      if (trade && quantity && unitPrice && amount) {
        const multiplier = contractMultiplier(this.assets.find((a) => a.id === assetId)!);
        const gross = quantity.mul(unitPrice).mul(multiplier);
        const charges = (exact(dec.fee) ?? Decimal.ZERO).add(exact(dec.tax) ?? Decimal.ZERO);
        const final = r.activityType === "BUY" ? gross.add(charges) : gross.sub(charges);
        needsReview = amount.sub(final).abs().gt(Decimal.parse("0.005"));
      }
      const seconds = instantSeconds(String(r.date))!;
      // Decimal text keeps its scale (a scientific one as rust_decimal reads it); the sign is dropped.
      const text = (d: RustDecimal | null) => (d === null ? null : decimalText(d));
      const own = r.metadata && typeof r.metadata === "object" ? { addons: { [ADDON_ID]: copy(r.metadata) } } : {};
      const flow = r.activityType === "CREDIT" && typeof r.isExternal === "boolean" ? { flow: { is_external: r.isExternal } } : {};
      const metadata = Object.keys(own).length || Object.keys(flow).length ? { ...own, ...flow } : null;
      const row: FakeRow = {
        id: this.newId("row"), accountId: String(r.accountId), assetId, activityType: String(r.activityType), subtype: typeof r.subtype === "string" ? r.subtype : null,
        status: r.isDraft === true ? "DRAFT" : "POSTED",
        date: canonicalSeconds(seconds).replace(/Z$/, "+00:00"), quantity: trade ? text(dec.quantity) : null, unitPrice: trade ? text(dec.unitPrice) : null,
        amount: text(dec.amount), fee: text(dec.fee) ?? "0", tax: text(dec.tax) ?? "0", currency: currencyOf.get(r)!, needsReview,
        comment: typeof r.comment === "string" ? r.comment : null,
        sourceRecordId: typeof r.sourceRecordId === "string" && r.sourceRecordId.trim() ? PREFIX + r.sourceRecordId.trim() : null, metadata, createdAt: this.createdAt(), seq: ++this.seq,
      };
      this.rows.push(row);
      persisted.push({ index, activityId: row.id });
      touched.add(row.accountId);
    }
    if (touched.size) {
      if (this.autoRecalculate) for (const a of touched) this.recalculate(a);
      queueMicrotask(() => {
        if (this.failRecalculation) this.emitError();
        else if (this.emitEvents && this.autoRecalculate) this.emitComplete();
      });
    }
    const duplicates = rows.length - fresh.length;
    return {
      persistedRows: persisted, activities: [], importRunId: this.newId("run"),
      summary: { total: rows.length, imported: stored.length, skipped: duplicates, duplicates, assetsCreated, success: true, errorMessage: null },
    };
  }

  /**
   * Cash, and per asset the quantity and FIFO cost basis, from the calculated rows that are POSTED
   * and dated today or earlier in Wealthfolio's zone, by instant.
   */
  private computeHoldings(calculated: readonly FakeRow[]): HostHolding[] {
    const zone = effectiveTimezone(this.timezoneSetting);
    const today = localDateOf(this.now(), zone);
    const rows = calculated
      .filter((r) => r.status === "POSTED")
      .map((r) => ({ r, at: instantSeconds(r.date)! }))
      .filter(({ at }) => localDateOf(floorMs(at), zone) <= today)
      .sort((a, b) => a.at.cmp(b.at) || a.r.seq - b.r.seq)
      .map((x) => x.r);
    let cash = Decimal.ZERO;
    const lots = new Map<string, { quantity: Decimal; cost: Fraction }[]>();
    const d = (v: string | null) => (v === null ? Decimal.ZERO : Decimal.parse(v));
    for (const r of rows) {
      const amount = d(r.amount);
      const charges = d(r.fee).add(d(r.tax));
      switch (r.activityType) {
        case "BUY": {
          cash = cash.sub(amount).sub(charges);
          const q = lots.get(r.assetId!) ?? [];
          q.push({ quantity: d(r.quantity), cost: Fraction.from(amount.add(charges)) });
          lots.set(r.assetId!, q);
          break;
        }
        case "SELL": {
          cash = cash.add(amount).sub(charges);
          let left = d(r.quantity);
          const q = lots.get(r.assetId!) ?? [];
          while (left.sign() > 0 && q.length) {
            const lot = q[0];
            if (lot.quantity.lte(left)) {
              left = left.sub(lot.quantity);
              q.shift();
            } else {
              const keep = Fraction.from(lot.quantity.sub(left)).div(Fraction.from(lot.quantity));
              q[0] = { quantity: lot.quantity.sub(left), cost: lot.cost.mul(keep) };
              left = Decimal.ZERO;
            }
          }
          break;
        }
        case "DEPOSIT":
        case "CREDIT":
          cash = cash.add(amount).sub(charges);
          break;
        case "FEE":
          cash = cash.sub(amount).sub(charges);
          break;
      }
    }
    // Wealthfolio's holdings are Decimals, sent as floats by rust_decimal 1.43.0's conversion. The
    // fake converts each at its least scale (rustDecimalOf); 3.13.1 keeps the scale its arithmetic
    // gives, and `as_f64` can round two scales of one value a unit in the last place apart: well
    // inside the ₹0.0001 the holdings check allows.
    const float = (f: Fraction) => rustDecimalF64(rustDecimalOf(f));
    const out: HostHolding[] = [];
    // 3.13.1 leaves out cash dust: a balance that rounds to zero at 8 places (holdings_service.rs,
    // `is_cash_dust`, `round_dp(DECIMAL_PRECISION)`, half to even: so up to 0.000000005 either way).
    if (cash.abs().gt(Decimal.parse("0.000000005"))) {
      out.push({
        holdingType: "cash", instrument: { id: "cash:INR", symbol: "INR", currency: "INR" }, localCurrency: "INR",
        quantity: float(Fraction.from(cash)), costBasis: { local: float(Fraction.from(cash)) },
      });
    }
    for (const [assetId, q] of lots) {
      const quantity = q.reduce((s, l) => s.add(l.quantity), Decimal.ZERO);
      if (quantity.isZero()) continue;
      const cost = q.reduce((s, l) => s.add(l.cost), Fraction.ZERO);
      const a = this.assets.find((x) => x.id === assetId);
      out.push({
        holdingType: "security", instrument: { id: assetId, symbol: a?.symbol ?? null, exchangeMic: a?.exchangeMic ?? null, currency: a?.quoteCcy ?? null },
        localCurrency: a?.quoteCcy ?? "INR", quantity: float(Fraction.from(quantity)), costBasis: { local: float(cost) },
      });
    }
    return out;
  }
}

/**
 * 3.13.1's effective contract multiplier for a non-option asset (rust-decimal.ts's reading of
 * `metadata.contractMultiplier`, the guard's too; both are checked against the crate's own results,
 * tests/host-decimal-pinned.test.ts).
 */
export function contractMultiplier(a: FakeAsset): Decimal {
  const m = effectiveContractMultiplier(a.metadata);
  return Decimal.of(m.negative ? -m.mantissa : m.mantissa, m.scale);
}

const MAX_MANTISSA = (1n << 96n) - 1n;

/**
 * A value as Wealthfolio's Decimal holds it: exactly, at its least scale, when it fits 96 bits and 28
 * places; otherwise rounded (half to even) at the greatest scale up to 28 whose mantissa fits.
 */
export function rustDecimalOf(f: Fraction): RustDecimal {
  const negative = f.num < 0n;
  const num = negative ? -f.num : f.num;
  for (let scale = 0; scale <= 28; scale++) {
    const scaled = num * 10n ** BigInt(scale);
    if (scaled % f.den === 0n && scaled / f.den <= MAX_MANTISSA) return { mantissa: scaled / f.den, scale, negative };
  }
  for (let scale = 28; scale >= 0; scale--) {
    const scaled = num * 10n ** BigInt(scale);
    let q = scaled / f.den;
    const r = scaled % f.den;
    if (2n * r > f.den || (2n * r === f.den && q % 2n === 1n)) q++;
    if (q <= MAX_MANTISSA) return { mantissa: q, scale, negative };
  }
  throw new RangeError("too large for a Decimal");
}

export { type RustDecimal, rustDecimalF64 } from "./rust-decimal.ts";

/** A Web Locks stand-in: exclusive locks by name, shared by every session given the same manager. */
export class FakeLockManager {
  private readonly tails = new Map<string, Promise<void>>();
  /** Every request, by name, in order (for tests). */
  readonly requests: string[] = [];

  request<T>(name: string, _options: { mode: "exclusive" }, callback: () => Promise<T>): Promise<T> {
    this.requests.push(name);
    const before = this.tails.get(name) ?? Promise.resolve();
    const result = before.then(callback);
    this.tails.set(name, result.then(() => undefined, () => undefined));
    return result;
  }
}

/** A lock manager that refuses every request before running it, as an opaque origin's does (SecurityError). */
export function refusingLockManager(): { requests: number; request<T>(name: string, options: { mode: "exclusive" }, callback: () => Promise<T>): Promise<T> } {
  return {
    requests: 0,
    request<T>(_name: string, _options: { mode: "exclusive" }, _callback: () => Promise<T>): Promise<T> {
      this.requests++;
      return Promise.reject(Object.assign(new Error("The request is not allowed in this context."), { name: "SecurityError" }));
    },
  };
}

/**
 * A clock for tests: a sleep lets pending callbacks run, then moves time on by its whole length at
 * once, unless its signal aborted meanwhile (something else won the race it was in).
 */
export function fakeClock(start = 0): { now(): number; monotonic(): number; sleep(ms: number, signal?: AbortSignal): Promise<void>; advance(ms: number): void } {
  let now = start;
  return {
    now: () => now,
    monotonic: () => now,
    sleep: async (ms: number, signal?: AbortSignal) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (signal?.aborted) return;
      now += Math.max(0, ms);
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/**
 * A clock for tests that moves only when told: a sleep resolves once `advance` reaches its time, or
 * at once when its signal aborts. `sleepers()` counts the sleeps still pending.
 */
export function manualClock(start = 0) {
  let now = start;
  const pending: { due: number; resolve: () => void }[] = [];
  return {
    now: () => now,
    monotonic: () => now,
    sleep: (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const entry = { due: now + Math.max(0, ms), resolve };
      pending.push(entry);
      signal?.addEventListener("abort", () => {
        const i = pending.indexOf(entry);
        if (i >= 0) pending.splice(i, 1);
        resolve();
      });
    }),
    advance(ms: number) {
      now += ms;
      for (const e of [...pending]) {
        if (e.due > now) continue;
        pending.splice(pending.indexOf(e), 1);
        e.resolve();
      }
    },
    sleepers: () => pending.length,
  };
}

/** Deterministic randomness for tests: salts, generations and submission IDs numbered from 1. */
export interface FakeRandom {
  salt(): string;
  generation(): string;
  submission(): string;
  /** The same sequence from here on, in a randomness of its own. */
  fork(): FakeRandom;
}

export function fakeRandom(salts = 0, generations = 0, submissions = 0): FakeRandom {
  return {
    salt: () => (++salts).toString(16).padStart(64, "0"),
    generation: () => `gen-${++generations}`,
    submission: () => `sub-${++submissions}`,
    fork: () => fakeRandom(salts, generations, submissions),
  };
}
