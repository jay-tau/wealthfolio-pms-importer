# Scenario 4: re-drop of scenarios 1 and 2 after 1 and 3

No new files. The steps drop `s01-inception` and then `s03-next-day`, which store 20 + 6 = 26
activities with `to` = 25/11. Then they drop `s01-inception` again, and then `s02-overlap`.

- **s01 again**: the rebuild gives the same 20 activities as scenario 1 (same record IDs and fields),
  and every day 16/11 to 19/11 is ≤ the record's `to`, so C11 compares all 20 one-to-one. Nothing is
  new, so `import` isn't called (an empty import returns `success: false`). Every check still runs.
  The C6 numbers are scenario 1's: S1 and S2 are pending at this drop's `to`, 19/11.
- **s02 again**: the 13 activities dated 19/11 to 25/11 (7 on 19/11, then 20/11 rounding, 23/11 BUY T7
  and rounding, 24/11 SELL S3 and STT, 25/11 rounding) were all stored by scenarios 1 and 3. Nothing is
  new.

Checkpoint: spec §7.2 step 4 writes `to` = max(stored `to`, new `to`) **and** `interval`. For the s01
re-drop, the new `to` (19/11) is before the stored one (25/11). Writing 19/11's interval next to
`to` = 25/11 would corrupt the next drop's C5 start, so the expected record keeps the 25/11 interval
[8972.415, 8972.4224]. The spec should say the interval is written only when `to` advances.
