import { isDeepStrictEqual } from "node:util";
import { ADDON_ID, accountKey, digestOf, fingerprintOf, intervalKey, parseRecord, serializeRecord, type AccountRecord } from "../src/core/index.ts";
import { SALT_KEY, clientKey, normaliseActivities, reachableRecord } from "../src/host/index.ts";
import { isSalt } from "../src/host/storage.ts";

type Query = (sql: string, ...params: string[]) => Record<string, unknown>[];

export function checkpointOf(record: AccountRecord, readInterval: (date: string) => unknown) {
  return {
    to: record.to, timezone: record.timezone, batch: Boolean(record.batch), forgetting: Boolean(record.forgetting),
    intervals: record.intervalDates.map((date) => [date, readInterval(date)]),
  };
}

export function proofAccounts(query: Query) {
  const pms = new Set(query("SELECT id FROM accounts WHERE name = 'PMS'").map(({ id }) => id));
  const read = (key: string) => query("SELECT value FROM addon_storage WHERE addon_id = ? AND key = ?", ADDON_ID, key)[0]?.value;
  const salt = read(SALT_KEY);
  const locate = (clientCode: string) => {
    if (!isSalt(salt)) return;
    const fingerprint = fingerprintOf(salt, clientCode);
    const id = read(clientKey(fingerprint));
    if (typeof id === "string" && pms.has(id)) return { id, fingerprint };
  };
  const matches = (clientCode: string, want: ReturnType<typeof checkpointOf> | undefined) => {
    const account = locate(clientCode);
    if (!account) return false;
    try {
      const { id, fingerprint } = account;
      const raw = read(accountKey(id));
      if (want === undefined) return raw === undefined;
      const record = typeof raw === "string" ? parseRecord(raw) : undefined;
      if (!record || serializeRecord(record) !== raw || record.fingerprint !== fingerprint || !reachableRecord(record)) return false;
      const actual = checkpointOf(record, (date) => read(intervalKey(id, record.generation, date)));
      if (!isDeepStrictEqual(want, actual) || actual.intervals.some(([, value]) => typeof value !== "string")) return false;
      const rows = query(`SELECT account_id AS accountId, source_record_id AS sourceRecordId,
        activity_type AS activityType, activity_date AS date, asset_id AS assetId, unit_price AS unitPrice,
        needs_review AS needsReview, subtype, quantity, amount, fee, tax, currency, status, metadata
        FROM activities WHERE account_id = ?`, id);
      const { activities, foreign } = normaliseActivities(rows.map((row) => ({
        ...row, needsReview: row.needsReview === 0 ? false : row.needsReview === 1 ? true : row.needsReview,
        metadata: row.metadata === null ? null : JSON.parse(String(row.metadata)),
      })), id, record.timezone);
      return foreign === 0 && record.digest === digestOf(activities, record.to);
    } catch {
      return false;
    }
  };
  return { count: pms.size, locate, matches };
}
