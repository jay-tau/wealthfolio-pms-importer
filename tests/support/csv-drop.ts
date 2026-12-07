// Test helper: a small drop written as the three required WealthSpectrum CSVs (Transaction
// Statement, Bank Book, Open Lots) in the fixtures' layouts, then read back with the real parser, so
// a test's figures go through the parser's own limits (15 integer digits, decimals, sections).
// Made-up names, codes and figures only. It writes trades with no brokerage only (brokerage per
// share unit costs this helper doesn't compute): a buy's Settlement Amount = quantity × price + STT,
// a sale's quantity × price − STT (or a printed one given); unit cost = price, total cost =
// quantity × price. Sales' Capital Gain/Loss rows, the Open Lots held (by default one per buy) and
// a Portfolio Appraisal's cash rows are given by the test (round 7).

import { Decimal, type Statement, readDrop } from "../../src/wealthspectrum/index.ts";

export const SECURITIES = {
  ETF: { name: "EXAMPLE NIFTY 50 ETF", symbol: "EXETF", isin: "INF000Z01018", etf: true },
  IND: { name: "EXAMPLE INDUSTRIES LTD", symbol: "EXIND", isin: "INE000X01014", etf: false },
} as const;
export type Sec = keyof typeof SECURITIES;

/** A buy of `qty` shares (default 1, at most 3 decimals) at `price`, with no brokerage. */
export interface CsvTrade {
  side?: "Buy" | "Sell";
  /** The printed Settlement Amount, if not the computed one. */
  settlement?: string;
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
  | { kind: "sell"; sec?: Sec; date: string; set?: string; amount: string; balance: string }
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
const amountOf = (t: CsvTrade) => t.settlement ?? (t.side === "Sell" ? costOf(t).sub(D(t.stt ?? "0")) : costOf(t).add(D(t.stt ?? "0"))).toString();

/** A Capital Gain/Loss row (whole-share quantity: the report prints Purchase Quantity with no decimals). The
 * rates, which the parser doesn't read, are printed as the amounts. */
export interface CsvGain { sec?: Sec; saleDate: string; qty: string; saleAmount: string; ref: string; purchaseDate: string; purchaseAmount: string; gain: string }
/** An Open Lots row: a lot held at `to`. */
export interface CsvLot { sec?: Sec; date: string; qty?: string; price: string }

/** The three CSV texts of a drop over [from, to]. */
export function csvTexts(spec: {
  from: string; to: string; trades: CsvTrade[]; rows: CsvRow[]; opening?: string; code?: string;
  gains?: CsvGain[]; lots?: CsvLot[]; appraisal?: { cash: string; recPayable: string };
  /** The Capital Register's credits, by set date. */
  register?: { date: string; amount: string }[];
}): string[] {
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
        ts.push([t.side ?? "Buy", dmy(t.date), dmy(t.settle ?? t.date), SECURITIES[t.sec ?? "ETF"].name, "NSE", num(qtyOf(t), 3), num(t.price, 4),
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
      const signed = r.kind === "sell" ? D(r.amount) : D(r.amount).neg();
      buySell = buySell.add(signed);
      bb.push(`${pre},${r.kind === "sell" ? "Sell" : "Buy"},${dmy(r.date)},${set},EXAMPLE BROKING,${s.symbol},${s.name},${num(signed.toString(), 2)},0.00,0.00,0.00,${num(r.balance, 2)},EXAMPLE CUSTODIAN,,,${code}`);
    }
  }
  const last = spec.rows.length ? spec.rows[spec.rows.length - 1].balance : spec.opening ?? "0";
  const sums = `${num(buySell.toString(), 2)},0.00,${num(expenses.toString(), 2)},${num(depWith.toString(), 2)},${num(last, 2)},,,,`;
  bb.push(`Bank Total ,,,,,,,,,,${sums}`);
  bb.push(`Grand Total,,,,, , , ,,Closing Balance,${sums}`);
  bb.push(",".repeat(18));
  // Open Lots: the lots given, else one lot per buy, held at `to` (made-up market values at cost).
  const held: CsvLot[] = spec.lots ?? spec.trades.filter((t) => (t.side ?? "Buy") === "Buy");
  const ol = [...HEAD, "OPEN LOTS", dmy(spec.to), ACCOUNT(code), "EXAMPLE EQUITY STRATEGY", "DETAILED REPORT", "Equity"].map((x) => pad(x, 17));
  ol.push(",Account,Buy Date,Quantity,Unit Cost,Total Cost,Price,Market Value,Unrealized Gain/Loss,No.of Days Held,,FMV on 31.01.2018,Effective Cost,Price Indicator,Effective Gain,ISIN Code,");
  let allQty = D("0");
  let allCost = D("0");
  for (const etf of [false, true]) {
    const lots = held.filter((t) => SECURITIES[t.sec ?? "ETF"].etf === etf);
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
  const out = [lines(ts), lines(bb), lines(ol)];
  if (spec.gains) {
    const cg = ["Remarks,Gain Loss Flag,Client ID,Client Name,Security Type,ISIN,Security Code,Security,Demat,Sale Date,Sale Quantity,Sale Rate (S),Sale Amount,Sale Ref,Purchase Date,Purchase Quantity,Purchase Rate (P),Purchase Amount,Purchase Ref,Price on 31-jan-18 (M),Effective Cost/Indexed Cost,Days Held,Realized Gain/Loss,Effective Gain-LT,Lot Number,Short Position Remark"];
    spec.gains.forEach((g, k) => {
      const s = SECURITIES[g.sec ?? "ETF"];
      const days = Math.round((Date.parse(g.saleDate) - Date.parse(g.purchaseDate)) / 86_400_000);
      cg.push(["Listed Shares/Equity Mutual Funds (STT paid on Sale)", "ST", code, "EXAMPLE CLIENT", "Shares", s.isin, s.symbol, `${s.name}-${s.isin}`, "XX00000000000000",
        dmy(g.saleDate), num(g.qty, 2), num(g.saleAmount, 2), num(g.saleAmount, 2), g.ref, dmy(g.purchaseDate), num(g.qty, 0),
        num(g.purchaseAmount, 4), num(g.purchaseAmount, 2), `PR${String(k + 1).padStart(4, "0")}`, "N.A.", num(g.purchaseAmount, 2), String(days), num(g.gain, 2), "0.00", "1", ""].join(","));
    });
    out.push(lines(cg));
  }
  if (spec.appraisal) {
    // One equity row per lot held, at cost; then the cash rows given.
    const pa = ["Portfolio Appraisal", ACCOUNT(code).replace(/ +/, " "), "EXAMPLE EQUITY STRATEGY", `As of ${dmy(spec.to)}`, "By Asset Class", ""].map((x) => pad(x, 9));
    pa.push("Security,Quantity,Unit Cost,Cost,Price,Market Value,Gain / Loss (+/-),% G/L,% Assets", ",,,,,Accrued Income,,,", pad("Equity", 9));
    for (const l of held) {
      const c = D(l.qty ?? "1").mul(D(l.price)).toString();
      pa.push([SECURITIES[l.sec ?? "ETF"].name, l.qty ?? "1", num(l.price, 2), num(c, 2), num(l.price, 2), num(c, 2), "0", "0.00%", "0.00%"].join(","));
    }
    pa.push(",,,1.00,,1.00,0,0.00%,0.00%", pad("Cash and Equivalent", 9));
    const { cash, recPayable } = spec.appraisal;
    pa.push(["Cash", num(cash, 3), "1.00", num(cash, 2), "1.00", num(cash, 2), "0", "0.00%", "0.00%"].join(","));
    pa.push(["Cash Rec/Payable", num(recPayable, 3), "1.00", num(recPayable, 2), "1.00", num(recPayable, 2), "0", "0.00%", "0.00%"].join(","));
    pa.push(",,,1.00,,1.00,0,0.00%,0.00%", ",,,1.00,,1.00,0,0.00%,0.00%");
    out.push(lines(pa));
  }
  if (spec.register) {
    const cr = ["Capital Register", ACCOUNT(code).replace(/ +/, " "), "EXAMPLE EQUITY STRATEGY", `From ${dmy(spec.from)} to ${dmy(spec.to)}`].map((x) => pad(x, 10));
    cr.push(",,,,<---------- Capital at Cost ----------->,,,<---- Capital flow at market value ----->,,");
    cr.push("Transaction Description,Tran Date,Set Date,Desc/Notes,Credit,Debit,Balance,Credit,Debit,Balance");
    let bal = D("0");
    for (const c of spec.register) {
      bal = bal.add(D(c.amount));
      cr.push(["Cash Deposits", dmy(c.date), dmy(c.date), "FUNDS FROM CLIENT", num(c.amount, 2), "0.00", num(bal.toString(), 2), num(c.amount, 2), "0.00", num(bal.toString(), 2)].join(","));
    }
    cr.push(["Total", "", "", "Closing Balance", num(bal.toString(), 2), "0.00", num(bal.toString(), 2), num(bal.toString(), 2), "0.00", num(bal.toString(), 2)].join(","));
    out.push(lines(cr));
  }
  return out;
}

/** The drop read back by the parser; throws on any parser problem. */
export function csvDrop(spec: Parameters<typeof csvTexts>[0]): Statement {
  const r = readDrop(csvTexts(spec));
  if (r.problems.length || !r.statement) throw new Error(`csvDrop: ${JSON.stringify(r.problems)}`);
  return r.statement;
}
