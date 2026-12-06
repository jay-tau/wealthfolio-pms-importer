// Test helper: a small drop written as the three required WealthSpectrum CSVs (Transaction
// Statement, Bank Book, Open Lots) in the fixtures' layouts, then read back with the real parser, so
// a test's figures go through the parser's own limits (15 integer digits, decimals, sections).
// Made-up names, codes and figures only. It writes buys with no brokerage only (a sale would need
// the Capital Gain/Loss report, and brokerage per share unit costs this helper doesn't compute):
// Settlement Amount = quantity × price + STT, unit cost = price, total cost = quantity × price.

import { Decimal, type Statement, readDrop } from "../../src/wealthspectrum/index.ts";

export const SECURITIES = {
  ETF: { name: "EXAMPLE NIFTY 50 ETF", symbol: "EXETF", isin: "INF000Z01018", etf: true },
  IND: { name: "EXAMPLE INDUSTRIES LTD", symbol: "EXIND", isin: "INE000X01014", etf: false },
} as const;
export type Sec = keyof typeof SECURITIES;

/** A buy of `qty` shares (default 1, at most 3 decimals) at `price`, with no brokerage. */
export interface CsvTrade {
  sec?: Sec;
  date: string;
  /** Settlement date (default `date`). */
  settle?: string;
  qty?: string;
  price: string;
  stt?: string;
}

export type CsvRow =
  | { kind: "dep"; date: string; amount: string; balance: string }
  | { kind: "buy"; sec?: Sec; date: string; set?: string; amount: string; balance: string }
  | { kind: "stt"; sec?: Sec; date: string; set?: string; amount: string; balance: string };

const D = Decimal.parse;
const dmy = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
/** Fixed decimals, thousands grouped, quoted when grouped. */
function num(text: string, dp: number): string {
  const s = D(text).round(dp).toFixed(dp);
  const neg = s.startsWith("-");
  const [int, frac] = (neg ? s.slice(1) : s).split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const out = `${neg ? "-" : ""}${grouped}${frac === undefined ? "" : "." + frac}`;
  return out.includes(",") ? `"${out}"` : out;
}
const pad = (first: string, fields: number) => first + ",".repeat(fields - 1);
const lines = (rs: string[]) => rs.join("\n") + "\n";
const HEAD = ["EXAMPLE PORTFOLIO MANAGERS PVT LTD", '"1 EXAMPLE ROAD\nEXAMPLE NAGAR\nEXAMPLE CITY 000000\nINDIA"'];
const ACCOUNT = (code: string) => `Account : ${code}     EXAMPLE CLIENT`;

const qtyOf = (t: CsvTrade) => t.qty ?? "1";
const costOf = (t: CsvTrade) => D(qtyOf(t)).mul(D(t.price));
const amountOf = (t: CsvTrade) => costOf(t).add(D(t.stt ?? "0")).toString();

/** The three CSV texts of a drop over [from, to]. */
export function csvTexts(spec: { from: string; to: string; trades: CsvTrade[]; rows: CsvRow[]; opening?: string; code?: string }): string[] {
  const code = spec.code ?? "ZZ0001";
  const period = `From ${dmy(spec.from)} To ${dmy(spec.to)}`;
  // Transaction Statement.
  const ts = [...HEAD, "TRANSACTION STATEMENT", period, ACCOUNT(code), "EXAMPLE EQUITY STRATEGY"].map((x) => pad(x, 10));
  ts.push("Transaction Description,Tran Date,Settlement Date,Security,Exchg,Quantity,Unit Price,Brkg.,STT,Settlement Amount");
  ts.push(pad("Current Period Transactions", 10));
  for (const settled of [true, false]) {
    const rows = spec.trades.filter((t) => ((t.settle ?? t.date) <= spec.to) === settled);
    if (rows.length === 0) continue;
    ts.push(pad(settled ? "Current Period Settled  Transactions" : "Current Period Not Settled Transactions", 10));
    for (const etf of [false, true]) {
      const group = rows.filter((t) => SECURITIES[t.sec ?? "ETF"].etf === etf);
      if (group.length === 0) continue;
      ts.push(pad(etf ? "Shares - Equity ETF" : "Shares - Listed", 10));
      for (const t of group) {
        ts.push(["Buy", dmy(t.date), dmy(t.settle ?? t.date), SECURITIES[t.sec ?? "ETF"].name, "NSE", num(qtyOf(t), 3), num(t.price, 4),
          num("0", 4), num(t.stt ?? "0", 2), num(amountOf(t), 2)].join(","));
      }
    }
  }
  // Bank Book.
  const bb = [...HEAD, "BANK BOOK", period, "EXAMPLE EQUITY STRATEGY"].map((x) => pad(x, 19));
  bb.push("Code,Name,Bank Account,Bank Name,Transaction Description,Tran Date,Set Date,Tran Account,Symbol Code,Security,Buy/Sell Amount,Income,Expenses,Dep/With,Balance,Custodian Account,Tran Ref.,Desc/Notes,Account Code");
  const pre = `${code},EXAMPLE CLIENT,000000000000,EXAMPLE BANK`;
  if (spec.opening !== undefined) bb.push(`${pre},Opening Balance,${dmy(spec.from)},${dmy(spec.from)},,,,0.00,0.00,0.00,0.00,${num(spec.opening, 2)},,,,${code}`);
  let buySell = D("0");
  let expenses = D("0");
  let depWith = D("0");
  for (const r of spec.rows) {
    if (r.kind === "dep") {
      depWith = depWith.add(D(r.amount));
      bb.push(`${pre},Cash Deposits,${dmy(r.date)},${dmy(r.date)},DIRECT,CASH,FUNDS FROM CLIENT,0.00,0.00,0.00,${num(r.amount, 2)},${num(r.balance, 2)},EXAMPLE CUSTODIAN,, ,${code}`);
      continue;
    }
    const s = SECURITIES[r.sec ?? "ETF"];
    const set = dmy(r.set ?? r.date);
    if (r.kind === "stt") {
      expenses = expenses.add(D(r.amount));
      bb.push(`${pre},Sec. Tran. Tax,${dmy(r.date)},${set},EXAMPLE BROKING,${s.symbol},${s.name},0.00,0.00,${num(r.amount, 2)},0.00,${num(r.balance, 2)},EXAMPLE CUSTODIAN,,Generated,${code}`);
    } else {
      const signed = D(r.amount).neg();
      buySell = buySell.add(signed);
      bb.push(`${pre},Buy,${dmy(r.date)},${set},EXAMPLE BROKING,${s.symbol},${s.name},${num(signed.toString(), 2)},0.00,0.00,0.00,${num(r.balance, 2)},EXAMPLE CUSTODIAN,,,${code}`);
    }
  }
  const last = spec.rows.length ? spec.rows[spec.rows.length - 1].balance : spec.opening ?? "0";
  const sums = `${num(buySell.toString(), 2)},0.00,${num(expenses.toString(), 2)},${num(depWith.toString(), 2)},${num(last, 2)},,,,`;
  bb.push(`Bank Total ,,,,,,,,,,${sums}`);
  bb.push(`Grand Total,,,,, , , ,,Closing Balance,${sums}`);
  bb.push(",".repeat(18));
  // Open Lots: one lot per buy held at `to` (made-up market values at cost).
  const ol = [...HEAD, "OPEN LOTS", dmy(spec.to), ACCOUNT(code), "EXAMPLE EQUITY STRATEGY", "DETAILED REPORT", "Equity"].map((x) => pad(x, 17));
  ol.push(",Account,Buy Date,Quantity,Unit Cost,Total Cost,Price,Market Value,Unrealized Gain/Loss,No.of Days Held,,FMV on 31.01.2018,Effective Cost,Price Indicator,Effective Gain,ISIN Code,");
  let allQty = D("0");
  let allCost = D("0");
  for (const etf of [false, true]) {
    const lots = spec.trades.filter((t) => SECURITIES[t.sec ?? "ETF"].etf === etf);
    if (lots.length === 0) continue;
    const label = etf ? "Shares-Equity ETF" : "Shares-Listed";
    ol.push(pad(label, 17));
    let qty = D("0");
    let cost = D("0");
    for (const t of lots) {
      const s = SECURITIES[t.sec ?? "ETF"];
      const total = costOf(t);
      qty = qty.add(D(qtyOf(t)));
      cost = cost.add(total.round(2));
      const days = Math.round((Date.parse(spec.to) - Date.parse(t.date)) / 86_400_000);
      const cost2 = total.round(2).toString();
      const unit4 = D(t.price).round(4).toString();
      ol.push([s.name, code, dmy(t.date), num(qtyOf(t), 3), num(unit4, 4), num(cost2, 2), num(unit4, 4), num(cost2, 2), "0.00", String(days), "ST", "0.00", "0.00", " ", "0.00", s.isin, ""].join(","));
    }
    ol.push(`${label} Total,,,${num(qty.toString(), 3)},,${num(cost.toString(), 2)},,${num(cost.toString(), 2)},0.00,,,,,,,`);
    allQty = allQty.add(qty);
    allCost = allCost.add(cost);
  }
  for (const label of ["Equity Total", "Detailed Total", ""]) ol.push(`${label},,,${num(allQty.toString(), 3)},,${num(allCost.toString(), 2)},,${num(allCost.toString(), 2)},0.00,,,,,,,`);
  return [lines(ts), lines(bb), lines(ol)];
}

/** The drop read back by the parser; throws on any parser problem. */
export function csvDrop(spec: Parameters<typeof csvTexts>[0]): Statement {
  const r = readDrop(csvTexts(spec));
  if (r.problems.length || !r.statement) throw new Error(`csvDrop: ${JSON.stringify(r.problems)}`);
  return r.statement;
}
