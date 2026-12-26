// "Forget this account" (spec §7.3), and the release of an unfinished import that wrote nothing,
// under the account's lock (the import's), held to the end.
//
// Forget:
// 1. Read the record and note its generation; confirm the account has no add-on activities left.
//    3.14.0 doesn't list an archived account's activities, so absence can only be shown for an
//    account Wealthfolio lists, active and not archived, before and after the activities are read
//    (archiving it in between would hide them); otherwise Forget refuses and the screen says to
//    unarchive it (or make it active) first. A result that isn't a list of activity objects is a
//    host error, never "none left". A submission that never settled may still land its rows
//    (protocol.ts), so Forget waits first, as a recovery does (PendingHolds: ten minutes after the
//    mark, and ten on this session's monotonic clock since it was first seen), before it reads them.
// 2. Write the record with `forgetting: true`.
// 3. Delete `interval:<accountId>:<generation>:<date>` for each date in the record's `intervalDates`,
//    under the record's own generation (deleting a key never written is harmless).
// 4. Delete the `account:` record last.
//
// Before each write or delete, as one validation group (spec §7.2's tab rule), step 1's proof is
// made again (the account visible, no add-on activity left), then the record is re-read: before the
// `forgetting` write it must be exactly the text whose activities were seen gone, and before each
// delete exactly the `forgetting` text written; anything else (gone, a new import's record, another
// tab's mark, a hidden account, an activity back) stops Forget without deleting anything more.
// Storage has no compare-and-swap, so a change inside the group, after the read of what it changes,
// can't be seen. Interrupted with the record
// still there (`forgetting` set), drops are refused until Forget is pressed again, which repeats the
// deletions from the same `intervalDates` and finishes. Interrupted after the record's deletion, the
// old generation's keys are never read again.
//
// A stored record this add-on can't read (spec §7.2: not one it wrote, or not in a state it writes)
// has no generation or dates to trust, so Forget can only delete the record itself, once no add-on
// activity is left and the record still reads as the same text; any keys it named stay, unread, since
// a new record gets a new generation.
//
// Releasing a batch (spec §5, §7.2): a listing named by an open batch's plan hash can't change. A
// batch that provably wrote nothing can be released: never handed to `import` (no submitted mark:
// once it was, rows may still land, and only the same drop recovers it); the account listed, active
// and not archived before and after its activities are read; no add-on row dated after the record's
// `to` (none at all before the first checkpoint); and the committed rows still giving the record's
// digest (a batch row moved onto a committed date doesn't read as "nothing written"). Then, each
// step after that proof again and a re-read showing the record unchanged (one validation group), so
// a crash at any call leaves a record the next
// release finishes from: the batch's interval keys (its dates after `to`, which a crash between
// step 4's key writes and its record write can leave) are deleted while the record still names
// them; then the record is written without the batch and without those dates in one write (or,
// before the first checkpoint, deleted: nothing was committed).

import { accountKey, digestOf, intervalKey, serializeRecord } from "../core/index.ts";
import { listActivitiesOf, readAccounts, validAccountId } from "./accounts.ts";
import type { HostDeps } from "./deps.ts";
import { HostError, asHostError } from "./errors.ts";
import { PendingHolds } from "./deps.ts";
import { accountLockKey } from "./lock.ts";
import { isAddonRow, normaliseActivities } from "./normalise.ts";
import type { HostPort } from "./port.ts";
import { groupStarts } from "./probe.ts";
import { type RecordRead, readRecord, readRecordText, storageDelete, storageWrite, writeRecord } from "./storage.ts";

export type ForgetOutcome =
  | { kind: "forgotten" }
  /** No record: nothing to forget. */
  | { kind: "nothing" }
  /** The account still has add-on activities: delete them in Wealthfolio first. */
  | { kind: "activities-remain"; count: number }
  /** Wealthfolio doesn't list the account as active and not archived, so its activities can't be shown to be gone. */
  | { kind: "account-hidden" }
  /**
   * An import was handed to Wealthfolio and may still land: try again in `waitMs` (ten minutes of
   * wall-clock time after its mark, and ten on this session's monotonic clock since it was first
   * seen; a reload starts that again). `unreadable`: the record can't be read, so whether it was
   * handed over can't be known, and it waits the session's ten minutes from its first sight.
   */
  | { kind: "import-pending"; waitMs: number; unreadable?: true }
  /** The record went away, or changed (another tab, a new import), while Forget ran: it stopped there. */
  | { kind: "stopped"; reason: "record-gone" | "record-changed" | "open-batch" }
  | { kind: "failed"; error: HostError; recordState?: "gone" | "unknown" };

/** Whether the account's activities can be listed in full: Wealthfolio lists it, active and not archived. */
async function visible(host: HostPort, accountId: string): Promise<boolean> {
  const account = (await readAccounts(host)).accounts.find((a) => a.id === accountId);
  return account !== undefined && account.isActive === true && account.isArchived === false;
}

/**
 * The account's activities, when they can be shown in full: read between two visibility checks, so
 * an account archived while they're read can't pass as one with nothing left. Undefined when hidden.
 */
async function visibleActivities(host: HostPort, accountId: string): Promise<unknown[] | undefined> {
  if (!(await visible(host, accountId))) return undefined;
  const rows = await listActivitiesOf(host, accountId);
  return (await visible(host, accountId)) ? rows : undefined;
}

/** `expected`: the record the caller approved, as it read it; any other stops it before anything is written. */
export function forgetAccount(deps: HostDeps, accountId: string, { refuseBatch = false, expected }: { refuseBatch?: boolean; expected?: RecordRead } = {}): Promise<ForgetOutcome> {
  return deps.locks.run(accountLockKey(accountId), async () => {
    try {
      return await forget(deps, accountId, refuseBatch, expected);
    } catch (e) {
      return { kind: "failed", error: asHostError(e, "forget") };
    }
  });
}

/** How long an import into the account may still land, by its record: Forget waits for that first. */
export function mayStillLand(deps: HostDeps, accountId: string, first: RecordRead): ForgetOutcome | undefined {
  const batch = first.kind === "ok" ? first.record.batch : undefined;
  if (batch?.submittedAt !== undefined && batch.submissionId !== undefined && batch.settled !== true) {
    const wait = deps.holds.remaining(PendingHolds.key(accountId, batch.submissionId), batch.submittedAt, deps.clock);
    if (wait !== undefined) return { kind: "import-pending", waitMs: wait };
  }
  // A record the add-on can't read may hold a submission it can't see (a marked record reformatted,
  // say): it waits the full ten minutes, on this session's monotonic clock, from the session's first
  // sight of that text (spec §7.3).
  if (first.kind === "unreadable") {
    const wait = deps.holds.remaining(PendingHolds.unreadableKey(accountId, first.text), Number.NEGATIVE_INFINITY, deps.clock);
    if (wait !== undefined) return { kind: "import-pending", waitMs: wait, unreadable: true };
  }
  return undefined;
}

async function forget(deps: HostDeps, accountId: string, refuseBatch: boolean, expected: RecordRead | undefined): Promise<ForgetOutcome> {
  const { host } = deps;
  if (!validAccountId(accountId)) throw new HostError("account-malformed", { field: "id" });
  const first = await readRecord(host, accountId, deps);
  if (first.kind === "none") return { kind: "nothing" };
  if (expected && JSON.stringify(first) !== JSON.stringify(expected)) return { kind: "stopped", reason: "record-changed" };
  // The hold first: the activities that prove nothing is left are read only once an unsettled
  // submission's hold has expired (a snapshot taken before that could miss rows still to land; the
  // hold assumes its writes are done by then, spec §7.2).
  if (refuseBatch && first.kind === "ok" && first.record.batch) return { kind: "stopped", reason: "open-batch" };
  const pending = mayStillLand(deps, accountId, first);
  if (pending) return pending;
  /**
   * The tab rule (spec §7.2), as one validation group right before each write or delete: what
   * Forget rests on shown again (the account listed, active and not archived before and after its
   * activities are read, and no add-on activity left), then the record re-read, which must be
   * exactly `text`.
   */
  const ready = async (text: string): Promise<ForgetOutcome | undefined> => {
    groupStarts("forget");
    const rows = await visibleActivities(host, accountId);
    if (!rows) return { kind: "account-hidden" };
    const left = rows.filter(isAddonRow).length;
    if (left > 0) return { kind: "activities-remain", count: left };
    const now = await readRecordText(host, accountId, deps);
    if (now === null) return { kind: "stopped", reason: "record-gone" };
    return now === text ? undefined : { kind: "stopped", reason: "record-changed" };
  };
  const deleteRecord = async (): Promise<ForgetOutcome> => {
    try {
      await storageDelete(host, accountKey(accountId));
      return { kind: "forgotten" };
    } catch (e) {
      const error = asHostError(e, "forget");
      const record = await readRecordText(host, accountId, deps).catch(() => undefined);
      if (record === null) return { kind: "failed", error, recordState: "gone" };
      if (record === undefined) return { kind: "failed", error, recordState: "unknown" };
      return { kind: "failed", error };
    }
  };
  if (first.kind === "unreadable") {
    const stop = await ready(first.text);
    if (stop) return stop;
    return deleteRecord();
  }
  // Exactly the record whose activities were seen gone: another tab marking its batch submitted
  // since (its rows may land) stops Forget here.
  const before = await ready(first.text);
  if (before) return before;
  const forgetting = serializeRecord({ ...first.record, forgetting: true });
  await storageWrite(host, accountKey(accountId), forgetting);
  for (const date of first.record.intervalDates) {
    const stop = await ready(forgetting);
    if (stop) return stop;
    await storageDelete(host, intervalKey(accountId, first.record.generation, date));
  }
  const last = await ready(forgetting);
  if (last) return last;
  return deleteRecord();
}

export type ReleaseOutcome =
  | { kind: "released" }
  /** No open batch (or no record) to release. */
  | { kind: "nothing" }
  /** The batch was handed to `import`: rows may land, so only dropping the same files again recovers it. */
  | { kind: "submitted" }
  /** The batch wrote rows (an add-on row after the record's `to`): drop its files again, or Forget the account. */
  | { kind: "rows-written"; count: number }
  /** The committed rows no longer give the record's digest: what the batch did can't be shown. */
  | { kind: "history-changed" }
  | { kind: "account-hidden" }
  | { kind: "stopped" }
  | { kind: "failed"; error: HostError };

/** Releases an open batch that provably wrote nothing (spec §5, §7.2), under the account's lock. */
export function releaseBatch(deps: HostDeps, accountId: string): Promise<ReleaseOutcome> {
  return deps.locks.run(accountLockKey(accountId), async () => {
    try {
      return await release(deps, accountId);
    } catch (e) {
      return { kind: "failed", error: asHostError(e, "release") };
    }
  });
}

async function release(deps: HostDeps, accountId: string): Promise<ReleaseOutcome> {
  const { host } = deps;
  if (!validAccountId(accountId)) throw new HostError("account-malformed", { field: "id" });
  const first = await readRecord(host, accountId, deps);
  if (first.kind !== "ok" || !first.record.batch || first.record.forgetting) return { kind: "nothing" };
  const record = first.record;
  if (record.batch!.submittedAt !== undefined) return { kind: "submitted" };
  const to = record.to;
  /**
   * The tab rule (spec §7.2), as one validation group right before each write or delete: that the
   * batch wrote nothing shown again (the account listed, active and not archived before and after
   * its activities are read, no add-on row after `to`, the committed rows still giving the
   * record's digest), then the record re-read, still exactly the one released.
   */
  const ready = async (): Promise<ReleaseOutcome | undefined> => {
    groupStarts("release");
    const raw = await visibleActivities(host, accountId);
    if (!raw) return { kind: "account-hidden" };
    const rows = normaliseActivities(raw, accountId, record.timezone).activities;
    const written = rows.filter((a) => to === null || a.localDate > to).length;
    if (written > 0) return { kind: "rows-written", count: written };
    if (digestOf(rows, to) !== record.digest) return { kind: "history-changed" };
    const again = await readRecord(host, accountId, deps);
    return again.kind === "ok" && again.text === first.text ? undefined : { kind: "stopped" };
  };
  const uncommitted = record.intervalDates.filter((d) => to === null || d > to);
  for (const date of uncommitted) {
    const stop = await ready();
    if (stop) return stop;
    await storageDelete(host, intervalKey(accountId, record.generation, date));
  }
  const stop = await ready();
  if (stop) return stop;
  // Before the first checkpoint nothing was committed: the record goes, and the next drop is a
  // first import with a new generation. Otherwise the record stays, without the batch or its dates.
  if (to === null) await storageDelete(host, accountKey(accountId));
  else {
    const { batch: _, ...rest } = record;
    await writeRecord(host, accountId, { ...rest, intervalDates: record.intervalDates.filter((d) => d <= to) });
  }
  return { kind: "released" };
}
