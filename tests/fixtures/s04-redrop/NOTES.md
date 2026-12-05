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

Intervals are stored per ledger date (spec §7.2), so after 1 and 3 the record has keys for 16/11,
17/11, 18/11, 19/11, 20/11, 23/11 and 25/11 (scenario 1's four and scenario 3's three).

- **s01 again**: inception, so the walk starts at [0, 0]. It rebuilds the four keys 16/11 to 19/11
  exactly as stored (all four dates are committed, ≤ 25/11), so C5 passes. Step 4 rewrites them with
  the same values; `to` stays max(25/11, 19/11) = 25/11, and the 20/11 to 25/11 keys are untouched.
  The 25/11 checkpoint and its interval [8972.415, 8972.4224] are kept.
- **s02 again**: the walk starts from the 18/11 key overlapped with the Opening Balance, as in
  scenario 2, and rebuilds 19/11, 20/11, 23/11 and 25/11 equal to the stored keys. `to` stays 25/11.
