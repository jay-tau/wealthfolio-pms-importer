// The write protocol and recovery (spec §7.2 steps 1–4), under the account's lock: the one function
// step 8's Import button calls.
//
// Locks: the account's, then, inside it and always in that order, LISTINGS_LOCK from the rerun to
// the recording of the assets, so no mapping changes between the plan and the assets it records.
// Both are taken through the Web Locks API when the host page has it (lock.ts), so two tabs of one
// Wealthfolio take turns; and the record is re-read immediately before every write of it, so a run
// that finds it changed (by a tab or device the locks don't reach) stops with `record-changed`.
//
// 1. Rerun: everything re-read and recomputed (evaluate.ts), compared exactly with what the screen
//    computed, and admitted only when the check report is importable (`checkDrop(…).importable`, not
//    just an empty refusal list) and no host blocker stands.
// 2. Stage: the record with the batch, and the drop's ledger dates in `intervalDates`.
// 3. Import: the timezone re-read; `checkImport`, its rows checked by record ID, for invalid rows,
//    duplicates and changed fields, and each security's resolved asset checked (its profile, its
//    owner, one asset per ISIN, no asset under two ISINs) before anything is sent; the payload is the
//    planned rows with only those verified asset IDs added; the account's C3 settings re-read; the
//    batch marked submitted, with the instant; the timezone re-read again just before `import`;
//    `import` and its summary; the read-back (no foreign row; a trade sent with an asset ID still on
//    it) resolves each traded ISIN's asset, the rows are checked (`commit`), and only then are the
//    assets recorded; Wealthfolio's holdings checked against the replay when the analysis says so
//    (`holdingsCheck`, a recovery that sends nothing included); then the activities read back again.
// 4. Publish: the read-back verified (`commit`, and no foreign row) and the account's C3 settings
//    re-read; the interval keys written; the record re-read, the timezone re-read once more; then the
//    record, with `to` advanced and no batch.
//
// Recovery is the core's: a drop matching the open batch sends only the missing rows (retimed as the
// stored ones imply), and nothing at all, with no `import` call, when none are missing.
//
// The submitted mark: Wealthfolio 3.13.1's client stops waiting for `import` after 300 s, but the
// command isn't cancelled, so rows can land after the add-on saw a failure. A batch whose rows were
// handed to `import` is never released (forget.ts), and while none of its rows is visible, a recovery
// or Forget waits until IMPORT_SETTLED_MS after the mark (evaluate.ts's `import-pending`, forget.ts).
// This assumes 3.13.1 finishes or abandons an import within its own budget (spec §7.2).
//
// Any error leaves whatever was written as it is: after step 2 the batch stays open, and nothing is
// published unless every step passed. A failure is returned, typed, never thrown; whether the batch
// is open is read back from storage then (a write may land and lose its reply), or "unknown".
//
// The wait (§6): the host subscribes to `onUpdateComplete` and `onUpdateError` before `import`. An
// event is only a prompt to read the holdings (events aren't scoped to an account); they're also read
// on a 2-second poll. Every read and every pause races the two-minute deadline (on the monotonic
// clock) and the error event, and a reply that comes after the deadline isn't accepted. If
// `onUpdateComplete` never fires, the poll still sees the holdings once Wealthfolio has recalculated
// them; if they don't match the replay within two minutes, or an error event arrives, the import
// fails with the batch open, and dropping the same files again recovers it (nothing is sent, and the
// holdings are checked again). Rows are only ever sent when the drop extends the account's history,
// which makes `holdingsCheck` true, so every import that inserts rows waits this way; one that sends
// nothing and completes no batch doesn't wait.

import {
  type AccountFacts, type AccountRecord, type DropAnalysis, type Listing, type Listings, accountKey, commit, fifoReplay, instantSeconds, recordWithBatch, serializeRecord,
  timezoneMatches,
} from "../core/index.ts";
import { Fraction } from "../core/fraction.ts";
import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate } from "../wealthspectrum/types.ts";
import { accountFacts, findAccount, listActivitiesOf, validAccountId } from "./accounts.ts";
import type { HostDeps } from "./deps.ts";
import { HostError, asHostError } from "./errors.ts";
import { type Evaluation, canonical, evaluateDrop } from "./evaluate.ts";
export { IMPORT_SETTLED_MS } from "./evaluate.ts";
import { LISTINGS_LOCK, type StoredListing, assetIssue, assetOwner, coreListing, recordAssetIdHeld, toCoreListings, validAssetId } from "./listings.ts";
import { accountLockKey } from "./lock.ts";
import { normaliseActivities } from "./normalise.ts";
import type { CheckedRow, HostPort, ImportRow } from "./port.ts";
import { readRecord, storageRead, storageWrite, writeInterval } from "./storage.ts";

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
  /**
   * `batchOpen`: whether the record in storage has a batch now (read back after the failure, since a
   * write can land and lose its reply, and a recovery's rerun can fail with an earlier batch open),
   * so the same drop recovers it; "unknown" when it can't be read.
   */
  | { kind: "failed"; stage: ImportStage; error: HostError; batchOpen: boolean | "unknown" };

interface Run {
  stage: ImportStage;
  /** The record text this run expects in storage before its next write of it: step 1's, then its own. */
  expected: string | null;
  recalc: Recalculation;
  unsubscribe: (() => unknown)[];
}

/** Runs §7.2 steps 1–4 for the drop the screen evaluated, under the account's lock. */
export function importDrop(deps: HostDeps, screen: Evaluation): Promise<ImportOutcome> {
  return deps.locks.run(accountLockKey(screen.accountId), async () => {
    const run: Run = { stage: "rerun", expected: null, recalc: new Recalculation(), unsubscribe: [] };
    try {
      const planned = await deps.locks.run(LISTINGS_LOCK, () => planAndSend(deps, screen, run));
      if ("kind" in planned) return planned;
      return await waitAndPublish(deps, screen.accountId, planned, run);
    } catch (e) {
      return failed(deps, screen.accountId, run, e);
    } finally {
      // The SDK types an unsubscribe as returning nothing, but the host's returns a promise: awaited
      // here, so neither a throw nor a rejection escapes.
      for (const off of run.unsubscribe) {
        try {
          await off();
        } catch {
          // Unsubscribing can't change what was written.
        }
      }
    }
  });
}

async function failed(deps: HostDeps, accountId: string, run: Run, e: unknown): Promise<ImportOutcome> {
  const error = asHostError(e, run.stage);
  // Read whatever stage failed: a recovery's rerun can fail with the earlier batch still open.
  let batchOpen: boolean | "unknown";
  if (!validAccountId(accountId)) batchOpen = false;
  else {
    try {
      const now = await readRecord(deps.host, accountId);
      batchOpen = now.kind === "ok" ? now.record.batch !== undefined : now.kind === "none" ? false : "unknown";
    } catch {
      batchOpen = "unknown";
    }
  }
  return { kind: "failed", stage: run.stage, error, batchOpen };
}

interface Planned {
  analysis: DropAnalysis;
  staged: AccountRecord;
  facts: AccountFacts;
  resolved: Record<string, Listing>;
  listings: Record<string, StoredListing>;
  sent: number;
}

/** Steps 1–3 up to the assets' recording, with LISTINGS_LOCK held. */
async function planAndSend(deps: HostDeps, screen: Evaluation, run: Run): Promise<Planned | ImportOutcome> {
  const { host } = deps;
  const accountId = screen.accountId;
  // Step 1.
  const fresh = await evaluateDrop(deps, accountId, screen.statement);
  if (fresh.digest !== screen.digest) return { kind: "changed", evaluation: fresh };
  const analysis = fresh.analysis;
  // `importable` already means the report is importable and no blocker stands; the report's flag and
  // the blockers are read again here so step 1 needs `checkDrop(…).importable` on its face (step 7
  // sweeps P2: dropping them is an equivalent mutant).
  if (!fresh.importable || !fresh.report.importable || fresh.blockers.length || !analysis || !fresh.facts) return { kind: "refused", evaluation: fresh };
  run.expected = fresh.record.kind === "ok" ? fresh.record.text : null;

  // Step 2.
  run.stage = "stage";
  const prior = fresh.record.kind === "ok" ? fresh.record.record : undefined;
  const staged = recordWithBatch(analysis, prior, prior ? prior.generation : deps.random.generation());
  await writeOwnRecord(host, accountId, run, staged);

  // Step 3.
  run.stage = "import";
  await expectPinnedZone(host, staged);
  const rows: ImportRow[] = analysis.toSend.map((i) => ({ ...analysis.plan[i].row, accountId }));
  if (rows.length || analysis.holdingsCheck) {
    run.unsubscribe.push(await call("events.portfolio.onUpdateComplete", () => host.onUpdateComplete(run.recalc.complete)));
    run.unsubscribe.push(await call("events.portfolio.onUpdateError", () => host.onUpdateError(run.recalc.error)));
  }
  let current = staged;
  /** The asset ID each trade was sent with, by record ID: the read-back must show it unchanged. */
  const sentAssets = new Map<string, string>();
  if (rows.length) {
    const checked = await call("activities.checkImport", () => host.checkImport(rows));
    const payload = importPayload(rows, checked);
    await verifyAssets(host, analysis, fresh.listings, fresh.stored.activities, payload);
    for (const r of payload) if (isTrade(r) && r.assetId !== undefined) sentAssets.set(r.sourceRecordId, r.assetId);
    // Wealthfolio's import doesn't apply C3's rules: the account is re-read just before sending.
    await expectAccount(host, accountId, fresh.facts);
    // The submitted mark, then the last moment before anything is sent: the zone must still be the
    // pinned one, read right before `import`.
    current = { ...staged, batch: { ...staged.batch!, submittedAt: deps.clock.now() } };
    await writeOwnRecord(host, accountId, run, current);
    await expectPinnedZone(host, staged);
    let result: unknown;
    try {
      result = await host.importActivities(payload);
    } catch {
      throw new HostError("import-rejected", { call: "activities.import" });
    }
    checkSummary(result, rows.length);
  }
  run.stage = "read-back";
  const afterImport = await readBack(host, accountId, staged.timezone);
  const { resolved, toRecord } = await resolveAssets(host, analysis, fresh.listings, afterImport, sentAssets);
  // The rows are checked before any asset is recorded: a mapping records an asset only once its
  // trades are the ones planned (a row Wealthfolio flagged for review, say, records nothing).
  verified(commit(analysis, current, afterImport, { timezoneNow: staged.timezone, resolved }));
  for (const { isin, assetId, planned } of toRecord) resolved[isin] = coreListing(await recordAssetIdHeld(host, isin, assetId, planned));
  return { analysis, staged: current, facts: fresh.facts, resolved, listings: fresh.listings, sent: rows.length };
}

/** Step 3's wait and step 4, under the account's lock only. */
async function waitAndPublish(deps: HostDeps, accountId: string, p: Planned, run: Run): Promise<ImportOutcome> {
  const { host } = deps;
  const { analysis, staged, resolved } = p;
  if (analysis.holdingsCheck) {
    run.stage = "wait";
    await waitForHoldings(deps, accountId, expectedHoldings(analysis, { ...toCoreListings(p.listings), ...resolved }), run.recalc);
  }
  run.stage = "read-back";
  const storedAfter = await readBack(host, accountId, staged.timezone);
  // Step 4.
  const zone = await expectPinnedZone(host, staged);
  const result = verified(commit(analysis, staged, storedAfter, { timezoneNow: zone, resolved }));
  await expectAccount(host, accountId, p.facts);
  run.stage = "publish";
  for (const [date, interval] of Object.entries(result.intervals).sort(([a], [b]) => (a < b ? -1 : 1))) {
    await writeInterval(host, accountId, staged.generation, date as LocalDate, interval);
  }
  await expectRecord(host, accountId, run);
  await expectPinnedZone(host, staged);
  await writeRecordText(host, accountId, run, result.record);
  return { kind: "imported", record: result.record, sent: p.sent, holdingsChecked: analysis.holdingsCheck };
}

/** A `commit` that passed, or the read-back error naming what didn't. */
function verified(result: ReturnType<typeof commit>): Extract<ReturnType<typeof commit>, { ok: true }> {
  if (!result.ok) {
    const { ok: _, ...lists } = result;
    throw new HostError("read-back", { readBack: lists });
  }
  return result;
}

/** The record must still be the text this run expects (step 1's, or its own last write). */
async function expectRecord(host: HostPort, accountId: string, run: Run): Promise<void> {
  if ((await storageRead(host, accountKey(accountId))) !== run.expected) throw new HostError("record-changed");
}

/** Writes the record as this run's own; the caller has just re-read it. */
async function writeRecordText(host: HostPort, accountId: string, run: Run, record: AccountRecord): Promise<void> {
  const text = serializeRecord(record);
  run.expected = text;
  await storageWrite(host, accountKey(accountId), text);
}

/** The record re-read, then written: a run never writes over a record it didn't expect. */
async function writeOwnRecord(host: HostPort, accountId: string, run: Run, record: AccountRecord): Promise<void> {
  await expectRecord(host, accountId, run);
  await writeRecordText(host, accountId, run, record);
}

/** The account re-read: listed, and its C3 facts what step 1 saw. */
async function expectAccount(host: HostPort, accountId: string, facts: AccountFacts): Promise<void> {
  const account = await findAccount(host, accountId);
  let now: AccountFacts;
  try {
    now = accountFacts(account, facts.foreignActivities);
  } catch {
    throw new HostError("account-changed");
  }
  if (canonical(now) !== canonical(facts)) throw new HostError("account-changed");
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

/** The account's add-on rows; any other row (a manual activity added meanwhile) fails, as C3 would. */
async function readBack(host: HostPort, accountId: string, timezone: string) {
  const n = normaliseActivities(await listActivitiesOf(host, accountId), accountId, timezone);
  if (n.foreign > 0) throw new HostError("foreign-activity");
  return n.activities;
}

// ---------------------------------------------------------------------------------------------------
// checkImport and import (spec §4.1)

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const none = (v: unknown) => v === undefined || v === null || v === "";
const same = (a: unknown, b: unknown) => (none(a) && none(b)) || a === b;
/**
 * A verdict's `errors` or `warnings` (3.13.1: a map of field to messages, or absent): undefined when
 * the shape isn't that, else whether any field has a message.
 */
function messages(v: unknown): { any: boolean; keys: string[] } | undefined {
  if (v === undefined || v === null) return { any: false, keys: [] };
  if (!isObject(v)) return undefined;
  let any = false;
  for (const x of Object.values(v)) {
    if (!Array.isArray(x) || x.some((m) => typeof m !== "string")) return undefined;
    if (x.length > 0) any = true;
  }
  return { any, keys: Object.keys(v) };
}
const isTrade = (r: { activityType: string }) => r.activityType === "BUY" || r.activityType === "SELL";

/**
 * Whether `checkImport` changed a field the add-on sent (its resolved fields aside): the type, account,
 * currency, subtype, symbol and exchange, the asset when one was sent (dropped counts), the instant,
 * the external flag and the add-on's metadata (compared with its keys sorted, as the core compares
 * it). Decimals aren't compared: they come back as numbers, and the add-on's own strings are sent.
 */
function changedFields(sent: ImportRow, back: CheckedRow): boolean {
  if (back.activityType !== sent.activityType || back.accountId !== sent.accountId || back.currency !== sent.currency) return true;
  if (!same(back.subtype, sent.subtype) || !same(back.symbol, sent.symbol) || !same(back.exchangeMic, sent.exchangeMic)) return true;
  if (sent.assetId !== undefined && back.assetId !== sent.assetId) return true;
  if (sent.isExternal !== undefined && back.isExternal !== sent.isExternal) return true;
  const at = typeof back.date === "string" ? instantSeconds(back.date) : undefined;
  if (at === undefined || !at.eq(instantSeconds(sent.date)!)) return true;
  return canonical(back.metadata ?? null) !== canonical(sent.metadata ?? null);
}

/**
 * The rows to send to `import` (spec §4.1): the planned rows exactly as built (every field the add-on
 * sets, its exact decimal strings, `isDraft: false`), with one resolution of `checkImport`'s added:
 * the asset ID it found for a trade sent without one (verifyAssets checks it before anything is
 * sent). Nothing else it returns is copied: a returned draft flag, `forceImport`, comment or quote
 * currency can't reach `import`. Nothing is imported (a host error) when the returned record IDs
 * aren't exactly the ones sent (one missing, one not sent, one twice), when a row is invalid or
 * flagged a duplicate, or when a field the add-on sent came back changed.
 */
export function importPayload(sent: readonly ImportRow[], checked: unknown): ImportRow[] {
  if (!Array.isArray(checked)) throw new HostError("check-import-ids", { call: "activities.checkImport" });
  const byId = new Map(sent.map((r) => [r.sourceRecordId, r]));
  const back = new Map<string, CheckedRow>();
  const repeated: string[] = [];
  let unexpected = 0;
  for (const c of checked) {
    const id = isObject(c) ? c.sourceRecordId : undefined;
    if (typeof id !== "string" || !byId.has(id)) unexpected++;
    else if (back.has(id)) repeated.push(id);
    else back.set(id, c as CheckedRow);
  }
  const missing = sent.map((r) => r.sourceRecordId).filter((id) => !back.has(id));
  if (unexpected || repeated.length || missing.length) throw new HostError("check-import-ids", { recordIds: [...missing, ...repeated] });
  const rows = [...back.entries()];
  // Invalid: not `isValid: true`, any error, a verdict field of a shape 3.13.1 doesn't return, or a
  // resolved asset ID that isn't text.
  const invalid = rows.filter(([, c]) => {
    const errors = messages(c.errors);
    const warnings = messages(c.warnings);
    return c.isValid !== true || !errors || errors.any || !warnings || !(none(c.assetId) || typeof c.assetId === "string");
  }).map(([id]) => id);
  if (invalid.length) throw new HostError("check-import-invalid", { recordIds: invalid });
  // Every duplicate marker 3.13.1 sets: the existing row's ID, the earlier line of the same
  // submission, or the `_duplicate` warning.
  const duplicate = rows.filter(([, c]) => {
    const r = c as unknown as Record<string, unknown>;
    return !none(r.duplicateOfId) || (r.duplicateOfLineNumber !== undefined && r.duplicateOfLineNumber !== null) || messages(c.warnings)!.keys.includes("_duplicate");
  }).map(([id]) => id);
  if (duplicate.length) throw new HostError("check-import-duplicate", { recordIds: duplicate });
  const changed = rows.filter(([id, c]) => changedFields(byId.get(id)!, c)).map(([id]) => id);
  if (changed.length) throw new HostError("check-import-changed", { recordIds: changed });
  return sent.map((own) => {
    const resolved = back.get(own.sourceRecordId)!.assetId;
    return isTrade(own) && own.assetId === undefined && typeof resolved === "string" && resolved !== "" ? { ...own, assetId: resolved } : { ...own };
  });
}

/**
 * Before `import` (spec §5): each traded ISIN's rows to send, and its trades in this plan already
 * stored, must be on one asset, or all unresolved (a new asset `import` creates); an asset newly
 * resolved by `checkImport` must be the confirmed listing (Wealthfolio 3.13.1 resolves an equity by
 * its instrument key whatever its quote currency) and no other ISIN's.
 */
async function verifyAssets(
  host: HostPort, analysis: DropAnalysis, listings: Readonly<Record<string, StoredListing>>, stored: readonly { recordId: string; assetId?: string }[],
  payload: readonly ImportRow[],
): Promise<void> {
  const NEW = "\u0000new";
  const perIsin = new Map<string, { ids: Set<string>; rows: string[] }>();
  const add = (isin: string, id: string, recordId: string) => {
    const e = perIsin.get(isin) ?? { ids: new Set<string>(), rows: [] };
    e.ids.add(id);
    e.rows.push(recordId);
    perIsin.set(isin, e);
  };
  for (const row of payload) {
    if (!isTrade(row)) continue;
    const isin = analysis.isinOf[row.sourceRecordId];
    // (Equivalent mutant, step 7 round 2 sweep P47: every planned trade has its ISIN in `isinOf`;
    // a guard.)
    if (isin === undefined) throw new HostError("check-import-asset", { recordIds: [row.sourceRecordId] });
    add(isin, row.assetId ?? NEW, row.sourceRecordId);
  }
  // The ISIN's trades already stored count too. (Equivalent mutant, step 7 round 3 sweep P48: since
  // step 1 refuses stored trades without a usable asset (`asset-unbound`), the ones here are on the
  // asset the evaluation recovered or recorded, which the rows go out with; a guard.)
  const storedById = new Map(stored.map((a) => [a.recordId, a]));
  for (const [recordId, isin] of Object.entries(analysis.isinOf)) {
    const s = storedById.get(recordId);
    if (s && perIsin.has(isin)) add(isin, s.assetId ?? NEW, recordId);
  }
  // No asset under two ISINs, whoever's records say so. (Equivalent mutant, step 7 round 3 sweep
  // R20: two ISINs reach one asset only through two listings that are one listing, which step 1
  // refuses (`listing-taken`), or an asset checked against the other's listing below; a guard.)
  const claimedBy = new Map<string, string>();
  for (const [isin, { ids, rows }] of [...perIsin].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const id of ids) {
      if (id === NEW) continue;
      const other = claimedBy.get(id);
      if (other !== undefined) throw new HostError("check-import-asset", { recordIds: [...perIsin.get(other)!.rows, ...rows] });
      claimedBy.set(id, isin);
    }
  }
  for (const [isin, { ids, rows }] of [...perIsin].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const listing = listings[isin];
    if (!listing || ids.size !== 1) throw new HostError("check-import-asset", { recordIds: rows });
    const id = [...ids][0];
    if (id === NEW || id === listing.assetId) continue;
    if (!validAssetId(id) || (await assetIssue(host, id, listing))) throw new HostError("check-import-asset", { recordIds: rows });
    const owner = await assetOwner(host, id);
    if (owner !== undefined && owner !== isin) throw new HostError("check-import-asset", { recordIds: rows });
  }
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
 * asset, the planned one when the listing had it, every trade sent with an asset ID still on that one
 * (3.13.1 can drop a sent ID whose asset is gone and resolve another), and that asset must be the
 * confirmed listing. Nothing is written here: the caller checks the rows first, then records the
 * assets to record (spec §5: recorded from the stored trades) with LISTINGS_LOCK held, each only
 * while its mapping is still the one the drop was planned with. ISINs with no trade stored yet are
 * left as planned; `commit` reports their rows missing.
 */
async function resolveAssets(
  host: HostPort, analysis: DropAnalysis, listings: Readonly<Record<string, StoredListing>>, stored: readonly { recordId: string; assetId?: string }[],
  sentAssets: ReadonlyMap<string, string>,
): Promise<{ resolved: Record<string, Listing>; toRecord: { isin: string; assetId: string; planned: StoredListing }[] }> {
  const idsOf = new Map<string, string[]>();
  for (const [id, isin] of Object.entries(analysis.isinOf)) {
    const ids = idsOf.get(isin);
    if (ids) ids.push(id);
    else idsOf.set(isin, [id]);
  }
  const resolved: Record<string, Listing> = {};
  const toRecord: { isin: string; assetId: string; planned: StoredListing }[] = [];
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
    const moved = rows.filter((a) => sentAssets.has(a.recordId) && sentAssets.get(a.recordId) !== a.assetId);
    if (assets.size !== 1 || assetId === undefined || moved.length || (listing.assetId !== undefined && listing.assetId !== assetId)) {
      throw new HostError("asset-unresolved", { recordIds: rows.map((a) => a.recordId) });
    }
    if (await assetIssue(host, assetId, listing)) throw new HostError("asset-unresolved", { recordIds: rows.map((a) => a.recordId) });
    // Recorded whether or not the plan knew it (a recovered asset isn't stored yet): recording what's
    // already there writes nothing.
    const { assetId: _, ...planned } = listing;
    resolved[isin] = coreListing({ ...listing, assetId });
    toRecord.push({ isin, assetId, planned });
  }
  return { resolved, toRecord };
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

/**
 * A float from Wealthfolio as the exact decimal it is (every finite double is m·2^-e, which is
 * m·5^e·10^-e), or undefined. Doubling a double with a fraction is exact (it's below 2^53), so the
 * loop ends by e = 1074.
 */
export function floatDecimal(x: unknown): Decimal | undefined {
  if (typeof x !== "number" || !Number.isFinite(x)) return undefined;
  let m = x;
  let e = 0;
  while (!Number.isInteger(m)) {
    m *= 2;
    e++;
  }
  return Decimal.of(BigInt(m) * 5n ** BigInt(e), e);
}

/**
 * Whether `getHoldings` shows the replay: INR cash (an absent cash row is 0; a cash row's currency is
 * its instrument's, or its local currency when the instrument has none), and per asset the quantity
 * and cost basis, each within ₹0.0001; a position of exactly zero is closed and skipped, and every
 * other position must be expected and carry a cost basis.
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
      const own = isObject(h.instrument) && typeof h.instrument.currency === "string" && h.instrument.currency !== "" ? h.instrument.currency : h.localCurrency;
      if (own !== "INR") return false;
      cash = cash.add(quantity);
      continue;
    }
    if (h.holdingType !== "security") return false;
    // Closed only when the float itself is zero: a tiny nonzero position isn't.
    if (h.quantity === 0) continue;
    const id = isObject(h.instrument) ? h.instrument.id : undefined;
    const cost = floatDecimal(isObject(h.costBasis) ? h.costBasis.local : undefined);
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

/** The portfolio events: each completion wakes the next waiter; an error wakes everything, for good. */
class Recalculation {
  failed = false;
  private waiters = new Set<() => void>();
  private failures = new Set<() => void>();
  readonly complete = () => {
    const w = [...this.waiters];
    this.waiters.clear();
    for (const f of w) f();
  };
  readonly error = () => {
    this.failed = true;
    const f = [...this.failures, ...this.waiters];
    this.failures.clear();
    this.waiters.clear();
    for (const g of f) g();
  };
  /** The next event, cancellable. */
  next(): { promise: Promise<void>; cancel(): void } {
    let wake!: () => void;
    const promise = new Promise<void>((resolve) => (wake = resolve));
    this.waiters.add(wake);
    return { promise, cancel: () => void this.waiters.delete(wake) };
  }
  /** An error event (now, if one came), cancellable. */
  failure(): { promise: Promise<void>; cancel(): void } {
    if (this.failed) return { promise: Promise.resolve(), cancel: () => {} };
    let wake!: () => void;
    const promise = new Promise<void>((resolve) => (wake = resolve));
    this.failures.add(wake);
    return { promise, cancel: () => void this.failures.delete(wake) };
  }
}

/**
 * Reads the holdings after each completion event and on a poll until they match the replay. Every
 * read and every pause races the two-minute deadline, on the monotonic clock, and the error event,
 * and is cancelled when something else wins; a reply after the deadline isn't accepted, nor one
 * read while an error event came in (it can arrive after the read settles and before this resumes).
 * A `getHoldings` that fails (pending, or not available yet) is read again.
 */
async function waitForHoldings(deps: HostDeps, accountId: string, expected: ExpectedHoldings, recalc: Recalculation): Promise<void> {
  const { host, clock } = deps;
  const deadline = clock.monotonic() + HOLDINGS_TIMEOUT_MS;
  const left = () => deadline - clock.monotonic();
  const failure = recalc.failure();
  const failed = failure.promise.then(() => "error" as const);
  try {
    for (;;) {
      if (recalc.failed) throw new HostError("recalculation-error");
      if (left() <= 0) throw new HostError("holdings-timeout");
      const woken = recalc.next();
      try {
        const timer = new AbortController();
        try {
          const read = host.holdings(accountId).then((h) => ({ holdings: h as unknown }), () => ({ holdings: undefined as unknown }));
          const first = await Promise.race([read, clock.sleep(left(), timer.signal).then(() => "deadline" as const), failed]);
          if (first === "error" || recalc.failed) throw new HostError("recalculation-error");
          if (first === "deadline" || left() < 0) throw new HostError("holdings-timeout");
          if (first.holdings !== undefined && holdingsMatch(first.holdings, expected)) return;
        } finally {
          timer.abort();
        }
        const pause = new AbortController();
        try {
          await Promise.race([woken.promise, clock.sleep(Math.min(HOLDINGS_POLL_MS, left()), pause.signal), failed]);
        } finally {
          pause.abort();
        }
      } finally {
        // (Equivalent mutant, step 7 round 3 sweep R24: a waiter left behind only wakes on a later
        // event of this run's own Recalculation, which nothing reads after the run; kept tidy.)
        woken.cancel();
      }
    }
  } finally {
    failure.cancel();
  }
}
