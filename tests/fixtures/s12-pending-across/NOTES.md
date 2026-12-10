# Scenario 12: a trade pending across a whole drop

State: scenarios 1 and 3 imported (`to` = 25/11, interval keys 16/11 to 25/11, the last 25/11
[8972.415, 8972.4224]). Each drop starts from the previous drop's last key overlapped with its
Opening Balance ± 0.005; in all three the overlap is the whole stored key. Holdings: INDUSTRIES
3 (17/11 @ 101.3941); POWER 2 (17/11) + 3 (19/11); ETF 48 + 30 + 27.

S4 is a sale on Thu 26/11 that settles Mon 30/11. That needs a settlement holiday on Fri 27/11 (see
the README). The synthetic settlement calendar delays sale settlements only: buys, such as T9 on
27/11, settle on their trade date. With strict T+1, S4 would settle Fri 27/11, during drop b, and
would no longer be pending at b's close: nothing would be pending across a whole drop.

## a. 26/11

T8: Buy 2 POWER NSE @ 252.0000 + 0.1512 = 252.1512, amount 504.3024, STT 0.504 → 0.50, Settlement 504.8064
→ 504.81. S4: Sell 3 INDUSTRIES NSE @ 112.0000 − 0.0672 = 111.9328, amount 335.7984, STT 0.336 → 0.34,
Settlement 335.4624 → 335.46. C4 pending test: |335.46 − (335.7984 − 0.34)| = 0.0016.

Bank Book: Opening 8,972.42 (exact 8972.417275); T8 −504.30 → 8468.114875 → 8,468.11; STT → 8467.610875
→ 8,467.61. Rounding: 8972.42 − 504.3024 − 0.50 = 8467.6176 (S4 pending), so −0.0076. Interval
from the 25/11 key [8972.415, 8972.4224] (8972.42 ± 0.005 overlaps all of it) → [8468.1126,
8468.1200] ∩ [8468.105, 8468.115] → [8468.1126, 8468.115] → STT → [8467.6076, 8467.62] ∩ [8467.605,
8467.615] = [8467.6076, 8467.615], the 26/11 key.

Gains: SR0004, 3 from 17/11: 335.7984 → 335.80, purchase 304.1823 → 304.18, gain 31.6161 → 31.62.
Appraisal: Cash 8,467.61, Rec/Payable 335.462 / 335.46. Replay cash = 8467.61 + 335.7984 − 0.34 = 8803.0684.

## b. 27/11

T9: Buy 20 ETF NSE @ 20.6000 + 0.0124 = 20.6124, amount 412.248, Settlement 412.25. Bank Book: Opening
8,467.61; −412.25 → 8055.362875 → 8,055.36. Rounding: in force includes the stored S4 and its STT, and
both are pending on 27/11, so settled = 8467.61 − 412.248 = 8055.362, giving −0.002. Interval from the
26/11 key [8467.6076, 8467.615] (8467.61 ± 0.005 overlaps all of it) −412.248 → [8055.3596, 8055.367] ∩
[8055.355, 8055.365] = [8055.3596, 8055.365] (the exact walk). The 27/11 key moves T9 from its printed
−412.25 to its exact −412.248: [8055.3576, 8055.367] ∩ [8055.355, 8055.365] = [8055.3576, 8055.365].

S4 is pending at `to` even though it isn't in this drop's Transaction Statement. C6 needs the
Appraisal: Cash 8,055.36 = Grand Total Balance; Rec/Payable 335.46. Replay cash = 8055.36 + 335.4584 =
8390.8184. 8390.8184 − 8055.36 = 335.4584, within 0.015 of 335.46.

## c. 28/11 to 30/11

T10: Buy 1 POWER NSE @ 253.0000 + 0.1518 = 253.1518, STT 0.253 → 0.25, Settlement 253.4048 → 253.40.

The drop runs Sat 28/11 to Mon 30/11: the Transaction Statement and Bank Book print "From 28/11/2026
To 30/11/2026" and the Opening Balance row is dated 28/11. Nothing happens on 28/11 or 29/11, so
every row and figure is the same as for a 30/11-only drop; Open Lots is as of 30/11.

Bank Book: Opening 8,055.36; carry-in Sell S4 (Tran 26/11) +335.80 → 8391.161275 → 8,391.16; T10
−253.15 → 8138.009475 → 8,138.01; STT S4 0.34 → 8137.673475 → 8,137.67; STT T10 0.25 → 8137.420475 →
8,137.42. Footer: 335.80 − 253.15 = 82.65; Expenses 0.59.

C2: the record ends Fri 27/11 and this drop starts Sat 28/11 = 27/11 + 1 calendar day, so it isn't a
gap (spec §7.2). A drop starting Mon 30/11 would skip the weekend and be refused ("Download them from
28/11").

C5 start: the last committed key before 28/11 is 27/11 [8055.3576, 8055.365]; Opening 8,055.36 ±
0.005 = [8055.355, 8055.365] overlaps all of it.

Rounding: 8055.36 + 335.7984 − 0.34 − 253.1518 − 0.25 = 8137.4166, so +0.0034, a CREDIT. Interval from
the 27/11 key [8055.3576, 8055.365]: +335.7984 → [8391.156, 8391.1634]; −253.1518 → [8138.0042,
8138.0116] ∩ [8138.005, 8138.015] = [8138.005, 8138.0116]; STT −(0.34 ± 0.005) → [8137.66, 8137.6766] ∩
[8137.665, 8137.675] = [8137.665, 8137.675]; STT −(0.25 ± 0.005) → [8137.410, 8137.430] ∩ [8137.415,
8137.425] = [8137.415, 8137.425]. The 30/11 key is the same: [8055.3576, 8055.365] + legs from their
exact +82.6466 to their printed +82.65 − (0.59 ± 0.01) = [8137.4042, 8137.435], cut to [8137.415,
8137.425].
