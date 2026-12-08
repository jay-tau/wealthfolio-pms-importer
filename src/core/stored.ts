// Stored state (spec §4.2, §7.2): the account's add-on activities as the host layer hands them over
// after normalising what `activities.getAll` returns, and the add-on storage record and intervals.
// Plain data; the core never reads Wealthfolio itself.
//
// The normalised economic form of an activity (C11's field list) is defined here too, because the
// committed-history digest, the plan hash and the overlap comparison all use it.

import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate } from "../wealthspectrum/types.ts";
import type { BuiltActivity, TradeMetadata } from "./build.ts";
import { canonicalInstant, compareInstants } from "./instant.ts";
import { sha256Hex } from "./sha256.ts";

export { canonicalInstant };

/** One stored add-on activity, normalised (spec §4.2). Foreign rows aren't in this list. */
export interface StoredActivity {
  /** The record ID as sent (`ws1:…`), the `addon:<id>:` prefix stripped. */
  recordId: string;
  /** Wealthfolio's activity type; the add-on writes BUY, SELL, FEE, DEPOSIT and CREDIT. */
  activityType: string;
  subtype?: string;
  /** Undefined for cash rows (Wealthfolio's "" is normalised away). */
  assetId?: string;
  /** The stored time as a UTC instant, RFC 3339. */
  instant: string;
  /** The instant's date in the pinned timezone. */
  localDate: LocalDate;
  quantity?: Decimal;
  unitPrice?: Decimal;
  amount: Decimal;
  fee: Decimal;
  tax: Decimal;
  currency: string;
  /** The add-on's metadata, unwrapped from `metadata.addons[<add-on id>]`. */
  metadata?: Readonly<Record<string, unknown>>;
  /** Wealthfolio's status; only "POSTED" rows count. */
  status: string;
  /** `metadata.flow.is_external`, read for CREDIT rows. */
  isExternal?: boolean;
  /** Wealthfolio flags the row for review. */
  needsReview?: boolean;
}

/** The feasibility interval (spec §3.4) at the end of a ledger date. */
export interface Interval {
  lo: Decimal;
  hi: Decimal;
}

/** An import in progress (spec §7.2). */
export interface Batch {
  from: LocalDate;
  to: LocalDate;
  planHash: string;
  /**
   * When the batch's latest mark was made (epoch milliseconds): written just before its rows are
   * handed to `import`, so a failure between the two leaves a mark with no call behind it.
   * Wealthfolio may still write the rows after its client gives up waiting, so a marked batch is
   * never released, and while the mark is unsettled, Forget reads the account's activities only once
   * its hold has expired (an earlier snapshot could miss rows still to land; spec §7.2, §7.3).
   */
  submittedAt?: number;
  /**
   * That submission's own identity, drawn at random as the mark is written: what a session's hold
   * on it is keyed by (spec §7.2). The time can't be: two submissions can share a millisecond, or
   * repeat one across a clock correction or across generations. Exactly with `submittedAt`.
   */
  submissionId?: string;
  /**
   * The asset each ISIN's trades were handed to `import` with explicitly (ISIN → asset ID), written
   * with the submitted mark: 3.13.1 drops a sent ID whose asset is gone or no longer that identity
   * and resolves another, so a recovery must find the batch's trades on exactly these assets, never
   * adopt the substitute (spec §7.2). Only with `submittedAt`.
   */
  assets?: Record<string, string>;
  /**
   * The latest submission settled: `import` resolved with a summary (whatever it said), so none of
   * its writes is still pending (spec §7.2's second stated assumption). Absent while it's uncertain
   * (a rejection, a lost reply, a crash): its missing rows wait (spec §7.2). Only with
   * `submittedAt`; a new submission's mark clears it.
   */
  settled?: true;
}

/** `account:<accountId>` (spec §7.2). */
export interface AccountRecord {
  /** SHA-256(salt + client code). */
  fingerprint: string;
  /** The timezone pinned at the first import. */
  timezone: string;
  /** Random, made with the record; interval keys carry it, and only the current one's are read. */
  generation: string;
  /** The last committed date, or null before the first import finished. */
  to: LocalDate | null;
  /** Digest of every committed add-on activity (dated ≤ `to`). */
  digest: string;
  /** Every date the record has written, or is about to write, an interval key for; sorted. */
  intervalDates: LocalDate[];
  batch?: Batch;
  /** Set while "Forget this account" runs (spec §7.3): drops are refused. */
  forgetting?: boolean;
}

export interface StoredState {
  /** The account's add-on activities, any status. */
  activities: readonly StoredActivity[];
  /** Undefined before the first import wrote one. */
  record?: AccountRecord;
  /**
   * The `interval:<accountId>:<generation>:<date>` values the host read for the record's
   * `intervalDates` under its generation, by date. Only those dated ≤ the record's `to` are
   * committed; the core ignores the rest (left by an unfinished step 4).
   */
  intervals: Readonly<Record<LocalDate, Interval>>;
}

export const accountKey = (accountId: string) => `account:${accountId}`;
export const intervalKey = (accountId: string, generation: string, date: LocalDate) => `interval:${accountId}:${generation}:${date}`;

/** The committed interval keys: dated ≤ the record's `to` (none when `to` is null). */
export function committedIntervals(stored: StoredState): Record<LocalDate, Interval> {
  const to = stored.record?.to;
  const out: Record<LocalDate, Interval> = {};
  if (!to) return out;
  for (const [d, i] of Object.entries(stored.intervals)) if (d <= to) out[d] = i;
  return out;
}

export const isPosted = (a: StoredActivity) => a.status === "POSTED";

/** A stored BUY or SELL's add-on metadata, when it has the four expected string fields. */
export function tradeMetadata(a: StoredActivity): TradeMetadata | undefined {
  const m = a.metadata;
  if (!m || (a.activityType !== "BUY" && a.activityType !== "SELL")) return undefined;
  const { settlementDate, stt, settlementAmount, nameHash } = m;
  if (typeof settlementDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(settlementDate)) return undefined;
  if (typeof stt !== "string" || Decimal.tryParse(stt) === undefined) return undefined;
  if (typeof settlementAmount !== "string" || Decimal.tryParse(settlementAmount) === undefined) return undefined;
  // Taken as stored, not trimmed: a committed row's metadata is in the digest, so a malformed
  // nameHash on it already refuses the drop (C3); trimming it is masked by that (round 12: an equivalent mutant).
  if (typeof nameHash !== "string") return undefined;
  return { settlementDate, stt, settlementAmount, nameHash };
}

/**
 * The cash a stored activity moves in Wealthfolio, signed. The add-on's rows always have fee and tax
 * 0 (C11 and the digest check that), so only the amount counts. Other types move nothing here; a
 * stored row of another type fails C11 or the digest.
 */
export function storedCash(a: StoredActivity): Decimal {
  switch (a.activityType) {
    case "BUY":
    case "FEE":
      return a.amount.neg();
    case "SELL":
    case "DEPOSIT":
    case "CREDIT":
      return a.amount;
    default:
      return Decimal.ZERO;
  }
}

// ---------------------------------------------------------------------------------------------------
// Normalised economic fields (spec §6 C11, §7.2 digest and planHash).

/**
 * An activity's normalised fields, each as canonical text (or null when the activity has none).
 *
 * C11 compares `localDate` and `dayOrder` rather than the instant (spec §6 C11, §3.7), where
 * `dayOrder` is a global rank: a stored row's rank by exact instant among all compared rows, across
 * dates, against its planned row's rank by (date, same-day order) among the same rows. A tz database
 * update can move every rebuilt instant for dates already imported, while the stored rows stay right
 * (09:00 + k on their date). The digest covers stored rows only, so it keeps the stored `instant`;
 * the plan hash uses `localDate` and each row's same-day order (not a global rank), so a recovery
 * after such an update hashes the same.
 */
export interface Economic {
  recordId: string;
  type: string;
  subtype: string | null;
  asset: string | null;
  /** The exact instant in UTC with all its fractional digits (digest only; null elsewhere). */
  instant: string | null;
  localDate: string;
  /** 1-based order: C11's global rank, the plan hash's same-day order; null in the digest. */
  dayOrder: number | null;
  quantity: string | null;
  unitPrice: string | null;
  amount: string;
  fee: string;
  tax: string;
  currency: string;
  /** CREDIT rows only. */
  isExternal: boolean | null;
  /** Canonical JSON (sorted keys), or null. */
  metadata: string | null;
}

/** The fields C11 compares (spec §6). */
export const ECONOMIC_FIELDS = ["type", "subtype", "asset", "localDate", "dayOrder", "quantity", "unitPrice", "amount", "fee", "tax", "currency", "isExternal", "metadata"] as const;
export type EconomicField = (typeof ECONOMIC_FIELDS)[number];


function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

const decText = (d: Decimal | undefined) => (d === undefined ? null : d.toString());
const decString = (s: string | undefined) => {
  if (s === undefined) return null;
  const d = Decimal.tryParse(s);
  return d === undefined ? `invalid:${s}` : d.toString();
};

/** A stored activity's fields; `dayOrder` is its global rank by exact instant among the compared stored activities (C11), or null. */
export function economicOfStored(a: StoredActivity, dayOrder: number | null = null): Economic {
  return {
    recordId: a.recordId,
    type: a.activityType,
    subtype: a.subtype ?? null,
    asset: a.assetId ?? null,
    instant: canonicalInstant(a.instant),
    localDate: a.localDate,
    dayOrder,
    quantity: decText(a.quantity),
    unitPrice: decText(a.unitPrice),
    amount: a.amount.toString(),
    fee: a.fee.toString(),
    tax: a.tax.toString(),
    currency: a.currency,
    isExternal: a.activityType === "CREDIT" ? (a.isExternal ?? null) : null,
    metadata: a.metadata === undefined ? null : canonicalJson(a.metadata),
  };
}

/**
 * A planned activity's fields. `asset` is the row's `assetId` when the confirmed listing has one,
 * else null; `dayOrder` its same-day order unless given (C11 gives its global rank); no instant.
 */
export function economicOfPlanned(a: BuiltActivity, dayOrder: number = a.order): Economic {
  const r = a.row;
  return {
    recordId: r.sourceRecordId,
    type: r.activityType,
    subtype: r.subtype ?? null,
    asset: r.assetId ?? null,
    instant: null,
    localDate: a.localDate,
    dayOrder,
    quantity: decString(r.quantity),
    unitPrice: decString(r.unitPrice),
    amount: decString(r.amount)!,
    fee: decString(r.fee)!,
    tax: decString(r.tax)!,
    currency: r.currency,
    isExternal: r.activityType === "CREDIT" ? (r.isExternal ?? null) : null,
    metadata: r.metadata === undefined ? null : canonicalJson(r.metadata),
  };
}

/**
 * The fields on which two activities with one record ID differ. (Equivalent mutants, round 14:
 * planned fees and taxes are always zero, so comparing them more loosely changes nothing on valid
 * plans.)
 */
export function economicDifferences(a: Economic, b: Economic): EconomicField[] {
  return ECONOMIC_FIELDS.filter((f) => a[f] !== b[f]);
}

// Record IDs are lowercase hexadecimal after "ws1:", so a locale-aware sort orders them as this
// code-unit sort does (round 14: an equivalent mutant in the collations tested).
const hashList = (xs: Economic[]) =>
  sha256Hex(canonicalJson([...xs].sort((a, b) => (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0))));

/**
 * The committed-history digest (spec §7.2): SHA-256 over the economic fields of every POSTED stored
 * add-on activity dated ≤ `to`, in record-ID order. With `to` null it's the digest of nothing.
 */
export function digestOf(activities: readonly StoredActivity[], to: LocalDate | null): string {
  return hashList(to === null ? [] : activities.filter((a) => isPosted(a) && a.localDate <= to).map((a) => economicOfStored(a)));
}

/**
 * planHash (spec §7.2): SHA-256 over every row the drop stores or finds already stored, in record-ID
 * order, with each row's local date and same-day order (not its instant). A trade's asset is its
 * confirmed listing (symbol and exchange), not the `assetId`: the host may learn an `assetId` from
 * the stored trades between a crash and its recovery (spec §5), and the recovered drop must hash the
 * same.
 */
export function planHash(plan: readonly BuiltActivity[]): string {
  return hashList(plan.map((a) => ({
    ...economicOfPlanned(a),
    asset: a.row.exchangeMic === undefined ? null : `${a.row.symbol}@${a.row.exchangeMic}@${a.row.instrumentType}`,
  })));
}

/** Stored activities by exact instant, then record ID (carry-in order, spec §3.6; replay ranks). */
export const byInstant = (a: StoredActivity, b: StoredActivity) =>
  compareInstants(a.instant, b.instant) || (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0);

/** Each stored activity's 1-based rank among the stored activities of its local date, by instant. */
export function dayRanks(activities: readonly StoredActivity[]): Map<StoredActivity, number> {
  const byDate = new Map<LocalDate, StoredActivity[]>();
  for (const a of activities) {
    const day = byDate.get(a.localDate);
    if (day) day.push(a);
    else byDate.set(a.localDate, [a]);
  }
  const out = new Map<StoredActivity, number>();
  for (const day of byDate.values()) [...day].sort(byInstant).forEach((a, i) => out.set(a, i + 1));
  return out;
}
