// Open Lots (Generate Upload File = With Gain / Load), docs/wealthspectrum-layouts.md. Records have
// 17 fields up to the end of the first group's lots, then 16; any record may have 16, or 17 when the
// 17th is empty.

import { FileReader, type Rec, captionCode, isLabel, normaliseName, parseDate, range } from "./csv.ts";
import { Decimal, sum } from "./decimal.ts";
import type { LocalDate, OpenLot, OpenLotTotal } from "./types.ts";

export const OL_TITLE = "OPEN LOTS";
/** The header's 16 fields (it's printed with a 17th, empty one). */
export const OL_HEADER =
  ",Account,Buy Date,Quantity,Unit Cost,Total Cost,Price,Market Value,Unrealized Gain/Loss,No.of Days Held,,FMV on 31.01.2018,Effective Cost,Price Indicator,Effective Gain,ISIN Code";
const GROUPS = ["Shares-Listed", "Shares-Equity ETF"];
const FINALS = ["Equity Total", "Detailed Total", ""];
/** Labels and total rows the layouts doc has in the body: in the wrong place they're out of place,
 * not unknown (spec §9). */
const KNOWN_LABELS = ["Equity", ...GROUPS];
const KNOWN_TOTALS = [...GROUPS.map((g) => `${g} Total`), ...FINALS];
const HALF_PAISA = Decimal.of(5, 3);

export interface OpenLotsFile {
  asOf: LocalDate;
  clientCode: string;
  lots: OpenLot[];
  totals: OpenLotTotal[];
}

/** Drops the empty 17th field, so every record has 16. Returns false on any other count. */
export function normaliseOpenLots(recs: Rec[], r?: FileReader): boolean {
  let ok = true;
  for (const rec of recs) {
    if (rec.cells.length === 17 && rec.cells[16] === "") rec.cells = rec.cells.slice(0, 16);
    else if (rec.cells.length !== 16) {
      r?.add("field-count", rec);
      ok = false;
    }
  }
  return ok;
}

/** Total cost within ₹0.005 × lots + ₹0.005 of the printed lots (C1). */
function totalOk(t: OpenLotTotal, lots: OpenLot[]): boolean {
  if (!t.quantity.eq(sum(lots.map((l) => l.quantity)))) return false;
  const tol = HALF_PAISA.mul(Decimal.of(lots.length)).add(HALF_PAISA);
  return t.totalCost.sub(sum(lots.map((l) => l.totalCost))).abs().lte(tol);
}

/** Normalises the records to 16 fields first (see normaliseOpenLots). */
export function parseOpenLots(recs: Rec[], r: FileReader): OpenLotsFile | undefined {
  // The as-of line first, kept on the reader whatever the rest of the file holds.
  const asOf = isLabel(recs[3]) ? parseDate(recs[3].cells[0]) : undefined;
  r.asOf = asOf;
  if (!normaliseOpenLots(recs, r)) return undefined;
  for (const i of [0, 1, 5]) if (!isLabel(recs[i]) || recs[i].cells[0] === "") r.add("title-changed", recs[i]);
  if (!asOf) r.add("period-line", recs[3]);
  const clientCode = captionCode(recs[4], "five");
  if (!clientCode) r.add("title-changed", recs[4]);
  if (!isLabel(recs[6]) || recs[6].cells[0] !== "DETAILED REPORT") r.add("title-changed", recs[6]);
  if (!isLabel(recs[7]) || recs[7].cells[0] !== "Equity") r.add("unknown-section", recs[7]);

  const lots: OpenLot[] = [];
  const totals: OpenLotTotal[] = [];
  const seenGroups = new Set<string>();
  let open: string | undefined;
  let openRec: Rec | undefined;
  let groupLots: OpenLot[] = [];
  /** Lot rows the open group has, read or not, and whether any of the file's lot rows failed: a
   * total can only be checked against lots that were all read. */
  let groupRows = 0;
  let lotFailed = false;
  const looksTotal = (rec: Rec) => rec.cells[1] === "" && rec.cells[2] === "" && rec.cells[3] !== "";
  // A known label or total row in the wrong place: the rows after it can't be placed, so reading stops
  // there with one problem instead of one per following row.
  let misplaced = false;
  const outOfPlace = (rec: Rec, code: "missing-row" | "unexpected-row") => {
    r.add(code, rec);
    misplaced = true;
  };

  let i = 9;
  for (; i < recs.length && !misplaced; i++) {
    const rec = recs[i];
    const c = rec.cells;
    const known = isLabel(rec) ? KNOWN_LABELS.includes(c[0]) : looksTotal(rec) && KNOWN_TOTALS.includes(c[0]);
    if (open === undefined) {
      if (GROUPS.includes(c[0]) && isLabel(rec) && !seenGroups.has(c[0])) {
        open = c[0];
        openRec = rec;
        seenGroups.add(c[0]);
        groupLots = [];
        groupRows = 0;
      } else if (c[0] === FINALS[0] && looksTotal(rec)) {
        break;
      } else if (known) outOfPlace(rec, "unexpected-row");
      else if (isLabel(rec)) r.add("unknown-section", rec);
      else if (looksTotal(rec)) r.add("unknown-total-row", rec);
      else r.add("unexpected-row", rec);
      continue;
    }
    if (c[0] === `${open} Total` && looksTotal(rec)) {
      const t = totalRow(rec, r);
      if (groupRows === 0) r.add("empty-section", openRec);
      else if (t && groupLots.length === groupRows && !totalOk(t, groupLots)) r.add("group-total", rec);
      if (t) totals.push(t);
      open = undefined;
    } else if (c[2] !== "" && !isLabel(rec)) {
      groupRows++;
      const lot = lotRow(rec, r, open, asOf);
      if (lot) {
        lots.push(lot);
        groupLots.push(lot);
      } else lotFailed = true;
    } else if (known) outOfPlace(rec, "missing-row"); // the open group's total belongs here
    else if (looksTotal(rec)) r.add("unknown-total-row", rec);
    else if (isLabel(rec)) r.add("unknown-section", rec);
    else r.add("unexpected-row", rec);
  }
  if (misplaced) return undefined;
  if (open !== undefined) r.add("missing-row", recs[i] ?? recs[recs.length - 1]);

  for (const label of FINALS) {
    const rec = recs[i];
    if (!rec || rec.cells[0] !== label || !looksTotal(rec)) {
      r.add("missing-row", rec ?? recs[recs.length - 1]);
      break;
    }
    const t = totalRow(rec, r);
    if (t && lots.length > 0 && !lotFailed && !totalOk(t, lots)) r.add("group-total", rec);
    if (t) totals.push(t);
    i++;
  }
  if (i < recs.length && r.problems.length === 0) r.add("unexpected-row", recs[i]);
  if (lots.length === 0 && r.problems.length === 0) r.add("empty-report", recs[9] ?? recs[recs.length - 1]);
  if (!asOf || !clientCode) return undefined;
  return { asOf, clientCode, lots, totals };
}

/** Total rows fill Quantity, Total Cost, Market Value and Unrealized Gain/Loss only. */
function totalRow(rec: Rec, r: FileReader): OpenLotTotal | undefined {
  const before = r.problems.length;
  r.fixed(rec, [1, 2, 4, 6, ...range(9, 16)]);
  const quantity = r.num(rec, 3, 3);
  const totalCost = r.num(rec, 5, 2);
  if (r.problems.length > before) return undefined;
  return { label: rec.cells[0], quantity: quantity!, totalCost: totalCost! };
}

/** `asOf`: the report's date, when readable; no lot is bought after it. */
function lotRow(rec: Rec, r: FileReader, group: string, asOf: LocalDate | undefined): OpenLot | undefined {
  const before = r.problems.length;
  const name = normaliseName(rec.cells[0]);
  if (name === "") r.add("bad-cell", rec, 1);
  const buyDate = r.date(rec, 2);
  const quantity = r.num(rec, 3, 3);
  // The portal can leave out a trailing zero here, as in Brkg.; C8 still compares it to 4 decimals.
  const unitCost = r.num(rec, 4, [0, 4]);
  const totalCost = r.num(rec, 5, 2);
  const isin = r.isin(rec, 15);
  if (r.problems.length > before) return undefined;
  // Total Cost may print ₹0.00: a lot of positive cost under half a paisa rounds to it (0.001 share
  // at ₹5 is ₹0.005, half-even ₹0.00), within C8's tolerance; its unit cost stays positive (round 12).
  if (quantity!.sign() <= 0 || unitCost!.sign() <= 0 || totalCost!.sign() < 0) {
    r.add("row-shape", rec);
    return undefined;
  }
  if (asOf !== undefined && buyDate! > asOf) {
    r.add("buy-date-after-as-of", rec, 3);
    return undefined;
  }
  return {
    group, name, isin: isin!, buyDate: buyDate!, quantity: quantity!, unitCost: unitCost!, totalCost: totalCost!,
    source: r.source(rec),
  };
}
