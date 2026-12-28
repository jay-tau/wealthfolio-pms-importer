# PMS Importer for Wealthfolio: spec

Status: draft 5, after four review rounds, updated with the step-1 spike (docs/spike-results.md),
which confirmed the Wealthfolio behaviour this spec relies on against the real v3.13.1 server. The
current host requirement is Wealthfolio 3.14.0 or later. All numbers in this document are made up.

## 1. Goal

A Wealthfolio add-on that imports the reports a portfolio management service (PMS) gives its
clients, so that Wealthfolio shows the same cash, share counts, lot costs and realised gains as the
PMS's own statements.

The user's words: "I drag and drop, and it gets fixed."

- One page inside Wealthfolio. The user drops a period's report CSVs on it.
- The add-on recognises each file, builds Wealthfolio activities, shows a check screen and imports.
- Dropping the same period again, or an overlapping one, imports only what's new.
- The first time only, it asks which Wealthfolio account to use and confirms each listing. It
  remembers both.
- It refuses to import when cash, share counts or costs don't match the statements, and says why in
  plain words.

### Scope of v1

- CSV exports from the WealthSpectrum client portal (Applied Software). README wording: "Reads
  WealthSpectrum reports; tested with one PMS." Exact layouts: `docs/wealthspectrum-layouts.md`.
- Indian listed shares and ETFs, INR, with NSE preferred and BSE as the fallback.
- An account imported from the PMS account's inception. Starting mid-life is a later feature.
- A PMS whose printed prices and charges reproduce its ledger amounts to the paisa (§3.2). Other
  PMS firms may customise WealthSpectrum reports, and firms on other back-office software produce
  different files. A new layout is added only when someone supplies real files.

### Not in v1

PDF/XLSX parsing, portal login or scraping, price import, undo or automatic reset, repair of
restated history, importing into one account from more than one device, the
performance reports, dividends, TDS, withdrawals, management fees, corporate actions (including
splits), interest, mutual funds, bonds, F&O, short positions. Rows of an unsupported kind block the
import with a clear message (§9).

## 2. Architecture

```
CSV files ─▶ detect + parse (WealthSpectrum) ─▶ Statement
                                                   │
     account's activities + add-on storage ────────┤
                                                   ▼
 core: resolve ─▶ build ─▶ rounding ─▶ match existing ─▶ check ─▶ plan ─▶ screen ─▶ import ─▶ verify
```

- **Parsing** (`src/wealthspectrum/`): pure functions from file text to typed records. Detection uses
  the title row and the exact header row, never the file name. Each parser reads an allowlist of
  columns (§2.1) and discards everything else as it reads. Anything unexpected (unknown section
  label, row kind, total row, column or field count) is a problem that blocks the import. Numbers
  become exact decimals, never JS floats. A second format would be a sibling module producing the
  same `Statement`; there's no plug-in registry.
- **Core** (`src/core/`): no UI and no host calls; unit-tested with plain data. Input: the
  `Statement`, the account's activities (normalised by the host layer, §4), stored state and
  answers. Output: a plan.
- **Host layer** (`src/host/`): reads Wealthfolio, normalises what it reads, calls `checkImport` and
  `import`, waits for recalculation, reads back.
- **Analysis worker** (`src/analysis/`, step 8): the parser, and `analyseDrop` with `checkDrop`
  after it, run in a Web Worker. The page stays responsive during pairing stress cases (§3.6)
  and contrived C9 cases (§6). The split: everything that calls Wealthfolio stays in the add-on's frame, where the
  SDK works (its bridge posts to Wealthfolio's window), and so do the locks and the session's holds
  (§7.2), which must be one per session; the worker gets only what the host layer read and returns
  only typed data. `evaluateDrop` makes its reads in the frame, hands the worker the statement,
  the built activities, the stored state, the listings, the salt, the zone and the account's facts,
  and gets the analysis and the report back; `build`, the asset and blocker reads, the holdings
  limit and the evaluation's canonical text stay in the frame (each a few passes or sorts over the drop and the stored activities). Each job
  runs in a worker of its own, started for it and ended when it settles. Cancel
  ends the job's worker wherever its work is, and the job's result is never used. Values cross by
  structured clone, Decimals and Fractions given their prototypes back on arrival, so a worker's
  evaluation is the frame's, canonical text and all. The worker is a classic one started from a blob
  URL (3.14.0's add-on frame allows `blob:` scripts, and Chromium won't start a module worker from a
  blob URL in an opaque-origin frame); one that can't start leaves the job to the frame. The import
  (§7.2) runs its step 1 and its re-evaluation through a worker too, but can't be cancelled: it
  holds the account's lock and writes. Each worker job has five minutes to reply with a result.
  At the deadline the worker ends and the job fails. During import the failed outcome leaves
  any unfinished batch for recovery and publishes no checkpoint.

### 2.1 Statement

```ts
interface Statement {
  period: { from: LocalDate; to: LocalDate };
  clientCode: string;          // in memory only: compared across files, then hashed (§7.2)
  trades: Trade[];
  ledger: LedgerRow[];
  openingBalance?: Decimal;    // only if the Bank Book has an Opening Balance row
  footers: { bankTotal: Amounts; grandTotal: Amounts };
  openLots: OpenLot[];         // as of `to`
  openLotTotals: { label: string; quantity: Decimal; totalCost: Decimal }[];  // per group and overall
  realised: RealisedLot[];     // empty when the period has no sale
  appraisal?: { cash: Decimal; recPayable: Decimal };
  capitalFlows?: CapitalFlow[];
  isinByName: Map<string, string>;
}
```

Column allowlists:

| Report | Columns kept |
| --- | --- |
| Transaction Statement | Transaction Description, Tran Date, Settlement Date, Security, Exchg, Quantity, Unit Price, Brkg., STT, Settlement Amount; section (settled or not); file position; caption code (check only) |
| Bank Book | Code (client check only), Transaction Description, Tran Date, Set Date, Security (only on Buy, Sell and Sec. Tran. Tax rows), Buy/Sell Amount, Income, Expenses, Dep/With, Balance; Bank Total and Grand Total amounts |
| Open Lots | group, security name, Buy Date, Quantity, Unit Cost, Total Cost, ISIN Code; label, Quantity and Total Cost of total rows; caption code (check only) |
| Capital Gain/Loss | Client ID, Remarks, Security Type, Sale Ref (checks and grouping only, in memory), ISIN, Security (`-<ISIN>` stripped and checked), Sale Date, Sale Quantity, Sale Amount, Purchase Date, Purchase Quantity, Purchase Amount, Realized Gain/Loss; file position |
| Portfolio Appraisal | Cost of the Cash and optional Cash Rec/Payable rows; caption code (check only) |
| Capital Register | Transaction Description, Tran Date, Set Date, and the capital-at-cost Credit and Debit (fields 5 and 6; the headings repeat for the market-value group); caption code (check only) |

Narration, names, bank, demat and broker fields are never read into records.

Name normalisation (for `isinByName`, pairing and `nameHash`): trim, collapse runs of whitespace
to one space, ASCII upper-case.

## 3. Accounting rules

From one PMS's published accounting policy and its exports.

### 3.1 Files per drop

See the [export settings in Using it](../README.md#using-it). The checklist shows the same settings, report purposes and date guidance under “How to export”. A standard Open Lots header (all 11 fields match the observed standard headings in record 8 with the Open Lots title) fails C1 with `standard-open-lots` and names the upload setting and STT checkbox. For other wrong formats or layouts, C1 directs the user to the export settings.

One file per kind. Range reports must have equal `from` and `to`; Open Lots and Appraisal must be as
of `to`. The Capital Gain/Loss CSV has no title or period; it's recognised by its header and must
contain exactly the period's sales (C9). The client code must be equal in every file that prints one
(Bank Book Code, Capital Gain/Loss Client ID, the code in each "Account :" caption).

### 3.2 Trades

One BUY or SELL per Transaction Statement row, dated the **trade date**.

| Field | Value |
| --- | --- |
| `unitPrice` | Unit Price + Brkg. (buy) or Unit Price − Brkg. (sell). Brkg. is all per-share charges. Example: 100.0000 + 0.0600 = 100.0600 = Open Lots Unit Cost. |
| `quantity` | Quantity |
| `amount` | quantity × unitPrice **exactly, unrounded** (e.g. 7 × 100.0633 = 700.4431) |
| `fee`, `tax` | 0 |

Why: Wealthfolio stores a supplied trade amount as given, derives a BUY lot's cost from it (unit
cost = amount ÷ quantity) and a SELL's proceeds from it. An exact amount makes each lot's unit cost
the PMS's unit cost, and each sale's proceeds quantity × the PMS's net sale rate. A rounded amount
would shift unit costs; fee or tax on the trade would add STT to cost, which the PMS doesn't do.

**Supported only when the printed figures reproduce the ledger.** For every settled trade,
|Buy/Sell Amount| must be within ₹0.005 of `amount` (C4), whichever way the
PMS rounds a half paisa. If a PMS keeps unprinted decimals
in its per-share charges so that this fails, the import is refused with "This PMS's printed prices
don't reproduce its cash; this add-on can't match it exactly." It never guesses a price.

The asset uses the NSE listing when available, and otherwise the BSE listing (§5). A share bought on BSE is the same holding; the exchange is
in the record ID. Each trade's add-on metadata keeps `{ settlementDate, stt, settlementAmount, nameHash }` (nameHash
= SHA-256 of the normalised printed name; settlementAmount signed, + for a sale), so later drops can
rebuild which trades were pending, check them at `to`, and match their settlement rows by name.

A trade still pending at `to` must already show it can settle exactly: its Settlement Amount must be
within ₹0.005 (no STT) or ₹0.01 (with STT) of amount ∓ STT (C4).

### 3.3 STT

STT is an expense, not part of cost. Each trade with non-zero STT gets one **FEE** activity, dated
the trade date, amount = the Transaction Statement's STT, with no asset (Wealthfolio stores FEE as a
cash movement and drops any symbol), comment "STT". Its link to the trade is its record ID.

### 3.4 Daily rounding

The PMS computes with more decimals than it prints, and its cash carries them: each printed Buy/Sell
Amount and STT is the rounding of an amount it holds, and each Balance the rounding of its running
sum. That amount isn't a trade's quantity × (unit price + brokerage) either: the PMS keeps
unprinted decimals in its prices and charges too. In a real export a Balance now and then differs
by a paisa from the previous Balance plus the row's printed amount, and the running sum of exact
amounts drifts more than half a paisa from the Balances. Wealthfolio's cash after exact trade
amounts and printed STT therefore differs from the printed balance by fractions of a paisa per
trade and STT row, which can add up to a few paise over a day.

Definitions, for a day d:

- **in force on d**: stored POSTED add-on activities dated before `from`, plus rebuilt non-rounding
  activities dated in [from, d], plus rebuilt rounding activities dated before d.
- **pending on d**: trades (and their STT) with trade date ≤ d < settlement date.
- **settled(d)** = cash of the activities in force on d, minus the cash of those pending on d.

A **ledger date** is a date with at least one Bank Book detail row (by Set Date). The Opening Balance
row isn't a detail row: its date isn't a ledger date unless detail rows share it. For each ledger
date d in [from, to]:

> rounding(d) = Bank Book Balance after d's last row − settled(d)

If non-zero, it's one activity on d: FEE for a negative value, CREDIT with subtype `REFUND` and
`isExternal: false` for a positive one (internal, not an external flow; confirmed by the spike),
description (Wealthfolio's activity list title) `Cash rounding`. A sale's cash usually reaches the ledger
the next working day, so a rounding can fall on a date with no other activity. Its title then names the
earlier trades the ledger books that day, by trade date: `Cash rounding · sales of 19/11/2026`
(`sale`, `buy`, `buys`, or `trades` for both kinds; several dates read `17/11/2026 and 18/11/2026`), and
the check screen's line for that day says `1 rounding for the sales of 19/11/2026`. It stays on the ledger
date because the trade date may already be imported when the ledger's Balance arrives. Its comment (Wealthfolio's notes)
is the exact signed amount and the reason: `+₹0.0034 · brings cash to the PMS Bank Book balance for 16/11/2026`
for a CREDIT, or `−₹0.0034 · brings cash to the PMS Bank Book balance for 16/11/2026` for a FEE.
The sign is `+` or U+2212 `−`, the amount is the `Decimal`'s own string without rounding or padding,
and the date is `DD/MM/YYYY`, as on the check screen. Amounts are sent as positive magnitudes.
A stored title is never compared or changed, so roundings imported by 0.4.0 or 0.4.1 keep the plain title, and
those imported by 0.3.0 or earlier keep the title `Rounding`. Imported on 3.14.0, they have no
description, and the list shows their comment. Imported on 3.13 and upgraded, 3.14.0's migration
copied their comment into the description (`crates/storage-sqlite/migrations/2026-11-29-000001_activity_description`,
for CSV-sourced rows, which include add-on imports). Either way 3.14.0's import sets a description only
when it creates an activity, and the add-on never re-sends a stored row. It doesn't depend on how the PMS
arrived at its cash: settled(d) is Wealthfolio's exact cash and the Balance is the printed one, so
after each ledger date's rounding Wealthfolio's cash is the printed Balance. It takes up the day's
difference between the PMS's cash and the exact amounts (₹0.0248 on the made-up day with both
residues in tests/core-c5-rounded-legs.test.ts).

**Feasibility check (C5)** instead of a fixed allowance. The core tracks an interval [lo, hi] that
must contain the PMS's exact settled balance:

- If no committed `interval:` key (under the record's generation, §7.2) is dated before `from` (an
  inception drop, or a re-drop that starts after inception but before the first ledger row), it starts at [0, 0], and the drop must have no
  Opening Balance row or one of 0.00: the cash before the first ledger row is zero. Otherwise the
  Bank Book must have an Opening Balance row (a drop without one fails C5), and
  [Opening Balance − ₹0.005, Opening Balance + ₹0.005] must overlap the stored interval of the last
  committed ledger date before `from` (§7.2), and the walk starts from that overlap, so overlapping drops and re-drops start from the right day. (The
  stored interval can be narrower than the printed opening ± ₹0.005 and needn't contain the printed
  opening itself: a one-row day that closes a paisa above its previous Balance plus its printed
  amount, from an interval topping at that Balance, ends at the single point half a paisa below its
  close.)
- Each ledger row moves it by the row's cash as the PMS holds it: a deposit exactly; a Buy/Sell row
  by its printed Buy/Sell Amount ± ₹0.005; an STT row by −Expenses ± ₹0.005. Each printed
  figure is the rounding, either way of a half paisa, of an amount with more decimals. The walk never
  reads a trade's exact amount: C4 ties that to the printed figure (within ₹0.005, either rounding of
  a tie), and the rounding activity, above, settles Wealthfolio's exact cash against the Balance.
- After each row the walk intersects the interval with [Balance − ₹0.005, Balance + ₹0.005].
  The closed bands allow independent tie choices: for a true balance of ₹90.005 the walk
  accepts a printed ₹90.00 or ₹90.01.
- An empty interval fails C5 at that row, naming it.

The walk reads only the statement and the start, never the pairing, so C5 is the same whichever
complete matching C4 found (§3.6). Each row's ± ₹0.005 holds every amount the PMS could have posted
for it: the trade's exact amount (C4), the printed amount itself, or anything between with more
decimals. What is **stored** per ledger date, and what committed dates are compared with, is the
**stored walk** instead, a date at a time:

  key(d) = [prev.lo + total(d).lo, prev.hi + total(d).hi] ∩ [close(d) − ₹0.005, close(d) + ₹0.005]

where prev is the previous ledger date's key (or the start, below), close(d) is the Balance of
the date's last row, and total(d) is the sum of the date's row moves: its deposits exactly, each
Buy/Sell and STT row by its printed amount ± ₹0.005. It reads only the date's rows, so neither the
matching nor the order of the rows changes it. Why not the walk's own close: two genuine exports can
list one day's rows in a different order (two deposits either side of a buy), and a walk through the
rows meets different bands on the way, so it would store different keys for the same day and refuse
the other export (`interval-differs`). The key contains the PMS's real balance at each date's end:
prev does by induction, the real move is in total(d), and the real balance is within ₹0.005 of the
printed close. It also contains the walk's interval at the date's end, which makes the same moves
from inside prev and only narrows at the rows' bands. A re-drop or an overlap of the same dates
rebuilds the same keys: it reads the same rows. It assumes the parser's order: a Bank Book whose
Set Dates go backwards is refused, so each date's rows are one run.

Its start differs from the walk's in one way: after a stored start it begins from the whole
stored interval of the last committed ledger date before `from`, not its overlap with the Opening
Balance band. The band depends on how the PMS printed a balance that sits exactly on a half paisa:
a day closing at exactly ₹89.905 can print as 89.90 or 89.91, and the two bands meet the stored
[89.895, 89.905] in different sets. A drop that went through that day carried the whole key into
the next, so a drop that starts on the next day must too, or it rebuilds a narrower key and fails
C5 against its own history. This can't let a wrong opening through: the overlap is still required
(C5, above), and the walk, which decides C5, still starts from it.

At a drop boundary the next row walk starts from the stored per-date key's overlap with the
Opening Balance band, and the key forgets that date's intra-day Balances. This can admit a Balance that lies up to a paisa beyond what a combined
drop accepts. The last Balance's ± ₹0.005 band bounds the difference. Imported values use the
daily close for rounding and do not use intra-day Balances.

If an overlapping re-drop prints a half-paisa tie the other way and rebuilds a different key,
C5 refuses it with `interval-differs`. This assumes one PMS prints a given stored value the same
way in every export; a refusal writes nothing.

A Balance fails C5 when its band misses the walk's interval; legitimate print rounding never
does. Before a row,
the interval lies within the previous Balance ± ₹0.005; the row moves it by its printed amount ±
₹0.005 (exactly, for a deposit), and the new Balance's band reaches ₹0.005 more: a Balance more
than ₹0.015 from the previous Balance plus the row's printed amount (₹0.01 for a deposit) empties
the walk at its row. Rounding the PMS's decimals can put a Balance a paisa off, and that can pass
if the carried interval reaches its band. The walk stays within the latest Balance's band. From
any start, Balances that land a paisa further in the same direction empty the walk by the third
such row, and a genuine statement has at most two in a row (each row adds at most ₹0.005 of the PMS's decimals and the
Balances' rounding ₹0.01 in all). The rounding activity only snaps Wealthfolio's cash to the
printed balance. Every ledger row must be matched (C4) before rounding is computed, so rounding
can't stand in for a missing or wrong row.

### 3.5 Other ledger rows

| Ledger row | Activity | Date |
| --- | --- | --- |
| Cash Deposits | DEPOSIT | set date |
| Buy, Sell | cash leg of a trade, no activity | — |
| Sec. Tran. Tax | cash leg of a trade's STT, no activity | — |
| Opening Balance | none; checked (C5). Not a detail row: by itself it creates neither a rounding nor an interval key. A date that also has detail rows is a ledger date because of those rows, and §3.4 applies to it as to any other ledger date | — |
| anything else | blocks the import (§9) | — |

A deposit's description (Wealthfolio's activity list title, §3.4) is `Initial inflow` when its set
date is that of the account's first deposit, among the drop's and the stored ones, and `Cash
deposit` when it's later, after the Bank Book's label, `Cash Deposits` (what the PMS's portal calls
a later one hasn't been seen); its comment `WealthSpectrum import` stays in its notes. The Opening
Balance doesn't decide it: a later period can open at 0.00 with the first deposit still to come.
Deposits imported by 0.4.4 or earlier keep that comment as their title: they have no description or,
imported on 3.13 and upgraded, a copy of the comment (§3.4). As with roundings, a stored title is
never compared or changed.

### 3.6 Pending trades and settlement matching

The legs a drop's Bank Book must contain are those of:

- this drop's trades with settlement date ≤ `to` (its "Current Period Settled" section), and
- **carry-ins**: stored POSTED add-on trades with trade date < `from` ≤ settlement date ≤ `to`.

Pairing is a complete one-to-one matching between the due legs and the Buy/Sell and Sec. Tran. Tax
rows: if any complete matching exists, the drop pairs (a first-come assignment that leaves a leg
unpaired when another assignment would pair everything is wrong). Which complete matching doesn't
matter: C5 reads the rows, not the pairs (§3.4), and nothing after C4 reads them. So the analysis
takes the maximum matching it finds (greedy, legs with the fewest candidate rows first and one
cursor per shared candidate list, then an augmenting path from each leg left over) and asks only
whether it's complete; the same drop gives the same matching. If no complete matching exists, C4
fails, its leftovers are C4's unpaired legs and rows, and C5 isn't evaluated. (C4's other
conditions, such as Settlement Amount, are judged as usual.)

One stress case within the parser's limits,
a chain of overlapping bands near the parser's 20,000-record limit (tests/support/pathological.ts:
two legs priced half a paisa between each adjacent pair of −1.00, −1.01, … rows), takes about 10⁸
edge visits, under 2 seconds on a laptop, in the analysis worker (step 8).
A leg and a row are candidates for each other when:

- Buy/Sell row ↔ trade: name (carry-ins by nameHash), side (sign of Buy/Sell Amount), Tran Date =
  trade date, Set Date = settlement date, |Buy/Sell Amount| within ₹0.005 of amount (either
  rounding of a half-paisa tie).
- Sec. Tran. Tax row ↔ STT: name, Tran Date = trade date, Set Date = settlement date, Expenses =
  STT. (STT rows have Buy/Sell Amount 0, so side isn't used.)

Every due leg must be paired and every Buy/Sell/STT row must pair (C4).

The available exports show pending sales but not yet a Bank Book with their settlement. The first
real export that contains one is checked before release (§9).

### 3.7 Same-day order and timezone

Wealthfolio orders same-day activities by time, then creation time, then ID. The add-on gives each
activity a time on its date, independent of report sections and of the order the Bank Book lists
deposits in; only trades that tie on ISIN, side and settlement date keep their Transaction Statement order:
deposits first, smallest amount first (equal ones by occurrence number, §4.3); then trades ordered by
ISIN, BUY before SELL, then settlement date, then Transaction Statement file position among
same-ISIN same-side trades with the same settlement date; each trade's STT straight after it;
rounding last. Times are 09:00:00 plus k seconds, k = 1, 2, … in that order, in the timezone
pinned at the first import (Wealthfolio's setting, or UTC if it's unset or `""`). If Wealthfolio's timezone later
differs from the pinned one, drops are refused with an explanation, so re-drops rebuild the same
local times. They can still rebuild different instants: when the device's tz database changes a
zone's offsets for dates already imported, every rebuilt instant on those dates moves, though the
stored rows are still right (09:00 + k on their date, in their order). Browsers can't pin a tz
database version, so nothing compares exact instants across drops: C11, the check after `import`
(§7.2) and the plan hash compare each activity's local date and order instead. C11 and the check
after `import` compare the order globally: the compared stored rows, sorted by exact instant
(ties fail), must be in planned (date, order) order across all dates, because Wealthfolio's FIFO
orders lots by instant, and in a zone whose clocks go back across midnight two dates' times can
interleave in UTC while each keeps its date and same-day rank. A tz rules shift keeps the global
order unless it makes days overlap. (The plan hash keeps each row's date and same-day order, which
fix the global order.) The same holds across the committed-history boundary: every row a drop adds
or completes (saved by an unfinished batch, or to be sent, at the instant it will be sent with) must
be strictly later, by exact instant, than every committed add-on row dated before the earliest of
those rows' dates; if one of those committed rows has an instant that doesn't parse, every such row
fails, since nothing can be ordered against it. It's checked before `import` and again on the read-back (`history-order`). The one
exception to "09:00:00 + k in the current rules" is the recovery of an open batch (§7.2): on a
date with some rows already stored, the missing rows are sent at 09:00:00 + k with the UTC offset
the stored rows imply, so the date's order stays right. Each time must exist in the pinned timezone: the computed instant, read back in
that zone, must be the activity's own date and wall time. A date or hour the zone skipped (as
Pacific/Apia skipped 30/12/2011) fails that, and the drop is refused with a fixed description and
the row's position, naming no zone. An activity dated before 1 January 1990 or after 31 December
2099 is refused the same way: these statements don't go back that far, before 1972 some zones had
offsets with seconds, which RFC 3339 can't write, and far enough ahead a time crosses into year
10000, which it can't write either. k runs to 43,199 (20:59:59) and the last slot is kept for the day's rounding,
so a day with more than 43,198 other activities is refused. The window 09:00:01 … 20:59:59 keeps
every time more than 3 hours before the next midnight (and 9 after the last; 21:00:00 + 3 hours
would be midnight, already the next date): the add-on computes times with
the browser's timezone rules, which can be older or newer than Wealthfolio's (America/Asuncion
moved from −04:00 to −03:00 in 2024, and a browser with the older rules would send 23:00 −04:00,
which Wealthfolio books on the next day). A disagreement of up to 3 hours can't move an activity
to another date. The recovery of an open batch (below) sends the same wall times, 09:00:00 + k, so
its rows stay inside the window too. Not covered: rules that disagree by more than 3 hours at an
activity's time. The add-on can't read Wealthfolio's rules, so it can't detect that.

Order matters for FIFO within a security, and for the dates and same-day order C11 compares across
drops. Same-ISIN
same-side trades on one day that settle on different days can sit in different report sections
(one settled, one not), so their file order can change between drops; ordering them by settlement
date first keeps their order, and so their times, the same in every drop. Trades with the same
settlement date are in the same section and keep their file order. If same-ISIN same-side trades on
one day have different settlement dates and differ in net unit price (Unit Price ± Brkg.) or
quantity, the PMS's FIFO order between them is unknown, so the import is refused as
order-ambiguous: with different prices the order changes costs and proceeds, and with different
quantities it changes how a later sale splits the lots (which C8 and C9 could only catch on a later
drop). A same-day buy and sell of one security where the sale reaches into that day's buy is
order-sensitive; if Open Lots or Capital Gain/Loss disagree with the BUY-before-SELL replay, C8/C9
fail and say so.

### 3.8 Prices and report lag

The PMS values at the NSE official close; Wealthfolio's default Yahoo `.NS` closes matched on the
test date. The add-on doesn't import prices. Detailed reports can lag the portal by weeks, so the
check screen says "Matches the statement up to <to>".

## 4. Activity fields, reading back, record IDs

### 4.1 Sent fields

| Field | BUY / SELL | FEE (STT) | DEPOSIT | FEE / CREDIT (rounding) |
| --- | --- | --- | --- | --- |
| `accountId` | target | target | target | target |
| `activityType` | BUY / SELL | FEE | DEPOSIT | FEE / CREDIT |
| `subtype` | — | — | — | — / refund (§3.4) |
| `symbol` | confirmed listing | `""` | `""` | `""` |
| `exchangeMic`, `quoteCcy`, `instrumentType` | confirmed listing (§5) | — | — | — |
| `assetId` | when known (§5) | — | — | — |
| `quantity`, `unitPrice` | §3.2 | — | — | — |
| `amount` | §3.2 | STT | Dep/With | \|rounding\| |
| `fee`, `tax` | "0" | "0" | "0" | "0" |
| `isExternal` | — | — | — | false on CREDIT only |
| `currency` | INR | INR | INR | INR |
| `date` | §3.7 | §3.7 | §3.7 | §3.7 |
| `description` | — | — | "Initial inflow" or "Cash deposit" (§3.5) | "Cash rounding", or with its trades (§3.4) |
| `comment` | "WealthSpectrum import" | "STT" | "WealthSpectrum import" | `+₹<amount> · brings cash to the PMS Bank Book balance for <DD/MM/YYYY>` (CREDIT), `−₹<amount> · brings cash to the PMS Bank Book balance for <DD/MM/YYYY>` (FEE); §3.4 |
| add-on metadata | `{ settlementDate, stt, settlementAmount, nameHash }` | — | — | — |
| `sourceRecordId` | §4.3 | §4.3 | §4.3 | §4.3 |

Every row: `isDraft: false`, `isValid: true`, decimals as strings. `checkImport` is called first,
and nothing is imported unless it returns exactly the record IDs sent (none missing, none that
wasn't sent, none twice) and every row's verdict is one 3.14.0 gives a clean row: `isValid: true`;
`errors` and `warnings` absent, null, or maps of field to lists of messages, with no error; a
resolved `assetId` absent, empty or text (an empty one is none: the trade goes out without the
field); and no duplicate marker of any kind (`duplicateOfId` for a row already stored,
`duplicateOfLineNumber` for one repeating an earlier record ID of the same submission, or a
`_duplicate` warning). Otherwise nothing is sent and the screen says why. `checkImport` returns
amounts as JS numbers, which can lose digits for large values, so nothing numeric it returns is ever
used: what's sent is the rule below.

Before anything is sent, every row `checkImport` returns must still carry what the add-on sent: the
type, account, currency, subtype, symbol and exchange (absent, null and `""` alike), the asset ID
when one was sent (dropped or changed alike count), the same instant (the `date` text may be
written another way), the external flag when one was sent, the description when one was sent
(a missing or changed echo counts), and the add-on's metadata (compared with
its keys sorted, as the core compares stored metadata: Wealthfolio 3.14.0 keeps JSON keys in the
order it got them, but nothing here relies on that). A row changed in any of these fails the whole
import before `import` is called, as an invalid row does: the read-back would only find it after it
was stored.

The rows sent to `import` are the planned rows themselves, exact decimal strings, `isDraft: false`
and all, with one resolution of `checkImport`'s added: the asset ID it found for a trade sent
without one. Nothing else it returns is copied, so a returned draft flag (3.14.0 stores a draft
DRAFT), `forceImport` (which skips its duplicate check), comment, description, quote currency or FX rate never
reaches `import`. That resolved asset is checked first (§5): each traded ISIN's rows to send, and its
trades in the plan already stored, must be on one asset, or all on none yet (a new asset `import`
creates), no asset may be under two ISINs (every listing's own asset, recorded or recovered,
claims it for its ISIN first, so an ISIN whose trades are all stored still holds its asset), and
every concrete asset sent, a mapping's own included, is re-read right after `checkImport`: still
the ISIN's confirmed listing, its contract multiplier 1, priced by the market (not MANUAL, §5), and
no other ISIN's; an ISIN an earlier attempt of this batch sent with an explicit asset goes out with
exactly that one (§7.2's bindings).
3.14.0 resolves an equity by its instrument key (`EQUITY:<symbol>@<MIC>`) whatever the existing
asset's quote currency, so a USD asset with the confirmed symbol is caught here, before any row is
written. Then, just before submitting (§7.2 step 3), the final guard: the account's activities and
its C3 settings are read again (3.14.0's import doesn't apply the add-on's account rules); then
every asset step 1 checked (each listing's own, whether a trade goes out on it or not: a recovery
that sends only a cash row still rests on them) and every one a trade goes out with, their owners
first; then every storage key step 1 read, compared whole (last of the storage reads, so none of
those keys is read again unchecked after it); then all those assets' profiles (quote mode and
multiplier included), and last, one more `checkImport`, of check-only rows (the rows sent to
`import` are untouched), built so that 3.14.0 asks no market data provider anything on any path
(activities_service.rs, `check_activities_import_for_account`):
- every trade going out, without its asset ID and with its quote currency. That is how `import`
  resolves every trade, sent ID or not: it looks up the instrument first (`find_existing_asset_id`:
  the instrument key with symbol and exchange upper-cased, then symbol and exchange matched
  case-insensitively) and takes a sent ID only when that finds nothing, and while its asset still
  has the row's identity (`build_asset_spec`, `resolved_submitted_asset_id`); without an ID,
  `checkImport` looks up the same way. With its instrument type, INR and XNSE or XBOM, the row's metadata is
  enough for 3.14.0 to skip its resolver (`reviewed_metadata_is_sufficient`), whose share-class
  rewrite (`ABC-A` read as `ABC.A`) could pick another listing and whose local miss searches a
  provider; and with a quote currency it skips the provider lookup for one
  (`fetch_provider_quote_ccy`). Each must resolve to exactly the asset it goes out with, or to none
  when it goes out without one (one that now resolves to an asset, made since by hand or by another
  tab, which 3.14.0 would put it on at `import`, stops the import: `asset-appeared`; an asset
  deleted resolves to none, or to whatever was made in its place: `check-import-asset`), and an
  asset it resolves to must be priced by the market, the quote mode 3.14.0 fills from the asset
  (MANUAL: `asset-manual`; none or any other: `check-import-asset`). A trade that resolves to none,
  for `import` to make its asset, must have a confirmed listing 3.14.0 would make the asset under:
  it makes a new equity under its canonical identity (assets_model.rs,
  `canonicalize_market_identity`, used by assets_service.rs, `new_asset_from_spec`): the symbol
  trimmed (Rust's rule: U+0085 too) and in capitals, then a Yahoo exchange suffix stripped
  when its venue trades in INR or matches the confirmed MIC (`parse_symbol_with_known_exchange`: from 3.14.0's
  exchanges.json, `.NS` and `.BO`; and Yahoo's `=X` and `=F`), then in capitals again (identity.ts
  ports it, with the suffix list). A listing confirmed as a migrated existing asset whose symbol
  isn't that (`exind`, `EXIND.NS`, which a search can return) and whose asset is gone would get
  another asset (`EXIND`), and the read-back couldn't match its trades. It's refused before the mark
  with `listing-spelling`. Release the unsubmitted import, then use the icon before the security’s ticker under
  Settings → Confirmed listings. The add-on checks the selected files again. The open batch blocks a listing change
  until it is released.
  3.14.0's `checkImport` already trims a trade's symbol and strips such a suffix, though it keeps
  its case (activities_service.rs, `check_activities_import_for_account`, which then looks the
  stripped symbol up), so a listing with a suffix or padding is refused at the plan's `checkImport`
  as a changed field, and the case alone reaches this rule;
- every trade going out with an asset, again with that asset's ID under a check-only record ID, its
  quote currency kept and its currency left blank: 3.14.0 fills the blank currency from the asset
  the ID names (`hydrate_import_activity_from_asset_id`), so the asset's own quote currency shows,
  and the quote mode with it (3.14.0 reads the asset apart for each row, so the two copies can
  disagree): it must be priced by the market (MANUAL: `asset-manual`; none or any other:
  `check-import-asset`) and be INR (an asset re-quoted in another currency would have `import`
  create an FX asset, `ensure_fx_pairs`, before storing the trades on it: `check-import-asset`). An
  ID whose asset is gone fills nothing and the account's currency is used, the quote currency it
  carries keeping 3.14.0 off the provider lookup it would otherwise make; the resolving copy refuses
  it. (Without its quote currency, as first designed, such a row would reach
  `fetch_provider_quote_ccy`.)
- one cash row under a check-only record ID with a blank currency, which 3.14.0 fills with the
  account's own (`resolve_currency` of the account's currency, then the base currency): it must be
  INR (`account-changed`), or `import` would create an FX asset for the account's new currency.
  Cash-only submissions are checked so too.

Every row's verdict must be clean and none may come back with a field the add-on sent changed, the
blank currencies aside (filled); a refusal names a by-ID copy by its trade's record ID, and the cash
row by a fixed label (`final check cash row`), never by a check-only ID; the check-only record IDs
are distinct, so no copy is flagged a duplicate of another (3.14.0 keys a row with a record ID by it
among the submission's rows and the stored rows with IDs; it also matches such a row by its fields
against a stored activity imported without a record ID,
`find_duplicates_imported_without_source_ids`, which an admitted account can't hold: C3 refuses any
activity without the add-on's record ID). Nothing is sent otherwise. A correct plan resolves to its
own asset: 3.14.0's instrument keys are unique (`idx_assets_instrument_key`, a column it generates
from type, symbol and MIC), every asset a trade goes out on is the confirmed listing's symbol, MIC
and type (§5), and the lookup reads the key, so `ABC-A` resolves to its own asset beside an `ABC.A`.
A key keeps its asset's own case, though: a mixed-case key (a migrated `exind`) and an upper-case
twin (`EXIND`) can both exist, and the lookup prefers the upper-case one, so a plan on the
mixed-case asset resolves to its twin, which is what `import` would store the trades on; the guard
refuses that substitution (`check-import-asset`). Before the final guard, the outgoing trades'
preparation keys are compared: 3.14.0's `import` keeps one asset spec per key before it finds or
makes any asset (activities_service.rs, the dedupe ahead of `ensure_assets`), the asset ID a trade
goes with or else the instrument key of the asset it would make (`EQUITY:<symbol as the check reads
it, in capitals>@<confirmed MIC>`), so an existing asset whose ID is another security's new instrument key (an
ID made by hand) would take both securities' trades; two securities sharing a key are refused before
the mark ("Wealthfolio would store two securities' trades on one asset …", `asset-key-shared`,
naming every trade of the key). Then the batch is marked submitted with the asset each ISIN's trades
go out with, Wealthfolio's timezone is read once more immediately before `import`, and once `import`
resolves with a summary, whatever it says (the summary is checked after this write), the record is
written again with the submission settled (§7.2); a rejected call, a timeout included, skips that
write and leaves the batch unsettled, under the hold. The asset IDs actually sent are carried into
the read-back: a trade sent with one must be stored on it (3.14.0 takes what the instrument finds
first, and drops a sent ID whose asset went away), and only a trade sent without one takes the asset
the read-back shows. (3.14.0's `import` prepares every row before it sets duplicates apart,
`apply_import_writer_policy`: each trade's asset found or made, an inactive one made active again,
an FX asset for a row's currency, or an asset's quote currency, other than the account's, and a
quote from each trade on a manually priced asset. The add-on sends the rows missing from the
activities its final guard read. An earlier import that commits after that read can land one of them
first. Wealthfolio stores each record ID once (for ordinary imports into one account): a row already
stored when the retry's `import` looks up duplicates is skipped, so the summary comes up short; a row
that commits after that lookup makes the retry's own insert fail its unique key, so the retry's insert
rolls back and its call rejects. Either way the add-on refuses.
The next drop evaluates what is stored: if the committed digest changed, C3 stops it; otherwise C11
refuses an add-on row past the checkpoint that the drop's recovery doesn't explain
(`overlap-after-to`), a planned row whose fields differ (`overlap-differs`), and a record ID stored
twice (`overlap-duplicate`); a late row that matches the open batch's plan passes C11's overlap
comparison (the recovery's other checks still apply). Reactivating a matched asset it expects: an asset the add-on trades on is one it means to
hold, active. The final check rules out the rest: an FX asset, a manual quote.)

`import` can fail in two ways, and the host layer handles both after every call:

- **It rejects** (throws), e.g. when an account lookup fails, or when 3.14.0's client stops waiting
  after its 300-second budget (config/timeouts.json), whose Rust command isn't cancelled and may
  still store the rows. The import failed; the screen says why, and the batch's submitted mark
  (§7.2) keeps it from being released, and Forget reads the account's activities only after the
  mark's hold has expired.
- **It resolves with a summary that isn't a full success.** The host layer needs
  `summary.success: true` with `summary.imported` and `persistedRows` both equal to the number of
  rows sent; anything else is a failure. Two cases are known from the spike: an empty `import([])`
  resolves with `success: false` ("Account is required for all activities."), and a call whose rows
  are all duplicates resolves with `success: true` and `imported: 0`. The add-on never calls `import([])`
  and never sends a row it saw stored (§7.1), so a short count is a failure too (one an earlier
  import landed after the final guard's read, above, among them).

### 4.2 Reading back

`activities.getAll` returns raw stored rows. The host layer normalises them before the core sees
them: strips the exact `addon:<add-on id>:` prefix from `sourceRecordId` (rows without it are
foreign), unwraps the add-on's metadata from `metadata.addons[<add-on id>]`, parses `date` (UTC)
to an instant, reads the external flag from `metadata.flow.is_external` (CREDIT only; it sits beside
the add-on's metadata), treats an empty-string `assetId` on cash rows as no asset, and parses
decimals. Only POSTED rows count.

Exactly, in step 7's reading: what `getAll` returns must be a list of objects (`[null]` is a host
error, never "no rows"). What follows the prefix must be a record ID the add-on makes (`ws1:` and
64 lowercase hex digits); a foreign row is counted for C3 and never read further. In the add-on's
rows, `accountId` is the account read (a row of another account is a host error), and
`activityType`, `status`, `currency` and `date` are non-empty strings, `date` an RFC 3339 instant
whose local date is that of the whole second it falls in (floored, so 23:59:59.9999995 stays on its
day); `amount`, `fee` and `tax` are plain decimal text; `needsReview` a boolean. The optional
fields read absent, `null` or (for `assetId` and `subtype`) `""` as one thing, absence, as the
spike's rows give `subtype: null` and `quantity: null` on cash rows: `quantity` and `unitPrice` are
otherwise plain decimal text, `assetId` and `subtype` non-empty strings, and `metadata`, when
present, an object whose `addons`, when present, is an object and whose own entry, when present, is
an object. Only on a CREDIT is `metadata.flow` read: an object when present, its `is_external` a
boolean when present (absent: no flag); on any other type `flow` is ignored. Anything else is a host
error naming the row's position in what `getAll` returned and a fixed field label, never the value
(§10).

### 4.3 Record IDs

`sourceRecordId` = `ws1:` + hex SHA-256 of a canonical tuple; the add-on sends it bare and Wealthfolio
stores it prefixed. Wealthfolio derives its own idempotency key.

Canonical tuples are serialised as a JSON array (no whitespace) whose elements are strings, except
`n`, which is a JSON integer (dates ISO, decimals without grouping or trailing zeros, ISINs
upper-case), then hashed:

- trade: `["trade", ISIN, trade date, settlement date, side, exchange, quantity, unit price, brkg, n]`.
  `unit price` is the printed Unit Price, before Brkg.; `brkg` is the printed Brkg., a separate
  element. Side is `BUY` or `SELL`, exchange `NSE` or `BSE`. Example:
  `["trade","INE000X01014","2026-11-16","2026-11-16","BUY","NSE","7","100.125","0.0633",0]`.
- STT: `"stt"` followed by the trade tuple's elements, flattened (not nested):
  `["stt","trade","INE000X01014",…,"0.0633",0]`.
- deposit: `["deposit", set date, amount, n]`
- rounding: `["rounding", date]`

Every traded security has an ISIN before anything is built (§5). `n` counts identical tuples in file
order, starting at 0; a day is always complete in any export that covers it, so `n` is stable.

## 5. Securities and listings

NSE tickers ending in `-BL` carry the `block-deal` reason unless the exchange table
verifies the full ticker for this ISIN. Repair and reconfirmation can restore ownership of the saved block-deal listing so a submitted
import can finish or recover, while new imports on an unbound block-deal listing require a
replacement in Settings. A block-deal mapping
saved by 0.2.0 with imported activities stays as it is. The add-on cannot change it.

A repair restores ownership for the exact listing fields in the stored mapping. It checks any bound asset and keeps
a definitively deleted binding intact so the Check Screen can clear it. An unreadable or otherwise
invalid binding prevents repair. A new BSE selection requires the scrip in the loaded BSE-only row.
Repair and same-listing confirmation restore the saved scrip without applying table selection rules.
Settings shows a discrepancy when the loaded table specifies a different BSE scrip.

Downgrading to 0.1.0 is unsupported after confirming a BSE listing because its reader rejects BSE
mappings. Keep the newer zip and use **Install from File** to install it over the existing add-on
without uninstalling it to regain access.

- Trade and ledger rows name securities only by name. Open Lots and Capital Gain/Loss give the
  ISIN. A name mapped to two ISINs, or a traded name with no ISIN in the drop, blocks the import.
  For a traded name with no ISIN, the user is directed to add a corrected report for the same period, either an Open Lots report or Statement of Capital Gain/Loss that lists the security; a name
  mapped to two ISINs gets its own conflict message. The Bank Book's Symbol Code is never used.
- For a valid ISIN, look up the exchange table on demand and search Wealthfolio for the NSE symbol
  or BSE scrip code. Use the NSE symbol when the loaded row contains one. For new selections, BSE is eligible only
  when the loaded row contains a BSE scrip code and no NSE symbol. Search results do not affect venue
  eligibility. The bundled snapshot covers NSE equity series EQ, BE and BZ. An unavailable table
  or missing row leaves manual NSE selection. If no confirmable exact table-symbol and venue match is found, search
  the ISIN, provider symbols and printed name. An exact match of unknown kind ends discovery. It
  still requires a manual pick, unless it's an asset Wealthfolio already has under the printed name (below).

- Each listing maps to exactly one ISIN, and each Wealthfolio asset to one ISIN; a second ISIN on
  the same listing or asset is refused. Storage can't list keys, so each has an owner key naming its
  ISIN: `listing:<hex MIC>:<hex symbol>` and `asset:<hex asset ID>` (hex of the UTF-8 text, since a
  symbol such as `M&M` has characters a key can't). An owner key is believed only while its ISIN's
  mapping still names that listing or asset, and only when it names a valid ISIN, so a mapping
  changed after a crash leaves no stale lock. Confirming writes the mapped-ISIN index (below), the
  listing's owner key, then the mapping. A change writes the new mapping without the old asset ID,
  then releases the old listing and asset owner keys if they still name this ISIN and the mapping
  still points to the replacement. Recording an asset is two writes, the asset's owner key and then
  the mapping that names it, each after its own validation group: what the recording rests on, read again (the
  import's rows read back and checked, so a trade flagged for review since stops it, and the asset's
  profile, still the listing), then the mapping and the asset's owner as stored (another tab's claim
  in between is seen). Before staging, each traded ISIN's listing must be its own: its owner key
  must name it (two mappings can hold one listing's text only if storage was changed by hand, and a
  missing owner key is claimed again by confirming the same listing; the first-run questions show
  the ISIN's card whenever its listing's owner key doesn't name it, missing or another ISIN's, and
  confirming another listing there is a mapping change, as far as the guard allows), and no asset
  may be under two ISINs' listings, as recorded or as recovered for the drop; otherwise the host
  refuses the drop (`listing-taken`, `asset-shared`). Confirmation writes only for a valid ISIN, and
  each of its writes comes right after a re-read of what it depends on (§7.2's tab rule): the index
  before the index write; the listing's owner, after the index is written, before the owner key's
  (another tab confirming the same listing meanwhile is found, and this one refused as taken);
  before the mapping's: on a change, the whole guard again (accounts and their archived flags,
  records, activities and asset profiles: the proof that nothing was imported on the old listing, so
  a batch staged meanwhile, an account archived while it was read, or an imported asset taking the
  old listing's identity is found), then the chosen existing asset's owner, then the index, which
  must still list the ISIN, then the mapping itself, then, last, the owner key as stored, which must
  name this ISIN (another tab that found this one's owner key unbelieved, its mapping not yet
  written, and took the listing while the mapping was read is seen); the old owner key, then the
  mapping, which must still be the new listing, before the old key's delete (a tab that has set the
  mapping back to the old listing meanwhile keeps its key); and last, what a confirmation of the
  same listing repairs, should it have gone since it was written: the index entry, and the owner
  key. If removing obsolete ownership fails, the new mapping and its owner are still checked.
  Settings reports a verified switch and shows the cleanup warning separately.
  Repair and same-listing confirmation check the bound asset's profile, its owner, the listing
  owner, then the exact listing fields in the stored mapping immediately before writing the owner key. A definitive
  deletion permits that repair while preserving the binding for Clear. A change found refuses the
  confirmation ("changed", or the guard's reason; try again).
- Ownership spans ISINs, so every read-then-write of owner keys and mappings runs on one lock shared
  by all ISINs (the listings lock, §7.2's locks): confirmations, asset recording, clearing a deleted
  asset, and an import from its step 1 rerun to its assets' recording, so no mapping changes
  between the plan and the assets it records. The import takes it inside the account's lock (§7.2),
  always in that order; nothing takes them the other way round. An asset is recorded only while the
  ISIN's mapping is still the listing the drop was planned with, and only after the read-back's rows
  are checked (§7.2 step 3): a row Wealthfolio flagged for review records nothing.
- `isins` is a durable index of every ISIN with a mapping, a sorted JSON list of valid ISINs, read
  back only in that exact form; the settings panel lists mappings from it, leaving out an indexed
  ISIN whose mapping was never written (a confirmation interrupted after the index).
- One validator decides what's a listing, for what's confirmed and what's read back: a symbol,
  exchange, quote currency and type that are non-empty with no surrounding whitespace (by Rust's
  rule too: 3.14.0 trims a symbol with `str::trim`, so one with U+0085 around it is refused when
  it's confirmed, not at `checkImport`), exchange XNSE or XBOM, quote currency INR, type EQUITY
  (Wealthfolio's canonical type for shares and ETFs), and tidy optional fields. A stored mapping
  that fails it is a host error; a search result that fails it can't be confirmed. One decision says
  what a provider result is: its quote type (upper case, spaces and hyphens as underscores) EQUITY,
  STOCK, COMMON_STOCK or SHARE is a share, ETF an ETF; anything else (an index, a future, a mutual
  fund, a fund of no known kind, a quote type that isn't text) is unsupported and keeps its own
  type, so it can't be confirmed, though 3.14.0 would file several of those as EQUITY. A result for
  an existing asset carries the asset's stored type.
- Stored per ISIN (`isin:<ISIN>`): `{ symbol, exchangeMic, quoteCcy, instrumentType, providerId?,
  providerSymbol?, assetId? }`, in the same form as 0.2.1. After a new listing is confirmed, the
  add-on tries to save the search result's long name, or its short name, in `listing-name:<ISIN>`.
  Confirmation and its lock finish independently of that write.
  Settings reads it as `[listing identity text, name]`, where the identity is the exact serialized
  mapping without the asset ID. The deferred save re-reads the mapping and writes only if the
  identity still matches, with no other awaited call before the write. A change after that read
  is the accepted gap (§7.2). Settings leaves the cell blank when the saved name is missing,
  unreadable or for a different identity.
  For a recorded asset, Settings shows the profile's name, and a recorded asset with no usable
  profile name leaves the cell blank. If the listing has no recorded asset, Settings prefers the
  profile's name of a single matching asset from imported trades, and otherwise uses the saved name. The name key is used only for display. Recording or clearing an asset and
  forgetting an account leave it alone.
  New assets are created by the import; afterwards the add-on records
  each `assetId` from the stored trades. A stored `assetId` is checked with `assets.getProfile`, and
  a missing one is recovered from the account's stored trades before asking. A stored add-on trade
  with no usable asset ID refuses the drop (`asset-unbound`): 3.14.0's `activities.asset_id` is
  `ON DELETE SET NULL` with foreign keys on, so a delete that skipped its guard leaves such rows,
  and recovery couldn't place them.
  In step 7's reading: right after `import`, the read-back gives each traded ISIN's asset: its trades
  in the plan that are stored must all be on one asset (the planned one when the listing had it),
  whose profile is the confirmed listing; that asset is recorded before the checkpoint (§7.2 step 4)
  and is what `commit` checks the trades sent without one against. A listing that has no asset ID
  while the plan's own stored trades of its ISIN agree on one (an import stopped before recording
  it) uses that one, once its profile is the confirmed listing; trades of one ISIN on two assets
  refuse the drop. The listings of securities the drop doesn't trade come from the assets of the
  account's stored trades, through their owner keys, so the replay knows every stored trade's ISIN.
- Settings lists confirmed mappings in a native table: Ticker, Name, Exchange and ISIN. A status icon before the ticker is a lock for imported activities,
  a pencil when change is available, or a warning for archived-account review; a lock takes
  precedence when both apply. The legend names
  all three statuses. The icon is the row's only control, Change listing, whichever status it shows, with its reason in the tooltip when
  it's unavailable. It opens an inline card below the row. For a listing with imported activities, or
  archived accounts to review, that's the guided change this spec calls Fix listing (§7.3), and the card starts by saying what steps it takes. A refusal from opening
  the card stays visible when a filter hides its row. The ticker, exchange and ISIN never wrap;
  a name that doesn't fit does, so a long one doesn't widen the table. The refusal stays when
  that listing is missing; a different listing returning for the same ISIN clears it.
  An add-on buy or sell on its recorded asset ID, or on an
  asset whose profile has its symbol and exchange, locks a listing. Change and Fix listing check
  visible accounts, including those without an add-on record. An open batch, an unfinished
  Forget, an unreadable record, an unreadable account entry with a usable ID, a change to the
  account list, an account that becomes visible after the scan skipped it, an account that is
  archived by the final account read after being scanned, or an add-on trade whose asset
  cannot be identified stops the change. A batch that provably wrote nothing can be released (§7.2).
  For a listing with a recorded asset, any archived account routes the change to Fix listing for
  archive review (§7.3). A listing without a recorded asset also routes to Fix if an archived
  account has a record. Wealthfolio 3.14.0 hides an archived account's activities, so any PMS
  trade that sits, at the moment Change checks, in an archived account with no add-on record is
  invisible to the check, however it got there. Examples: an import stopped before recording the
  asset, and its trade was then moved to an account that is archived, while the source account was
  forgotten or deleted; or the add-on was uninstalled and reinstalled (uninstalling clears its
  storage in that Wealthfolio's database as a best effort, asset bindings and records included),
  the same listing was confirmed again, and the account holding its trades is archived. Plain
  Change can then switch the listing while that trade stays on the old asset.
  The check also reads the accounts one at a time, so a change made in Wealthfolio while it runs
  (an account archived during its activity read, or a trade moved between accounts it reads at
  different times) can go unseen too; it detects archive changes only between its own snapshots.
  This is a known limitation: unarchive every account that holds PMS trades before changing a
  listing without a recorded asset, and leave PMS accounts and trades as they are until the change
  completes.
- Wealthfolio's price symbols and preferred provider are in the asset profile's `providerConfig`.
  They do not affect `assetIssue`, which checks the instrument symbol, exchange, quote currency and
  instrument type, that the contract multiplier is 1, and that quote mode is MARKET. In 3.14.0,
  **Market data** reads symbol mappings from `overrides`, or from the top level of a legacy config,
  taking the `symbol` field or the `isin` field if `symbol` is absent or null. Settings shows these
  as "Price symbol <symbol> · <provider>" under the name, putting the preferred provider first;
  `YAHOO` displays as Yahoo. A custom
  preference uses `CUSTOM:<code>`, as in the edit sheet. The quote resolver accepts only a nested
  map of valid typed entries. One invalid entry makes Wealthfolio ignore the whole map. Settings
  asks the user to save again for a flat legacy config with mappings or an invalid nested map.
- A deleted asset (step 7's reading): 3.14.0 deletes an asset only when no activity is on it (its
  repository refuses otherwise), and `activities.asset_id` is `ON DELETE SET NULL` with foreign keys
  on, so once Wealthfolio says for certain that a mapping's asset is gone, no activity can carry
  that ID. "For certain" is `assets.getProfile` rejecting with `code: "not_found"`, which only the
  web build passes on: 3.14.0's desktop commands turn every error into text, which the frontend
  reports as `internal_error`, so on desktop a deleted asset reads as one that can't be read
  (`asset-missing`). If the old trades are gone, Settings can change the listing after its usual
  checks. On the web build the drop is refused with
  `asset-deleted`, and the screen offers Clear when the asset has no effective owner or is owned by the
  same ISIN. Clear checks the exact evaluated binding. Under the listings lock, with the
  profile read again, the mapping is written without its asset ID (the confirmed listing stays),
  then the asset's owner key is deleted if it's still this ISIN's (a crash between leaves an owner
  key no mapping names, which isn't believed); the mapping is re-read right before its write. The
  next import resolves a new asset. After clearing a legacy block-deal listing’s asset, choose its replacement with
  the icon before its ticker under Settings → Confirmed listings. An asset only an unfinished batch's mark names (its bindings,
  §7.2: the mark was written, and the last zone read stopped the send, say, before the import could
  record it on the mapping) has no binding to clear: once deleted, the drop is refused with
  `asset-bound-deleted` ("An earlier import of these files sent, or was about to send, a security's
  trades with a Wealthfolio asset that has since been deleted, so it can't be finished: delete the
  account's activities from this add-on in Wealthfolio, then forget the account and import again"),
  since a marked batch is finished only by the same drop, whose trades must go out on that asset.
  That's only when the mark binds it: an asset only a stored trade named, read before the user
  deleted that trade and then the asset (3.14.0 deletes no asset an activity is on), asks for the
  files again (`asset-deleted-meanwhile`: "A security's Wealthfolio asset was deleted, with its
  activities, while the add-on read them: drop the files again"), and the next read no longer sees
  either.
- Before each import, every stored asset is re-read and must still be the confirmed listing: same
  canonical symbol, exchange XNSE or XBOM, quote currency INR and instrument type, a contract multiplier of
  1, and priced by the market. 3.14.0 reads an asset's multiplier from its
  `metadata.contractMultiplier` (assets_model.rs: a JSON number through rust_decimal 1.43.0's
  `Decimal::from_f64`, which rounds a double's excess bits away, so 1.0000000000000002 is 1; text
  through `Decimal::from_str`, which rounds on the 29th fractional digit, so
  1.00000000000000000000000000004 is 1; kept when above zero; anything else, text the crate refuses
  included, is the default 1 for anything but an option) and checks a supplied trade amount against
  quantity × unit price × multiplier, storing a trade more than half a paisa off flagged for review,
  which the read-back would refuse with the batch open. The add-on reproduces both conversions byte
  for byte (rust-decimal.ts), `Decimal::from_str`'s two stages included: a text of 18 bytes or more
  that reaches 28 places while its mantissa still fits 64 bits rounds on the very next byte, an
  underscore there counting as 0 (so `0.`, 27 zeros, then `9_5e27` is 0.9, not 1), while later the
  next digit, past any underscores, decides. Underscores after the first digit are separators; an
  exponent goes through `from_scientific_lossy` (a negative one that takes the scale past 28
  rescales, rounding on the most significant dropped digit alone; a positive one past the scale
  multiplies exactly, or is an error once the value passes 96 bits, as `9e28` does, and then
  normalises, stripping trailing zeros, so `1.2e2` is 120 at scale 0; a zero the parse reads or
  rounds to has no sign, and normalising keeps it so, while a negative exponent's rescale that
  rounds a value to zero keeps its sign, as the crate's does); `1e0` and `1_0e-1` are 1, and text
  the crate refuses (`none`, `1e`, `9e28`) is the default 1. A corpus of 7,808 texts answered by the
  crate itself checks it, each answer's representation (mantissa, scale and sign) and not only its
  value (§11). And 3.14.0 writes a quote from every trade's price into an asset priced manually
  (activities_service.rs: "Create a quote from the activity price … for MANUAL-mode assets",
  replacing that day's quote, and logging the date and price at debug level), which would import
  prices the add-on doesn't import and put statement values in Wealthfolio's log: an asset whose
  quote mode is MANUAL is refused wherever it comes from (recorded, recovered, an earlier attempt's
  binding, or newly resolved by `checkImport`), before anything is sent, and the final guard (§4.1)
  reads every concrete asset's profile again, then checks its check-only rows with `checkImport`
  once more, last (§4.1), refusing a trade that resolves, without its asset ID, to an asset not
  priced by the market (a manual one, or none said) or other than the one it goes out with (any, for
  one sent without), or whose asset, read by its ID, isn't priced by the market or isn't quoted in
  INR (3.14.0's `checkImport` fills a resolved row's quote mode, and a blank currency, from its
  asset, activities_service.rs, and its ticker search reports an existing asset's quote mode; the
  fake does all three) ("A security's Wealthfolio asset is priced manually …: switch it to market
  pricing in Wealthfolio, then drop the files again"). Otherwise the user is asked to fix the asset
  in Wealthfolio. "Every stored asset" is each traded listing's asset and each asset the account's
  stored add-on trades are on; a profile that can't be read is a missing asset, and a stored trade's
  asset no mapping owns refuses the drop too. These refusals are the host's, beside the check
  report, and disable Import as a failed check does.
- Stored listing fields are Wealthfolio's canonical ones from the search result (`canonicalSymbol`,
  `canonicalExchangeMic`), not the provider's `.NS` symbol. The instrument type is Wealthfolio's
  canonical one (an ETF or a fund's quote type is EQUITY, as Wealthfolio stores it); a result
  without tidy canonical fields, outside XNSE or XBOM, not in INR or of another type can't be confirmed.
- For new selections, prefer INR listings on XNSE and allow XBOM only for a BSE-only table row. Preselect
  a unique result only with the exact eligible table symbol and provider name agreement, after normalizing case, punctuation,
  ampersands and Ltd or Limited. Allow Wealthfolio's Yahoo share-class spelling.
  Conflicting identities for the same provider ticker or asset leave the card unselected. Refuse new selections of symbols assigned to another ISIN and leave
  ambiguous share classes for explicit review. Preselection requires a verified kind. An INF
  security listed as an ETF or named with ETF or BEES can match a provider result labeled as a
  share. A result for an asset Wealthfolio already has carries no provider kind. It can match without one, since the table
  gives that ticker to this ISIN alone, if it's the only asset on that ticker, its own name (not the ticker Wealthfolio gives for one that has none) agrees,
  it's priced by the market, the add-on accepts its ID, and Wealthfolio wouldn't respell it. What's confirmed is the listing, an exchange and a ticker, not that
  asset: the import resolves the asset on it, and checks it (above). A name is a label the user can edit; it decides only what's preselected.
- If a card has an eligible result and no preselection, it says why the add-on left it unselected
  and what to check before confirming a listing. An unavailable table, a missing row, several matches,
  conflicting results, or a ticker, name or kind the add-on couldn't verify each has its own text.
  An exact ticker needs an eligible result before the explanation asks about names or multiple
  matches. If none of those results has the right kind, the explanation asks about the kind.
  Known damage to the table calls for reinstalling the add-on.
- The matched securities, those with a preselection and no existing mapping, are a list to check: a line each
  with the printed name, the ISIN, the listing's exchange and ticker and the provider's name for it. Change opens a
  line's results in place, to pick, search or confirm that listing by itself, and Close goes back to the match (found
  again by the automatic search if the user searched for something else), keeping a refusal in view. A line joins Confirm all again once its results have
  folded away. The securities still searched are lines too; after two seconds Pick opens one, so a typed search can take over from one that hangs.
  Those that need a pick stay in the list until every first search has an answer, then move out together, each to a
  card of its own above it; so results that land one by one don't push the page about. Until then, Pick opens their
  results as Change does, and one that's open when they move stays in the list until it's closed. A line that leaves the list with the focus hands it to its card.
  While a line is being confirmed it shows the listing it's confirmed as. It's ticked once a read shows storage has that
  listing, and stays in its place, ticked, while storage does; an asset another tab's import records on it meanwhile changes nothing. Sent but not read back, it says so.
- Confirm all, the button after the list's last line, says how many it confirms. It captures the listed ISIN and listing
  pairs at the click, excluding open lines and
  cards with a manual search or pick or an existing mapping, and stops at the first invalidated
  pair, refusal, failed write read-back or failed page read, including reranking cards settled
  when that read landed. Each confirmed pair is reconciled before the next write. A failed batch
  reconciliation or read-back disables answers until reconciliation succeeds. “Refresh”
  requests reconciliation, as can a later Settings write. Pending searches report failures on their own lines or cards.
  Once the cards have moved out of the list, the page counts the securities that still need a manual pick. The count
  includes settled cards that have neither an eligible selection nor a Repair action. It follows the current
  drop's cards as results arrive or are ranked again. A typed search can preselect an eligible
  result, and picking one by hand also takes the card out of the count.
  While the batch runs, each line is ticked off in its place and the line under the list counts them
  ("Confirming 12 of 31"), so nothing on the page moves with each reconciliation. The button that started it is Stop,
  and keeps the focus. Stop ends
  the batch after the listing being confirmed, which is still read back, then reconciled unless its
  targeted read-back timed out. Stop is off until then; while that reconciliation runs, Stop now ends it, as Cancel does elsewhere;
  the read-back keeps its own 30-second deadline. A screen reader hears how many listings it starts with, and when it
  ends, how many it confirmed. With nothing left to confirm the button goes, and if it had the focus, the note with
  "Refresh" takes it while an answer is unsettled, or else the questions.

## 6. Checks

Order: build → rounding (§3.4) → match existing (§7.1) → checks. **Replay** = stored POSTED add-on
activities dated before `from` + all rebuilt activities in [from, to]; stored rows in [from, to]
aren't replayed but compared (C11). Any failed check disables Import; the screen gives the rows
involved, by report and row number. The report and screen carry positions and fixed text, with
compared dates in C2 period or as-of mismatches (step 8's reading, §10). The screen shows no
amounts, quantities, prices or balances from the files or the replay, so the
user compares the figures in the files, at the rows named. Beside a failing check's findings, the
screen shows what to compare or what to do: a fixed text per check (C4: the named Bank Book rows
against the trades, STT and deposits they should settle; C5: the named rows' Balance against the
rows before them, and the footers against the rows' sums; C6: the Appraisal's Cash and Cash
Rec/Payable against the Bank Book's close and the pending trades; C8: the named Open Lots rows
against the buys they came from; C9: the named gains rows against the sales and the lots they
relieve; C10: the Capital Register's credits against the Cash Deposits rows; C11: how to start
over), or a finding's own where its code has one (the gap: "Your last import ended 17/11/2026.
These files start 20/11/2026. Download them from 18/11/2026.", formatted from the analysis; another
period's open batch: its period, and that it can be dropped again or released; the timezone, the
committed digest, an unreadable record, an unfinished Forget, the work budgets). A finding's stored
days are shown as days, and the stored rows it names by record ID as a count ("concerns 2
activities this add-on imported earlier"): record IDs are hashes no screen of Wealthfolio shows. A
host refusal naming a security by its index among the drop's traded ISINs is shown with the row of
that security's first trade in the Transaction Statement (its name and ISIN aren't).

The core gives one report of C1–C11. Each check passes, fails, doesn't apply (C6 with no pending
trade and no Appraisal, C9 with no sale in the period and no gains rows, C10 without a Capital
Register, C11 with no committed day in [from, to], no stored row after the record's `to`, no
add-on record ID stored twice, which fails C11 wherever it is, and no committed row before `from`
sharing a record ID with one this drop builds, which fails C11 too; even then, C11 fails if a row this
drop adds would come before committed history in instant order, §3.7), or
isn't evaluated because an earlier stage refused the drop. A failing check lists findings: a fixed
description and where (file, report, record, line and, for a footer, column; rebuilt trades by
their Transaction Statement row; stored rows by record ID, by their origin even when a stored and a rebuilt trade share one; stored interval keys by date, the key an Opening Balance was compared with included), never a
value from the files in its text except for the dates in C2 period and as-of mismatches (§10). A finding that compares two
figures names the rows of both: the Appraisal's Cash and the Grand Total, its Cash Rec/Payable and
the pending trades (the Appraisal report is named when the row is omitted and counts as zero), an Open Lots quantity and the replay's BUYs still holding it, a footer's Balance and
the closing row (the last detail row, or the Opening Balance row), a sale's summed amounts and the BUYs it
relieves, an oversold sale and the BUYs it did relieve. A finding about a replayed lot,
sale or relief names the replay's rows too (the BUY or SELL's Transaction Statement row, or a
stored one's record ID), and one about an unfinished import's rows names each row (unsent ones by
their row in the files, saved ones by record ID); an order finding names both sides: a row that
would come before committed history and the committed row it would come before (by record ID), and
both rows of an inversion across dates in a recovery. The screen formats the days to
download and an unfinished import's period from the analysis. When the
parser refuses a file (C1, or C2's file rules), it returns no statement, so the checks after it
are "not evaluated", C2 too after a C1 failure; a C1 failure comes first. The screen then shows
the refusing check's findings and what to do, lists every later check as "Not checked", with one
line saying they weren't run because the files didn't read (add missing reports or remove and replace the files named above), shows Import disabled, and asks no first-run question: with no statement there's no client
to choose an account for, and no security to confirm (step 8's reading). A drop refused by its
build or by §5's securities before its analysis has C2 "not evaluated" too: C2's rules on the
stored record never ran. When the client fingerprint or
the pinned timezone (C2) or the committed digest (C3) doesn't match, the drop is refused whatever
its ledger says, so the analysis stops before settlement pairing (§3.6): C4, C5 and C6 aren't
evaluated, nor C11 where it would apply; C7–C10 run on the built activities (rounding moves cash
only). An open batch of another period is still reported (C3): its dates show it without the plan. When the pairing isn't complete (C4) or a rounding's time is refused (§3.7), the plan lacks
its roundings: C6 and C11 aren't evaluated where they would apply, an open batch's plan hash isn't relied on (only a batch
of another period refuses the drop), and C7–C9 run on the built activities. A refusal that belongs
to no check (a build problem, §5's securities, the record's size, an unfinished Forget) is listed
apart. Dates the screen words (the day to download from, an unfinished import's period) stay typed
in the analysis; finding texts carry no figures or tolerances. C2 period and as-of mismatches show the compared dates in DD/MM/YYYY format.

| # | Check | Pass when |
| --- | --- | --- |
| C1 | Files | Required files present, one per kind; every row, total row and field count understood. Row shapes: Buy has Buy/Sell Amount < 0, Sell > 0, Sec. Tran. Tax Expenses > 0, Cash Deposits Dep/With > 0, each with the other three movement columns 0; Opening Balance has all four 0. Trades have Quantity > 0 and unit price > 0. Gains rows have a seen Remarks and Security Type. Open Lots group totals equal their group's lots (quantity exact; Total Cost within ₹0.005 × lots + ₹0.005), and the overall totals equal all lots |
| C2 | Period and identity | `from` and `to` within 1 January 1990 … 31 December 2099 (§3.7; otherwise refused with the date-out-of-range description once the drop parser produces a statement, before the build and host reads for that drop); equal `from`/`to` across range reports; as-of dates = `to`; client code equal across files and to the stored fingerprint (§7.2). Transaction Statement: from ≤ trade date ≤ to, settlement date ≥ trade date, settled section iff settlement date ≤ to. Bank Book detail rows: from ≤ Set Date ≤ to, Tran Date ≤ Set Date. Pinned timezone equals Wealthfolio's (§3.7). First import: the common From Date can precede the first activity within the supported date range. No Opening Balance row in the Bank Book or Capital Register, no Open Lots Buy Date or Capital Gain/Loss Purchase Date before `from`. Later imports: no gap (§7.2: `from` ≤ the record's `to` + 1 calendar day; otherwise "Download them from <to + 1>", which the screen formats from the analysis) |
| C3 | Account | No add-on activity that isn't POSTED; active, not archived, INR, SECURITIES, tracking TRANSACTIONS; `meta.accounting` cost-basis method FIFO, profile generic, scope account, and no lot-selection override (absent means Wealthfolio's defaults, which the spike confirmed are these; read exactly as 3.14.0's `accounting_settings` reads it: `meta` absent, null or blank after Rust's trim (Unicode White_Space: U+0085 is, U+FEFF isn't) is the defaults; JSON with no `accounting` member, including `[]`, `null`, a number or a string, where serde's `get` finds none, is the defaults; each field camelCase or its snake_case alias, a missing or null field its default, enum values case-sensitive, as text or in serde's externally tagged form, an object with the variant as its one key and a null payload (`{"FIFO":null}` is FIFO, as serde_json's `Value` deserializer reads a unit variant; an empty object, a second key or another payload is an error), then judged as text is; `settingsJson` may be any JSON value and `createdAt`/`updatedAt` must be text when present; other members are ignored; `meta` that isn't JSON as 3.14.0's serde_json 1.0.154 reads it (the whole document, before any default applies: also a number out of a double's range such as `1e999`, which `JSON.parse` reads as Infinity, a lone surrogate escape in a key or a value, or arrays and objects nested 128 deep; checked on the raw text, so a value a duplicate key later overwrites counts too: serde parses `{"x":1e999,"x":0}`, and refuses it, before keeping the last), a key in serde_json's reserved namespace (`$serde_json::private::`) at any depth, even one a later duplicate overwrites (3.14.0's build turns on serde_json's `raw_value`, under which an object led by `$serde_json::private::RawValue` is read as the JSON its string holds; the add-on doesn't decode that, and fails closed; duplicate keys themselves keep their last value, as serde_json's `Value` does, and the add-on's reader doesn't see them otherwise), an `accounting` that's null or not an object, any field given with its alias too, a timestamp that isn't text or an unknown value is one 3.14.0 can't calculate with, so C3 fails, as it does for any lot-selection strategy, which 3.14.0's calculator refuses); no activity without this add-on's record ID, at any date; the committed-history digest matches (§7.2) |
| C4 | Ledger legs | §3.6 pairing complete both ways; each Cash Deposits row has its DEPOSIT; each trade's Settlement Amount is within ₹0.01 of amount + STT (buy) or amount − STT (sell), and within ₹0.005 when STT is 0. An unpaired trade whose Buy or Sell row is there by name, side and dates, only its amount more than ₹0.005 off, is §3.2's printed-prices case: the finding names both rows (a carry-in's trade by its stored record ID) and gives §3.2's explanation |
| C5 | Ledger cash | The feasibility walk (§3.4) never empties: each Buy/Sell row moves it by its signed printed amount ± ₹0.005 and each STT row by −Expenses ± ₹0.005, each deposit exactly, and each Balance ± ₹0.005 cuts it; it reads the rows, not C4's pairs. Bank Total and Grand Total column sums are within ₹0.005 × rows + ₹0.005 of the rows' sum, and their Balance equals the last row's (the Opening Balance's when there's no detail row: a period whose Bank Book has nothing to settle prints only its Opening Balance and the footers). With no committed ledger date before `from`, the walk starts at [0, 0] and the Opening Balance is absent or 0.00; otherwise the Opening Balance ± ₹0.005 overlaps the stored interval of the last committed ledger date before `from`, and the walk starts from the overlap (§3.4); a drop without an Opening Balance row then fails. On committed ledger dates in [from, to] (≤ the record's `to`), the rebuilt stored-walk keys (§3.4: each date's key from the previous key, the sum of the date's row moves and its closing band, so the order of a date's rows doesn't change it) and the stored keys cover the same dates and are equal (both bounds; when the stored walk empties, the dates before the one it empties on are still compared); every committed date the record lists in `intervalDates` has its key. When the last committed ledger date before `from` is listed but its key is missing, only the missing key is reported: the Opening Balance, the walk's emptiness and the stored-key comparison all start from that key, so they'd be judged against an older key or zero, and aren't evaluated. An empty walk names the first row whose Balance it can't reach. Keys after the record's `to` aren't committed and are ignored |
| C6 | Pending at `to` | Pending trades at `to` include stored POSTED trades from earlier drops with settlement date > `to`. If any trade is pending, the Appraisal is required. When there is one, its Cash equals the Grand Total Balance and its Cash Rec/Payable (zero if the row is absent) is within ₹0.005 × n + ₹0.005 of Σ printed signed Settlement Amounts of the n pending trades (0 when none is pending), each pending entry counting its own (two stored rows sharing a record ID count twice, each its own amount). Replay cash at `to` − Grand Total Balance is within ₹0.01 × n + ₹0.005 of that same sum. A failing comparison names the close it used, its rows' pending trades and, for the Appraisal, its own rows or the report itself if Cash Rec/Payable is absent. With no detail row in the Bank Book (only its Opening Balance), the Grand Total Balance may print the last committed day's half-paisa balance the other way from the drop that committed it (C5 allows either): the replay books that drop's print, so its cash is compared with the cash it books as settled at `to` instead, and a failure names that committed close by its ledger date (the checkpoint's last listed committed date before `from`, whether or not its key could be read), with the Opening Balance row as context; the Appraisal's Cash is still compared with the Grand Total Balance. Any other Rec/Payable content fails as unsupported (§9) |
| C7 | Holdings | Per ISIN, replay quantity at `to` = Open Lots quantity; none missing or extra. A sale of more than the replay holds, or a trade without a quantity > 0, fails |
| C8 | Lots | Replay FIFO lots at `to` = Open Lots one-to-one: buy date and quantity exact; the replayed unit cost (cost ÷ quantity) within ₹0.00005 of the printed Unit Cost (up to 4 dp, digits left out read as 0; either rounding of a tie); total cost within ₹0.01. Of two replayed lots with one buy date and quantity, a row takes the one whose costs match |
| C9 | Realised | Gains rows are grouped by Sale Ref (in memory, exactly as printed) and each group matched to one of this period's sales by ISIN, sale date and quantity, against that sale's own reliefs (a stored sale's, before `from`, never count, even under the same record ID); no group or sale left over. Groups, rows, lots (C8) and disposals are assigned one-to-one by a maximum matching within each set of equal keys, preferring pairs that pass, so the order the reports print them in never fails a valid drop; only what's left over is reported, and the diagnostics are built for it alone. A group can only pass with a sale whose reliefs (purchase dates and quantities, as a multiset) are its rows' and whose proceeds are within its Sale Amount total's tolerance; items that agree on everything compared are matched as one class, and candidates are windowed on the totals and on the cheapest and dearest relief's cost, so the work stays near-linear for the valid shapes the dense tests build within the parser's limits. C8's and C9's matchings each have a work budget, 1,000,000 units: each item read (for C9, each gains row and each disposal too, before they're grouped or viewed), each window looked up, each candidate examined and each holder of a full class visited by an augmenting search costs one, charged before it's spent, nested matchings and a leftover group's diagnostics included; only linear setup over what's been charged (bucketing, sorting, expanding the classes) isn't. The dense tests' valid shapes at the parser's limits pass within a sixth of it (152,000 units at most), but two valid shapes past the windows grow quadratically and run it out: about 1,200 sales whose reliefs differ only in their middle costs, and about 3,600 asymmetric-capacity sales (about 2,600 still pass); running it out takes about 2 seconds on a laptop at most, and the check then fails with a fixed `matching-budget` finding ("too many interchangeable sales or lots to check within the work budget"), the drop refused. Within a group, each row has Purchase Quantity = Sale Quantity (a row without it takes no disposal) and equals a replay disposal: purchase date, quantity, and Sale Amount, Purchase Amount and Realized Gain/Loss within ₹0.01. Per sale, Σ Sale Amount, Σ Purchase Amount and Σ Realized Gain/Loss are each within ₹0.005 × rows + ₹0.005 of the replay's unrounded totals |
| C10 | Deposits | With Capital Register: its capital-at-cost Credit rows and the period's deposits are equal as multisets of (set date, amount); Debit rows refused (§9). A later-period Opening Balance may appear immediately after the header and contributes no flow. Both dates equal From, Desc/Notes is empty, both Credits and Debits are zero, and both Balances are amounts |
| C11 | Overlap | On committed days (≤ the record's `to`) in [from, to], stored add-on activities and rebuilt ones match one-to-one by record ID; a stored activity before `from` that shares a planned row's record ID differs on its local date, and fails; after the record's `to`, stored ones are allowed only as part of an unfinished batch (§7.2). Matching rows agree on: type, subtype, asset, local date, order, quantity, unit price, amount, fee, tax, currency, external flag (CREDIT), add-on metadata; none needs review. Local date is the stored instant read in the pinned timezone with the device's current rules; order is a stored row's rank by exact instant among all compared stored add-on activities, against the rebuilt row's rank by (date, same-day order) among the same activities, so rows out of order across dates fail as well as within a day (§3.7). Two compared stored rows with the same exact instant (sub-millisecond digits count), or an instant that doesn't parse, fail: Wealthfolio breaks such ties its own way, so their order isn't known. Exact instants aren't compared: a tz database update can move every rebuilt instant (§3.7). An instant that crosses midnight under new rules changes its local date and fails. Cash rows (DEPOSIT, FEE, CREDIT) have no asset; a trade planned before its listing's asset ID is known isn't compared on asset here, and is checked against the host-resolved asset after `import` (§7.2) |

The core's FIFO replay follows Wealthfolio's rules: lot cost = BUY amount; unit cost = amount ÷
quantity; partial relief prorates cost by quantity; SELL proceeds = SELL amount prorated across
relieved lots.

**After import**, the host layer has subscribed to `events.portfolio.onUpdateComplete` and
`onUpdateError` before calling `import` (a completion event is global, for every account, and
creating an account fires one too, so it only triggers a read, and counts as fresh only after this
run's own `import`; an error event can name an account, but the add-on's adapter doesn't read which:
any error event during the wait, for any account or none, fails it, the cautious reading). If any
row was inserted now, or the drop completes an open batch (a recovery: a crashed attempt may have
saved every row before its check ran, so the retry sends nothing and must still check), it reads
`portfolio.getHoldings(accountId)` after each completion event and on a short poll, retrying while
holdings are pending or don't yet reflect the import, until cash, per-asset quantities and cost
basis equal the **replay's** values at `to` (an absent cash row counts as 0; Wealthfolio returns
floats, compared within ₹0.0001), or until two minutes pass or an error event arrives, which is
shown as a failure. This runs only when `to` is the account's latest imported date. The core's
analysis says whether it runs (`holdingsCheck`), so the host can't skip it. In step 7's reading, the
order after `import` is: read back the activities, resolve each traded ISIN's asset from them (§5),
check the rows (`commit`, before anything is recorded), record the assets, wait for the holdings,
read the activities back again, then verify (§7.2 steps 3–4), so an edit during the wait is in
what's verified. An event is only a prompt to read: the holdings are also read every 2 seconds, and
a `getHoldings` that fails is read again (Wealthfolio may be mid-recalculation). If
`onUpdateComplete` never fires, the poll still sees the holdings once they're recalculated; if they
never match within the two minutes, the import fails with the batch open, and dropping the same
files again recovers it: nothing is sent, and the holdings are checked again. Rows are only sent
when the drop extends the account's history (rows on committed days must already be stored, C11),
which makes `holdingsCheck` true, so every import that inserts rows waits. Which read decides: one
begun after a completion event that came after this run's own `import` reads what that recalculation
left; an event counts only when this run sent rows. Without one (a recovery that sends nothing,
always, whatever events come, or events that never come), a matching read counts once a read begun
at least one poll after that match was seen matches too (a reply that only arrives late proves
nothing), the first match kept however many events wake reads in between, an error event in between
failing it. That is the most the add-on API allows: 3.14.0's `getHoldings` returns a pending
account's last calculated holdings (holdings_read.rs, `require_complete`: it refuses only an account
with nothing calculated yet or with unavailable inputs) and gives the add-on no freshness signal, so
**a drop that leaves every compared value unchanged (a fee-free round trip within the drop, say)
can't be told from a stale snapshot**, and passes against it; the read-back checks and the real-host
test (§11) cover what this check can't. Every read and every pause races the two-minute deadline and
the error event (a read that never returns can't hold the account's lock past either), the deadline
is kept on a monotonic clock (setting the wall clock back doesn't extend it), the pause before the
last read ends at the deadline, unused timers and waiters are cancelled on every exit (a read in
flight is left to finish, its late reply ignored: Wealthfolio's bridge can't cancel a call), and a
matching reply that arrives after the deadline isn't accepted, nor one read while an error event
came in (it can arrive after the read settles and before the wait resumes). Unsubscribing is
awaited, since the host's unsubscribe returns a promise though the SDK types it as returning
nothing. The comparison: each float is converted to the exact decimal it is; cash is the INR cash
rows (a row's currency is its instrument's, or its local currency when it has no instrument or the
instrument's currency is absent, null or empty; an instrument or a currency of another type, a
number say, fails, as any other currency does), an absent cash row counting as 0; a security
position whose float is exactly zero is closed and skipped (3.14.0 doesn't list closed positions),
and any other, however small, must be one the replay holds and carry a cost basis.

Two drops are refused before anything is staged, because their holdings check couldn't pass
(3.14.0 counts in holdings only activities dated up to today in its timezone, and returns floats):
a planned activity dated after today in Wealthfolio's zone ("This drop has activities dated after
today, which Wealthfolio's holdings don't count yet: import it once they're past"), and, when the
host check would run, a cash balance, holding quantity or cost basis of 2^36 (₹68,71,94,76,736,
about ₹6,872 crore) or more in magnitude ("This drop's values are too large for Wealthfolio's
holdings to be checked to the paisa"). Both are the host's refusals, beside the check report.

The bound comes from how 3.14.0 sends a holdings value, not from one correctly rounded conversion.
Wealthfolio holds it as a rust_decimal Decimal x (a 96-bit mantissa m, a scale s of 0 to 28) and
serialises it with rust_decimal 1.43.0's `to_f64` (its serde-float feature, the workspace's pinned
version), which for s > 0 converts the integral part and the fraction separately and adds them, then
scales the sum by a computed 10^s (`10f64.powi(s)`), rounds it, and divides back by that same
factor. With u = 2^-53 and x below 2^36: the integral part converts exactly (it's below 2^53); the
fraction F = fl(fl(m mod 10^s) / fl(10^s)) is within 3.00001u of the true one (three roundings of
values below 1; an absolute bound, as F can itself round to 1: at scale 28, 10^28 − 1 and 10^28 are
the same double); their sum v = fl(I + F) is within E = u·(x + 3.0001) of x. Write the computed
factor R = 10^s(1 + r): r = 0 up to scale 22, where 10^s is exact; |r| ≤ u above it, with `powi`
returning fl(10^s) (Rust leaves its precision unspecified; the standard binary exponentiation,
compiler-rt's `__powidf2`, does return fl(10^s) for every s ≤ 28: its partial products below 10^22
are exact, and its last multiply rounds once); and, were it two units off in its last place, |r| ≤
5u (two units at 10^25 are about 4.68u). The scaled sum is P = fl(v·R), q the integer nearest it,
so |q − P| ≤ |m − P|, and the result is fl(q/R). Then q/R = P/R + (q − P)/R, where P/R = v(1 + ε)
and |(q − P)/R| ≤ |m/R − P/R| = |x/(1 + r) − v(1 + ε)| ≤ E + |r|·x/(1 − |r|) + u·v (as |x − x/(1 +
r)| = |r|·x/|1 + r|), so the distance |q/R − x| is at most D = 2E + 2u·v + |r|·x/(1 − |r|); the
final division adds u·|q/R| ≤ u·(x + D), so the result is within (1 + u)·D + u·x ≤ (5u + |r|/(1
− |r|))·x + 6.0004u of x below 2^36 (with v ≤ x + E). R's error enters once, being the same factor
in the multiply and the divide; past 2^53 the rounding does nothing and the same holds. For s = 0
it's one rounding of an integer below 2^53: exact. So below 2^36 the error is under ₹0.0000382 up to
scale 22, a margin of over 2.6 times on the ₹0.0001 tolerance; under ₹0.0000458 at the larger scales
a cost basis can have (up to 28); and under ₹0.0000763 even with |r| ≤ 5u. At 2^40 the first bound
is ₹0.00061, and a real value fails: a one-share buy at ₹10,99,51,16,27,000.1473 comes back as
…000.1474609375. It proves Wealthfolio agrees with the replay; C5–C9 already proved the replay
agrees with the statement. `getHoldings` returns `lots: null`. `portfolio.getHolding` (singular)
returns an asset's open lots, but the manifest doesn't declare it (§12), and no SDK call returns
disposals or closed lots, so this in-app check covers cash, quantities and cost totals only. Release
is gated on the real-host test (§11), which reads Wealthfolio's database directly to prove its
stored lots and disposals equal the replay.

## 7. Duplicates, periods and recovery

### 7.1 Matching existing activities

After rounding is built, each built activity is looked up by record ID among the account's stored
add-on activities. Found: "already imported", not sent. If none are new, `import` isn't called:
`import([])` specifically resolves with `success: false` ("Account is required for all
activities."), which would read as a failed import. The drop still runs every check and can advance
the checkpoint. Rows seen stored are never sent (one an earlier import lands after the final guard's
read can be, §4.1): Wealthfolio would skip them as duplicates and resolve with `success: true` and
`imported: 0`. Whenever `import` is called, a rejected call and an unsuccessful summary are both
import failures (§4.1).

### 7.2 Stored state

In add-on storage (which replicates to paired devices):

```
salt                      random, created once
account:<accountId>       { fingerprint, timezone, generation, to | null, digest, intervalDays,
                            batch?, forgetting? }
interval:<accountId>:<generation>:<date>   [lo, hi] at the end of each committed ledger date (§3.4)
client:<fingerprint>      the account chosen for this client on the first run (§8 step 2)
isin:<ISIN>                the confirmed mapping (§5)
listing-name:<ISIN>       optional [listing identity text, name] for Settings (§5)
```

Exact forms (step 7): `salt` is 64 lowercase hex characters (32 random bytes), made once under the
add-on's lock so two first runs can't make two; `interval:` values are `["<lo>","<hi>"]`, each bound
in the shortest decimal text (no trailing zeros), lo ≤ hi; `client:` holds the account ID. Except
for optional display names, each value is read back only in exactly the text the add-on writes, the account record included (a record
that parses but is re-spaced or reordered is unreadable, and refused as `generation`); a salt,
interval or listing in any other form is a host error, an interval one naming its date. Writes are
checked against Wealthfolio's key charset and payload limit before they're sent.
The optional name key is read only in Settings. Import evaluation, expected-mapping checks and
the submission and checkpoint guards use the original `isin:` payload (§5).

The account record is read back only in a state the add-on can have written: its fingerprint,
digest and any plan hash SHA-256 (64 lowercase hex digits), a timezone with no surrounding
whitespace that this runtime's timezone database knows (staging only pins a zone it could book dates
in; one `Intl.DateTimeFormat` refuses, `Not/A_Zone` say, isn't), and `to: null` only with a batch
and the empty digest (step 2 writes the first record with its batch, and only the checkpoint sets
`to`); a batch starting no later than the day after `to` (C2's gap rule); every listed date after
`to` (every one, when `to` is null) inside the batch's period (only step 2 lists such dates, and the
checkpoint or a release takes them off again); a submitted mark that's a safe, non-negative integer,
only on a batch that ends after `to` (one that ends by it has every row stored already, C11, so step
3 never marks it); bindings only with a mark, never empty, each a valid ISIN bound to an asset ID
the add-on stores (text, non-empty, no surrounding whitespace by JavaScript's rule or Rust's, at
most 61 UTF-8 bytes; 3.14.0 trims a sent ID with `str::trim`, U+0085 included, so an ID it would
trim names another asset, and one `checkImport` resolves to is refused, `check-import-asset`) and no
asset bound twice; and `settled` only `true`, only with a mark. Any other record is unreadable,
refused as `generation`, and goes the exact-text way through Forget (§7.3), which deletes only the
record, never the dates it claims. An account ID the add-on works with is 1 to 43 of A–Z, a–z, 0–9,
`_`, `.` and `-` (a UUID is 36), so every key it names stays within 128 characters with any
generation the add-on makes; any other is a host error, and `getAll("")`, which 3.14.0 reads as
every account, is never called.

Add-on storage can only get, set and delete a key it names exactly; it can't list keys. So nothing
relies on finding keys by prefix: every interval key the add-on reads or deletes is named by its
record, and every other key by something the add-on holds (the salt's fixed name, an account ID
Wealthfolio lists, a client's fingerprint, an ISIN in the drop, an owner key's listing or asset, or
the `isins` index for the mapped ISINs).

- `fingerprint` = SHA-256(salt + client code). `timezone` is pinned at the first import (§3.7).
- `generation` = a random value created with the record (a fresh one each time a record is created,
  never reused): 1 to 64 ASCII letters, digits, `_`, `.` or `-` (a UUID is 36). It goes into every
  interval key, and Wealthfolio allows only letters, digits and `_ . : -` in a storage key (v3.14.0,
  `validate_storage_key`); `:` separates the key's parts, so it's left out. A new record is made
  only with such a generation (anything else is a host error), and a stored record with any other
  generation isn't one this add-on wrote: it doesn't parse, and a drop against it is refused
  (`generation`) before anything else but the period gate. Interval keys carry it, and only keys under the record's current generation are
  ever read. Keys from an older generation (left by an interrupted "Forget this account", §7.3)
  are never read, so they can't be mistaken for this history's, whatever their dates.
- `intervalDates` = every date the record has written, or is about to write, an interval key for,
  each once. Forget deletes exactly these keys. They're stored as `intervalDays`: a bitmap of the
  days 1 January 1990 … 31 December 2099 (the add-on's date range, §3.7), bit k for 1 January 1990
  + k days, least significant bit first in each byte, trailing zero bytes dropped, in base64 (padded,
  as `btoa` writes it). Every day of the range set is 40,177 bits: 5,023 bytes, 6,700 characters.
  Only that exact form is read back: a stored record whose bitmap has a trailing zero byte, a bit
  past 31 December 2099 or any other text is not a record this add-on wrote. (A list of ISO dates
  takes 13 bytes a date, over the limit below at about 19,000 ledger dates.)
- Size: Wealthfolio refuses a storage write whose serialized sync payload, the JSON text of
  `{addon_id, key, value}` in UTF-8, is over 250,000 bytes (v3.14.0, `set_addon_storage_item`).
  With the bitmap a record without asset bindings is at most about 7 KB whatever its history (the
  worst case, every day of the range with the longest key, generation and zone name, a marked and
  settled batch and `forgetting`, is under 7,500 bytes). The submitted mark's bindings (below) add
  an entry for each ISIN bound: about 60 bytes with a UUID asset ID, and 449 with the largest one
  the host stores (61 bytes of control characters, each `\u0001` in the record's JSON and escaped
  again in the payload's), so even then about 540 ISINs fit. Before step 2 the drop computes that
  payload for the record at its largest: step 2's record, then marked at the latest instant a mark
  can hold, settled, with every ISIN the drop trades bound to that largest asset ID, and
  `forgetting` set, as Forget would write it; a first import's generation at 64 characters; the
  record's key for the account, or the longest key the host allows, 128 characters, when the account
  ID isn't given. It refuses the drop (`record-size`) if that's over the limit, so neither the mark
  nor Forget can fail on size after staging. An interval key is a few hundred bytes.
- `interval:…` = the stored walk's key (§3.4) for each ledger date, one small key per date: only
  dates with Bank Book detail rows get one, never a date with only the Opening Balance row. A drop
  writes the ledger dates it covers; for committed dates the values must be equal (C5). Only keys
  dated ≤ the record's `to` count as committed: a key dated after `to` is left over from an
  unfinished batch and is ignored by C5 and the next drop's start. During recovery (an open batch),
  keys after `to` may be rewritten before step 4 publishes the checkpoint. All of this is within the
  record's generation: a key under another generation is never read, even on a date (a day without
  ledger rows) that no drop under the current generation writes.
- `forgetting` = true while "Forget this account" (§7.3) runs. A drop for an account whose record
  has `forgetting` is refused, saying to press "Forget this account" again, until Forget is pressed
  again and finishes. The refusal comes first: no interval key is read for it.
- `digest` = SHA-256 of every committed (POSTED, dated ≤ `to`) add-on activity's stored fields, in
  record-ID order: record ID, type, subtype, asset, the **exact stored instant** (in UTC with every
  fractional digit Wealthfolio stores, sub-millisecond ones included, e.g.
  `2026-11-16T03:30:01.0000015Z`, and none for whole seconds), local date,
  quantity, unit price, amount, fee, tax, currency, external flag (CREDIT) and add-on metadata. It
  protects what is stored, exact instants included: stored data doesn't change when tz rules do, so
  unlike C11 it needs no allowance for them, and any edit to a committed row (even one that keeps
  its date and order) fails C3. Each drop recomputes it from stored add-on activities dated ≤ `to`
  and must match (C3). With `to` null it's the digest of nothing.
- `batch` = `{ from, to, planHash, submittedAt?, submissionId?, assets?, settled? }`, planHash =
  SHA-256 of the full normalised plan (every row the drop stores or finds already stored, in
  record-ID order, with each row's local date and same-day order rather than its instant, §3.7; a
  trade's asset hashed as its listing's symbol, exchange and instrument type, so it doesn't change
  when the host learns the asset ID but does when the listing sent with the rows changes).
  Comments and descriptions are not hashed or compared by C11. Without
  bindings it's small and fixed-size; `assets` grows with the ISINs bound, and the size gate (above)
  budgets every one. `submittedAt` (whole epoch milliseconds) is the submitted mark, `submissionId`
  that submission's own identity (a random UUID; as a generation, 1 to 64 ASCII letters, digits,
  `_`, `.` or `-`, exactly with the mark), `assets` its bindings and `settled` says its `import`
  resolved with a summary (below); restaging the same batch in a recovery keeps all four.
- **The submitted mark** (step 7 addition). Wealthfolio 3.14.0's client gives `import_activities`
  300 seconds (its config/timeouts.json) and then rejects, but the Rust command isn't cancelled, so
  rows can land after the add-on saw the import fail (on the web build the server's own 270-second
  limit leaves the outcome uncertain the same way). So immediately before the last timezone re-read
  and `import` (step 3), the record is written with the batch marked submitted, with the instant,
  and with the asset each ISIN's trades go out with explicitly (`assets`, ISIN → asset ID; below); a
  new mark clears `settled`. The mark holds the wall clock's time, as it reads then, and a
  submission ID drawn for it: a session's hold is keyed by the ID, never by the time, which two
  submissions can share (a retry in the same millisecond; one after the clock is set back, or
  corrected after a mark made while it ran ahead; the same drop in a new generation after Forget),
  so a session that saw an earlier submission doesn't count a new one's ten minutes from then, and a
  retry's hold runs from its own time, not an earlier attempt's. Both are checked before the mark is
  written (a whole, non-negative millisecond count; an ID of the generation's characters), as a
  generation is before staging: a mark the reader would refuse is never written. The run then hands
  the rows to `import` only if, checked synchronously right before it, no more than four minutes
  have passed since its mark on the monotonic clock: the client's 300-second budget, and a minute
  for the request's transit (the check runs in the add-on's frame before the call is posted, and
  neither the bridge nor the host bounds how long the request takes to reach the command), must
  still fit inside the ten-minute hold, or another session could wait the hold out, recover and
  forget the account while these rows can still land. Too late, it sends nothing; the batch stays
  marked, held like any unsettled one. Two cases fall outside the hold, accepted limits: a page
  paused longer than that between the check and the command starting (a frozen or suspended tab) can
  still deliver the request after it, and a command still running when it ends can still store rows.
  The hold is an assumption, not a bound: the client's 300 seconds apply to its request, the native
  client timer doesn't cancel the Rust command, and aborting a web request doesn't prove the server
  stopped (3.14.0's docs/self-host/timeouts.md); `import_activities` has no deadline of its own, and
  the SDK offers none. For the add-on's rows the command's work is local: every trade carries its
  exchange, instrument type and quote currency, so `import` asks no market-data provider anything
  (no symbol-to-exchange resolution, no quote-currency lookup: activities_service.rs,
  `apply_import_writer_policy` and `build_asset_spec`; assets_service.rs, `resolve_quote_ccy`); it
  reads accounts and assets, makes any new asset and FX pair, and inserts the rows in one
  transaction; and it doesn't await the portfolio's recalculation (an activities-changed event,
  emitted after the insert and before the command returns, queues it asynchronously). Were a write
  still pending when the hold ends, its rows could land after another session's wait had ended and a
  recovery or Forget had gone ahead. The next drop evaluates what is stored: if the committed digest
  changed, C3 stops it; otherwise C11 refuses an add-on row past the checkpoint that the drop's
  recovery doesn't explain (`overlap-after-to`), a planned row whose fields differ
  (`overlap-differs`), and a record ID stored twice (`overlap-duplicate`); a late row that matches
  the open batch's plan passes C11's overlap comparison (the recovery's other checks still apply). Once `import` resolves with a summary,
  whatever it says, the record is re-read and written again with `settled: true`: none of that
  submission's writes is still pending (the second stated assumption, below); a rejection leaves it
  unsettled. A marked batch is never released (below); only the same drop recovers it. While the
  latest submission isn't settled (its `import` never resolved with a summary: a rejection, a lost
  reply, the client's timeout, or a failure between the mark and `import`), it may still land,
  whatever rows an earlier attempt of the batch left visible: a recovery that still has rows to send
  (the plan's missing rows; with none missing, everything planned is stored, and the batch goes on
  to its checks), and Forget, refuse with a fixed text ("An earlier import of these files was handed
  to Wealthfolio and never answered, and rows it was sent don't show yet: it may still finish. Wait
  ten minutes from when the add-on first saw it (reloading the add-on starts the ten minutes again),
  then drop the same files again") until both have passed: 10 minutes of wall-clock time after the
  mark, twice the client's budget, and 10 minutes on the session's monotonic clock since the session
  marked the batch, or first read the mark (as soon as any of its reads of the record sees it: the
  picker's, the listing guard's, a release's, Forget's, an import's or its failure handler's, and
  the re-reads that compare the record's exact text before a write, Forget's, a choice's and the
  import's before its mark among them, before any other read can fail and send it back to read
  again; whether it still holds is decided after all the evaluation's reads) (a forward wall-clock
  correction can't end the wait early; a later session can't tell how long ago the mark really was,
  so it waits the full ten minutes from its first sight; a reload is a new session, so it starts
  again). A drop the build refuses sends nothing, so nothing waits for it. **Stated assumptions:**
  no write of an import is still pending ten minutes after its mark (above: nothing in 3.14.0 bounds
  the command); and once `import` resolves with a summary, whatever it says, none of that
  submission's writes is pending (the command has returned; a rejected call proves nothing, so its
  batch stays unsettled). Step 8's real-host test records the first's mark-to-resolution time for a
  representative full first drop, and checks the second (§11). A failure after the mark but before
  `import` (the timezone re-read) waits the ten minutes too: the add-on can't tell it from a lost
  reply.
- **Asset bindings** (`batch.assets`). 3.14.0 drops a sent asset ID whose asset is gone, or no longer
  the row's identity, and resolves the row by its instrument key to another asset, possibly a new
  one with the same profile (activities_service.rs, `resolved_submitted_asset_id`). The attempt
  that sent it fails at the read-back, but a retry would find the substitute on the stored trades
  and adopt it as recovered. So the mark records, per ISIN, the asset its trades were sent with
  explicitly (a later mark keeps every earlier binding, an ISIN whose trades are all stored by then
  included), and a recovery holds to it: a recorded or recovered asset other than the binding
  refuses the drop (`asset-substituted`), and an ISIN with a binding and nothing stored yet goes out
  with the binding (re-read like any asset). The bindings themselves are stored, not a hash: a
  recovery must know which ISINs were sent with an explicit asset, and a substitute and an asset
  `import` created for a row sent without one both look like an unrecorded asset on the stored
  trades.
- A drop must start on or before `to` + 1 calendar day, weekends included: after a Friday, the
  next drop starts on Saturday. Bank Book rows can carry weekend dates (a Saturday deposit), and a
  skipped weekend could hide activity that leaves cash and holdings unchanged, so no day is
  skipped. Any earlier start (an overlap) is accepted. Anything later is a gap and is refused:
  "Your last import ended 17/11. These files start 20/11. Download them from 18/11." With `to`
  null, C2's first-import rules apply.
- Without a batch, no add-on activity may be dated after `to` (or exist at all when `to` is null).
- **What step 1 reads, and in what order.** The period is refused before any host read. Then the
  salt and the record: an unreadable record or one being forgotten is refused (`generation`,
  `forgetting`) before the account, its activities or any interval key is read, so a read that would
  fail can't stand in for those refusals. Accounts are listed with archived ones included (3.14.0's
  `getAll` leaves them out unless asked), so an archived account is reported as archived (C3), not
  as missing.
- **When an import fails**, at any stage, its rerun included (a recovery's rerun can fail with the
  earlier batch still open), whether its batch is open is read back from storage then, since a write
  can land and lose its reply (the stage write landed: open; the final record write landed:
  published); when the record can't be read, it's reported as unknown, and the screen refreshes
  before it says what to do.
- **Per-account lock.** Import, release and "Forget this account" (§7.3) for one account are
  serialised by the same per-account lock. It is held from the first read of the record through the
  final write or delete, so the operations can't interleave while running. If the record still has
  `forgetting` set after an interrupted Forget, later drops are refused (§7.3). Step 7's reading of
  the locks: each is an in-memory queue keyed by name, and the same names (`pms-importer:account:
  <accountId>`, `pms-importer:listings`, named with the add-on's ID) are also taken through the Web
  Locks API, `navigator.locks.request(name, { mode: "exclusive" }, …)`, when the page has it, so two
  tabs of one Wealthfolio take turns; always the account's, then the listings lock, so two holders
  can't deadlock. When `navigator.locks` is missing, or refuses a request before running it, the
  add-on falls back to its in-memory queue alone. 3.14.0 runs an add-on in an iframe sandboxed
  without `allow-same-origin` (addon-iframe-manager.ts), an opaque origin, where `request` rejects
  with a SecurityError (and each instance would have a lock scope of its own anyway), so on 3.14.0
  the fallback is what runs, and other tabs are kept apart by the tab rule.
- **The tab rule** (step 7, rounds 3 and 4). Every write is immediately preceded by a re-read of
  everything that write depends on (the record's exact text, owner keys, mappings, the index, the
  account, its activities, the timezone, asset profiles), with no other awaited call between them; a
  write that depends on several things re-reads them as one validation group, one call after another
  with nothing else between, the write last. A re-read that finds a change stops the operation with
  a fixed text, writing nothing more ("This account's record changed while the add-on was working on
  it, perhaps in another tab; reload and try again", and the like for listings, activities and the
  account). A change another tab makes inside the group, after the read of what it changes, is the
  accepted gap: storage has no compare-and-swap. A stale value carried across any other awaited call
  is a bug. One exception is stated: the import. Between the final guard's last call (its
  `checkImport` of check-only rows, §4.1) and `import` come only the mark (the record's re-read and
  the mark's write) and the timezone's re-read, three calls in which a change to what the guard read
  isn't seen before the rows go out; the read-back and step 4 find most such changes afterwards (a
  foreign or edited row, another zone, the account's facts), but an asset switched to manual pricing
  in those calls still gets quotes from the trades sent. A generated test makes every kind of
  outside change before every call of every writing operation (§11). The writes, and what each
  re-reads right before it:
  - the import: the stage write (the record, step 1's text); the submitted mark (the record; before
    it, the final guard, §4.1: the account's activities, its C3 facts, the owner of every asset step
    1 checked or the payload names, every storage key step 1 read (the statements' saved choice
    among them), those assets' profiles, and last a `checkImport` of check-only rows, every trade
    going out without its asset ID, every planned asset by its ID and a cash row whose blank
    currency the account fills, so the submission itself rests on fresh reads; then the timezone,
    and the four minutes since the mark, right before `import`); the settled write (the record, this
    run's mark); an asset's owner key and the mapping that records it (each: the rows read back and
    checked and the asset's profile, then the mapping, which must still be the planned listing, and
    the asset's owner); each interval key of a date after the record's `to` (a committed date's key
    is never written; its validation group: the activities read back and verified, C3's facts, the
    timezone, then the record, this run's last write; it must give the same checkpoint as the
    first); the checkpoint (step 1 again in full, which must be importable, this batch with nothing
    left to send, and give the same checkpoint; every storage key that fresh evaluation read,
    compared whole with what it first read; then the validation group again, every interval key this
    run wrote, whose text must be what it wrote, then the record right before it);
  - Forget: the `forgetting` write (the account visible with no add-on activity left, read only
    after any unsettled submission's hold has expired, then the record, exactly the text whose
    activities were seen gone); each interval key's delete and the record's delete (the same proof,
    then the record, exactly the `forgetting` text); an unreadable record's delete (the same proof,
    then its exact text);
    - release: each interval key's delete and the record's write or delete (that the batch wrote
      nothing: the account visible, no add-on row after `to`, the committed digest; then the
      record's exact text);
  - confirming a listing: the index (the index); the listing's owner key (the listing's owner,
    after the index write); the mapping (on a change, the whole guard again; the chosen existing
    asset's owner; the index; the mapping; the owner key as stored); the old owner key's delete (the
    old owner key, then the mapping); then what a confirmation of the same listing repairs (the
    index; for Repair and same-listing confirmation, the owner key: bound-asset profile, asset owner,
    listing owner, then exact persisted mapping. A definitive deletion permits ownership repair
    while preserving the binding); clearing a deleted asset: the
    mapping (the mapping, after the profile read), then the owner key's delete (the owner key);
  - the first run: remembering a chosen account (the account read again and judged again, its
    emptiness included, then its record, then this client's saved choice: another account this
    client can still use, saved meanwhile by another tab, isn't replaced; judging an old choice
    reads other things, so then the record and the choice are read again, right before the write);
    remembering a created one (the new account listed again and judged as a choice is: its record,
    which mustn't be another client's, its facts and its emptiness; then the saved choice; another
    tab's isn't overwritten, and one already naming the created account is this create's own write);
    creating an account (this client's choice judged again, as remembering it would: one usable
    again meanwhile, another client's batch on it released, stops the create; then read again last,
    right before it, so a choice saved meanwhile stops it); remembering a created one judges the old
    choice again too, and doesn't replace one usable again (the new account is offered to pick). The
    worst a race left here can do is make the empty account the user asked for, which the choice
    then names. Create itself, in 3.14.0, registers the new account's currency pair with the base
    currency when they differ (accounts_service.rs, `create_account`: an FX asset INR/base, before
    the account is stored, and kept if the create fails), as Wealthfolio's own Add Account does and
    as valuing the account needs: the user's create, not an import's write (the no-FX rule is the
    import's); the salt (the salt).
- **Write protocol**, one import at a time per account, under the lock:
  1. Re-read the account's activities, the record, and the committed interval keys it needs
     (under the freshly read record's generation and `to`), never reusing values cached for the
     check screen. Rerun every check (C1–C11) against them, recomputing the plan, the rounding
     activities and the intervals. If anything differs from what was computed for the check screen
     (every check result and every value the screen displays, compared exactly as computed
     before any rounding for display, including the cash, cost and realised-gain totals; the full normalised plan, rounding activities included; the record IDs
     selected to send; and every interval's exact bounds), nothing is written and the screen
     refreshes with the new results. (Step 7 compares one canonical text of what step 1 read and
     computed, not of every raw read (an older committed interval key, outside the drop and before
     its starting one, changes nothing step 1 computes; the final guard re-reads every storage key
     step 1 read before anything is sent): the statement itself (every figure the checks compare, so
     a printed figure changed within a check's tolerance still counts; the client code aside, which
     the fingerprint stands for), the report, the whole analysis, the replay's totals, the listings,
     which listings lack recorded imports, the account's facts, the record as stored, the host's refusals (the statements' saved choice
     among them: it must name this account, `chosen-elsewhere`), today in Wealthfolio's zone and the
     timezone setting as read. Any change shows the screen again, also one that leaves every result
     the same: a new day, another currency that fails C3 too, or "UTC" for an unset zone.) The drop
     goes on only when the check report is importable (`checkDrop(…).importable`, not just an empty
     refusal list) and no host refusal (§5's assets and listings, the submitted mark's wait, a saved
     choice naming another account or none, `chosen-elsewhere`: another tab chose another account
     for the statements, perhaps; Forget keeps a saved choice) stands.
  2. Re-read the record (it must be step 1's), then write it with `batch`, and the drop's ledger
     dates added to `intervalDates`, before calling `import` (so every key step 4 writes is listed
     before it exists). On the first import
     (no record), the record is created with `fingerprint`, `timezone`, a new `generation`, `to:
     null`, the empty digest, `intervalDates` and `batch`; nothing is deleted first.
  3. Check the rows with `checkImport` and the assets (§4.1, §5). Then, just before submitting,
     no two securities may share a preparation key (§4.1, `asset-key-shared`); then the final guard:
     re-read the account's activities (exactly what step 1 saw, every field: a manual activity,
     another tab's import or an edit to a committed row stops it), and the account: it must still be
     listed with the C3 facts step 1 saw (active, not archived, its currency, type, tracking mode
     and cost basis), since 3.14.0's import doesn't apply the add-on's account rules; then the owner
     of every asset step 1 checked or the payload names; then every storage key step 1 read
     (mappings, owners, the salt, intervals, the statements' saved choice, which must still name
     this account, `choice-changed`; not the `isins` index, which only the settings panel and
     confirmations read; a change stops it with a fixed text naming what changed: the salt or a
     committed interval, `storage-changed`, a mapping or owner key, such as another tab confirming a
     listing, `listing-changed`); then those assets' profiles; and last a `checkImport` of
     check-only rows (§4.1): every trade going out without its asset ID, every planned asset by its
     ID with a blank currency, and a cash row whose blank currency the account fills (another
     currency than INR: `account-changed`); otherwise stop with a fixed text, sending nothing.
     Re-read the record, then mark the batch submitted, with its submission ID and its bindings
     (above). Re-read Wealthfolio's effective timezone just before `import`: if it isn't the pinned
     one (the user changed it during the import), stop, sending nothing, and leave the batch open;
     so too when more than four minutes have passed since the mark (above). Import; once it resolves
     with a summary (whatever the summary says: it's checked after this write; a rejection, a
     timeout included, skips the write and leaves the batch under the hold), re-read the record and
     write it with the submission settled (above); read back, resolve the assets and check the rows
     (`commit`) before any asset is recorded (§5); wait (§6); re-read. Every planned row must be
     stored once and POSTED, not flagged for review, with the planned fields (compared as C11
     compares them); a trade sent without an asset ID must be stored with the asset the host
     resolved for its ISIN. No other add-on row may exist after the record's `to`, no add-on row may
     be other than POSTED, and the committed rows (dated ≤ the record's `to`) must still give the
     record's digest, so an edit made during the wait can't become part of the new checkpoint.
     Otherwise nothing is written and the batch stays open.
  4. Validate: read the activities back (verified as in step 3), re-read the account's C3 facts as
     in step 3 (a change that leaves rows and holdings as they were is still a change) and, last,
     Wealthfolio's effective timezone: if it isn't the pinned one, Wealthfolio now books the rows on
     other dates (16/11 at 09:00 in Kolkata is 15/11 in Los Angeles), so nothing is written and the
     batch stays open (`commit` takes the current zone and refuses). Then write the interval keys of
     the drop's dates after the record's `to` under the record's generation (a committed date's key
     is never written: one deleted or changed meanwhile stays as C5 will find it, and the
     re-evaluation before the checkpoint refuses), each right after its own validation group: the
     same validation, which must give the same checkpoint (a row edited during the writes, even an
     instant moved within its day, which changes the digest, stops it), then the record (this run's
     last write). Before the account record: step 1 again in full (a fresh evaluation, which must be
     importable, this very batch with nothing left to send, its record this run's last write, and
     give the same checkpoint), every storage key that fresh evaluation read, compared whole with
     what it first read (mappings, owners, the client's choice, the salt, intervals: it reads some
     more than once, and only the first read decides the plan), then the validation group once more,
     then every interval key this run wrote (step 1 reads only committed ones: another tab's release
     could have deleted one), then the record, immediately before writing the account record: on a
     mismatch the record isn't written and the batch stays open (new keys after the old `to` stay
     uncommitted and are ignored). Otherwise publish the checkpoint: one write of the record with
     `to` = max(stored `to`, new `to`), the new `digest`, and `batch` cleared. Interval keys after
     the old `to` count only once that write lands. An unset setting (undefined or "") means UTC
     throughout.
- **Recovery**: while a record has a `batch`, only a drop with the same `from`, `to` and planHash is
  accepted; the screen says which period to drop again. Rows already stored are checked against the
  plan, extras refuse the drop, the missing rows are sent (if none are missing, `import` isn't
  called, §7.1), then step 4. On a date that has both stored and missing planned rows, if every
  stored row is at exactly the instant the current rules give it, the missing rows keep their
  rebuilt times (a day can legitimately have two offsets, as on a daylight-saving change).
  Otherwise the missing rows are sent at 09:00:00 + k with the UTC offset the date's stored rows imply (stored instant =
  09:00:00 + k − offset), not the current rules' offset, so a tz database update between the crash
  and the recovery can't interleave them wrongly. All of a date's stored rows must imply one offset,
  in whole minutes, within ±23:59 (what RFC 3339 can write); then the date's rows (stored ones at
  their instants, missing ones at the instants their payloads' `date` parses to) must be strictly
  increasing in planned order and each on the planned local date; and every row of the batch,
  saved or about to be sent, read in the pinned zone with the current rules, must be on its planned
  date between 03:00:00 and 20:59:59 (the day's 3-hour margin, §3.7). A saved row moved towards
  midnight would otherwise sit where a 3-hour difference between the browser's rules and
  Wealthfolio's puts it on another date (21:00:00 reads 23:00 at +02:00 and midnight at +03:00),
  and would carry the inferred offset, and the missing rows with it, there too (saved at 20:59:01
  UTC, a day's 60th row would go out at 21:00:00). The read-back checks the same for every row
  the drop added or completed, and refuses the checkpoint otherwise; and across all the batch's
  dates, every planned row (stored ones at their instants, the rest at the instants they'll be sent
  with) must be strictly increasing in planned (date, order) order (§3.7). Instants are compared
  exactly, sub-millisecond digits included. Otherwise the drop is refused before `import`. Dates without
  stored rows use the current rules. Known limitation: if new rules skip one of the batch's wall
  times (09:00 + k on a date of the batch), the build refuses the drop before recovery can apply the
  stored offset; such a batch can't be recovered, and the account is cleared with "Forget this
  account" (§7.3) and re-dropped from inception. On the first-run screen, an
  account whose record matches the drop's fingerprint is offered even though it isn't empty.
- **One device.** Two devices importing into one account offline can create the same rows twice
  under different IDs, which sync can't merge. v1 supports importing from one device only; the README
  and the first-run screen say so. Two tabs on one device are kept apart by the locks and the record
  re-reads above, as far as they reach; nothing coordinates two devices at once.

### 7.3 Overlaps and restatements

When a drop covers imported days, C11 requires the rebuild to equal what's stored. If the PMS
restated something, or the user edited or deleted an imported activity, the import is refused and
the screen lists the differences. v1 doesn't repair or delete anything itself: the user deletes the
account's activities in Wealthfolio (the screen says how), then presses "Forget this account" on the
settings panel, and re-drops from inception.

"Forget this account" takes the account's lock (§7.2) and holds it to the end. It reads the record
and notes its generation, and confirms the account has no add-on activities left. Then it writes the
record with `forgetting: true`, deletes `interval:<accountId>:<generation>:<date>` for each date in
the record's `intervalDates` under the record's own generation (deleting a key that was never
written is harmless), and deletes the `account:` record last. It never touches another generation's
keys, so a repeated Forget, or one racing a new import's fresh record, can't delete the new
history's keys. Before each write or delete, as one validation group (§7.2's tab rule), it shows
again that no add-on activity is left (the account listed, active and not archived before and after
they're read), then re-reads the record: before the `forgetting` write it must be exactly the text
whose activities were seen gone, and before each delete exactly the `forgetting` text written;
anything else (gone, a new import's record, another tab marking the same batch submitted, whose rows
may then land, an account hidden or an add-on activity back) stops it without deleting anything
more. If it's interrupted:

- **The record still exists** (with `forgetting`): every drop for the account is refused until the
  user presses "Forget this account" again, which repeats the deletions from the same
  `intervalDates` and finishes. Its remaining keys are never read.
- **The record is gone** but some of its keys remain: they're under the old generation, which no
  record names any more, so they're never read. The next drop is a first import: its C5 starts at
  [0, 0], and its fresh record gets a new generation. Nothing needs deleting first. The old keys
  stay in storage, unread (a few small values).

If the final record delete reports an error, Forget reads the record back under the account lock.
It keeps the original error and reports the history cleared if that read shows the record is gone.
Fix then includes that account in its re-import instructions and stops before switching the listing.

Step 7 readings. A record the add-on can't read (§7.2: not one it wrote, a timezone this runtime
doesn't know included) names no generation or dates, and whether it holds a submission that may
still land can't be known (a marked record reformatted reads as unreadable): so Forget waits the
full ten minutes on the session's monotonic clock from its first sight of that text (the same fixed
text, how long is left), then, once no add-on activity is left, re-reads it and deletes it only if
it's still the same text; whatever keys it named stay, unread, since the next record gets a new
generation. Without it every drop would stay refused (`generation`). Storage has no
compare-and-swap, so between the re-read and the write or delete right after it there's one call in
which a change can't be seen; the per-account lock keeps every writer of this add-on instance out of
it (§7.2 for other tabs), and v1 supports one device.

Forget's "no add-on activities left" can only be shown for an account Wealthfolio lists, active and
not archived, before and after its activities are read: 3.14.0's `getAll` leaves out an archived
account's activities, so an empty list proves nothing there, and an account archived while they're
read would pass as empty. Otherwise Forget refuses, deleting nothing, and the screen says to
unarchive the account (or make it active) first. An activity list that isn't a list of activity
objects is a host error, never "none left". A record whose latest submission hasn't settled (§7.2:
marked, and its `import` never resolved with a summary) is a batch whose rows may still land: Forget
checks that first, before it reads the activities that must show none left (a list read before the
wait is over can't show rows still to land), and refuses with the same fixed text and how long is
left, deleting nothing, until the wait of §7.2 is over (ten minutes after the mark by the wall
clock, and ten on the session's monotonic clock since it first saw it; a reload starts it again; the
stated assumptions of §7.2).

Releasing an unfinished import (step 7 addition): an open batch whose plan hash names the listings
it was planned with blocks every mapping change (§5). One that provably wrote nothing can be
released, under the account's lock: never handed to `import` (no submitted mark, §7.2; a marked one
is recovered only by the same drop), the account listed, active and not archived before and after
its activities are read, no add-on row dated after the record's `to` (none at all before the first
checkpoint), and the committed rows still giving the record's digest (a batch row moved onto a
committed date doesn't pass as "nothing written"). Then, each step after that proof again and a
re-read showing the record unchanged, as one validation group, so a crash at any call leaves a
record the next release finishes from: the batch's interval keys (its dates after `to`, which a
crash between step 4's key writes and its record write leaves) are deleted while the record still
names them; then one write takes the batch and those dates off the record (or, before the first
checkpoint, the record is deleted: nothing was committed, and the next drop is a first import with a
new generation). A batch that wrote rows can't be released: drop its files again to finish it, or
Forget the account.

### Fix listing

Changing a listing with imported activities, or with archived accounts to review, opens the same listing search as any
change, marks the current listing and says what steps it takes. Picking a
replacement and continuing reads Wealthfolio. It makes no writes. An affected account holds an
add-on trade on the old asset or listing. The guide names each affected account and counts all its
add-on activities, including cash and trades on other listings. It marks accounts with saved PMS
history. An open batch or an unfinished Forget must be resolved first.

The archive review applies whenever a listing has a recorded asset and any account is archived.
Before using plain Change on a listing without a recorded asset, unarchive any account holding
PMS trades. A trade moved to an archived account without an add-on record is hidden from the check
(§5). The Change card for a listing without a recorded asset shows this reminder.

1. Before showing the delete steps, the guide lists any archived accounts by name. Unarchive
   accounts holding PMS trades in Wealthfolio and choose **Check again**. If the listed accounts
   are all clear, tick **None of these archived accounts holds PMS trades**. The acknowledgement
   applies to that list of accounts, by ID and name. A changed list requires another review.
   A known affected account must stay visible for the check.
2. Deleting an activity also deletes any activities linked to it, even in other accounts. Leave
   alone any group containing an activity you want to keep. In Wealthfolio's **Activities** page,
   use the **Account** filter. In **Edit mode**, select only the activities imported by this add-on
   and choose **Delete**, then **Save**. Activities entered separately stay if left unselected
   and unlinked. Edits and notes on imported activities are removed with them.
3. **Check again** re-reads the listing, replacement, accounts and activities. The guide keeps
   counting accounts it had already shown even if their trades on the old listing are gone. It
   adds accounts newly found to hold those trades. It shows the remaining counts and offers the
   final confirmation once every affected account has no activities from the add-on. Manual
   entries and other imports in an account block its re-import (C3). Move them to another
   Wealthfolio account before re-importing.
4. **Forget and switch listing** names the accounts whose saved histories will go. The add-on
   rechecks the affected accounts and the archived-account acknowledgement. Before the first
   Forget it compares the replacement's stored owner key with the one it reviewed. Before each
   Forget it re-reads the source mapping and stops if it has changed. It runs Forget under each
   account's lock for the accounts with saved PMS history. If a batch appeared since review,
   Fix stops and asks the user to finish or release it. Deleting the committed
   activities can prevent both actions. In that case, after any required wait for a pending
   import, use **Forget this account…** in Settings. Then choose **Check again** in the guide,
   or press **Continue** again if the replacement picker is still open.
   The guarded listing confirmation repeats the proof before writing the mapping. It stops if the
   archive list changed and still includes archived accounts, or if a named account still holds
   add-on activities. When the guide has no saved PMS history to forget it offers **Switch listing**.
   The confirmation releases the old listing and asset ownership as in §5 and leaves the assets
   themselves alone. Forget keeps the account choice. Re-import from inception for the accounts
   whose saved PMS history was forgotten. If removing obsolete ownership fails after the switch,
   the guide shows the verified result and re-import steps with a separate cleanup warning.
   Fix returns the ID and name of each account whose Forget finished, even if a later account
   or the switch fails. Settings shows those names and the re-import instructions separately
   from the switch outcome. The names stay when the guide closes or starts again, until the
   user dismisses the notice or leaves the page. If the final record delete reports an error and
   its read-back fails, Settings holds the account's ID and name while the delete is uncertain.
   On a later check, refresh or retry, it reads the record by ID if Wealthfolio no longer lists
   the account. It adds the account to the re-import instructions if the record is gone, clears
   the uncertainty if the record is present, and waits for another check if it can't read the
   record. If Fix tried to write the replacement or finished any Forget but could not read back
   the result, the notice asks the user to press **Refresh** to see whether the
   replacement was saved. The next successful listing read resolves that part of the notice.
   If it finds the replacement, the notice says the replacement was found and its final checks
   are still unverified. A listing changed by another tab before this attempt does any Forget
   or tries to write a mapping does not trigger a Fix notice.

The guide keeps the choice, accounts and acknowledgement on the page. If it closes or the page
reloads, use the row’s icon again while the old trades remain. Keep the names of the accounts
marked as having saved PMS history. Once the imports are gone, use **Forget this account…** for
those accounts, then the row’s icon again.
If a Forget was interrupted, use the same Forget action to finish it. If the mapping write
already landed, the listing has switched. An old owner key left by a lost reply has no effect
because the mapping no longer names it. Run Fix listing in one tab. A write from another tab
can still land after the last check (§7.2). If a late cleanup removes a re-confirmed listing's
owner key, confirm that listing again. If a late Forget write replaces newer import history,
delete the add-on activities in the account, finish Forget, and import again from inception.

### Start over

**Start over…**, folded away under **Start over** at the end of Settings, clears what the add-on has saved for imports: the history of every account
Wealthfolio lists, as Forget does it, then every confirmed listing. It deletes no account and no activity, and keeps the
salt and each client's account choice (asked again by itself once that account is gone). A deleted account's own record
can't be found, and stays in storage unread: no account gets its ID again. The action shows while there's a history or a
listing to clear, or listings that can't be read.

It first reads what's left, and writes nothing. While an account Wealthfolio lists has add-on activities, it names
each with how many, to delete in Wealthfolio, warns about linked activities as Fix listing does, and offers only
**Check again**. Archived accounts' activities can't be seen: the user confirms that none holds an activity the add-on
imported (a deposit or a charge as much as a trade), or unarchives it and checks again. An account entry the add-on
can't read stops it, even one whose ID it could never import into: an activity can have been moved there. What it says
is read again whenever Settings reads its lists again or another drop is shown, and an answer goes with the reading it was given to.

**Clear everything** takes the page's write turn and reads all of that again: no add-on activity left, the archived accounts and the listings the
ones shown, and no saved history but those shown, unchanged: an import another tab has staged since stops it. Every account with a record must also be one Forget wouldn't refuse at once: active, not
archived, and, asked right before its activities are read, with no import that may still land. The accounts and their records are read once more at the end and must be the same.
Only then does it forget the first, and only while its record is the one just read. All of that is read again before each further account's. On the listings' queue it then deletes each `isin:` mapping it showed, one
at a time. Before each delete, as one validation group (§7.2's tab rule): Wealthfolio's accounts, none with a record (one means
another tab began an import), their activities, none the add-on's, the accounts again, then the index, still naming the ISIN, and the mapping re-read, still
the same text. A mapping the add-on can't read is cleared the same way. Then go the listing's name and owner keys, each while it still names that ISIN and the
mapping is still gone; one that can't be deleted stays, unread (§5). The index keeps its ISINs: one without a mapping
isn't listed, and another tab may be confirming it. An interruption at any call leaves nothing to repair, and pressing
Start over again clears the rest. A delete whose reply is lost counts if the key is gone. The outcome says what stopped it; a listing another tab
confirmed meanwhile stays, and stops it; if that can't be read at the end, it says so, and doesn't count as done. Once it's done, the page's files go too, as Clear
all does: they were checked against what's gone.

## 8. User flow and check screen

1. **Drop.** One drop zone and a checklist of the reports needed, ticked as recognised.
   Unrecognised files are listed by position ("file 3") and kind of problem, without quoting them.
   Each selection or drop adds files. Files within the per-file size limit are deduplicated when
   their bytes can be read. Oversized files and distinct unreadable file objects are listed
   separately and each counts toward the selection limit. A new file of an already
   selected report kind takes its position, and the page announces the replacement.
   The list shows each file's current position and report kind or “not recognised”, with no
   filenames. Removing a file renumbers later positions and rechecks the set. Findings use
   those same positions. Clear all empties the selection. A successful import clears the
   selection and keeps the import outcome visible. C1 directs the user to add missing reports
   for the same period.
2. **First time only.** Not for files whose period is outside 1 January 1990 … 31 December 2099
   (C2's period gate comes first, as in evaluation): they're refused, with C2's description, before
   anything is read or written, the salt included.
   - Account: pick an empty account that passes C3, or one matching §7.2 recovery, or create one with
     `{ name, accountType: "SECURITIES", currency: "INR", trackingMode: "TRANSACTIONS",
     isDefault: false, isActive: true, isArchived: false }`. The name field starts with "PMS".
     Trim the entered name using Wealthfolio's whitespace rule. Require 2 to 50 UTF-16 code units
     after trimming so the name can be saved in Wealthfolio's account editor. The SDK checks that
     the name is non-blank and allows duplicates. The add-on remembers the account by ID, so the user
     can rename it later in Wealthfolio. Account labels and create notices keep spaces inside the name.
     [Wealthfolio 3.14.0 account editor schema](https://github.com/wealthfolio/wealthfolio/blob/v3.14.0/apps/frontend/src/lib/schemas.ts#L93-L103).
   - Listings: a line in the list of matches, or a card, per ISIN (§5). Eligible results and results whose only blocker is ownership by another
     security are visible. Expand Show other results to inspect the remaining results and why
     they are unavailable.
   - A note: "Import into this account from one device only." Step 7's wording adds that two
     devices importing at once can add the same activities twice, which sync can't merge, and that
     on one device the add-on re-reads what it's about to change right before every write, and stops
     when it detects that another tab changed it (§7.2's tab rule; not "safe").

   Step 7's reading: the account question is asked once per client (its fingerprint): the answer
   is remembered under `client:<fingerprint>` (§7.2) and used while Wealthfolio lists the account;
   the check screen's C3 says if it no longer fits. One exception: two clients can pick one empty
   account before either imports, and once the other client's record is on it, this client's
   remembered choice is dropped and the question asked again (C2 would refuse every drop). An account whose record is this client's is
   offered whether or not it's empty or passes C3; any other is offered only with no activities at
   all, no record, and C3's account rules passing (an empty activity list counts only when the
   account, listed again right after it, still has the facts C3 passed: 3.14.0 leaves out an
   archived account's activities, so one archived while they're read would pass as empty).
   Remembering a choice reads the account again and judges it again (still offered, as empty or as
   this client's, the emptiness re-check included), then re-reads its record, then this client's
   saved choice, right before the write: a different account saved meanwhile (another tab's picker)
   that this client can still use (listed, its record not another client's) isn't replaced, two
   accounts each importing the same statements otherwise; the screen says so ("Another tab has
   already chosen an account for these statements, and that choice stands.") and reads again, which
   finds that choice. A read that finds a choice saved elsewhere while this screen's Create or pick
   ran shows that text in place of the one that asked to choose below, the picker being gone; a
   Create its preflight stopped (the choice changed before anything was sent) says so, a notice the
   read after it replaces the same way. One it can't use any more is replaced. Accounts not offered
   are counted with the reasons, not named; an entry Wealthfolio returns in a form the add-on can't
   use (not an object, an ID that isn't storage-safe, no name or one blank under Rust's whitespace
   rule, flags that aren't booleans, a currency, type or tracking mode that isn't text) is only
   counted, isn't offered even with this client's record, and doesn't stop the others. A created
   account is remembered only when Wealthfolio's reply is such an account (otherwise the create is
   uncertain), and only while it's still one the first run would offer, listed again and judged as a
   choice is (another client's record on it: that client picked it, empty, meanwhile, and keeps it;
   archived, its facts changed or given activities meanwhile: it can't be used; the screen says
   which). Creating is serialised per client on the page's queue, so a second click returns the
   account the first one made; a choice found saved when a create first looks (another tab's, made
   since the screen's read) stands, nothing is created, and the screen says so ("Another tab has
   already chosen an account for these statements, and that choice stands."). A Create notice about
   a confirmed account is tied to its ID. Each read reconciles notices with the remembered choice.
   "That choice stands" stays visible while the choice does (gone since, the picker asks again,
   unannounced). A notice asking to choose below gives way to it if the read finds another account
   chosen. A read that finds the returned ID already remembered clears the notice that the choice
   couldn't be saved. If the choice later goes away, the notice and its mark stay cleared.
   A create is pending from the moment it's sent: while it is, no other create for
   this client is sent, from these questions or a new drop's, until a read settles it (below). When
   Wealthfolio's reply to a create is lost, the account may exist. The screen refreshes the choices
   before another create. When the choice can't be saved, the add-on retries once with the known
   ID (a re-read that already names the created account is the first write, which landed and lost
   its reply). If the choice still can't be saved and the returned ID is still offered, its row
   is marked “Just created”. The notice points to that mark. Choosing the row runs the same
   checks as any account choice. The note is
   shown with the account question. Each listing card, or line in the list of matches (§5), asks until its ISIN has a
   stored mapping whose listing's owner key names it (a missing one or another ISIN's, which the
   import refuses, reopens the card: confirming the same listing claims a missing one again; another
   listing is a mapping change, §5); a confirmation's refusal is the card's own, apart from its
   searches' errors: it stays through the refresh and every ranking after it, until the user
   searches or confirms again; only a card's latest search is shown (a failed one clears the card's
   results, leaving its fixed error and the search box); after each read, every open card's results
   are ranked again against the owners storage shows (another card's confirmation can take a listing
   it preselected), without asking the provider again (they stay in view meanwhile, with nothing to
   pick or confirm), and a search or ranking a read lands during
   is ranked again before it shows, so its owner reads never predate the latest read; a card's
   settled results are kept as they settle, not at the next render, so a read landing in the same
   batch as a search's results ranks them again too, and a retired screen's search applies and ranks
   nothing. A pick is a result of one search: ranked again it stays, wherever its result is ranked
   now (and, taken meanwhile, shown taken, with Confirm off); a new search brings its own
   preselection. Every answer is a write that can land and lose its reply, so after each one the
   state is read again and what storage says wins (an answer whose write landed is retired; a
   question storage reopens is asked again, over the answer just given). A card confirmed or repaired
   on its own stays in place, saying "Saving…", until that read settles, then folds away over 0.2 s,
   or goes at once where the system asks for less motion. If a bulk confirmation’s
   targeted read-back times out, reconciliation waits for a retry. Until a read succeeds after
   a write, nothing else can be answered (a lost create can't become two accounts), the questions
   can't finish, the answers this screen saw succeed are shown as answered, and a "Refresh"
   button retries the read without writing (also when the very first read fails); a screen a
   new drop's questions retire starts no read (one queued behind another, or an answer's follow-up)
   and drops one still in flight, so an older picture can't settle the page's create hold, and it's
   retired in the commit that unmounts it (a layout cleanup), so a search its replacement's own
   layout effects settle finds it retired too; one read runs at a time (an answer's read waits for
   one in flight, whose reply is then dropped), a reply older than a later answer or read is
   dropped, and a second click before the screen redraws does nothing. A create whose reply is lost
   may still land (3.14.0's client gives `create_account` 60 seconds, the default "interactive"
   budget, and doesn't cancel it), so Create stays off across reads, with a fixed text, until this
   client's choice is saved or a read begins at least two minutes after the create was sent, on the
   monotonic clock. The notice says Wealthfolio hasn't confirmed the create. The hold line says the
   account may still appear and gives the retry instructions. Before a new drop's first successful
   read, identifying the same client restores the unconfirmed notice and its warning, even if the
   rest of the read fails. The warning about shared names appears once and asks the user to check
   any account they choose. The unconfirmed notice and warning stay visible through a refused
   account choice and after the hold expires, until a choice is saved or a new create supersedes
   the attempt. While "that choice stands" is shown, the unconfirmed notice and warning are hidden.
   The user can still press Refresh if the read failed. A new account is offered like
   any empty account, while Create stays off. The hold is kept for the page (a new drop's questions
   keep it). A reload forgets it (in-memory only). A create that fails before it's sent holds nothing.
   A new drop starts the questions afresh, that hold aside.
3. **Check screen.** A verdict line ("Matches the statement up to 19/11/2026" or "Doesn't match: 2
   problems"), with Import beside it, the checks with ticks or crosses, activities to add grouped by day when the drop is
   importable, and counts of
   already-imported rows and settlements of earlier trades. A totals block compares cash, cost and
   realised gain with the statement. When the drop can be imported, the screen lists traded
   securities with no imported activities recorded yet, using the evaluation's existing reads.
   A saved asset binding or a stored trade found for this drop counts as a recorded import. An
   asset named only in an unfinished batch does not count. The list shows the exchange and ticker
   ("NSE · TICKER" or "BSE · TICKER") and the name from the statement. Above
   the list, before a new import, it points to the icon before the ticker under Settings → Confirmed listings for a
   wrong one, and says what changing one takes after import: deleting all the
   add-on's activities in the affected accounts in Wealthfolio, and re-importing from inception the
   accounts whose saved PMS history was forgotten. On recovery the screen explains there
   that Settings blocks changes while the import is unfinished. The screen leaves out an empty
   list. A drop that can be imported is one box headed "Ready to import" ("Ready to finish the import" on recovery; the verdict itself with nothing new to add): its verdict, period and
   counts show, and the checks with the totals block, the days and that list are each folded away under a
   line saying how many there are; what the user opens stays open while the same files are checked again. With any check failing nothing is folded away. The whole screen goes while an import
   runs and after one fails, until a fresh evaluation.
4. **Import.** One button, disabled while any check fails. Then §7.2 steps 3–4, the host check (§6)
   and a result line.

Step 8's reading of the page:
- **Drop.** The drop zone takes files by drag or a file chooser; the checklist names each report,
  whether it's required, needed only with a sale (Capital Gain/Loss) or with trades pending at `to`
  (Portfolio Appraisal), or optional (Capital Register), and ticks it with the position of the file
  recognised as it. The worker refuses invalid UTF-8 and oversized files by position and keeps
  byte-order marks for the parser to refuse. Oversized files skip byte deduplication and remain
  individually removable without reading their bytes.
  The page refuses an addition unread if the listed and incoming files would total more than 24.
  The selection limit is 12 files after byte deduplication and same-kind replacement. The worker
  decodes one candidate at a time for classification, within the per-file byte limit. It retains
  at most 12 decoded reports for analysis. A same-kind replacement can succeed at capacity. A
  genuine 13th entry remains removable and causes the selection to be refused. Its decoded text
  is discarded after classification.
- **Reading and checking.** The page reads file chunks to detect duplicates before passing files to
  the analysis worker (§2). Cancel aborts that read and releases the file controls once it stops.
  The page shows the current stage (reading the files,
  reading Wealthfolio, pairing and replaying, checking), the time taken and Cancel. File controls
  are disabled while files are read, a check runs, or the page-wide turn is held. A drop during that time shows a wait
  notice. Cancelling a check keeps the committed selection and its Settings picker. Starting a
  replacement read closes the previous picker. Cancelling that read keeps the committed files
  with the picker closed. Selection changes retire the previous first-run screen.
  A cancelled check shows nothing of its result and offers to check again,
  and nothing checks that drop again (a Settings change included) until "Check again" or a new drop.
  A host error while checking shows its fixed text and "Refresh".
- **First run.** Step 7's questions come between reading the files and checking them. The lookup
  holds the page-wide turn through first-run state reads and local re-ranking of cached results.
  Cancel stops the lookup, reconciliation, or follow-up check. After the first lookup it shows only
  once a read has taken half a second: beside "Saving…" for a card, or above the questions. If the lookup already dispatched a
  salt write, the turn stays held until the write settles. The page waits up to 30 seconds for a
  targeted read-back after a save.
  A failed initial read, or a failed refresh that
  leaves an answer awaiting reconciliation, offers "Refresh". A stale session disables
  answers until a retry succeeds. The button also stays available after a
  refresh if account creation is still pending.
  Provider searches run outside the lookup turn. When nothing is left to ask (a remembered account,
  every listing confirmed), the automatic check runs before the turn is released. The account the questions
  settle is the one checked and imported into.
- **Check screen.** As in step 3 above and §6: every check C1–C11, the refusals of no check, and
  the host's refusals (a deleted asset's with a button that clears it, §5, then the selected files are checked again). A drop the import would recover (§7.2) says it finishes an unfinished import, and
  its button reads "Finish the import". A drop held by an unsettled submission (§7.2) shows the
  time left on the session's clocks, counting down, and "Check again".
- **The step in view.** What the page is doing, or waits for, shows in one place between the reports and
  Settings: the questions, a check that runs, its screen, an import's steps, its outcome. Confirming together can end far
  down a list of every security, and what follows starts at the top of that place. So when
  Import, Check again, Refresh or a deleted asset's Clear is pressed, or questions or an import the user can see end, what follows is
  brought to the top of the window unless its start is already in view, and takes the focus if what had it is gone and the add-on's frame still has it. That
  holds until a step waits for the user, or the user scrolls, clicks or types, whichever is first. A listing changed in
  Settings checks the files again without moving what's there in the window, however much taller or shorter the result is.
- **Import.** Beside every check screen's verdict, disabled unless the evaluation is importable. While
  it runs, a box lists its steps (checking everything again, saving the plan, sending, reading back,
  waiting for the holdings when this import does, saving the import history), marks those done and the one it's on, and
  shows the time since Import was pressed. An import with nothing left to send says so in that step's place. Reading back once more after the wait counts as part of saving, so the
  steps never go back. No file can be added or removed and no other write started: it can't be cancelled, since it holds the account's lock
  and writes. That time, like a file check's, reads "59 s", then "1 min 00 s"; it's redrawn each
  second, and it's outside the status region, which is there before the import starts, so a screen reader hears each step, a slow wait and the outcome once each. It's the
  page's only count: the wait for the holdings says it can take up to 2 minutes, and from 30 seconds into it
  that it's taking a while. The box goes when the import settles. Its outcome: imported (how many
  activities, or that nothing new was sent, and how long it took; that the holdings match when they were checked); changed
  or refused on step 1's rerun (the new evaluation shown, with why nothing was imported); failed
  (the host error's fixed text, and whether the batch is open, closed or unknown, with "Check again"
  or "Refresh"). Check again uses the settled account. If the account choice changed, use Clear all and add the same files to resolve the current choice.
- **Settings.** A panel lists the accounts Wealthfolio lists that have a record of this add-on, by
  Wealthfolio's name with spaces inside it kept. Each row notes an unfinished import, an unfinished
  Forget or an unreadable record.
  Each offers "Forget this account…", behind a confirmation ("Forget it" or "Keep it"), and, for an
  open batch never handed to `import`, "Release the unfinished import"; each outcome is said in
  fixed words, the panel is read again, and the page checks its drop again (not a drop whose check
  was cancelled or refused by the period gate, nor one just imported, whose outcome stays). A Forget's confirmation belongs to its
  account, whatever rows a later read adds or drops around it. Account and listing results can
  appear at different times. After 30 seconds without an account or mapping result, or on a rejected
  read, the affected section clears its rows. Below the accounts is the confirmed
  listings table (§5, the `isins` index's mappings), with Ticker, Name, Exchange and ISIN. It starts in ascending Ticker order. Press a column label to sort
  ascending, descending, then off: off returns to ticker ascending, then ISIN. A new column
  starts ascending; only one sort is active. The Ticker menu also sorts by status; its header then shows Status and its direction. The table
  can scroll sideways in a narrow view and uses Wealthfolio's native header band, hover and borders.
  The ▾ beside each label opens a menu with ascending and descending sort, a search box, sorted
  distinct values with global counts, Select all (search results when searching) and Clear filter. The Ticker menu also lists
  all three statuses and their counts; its Clear filter clears ticker and status filters.
  Filters combine with AND across columns and OR within a column. Active filters show removable
  chips and "N of M listings"; Clear all filters clears them. The count is hidden while listings
  are unavailable; chips stay for retry and are off during writes. A filter with no matches shows
  "No listings match the filters." Filtered-out rows stay mounted and hidden; an open Change or
  Fix card stays visible whatever the filters. Their result notices, refusals from opening the card, re-import instructions and
  cleanup warnings stay visible outside the table when the row is filtered out. Sort and filters are component state only: Refresh
  keeps them, leaving the page resets them, and a filter value that disappears keeps its chip
  and its zero-count option until cleared. A single value's toggle keeps a stale selection; Select all includes it and can clear it.
  Deselecting the last value keeps an empty filter even when no listings remain.
  On each Settings read, both sections share one read of accounts and their records. Once the turn
  is free, the table reads each applicable account's activities and the profiles of the traded assets.
  When it can still prove which listings can change,
  it reads the account list once more for the whole table to catch an account that was archived or
  became visible during the read. Settings queues the status update, then starts the optional reads
  of stored names, profiles for names and price symbols, and the exchange table for BSE scrip
  discrepancies. The statuses can appear while those details are still loading. These display
  reads have their own 30-second deadline. Each result can appear as it arrives. A failure or an
  expired display read leaves only the affected details blank.
  Rows with a matching imported trade show a lock, whose tooltip says that changing it takes steps.
  A record showing an unfinished import or Forget disables Change listing on
  each row and shows
  one reason above the table, even if a later account record read fails or expires. If the status
  scan expires or cannot finish its checks, the table keeps the mappings, locks and unfinished
  records it already found. Without a known block, rows whose status could not be checked show
  "Not checked yet" in the status tooltip and offer Change listing. The Confirmed listings section
  always offers a small **Refresh** button at the top right. The **ⓘ** beside it opens a popover:
  "Reloads Settings from Wealthfolio: your accounts, the saved listings, and whether each has
  imported activities. Press it after deleting activities or editing Market data in Wealthfolio."
  Refresh reloads Settings alone. Deleting the old trades lets it restore Change listing when
  proof succeeds, including for a recorded asset.
  The button is off during a write, and while files are being read or checked. When a write takes the turn, it cancels any Settings refresh
  already running, including status and display reads. It also cancels pending Change checks and
  change-card searches. A cancelled check or search returns the row to idle. The cancelled reads
  send no further requests, and the panel discards their late results. Account records already
  requested still register any holds they reveal (§7.2, §7.3).
  An expired or replaced read issues no further calls. The table reads again on reload and on
  the existing refresh after writes. While it does, a listing that hasn't changed keeps the name and BSE
  scrip note it last showed. It keeps its status icon unless its recorded asset changed, off
  until its status is read, and its price symbols only while it has the same recorded asset.
  Pressing "Change listing" runs `changeBlock` without the table's
  deadline and either shows its reason or opens the first-run listing card. Either way, the change
  focuses the checking status, then the card's search box; Fix's preview focuses
  its guide. A refusal of the initial opening check or Close returns focus to that row's icon
  when it is enabled and visible; otherwise it focuses a notice already above the table (including
  a refusal for a filtered-out row), the row's detail notice if visible and not filtered out, or the
  Confirmed listings table. A filtered row's detail notice is skipped as it moves above the table.
  A confirmation refusal stays on the card; Close still returns focus. A pending focus move is
  cancelled when the user focuses another element outside that row's detail row
  (for example the icon that opened the card, the row's price-symbol icon, or another row), or leaves the add-on. Clicking plain text that leaves focus on the document body, such as the Settings heading,
  does not cancel it.
  A row with a recorded
  asset shows any price symbol mappings (§5) under the name. One line points to
  **Edit → Market data → Symbol mapping** in Wealthfolio and asks the
  user to keep Automatic updates on and the contract multiplier at 1. Changes to these settings
  or the exchange, currency or instrument type can block drops that use that security. Settings searches the table symbol or scrip code, then the
  ISIN, then provider-returned symbols, stopping as described in §5. Settings skips name lookup.
  The card also offers typed search. The saved listing is marked Current and selected. Confirm
  enables after choosing a different eligible listing; the change is the confirmation of that listing
  (§5's change guard again at the write, its refusal shown on the card), then the panel is read
  again and the page checks its drop again, with the same exceptions as for account actions. The confirmation message survives those reads,
  including while its row is unavailable. A search, dismissal, Settings action or new drop
  clears the message. This is `listing-spelling`'s way out: release the
  unsent import, then use the icon before the ticker under Settings → Confirmed listings. The panel is off while an import runs,
  and while a change is being confirmed. A listing card's button or Enter outside input method
  composition starts a search. The iframe's sandbox omits `allow-forms` in 3.14.0.
  Fix listing uses the same card, after the steps it takes, and shows the current ticker as text. **Continue** names the
  archived accounts first when applicable, then names the affected accounts and explains how to
  delete the imported activities in Wealthfolio. Closing the guide or taking a write turn cancels
  any in-flight guide reads, including a pending account lookup that outlasts **Check again**.
  **Check again** shows what remains. **Forget and switch listing**
  takes the page turn through the Forget calls, guarded listing change and read-back. On success
  it asks for inception files for the accounts whose saved PMS history was forgotten.

- **Writes take turns.** The page's writes (an import, a Settings action, a deleted asset's clear, or a
  first-run answer such as Repair or single or bulk listing confirmation) run one at a time. While one holds the turn, the page rejects competing writes and disables file controls.
  The owner holds the turn through read-back, any first-run reconciliation, the Settings account
  and mapping read, and any automatic check, in that order. Settings reads the table's names,
  statuses and price symbols after that turn. Cancel stops the check and the turn then ends.
  Retiring the selection stops subsequent follow-ups.

## 9. Unsupported rows

A row kind not in §3.5, a section label or total row not in the layouts doc, or a column change
blocks the import with a fixed description of what kind of thing it is, the file position and row
number, and "This add-on doesn't handle this yet". Unknown labels are never echoed (they can hold
personal text). Not yet seen in a real file, so not supported:

- A Bank Book containing the settlement of a trade pending from an earlier drop (designed in §3.6;
  verified with a real export before release).
- Dividends (the PMS accrues on the ex-date), TDS (booked as a withdrawal), withdrawals, management
  fee and GST (due at each calendar quarter end), other expenses.
- Corporate actions, interest, mutual funds, bonds, short positions, non-INR.

Each is added only with a real export, a made-up fixture in the same layout, and a spec update.
Issue #49 lists what's still to confirm.

## 10. Privacy

- Everything runs inside Wealthfolio. Outside requests: Wealthfolio's ticker search (ISINs, NSE symbols and BSE scrip codes from the exchange table,
  canonical or provider-form symbols returned by earlier market-data searches, printed security
  names, and typed queries) and Wealthfolio's own quote updates for confirmed listings. Automatic
  follow-ups exclude existing assets' stored symbols. No
  `checkImport` the add-on makes sends one: its rows carry an asset ID, or an instrument type, INR
  and XNSE or XBOM, which 3.14.0 takes as enough to skip its resolver's provider search, and a quote
  currency, which skips its provider lookup for one (§4.1). Creating the PMS account in a profile
  whose base currency isn't INR has 3.14.0 register the INR pair (an FX asset, §7.2), as its own Add
  Account does; no import of the add-on's writes one.
- Parsers keep only allowlisted columns (§2.1). The client code is kept in memory for C2 and stored
  only as a salted hash.
- Record IDs and name hashes are hashes. Comments are fixed strings. A new account takes the name
  entered by the user.
- The page shows positions, days and counts with fixed text (step 8's reading): the files'
  positions, reports, records, lines and columns; days (a period's ends, the compared dates in C2
  period or as-of mismatches, the days to download, an
  unfinished import's period, a stored balance's date, the days activities are added on, each
  `DD/MM/YYYY`, a day being a position in time); counts the add-on computes; and Wealthfolio's own
  account names and the name the user entered for a new account. Never a figure from the files (an amount, quantity, price or balance), a name, an
  ISIN, a client code or any other text from them, and never a file name: so nothing a screenshot
  of the page, or a test's failure dump, shows can carry them. The exceptions are a security's
  listing, where the user must know which security it is: a listing card of the first-run questions,
  or its line in their list of matches (§5), shows the security's printed name and ISIN, without which the user couldn't confirm its
  listing; and Settings' confirmed listings show each mapping's ISIN and its listing's symbol, and a
  listing change's card that ISIN and symbol (it has no printed name: no drop is needed). The table
  also shows the name from Wealthfolio's asset profile or listing search, and the profile's price
  symbol mappings. The check screen shows the exchange, ticker and statement name for traded
  listings without recorded imports. Add-on logs,
  error messages, parser problems and host errors carry only file positions, rows, columns and fixed
  labels, with the compared dates allowed in C2 parser findings about periods and as-of dates.
  File names and other cell values are excluded. A host error (step 7) is a fixed description
  with, at most, the position of
  a row in what Wealthfolio returned, a fixed field label, a stored interval key's date, record IDs
  (hashes) and the name of the SDK call that failed; a rejected SDK call's own text, which can quote
  values, is never kept. Securities are named in host refusals by their index among the drop's
  traded ISINs, or by the record IDs of the stored trades concerned. Wealthfolio may log its own errors for rejected rows; those contain only the
  activity fields of §4.1.
- Activities and add-on storage replicate to the user's paired devices like any Wealthfolio data.
  The README says so.
- Wealthfolio's own logging of the search (step 7 reading, outside the add-on's control): 3.14.0's
  quote client logs every search query at debug level (`Searching for '…'`, crates/core quotes
  client), and its provider registry logs a warning with the query when a provider fails
  (`Search: provider '…' failed to look up '…'`). These go to Wealthfolio's own local log: the
  desktop build writes debug lines only in debug builds (release builds log at info, so the first
  line isn't written there, but the warning is), and the server logs to its standard output at its
  `info` default unless set lower. Automatic discovery queries, including the printed security name, can reach Wealthfolio's log.
  The listing card's search box starts empty and a typed search sends the text entered there.

## 11. Tests

- **Fixtures**: hand-written CSVs in the exact layouts of the layouts doc, with a made-up manager,
  client code, securities, ISINs (valid check digits, not real issues) and amounts. Each scenario has
  hand-calculated expected activities and check results, written separately from the code. Fixture
  files live under `tests/fixtures/` and are listed in a manifest with a synthetic flag; a test fails
  on any CSV in the repo not in the manifest.
- **Scenarios**:
  1. Inception: deposit, buys with and without STT, a second lot of one security, two sales on the
     last day (NSE and BSE), pending at `to`; sub-paisa drift over consecutive days.
  2. Next period overlapping by a day: the pending sales settle; nothing duplicated.
  3. Next period starting the day after: the same settlements, matched as carry-ins.
  4. Re-drop of scenarios 1 and 2 after 3: nothing new, all checks pass.
  5. Gap: refused. Different client code: refused. Changed timezone: refused.
  6. Each check failing alone (one tampered fixture per check): the right message. The exception is
     C7: a holdings change also fails C8, so its fixture fails C7 and C8 together. C1's and C2's
     tamperings are the parser's refusals, so the checks after them aren't evaluated.
  7. Unknown row kind, section and total row: refused, label not echoed.
  8. Restated overlap (one amount changed) and a deleted earlier activity: refused.
  9. A later partial sale that consumes the second of two same-day lots; two same-day sales of one
     security where one spans two lots.
  10. Interrupted import (crash after `import`, before step 4): the same drop recovers; a different
      drop is refused. Interrupted Forget: drops refused while its record remains; once the record
      is gone, a fresh inception drop gets a new generation, so the leftover interval keys
      (including one on a date it doesn't write) are never read and a later overlap starts from the
      right stored date.
  11. Printed prices that don't reproduce the ledger: refused. A fabricated closing balance:
      refused. Half-paisa ties printed half-even: accepted. Not fixtures, in
      tests/core-c5-rounded-legs.test.ts: a day with both residues of the PMS's unprinted decimals
      (a Balance a paisa off the previous one plus the printed amount, and an STT row that leaves
      the exact running sum more than half a paisa from the Balance) and a day of twelve buys whose
      exact amounts drift ₹0.0066 from their printed ones both pass. Both earlier walks refused
      the residue day. The printed-only walk accepts the twelve-buy day, which the exact-amount
      walk refuses. Two consecutive one-paisa discrepancies can pass, and the third fails.
      Balances two paise off are refused at their row.
  12. A pending trade that settles in a period after the next one (pending across a whole drop).
  13. A re-drop that starts after inception but before the first ledger row: no committed ledger
      date before `from`, so C5 starts at [0, 0]; its Opening Balance is 0.00.
- **Unit tests** with `node --test`, as in the CAS importer.
  - **Pinned decimal corpus** (step 7): rust-decimal.ts's `Decimal::from_str` against rust_decimal
    1.43.0 itself, on 7,808 texts (both stages' rounding positions with every kind of byte after
    them, mantissas around 96 bits with the point at every place, exponents of every kind, the
    positive exponent's normalising, every text of up to three bytes over a small alphabet, seeded
    random ones), each answer compared whole, mantissa, scale and sign: tests/support/pinned-decimal
    is a small Rust program on the crate that answers them, run once to write the corpus, not in CI.
    The guard's multiplier and the fake's are checked against every answer.
- **Change sweep** (step 7, `pnpm test:sweep`, its own run, a file for each import and one for the
  rest): generated from the host calls each writing operation makes against the fake (the import: a
  first, a next and a recovery; Forget; release; confirming a new listing and changing one; clearing
  a deleted asset; choosing an account and creating one). Before every call of each, one outside
  change is made to the operation's own dependencies: its account's record, activities (a foreign
  row, an edit), C3 facts and archived flag; its ISIN's mapping; its listing's owner key (gone, or
  another ISIN's) and a change's old one; the `isins` index; its asset's profile (quote mode,
  multiplier, identity) and owner (another ISIN's claim, or one by an ISIN outside the drop, which
  only a read of the owner sees); a new asset for an unresolved listing; a deleted asset back, and
  an unused one deleted, alone or with a manually priced one made in its place; its client's choice
  (the imports' too, whose final guard re-reads it); a committed interval key, and one the drop
  writes; a second traded asset's quote mode; and the timezone (13,344 pairs, 8,722 of them changing
  the state; the rest, a change with nothing to act on at that point, are counted as no-ops). Each
  pair runs from a fork of the operation's set-up state, and its reference is forked at the change:
  the change applied, then the operation started afresh there in a new session, the old run's later
  effects never in it. A run that succeeded must write what the reference writes (an owner key no
  mapping backs, and an interval key under a generation no record names, are never read, so they
  count as absent; optional display names are outside the write protocol and the sweep leaves them
  out; a generation, being random, is compared as one, and so is a submission ID; and a
  row's creation time is the clock's, left out); a run that failed may leave, after the change, only
  what the protocol leaves on purpose (staging, uncommitted interval keys, asset recording, a
  confirmation's index entry and owner key; a staged batch must be the evaluated drop's, its dates
  and plan hash, and keep an earlier attempt's mark: as it was, its time and submission ID, settled
  once `import` resolves with a summary and never unsettled again, or a new submission's), and rows
  only if the reference sends the very same ones, and then the same operation, run afresh after the
  failure, must finish the drop; and no add-on row may be left that its record doesn't cover
  (wherever the change falls, inside a group's gap too), nor a quote written for a MANUAL asset, nor
  an FX asset an import writes (Create's own pair is the user's, allowed: the create op runs on a
  USD base), nor any provider request made by `checkImport` (that last in any run, wherever the
  change falls; the clean run too). A change is excused only inside a validation group (marked in
  the code; a write with one read right before it is a group of that read) that read the changed
  dependency before it, won't read it again, and whose write is still to come: the import's runs
  from its final guard to `import`. Wherever a change falls, a quote written for a MANUAL asset, or
  an FX asset written, fails the sweep unless the change came inside the stated exception: before
  the mark's record re-read, the mark, the zone read or `import` itself, the last four calls,
  checked by structure on each clean run. A `checkImport` counts as reading an asset's profile only
  when it has a trade (a cash-only recovery's final check reads the account alone). (Run against the
  previous final guard, this rule finds the case it was written for: a second traded asset switched
  to manual pricing while the guard read a later profile. Against round 7's final `checkImport`,
  which sent the asset IDs, the sweep finds the two cases Codex reproduced: an unused asset deleted
  before it, after which the run fails having sent rows the same drop can't finish, and one deleted
  and made again priced manually, which gets a quote. Against the next one (the design reviewed in
  round 8), which also dropped the quote currency, every run of the three imports makes provider
  requests, 4 to 18 a run, and an account's currency changed between the guard's account read and
  its final check leaves an FX asset behind, with rows sent: 11 pairs of the first import, 24 of the
  next.) Changes after an operation's last write, or to the very key it has just published, are
  counted apart, the invariants still checked; the last write is the live run's own, from its trace,
  so a change after the clean run's last write that the run answers with a write of its own (a
  repair) is checked like any other: 10 pairs of the two confirmations. Its findings are fixed: in
  round 4, an account archived while a mapping change's guard read asset profiles, a manual asset
  appearing after the final guard's re-resolution, an account hidden or a committed row edited
  between Forget's or a release's writes, another client's record on an account just created; in
  round 5, a created account changed before its choice was saved, a confirmation that left an index
  entry or owner key a reconfirmation repairs, and a recovery sending only cash without re-reading
  the assets step 1 checked; in round 6, an interval key the drop wrote deleted before its
  checkpoint; in round 7, a trade's asset deleted, alone or replaced by a manually priced one,
  before the final `checkImport` (and, run against a mutant without the final guard's owner reads,
  an ISIN outside the drop claiming the asset), and the final guard's own reads of owners after the
  storage keys, and the checkpoint's re-evaluation, whose reads the group didn't compare again; in
  round 8, the final check's provider requests and the account re-currencied under it.
- **Fix listing tests** cover the unlock proof, archived accounts, accounts unarchived during the
  scan, and a stale Check again. They check that a changed replacement owner key or a newly
  staged batch stops Forget, and that cleanup failure still requires verification of the new
  mapping. Browser tests cover archive acknowledgement, the manual-activity warning and the
  distinction between accounts with PMS history and accounts with only moved trades. They drive
  manual deletion, Forget and the listing switch, then re-import. A reload test uses separate
  Forget and Change actions.
  The sweep interrupts Forget and switch before and after each host call and checks that
  those same actions can finish, or that the switch already landed.
- **Property tests with [Hegel](https://hegel.dev/)** (TypeScript):
  - A generator of made-up, internally consistent periods (deposits, buys with and without STT,
    sales across lots, pending trades, sub-paisa precision, half-paisa ties) that renders them in the
    exact CSV layouts, plus tampered variants that must fail a named check.
  - Parser and core properties: parse(render(x)) = x; a consistent period passes every check; each
    tampering fails its check and no other, except that a holdings change (C7) also fails C8.
  - Stateful tests over sequences of drops (overlap, re-drop, gap, a crash between import and
    checkpoint, recovery; each interruption drawn from every call the run makes, counted first on a
    copy of the world, and asserted to land) against an in-memory fake of the host (as 3.14.0 does:
    holdings withheld until calculated (an account with nothing to calculate, no snapshot and no
    effective activity, has none: an empty list), cash dust left out, activities newest first, by
    date, then creation time, then ID, a reply copied as it's given, before anything yields, the
    caller's own changes before it awaits included; `checkImport` fills a row's quote mode and quote
    currency from its asset, and, hydrating by an explicit asset ID (the asset read by the ID
    trimmed by Rust's rule, the ID itself kept and returned as sent), a blank symbol and a blank
    currency, whitespace by Rust's trim too, from the asset that ID names, while the other fills (a
    cash row's from the account, a trade's from its asset or the account) take only an empty
    currency, a whitespace one being invalid there; it reads each decimal as 3.14.0's import
    deserializes one (text trimmed by Rust's rule, blank text absent, text no decimal reads failing
    the whole request) and replies with it as rust_decimal converts it to a float, `checkImport`
    and `import` alike decoding the whole request before anything is done (a field of the wrong
    type, or a bool or list for a decimal, refuses the call; scientific decimals are read as
    rust_decimal reads them); a blank explicit asset ID is kept as sent and resolves nothing; a
    blank symbol hydrated by ID takes the asset's display code; an account whose only activities
    are dated after today has no holdings; its search looks existing assets up as SQLite's `LIKE`
    does (the query's `%` and `_` are wildcards) by display code, symbol or name, in display-code
    order with a NULL one first, the first 50, then again for the query's local identity (a `.NS`
    or `.BO` suffix split off, a share class `ABC-A` read as `ABC.A`), its own first 50, then by
    provider alias, never listing an FX pair; and
    gives no quote mode for an explicit ID whose asset is gone; a trade without an asset ID and
    without the metadata to skip the resolver goes through it (the share-class rewrite, local
    lookups, and on a miss a provider search, recorded), and a trade still without a quote currency
    asks a provider for one (recorded: tests assert none ever is); `import` puts a trade on what its
    instrument finds (the upper-cased key, then each asset's stored symbol upper-cased and its
    exchange compared ignoring ASCII case, neither stored field trimmed; 3.14.0's fallback to a sent
    ID still naming the row's identity never applies in the fake, its lookup finding any such
    asset), reads an XNSE or XBOM trade's symbol in `checkImport`, and in its lookups, as 3.14.0 does
    (trimmed, an INR venue's suffix stripped), makes a new asset under the canonical identity of
    that symbol (in capitals, a suffix stripped again: `EXIND.NS.NS` makes `EXIND`), fills a blank
    row currency, whitespace-only too, from the account in `import`, before the row is prepared,
    keeps one asset spec per preparation key (the asset found's ID, or a new asset's instrument key)
    as 3.14.0 does, so an existing asset whose ID is another listing's new key takes both listings'
    trades, reads a blank account currency (by Rust's whitespace rule) as the base currency's (USD
    the last fallback), in `checkImport` too, and prepares every row before setting duplicates
    apart: its asset found or made, an inactive one made active again, an FX asset for a row's
    currency other than the account's (cash rows too) or an asset's quote currency other than both,
    and a quote from each trade on a manually priced asset, all kept whatever happens next;
    duplicates are found by record ID alone (3.14.0 also matches a row with an ID against stored
    rows without one by their fields, which C3 keeps out of an admitted account); each persisted row
    names its own index in the call; imports the client gave up on land each on its own, one failing
    not stopping the rest; `create` registers a currency pair with the base currency before the
    account, kept when the create fails, and a create that lands late fires the completion event a
    create fires; `fxWrites` says which call wrote each FX asset; holdings floats are converted at
    each value's least decimal scale, where 3.14.0 keeps the scale its arithmetic gives, which can
    move the float a unit in its last place, well inside the check's ₹0.0001). After every step:
    settled cash equals the Bank Book, lots equal Open Lots, no record ID is stored twice, nothing
    is imported while a check fails, and the checkpoint never moves backwards. Random cases run
    beside a fixed-seed batch that reaches every path the test asserts it reached (Forget succeeding
    among them, the rarest), and only that batch's paths are counted, so the check neither depends
    on what a random batch happened to draw nor lets one stand in for a path the seeded batch lost.
  - Shrunk failures are saved as fixtures. Hand-calculated fixtures stay as the independent
    expected answers.
- **UI properties with [Bombadil](https://github.com/antithesishq/bombadil)**: it explores the page in
  the CAS importer's browser harness (fake host, made-up fixtures only) and checks: Import is disabled
  whenever a check fails; the verdict never says "Matches" while a cross is shown; first-run questions
  appear once per account and listing; no statement value reaches the console. A spelling refusal offers
  Release while Settings is idle; after a release, Change's ten-second deadline starts only when Settings
  is idle, including after its status scan. An import start or available Change retires that release's obligation.
  Never run against a real Wealthfolio or real data; it uses none of ports 1719, 1720, 1723.
- **Real-host test**: extends the step-1 spike (`pnpm spike`: the official `wealthfolio/wealthfolio`
  Docker image, pinned by digest, on the local Docker daemon, with a throwaway run folder under /var/tmp, headless browser, then the profile's
  database read directly). It imports the fixtures through the add-on and compares Wealthfolio's
  stored lots, disposals (including fully sold positions), cash and holdings with the expected values.
  It opens Fix listing on a traded security, deletes its account's add-on rows through the
  server's activity API in the throwaway container, then drives Check again and Forget and switch.
  It checks that the records and rows are gone, the listing switched, and an inception drop
  re-imports on the replacement.
  After importing the first drop on the probe server, it saves a made-up Yahoo symbol mapping on
  an imported asset with the same profile update as Wealthfolio's edit sheet. It reads back the
  override, checks that the fields `assetIssue` uses kept their values, and evaluates the next drop
  as importable.
  It also checks what step 7 took from 3.14.0's source and models in the fake, timing and
  persistence apart: the time from the monotonic mark to the SDK call's resolution for a
  representative full first drop, recorded as its own measure (§7.2's first stated assumption);
  `accounts.getAll` with `includeArchived` true lists archived accounts, and `activities.getAll`
  leaves their activities out; `getHoldings` while a recalculation is pending returns the account's
  last calculated holdings, with no freshness signal to the add-on (it rejects only when nothing is
  calculated yet or the inputs are unavailable: holdings_read.rs, a pinned-source reading, so the
  in-app check's limit of §6 stands; the run records only a read immediately before and after an
  import into an account with no position), `assets.getProfile` of a deleted asset rejects with `not_found` on the web build (checked
  in Docker) and `internal_error` on desktop (a pinned-source check:
  apps/tauri/src/commands/asset.rs, apps/frontend/src/adapters/tauri/core.ts,
  apps/frontend/src/lib/backend-error.ts); a native call that times out rejects with no code, the
  error coming from the native client's own timer (a pinned-source check); the add-on handles only
  `not_found` specially; holdings floats are rust_decimal
  1.43.0's `to_f64`; an ETF's trades resolve to an existing EQUITY asset at `checkImport`; an unset
  timezone setting ("") stores an activity at its UTC instant on its UTC day and dates the account's
  first valuation that day (the holdings on that day aren't compared); `checkImport` flags a repeated
  record ID within one submission with `duplicateOfLineNumber`; a trade on an asset with a contract
  multiplier other than 1 is stored flagged for review; an asset with activities can't be deleted;
  `activities.getAll` returns an account's activities newest first (by date, then creation); on the
  clean first drop, two observations bearing on §7.2's second stated assumption (once `import`
  resolves with a summary, no row of that submission is stored later), which stays an assumption:
  at a signal from the probe when the call resolves (the read's delay after it recorded), and again
  a minute later without retrying, the test account's activities are queried by the submission's
  namespaced source record IDs, and the activity IDs found must be the returned `persistedRows`' (a
  row written between the resolution and that first read would pass too; the spike's
  duplicate-only call returns none, so it can't be the probe); `checkImport` fills a resolved row's
  quote mode from its asset, and the ticker search reports an existing asset's; `checkImport` fills
  a blank currency from the asset a row's ID names and a cash row's from the account, and makes no
  provider request for the final check's rows (a trade without an asset ID but with its instrument
  type, INR and XNSE; one by an asset ID, its asset gone or not, with a quote currency), while one
  without a quote currency does; `import` makes an inactive asset a row is on active again;
  `navigator.locks` in the add-on's iframe is missing or refuses with a SecurityError; an event
  unsubscribe returns a promise; a trade on a MANUAL asset writes a quote from its price (so the
  add-on's refusal is needed); a sent asset ID whose asset is gone is dropped and the row resolved
  by its instrument key; `create_account` gives up after 60 seconds while the account can still
  land; serde_json refuses account metadata with `1e999` (also where a duplicate key overwrites it),
  a lone surrogate or nesting 128 deep, so the account can't be calculated; a numeric
  `contractMultiplier` such as 1.0000000000000002 is read as 1, and text such as `1e0` or `1_0e-1`
  as 1, `none` or `1e` as the default 1; on a plain-HTTP install `crypto.randomUUID` is missing and
  the generation comes from `getRandomValues`; and how soon `onUpdateComplete` follows an import
  whose holdings it reflects.
  `pnpm realhost` reports each item: PASS only where its check could fail, OBSERVED where it records
  what it saw, with a line of its own saying what that doesn't prove. Outstanding, with no probe yet
  (reported NOT RUN): `create_account` giving up after 60 seconds and the account landing late;
  serde_json's refusal of account metadata; `checkImport`'s provider requests (they need
  Wealthfolio's debug log); and plain-HTTP random generation (127.0.0.1 is a secure context, so it
  needs a LAN address). The two desktop items (`internal_error`, a native timeout's missing code)
  are pinned-source checks, not run. Recorded, not asserted (OBSERVED): `getHoldings` read
  immediately before and after an import (whether a recalculation was pending isn't measured, and the
  probe's account has no earlier position, so it doesn't show the last calculated holdings coming
  back), holdings floats (the cash figure only), how soon `onUpdateComplete` follows an import, and
  `crypto.randomUUID` on 127.0.0.1 (a secure context: not a plain-HTTP install on a LAN address).
- **Private proof run** (manual): `PMS_PROOF_DIR=/absolute/path/to/drops pnpm proof` compares offline and throwaway real-host imports and reports only counts, verdicts, fixed codes and positions.

## 12. Packaging and permissions

Same shape as `wealthfolio-cas-importer`: Vite + React + TypeScript, manifest with a route and
sidebar link, AGPL-3.0-or-later, `pnpm lint`, `pnpm test`, `pnpm bundle`, CI with the Ubuntu/Windows
zip comparison, tag-driven release, CHANGELOG, Renovate. No Python runtime.

Manifest permissions, each with a plain purpose string: accounts (getAll, create), activities
(getAll, checkImport, import), portfolio (getHoldings), events
(portfolio onUpdateComplete and onUpdateError), market-data (searchTicker), assets (getProfile),
settings (get). Storage is granted to every add-on and isn't declared. Exact function names are
confirmed against the SDK in step 1. The listing check reads activities in unarchived accounts,
including accounts never chosen for import.

Settings reads names and symbol mappings through `assets.getProfile`. The add-on never writes
asset profiles. The user deletes activities for Fix listing in Wealthfolio’s Activities page. The
add-on uses its existing storage permissions for Forget and the listing switch.
