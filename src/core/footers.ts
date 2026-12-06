// C5's footers (spec §6): the Bank Book's Bank Total and Grand Total rows. Each column sum (Buy/Sell
// Amount, Income, Expenses, Dep/With) is within ₹0.005 × rows + ₹0.005 of the detail rows' sum (the
// PMS sums unrounded amounts, then prints two decimals), and the Balance equals the last row's (the
// Opening Balance, or 0.00, when there are no detail rows). Matching-independent, so pairing reads it
// once, from the statement (analyseDrop): when it fails, no matching is eligible (spec §3.6).

import { Decimal } from "../wealthspectrum/decimal.ts";
import type { Amounts, Statement } from "../wealthspectrum/types.ts";

export type FooterColumn = "buySell" | "income" | "expenses" | "depWith" | "balance";

export interface FooterMismatch {
  footer: "bankTotal" | "grandTotal";
  column: FooterColumn;
}

const HALF_PAISA = Decimal.parse("0.005");
const COLUMNS = ["buySell", "income", "expenses", "depWith"] as const;

/** Every footer column that fails, Bank Total first, in column order. */
export function footerMismatches(statement: Statement): FooterMismatch[] {
  const rows = statement.ledger;
  const tolerance = HALF_PAISA.mul(Decimal.parse(String(rows.length))).add(HALF_PAISA);
  const sums = Object.fromEntries(COLUMNS.map((c) => [c, rows.reduce((t, r) => t.add(r[c]), Decimal.ZERO)])) as Record<(typeof COLUMNS)[number], Decimal>;
  const last = rows.length ? rows[rows.length - 1].balance : statement.openingBalance ?? Decimal.ZERO;
  const out: FooterMismatch[] = [];
  for (const footer of ["bankTotal", "grandTotal"] as const) {
    const f: Amounts = statement.footers[footer];
    for (const column of COLUMNS) if (f[column].sub(sums[column]).abs().gt(tolerance)) out.push({ footer, column });
    // Exactly: both are printed to the paisa, so a half-paisa tolerance here would accept the same
    // files (an equivalent mutant, round 4).
    if (!f.balance.eq(last)) out.push({ footer, column: "balance" });
  }
  return out;
}

export const footersPass = (statement: Statement): boolean => footerMismatches(statement).length === 0;
