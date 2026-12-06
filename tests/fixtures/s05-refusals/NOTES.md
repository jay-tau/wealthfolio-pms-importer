# Scenario 5: gap, different client code, changed timezone

All three start from scenario 1 imported (`to` = 19/11).

- **Gap**: drop `s12-pending-across/b` (27/11 only). A drop must start on or before `to` + 1
  calendar day (Fri 20/11). 27/11 is later, so C2 refuses with "Your last import ended 19/11. These files start 27/11. Download them from 20/11." The other
  checks aren't asserted.
- **Different client code**: `client-code/` is `s03-next-day` with `ZZ0001` replaced by `ZZ0002`
  everywhere: Bank Book Code and Account Code, Open Lots captions and Account column, Capital
  Gain/Loss Client ID, and the Transaction Statement caption. The files agree with each other, but
  SHA-256(salt + "ZZ0002") ≠ the stored fingerprint, so C2 fails. Another client's files are refused
  whatever their ledger says, so the analysis stops before settlement pairing: C4, C5 and C6 aren't
  evaluated (spec §6). The numbers are scenario 3's, so every check that runs passes.
- **Changed timezone**: drop `s03-next-day` unchanged. The record's pinned timezone is Asia/Kolkata,
  and Wealthfolio's setting is now UTC. C2 requires the pinned timezone to equal Wealthfolio's (spec
  §3.7, §6), so C2 fails and the screen explains why. As with another client code, the analysis stops
  before settlement pairing, so C4, C5 and C6 aren't evaluated; every check that runs passes as in
  scenario 3.
