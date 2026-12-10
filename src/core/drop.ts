// A drop against the account's stored state (spec §6 order: build → rounding → match existing →
// checks; §7.1–7.3): settlement pairing, the feasibility interval, rounding, the plan, which rows are
// already imported, the period, identity, digest, batch and overlap results, pending trades and the
// replay set. Everything here is typed data; step 6 turns it into checks C1–C11.
//
// Also the storage writes of the write protocol (spec §7.2): the record with the batch before
// `import`, and the checkpoint after it, once the stored rows are verified against the plan.

import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate, Statement } from "../wealthspectrum/types.ts";
import type { BuildResult, BuiltActivity, Listings } from "./build.ts";
import { type IntervalWalk, printedWalk, relaxedWalk, walkChecker, walkInterval, walkPasses } from "./interval.ts";
import { type DueTrade, type Pairing, legCash, pairSettlements } from "./pairing.ts";
import {
  type BatchStatus, type Gap, type Overlap, batchStatus, committedEarlier, compareOverlap, compareRows, duplicateIds, findGap, fingerprintOf, historyOrder, historyOrderViolations, timezoneMatches,
} from "./periods.ts";
import { type FooterMismatch, footerMismatches } from "./footers.ts";
import { type BuildProblem, buildProblem } from "./problems.ts";
import { inMargin, recoveryTimes } from "./recovery.ts";
import { MAX_GENERATION_LENGTH, MAX_STORAGE_KEY_LENGTH, MAX_SUBMISSION_ID_LENGTH, STORAGE_PAYLOAD_LIMIT, isValidGeneration, recordPayloadBytes } from "./record.ts";
import { type ReplayItem, replaySet } from "./replay.ts";
import { type RoundingResult, computeRounding } from "./rounding.ts";
import {
  type AccountRecord, type Interval, type StoredActivity, type StoredState,
  accountKey, digestOf, isPosted, planHash, tradeMetadata,
} from "./stored.ts";
import { effectiveTimezone, inDateRange } from "./time.ts";

/**
 * A batch's bindings are budgeted at the largest asset ID the host stores (host/ids.ts: 61 UTF-8
 * bytes) as the payload counts it: each byte a control character, which is `\u0001` in the record's
 * JSON and has its backslash escaped again in the payload's, 7 bytes each.
 */
export const LARGEST_ASSET_ID = "\u0001".repeat(61);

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
  /**
   * The Wealthfolio account ID, for the record's storage key in the size check (spec §7.2). Without
   * it the check assumes the longest key the host allows.
   */
  accountId?: string;
}

/** Why this part of the core refuses a drop, tagged with the check (or rule) it belongs to. */
export type Refusal =
  | { code: "forgetting"; check: "forget" }
  /** The stored record's generation isn't one a storage key can carry (spec §7.2). */
  | { code: "generation"; check: "C3" }
  | { code: "period-out-of-range"; check: "C2"; problem: BuildProblem }
  | { code: "timezone"; check: "timezone"; pinned: string; now: string }
  | { code: "gap"; check: "C2"; gap: Gap }
  | { code: "client-code"; check: "C2" }
  /** Another drop's batch is open: its period, which the screen words (spec §6). */
  | { code: "open-batch"; check: "C3"; batch: { from: LocalDate; to: LocalDate } }
  | { code: "not-posted"; check: "C3"; recordIds: string[] }
  | { code: "digest"; check: "C3" }
  | { code: "unpaired-ledger"; check: "C4" }
  | { code: "interval-empty"; check: "C5"; row: number }
  /**
   * The pairing search was truncated by either cap, its work budget or PAIRING_BUDGET matchings,
   * before finding an eligible matching (spec §3.6).
   */
  | { code: "pairing-budget"; check: "C5" }
  /** C5's footers (Bank Total, Grand Total) failed: analyseDrop reads them from the statement (footers.ts). */
  | { code: "footers"; check: "C5" }
  | { code: "opening-balance"; check: "C5" }
  | { code: "interval-differs"; check: "C5"; dates: LocalDate[] }
  | { code: "interval-missing"; check: "C5"; dates: LocalDate[] }
  /** The dates whose rows can't be completed in order, and the plan indexes of those rows. */
  | { code: "recovery-times"; check: "C11"; dates: LocalDate[]; rows: number[] }
  /** A row this drop adds would come before committed history in instant order (spec §3.7). */
  /** `recordIds`: the rows that would come too early; `committed`: the committed row they'd come before. */
  | { code: "history-order"; check: "C11"; recordIds: string[]; committed: string }
  | { code: "time"; check: "build"; problem: BuildProblem }
  | { code: "overlap"; check: "C11" }
  /**
   * The record step 2 would write (or Forget would, with `forgetting`) is over Wealthfolio's storage
   * limit (spec §7.2): `bytes` of its serialized {addon_id, key, value}, against `limit`.
   */
  | { code: "record-size"; check: "storage"; bytes: number; limit: number };

export interface PendingTrade {
  origin: "drop" | "stored";
  recordId: string;
  /**
   * Its printed Settlement Amount, signed (negative for a buy), carried on the entry itself: two
   * stored rows sharing a record ID (an interrupted batch's duplicate) each count their own (round 10).
   */
  settlementAmount: Decimal;
  /** Index into BuildResult.trades, for this drop's trades. */
  trade?: number;
}

export interface DropAnalysis {
  /**
   * How far the analysis went: "full"; "identity", stopped before settlement pairing because the
   * client fingerprint, the timezone or the committed digest doesn't match (pairing, C5, rounding,
   * the plan and C11 aren't evaluated; the replay holds the built activities without rounding, so
   * the holdings checks C7–C9 still run; `batch` is "other" for another period's open batch, known
   * from its dates, and "none" otherwise, since without the plan its hash isn't known); or "early",
   * refused before anything else was read (the
   * period, the generation or an unfinished Forget).
   */
  scope: "full" | "identity" | "early";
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
  /**
   * C5's footers (Bank Total and Grand Total, footers.ts), each failing column. Computed from the
   * statement whenever the analysis gets past its early gates; when any fails, no matching is
   * eligible (spec §3.6). The `footers` refusal needs a complete pairing: without one, C4 refuses
   * (`unpaired-ledger`) and C5 is `not-evaluated`, so the footers aren't reported.
   */
  footers: FooterMismatch[];
  /**
   * The C5 walk (spec §3.4): the chosen matching's exact walk, or the printed walk when only that one
   * never empties; undefined when pairing isn't complete (C5 not evaluated).
   */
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
  /**
   * The checkpoint's last listed committed ledger date before `from` (its `intervalDates`, ≤ its
   * `to`), whether or not that date's key could be read: the close an opening-only drop books (C6).
   */
  lastCommittedDate?: LocalDate;
  replay: ReplayItem[];
  /**
   * The stored walk (spec §3.4; `relaxedWalk`), when pairing was complete: its per-date keys are what
   * this drop writes, and its comparison with committed keys is C5's.
   */
  relaxed?: IntervalWalk;
  /** The interval keys this drop writes: one per ledger date it covers (the stored walk's). */
  intervals: Record<LocalDate, Interval>;
  /** Each planned trade's ISIN, by record ID (for checking host-resolved assets after `import`). */
  isinOf: Record<string, string>;
  refusals: Refusal[];
  /**
   * The bytes of the storage write step 2 would make at its largest, as Wealthfolio counts them
   * (spec §7.2); 0 for a drop refused before anything else is read.
   */
  recordBytes: number;
  /**
   * Whether the host must check Wealthfolio's holdings against the replay after `import` (spec §6,
   * After import): rows are sent now, or the drop completes an open batch (a recovery, which may
   * send nothing if a crashed attempt saved every row before its check ran), and `to` is the
   * account's latest imported date. False for a drop analyseDrop refuses, which imports nothing.
   * The host reads it only once `checkDrop(…).importable` is true: a drop refused by the checks
   * alone (a C8 lot cost, say) leaves `refusals` empty and this flag possibly true (PR #7).
   */
  holdingsCheck: boolean;
}

/**
 * A drop refused before anything else is read (no interval key, no pairing). Its fields other than
 * the refusal are placeholders: a refused drop writes nothing, so nothing reads `firstImport` or the
 * rest from it.
 */
function refusedEarly(input: DropInput, pinned: string, refusal: Refusal): DropAnalysis {
  const { from, to } = input.statement.period;
  const record = input.stored.record;
  return {
    scope: "early", from, to, firstImport: !record || record.to === null, timezone: pinned, fingerprint: fingerprintOf(input.salt, input.statement.clientCode),
    digest: undefined, batch: { kind: "none" },
    pairing: { due: [], carryIns: [], pairs: [], deposits: [], unpairedLegs: [], unpairedRows: [], complete: false, eligible: false, searchSteps: 0, rowsExamined: 0, matchingsChecked: 0, edgeVisits: 0, workExhausted: false, matchingCapped: false, searchExhausted: false, searchWork: 0, walkSteps: 0 },
    footers: [], interval: undefined, rounding: { computed: false, reason: "refused" }, plan: [], planHash: planHash([]), alreadyImported: [], toSend: [],
    overlap: uncompared(),
    pendingAtTo: [], replay: [], intervals: {}, isinOf: {}, refusals: [refusal], recordBytes: 0, holdingsCheck: false,
  };
}

/**
 * The period gate (spec C2): a report period outside 1 January 1990 … 31 December 2099 is refused
 * with the date-out-of-range description before anything else, the build included (an activity
 * dated there couldn't be built). Undefined when the period is in range.
 */
export function periodRefusal(statement: Statement): Refusal | undefined {
  const { from, to } = statement.period;
  if (inDateRange(from) && inDateRange(to)) return undefined;
  const file = statement.files.transactionStatement;
  const problem = buildProblem("date-out-of-range", { ...(file !== undefined ? { file } : {}), report: "transactionStatement" });
  return { code: "period-out-of-range", check: "C2", problem };
}

export function analyseDrop(input: DropInput): DropAnalysis {
  const { statement, built, stored, listings } = input;
  const { from, to } = statement.period;
  const record = stored.record;
  const pinned = effectiveTimezone(record ? record.timezone : input.timezoneNow);
  // First the period (its build may have failed because of it), then an unfinished Forget (spec
  // §7.3): both refused before any interval key is read.
  const outOfRange = periodRefusal(statement);
  if (outOfRange) return refusedEarly(input, pinned, outOfRange);
  // A stored generation no key may carry (parseRecord already refuses such a record): before Forget,
  // since even Forget couldn't name the keys.
  if (record && !isValidGeneration(record.generation)) return refusedEarly(input, pinned, { code: "generation", check: "C3" });
  if (record?.forgetting) return refusedEarly(input, pinned, { code: "forgetting", check: "forget" });
  if (built.problems.length) throw new Error("analyseDrop needs a build without problems");
  // A contract on the host, not a check on the drop: it builds with the pinned timezone (the record's,
  // or Wealthfolio's at the first import), so no accepted or refused drop depends on this line.
  if (built.timezone !== pinned) throw new Error("the build must use the pinned timezone");
  const refusals: Refusal[] = [];

  if (!timezoneMatches(pinned, input.timezoneNow)) refusals.push({ code: "timezone", check: "timezone", pinned, now: effectiveTimezone(input.timezoneNow) });
  const gap = findGap(record, from);
  if (gap) refusals.push({ code: "gap", check: "C2", gap });
  const fingerprint = fingerprintOf(input.salt, statement.clientCode);
  if (record && record.fingerprint !== fingerprint) refusals.push({ code: "client-code", check: "C2" });

  const notPosted = stored.activities.filter((a) => !isPosted(a)).map((a) => a.recordId);
  if (notPosted.length) refusals.push({ code: "not-posted", check: "C3", recordIds: notPosted });
  const digest = record ? { recorded: record.digest, recomputed: digestOf(stored.activities, record.to) } : undefined;
  if (digest && digest.recorded !== digest.recomputed) refusals.push({ code: "digest", check: "C3" });

  const isinOf: Record<string, string> = {};
  for (const t of built.trades) isinOf[built.activities[t.activity].row.sourceRecordId] = t.isin;
  const pendingAtTo: PendingTrade[] = [
    ...built.trades.flatMap((t, i) => (to < t.trade.settlementDate
      ? [{ origin: "drop" as const, recordId: built.activities[t.activity].row.sourceRecordId, trade: i, settlementAmount: t.settlementAmount }]
      : [])),
    ...stored.activities.flatMap((a) => {
      const m = tradeMetadata(a);
      return isPosted(a) && a.localDate < from && m && m.settlementDate > to
        ? [{ origin: "stored" as const, recordId: a.recordId, settlementAmount: Decimal.parse(m.settlementAmount) }]
        : [];
    }),
  ];
  const committedTo = record?.to ?? null;
  const listed = committedTo === null ? [] : record!.intervalDates.filter((d) => d <= committedTo && d < from);
  const lastCommittedDate = listed.length ? listed.reduce((m, d) => (d > m ? d : m)) : undefined;

  // Another client's files, a changed timezone or an edited committed history refuse the drop
  // whatever its ledger says: stop before settlement pairing and C5's search, whose work is bounded
  // but can be long (spec §3.6). The replay of the built activities (no rounding: it's cash only)
  // still gives C7–C9.
  if (refusals.some((r) => r.code === "timezone" || r.code === "client-code" || r.code === "digest")) {
    // Another period's open batch is known from its dates alone, plan or no plan: it's reported here
    // too. (One of this period needs the plan hash, which the identity stop doesn't build.)
    const staged = record?.batch;
    const batch = staged && (staged.from !== from || staged.to !== to) ? batchStatus(record, from, to, "") : { kind: "none" as const };
    if (batch.kind === "other") refusals.push({ code: "open-batch", check: "C3", batch: { from: batch.batch.from, to: batch.batch.to } });
    const early = refusedEarly(input, pinned, refusals[0]);
    return {
      ...early, scope: "identity", batch, fingerprint, digest, refusals, pendingAtTo, isinOf, ...(lastCommittedDate ? { lastCommittedDate } : {}), overlap: notCompared(record, stored.activities, from, built),
      replay: replaySet(built.activities, built, stored.activities, from, to, listings),
    };
  }

  // Pairing prefers a matching under which C5 passes (spec §3.6); C5 is evaluated only with one. The
  // footers are C5's matching-independent part: read from the statement, never given.
  const footers = footerMismatches(statement);
  const footersPass = footers.length === 0;
  // The stored walk (§3.4) is what storage keeps and what committed keys are compared with; each
  // matching's own exact walk decides whether it's eligible. Both are built only once a complete
  // matching is being checked (C5 isn't evaluated otherwise). When the footers fail, the search
  // never builds the incremental checker; the diagnostics below still build both walks for the
  // chosen matching.
  let relaxed: IntervalWalk | undefined;
  const relaxedOf = (due: readonly DueTrade[]) => {
    if (!relaxed) {
      // Each date's exact trade cash: every due leg settles on its own Set Date in this Bank Book.
      const byDate = new Map<LocalDate, Decimal>();
      for (const d of due) byDate.set(d.settlementDate, (byDate.get(d.settlementDate) ?? Decimal.ZERO).add(legCash(d, "trade")));
      relaxed = relaxedWalk(statement, stored, byDate);
    }
    return relaxed;
  };
  // The printed walk (§3.4) reads only the statement and the stored start: the same for every matching.
  // (Kept once: walking it again gives the same walk, so dropping the cache changes only the work, an
  // equivalent mutant.)
  let printed: IntervalWalk | undefined;
  const printedOf = () => (printed ??= printedWalk(statement, stored));
  let checker: ReturnType<typeof walkChecker> | undefined;
  const pairing = pairSettlements(statement, built, stored, (due, pairs, changed, charge) => {
    // Failed footers or fixed C5 parts: no matching can be eligible, so the search stops at the
    // first (the incremental checker isn't even built; the chosen matching still gets its walk).
    // "never" ends the search, so this runs at most once without a checker. A printed walk that
    // never empties makes every complete matching eligible, so the search stops at the first too.
    if (!footersPass) return "never";
    if (!checker) {
      if (!walkPasses(relaxedOf(due))) return "never";
      if (!printedOf().empty) return true;
      checker = walkChecker(statement, stored, true);
    }
    return checker(due, pairs, changed, charge);
  });
  let interval: IntervalWalk | undefined;
  if (!pairing.complete) refusals.push({ code: "unpaired-ledger", check: "C4" });
  else {
    if (!footersPass) refusals.push({ code: "footers", check: "C5" });
    // Either cap truncates the search: the work budget, or PAIRING_BUDGET matchings (PR #7).
    const truncated = pairing.workExhausted || pairing.matchingCapped;
    if (truncated) refusals.push({ code: "pairing-budget", check: "C5" });
    // The chosen matching's exact walk, or the printed walk when only that one never empties (C5
    // passes with either); with the stored walk's comparison with committed keys.
    const storedWalk = relaxedOf(pairing.due);
    const exact = walkInterval(statement, pairing.due, pairing.pairs, stored);
    const walk = exact.empty && !printedOf().empty ? printedOf() : exact;
    interval = { ...walk, storedDiffers: storedWalk.storedDiffers };
    // Every comparison below starts from the latest committed key before `from`: when the checkpoint
    // lists that date but its key is missing, the walk would start from an older key (or zero), so
    // they aren't evaluated; only the missing key is reported (round 22).
    const startMissing = lastCommittedDate !== undefined && interval.missingKeys.includes(lastCommittedDate);
    if (!startMissing) {
      if (interval.opening && !interval.opening.consistent) refusals.push({ code: "opening-balance", check: "C5" });
      // An empty interval is reported only when it's proven that no matching is feasible: the stored
      // walk, every matching's superset, is empty itself (its row, the date's close, is cited: round
      // 22), or the search ran through every candidate (round 21; the chosen matching's row).
      // Otherwise (a cap, or an early stop on the footers or another fixed part) the walk is the
      // fallback matching's and proves nothing about the others (PR #7).
      if (interval.empty && storedWalk.empty) refusals.push({ code: "interval-empty", check: "C5", row: storedWalk.empty.row });
      else if (interval.empty && pairing.searchExhausted) refusals.push({ code: "interval-empty", check: "C5", row: interval.empty.row });
      if (interval.storedDiffers.length) refusals.push({ code: "interval-differs", check: "C5", dates: interval.storedDiffers.map((x) => x.date) });
    }
    if (interval.missingKeys.length) refusals.push({ code: "interval-missing", check: "C5", dates: interval.missingKeys });
  }

  const rounding = computeRounding(statement, built, stored, pairing);
  if (!rounding.computed && rounding.reason === "time") refusals.push({ code: "time", check: "build", problem: rounding.problem });
  // A rounding whose time can't be given leaves the drop with nothing built (as the builder does).
  let plan = !rounding.computed && rounding.reason === "time"
    ? []
    : [...built.activities, ...(rounding.computed ? rounding.activities : [])]
      .sort((a, b) => (a.localDate < b.localDate ? -1 : a.localDate > b.localDate ? 1 : a.order - b.order));
  const hash = planHash(plan);
  // Without the day's roundings the plan isn't the drop's, so its hash can't say whether an open
  // batch is this drop's: only another period's batch is known to be another drop's.
  const staged = record?.batch;
  const batch = rounding.computed || !staged || staged.from !== from || staged.to !== to ? batchStatus(record, from, to, hash) : { kind: "none" as const };
  if (batch.kind === "other") refusals.push({ code: "open-batch", check: "C3", batch: { from: batch.batch.from, to: batch.batch.to } });

  const storedIds = new Set(stored.activities.map((a) => a.recordId));
  const alreadyImported: number[] = [];
  const toSend: number[] = [];
  for (const [i, a] of plan.entries()) (storedIds.has(a.row.sourceRecordId) ? alreadyImported : toSend).push(i);

  // C11 compares the whole plan, roundings included: without them it isn't evaluated (spec §6).
  const overlap = rounding.computed
    ? compareOverlap(plan, stored.activities, record, from, to, batch.kind === "recovery")
    : notCompared(record, stored.activities, from, built);
  if (rounding.computed && !overlap.ok) refusals.push({ code: "overlap", check: "C11" });
  if (batch.kind === "recovery") {
    const times = recoveryTimes(plan, stored.activities, pinned, record?.to ?? null);
    if (times.ok) plan = times.plan;
    else refusals.push({ code: "recovery-times", check: "C11", dates: times.dates, rows: times.rows });
  }
  // The rows this drop adds or completes (to send, or saved by an unfinished batch), at the times
  // they'll have, must all come after the committed history before them (spec §3.7).
  //
  // Guards that mask mutations here (round 8, Codex 16): a non-POSTED stored row already refuses the
  // drop (not-posted, C3), so indexing only POSTED rows changes nothing. A row dated on the record's
  // `to` is committed, and C11 already orders committed rows in [from, to] against the plan by
  // global rank, so also counting it as fresh changes nothing. Without an open batch, every fresh
  // row is sent at 09:00:00 + k on its date with today's rules, and every committed row before that
  // date reads (with today's rules, as the host gives `localDate`) on an earlier date, so it's
  // earlier: with parseable committed instants, the check can only fail in recovery, where saved
  // rows keep their instants. (A committed instant that doesn't parse fails every fresh row, in any
  // drop: periods.ts, historyOrder.)
  if (rounding.computed) {
    const storedById = new Map(stored.activities.map((a) => [a.recordId, a]));
    const recordTo = record?.to ?? null;
    const fresh = plan.flatMap((p) => {
      const s = storedById.get(p.row.sourceRecordId);
      if (s && recordTo !== null && s.localDate <= recordTo) return [];
      return [{ recordId: p.row.sourceRecordId, localDate: p.localDate, instant: s ? s.instant : p.instant }];
    });
    const order = historyOrder(fresh, stored.activities, recordTo);
    if (order.late.length) refusals.push({ code: "history-order", check: "C11", recordIds: order.late, committed: order.committed! });
  }
  const intervals = interval && !interval.empty && relaxed && !relaxed.empty ? relaxed.byDate : {};
  // The record this drop can make, at its largest, must fit the host's storage limit: step 2's,
  // with a first import's generation at the longest the host makes, marked submitted (the latest
  // instant the mark can hold, the longest submission ID) with every traded ISIN bound to the largest asset ID the host stores
  // (LARGEST_ASSET_ID), and `forgetting` set as Forget would write it.
  let recordBytes: number;
  {
    const body = recordBody(fingerprint, pinned, record, intervals, from, to, hash, "g".repeat(MAX_GENERATION_LENGTH));
    const isins = [...new Set(Object.values(isinOf))];
    const largest: AccountRecord = {
      ...body, forgetting: true,
      batch: {
        ...body.batch!, submittedAt: Number.MAX_SAFE_INTEGER, submissionId: "s".repeat(MAX_SUBMISSION_ID_LENGTH), settled: true,
        ...(isins.length ? { assets: Object.fromEntries(isins.map((isin) => [isin, LARGEST_ASSET_ID])) } : {}),
      },
    };
    const bytes = recordPayloadBytes(input.accountId ?? "a".repeat(MAX_STORAGE_KEY_LENGTH - accountKey("").length), largest);
    if (bytes > STORAGE_PAYLOAD_LIMIT) refusals.push({ code: "record-size", check: "storage", bytes, limit: STORAGE_PAYLOAD_LIMIT });
    recordBytes = bytes;
  }
  return {
    scope: "full", from, to, firstImport: !record || record.to === null, timezone: pinned, fingerprint, digest, batch,
    footers, pairing, interval, rounding, plan, planHash: hash, alreadyImported, toSend, overlap, pendingAtTo, ...(lastCommittedDate ? { lastCommittedDate } : {}),
    // Without the roundings (an incomplete pairing, or a rounding time refused), the replay still
    // holds every built activity: rounding moves cash only, so C7–C9 still run (C6 doesn't).
    replay: replaySet(effectiveInstants(rounding.computed ? plan : built.activities, stored.activities), built, stored.activities, from, to, listings),
    intervals,
    relaxed,
    isinOf, refusals, recordBytes,
    holdingsCheck: refusals.length === 0 && (toSend.length > 0 || batch.kind === "recovery") && (record?.to == null || to >= record.to),
  };
}

/**
 * An overlap that wasn't compared (the analysis stopped before the plan, or the plan lacks its
 * roundings), with only whether C11 would have had anything to compare: a committed day in the
 * period, or a stored row after the record's `to` (compareOverlap's `applicable`).
 */
function notCompared(record: AccountRecord | undefined, stored: readonly StoredActivity[], from: LocalDate, built: BuildResult): Overlap {
  const recordTo = record?.to ?? null;
  // The build's record IDs stand in for the plan's: a committed row before `from` sharing one would
  // fail C11 (round 11). The roundings' IDs aren't known without the roundings (whether a ledger date
  // has a non-zero rounding is what wasn't computed), so a collision with a rounding's ID isn't
  // reported here, only once the comparison runs (round 12, agy 1).
  const builtIds = new Set(built.activities.map((a) => a.row.sourceRecordId));
  const applicable = (recordTo !== null && from <= recordTo) || stored.some((a) => recordTo === null || a.localDate > recordTo) || duplicateIds(stored).length > 0
    || committedEarlier(stored, recordTo, from, (id) => builtIds.has(id)).length > 0;
  return { ...uncompared(), applicable };
}

/**
 * An overlap nothing was compared for: no finding, and `ok` false since it passed nothing. Fresh
 * arrays each time: no two analyses share one (round 17).
 */
const uncompared = (): Overlap => ({
  applicable: false, storedUnmatched: [], rebuiltUnmatched: [], differing: [], afterTo: [], afterToUnexplained: [], needsReview: [], duplicates: [], ok: false,
});

/**
 * The plan with each row at the instant it has in Wealthfolio: a stored row's own stored instant (a
 * saved batch row, or a committed one), a missing row's as it will be sent (recovery has already
 * retimed it). Only replay reads this; the plan, `toSend` and the payloads are unchanged.
 */
function effectiveInstants(plan: readonly BuiltActivity[], stored: readonly StoredActivity[]): BuiltActivity[] {
  const instantOf = new Map(stored.map((a) => [a.recordId, a.instant]));
  return plan.map((p) => {
    const at = instantOf.get(p.row.sourceRecordId);
    return at === undefined || at === p.instant ? p : { ...p, instant: at };
  });
}

// ---------------------------------------------------------------------------------------------------
// Write protocol (spec §7.2)

/**
 * The host calls the write helpers (this, then `commit`) only for a drop whose check report is
 * importable (`checkDrop(…).importable`): this throws on analyseDrop's refusals, but a drop refused
 * by the checks alone has none (PR #7).
 *
 * Step 2: the record to write before `import`: the batch, and the drop's ledger dates added to
 * `intervalDates`. On the first import (no record) it's created with the fingerprint, the pinned
 * timezone, `generation` (a fresh random value the caller makes), `to: null` and the empty digest.
 */
export function recordWithBatch(analysis: DropAnalysis, record: AccountRecord | undefined, generation: string): AccountRecord {
  if (analysis.refusals.length) throw new Error("a refused drop writes nothing");
  // A new record's generation is the host's to make; one no storage key can carry is a host bug.
  if (!record && !isValidGeneration(generation)) throw new RangeError("a generation is 1 to 64 of A–Z a–z 0–9 _ . -");
  return recordBody(analysis.fingerprint, analysis.timezone, record, analysis.intervals, analysis.from, analysis.to, analysis.planHash, generation);
}

function recordBody(
  fingerprint: string, timezone: string, record: AccountRecord | undefined, intervals: Record<LocalDate, Interval>,
  from: LocalDate, to: LocalDate, planHash: string, generation: string,
): AccountRecord {
  // A new record, never the caller's changed in place: the size check builds one for every drop,
  // refused ones included (round 15).
  const base: AccountRecord = record ?? { fingerprint, timezone, generation, to: null, digest: digestOf([], null), intervalDates: [] };
  // Sorted for the in-memory record; the stored bitmap is sorted whatever the order, so on the
  // storage path dropping the sort changes nothing (round 12: an equivalent mutant).
  const intervalDates = [...new Set([...base.intervalDates, ...Object.keys(intervals)])].sort();
  // On recovery the record already holds this very batch (same from, to and plan hash: that's what
  // made it a recovery), so writing it again leaves it as it was, its submitted mark and asset
  // bindings included: rows handed to `import` before may still land (spec §7.2).
  const same = base.batch && base.batch.from === from && base.batch.to === to && base.batch.planHash === planHash ? base.batch : undefined;
  return {
    ...base, intervalDates,
    batch: {
      from, to, planHash, ...(same?.submittedAt !== undefined ? { submittedAt: same.submittedAt } : {}),
      ...(same?.submissionId !== undefined ? { submissionId: same.submissionId } : {}), ...(same?.assets !== undefined ? { assets: same.assets } : {}),
      ...(same?.settled ? { settled: true as const } : {}),
    },
  };
}

export type CommitResult =
  /** Write `intervals` under the record's generation, then the record (one write). */
  | { ok: true; record: AccountRecord; intervals: Record<LocalDate, Interval> }
  | {
    ok: false; missing: string[]; differing: string[]; extras: string[]; duplicates: string[];
    /** Add-on rows anywhere in the account that aren't POSTED. */
    notPosted: string[];
    /** The committed rows (dated ≤ the record's `to`) no longer give the record's digest. */
    digestChanged: boolean;
    /** Planned trades sent without an `assetId` whose stored asset isn't the host-resolved one. */
    unresolvedAssets: string[];
    /** Rows this drop added that come before committed history in instant order (spec §3.7). */
    historyOrder: string[];
    /** Rows this drop added or completed that don't read on their planned date between 03:00:00 and 20:59:59 (spec §7.2). */
    outsideMargin: string[];
  };

/**
 * Steps 3–4: after `import` (or with nothing to send), the read-back must show:
 * - every planned row stored once, POSTED, not flagged for review, with the planned fields (compared
 *   as C11 compares them, so a recovery that spans a tz database update still completes);
 * - a trade planned without an `assetId` stored with the asset the host resolved for its ISIN after
 *   `import` (`resolved`, the confirmed listings with their recorded `assetId`s);
 * - no other add-on row after the record's `to`, no add-on row that isn't POSTED, and the committed
 *   history unchanged (its digest still the record's), so an edit made during the wait can't
 *   become part of history.
 * Then the checkpoint: `to` = max(stored `to`, the drop's `to`), the digest of the rows dated ≤ it,
 * the drop's interval keys, and no batch.
 */
export function commit(
  analysis: DropAnalysis, record: AccountRecord, storedAfter: readonly StoredActivity[],
  host: { timezoneNow: string | undefined; resolved?: Listings },
): CommitResult {
  const resolved = host.resolved ?? {};
  // Wealthfolio's timezone, re-read by the host just before this call: if it changed since the
  // record was pinned, Wealthfolio would book the rows on other dates, so nothing is published and
  // the batch stays open (spec §7.2; round 22).
  if (!timezoneMatches(record.timezone, host.timezoneNow)) {
    throw new Error("Wealthfolio's timezone isn't the pinned one: the checkpoint can't be published");
  }
  // Only an admitted drop, against the record step 2 wrote for it (its batch: this drop's period and
  // plan hash), whether or not anything was sent: a refused analysis may still have a plan and keys
  // (a gap, say), and its read-back could otherwise pass and advance `to` past what was checked.
  if (analysis.refusals.length) throw new Error("a refused drop can't be committed");
  const staged = record.batch;
  if (!staged || staged.from !== analysis.from || staged.to !== analysis.to || staged.planHash !== analysis.planHash) {
    throw new Error("commit needs the record whose batch is this drop's (step 2)");
  }
  const byId = new Map(storedAfter.map((a) => [a.recordId, a]));
  const duplicates = duplicateIds(storedAfter);
  const planned = new Set(analysis.plan.map((a) => a.row.sourceRecordId));
  const missing: string[] = [];
  const compared: { s: StoredActivity; i: number }[] = [];
  const unresolvedAssets: string[] = [];
  for (const [i, p] of analysis.plan.entries()) {
    const s = byId.get(p.row.sourceRecordId);
    if (!s) {
      missing.push(p.row.sourceRecordId);
      continue;
    }
    compared.push({ s, i });
    if (p.role === "trade" && p.row.assetId === undefined) {
      const isin = analysis.isinOf[p.row.sourceRecordId];
      const want = isin === undefined ? undefined : resolved[isin]?.assetId;
      if (want === undefined || s.assetId !== want) unresolvedAssets.push(s.recordId);
    }
  }
  const differing = compareRows(analysis.plan, compared).map((d) => d.recordId);
  const extras = storedAfter
    .filter((a) => (record.to === null || a.localDate > record.to) && !planned.has(a.recordId))
    .map((a) => a.recordId);
  const notPosted = storedAfter.filter((a) => !isPosted(a)).map((a) => a.recordId);
  const digestChanged = digestOf(storedAfter, record.to) !== record.digest;
  // The rows this drop added or completed, as stored, after the committed history before them.
  const fresh = compared.filter(({ s }) => record.to === null || s.localDate > record.to).map(({ s }) => ({ recordId: s.recordId, localDate: s.localDate, instant: s.instant }));
  const historyOrder = historyOrderViolations(fresh, storedAfter, record.to);
  // Every fresh row keeps the day's 3-hour margin on its planned date (spec §7.2), as recovery checked.
  // (Selecting these by planned date instead of stored date refuses the same read-backs: C11 checks
  // the stored date against the planned one independently; round 14, an equivalent mutant.)
  const outsideMargin = compared
    .filter(({ s }) => record.to === null || s.localDate > record.to)
    .filter(({ s, i }) => !inMargin(s.instant, analysis.plan[i].localDate, analysis.timezone))
    .map(({ s }) => s.recordId);
  if (missing.length || differing.length || extras.length || duplicates.length || notPosted.length || digestChanged || unresolvedAssets.length || historyOrder.length || outsideMargin.length) {
    return { ok: false, missing, differing, extras, duplicates, notPosted, digestChanged, unresolvedAssets, historyOrder, outsideMargin };
  }
  const to = record.to !== null && record.to > analysis.to ? record.to : analysis.to;
  const { batch: _, ...rest } = record;
  return { ok: true, record: { ...rest, to, digest: digestOf(storedAfter, to) }, intervals: analysis.intervals };
}
