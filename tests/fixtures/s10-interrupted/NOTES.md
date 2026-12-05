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

Its only CSVs are `s12c-30/` (below); the other steps use scenario 1's, 3's and 12's.

## An interrupted Forget

"Forget this account" sets `forgetting` on the record, deletes the account's `interval:` keys, then
deletes the record (spec §7.3).

**Record gone, keys left.** The account is empty and has no record, but three `interval:` keys are
left: 16/11 [1367.6645, 1367.665] (scenario 11c's value), 18/11 [9999.995, 10000.005] and Sat 28/11
[5000, 5000.005] (both made up). Dropping `s01-inception` is a first import: C5 starts at [0, 0],
ignores the keys and compares nothing with them, and passes with scenario 1's trace (16/11 ends at
[8331.8761, 8331.885] and 18/11 at [6763.495, 6763.5035], both different from the leftovers). Step 2
creates a fresh record, so it first deletes every `interval:<accountId>:*` key (all three), then
writes the record. Step 4 writes scenario 1's four keys, so storage then holds exactly 16/11 to
19/11. No drop ever writes 28/11 (a Saturday without ledger rows: scenario 12 c covers it, from 28/11,
but writes keys only for ledger dates), so only the deletion removes it.

Then `s03-next-day` and `s12-pending-across` a, b and c are imported as in scenarios 3 and 12; the
record ends 30/11 with keys 16/11 to 19/11, 20/11, 23/11, 25/11, 26/11, 27/11 and 30/11 (each
scenario's checkpoint values, unchanged).

**The later overlap.** The user re-drops 30/11 alone: `s12c-30/` is scenario 12 c's three files
exported for 30/11 only (period line From 30/11/2026 To 30/11/2026, Opening Balance dated 30/11;
every row and figure as in 12 c). From 30/11 is an overlap of the committed 30/11, and C5 starts
from the last committed key before 30/11. (Re-dropping 12 c itself, from 28/11, would start from
27/11 whether or not 28/11 survived.) Keys dated < 30/11 and ≤ `to` 30/11: the latest is 27/11 [8055.3596, 8055.365]. Opening 8,055.36 ± 0.005 = [8055.355, 8055.365]; overlap
= [max(8055.3596, 8055.355), min(8055.365, 8055.365)] = [8055.3596, 8055.365], scenario 12 c's start.
The walk is then 12 c's and ends at [8137.415, 8137.425], equal to the stored 30/11 key. All three
rows are already imported: `import` isn't called. Had 28/11 survived, it would be the latest key
before 30/11 and ≤ `to`, the start would be [5000, 5000.005], and [8055.355, 8055.365] wouldn't
overlap it: C5 would fail a correct drop.

**Record still there.** If Forget is interrupted after deleting the 16/11 and 17/11 keys, the record
(with `forgetting`) remains. Dropping `s01-inception` is refused: the screen says to press "Forget
this account" again. The remaining keys (18/11, 19/11) are never read.
