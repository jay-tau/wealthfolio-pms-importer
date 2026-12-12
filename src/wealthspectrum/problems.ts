// Parser and file-set problems (spec §9, §10). A problem carries only the file's position in the
// drop, the record and line it was found at, an optional column number and a fixed description.
// C2 period and as-of mismatches may also carry compared dates. Other cell values,
// labels read from files and file names can hold personal text and are excluded.

export type ReportKind =
  | "transactionStatement"
  | "bankBook"
  | "openLots"
  | "capitalGainLoss"
  | "portfolioAppraisal"
  | "capitalRegister";

export const REPORT_NAMES: Record<ReportKind, string> = {
  transactionStatement: "Transaction Statement",
  bankBook: "Bank Book",
  openLots: "Open Lots",
  capitalGainLoss: "Statement of Capital Gain/Loss",
  portfolioAppraisal: "Portfolio Appraisal",
  capitalRegister: "Capital Register",
};

export const MISSING_TRADE_ISIN_TEXT =
  "has a traded security whose ISIN isn't in the dropped files. Add a corrected report for the same period: an Open Lots report or Statement of Capital Gain/Loss that lists the security";

/** Each code has one fixed description. `unsupported` ones end with spec §9's sentence. */
const CODES = {
  // The input budget (limits.ts), checked before a file is read
  "too-many-files": { check: "C1", unsupported: false, text: "More than 12 files were dropped at once; drop one file per report" },
  "file-too-large": { check: "C1", unsupported: false, text: "is larger than 5 MiB, more than any report this add-on reads" },
  "file-unreadable": { check: "C1", unsupported: false, text: "could not be read. Remove it and add a fresh export" },
  "too-many-records": { check: "C1", unsupported: false, text: "has more than 20,000 records, more than any report this add-on reads" },
  "too-many-fields": { check: "C1", unsupported: false, text: "has more than 64 fields, more than any report this add-on reads" },
  "number-too-large": { check: "C1", unsupported: false, text: "has a number with more than 15 digits before the decimal point" },
  // Reading the file (C1)
  "invalid-utf8": { check: "C1", unsupported: false, text: "isn't valid UTF-8. Download the reports again" },
  "not-csv": { check: "C1", unsupported: false, text: "isn't a readable CSV file (a quoted field is broken)" },
  encoding: { check: "C1", unsupported: true, text: "isn't encoded as the portal exports it (a byte-order mark or Windows line endings)" },
  unrecognised: { check: "C1", unsupported: true, text: "isn't a recognised WealthSpectrum report" },
  "standard-open-lots": { check: "C1", unsupported: false, text: "has the standard layout. Export Open Lots again with Generate Upload File: With Gain / Load (and Exclude STT From Cost ticked)" },
  "header-changed": { check: "C1", unsupported: true, text: "has a column heading row that differs from the known layout" },
  "field-count": { check: "C1", unsupported: true, text: "has a record with an unexpected number of fields" },
  "title-changed": { check: "C1", unsupported: true, text: "has a title line that differs from the known layout" },
  "unknown-section": { check: "C1", unsupported: true, text: "has an unsupported section label" },
  "unknown-row-kind": { check: "C1", unsupported: true, text: "has an unsupported row kind" },
  "unknown-total-row": { check: "C1", unsupported: true, text: "has an unsupported total row" },
  "unexpected-row": { check: "C1", unsupported: true, text: "has a row where the known layout doesn't have one" },
  "missing-row": { check: "C1", unsupported: true, text: "is missing a row the known layout always has" },
  "empty-section": { check: "C1", unsupported: true, text: "has a section with no rows, which hasn't been seen in a real export" },
  "empty-report": { check: "C1", unsupported: true, text: "has no rows; an empty report hasn't been seen in a real export" },
  "bad-date": { check: "C1", unsupported: false, text: "has a date that isn't a valid DD/MM/YYYY date" },
  "bad-number": { check: "C1", unsupported: false, text: "has a number that isn't in the expected format" },
  "bad-cell": { check: "C1", unsupported: true, text: "has a cell that should be empty or fixed, but isn't" },
  "bad-isin": { check: "C1", unsupported: false, text: "has an ISIN that isn't a valid ISIN (its format or its check digit)" },
  "unknown-exchange": { check: "C1", unsupported: true, text: "has a trade on an exchange other than NSE or BSE" },
  "row-shape": { check: "C1", unsupported: true, text: "has a row whose amounts don't have the shape of its kind (signs or zero columns)" },
  "unseen-gains-kind": { check: "C1", unsupported: true, text: "has a Remarks or Security Type value that hasn't been seen in a real export" },
  "short-position": { check: "C1", unsupported: true, text: "has a gains row marked as a short position" },
  "security-isin-mismatch": { check: "C1", unsupported: false, text: "has a Security whose ISIN suffix differs from its ISIN column" },
  "group-total": { check: "C1", unsupported: false, text: "has a total row that doesn't equal the sum of its lots" },
  "client-code-in-file": { check: "C2", unsupported: false, text: "has rows with different client codes" },
  "no-client-code": { check: "C2", unsupported: false, text: "has a row without a client code" },
  "period-line": { check: "C1", unsupported: true, text: "has a period line that differs from the known layout" },
  "opening-date": { check: "C2", unsupported: false, text: "has an Opening Balance that isn't dated the period's first day" },
  // The set of files (C1, C2)
  "duplicate-kind": { check: "C1", unsupported: false, text: "is a second report of a kind already dropped; drop one file per report" },
  "missing-transaction-statement": { check: "C1", unsupported: false, text: "The Transaction Statement (Regular) is missing" },
  "missing-bank-book": { check: "C1", unsupported: false, text: "The Bank Book (Detail Report) is missing" },
  "missing-open-lots": { check: "C1", unsupported: false, text: "The Open Lots report (With Gain / Load) is missing" },
  "missing-capital-gain-loss": { check: "C1", unsupported: false, text: "The Statement of Capital Gain/Loss is missing; it's needed when the period has a sale" },
  "period-differs": { check: "C2", unsupported: false, text: "covers a different period" },
  "as-of-differs": { check: "C2", unsupported: false, text: "isn't as of the period's last day" },
  "client-code-differs": { check: "C2", unsupported: false, text: "is for a different client code from the other files" },
  "trade-date-outside": { check: "C2", unsupported: false, text: "has a trade dated outside the period" },
  "buy-date-after-as-of": { check: "C2", unsupported: false, text: "has a lot whose Buy Date is after the report's as-of date" },
  "settlement-before-trade": { check: "C2", unsupported: false, text: "has a trade that settles before its trade date" },
  "wrong-section": { check: "C2", unsupported: false, text: "has a trade in the wrong section for its settlement date" },
  "set-date-outside": { check: "C2", unsupported: false, text: "has a row whose Set Date is outside the period" },
  "tran-after-set": { check: "C2", unsupported: false, text: "has a row whose Tran Date is after its Set Date" },
  "set-date-order": { check: "C1", unsupported: false, text: "has a row whose Set Date is earlier than the row before it; Bank Book rows are in settlement order" },
  // Securities (spec §5)
  "name-two-isins": { check: undefined, unsupported: false, text: "names one security with two different ISINs" },
  "name-without-isin": { check: undefined, unsupported: false, text: MISSING_TRADE_ISIN_TEXT },
} as const satisfies Record<string, { check: "C1" | "C2" | undefined; unsupported: boolean; text: string }>;

export type ProblemCode = keyof typeof CODES;

export const UNSUPPORTED = "This add-on doesn't handle this yet.";

export interface Problem {
  code: ProblemCode;
  /** The check (spec §6) the problem fails; absent for securities problems (spec §5). */
  check?: "C1" | "C2";
  /** 1-based position of the file in the drop. Absent for problems of the set, like a missing kind. */
  file?: number;
  report?: ReportKind;
  /** 1-based record number (a quoted multi-line field is one record). */
  record?: number;
  /** 1-based physical line the record starts on. */
  line?: number;
  /** 1-based column (field) number. */
  column?: number;
  /** Fixed text with positions and, for period mismatches, the compared dates. */
  message: string;
}

export interface Position {
  file?: number;
  report?: ReportKind;
  record?: number;
  line?: number;
  column?: number;
}

export function problem(code: ProblemCode, at: Position = {}, detail?: string): Problem {
  const def = CODES[code];
  const where: string[] = [];
  if (at.file !== undefined) where.push(`File ${at.file}${at.report ? ` (${REPORT_NAMES[at.report]})` : ""}`);
  else if (at.report) where.push(REPORT_NAMES[at.report]);
  if (at.record !== undefined) where.push(`record ${at.record}${at.line !== undefined ? ` (line ${at.line})` : ""}`);
  if (at.column !== undefined) where.push(`column ${at.column}`);
  const startsWithSubject = def.text[0] === def.text[0].toUpperCase();
  let message = startsWithSubject ? `${def.text}.` : `${where.length ? where.join(", ") : "A file"} ${def.text}.`;
  if (startsWithSubject && where.length) message = `${where.join(", ")}: ${message}`;
  if (detail) message += ` ${detail}`;
  if (def.unsupported) message += ` ${UNSUPPORTED}`;
  const out: Problem = { code, message };
  if (def.check) out.check = def.check;
  for (const k of ["file", "report", "record", "line", "column"] as const) {
    if (at[k] !== undefined) (out as unknown as Record<string, unknown>)[k] = at[k];
  }
  return out;
}

/** Every fixed description, for tests that check no message carries anything else. */
export function knownDescriptions(): string[] {
  return Object.values(CODES).map((c) => c.text);
}
