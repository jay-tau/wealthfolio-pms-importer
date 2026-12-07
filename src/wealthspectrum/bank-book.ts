// Bank Book (Detail Report), docs/wealthspectrum-layouts.md. 19 fields per record.

import { FileReader, type Rec, isLabel, normaliseName, range } from "./csv.ts";
import type { Decimal } from "./decimal.ts";
import { periodLine } from "./transaction-statement.ts";
import type { Amounts, LedgerKind, LedgerRow, LocalDate, Source } from "./types.ts";

export const BB_TITLE = "BANK BOOK";
export const BB_HEADER =
  "Code,Name,Bank Account,Bank Name,Transaction Description,Tran Date,Set Date,Tran Account,Symbol Code,Security,Buy/Sell Amount,Income,Expenses,Dep/With,Balance,Custodian Account,Tran Ref.,Desc/Notes,Account Code";
const KINDS: readonly LedgerKind[] = ["Cash Deposits", "Buy", "Sell", "Sec. Tran. Tax"];

export interface BankBookFile {
  from: LocalDate;
  to: LocalDate;
  clientCode: string;
  openingBalance?: Decimal;
  ledger: LedgerRow[];
  footers: { bankTotal: Amounts; grandTotal: Amounts };
  sources: { opening?: Source; bankTotal: Source; grandTotal: Source };
}

function amounts(rec: Rec, r: FileReader): Amounts | undefined {
  const before = r.problems.length;
  const [buySell, income, expenses, depWith, balance] = [10, 11, 12, 13, 14].map((i) => r.num(rec, i, 2));
  if (r.problems.length > before) return undefined;
  return { buySell: buySell!, income: income!, expenses: expenses!, depWith: depWith!, balance: balance! };
}

/** C1 row shapes: the kind's own movement column has its sign, the other three are 0. */
function shapeOk(kind: LedgerKind | "Opening Balance", a: Amounts): boolean {
  const own: Record<string, [keyof Amounts, 1 | -1] | undefined> = {
    "Opening Balance": undefined,
    "Cash Deposits": ["depWith", 1],
    Buy: ["buySell", -1],
    Sell: ["buySell", 1],
    "Sec. Tran. Tax": ["expenses", 1],
  };
  const spec = own[kind];
  for (const col of ["buySell", "income", "expenses", "depWith"] as const) {
    const want = spec && spec[0] === col ? spec[1] : 0;
    if (a[col].sign() !== want) return false;
  }
  return true;
}

export function parseBankBook(recs: Rec[], r: FileReader): BankBookFile | undefined {
  if (!r.width(recs, 19)) return undefined;
  for (const i of [0, 1, 4]) if (!isLabel(recs[i]) || recs[i].cells[0] === "") r.add("title-changed", recs[i]);
  const period = periodLine(recs[3], "To");
  if (!period) r.add("period-line", recs[3]);

  let clientCode: string | undefined;
  const code = (rec: Rec) => {
    const v = rec.cells[0];
    if (v === "") r.add("no-client-code", rec, 1);
    else if (clientCode === undefined) clientCode = v;
    else if (v !== clientCode) r.add("client-code-in-file", rec, 1);
  };

  const ledger: LedgerRow[] = [];
  let openingBalance: Decimal | undefined;
  let openingSource: Source | undefined;
  let i = 6;
  for (; i < recs.length; i++) {
    const rec = recs[i];
    const c = rec.cells;
    if (c[0] === "Bank Total " || c[0] === "Grand Total") break; // the footers (a missing Bank Total is reported there)
    if (c.every((x) => x === "")) break;
    if (c[4] === "") {
      r.add(isLabel(rec) ? "unknown-section" : "unknown-total-row", rec);
      continue;
    }
    if (c[4] === "Opening Balance") {
      if (i !== 6) {
        r.add("unexpected-row", rec);
        continue;
      }
      code(rec);
      const before = r.problems.length;
      const tranDate = r.date(rec, 5);
      const setDate = r.date(rec, 6);
      const a = amounts(rec, r);
      if (r.problems.length > before) continue;
      if (!shapeOk("Opening Balance", a!)) r.add("row-shape", rec);
      if (period && (tranDate !== period.from || setDate !== period.from)) r.add("opening-date", rec);
      openingBalance = a!.balance;
      openingSource = r.source(rec);
      continue;
    }
    const kind = KINDS.find((k) => k === c[4]);
    if (!kind) {
      r.add("unknown-row-kind", rec, 5);
      continue;
    }
    code(rec);
    const before = r.problems.length;
    const tranDate = r.date(rec, 5);
    const setDate = r.date(rec, 6);
    let name: string | undefined;
    if (kind !== "Cash Deposits") {
      name = normaliseName(c[9]);
      if (name === "") r.add("bad-cell", rec, 10);
    }
    const a = amounts(rec, r);
    if (r.problems.length > before) continue;
    if (!shapeOk(kind, a!)) {
      r.add("row-shape", rec);
      continue;
    }
    // Detail rows are in settlement order (same-day order is the PMS's own); the Opening Balance
    // isn't a detail row.
    const previous = ledger[ledger.length - 1];
    if (previous && setDate! < previous.setDate) {
      r.add("set-date-order", rec, 7);
      continue;
    }
    const row: LedgerRow = { kind, tranDate: tranDate!, setDate: setDate!, ...a!, source: r.source(rec) };
    if (name !== undefined) row.name = name;
    ledger.push(row);
  }

  // Footers: "Bank Total ", "Grand Total", then one record of empty fields, then the end.
  const bt = recs[i];
  const gt = recs[i + 1];
  const end = recs[i + 2];
  let bankTotal: Amounts | undefined;
  let grandTotal: Amounts | undefined;
  if (bt?.cells[0] !== "Bank Total ") r.add("missing-row", bt ?? recs[recs.length - 1]);
  else if (r.fixed(bt, range(1, 10)) && r.fixed(bt, range(15, 19))) bankTotal = amounts(bt, r);
  if (bankTotal) {
    if (gt?.cells[0] !== "Grand Total") r.add("missing-row", gt ?? bt);
    else if (r.fixed(gt, range(1, 5)) && r.fixed(gt, [5, 6, 7], " ") && r.fixed(gt, [8]) && r.fixed(gt, [9], "Closing Balance") && r.fixed(gt, range(15, 19))) {
      grandTotal = amounts(gt, r);
    }
  }
  if (grandTotal) {
    if (!end || end.cells.some((x) => x !== "")) r.add("missing-row", end ?? gt);
    else if (recs.length > i + 3) r.add("unexpected-row", recs[i + 3]);
  }
  // A period with no settlement, deposit or STT row prints only its Opening Balance (spec §6 C5); with
  // no Opening Balance either, the report has no rows at all, which hasn't been seen.
  if (ledger.length === 0 && openingBalance === undefined && r.problems.length === 0) r.add("empty-report", recs[6]);
  if (!period || !clientCode || !bankTotal || !grandTotal) return undefined;
  const sources: BankBookFile["sources"] = { bankTotal: r.source(bt!), grandTotal: r.source(gt!) };
  if (openingSource) sources.opening = openingSource;
  const out: BankBookFile = { ...period, clientCode, ledger, footers: { bankTotal, grandTotal }, sources };
  if (openingBalance !== undefined) out.openingBalance = openingBalance;
  return out;
}
