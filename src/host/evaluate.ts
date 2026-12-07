// A drop evaluated against Wealthfolio and add-on storage (spec §6, §7.2 step 1): everything read
// fresh, normalised, built, analysed and checked. The check screen (step 8) shows one; the write
// protocol's step 1 computes another under the account's lock and compares the two exactly.

import {
  type AccountFacts, type BuildResult, type CheckReport, type DropAnalysis, type Interval, type Listing, type StoredState,
  analyseDrop, build, checkDrop, effectiveTimezone, fifoReplay, isKnownTimezone, periodRefusal, problemReport,
} from "../core/index.ts";
import type { LocalDate, Statement } from "../wealthspectrum/types.ts";
import { accountFacts, findAccount, listActivitiesOf } from "./accounts.ts";
import { HostError, asHostError } from "./errors.ts";
import { type AssetIssue, type StoredListing, assetIssue, assetOwner, readListing, readListings, toCoreListings, tradedIsins } from "./listings.ts";
import { normaliseActivities } from "./normalise.ts";
import type { HostAccount, HostPort } from "./port.ts";
import { type RecordRead, UNREADABLE_RECORD, readIntervals, readRecord, readSalt } from "./storage.ts";

/**
 * A refusal of the host's own, beside the core's report (spec §5): a traded ISIN without a confirmed
 * listing, or an asset that isn't its confirmed listing any more. `security` is the ISIN's index in
 * the evaluation's `isins`; stored trades on an asset no mapping owns are named by record ID.
 */
export interface Blocker {
  code: "listing-needed" | "asset-missing" | "asset-changed" | "asset-unmapped" | "asset-ambiguous";
  security?: number;
  recordIds?: string[];
}

export interface Evaluation {
  accountId: string;
  statement: Statement;
  /** Wealthfolio's timezone setting as read ("" or undefined when unset). */
  timezoneNow: string | undefined;
  account: HostAccount;
  facts: AccountFacts;
  record: RecordRead;
  /** What the core was given. */
  stored: StoredState;
  /** The traded ISINs, sorted; blockers name securities by index here. */
  isins: string[];
  /** Confirmed listings as stored, with any asset ID recovered from the stored trades. */
  listings: Record<string, StoredListing>;
  built: BuildResult;
  /** Undefined when the build refused the drop (a missing listing, a time the zone skips, …). */
  analysis?: DropAnalysis;
  report: CheckReport;
  blockers: Blocker[];
  /** The report is importable and nothing of the host's refuses the drop. */
  importable: boolean;
  /**
   * Everything computed, in one canonical text: the report, the analysis (plan, roundings, record IDs
   * to send, every interval's exact bounds, the replay), the replay's totals, the listings, the
   * account's facts, the record as stored and the blockers. Step 1 compares these exactly.
   */
  digest: string;
}

/** Canonical JSON of a computed value: Decimals and Fractions by their exact text, Maps and Sets as sorted entries. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (typeof v === "bigint") return `${v}n`;
    if (v instanceof Map) return { "@map": [...v.entries()].map(([k, x]) => [canonical(k), x]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) };
    if (v instanceof Set) return { "@set": [...v].map((x) => canonical(x)).sort() };
    if (v === undefined) return null;
    return v;
  });
}

/** The asset an ISIN's already-stored trades in the plan carry, when they agree on one. */
function storedAssetOf(built: BuildResult, stored: StoredState, isin: string): { assetId?: string; ambiguous: boolean } {
  const ids = new Set(built.trades.filter((t) => t.isin === isin).map((t) => built.activities[t.activity].row.sourceRecordId));
  const assets = new Set(stored.activities.filter((a) => ids.has(a.recordId) && a.assetId !== undefined).map((a) => a.assetId!));
  if (assets.size > 1) return { ambiguous: true };
  return assets.size === 1 ? { assetId: [...assets][0], ambiguous: false } : { ambiguous: false };
}

export async function evaluateDrop(host: HostPort, accountId: string, statement: Statement): Promise<Evaluation> {
  const salt = await readSalt(host);
  if (salt === undefined) throw new HostError("salt-malformed", { field: "missing" });
  let timezoneNow: string | undefined;
  try {
    timezoneNow = (await host.timezone()) ?? undefined;
  } catch (e) {
    throw asHostError(e, "settings.get");
  }
  if (timezoneNow !== undefined && typeof timezoneNow !== "string") throw new HostError("host-call", { call: "settings.get" });
  const account = await findAccount(host, accountId);
  const record = await readRecord(host, accountId);
  const coreRecord = record.kind === "ok" ? record.record : record.kind === "unreadable" ? UNREADABLE_RECORD : undefined;
  const pinned = effectiveTimezone(coreRecord ? coreRecord.timezone : timezoneNow);
  const isins = tradedIsins(statement);
  const blockers: Blocker[] = [];
  /** Assets re-read so far, with what was wrong with each. */
  const checked = new Map<string, AssetIssue | undefined>();

  // Read before anything that depends on them: the period gate, an unreadable record and an
  // unfinished Forget are refused before any interval key is read or anything is built (spec §6, §7.3).
  const early = periodRefusal(statement) !== undefined || record.kind === "unreadable" || (record.kind === "ok" && record.record.forgetting === true);
  const traded = early ? {} : await readListings(host, isins);
  isins.forEach((isin, security) => {
    if (!early && traded[isin] === undefined) blockers.push({ code: "listing-needed", security });
  });

  const raw = await listActivitiesOf(host, accountId);
  // An unknown pinned zone can't place stored rows on dates; the build refuses the drop for it.
  const zoneKnown = isKnownTimezone(pinned);
  const normalised = zoneKnown ? normaliseActivities(raw, accountId, pinned) : { activities: [], foreign: raw.length };
  const facts = accountFacts(account, normalised.foreign);
  const intervals: Record<LocalDate, Interval> = record.kind === "ok" && !early ? await readIntervals(host, accountId, record.record) : {};
  const stored: StoredState = { activities: normalised.activities, ...(coreRecord ? { record: coreRecord } : {}), intervals };

  // Each stored trade's asset, by the ISIN whose mapping owns it (spec §5): the replay names a stored
  // trade's holding by ISIN through these listings, also for securities this drop doesn't trade.
  const tradesOn = new Map<string, string[]>();
  for (const a of stored.activities) {
    if ((a.activityType !== "BUY" && a.activityType !== "SELL") || a.assetId === undefined) continue;
    const ids = tradesOn.get(a.assetId);
    if (ids) ids.push(a.recordId);
    else tradesOn.set(a.assetId, [a.recordId]);
  }
  const owners = new Map<string, string | undefined>();
  const listings: Record<string, StoredListing> = {};
  if (!early) {
    for (const assetId of [...tradesOn.keys()].sort()) {
      const owner = await assetOwner(host, assetId);
      owners.set(assetId, owner);
      if (owner !== undefined && traded[owner] === undefined) {
        const held = await readListing(host, owner);
        if (held) listings[owner] = held;
      }
    }
    Object.assign(listings, traded);
  }

  let built: BuildResult;
  let analysis: DropAnalysis | undefined;
  let report: CheckReport;
  const known = toCoreListings(listings);
  if (early) {
    built = { activities: [], trades: [], dayCounts: {}, timezone: pinned, problems: [] };
    analysis = analyseDrop({ statement, built, stored, listings: known, salt, timezoneNow, accountId });
    report = checkDrop({ statement, built, analysis, account: facts });
  } else {
    built = build(statement, known, pinned);
    if (built.problems.length === 0) {
      // A listing without an asset ID takes the one its already-stored trades in this plan agree on
      // (spec §5: recovered from the stored trades), once its profile shows the confirmed listing.
      const recovered: Record<string, Listing> = { ...known };
      for (const [security, isin] of isins.entries()) {
        const l = listings[isin];
        if (!l || l.assetId !== undefined) continue;
        const found = storedAssetOf(built, stored, isin);
        if (found.ambiguous) blockers.push({ code: "asset-ambiguous", security });
        if (found.assetId === undefined) continue;
        const issue = await assetIssue(host, found.assetId, l);
        checked.set(found.assetId, issue);
        if (issue) blockers.push({ code: issue === "missing" ? "asset-missing" : "asset-changed", security });
        else {
          listings[isin] = { ...l, assetId: found.assetId };
          recovered[isin] = { ...known[isin], assetId: found.assetId };
        }
      }
      // (Equivalent mutant, step 7 sweep E9: skipping this rebuild leaves the plan's trades without
      // the recovered asset. They then aren't compared on asset in C11, but the asset came from those
      // very stored trades, and the read-back checks every trade's asset against it.)
      if (Object.keys(recovered).some((isin) => recovered[isin].assetId !== known[isin].assetId)) built = build(statement, recovered, pinned);
      analysis = analyseDrop({ statement, built, stored, listings: recovered, salt, timezoneNow, accountId });
      report = checkDrop({ statement, built, analysis, account: facts });
    } else report = problemReport([], built.problems);
    blockers.push(...(await assetBlockers(host, isins, listings, tradesOn, owners, checked)));
  }
  const importable = report.importable && blockers.length === 0 && analysis !== undefined;
  const replayTotals = analysis ? fifoReplay(analysis.replay) : undefined;
  // Equivalent mutants (step 7 sweep E14–E17, E20): leaving out the zone setting, the facts, the
  // record's text, the listings or the report changes nothing step 1 can tell apart, since each
  // feeds the analysis or the report kept here: an equivalent zone ("" or unset for UTC), facts
  // that don't change a C3 finding, a record field the analysis doesn't read, a listing's provider
  // fields (never sent), or a report recomputed from the same analysis. They're kept so the
  // comparison doesn't depend on that reasoning.
  const digest = canonical({
    timezoneNow: timezoneNow ?? null, facts, record: record.kind === "none" ? null : record.text, listings, isins, report, blockers,
    built: { activities: built.activities, trades: built.trades, dayCounts: built.dayCounts, timezone: built.timezone, problems: built.problems },
    analysis: analysis ?? null, replayTotals: replayTotals ?? null,
  });
  return { accountId, statement, timezoneNow, account, facts, record, stored, isins, listings, built, ...(analysis ? { analysis } : {}), report, blockers, importable, digest };
}

/**
 * Every stored asset re-read before an import (spec §5): each traded listing's recorded asset, and
 * each asset the account's stored add-on trades are on, must still be its ISIN's confirmed listing.
 * An asset no mapping owns (and that wasn't just recovered for this drop) is named by the stored
 * trades on it.
 */
async function assetBlockers(
  host: HostPort, isins: readonly string[], listings: Readonly<Record<string, StoredListing>>, tradesOn: ReadonlyMap<string, string[]>,
  owners: ReadonlyMap<string, string | undefined>, checked: Map<string, AssetIssue | undefined>,
): Promise<Blocker[]> {
  const out: Blocker[] = [];
  for (const [security, isin] of isins.entries()) {
    const l = listings[isin];
    if (!l?.assetId || checked.has(l.assetId)) continue;
    const issue = await assetIssue(host, l.assetId, l);
    checked.set(l.assetId, issue);
    if (issue) out.push({ code: issue === "missing" ? "asset-missing" : "asset-changed", security });
  }
  for (const [assetId, recordIds] of [...tradesOn].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (checked.has(assetId)) continue;
    const owner = owners.get(assetId);
    const mapping = owner === undefined ? undefined : listings[owner];
    if (!mapping) {
      out.push({ code: "asset-unmapped", recordIds });
      continue;
    }
    const issue = await assetIssue(host, assetId, mapping);
    checked.set(assetId, issue);
    if (issue) out.push({ code: issue === "missing" ? "asset-missing" : "asset-changed", recordIds });
  }
  return out;
}
