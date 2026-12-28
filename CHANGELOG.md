# Changelog

All notable changes to the wealthfolio-pms-importer add-on are documented in this file, and each
release's section becomes its release notes on GitHub. The project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Sections follow [Wealthfolio's release notes](https://github.com/wealthfolio/wealthfolio/releases):
a one-line summary, then Highlights, Upgrading, Improvements and Fixes, each item ending with its
pull requests' numbers, like (#12).

- **Written by hand:** the summary, **Highlights** (the changes most users will notice) and
  **Upgrading** (what users must do or know when they update). Write them above the
  `<!-- begin generated -->` lines.
- **Generated:** the lines between each `<!-- begin generated: … -->` and
  `<!-- end generated: … -->` pair, which stays under its own heading. `pnpm changelog` rewrites
  them from the commits since the last release: Improvements lists `feat` pull requests, Fixes
  lists `fix`, and Upgrading lists every breaking change, whatever its type: a `!` in the title or
  a `BREAKING CHANGE:` (or `BREAKING-CHANGE:`) footer. Don't edit them: the release checks that
  they match its commits. Links in commit messages and footers should be plain URLs or
  `[text](https://...)`: angle-bracketed links and raw HTML show as text. See "Releasing" in the
  README.

Release sections have a restricted format, and `pnpm changelog` and the release refuse anything
else, naming the line:

- The only headings are `### Highlights`, `### Upgrading`, `### Improvements` and `### Fixes`,
  exactly so, each at most once and in that order.
- Everything else (the summary, list items, blank lines, link definitions) is kept as it is.

In the whole file, this header included, outside code blocks: LF line endings, no tabs and no
backslash before a backtick; release-like headings must be exact; the only HTML comments are the
marker lines (`<!--` in a code span is text); no line is only `=` or `-`. Code blocks are fenced
with ```` ``` ```` or `~~~` at the start of the line, never indented or inside a list item, and end
at a fence of the same character at the start of a line, at least as long.

## [0.4.5] - 2026-12-28

Clearer names for deposits, from testing 0.4.4.

### Highlights

- **Deposits have names of their own.** In Wealthfolio's activity list, the account's first deposit is
  now **Initial inflow** and later ones are **Cash deposit**. They were all **WealthSpectrum import**,
  which is still in their notes. Deposits already imported keep the old name. (#50)

### Upgrading

<!-- begin generated: upgrading -->
<!-- end generated: upgrading -->

### Improvements

<!-- begin generated: improvements -->
<!-- end generated: improvements -->

### Fixes

<!-- begin generated: fixes -->
- Name deposits instead of titling them "WealthSpectrum import" (#50)
<!-- end generated: fixes -->

## [0.4.4] - 2026-12-27

Fixes from testing 0.4.3: after the listings were confirmed, the page could leave you at the bottom of
Settings with nothing imported and **Import** out of sight.

### Highlights

- **The page takes you to the next step.** After **Confirm all** the check's result comes into view,
  and after **Import** its steps, then what it did. If you scroll, click or type meanwhile, the page
  leaves you where you are. (#46)
- **Import is beside the result.** When the files can be imported, the checks, the activities by day and
  the listings are folded away under it. (#46)
- **Start over is folded away** at the end of Settings, so it can't be taken for the next step. (#46)
- **A new sidebar icon,** a briefcase, and a shorter name there: **PMS Importer**. (#46)

### Upgrading

<!-- begin generated: upgrading -->
<!-- end generated: upgrading -->

### Improvements

<!-- begin generated: improvements -->
<!-- end generated: improvements -->

### Fixes

<!-- begin generated: fixes -->
- Bring Import into view once the listings are confirmed, and fold Start over away (#46)
<!-- end generated: fixes -->

## [0.4.3] - 2026-12-27

Fixes from testing 0.4.2: matches you could confirm without seeing them, bare import progress, two
names for changing a listing, and no clear way to start over.

### Highlights

- **You see every match before you confirm it.** Matched securities are now a list: the name and ISIN
  in your statement beside the listing found, with **Confirm all** after the last one. **Change**
  fixes one in place. While they're saved, each line is ticked where it is and nothing moves. (#41)
- **Start over from Settings.** **Start over…** says what to delete in Wealthfolio first, then clears
  the import history of the accounts Wealthfolio lists and every confirmed listing. To import again
  with the same listings you don't need it: delete the account in Wealthfolio and add its files
  again. (#42)
- **Securities Wealthfolio already has are matched too.** They always had to be picked by hand before.
  Now one is matched when both its ticker and its name agree. (#42)
- **One way to change a listing.** The icon before each ticker always changes it. If activities are
  already imported for it, the page first says what steps that takes. The **⋯** menu and
  **Fix listing…** are gone. (#43)
- **The import shows its steps.** One box ticks them off beside a single timer, and says how long the
  import took when it's done. (#44)

### Upgrading

<!-- begin generated: upgrading -->
<!-- end generated: upgrading -->

### Improvements

<!-- begin generated: improvements -->
- Start over from Settings, and match securities Wealthfolio already has (#42)
<!-- end generated: improvements -->

### Fixes

<!-- begin generated: fixes -->
- Change any listing from the one icon on its row (#43)
- List an import's steps in one box, with one timer (#44)
- List each match to check before Confirm all, and tick them off in place (#41)
<!-- end generated: fixes -->

## [0.4.2] - 2026-12-26

Fixes from testing 0.4.1: a page that jumped while listings were confirmed, two timers counting in
opposite directions, and a rounding with nothing to say why it was there.

### Highlights

- **Confirming listings no longer makes the page jump.** **Confirm all matched** shows one steady
  count, with **Stop** beside it. A listing confirmed on its own closes smoothly, and the other
  cards stay in place. Names in the Confirmed listings table no longer blink when it reloads. (#38)
- **Roundings say what they're for.** The PMS books a sale's cash the next working day, so a rounding
  could be the only entry on a day. Its title now names the trades, like
  **Cash rounding · sales of 05/03/2026**. Roundings already imported keep their title. (#37)
- **One action per listing.** In the Confirmed listings table, a listing you can change has only its
  pencil. The others keep **⋯**, for **Fix listing…**. (#39)
- **One import timer.** It counts up, and the page says that the wait for Wealthfolio's holdings
  lasts up to 2 minutes. (#39)
- **A clearer check screen.** The note about new listings now comes before the list, not after it. (#39)

### Upgrading

<!-- begin generated: upgrading -->
<!-- end generated: upgrading -->

### Improvements

<!-- begin generated: improvements -->
- Say which trades a rounding is for when nothing else is on its day (#37)
<!-- end generated: improvements -->

### Fixes

<!-- begin generated: fixes -->
- Confirm listings behind one steady progress line, and fold a confirmed card away (#38)
- One action per listing, one import timer, and a clearer note about new listings (#39)
<!-- end generated: fixes -->

## [0.4.1] - 2026-12-25

Fixes from testing 0.4.0: a valid Open Lots file that was refused, Settings columns pushed out of
view, and an import that didn't say how long it was taking.

### Highlights

- **Open Lots files with a shortened Unit Cost are read.** The portal can leave the last zero off
  a Unit Cost, and the add-on refused the whole file. It still checks each lot's cost against your
  trade history. (#32)
- **Long names no longer push columns out of view.** In the Confirmed listings table, one long name
  could push Exchange, ISIN and the **⋯** menu off the side. Long names now wrap. (#33)
- **Click the pencil to change a listing.** It opens the same card as **⋯ → Change listing**. (#33)
- **See how long an import takes.** Each step shows the running time, and the wait for
  Wealthfolio's holdings counts down to its two-minute limit. (#34)

### Upgrading

<!-- begin generated: upgrading -->
<!-- end generated: upgrading -->

### Improvements

<!-- begin generated: improvements -->
- Show how long an import has run, and count down the wait for the holdings (#34)
<!-- end generated: improvements -->

### Fixes

<!-- begin generated: fixes -->
- Read Open Lots files whose Unit Cost leaves out a trailing zero (#32)
- Keep every Settings column in view, and open Change listing from the pencil (#33)
<!-- end generated: fixes -->

## [0.4.0] - 2026-12-21

Fixes from testing 0.3.0: a Settings table you can filter, a Refresh button that says what it
does, and cash roundings that say what they are. Needs Wealthfolio 3.14.

### Highlights

- **A listings table you can filter.** The Confirmed listings table in Settings now uses
  Wealthfolio's own table and menus. An icon before each ticker shows whether the listing is
  imported, can change, or needs a check of archived accounts. Each row's **⋯** menu holds
  **Change listing** and, when available, **Fix listing…**. Click a heading to sort; its **▾**
  filters by value, with search and counts. (#30)
- **Refresh.** "Read Wealthfolio again" is now **Refresh**, and its **ⓘ** explains when to press
  it. (#30)
- **Cash roundings say what they are.** In Wealthfolio's full-width activity table, each rounding
  is titled **Cash rounding**. The table shows amounts to 2 decimals, so its notes give the exact
  amount and the Bank Book date it matches. (#29)

### Upgrading

- **Keep your saved data.** Use **Install from File** over the existing add-on to keep your
  confirmed listings, account choices and import history. (#28)
- **Older roundings.** In the full-width activity table, roundings imported by 0.3.0 or earlier
  keep the title **Rounding**. (#29)

<!-- begin generated: upgrading -->
- Require Wealthfolio 3.14 (#28)
<!-- end generated: upgrading -->

### Improvements

<!-- begin generated: improvements -->
- Require Wealthfolio 3.14 (#28)
- Title roundings "Cash rounding" and note their exact amount (#29)
- Sortable, filterable Settings listings table with a row menu, and Refresh (#30)
<!-- end generated: improvements -->

### Fixes

<!-- begin generated: fixes -->
<!-- end generated: fixes -->

## [0.3.0] - 2026-12-14

Fixes from testing 0.2.1: a name for the new account, clearer listing choices, a Confirmed listings
table and a way to fix a wrong listing after import.

### Highlights

- **Name the new account.** The first run lets you name the account the statements go to, with
  "PMS" filled in. (#22)
- **Clearer listing choices.** During import setup, a listing card with eligible results but no
  automatic pick explains why. (#22)
- **A Confirmed listings table.** Settings has a sortable table of confirmed listings. It shows
  configured price symbol overrides when available. (#23)
- **Fix the wrong listing.** Use **Fix listing…** in Settings to switch a listing after import.
  Re-import from inception for each account whose saved PMS history was forgotten. (#24)

### Upgrading

- **Keep your saved data.** Use **Install from File** over the existing add-on to keep your
  confirmed listings, account choices and import history. (#24)
- **Activities access.** Listing checks now read activities in unarchived accounts, including
  accounts you never selected for import. (#24)
- **Archived accounts.** Wealthfolio hides archived accounts' activities from add-ons. Before
  changing or fixing a listing, unarchive any account that holds PMS trades. (#24)

<!-- begin generated: upgrading -->
<!-- end generated: upgrading -->

### Improvements

<!-- begin generated: improvements -->
- **import:** name the new account, explain unpicked listings, warn before listings lock (#22)
- **settings:** sortable confirmed-listings table with each listing's price symbol (#23)
- **settings:** fix a wrong listing after import with a guided start-over (#24)
<!-- end generated: improvements -->

### Fixes

<!-- begin generated: fixes -->
<!-- end generated: fixes -->

## [0.2.1] - 2026-12-13

Fixes from the second import with real statements: an easier import page and plainer listing cards.

### Highlights

- **An easier import page.** How to export is collapsed and laid out per report. The selected files
  sit under the drop zone with Remove buttons. Changing a listing in Settings can automatically
  re-check the selected files; if you cancelled the check, select **Check again**. Settings lists
  confirmed listings as compact rows. (#20)
- **Plainer listing cards.** Listing cards give shorter reasons for blocked results and fold some of
  them away. Settings marks the current listing. (#19)

### Upgrading

- **Block-deal listings.** If a saved NSE block-deal listing blocks a new import, use **Change** under
  **Settings → Confirmed listings** to choose its normal listing. If an unsent import is open, select
  **Release the unfinished import** first. If the import was already submitted, drop the same files
  again. It can finish using the saved listing. (#19)

<!-- begin generated: upgrading -->
<!-- end generated: upgrading -->

### Improvements

<!-- begin generated: improvements -->
<!-- end generated: improvements -->

### Fixes

<!-- begin generated: fixes -->
- **ui:** scannable export guide, files under the drop zone, automatic re-checks (#20)
- **listings:** plainer listing cards, folded noise and blocked block-deal tickers (#19)
<!-- end generated: fixes -->

## [0.2.0] - 2026-12-13

Fixes from the first import with real statements: how to export each report, listings matched with
official exchange data, and a drop built one file at a time.

### Highlights

- **How to export each report.** The page and the README say where to find each report in
  WealthSpectrum and which settings to change: CSV output, the dates, and the Open Lots upload file.
  Export messages can name the settings to change or the reports to add, and a period mismatch
  shows both periods. (#15)
- **Listings matched with official exchange data.** A table built from NSE's and BSE's official
  security lists comes with the add-on. Automatic search starts with the table's NSE symbol when
  present, or its BSE scrip code when the row has no NSE symbol. A new BSE listing is allowed only
  when the table has no NSE symbol for the security, and it must match the table's scrip code.
  Preselection requires a single result matching the table's symbol and exchange and the report's
  security name. That result must be eligible and its security type verified. Conflicting identities
  leave the card unselected. **Confirm all matched** confirms those automatic matches one at a time,
  skipping cards you searched or picked yourself and ones already saved, and stops at the first
  problem. (#16)
- **Build a drop file by file.** Adding files no longer replaces the ones already added. The list
  shows each file's position and report kind. Adding a different file of the same report kind
  replaces the selected one, **×** removes a file and **Clear all** empties the list. A successful
  import clears the list. (#17)

### Upgrading

- **Keep the 0.2.0 zip.** After you confirm a BSE listing, 0.1.0 can't read the add-on's saved
  listings, so going back to 0.1.0 is unsupported. To regain access, install the newer zip over the
  add-on with **Install from File**, without uninstalling it. (#16)
- **Clear all before switching periods.** If files are still selected, use **Clear all** before
  adding another period's reports. (#17)
- **What a listing search sends.** Besides the ISIN, the automatic search can now send the table's
  NSE symbol or BSE scrip code, symbols returned by earlier searches, and the security name printed
  on the report to Wealthfolio's market-data providers. (#16)
- **Securities missing from the table.** Cards show the table's date when it's available. If a
  security isn't in the table, confirm its NSE listing manually, searching by NSE symbol if needed.
  (#16)

<!-- begin generated: upgrading -->
<!-- end generated: upgrading -->

### Improvements

<!-- begin generated: improvements -->
- **listings:** match listings with official exchange data, NSE first then BSE (#16)
- **ui:** build a drop file by file, remove files one at a time, and Clear all (#17)
<!-- end generated: improvements -->

### Fixes

<!-- begin generated: fixes -->
- **ui:** explain how to export each report and name the setting to fix (#15)
<!-- end generated: fixes -->

## [0.1.0] - 2026-12-12

The first release: drop a period's WealthSpectrum report CSVs on the add-on's page, review its
checks against the statements, and select **Import** when it becomes available.

### Highlights

- **Checked imports from a PMS's reports.** Drop one period's CSVs on the add-on's page. It builds
  Wealthfolio activities (trades, deposits, STT and small rounding entries) and checks them against
  the statements. **Import** turns on only when every check shows Passes or Nothing to check and
  nothing else blocks it. (#3, #4, #6, #7, #8, #9)
- **Eleven checks, with the rows to compare.** The check screen marks each check Passes, Fails,
  Nothing to check or Not checked. A failing check explains the problem and, where it can, names the
  rows to compare by file, record and line, without showing your figures. (#7, #9)
- **Safe to drop again.** On the same device, importing an overlapping period again sends only new
  activities when the overlapping history matches, and an import that stopped can be finished from
  the same files. **Forget this account…** (under Settings on the add-on's page) clears the add-on's
  saved import history for an account. (#6, #8, #9)

### Upgrading

- **The account to import into.** Wealthfolio 3.13.0 or later. Let the add-on create an account named
  PMS, or choose an empty INR securities account that's active, not archived, tracks transactions
  and uses Wealthfolio's default FIFO accounting settings. The first import starts at the PMS
  account's inception. (#8)

<!-- begin generated: upgrading -->
<!-- end generated: upgrading -->

### Improvements

<!-- begin generated: improvements -->
- **parser:** read WealthSpectrum report CSVs (#3)
- **core:** build activities from a parsed drop (#4)
- **core:** pair settlements, round daily and check overlaps (#6)
- **core:** check a drop against C1–C11 with an exact FIFO replay (#7)
- **host:** read Wealthfolio, import safely and ask first-run questions (#8)
- **ui:** check dropped files and import them from the add-on's page (#9)
<!-- end generated: improvements -->

### Fixes

<!-- begin generated: fixes -->
- **core:** let C5 walk each Bank Book row's printed amount ± ₹0.005 (#10)
- **parser:** read later-period Capital Registers and Appraisals with nothing pending (#13)
<!-- end generated: fixes -->
