// The write protocol and recovery (spec §7.2 steps 1–4), under the account's lock: the one function
// step 8's Import button calls.
//
// 1. Rerun: everything re-read and recomputed (evaluate.ts), compared exactly with what the screen
//    computed, and admitted only when the check report is importable (`checkDrop(…).importable`, not
//    just an empty refusal list) and no host blocker stands.
// 2. Stage: the record with the batch, and the drop's ledger dates in `intervalDates`.
// 3. Import: the timezone re-read; `checkImport`, its rows checked by record ID and its numbers put
//    back as the exact decimal strings; `import` and its summary; the read-back resolves each traded
//    ISIN's asset and records it; Wealthfolio's holdings checked against the replay when the analysis
//    says so (`holdingsCheck`, a recovery that sends nothing included); then the activities re-read.
// 4. Publish: the read-back verified (`commit`), with the timezone re-read for it; the interval keys
//    written; the timezone re-read once more; then the record, with `to` advanced and no batch.
//
// Recovery is the core's: a drop matching the open batch sends only the missing rows (retimed as the
// stored ones imply), and nothing at all, with no `import` call, when none are missing.
//
// Any error leaves whatever was written as it is: after step 2 the batch stays open, and nothing is
// published unless every step passed. A failure is returned, typed, never thrown.
//
// The wait (§6): the host subscribes to `onUpdateComplete` and `onUpdateError` before `import`. An
// event is only a prompt to read the holdings (events aren't scoped to an account); they're also read
// on a 2-second poll. If `onUpdateComplete` never fires, the poll still sees the holdings once
// Wealthfolio has recalculated them; if they don't match the replay within two minutes, or an error
// event arrives, the import fails with the batch open, and dropping the same files again recovers it
// (nothing is sent, and the holdings are checked again). Rows are only ever sent when the drop
// extends the account's history, which makes `holdingsCheck` true, so every import that inserts rows
// waits this way; one that sends nothing and completes no batch doesn't wait.

import {
  type AccountRecord, type DropAnalysis, type Listings, commit, fifoReplay, instantSeconds, recordWithBatch, timezoneMatches,
} from "../core/index.ts";
import { Fraction } from "../core/fraction.ts";
import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate } from "../wealthspectrum/types.ts";
import { listActivitiesOf } from "./accounts.ts";
import type { HostDeps } from "./deps.ts";
import { HostError, asHostError } from "./errors.ts";
import { type Evaluation, canonical, evaluateDrop } from "./evaluate.ts";
import { type StoredListing, assetIssue, coreListing, recordAssetId, toCoreListings } from "./listings.ts";
import { accountLockKey } from "./lock.ts";
import { normaliseActivities } from "./normalise.ts";
import type { CheckedRow, HostPort, ImportRow } from "./port.ts";
import { writeInterval, writeRecord } from "./storage.ts";

export const HOLDINGS_TIMEOUT_MS = 120_000;
export const HOLDINGS_POLL_MS = 2_000;
/** Wealthfolio returns holdings as floats; they're compared within ₹0.0001 (spec §6). */
export const HOLDINGS_TOLERANCE = Decimal.parse("0.0001");

export type ImportStage = "rerun" | "stage" | "import" | "wait" | "read-back" | "publish";

export type ImportOutcome =
  /** Step 1 found something different from the screen: nothing written; show this evaluation. */
  | { kind: "changed"; evaluation: Evaluation }
  /** Step 1's evaluation isn't importable: nothing written; show it. */
  | { kind: "refused"; evaluation: Evaluation }
  | { kind: "imported"; record: AccountRecord; sent: number; holdingsChecked: boolean }
  /** `batchOpen`: step 2's record was written, so the batch stays open for a recovery. */
  | { kind: "failed"; stage: ImportStage; error: HostError; batchOpen: boolean };

/** Runs §7.2 steps 1–4 for the drop the screen evaluated, under the account's lock. */
export function importDrop(deps: HostDeps, screen: Evaluation): Promise<ImportOutcome> {
  return deps.locks.run(accountLockKey(screen.accountId), () => runProtocol(deps, screen));
}

async function runProtocol(deps: HostDeps, screen: Evaluation): Promise<ImportOutcome> {
  const { host } = deps;
  const accountId = screen.accountId;
  // Step 1.
  let fresh: Evaluation;
  try {
    fresh = await evaluateDrop(host, accountId, screen.statement);
  } catch (e) {
    return { kind: "failed", stage: "rerun", error: asHostError(e, "rerun"), batchOpen: false };
  }
  if (fresh.digest !== screen.digest) return { kind: "changed", evaluation: fresh };
  const analysis = fresh.analysis;
  // `importable` already means the report is importable and no blocker stands; the report's flag and
  // the blockers are read again here so step 1 needs `checkDrop(…).importable` on its face (step 7
  // sweep P2: dropping them is an equivalent mutant).
  if (!fresh.importable || !fresh.report.importable || fresh.blockers.length || !analysis) return { kind: "refused", evaluation: fresh };

  // Step 2.
  const prior = fresh.record.kind === "ok" ? fresh.record.record : undefined;
  let staged: AccountRecord;
  try {
    staged = recordWithBatch(analysis, prior, prior ? prior.generation : deps.random.generation());
    await writeRecord(host, accountId, staged);
  } catch (e) {
    return { kind: "failed", stage: "stage", error: asHostError(e, "storage.set"), batchOpen: false };
  }

  let stage: ImportStage = "import";
  const recalc = new Recalculation();
  const unsubscribe: (() => void)[] = [];
  try {
    // Step 3.
    await expectPinnedZone(host, staged);
    const rows: ImportRow[] = analysis.toSend.map((i) => ({ ...analysis.plan[i].row, accountId }));
    if (rows.length || analysis.holdingsCheck) {
      unsubscribe.push(await call("events.portfolio.onUpdateComplete", () => host.onUpdateComplete(recalc.complete)));
      unsubscribe.push(await call("events.portfolio.onUpdateError", () => host.onUpdateError(recalc.error)));
    }
    if (rows.length) {
      const checked = await call("activities.checkImport", () => host.checkImport(rows));
      const payload = importPayload(rows, checked);
      let result: unknown;
      try {
        result = await host.importActivities(payload);
      } catch {
        throw new HostError("import-rejected", { call: "activities.import" });
      }
      checkSummary(result, rows.length);
    }
    stage = "read-back";
    const afterImport = await readBack(host, accountId, staged.timezone);
    const resolved = await resolveAssets(deps, analysis, fresh.listings, afterImport);
    let storedAfter = afterImport;
    if (analysis.holdingsCheck) {
      stage = "wait";
      await waitForHoldings(deps, accountId, expectedHoldings(analysis, { ...toCoreListings(fresh.listings), ...resolved }), recalc);
      stage = "read-back";
      storedAfter = await readBack(host, accountId, staged.timezone);
    }
    // Step 4.
    const zone = await expectPinnedZone(host, staged);
    const result = commit(analysis, staged, storedAfter, { timezoneNow: zone, resolved });
    if (!result.ok) {
      const { ok: _, ...lists } = result;
      throw new HostError("read-back", { readBack: lists });
    }
    stage = "publish";
    for (const [date, interval] of Object.entries(result.intervals).sort(([a], [b]) => (a < b ? -1 : 1))) {
      await writeInterval(host, accountId, staged.generation, date as LocalDate, interval);
    }
    await expectPinnedZone(host, staged);
    await writeRecord(host, accountId, result.record);
    return { kind: "imported", record: result.record, sent: rows.length, holdingsChecked: analysis.holdingsCheck };
  } catch (e) {
    return { kind: "failed", stage, error: asHostError(e, stage), batchOpen: true };
  } finally {
    for (const off of unsubscribe) {
      try {
        off();
      } catch {
        // Unsubscribing can't change what was written.
      }
    }
  }
}

async function call<T>(name: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    throw asHostError(e, name);
  }
}

/** Wealthfolio's timezone, re-read: a host error unless it's the pinned one (unset means UTC). */
async function expectPinnedZone(host: HostPort, record: AccountRecord): Promise<string | undefined> {
  const zone = await call("settings.get", () => host.timezone());
  if (zone !== undefined && zone !== null && typeof zone !== "string") throw new HostError("host-call", { call: "settings.get" });
  if (!timezoneMatches(record.timezone, zone ?? undefined)) throw new HostError("timezone-changed");
  return zone ?? undefined;
}

async function readBack(host: HostPort, accountId: string, timezone: string) {
  return normaliseActivities(await listActivitiesOf(host, accountId), accountId, timezone).activities;
}

// ---------------------------------------------------------------------------------------------------
// checkImport and import (spec §4.1)

const FIELDS_PUT_BACK = ["quantity", "unitPrice", "amount", "fee", "tax"] as const;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const none = (v: unknown) => v === undefined || v === null || v === "";
const same = (a: unknown, b: unknown) => (none(a) && none(b)) || a === b;
const flagged = (v: unknown) => isObject(v) && Object.values(v).some((x) => !Array.isArray(x) || x.length > 0);

/**
 * Whether `checkImport` changed a field the add-on sent (its resolved fields aside): the type, account,
 * currency, subtype, symbol and exchange, the asset when one was sent, the instant, the external flag
 * and the add-on's metadata. Decimals aren't compared: they come back as numbers and are put back.
 */
function changedFields(sent: ImportRow, back: CheckedRow): boolean {
  if (back.activityType !== sent.activityType || back.accountId !== sent.accountId || back.currency !== sent.currency) return true;
  if (!same(back.subtype, sent.subtype) || !same(back.symbol, sent.symbol) || !same(back.exchangeMic, sent.exchangeMic)) return true;
  if (sent.assetId !== undefined && !none(back.assetId) && back.assetId !== sent.assetId) return true;
  if (sent.isExternal !== undefined && back.isExternal !== sent.isExternal) return true;
  const at = typeof back.date === "string" ? instantSeconds(back.date) : undefined;
  if (at === undefined || !at.eq(instantSeconds(sent.date)!)) return true;
  return canonical(back.metadata ?? null) !== canonical(sent.metadata ?? null);
}

/**
 * The rows to send to `import` (spec §4.1): the ones `checkImport` returned, with the add-on's exact
 * decimal strings put back by record ID. Nothing is imported (a host error) when the returned record
 * IDs aren't exactly the ones sent (one missing, one not sent, one twice), when a row is invalid or
 * flagged a duplicate, or when a field the add-on sent came back changed.
 */
export function importPayload(sent: readonly ImportRow[], checked: unknown): Record<string, unknown>[] {
  if (!Array.isArray(checked)) throw new HostError("check-import-ids", { call: "activities.checkImport" });
  const byId = new Map(sent.map((r) => [r.sourceRecordId, r]));
  const seen = new Set<string>();
  const repeated: string[] = [];
  let unexpected = 0;
  for (const c of checked) {
    const id = isObject(c) ? c.sourceRecordId : undefined;
    if (typeof id !== "string" || !byId.has(id)) unexpected++;
    else if (seen.has(id)) repeated.push(id);
    else seen.add(id);
  }
  const missing = sent.map((r) => r.sourceRecordId).filter((id) => !seen.has(id));
  if (unexpected || repeated.length || missing.length) throw new HostError("check-import-ids", { recordIds: [...missing, ...repeated] });
  const rows = checked as CheckedRow[];
  const id = (c: CheckedRow) => c.sourceRecordId as string;
  const invalid = rows.filter((c) => c.isValid !== true || flagged(c.errors)).map(id);
  if (invalid.length) throw new HostError("check-import-invalid", { recordIds: invalid });
  const duplicate = rows.filter((c) => !none(c.duplicateOfId) || (isObject(c.warnings) && c.warnings._duplicate !== undefined)).map(id);
  if (duplicate.length) throw new HostError("check-import-duplicate", { recordIds: duplicate });
  const changed = rows.filter((c) => changedFields(byId.get(id(c))!, c)).map(id);
  if (changed.length) throw new HostError("check-import-changed", { recordIds: changed });
  return rows.map((c) => {
    const own = byId.get(id(c))!;
    const out: Record<string, unknown> = { ...c };
    for (const f of FIELDS_PUT_BACK) if (own[f] !== undefined) out[f] = own[f];
    return out;
  });
}

/**
 * `import`'s summary (spec §4.1): a full success is `success: true` with `imported` and
 * `persistedRows` both the number of rows sent. Anything else is a failure.
 */
export function checkSummary(result: unknown, sent: number): void {
  const summary = isObject(result) && isObject(result.summary) ? result.summary : undefined;
  const persisted = isObject(result) ? result.persistedRows : undefined;
  const ok = summary !== undefined && summary.success === true && summary.imported === sent && Array.isArray(persisted) && persisted.length === sent;
  if (!ok) throw new HostError("import-summary", { call: "activities.import" });
}

// ---------------------------------------------------------------------------------------------------
// Assets resolved from the read-back (spec §5, §7.2 step 3)

/**
 * Each traded ISIN's asset as the read-back shows it: its stored trades in the plan must all be on one
 * asset, the planned one when the listing had it, and that asset must be the confirmed listing. It's
 * recorded in the ISIN's mapping (spec §5: recorded from the stored trades). ISINs with no trade
 * stored yet are left as planned; `commit` reports their rows missing.
 */
async function resolveAssets(
  deps: HostDeps, analysis: DropAnalysis, listings: Readonly<Record<string, StoredListing>>, stored: readonly { recordId: string; assetId?: string }[],
): Promise<Listings> {
  const idsOf = new Map<string, string[]>();
  for (const [id, isin] of Object.entries(analysis.isinOf)) {
    const ids = idsOf.get(isin);
    if (ids) ids.push(id);
    else idsOf.set(isin, [id]);
  }
  const resolved: Record<string, ReturnType<typeof coreListing>> = {};
  for (const [isin, ids] of [...idsOf].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const listing = listings[isin];
    const wanted = new Set(ids);
    const rows = stored.filter((a) => wanted.has(a.recordId));
    if (!listing) throw new HostError("asset-unresolved", { recordIds: ids });
    if (rows.length === 0) {
      resolved[isin] = coreListing(listing);
      continue;
    }
    const assets = new Set(rows.map((a) => a.assetId));
    const assetId = rows[0].assetId;
    if (assets.size !== 1 || assetId === undefined || (listing.assetId !== undefined && listing.assetId !== assetId)) {
      throw new HostError("asset-unresolved", { recordIds: rows.map((a) => a.recordId) });
    }
    if (await assetIssue(deps.host, assetId, listing)) throw new HostError("asset-unresolved", { recordIds: rows.map((a) => a.recordId) });
    resolved[isin] = coreListing(await recordAssetId(deps.host, deps.locks, isin, assetId));
  }
  return resolved;
}

// ---------------------------------------------------------------------------------------------------
// The host check after import (spec §6)

export interface ExpectedHoldings {
  cash: Decimal;
  /** By asset ID: what the replay holds at `to`. */
  securities: Map<string, { quantity: Decimal; cost: Fraction }>;
}

/** The replay's cash, and each holding's quantity and cost basis at `to`, by the asset the host resolved. */
export function expectedHoldings(analysis: DropAnalysis, resolved: Listings): ExpectedHoldings {
  const fifo = fifoReplay(analysis.replay);
  const securities = new Map<string, { quantity: Decimal; cost: Fraction }>();
  for (const lot of fifo.lots) {
    const assetId = lot.holding.startsWith("asset:") ? lot.holding.slice("asset:".length) : resolved[lot.holding]?.assetId;
    if (!assetId) throw new HostError("asset-unresolved", { recordIds: [lot.recordId] });
    const h = securities.get(assetId) ?? { quantity: Decimal.ZERO, cost: Fraction.ZERO };
    securities.set(assetId, { quantity: h.quantity.add(lot.quantity), cost: h.cost.add(lot.cost) });
  }
  // (Equivalent mutant, step 7 sweep P47: the replay's open lots never hold zero, since a lot
  // relieved in full leaves the queue, so no holding sums to zero; kept as a guard.)
  for (const [id, h] of securities) if (h.quantity.isZero()) securities.delete(id);
  return { cash: fifo.cash, securities };
}

/** A float from Wealthfolio as an exact decimal (every finite double has one), or undefined. */
export function floatDecimal(x: unknown): Decimal | undefined {
  if (typeof x !== "number" || !Number.isFinite(x)) return undefined;
  return Decimal.tryParse(x.toFixed(20));
}

/**
 * Whether `getHoldings` shows the replay: INR cash (an absent cash row is 0), and per asset the
 * quantity and cost basis, each within ₹0.0001; no other open holding.
 */
export function holdingsMatch(holdings: unknown, expected: ExpectedHoldings): boolean {
  if (!Array.isArray(holdings)) return false;
  let cash = Decimal.ZERO;
  const seen = new Map<string, { quantity: Decimal; cost: Decimal }>();
  for (const h of holdings) {
    if (!isObject(h)) return false;
    const quantity = floatDecimal(h.quantity);
    if (quantity === undefined) return false;
    if (h.holdingType === "cash") {
      const currency = isObject(h.instrument) ? h.instrument.currency : h.localCurrency;
      if (currency !== "INR" && h.localCurrency !== "INR") return false;
      cash = cash.add(quantity);
      continue;
    }
    if (h.holdingType !== "security") return false;
    if (quantity.abs().lte(HOLDINGS_TOLERANCE)) continue;
    const id = isObject(h.instrument) ? h.instrument.id : undefined;
    const cost = floatDecimal(isObject(h.costBasis) ? (h.costBasis.local ?? 0) : 0);
    if (typeof id !== "string" || cost === undefined || seen.has(id)) return false;
    seen.set(id, { quantity, cost });
  }
  if (cash.sub(expected.cash).abs().gt(HOLDINGS_TOLERANCE)) return false;
  if (seen.size !== expected.securities.size) return false;
  for (const [id, want] of expected.securities) {
    const got = seen.get(id);
    if (!got) return false;
    if (got.quantity.sub(want.quantity).abs().gt(HOLDINGS_TOLERANCE)) return false;
    if (!want.cost.within(got.cost, HOLDINGS_TOLERANCE)) return false;
  }
  return true;
}

/** The portfolio events, counted: each wakes whoever waits. */
class Recalculation {
  failed = false;
  private waiters: (() => void)[] = [];
  readonly complete = () => this.wake();
  readonly error = () => {
    this.failed = true;
    this.wake();
  };
  next(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  private wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }
}

/**
 * Reads the holdings after each completion event and on a poll until they match the replay; an error
 * event, or two minutes without a match, fails. A `getHoldings` that fails is read again (Wealthfolio
 * may be mid-recalculation).
 */
async function waitForHoldings(deps: HostDeps, accountId: string, expected: ExpectedHoldings, recalc: Recalculation): Promise<void> {
  const { host, clock } = deps;
  const deadline = clock.now() + HOLDINGS_TIMEOUT_MS;
  for (;;) {
    // (Equivalent mutant, step 7 sweep P57: an error flagged before the read stays flagged, so the
    // check after it fails the wait too; this one only saves a read.)
    if (recalc.failed) throw new HostError("recalculation-error");
    const woken = recalc.next();
    let holdings: unknown;
    try {
      holdings = await host.holdings(accountId);
    } catch {
      holdings = undefined;
    }
    if (recalc.failed) throw new HostError("recalculation-error");
    if (holdings !== undefined && holdingsMatch(holdings, expected)) return;
    if (clock.now() >= deadline) throw new HostError("holdings-timeout");
    await Promise.race([woken, clock.sleep(HOLDINGS_POLL_MS)]);
  }
}
