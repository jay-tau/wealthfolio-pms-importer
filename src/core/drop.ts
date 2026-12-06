// A drop against the account's stored state (spec §6 order: build → rounding → match existing →
// checks; §7.1–7.3): settlement pairing, the feasibility interval, rounding, the plan, which rows are
// already imported, the period, identity, digest, batch and overlap results, pending trades and the
// replay set. Everything here is typed data; step 6 turns it into checks C1–C11.
//
// Also the storage writes of the write protocol (spec §7.2): the record with the batch before
// `import`, and the checkpoint after it, once the stored rows are verified against the plan.

import type { LocalDate, Statement } from "../wealthspectrum/types.ts";
import type { BuildResult, BuiltActivity, Listings } from "./build.ts";
import { type IntervalWalk, walkInterval, walkPasses } from "./interval.ts";
import { type Pairing, pairSettlements } from "./pairing.ts";
import {
  type BatchStatus, type Gap, type Overlap, batchStatus, compareOverlap, compareRows, findGap, fingerprintOf, timezoneMatches,
} from "./periods.ts";
import type { BuildProblem } from "./problems.ts";
import { type ReplayItem, replaySet } from "./replay.ts";
import { type RoundingResult, computeRounding } from "./rounding.ts";
import {
  type AccountRecord, type Interval, type StoredActivity, type StoredState,
  digestOf, isPosted, planHash, tradeMetadata,
} from "./stored.ts";
import { effectiveTimezone } from "./time.ts";

export interface DropInput {
  statement: Statement;
  /** Built with the pinned timezone: the record's, or Wealthfolio's at the first import. */
  built: BuildResult;
  stored: StoredState;
  listings: Listings;
  /** The add-on's storage salt; with the statement's client code it gives the fingerprint. */
  salt: string;
  /** Wealthfolio's timezone setting now. */
  timezoneNow: string | undefined;
}

/** Why this part of the core refuses a drop, tagged with the check (or rule) it belongs to. */
export type Refusal =
  | { code: "forgetting"; check: "forget" }
  | { code: "timezone"; check: "timezone"; pinned: string; now: string }
  | { code: "gap"; check: "C2"; gap: Gap }
  | { code: "client-code"; check: "C2" }
  | { code: "open-batch"; check: "C3"; message: string }
  | { code: "not-posted"; check: "C3"; recordIds: string[] }
  | { code: "digest"; check: "C3" }
  | { code: "unpaired-ledger"; check: "C4" }
  | { code: "interval-empty"; check: "C5"; row: number }
  | { code: "opening-balance"; check: "C5" }
  | { code: "interval-differs"; check: "C5"; dates: LocalDate[] }
  | { code: "time"; check: "build"; problem: BuildProblem }
  | { code: "overlap"; check: "C11" };

export interface PendingTrade {
  origin: "drop" | "stored";
  recordId: string;
  /** Index into BuildResult.trades, for this drop's trades. */
  trade?: number;
}

export interface DropAnalysis {
  from: LocalDate;
  to: LocalDate;
  /** No committed import yet (no record, or `to` null). */
  firstImport: boolean;
  /** The effective pinned timezone. */
  timezone: string;
  /** SHA-256(salt + client code): stored at the first import, compared after. */
  fingerprint: string;
  /** Recomputed from stored rows dated ≤ the record's `to`; compared with the record's (C3). */
  digest: { recorded: string; recomputed: string } | undefined;
  batch: BatchStatus;
  pairing: Pairing;
  /** The C5 walk under the chosen matching; undefined when pairing isn't complete (C5 not evaluated). */
  interval: IntervalWalk | undefined;
  rounding: RoundingResult;
  /** Built activities plus rounding, by date and order; empty when a rounding time fails (`time`). */
  plan: BuiltActivity[];
  planHash: string;
  /** Plan indexes found among the stored activities by record ID (spec §7.1). */
  alreadyImported: number[];
  /** Plan indexes to send; empty means `import` isn't called. */
  toSend: number[];
  overlap: Overlap;
  /** Trades pending at `to`: this drop's and stored ones from earlier drops (C6). */
  pendingAtTo: PendingTrade[];
  replay: ReplayItem[];
  /** The interval keys this drop writes: one per ledger date it covers. */
  intervals: Record<LocalDate, Interval>;
  refusals: Refusal[];
}

export function analyseDrop(input: DropInput): DropAnalysis {
  const { statement, built, stored, listings } = input;
  if (built.problems.length) throw new Error("analyseDrop needs a build without problems");
  const { from, to } = statement.period;
  const record = stored.record;
  const pinned = effectiveTimezone(record ? record.timezone : input.timezoneNow);
  if (built.timezone !== pinned) throw new Error("the build must use the pinned timezone");
  const refusals: Refusal[] = [];

  if (record?.forgetting) refusals.push({ code: "forgetting", check: "forget" });
  if (!timezoneMatches(pinned, input.timezoneNow)) refusals.push({ code: "timezone", check: "timezone", pinned, now: effectiveTimezone(input.timezoneNow) });
  const gap = findGap(record, from);
  if (gap) refusals.push({ code: "gap", check: "C2", gap });
  const fingerprint = fingerprintOf(input.salt, statement.clientCode);
  if (record && record.fingerprint !== fingerprint) refusals.push({ code: "client-code", check: "C2" });

  const notPosted = stored.activities.filter((a) => !isPosted(a)).map((a) => a.recordId);
  if (notPosted.length) refusals.push({ code: "not-posted", check: "C3", recordIds: notPosted });
  const digest = record ? { recorded: record.digest, recomputed: digestOf(stored.activities, record.to) } : undefined;
  if (digest && digest.recorded !== digest.recomputed) refusals.push({ code: "digest", check: "C3" });

  // Pairing prefers a matching under which C5 passes (spec §3.6); C5 is evaluated only with one.
  const pairing = pairSettlements(statement, built, stored, (due, pairs) => walkPasses(walkInterval(statement, due, pairs, stored)));
  let interval: IntervalWalk | undefined;
  if (!pairing.complete) refusals.push({ code: "unpaired-ledger", check: "C4" });
  else {
    interval = walkInterval(statement, pairing.due, pairing.pairs, stored);
    if (interval.opening && !interval.opening.consistent) refusals.push({ code: "opening-balance", check: "C5" });
    if (interval.empty) refusals.push({ code: "interval-empty", check: "C5", row: interval.empty.row });
    if (interval.storedDiffers.length) refusals.push({ code: "interval-differs", check: "C5", dates: interval.storedDiffers.map((x) => x.date) });
  }

  const rounding = computeRounding(statement, built, stored, pairing);
  if (!rounding.computed && rounding.reason === "time") refusals.push({ code: "time", check: "build", problem: rounding.problem });
  // A rounding whose time can't be given leaves the drop with nothing built (as the builder does).
  const plan = !rounding.computed && rounding.reason === "time"
    ? []
    : [...built.activities, ...(rounding.computed ? rounding.activities : [])]
      .sort((a, b) => (a.localDate < b.localDate ? -1 : a.localDate > b.localDate ? 1 : a.order - b.order));
  const hash = planHash(plan);
  const batch = batchStatus(record, from, to, hash);
  if (batch.kind === "other") refusals.push({ code: "open-batch", check: "C3", message: batch.message });

  const storedIds = new Set(stored.activities.map((a) => a.recordId));
  const alreadyImported: number[] = [];
  const toSend: number[] = [];
  for (const [i, a] of plan.entries()) (storedIds.has(a.row.sourceRecordId) ? alreadyImported : toSend).push(i);

  const overlap = compareOverlap(plan, stored.activities, record, from, to, batch.kind === "recovery");
  if (!overlap.ok) refusals.push({ code: "overlap", check: "C11" });

  const pendingAtTo: PendingTrade[] = [
    ...built.trades.flatMap((t, i) => (to < t.trade.settlementDate ? [{ origin: "drop" as const, recordId: built.activities[t.activity].row.sourceRecordId, trade: i }] : [])),
    ...stored.activities
      .filter((a) => isPosted(a) && a.localDate < from && (tradeMetadata(a)?.settlementDate ?? "") > to)
      .map((a) => ({ origin: "stored" as const, recordId: a.recordId })),
  ];

  return {
    from, to, firstImport: !record || record.to === null, timezone: pinned, fingerprint, digest, batch,
    pairing, interval, rounding, plan, planHash: hash, alreadyImported, toSend, overlap, pendingAtTo,
    replay: replaySet(plan, built, stored.activities, from, to, listings),
    intervals: interval && !interval.empty ? interval.byDate : {},
    refusals,
  };
}

// ---------------------------------------------------------------------------------------------------
// Write protocol (spec §7.2)

/**
 * Step 2: the record to write before `import`: the batch, and the drop's ledger dates added to
 * `intervalDates`. On the first import (no record) it's created with the fingerprint, the pinned
 * timezone, `generation` (a fresh random value the caller makes), `to: null` and the empty digest.
 */
export function recordWithBatch(analysis: DropAnalysis, record: AccountRecord | undefined, generation: string): AccountRecord {
  if (analysis.refusals.length) throw new Error("a refused drop writes nothing");
  const base: AccountRecord = record ?? { fingerprint: analysis.fingerprint, timezone: analysis.timezone, generation, to: null, digest: digestOf([], null), intervalDates: [] };
  const intervalDates = [...new Set([...base.intervalDates, ...Object.keys(analysis.intervals)])].sort();
  return { ...base, intervalDates, batch: { from: analysis.from, to: analysis.to, planHash: analysis.planHash } };
}

export type CommitResult =
  /** Write `intervals` under the record's generation, then the record (one write). */
  | { ok: true; record: AccountRecord; intervals: Record<LocalDate, Interval> }
  | { ok: false; missing: string[]; differing: string[]; extras: string[]; duplicates: string[] };

/**
 * Steps 3–4: after `import` (or with nothing to send), every planned row must be stored and POSTED
 * with the planned fields (compared as C11 compares them, so a recovery that spans a tz database
 * update still completes), and no other add-on
 * row may exist after the record's `to`. Then the checkpoint: `to` = max(stored `to`, the drop's
 * `to`), the digest of the rows dated ≤ it, the drop's interval keys, and no batch.
 */
export function commit(analysis: DropAnalysis, record: AccountRecord, storedAfter: readonly StoredActivity[]): CommitResult {
  const byId = new Map(storedAfter.map((a) => [a.recordId, a]));
  const duplicates = [...new Set(storedAfter.map((a) => a.recordId).filter((id, i, ids) => ids.indexOf(id) !== i))];
  const planned = new Set(analysis.plan.map((a) => a.row.sourceRecordId));
  const missing: string[] = [];
  const compared: { s: StoredActivity; i: number }[] = [];
  for (const [i, p] of analysis.plan.entries()) {
    const s = byId.get(p.row.sourceRecordId);
    if (s) compared.push({ s, i });
    else missing.push(p.row.sourceRecordId);
  }
  const differing = compareRows(analysis.plan, compared).map((d) => d.recordId);
  const extras = storedAfter
    .filter((a) => (record.to === null || a.localDate > record.to) && !planned.has(a.recordId))
    .map((a) => a.recordId);
  if (missing.length || differing.length || extras.length || duplicates.length) return { ok: false, missing, differing, extras, duplicates };
  const to = record.to !== null && record.to > analysis.to ? record.to : analysis.to;
  const { batch: _, ...rest } = record;
  return { ok: true, record: { ...rest, to, digest: digestOf(storedAfter, to) }, intervals: analysis.intervals };
}
