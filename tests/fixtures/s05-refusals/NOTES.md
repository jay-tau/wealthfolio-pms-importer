# Scenario 5: gap, different client code, changed timezone

All three start from scenario 1 imported (`to` = 19/11).

- **Gap**: drop `s12-pending-across/b` (27/11 only). 27/11 > 19/11 + 1 day, so C2 refuses with "Your
  last import ended 19/11. These files start 27/11. Download them from 20/11." The other checks aren't
  asserted.
- **Different client code**: `client-code/` is `s03-next-day` with `ZZ0001` replaced by `ZZ0002`
  everywhere: Bank Book Code and Account Code, Open Lots captions and Account column, Capital
  Gain/Loss Client ID, and the Transaction Statement caption. The files agree with each other, but
  SHA-256(salt + "ZZ0002") ≠ the stored fingerprint, so C2 fails. The numbers are scenario 3's, so
  everything else passes.
- **Changed timezone**: drop `s03-next-day` unchanged. The record's pinned timezone is Asia/Kolkata,
  and Wealthfolio's setting is now UTC. Spec §3.7 refuses the drop with an explanation, but doesn't
  assign it to C1–C11. The expected file marks it as a refusal with reason `timezone`.
