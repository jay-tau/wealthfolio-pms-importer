// Periods and overlaps (spec §7.2, §7.3; C2's gap and identity parts, C3's digest and batch parts,
// C11). Each function returns a typed result; step 6 turns them into the check list.

import type { LocalDate } from "../wealthspectrum/types.ts";
import type { BuiltActivity } from "./build.ts";
import { instantSeconds } from "./instant.ts";
import { sha256Hex } from "./sha256.ts";
import {
  type AccountRecord, type Batch, type EconomicField, type StoredActivity,
  economicDifferences, economicOfPlanned, economicOfStored, isPosted,
} from "./stored.ts";
import { effectiveTimezone } from "./time.ts";

// ---------------------------------------------------------------------------------------------------
// Dates

const DAY_MS = 86_400_000;
const ms = (d: LocalDate) => Date.parse(`${d}T00:00:00Z`);
const iso = (t: number): LocalDate => new Date(t).toISOString().slice(0, 10);
export const addDays = (d: LocalDate, n: number): LocalDate => iso(ms(d) + n * DAY_MS);

// ---------------------------------------------------------------------------------------------------
// Gap (spec §7.2)

export interface Gap {
  lastTo: LocalDate;
  from: LocalDate;
  /** The day after the last import. The screen words it from these dates (spec §6, §10). */
  downloadFrom: LocalDate;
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
  return { lastTo: to, from, downloadFrom };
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
  /** Another drop's batch is open: refused. The screen words it from the batch's dates. */
  | { kind: "other"; batch: Batch };

export function batchStatus(record: AccountRecord | undefined, from: LocalDate, to: LocalDate, hash: string): BatchStatus {
  const batch = record?.batch;
  if (!batch) return { kind: "none" };
  if (batch.from === from && batch.to === to && batch.planHash === hash) return { kind: "recovery", batch };
  return { kind: "other", batch };
}

// ---------------------------------------------------------------------------------------------------
// Overlap (C11)

/** A field C11 compares; "status" when the stored row isn't POSTED, "needsReview" when it's flagged. */
export type OverlapField = EconomicField | "status" | "needsReview";

export interface Differing {
  recordId: string;
  /** Index into the plan. */
  plan: number;
  fields: OverlapField[];
}

export interface Overlap {
  /**
   * False when the drop has no committed day, nothing is stored after the record's `to`, no add-on
   * record ID is stored twice (a duplicate anywhere in the account fails C11, spec §6) and no
   * committed row before `from` shares a record ID with one this drop builds (`committedEarlier`).
   */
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
  /** Compared stored activities flagged for review (also in `differing`). */
  needsReview: string[];
  /** Stored record IDs that occur more than once. */
  duplicates: string[];
  ok: boolean;
}

/**
 * Compares stored rows with their planned rows (spec §6 C11's fields; also the check after
 * `import`). Times are compared as local date and order: the compared stored rows, sorted by exact
 * instant, must be in planned (date, order) order across all dates, since Wealthfolio's FIFO orders
 * lots by instant, not by local date. Each stored row's rank by instant among the compared rows is
 * compared with its planned row's rank by (date, order) among the same rows ("dayOrder"). Two
 * stored rows with the same instant, or an instant that doesn't parse, have no rank (Wealthfolio
 * breaks such ties its own way), so they differ. Asset is skipped only for a trade whose listing has
 * no `assetId` yet; cash rows must have none. A stored row that isn't POSTED differs in "status",
 * one flagged for review in "needsReview".
 */
export function compareRows(plan: readonly BuiltActivity[], compared: readonly { s: StoredActivity; i: number }[]): Differing[] {
  const storedRank = new Map<StoredActivity, number>();
  const plannedRank = new Map<StoredActivity, number>();
  const planned = (a: { i: number }, b: { i: number }) =>
    plan[a.i].localDate < plan[b.i].localDate ? -1 : plan[a.i].localDate > plan[b.i].localDate ? 1 : plan[a.i].order - plan[b.i].order;
  // Exact instants: sub-millisecond digits count, for order and for ties.
  const at = new Map(compared.map((c) => [c.s, instantSeconds(c.s.instant)]));
  const count = new Map<string, number>();
  for (const t of at.values()) if (t) count.set(t.toString(), (count.get(t.toString()) ?? 0) + 1);
  // Only rows with a parseable instant of their own are ranked, on both sides; the others get 0 on
  // the stored side and −1 on the planned side, so they (and only they) differ.
  // An instant of exactly 0 (1970-01-01T00:00:00Z) is a valid Decimal here, ranked like any other;
  // treating it as absent would change only rows dated 1970, outside the activity range (1990–2099),
  // which C11 refuses on their local date anyway.
  const rankable = compared.filter((c) => at.get(c.s) !== undefined && count.get(at.get(c.s)!.toString()) === 1);
  for (const c of compared) {
    storedRank.set(c.s, 0);
    plannedRank.set(c.s, -1);
  }
  [...rankable].sort((a, b) => at.get(a.s)!.cmp(at.get(b.s)!)).forEach((c, k) => storedRank.set(c.s, k + 1));
  [...rankable].sort(planned).forEach((c, k) => plannedRank.set(c.s, k + 1));
  const differing: Differing[] = [];
  for (const { s, i } of compared) {
    const p = economicOfPlanned(plan[i], plannedRank.get(s)!);
    const e = economicOfStored(s, storedRank.get(s)!);
    if (p.asset === null && plan[i].role === "trade") e.asset = null;
    const fields: OverlapField[] = economicDifferences(p, e);
    if (!isPosted(s)) fields.push("status");
    if (s.needsReview) fields.push("needsReview");
    if (fields.length) differing.push({ recordId: s.recordId, plan: i, fields });
  }
  return differing;
}

/**
 * Order across the committed-history boundary (spec §3.7, §7.2): every row a drop adds or completes
 * (`fresh`: its instant, as it will be or was sent) must be strictly later, by exact instant, than
 * every committed add-on row (POSTED, dated ≤ the record's `to`) dated before the earliest fresh
 * row's date. Wealthfolio's FIFO orders lots by instant, so a new lot sent before an older one
 * would be relieved first. Returns the fresh record IDs that aren't. A committed row whose instant
 * doesn't parse can't be ordered against, so every fresh row fails (closed, not skipped).
 */
export function historyOrderViolations(
  fresh: readonly { recordId: string; localDate: LocalDate; instant: string }[], stored: readonly StoredActivity[], recordTo: LocalDate | null,
): string[] {
  return historyOrder(fresh, stored, recordTo).late;
}

/**
 * historyOrderViolations, with the committed row the fresh ones are compared with (round 15): the
 * latest by instant, or the first whose instant doesn't parse; undefined when nothing is late.
 */
export function historyOrder(
  fresh: readonly { recordId: string; localDate: LocalDate; instant: string }[], stored: readonly StoredActivity[], recordTo: LocalDate | null,
): { late: string[]; committed?: string } {
  if (fresh.length === 0 || recordTo === null) return { late: [] };
  // Masked mutations (round 8, Codex 16): `fresh` comes in plan order, (date, order), so its first
  // date is already the earliest. Checking only the earliest date's rows would pass the same drops:
  // recovery's cross-date check (before `import`) and C11's global rank (on read-back) keep later
  // fresh rows after it. Choosing `latest` by a float rather than exactly could only pick a row less
  // than a microsecond early, between two committed instants that close, which the add-on never
  // writes (whole seconds) and the digest keeps from changing.
  const earliest = fresh.reduce((m, f) => (f.localDate < m ? f.localDate : m), fresh[0].localDate);
  let latest: ReturnType<typeof instantSeconds>;
  let latestId = "";
  for (const a of stored) {
    if (!isPosted(a) || a.localDate > recordTo || a.localDate >= earliest) continue;
    const t = instantSeconds(a.instant);
    if (!t) return { late: fresh.map((f) => f.recordId), committed: a.recordId };
    if (!latest || t.gt(latest)) [latest, latestId] = [t, a.recordId];
  }
  if (!latest) return { late: [] };
  const late = fresh.filter((f) => {
    const t = instantSeconds(f.instant);
    return !t || !t.gt(latest!);
  }).map((f) => f.recordId);
  return late.length ? { late, committed: latestId } : { late };
}

/**
 * Committed stored rows (dated ≤ the record's `to`) before `from` whose record ID this drop also
 * builds (`builds`): C11 fails each (spec §6), so with one, C11 applies.
 */
export function committedEarlier(stored: readonly StoredActivity[], recordTo: LocalDate | null, from: LocalDate, builds: (id: string) => boolean): StoredActivity[] {
  return recordTo === null ? [] : stored.filter((a) => a.localDate <= recordTo && a.localDate < from && builds(a.recordId));
}

/** Record IDs stored more than once, in one pass. */
export function duplicateIds(stored: readonly StoredActivity[]): string[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const a of stored) (seen.has(a.recordId) ? twice : seen).add(a.recordId);
  return [...twice].sort();
}

/**
 * C11: on committed days in [from, to], stored and rebuilt activities match one-to-one by record ID
 * and agree on every compared field. Times are compared as each stored activity's local date (its
 * instant read in the pinned zone, as the host normalised it) and its global rank (its rank by exact
 * instant among all compared stored activities, across dates, against the rebuilt one's rank by
 * (date, same-day order) among the same activities; see compareRows), not as exact instants: a tz
 * database update may move rebuilt instants without making the stored ones wrong. A rebuilt activity without an `assetId` isn't compared on asset: the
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

  const duplicates = duplicateIds(stored);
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
  // A committed row before `from` that the plan also names, whatever its type (round 10): every
  // planned row is dated in [from, to], so its local date differs; without this the row would count
  // as already imported, and the planned one would never be sent. (Rows after the record's `to` are
  // the after-`to` loop's, compared in recovery: round 11.) Its planned row is accounted for here: on
  // a committed day it isn't also rebuilt-unmatched (round 12).
  const earlier: Differing[] = [];
  for (const s of committedEarlier(stored, recordTo, from, (id) => planById.has(id))) {
    const i = planById.get(s.recordId)!;
    earlier.push({ recordId: s.recordId, plan: i, fields: ["localDate"] });
  }
  const explained = new Set(earlier.map((d) => d.plan));
  for (const [i, p] of plan.entries()) {
    if (!inCommitted(p.localDate) || explained.has(i)) continue;
    const s = storedById.get(p.row.sourceRecordId);
    if (s === undefined || !inCommitted(s.localDate)) rebuiltUnmatched.push(i);
  }
  for (const s of after) {
    const i = planById.get(s.recordId);
    if (!recovery || i === undefined) afterToUnexplained.push(s.recordId);
    else compared.push({ s, i });
  }

  const differing = [...compareRows(plan, compared), ...earlier];
  const needsReview = differing.filter((d) => d.fields.includes("needsReview")).map((d) => d.recordId);

  const out: Overlap = {
    applicable: committed !== undefined || after.length > 0 || duplicates.length > 0 || earlier.length > 0,
    storedUnmatched, rebuiltUnmatched, differing,
    afterTo: after.map((a) => a.recordId), afterToUnexplained, needsReview, duplicates,
    ok: false,
  };
  if (committed) out.committed = committed;
  // (`needsReview` is drawn from `differing`, so leaving it out here is an equivalent mutant: round 28.)
  out.ok = !storedUnmatched.length && !rebuiltUnmatched.length && !differing.length && !afterToUnexplained.length && !needsReview.length && !duplicates.length;
  return out;
}
