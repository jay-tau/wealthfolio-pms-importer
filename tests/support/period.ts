// Test helper (spec §11): a generator of made-up, internally consistent WealthSpectrum histories, and
// the statement data of any period cut from one. render.ts prints a Period in the exact CSV layouts of
// docs/wealthspectrum-layouts.md; tamper.ts makes variants that must fail a named check.
//
// Model (the same one the hand-written fixtures in tests/fixtures/ use; see their README):
// - amount = quantity × (Unit Price ± Brkg.), exact. STT = 0.1% of quantity × Unit Price, unrounded,
//   except on ETF buys (0). Settlement Amount = amount ± exact STT, printed to the paisa.
// - Buys settle on the trade date. The synthetic settlement calendar delays sale settlements only:
//   a sale settles on the first weekday after its trade date that isn't a settlement holiday. The
//   history draws the calendar once (no two holidays in a row), so every sale on a day settles on
//   the same date and no sale settles on a holiday. ETFs are only bought, never sold (an ETF sale
//   isn't a seen Capital Gain/Loss shape).
// - The Bank Book's printed Balance is the exact running balance (exact amounts and exact STT)
//   rounded half-even or half-up, as the history draws. Within a day: deposits, then Buy/Sell rows by
//   trade date and file order, then STT rows in the same order.
// - Every day has at least one buy, and the first day buys an ETF that's never sold, so every period
//   has trades, Bank Book rows and open lots (empty reports are refused by the parser).

import * as gs from "@hegeldev/hegel/generators";
import type { TestCase } from "@hegeldev/hegel";
import { type Day, type Dec, type Rounding, addDays, daysBetween, dec, div, mul, nextWeekday, round, units, weekday } from "./decimal.ts";

export interface Security {
  name: string;
  isin: string;
  symbolCode: string;
  etf: boolean;
}

export const SECURITIES: readonly Security[] = [
  { name: "EXAMPLE INDUSTRIES LTD", isin: "INE000X01014", symbolCode: "EXIND", etf: false },
  { name: "EXAMPLE POWER LTD", isin: "INE000Y01012", symbolCode: "EXPOW", etf: false },
  { name: "EXAMPLE TEXTILES LTD", isin: "INE000W01016", symbolCode: "EXTEX", etf: false },
  { name: "EXAMPLE NIFTY 50 ETF", isin: "INF000Z01018", symbolCode: "EXETF", etf: true },
];
const ETF = SECURITIES[3];

export type Side = "Buy" | "Sell";

export interface Trade {
  /** File position across the history: the Transaction Statement order among same-day trades. */
  seq: number;
  side: Side;
  security: Security;
  exchange: "NSE" | "BSE";
  tradeDate: Day;
  settlementDate: Day;
  quantity: Dec;
  unitPrice: Dec;
  brkg: Dec;
  sttExact: Dec;
}

export interface Deposit {
  seq: number;
  date: Day;
  amount: Dec;
}

export interface History {
  clientCode: string;
  inception: Day;
  days: Day[];
  rounding: Rounding;
  deposits: Deposit[];
  trades: Trade[];
  /** Closing price per day and ISIN, 4 dp. */
  closes: Record<Day, Record<string, Dec>>;
  /** Settlement holidays (weekdays with trading but no sale settlement; buys still settle on their
   * trade date), ascending. */
  holidays?: Day[];
}

export const netUnit = (t: Trade): Dec => (t.side === "Buy" ? t.unitPrice + t.brkg : t.unitPrice - t.brkg);
export const amount = (t: Trade): Dec => mul(t.quantity, netUnit(t));
/** Settlement Amount before printing: + for a sale, and positive for a buy too (as printed). */
export const settlementExact = (t: Trade): Dec => (t.side === "Buy" ? amount(t) + t.sttExact : amount(t) - t.sttExact);

export interface HistoryOptions {
  /** Fewest trading days, inclusive (default 1). */
  minDays?: number;
  /** Most trading days, inclusive (default 6). */
  maxDays?: number;
  /** Draw some buys whose amount is an exact half paisa (default true). */
  ties?: boolean;
  /** Draw some settlement holidays, so sales before them settle two weekdays later (default true). */
  settlementHolidays?: boolean;
}

/** The first weekday after `day` that isn't a settlement holiday. */
export function settlementDay(day: Day, holidays: ReadonlySet<Day>): Day {
  let d = nextWeekday(day);
  while (holidays.has(d)) d = nextWeekday(d);
  return d;
}

/** Spec §7.2's gap rule: a drop must start on or before the record's `to` + 1 calendar day,
 * weekends included. Monotonic: any earlier start is accepted too. */
export function startsWithoutGap(previousTo: Day, from: Day): boolean {
  return from <= addDays(previousTo, 1);
}

const int = (min: number, max: number) => gs.integers({ minValue: min, maxValue: max });

function drawHistory(tc: TestCase, o: HistoryOptions): History {
  const nDays = tc.draw(int(o.minDays ?? 1, o.maxDays ?? 6));
  const rounding = tc.draw(gs.sampledFrom(["half-even", "half-up"] as const));
  const days: Day[] = ["2026-11-16"];
  while (days.length < nDays) days.push(nextWeekday(days[days.length - 1]));

  // The settlement calendar, drawn once: weekdays after the first day, up to the one after the last
  // (a sale on the last day settles after it). Never two holidays in a row.
  const holidays = new Set<Day>();
  if (o.settlementHolidays !== false) {
    const end = nextWeekday(days[days.length - 1]);
    for (let d = nextWeekday(days[0]); d <= end; d = nextWeekday(d)) {
      if (!holidays.has(previousWeekday(d)) && tc.draw(gs.weightedBooleans(0.2))) holidays.add(d);
    }
  }

  const trades: Trade[] = [];
  const deposits: Deposit[] = [];
  const closes: History["closes"] = {};
  const held = new Map<string, Dec>(); // trade-date holdings by ISIN
  let committed = 0n; // deposits − buys − STT; sale proceeds aren't counted, so cash never goes negative
  let seq = 0;

  for (const [i, day] of days.entries()) {
    const dayTrades: Trade[] = [];
    const nBuys = tc.draw(int(1, 3));
    for (let k = 0; k < nBuys; k++) {
      const security = i === 0 && k === 0 ? ETF : tc.draw(gs.sampledFrom(SECURITIES));
      const exchange = security.etf ? "NSE" : tc.draw(gs.sampledFrom(["NSE", "BSE"] as const));
      const tie = o.ties !== false && tc.draw(gs.weightedBooleans(0.15));
      // A tie: quantity 10 × odd and a net unit price ending in 5 at the 4th decimal make the amount
      // end in 5 at the 3rd: an exact half paisa.
      const qty = tie ? 10 * tc.draw(gs.sampledFrom([1, 3, 5])) : tc.draw(int(1, 60));
      let p4 = tc.draw(int(100_000, 3_000_000));
      let b4 = tc.draw(int(1, 2_000));
      if (tie) {
        p4 -= p4 % 10;
        b4 = b4 - (b4 % 10) + 5;
      }
      const quantity = units(qty, 0);
      const unitPrice = units(p4, 4);
      const t: Trade = {
        seq: seq++, side: "Buy", security, exchange, tradeDate: day, settlementDate: day, quantity, unitPrice,
        brkg: units(b4, 4), sttExact: security.etf ? 0n : mul(mul(quantity, unitPrice), dec("0.001")),
      };
      dayTrades.push(t);
      held.set(security.isin, (held.get(security.isin) ?? 0n) + quantity);
      committed -= amount(t) + t.sttExact;
    }
    const settles = settlementDay(day, holidays);
    const nSells = tc.draw(int(0, 2));
    for (let k = 0; k < nSells; k++) {
      const candidates = SECURITIES.filter((s) => !s.etf && (held.get(s.isin) ?? 0n) > 0n);
      if (candidates.length === 0) break;
      const security = tc.draw(gs.sampledFrom(candidates));
      const max = Number(held.get(security.isin)! / units(1, 0));
      const quantity = units(tc.draw(int(1, max)), 0);
      const unitPrice = units(tc.draw(int(100_000, 3_000_000)), 4);
      dayTrades.push({
        seq: seq++, side: "Sell", security, exchange: tc.draw(gs.sampledFrom(["NSE", "BSE"] as const)),
        tradeDate: day, settlementDate: settles, quantity, unitPrice, brkg: units(tc.draw(int(1, 2_000)), 4),
        sttExact: mul(mul(quantity, unitPrice), dec("0.001")),
      });
      held.set(security.isin, held.get(security.isin)! - quantity);
    }
    // Deposit first thing in the day: always on day one, sometimes later, and whenever buys need it.
    if (i === 0 || committed < 0n || tc.draw(gs.weightedBooleans(0.3))) {
      const need = committed < 0n ? round(-committed + units(1, 0), 0, "half-up") : 0n;
      const extra = units(tc.draw(int(0, 5_000)), 0) + units(tc.draw(gs.sampledFrom([0, 0, 0, 1, 50, 99])), 2);
      const amountDep = need + extra > 0n ? need + extra : units(1_000, 0);
      deposits.push({ seq: seq++, date: day, amount: amountDep });
      committed += amountDep;
    }
    trades.push(...dayTrades);
    closes[day] = Object.fromEntries(SECURITIES.map((s) => [s.isin, units(tc.draw(int(100_000, 3_000_000)), 4)]));
  }
  return { clientCode: "ZZ0001", inception: days[0], days, rounding, deposits, trades, closes, holidays: [...holidays].sort() };
}

/** The weekday before d. */
function previousWeekday(d: Day): Day {
  let p = addDays(d, -1);
  while (weekday(p) === 0 || weekday(p) === 6) p = addDays(p, -1);
  return p;
}

/** Hegel generator of made-up histories. */
export function histories(opts: HistoryOptions = {}) {
  return gs.composite((tc) => drawHistory(tc, opts));
}

// ---------------------------------------------------------------------------------------------------
// A period's statement data, as the reports print it.

export interface TsRow { trade: Trade; settled: boolean; stt: Dec; settlementAmount: Dec }
export type BankKind = "Cash Deposits" | "Buy" | "Sell" | "Sec. Tran. Tax";
export interface BankRow {
  kind: BankKind;
  tranDate: Day;
  setDate: Day;
  security?: Security;
  buySell: Dec;
  income: Dec;
  expenses: Dec;
  depWith: Dec;
  balance: Dec;
  balanceExact: Dec;
  /** The row's exact cash: exact trade amount, exact STT or the deposit. */
  cash: Dec;
}
export interface BankTotals { buySell: Dec; income: Dec; expenses: Dec; depWith: Dec; balance: Dec }
export interface OpenLotRow {
  security: Security; buyDate: Day; quantity: Dec; unitCost: Dec; totalCost: Dec; price: Dec;
  marketValue: Dec; gain: Dec; daysHeld: number;
}
export interface Totals { quantity: Dec; totalCost: Dec; marketValue: Dec; gain: Dec }
export interface GainRow {
  sale: Trade; buy: Trade; quantity: Dec; saleRate: Dec; saleAmount: Dec; purchaseRate: Dec;
  purchaseAmount: Dec; gain: Dec; daysHeld: number; lotNumber: number;
}
export interface AppraisalRow { security: Security; quantity: Dec; unitCost: Dec; cost: Dec; price: Dec; marketValue: Dec }
export interface Appraisal { asOf: Day; equity: AppraisalRow[]; cash: Dec; recPayableQuantity: Dec; recPayable: Dec }
export interface CapitalRow { date: Day; credit: Dec; balance: Dec }

export interface Period {
  history: History;
  from: Day;
  to: Day;
  clientCode: string;
  ts: TsRow[];
  bank: { opening?: Dec; rows: BankRow[]; totals: BankTotals };
  openLots: { asOf: Day; lots: OpenLotRow[]; listed?: Totals; etf?: Totals; overall: Totals };
  gains: GainRow[];
  /** Trades with trade date ≤ to < settlement date, including ones traded before `from`. */
  pending: Trade[];
  /** Required when trades are pending at `to`; otherwise may print Cash alone. */
  appraisal?: Appraisal;
  /** Present for inception deposits or an optional later register, which can have only a brought-forward balance and footer. */
  capital?: CapitalRow[];
}

const byFileOrder = (a: Trade, b: Trade) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : a.seq - b.seq);
const sumOf = <T>(xs: T[], f: (x: T) => Dec) => xs.reduce((s, x) => s + f(x), 0n);

interface Disposal { sale: Trade; buy: Trade; quantity: Dec }

/** FIFO by trade date, BUY before SELL within a day, then file order (spec §3.7, whose settlement
 * date key never applies here: a day's buys all settle that day, and its sales on one date). */
function fifo(trades: Trade[], upTo: Day) {
  const ordered = trades
    .filter((t) => t.tradeDate <= upTo)
    .sort((a, b) => (a.tradeDate !== b.tradeDate ? (a.tradeDate < b.tradeDate ? -1 : 1) : a.side !== b.side ? (a.side === "Buy" ? -1 : 1) : a.seq - b.seq));
  const lots = new Map<string, { buy: Trade; quantity: Dec }[]>();
  const disposals: Disposal[] = [];
  for (const t of ordered) {
    const queue = lots.get(t.security.isin) ?? [];
    lots.set(t.security.isin, queue);
    if (t.side === "Buy") {
      queue.push({ buy: t, quantity: t.quantity });
      continue;
    }
    let left = t.quantity;
    while (left > 0n) {
      const lot = queue[0];
      const take = lot.quantity < left ? lot.quantity : left;
      disposals.push({ sale: t, buy: lot.buy, quantity: take });
      lot.quantity -= take;
      left -= take;
      if (lot.quantity === 0n) queue.shift();
    }
  }
  return { lots, disposals };
}

function totals(rows: OpenLotRow[], mode: Rounding): Totals {
  return {
    quantity: sumOf(rows, (r) => r.quantity),
    totalCost: round(sumOf(rows, (r) => mul(r.quantity, r.unitCost)), 2, mode),
    marketValue: round(sumOf(rows, (r) => mul(r.quantity, r.price)), 2, mode),
    gain: round(sumOf(rows, (r) => mul(r.quantity, r.price) - mul(r.quantity, r.unitCost)), 2, mode),
  };
}

/** The statement data of [from, to] cut from a history: `from` any day from inception on (a weekend
 * start prints an Opening Balance dated that day), `to` a trading day (its closes are needed). */
export function slice(h: History, from: Day, to: Day, includeLaterRegister = false, includeSettledAppraisal = false): Period {
  const mode = h.rounding;
  const ts = h.trades
    .filter((t) => t.tradeDate >= from && t.tradeDate <= to)
    .sort(byFileOrder)
    .map((trade) => ({
      trade,
      settled: trade.settlementDate <= to,
      stt: round(trade.sttExact, 2, mode),
      settlementAmount: round(settlementExact(trade), 2, mode),
    }));

  // Bank Book: exact running balance from inception.
  let exact = 0n;
  let opening: Dec | undefined;
  const rows: BankRow[] = [];
  for (let d = h.inception; d <= to; d = addDays(d, 1)) {
    if (d === from && from !== h.inception) opening = round(exact, 2, mode);
    const legs = h.trades.filter((t) => t.settlementDate === d).sort(byFileOrder);
    const dayRows: Omit<BankRow, "balance" | "balanceExact" | "cash">[] = [];
    const zero = { buySell: 0n, income: 0n, expenses: 0n, depWith: 0n };
    for (const dep of h.deposits.filter((x) => x.date === d)) {
      dayRows.push({ ...zero, kind: "Cash Deposits", tranDate: d, setDate: d, depWith: dep.amount });
    }
    for (const t of legs) {
      dayRows.push({ ...zero, kind: t.side, tranDate: t.tradeDate, setDate: d, security: t.security, buySell: t.side === "Buy" ? -amount(t) : amount(t) });
    }
    for (const t of legs.filter((x) => x.sttExact !== 0n)) {
      dayRows.push({ ...zero, kind: "Sec. Tran. Tax", tranDate: t.tradeDate, setDate: d, security: t.security, expenses: t.sttExact });
    }
    for (const r of dayRows) {
      const cash = r.buySell + r.income - r.expenses + r.depWith;
      exact += cash;
      if (d >= from) rows.push({ ...r, cash, balanceExact: exact, balance: round(exact, 2, mode) });
    }
  }
  const bankTotals: BankTotals = {
    buySell: round(sumOf(rows, (r) => r.buySell), 2, mode),
    income: 0n,
    expenses: round(sumOf(rows, (r) => r.expenses), 2, mode),
    depWith: sumOf(rows, (r) => r.depWith),
    balance: rows.length ? rows[rows.length - 1].balance : (opening ?? 0n),
  };
  // Printed row amounts: Buy/Sell and Expenses to the paisa.
  for (const r of rows) {
    r.buySell = round(r.buySell, 2, mode);
    r.expenses = round(r.expenses, 2, mode);
  }

  const { lots, disposals } = fifo(h.trades, to);
  const lotRows: OpenLotRow[] = [];
  for (const queue of lots.values()) {
    for (const { buy, quantity } of queue) {
      const price = h.closes[to][buy.security.isin];
      const unitCost = netUnit(buy);
      lotRows.push({
        security: buy.security, buyDate: buy.tradeDate, quantity, unitCost,
        totalCost: round(mul(quantity, unitCost), 2, mode), price,
        marketValue: round(mul(quantity, price), 2, mode),
        gain: round(mul(quantity, price) - mul(quantity, unitCost), 2, mode),
        daysHeld: daysBetween(buy.tradeDate, to),
      });
    }
  }
  lotRows.sort((a, b) =>
    a.security.etf !== b.security.etf ? (a.security.etf ? 1 : -1)
      : a.security.name !== b.security.name ? (a.security.name < b.security.name ? -1 : 1)
        : a.buyDate < b.buyDate ? -1 : a.buyDate > b.buyDate ? 1 : 0);
  const listedRows = lotRows.filter((r) => !r.security.etf);
  const etfRows = lotRows.filter((r) => r.security.etf);

  const lotNumbers = new Map<Trade, number>();
  const gains: GainRow[] = disposals
    .filter((x) => x.sale.tradeDate >= from)
    .sort((a, b) => byFileOrder(a.sale, b.sale))
    .map((x) => {
      const lotNumber = (lotNumbers.get(x.sale) ?? 0) + 1;
      lotNumbers.set(x.sale, lotNumber);
      const sale = mul(x.quantity, netUnit(x.sale));
      const cost = mul(x.quantity, netUnit(x.buy));
      return {
        sale: x.sale, buy: x.buy, quantity: x.quantity, saleRate: round(netUnit(x.sale), 2, mode),
        saleAmount: round(sale, 2, mode), purchaseRate: netUnit(x.buy), purchaseAmount: round(cost, 2, mode),
        gain: round(sale - cost, 2, mode), daysHeld: daysBetween(x.buy.tradeDate, x.sale.tradeDate), lotNumber,
      };
    });

  const pending = h.trades.filter((t) => t.tradeDate <= to && to < t.settlementDate).sort(byFileOrder);
  let appraisal: Appraisal | undefined;
  if (pending.length > 0 || (includeSettledAppraisal && lotRows.length > 0)) {
    const rec = sumOf(pending, (t) => (t.side === "Sell" ? settlementExact(t) : -settlementExact(t)));
    const equity = new Map<string, AppraisalRow>();
    for (const r of lotRows) {
      const e = equity.get(r.security.isin) ?? { security: r.security, quantity: 0n, unitCost: 0n, cost: 0n, price: round(r.price, 2, mode), marketValue: 0n };
      e.quantity += r.quantity;
      e.cost += mul(r.quantity, r.unitCost);
      e.marketValue += mul(r.quantity, r.price);
      equity.set(r.security.isin, e);
    }
    appraisal = {
      asOf: to,
      equity: [...equity.values()]
        .sort((a, b) => (a.security.name < b.security.name ? -1 : 1))
        .map((e) => ({ ...e, unitCost: div(e.cost, e.quantity, 2, mode), cost: round(e.cost, 2, mode), marketValue: round(e.marketValue, 2, mode) })),
      cash: bankTotals.balance,
      recPayableQuantity: round(rec, 3, mode),
      recPayable: round(rec, 2, mode),
    };
  }

  let capital: CapitalRow[] | undefined;
  const periodDeposits = h.deposits.filter((d) => d.date >= from && d.date <= to);
  const broughtForward = sumOf(h.deposits.filter((d) => d.date < from), (d) => d.amount);
  if (from === h.inception ? periodDeposits.length > 0 : includeLaterRegister && broughtForward !== 0n) {
    let bal = broughtForward;
    capital = periodDeposits.map((d) => ({ date: d.date, credit: d.amount, balance: (bal += d.amount) }));
  }

  return {
    history: h, from, to, clientCode: h.clientCode, ts,
    bank: { opening, rows, totals: bankTotals },
    openLots: {
      asOf: to, lots: lotRows,
      listed: listedRows.length ? totals(listedRows, mode) : undefined,
      etf: etfRows.length ? totals(etfRows, mode) : undefined,
      overall: totals(lotRows, mode),
    },
    gains, pending, appraisal, capital,
  };
}

/** Hegel generator of periods: a made-up history, then a period cut from it. */
export function periods(opts: HistoryOptions = {}) {
  return gs.composite((tc) => {
    const h = drawHistory(tc, opts);
    const a = tc.draw(int(0, h.days.length - 1));
    const b = tc.draw(int(a, h.days.length - 1));
    return slice(h, h.days[a], h.days[b], tc.draw(gs.booleans()), tc.draw(gs.booleans()));
  });
}

/** Consecutive drops covering a history: cut before each of `starts` (indexes into days, ascending).
 * The first drop starts at the history's inception (which can precede its first trading day); each
 * drop ends on a trading day and the next starts the calendar day after it (a Saturday after a
 * Friday), so there's never a gap (startsWithoutGap). */
export function consecutive(h: History, starts: number[]): Period[] {
  const cuts = [0, ...starts.filter((s) => s > 0 && s < h.days.length), h.days.length];
  const out: Period[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    if (cuts[i] >= cuts[i + 1]) continue;
    const from = out.length === 0 ? h.inception : addDays(out[out.length - 1].to, 1);
    out.push(slice(h, from, h.days[cuts[i + 1] - 1]));
  }
  return out;
}
