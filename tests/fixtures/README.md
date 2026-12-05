# Test fixtures

Everything here is made up: the manager, address, client code `ZZ0001`, bank, broker, custodian,
securities, ISINs and amounts. The ISINs `INE000X01014`, `INE000Y01012` and `INF000Z01018` have valid
check digits (tested in `tests/fixtures.test.mjs`) and use the placeholder issuer codes `000X`, `000Y`
and `000Z`. Every CSV is listed in `manifest.json` with `"synthetic": true`, and
`tests/fixture-manifest.test.mjs` fails on any `.csv` in the repo that isn't listed.

The CSVs follow `docs/wealthspectrum-layouts.md` byte for byte: LF line endings, no BOM, `"` quoting
only where a field has a comma or a line break, the four-line quoted address, the double space in
`Current Period Settled  Transactions`, `Bank Total ` with its trailing space, the Bank Book's last
record of 19 empty fields, and 17-field rows only in Open Lots' header, first section label and first
section's lots. Each file ends with a line feed after its last record.

## Expected results

Each scenario directory has an `expected.json` and a `NOTES.md` with the arithmetic. They were
calculated by hand (with a desk calculator), independently of any code in this repo. The base chain's
trades are in `base-trades.json`. Scenarios 9 and 11c list their own trades.

Conventions in `expected.json`:

- Dates are ISO, decimals are strings without grouping or trailing zeros, and money amounts are exact.
- `steps` is a sequence of drops. Each one gives the stored `state` before it, the `files` it drops
  (paths relative to `tests/fixtures/`), the `activities` the core builds, the `pendingAtTo` trades,
  the `checks` and the `outcome`.
- An activity has a `date` and an `order`: its 1-based position among that date's activities under
  spec §3.7 (deposits; then trades by ISIN, BUY before SELL, then file position, each followed by its
  STT; rounding last). The time it gets is 09:00 plus that many seconds (see "Assumptions").
- `"trade": "T1"` means a BUY or SELL with that trade's `quantity`, `unitPrice` (net of Brkg.) and
  `amount`. Its metadata is `{ settlementDate, stt, settlementAmount, nameHash }`, with
  settlementAmount negative for a buy and positive for a sale. Its record tuple is
  `["trade", ISIN, tradeDate, settlementDate, side, exchange, quantity, printedUnitPrice, brkg, n]`.
- `"sttOf": "T1"` means the FEE with comment `STT` and amount = that trade's printed STT. Its record
  tuple is `["stt", ...trade tuple]`.
- A rounding is `{ "type": "FEE", "rounding": "-0.0011" }` (amount 0.0011) or
  `{ "type": "CREDIT", "subtype": "REFUND", "isExternal": false, "rounding": "0.0081" }`, comment
  `Rounding`, tuple `["rounding", date]`.
- A deposit's tuple is `["deposit", setDate, amount, n]`.
- `status` is `new` (sent to `import`) or `already-imported` (matched by record ID, not sent).
- `checks` has `pass`, `fail` (with `why`), `not-applicable` (nothing to check) or `not-evaluated`
  (a refusal earlier in the order stops it, or it depends on rounding that isn't computed).

## Assumptions the spec leaves open

These shape the expected values. Each is noted where it applies.

1. `n` in record tuples counts from 0, and a tuple is a JSON array of strings plus the integer `n`.
   The spec doesn't fix the serialisation, so the expected files give tuples, not hashes.
2. Activity time = 09:00:00 + `order` seconds, so the first activity of a day is 09:00:01, as in the spike.
3. In the Bank Book, a day's `Cash Deposits` rows come first, then its Buy and Sell rows in Tran Date
   and Transaction Statement order, then the STT rows in the same order. Only "Buy rows, then STT rows"
   has been observed.
4. The Bank Total and Grand Total amounts are the rounded exact column sums. That can differ from
   the sum of the printed rows (scenario 1: Expenses rows add up to 4.91 but the total says 4.90).
5. In Open Lots, the title records before the header have 16 fields.
6. A later period's Capital Register (its opening row) hasn't been seen, so only inception periods
   with deposits include one. Periods with nothing pending at `to` have no Portfolio Appraisal,
   because an Appraisal without a `Cash Rec/Payable` row hasn't been seen either.
7. Scenario 12 needs a sale that settles two business days after its trade date (a settlement holiday
   on 27/11). With strict T+1 settlement, the drop in between would have no trades, and empty
   reports are refused.
