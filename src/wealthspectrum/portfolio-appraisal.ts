// Portfolio Appraisal (Detail, By Asset Class), docs/wealthspectrum-layouts.md. 9 fields per record.
// Only the Cost of the Cash and Cash Rec/Payable rows is kept.

import { FileReader, type Rec, captionCode, isLabel, parseDate } from "./csv.ts";
import type { Decimal } from "./decimal.ts";
import type { LocalDate } from "./types.ts";

export const PA_TITLE = "Portfolio Appraisal";
export const PA_HEADER = "Security,Quantity,Unit Cost,Cost,Price,Market Value,Gain / Loss (+/-),% G/L,% Assets";

export interface PortfolioAppraisalFile {
  asOf: LocalDate;
  clientCode: string;
  cash: Decimal;
  recPayable: Decimal;
}

/** A subtotal or grand-total row: the first three cells empty, Cost filled. */
const isSubtotal = (rec: Rec | undefined) => !!rec && rec.cells[0] === "" && rec.cells[1] === "" && rec.cells[2] === "" && rec.cells[3] !== "";

export function parsePortfolioAppraisal(recs: Rec[], r: FileReader): PortfolioAppraisalFile | undefined {
  if (!r.width(recs, 9)) return undefined;
  const clientCode = captionCode(recs[1], "one-or-more");
  if (!clientCode) r.add("title-changed", recs[1]);
  if (!isLabel(recs[2]) || recs[2].cells[0] === "") r.add("title-changed", recs[2]);
  const m = isLabel(recs[3]) ? /^As of (\S+)$/.exec(recs[3].cells[0]) : null;
  const asOf = m ? parseDate(m[1]) : undefined;
  if (!asOf) r.add("period-line", recs[3]);
  if (!isLabel(recs[4]) || recs[4].cells[0] !== "By Asset Class") r.add("title-changed", recs[4]);
  if (!recs[5] || recs[5].cells.some((c) => c !== "")) r.add("title-changed", recs[5]);
  if (recs[7]?.cells.join(",") !== ",,,,,Accrued Income,,,") r.add("title-changed", recs[7]);
  if (!isLabel(recs[8]) || recs[8].cells[0] !== "Equity") r.add("unknown-section", recs[8]);

  // Equity rows: shape only, nothing kept.
  let i = 9;
  let equityRows = 0;
  for (; i < recs.length && !isSubtotal(recs[i]); i++) {
    const rec = recs[i];
    if (isLabel(rec)) r.add("unknown-section", rec);
    else if (rec.cells[0] === "") r.add("unknown-total-row", rec);
    else {
      r.num(rec, 3, 2);
      equityRows++;
    }
  }
  if (equityRows === 0 && r.problems.length === 0) r.add("empty-section", recs[8]);
  const subtotal = (rec: Rec | undefined) => {
    if (!isSubtotal(rec)) {
      r.add("missing-row", rec ?? recs[recs.length - 1]);
      return false;
    }
    r.num(rec!, 3, 2);
    return true;
  };
  if (!subtotal(recs[i++])) return undefined;
  if (!isLabel(recs[i]) || recs[i].cells[0] !== "Cash and Equivalent") {
    r.add(isLabel(recs[i]) ? "unknown-section" : "missing-row", recs[i] ?? recs[recs.length - 1]);
    return undefined;
  }
  i++;
  let cash: Decimal | undefined;
  let recPayable: Decimal | undefined;
  for (; i < recs.length && !isSubtotal(recs[i]); i++) {
    const rec = recs[i];
    if (rec.cells[0] === "Cash" && cash === undefined && recPayable === undefined) cash = r.num(rec, 3, 2);
    else if (rec.cells[0] === "Cash Rec/Payable" && cash !== undefined && recPayable === undefined) recPayable = r.num(rec, 3, 2);
    else if (isLabel(rec)) r.add("unknown-section", rec);
    else r.add("unknown-row-kind", rec);
  }
  // An Appraisal without both rows hasn't been seen.
  if ((cash === undefined || recPayable === undefined) && r.problems.length === 0) r.add("missing-row", recs[i] ?? recs[recs.length - 1]);
  if (!subtotal(recs[i]) || !subtotal(recs[i + 1])) return undefined;
  if (recs.length > i + 2) r.add("unexpected-row", recs[i + 2]);
  if (!asOf || !clientCode || cash === undefined || recPayable === undefined) return undefined;
  return { asOf, clientCode, cash, recPayable };
}
