# Scenario 3: 20/11/2026 to 25/11/2026, the day after scenario 1

State: scenario 1 imported (record `to` = 19/11, interval keys 16/11 to 19/11, the last
[6012.895, 6012.905]). Files: Transaction
Statement, Bank Book, Open Lots and Capital Gain/Loss. There's no Appraisal (nothing pending) and no
Capital Register (no deposits).

The trades, Bank Book rows from 20/11, roundings and FIFO are those of scenario 2 (see its NOTES.md).
The differences:

- The Transaction Statement has only T7 and S3. S1 and S2 were traded on 19/11, before `from`.
- The Bank Book's Opening Balance is 6,012.90 (19/11 end). The last committed ledger date before
  `from` is 19/11, stored [6012.895, 6012.905]; 6012.90 ± 0.005 = [6012.895, 6012.905] overlaps it, and
  the walk starts from the overlap, [6012.895, 6012.905]. Interval trace (each Sell, Buy and STT row
  by its printed amount ± 0.005): S1 +989.41 → [7002.30, 7002.32] ∩ [7002.305, 7002.315] =
  [7002.305, 7002.315]. S2 +999.80 → [8002.10, 8002.12] ∩ [8002.105, 8002.115] =
  [8002.105, 8002.115]. STT S1 −(0.99 ± 0.005) → [8001.11, 8001.13] ∩ [8001.115, 8001.125] =
  [8001.115, 8001.125]. STT S2 → [8000.11, 8000.13] ∩ [8000.105, 8000.115] = [8000.11, 8000.115]. T7
  −555.25 → [7444.855, 7444.87] ∩ [7444.865, 7444.875] = [7444.865, 7444.87]. S3 +1529.08 →
  [8973.94, 8973.955] ∩ [8973.945, 8973.955] = [8973.945, 8973.955]. STT S3 −(1.53 ± 0.005) →
  [8972.41, 8972.43] ∩ [8972.415, 8972.425] = [8972.415, 8972.425].
- **Carry-ins**: S1 and S2 are stored trades with trade date 19/11 < `from` ≤ settlement 20/11 ≤
  `to`. Their Sell rows (Tran Date 19/11, Set Date 20/11, +989.41 and +999.80) and STT rows (0.99 and
  1.00) pair with them by nameHash. C2 accepts the detail rows' Tran Date 19/11 being before `from`,
  because Set Date 20/11 is in the period.
- Footer: Buy/Sell = 989.41 + 999.80 − 555.25 + 1529.08 = 2,963.04 (exact 2963.0389). Expenses =
  0.99 + 1.00 + 1.53 = 3.52 (exact 3.5204). 6012.90 + 2963.04 − 3.52 = 8972.42.
- Rounding on 20/11: in force = everything stored before 20/11, whose cash is 8000.1165 (scenario 1's
  replay cash, which includes S1, S2 and their STT). Nothing is pending on 20/11, because S1 and S2
  settle that day. Rounding = 8000.11 − 8000.1165 = −0.0065, the same as scenario 2.
- Capital Gain/Loss has only SR0003 (S3).
- C11 is not applicable: no stored activity is dated on or after `from`.

Checkpoint: `to` = 25/11, interval keys 20/11 [8000.105, 8000.115] (19/11's key plus the day's total, cut
to the close's band: wider than the trace's [8000.11, 8000.115] after STT S2), 23/11
[7444.865, 7444.87] and 25/11 [8972.415, 8972.425].

The six new activities have the same record IDs as scenario 2's six new ones, so either path leads to
the same stored history.
