// Test helper: renders a generated Period in the exact CSV layouts of docs/wealthspectrum-layouts.md,
// with the same made-up title block and conventions as the hand-written fixtures (tests/fixtures/).

import { type Dec, type Day, csvNum, div, dmy, fmt, round } from "./decimal.ts";
import type { Period, Totals } from "./period.ts";

export type ReportKind =
  | "transactionStatement" | "bankBook" | "openLots" | "capitalGainLoss" | "portfolioAppraisal" | "capitalRegister";
export type Rendered = Partial<Record<ReportKind, string>>;

const MANAGER = "EXAMPLE PORTFOLIO MANAGERS PVT LTD";
const ADDRESS = '"1 EXAMPLE ROAD\nEXAMPLE NAGAR\nEXAMPLE CITY 000000\nINDIA"';
const CAPTION = "EXAMPLE CLIENT";
const SCHEME = "EXAMPLE EQUITY STRATEGY";

const pad = (first: string, fields: number) => first + ",".repeat(fields - 1);
const lines = (rs: string[]) => rs.join("\n") + "\n";
const n2 = (x: Dec) => csvNum(x, 2);

function transactionStatement(p: Period): string {
  const out = [MANAGER, ADDRESS, "TRANSACTION STATEMENT", `From ${dmy(p.from)} To ${dmy(p.to)}`,
    `Account : ${p.clientCode}     ${CAPTION}`, SCHEME].map((x) => pad(x, 10));
  out.push("Transaction Description,Tran Date,Settlement Date,Security,Exchg,Quantity,Unit Price,Brkg.,STT,Settlement Amount");
  out.push(pad("Current Period Transactions", 10));
  for (const settled of [true, false]) {
    const rows = p.ts.filter((r) => r.settled === settled);
    if (rows.length === 0) continue; // a section with no trades is omitted
    out.push(pad(settled ? "Current Period Settled  Transactions" : "Current Period Not Settled Transactions", 10));
    for (const etf of [false, true]) {
      const group = rows.filter((r) => r.trade.security.etf === etf);
      if (group.length === 0) continue;
      out.push(pad(etf ? "Shares - Equity ETF" : "Shares - Listed", 10));
      for (const { trade: t, stt, settlementAmount } of group) {
        out.push([t.side, dmy(t.tradeDate), dmy(t.settlementDate), t.security.name, t.exchange, csvNum(t.quantity, 3),
          csvNum(t.unitPrice, 4), csvNum(t.brkg, 4), n2(stt), n2(settlementAmount)].join(","));
      }
    }
  }
  return lines(out);
}

function bankBook(p: Period): string {
  const out = [MANAGER, ADDRESS, "BANK BOOK", `From ${dmy(p.from)} To ${dmy(p.to)}`, SCHEME].map((x) => pad(x, 19));
  out.push("Code,Name,Bank Account,Bank Name,Transaction Description,Tran Date,Set Date,Tran Account,Symbol Code,Security,Buy/Sell Amount,Income,Expenses,Dep/With,Balance,Custodian Account,Tran Ref.,Desc/Notes,Account Code");
  const who = `${p.clientCode},${CAPTION},000000000000,EXAMPLE BANK`;
  const custodian = "EXAMPLE CUSTODIAN";
  if (p.bank.opening !== undefined) {
    out.push(`${who},Opening Balance,${dmy(p.from)},${dmy(p.from)},,,,0.00,0.00,0.00,0.00,${n2(p.bank.opening)},,,,${p.clientCode}`);
  }
  for (const r of p.bank.rows) {
    const money = [n2(r.buySell), n2(r.income), n2(r.expenses), n2(r.depWith), n2(r.balance)].join(",");
    const dates = `${dmy(r.tranDate)},${dmy(r.setDate)}`;
    if (r.kind === "Cash Deposits") {
      out.push(`${who},Cash Deposits,${dates},DIRECT,CASH,FUNDS FROM CLIENT,${money},${custodian},, ,${p.clientCode}`);
    } else {
      const notes = r.kind === "Sec. Tran. Tax" ? "Generated" : "";
      out.push(`${who},${r.kind},${dates},EXAMPLE BROKING,${r.security!.symbolCode},${r.security!.name},${money},${custodian},,${notes},${p.clientCode}`);
    }
  }
  const t = p.bank.totals;
  const sums = [n2(t.buySell), n2(t.income), n2(t.expenses), n2(t.depWith), n2(t.balance)].join(",");
  out.push(`Bank Total ,,,,,,,,,,${sums},,,,`);
  out.push(`Grand Total,,,,, , , ,,Closing Balance,${sums},,,,`);
  out.push(",".repeat(18));
  return lines(out);
}

function openLots(p: Period): string {
  const ol = p.openLots;
  const out = [MANAGER, ADDRESS, "OPEN LOTS", dmy(ol.asOf), `Account : ${p.clientCode}     ${CAPTION}`, SCHEME,
    "DETAILED REPORT", "Equity"].map((x) => pad(x, 17));
  out.push(",Account,Buy Date,Quantity,Unit Cost,Total Cost,Price,Market Value,Unrealized Gain/Loss,No.of Days Held,,FMV on 31.01.2018,Effective Cost,Price Indicator,Effective Gain,ISIN Code,");
  const total = (label: string, t: Totals) =>
    `${label},,,${csvNum(t.quantity, 3)},,${n2(t.totalCost)},,${n2(t.marketValue)},${n2(t.gain)},,,,,,,`;
  let first = true;
  for (const [label, etf, t] of [["Shares-Listed", false, ol.listed], ["Shares-Equity ETF", true, ol.etf]] as const) {
    if (!t) continue;
    const trail = first ? "," : "";
    out.push(pad(label, 16) + trail);
    for (const r of ol.lots.filter((x) => x.security.etf === etf)) {
      out.push([r.security.name, p.clientCode, dmy(r.buyDate), csvNum(r.quantity, 3), csvNum(r.unitCost, 4), n2(r.totalCost),
        csvNum(r.price, 4), n2(r.marketValue), n2(r.gain), String(r.daysHeld), "ST", "0.00", "0.00", " ", n2(r.gain),
        r.security.isin].join(",") + trail);
    }
    out.push(total(`${label} Total`, t));
    first = false;
  }
  for (const label of ["Equity Total", "Detailed Total", ""]) out.push(total(label, ol.overall));
  return lines(out);
}

const ref = (prefix: string, n: number) => `${prefix}${String(n).padStart(4, "0")}`;

function capitalGainLoss(p: Period): string {
  // Sale Ref numbers sales in file order across the history; Purchase Ref is the buy's file position.
  const sales = p.history.trades.filter((t) => t.side === "Sell").sort((a, b) => a.seq - b.seq);
  const out = ["Remarks,Gain Loss Flag,Client ID,Client Name,Security Type,ISIN,Security Code,Security,Demat,Sale Date,Sale Quantity,Sale Rate (S),Sale Amount,Sale Ref,Purchase Date,Purchase Quantity,Purchase Rate (P),Purchase Amount,Purchase Ref,Price on 31-jan-18 (M),Effective Cost/Indexed Cost,Days Held,Realized Gain/Loss,Effective Gain-LT,Lot Number,Short Position Remark"];
  for (const g of p.gains) {
    const s = g.sale.security;
    out.push(["Listed Shares/Equity Mutual Funds (STT paid on Sale)", "ST", p.clientCode, CAPTION, "Shares", s.isin,
      s.symbolCode, `${s.name}-${s.isin}`, "XX00000000000000", dmy(g.sale.tradeDate), csvNum(g.quantity, 2),
      n2(g.saleRate), n2(g.saleAmount), ref("SR", sales.indexOf(g.sale) + 1), dmy(g.buy.tradeDate), csvNum(g.quantity, 0),
      csvNum(g.purchaseRate, 4), n2(g.purchaseAmount), ref("PR", g.buy.seq + 1), "N.A.", n2(g.purchaseAmount),
      String(g.daysHeld), n2(g.gain), "0.00", String(g.lotNumber), ""].join(","));
  }
  return lines(out);
}

/** a / b as a percentage to 2 dp, grouped like other numbers and quoted when it has a comma, e.g.
 * "4.94%" or "\"1,994.02%\"". Display only. */
function pct(a: Dec, b: Dec): string {
  const v = b === 0n ? "0.00%" : `${fmt(div(a * 100n, b, 2), 2, true)}%`;
  return v.includes(",") ? `"${v}"` : v;
}
const whole = (x: Dec) => csvNum(round(x, 0), 0);

function portfolioAppraisal(p: Period): string {
  const a = p.appraisal!;
  const eqCost = a.equity.reduce((s, e) => s + e.cost, 0n);
  const eqValue = a.equity.reduce((s, e) => s + e.marketValue, 0n);
  const cashValue = a.cash + a.recPayable;
  const total = eqValue + cashValue;
  const out = ["Portfolio Appraisal", `Account : ${p.clientCode} ${CAPTION}`, SCHEME, `As of ${dmy(a.asOf)}`, "By Asset Class", ""]
    .map((x) => pad(x, 9));
  out.push("Security,Quantity,Unit Cost,Cost,Price,Market Value,Gain / Loss (+/-),% G/L,% Assets");
  out.push(",,,,,Accrued Income,,,");
  out.push(pad("Equity", 9));
  for (const e of a.equity) {
    const gl = e.marketValue - e.cost;
    out.push([e.security.name, csvNum(e.quantity, 0), n2(e.unitCost), n2(e.cost), n2(e.price), n2(e.marketValue), whole(gl),
      pct(gl, e.cost), pct(e.marketValue, total)].join(","));
  }
  out.push(`,,,${n2(eqCost)},,${n2(eqValue)},${whole(eqValue - eqCost)},${pct(eqValue - eqCost, eqCost)},${pct(eqValue, total)}`);
  out.push(pad("Cash and Equivalent", 9));
  out.push(`Cash,${csvNum(a.cash, 3)},1.00,${n2(a.cash)},1.00,${n2(a.cash)},0,0.00%,${pct(a.cash, total)}`);
  if (a.recPayable !== 0n) out.push(`Cash Rec/Payable,${csvNum(a.recPayableQuantity, 3)},1.00,${n2(a.recPayable)},1.00,${n2(a.recPayable)},0,0.00%,${pct(a.recPayable, total)}`);
  out.push(`,,,${n2(cashValue)},,${n2(cashValue)},0,0.00%,${pct(cashValue, total)}`);
  const cost = eqCost + cashValue;
  out.push(`,,,${n2(cost)},,${n2(total)},${whole(total - cost)},${pct(total - cost, cost)},100.00%`);
  return lines(out);
}

function capitalRegister(p: Period): string {
  const out = ["Capital Register", `Account : ${p.clientCode} ${CAPTION}`, SCHEME, `From ${dmy(p.from)} to ${dmy(p.to)}`].map((x) => pad(x, 10));
  out.push(",,,,<---------- Capital at Cost ----------->,,,<---- Capital flow at market value ----->,,");
  out.push("Transaction Description,Tran Date,Set Date,Desc/Notes,Credit,Debit,Balance,Credit,Debit,Balance");
  const rows = p.capital!;
  const opening = p.history.deposits.filter((d) => d.date < p.from).reduce((sum, d) => sum + d.amount, 0n);
  if (opening !== 0n) out.push(`Opening Balance,${dmy(p.from)},${dmy(p.from)},,0.00,0.00,${n2(opening)},0.00,0.00,${n2(opening)}`);
  for (const r of rows) {
    const d: Day = r.date;
    out.push(`Cash Deposits,${dmy(d)},${dmy(d)},FUNDS FROM CLIENT,${n2(r.credit)},0.00,${n2(r.balance)},${n2(r.credit)},0.00,${n2(r.balance)}`);
  }
  const sum = rows.reduce((s, r) => s + r.credit, 0n);
  const closing = opening + sum;
  out.push(`Total,,,Closing Balance,${n2(sum)},0.00,${n2(closing)},${n2(sum)},0.00,${n2(closing)}`);
  return lines(out);
}

/** Every report the period needs (spec §3.1): Capital Gain/Loss only with a sale, the Appraisal only
 * with something pending or when generated for a settled period, and the optional Capital Register:
 * an inception period's lists its deposits; a later period's starts with a brought-forward
 * balance and can contain just that balance and its footer. */
export function render(p: Period): Rendered {
  const out: Rendered = {
    transactionStatement: transactionStatement(p),
    bankBook: bankBook(p),
    openLots: openLots(p),
  };
  if (p.gains.length > 0) out.capitalGainLoss = capitalGainLoss(p);
  if (p.appraisal) out.portfolioAppraisal = portfolioAppraisal(p);
  if (p.capital) out.capitalRegister = capitalRegister(p);
  return out;
}

