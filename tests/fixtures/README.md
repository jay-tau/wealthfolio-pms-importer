# Test fixtures

Everything here is made up: the manager, address, client code `ZZ0001`, bank, broker, custodian,
securities, ISINs and amounts. The ISINs `INE000X01014`, `INE000Y01012` and `INF000Z01018` have valid
check digits (tested in `tests/fixtures.test.ts`) and use the placeholder issuer codes `000X`, `000Y`
and `000Z`. Every CSV is listed in `manifest.json` with `"synthetic": true`, and
`tests/fixture-manifest.test.mjs` fails on any `.csv` in the repo that isn't listed.

The CSVs follow `docs/wealthspectrum-layouts.md` byte for byte: LF line endings, no BOM, `"` quoting
only where a field has a comma or a line break, the four-line quoted address, the double space in
`Current Period Settled  Transactions`, `Bank Total ` with its trailing space, the Bank Book's last
record of 19 empty fields, and Open Lots' field counts: 17 fields (the last empty) from the title
block through the first group's lots, then 16 from that group's subtotal on. Each file ends with a
line feed after its last record.

## Expected results

Each scenario directory has an `expected.json` and a `NOTES.md` with the arithmetic. They were
calculated by hand (with a desk calculator), independently of any code in this repo. The base chain's
trades are in `base-trades.json`. Scenarios 9, 11c and 11d list their own trades.

Conventions in `expected.json`:

- Dates are ISO, decimals are strings without grouping or trailing zeros, and money amounts are exact.
- `steps` is a sequence of drops. Each one gives the stored `state` before it, the `files` it drops
  (paths relative to `tests/fixtures/`), the `activities` the core builds, the `pendingAtTo` trades,
  the `checks` and the `outcome`.
- Stored intervals are per ledger date (spec §7.2). `state.record.intervals` maps each stored
  `interval:` key's date to its `[lo, hi]`; `checkpoint.intervals` lists the keys the drop writes
  (the record afterwards holds those plus the earlier ones). Only keys dated ≤ the record's `to`
  are committed.
- A later drop's C5 may give a `start`: `storedDate` (the last committed ledger date before `from`),
  its `stored` interval, the `opening` balance, and the `overlap` of [opening − 0.005, opening +
  0.005] with the stored interval, where the walk starts (spec §3.4).
- An activity has a `date` and an `order`: its 1-based position among that date's activities under
  spec §3.7 (deposits; then trades by ISIN, BUY before SELL, then file position, each followed by its
  STT; rounding last). The time it gets is 09:00 plus that many seconds (see "Assumptions").
- `"trade": "T1"` means a BUY or SELL with that trade's `quantity`, `unitPrice` (net of Brkg.) and
  `amount`. Its metadata is `{ settlementDate, stt, settlementAmount, nameHash }`, with
  settlementAmount negative for a buy and positive for a sale.
- Record tuples (spec §4.3) are JSON arrays whose elements are strings, except `n`, a JSON integer
  counting identical tuples in file order from 0. A trade's tuple is
  `["trade", ISIN, tradeDate, settlementDate, side, exchange, quantity, printedUnitPrice, brkg, n]`:
  the unit price is the printed Unit Price **before** Brkg., and Brkg. is a separate element. T1's is
  `["trade","INE000X01014","2026-11-16","2026-11-16","BUY","NSE","7","100.125","0.0633",0]`. The
  expected files give tuples, not hashes.
- `"sttOf": "T1"` means the FEE with comment `STT` and amount = that trade's printed STT. Its record
  tuple is `"stt"` followed by the trade tuple's elements, flattened:
  `["stt","trade","INE000X01014","2026-11-16","2026-11-16","BUY","NSE","7","100.125","0.0633",0]`.
- A rounding is `{ "type": "FEE", "rounding": "-0.0011" }` (amount 0.0011) or
  `{ "type": "CREDIT", "subtype": "REFUND", "isExternal": false, "rounding": "0.0081" }`, comment
  `Rounding`, tuple `["rounding", date]`.
- A deposit's tuple is `["deposit", setDate, amount, n]`.
- `status` is `new` (sent to `import`) or `already-imported` (matched by record ID, not sent).
- `checks` has `pass`, `fail` (with `why`), `not-applicable` (nothing to check) or `not-evaluated`
  (a refusal earlier in the order stops it, it needs every ledger row paired first, or it depends
  on rounding that isn't computed).

## Interval keys without a record

"Forget this account" deletes the account's `interval:` keys first and its `account:` record last
(spec §7.3). If that's interrupted, keys can be left with no record. A drop for an account with no
record treats them as absent: an inception drop's C5 starts at [0, 0] and compares nothing with
them, and step 4 overwrites them. `s10-interrupted` has a step for this: leftover keys from an
earlier, different import (scenario 11c's 16/11 value and a made-up 18/11 one) don't affect
scenario 1's C5, and are overwritten by its checkpoint.

## Assumptions the spec leaves open

These shape the expected values. Each is noted where it applies.

1. Activity time = 09:00:00 + `order` seconds, so the first activity of a day is 09:00:01, as in the spike.
2. In the Bank Book, a day's `Cash Deposits` rows come first, then its Buy and Sell rows in Tran Date
   and Transaction Statement order, then the STT rows in the same order. Only "Buy rows, then STT rows"
   has been observed.
3. The Bank Total and Grand Total amounts are the rounded exact column sums. That can differ from
   the sum of the printed rows (scenario 1: Expenses rows add up to 4.91 but the total says 4.90).
4. A later period's Capital Register (its opening row) hasn't been seen, so only inception periods
   with deposits include one. Periods with nothing pending at `to` have no Portfolio Appraisal,
   because an Appraisal without a `Cash Rec/Payable` row hasn't been seen either.
5. Scenario 12 needs a sale that settles two business days after its trade date (a settlement holiday
   on 27/11). With strict T+1 settlement, the drop in between would have no trades, and empty
   reports are refused.
