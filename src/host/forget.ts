// "Forget this account" (spec §7.3), under the account's lock (the import's), held to the end.
//
// 1. Read the record and note its generation; confirm the account has no add-on activities left.
// 2. Write the record with `forgetting: true`.
// 3. Delete `interval:<accountId>:<generation>:<date>` for each date in the record's `intervalDates`,
//    under the record's own generation (deleting a key never written is harmless).
// 4. Delete the `account:` record last.
//
// Before each write or delete the record is re-read: if it's gone, or has another generation than the
// one noted (a new import's fresh record), Forget stops without deleting anything more. Interrupted
// with the record still there (`forgetting` set), drops are refused until Forget is pressed again,
// which repeats the deletions from the same `intervalDates` and finishes. Interrupted after the
// record's deletion, the old generation's keys are never read again.
//
// A stored record this add-on can't read (spec §7.2: not one it wrote) has no generation or dates to
// name, so Forget can only delete the record itself, once no add-on activity is left and the record
// still reads as the same text; any keys it named stay, unread, since a new record gets a new
// generation.

import { type AccountRecord, accountKey, intervalKey } from "../core/index.ts";
import { addonRowCount, listActivitiesOf } from "./accounts.ts";
import type { HostDeps } from "./deps.ts";
import { type HostError, asHostError } from "./errors.ts";
import { accountLockKey } from "./lock.ts";
import { type RecordRead, readRecord, storageDelete, writeRecord } from "./storage.ts";

export type ForgetOutcome =
  | { kind: "forgotten" }
  /** No record: nothing to forget. */
  | { kind: "nothing" }
  /** The account still has add-on activities: delete them in Wealthfolio first. */
  | { kind: "activities-remain"; count: number }
  /** The record went away, or a new one replaced it, while Forget ran: it stopped there. */
  | { kind: "stopped"; reason: "record-gone" | "generation-changed" }
  | { kind: "failed"; error: HostError };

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
  const first = await readRecord(host, accountId);
  if (first.kind === "none") return { kind: "nothing" };
  const left = addonRowCount(await listActivitiesOf(host, accountId));
  if (left > 0) return { kind: "activities-remain", count: left };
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
