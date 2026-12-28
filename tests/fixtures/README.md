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
- All keys in `state.record.intervals`, `state.intervalKeys` (uncommitted) and `checkpoint.intervals`
  are under the record's generation. Expected files name generations (`generation`, `G0`, `G1`)
  only in scenario 10; elsewhere there's one generation. `state.otherGenerations` maps an older
  generation to keys it left behind, which are stored but never read. A step without a record that
  has a `checkpoint` creates a fresh record with a new generation (`checkpoint.generation`).
- A `state` may be a string `"after x"`: the stored state after the step whose `drop` starts with
  `x:` in the same file, that is, that step's state plus its `checkpoint` (its intervals added, its
  `to` as the record's `to`). `storedKeysAfter` lists every stored key after a step, by
  generation.
- A summary step may list `builtFrom`: `<scenario dir>/<drop label>` references to the steps it
  stands for; its checkpoint is their checkpoints merged in order. A record's `intervalDates` lists
  every date it has written, or is about to write, a key for (scenario 10).
- A later drop's C5 may give a `start`: `storedDate` (the last committed ledger date before `from`),
  its `stored` interval, the `opening` balance, and the `overlap` of [opening − 0.005, opening +
  0.005] with the stored interval, where the walk starts (spec §3.4). With no committed key before
  `from`, `storedDate` is `null`, `stored` is [0, 0], and `opening` is `null` (no Opening Balance
  row) or 0 (scenario 13).
- An activity has a `date` and an `order`: its 1-based position among that date's activities under
  spec §3.7 (deposits, smallest amount first; then trades by ISIN, BUY before SELL, then settlement
  date, then file position, each followed by its STT; rounding last). The time it gets is 09:00 plus that many seconds (see "Assumptions").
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
  `{ "type": "CREDIT", "subtype": "REFUND", "isExternal": false, "rounding": "0.0081" }`, title
  `Cash rounding`, notes `−₹0.0011 · brings cash to the PMS Bank Book balance for <DD/MM/YYYY>`
  or `+₹0.0081 · brings cash to the PMS Bank Book balance for <DD/MM/YYYY>`, tuple `["rounding", date]`.
- A deposit is titled `Initial inflow` on the date of the account's first, `Additional inflow` after it.
  Its tuple is `["deposit", setDate, amount, n]`.
- `status` is `new` (sent to `import`) or `already-imported` (matched by record ID, not sent).
- `checks` has `pass`, `fail` (with `why`), `not-applicable` (nothing to check) or `not-evaluated`
  (a refusal earlier in the order stops it, it needs every ledger row paired first, or it depends
  on rounding that isn't computed).

## Interval keys and generations

Interval keys are `interval:<accountId>:<generation>:<date>` (spec §7.2). Each record has a random
`generation`, made when the record is created, and lists its `intervalDates`; only keys under the
record's generation are read. Storage can't list keys, so nothing deletes by prefix: "Forget this
account" sets `forgetting`, deletes the keys for its `intervalDates` under its own generation and
deletes the record last (spec §7.3). While that record exists, drops are refused. Keys left after
an interrupted Forget are under a generation no record names: the next first import gets a new
generation and never reads them. `s10-interrupted` has steps for both: leftover keys under `G0`
(scenario 11c's 16/11 value and made-up 18/11 and Sat 28/11 ones) stay stored but unread, so a
30/11-only re-drop after scenarios 1, 3 and 12 (under `G1`) starts from 27/11, not 28/11.

## Assumptions the spec leaves open

These shape the expected values. Each is noted where it applies.

1. Activity time = 09:00:00 + `order` seconds, so the first activity of a day is 09:00:01, as in the spike.
2. In the Bank Book, a day's `Cash Deposits` rows come first, then its Buy and Sell rows in Tran Date
   and Transaction Statement order, then the STT rows in the same order. Only "Buy rows, then STT rows"
   has been observed.
3. The Bank Total and Grand Total amounts are the rounded exact column sums. That can differ from
   the sum of the printed rows (scenario 1: Expenses rows add up to 4.91 but the total says 4.90).
4. The hand-written base chain uses Capital Registers with deposits at inception and Appraisals
   with both cash rows when trades are pending. Generated cases also cover later registers with
   an Opening Balance and Appraisals with only Cash when nothing is pending.
5. Scenario 12 needs a sale that settles two business days after its trade date (a settlement holiday
   on 27/11). With strict T+1 settlement, S4 (sold Thu 26/11) would settle Fri 27/11, during drop b,
   and would no longer be pending at b's close. The holiday delays sale settlements only: buys settle on their trade date.
