// Add-on storage (spec §7.2): every key named exactly, since storage can't list keys.
//
//   salt                                       64 lowercase hex characters, created once
//   account:<accountId>                        the account record (core/record.ts's exact form)
//   interval:<accountId>:<generation>:<date>   ["<lo>","<hi>"]: canonical decimal text, lo ≤ hi
//   client:<fingerprint>                       the account chosen for this client (§8 step 2)
//   isin:<ISIN>, listing:…, asset:…            confirmed listings and their owners (listings.ts)
//   listing-name:<ISIN>                        [listing identity text, display name] (Settings only)
//   fix-listing, fix-listing-revision           the pending repair and its durable revision
//
// Writes are checked against Wealthfolio's key charset and its 250,000-byte payload limit before
// they're sent, so a write the host would refuse is a typed error here first. A value read back
// must be exactly a form this add-on writes; anything else is a typed host error (or, for the
// account record, "unreadable", which the core refuses as `generation`). Display names are optional.

import {
  type AccountRecord, type Interval, MAX_STORAGE_KEY_LENGTH, STORAGE_PAYLOAD_LIMIT, accountKey, addDays, digestOf, intervalKey, parseRecord, serializeRecord,
  isKnownTimezone, storagePayloadBytes,
} from "../core/index.ts";
import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate } from "../wealthspectrum/types.ts";
import { type HostDeps, PendingHolds } from "./deps.ts";
import { HostError, asHostError } from "./errors.ts";
import { validAssetId } from "./ids.ts";
import type { HostPort, Random } from "./port.ts";
import type { KeyedQueue } from "./lock.ts";

export const SALT_KEY = "salt";
export const FIX_LISTING_KEY = "fix-listing";
export const FIX_REVISION_KEY = "fix-listing-revision";
const SALT = /^[0-9a-f]{64}$/;
/** Wealthfolio's storage keys (v3.13.1, `validate_storage_key`): 1 to 128 of A–Z a–z 0–9 _ . : - */
export const STORAGE_KEY = new RegExp(`^[A-Za-z0-9_.:-]{1,${MAX_STORAGE_KEY_LENGTH}}$`);

/** The account chosen for a client, by the drop's fingerprint (spec §8 step 2). */
export const clientKey = (fingerprint: string) => `client:${fingerprint}`;

/** A storage write, refused here when Wealthfolio would refuse it. */
export async function storageWrite(host: HostPort, key: string, value: string): Promise<void> {
  if (!STORAGE_KEY.test(key)) throw new HostError("storage-key");
  if (storagePayloadBytes(key, value) > STORAGE_PAYLOAD_LIMIT) throw new HostError("storage-limit");
  try {
    await host.storageSet(key, value);
  } catch (e) {
    throw asHostError(e, "storage.set");
  }
}

export async function storageRead(host: HostPort, key: string): Promise<string | null> {
  if (!STORAGE_KEY.test(key)) throw new HostError("storage-key");
  try {
    return await host.storageGet(key);
  } catch (e) {
    throw asHostError(e, "storage.get");
  }
}

export async function storageDelete(host: HostPort, key: string): Promise<void> {
  if (!STORAGE_KEY.test(key)) throw new HostError("storage-key");
  try {
    await host.storageDelete(key);
  } catch (e) {
    throw asHostError(e, "storage.delete");
  }
}

// ---------------------------------------------------------------------------------------------------
// Salt

/**
 * Whether a value is a salt: text (`RegExp.test` would coerce `["…"]` to its hex) of 64 lowercase hex
 * characters. The reader and the writer share it: only a salt it accepts is written or read back.
 */
export const isSalt = (v: unknown): v is string => typeof v === "string" && SALT.test(v);

/** The stored salt, or undefined before it's made. */
export async function readSalt(host: HostPort): Promise<string | undefined> {
  const text = await storageRead(host, SALT_KEY);
  if (text === null) return undefined;
  if (!isSalt(text)) throw new HostError("salt-malformed");
  return text;
}

/**
 * The salt, created once: read, and made only when there's none. Serialised in-process on the queue's
 * "salt" key, so two first runs can't make two.
 */
export function ensureSalt(host: HostPort, random: Random, locks: KeyedQueue, assertCurrent?: () => void, onWrite?: (write: Promise<void>) => void): Promise<string> {
  return locks.run(SALT_KEY, async () => {
    const stored = await readSalt(host);
    assertCurrent?.();
    if (stored !== undefined) return stored;
    if ((await storageRead(host, FIX_LISTING_KEY)) !== null) throw new HostError("fixing-listing");
    assertCurrent?.();
    const salt: unknown = random.salt();
    if (!isSalt(salt)) throw new RangeError("a salt is 64 lowercase hex characters");
    const write = storageWrite(host, SALT_KEY, salt);
    onWrite?.(write);
    await write;
    return salt;
  });
}

// ---------------------------------------------------------------------------------------------------
// The account record

export type RecordRead =
  | { kind: "none" }
  | { kind: "ok"; record: AccountRecord; text: string }
  /** Stored, but not a record this add-on wrote (spec §7.2): the core refuses the drop (`generation`). */
  | { kind: "unreadable"; text: string };

const HASH = /^[0-9a-f]{64}$/;

/**
 * Whether a parsed record is one the write protocol or Forget can have written (spec §7.2): SHA-256
 * fingerprint, digest and plan hash; a timezone this runtime's timezone database knows (staging only
 * ever pins one it could book dates in: one `Intl.DateTimeFormat` refuses isn't); and `to: null` only
 * with a batch (step 2 writes the first record with its batch, and only the checkpoint sets `to`),
 * its digest then the empty one.
 */
export function reachableRecord(r: AccountRecord): boolean {
  if (!HASH.test(r.fingerprint) || !HASH.test(r.digest) || r.timezone === "" || r.timezone.trim() !== r.timezone || !isKnownTimezone(r.timezone)) return false;
  if (r.batch && !HASH.test(r.batch.planHash)) return false;
  if (r.to === null && (!r.batch || r.digest !== digestOf([], null))) return false;
  // Dates: a batch starts no later than the day after the checkpoint (C2's gap rule), and every
  // listed date after the checkpoint (every one, before the first) is one of the batch's: only
  // step 2 lists dates past `to`, and the checkpoint or a release takes them off again.
  if (r.batch && r.to !== null && r.batch.from > addDays(r.to, 1)) return false;
  // A mark only on a batch with rows past the checkpoint: one that ends by `to` has every row stored
  // already (C11), so step 3 never marks it.
  if (r.batch?.submittedAt !== undefined && r.to !== null && r.batch.to <= r.to) return false;
  const uncommitted = r.intervalDates.filter((d) => r.to === null || d > r.to);
  if (uncommitted.some((d) => !r.batch || d < r.batch.from || d > r.batch.to)) return false;
  // Bindings only as the mark writes them: at least one, each a storable asset ID, no asset twice.
  const bound = r.batch?.assets === undefined ? undefined : Object.values(r.batch.assets);
  if (bound !== undefined && (bound.length === 0 || new Set(bound).size !== bound.length || !bound.every(validAssetId))) return false;
  return true;
}

/**
 * The record, read back only in the exact text serializeRecord writes (as every stored form here),
 * and only in a state the add-on can have written; anything else is unreadable.
 */
/**
 * The record's exact text (null: none), for a read that compares it with what an earlier one saw:
 * its holds start as readRecord starts them, so a mark first seen here starts its ten minutes too.
 */
export async function readRecordText(host: HostPort, accountId: string, session?: Session): Promise<string | null> {
  const read = await readRecord(host, accountId, session);
  return read.kind === "none" ? null : read.text;
}

export async function readRecord(host: HostPort, accountId: string, session?: Session): Promise<RecordRead> {
  const text = await storageRead(host, accountKey(accountId));
  if (text === null) return { kind: "none" };
  const record = parseRecord(text);
  const read: RecordRead = record && serializeRecord(record) === text && reachableRecord(record) ? { kind: "ok", record, text } : { kind: "unreadable", text };
  // Whoever reads the record first in a session starts its holds (spec §7.2, §7.3): an unsettled
  // mark's, and an unreadable text's (whether that holds a submission can't be known).
  if (session) {
    if (read.kind === "ok") {
      const b = read.record.batch;
      if (b?.submissionId !== undefined && b.settled !== true) session.holds.seen(PendingHolds.key(accountId, b.submissionId), session.clock);
    } else session.holds.seen(PendingHolds.unreadableKey(accountId, read.text), session.clock);
  }
  return read;
}

/** A session's holds and clock: what a record read registers a hold with. */
export type Session = Pick<HostDeps, "holds" | "clock">;

/**
 * The stand-in the core gets for an unreadable record: its generation is one no key can carry, so
 * analyseDrop refuses the drop (`generation`, C3) before reading anything else but the period.
 */
export const UNREADABLE_RECORD: AccountRecord = Object.freeze({
  fingerprint: "", timezone: "", generation: "", to: null, digest: "", intervalDates: Object.freeze([]) as unknown as LocalDate[],
});

export async function writeRecord(host: HostPort, accountId: string, record: AccountRecord): Promise<void> {
  await storageWrite(host, accountKey(accountId), serializeRecord(record));
}

// ---------------------------------------------------------------------------------------------------
// Interval keys

export const serializeInterval = (i: Interval): string => JSON.stringify([i.lo.toString(), i.hi.toString()]);

/** An interval read back, or undefined unless it's exactly what serializeInterval writes. */
export function parseInterval(text: string): Interval | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== "string" || typeof v[1] !== "string") return undefined;
  const lo = Decimal.tryParse(v[0]);
  const hi = Decimal.tryParse(v[1]);
  if (lo === undefined || hi === undefined || lo.gt(hi)) return undefined;
  const out = { lo, hi };
  return serializeInterval(out) === text ? out : undefined;
}

/**
 * The committed interval keys a drop needs (spec §7.2 step 1): one per date the record lists in
 * `intervalDates` dated ≤ its `to`, under its generation. A key that isn't set is left out (the core
 * reports it, `interval-missing`); one that doesn't read is a host error naming its date.
 */
export async function readIntervals(host: HostPort, accountId: string, record: AccountRecord): Promise<Record<LocalDate, Interval>> {
  const to = record.to;
  const out: Record<LocalDate, Interval> = {};
  if (to === null) return out;
  for (const date of record.intervalDates) {
    if (date > to) continue;
    const text = await storageRead(host, intervalKey(accountId, record.generation, date));
    if (text === null) continue;
    const interval = parseInterval(text);
    if (!interval) throw new HostError("interval-malformed", { date });
    out[date] = interval;
  }
  return out;
}

export async function writeInterval(host: HostPort, accountId: string, generation: string, date: LocalDate, interval: Interval): Promise<void> {
  await storageWrite(host, intervalKey(accountId, generation, date), serializeInterval(interval));
}
