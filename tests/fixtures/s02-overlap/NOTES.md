# Scenario 2: 19/11/2026 to 25/11/2026, overlapping scenario 1 by one day

State: scenario 1 imported (record `to` = 19/11, with interval keys for 16/11 to 19/11; see
scenario 1's checkpoint). Files: Transaction Statement, Bank Book, Open Lots
and Capital Gain/Loss. There's no Appraisal because nothing is pending at 25/11 (README assumption 4),
and no Capital Register because there are no deposits.

## Trades

T6, S1 and S2 (19/11) are now all in the Settled section, because S1 and S2 settle on 20/11 ≤ 25/11.
New trades:

| Id | Trade | Unit price (net) | amount | STT | Settlement Amount |
| --- | --- | --- | --- | --- | --- |
| T7 | 23/11 Buy 27 ETF NSE | 20.5525 + 0.0123 = 20.5648 | 27 × 20.5648 = 555.2496 | 0 | 555.25 |
| S3 | 24/11 Sell 6 POWER NSE, settles 25/11 | 255.0000 − 0.1530 = 254.8470 | 6 × 254.847 = 1529.082 | 6 × 255 × 0.001 = 1.53 | 1529.082 − 1.53 = 1527.552 → 1,527.55 |

## Bank Book

The Opening Balance of 6,763.50 is the end-of-18/11 balance (exact 6763.497875).

| Row | Printed amount | Exact balance | Printed |
| --- | --- | --- | --- |
| 19/11 Buy T6 | −749.85 | 6013.648175 | 6,013.65 |
| 19/11 STT T6 | 0.75 | 6012.898775 | 6,012.90 |
| 20/11 Sell S1 (Tran 19/11) | +989.41 | 7002.305675 | 7,002.31 |
| 20/11 Sell S2 (Tran 19/11) | +999.80 | 8002.105275 | 8,002.11 |
| 20/11 STT S1 | 0.99 | 8001.115275 | 8,001.12 |
| 20/11 STT S2 | 1.00 | 8000.114875 | 8,000.11 |
| 23/11 Buy T7 | −555.25 | 7444.865275 | 7,444.87 |
| 25/11 Sell S3 (Tran 24/11) | +1,529.08 | 8973.947275 | 8,973.95 |
| 25/11 STT S3 | 1.53 | 8972.417275 | 8,972.42 |

Footer: Buy/Sell = −749.85 + 989.41 + 999.80 − 555.25 + 1529.08 = 2,213.19 (exact 2213.1892).
Expenses = 0.75 + 0.99 + 1.00 + 1.53 = 4.27 (exact 4.2698). 6763.50 + 2213.19 − 4.27 = 8972.42.

## Rounding

In force on d: stored activities before 19/11, plus rebuilt non-rounding ones in [19/11, d], plus
rebuilt roundings before d.

- 19/11: stored cash before 19/11 = 6763.50 (scenario 1's 16/11 to 18/11 with their roundings). S1,
  S2 and their STT are pending on 19/11. Settled = 6763.50 − 749.8497 − 0.75 = 6012.9003, so rounding
  = −0.0003. That's the same as the stored row, so it's already imported.
- 20/11: settled = 6012.90 + 989.4069 − 0.99 + 999.7996 − 1.00 = 8000.1165, so rounding = 8000.11 −
  8000.1165 = **−0.0065**.
- 23/11: settled = 8000.11 − 555.2496 = 7444.8604, so rounding = 7444.87 − 7444.8604 = **+0.0096**.
- 24/11: there are no Bank Book rows, so there's no rounding.
- 25/11: settled = 7444.87 + 1529.082 − 1.53 = 8972.422, so rounding = 8972.42 − 8972.422 = **−0.0020**.

## C5 and the interval at the start of an overlapping drop

The last committed ledger date before `from` (19/11) is 18/11, whose stored interval is
[6763.495, 6763.505]. The Opening Balance 6,763.50 ± 0.005 = [6763.495, 6763.505] overlaps it, and the
walk starts from the overlap, [6763.495, 6763.505] (spec §3.4, C5). The 19/11 key, [6012.895,
6012.905], is the end of the day this drop starts on, so it isn't the start.

The exact walk, row by row: T6 −749.8497 → [6013.6453, 6013.6553] ∩ [6013.645, 6013.655] =
[6013.6453, 6013.655]. STT T6 −(0.75 ± 0.005) → [6012.8903, 6012.91] ∩ [6012.895, 6012.905] =
[6012.895, 6012.905]. Then as in scenario 3: 20/11 ends at [8000.11, 8000.115], 23/11 at
[7444.865, 7444.8654], 25/11 at [8972.415, 8972.4224].

The 19/11 key C5 compares with the stored one comes from the stored walk (spec §3.4), which starts
from the whole 18/11 key, not its overlap with the opening: [6763.495, 6763.505] + 19/11's total
move, T6 from its printed −749.85 to its exact −749.8497, − (0.75 ± 0.005) = [−750.605, −750.5947],
gives [6012.89, 6012.9103]; cut to the close's band [6012.895, 6012.905], that's [6012.895,
6012.905]: equal to the stored 19/11 key, as C5 requires on a committed date.

## C11

The record's `to` is 19/11, so 19/11 is the only committed day in [19/11, 25/11]. Stored on 19/11:
SELL S1, STT S1, BUY T6, STT T6, SELL S2, STT S2 and rounding −0.0003. The rebuild gives the same seven
record IDs with equal fields. S1 and S2 moving from the Not Settled to the Settled section doesn't
change their record tuples.

## FIFO at 25/11

S3 sells 6 POWER from the 17/11 lot (8 left after S2), leaving 2 @ 245.6973 = 491.3946 → 491.39. Gains:
SR0003, 6 × 254.847 = 1529.082 → 1,529.08, purchase 6 × 245.6973 = 1474.1838 → 1,474.18, gain 54.8982
→ 54.90, held 7 days. The file also carries SR0001 and SR0002 (S1 and S2), which were traded in this
period.

Open Lots: INDUSTRIES 3; POWER 2 + 3 = 5; ETF 48 + 30 + 27 = 105. Shares-Listed Total 8.000, cost
304.1823 + 491.3946 + 749.8497 = 1545.4266 → 1,545.43. ETF Total 105.000, 966.1008 + 609.591 + 555.2496 =
2130.9414 → 2,130.94.

## Checkpoint

`to` = 25/11. The keys written are the stored walk's (spec §3.4): each date's key is the previous
date's key plus the date's total move (deposits exactly, each STT row ± 0.005, the trade legs from the
lower to the higher of their exact and their printed total), cut to the band of the date's closing
balance. It starts from the whole 18/11 key, not its overlap with the opening.

| Date | Previous key | Total move | Moved | Close band | Key |
| --- | --- | --- | --- | --- | --- |
| 19/11 | 18/11 [6763.495, 6763.505] | [−749.85, −749.8497] − (0.75 ± 0.005) = [−750.605, −750.5947] | [6012.89, 6012.9103] | [6012.895, 6012.905] | **[6012.895, 6012.905]** (unchanged) |
| 20/11 | [6012.895, 6012.905] | [+1989.2065, +1989.21] (exact 989.4069 + 999.7996, printed 989.41 + 999.80) − (0.99 + 1.00 ± 0.01) = [1987.2065, 1987.23] | [8000.1015, 8000.135] | [8000.105, 8000.115] | **[8000.105, 8000.115]** |
| 23/11 | [8000.105, 8000.115] | [−555.25, −555.2496] | [7444.855, 7444.8654] | [7444.865, 7444.875] | **[7444.865, 7444.8654]** |
| 25/11 | [7444.865, 7444.8654] | [+1529.08, +1529.082] − (1.53 ± 0.005) = [1527.545, 1527.557] | [8972.41, 8972.4224] | [8972.415, 8972.425] | **[8972.415, 8972.4224]** |

The exact walk above ends 20/11 narrower, at [8000.11, 8000.115], because it steps row by row; the
key is the stored walk's. 24/11 has no ledger rows, so no key.
