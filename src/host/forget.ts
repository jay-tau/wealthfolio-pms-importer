// "Forget this account" (spec §7.3), and the release of an unfinished import that wrote nothing,
// under the account's lock (the import's), held to the end.
//
// Forget:
// 1. Read the record and note its generation; confirm the account has no add-on activities left.
//    3.13.1 doesn't list an archived account's activities, so absence can only be shown for an
//    account Wealthfolio lists, active and not archived, before and after the activities are read
//    (archiving it in between would hide them); otherwise Forget refuses and the screen says to
//    unarchive it (or make it active) first. A result that isn't a list of activity objects is a
//    host error, never "none left". A batch marked submitted less than IMPORT_SETTLED_MS ago may
//    still land its rows (protocol.ts), so Forget waits for it.
// 2. Write the record with `forgetting: true`.
// 3. Delete `interval:<accountId>:<generation>:<date>` for each date in the record's `intervalDates`,
//    under the record's own generation (deleting a key never written is harmless).
// 4. Delete the `account:` record last.
//
// Before each write or delete the record is re-read: if it's gone, or has another generation than the
// one noted (a new import's fresh record), Forget stops without deleting anything more. Storage has no
// compare-and-swap, so between that re-read and the write right after it a change can't be seen; the
// account's lock keeps every writer in this add-on out of that one call. Interrupted with the record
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
// step after a re-read showing the record unchanged, so a crash at any call leaves a record the next
// release finishes from: the batch's interval keys (its dates after `to`, which a crash between
// step 4's key writes and its record write can leave) are deleted while the record still names
// them; then the record is written without the batch and without those dates in one write (or,
// before the first checkpoint, deleted: nothing was committed).

import { type AccountRecord, accountKey, digestOf, intervalKey } from "../core/index.ts";
import { listActivitiesOf, readAccounts, validAccountId } from "./accounts.ts";
import type { HostDeps } from "./deps.ts";
import { HostError, asHostError } from "./errors.ts";
import { IMPORT_SETTLED_MS } from "./evaluate.ts";
import { accountLockKey } from "./lock.ts";
import { isAddonRow, normaliseActivities } from "./normalise.ts";
import type { HostPort } from "./port.ts";
import { type RecordRead, readRecord, storageDelete, writeRecord } from "./storage.ts";

export type ForgetOutcome =
  | { kind: "forgotten" }
  /** No record: nothing to forget. */
  | { kind: "nothing" }
  /** The account still has add-on activities: delete them in Wealthfolio first. */
  | { kind: "activities-remain"; count: number }
  /** Wealthfolio doesn't list the account as active and not archived, so its activities can't be shown to be gone. */
  | { kind: "account-hidden" }
  /** An import was handed to Wealthfolio less than ten minutes ago and may still land: try again after `until` (epoch ms). */
  | { kind: "import-pending"; until: number }
  /** The record went away, or a new one replaced it, while Forget ran: it stopped there. */
  | { kind: "stopped"; reason: "record-gone" | "generation-changed" }
  | { kind: "failed"; error: HostError };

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

export function forgetAccount(deps: HostDeps, accountId: string): Promise<ForgetOutcome> {
  return deps.locks.run(accountLockKey(accountId), async () => {
    try {
      return await forget(deps, accountId);
    } catch (e) {
      return { kind: "failed", error: asHostError(e, "forget") };
    }
  });
}

async function forget(deps: HostDeps, accountId: string): Promise<ForgetOutcome> {
  const { host } = deps;
  if (!validAccountId(accountId)) throw new HostError("account-malformed", { field: "id" });
  const first = await readRecord(host, accountId);
  if (first.kind === "none") return { kind: "nothing" };
  const rows = await visibleActivities(host, accountId);
  if (!rows) return { kind: "account-hidden" };
  const left = rows.filter(isAddonRow).length;
  if (left > 0) return { kind: "activities-remain", count: left };
  const mark = first.kind === "ok" ? first.record.batch?.submittedAt : undefined;
  if (mark !== undefined && deps.clock.now() < mark + IMPORT_SETTLED_MS) return { kind: "import-pending", until: mark + IMPORT_SETTLED_MS };
  if (first.kind === "unreadable") {
    const again = await readRecord(host, accountId);
    if (again.kind === "none") return { kind: "stopped", reason: "record-gone" };
    if (again.kind !== "unreadable" || again.text !== first.text) return { kind: "stopped", reason: "generation-changed" };
    await storageDelete(host, accountKey(accountId));
    return { kind: "forgotten" };
  }
  const generation = first.record.generation;
  /** The record re-read before a write or delete: stop unless it's still this generation's. */
  const still = async (): Promise<ForgetOutcome | AccountRecord> => {
    const now: RecordRead = await readRecord(host, accountId);
    if (now.kind === "none") return { kind: "stopped", reason: "record-gone" };
    if (now.kind !== "ok" || now.record.generation !== generation) return { kind: "stopped", reason: "generation-changed" };
    return now.record;
  };
  const before = await still();
  if (!("generation" in before)) return before;
  const forgetting: AccountRecord = { ...before, forgetting: true };
  await writeRecord(host, accountId, forgetting);
  for (const date of forgetting.intervalDates) {
    const current = await still();
    if (!("generation" in current)) return current;
    await storageDelete(host, intervalKey(accountId, generation, date));
  }
  const last = await still();
  if (!("generation" in last)) return last;
  await storageDelete(host, accountKey(accountId));
  return { kind: "forgotten" };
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
  const first = await readRecord(host, accountId);
  if (first.kind !== "ok" || !first.record.batch || first.record.forgetting) return { kind: "nothing" };
  const record = first.record;
  if (record.batch!.submittedAt !== undefined) return { kind: "submitted" };
  const raw = await visibleActivities(host, accountId);
  if (!raw) return { kind: "account-hidden" };
  const rows = normaliseActivities(raw, accountId, record.timezone).activities;
  const to = record.to;
  const written = rows.filter((a) => to === null || a.localDate > to).length;
  if (written > 0) return { kind: "rows-written", count: written };
  if (digestOf(rows, to) !== record.digest) return { kind: "history-changed" };
  /** The record re-read before each write or delete: still exactly the one released. */
  const unchanged = async () => {
    const again = await readRecord(host, accountId);
    return again.kind === "ok" && again.text === first.text;
  };
  const uncommitted = record.intervalDates.filter((d) => to === null || d > to);
  for (const date of uncommitted) {
    if (!(await unchanged())) return { kind: "stopped" };
    await storageDelete(host, intervalKey(accountId, record.generation, date));
  }
  if (!(await unchanged())) return { kind: "stopped" };
  // Before the first checkpoint nothing was committed: the record goes, and the next drop is a
  // first import with a new generation. Otherwise the record stays, without the batch or its dates.
  if (to === null) await storageDelete(host, accountKey(accountId));
  else {
    const { batch: _, ...rest } = record;
    await writeRecord(host, accountId, { ...rest, intervalDates: record.intervalDates.filter((d) => d <= to) });
  }
  return { kind: "released" };
}
