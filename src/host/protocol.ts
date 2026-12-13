// The write protocol and recovery (spec §7.2 steps 1–4), under the account's lock: the one function
// step 8's Import button calls.
//
// Locks: the account's, then, inside it and always in that order, LISTINGS_LOCK from the rerun to
// the recording of the assets, so no mapping changes between the plan and the assets it records.
// Both are taken through the Web Locks API when the host page has it (lock.ts); 3.13.1's add-on
// iframe has none that work, so another tab is kept out by the tab rule instead (spec §7.2): every
// write comes right after a re-read of everything it depends on, with no other awaited call between;
// a change found stops the run (`record-changed`, `listing-changed`, `activities-changed`,
// `account-changed`). A tab writing inside that one call isn't seen: storage has no compare-and-swap.
//
// 1. Rerun: everything re-read and recomputed (evaluate.ts), compared exactly with what the screen
//    computed, and admitted only when the check report is importable (`checkDrop(…).importable`, not
//    just an empty refusal list) and no host blocker stands.
// 2. Stage: the record re-read (step 1's text), then written with the batch, and the drop's ledger
//    dates in `intervalDates`.
// 3. Import: the timezone re-read; `checkImport`, its rows checked by record ID, for invalid rows,
//    duplicates and changed fields; every concrete asset sent re-read (its profile, quote mode and
//    multiplier, its owner, one asset per ISIN, no asset under two ISINs counting every listing's
//    own, an earlier attempt's binding kept); the payload is the planned rows with only those
//    verified asset IDs added, no two ISINs sharing 3.13.1's preparation key. Then, just before
//    submitting: the account's activities and its C3 settings, every concrete asset's owner, every
//    storage key step 1 read (mappings, owners, the client's choice, the salt, intervals) and every
//    concrete asset's profile re-read, and the check-only `checkImport`; the record re-read and the
//    batch marked submitted, with the instant, a
//    submission ID of its own and the asset each ISIN's trades go out with; the repair key, marked
//    record, repair revision and timezone re-read before `import`; `import` and its summary; the read-back (no foreign row; a trade
//    sent with an asset ID still on it) resolves each traded ISIN's asset, the rows are checked
//    (`commit`), and only then are the assets recorded;
//    Wealthfolio's holdings checked against the replay when the analysis says so (`holdingsCheck`, a
//    recovery that sends nothing included).
// 4. Publish: the read-back verified (`commit`, with the timezone re-read, and no foreign row) and
//    the account's C3 settings re-read; each interval key written right after a re-read of the
//    record; the same validation once more, which must give the same checkpoint; then the record
//    re-read right before it's written, with `to` advanced and no batch.
//
// Recovery is the core's: a drop matching the open batch sends only the missing rows (retimed as the
// stored ones imply), and nothing at all, with no `import` call, when none are missing.
//
// The submitted mark: Wealthfolio 3.13.1's client stops waiting for `import` after 300 s, but the
// command isn't cancelled, so rows can land after the add-on saw a failure. A batch whose rows were
// handed to `import` is never released (forget.ts). Once `import` resolves with a summary, the record
// says the submission settled (a rejection leaves it unsettled); until then, a recovery with rows
// still to send, and Forget, wait until both ten minutes after the mark (wall clock) and ten minutes
// on the session's monotonic clock since it marked or first saw it have passed (PendingHolds; a
// reload starts the wait again). This assumes no write of an import is still pending ten minutes
// after its mark (nothing in 3.13.1 bounds the command: IMPORT_SETTLED_MS in deps.ts), and that once
// `import` has resolved with a summary, none of its writes is pending (spec §7.2).
//
// Any error leaves whatever was written as it is: after step 2 the batch stays open, and nothing is
// published unless every step passed. A failure is returned, typed, never thrown; whether the batch
// is open is read back from storage then (a write may land and lose its reply), or "unknown".
//
// The wait (§6): the host subscribes to `onUpdateComplete` and `onUpdateError` before `import`. An
// event is only a prompt to read the holdings (events aren't scoped to an account); they're also read
// on a 2-second poll. A read begun after a completion event that came after this run's `import`
// decides; without one, a match counts once a read a poll later matches too, since 3.13.1 can return
// its last calculated holdings while a recalculation is pending (a drop that changes no compared
// value can't be told from a stale snapshot, the documented limit). Every read and every pause races
// the two-minute deadline (on the monotonic clock) and the error event, and a reply that comes after
// the deadline isn't accepted. If they don't match the replay within two minutes, or an error event
// arrives, the import fails with the batch open, and dropping the same files again recovers it
// (nothing is sent, and the holdings are checked again). Rows are only ever sent when the drop
// extends the account's history, which makes `holdingsCheck` true, so every import that inserts rows
// waits this way; one that sends nothing and completes no batch doesn't wait.

import {
  type AccountFacts, type AccountRecord, type DropAnalysis, type Listing, type Listings, accountKey, commit, fifoReplay, instantSeconds, intervalKey, isValidSubmissionId, recordWithBatch,
  serializeRecord,
  timezoneMatches,
} from "../core/index.ts";
import { Fraction } from "../core/fraction.ts";
import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate } from "../wealthspectrum/types.ts";
import { accountFacts, findAccount, listActivitiesOf, validAccountId } from "./accounts.ts";
import { type HostDeps, PendingHolds, SEND_WINDOW_MS } from "./deps.ts";
import { HostError, asHostError } from "./errors.ts";
import { type Evaluation, canonical, evaluateDrop } from "./evaluate.ts";
import { INR, LISTINGS_LOCK, type StoredListing, assetIssue, assetOwner, coreListing, recordAssetIdHeld, toCoreListings, validAssetId } from "./listings.ts";
import { checkedSymbol, createdSymbol } from "./identity.ts";
import { readListingFix } from "./listing-fix-plan.ts";
import { accountLockKey } from "./lock.ts";
import { normaliseActivities } from "./normalise.ts";
import { groupStarts } from "./probe.ts";
import type { CheckedRow, HostPort, ImportRow } from "./port.ts";
import { FIX_LISTING_KEY, FIX_REVISION_KEY, SALT_KEY, type Session, clientKey, readRecord, readRecordText, serializeInterval, storageRead, storageWrite, writeInterval } from "./storage.ts";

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
  /** Told of each stage as the run enters it (the page shows it). */
  onStage?: (stage: ImportStage) => void;
  /**
   * Completion events counted when this run called `import`: a read after a later one is fresh
   * (§6). Infinity until then: a run that sends nothing (a recovery) has no event of its own, so it
   * always needs two matching reads a poll apart.
   */
  baseline: number;
  /** The record text this run expects in storage before its next write of it: step 1's, then its own. */
  expected: string | null;
  fixText: string | null;
  /** Whose reads of the record start its holds (readRecordText). */
  session: Session;
  recalc: Recalculation;
  unsubscribe: (() => unknown)[];
}

/** The run enters a stage: recorded (a failure names it) and told to the page. */
function enter(run: Run, stage: ImportStage): void {
  run.stage = stage;
  run.onStage?.(stage);
}

/**
 * Runs §7.2 steps 1–4 for the drop the screen evaluated, under the account's lock. `onStage` hears
 * each stage as the run enters it, "rerun" first, once the lock is taken.
 */
export function importDrop(deps: HostDeps, screen: Evaluation, onStage?: (stage: ImportStage) => void): Promise<ImportOutcome> {
  return deps.locks.run(accountLockKey(screen.accountId), async () => {
    const run: Run = { stage: "rerun", baseline: Number.POSITIVE_INFINITY, expected: null, fixText: null, session: deps, recalc: new Recalculation(), unsubscribe: [], ...(onStage ? { onStage } : {}) };
    onStage?.("rerun");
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
      const now = await readRecord(deps.host, accountId, deps);
      batchOpen = now.kind === "ok" ? now.record.batch !== undefined : now.kind === "none" ? false : "unknown";
    } catch {
      batchOpen = "unknown";
    }
  }
  return { kind: "failed", stage: run.stage, error, batchOpen };
}

interface Planned {
  statement: Evaluation["statement"];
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
  const fixText = fresh.reads.get(FIX_LISTING_KEY);
  run.fixText = typeof fixText === "string" ? fixText : null;

  // Step 2.
  const fixRevision = await storageRead(host, FIX_REVISION_KEY);
  enter(run, "stage");
  const prior = fresh.record.kind === "ok" ? fresh.record.record : undefined;
  const staged = recordWithBatch(analysis, prior, prior ? prior.generation : deps.random.generation());
  await writeOwnRecord(host, accountId, run, staged);

  // Step 3.
  enter(run, "import");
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
    // Every concrete asset re-read (profile, quote mode, multiplier, owner), no asset under two ISINs.
    await verifyAssets(host, analysis, fresh.listings, fresh.stored.activities, payload, staged.batch!.assets);
    expectOwnPreparationKeys(payload, analysis);
    for (const r of payload) if (isTrade(r) && r.assetId !== undefined) sentAssets.set(r.sourceRecordId, r.assetId);
    // The final guard, just before submitting (spec §7.2's tab rule, as far as `import` allows):
    // the account's activities, its C3 facts (3.13.1's import doesn't apply the add-on's account
    // rules), every concrete asset's owner, then every storage key step 1 read, compared whole
    // (mappings, owners, the salt, intervals: last of all the storage reads, so none of these keys
    // is read again unchecked after it), every concrete asset's profile, and last, before the mark
    // and the dispatch checks, one more `checkImport`, of check-only rows
    // (expectCheckedAgain).
    groupStarts("import");
    await expectActivities(host, accountId, fresh);
    await expectAccount(host, accountId, fresh.facts);
    const concrete = concreteAssets(payload, analysis, fresh.listings);
    await expectAssetOwners(host, concrete);
    await expectReads(host, accountId, fresh);
    await expectAssetProfiles(host, concrete, fresh.listings);
    await expectCheckedAgain(host, accountId, payload);
    // The submitted mark, with the asset each ISIN's trades go out with, then the last moment
    // before anything is sent: the zone must still be the pinned one, read right before `import`.
    // The mark holds the wall clock's time and a submission ID of its own, drawn now: the hold is
    // keyed by the ID (PendingHolds.key), so a retry in the same millisecond, or after the clock is
    // set back or corrected, or in a new generation, never shares an earlier submission's hold.
    const submittedAt = deps.clock.now();
    const submissionId = deps.random.submission();
    // Only what the record reader accepts is written (as the stage writer checks a generation): a mark
    // it couldn't read would leave recovery an unreadable record.
    if (!Number.isSafeInteger(submittedAt) || submittedAt < 0) throw new RangeError("a mark's time is whole, non-negative epoch milliseconds");
    if (!isValidSubmissionId(submissionId)) throw new RangeError("a submission ID is 1 to 64 of A–Z a–z 0–9 _ . -");
    const { settled: _, ...unsettled } = staged.batch!;
    current = { ...staged, batch: { ...unsettled, submittedAt, submissionId, ...withBindings(staged.batch!.assets, payload, analysis) } };
    const markedAt = deps.clock.monotonic();
    deps.holds.marked(PendingHolds.key(accountId, submissionId), markedAt);
    await expectRecord(host, accountId, run, true);
    await writeRecordText(host, accountId, run, current);
    // The repair may have started and finished while the mark was in flight.
    await expectRecord(host, accountId, run);
    if ((await storageRead(host, FIX_REVISION_KEY)) !== fixRevision) throw new HostError("repair-changed");
    await expectPinnedZone(host, staged);
    // Checked synchronously, right before `import`: the client's whole budget must still fit inside
    // the hold that began at the mark (spec §7.2), or another session could wait it out, recover and
    // forget the account while these rows can still land. Too late, nothing is sent: the batch stays
    // marked, and the hold and recovery apply as usual.
    if (deps.clock.monotonic() - markedAt > SEND_WINDOW_MS) throw new HostError("import-late");
    run.baseline = run.recalc.completions;
    let result: unknown;
    try {
      result = await host.importActivities(payload);
    } catch {
      // No summary to trust (a rejection, a timeout included, or a lost reply): the submission stays
      // unsettled, under the hold.
      throw new HostError("import-rejected", { call: "activities.import" });
    }
    // `import` resolved with a summary, whatever it says (checked below, after this write): none of
    // this submission's writes is assumed still pending (spec §7.2's second stated assumption).
    current = { ...current, batch: { ...current.batch!, settled: true } };
    await writeOwnRecord(host, accountId, run, current);
    checkSummary(result, rows.length);
  }
  enter(run, "read-back");
  const afterImport = await readBack(host, accountId, staged.timezone);
  const { resolved, toRecord } = await resolveAssets(host, analysis, fresh.listings, afterImport, sentAssets);
  // The rows are checked before any asset is recorded: a mapping records an asset only once its
  // trades are the ones planned (a row Wealthfolio flagged for review, say, records nothing).
  verified(commit(analysis, current, afterImport, { timezoneNow: staged.timezone, resolved }));
  for (const { isin, assetId, planned } of toRecord) {
    // Before each of the recording's writes, what it rests on read again: the rows (each trade where
    // the read-back put it, none flagged for review since) and the asset's profile, still the listing.
    const proof = async () => {
      verified(commit(analysis, current, await readBack(host, accountId, staged.timezone), { timezoneNow: staged.timezone, resolved }));
      if (await assetIssue(host, assetId, fresh.listings[isin])) throw new HostError("asset-unresolved");
    };
    resolved[isin] = coreListing(await recordAssetIdHeld(host, isin, assetId, planned, proof));
  }
  return { statement: screen.statement, analysis, staged: current, facts: fresh.facts, resolved, listings: fresh.listings, sent: rows.length };
}

/** Step 3's wait and step 4, under the account's lock only. */
async function waitAndPublish(deps: HostDeps, accountId: string, p: Planned, run: Run): Promise<ImportOutcome> {
  const { host } = deps;
  const { analysis, staged, resolved } = p;
  if (analysis.holdingsCheck) {
    enter(run, "wait");
    await waitForHoldings(deps, accountId, expectedHoldings(analysis, { ...toCoreListings(p.listings), ...resolved }), run.recalc, run.baseline);
  }
  // Step 4. Each write comes right after its validation group (spec §7.2's tab rule): the
  // activities read back and verified (`commit`, and no foreign row), the zone, C3's facts, then
  // the record, with no other call between; each group must give the same checkpoint as the first
  // (an instant moved within its day during the writes changes the digest, and stops it).
  enter(run, "read-back");
  // The activities, C3, then the zone last (so a change to it while the others are read is seen),
  // and `commit` on what they say.
  const validate = async () => {
    const storedAfter = await readBack(host, accountId, staged.timezone);
    await expectAccount(host, accountId, p.facts);
    const zone = await expectPinnedZone(host, staged);
    return verified(commit(analysis, staged, storedAfter, { timezoneNow: zone, resolved }));
  };
  const result = await validate();
  const same = (v: { record: AccountRecord; intervals: unknown }) => {
    if (canonical({ record: v.record, intervals: v.intervals }) !== canonical({ record: result.record, intervals: result.intervals })) {
      throw new HostError("read-back", { readBack: { changedDuringPublish: true } });
    }
  };
  enter(run, "publish");
  // Only the drop's new dates: a committed date's key (on or before the record's `to`) is never
  // written, so one deleted or changed meanwhile stays as C5 will find it, and the re-evaluation
  // before the checkpoint refuses.
  const committedTo = staged.to;
  const fresh = Object.entries(result.intervals).filter(([d]) => committedTo === null || d > committedTo).sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [date, interval] of fresh) {
    groupStarts("interval");
    same(await validate());
    await expectRecord(host, accountId, run);
    await writeInterval(host, accountId, staged.generation, date as LocalDate, interval);
  }
  // Before the checkpoint, the whole of step 1 again: a fresh run started now (a recovery with
  // nothing left to send) must be importable, the same batch, and give the same checkpoint; it
  // re-reads the record, listings, owners, assets, activities, the zone and C3. Then the tight
  // group again (activities, C3, zone), every interval key this run wrote (step 1 reads only
  // committed ones, so another tab's release deleting one would otherwise go unseen until the next
  // drop), then the record, right before it's written.
  groupStarts("checkpoint");
  const re = await reEvaluate(deps, accountId, p, run);
  same(re);
  // Every storage key the re-evaluation read, compared whole: it reads some more than once (a
  // mapping, then its owner's), and only the first read decides the plan.
  await expectReads(host, accountId, re.again);
  same(await validate());
  for (const [date, interval] of fresh) {
    if ((await storageRead(host, intervalKey(accountId, staged.generation, date as LocalDate))) !== serializeInterval(interval)) {
      throw new HostError("read-back", { readBack: { changedDuringPublish: true } });
    }
  }
  await expectRecord(host, accountId, run);
  await writeRecordText(host, accountId, run, result.record);
  return { kind: "imported", record: result.record, sent: p.sent, holdingsChecked: analysis.holdingsCheck };
}

/**
 * Step 1 again, before the checkpoint: the drop evaluated afresh (every read a new run would make)
 * must be importable, this very batch with nothing left to send, its record the one this run wrote
 * last; its checkpoint is what publishing would write.
 */
async function reEvaluate(deps: HostDeps, accountId: string, p: Planned, run: Run): Promise<Extract<ReturnType<typeof commit>, { ok: true }> & { again: Evaluation }> {
  const again = await evaluateDrop(deps, accountId, p.statement);
  const a = again.analysis;
  // (Equivalent mutants, step 7 round 5 sweep P15–P17: rows left to send mean a planned row isn't
  // stored, which `commit` refuses; another plan hash against this run's open batch isn't
  // importable; another record text is found by the record re-read that ends the group. Each is
  // refused here first, by name.)
  if (!again.importable || !a || a.toSend.length || a.planHash !== p.staged.batch!.planHash) throw new HostError("read-back", { readBack: { changedDuringPublish: true } });
  if (again.record.kind !== "ok" || again.record.text !== run.expected) throw new HostError("record-changed");
  return { ...verified(commit(a, p.staged, again.stored.activities, { timezoneNow: again.timezoneNow, resolved: toCoreListings(again.listings) })), again };
}

/** A check-only row's record ID: never a planned row's (those are hashes), each once per call. */
const checkOnlyId = (n: number) => `check-only:${n}`;

/**
 * The final guard's last call (spec §4.1): one `checkImport` of check-only rows, built so that 3.13.1
 * (activities_service.rs, `check_activities_import_for_account`) asks no market data provider
 * anything, whatever has changed:
 * - every trade going out, without its asset ID and with its quote currency, as `import` resolves a
 *   trade whose sent ID it drops (`resolved_submitted_asset_id` → `find_existing_asset_id`): its
 *   reviewed metadata (instrument type, INR, XNSE or XBOM) is enough to skip the resolver
 *   (`reviewed_metadata_is_sufficient`), whose share-class rewrite and provider search could
 *   otherwise pick another listing, and the quote currency it carries skips the provider lookup
 *   for one (`fetch_provider_quote_ccy`). It must resolve, by its instrument key, to exactly the
 *   asset it goes out with (to none, when it goes out without one: `asset-appeared`), and an asset
 *   it resolves to must be priced by the market (MANUAL: `asset-manual`), the quote mode 3.13.1
 *   fills from the asset;
 * - every trade going out with an asset, again with that asset's ID and a check-only record ID, its
 *   quote currency kept but its currency left blank: 3.13.1 fills the blank from the asset itself
 *   (`hydrate_import_activity_from_asset_id`), so the asset's own quote currency shows (an asset
 *   that's gone fills nothing, and the account's currency is used: the resolving copy refuses it).
 *   It must come back with its ID, priced by the market (the quote mode hydrated too: 3.13.1 reads
 *   the asset apart for each row, so the two copies can differ) and in INR: an asset re-quoted in
 *   another currency would have `import` create an FX asset, `ensure_fx_pairs`, before storing the
 *   trades;
 * - one cash row with a check-only record ID and a blank currency, which 3.13.1 fills with the
 *   account's own: it must be INR (`account-changed`), or `import` would create an FX asset for the
 *   account's new currency. Cash-only submissions are checked so too.
 * Every row's verdict must be clean and no field the add-on sent may come back changed (importPayload's
 * checks), but for the currencies left blank to be filled. The payload `import` gets is untouched.
 * 3.13.1's instrument keys are unique (idx_assets_instrument_key), so a correct plan resolves to its
 * own asset.
 */
async function expectCheckedAgain(host: HostPort, accountId: string, payload: readonly ImportRow[]): Promise<void> {
  if (!payload.length) return;
  const trades = payload.filter(isTrade);
  const resolving = trades.map(({ assetId: _a, ...rest }) => rest as ImportRow);
  const planned = trades.filter((t) => t.assetId !== undefined);
  const byAsset = planned.map((t, i) => ({ ...t, sourceRecordId: checkOnlyId(i), currency: "" }) as unknown as ImportRow);
  const cash = {
    accountId, activityType: "DEPOSIT", symbol: "", amount: "1", fee: "0", tax: "0", currency: "", date: payload[0].date, comment: "WealthSpectrum import",
    sourceRecordId: checkOnlyId(planned.length), isDraft: false, isValid: true,
  } as unknown as ImportRow;
  const sent = [...resolving, ...byAsset, cash];
  // A host error names rows by their record IDs (hashes): a by-ID copy's is its trade's, and the
  // cash row has none, only a fixed label.
  const origin = new Map<string, string | undefined>(byAsset.map((r, i) => [r.sourceRecordId, planned[i].sourceRecordId]));
  origin.set(cash.sourceRecordId, undefined);
  const told = (e: unknown): unknown => {
    const ids = e instanceof HostError ? e.where.recordIds : undefined;
    if (!(e instanceof HostError) || !ids || !ids.some((id) => origin.has(id))) return e;
    const recordIds = [...new Set(ids.flatMap((id) => (!origin.has(id) ? [id] : origin.get(id) === undefined ? [] : [origin.get(id)!])))];
    const cashRow = ids.some((id) => origin.has(id) && origin.get(id) === undefined);
    return new HostError(e.code, { ...e.where, recordIds, ...(cashRow ? { field: "final check cash row" } : {}) });
  };
  const checked = await call("activities.checkImport", () => host.checkImport(sent));
  let back: Map<string, CheckedRow>;
  try {
    back = cleanChecked(sent, checked);
  } catch (e) {
    throw told(e);
  }
  // A currency left blank is filled: compared as filled, so only the add-on's own fields count.
  const changed = sent.filter((r) => {
    const c = back.get(r.sourceRecordId)!;
    return changedFields(r.currency === ("" as never) ? { ...r, currency: c.currency as never } : r, c);
  }).map((r) => r.sourceRecordId);
  if (changed.length) throw told(new HostError("check-import-changed", { recordIds: changed }));
  const manual: string[] = [];
  const appeared: string[] = [];
  const other: string[] = [];
  const respelled: string[] = [];
  trades.forEach((own, i) => {
    const id = own.sourceRecordId;
    const c = back.get(resolving[i].sourceRecordId)!;
    const got = resolvedAsset(c.assetId);
    if (got !== undefined && c.quoteMode === "MANUAL") manual.push(id);
    else if (own.assetId === undefined) {
      if (got !== undefined) appeared.push(id);
      // Going out to a new asset: 3.13.1 makes it under its canonical identity (assets_model.rs,
      // canonicalize_market_identity: the symbol trimmed, a suffix of an INR venue stripped, in
      // capitals: identity.ts), which must be the confirmed listing, or the read-back couldn't match
      // its trades (a migrated `exind` would become `EXIND`). The confirmed MIC governs suffix parsing (§5).
      else if (createdSymbol(own.symbol, own.exchangeMic) !== own.symbol) respelled.push(id);
    } else if (got !== own.assetId || c.quoteMode !== "MARKET") other.push(id);
  });
  // The by-ID copy names the same asset, but 3.13.1 reads it apart (one call, two reads): its quote
  // mode must be MARKET too.
  planned.forEach((own, i) => {
    const c = back.get(byAsset[i].sourceRecordId)!;
    if (c.quoteMode === "MANUAL") manual.push(own.sourceRecordId);
    else if (c.quoteMode !== "MARKET" || c.currency !== INR) other.push(own.sourceRecordId);
  });
  if (manual.length) throw new HostError("asset-manual", { recordIds: [...new Set(manual)] });
  if (appeared.length) throw new HostError("asset-appeared", { recordIds: appeared });
  if (respelled.length) throw new HostError("listing-spelling", { recordIds: respelled });
  if (other.length) throw new HostError("check-import-asset", { recordIds: [...new Set(other)] });
  if (back.get(cash.sourceRecordId)!.currency !== INR) throw new HostError("account-changed", { field: "final check cash row" });
}

/**
 * Every concrete asset step 1 checked, and every one sent, re-read in the final guard: its owner and
 * its profile (quote mode and multiplier included). That is each listing's own asset (recorded, or
 * recovered from the stored trades, for the traded ISINs and for the owners of the stored trades'
 * assets), whether or not this submission sends a trade on it: a recovery that sends only a cash row
 * still rests on them.
 */
function concreteAssets(payload: readonly ImportRow[], analysis: DropAnalysis, listings: Readonly<Record<string, StoredListing>>): [string, { isin: string; rows: string[] }][] {
  const byAsset = new Map<string, { isin: string; rows: string[] }>();
  for (const [isin, l] of Object.entries(listings)) if (l.assetId !== undefined) byAsset.set(l.assetId, { isin, rows: [] });
  for (const r of payload) {
    if (!isTrade(r) || r.assetId === undefined) continue;
    const isin = analysis.isinOf[r.sourceRecordId];
    const e = byAsset.get(r.assetId) ?? { isin, rows: [] };
    e.rows.push(r.sourceRecordId);
    byAsset.set(r.assetId, e);
  }
  return [...byAsset].sort(([a], [b]) => (a < b ? -1 : 1));
}

/** Each concrete asset's owner: none, or its ISIN. */
async function expectAssetOwners(host: HostPort, all: readonly [string, { isin: string; rows: string[] }][]): Promise<void> {
  for (const [assetId, { isin, rows }] of all) {
    const owner = await assetOwner(host, assetId);
    if (owner !== undefined && owner !== isin) throw new HostError("check-import-asset", { recordIds: rows });
  }
}

/** Each concrete asset's profile: still the listing, its multiplier 1, priced by the market. */
async function expectAssetProfiles(
  host: HostPort, all: readonly [string, { isin: string; rows: string[] }][], listings: Readonly<Record<string, StoredListing>>,
): Promise<void> {
  for (const [assetId, { isin, rows }] of all) {
    const listing = listings[isin];
    const issue = listing ? await assetIssue(host, assetId, listing) : "missing";
    if (issue === "manual") throw new HostError("asset-manual", { recordIds: rows });
    if (issue) throw new HostError("check-import-asset", { recordIds: rows });
  }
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
async function expectRecord(host: HostPort, accountId: string, run: Run, fixAlreadyChecked = false): Promise<void> {
  if (!fixAlreadyChecked) await expectRepair(host, accountId, run.fixText);
  if ((await readRecordText(host, accountId, run.session)) !== run.expected) throw new HostError("record-changed");
}

async function expectRepair(host: HostPort, accountId: string, expected: unknown): Promise<void> {
  const fix = await readListingFix(host);
  if ((fix?.text ?? null) !== expected) {
    const outside = fix?.plan.deleting && !fix.plan.accounts.some(({ id }) => id === accountId);
    throw new HostError(outside ? "fix-deleting" : "fixing-listing");
  }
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

/** The account re-read: listed, and its C3 facts what step 1 saw (findAccount returns only well-formed accounts). */
async function expectAccount(host: HostPort, accountId: string, facts: AccountFacts): Promise<void> {
  const account = await findAccount(host, accountId);
  if (canonical(accountFacts(account, facts.foreignActivities)) !== canonical(facts)) throw new HostError("account-changed");
}

/**
 * Every storage key step 1 read, but the account record (expectRecord's), re-read: each must be what
 * it was. A change names the repair, the client's choice, the salt or a committed interval, or a listing.
 */
async function expectReads(host: HostPort, accountId: string, fresh: Evaluation): Promise<void> {
  for (const [key, value] of fresh.reads) {
    if (key === accountKey(accountId)) continue;
    if (key === FIX_LISTING_KEY) {
      await expectRepair(host, accountId, value);
      continue;
    }
    if ((await storageRead(host, key)) === value) continue;
    throw new HostError(key.startsWith(clientKey("")) ? "choice-changed" : key === SALT_KEY || key.startsWith("interval:") ? "storage-changed" : "listing-changed");
  }
}

/** The account's activities re-read: no other row than step 1 saw (a manual activity, an edit, another tab's import). */
async function expectActivities(host: HostPort, accountId: string, fresh: Evaluation): Promise<void> {
  const now = normaliseActivities(await listActivitiesOf(host, accountId), accountId, fresh.built.timezone);
  if (now.foreign !== (fresh.facts?.foreignActivities ?? 0) || canonical(now.activities) !== canonical(fresh.stored.activities)) {
    throw new HostError("activities-changed");
  }
}

/**
 * The batch's asset bindings with the mark (spec §7.2): the earlier attempts' and, per ISIN, the
 * asset its trades now go out with explicitly. verifyAssets has refused a payload that disagrees
 * with a binding already made; a guard repeats it.
 */
function withBindings(earlier: Readonly<Record<string, string>> | undefined, payload: readonly ImportRow[], analysis: DropAnalysis): { assets?: Record<string, string> } {
  const bindings: Record<string, string> = { ...(earlier ?? {}) };
  for (const r of payload) {
    if (!isTrade(r) || r.assetId === undefined) continue;
    const isin = analysis.isinOf[r.sourceRecordId];
    if (isin === undefined || (bindings[isin] !== undefined && bindings[isin] !== r.assetId)) throw new HostError("asset-binding", { recordIds: [r.sourceRecordId] });
    bindings[isin] = r.assetId;
  }
  return Object.keys(bindings).length ? { assets: bindings } : {};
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
 * 3.13.1's `import` keeps one asset spec per key before it finds or makes the assets
 * (activities_service.rs, the spec dedupe after build_asset_spec): a trade's key is the asset ID it
 * goes with, or else the instrument key of the asset it would make (AssetSpec::instrument_key,
 * `{TYPE}:{SYMBOL}@{MIC}`, the symbol as the check reads it, in capitals; the MIC in capitals). Two
 * securities whose trades share a key land on one asset: an existing asset whose ID is another
 * security's new instrument key. Refused before the mark, naming every trade of the shared key.
 */
function expectOwnPreparationKeys(payload: readonly ImportRow[], analysis: DropAnalysis): void {
  const byKey = new Map<string, { isins: Set<string>; ids: string[] }>();
  for (const r of payload) {
    if (!isTrade(r)) continue;
    const key = r.assetId ?? `${r.instrumentType}:${checkedSymbol(r.symbol ?? "", r.exchangeMic ?? undefined).toUpperCase()}@${(r.exchangeMic ?? "").trim().toUpperCase()}`;
    const entry = byKey.get(key) ?? { isins: new Set<string>(), ids: [] };
    entry.isins.add(analysis.isinOf[r.sourceRecordId] ?? "");
    entry.ids.push(r.sourceRecordId);
    byKey.set(key, entry);
  }
  const shared = [...byKey.values()].filter((e) => e.isins.size > 1).flatMap((e) => e.ids);
  if (shared.length) throw new HostError("asset-key-shared", { recordIds: shared.sort() });
}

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
  const back = cleanChecked(sent, checked);
  const changed = sent.filter((r) => changedFields(r, back.get(r.sourceRecordId)!)).map((r) => r.sourceRecordId);
  if (changed.length) throw new HostError("check-import-changed", { recordIds: changed });
  return sent.map((own) => {
    const resolved = resolvedAsset(back.get(own.sourceRecordId)!.assetId);
    return isTrade(own) && own.assetId === undefined && resolved !== undefined ? { ...own, assetId: resolved } : { ...own };
  });
}

/** A returned asset ID that resolves the row: text, not empty (an empty one is none). */
const resolvedAsset = (id: unknown): string | undefined => (typeof id === "string" && id !== "" ? id : undefined);

/**
 * `checkImport`'s rows by record ID, once its reply is exactly the record IDs sent (none missing, none
 * that wasn't sent, none twice) and every verdict is clean: valid, no error, verdict fields of the
 * shapes 3.13.1 returns, a resolved asset ID absent, empty or text, and no duplicate marker.
 */
function cleanChecked(sent: readonly ImportRow[], checked: unknown): Map<string, CheckedRow> {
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
  return back;
}

/**
 * Before `import` (spec §5): each traded ISIN's rows to send, and its trades in this plan already
 * stored, must be on one asset, or all unresolved (a new asset `import` creates); no asset may be
 * under two ISINs, counting every listing's own asset (recorded, or recovered for this drop) as its
 * ISIN's claim; and every concrete asset sent, a mapping's own included, is re-read right after
 * `checkImport`: still the confirmed listing (Wealthfolio 3.13.1 resolves an equity by its instrument
 * key whatever its quote currency), its multiplier 1, priced by the market, and no other ISIN's. An
 * ISIN an earlier attempt of this batch bound to an asset goes out with exactly that one.
 */
/** A trade going out without an asset (a new one `import` creates): a value no asset ID can equal. */
const NEW: unique symbol = Symbol("a new asset");

async function verifyAssets(
  host: HostPort, analysis: DropAnalysis, listings: Readonly<Record<string, StoredListing>>, stored: readonly { recordId: string; assetId?: string }[],
  payload: readonly ImportRow[], bindings: Readonly<Record<string, string>> | undefined,
): Promise<void> {
  const perIsin = new Map<string, { ids: Set<string | typeof NEW>; rows: string[] }>();
  const add = (isin: string, id: string | typeof NEW, recordId: string) => {
    const e = perIsin.get(isin) ?? { ids: new Set<string | typeof NEW>(), rows: [] };
    e.ids.add(id);
    e.rows.push(recordId);
    perIsin.set(isin, e);
  };
  for (const row of payload) {
    if (!isTrade(row)) continue;
    const isin = analysis.isinOf[row.sourceRecordId];
    // (Equivalent mutant, step 7 sweeps P47: the core builds `isinOf` from every planned trade, and
    // the payload's rows are planned rows; this repeats that invariant.)
    if (isin === undefined) throw new HostError("check-import-asset", { recordIds: [row.sourceRecordId] });
    add(isin, row.assetId ?? NEW, row.sourceRecordId);
  }
  // The ISIN's trades already stored count too. (Equivalent mutant, step 7 sweeps P48: step 1
  // refuses a stored trade without a usable asset (`asset-unbound`) and one of an ISIN's trades on
  // two assets (`asset-ambiguous`), and builds the plan with the asset its stored trades agree on,
  // so a stored trade here is on the asset its ISIN's rows go out with; this repeats that.)
  const storedById = new Map(stored.map((a) => [a.recordId, a]));
  for (const [recordId, isin] of Object.entries(analysis.isinOf)) {
    const s = storedById.get(recordId);
    if (s && perIsin.has(isin)) add(isin, s.assetId ?? NEW, recordId);
  }
  // No asset under two ISINs: every listing's own asset claims it for its ISIN first (an ISIN whose
  // trades are all stored sends nothing, yet its asset is its own), then each ISIN's rows.
  const claimedBy = new Map<string, string>();
  for (const [isin, l] of Object.entries(listings).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (l.assetId === undefined) continue;
    const other = claimedBy.get(l.assetId);
    if (other !== undefined && other !== isin) throw new HostError("check-import-asset", { recordIds: perIsin.get(isin)?.rows ?? [] });
    claimedBy.set(l.assetId, isin);
  }
  for (const [isin, { ids, rows }] of [...perIsin].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const id of ids) {
      if (id === NEW) continue;
      const other = claimedBy.get(id);
      if (other !== undefined && other !== isin) throw new HostError("check-import-asset", { recordIds: [...(perIsin.get(other)?.rows ?? []), ...rows] });
      claimedBy.set(id, isin);
    }
  }
  for (const [isin, { ids, rows }] of [...perIsin].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const listing = listings[isin];
    if (!listing || ids.size !== 1) throw new HostError("check-import-asset", { recordIds: rows });
    const id = [...ids][0];
    const bound = bindings?.[isin];
    // (Equivalent mutant, step 7 round 4 sweep X18: step 1 plans a bound ISIN's rows with its binding,
    // and checkImport changing a sent asset is `check-import-changed`; this repeats that.)
    if (bound !== undefined && id !== bound) throw new HostError("check-import-asset", { recordIds: rows });
    if (id === NEW) continue;
    if (!validAssetId(id)) throw new HostError("check-import-asset", { recordIds: rows });
    const issue = await assetIssue(host, id, listing);
    if (issue === "manual") throw new HostError("asset-manual", { recordIds: rows });
    if (issue) throw new HostError("check-import-asset", { recordIds: rows });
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
 * A cash row's currency: its instrument's, or its local currency when it has no instrument (absent
 * or null) or the instrument's currency is absent, null or empty; undefined (refused) for an
 * instrument or a currency of another type.
 */
function cashCurrency(h: Record<string, unknown>): unknown {
  const instrument = h.instrument;
  if (instrument === undefined || instrument === null) return h.localCurrency;
  if (!isObject(instrument)) return undefined;
  const own = instrument.currency;
  if (own === undefined || own === null || own === "") return h.localCurrency;
  return typeof own === "string" ? own : undefined;
}

/**
 * Whether `getHoldings` shows the replay: INR cash (an absent cash row is 0; a cash row's currency is
 * cashCurrency's), and per asset the quantity and cost basis, each within ₹0.0001; a position of
 * exactly zero is closed and skipped, and every other position must be expected and carry a cost
 * basis.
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
      if (cashCurrency(h) !== INR) return false;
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
  /** Completion events so far. */
  completions = 0;
  private waiters = new Set<() => void>();
  private failures = new Set<() => void>();
  readonly complete = () => {
    this.completions += 1;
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
 * read and every pause races the two-minute deadline, on the monotonic clock, and the error event;
 * when something else wins, its timers and waiters are cancelled and a read still in flight is left
 * to finish, its late reply ignored (Wealthfolio's bridge can't cancel a call): a reply after the
 * deadline isn't accepted, nor one read while an error event came in (it can arrive after the read
 * settles and before this resumes). A `getHoldings` that fails (pending, or not available yet) is
 * read again.
 */
async function waitForHoldings(deps: HostDeps, accountId: string, expected: ExpectedHoldings, recalc: Recalculation, baseline: number): Promise<void> {
  const { host, clock } = deps;
  const deadline = clock.monotonic() + HOLDINGS_TIMEOUT_MS;
  /** When a matching read was first seen, with no completion event since `import` before it. */
  let matchedAt: number | undefined;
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
          // A read begun after a completion event that came after this run's `import` reads what
          // that recalculation left: it decides. Without one, 3.13.1 may still return its last
          // calculated holdings while a recalculation is pending (they can match when the drop
          // changes no compared value, §6), so a match counts once a read a poll later matches too.
          const fresh = recalc.completions > baseline;
          const startedAt = clock.monotonic();
          const read = host.holdings(accountId).then((h) => ({ holdings: h as unknown }), () => ({ holdings: undefined as unknown }));
          const first = await Promise.race([read, clock.sleep(left(), timer.signal).then(() => "deadline" as const), failed]);
          if (first === "error" || recalc.failed) throw new HostError("recalculation-error");
          if (first === "deadline" || left() < 0) throw new HostError("holdings-timeout");
          if (first.holdings !== undefined && holdingsMatch(first.holdings, expected)) {
            // Without a fresh event, a second match counts only if its read began a full poll after
            // the first match was seen (a reply that merely arrives late proves nothing). The first
            // match is kept: events that only wake reads, a second apart, would otherwise move it on
            // for ever.
            if (fresh || (matchedAt !== undefined && startedAt - matchedAt >= HOLDINGS_POLL_MS)) return;
            matchedAt ??= clock.monotonic();
          } else matchedAt = undefined;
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
        // (Equivalent mutant, step 7 round 3 sweep R24: the Recalculation is this run's own and is
        // dropped with it, and a waiter only resolves a promise nothing awaits once this pause ends;
        // this repeats that nothing reads it after the run.)
        woken.cancel();
      }
    }
  } finally {
    failure.cancel();
  }
}
