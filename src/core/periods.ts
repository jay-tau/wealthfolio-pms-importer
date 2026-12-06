// Periods and overlaps (spec §7.2, §7.3; C2's gap and identity parts, C3's digest and batch parts,
// C11). Each function returns a typed result; step 6 turns them into the check list.

import type { LocalDate } from "../wealthspectrum/types.ts";
import type { BuiltActivity } from "./build.ts";
import { sha256Hex } from "./sha256.ts";
import {
  type AccountRecord, type Batch, type EconomicField, type StoredActivity,
  byInstant, economicDifferences, economicOfPlanned, economicOfStored, isPosted,
} from "./stored.ts";
import { effectiveTimezone } from "./time.ts";

// ---------------------------------------------------------------------------------------------------
// Dates

const DAY_MS = 86_400_000;
const ms = (d: LocalDate) => Date.parse(`${d}T00:00:00Z`);
const iso = (t: number): LocalDate => new Date(t).toISOString().slice(0, 10);
export const addDays = (d: LocalDate, n: number): LocalDate => iso(ms(d) + n * DAY_MS);
/** "19/11", as the screen writes short dates. */
export const shortDate = (d: LocalDate) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

// ---------------------------------------------------------------------------------------------------
// Gap (spec §7.2)

export interface Gap {
  lastTo: LocalDate;
  from: LocalDate;
  /** The day after the last import. */
  downloadFrom: LocalDate;
  message: string;
}

/**
 * A gap refusal, or undefined when the drop starts on or before the record's `to` + 1 calendar day
 * (weekends included), or the record has no `to`.
 */
export function findGap(record: AccountRecord | undefined, from: LocalDate): Gap | undefined {
  const to = record?.to;
  if (to === null || to === undefined) return undefined;
  const downloadFrom = addDays(to, 1);
  if (from <= downloadFrom) return undefined;
  return {
    lastTo: to, from, downloadFrom,
    message: `Your last import ended ${shortDate(to)}. These files start ${shortDate(from)}. Download them from ${shortDate(downloadFrom)}.`,
  };
}

// ---------------------------------------------------------------------------------------------------
// Identity and timezone

/** SHA-256(salt + client code) (spec §7.2). The client code itself is never stored or returned. */
export function fingerprintOf(salt: string, clientCode: string): string {
  return sha256Hex(salt + clientCode);
}

/** Whether Wealthfolio's timezone now is the pinned one ("" and missing both mean UTC). */
export function timezoneMatches(pinned: string | undefined, now: string | undefined): boolean {
  return effectiveTimezone(pinned) === effectiveTimezone(now);
}

// ---------------------------------------------------------------------------------------------------
// Batch (spec §7.2)

export type BatchStatus =
  | { kind: "none" }
  /** The record's batch is this drop: recovery. */
  | { kind: "recovery"; batch: Batch }
  /** Another drop's batch is open: refused. */
  | { kind: "other"; batch: Batch; message: string };

export function batchStatus(record: AccountRecord | undefined, from: LocalDate, to: LocalDate, hash: string): BatchStatus {
  const batch = record?.batch;
  if (!batch) return { kind: "none" };
  if (batch.from === from && batch.to === to && batch.planHash === hash) return { kind: "recovery", batch };
  return {
    kind: "other", batch,
    message: `An import of ${shortDate(batch.from)} to ${shortDate(batch.to)} didn't finish. Drop the files for ${shortDate(batch.from)} to ${shortDate(batch.to)} again to complete it.`,
  };
}

// ---------------------------------------------------------------------------------------------------
// Overlap (C11)

/** A field C11 compares; "status" when the stored row isn't POSTED. */
export type OverlapField = EconomicField | "status";

export interface Differing {
  recordId: string;
  /** Index into the plan. */
  plan: number;
  fields: OverlapField[];
}

export interface Overlap {
  /** False when the drop has no committed day and nothing is stored after the record's `to`. */
  applicable: boolean;
  /** [from, min(to, record's to)], when not empty. */
  committed?: { from: LocalDate; to: LocalDate };
  /** Stored activities on committed days without a rebuilt one. */
  storedUnmatched: string[];
  /** Plan indexes of rebuilt activities on committed days without a stored one. */
  rebuiltUnmatched: number[];
  /** Matched by record ID but different. */
  differing: Differing[];
  /** Stored add-on activities after the record's `to` (all of them when it's null). */
  afterTo: string[];
  /** Of those, the ones the open batch for this drop doesn't explain (all of them without that batch). */
  afterToUnexplained: string[];
  /** Stored activities in [from, to] or after `to` that need review. */
  needsReview: string[];
  /** Stored record IDs that occur more than once. */
  duplicates: string[];
  ok: boolean;
}

/**
 * Compares stored rows with their planned rows (spec §6 C11's fields). Times are compared as local
 * date and same-day order: each stored row's rank by instant among the compared stored rows of its
 * date, against its planned row's rank among the same rows' planned orders. Asset is compared only
 * when the planned row has an `assetId`; a stored row that isn't POSTED differs in "status".
 */
export function compareRows(plan: readonly BuiltActivity[], compared: readonly { s: StoredActivity; i: number }[]): Differing[] {
  const storedRank = new Map<StoredActivity, number>();
  const plannedRank = new Map<StoredActivity, number>();
  const byDate = new Map<LocalDate, { s: StoredActivity; i: number }[]>();
  for (const c of compared) {
    const day = byDate.get(c.s.localDate);
    if (day) day.push(c);
    else byDate.set(c.s.localDate, [c]);
  }
  const planned = (a: { i: number }, b: { i: number }) =>
    plan[a.i].localDate < plan[b.i].localDate ? -1 : plan[a.i].localDate > plan[b.i].localDate ? 1 : plan[a.i].order - plan[b.i].order;
  for (const day of byDate.values()) {
    [...day].sort((a, b) => byInstant(a.s, b.s)).forEach((c, k) => storedRank.set(c.s, k + 1));
    [...day].sort(planned).forEach((c, k) => plannedRank.set(c.s, k + 1));
  }
  const differing: Differing[] = [];
  for (const { s, i } of compared) {
    const p = economicOfPlanned(plan[i], plannedRank.get(s)!);
    const e = economicOfStored(s, storedRank.get(s)!);
    if (p.asset === null) e.asset = null;
    const fields: OverlapField[] = economicDifferences(p, e);
    if (!isPosted(s)) fields.push("status");
    if (fields.length) differing.push({ recordId: s.recordId, plan: i, fields });
  }
  return differing;
}

/**
 * C11: on committed days in [from, to], stored and rebuilt activities match one-to-one by record ID
 * and agree on every compared field. Times are compared as each stored activity's local date (its
 * instant read in the pinned zone, as the host normalised it) and its same-day order (its rank by
 * instant among that date's matched stored activities, against the rebuilt one's rank among the
 * same activities), not as exact instants: a tz database update may move rebuilt instants without
 * making the stored ones wrong. A rebuilt activity without an `assetId` isn't compared on asset: the
 * host passes each listing's recorded `assetId` (spec §5). After the record's `to`, stored
 * activities are allowed only as part of this drop's open batch, and then each must equal its
 * planned row the same way.
 */
export function compareOverlap(
  plan: readonly BuiltActivity[], stored: readonly StoredActivity[], record: AccountRecord | undefined,
  from: LocalDate, to: LocalDate, recovery: boolean,
): Overlap {
  const recordTo = record?.to ?? null;
  const committedTo = recordTo === null ? undefined : recordTo < to ? recordTo : to;
  const committed = committedTo !== undefined && from <= committedTo ? { from, to: committedTo } : undefined;
  const inCommitted = (d: LocalDate) => committed !== undefined && committed.from <= d && d <= committed.to;

  const counts = new Map<string, number>();
  for (const a of stored) counts.set(a.recordId, (counts.get(a.recordId) ?? 0) + 1);
  const duplicates = [...counts].filter(([, n]) => n > 1).map(([id]) => id).sort();
  const planById = new Map(plan.map((a, i) => [a.row.sourceRecordId, i]));
  const storedById = new Map(stored.map((a) => [a.recordId, a]));

  const storedUnmatched: string[] = [];
  const rebuiltUnmatched: number[] = [];
  const after = stored.filter((a) => recordTo === null || a.localDate > recordTo);
  const afterToUnexplained: string[] = [];
  // The stored rows to compare with their planned ones.
  const compared: { s: StoredActivity; i: number }[] = [];
  for (const s of stored.filter((a) => inCommitted(a.localDate))) {
    const i = planById.get(s.recordId);
    if (i === undefined || !inCommitted(plan[i].localDate)) storedUnmatched.push(s.recordId);
    else compared.push({ s, i });
  }
  for (const [i, p] of plan.entries()) {
    if (!inCommitted(p.localDate)) continue;
    const s = storedById.get(p.row.sourceRecordId);
    if (s === undefined || !inCommitted(s.localDate)) rebuiltUnmatched.push(i);
  }
  for (const s of after) {
    const i = planById.get(s.recordId);
    if (!recovery || i === undefined) afterToUnexplained.push(s.recordId);
    else compared.push({ s, i });
  }

  const differing = compareRows(plan, compared);
  const needsReview = stored.filter((a) => a.needsReview && (inCommitted(a.localDate) || after.includes(a))).map((a) => a.recordId);

  const out: Overlap = {
    applicable: committed !== undefined || after.length > 0,
    storedUnmatched, rebuiltUnmatched, differing,
    afterTo: after.map((a) => a.recordId), afterToUnexplained, needsReview, duplicates,
    ok: false,
  };
  if (committed) out.committed = committed;
  out.ok = !storedUnmatched.length && !rebuiltUnmatched.length && !differing.length && !afterToUnexplained.length && !needsReview.length && !duplicates.length;
  return out;
}
