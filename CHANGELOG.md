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

## [0.1.0] - 2026-12-12

The first release: drop a period's WealthSpectrum report CSVs on the add-on's page, review its
checks against the statements, and select **Import** when it becomes available.

### Highlights

- **Checked imports from a PMS's reports.** Drop one period's CSVs on the add-on's page. It builds
  Wealthfolio activities (trades, deposits, STT and small rounding entries) and checks them against
  the statements. **Import** turns on only when every check shows Passes or Nothing to check and
  nothing else blocks it. (#3, #4, #6, #7, #8, #9)
- **Eleven checks, with what to compare.** The check screen marks each check Passes, Fails, Nothing
  to check or Not checked. A failing check tells you what to do or what to compare, with file,
  record and line references where available, and the results don't show your figures. (#7, #9)
- **Safe to drop again.** On the same device, a re-drop skips activities already imported when the
  overlapping history matches. To finish an import that stopped, drop the same files again, select
  **Check again** if asked to wait, then **Finish the import** when it becomes available. To start
  over, delete only the activities the add-on imported into that account, confirm **Forget this
  account…**, and import again from inception. (#6, #8, #9)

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
