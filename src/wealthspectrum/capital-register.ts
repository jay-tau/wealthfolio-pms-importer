// Capital Register, docs/wealthspectrum-layouts.md. 10 fields per record. Only the capital-at-cost
// Credit and Debit (fields 5 and 6) of each row are kept; narration is dropped.

import { FileReader, type Rec, captionCode, isLabel, isRow } from "./csv.ts";
import { periodLine } from "./transaction-statement.ts";
import type { CapitalFlow, LocalDate, Source } from "./types.ts";

export const CR_TITLE = "Capital Register";
export const CR_HEADER = "Transaction Description,Tran Date,Set Date,Desc/Notes,Credit,Debit,Balance,Credit,Debit,Balance";
const GROUP_HEADING = ",,,,<---------- Capital at Cost ----------->,,,<---- Capital flow at market value ----->,,";

export interface CapitalRegisterFile {
  from: LocalDate;
  to: LocalDate;
  clientCode: string;
  flows: CapitalFlow[];
  openingSource?: Source;
}

export function parseCapitalRegister(recs: Rec[], r: FileReader): CapitalRegisterFile | undefined {
  if (!r.width(recs, 10)) return undefined;
  const clientCode = captionCode(recs[1], "one-or-more");
  if (!clientCode) r.add("title-changed", recs[1]);
  if (!isLabel(recs[2]) || recs[2].cells[0] === "") r.add("title-changed", recs[2]);
  const period = periodLine(recs[3], "to");
  if (!period) r.add("period-line", recs[3]);
  if (!isRow(recs[4], GROUP_HEADING)) r.add("header-changed", recs[4]);

  const flows: CapitalFlow[] = [];
  let i = 6;
  const opening = recs[i]?.cells[0] === "Opening Balance" ? recs[i++] : undefined;
  if (opening) {
    const tranDate = r.date(opening, 1);
    const setDate = r.date(opening, 2);
    for (const [date, column] of [[tranDate, 2], [setDate, 3]] as const) {
      if (period && date && date !== period.from) r.add("opening-date", opening, column);
    }
    r.fixed(opening, [3]);
    for (const column of [4, 5, 7, 8]) {
      const amount = r.num(opening, column, 2);
      if (amount && amount.sign() !== 0) r.add("row-shape", opening, column + 1);
    }
    for (const column of [6, 9]) r.num(opening, column, 2);
  }
  for (; i < recs.length && recs[i].cells[0] !== "Total"; i++) {
    const rec = recs[i];
    if (rec.cells[0] !== "Cash Deposits") {
      r.add(isLabel(rec) ? "unknown-section" : "unknown-row-kind", rec, 1);
      continue;
    }
    const before = r.problems.length;
    const tranDate = r.date(rec, 1);
    const setDate = r.date(rec, 2);
    const credit = r.num(rec, 4, 2);
    const debit = r.num(rec, 5, 2);
    if (r.problems.length > before) continue;
    if (credit!.sign() < 0 || debit!.sign() < 0) {
      r.add("row-shape", rec);
      continue;
    }
    flows.push({ kind: "Cash Deposits", tranDate: tranDate!, setDate: setDate!, credit: credit!, debit: debit!, source: r.source(rec) });
  }
  const total = recs[i];
  if (!total) r.add("missing-row", recs[recs.length - 1]);
  else {
    if (r.fixed(total, [1, 2]) && r.fixed(total, [3], "Closing Balance")) for (const c of [4, 5, 6, 7, 8, 9]) r.num(total, c, 2);
    if (recs.length > i + 1) r.add("unexpected-row", recs[i + 1]);
  }
  if (!opening && flows.length === 0 && r.problems.length === 0) r.add("empty-report", recs[6] ?? recs[recs.length - 1]);
  if (!period || !clientCode) return undefined;
  return { ...period, clientCode, flows, openingSource: opening && r.source(opening) };
}
