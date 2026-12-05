# Scenario 10: interrupted import

State: the first import of scenario 1 crashed after `import` and before step 4. The record has
`fingerprint`, `timezone`, `to: null`, the empty digest and `batch = { from 16/11, to 19/11, planHash
}`. Wealthfolio stored 10 of the 20 planned rows (all of 16/11 and 17/11).

- Dropping `s01-inception` again rebuilds the same plan, so it has the same planHash. The 10 stored
  rows are checked against the plan (they match), the 10 missing ones (18/11 and 19/11) are sent,
  and then step 4 writes the interval keys 16/11 to 19/11 (as in scenario 1's checkpoint), then the
  record with `to` = 19/11 and the 20-row digest, clearing `batch`.
- **All rows already stored.** If the crash came after `import` and the read-back, during step 4,
  all 20 rows are stored and POSTED and the batch is still open. The state also has interval keys
  that step 4 had started to write: 16/11 (correct) and 17/11 (a deliberately wrong [0, 0]). They're
  dated after the record's `to` (null), so they aren't committed: C5 starts at [0, 0] (inception)
  and compares nothing with them. Dropping `s01-inception` again matches all 20 rows, so nothing is
  new and `import` is called **zero** times. Step 4 then writes all four interval keys (overwriting
  17/11 with [4873.085, 4873.0945]), then the record with `to` = 19/11 and the 20-row digest, and
  clears `batch`.
- Dropping `s03-next-day` (20/11 to 25/11) while the batch is open is refused. The screen says to
  drop 16/11 to 19/11 again.

No CSVs of its own: it uses scenario 1's and scenario 3's.

## Leftover interval keys without a record

The account is empty and has no record, but two `interval:` keys are left: 16/11 [1367.6645, 1367.665]
(scenario 11c's value) and 18/11 [9999.995, 10000.005] (made up). "Forget this account" deletes keys
before the record, so this shouldn't happen, but a drop must not be affected if it does (spec §7.3).
Dropping `s01-inception` is a first import: C5 starts at [0, 0], ignores both keys and compares
nothing with them, and passes with scenario 1's trace (16/11 ends at [8331.8761, 8331.885] and 18/11
at [6763.495, 6763.5035], both different from the leftovers). Step 4 overwrites them, so the record
then has exactly scenario 1's four keys.
