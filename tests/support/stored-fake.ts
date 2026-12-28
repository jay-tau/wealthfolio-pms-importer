// Test helper: an in-memory fake of the account's stored state (spec §4.2, §7.2), and stored rows made
// from expected.json activities with node:crypto, independently of the core's own record IDs.

import { createHash } from "node:crypto";
import {
  type AccountRecord, type BuildResult, type DropAnalysis, type Interval, type Listings, type StoredActivity, type StoredState,
  STORAGE_PAYLOAD_LIMIT, accountKey, analyseDrop, effectiveTimezone, timezoneMatches, build, commit, intervalKey, isValidGeneration, localDateOf, parseRecord, periodRefusal, recordPayloadBytes, recordWithBatch,
  serializeRecord,
} from "../../src/core/index.ts";
import { Decimal, type Statement } from "../../src/wealthspectrum/index.ts";

export const SALT = "made-up-salt";

export interface Fake {
  accountId: string;
  activities: StoredActivity[];
  record?: AccountRecord;
  /**
   * Add-on storage, by key, written through the core's key helpers: `account:<accountId>` (`record`
   * as serializeRecord writes it) and `interval:<accountId>:<generation>:<date>`.
   */
  storage: Record<string, unknown>;
  /** Counts generations made, for fresh made-up ones ("G1", "G2", …). */
  generations: number;
}

export const emptyFake = (accountId = "acct-1"): Fake => ({ accountId, activities: [], storage: {}, generations: 0 });
/** Stored rows are never mutated in place, so a shallow copy is a snapshot; the record's arrays are copied too. */
export const cloneFake = (f: Fake): Fake => ({
  accountId: f.accountId, activities: [...f.activities], ...(f.record ? { record: copyRecord(f.record) } : {}),
  storage: { ...f.storage }, generations: f.generations,
});
const copyRecord = (r: AccountRecord): AccountRecord => ({ ...r, intervalDates: [...r.intervalDates], ...(r.batch ? { batch: { ...r.batch } } : {}) });
/**
 * The record as the host hands it to the core: a deep-frozen copy, so a core function that changed
 * the caller's record in place (say, merging `intervalDates` into it) throws in every test.
 */
export function frozenRecord(r: AccountRecord): AccountRecord {
  const c = copyRecord(r);
  Object.freeze(c.intervalDates);
  if (c.batch) Object.freeze(c.batch);
  return Object.freeze(c);
}
export const setKey = (f: Fake, generation: string, date: string, i: Interval) => {
  f.storage[intervalKey(f.accountId, generation, date)] = i;
};
export const deleteKey = (f: Fake, generation: string, date: string) => {
  delete f.storage[intervalKey(f.accountId, generation, date)];
};
export const getKey = (f: Fake, generation: string, date: string) => {
  reads.getKey++;
  return f.storage[intervalKey(f.accountId, generation, date)] as Interval | undefined;
};
/** Every stored interval key of the account, by generation then date (parsed from the key strings). */
export function keysOf(f: Fake): Record<string, Record<string, Interval>> {
  const out: Record<string, Record<string, Interval>> = {};
  const prefix = `interval:${f.accountId}:`;
  for (const [k, v] of Object.entries(f.storage)) {
    if (!k.startsWith(prefix)) continue;
    const [g, d] = k.slice(prefix.length).split(":");
    (out[g] ??= {})[d] = v as Interval;
  }
  return out;
}
/** The keys under the record's generation, as the host reads them: one per date in `intervalDates`. */
export const currentKeys = (f: Fake): Record<string, Interval> => {
  if (!f.record) return {};
  const out: Record<string, Interval> = {};
  for (const d of f.record.intervalDates) {
    const i = getKey(f, f.record.generation, d);
    if (i) out[d] = i;
  }
  return out;
};
/** Interval keys read through `view`, to check that a refusal reads none. */
export const reads = { intervals: 0, getKey: 0, builds: 0 };
/**
 * The stored state as the host hands it over. The fake fetches the record's interval keys eagerly,
 * when the view is built (each fetch counted in `reads.getKey`), and none for a record being
 * forgotten or with an invalid generation; the proxy then counts the core's own accesses to them
 * (`reads.intervals`), so a test can check that a refusal reads none.
 */
export const view = (f: Fake): StoredState => {
  // The host reads no interval key for a record being forgotten, or whose generation no key can
  // carry (parseRecord refuses such a record before any key is named).
  const keys = f.record?.forgetting || (f.record && !isValidGeneration(f.record.generation)) ? {} : currentKeys(f);
  const intervals = new Proxy(keys, {
    get(t, k) {
      if (typeof k === "string") reads.intervals++;
      return Reflect.get(t, k);
    },
    ownKeys(t) {
      reads.intervals++;
      return Reflect.ownKeys(t);
    },
  });
  return { activities: f.activities, ...(f.record ? { record: frozenRecord(f.record) } : {}), intervals };
};

/** Analyse a drop against the fake, built with the pinned timezone. */
export function analyse(f: Fake, statement: Statement, listings: Listings, timezoneNow: string | undefined): { built: BuildResult; analysis: DropAnalysis } {
  // The pinned zone, or Wealthfolio's effective one at the first import (unset means UTC).
  const timezone = f.record ? f.record.timezone : effectiveTimezone(timezoneNow);
  // As the host does: the period gate first, before the build and before any interval key is read.
  if (periodRefusal(statement)) {
    const none: BuildResult = { activities: [], trades: [], dayCounts: {}, timezone, problems: [] };
    const stored = { activities: f.activities, ...(f.record ? { record: frozenRecord(f.record) } : {}), intervals: {} };
    return { built: none, analysis: analyseDrop({ statement, built: none, stored, listings, salt: SALT, timezoneNow }) };
  }
  reads.builds++;
  const built = build(statement, listings, timezone, f.activities);
  if (built.problems.length) throw new Error(`build problems: ${built.problems.map((p) => p.code).join(", ")}`);
  return { built, analysis: analyseDrop({ statement, built, stored: view(f), listings, salt: SALT, timezoneNow }) };
}

/**
 * The host's write protocol against the fake: write the record with the batch, store `rows`, then
 * step 4 (the interval keys under the record's generation, then the record). `crash` stops after
 * storing the rows; `crashInStep4` after writing that many of the interval keys. Wealthfolio's
 * timezone setting is re-read for the read-back (`timezoneNow`) and again just before the record
 * write (`timezoneBeforeRecord`, default the same); either may be the raw unset value, undefined.
 */
export function importInto(
  f: Fake, analysis: DropAnalysis, rows: StoredActivity[],
  opts: { crash?: boolean; crashInStep4?: number; timezoneBeforeImport?: string; timezoneNow?: string; timezoneBeforeRecord?: string } = {},
): void {
  // The write helpers get frozen copies too: they must return new records, never change their input.
  // Step 2: the staged record is installed only by writing it, and what the fake holds from then on
  // is read back from that serialized write: a batch never written can't be found later.
  const staged = recordWithBatch(analysis, f.record ? frozenRecord(f.record) : undefined, `G${f.generations + 1}`);
  if (staged.generation === `G${f.generations + 1}`) f.generations++;
  writeRecord(f, staged);
  if (!f.record) throw new Error("the staged record wasn't installed");
  // Step 3: the timezone, re-read just before `import`: on a mismatch nothing is sent (round 25).
  if ("timezoneBeforeImport" in opts && !timezoneMatches(f.record.timezone, opts.timezoneBeforeImport)) {
    throw new Error("Wealthfolio's timezone changed before import: nothing is sent and the batch stays open");
  }
  f.activities.push(...rows);
  if (opts.crash) return;
  const now = "timezoneNow" in opts ? opts.timezoneNow : f.record.timezone;
  const c = commit(analysis, frozenRecord(f.record), f.activities, { timezoneNow: now });
  if (!c.ok) throw new Error(`commit refused: ${JSON.stringify(c)}`);
  const entries = Object.entries(c.intervals);
  for (const [d, i] of entries.slice(0, opts.crashInStep4 ?? entries.length)) setKey(f, f.record.generation, d, i);
  if (opts.crashInStep4 !== undefined) return;
  // The last moment: the timezone again, right before the record write publishes the checkpoint.
  const beforeRecord = "timezoneBeforeRecord" in opts ? opts.timezoneBeforeRecord : now;
  if (!timezoneMatches(f.record.timezone, beforeRecord)) throw new Error("Wealthfolio's timezone changed before the checkpoint: the batch stays open");
  writeRecord(f, c.record);
}

/**
 * The fake as the host would find it after a restart: the record re-read from its serialized write
 * (none if it never reached storage), so a batch that was never written can't be used (round 25).
 */
export function reloadFake(f: Fake): Fake {
  const text = f.storage[accountKey(f.accountId)];
  const record = typeof text === "string" ? parseRecord(text) : undefined;
  if (typeof text === "string" && !record) throw new Error("the stored record doesn't parse");
  const { record: _, ...rest } = f;
  return { ...rest, activities: [...f.activities], storage: { ...f.storage }, ...(record ? { record } : {}) };
}

/**
 * Writes the record as the host would: serialized (spec §7.2), checked against the host's storage
 * limit, then read back through the core's parser, so every test round-trips the stored form.
 */
export function writeRecord(f: Fake, record: AccountRecord): void {
  const text = serializeRecord(record);
  if (recordPayloadBytes(f.accountId, record) > STORAGE_PAYLOAD_LIMIT) throw new Error("record over the storage limit");
  const back = parseRecord(text);
  if (!back) throw new Error(`record doesn't parse back: ${text}`);
  f.storage[accountKey(f.accountId)] = text;
  f.record = back;
}

/** A planned row as Wealthfolio would store it (what `getAll` returns, normalised). */
/**
 * A planned row as Wealthfolio would store it and the host read it back: the instant parsed from the
 * payload's `date` (what's actually sent), its local date read in the pinned timezone.
 */
export function storedFromPlan(a: DropAnalysis["plan"][number], timezone = "Asia/Kolkata"): StoredActivity {
  const r = a.row;
  const ms = Date.parse(r.date);
  const out: StoredActivity = {
    recordId: r.sourceRecordId, activityType: r.activityType, instant: new Date(ms).toISOString().slice(0, 19) + "+00:00", localDate: localDateOf(ms, timezone),
    amount: Decimal.parse(r.amount), fee: Decimal.parse(r.fee), tax: Decimal.parse(r.tax), currency: r.currency, status: "POSTED",
  };
  if (r.subtype) out.subtype = r.subtype;
  if (r.assetId) out.assetId = r.assetId;
  if (r.quantity) out.quantity = Decimal.parse(r.quantity);
  if (r.unitPrice) out.unitPrice = Decimal.parse(r.unitPrice);
  if (r.metadata) out.metadata = { ...r.metadata };
  if (r.isExternal !== undefined) out.isExternal = r.isExternal;
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Rows from expected.json

export interface TradeRow {
  side: "BUY" | "SELL"; name: string; exchange: "NSE" | "BSE"; tradeDate: string; settlementDate: string; quantity: string;
  printedUnitPrice: string; brkg: string; unitPrice: string; amount: string; stt: string; settlementAmount: string;
}
export interface Act {
  date: string; order: number; type: string; trade?: string; sttOf?: string; rounding?: string; amount?: string;
  subtype?: string; isExternal?: boolean; record?: [string, string, string, number]; status?: string;
}
export type Securities = Record<string, { isin: string; nameHash: string }>;

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const pad = (n: number) => String(n).padStart(2, "0");
export const idOf = (tuple: unknown[]) => "ws1:" + sha(JSON.stringify(tuple));
/** 09:00:00 + order seconds in Asia/Kolkata, as a UTC instant. */
export const kolkataInstant = (date: string, order: number) => `${date}T03:30:${pad(order)}+00:00`;

/** The trade tuples of a list, with `n` counted over the list in order. */
export function tupleTable(acts: Act[], table: Record<string, TradeRow>, securities: Securities): Map<string, unknown[]> {
  const counts = new Map<string, number>();
  const tuples = new Map<string, unknown[]>();
  for (const a of acts) {
    const id = a.trade ?? a.sttOf;
    if (!id || tuples.has(id)) continue;
    const t = table[id];
    const key = ["trade", securities[t.name].isin, t.tradeDate, t.settlementDate, t.side, t.exchange, t.quantity, t.printedUnitPrice, t.brkg];
    const k = JSON.stringify(key);
    const n = counts.get(k) ?? 0;
    counts.set(k, n + 1);
    tuples.set(id, [...key, n]);
  }
  return tuples;
}

/** The record ID of an expected activity. */
export function expectedId(a: Act, tuples: Map<string, unknown[]>): string {
  if (a.rounding !== undefined) return idOf(["rounding", a.date]);
  if (a.type === "DEPOSIT") return idOf(a.record!);
  if (a.sttOf) return idOf(["stt", ...tuples.get(a.sttOf)!]);
  return idOf(tuples.get(a.trade!)!);
}

/** An expected activity as the host would read it back. */
export function storedFromExpected(a: Act, table: Record<string, TradeRow>, securities: Securities, tuples: Map<string, unknown[]>, listings: Listings): StoredActivity {
  const base = {
    recordId: expectedId(a, tuples), instant: kolkataInstant(a.date, a.order), localDate: a.date,
    fee: Decimal.ZERO, tax: Decimal.ZERO, currency: "INR", status: "POSTED",
  };
  if (a.rounding !== undefined) {
    const r = Decimal.parse(a.rounding);
    return r.sign() > 0
      ? { ...base, activityType: "CREDIT", subtype: "REFUND", isExternal: false, amount: r }
      : { ...base, activityType: "FEE", amount: r.neg() };
  }
  if (a.type === "DEPOSIT") return { ...base, activityType: "DEPOSIT", amount: Decimal.parse(a.amount!) };
  if (a.sttOf) return { ...base, activityType: "FEE", amount: Decimal.parse(table[a.sttOf].stt) };
  const t = table[a.trade!];
  const sec = securities[t.name];
  const out: StoredActivity = {
    ...base, activityType: t.side, quantity: Decimal.parse(t.quantity), unitPrice: Decimal.parse(t.unitPrice), amount: Decimal.parse(t.amount),
    metadata: { settlementDate: t.settlementDate, stt: t.stt, settlementAmount: (t.side === "BUY" ? "-" : "") + t.settlementAmount, nameHash: sec.nameHash },
  };
  const assetId = listings[sec.isin]?.assetId;
  if (assetId) out.assetId = assetId;
  return out;
}
