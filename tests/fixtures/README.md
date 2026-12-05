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
trades are in `base-trades.json`. Scenarios 9, 11c and 11d list their own trades; scenario 13 reuses 11c's.

Conventions in `expected.json`:

- Dates are ISO, decimals are strings without grouping or trailing zeros, and money amounts are exact.
- `steps` is a sequence of drops. Each one gives the stored `state` before it, the `files` it drops
  (paths relative to `tests/fixtures/`), the `activities` the core builds, the `pendingAtTo` trades,
  the `checks` and the `outcome`.
- Stored intervals are per ledger date (spec §7.2). `state.record.intervals` maps each stored
  `interval:` key's date to its `[lo, hi]`; `checkpoint.intervals` lists the keys the drop writes
  (the record afterwards holds those plus the earlier ones). Only keys dated ≤ the record's `to`
  are committed.
- A `state` may be a string `"after x"`: the stored state after the step whose `drop` starts with
  `x:` in the same file, that is, that step's state plus its `checkpoint` (its intervals added, its
  `to` as the record's `to`). If that step had no record, its fresh record first deleted every
  stored `interval:` key (spec §7.2). `storedKeysAfter` lists every stored key after a step.
- A later drop's C5 may give a `start`: `storedDate` (the last committed ledger date before `from`),
  its `stored` interval, the `opening` balance, and the `overlap` of [opening − 0.005, opening +
  0.005] with the stored interval, where the walk starts (spec §3.4). With no committed key before
  `from`, `storedDate` is `null`, `stored` is [0, 0], and `opening` is `null` (no Opening Balance
  row) or 0 (scenario 13).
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

"Forget this account" sets `forgetting` on the record, deletes the account's `interval:` keys and
deletes its `account:` record last (spec §7.3). While the record exists, drops are refused. If keys
are left with no record, the next drop is a first import: its C5 starts at [0, 0] and compares
nothing with them, and creating its fresh record first deletes every `interval:<accountId>:*` key,
including ones on dates no drop writes (a weekend). `s10-interrupted` has steps for both: leftover
keys (scenario 11c's 16/11 value and made-up 18/11 and Sat 28/11 ones) are gone before any later C5
runs, so a 30/11-only re-drop after scenarios 1, 3 and 12 starts from 27/11, not 28/11.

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
   on 27/11). With strict T+1 settlement, S4 (sold Thu 26/11) would settle Fri 27/11, during drop b,
   and would no longer be pending at b's close. The holiday delays sale settlements only: buys settle on their trade date.
