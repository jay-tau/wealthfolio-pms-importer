# WealthSpectrum CSV layouts

The CSV layouts the WealthSpectrum client portal produced for one PMS, December 2026. Headers and
labels are exact, including double spaces and trailing empty fields. Title lines, names and numbers
below are made up. `⏎` marks a line break inside a quoted field.

Common to all files:

- Comma-separated, `"` quoting, LF line endings, no BOM. Every record in a file has the same field
  count unless noted.
- Dates `DD/MM/YYYY`. Numbers use comma thousands groups (`1,234,567.89`, western grouping), a
  leading `-` for negatives, and are quoted when they contain a comma.
- Personal fields (account caption, client name, codes, bank and demat numbers, narration) appear in
  some files. The parser ignores them.

## Transaction Statement (Regular)

10 fields per record. Records:

```
<Manager name>,,,,,,,,,
"<address line 1⏎line 2⏎line 3⏎line 4>",,,,,,,,,
TRANSACTION STATEMENT,,,,,,,,,
From 13/11/2026 To 19/11/2026,,,,,,,,,
Account : <code>     <client caption>,,,,,,,,,
<SCHEME NAME>,,,,,,,,,
Transaction Description,Tran Date,Settlement Date,Security,Exchg,Quantity,Unit Price,Brkg.,STT,Settlement Amount
Current Period Transactions,,,,,,,,,
Current Period Settled  Transactions,,,,,,,,,
Shares - Listed,,,,,,,,,
Buy,16/11/2026,16/11/2026,EXAMPLE INDUSTRIES LTD,NSE,10.000,100.0000,0.0600,1.00,"1,001.60"
Shares - Equity ETF,,,,,,,,,
Buy,16/11/2026,16/11/2026,EXAMPLE NIFTY 50 ETF,NSE,50.000,20.0000,0.0120,0.00,"1,000.60"
Current Period Not Settled Transactions,,,,,,,,,
Shares - Listed,,,,,,,,,
Sell,19/11/2026,20/11/2026,EXAMPLE INDUSTRIES LTD,BSE,4.000,110.0000,0.0660,0.44,439.30
```

- "Settled  Transactions" has two spaces. Observed: a security-type group (e.g. `Shares - Equity
  ETF`) is omitted when it has no rows. Expected but not yet observed: a settlement section is
  omitted when it has no trades (Not Settled when every trade has settled, Settled when every trade
  is pending). The parser accepts either section or group being absent; a
  file with no trades at all is refused until one is seen.
- Quantity 3 decimals, Unit Price 4, Brkg. up to 4, STT and Settlement Amount 2. All positive;
  direction comes from Transaction Description (`Buy`, `Sell`).
- Settlement Amount = quantity × (Unit Price ± Brkg.) ± STT, rounded from the PMS's unprinted STT
  precision, so it can differ by a paisa from the printed fields.
- No totals or footer in CSV.

## Bank Book (Detail Report)

19 fields per record. Records:

```
<Manager name>,,,,,,,,,,,,,,,,,,
"<address>",,,,,,,,,,,,,,,,,,
BANK BOOK,,,,,,,,,,,,,,,,,,
From 18/11/2026 To 19/11/2026,,,,,,,,,,,,,,,,,,
<SCHEME NAME>,,,,,,,,,,,,,,,,,,
Code,Name,Bank Account,Bank Name,Transaction Description,Tran Date,Set Date,Tran Account,Symbol Code,Security,Buy/Sell Amount,Income,Expenses,Dep/With,Balance,Custodian Account,Tran Ref.,Desc/Notes,Account Code
<code>,<name>,<bank acct>,<bank>,Opening Balance,18/11/2026,18/11/2026,,,,0.00,0.00,0.00,0.00,"5,000.00",,,,<acct code>
<code>,<name>,<bank acct>,<bank>,Buy,18/11/2026,18/11/2026,<broker>,<internal code>,EXAMPLE INDUSTRIES LTD,"-1,000.60",0.00,0.00,0.00,"3,999.40",<custodian>,,,<acct code>
<code>,<name>,<bank acct>,<bank>,Sec. Tran. Tax,18/11/2026,18/11/2026,<broker>,<internal code>,EXAMPLE INDUSTRIES LTD,0.00,0.00,1.00,0.00,"3,998.40",<custodian>,,Generated,<acct code>
Bank Total ,,,,,,,,,,"-1,000.60",0.00,1.00,0.00,"3,998.40",,,,
Grand Total,,,,, , , ,,Closing Balance,"-1,000.60",0.00,1.00,0.00,"3,998.40",,,,
<empty record>
```

- No account caption line, unlike the other reports.
- `Opening Balance` is present only when the period doesn't start at inception. It's the first row
  after the header; the first detail row's Balance continues from it.
- Rows are in settlement order. Within a day the observed order is all Buy rows, then all Sec. Tran.
  Tax rows. Where deposits and Sell rows sit within a day hasn't been seen; pairing doesn't depend on it.
- Whether Bank Total sums printed rows or rounds the exact sum hasn't been seen; C5's tolerance
  accepts either. A trade appears only once settled (sales settle T+1).
- Cash change of a row = Buy/Sell Amount (signed) + Income − Expenses + Dep/With (signed). The
  printed Balance is the rounded exact running balance, so it can differ by a paisa from the
  previous Balance plus the printed amounts.
- The Security cell of a deposit holds narration with personal text. Tran Ref. is empty.
- `Bank Total ` has a trailing space.
- `Bank Total ` and `Grand Total` carry the period's column sums, and both carry the closing
  balance in Balance. `Grand Total` has a single space in fields 6–8 and `Closing Balance` in field
  10. The file ends with one record of 19 empty fields.
- Observed row kinds: `Opening Balance`, `Cash Deposits`, `Buy`, `Sec. Tran. Tax`. Expected and
  accepted, but not yet seen in a real file: `Sell`, with the same shape as `Buy` and a positive
  Buy/Sell Amount, and settlement rows whose Tran Date is before the period (trades pending from an
  earlier drop). Both are verified against a real export before release. A deposit row looks like:
  `<code>,<name>,<bank acct>,<bank>,Cash Deposits,13/11/2026,13/11/2026,DIRECT,CASH,<narration>,0.00,0.00,0.00,"5,000.00","5,000.00",<custodian>,, ,<acct code>`

## Open Lots (Generate Upload File = With Gain / Load)

The standard export (`Generate Upload File: No`) has this exact header in CSV record 8,
followed by the Equity group label. The importer recognises it to give export guidance.

```csv
,Account,Buy Date,Quantity,Unit Cost,Total Cost,Price,Market Value,Unrealized Gain/Loss,No.of Days Held,
```

Records have 17 fields up to the end of the first group's lot rows, then 16. Records:

```
<Manager name>,...
"<address>",...
OPEN LOTS,...
19/11/2026,...
Account : <code>     <client caption>,...
<SCHEME NAME>,...
DETAILED REPORT,...
Equity,...
,Account,Buy Date,Quantity,Unit Cost,Total Cost,Price,Market Value,Unrealized Gain/Loss,No.of Days Held,,FMV on 31.01.2018,Effective Cost,Price Indicator,Effective Gain,ISIN Code,
Shares-Listed,...
EXAMPLE INDUSTRIES LTD,<account>,16/11/2026,6.000,100.0600,600.36,105.0000,630.00,29.64,3,ST,0.00,0.00, ,29.64,INE000X01014,
Shares-Listed Total,,,6.000,,600.36,,630.00,29.64,,,,,,,
Shares-Equity ETF,...
Shares-Equity ETF Total,,,<qty>,,<cost>,,<value>,<gain>,,,,,,,
Equity Total,,,<qty>,,<cost>,,<value>,<gain>,,,,,,,
Detailed Total,,,<qty>,,<cost>,,<value>,<gain>,,,,,,,
,,,<qty>,,<cost>,,<value>,<gain>,,,,,,,
```

- One row per open buy lot, in security then buy-date order. Unit Cost excludes STT (the form's
  "Exclude STT From Cost" box, ticked by default).
- Field counts: the title records, the header, the first section label and that section's lot rows
  have 17 fields (the last empty); every later record, from the first group's total row on, has 16. The parser accepts 16 or 17 when the 17th is empty.
- Total rows (`<group> Total`, `Equity Total`, `Detailed Total`, and a final row whose first cell is
  empty) fill Quantity, Total Cost, Market Value and Unrealized Gain/Loss only. They're checked
  against the sum of lots, not imported.
- The field after No.of Days Held is unlabelled and holds `ST` or `LT`. Price Indicator is a single
  space.
- Quantity 3 decimals, Unit Cost up to 4 (a trailing zero can be left out), Price 4, money 2.

## Portfolio Appraisal (Detail, By Asset Class)

9 fields per record. Records:

```
Portfolio Appraisal,,,,,,,,
Account : <code> <client caption>,,,,,,,,
<SCHEME NAME>,,,,,,,,
As of 19/11/2026,,,,,,,,
By Asset Class,,,,,,,,
,,,,,,,,
Security,Quantity,Unit Cost,Cost,Price,Market Value,Gain / Loss (+/-),% G/L,% Assets
,,,,,Accrued Income,,,
Equity,,,,,,,,
EXAMPLE INDUSTRIES LTD,6,100.06,600.36,105.00,630.00,30,4.94%,12.00%
<unlabelled equity subtotal>
Cash and Equivalent,,,,,,,,
Cash,"3,998.400",1.00,"3,998.40",1.00,"3,998.40",0,0.00%,76.00%
Cash Rec/Payable,439.296,1.00,439.30,1.00,439.30,0,0.00%,4.00%
<unlabelled cash subtotal>
<unlabelled grand total>
```

- Subtotal and grand-total rows have an empty first cell and fill Cost, Market Value, Gain / Loss,
  % G/L and % Assets: one after the equity rows, one after the cash rows, then the grand total.
- % G/L and % Assets have 2 decimals and a `%` sign, grouped like the other amounts and quoted when
  that adds a comma (`"1,994.21%"`).
- `Cash` = Bank Book closing balance. `Cash Rec/Payable` = net cash of unsettled trades (sales net
  of STT, less purchases). Its quantity has 3 decimals, its Cost 2. The portal can omit this row
  when its amount is zero. Cash is required and comes first.

## Statement of Capital Gain/Loss

26 fields, header on the first record, no title, period or totals. One row per sale lot:

```
Remarks,Gain Loss Flag,Client ID,Client Name,Security Type,ISIN,Security Code,Security,Demat,Sale Date,Sale Quantity,Sale Rate (S),Sale Amount,Sale Ref,Purchase Date,Purchase Quantity,Purchase Rate (P),Purchase Amount,Purchase Ref,Price on 31-jan-18 (M),Effective Cost/Indexed Cost,Days Held,Realized Gain/Loss,Effective Gain-LT,Lot Number,Short Position Remark
Listed Shares/Equity Mutual Funds (STT paid on Sale),ST,<id>,<name>,Shares,INE000X01014,<code>,EXAMPLE INDUSTRIES LTD-INE000X01014,<demat>,19/11/2026,4.00,109.93,439.74,<ref>,16/11/2026,4,100.0600,400.24,<ref>,N.A.,400.24,3,39.50,0.00,1,
```

- Security has `-<ISIN>` appended; the parser strips it and checks it equals the ISIN column.
- Only `Listed Shares/Equity Mutual Funds (STT paid on Sale)` with Security Type `Shares` has been
  seen. Other Remarks or Security Type values (e.g. an ETF sale) are refused until seen. Sale Rate is printed to 2 decimals (it's Unit Price − Brkg. to
  4 decimals in the XLSX); Purchase Rate to 4.

## Capital Register

10 fields. Records:

```
Capital Register,,,,,,,,,
Account : <code> <client caption>,,,,,,,,,
<SCHEME NAME>,,,,,,,,,
From 13/11/2026 to 19/11/2026,,,,,,,,,
,,,,<---------- Capital at Cost ----------->,,,<---- Capital flow at market value ----->,,
Transaction Description,Tran Date,Set Date,Desc/Notes,Credit,Debit,Balance,Credit,Debit,Balance
Cash Deposits,13/11/2026,13/11/2026,<narration>,"5,000.00",0.00,"5,000.00","5,000.00",0.00,"5,000.00"
Total,,,Closing Balance,"5,000.00",0.00,"5,000.00","5,000.00",0.00,"5,000.00"
```

- The period line uses lower-case `to`, unlike the other reports.
- A later period can start with one `Opening Balance` immediately after the column header.
  Both dates equal the From date, Desc/Notes is empty, and both Credits and Debits are zero.
  The two Balances are amounts brought forward. A register can contain this row and the Total
  with no deposit rows.

## Not yet observed

Empty reports (a period with no trades or no open lots), and any row kind
not listed above. The parser refuses them
until a real export shows their shape. Issue #49 lists what's still to confirm.

## Limits

The parser refuses input larger than any report it reads before decoding it as CSV:

- a selection of more than 12 files after byte deduplication and same-kind replacement. The worker
  decodes one candidate at a time within the per-file byte limit. It retains at most 12 decoded
  reports for analysis. A same-kind replacement can succeed at capacity. A genuine overflow
  entry stays removable and its decoded text is discarded after classification;
- a file larger than 5 MiB (5,242,880 bytes in UTF-8) or with more than 20,000 records (a quoted
  multi-line field is one record). These two checks scan the file's whole text, counting bytes and
  record ends, and stop as soon as a limit is passed; they don't decode it.

Then each file is decoded. A full read first checks the whole text for a byte-order mark or a CR
(an encoding problem, whatever else the file holds). Once decoding begins, a record is refused as
soon as its 65th field starts (more than 64 fields; the widest report, the Statement of Capital
Gain/Loss, has 26), before any of that field is decoded, in a full read and in the kind check
below. The raw parser refuses duplicate report kinds. It reads a second file of the same kind
only until its title and header (or the Capital Gain/Loss header) identify it, and refused without
decoding the rest: a problem further on in it (a CR, broken quoting) doesn't hide that it's a second
file of a kind.

In the numeric fields the parser validates, a number with more than 15 digits before the decimal
point (sign and grouping commas aside) is refused before it's converted to a number, so a long digit
string costs only a scan. The largest a two-decimal field can hold is then 999,999,999,999,999.99,
far beyond any amount in these reports. Cells the parser discards aren't read as numbers at all.

These problems name only the file's position in the drop, and for a record or a number its record
(and column).
