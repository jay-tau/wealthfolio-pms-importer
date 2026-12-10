# Scenario 1: inception, 16/11/2026 to 19/11/2026

Files: all six reports. First import into an empty account.

## Trades (Transaction Statement)

amount = quantity × (Unit Price ± Brkg.), exactly. STT here is 0.1% of quantity × Unit Price, with
more decimals than the PMS prints. ETF buys have no STT. Settlement Amount = amount ± exact STT,
rounded to the paisa.

| Id | Trade | Unit price (net) | amount | Exact STT → printed | Settlement Amount |
| --- | --- | --- | --- | --- | --- |
| T1 | 16/11 Buy 7 INDUSTRIES NSE | 100.1250 + 0.0633 = 100.1883 | 7 × 100.1883 = 701.3181 | 0.7008750 → 0.70 | 701.3181 + 0.700875 = 702.018975 → 702.02 |
| T2 | 16/11 Buy 48 ETF NSE | 20.1150 + 0.0121 = 20.1271 | 48 × 20.1271 = 966.1008 | 0 | 966.10 |
| T3 | 17/11 Buy 12 POWER BSE | 245.5500 + 0.1473 = 245.6973 | 2948.3676 | 2.9466 → 2.95 | 2951.3142 → 2,951.31 |
| T4 | 17/11 Buy 5 INDUSTRIES NSE | 101.3300 + 0.0641 = 101.3941 | 506.9705 | 0.50665 → 0.51 | 507.47715 → 507.48 |
| T5 | 18/11 Buy 30 ETF NSE | 20.3075 + 0.0122 = 20.3197 | 609.5910 | 0 | 609.59 |
| T6 | 19/11 Buy 3 POWER NSE | 249.8000 + 0.1499 = 249.9499 | 749.8497 | 0.7494 → 0.75 | 750.5991 → 750.60 |
| S1 | 19/11 Sell 9 INDUSTRIES NSE, settles 20/11 | 110.0000 − 0.0659 = 109.9341 | 989.4069 | 0.99 | 989.4069 − 0.99 = 988.4169 → 988.42 |
| S2 | 19/11 Sell 4 POWER BSE, settles 20/11 | 250.1000 − 0.1501 = 249.9499 | 999.7996 | 1.0004 → 1.00 | 998.7992 → 998.80 |

C4's settlement test, |Settlement Amount − (amount ± printed STT)|: T1 |702.02 − 702.0181| = 0.0019;
T2 0.0008; T3 |2951.31 − 2951.3176| = 0.0076; T4 0.0005; T5 0.0010; T6 0.0003; S1 |988.42 − 988.4169| =
0.0031; S2 |998.80 − 998.7996| = 0.0004. All are within ₹0.01, and ETF ones within ₹0.005.

## Bank Book, exact balance and rounding

The PMS's exact balance uses exact amounts and exact STT. The printed Balance is that rounded.
Wealthfolio's settled cash uses exact amounts and printed STT.

| Row | Printed amount | Exact balance | Printed | Interval after the row |
| --- | --- | --- | --- | --- |
| 16/11 Cash Deposits | +10,000.00 | 10000 | 10,000.00 | [10000, 10000] |
| 16/11 Buy T1 | −701.32 | 9298.6819 | 9,298.68 | [9298.6819, 9298.6819] |
| 16/11 Buy T2 | −966.10 | 8332.5811 | 8,332.58 | [8332.5811, 8332.5811] |
| 16/11 STT T1 | 0.70 | 8331.880225 | 8,331.88 | [8331.8761, 8331.885] |
| 17/11 Buy T3 | −2,948.37 | 5383.512625 | 5,383.51 | [5383.5085, 5383.515] |
| 17/11 Buy T4 | −506.97 | 4876.542125 | 4,876.54 | [4876.538, 4876.5445] |
| 17/11 STT T3 | 2.95 | 4873.595525 | 4,873.60 | [4873.595, 4873.5995] |
| 17/11 STT T4 | 0.51 | 4873.088875 | 4,873.09 | [4873.085, 4873.0945] |
| 18/11 Cash Deposits | +2,500.00 | 7373.088875 | 7,373.09 | [7373.085, 7373.0945] |
| 18/11 Buy T5 | −609.59 | 6763.497875 | 6,763.50 | [6763.495, 6763.5035] |
| 19/11 Buy T6 | −749.85 | 6013.648175 | 6,013.65 | [6013.6453, 6013.6538] |
| 19/11 STT T6 | 0.75 | 6012.898775 | 6,012.90 | [6012.895, 6012.905] |

Interval steps (C5's exact walk, spec §3.4): a trade leg moves both ends by the exact amount. An STT
leg moves them by −(printed STT ± 0.005). Then the interval is intersected with Balance ± 0.005.
Example for the STT T1 row: [8332.5811 − 0.705, 8332.5811 − 0.695] = [8331.8761, 8331.8861], ∩
[8331.875, 8331.885] = [8331.8761, 8331.885]. C5's printed walk, which moves each trade leg by its
row's printed amount instead (10000 − 701.32 − 966.10 = 8332.58, and so on), doesn't empty either;
C5 needs only one of the two.

Rounding per day, rounding(d) = printed Balance after d − settled(d):

- 16/11: settled = 10000 − 701.3181 − 966.1008 − 0.70 = 8331.8811. Rounding = 8331.88 − 8331.8811 =
  **−0.0011**, a FEE of 0.0011.
- 17/11: settled = 8331.88 (16/11 with its rounding) − 2948.3676 − 506.9705 − 2.95 − 0.51 = 4873.0819.
  Rounding = 4873.09 − 4873.0819 = **+0.0081**, a CREDIT REFUND.
- 18/11: settled = 4873.09 + 2500 − 609.591 = 6763.499. Rounding = 6763.50 − 6763.499 = **+0.0010**.
- 19/11: S1, S2 and their STT are pending on 19/11 (trade date ≤ 19/11 < 20/11), so they're left out.
  Settled = 6763.50 − 749.8497 − 0.75 = 6012.9003. Rounding = 6012.90 − 6012.9003 = **−0.0003**.

The drift moves both ways on consecutive days: −0.0011, +0.0081, +0.0010, −0.0003.

Footers: the printed Buy/Sell rows add up to −701.32 − 966.10 − 2948.37 − 506.97 − 609.59 − 749.85 =
−6,482.20, and the exact sum is −6482.1977 → −6,482.20. The printed Expenses rows add up to 0.70 + 2.95 +
0.51 + 0.75 = 4.91, but the total prints the exact sum 4.903525 → 4.90 (README assumption 3). That's
within ₹0.005 × 4 + ₹0.005 = 0.025. Dep/With = 12,500.00. Balance 6,012.90 = the last row's.
12500 − 6482.20 − 4.90 = 6012.90.

## Pending at `to` (C6)

S1 and S2 are pending. Appraisal Cash = 6,012.90 = Grand Total Balance. Cash Rec/Payable: quantity
988.4169 + 998.7992 = 1987.2161 → `1,987.216`, cost 1,987.22. The printed Settlement Amounts add up to
988.42 + 998.80 = 1987.22: a difference of 0 ≤ 0.005 × 2 + 0.005.

Replay cash at `to` = settled cash 6012.90 + (989.4069 − 0.99) + (999.7996 − 1.00) = 8000.1165.
8000.1165 − 6012.90 = 1987.2165, which is |1987.2165 − 1987.22| = 0.0035 ≤ 0.01 × 2 + 0.005 = 0.025.

## FIFO (C7, C8, C9)

- INDUSTRIES: lots 7 @ 100.1883 (16/11) and 5 @ 101.3941 (17/11). S1 sells 9: 7 from the 16/11 lot
  and 2 from the 17/11 lot. That leaves 3 @ 101.3941, cost 304.1823 → 304.18.
- POWER: lots 12 @ 245.6973 (17/11) and 3 @ 249.9499 (19/11). S2 sells 4 from the 17/11 lot (BUY T6
  is earlier in the day than S2, but FIFO takes the 17/11 lot first either way). That leaves 8 @
  245.6973 = 1965.5784 → 1,965.58 and 3 @ 249.9499 = 749.8497 → 749.85.
- ETF: 48 @ 20.1271 = 966.1008 → 966.10 and 30 @ 20.3197 = 609.591 → 609.59.

Capital Gain/Loss rows (Sale Rate printed 2 dp, Purchase Rate 4 dp):

| Sale Ref | Lot | Sale Amount | Purchase Amount | Gain |
| --- | --- | --- | --- | --- |
| SR0001 (S1) | 7 from 16/11 | 7 × 109.9341 = 769.5387 → 769.54 | 7 × 100.1883 = 701.3181 → 701.32 | 68.2206 → 68.22 |
| SR0001 (S1) | 2 from 17/11 | 219.8682 → 219.87 | 202.7882 → 202.79 | 17.0800 → 17.08 |
| SR0002 (S2) | 4 from 17/11 | 999.7996 → 999.80 | 982.7892 → 982.79 | 17.0104 → 17.01 |

Per-sale sums for S1: 769.54 + 219.87 = 989.41 against 989.4069 (difference 0.0031), 701.32 + 202.79 =
904.11 against 904.1063, and 68.22 + 17.08 = 85.30 against 85.3006. All are within 0.005 × 2 + 0.005.

Open Lots group totals (C1): Shares-Listed 3 + 8 + 3 = 14.000, with 304.18 + 1,965.58 + 749.85 =
3,019.61 (exact 3019.6104). Shares-Equity ETF 78.000, 1,575.69. Equity and Detailed totals 92.000,
4,595.30.

## Capital Register (C10)

Credits (16/11, 10,000.00) and (18/11, 2,500.00) are the same multiset as the two DEPOSITs.

## Checkpoint

`to` = 19/11, and one interval key per ledger date (spec §7.2, §3.4): the previous date's key (or
[0, 0]) plus the date's total move (deposits exactly, each STT row ± 0.005, and the date's trade legs
from the lower to the higher of their exact total and their rows' printed total), cut to the band
of the date's closing balance. It doesn't depend on the path within the day, so it can be wider than
the trace above at the same row:

| Date | Key |
| --- | --- |
| 16/11 | [8331.875, 8331.885] |
| 17/11 | [4873.085, 4873.095] |
| 18/11 | [6763.495, 6763.505] |
| 19/11 | [6012.895, 6012.905] |

- 16/11: 10000, legs exact −701.3181 − 966.1008 = −1667.4189 and printed −701.32 − 966.10 = −1667.42,
  STT −(0.70 ± 0.005): [8331.875, 8331.8861] ∩ [8331.875, 8331.885] = [8331.875, 8331.885].
- 17/11: [8331.875, 8331.885], legs exact −2948.3676 − 506.9705 = −3455.3381 and printed −3455.34,
  STT −(2.95 + 0.51 ± 0.01): [4873.065, 4873.0969] ∩ [4873.085, 4873.095] = [4873.085, 4873.095] (the
  trace's 4873.0945 comes from the bands of the day's earlier rows, which the key doesn't use).
- 18/11: + 2500, leg exact −609.591 and printed −609.59: [6763.494, 6763.505] ∩ [6763.495, 6763.505] =
  [6763.495, 6763.505].
- 19/11: leg exact −749.8497 and printed −749.85, STT −(0.75 ± 0.005): [6012.89, 6012.9103] ∩
  [6012.895, 6012.905] = [6012.895, 6012.905].
