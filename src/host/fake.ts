// An in-memory fake of Wealthfolio, behind the host port, for tests and step 8's browser harness. It
// models what the spec and the spike (docs/spike-results.md) say Wealthfolio does:
//
// - accounts: `getAll`, and `create`, which stores the payload with the default `meta.accounting`
//   (as JSON text) and fires one `onUpdateComplete` (spike items 6, 8, 9);
// - activities: `getAll(accountId)` gives the stored rows with `sourceRecordId` prefixed
//   `addon:<id>:`, the add-on's metadata wrapped under `metadata.addons[<id>]`, a CREDIT's external flag
//   at `metadata.flow.is_external` beside it, `metadata: null` with neither, status POSTED, dates in
//   UTC RFC 3339, decimals as strings, and `assetId: ""` on cash rows (items 3, 4, 5, 14);
// - `checkImport` returns the rows with decimals as numbers, resolved fields (a FEE's symbol dropped,
//   an existing asset's ID), and duplicate flags (`warnings._duplicate`, `duplicateOfId`) for record
//   IDs already stored (items 4, 6b, 14); tests can mark rows invalid or tamper with the result;
// - `import([])` resolves with `success: false` ("Account is required for all activities."); rows
//   already stored are skipped as duplicates (`success: true`, `imported: 0` when all are); a row
//   for an account that doesn't exist rejects the call; new trades create their asset (items 6b, 7);
//   tests can make it reject or come back short;
// - an import that inserts rows recalculates the account's holdings (cash, and per asset quantity and
//   FIFO cost basis, as floats) and then fires `onUpdateComplete`; tests can hold either back;
// - `searchTicker` answers from a table of made-up results; `getProfile` from the assets;
// - storage refuses a key outside `[A-Za-z0-9_.:-]{1,128}` and a write whose {addon_id, key, value}
//   payload is over 250,000 bytes; the timezone setting starts as "" (unset, which means UTC).
//
// Every call goes through `hooks` before and after it takes effect, so a test can crash (throw) or
// change any state between any two calls. Results are copies: nothing the caller does to them
// reaches the fake's state.

import { ADDON_ID, STORAGE_PAYLOAD_LIMIT, canonicalSeconds, instantSeconds, storagePayloadBytes } from "../core/index.ts";
import { Fraction } from "../core/fraction.ts";
import { Decimal } from "../wealthspectrum/decimal.ts";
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
  /** Insertion order: Wealthfolio's tie-break after the instant. */
  seq: number;
}

/** A made-up search result and the queries that find it. */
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

export class FakeHost implements HostPort {
  /** Wealthfolio's timezone setting: "" on a fresh install. */
  timezoneSetting: string | undefined = "";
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
  /** "reject": `import` throws; "short": it stores all but the last new row and says so. */
  importMode: "normal" | "reject" | "short" = "normal";
  /** An import that inserts rows recalculates the holdings; false leaves them as they were. */
  autoRecalculate = true;
  /** After a recalculation, `onUpdateComplete` fires; false: it never does. */
  emitEvents = true;
  /** Fire `onUpdateError` after each import that inserts rows. */
  failRecalculation = false;

  private seq = 0;
  private ids = new Map<string, number>();
  private complete: (() => void)[] = [];
  private error: (() => void)[] = [];
  private holdingsOf = new Map<string, HostHolding[]>();

  // -------------------------------------------------------------------------------------------------
  // Test helpers (not calls)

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

  /** A row not from this add-on (a manual activity). */
  addForeignRow(accountId: string, over: Partial<FakeRow> = {}): FakeRow {
    const r: FakeRow = {
      id: this.newId("row"), accountId, assetId: null, activityType: "DEPOSIT", subtype: null, status: "POSTED", date: "2026-11-10T03:30:00+00:00",
      quantity: null, unitPrice: null, amount: "100", fee: "0", tax: "0", currency: "INR", needsReview: false, comment: null,
      sourceRecordId: null, metadata: null, seq: ++this.seq, ...over,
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

  /** How many portfolio-event handlers are subscribed now. */
  subscribers(): number {
    return this.complete.length + this.error.length;
  }

  emitError(): void {
    for (const h of [...this.error]) h();
  }

  /** Recomputes the account's holdings from its stored rows, as Wealthfolio's recalculation does. */
  recalculate(accountId: string): void {
    this.holdingsOf.set(accountId, this.computeHoldings(accountId));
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
    const result = await body();
    for (const h of [...this.hooks]) await h({ name, index, phase: "after", args, result });
    // Data is copied; an unsubscribe function is returned as it is.
    return typeof result === "function" ? result : copy(result);
  }

  listAccounts(): Promise<HostAccount[]> {
    return this.around("listAccounts", [], () => this.accounts);
  }

  createAccount(payload: NewAccount): Promise<HostAccount> {
    return this.around("createAccount", [payload], () => {
      const a = this.addAccount({ ...payload });
      queueMicrotask(() => {
        if (this.emitEvents) this.emitComplete();
      });
      return a;
    });
  }

  listActivities(accountId: string): Promise<HostActivity[]> {
    return this.around("listActivities", [accountId], () =>
      this.rows.filter((r) => r.accountId === accountId).map(({ seq: _, ...r }) => ({ ...r, assetId: r.assetId ?? "" }) as HostActivity));
  }

  checkImport(rows: readonly ImportRow[]): Promise<CheckedRow[]> {
    return this.around("checkImport", [rows], () => {
      const out = rows.map((r) => this.checkRow(r));
      return this.tamperCheck ? this.tamperCheck(out) : out;
    });
  }

  importActivities(rows: readonly Record<string, unknown>[]): Promise<ImportResult> {
    return this.around("importActivities", [rows], () => this.doImport(rows));
  }

  holdings(accountId: string): Promise<HostHolding[]> {
    return this.around("holdings", [accountId], () => this.holdingsOf.get(accountId) ?? []);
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
      return this.tickers
        .filter((t) => t.isins?.includes(q) || [t.result.symbol, t.result.shortName, t.result.longName].some((x) => (x ?? "").toUpperCase().includes(q)))
        .map((t) => {
          const asset = this.assets.find((a) => a.symbol === t.result.canonicalSymbol && a.exchangeMic === t.result.canonicalExchangeMic);
          return asset ? { ...t.result, isExisting: true, existingAssetId: asset.id } : t.result;
        });
    });
  }

  assetProfile(assetId: string): Promise<HostAsset> {
    return this.around("assetProfile", [assetId], () => {
      const a = this.assets.find((x) => x.id === assetId);
      if (!a) throw new Error("asset not found");
      return {
        id: a.id, kind: "INVESTMENT", name: a.name ?? null, displayCode: a.symbol, instrumentSymbol: a.symbol, instrumentExchangeMic: a.exchangeMic,
        instrumentKey: `${a.instrumentType}:${a.symbol}@${a.exchangeMic}`, quoteCcy: a.quoteCcy, instrumentType: a.instrumentType, quoteMode: "MARKET",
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

  private assetFor(symbol: unknown, exchangeMic: unknown): FakeAsset | undefined {
    return this.assets.find((a) => a.symbol === symbol && a.exchangeMic === exchangeMic);
  }

  private storedId(accountId: string, sourceRecordId: unknown): FakeRow | undefined {
    if (typeof sourceRecordId !== "string" || sourceRecordId.trim() === "") return undefined;
    const id = PREFIX + sourceRecordId.trim();
    return this.rows.find((r) => r.accountId === accountId && r.sourceRecordId === id);
  }

  private checkRow(r: ImportRow): CheckedRow {
    const num = (v: unknown) => (v === undefined || v === null ? null : Number(v));
    const trade = r.activityType === "BUY" || r.activityType === "SELL";
    const account = this.accounts.find((a) => a.id === r.accountId);
    const asset = trade ? this.assetFor(r.symbol, r.exchangeMic) : undefined;
    const out: CheckedRow = {
      ...copy(r) as unknown as Record<string, unknown>,
      id: this.newId("check"), symbol: trade ? r.symbol : "", accountName: account?.name ?? null, symbolName: null,
      exchangeMic: trade ? (r.exchangeMic ?? null) : null, quoteCcy: trade ? (r.quoteCcy ?? null) : null, instrumentType: trade ? (r.instrumentType ?? null) : null,
      quoteMode: trade ? "MARKET" : null, subtype: r.subtype ?? null,
      quantity: num(r.quantity), unitPrice: num(r.unitPrice), amount: num(r.amount), fee: num(r.fee), tax: num(r.tax),
      errors: null, warnings: null, isDraft: false, isValid: true, lineNumber: null, fxRate: null, forceImport: false,
    };
    if (asset && r.assetId === undefined) out.assetId = asset.id;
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
    if (rows.length === 0) {
      return {
        persistedRows: [], activities: [], importRunId: "",
        summary: { total: 0, imported: 0, skipped: 0, duplicates: 0, assetsCreated: 0, success: false, errorMessage: "Account is required for all activities." },
      };
    }
    if (this.importMode === "reject") throw new Error("import refused");
    for (const r of rows) if (!this.accounts.some((a) => a.id === r.accountId)) throw new Error("account lookup failed");
    const fresh = rows.filter((r) => !this.storedId(r.accountId as string, r.sourceRecordId));
    const stored = this.importMode === "short" && fresh.length > 0 ? fresh.slice(0, -1) : fresh;
    let assetsCreated = 0;
    const persisted: { index: number; activityId: string }[] = [];
    const touched = new Set<string>();
    for (const r of stored) {
      const trade = r.activityType === "BUY" || r.activityType === "SELL";
      let assetId: string | null = null;
      if (trade) {
        const given = typeof r.assetId === "string" && r.assetId !== "" ? this.assets.find((a) => a.id === r.assetId) : undefined;
        let asset = given ?? this.assetFor(r.symbol, r.exchangeMic);
        if (!asset) {
          asset = this.addAsset({
            symbol: String(r.symbol), exchangeMic: String(r.exchangeMic), quoteCcy: String(r.quoteCcy ?? "INR"), instrumentType: String(r.instrumentType ?? "EQUITY"),
          });
          assetsCreated++;
        }
        assetId = asset.id;
      }
      const seconds = instantSeconds(String(r.date));
      if (seconds === undefined) throw new Error("bad date");
      const text = (v: unknown) => (v === undefined || v === null ? null : String(v));
      const own = r.metadata && typeof r.metadata === "object" ? { addons: { [ADDON_ID]: copy(r.metadata) } } : {};
      const flow = r.activityType === "CREDIT" && typeof r.isExternal === "boolean" ? { flow: { is_external: r.isExternal } } : {};
      const metadata = Object.keys(own).length || Object.keys(flow).length ? { ...own, ...flow } : null;
      const row: FakeRow = {
        id: this.newId("row"), accountId: String(r.accountId), assetId, activityType: String(r.activityType), subtype: text(r.subtype), status: "POSTED",
        date: canonicalSeconds(seconds).replace(/Z$/, "+00:00"), quantity: trade ? text(r.quantity) : null, unitPrice: trade ? text(r.unitPrice) : null,
        amount: text(r.amount), fee: text(r.fee) ?? "0", tax: text(r.tax) ?? "0", currency: String(r.currency), needsReview: false, comment: text(r.comment),
        sourceRecordId: typeof r.sourceRecordId === "string" && r.sourceRecordId.trim() ? PREFIX + r.sourceRecordId.trim() : null, metadata, seq: ++this.seq,
      };
      this.rows.push(row);
      persisted.push({ index: rows.indexOf(r), activityId: row.id });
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

  /** Cash, and per asset the quantity and FIFO cost basis, from the account's POSTED rows by instant. */
  private computeHoldings(accountId: string): HostHolding[] {
    const rows = this.rows
      .filter((r) => r.accountId === accountId && r.status === "POSTED")
      .map((r) => ({ r, at: instantSeconds(r.date)! }))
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
    // Wealthfolio's holdings are floats.
    const float = (f: Fraction) => Number(f.num) / Number(f.den);
    const out: HostHolding[] = [{
      holdingType: "cash", instrument: { id: "cash:INR", symbol: "INR", currency: "INR" }, localCurrency: "INR",
      quantity: Number(cash.toString()), costBasis: { local: Number(cash.toString()) },
    }];
    for (const [assetId, q] of lots) {
      const quantity = q.reduce((s, l) => s.add(l.quantity), Decimal.ZERO);
      if (quantity.isZero()) continue;
      const cost = q.reduce((s, l) => s.add(l.cost), Fraction.ZERO);
      const a = this.assets.find((x) => x.id === assetId);
      out.push({
        holdingType: "security", instrument: { id: assetId, symbol: a?.symbol ?? null, exchangeMic: a?.exchangeMic ?? null, currency: a?.quoteCcy ?? null },
        localCurrency: "INR", quantity: Number(quantity.toString()), costBasis: { local: float(cost) },
      });
    }
    return out;
  }
}

/** A clock for tests: `sleep` moves time on at once (after letting pending callbacks run). */
export function fakeClock(start = 0): { now(): number; sleep(ms: number): Promise<void>; advance(ms: number): void } {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/** Deterministic randomness for tests: salts and generations numbered from 1. */
export function fakeRandom(): { salt(): string; generation(): string } {
  let salts = 0;
  let generations = 0;
  return {
    salt: () => (++salts).toString(16).padStart(64, "0"),
    generation: () => `gen-${++generations}`,
  };
}
