// Reading one file: recognise the report by its title and exact header row (never the file name),
// then run that report's parser.

import { parseBankBook, BB_HEADER, BB_TITLE, type BankBookFile } from "./bank-book.ts";
import { CGL_HEADER, parseCapitalGainLoss, type CapitalGainLossFile } from "./capital-gain-loss.ts";
import { CR_HEADER, CR_TITLE, parseCapitalRegister, type CapitalRegisterFile } from "./capital-register.ts";
import { FileReader, type Rec, csvRecords, isLabel, isRow, readCsv } from "./csv.ts";
import { OL_HEADER, OL_TITLE, parseOpenLots, type OpenLotsFile } from "./open-lots.ts";
import { PA_HEADER, PA_TITLE, parsePortfolioAppraisal, type PortfolioAppraisalFile } from "./portfolio-appraisal.ts";
import { limitProblem } from "./limits.ts";
import { type Problem, type ReportKind, problem } from "./problems.ts";
import { TS_HEADER, TS_TITLE, parseTransactionStatement, type TransactionStatementFile } from "./transaction-statement.ts";
import type { LocalDate } from "./types.ts";

export type ParsedReport =
  | { kind: "transactionStatement"; data: TransactionStatementFile }
  | { kind: "bankBook"; data: BankBookFile }
  | { kind: "openLots"; data: OpenLotsFile }
  | { kind: "capitalGainLoss"; data: CapitalGainLossFile }
  | { kind: "portfolioAppraisal"; data: PortfolioAppraisalFile }
  | { kind: "capitalRegister"; data: CapitalRegisterFile };

/** What a caller learns about one file: its position, recognised kind and problems, never the
 * parsed values (spec §10: a caption's text or a client code read from a file stays inside the
 * parser, which only compares the codes; a successful drop's Statement is the one way out). */
export interface FileResult {
  /** 1-based position in the drop. */
  file: number;
  /** The recognised report, if any. */
  kind?: ReportKind;
  problems: Problem[];
}

/** A file with its parsed data, for the drop's own checks. Internal: not exported from index.ts. */
export interface ParsedFile extends FileResult {
  /** Present only when the file has no problems. */
  report?: ParsedReport;
  /** Open Lots' or the Appraisal's as-of date when its title line could be read, even if the rest of
   * the file is refused (FileReader.asOf): a wrong as-of date is often why its rows are refused. */
  asOf?: LocalDate;
}

interface Layout {
  kind: ReportKind;
  titleRecord: number;
  title: string;
  headerRecord: number;
  header: string;
}

const LAYOUTS: Layout[] = [
  { kind: "transactionStatement", titleRecord: 2, title: TS_TITLE, headerRecord: 6, header: TS_HEADER },
  { kind: "bankBook", titleRecord: 2, title: BB_TITLE, headerRecord: 5, header: BB_HEADER },
  { kind: "openLots", titleRecord: 2, title: OL_TITLE, headerRecord: 8, header: OL_HEADER },
  { kind: "portfolioAppraisal", titleRecord: 0, title: PA_TITLE, headerRecord: 6, header: PA_HEADER },
  { kind: "capitalRegister", titleRecord: 0, title: CR_TITLE, headerRecord: 5, header: CR_HEADER },
];

/** The record is the header, field by field: two headings merged into one quoted field don't match,
 * even though they read the same once joined. */
function isHeader(kind: ReportKind, rec: Rec | undefined, header: string): boolean {
  if (!rec) return false;
  // Open Lots prints its 16 headings with a 17th, empty field.
  const cells = kind === "openLots" && rec.cells.length === 17 && rec.cells[16] === "" ? rec.cells.slice(0, 16) : rec.cells;
  return isRow({ ...rec, cells }, header);
}

/** The report kind, and whether its header row is the exact known one. A report whose title and
 * header both match wins; only when none does is a title alone used, to report a changed header.
 * (A title line can also be another report's free text: an Appraisal whose scheme name, on the Bank
 * Book's title line, is "BANK BOOK" is still an Appraisal.) */
export function detect(recs: Rec[]): { kind: ReportKind; headerOk: boolean; headerRecord: number } | undefined {
  if (isHeader("capitalGainLoss", recs[0], CGL_HEADER)) return { kind: "capitalGainLoss", headerOk: true, headerRecord: 0 };
  const titled = LAYOUTS.filter((l) => isLabel(recs[l.titleRecord]) && recs[l.titleRecord].cells[0] === l.title);
  const exact = titled.find((l) => isHeader(l.kind, recs[l.headerRecord], l.header));
  const l = exact ?? titled[0];
  return l && { kind: l.kind, headerOk: l === exact, headerRecord: l.headerRecord };
}

const STANDARD_OL_HEADER = ",Account,Buy Date,Quantity,Unit Cost,Total Cost,Price,Market Value,Unrealized Gain/Loss,No.of Days Held,";
const STANDARD_OL_HEADER_RECORD = 7;

/** Reads one dropped file. `file` is its 1-based position in the drop. A file over the input budget
 * (limits.ts) is refused before it's read. */
export function readReport(text: string, file: number): FileResult {
  const over = limitProblem(text, file);
  if (over) return { file, problems: [over] };
  const { kind, problems } = parseReport(text, file);
  return kind === undefined ? { file, problems } : { file, kind, problems };
}

/** Classifies a selection candidate, including a report with a recognisable header and invalid body. */
export function selectionKind(text: string): ReportKind | undefined {
  if (limitProblem(text, 1)) return undefined;
  return parseReport(text, 1).kind ?? sniffKind(text, 1);
}

/** The report kind from as few first records as identify it, so a second file of a kind can be
 * refused without reading the rest. Reading stops at the first exact match: the Capital Gain/Loss
 * header (record 1), or a report's title and header once both are read (by record 9). Only the
 * records consumed are checked for CR or broken quoting, so a malformed body after the header can't
 * hide the kind. Without an exact match in the first nine records, a title alone names the report
 * (as detect does); if those records can't be read or recognised, undefined, and the full read says
 * why. */
export function sniffKind(text: string, file: number): ReportKind | undefined {
  const recs: Rec[] = [];
  const it = csvRecords(text, file);
  while (recs.length < SNIFF_RECORDS) {
    const r = it.next();
    if (r.done) {
      if (r.value) return undefined; // unreadable before the report is known
      break;
    }
    const rec = r.value;
    recs.push(rec);
    if (recs.length === 1 && isHeader("capitalGainLoss", rec, CGL_HEADER)) return "capitalGainLoss";
    const last = recs.length - 1;
    for (const l of LAYOUTS) {
      if (Math.max(l.titleRecord, l.headerRecord) !== last) continue;
      const t = recs[l.titleRecord];
      if (isLabel(t) && t.cells[0] === l.title && isHeader(l.kind, recs[l.headerRecord], l.header)) return l.kind;
    }
  }
  return detect(recs)?.kind;
}

/** Titles and headers are all within this many first records. */
const SNIFF_RECORDS = Math.max(...LAYOUTS.map((l) => Math.max(l.titleRecord, l.headerRecord))) + 1;

/** Reads and parses one file within the input budget, keeping its data for readDrop. */
export function parseReport(text: string, file: number): ParsedFile {
  const csv = readCsv(text, file);
  if (csv.problems.length) return { file, problems: csv.problems };
  const recs = csv.records;
  const d = detect(recs);
  if (!d) return { file, problems: [problem("unrecognised", { file })] };
  const r = new FileReader(file, d.kind);
  if (!d.headerOk) {
    const at = recs[d.headerRecord];
    const standardHeader = recs[STANDARD_OL_HEADER_RECORD];
    if (d.kind === "openLots" && isRow(standardHeader, STANDARD_OL_HEADER)) {
      r.add("standard-open-lots", standardHeader);
    } else {
      r.add("header-changed", at ?? recs[recs.length - 1]);
    }
    return { file, kind: d.kind, problems: r.problems };
  }
  let report: ParsedReport | undefined;
  switch (d.kind) {
    case "transactionStatement": {
      const data = parseTransactionStatement(recs, r);
      if (data) report = { kind: d.kind, data };
      break;
    }
    case "bankBook": {
      const data = parseBankBook(recs, r);
      if (data) report = { kind: d.kind, data };
      break;
    }
    case "openLots": {
      const data = parseOpenLots(recs, r);
      if (data) report = { kind: d.kind, data };
      break;
    }
    case "capitalGainLoss": {
      const data = parseCapitalGainLoss(recs, r);
      if (data) report = { kind: d.kind, data };
      break;
    }
    case "portfolioAppraisal": {
      const data = parsePortfolioAppraisal(recs, r);
      if (data) report = { kind: d.kind, data };
      break;
    }
    case "capitalRegister": {
      const data = parseCapitalRegister(recs, r);
      if (data) report = { kind: d.kind, data };
      break;
    }
  }
  const problems = r.problems;
  if (!report && problems.length === 0) r.add("unexpected-row", recs[recs.length - 1]);
  const out: ParsedFile = problems.length ? { file, kind: d.kind, problems } : { file, kind: d.kind, report, problems };
  if (r.asOf !== undefined) out.asOf = r.asOf;
  return out;
}
