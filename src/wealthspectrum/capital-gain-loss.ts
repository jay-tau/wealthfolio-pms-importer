// Statement of Capital Gain/Loss, docs/wealthspectrum-layouts.md. 26 fields, header on the first
// record, no title, period or totals. One row per sale lot.

import { FileReader, type Rec, normaliseName } from "./csv.ts";
import type { RealisedLot } from "./types.ts";

export const CGL_HEADER =
  "Remarks,Gain Loss Flag,Client ID,Client Name,Security Type,ISIN,Security Code,Security,Demat,Sale Date,Sale Quantity,Sale Rate (S),Sale Amount,Sale Ref,Purchase Date,Purchase Quantity,Purchase Rate (P),Purchase Amount,Purchase Ref,Price on 31-jan-18 (M),Effective Cost/Indexed Cost,Days Held,Realized Gain/Loss,Effective Gain-LT,Lot Number,Short Position Remark";
/** The only Remarks and Security Type seen in a real export. */
const SEEN_REMARKS = "Listed Shares/Equity Mutual Funds (STT paid on Sale)";
const SEEN_TYPE = "Shares";

export interface CapitalGainLossFile {
  clientCode: string;
  rows: RealisedLot[];
}

export function parseCapitalGainLoss(recs: Rec[], r: FileReader): CapitalGainLossFile | undefined {
  if (!r.width(recs, 26)) return undefined;
  let clientCode: string | undefined;
  const rows: RealisedLot[] = [];
  for (const rec of recs.slice(1)) {
    const c = rec.cells;
    if (c[0] !== SEEN_REMARKS || c[4] !== SEEN_TYPE) {
      r.add("unseen-gains-kind", rec);
      continue;
    }
    // Short positions aren't supported (spec §9); the remark itself is never read into a problem.
    if (c[25] !== "") {
      r.add("short-position", rec, 26);
      continue;
    }
    if (c[2] === "") r.add("no-client-code", rec, 3);
    else if (clientCode === undefined) clientCode = c[2];
    else if (c[2] !== clientCode) r.add("client-code-in-file", rec, 3);
    const before = r.problems.length;
    const isin = r.isin(rec, 5);
    let name = "";
    if (isin !== undefined) {
      const suffix = `-${isin}`;
      name = c[7].endsWith(suffix) ? normaliseName(c[7].slice(0, -suffix.length)) : "";
      if (name === "") r.add("security-isin-mismatch", rec, 8);
    }
    const saleDate = r.date(rec, 9);
    const saleQuantity = r.num(rec, 10, 2);
    const saleAmount = r.num(rec, 12, 2);
    const saleRef = c[13];
    if (saleRef === "") r.add("bad-cell", rec, 14);
    const purchaseDate = r.date(rec, 14);
    const purchaseQuantity = r.num(rec, 15, 0);
    const purchaseAmount = r.num(rec, 17, 2);
    const gain = r.num(rec, 22, 2);
    if (r.problems.length > before) continue;
    if (saleQuantity!.sign() <= 0 || purchaseQuantity!.sign() <= 0 || saleAmount!.sign() < 0 || purchaseAmount!.sign() < 0) {
      r.add("row-shape", rec);
      continue;
    }
    rows.push({
      saleRef, isin: isin!, name, saleDate: saleDate!, saleQuantity: saleQuantity!, saleAmount: saleAmount!,
      purchaseDate: purchaseDate!, purchaseQuantity: purchaseQuantity!, purchaseAmount: purchaseAmount!, gain: gain!,
      position: rows.length, source: r.source(rec),
    });
  }
  if (recs.length < 2) r.add("empty-report", recs[0]);
  if (clientCode === undefined) return undefined;
  return { clientCode, rows };
}
