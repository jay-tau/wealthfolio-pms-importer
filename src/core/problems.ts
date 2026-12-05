// Problems the builder finds (spec §3.7, §5). Like the parser's problems, each carries only
// positions and a fixed description, never a cell value, ISIN, name or timezone text (spec §10).

import { REPORT_NAMES, type ReportKind } from "../wealthspectrum/problems.ts";

const CODES = {
  "no-isin": "has a traded security whose ISIN isn't in the dropped files; add Open Lots or the Statement of Capital Gain/Loss that lists it",
  "no-listing": "has a traded security without a confirmed NSE listing; confirm its listing first",
  "order-ambiguous":
    "has two same-day trades of one security on the same side with different settlement dates and different prices or quantities, so their order can't be fixed across imports",
  "date-out-of-range": "has an activity dated before 1 January 1990 or after 31 December 2099, outside the dates this add-on handles",
  "skipped-local-time": "has an activity on a date or at a time the pinned timezone skips, so it can't be given its time",
  "unknown-timezone": "The pinned timezone isn't one this device knows",
  "too-many-activities": "has more activities on one day than fit in the day's times",
} as const;

export type BuildProblemCode = keyof typeof CODES;

export interface BuildProblem {
  code: BuildProblemCode;
  file?: number;
  report?: ReportKind;
  record?: number;
  line?: number;
  message: string;
}

export function buildProblem(code: BuildProblemCode, at: { file?: number; report?: ReportKind; record?: number; line?: number } = {}): BuildProblem {
  const text: string = CODES[code];
  const where: string[] = [];
  if (at.file !== undefined) where.push(`File ${at.file}${at.report ? ` (${REPORT_NAMES[at.report]})` : ""}`);
  else if (at.report) where.push(REPORT_NAMES[at.report]);
  if (at.record !== undefined) where.push(`record ${at.record}${at.line !== undefined ? ` (line ${at.line})` : ""}`);
  const subject = text[0] === text[0].toUpperCase();
  const message = subject ? `${where.length ? where.join(", ") + ": " : ""}${text}.` : `${where.length ? where.join(", ") : "The drop"} ${text}.`;
  const out: BuildProblem = { code, message };
  for (const k of ["file", "report", "record", "line"] as const) if (at[k] !== undefined) (out as unknown as Record<string, unknown>)[k] = at[k];
  return out;
}

export function buildProblemDescriptions(): string[] {
  return Object.values(CODES);
}
