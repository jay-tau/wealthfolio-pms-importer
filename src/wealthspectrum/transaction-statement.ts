// Transaction Statement (Regular), docs/wealthspectrum-layouts.md. 10 fields per record.

import { FileReader, type Rec, captionCode, isLabel, normaliseName, parseDate } from "./csv.ts";
import type { LocalDate, Trade } from "./types.ts";

export const TS_TITLE = "TRANSACTION STATEMENT";
export const TS_HEADER =
  "Transaction Description,Tran Date,Settlement Date,Security,Exchg,Quantity,Unit Price,Brkg.,STT,Settlement Amount";
const SECTIONS = ["Current Period Settled  Transactions", "Current Period Not Settled Transactions"] as const;
const GROUPS = ["Shares - Listed", "Shares - Equity ETF"];

export interface TransactionStatementFile {
  from: LocalDate;
  to: LocalDate;
  clientCode: string;
  trades: Trade[];
}

/** "From DD/MM/YYYY To DD/MM/YYYY" (`to` is "To" here and in the Bank Book, "to" in the Capital Register). */
export function periodLine(rec: Rec | undefined, to: "To" | "to"): { from: LocalDate; to: LocalDate } | undefined {
  if (!isLabel(rec)) return undefined;
  const m = new RegExp(`^From (\\S+) ${to} (\\S+)$`).exec(rec!.cells[0]);
  const from = m ? parseDate(m[1]) : undefined;
  const end = m ? parseDate(m[2]) : undefined;
  return from && end && from <= end ? { from, to: end } : undefined;
}

export function parseTransactionStatement(recs: Rec[], r: FileReader): TransactionStatementFile | undefined {
  if (!r.width(recs, 10)) return undefined;
  for (const i of [0, 1, 5]) if (!isLabel(recs[i]) || recs[i].cells[0] === "") r.add("title-changed", recs[i]);
  const period = periodLine(recs[3], "To");
  if (!period) r.add("period-line", recs[3]);
  const clientCode = captionCode(recs[4], "five");
  if (!clientCode) r.add("title-changed", recs[4]);
  if (!isLabel(recs[7]) || recs[7]?.cells[0] !== "Current Period Transactions") r.add("missing-row", recs[7] ?? recs[recs.length - 1]);

  const trades: Trade[] = [];
  let section = -1;
  let sectionRows = 0;
  let group: string | undefined;
  let groupRows = 0;
  let groupRec: Rec | undefined;
  let sectionRec: Rec | undefined;
  /** The groups the open section has had: each appears once per section. */
  let sectionGroups = new Set<string>();
  const closeGroup = () => {
    if (group !== undefined && groupRows === 0) r.add("empty-section", groupRec);
    group = undefined;
  };
  const closeSection = () => {
    closeGroup();
    if (section >= 0 && sectionRows === 0) r.add("empty-section", sectionRec);
  };

  for (const rec of recs.slice(8)) {
    const c = rec.cells;
    if (isLabel(rec)) {
      const s = (SECTIONS as readonly string[]).indexOf(c[0]);
      if (s >= 0) {
        if (s <= section) {
          r.add("unexpected-row", rec);
          continue;
        }
        closeSection();
        section = s;
        sectionRows = 0;
        sectionRec = rec;
        sectionGroups = new Set();
      } else if (GROUPS.includes(c[0])) {
        if (section < 0) {
          r.add("unexpected-row", rec);
          continue;
        }
        // A group twice in one section is out of place; its trades are still read as that group's,
        // so they aren't each reported too.
        if (sectionGroups.has(c[0])) r.add("unexpected-row", rec);
        sectionGroups.add(c[0]);
        closeGroup();
        group = c[0];
        groupRows = 0;
        groupRec = rec;
      } else {
        // A label the layout has, out of place, isn't an unknown one (spec §9).
        r.add(c[0] === "Current Period Transactions" ? "unexpected-row" : "unknown-section", rec);
      }
      continue;
    }
    if (c[0] !== "Buy" && c[0] !== "Sell") {
      r.add("unknown-row-kind", rec);
      continue;
    }
    if (group === undefined) {
      r.add("unexpected-row", rec);
      continue;
    }
    groupRows++;
    sectionRows++;
    const trade = parseTrade(rec, r, section === 0, trades.length);
    if (trade) trades.push(trade);
  }
  closeSection();
  if (section < 0 || (trades.length === 0 && r.problems.length === 0)) r.add("empty-report", recs[recs.length - 1]);
  if (!period || !clientCode) return undefined;
  return { ...period, clientCode, trades };
}

function parseTrade(rec: Rec, r: FileReader, settled: boolean, position: number): Trade | undefined {
  const c = rec.cells;
  const before = r.problems.length;
  const tradeDate = r.date(rec, 1);
  const settlementDate = r.date(rec, 2);
  const name = normaliseName(c[3]);
  if (name === "") r.add("bad-cell", rec, 4);
  const exchange = c[4];
  if (exchange !== "NSE" && exchange !== "BSE") r.add("unknown-exchange", rec, 5);
  const quantity = r.num(rec, 5, 3);
  const unitPrice = r.num(rec, 6, 4);
  const brkg = r.num(rec, 7, [0, 4]);
  const stt = r.num(rec, 8, 2);
  const settlementAmount = r.num(rec, 9, 2);
  if (r.problems.length > before) return undefined;
  // C1: quantity and unit price > 0, where a sale's unit price is net of Brkg. (spec §3.2), so its
  // Brkg. must be below its Unit Price.
  const sale = c[0] === "Sell";
  if (quantity!.sign() <= 0 || unitPrice!.sign() <= 0 || brkg!.sign() < 0 || stt!.sign() < 0 || settlementAmount!.sign() < 0 ||
    (sale && !brkg!.lt(unitPrice!))) {
    r.add("row-shape", rec);
    return undefined;
  }
  return {
    side: sale ? "SELL" : "BUY",
    tradeDate: tradeDate!,
    settlementDate: settlementDate!,
    name,
    exchange: exchange as "NSE" | "BSE",
    quantity: quantity!,
    unitPrice: unitPrice!,
    brkg: brkg!,
    stt: stt!,
    settlementAmount: settlementAmount!,
    settled,
    position,
    source: r.source(rec),
  };
}
