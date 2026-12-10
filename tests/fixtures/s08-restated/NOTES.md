# Scenario 8: restated overlap and a deleted earlier activity

## a. Restated overlap

State: scenario 1 imported. Drop `a/` (Transaction Statement, Bank Book and Open Lots) with
`s02-overlap/capital-gain-loss.csv`. The PMS has restated T6's Brkg. from 0.1499 to 0.1500:

- T6' amount = 3 × (249.8000 + 0.1500) = 749.85 (was 749.8497). Its STT is unchanged at 0.7494 →
  0.75, and its Settlement Amount is 749.85 + 0.7494 = 750.5994 → 750.60, also unchanged.
- The PMS's exact balance is 0.0003 lower from 19/11 on. Printed Balances that change: 20/11 after
  S2, 8002.104975 → 8,002.10 (was 8,002.11); after STT S1, 8001.114975 → 8,001.11 (was 8,001.12); and
  23/11, 7444.864975 → 7,444.86 (was 7,444.87).
- Open Lots: POWER 19/11 unit cost 249.9500.

Rounding: 19/11 settled = 6763.50 − 749.85 − 0.75 = 6012.90, so there's no rounding. 20/11 = 8000.11 −
8000.1165 = −0.0065. 23/11 = 7444.86 − 7444.8604 = −0.0004, a FEE. 25/11 = 8972.42 − (7444.86 + 1529.082 −
1.53) = +0.008. The interval stays non-empty (keys 19/11 [6012.895, 6012.905]; 20/11 [8000.105,
8000.115]; 23/11 [7444.855, 7444.865]; 25/11 [8972.415, 8972.425]). The walk starts from the stored
18/11 key overlapped with the Opening Balance, [6763.495, 6763.505], as in scenario 2. T6'
−(749.85 ± 0.005) → [6013.64, 6013.66] ∩ [6013.645, 6013.655], then STT −(0.75 ± 0.005) →
[6012.89, 6012.91] ∩ [6012.895, 6012.905] = [6012.895, 6012.905].

The 19/11 key C5 compares with the stored one comes from the stored walk (spec §3.4), which starts
from the whole stored 18/11 key, not its overlap with the opening: [6763.495, 6763.505] + 19/11's
total move, −(749.85 ± 0.005) − (0.75 ± 0.005) = [−750.61, −750.59], gives [6012.885, 6012.915]; cut
to the close's band [6012.895, 6012.905], that's [6012.895, 6012.905]: equal to the stored 19/11
key, so C5 passes on the committed date.

C11 fails on 19/11, the record's only committed day in the drop. The stored BUY T6, its STT FEE and
the rounding FEE 0.0003 have no rebuilt match (T6's tuple includes brkg, and the STT's tuple includes
T6's tuple), and the rebuilt T6' and its STT have no stored match. The replay uses T6', so C8 passes
with the restated Open Lots. C5 passes.

## b. Deleted earlier activity

State: scenario 1 imported, then the user deleted the STT FEE of T1 (16/11, 0.70). Drop `s02-overlap`.

- C3: the digest recomputed from stored add-on rows ≤ 19/11 (19 rows) ≠ the record's digest (20 rows).
  An edited history refuses the drop whatever the files say, so the analysis stops before settlement
  pairing: C4, C5, C6 and C11 aren't evaluated (spec §6). C7–C9 still run on the replay.
- C11, had the digest been recomputed after the deletion: in force on 19/11 now lacks −0.70, so settled(19/11) = 6012.9003 + 0.70 = 6013.6003. The
  rebuilt rounding is 6012.90 − 6013.6003 = −0.7003, a FEE of 0.7003, but the stored rounding with the
  same record ID is 0.0003.
