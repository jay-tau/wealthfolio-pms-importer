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

## [Unreleased]

### Highlights

- **The add-on's page.** It shows a drop zone that doesn't read files yet. (#1)

### Upgrading

<!-- begin generated: upgrading -->
<!-- end generated: upgrading -->

### Improvements

<!-- begin generated: improvements -->
<!-- end generated: improvements -->

### Fixes

<!-- begin generated: fixes -->
<!-- end generated: fixes -->
