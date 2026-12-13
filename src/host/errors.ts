// Host errors (spec §10): typed, with a fixed description and where only (a row of what Wealthfolio
// returned, a fixed field label, a stored key's date, record IDs, which are hashes, or the SDK call),
// never a value Wealthfolio or the files hold, and never the text of an error Wealthfolio threw.

import type { LocalDate } from "../wealthspectrum/types.ts";

const TEXTS = {
  "activity-malformed": "Wealthfolio returned an activity of this add-on that can't be read",
  "account-missing": "The chosen account isn't in Wealthfolio's account list",
  "account-malformed": "Wealthfolio returned the account in a form this add-on can't read",
  "salt-malformed": "The add-on's stored salt can't be read",
  "interval-malformed": "A stored balance interval can't be read",
  "listing-malformed": "A stored listing can't be read",
  "storage-key": "A storage key outside what Wealthfolio allows",
  "storage-limit": "A storage value over Wealthfolio's size limit",
  "timezone-changed": "Wealthfolio's timezone setting changed during the import",
  "check-import-ids": "Wealthfolio's check of the rows didn't return exactly the rows sent",
  "check-import-invalid": "Wealthfolio's check found rows it can't import",
  "check-import-duplicate": "Wealthfolio's check found rows it already has",
  "check-import-changed": "Wealthfolio's check changed fields of rows it was sent",
  "check-import-asset": "Wealthfolio's check didn't place a security's trades on its confirmed listing's asset",
  "import-rejected": "Wealthfolio refused the import",
  "import-late": "Too long passed between marking the import and handing it to Wealthfolio, so nothing was sent; wait ten minutes, then drop the same files again",
  "import-summary": "Wealthfolio's import didn't store every row sent",
  "recalculation-error": "Wealthfolio reported an error while recalculating the portfolio",
  "holdings-timeout": "Wealthfolio's holdings didn't reach the statement's within two minutes",
  "asset-unresolved": "The imported trades of a security aren't on one asset that is its confirmed listing",
  "asset-taken": "The asset is already the listing of another security",
  "read-back": "The rows Wealthfolio stored aren't the ones planned",
  "foreign-activity": "The account has activities this add-on didn't import",
  "host-call": "A call to Wealthfolio failed",
  "record-changed": "This account's record changed while the add-on was working on it, perhaps in another tab; reload and try again",
  "fixing-listing": "Finish fixing the listing in Settings first",
  "fix-deleting": "Fix listing is deleting activities. Wait for it to finish, then check the drop again.",
  "repair-changed": "A listing repair changed while you were importing. Use Check again.",
  "fix-plan": "The saved listing repair couldn't be read",
  "account-changed": "The account's settings changed during the import (archived, inactive, or its currency, type, tracking or cost basis); fix them in Wealthfolio and drop the files again",
  "activities-changed": "The account's activities changed while the add-on was working on it (a manual activity, an edit, or another tab's import); drop the files again",
  "listing-changed": "A security's confirmed listing or its owner changed while the add-on was working on it, perhaps in another tab; use Check again",
  "listing-spelling": "Wealthfolio would make this security's new asset under its own spelling of the confirmed listing (trimmed, without an exchange suffix such as .NS, in capitals), which the add-on couldn't match to the listing: release this drop's unsubmitted import, then select Change for this security under Settings → Confirmed listings and choose its listing again; the add-on will check the selected files",
  "asset-key-shared": "Wealthfolio would store two securities' trades on one asset (an existing asset's ID is the identity another security's new asset would have), so nothing was sent; fix that asset in Wealthfolio, then drop the files again",
  "storage-changed": "The add-on's saved history of this account, or its saved salt, changed while it was working on it, perhaps in another tab; use Check again",
  "choice-changed": "The account chosen for these statements changed while the add-on was working on it, perhaps in another tab. Use Clear all and add the same files to read the current account choice",
  "asset-manual": "A security's Wealthfolio asset is priced manually, so importing would write the trade prices into its quotes: switch it to market pricing in Wealthfolio, then drop the files again",
  "asset-binding": "The import can't record which asset a security's trades were sent with",
  "asset-appeared": "A Wealthfolio asset for a security appeared while the add-on was importing (perhaps one priced manually); drop the files again",
} as const;

export type HostErrorCode = keyof typeof TEXTS;

/** Where a host error is. Every field is a position or a fixed label. */
export interface HostErrorWhere {
  /** 1-based position of the row in what Wealthfolio returned. */
  row?: number;
  /** A fixed field label ("date", "amount", "metadata", …). */
  field?: string;
  /** A stored key's date (interval keys are named by date, as findings name them). */
  date?: LocalDate;
  /** Record IDs (hashes) of the rows concerned. */
  recordIds?: string[];
  /** The SDK call that failed ("activities.import", …). */
  call?: string;
  /** For `read-back`: which of the read-back's lists failed, each by record ID. */
  readBack?: Record<string, string[] | boolean>;
}

export class HostError extends Error {
  readonly code: HostErrorCode;
  readonly where: HostErrorWhere;
  constructor(code: HostErrorCode, where: HostErrorWhere = {}) {
    const parts: string[] = [];
    if (where.call) parts.push(where.call);
    if (where.row !== undefined) parts.push(`row ${where.row}`);
    if (where.field) parts.push(where.field);
    if (where.date) parts.push(where.date);
    if (where.recordIds?.length) parts.push(`${where.recordIds.length} row${where.recordIds.length === 1 ? "" : "s"}`);
    super(`${TEXTS[code]}${parts.length ? ` (${parts.join(", ")})` : ""}.`);
    this.name = "HostError";
    this.code = code;
    this.where = where;
  }
}

/** Every fixed description, for the privacy tests. */
export const hostErrorTexts = (): string[] => Object.values(TEXTS);

/**
 * An error from a host call as a HostError: a HostError passes through; anything else (a rejected SDK
 * call, whose text may quote values) becomes `host-call` naming only the call.
 */
export function asHostError(e: unknown, call: string): HostError {
  return e instanceof HostError ? e : new HostError("host-call", { call });
}
