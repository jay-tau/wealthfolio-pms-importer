// The account record as add-on storage holds it (spec §7.2), and the host's size limit.
//
// In memory, `AccountRecord.intervalDates` is a sorted list of ISO dates. In storage it's
// `intervalDays`: a bitmap of the days DATE_FLOOR … DATE_CEILING (bit k is DATE_FLOOR + k days,
// least significant bit first in each byte), trailing zero bytes dropped, in base64. Every day of
// the add-on's range set is 40,177 bits, 5,023 bytes, 6,700 base64 characters, so the record stays a
// few kilobytes whatever the history; a list of dates would take 13 bytes a date (19,000 ledger
// dates: about 250 KB).
//
// Wealthfolio (v3.13.1, `set_addon_storage_item`) refuses a storage write whose serialized sync
// payload, the JSON text of {addon_id, key, value}, is longer than 250,000 bytes.

import { isIsin } from "../wealthspectrum/csv.ts";
import type { LocalDate } from "../wealthspectrum/types.ts";
import { DATE_CEILING, DATE_FLOOR } from "./time.ts";
import type { AccountRecord, Batch } from "./stored.ts";
import { accountKey } from "./stored.ts";

/** The add-on's ID (manifest.json), which the host puts in every storage payload. */
export const ADDON_ID = "pms-importer";
/** Wealthfolio's limit on a storage write's serialized {addon_id, key, value}, in bytes. */
export const STORAGE_PAYLOAD_LIMIT = 250_000;
/** The host's limit on a storage key's length (characters). */
export const MAX_STORAGE_KEY_LENGTH = 128;
/** The longest generation the host makes (spec §7.2; a UUID is 36). */
export const MAX_GENERATION_LENGTH = 64;
/** The longest submission ID a mark can hold (spec §7.2; a UUID is 36). */
export const MAX_SUBMISSION_ID_LENGTH = 64;

/**
 * A generation goes into every interval key, so it may use only what Wealthfolio allows in a
 * storage key (letters, digits and `_ . : -`; `validate_storage_key` in v3.13.1's
 * crates/core/src/addons/service.rs), less `:`, which separates the key's parts: 1 to 64 ASCII
 * letters, digits, `_`, `.` or `-`. A UUID qualifies; padded base64 (`=`, `+`, `/`) doesn't.
 */
export const isValidGeneration = (g: unknown): g is string => typeof g === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(g);
/** A submission ID (spec §7.2): as a generation is, 1 to 64 ASCII letters, digits, `_`, `.` or `-` (a UUID). */
export const isValidSubmissionId = isValidGeneration;

const DAY_MS = 86_400_000;
const FLOOR_MS = Date.parse(`${DATE_FLOOR}T00:00:00Z`);
/** Days in DATE_FLOOR … DATE_CEILING. */
export const RANGE_DAYS = (Date.parse(`${DATE_CEILING}T00:00:00Z`) - FLOOR_MS) / DAY_MS + 1;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const dayOf = (d: LocalDate): number | undefined => {
  if (!DATE.test(d)) return undefined;
  const t = Date.parse(`${d}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== d) return undefined;
  const k = (t - FLOOR_MS) / DAY_MS;
  return k >= 0 && k < RANGE_DAYS ? k : undefined;
};
const dateOf = (k: number): LocalDate => new Date(FLOOR_MS + k * DAY_MS).toISOString().slice(0, 10);

/** The base64 bitmap of `dates` (each within DATE_FLOOR … DATE_CEILING; throws otherwise). */
export function encodeDays(dates: readonly LocalDate[]): string {
  const bytes = new Uint8Array(Math.ceil(RANGE_DAYS / 8));
  let used = 0;
  for (const d of dates) {
    const k = dayOf(d);
    if (k === undefined) throw new Error(`interval date out of range: ${d}`);
    bytes[k >> 3] |= 1 << (k & 7);
    used = Math.max(used, (k >> 3) + 1);
  }
  let bin = "";
  for (let i = 0; i < used; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** The sorted dates of a bitmap, or undefined unless it's exactly what encodeDays writes. */
export function decodeDays(text: string): LocalDate[] | undefined {
  let bin: string;
  try {
    bin = atob(text);
  } catch {
    return undefined;
  }
  // Canonical only: no trailing zero byte, nothing past DATE_CEILING, base64 as btoa writes it.
  // The length check rejects an over-long text early; the bit check below would reject it anyway
  // (round 12: an equivalent mutant).
  if (bin.length > Math.ceil(RANGE_DAYS / 8) || btoa(bin) !== text) return undefined;
  if (bin.length && bin.charCodeAt(bin.length - 1) === 0) return undefined;
  const out: LocalDate[] = [];
  for (let i = 0; i < bin.length; i++) {
    const b = bin.charCodeAt(i);
    for (let j = 0; j < 8; j++) {
      if (!(b & (1 << j))) continue;
      const k = i * 8 + j;
      if (k >= RANGE_DAYS) return undefined;
      out.push(dateOf(k));
    }
  }
  return out;
}

/** The record as stored: JSON, with `intervalDates` as `intervalDays`. */
export function serializeRecord(r: AccountRecord): string {
  return JSON.stringify({
    fingerprint: r.fingerprint, timezone: r.timezone, generation: r.generation, to: r.to, digest: r.digest,
    intervalDays: encodeDays(r.intervalDates),
    ...(r.batch ? { batch: serializeBatch(r.batch) } : {}),
    ...(r.forgetting ? { forgetting: true } : {}),
  });
}

/** A batch as stored: its mark and its asset bindings (ISINs sorted) only when present. */
function serializeBatch(b: Batch): Record<string, unknown> {
  return {
    from: b.from, to: b.to, planHash: b.planHash, ...(b.submittedAt !== undefined ? { submittedAt: b.submittedAt } : {}),
    ...(b.submissionId !== undefined ? { submissionId: b.submissionId } : {}),
    ...(b.assets !== undefined ? { assets: Object.fromEntries(Object.keys(b.assets).sort().map((isin) => [isin, b.assets![isin]])) } : {}),
    ...(b.settled ? { settled: true } : {}),
  };
}

const isDate = (v: unknown): v is LocalDate => typeof v === "string" && dayOf(v) !== undefined;
/** An asset ID as a binding holds it: text, non-empty, no surrounding whitespace. */
const isAssetId = (v: unknown): v is string => typeof v === "string" && v !== "" && v.trim() === v;

/** A stored record read back, or undefined when it isn't one serializeRecord could have written. */
export function parseRecord(text: string): AccountRecord | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const allowed = new Set(["fingerprint", "timezone", "generation", "to", "digest", "intervalDays", "batch", "forgetting"]);
  if (Object.keys(o).some((k) => !allowed.has(k))) return undefined;
  const { fingerprint, timezone, generation, to, digest, intervalDays, batch, forgetting } = o;
  if (typeof fingerprint !== "string" || typeof timezone !== "string" || typeof generation !== "string" || typeof digest !== "string") return undefined;
  if (!isValidGeneration(generation)) return undefined;
  if (to !== null && !isDate(to)) return undefined;
  if (typeof intervalDays !== "string") return undefined;
  const intervalDates = decodeDays(intervalDays);
  if (!intervalDates) return undefined;
  if (forgetting !== undefined && forgetting !== true) return undefined;
  const out: AccountRecord = { fingerprint, timezone, generation, to, digest, intervalDates };
  if (batch !== undefined) {
    if (!batch || typeof batch !== "object" || Array.isArray(batch)) return undefined;
    const b = batch as Record<string, unknown>;
    const keys = Object.keys(b);
    if (keys.some((k) => !["from", "to", "planHash", "submittedAt", "submissionId", "assets", "settled"].includes(k)) || !isDate(b.from) || !isDate(b.to) || typeof b.planHash !== "string") return undefined;
    // Settled, only as `true`, and only after a mark.
    if (b.settled !== undefined && (b.settled !== true || b.submittedAt === undefined)) return undefined;
    // The submitted mark, when present: a whole, non-negative millisecond count.
    if (b.submittedAt !== undefined && (typeof b.submittedAt !== "number" || !Number.isSafeInteger(b.submittedAt) || b.submittedAt < 0)) return undefined;
    // Its submission ID, exactly with the mark.
    if ((b.submissionId === undefined) !== (b.submittedAt === undefined)) return undefined;
    if (b.submissionId !== undefined && (typeof b.submissionId !== "string" || !isValidSubmissionId(b.submissionId))) return undefined;
    // A batch is a drop's period: `from` after `to` isn't one any drop could have staged.
    if (b.from > b.to) return undefined;
    // Asset bindings, when present: valid ISINs to asset IDs, written only with the mark.
    let assets: Record<string, string> | undefined;
    if (b.assets !== undefined) {
      if (!b.assets || typeof b.assets !== "object" || Array.isArray(b.assets) || b.submittedAt === undefined) return undefined;
      const entries = Object.entries(b.assets as Record<string, unknown>);
      if (entries.some(([isin, id]) => !isIsin(isin) || !isAssetId(id))) return undefined;
      assets = Object.fromEntries(entries) as Record<string, string>;
    }
    out.batch = {
      from: b.from, to: b.to, planHash: b.planHash,
      ...(b.submittedAt !== undefined ? { submittedAt: b.submittedAt as number, submissionId: b.submissionId as string } : {}), ...(assets ? { assets } : {}),
      ...(b.settled === true ? { settled: true as const } : {}),
    } satisfies Batch;
  }
  if (forgetting) out.forgetting = true;
  return out;
}

/** The bytes Wealthfolio counts for a storage write: its serialized {addon_id, key, value} as UTF-8. */
export function storagePayloadBytes(key: string, value: string): number {
  return new TextEncoder().encode(JSON.stringify({ addon_id: ADDON_ID, key, value })).length;
}

/** The bytes of writing `record` under `account:<accountId>`. */
export const recordPayloadBytes = (accountId: string, record: AccountRecord): number =>
  storagePayloadBytes(accountKey(accountId), serializeRecord(record));
