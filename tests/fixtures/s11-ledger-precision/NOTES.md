# Scenario 11: ledger precision

## a. Printed prices that don't reproduce the ledger

Scenario 1 with `a-prices/bank-book.csv`. This PMS kept unprinted decimals in T3's brokerage: its
true amount is 2948.3624, not 12 × 245.6973 = 2948.3676. The Bank Book prints −2,948.36, and balances
continue from the true exact value: 8331.880225 − 2948.3624 = 5383.517825 → 5,383.52; −506.9705 =
4876.547325 → 4,876.55; −2.9466 = 4873.600725 → 4,873.60 (as before from here). The Buy/Sell total is
−6482.1925 → −6,482.19.

- C4: |2948.36 − 2948.3676| = 0.0076 > 0.005, so T3's leg and the row don't pair (pairing needs
  |Buy/Sell Amount| within ₹0.005 of amount). The message is "This PMS's printed prices don't
  reproduce its cash; this add-on can't match it exactly."
- C5 is `not-evaluated`: C4 left T3 unpaired, and the walk needs every row matched to its leg (spec
  §3.4). Hypothetically, if the row were moved by T3's amount anyway, the interval wouldn't empty,
  which is why C4 must check this:
  - 16/11 ends at [8331.8761, 8331.885], as in scenario 1.
  - Buy T3 −2948.3676 → [5383.5085, 5383.5174] ∩ [5383.515, 5383.525] = [5383.515, 5383.5174].
  - Buy T4 −506.9705 → [4876.5445, 4876.5469] ∩ [4876.545, 4876.555] = [4876.545, 4876.5469].
  - STT T3 −(2.95 ± 0.005) → [4873.590, 4873.6019] ∩ [4873.595, 4873.605] = [4873.595, 4873.6019].
  - STT T4 −(0.51 ± 0.005) → [4873.080, 4873.0969] ∩ [4873.085, 4873.095] = [4873.085, 4873.095].
    The upper end is 4873.095, not scenario 1's 4873.0945, so from here the bounds differ.
  - 18/11 deposit +2500 → [7373.085, 7373.095] ∩ [7373.085, 7373.095] = [7373.085, **7373.095**].
  - 18/11 Buy T5 −609.591 → [6763.494, 6763.504] ∩ [6763.495, 6763.505] = [6763.495, **6763.504**].
  - 19/11 Buy T6 −749.8497 → [6013.6453, 6013.6543] ∩ [6013.645, 6013.655] = [6013.6453, **6013.6543**].
  - 19/11 STT T6 −(0.75 ± 0.005) → [6012.8903, 6012.9093] ∩ [6012.895, 6012.905] = **[6012.895,
    6012.905]**.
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

- C4: H1 |1006.34 − 1006.345| = 0.005, which is on the inclusive bound. Spec §3.6 pairs when
  |Buy/Sell Amount| is within ₹0.005 of amount, which accepts either rounding of a tie (half-up would
  print 1,006.35, also 0.005 away). H2: |625.38 − 625.3755| = 0.0045 for pairing, and its Settlement
  Amount |626.00 − (625.3755 + 0.62)| = 0.0045.
- C5: [0, 0] + 3000.01; −1006.345 → 1993.665 ∩ [1993.655, 1993.665] = the single point 1993.665;
  −625.3755 → 1368.2895 ∩ [1368.285, 1368.295]; STT −(0.62 ± 0.005) → [1367.6645, 1367.6745] ∩
  [1367.655, 1367.665] = [1367.6645, 1367.665]. Non-empty, but only just.
- The printed walk (each buy by its printed amount, spec §3.4) empties at H1's row: 3000.01 − 1006.34 =
  1993.67 misses [1993.655, 1993.665]. This PMS posts exact amounts, and the exact walk passes, which
  is enough for C5.
- Rounding: settled = 3000.01 − 1006.345 − 625.3755 − 0.62 = 1367.6695, so rounding = 1367.66 − 1367.6695 =
  −0.0095, a FEE.
- Open Lots: ETF total cost 1,006.34 half-even. The Equity Total cost is 1631.7205 → 1,631.72.

Checkpoint: `to` = 16/11, interval key 16/11 = [1367.6645, 1367.665].

## d. The next drop, opening at the printed close (17/11/2026)

State: step c imported. Files in `d-next/`: Transaction Statement, Bank Book and Open Lots (no sale,
nothing pending, no deposits).

| Id | Trade | amount | STT | Settlement |
| --- | --- | --- | --- | --- |
| H3 | 17/11 Buy 4 ETF NSE @ 20.2000 + 0.0121 = 20.2121 | 4 × 20.2121 = 80.8484 | 0 | 80.8484 → 80.85 |

Bank Book: Opening Balance 1,367.66 (the exact 16/11 close 1367.6645, printed). H3 −80.85, exact
1367.6645 − 80.8484 = 1286.8161 → 1,286.82. Footer: Buy/Sell −80.85, Expenses 0.00, Balance 1,286.82.

- C2: `from` 17/11 = the record's `to` 16/11 + 1 calendar day.
- C4: |80.85 − 80.8484| = 0.0016 ≤ 0.005, for both the Bank Book row and the Settlement Amount.
- C5: the printed opening 1,367.66 is **not** inside the stored 16/11 interval [1367.6645, 1367.665];
  the stored interval is narrower than a paisa and sits above the printed value. But [1367.66 − 0.005,
  1367.66 + 0.005] = [1367.655, 1367.665] overlaps it, so C5 passes and the walk starts from the
  overlap, [1367.6645, 1367.665]. H3 −80.8484 → [1286.8161, 1286.8166] ∩ [1286.815, 1286.825] =
  [1286.8161, 1286.8166]. (Requiring the opening to lie inside the stored interval would refuse
  this perfectly ordinary next drop.) The printed walk passes too, at one point: [1367.6645,
  1367.665] − 80.85 = [1286.8145, 1286.815] meets [1286.815, 1286.825] at 1286.815.
- Rounding: in force before 17/11 is step c's cash, 3000.01 − 1006.345 − 625.3755 − 0.62 − 0.0095 =
  1367.66. Settled(17/11) = 1367.66 − 80.8484 = 1286.8116, so rounding = 1286.82 − 1286.8116 =
  **+0.0084**, a CREDIT REFUND.
- Open Lots (closes INDUSTRIES 126.0000, ETF 20.2500; half-even):
  - INDUSTRIES 16/11, 5 @ 125.0751: cost 625.3755 → 625.38, value 630.00, gain 4.6245 → 4.62, 1 day.
  - ETF 16/11, 50 @ 20.1269: cost 1006.345 → 1,006.34, value 1,012.50, gain 6.155 → 6.16 (tie, to
    even), 1 day.
  - ETF 17/11, 4 @ 20.2121: cost 80.8484 → 80.85, value 81.00, gain 0.1516 → 0.15, 0 days.
  - Shares-Listed Total 5.000, 625.38, 630.00, 4.62. Shares-Equity ETF Total 54.000, 1006.345 +
    80.8484 = 1087.1934 → 1,087.19, 1,093.50, 6.3066 → 6.31. Equity, Detailed and final totals
    59.000, 1712.5689 → 1,712.57, 1,723.50, 10.9311 → 10.93.

Checkpoint: `to` = 17/11, interval key 17/11 = [1286.815, 1286.8166]: the stored walk moves H3 from
its printed −80.85 to its exact −80.8484, [1286.8145, 1286.8166] ∩ [1286.815, 1286.825].
