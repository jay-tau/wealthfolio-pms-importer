# Scenario 10: interrupted import

State: the first import of scenario 1 crashed after `import` and before step 4. The record has
`fingerprint`, `timezone`, `to: null`, the empty digest and `batch = { from 16/11, to 19/11, planHash
}`. Wealthfolio stored 10 of the 20 planned rows (all of 16/11 and 17/11).

- Dropping `s01-inception` again rebuilds the same plan, so it has the same planHash. The 10 stored
  rows are checked against the plan (they match), the 10 missing ones (18/11 and 19/11) are sent,
  and then step 4 writes `to` = 19/11, the interval [6012.895, 6012.905] and the 20-row digest.
- Dropping `s03-next-day` (20/11 to 25/11) while the batch is open is refused. The screen says to
  drop 16/11 to 19/11 again.

No CSVs of its own: it uses scenario 1's and scenario 3's.
