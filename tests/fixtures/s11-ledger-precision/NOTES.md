# Scenario 11: ledger precision

## a. Printed prices that don't reproduce the ledger

Scenario 1 with `a-prices/bank-book.csv`. This PMS kept unprinted decimals in T3's brokerage: its
true amount is 2948.3624, not 12 × 245.6973 = 2948.3676. The Bank Book prints −2,948.36, and balances
continue from the true exact value: 8331.880225 − 2948.3624 = 5383.517825 → 5,383.52; −506.9705 =
4876.547325 → 4,876.55; −2.9466 = 4873.600725 → 4,873.60 (as before from here). The Buy/Sell total is
−6482.1925 → −6,482.19.

- C4: |2948.36 − 2948.3676| = 0.0076 > 0.005, and 2948.36 ≠ round(2948.3676) = 2948.37, so T3's leg
  and the row don't pair. The message is "This PMS's printed prices don't reproduce its cash; this
  add-on can't match it exactly."
- C5 still passes, which is why C4 must check this. Interval: [8331.8761, 8331.885] − 2948.3676 =
  [5383.5085, 5383.5174] ∩ [5383.515, 5383.525] = [5383.515, 5383.5174]. −506.9705 → [4876.5445,
  4876.5469] ∩ [4876.545, 4876.555] = [4876.545, 4876.5469]. STT T3 → [4873.590, 4873.6019] ∩ [4873.595,
  4873.605] = [4873.595, 4873.6019]. STT T4 → [4873.080, 4873.0969] ∩ [4873.085, 4873.095]. From there,
  as in scenario 1.
- Only the Bank Book is changed, to isolate C4. A real PMS like this would also print a different
  Open Lots unit cost (245.6969), and C8 would fail too.

## b. Fabricated closing balance

Scenario 1 with `b-balance/bank-book.csv`: the last row's Balance and both footers' Balance are
6,112.90 instead of 6,012.90. At that row the interval [6013.6453, 6013.6538] − (0.75 ± 0.005) =
[6012.8903, 6012.9088] doesn't meet [6112.895, 6112.905], so C5 fails. The rounding alone would have
been a CREDIT of 6112.90 − 6012.9003 = 99.9997, which shows why rounding can't be the only safeguard.
The Appraisal still says Cash 6,012.90 ≠ Grand Total Balance 6,112.90, so C6 fails too.

## c. Half-paisa ties printed half-even (16/11/2026, inception)

| Id | Trade | amount | STT | Settlement |
| --- | --- | --- | --- | --- |
| H1 | Buy 50 ETF NSE @ 20.1150 + 0.0119 = 20.1269 | 1006.345 (tie) | 0 | 1006.345 → **1,006.34** half-even (half-up 1,006.35) |
| H2 | Buy 5 INDUSTRIES NSE @ 125.0000 + 0.0751 = 125.0751 | 625.3755 | 5 × 125 × 0.001 = 0.625 → **0.62** half-even (half-up 0.63) | 626.0005 → 626.00 |

Bank Book: deposit 3,000.01; H1 −1,006.34, exact 1993.665 → **1,993.66** half-even (half-up 1,993.67); H2
−625.38, 1368.2895 → 1,368.29; STT 0.62, 1367.6645 → 1,367.66.

- C4: H1 |1006.34 − 1006.345| = 0.005, which is on the inclusive bound. Spec §3.6 pairs on "Buy/Sell
  Amount = round(amount, 2)"; that must accept either rounding of a tie, or this fixture fails. H2:
  |626.00 − (625.3755 + 0.62)| = 0.0045.
- C5: [0, 0] + 3000.01; −1006.345 → 1993.665 ∩ [1993.655, 1993.665] = the single point 1993.665;
  −625.3755 → 1368.2895 ∩ [1368.285, 1368.295]; STT −(0.62 ± 0.005) → [1367.6645, 1367.6745] ∩
  [1367.655, 1367.665] = [1367.6645, 1367.665]. Non-empty, but only just.
- Rounding: settled = 3000.01 − 1006.345 − 625.3755 − 0.62 = 1367.6695, so rounding = 1367.66 − 1367.6695 =
  −0.0095, a FEE.
- Open Lots: ETF total cost 1,006.34 half-even. The Equity Total cost is 1631.7205 → 1,631.72.
