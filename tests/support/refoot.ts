// Test helper: a statement whose Bank Total and Grand Total are rebuilt from its rows (exact column
// sums, the last row's Balance), so C5's footers pass (footers.ts). Tests that build or change Bank
// Book rows by hand use it, so each still probes what it means to; tests of the footers themselves
// don't. Parsed fixtures keep the footers they print.

import { Decimal, type Statement } from "../../src/wealthspectrum/index.ts";

export function refoot(st: Statement): Statement {
  const sum = (k: "buySell" | "income" | "expenses" | "depWith") => st.ledger.reduce((t, r) => t.add(r[k]), Decimal.ZERO);
  const balance = st.ledger.length ? st.ledger[st.ledger.length - 1].balance : st.openingBalance ?? Decimal.ZERO;
  const footer = { buySell: sum("buySell"), income: sum("income"), expenses: sum("expenses"), depWith: sum("depWith"), balance };
  return { ...st, footers: { bankTotal: footer, grandTotal: { ...footer } } };
}
