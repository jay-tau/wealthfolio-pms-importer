// A drop evaluated against Wealthfolio and add-on storage (spec §6, §7.2 step 1): everything read
// fresh, normalised, built, analysed and checked. The check screen (step 8) shows one; the write
// protocol's step 1 computes another under the account's lock and compares the two exactly.

import {
  type AccountFacts, type BuildResult, type CheckReport, type DropAnalysis, type FifoResult, type Interval, type Listing, type StoredState,
  analyseDrop, build, checkDrop, effectiveTimezone, fifoReplay, isKnownTimezone, localDateOf, periodRefusal, problemReport,
} from "../core/index.ts";
import { Fraction } from "../core/fraction.ts";
import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate, Statement } from "../wealthspectrum/types.ts";
import { accountFacts, findAccount, listActivitiesOf, validAccountId } from "./accounts.ts";
import type { HostDeps } from "./deps.ts";
import { HostError, asHostError } from "./errors.ts";
import { type AssetIssue, type StoredListing, assetIssue, assetOwner, readListing, readListings, toCoreListings, tradedIsins } from "./listings.ts";
import { normaliseActivities } from "./normalise.ts";
import type { HostAccount, HostPort } from "./port.ts";
import { type RecordRead, UNREADABLE_RECORD, readIntervals, readRecord, readSalt } from "./storage.ts";

/**
 * A refusal of the host's own, beside the core's report:
 * - spec §5: a traded ISIN without a confirmed listing (`listing-needed`), or an asset that isn't its
 *   confirmed listing any more (`asset-missing`, `asset-changed`), that no mapping owns
 *   (`asset-unmapped`), that another ISIN owns (`asset-taken`), or two assets under one ISIN's stored
 *   trades (`asset-ambiguous`);
 * - spec §6, after import: a planned activity dated after today in Wealthfolio's zone, which its
 *   holdings don't count yet (`future-dated`), or a value the holdings check can't verify to ₹0.0001
 *   through Wealthfolio's floats (`holdings-unverifiable`).
 * `security` is the ISIN's index in the evaluation's `isins`; rows are named by record ID.
 */
export interface Blocker {
  code: "listing-needed" | "asset-missing" | "asset-changed" | "asset-unmapped" | "asset-ambiguous" | "asset-taken" | "future-dated" | "holdings-unverifiable";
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
   * account's facts, the record as stored, today and the blockers. Step 1 compares these exactly.
   */
  digest: string;
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/**
 * Canonical JSON of a computed value: plain objects with their keys sorted (so two objects that
 * differ only in key order are one text), Decimals and Fractions by their exact text, Maps and Sets
 * as sorted entries.
 */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (typeof v === "bigint") return `${v}n`;
    if (v instanceof Map) return { "@map": [...v.entries()].map(([k, x]) => [canonical(k), x]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) };
    if (v instanceof Set) return { "@set": [...v].map((x) => canonical(x)).sort() };
    if (v === undefined) return null;
    if (isPlain(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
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

/**
 * The largest magnitude the holdings check can verify (spec §6): Wealthfolio returns holdings as
 * floats, and from 2^40 (about ₹1.1 lakh crore) a float's spacing is 2^-12, more than twice the
 * ₹0.0001 tolerance, so an exact value can read back outside it.
 */
export const HOLDINGS_VERIFIABLE = Decimal.parse("1099511627776");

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

const NO_FACTS: AccountFacts = { isActive: false, isArchived: false, currency: "", accountType: "", trackingMode: "", foreignActivities: 0 };

function finish(e: Omit<Evaluation, "importable" | "digest">): Evaluation {
  const importable = e.report.importable && e.blockers.length === 0 && e.analysis !== undefined;
  const replayTotals = e.analysis ? fifoReplay(e.analysis.replay) : undefined;
  // Equivalent mutants (step 7 round 2 sweep E27, E33, E34): leaving out today, the facts or the
  // zone setting changes nothing step 1 can tell apart: each feeds only what's kept here (today the
  // future-dated blocker; the facts C3's findings; the setting the timezone refusal, today's zone
  // and a first import's pinned zone, where "" and unset and "UTC" are one zone). They're kept so
  // the comparison doesn't rest on that reasoning.
  const digest = canonical({
    timezoneNow: e.timezoneNow ?? null, facts: e.facts ?? null, record: e.record.kind === "ok" || e.record.kind === "unreadable" ? e.record.text : e.record.kind,
    today: e.today ?? null, listings: e.listings, isins: e.isins, report: e.report, blockers: e.blockers,
    built: { activities: e.built.activities, trades: e.built.trades, dayCounts: e.built.dayCounts, timezone: e.built.timezone, problems: e.built.problems },
    analysis: e.analysis ?? null, replayTotals: replayTotals ?? null,
  });
  return { ...e, importable, digest };
}

/**
 * A drop refused before anything else is read (spec §6, §7.3): the period (before any host read),
 * an unreadable record or an unfinished Forget (after reading only the record). No activity, account
 * or interval key is read for these, so nothing unrelated can stand in for the refusal.
 */
function early(accountId: string, statement: Statement, isins: string[], record: RecordRead | { kind: "not-read" }, salt: string): Evaluation {
  const coreRecord = record.kind === "ok" ? record.record : record.kind === "unreadable" ? UNREADABLE_RECORD : undefined;
  const built: BuildResult = { activities: [], trades: [], dayCounts: {}, timezone: effectiveTimezone(coreRecord?.timezone), problems: [] };
  const stored: StoredState = { activities: [], ...(coreRecord ? { record: coreRecord } : {}), intervals: {} };
  const analysis = analyseDrop({ statement, built, stored, listings: {}, salt, timezoneNow: undefined, accountId });
  const report = checkDrop({ statement, built, analysis, account: NO_FACTS });
  return finish({ accountId, statement, timezoneNow: undefined, record, stored, isins, listings: {}, built, analysis, report, blockers: [] });
}

export async function evaluateDrop(deps: Pick<HostDeps, "host" | "clock">, accountId: string, statement: Statement): Promise<Evaluation> {
  const { host, clock } = deps;
  const isins = tradedIsins(statement);
  if (periodRefusal(statement)) return early(accountId, statement, isins, { kind: "not-read" }, "");
  const salt = await readSalt(host);
  if (salt === undefined) throw new HostError("salt-malformed", { field: "missing" });
  if (!validAccountId(accountId)) throw new HostError("account-malformed", { field: "id" });
  const record = await readRecord(host, accountId);
  if (record.kind === "unreadable" || (record.kind === "ok" && record.record.forgetting === true)) return early(accountId, statement, isins, record, salt);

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
  /**
   * Assets re-read so far, by asset and the ISIN whose listing it was compared with. (Equivalent
   * mutant, step 7 round 2 sweep E26: keyed by asset alone, an asset claimed by two listings is
   * compared with only one; but only one ISIN can own an asset, and the owner checks refuse the
   * other claim first.)
   */
  const checked = new Map<string, AssetIssue | undefined>();
  const checkKey = (assetId: string, isin: string) => `${assetId}\u0000${isin}`;

  const traded = await readListings(host, isins);
  isins.forEach((isin, security) => {
    if (traded[isin] === undefined) blockers.push({ code: "listing-needed", security });
  });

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
  for (const a of stored.activities) {
    if ((a.activityType !== "BUY" && a.activityType !== "SELL") || a.assetId === undefined) continue;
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

  let built = build(statement, toCoreListings(listings), pinned);
  let analysis: DropAnalysis | undefined;
  let report: CheckReport;
  if (built.problems.length === 0) {
    // A listing without an asset ID takes the one its already-stored trades in this plan agree on
    // (spec §5: recovered from the stored trades), once its profile shows the confirmed listing and
    // no other ISIN owns it. The plan is then built with it, so the missing rows go out with it.
    const known = toCoreListings(listings);
    const recovered: Record<string, Listing> = { ...known };
    for (const [security, isin] of isins.entries()) {
      const l = listings[isin];
      if (!l || l.assetId !== undefined) continue;
      const found = storedAssetOf(built, stored, isin);
      if (found.ambiguous) blockers.push({ code: "asset-ambiguous", security });
      if (found.assetId === undefined) continue;
      const owner = owners.get(found.assetId);
      if (owner !== undefined && owner !== isin) {
        blockers.push({ code: "asset-taken", security });
        continue;
      }
      const issue = await assetIssue(host, found.assetId, l);
      checked.set(checkKey(found.assetId, isin), issue);
      if (issue) blockers.push({ code: issue === "missing" ? "asset-missing" : "asset-changed", security });
      else {
        listings[isin] = { ...l, assetId: found.assetId };
        recovered[isin] = { ...known[isin], assetId: found.assetId };
      }
    }
    if (Object.keys(recovered).some((isin) => recovered[isin].assetId !== known[isin].assetId)) built = build(statement, recovered, pinned);
    analysis = analyseDrop({ statement, built, stored, listings: recovered, salt, timezoneNow, accountId });
    report = checkDrop({ statement, built, analysis, account: facts });
    // Wealthfolio's holdings count only activities dated up to today in its zone, and are floats.
    const future = analysis.plan.filter((p) => today === undefined || p.localDate > today).map((p) => p.row.sourceRecordId);
    if (future.length) blockers.push({ code: "future-dated", recordIds: future });
    if (analysis.holdingsCheck && !holdingsVerifiable(fifoReplay(analysis.replay))) blockers.push({ code: "holdings-unverifiable" });
  } else report = problemReport([], built.problems);
  blockers.push(...(await assetBlockers(host, isins, listings, tradesOn, owners, checked, checkKey)));
  return finish({
    accountId, statement, timezoneNow, account, facts, record, ...(today ? { today } : {}), stored, isins, listings, built, ...(analysis ? { analysis } : {}), report, blockers,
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
): Promise<Blocker[]> {
  const out: Blocker[] = [];
  const recovered = new Set([...checked.keys()].map((k) => k.split("\u0000")[0]));
  for (const [security, isin] of isins.entries()) {
    const l = listings[isin];
    if (!l?.assetId || checked.has(checkKey(l.assetId, isin))) continue;
    const owner = owners.has(l.assetId) ? owners.get(l.assetId) : await assetOwner(host, l.assetId);
    if (owner !== isin) {
      out.push({ code: "asset-taken", security });
      continue;
    }
    const issue = await assetIssue(host, l.assetId, l);
    checked.set(checkKey(l.assetId, isin), issue);
    if (issue) out.push({ code: issue === "missing" ? "asset-missing" : "asset-changed", security });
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
    if (issue) out.push({ code: issue === "missing" ? "asset-missing" : "asset-changed", recordIds });
  }
  return out;
}
