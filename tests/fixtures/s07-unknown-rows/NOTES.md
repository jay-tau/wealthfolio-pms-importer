# Scenario 7: unknown row kind, section label and total row

Each step is scenario 1 with one file replaced. Each must be refused (C1, spec §9) with a fixed
description, the file position and the row, and must never echo the label.

| File | Inserted | Record | Line |
| --- | --- | --- | --- |
| Bank Book | a `Dividend` row on 18/11 with Income 12.50 (later balances and the footers adjusted by +12.50) | 17 | 20 |
| Transaction Statement | an empty section `Current Period Cancelled Transactions` before the Not Settled section | 18 | 21 |
| Open Lots | `Shares-Listed Sub Total,,,11.000,...` before `Shares-Listed Total` | 14 | 17 |

Record numbers count the quoted four-line address as one record, and line numbers count physical
lines. The spec says "row number" without saying which; both are given.
