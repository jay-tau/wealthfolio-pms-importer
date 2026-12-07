// Portfolio Appraisal (Detail, By Asset Class), docs/wealthspectrum-layouts.md. 9 fields per record.
// Only the Cost of the Cash and Cash Rec/Payable rows is kept. % G/L and % Assets (grouped and quoted
// from 1,000%) aren't read.

import { FileReader, type Rec, captionCode, isLabel, isRow, parseDate } from "./csv.ts";
import type { Decimal } from "./decimal.ts";
import type { LocalDate, Source } from "./types.ts";

export const PA_TITLE = "Portfolio Appraisal";
export const PA_HEADER = "Security,Quantity,Unit Cost,Cost,Price,Market Value,Gain / Loss (+/-),% G/L,% Assets";

export interface PortfolioAppraisalFile {
  asOf: LocalDate;
  clientCode: string;
  cash: Decimal;
  recPayable: Decimal;
  /** The Cash and Cash Rec/Payable rows. */
  cashSource: Source;
  recPayableSource: Source;
}

const CASH_ROWS = ["Cash", "Cash Rec/Payable"];

/** A subtotal or grand-total row: the first three cells empty, Cost filled. */
const isSubtotal = (rec: Rec | undefined) => !!rec && rec.cells[0] === "" && rec.cells[1] === "" && rec.cells[2] === "" && rec.cells[3] !== "";

export function parsePortfolioAppraisal(recs: Rec[], r: FileReader): PortfolioAppraisalFile | undefined {
  // The as-of line first, kept on the reader whatever the rest of the file holds.
  const m = isLabel(recs[3]) ? /^As of (\S+)$/.exec(recs[3].cells[0]) : null;
  const asOf = m ? parseDate(m[1]) : undefined;
  r.asOf = asOf;
  if (!r.width(recs, 9)) return undefined;
  const clientCode = captionCode(recs[1], "one-or-more");
  if (!clientCode) r.add("title-changed", recs[1]);
  if (!isLabel(recs[2]) || recs[2].cells[0] === "") r.add("title-changed", recs[2]);
  if (!asOf) r.add("period-line", recs[3]);
  if (!isLabel(recs[4]) || recs[4].cells[0] !== "By Asset Class") r.add("title-changed", recs[4]);
  if (!recs[5] || recs[5].cells.some((c) => c !== "")) r.add("title-changed", recs[5]);
  if (!isRow(recs[7], ",,,,,Accrued Income,,,")) r.add("title-changed", recs[7]);
  if (!isLabel(recs[8]) || recs[8].cells[0] !== "Equity") r.add("unknown-section", recs[8]);

  // Equity rows: shape only, nothing kept. The cash rows' labels are reserved for the Cash and
  // Equivalent group: a cash row here would be cash C6 never sees.
  let i = 9;
  let equityRows = 0;
  for (; i < recs.length && !isSubtotal(recs[i]); i++) {
    const rec = recs[i];
    if (isLabel(rec) && rec.cells[0] === "Cash and Equivalent") {
      r.add("missing-row", rec); // the equity subtotal belongs here
      return undefined;
    }
    if (isLabel(rec)) r.add(rec.cells[0] === "Equity" ? "unexpected-row" : "unknown-section", rec);
    else if (rec.cells[0] === "") r.add("unknown-total-row", rec);
    else if (CASH_ROWS.includes(rec.cells[0])) r.add("unexpected-row", rec);
    else {
      r.num(rec, 3, 2);
      equityRows++;
    }
  }
  if (equityRows === 0 && r.problems.length === 0) r.add("empty-section", recs[8]);
  /** Subtotal and grand-total rows fill Cost, Market Value, Gain / Loss and the percentages only. */
  const subtotal = (rec: Rec | undefined) => {
    if (!isSubtotal(rec)) {
      r.add("missing-row", rec ?? recs[recs.length - 1]);
      return false;
    }
    r.fixed(rec!, [4]);
    r.num(rec!, 3, 2);
    return true;
  };
  /** A cash row's Cost, which is its amount: Unit Cost and Price are 1.00. */
  const cashCost = (rec: Rec) => {
    if (!r.fixed(rec, [2, 4], "1.00")) return undefined;
    return r.num(rec, 3, 2);
  };
  if (!subtotal(recs[i++])) return undefined;
  if (!isLabel(recs[i]) || recs[i].cells[0] !== "Cash and Equivalent") {
    r.add(isLabel(recs[i]) ? "unknown-section" : "missing-row", recs[i] ?? recs[recs.length - 1]);
    return undefined;
  }
  i++;
  // Cash, then Cash Rec/Payable. A row that's there but unreadable still counts as seen, so the next
  // one isn't reported as unknown too.
  let cash: Decimal | undefined;
  let recPayable: Decimal | undefined;
  let cashSource: Source | undefined;
  let recPayableSource: Source | undefined;
  let seen: "none" | "cash" | "both" = "none";
  for (; i < recs.length && !isSubtotal(recs[i]); i++) {
    const rec = recs[i];
    if (rec.cells[0] === "Cash" && seen === "none") {
      seen = "cash";
      cash = cashCost(rec);
      cashSource = r.source(rec);
    } else if (rec.cells[0] === "Cash Rec/Payable" && seen === "cash") {
      seen = "both";
      recPayable = cashCost(rec);
      recPayableSource = r.source(rec);
    } else if (CASH_ROWS.includes(rec.cells[0])) r.add("unexpected-row", rec); // known, out of order
    else if (isLabel(rec)) r.add("unknown-section", rec);
    else r.add("unknown-row-kind", rec);
  }
  // An Appraisal without both rows hasn't been seen.
  if (seen !== "both" && r.problems.length === 0) r.add("missing-row", recs[i] ?? recs[recs.length - 1]);
  if (!subtotal(recs[i]) || !subtotal(recs[i + 1])) return undefined;
  if (recs.length > i + 2) r.add("unexpected-row", recs[i + 2]);
  if (!asOf || !clientCode || cash === undefined || recPayable === undefined) return undefined;
  return { asOf, clientCode, cash, recPayable, cashSource: cashSource!, recPayableSource: recPayableSource! };
}
