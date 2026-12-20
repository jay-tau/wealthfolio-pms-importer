// A drop evaluated against Wealthfolio and add-on storage (spec §6, §7.2 step 1): everything read
// fresh, normalised, built, analysed and checked. The check screen (step 8) shows one; the write
// protocol's step 1 computes another under the account's lock and compares the two exactly.

import {
  type AccountFacts, type BuildResult, type BuiltActivity, type CheckReport, type DropAnalysis, type FifoResult, type Interval, type Listing, type StoredState,
  analyseDrop, build, checkDrop, effectiveTimezone, fifoReplay, fingerprintOf, isKnownTimezone, localDateOf, periodRefusal, problemReport,
} from "../core/index.ts";
import { Fraction } from "../core/fraction.ts";
import { inlineCompute } from "../analysis/compute.ts";
import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate, Statement } from "../wealthspectrum/types.ts";
import { accountFacts, findAccount, listActivitiesOf, validAccountId } from "./accounts.ts";
import { type HostDeps, PendingHolds } from "./deps.ts";
import { canonical } from "./canonical.ts";
import { HostError, asHostError } from "./errors.ts";
import {
  type AssetIssue, type StoredListing, assetIssue, assetOwner, listingOwner, readListing, readListings, toCoreListings, tradedIsins, unboundBlockDeal, validAssetId,
} from "./listings.ts";
import { normaliseActivities } from "./normalise.ts";
import type { HostAccount, HostPort } from "./port.ts";
import { type RecordRead, UNREADABLE_RECORD, clientKey, readIntervals, readRecord, readSalt, storageRead } from "./storage.ts";

/**
 * A refusal of the host's own, beside the core's report:
 * - spec §5: a traded ISIN without a confirmed listing (`listing-needed`), or whose listing isn't
 *   its own (`listing-taken`: the listing's owner key names another ISIN, or none); an asset that
 *   isn't its confirmed listing any more (`asset-missing`; `asset-deleted` when Wealthfolio says for
 *   certain it's gone, which clearDeletedAsset can clear; `asset-bound-deleted` when only an earlier
 *   attempt of this batch's mark binds it, which nothing can clear; `asset-deleted-meanwhile` when
 *   only a stored trade read before it and the trade were deleted named it, which a new read clears; `asset-changed`), that's priced manually
 *   (`asset-manual`: 3.14.0 would write the trade prices into its quotes), that isn't the one an
 *   earlier attempt of this batch sent the ISIN's trades with (`asset-substituted`), that no mapping owns
 *   (`asset-unmapped`), that another ISIN owns (`asset-taken`), that two ISINs' listings name
 *   (`asset-shared`), or two assets under one ISIN's stored trades (`asset-ambiguous`); a stored
 *   add-on trade with no usable asset ID (`asset-unbound`: Wealthfolio clears it when the asset is
 *   deleted);
 * - spec §7.2: the batch's latest mark is unsettled (its `import` never resolved with a summary, or
 *   was never called after the mark), its hold is still on, and planned rows are still missing, so
 *   they may still land (`import-pending`); the statements' saved choice doesn't name this account
 *   (`chosen-elsewhere`: another tab chose another, or the choice is gone);
 * - spec §6, after import: a planned activity dated after today in Wealthfolio's zone, which its
 *   holdings don't count yet (`future-dated`), or a value the holdings check can't verify to ₹0.0001
 *   through Wealthfolio's floats (`holdings-unverifiable`).
 * `security` is the ISIN's index in the evaluation's `isins`; rows are named by record ID.
 */
export interface Blocker {
  code:
    | "listing-block-deal" | "listing-needed" | "listing-taken" | "asset-missing" | "asset-deleted" | "asset-bound-deleted" | "asset-deleted-meanwhile" | "asset-changed" | "asset-manual" | "asset-substituted" | "asset-unmapped" | "asset-ambiguous" | "asset-taken" | "asset-shared"
    | "asset-unbound" | "import-pending" | "future-dated" | "holdings-unverifiable" | "chosen-elsewhere";
  security?: number;
  recordIds?: string[];
}

export interface Evaluation {
  accountId: string;
  statement: Statement;
  /** Wealthfolio's timezone setting as read ("" or undefined when unset; undefined when not read). */
  timezoneNow: string | undefined;
  /** Undefined when an early refusal stopped before the account was read. */
  account?: HostAccount;
  facts?: AccountFacts;
  record: RecordRead | { kind: "not-read" };
  /** Today in Wealthfolio's zone, when the account was read. */
  today?: LocalDate;
  /** What the core was given. */
  stored: StoredState;
  /** The traded ISINs, sorted; blockers name securities by index here. */
  isins: string[];
  /** Confirmed listings as stored, with any asset ID recovered from the stored trades. */
  listings: Record<string, StoredListing>;
  /** Traded ISINs without a saved asset binding or a trade already stored for this drop. */
  unimportedIsins: string[];
  built: BuildResult;
  /** Undefined when the build refused the drop (a missing listing, a time the zone skips, …). */
  analysis?: DropAnalysis;
  /**
   * Every storage key read, with the value first read (null: not set). The import re-reads them
   * right before it submits (spec §7.2's tab rule): mappings, owners, the client's choice, the salt,
   * intervals.
   */
  reads: ReadonlyMap<string, unknown>;
  report: CheckReport;
  blockers: Blocker[];
  /** The report is importable and nothing of the host's refuses the drop. */
  importable: boolean;
  /**
   * Everything read and computed, in one canonical text: the statement (every figure the checks
   * compare; not the client code, which the record's fingerprint stands for), the report, the
   * analysis (plan, roundings, record IDs to send, every interval's exact bounds, the replay), the
   * replay's totals, the listings and which lack recorded imports, the account's facts, the record as stored, the timezone setting
   * as read, today and the blockers. Step 1 compares these exactly, so any change, even one that
   * leaves the result the same (a new day, another currency that fails C3 too, "UTC" for an unset
   * zone), shows the screen again. Notes and descriptions are sent but aren't part of this digest
   * or the stored plan hash. In memory only: never stored or shown.
   */
  digest: string;
}

export { canonical } from "./canonical.ts";

/**
 * The asset each ISIN's already-stored trades in the plan carry, when they agree on one: the plan's
 * trades and the stored activities each read once.
 */
function storedAssets(built: BuildResult, stored: StoredState): (isin: string) => { assetId?: string; ambiguous: boolean } {
  // A trade's record ID hashes its ISIN (spec §4.3), so it names one ISIN.
  const isinOf = new Map<string, string>();
  for (const t of built.trades) isinOf.set(built.activities[t.activity].row.sourceRecordId, t.isin);
  const assets = new Map<string, Set<string>>();
  for (const a of stored.activities) {
    const isin = isinOf.get(a.recordId);
    // A stored trade without an asset (asset-unbound's) agrees with no asset, and makes none ambiguous.
    if (isin === undefined || a.assetId === undefined) continue;
    assets.set(isin, (assets.get(isin) ?? new Set()).add(a.assetId));
  }
  return (isin) => {
    const found = assets.get(isin);
    if (found && found.size > 1) return { ambiguous: true };
    return found?.size === 1 ? { assetId: [...found][0], ambiguous: false } : { ambiguous: false };
  };
}

export { IMPORT_SETTLED_MS } from "./deps.ts";

/**
 * The largest magnitude the holdings check can verify (spec §6): 2^36 (₹68,71,94,76,736, about
 * ₹6,872 crore). Wealthfolio holds each value as a rust_decimal Decimal x (a 96-bit mantissa m and a
 * scale s ≤ 28) and sends it as the float rust_decimal 1.43.0's `to_f64` gives, which isn't one
 * correctly rounded conversion. With u = 2^-53, for s > 0 it computes:
 *   I = ⌊m / 10^s⌋ as f64 (exact: I < 2^36 < 2^53);
 *   F = fl(fl(m mod 10^s) / fl(10^s)), within 3.00001u of the true fraction f < 1 (three roundings,
 *       f·((1 + u)²/(1 − u) − 1) at most; fl(10^s) is exact up to s = 22; F itself can round to 1:
 *       at scale 28, 10^28 − 1 and 10^28 are the same double, so the bound is absolute, not 3u·F);
 *   v = fl(I + F), so |v − x| ≤ 3.00001u + u·(x + 3.00001u) =: E ≤ u·(x + 3.0001);
 *   P = fl(v · R) with R = `10f64.powi(s)`, q = round(P), result fl(q / R): one computed factor R
 *   in the multiply and the divide. Rust leaves `powi`'s precision unspecified; the standard binary
 *   exponentiation (compiler-rt's `__powidf2`) gives fl(10^s) for every s ≤ 28, its partial products
 *   below 10^22 being exact and its last multiply rounding once.
 * Write R = 10^s(1 + r): r = 0 up to s = 22, where 10^s is exact; |r| ≤ u above it, `powi` being
 * correctly rounded; and, were it two units off in its last place, |r| ≤ 5u (two units at 10^25 are
 * about 4.68u). q is the integer nearest P, so |q − P| ≤ |m − P| (m is an integer), and
 * q/R = P/R + (q − P)/R with P/R = v(1 + ε) and |(q − P)/R| ≤ |m/R − P/R| = |x/(1 + r) − v(1 + ε)|
 * ≤ E + |r|·x/(1 − |r|) + u·v, since |x − x/(1 + r)| = |r|·x/|1 + r|. So |q/R − x| ≤ D :=
 * 2E + 2u·v + |r|·x/(1 − |r|), and the last division, fl(q/R) = (q/R)(1 + δ), adds u·|q/R| ≤ u·(x + D):
 * the result is within (1 + u)·D + u·x ≤ (5u + |r|/(1 − |r|))·x + 6.0004u of x below 2^36 (v ≤ x + E;
 * the u·E and u·D terms are under 0.0002u there). R's error enters once, the same factor in the
 * multiply and the divide. (Past 2^53, q = P and the same holds.)
 * For s = 0 it's one rounding of an integer below 2^53: exact. Below 2^36 the error is under
 * ₹0.0000382 up to scale 22 (a margin of over 2.6 times on the ₹0.0001 tolerance), under ₹0.0000458
 * above it (a cost basis's scale can be 28), and under ₹0.0000763 even with |r| ≤ 5u. At 2^40 the
 * bound is 6.1e-4 (scale 22), and a real vector fails: a one-share buy at ₹10,99,51,16,27,000.1473
 * comes back as …000.1474609375.
 */
export const HOLDINGS_VERIFIABLE = Decimal.parse("68719476736");

/** Whether every value the holdings check compares (cash, each holding's quantity and cost) is below the limit. */
export function holdingsVerifiable(fifo: FifoResult): boolean {
  const limit = Fraction.from(HOLDINGS_VERIFIABLE);
  if (fifo.cash.abs().gte(HOLDINGS_VERIFIABLE)) return false;
  const byHolding = new Map<string, { quantity: Decimal; cost: Fraction }>();
  for (const lot of fifo.lots) {
    const h = byHolding.get(lot.holding) ?? { quantity: Decimal.ZERO, cost: Fraction.ZERO };
    byHolding.set(lot.holding, { quantity: h.quantity.add(lot.quantity), cost: h.cost.add(lot.cost) });
  }
  for (const h of byHolding.values()) {
    if (h.quantity.abs().gte(HOLDINGS_VERIFIABLE) || h.cost.cmp(limit) >= 0 || Fraction.ZERO.sub(h.cost).cmp(limit) >= 0) return false;
  }
  return true;
}

/** The blocker for each way an asset isn't its listing any more. */
const issueBlocker = { missing: "asset-missing", deleted: "asset-deleted", changed: "asset-changed", manual: "asset-manual" } as const satisfies Record<AssetIssue, Blocker["code"]>;

const NO_FACTS: AccountFacts = { isActive: false, isArchived: false, currency: "", accountType: "", trackingMode: "", foreignActivities: 0 };

/** The port with every storage read recorded (the first value read of each key). */
function recording(host: HostPort, reads: Map<string, unknown>, signal?: AbortSignal): HostPort {
  return new Proxy(host, {
    get(target, prop) {
      if (prop === "storageGet") {
        return async (key: string) => {
          signal?.throwIfAborted();
          const value = await target.storageGet(key);
          if (!reads.has(key)) reads.set(key, value);
          return value;
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (...args: unknown[]) => {
        signal?.throwIfAborted();
        return Reflect.apply(v, target, args);
      } : v;
    },
  });
}

function finish(e: Omit<Evaluation, "importable" | "digest">): Evaluation {
  const importable = e.report.importable && e.blockers.length === 0 && e.analysis !== undefined;
  const replayTotals = e.analysis ? fifoReplay(e.analysis.replay) : undefined;
  const withoutLabels = ({ row, ...a }: BuiltActivity) => {
    const { comment: _, description: __, ...fields } = row;
    return { ...a, row: fields };
  };
  const analysis = e.analysis ? {
    ...e.analysis, plan: e.analysis.plan.map(withoutLabels),
    rounding: e.analysis.rounding.computed ? { ...e.analysis.rounding, activities: e.analysis.rounding.activities.map(withoutLabels) } : e.analysis.rounding,
  } : null;
  const digest = canonical({
    statement: { ...e.statement, clientCode: null },
    timezoneNow: e.timezoneNow ?? null, facts: e.facts ?? null, record: e.record.kind === "ok" || e.record.kind === "unreadable" ? e.record.text : e.record.kind,
    today: e.today ?? null, listings: e.listings, isins: e.isins, unimportedIsins: e.unimportedIsins, report: e.report, blockers: e.blockers,
    built: { activities: e.built.activities.map(withoutLabels), trades: e.built.trades, dayCounts: e.built.dayCounts, timezone: e.built.timezone, problems: e.built.problems },
    analysis, replayTotals: replayTotals ?? null,
  });
  return { ...e, importable, digest };
}

/**
 * C2's period gate as a check report (spec §8 step 2, §6), for the page to show before the first-run
 * questions: undefined when the period is in range. Pure: it reads nothing from Wealthfolio, the
 * salt included, as the gate requires.
 */
export function periodGateReport(statement: Statement): CheckReport | undefined {
  if (!periodRefusal(statement)) return undefined;
  const built: BuildResult = { activities: [], trades: [], dayCounts: {}, timezone: effectiveTimezone(undefined), problems: [] };
  const analysis = analyseDrop({ statement, built, stored: { activities: [], intervals: {} }, listings: {}, salt: "", timezoneNow: undefined });
  return checkDrop({ statement, built, analysis, account: NO_FACTS });
}

/**
 * A drop refused before anything else is read (spec §6, §7.3): the period (before any host read),
 * an unreadable record or an unfinished Forget (after reading only the record). No activity, account
 * or interval key is read for these, so nothing unrelated can stand in for the refusal.
 */
function early(accountId: string, statement: Statement, isins: string[], record: RecordRead | { kind: "not-read" }, salt: string, reads: ReadonlyMap<string, unknown>): Evaluation {
  const coreRecord = record.kind === "ok" ? record.record : record.kind === "unreadable" ? UNREADABLE_RECORD : undefined;
  const built: BuildResult = { activities: [], trades: [], dayCounts: {}, timezone: effectiveTimezone(coreRecord?.timezone), problems: [] };
  const stored: StoredState = { activities: [], ...(coreRecord ? { record: coreRecord } : {}), intervals: {} };
  const analysis = analyseDrop({ statement, built, stored, listings: {}, salt, timezoneNow: undefined, accountId });
  const report = checkDrop({ statement, built, analysis, account: NO_FACTS });
  return finish({ accountId, statement, timezoneNow: undefined, record, stored, isins, listings: {}, unimportedIsins: [], built, analysis, report, blockers: [], reads });
}

export async function evaluateDrop(deps: Pick<HostDeps, "host" | "clock" | "holds" | "compute">, accountId: string, statement: Statement, signal?: AbortSignal): Promise<Evaluation> {
  const { clock } = deps;
  const reads = new Map<string, unknown>();
  const host = recording(deps.host, reads, signal);
  const isins = tradedIsins(statement);
  if (periodRefusal(statement)) return early(accountId, statement, isins, { kind: "not-read" }, "", reads);
  const salt = await readSalt(host);
  if (salt === undefined) throw new HostError("salt-malformed", { field: "missing" });
  if (!validAccountId(accountId)) throw new HostError("account-malformed", { field: "id" });
  // A hold starts when the session first reads the mark (spec §7.2), whoever reads it (the record
  // reader registers it); whether it still holds is decided at the end, after every other read.
  const record = await readRecord(host, accountId, deps);
  if (record.kind === "unreadable" || (record.kind === "ok" && record.record.forgetting === true)) return early(accountId, statement, isins, record, salt, reads);

  let timezoneNow: string | undefined;
  try {
    timezoneNow = (await host.timezone()) ?? undefined;
  } catch (e) {
    throw asHostError(e, "settings.get");
  }
  if (timezoneNow !== undefined && typeof timezoneNow !== "string") throw new HostError("host-call", { call: "settings.get" });
  const account = await findAccount(host, accountId);
  const coreRecord = record.kind === "ok" ? record.record : undefined;
  const pinned = effectiveTimezone(coreRecord ? coreRecord.timezone : timezoneNow);
  const blockers: Blocker[] = [];
  // The statements' saved choice must still name this account (spec §7.2): another tab may have
  // chosen another, or the choice may be gone (Forget keeps it). Read through the recording host,
  // the final guard's whole comparison of the reads re-checks it.
  if ((await storageRead(host, clientKey(fingerprintOf(salt, statement.clientCode)))) !== accountId) blockers.push({ code: "chosen-elsewhere" });
  /** Assets re-read so far, by asset and the ISIN whose listing it was compared with: each claim is checked. */
  const checked = new Map<string, AssetIssue | undefined>();
  // JSON of the pair: an asset ID is any text Wealthfolio accepts (a NUL included), so no separator
  // character could keep two pairs apart.
  const checkKey = (assetId: string, isin: string) => JSON.stringify([assetId, isin]);
  /** The assets recovered for this drop from its stored trades, as they are. */
  const recoveredIds = new Set<string>();

  const traded = await readListings(host, isins);
  for (const [security, isin] of isins.entries()) {
    const l = traded[isin];
    if (l === undefined) blockers.push({ code: "listing-needed", security });
    // Each listing is one ISIN's: two mappings can hold the same listing's text only if storage was
    // changed by hand, and then only the ISIN its owner key names may trade on it.
    else if ((await listingOwner(host, l)) !== isin) blockers.push({ code: "listing-taken", security });
  }

  const raw = await listActivitiesOf(host, accountId);
  // An unknown pinned zone can't place stored rows on dates; the build refuses the drop for it.
  const zoneKnown = isKnownTimezone(pinned);
  const normalised = zoneKnown ? normaliseActivities(raw, accountId, pinned) : { activities: [], foreign: raw.length };
  const facts = accountFacts(account, normalised.foreign);
  const intervals: Record<LocalDate, Interval> = coreRecord ? await readIntervals(host, accountId, coreRecord) : {};
  const stored: StoredState = { activities: normalised.activities, ...(coreRecord ? { record: coreRecord } : {}), intervals };
  const wealthfolioZone = effectiveTimezone(timezoneNow);
  const today = isKnownTimezone(wealthfolioZone) ? localDateOf(clock.now(), wealthfolioZone) : undefined;

  // Each stored trade's asset, by the ISIN whose mapping owns it (spec §5): the replay names a stored
  // trade's holding by ISIN through these listings, also for securities this drop doesn't trade.
  const tradesOn = new Map<string, string[]>();
  const unbound: string[] = [];
  for (const a of stored.activities) {
    if (a.activityType !== "BUY" && a.activityType !== "SELL") continue;
    if (!validAssetId(a.assetId)) {
      unbound.push(a.recordId);
      continue;
    }
    const ids = tradesOn.get(a.assetId);
    if (ids) ids.push(a.recordId);
    else tradesOn.set(a.assetId, [a.recordId]);
  }
  const owners = new Map<string, string | undefined>();
  const listings: Record<string, StoredListing> = {};
  for (const assetId of [...tradesOn.keys()].sort()) {
    const owner = await assetOwner(host, assetId);
    owners.set(assetId, owner);
    if (owner !== undefined && traded[owner] === undefined) {
      const held = await readListing(host, owner);
      if (held) listings[owner] = held;
    }
  }
  Object.assign(listings, traded);
  // A trade with no asset can't be placed on a listing, and recovery can't send it again.
  if (unbound.length) blockers.push({ code: "asset-unbound", recordIds: unbound.sort() });
  // An import handed to Wealthfolio may still land (spec §7.2): while the latest submission is
  // uncertain (not settled: its `import` never resolved with a summary; ten minutes of wall-clock
  // time after its mark and ten on this session's monotonic clock since it marked or first saw it,
  // PendingHolds), the batch's missing rows wait, whatever an earlier attempt left visible; with
  // none missing, the batch landed. Decided below, once the plan says what's missing (a drop the
  // build refuses sends nothing, so nothing waits).
  const batch = coreRecord?.batch;

  let built = build(statement, toCoreListings(listings), pinned);
  const unimportedIsins: string[] = [];
  let analysis: DropAnalysis | undefined;
  let report: CheckReport;
  if (built.problems.length === 0) {
    // A listing without an asset ID takes the one its already-stored trades in this plan agree on
    // (spec §5: recovered from the stored trades), once its profile shows the confirmed listing and
    // no other ISIN owns it. The plan is then built with it, so the missing rows go out with it.
    const known = toCoreListings(listings);
    const recovered: Record<string, Listing> = { ...known };
    const storedAssetOf = storedAssets(built, stored);
    // An earlier attempt of this batch sent an ISIN's trades with an explicit asset (the batch's
    // bindings, spec §7.2): its trades must be found on exactly that one, and the missing rows go
    // out with it; 3.14.0 can store them on a substitute with the same profile, never adopted.
    for (const [security, isin] of isins.entries()) {
      const l = listings[isin];
      if (!l) continue;
      const bound = batch?.assets?.[isin];
      if (l.assetId !== undefined) {
        if (bound !== undefined && l.assetId !== bound) blockers.push({ code: "asset-substituted", security });
        continue;
      }
      const found = storedAssetOf(isin);
      // A batch can name an asset before any of its trades are stored.
      if (found.assetId === undefined) unimportedIsins.push(isin);
      if (found.ambiguous) blockers.push({ code: "asset-ambiguous", security });
      if (bound !== undefined && found.assetId !== undefined && found.assetId !== bound) {
        blockers.push({ code: "asset-substituted", security });
        continue;
      }
      const candidate = found.assetId ?? bound;
      if (candidate === undefined) continue;
      const owner = owners.has(candidate) ? owners.get(candidate) : await assetOwner(host, candidate);
      if (owner !== undefined && owner !== isin) {
        blockers.push({ code: "asset-taken", security });
        continue;
      }
      const issue = await assetIssue(host, candidate, l);
      checked.set(checkKey(candidate, isin), issue);
      recoveredIds.add(candidate);
      // The listing names no asset here, so there's no binding for clearDeletedAsset to clear: an
      // asset the batch's mark binds, deleted since, leaves it unfinishable. One only a stored trade
      // named was deleted with that trade after the activities were read (3.14.0 deletes no asset
      // an activity is on): read again, it's gone.
      if (issue) {
        const deleted = candidate === bound ? "asset-bound-deleted" : "asset-deleted-meanwhile";
        blockers.push({ code: issue === "deleted" ? deleted : issueBlocker[issue], security });
      }
      else {
        listings[isin] = { ...l, assetId: candidate };
        recovered[isin] = { ...known[isin], assetId: candidate };
      }
    }
    if (Object.keys(recovered).some((isin) => recovered[isin].assetId !== known[isin].assetId)) built = build(statement, recovered, pinned);
    // analyseDrop, then checkDrop: the drop's long work, in the analysis worker when the page gives
    // one (deps.compute), so the page stays responsive; with nothing read or awaited from the host
    // between them.
    ({ analysis, report } = await (deps.compute ?? inlineCompute).analyse({ statement, built, stored, listings: recovered, salt, timezoneNow, accountId, account: facts }));
    // Wealthfolio's holdings count only activities dated up to today in its zone, and are floats.
    const future = analysis.plan.filter((p) => today === undefined || p.localDate > today).map((p) => p.row.sourceRecordId);
    if (future.length) blockers.push({ code: "future-dated", recordIds: future });
    if (analysis.holdingsCheck && !holdingsVerifiable(fifoReplay(analysis.replay))) blockers.push({ code: "holdings-unverifiable" });
  } else report = problemReport([], built.problems);
  if (batch?.submittedAt === undefined) {
    for (const [security, isin] of isins.entries()) {
      const listing = listings[isin];
      if (listing && await unboundBlockDeal(deps.host, isin, listing)) blockers.push({ code: "listing-block-deal", security });
    }
  }
  blockers.push(...(await assetBlockers(host, isins, listings, tradesOn, owners, checked, checkKey, recoveredIds)));
  // No asset under two ISINs' listings (as recorded, or as recovered for this drop).
  const claims = new Map<string, number[]>();
  for (const [security, isin] of isins.entries()) {
    const id = listings[isin]?.assetId;
    if (id !== undefined) claims.set(id, [...(claims.get(id) ?? []), security]);
  }
  for (const securities of claims.values()) if (securities.length > 1) for (const security of securities) blockers.push({ code: "asset-shared", security });
  // The hold, checked last, after every awaited read: a wait that ended meanwhile doesn't refuse.
  if (analysis && analysis.toSend.length > 0 && batch?.submittedAt !== undefined && batch.submissionId !== undefined && batch.settled !== true
    && deps.holds.remaining(PendingHolds.key(accountId, batch.submissionId), batch.submittedAt, clock) !== undefined) {
    blockers.push({ code: "import-pending" });
  }
  return finish({
    accountId, statement, timezoneNow, account, facts, record, ...(today ? { today } : {}), stored, isins, listings, unimportedIsins, built, ...(analysis ? { analysis } : {}), report, blockers,
    reads,
  });
}

/**
 * Every stored asset re-read before an import (spec §5): each traded listing's recorded asset, which
 * must also be owned by its ISIN, and each asset the account's stored add-on trades are on, against
 * the listing of the ISIN that owns it. Each asset is compared with each listing it's claimed for.
 * An asset no mapping owns (and that wasn't just recovered for this drop) is named by the stored
 * trades on it.
 */
async function assetBlockers(
  host: HostPort, isins: readonly string[], listings: Readonly<Record<string, StoredListing>>, tradesOn: ReadonlyMap<string, string[]>,
  owners: ReadonlyMap<string, string | undefined>, checked: Map<string, AssetIssue | undefined>, checkKey: (assetId: string, isin: string) => string,
  recovered: ReadonlySet<string>,
): Promise<Blocker[]> {
  const out: Blocker[] = [];
  for (const [security, isin] of isins.entries()) {
    const l = listings[isin];
    if (!l?.assetId || checked.has(checkKey(l.assetId, isin))) continue;
    const owner = owners.has(l.assetId) ? owners.get(l.assetId) : await assetOwner(host, l.assetId);
    const issue = owner === undefined || owner === isin ? await assetIssue(host, l.assetId, l) : undefined;
    if (owner !== isin && !(owner === undefined && issue === "deleted")) {
      out.push({ code: "asset-taken", security });
      continue;
    }
    checked.set(checkKey(l.assetId, isin), issue);
    if (issue) out.push({ code: issueBlocker[issue], security });
  }
  for (const [assetId, recordIds] of [...tradesOn].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const owner = owners.get(assetId);
    const mapping = owner === undefined ? undefined : listings[owner];
    if (!mapping) {
      if (!recovered.has(assetId)) out.push({ code: "asset-unmapped", recordIds });
      continue;
    }
    if (checked.has(checkKey(assetId, owner!))) continue;
    const issue = await assetIssue(host, assetId, mapping);
    checked.set(checkKey(assetId, owner!), issue);
    if (issue) out.push({ code: issueBlocker[issue], recordIds });
  }
  return out;
}
