# Scenario 6: each check failing alone

Each step is scenario 1 (empty account, all six files) with one file replaced by a tampered copy, or
with a changed stored state. `diff s01-inception/<file> s06-each-check/cNN-<file>` shows the change.

| Check | Tampering | Why it fails | The other checks |
| --- | --- | --- | --- |
| C1 | `Shares-Listed Total` quantity 14.000 → 15.000 | lots add up to 3 + 8 + 3 = 14 | not evaluated: the parser refuses the file (spec §6); the overall totals still match (92.000) |
| C2 | Open Lots as-of 19/11 → 18/11 | as-of ≠ `to` | C1 passes; the rest aren't evaluated: the parser refuses the drop (spec §6) |
| C3 | state: a manual DEPOSIT of 100 on 10/11 | an activity without this add-on's record ID | replay ignores foreign rows |
| C4 | T3 Settlement Amount 2,951.31 → 2,951.34 | \|2951.34 − (2948.3676 + 2.95)\| = 0.0224 > 0.01 | Settlement Amount of a settled trade isn't used elsewhere |
| C5 | 18/11 deposit row Balance 7,373.09 → 7,373.19 | [4873.085, 4873.0945] + 2500 = [7373.085, 7373.0945] ∩ [7373.185, 7373.195] = ∅ | the day's last Balance (6,763.50) and the footers are unchanged |
| C6 | Cash Rec/Payable 1,987.22 → 1,987.42 (quantity 1,987.416; subtotals to 8,000.32, 12,595.62 and 12,684.02; ETF % Assets 1,591.20 ÷ 12,684.02 = 12.5449% → 12.54%, was 12.55% of 12,683.82; the other percentages don't change at 2 dp) | \|1987.42 − 1987.22\| = 0.20 > 0.015 | nothing else reads the Appraisal |
| C7 (+C8) | ETF 18/11 lot 30 → 31 (cost 629.91, totals adjusted) | replay 78 vs 79 | C1 passes; C8 also fails, unavoidably (see below) |
| C8 | POWER 17/11 unit cost 245.6973 → 245.6937, cost 1,965.55 (totals adjusted) | unit cost differs; cost \|1965.5784 − 1965.55\| = 0.0284 > 0.01 | quantities unchanged |
| C9 | SR0002 Realized Gain/Loss 17.01 → 17.21 | \|17.21 − 17.0104\| = 0.1996 > 0.01 | — |
| C10 | 18/11 credit 2,500.00 → 2,050.00 (balances and total) | {(16/11, 10000), (18/11, 2050)} ≠ the deposits | — |
| C11 | see scenario 8a | — | — |

C1's and C2's tamperings are refused by the parser, so the checks after them are "not-evaluated"
(spec §6), as `expected.json` gives them: the parser stays strict and returns no statement.

C7's tampering here, a holding's quantity, can't fail without C8. C8 matches lots one-to-one with
exact quantities, so any per-ISIN quantity difference also leaves a lot unmatched. A test of "each
tampering fails its check and no other" needs this one to be allowed to fail C8 too. (Other C7
findings fail without C8: a sale of a security never held is `oversold`, its Open Lots untouched.)
