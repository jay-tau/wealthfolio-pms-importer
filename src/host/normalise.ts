// Read normalisation (spec §4.2): `activities.getAll` rows → the core's stored model.
//
// - A row is the add-on's when its `sourceRecordId` starts with exactly `addon:<add-on id>:`; every
//   other row is foreign and only counted (C3). The rest of the ID must be a record ID the add-on
//   makes (`ws1:` and 64 lowercase hex digits).
// - The add-on's metadata is unwrapped from `metadata.addons[<add-on id>]`; the external flag is read
//   from `metadata.flow.is_external` on CREDIT rows (it sits beside `addons`).
// - `date` is parsed as an exact instant (every fractional digit kept), and its local date read in
//   the pinned timezone with the device's current rules.
// - Decimals are parsed exactly as plain decimal text; an empty-string `assetId` is no asset.
// - Status is kept: only POSTED rows count, and the core refuses any other (C3).
//
// Anything malformed in one of the add-on's rows is a host error naming the row's position in what
// Wealthfolio returned and a fixed field label, never the value.

import { ADDON_ID, type StoredActivity, floorMs, instantSeconds, localDateOf } from "../core/index.ts";
import { Decimal } from "../wealthspectrum/decimal.ts";
import { HostError } from "./errors.ts";

/** The prefix Wealthfolio puts on the add-on's record IDs. */
export const RECORD_PREFIX = `addon:${ADDON_ID}:`;
const RECORD_ID = /^ws1:[0-9a-f]{64}$/;

export interface Normalised {
  /** The add-on's rows, in the order Wealthfolio returned them. */
  activities: StoredActivity[];
  /** Rows without the add-on's prefix, at any date. */
  foreign: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether a raw row is the add-on's: its record ID has exactly the add-on's prefix. */
export const isAddonRow = (row: unknown): boolean =>
  isObject(row) && typeof row.sourceRecordId === "string" && row.sourceRecordId.startsWith(RECORD_PREFIX);

export function normaliseActivities(rows: readonly unknown[], accountId: string, timezone: string): Normalised {
  const activities: StoredActivity[] = [];
  let foreign = 0;
  rows.forEach((row, i) => {
    const at = i + 1;
    if (!isObject(row)) throw new HostError("activity-malformed", { row: at, field: "row" });
    if (!isAddonRow(row)) {
      foreign++;
      return;
    }
    activities.push(normaliseRow(row, at, accountId, timezone));
  });
  return { activities, foreign };
}

function normaliseRow(row: Record<string, unknown>, at: number, accountId: string, timezone: string): StoredActivity {
  const bad = (field: string) => new HostError("activity-malformed", { row: at, field });
  if (row.accountId !== accountId) throw bad("accountId");
  const recordId = (row.sourceRecordId as string).slice(RECORD_PREFIX.length);
  if (!RECORD_ID.test(recordId)) throw bad("sourceRecordId");
  const text = (field: string): string => {
    const v = row[field];
    if (typeof v !== "string" || v === "") throw bad(field);
    return v;
  };
  const optionalText = (field: string): string | undefined => {
    const v = row[field];
    if (v === undefined || v === null || v === "") return undefined;
    if (typeof v !== "string") throw bad(field);
    return v;
  };
  const decimal = (field: string): Decimal => {
    const v = row[field];
    const d = typeof v === "string" ? Decimal.tryParse(v) : undefined;
    if (d === undefined) throw bad(field);
    return d;
  };
  const optionalDecimal = (field: string): Decimal | undefined => (row[field] === undefined || row[field] === null ? undefined : decimal(field));

  const activityType = text("activityType");
  const status = text("status");
  const currency = text("currency");
  const date = text("date");
  const seconds = instantSeconds(date);
  if (seconds === undefined) throw bad("date");
  if (typeof row.needsReview !== "boolean") throw bad("needsReview");

  let metadata: Record<string, unknown> | undefined;
  let isExternal: boolean | undefined;
  const meta = row.metadata;
  if (meta !== undefined && meta !== null) {
    if (!isObject(meta)) throw bad("metadata");
    const addons = meta.addons;
    if (addons !== undefined) {
      if (!isObject(addons)) throw bad("metadata");
      const own = addons[ADDON_ID];
      if (own !== undefined) {
        if (!isObject(own)) throw bad("metadata");
        metadata = own;
      }
    }
    if (activityType === "CREDIT" && meta.flow !== undefined) {
      if (!isObject(meta.flow)) throw bad("flow");
      const flag = meta.flow.is_external;
      if (flag !== undefined && typeof flag !== "boolean") throw bad("flow");
      isExternal = flag;
    }
  }

  const out: StoredActivity = {
    recordId, activityType, instant: date, localDate: localDateOf(floorMs(seconds), timezone),
    amount: decimal("amount"), fee: decimal("fee"), tax: decimal("tax"), currency, status,
  };
  const subtype = optionalText("subtype");
  if (subtype !== undefined) out.subtype = subtype;
  const assetId = optionalText("assetId");
  if (assetId !== undefined) out.assetId = assetId;
  const quantity = optionalDecimal("quantity");
  if (quantity !== undefined) out.quantity = quantity;
  const unitPrice = optionalDecimal("unitPrice");
  if (unitPrice !== undefined) out.unitPrice = unitPrice;
  if (metadata !== undefined) out.metadata = metadata;
  if (isExternal !== undefined) out.isExternal = isExternal;
  if (row.needsReview) out.needsReview = true;
  return out;
}
