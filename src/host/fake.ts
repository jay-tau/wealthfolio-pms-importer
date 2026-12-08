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
//   the account's, a sent asset ID kept (and its asset's quote currency, quote mode and a blank
//   currency filled from it when it exists: `hydrate_import_activity_from_asset_id`), and a trade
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
//   aren't listed, and floats are returned; tests can hold the recalculation or its event back, or
//   make the read reject as pending;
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
// - `searchTicker` answers existing assets first (a substring of their symbol or name, a query with
//   an exchange suffix such as `.NS` naming their symbol and exchange, or one of their provider
//   aliases), then a table of made-up provider results (none while `searchFails`), sorted by score,
//   highest first, as 3.13.1 sorts them; a provider result whose instrument key is an existing
//   asset's is replaced by that asset's own summary (its stored type, so an ETF reads EQUITY), as
//   are provider results with the same symbol and exchange. `getProfile` rejects an unknown ID: with
//   `code: "not_found"` on the web build, and `code: "internal_error"` on desktop, where 3.13.1's
//   Tauri commands turn every error into text (the default);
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
import { checkedSymbol, createdSymbol, rustTrim } from "./identity.ts";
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
  /** The ticker it's shown with (3.13.1's `display_code`); the symbol when absent. */
  displayCode?: string;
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
/** Yahoo's share-class notation as 3.13.1's resolver reads it (`yahoo_equity_provider_base_to_canonical`): `ABC-A` is `ABC.A`. */
function shareClassSymbol(symbol: string): string {
  const s = symbol.trim();
  const at = s.lastIndexOf("-");
  if (at <= 0) return s;
  const cls = s.slice(at + 1);
  return /^[A-Za-z]$/.test(cls) ? `${s.slice(0, at)}.${cls}` : s;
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
      invalid: this.invalid, importMode: this.importMode, late: this.late, createMode: this.createMode, lateCreates: this.lateCreates, quotes: this.quotes,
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

  checkImport(rows: readonly ImportRow[]): Promise<CheckedRow[]> {
    return this.around("checkImport", [rows], () => {
      const first = new Map<string, number>();
      const out = rows.map((r, i) => {
        const c = this.checkRow(r, i);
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
      if (this.importMode === "late" && rows.length > 0) {
        this.late.push(copy([...rows]));
        throw new Error("Command import_activities timed out");
      }
      return this.doImport(rows as unknown as readonly Record<string, unknown>[]);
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
        this.doImport(rows as unknown as readonly Record<string, unknown>[]);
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
        if (!this.rows.some((r) => r.accountId === accountId && r.status === "POSTED")) return [];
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

  searchTicker(query: string): Promise<SearchResult[]> {
    return this.around("searchTicker", [query], () => {
      const q = query.trim().toUpperCase();
      const local = (a: FakeAsset): SearchResult => ({
        symbol: `${a.symbol}${a.exchangeMic === "XNSE" ? ".NS" : a.exchangeMic === "XBOM" ? ".BO" : ""}`, canonicalSymbol: a.symbol, canonicalExchangeMic: a.exchangeMic,
        exchangeMic: a.exchangeMic, exchange: a.exchangeMic === "XNSE" ? "NSE" : a.exchangeMic, currency: a.quoteCcy, quoteType: a.instrumentType,
        shortName: a.name ?? a.symbol, longName: a.name ?? a.symbol, isExisting: true, existingAssetId: a.id, score: 100, quoteMode: a.quoteMode ?? "MARKET",
      });
      const existing: SearchResult[] = [];
      const seen = new Set<string>();
      const addLocal = (a: FakeAsset) => {
        if (seen.has(a.id)) return;
        seen.add(a.id);
        existing.push(local(a));
      };
      // Existing assets: the repository's lookup of the query (searchBySymbol); then, for an exchange
      // suffix, the same lookup of the symbol before it, kept where it names the symbol and exchange
      // exactly; a provider alias, exactly.
      if (q) for (const a of this.searchBySymbol(q)) addLocal(a);
      const suffix = /^(.+)\.(NS|BO)$/.exec(q);
      if (suffix) {
        const mic = suffix[2] === "NS" ? "XNSE" : "XBOM";
        for (const a of this.searchBySymbol(suffix[1])) if (a.symbol.toUpperCase() === suffix[1] && a.exchangeMic.toUpperCase() === mic) addLocal(a);
      }
      for (const a of this.assets) if (q && (a.aliases ?? []).some((x) => x.toUpperCase() === q)) addLocal(a);
      const provider: SearchResult[] = [];
      for (const t of this.searchFails ? [] : this.tickers) {
        if (!(t.isins?.includes(q) || [t.result.symbol, t.result.shortName, t.result.longName].some((x) => (x ?? "").toUpperCase().includes(q)))) continue;
        const key = instrumentKey(instrumentTypeOf(t.result.quoteType), t.result.canonicalSymbol, t.result.canonicalExchangeMic);
        const asset = this.assets.find((a) => instrumentKey(a.instrumentType, a.symbol, a.exchangeMic) === key);
        if (asset) addLocal(asset);
        else provider.push(t.result);
      }
      const kept = provider.filter((p) => !existing.some((e) => e.canonicalSymbol === p.canonicalSymbol && e.canonicalExchangeMic === p.canonicalExchangeMic));
      // 3.13.1: existing first, then by score, highest first (a stable sort).
      const score = (r: SearchResult) => (typeof r.score === "number" ? r.score : 0);
      return [...existing, ...kept].sort((a, b) => Number(b.isExisting === true) - Number(a.isExisting === true) || score(b) - score(a));
    });
  }

  /**
   * 3.13.1's search_by_symbol (assets repository): a display code, symbol or name containing the
   * query in capitals, ordered by display code, the first 50.
   */
  private searchBySymbol(q: string): FakeAsset[] {
    const code = (a: FakeAsset) => a.displayCode ?? a.symbol;
    return this.assets.filter((a) => [code(a), a.symbol, a.name ?? ""].some((x) => x.toUpperCase().includes(q)))
      .sort((x, y) => (code(x) < code(y) ? -1 : code(x) > code(y) ? 1 : 0))
      .slice(0, 50);
  }

  assetProfile(assetId: string): Promise<HostAsset> {
    return this.around("assetProfile", [assetId], () => {
      const a = this.assets.find((x) => x.id === assetId);
      if (!a) throw Object.assign(new Error("Record not found"), { code: this.build === "web" ? "not_found" : "internal_error" });
      return {
        id: a.id, kind: "INVESTMENT", name: a.name ?? null, displayCode: a.symbol, instrumentSymbol: a.symbol, instrumentExchangeMic: a.exchangeMic,
        instrumentKey: instrumentKey(a.instrumentType, a.symbol, a.exchangeMic), quoteCcy: a.quoteCcy, instrumentType: a.instrumentType, quoteMode: a.quoteMode ?? "MARKET",
        metadata: a.metadata ?? null,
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
    // The symbol as build_asset_spec reads it: on XNSE, a matching suffix stripped.
    const symbol = r.exchangeMic === "XNSE" && typeof r.symbol === "string" ? checkedSymbol(r.symbol) : r.symbol;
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

  private checkRow(r: ImportRow, row: number): CheckedRow {
    // 3.13.1 reads a decimal (activities_model.rs, decimal_input_format): text trimmed by Rust's
    // rule, blank text absent, a number by its text, into rust_decimal (`Decimal::from_str`); one it
    // can't read fails the whole request. It replies with the decimal's float (`to_f64`, the
    // serde-float feature), which isn't one correctly rounded conversion.
    const num = (v: unknown) => {
      if (v === undefined || v === null) return null;
      const text = rustTrim(String(v));
      if (typeof v === "string" && text === "") return null;
      const d = rustDecimalFromStr(text);
      if (d === "error") throw new Error(`Invalid decimal value '${String(v)}'`);
      return rustDecimalF64(d);
    };
    const trade = TRADES.has(r.activityType);
    const account = this.accounts.find((a) => a.id === r.accountId);
    const subtype = typeof r.subtype === "string" && r.subtype.trim() !== "" && r.subtype.toUpperCase() !== r.activityType ? r.subtype.toUpperCase() : null;
    const out: CheckedRow = {
      ...copy(r) as unknown as Record<string, unknown>,
      id: this.newId("check"), accountName: account?.name ?? null, symbolName: null, subtype, date: String(r.date).trim(),
      symbol: trade ? r.symbol : "", exchangeMic: trade ? (r.exchangeMic ?? null) : null, quoteCcy: trade ? (r.quoteCcy ?? null) : null,
      instrumentType: trade ? (r.instrumentType ?? null) : null, quoteMode: null,
      quantity: num(r.quantity), unitPrice: num(r.unitPrice), amount: num(r.amount), fee: num(r.fee), tax: num(r.tax),
      forceImport: (r as { forceImport?: boolean }).forceImport ?? false,
      errors: null, warnings: null, isValid: true, lineNumber: null, fxRate: null,
    };
    const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === "";
    const empty = (v: unknown) => v === undefined || v === null || v === "";
    const accountCcy = this.accountCurrency(account);
    if (trade) {
      // A sent ID as sent: 3.13.1 keeps and returns it so. Only its hydration reads the asset by the
      // ID trimmed with Rust's `str::trim` (U+0085 included).
      const sentId = typeof r.assetId === "string" && rustTrim(r.assetId) !== "" ? r.assetId : undefined;
      // hydrate_import_activity_from_asset_id: what the row leaves out, from the asset its ID names,
      // when that asset exists (a sent ID whose asset is gone hydrates nothing).
      const named = sentId === undefined ? undefined : this.assets.find((a) => a.id === rustTrim(sentId));
      if (named) {
        if (rustTrim(String(out.symbol ?? "")) === "") out.symbol = named.symbol;
        if (out.exchangeMic === null) out.exchangeMic = named.exchangeMic;
        if (out.quoteCcy === null) out.quoteCcy = named.quoteCcy;
        if (out.instrumentType === null) out.instrumentType = named.instrumentType;
        out.quoteMode = named.quoteMode ?? "MARKET";
        // A blank currency, whitespace-only by Rust's trim too, is this asset's quote currency.
        if (rustTrim(String(out.currency ?? "")) === "") out.currency = named.quoteCcy;
      }
      // The symbol as 3.13.1's check reads it (activities_service.rs: trimmed, then
      // parse_symbol_with_known_exchange): on XNSE, a matching suffix stripped (identity.ts).
      if (out.exchangeMic === "XNSE" && typeof out.symbol === "string") out.symbol = checkedSymbol(out.symbol);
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

  private doImport(rows: readonly Record<string, unknown>[]): ImportResult {
    const failed = (errorMessage: string): ImportResult => ({
      persistedRows: [], activities: [], importRunId: "",
      summary: { total: rows.length, imported: 0, skipped: 0, duplicates: 0, assetsCreated: 0, success: false, errorMessage },
    });
    if (rows.length === 0) return failed("Account is required for all activities.");
    if (this.importMode === "reject") throw new Error("import refused");
    for (const r of rows) if (!this.accounts.some((a) => a.id === r.accountId)) throw new Error("account lookup failed");
    // Validation errors write nothing.
    for (const r of rows) {
      if (instantSeconds(String(r.date)) === undefined || typeof r.isDraft !== "boolean") return failed("Validation errors found");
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
        const parsed = mic === "XNSE" ? checkedSymbol(String(r.symbol)) : rustTrim(String(r.symbol));
        const key = found?.id ?? `${String(r.instrumentType)}:${parsed.toUpperCase()}@${mic}`;
        asset = byKey.get(key) ?? found;
        if (!asset) {
          // Made under its canonical identity (assets_model.rs, canonicalize_market_identity): the
          // symbol trimmed and in capitals, on XNSE a matching suffix stripped (identity.ts), from
          // the symbol build_asset_spec already parsed once (so `EXIND.NS.NS` makes `EXIND`); the
          // exchange in capitals.
          asset = this.addAsset({
            symbol: mic === "XNSE" ? createdSymbol(parsed) : parsed.toUpperCase(), exchangeMic: mic, quoteCcy: String(r.quoteCcy),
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
      if (asset?.quoteMode === "MANUAL" && r.unitPrice !== undefined && r.unitPrice !== null) {
        const day = canonicalSeconds(instantSeconds(String(r.date))!).slice(0, 10);
        this.quotes.push({ assetId: asset.id, date: day, price: String(r.unitPrice).replace(/^-/, "") });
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
      let needsReview = false;
      if (trade && r.quantity !== undefined && r.unitPrice !== undefined && r.amount !== undefined) {
        const multiplier = contractMultiplier(this.assets.find((a) => a.id === assetId)!);
        const gross = Decimal.parse(String(r.quantity).replace(/^-/, "")).mul(Decimal.parse(String(r.unitPrice).replace(/^-/, ""))).mul(multiplier);
        const charges = Decimal.parse(String(r.fee ?? "0").replace(/^-/, "")).add(Decimal.parse(String(r.tax ?? "0").replace(/^-/, "")));
        const final = r.activityType === "BUY" ? gross.add(charges) : gross.sub(charges);
        needsReview = Decimal.parse(String(r.amount).replace(/^-/, "")).sub(final).abs().gt(Decimal.parse("0.005"));
      }
      const seconds = instantSeconds(String(r.date))!;
      // Decimal text keeps its scale; numbers are what f64 gives; the sign is dropped either way.
      const text = (v: unknown) => (v === undefined || v === null ? null : typeof v === "number" ? String(Math.abs(v)) : String(v).replace(/^-/, ""));
      const own = r.metadata && typeof r.metadata === "object" ? { addons: { [ADDON_ID]: copy(r.metadata) } } : {};
      const flow = r.activityType === "CREDIT" && typeof r.isExternal === "boolean" ? { flow: { is_external: r.isExternal } } : {};
      const metadata = Object.keys(own).length || Object.keys(flow).length ? { ...own, ...flow } : null;
      const row: FakeRow = {
        id: this.newId("row"), accountId: String(r.accountId), assetId, activityType: String(r.activityType), subtype: typeof r.subtype === "string" ? r.subtype : null,
        status: r.isDraft === true ? "DRAFT" : "POSTED",
        date: canonicalSeconds(seconds).replace(/Z$/, "+00:00"), quantity: trade ? text(r.quantity) : null, unitPrice: trade ? text(r.unitPrice) : null,
        amount: text(r.amount), fee: text(r.fee) ?? "0", tax: text(r.tax) ?? "0", currency: currencyOf.get(r)!, needsReview,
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
