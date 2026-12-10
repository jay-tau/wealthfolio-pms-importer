# Scenario 13: a drop with no committed ledger date before `from`

The account opened Fri 13/11; its first ledger row is the 16/11 deposit. The rows, trades (11c's H1
and H2) and figures are scenario 11c's; only the periods differ. Spec §3.4: if no committed
`interval:` key is dated before `from`, C5 starts at [0, 0], and the drop must have no Opening
Balance row or one of 0.00 (the cash before the first ledger row is zero).

## a. Inception, 13/11 to 16/11

11c's four files with "From 13/11/2026 To 16/11/2026" (Capital Register "From 13/11/2026 to
16/11/2026"). It's the account's inception, so the Bank Book has no Opening Balance row; C2's
first-import rules hold (Open Lots buy dates 16/11 ≥ 13/11). The five activities, rounding and C5
walk are 11c's: from [0, 0] the walk ends at [1367.66, 1367.665] (see `s11-ledger-precision/NOTES.md`).
Checkpoint: `to` 16/11, key 16/11 [1367.655, 1367.665].

## b. Re-drop, 14/11 to 16/11

The Transaction Statement and Bank Book print "From 14/11/2026 To 16/11/2026". Starting after the
account's inception, the Bank Book has an Opening Balance row dated 14/11: 0.00, the balance before
any ledger row. No Capital Register (a later period's isn't seen); C10 is not applicable.

C2: from 14/11 ≤ the record's `to` 16/11 + 1 day, an overlap.

C5: the only committed key is 16/11, which isn't before 14/11, so there's no committed ledger date
before `from` and the start is [0, 0]. The Opening Balance is 0.00, as required; [0, 0] ∩
[0.00 − 0.005, 0.00 + 0.005] = [0, 0]. The walk is 11c's, and the stored walk rebuilds 16/11's key
[1367.655, 1367.665], equal to the stored one. The five rows are already imported: `import` isn't
called.

## c. Re-drop of a

Step a's files again, from 13/11: no committed key before 13/11, so the start is [0, 0], and there's
no Opening Balance row. As in b, the stored walk rebuilds the stored 16/11 key and nothing is
imported.
