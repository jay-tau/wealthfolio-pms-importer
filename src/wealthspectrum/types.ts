// The typed statement a drop of WealthSpectrum reports parses into (spec §2.1). Only allowlisted
// columns are kept. `source` gives the file position, record and line of the row a value came from,
// so later checks can name rows without quoting them.

import type { Decimal } from "./decimal.ts";
import type { ReportKind } from "./problems.ts";

/** ISO calendar date, "2026-11-16". */
export type LocalDate = string;

export interface Source {
  /** 1-based position of the file in the drop. */
  file: number;
  record: number;
  line: number;
}

export interface Trade {
  side: "BUY" | "SELL";
  tradeDate: LocalDate;
  settlementDate: LocalDate;
  /** Normalised printed security name (spec §2.1). */
  name: string;
  exchange: "NSE" | "BSE";
  quantity: Decimal;
  /** The printed Unit Price, before Brkg. */
  unitPrice: Decimal;
  brkg: Decimal;
  stt: Decimal;
  /** As printed: positive for buys and sales. */
  settlementAmount: Decimal;
  /** In the "Current Period Settled  Transactions" section. */
  settled: boolean;
  /** 0-based position among the Transaction Statement's trades, in file order. */
  position: number;
  source: Source;
}

export type LedgerKind = "Cash Deposits" | "Buy" | "Sell" | "Sec. Tran. Tax";

export interface Amounts {
  buySell: Decimal;
  income: Decimal;
  expenses: Decimal;
  depWith: Decimal;
  balance: Decimal;
}

export interface LedgerRow extends Amounts {
  kind: LedgerKind;
  tranDate: LocalDate;
  setDate: LocalDate;
  /** Normalised Security, on Buy, Sell and Sec. Tran. Tax rows only (a deposit's holds narration). */
  name?: string;
  source: Source;
}

export interface OpenLot {
  /** "Shares-Listed" or "Shares-Equity ETF". */
  group: string;
  name: string;
  isin: string;
  buyDate: LocalDate;
  quantity: Decimal;
  unitCost: Decimal;
  totalCost: Decimal;
  source: Source;
}

export interface OpenLotTotal {
  /** "Shares-Listed Total", "Shares-Equity ETF Total", "Equity Total", "Detailed Total" or "" (the final row). */
  label: string;
  quantity: Decimal;
  totalCost: Decimal;
}

export interface RealisedLot {
  /** In memory only: groups a sale's rows (C9). */
  saleRef: string;
  isin: string;
  name: string;
  saleDate: LocalDate;
  saleQuantity: Decimal;
  saleAmount: Decimal;
  purchaseDate: LocalDate;
  purchaseQuantity: Decimal;
  purchaseAmount: Decimal;
  gain: Decimal;
  /** 0-based position among the file's rows. */
  position: number;
  source: Source;
}

export interface CapitalFlow {
  kind: "Cash Deposits";
  tranDate: LocalDate;
  setDate: LocalDate;
  /** Capital at cost (fields 5 and 6). */
  credit: Decimal;
  debit: Decimal;
  source: Source;
}

export interface Statement {
  period: { from: LocalDate; to: LocalDate };
  /** In memory only: compared across files, then hashed (spec §7.2). */
  clientCode: string;
  trades: Trade[];
  ledger: LedgerRow[];
  /** Only when the Bank Book has an Opening Balance row. */
  openingBalance?: Decimal;
  footers: { bankTotal: Amounts; grandTotal: Amounts };
  /** As of `to`. */
  openLots: OpenLot[];
  openLotTotals: OpenLotTotal[];
  /** Empty when the period has no sale (and no Capital Gain/Loss file). */
  realised: RealisedLot[];
  appraisal?: { cash: Decimal; recPayable: Decimal };
  capitalFlows?: CapitalFlow[];
  /**
   * Where the single-row figures came from, so checks can name them (spec §6): the Bank Book and
   * Capital Register opening rows, the two Bank Book footers and the Appraisal's Cash and Cash Rec/Payable rows. Positions only.
   */
  sources: { opening?: Source; bankTotal: Source; grandTotal: Source; appraisalCash?: Source; appraisalRecPayable?: Source; capitalOpening?: Source };
  /** Normalised name → ISIN, from Open Lots and Capital Gain/Loss. */
  isinByName: Map<string, string>;
  /** Which file of the drop each report came from (1-based positions). */
  files: Partial<Record<ReportKind, number>>;
}
