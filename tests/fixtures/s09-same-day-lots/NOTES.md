# Scenario 9: same-day lots, 16/11/2026 to 19/11/2026 (inception)

One security, EXAMPLE INDUSTRIES LTD (INE000X01014). Files: Transaction Statement, Bank Book, Open
Lots, Capital Gain/Loss and Capital Register. There's no Appraisal because nothing is pending at 19/11.

| Id | Trade | Net unit | amount | STT exact → printed | Settlement |
| --- | --- | --- | --- | --- | --- |
| B1 | 16/11 Buy 10 NSE | 100.0000 + 0.0600 = 100.0600 | 1000.60 | 1.00 | 1,001.60 |
| B2 | 16/11 Buy 10 NSE | 102.0000 + 0.0612 = 102.0612 | 1020.612 | 1.02 | 1021.632 → 1,021.63 |
| B3 | 17/11 Buy 5 NSE | 103.5000 + 0.0621 = 103.5621 | 517.8105 | 0.5175 → 0.52 | 518.328 → 518.33 |
| X1 | 17/11 Sell 12 NSE, settles 18/11 | 104.0000 − 0.0624 = 103.9376 | 1247.2512 | 1.248 → 1.25 | 1246.0032 → 1,246.00 |
| X2 | 18/11 Sell 6 NSE, settles 19/11 | 105.0000 − 0.0630 = 104.9370 | 629.622 | 0.63 | 628.992 → 628.99 |
| X3 | 18/11 Sell 4 BSE, settles 19/11 | 105.2000 − 0.0631 = 105.1369 | 420.5476 | 0.4208 → 0.42 | 420.1268 → 420.13 |

FIFO (BUY before SELL on a day; X2 before X3 by file position):

- X1 sells 12: 10 from B1 and 2 from B2. That's the later partial sale that reaches the **second** of
  the two 16/11 lots.
- X2 sells 6 from B2 (8 left → 2).
- X3 sells 4: 2 from B2 and 2 from B3. That's the same-day sale spanning two lots. If X3 came first,
  it would take 4 from B2 and X2 would span B2 and B3: different gains rows.

| Sale Ref | Lot | Sale Amount | Purchase Amount | Gain |
| --- | --- | --- | --- | --- |
| SR0101 X1 | 10 B1 | 10 × 103.9376 = 1039.376 → 1,039.38 | 1,000.60 | 38.776 → 38.78 |
| SR0101 X1 | 2 B2 | 207.8752 → 207.88 | 204.1224 → 204.12 | 3.7528 → 3.75 |
| SR0102 X2 | 6 B2 | 629.622 → 629.62 | 612.3672 → 612.37 | 17.2548 → 17.25 |
| SR0103 X3 | 2 B2 | 210.2738 → 210.27 | 204.1224 → 204.12 | 6.1514 → 6.15 |
| SR0103 X3 | 2 B3 | 210.2738 → 210.27 | 207.1242 → 207.12 | 3.1496 → 3.15 |

Per-sale sums: X1 1247.26 vs 1247.2512 (0.0088 ≤ 0.015). X3 420.54 vs 420.5476 (0.0076). Open Lots:
B3 3 @ 103.5621 = 310.6863 → 310.69.

Bank Book (exact balance → printed): deposit 5000; B1 3999.40; B2 2978.788 → 2,978.79; STT 2977.788 →
2,977.79; STT 2976.768 → 2,976.77. 17/11: B3 2458.9575 → 2,458.96; STT 2458.44. 18/11: X1 3705.6912 →
3,705.69; STT 3704.4432 → 3,704.44. 19/11: X2 4334.0652 → 4,334.07; X3 4754.6128 → 4,754.61; STT
4753.9828 → 4,753.98; STT 4753.562 → 4,753.56. Footer: Buy/Sell −241.60 (exact −241.6017), Expenses
4.84 (exact 4.8363), Dep 5,000.00.

Rounding: 16/11 settled = 5000 − 1000.60 − 1020.612 − 1.00 − 1.02 = 2976.768, so +0.002. 17/11 = 2976.77
− 517.8105 − 0.52 = 2458.4395 (X1 pending), so +0.0005. 18/11 = 2458.44 + 1247.2512 − 1.25 = 3704.4412
(X2 and X3 pending), so −0.0012. 19/11 = 3704.44 + 629.622 − 0.63 + 420.5476 − 0.42 = 4753.5596, so +0.0004.
Interval at the end: [4753.555, 4753.565].
