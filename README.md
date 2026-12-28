# wealthfolio-pms-importer

Import the reports a portfolio management service (PMS) gives its clients into
[Wealthfolio](https://wealthfolio.app), so that Wealthfolio shows the same cash, share counts, lot
costs and realised gains as the PMS's own statements.

**Early release (0.4.4).** The add-on reads the reports, checks them and imports them; its limits
are listed below. The design is in [docs/spec.md](docs/spec.md) and the build order in
[docs/plan.md](docs/plan.md).

## What it does

You drop a period's report CSVs on the add-on's page. It recognises each report, builds Wealthfolio
activities (trades, deposits, STT and small rounding entries), checks them against the statements
and imports them. When you import the same or an overlapping period again on the same device, it
sends only new activities if the overlapping history matches.
It refuses to import when cash, share counts or costs don't match the statements, and says why.

In Wealthfolio's full-width activity table, the account's first deposit (and any other that day) is
titled **Initial inflow**, and deposits on later days **Additional inflow**. Those imported by 0.4.4
or earlier keep the title **WealthSpectrum import**.

Each rounding entry is titled **Cash rounding** in Wealthfolio's full-width activity table, with
its exact amount and reason in its notes, for example
`+₹0.0034 · brings cash to the PMS Bank Book balance for 16/11/2026`. In a narrow window,
Wealthfolio labels every cash entry **Cash**. The activity list shows amounts to 2 decimals, so a
rounding of less than half a paisa reads ₹0.00 there. The PMS usually books a sale's cash the next
working day, so a rounding can be the only entry on a day. Its title then says what it's for:
**Cash rounding · sales of 05/03/2026**. Roundings already imported keep the title they have.

- Reads WealthSpectrum reports; tested with one PMS. Other PMS firms may customise these reports,
  and firms on other back-office software produce different files.
- Indian listed shares and ETFs, in INR, with BSE available only when the loaded exchange table shows the security as BSE-only. The bundled snapshot covers NSE equity series EQ, BE and BZ. A missing row or unavailable table leaves manual NSE selection.
- It needs a fresh INR account, imported from the PMS account's inception. Starting part-way
  through an account's life isn't supported.
- Import into an account from one device only. Two devices importing into the same account can
  create the same activities twice. On one device, the add-on re-reads what it's about to change
  right before every write, and stops when it detects that another tab changed it.
- Everything runs inside Wealthfolio. Like any Wealthfolio data, the imported activities and the
  add-on's saved settings sync to your paired devices.

### Upgrading

Downgrading to 0.1.0 is unsupported after you confirm a BSE listing because it can't read BSE mappings.
Keep the newer zip. To regain access, use **Install from File** to install it over the existing
add-on without uninstalling it. Installing a new version over the existing add-on keeps its saved data.

## Install

Requires Wealthfolio 3.14.0 or later. Download `wealthfolio-pms-importer-<version>.zip` and its matching `.sha256` file from the GitHub release. In the download directory, run:

```sh
sha256sum -c wealthfolio-pms-importer-<version>.zip.sha256
```

On macOS, run `shasum -a 256 -c wealthfolio-pms-importer-<version>.zip.sha256`. On Windows, use PowerShell in the download directory:

```powershell
$zip = 'wealthfolio-pms-importer-<version>.zip'
$expected = (Get-Content -Raw -LiteralPath "$zip.sha256").Trim().Split()[0]
if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) {
    throw 'SHA-256 checksum mismatch'
}
```

Replace `<version>` with the downloaded version in the command for your platform. After the checksum passes, choose Settings → Add-ons → Install from File in Wealthfolio and select the ZIP.

## Using it

1. **Export the reports.** Go to Menu → Reports → All Reports, select each report by the name below and check that the form heading matches. Set **Output: CSV** for every report (the default is PDF). Leave **Email** off and keep all other fields at their defaults except where specified below.

   Use the same period for the whole drop. For the first drop, set **From Date** to the account’s start date or any earlier supported date. For later drops, start no later than the day after the last date successfully covered by an import. Overlap is fine.

   Always include Transaction Statement, Bank Book and Open Lots.

   | Report | Fields and purpose |
   | --- | --- |
   | Transaction Statement | Set **From Date** and **To Date**. Keep **Report Type: Regular Transaction Statement**. Provides the trades. |
   | Bank Book | Set **From Date** and **To Date**. Keep **Show report for: Detail Report**. Provides cash movements and checks payments for trades settled in the period. |
   | Open Lots | Set **As on Date** to the period’s **To Date** and **Generate Upload File: With Gain / Load**. Keep **Exclude STT From Cost** ticked. Provides ISINs and checks holdings and lot costs. |
   | Statement of Capital Gain/Loss | Set **From Date** and **To Date**. Keep **Price Option: Cost of Acquisition** and leave its checkboxes as they are. Needed when there is a sale to check realised gains. If the portal shows **No Data**, the period has no sale and there is nothing to export. |
   | Portfolio Appraisal | Set **As on date** to the period’s **To Date**. Keep **Show report for: Detail** and **Group by: Asset Class**. Checks cash and is needed when trades are still settling at the period’s end. |
   | Capital Register | Set **From Date** and **To Date**. Optional. Checks deposits. |

2. **Add the reports** on the add-on's page by dropping or choosing them together or one at a time.
   Use the same period for every export. Adding a new export of the same report replaces its file.
   The page refuses an addition unread if the listed and incoming files would total more than 24.
   The list shows positions and report kinds. Use **Remove** to remove a file or **Clear all** to empty
   the list. Use **Clear all** before switching periods. A successful import clears the list automatically.
3. **The first time**, answer the questions: which Wealthfolio account the statements go to (an
   empty INR securities account or a new one). Use 2–50 UTF-16 code units for a new account name
   after trimming the ends, as Wealthfolio counts them. Spaces inside the name are kept. Most
   characters count as one. Some symbols count as more. You can rename the account later in
   Wealthfolio. The page lists each security with the listing it matched.
   Check the list. If one is wrong, press **Change**, pick the right listing and press **Confirm this listing** there. Then
   press **Confirm all** under the list for the rest (**Confirm this match** when there's one). Each line is ticked once it's saved and read back, and
   **Stop** ends it after the current one. With nothing left to answer, the page checks the files and brings the result into view, with **Import** beside it. The page tells you how many securities
   still need a pick and why a card with eligible results has no listing selected.
   Search by NSE symbol or BSE scrip code if a listing is missing.
   While the add-on reads Wealthfolio for these questions, the file controls wait. Use Cancel to stop the lookup, reconciliation, or follow-up check (**Stop**, then **Stop now**, while listings are confirmed together). The page waits up to 30 seconds for a targeted read-back after a save.
4. **Read the check screen.** Every check (files, period, account, ledger, cash, pending trades,
   holdings, lots, realised gains, deposits, overlap) shows Passes, Fails, Nothing to check or Not
   checked. A failing check explains the problem and, where it can, what to do or compare. The
   check results hide the statements' figures and the uploaded files' names. Use any file,
   record and line references shown to compare figures in the reports.
5. **Import.** The button is on only when every check shows Passes or Nothing to check and nothing
   else blocks it, and no activity is sent to Wealthfolio until you press it. Once it's on, the checks, the activities by day and the
   traded listings with no imported activities recorded yet are folded away under it, to open and review.
   Check any wrong listing under **Settings → Confirmed listings** before starting a new import.
   You can change it later too, but once it has imported activities that takes more steps.
   Settings blocks listing changes while an import is unfinished. The page lists the import's steps,
   the one it's on and how long it has run. When the check screen says it will wait for
   Wealthfolio's holdings, it waits up to two minutes for them to match the statement before it
   saves the import in the account’s import history. After 30 seconds of that wait,
   the page says that it's taking a while. Large drops are checked off the page's thread: you can cancel the check before adding other files.
6. **If an import doesn't finish**, drop the same files again: it finishes what's missing. If
   Wealthfolio didn't answer, it waits ten minutes first, and says how long is left.
7. **Starting over.** To import everything again with the same listings, delete the account in
   Wealthfolio, which deletes everything in it, then add its files again from inception. The add-on asks which account to use and keeps your
   confirmed listings. To clear those too, open **Start over** at the end of Settings and press **Start over…**. It names the accounts that
   still have this add-on's activities, to delete in Wealthfolio first (the accounts, or just those activities: deleting an activity also
   deletes any linked to it, even in other accounts). Then it clears the import history of the accounts Wealthfolio lists and every confirmed listing.
   It deletes no account or activity.
8. **Forgetting one account** (a restated period, or an imported activity changed in Wealthfolio): delete the
   account's activities from this add-on in Wealthfolio, press **Forget this account…** under
   Settings on the add-on's page and confirm, then use **Clear all** and add files from the account's inception. An
   unfinished import that sent nothing can be released there too.

### Confirmed listings

Under **Settings → Confirmed listings**, the table shows Ticker, Name, Exchange and ISIN. The
icon before the ticker means **Imported, so locked**, **Can change** or **Check archived accounts**.
Click it, whichever it is, to pick another listing. For a listing with imported activities, or while archived accounts may
hold some, the card says what steps that takes.
An unfinished import or Forget blocks changes. If its tooltip says **Not checked yet**, the icon
checks the listing directly before the card opens. Opening the card moves focus into it; Close or a
refusal of the initial opening check returns focus to that row’s icon when it is visible and
enabled. Otherwise, focus goes to a notice already above the table (including a refusal), the
row’s detail notice if visible and not filtered out, or the Confirmed listings table. A refusal
when confirming stays on the card; Close still returns focus. A pending focus move is
cancelled when you focus another control outside that row's card (for example
its icon), or leave the add-on. Clicking plain text that leaves focus on the page itself,
such as the Settings heading, doesn't cancel it.

Click a heading to sort ascending, descending, then back to ticker order (ISIN breaks ties). The
**▾** beside each heading opens search, checkboxes with counts, **Select all** (search results when
searching) and **Clear filter**.
The Ticker menu also sorts and filters by status; the Ticker header shows Status while that sort is active. Filters combine across columns and show removable
chips and **N of M listings**; **Clear all filters** resets them. An open listing card stays
visible. What a change came to, including a reason it cannot open, stays visible even when a filter
hides its row. Sort and filters stay through Refresh but reset when you leave the page. A
selected value that disappears stays checked with count zero until cleared; Select all includes it.
Deselecting the last value keeps the filter even when no listings remain. A refusal stays if its
listing is missing, but clears if a different listing returns for that ISIN.

Before changing a listing with no recorded asset, unarchive any account that holds PMS trades, including after reinstalling the add-on. Wealthfolio hides archived accounts' activities from the add-on.

If you imported on the wrong listing:

1. Under **Settings → Confirmed listings**, click the icon before the ticker,
   pick the correct listing and select **Continue**. A listing with a saved asset takes these
   steps while any account is archived, too.
2. If the guide lists archived accounts, unarchive those holding PMS trades in Wealthfolio and
   select **Check again**. Continue once the list is empty or you can confirm that none of the
   accounts still listed holds PMS trades.
3. **Deleting an activity also deletes any activities linked to it, even in other accounts. Leave
   alone any group containing an activity you want to keep.** In Wealthfolio, open **Activities**,
   use the **Account** filter for each affected account, and enter **Edit mode**. Select only this
   add-on's imported activities, then choose **Delete** and **Save**. Leave activities you entered
   separately unselected and unlinked so they stay. Edits and notes on imported activities go
   with them.
4. Return to the guide and select **Check again**. When no imports remain, choose
   **Forget and switch listing**, or **Switch listing** if there is no saved PMS history to forget.
   Manual entries and other imports block re-import into an account whose PMS history was forgotten.
   Move them to another Wealthfolio account before re-importing.
5. Re-import from inception for the accounts whose saved PMS history was forgotten. Accounts
   that only received moved trades have no PMS history to forget or re-import.

If the guide closes, click the icon again while the old trades remain. For affected
accounts marked as having saved PMS history, use **Forget this account…** after deleting their
imports, then click the icon again. Resolve any unfinished import before changing the listing. If finishing or releasing it
fails after you delete the add-on's activities, use **Forget this account…** after any required wait.

Use **Refresh** at the top right of Confirmed listings. The **ⓘ** beside it explains:
“Reloads Settings from Wealthfolio: your accounts, the saved listings, and whether each has
imported activities.” Press it after deleting activities or editing Market data in Wealthfolio.

If only the prices are wrong, open it in Wealthfolio and choose **Edit → Market data →
Symbol mapping**. A configured price symbol appears under the name, with its provider. Keep **Automatic updates** on
to see Symbol mapping, and keep the contract multiplier at **1**. Leave the exchange, currency and
instrument type as they are. Changing these settings can block imports that use that security.

As a last resort, uninstalling the add-on deletes its saved data from that Wealthfolio's database
(the server's, on the web version), including every listing, account choice and import history.
Wealthfolio 3.14.0 does this as a best effort: if the deletion fails, the uninstall still finishes,
and the deletion isn't passed on to other Wealthfolio installs synced with it. The imported
activities stay in Wealthfolio. Installing over the existing add-on with **Install from File**
upgrades it and keeps its saved data.

### Privacy

Wealthfolio's ticker search can send ISINs, printed security names, NSE symbols and BSE scrip codes
from the exchange table, canonical or provider-form symbols returned by earlier market-data
searches, and queries you type to market-data providers. Automatic follow-ups exclude existing
assets' stored symbols.

### Refresh the listing table

Save the equity and ETF CSVs from [NSE Securities available for trading](https://www.nseindia.com/market-data/securities-available-for-trading)
as `EQUITY_L.csv` and `eq_etfseclist.csv`. From [BSE List of Scrips](https://www.bseindia.com/corporates/List_Scrips.html),
export Equity T+1 and MF/ETF with Active selected as `bse-Equity.csv` and `bse-MF.csv`.
Put all four files in `/var/tmp/pms-isin-lists/` and run `node scripts/refresh-listings.mjs --as-of YYYY-MM-DD` with the date you downloaded the lists.
The script also accepts four explicit paths in that order. It includes NSE equity series EQ, BE and BZ.
Dedicated NSE SME series such as SM and ST are outside this table. The BSE fund export contributes
ETFs identified by the NSE ETF list or by their name or security ID. Rebuild the add-on after refreshing.

## Development

```sh
pnpm install
pnpm lint       # type-check
pnpm test       # node --test: the unit and interaction tests, the browser test, then the change sweep
                # (pnpm test:unit, which is test:core, test:proof (the launcher matrix in
                # test:proof:launch, then test:proof:rest) and test:host, itself test:host:replay,
                # the crash and stateful replays, then test:host:rest; pnpm test:browser, every
                # fixture scenario through the page in headless Chromium, skipped without it; and
                # pnpm test:sweep, three scripts each under two minutes: test:sweep:first, :next
                # and :rest). CI runs these side by side, with the browser tests dealt out by
                # PMS_BROWSER_PART (1/3, 2/3, 3/3)
pnpm bundle     # build dist/wealthfolio-pms-importer-<version>.zip and check it
pnpm changelog  # refresh CHANGELOG.md's generated lists (see Releasing)
```

Node's version is in [`.node-version`](.node-version) and pnpm's in `package.json`'s `packageManager`.

`pnpm spike` runs the Wealthfolio behaviour checks of [docs/spike-results.md](docs/spike-results.md)
against a throwaway Wealthfolio server in Docker, and exits non-zero unless every required check
passes. It needs:

- a Git checkout of this repo;
- Docker, with the local daemon (it refuses a remote `DOCKER_HOST` or context);
- Node, at the version in `.node-version`;
- Chromium for playwright-core: `pnpm exec playwright-core install chromium`;
- a free local port: 18088, or set `PMS_SPIKE_PORT`.

It writes only under a new `/var/tmp/pms-spike-XXXXXX` folder and removes its container when it
ends. It must run in a Git checkout: it fails if `git status`, the tracked diff, or Vite's default
output folders differ after the run (edits inside a file that was already untracked aren't seen).

`pnpm spike --keep` leaves the container running after a run that passed, so you can open
Wealthfolio at the address it prints. It prints the command that stops it, which also removes the
container:

```sh
docker --host unix:///var/run/docker.sock stop <container ID>
```

(with the Docker endpoint and container ID from the spike's output). A run that fails always
removes its container. Each container is capped at 2 GB of memory, swap included.

`pnpm realhost` is the real-host test of spec §11, with the same needs and guards: on one throwaway
server it imports fixture drops through the built add-on's own page and compares Wealthfolio's stored
lots, disposals, cash and holdings with the core's replay; on a second it runs a probe built from the
add-on's host layer, which times a full first drop from its submitted mark to `import`'s resolution,
checks that no row of that submission lands later, and checks the other items of §11's list it can
show on the web build. It writes under a new `/var/tmp/pms-realhost-XXXXXX` and removes both
containers. Not in CI.

`PMS_PROOF_DIR=/absolute/path/to/drops pnpm proof` runs the private proof with the same Docker,
Chromium and port requirements, reading one drop per immediate subfolder in name order.
Each subfolder must contain 1–12 CSVs and at most one file per report kind. Files within the size
limit must have unique bytes. Oversized files are refused based on size alone.
It evaluates and imports through the fake host, repeats the drops on one throwaway server,
and prints the mode-0700 run folder under `/var/tmp` containing counts, verdicts and the add-on build. Set
`PMS_PROOF_DEBUG_CONSOLE=1` to save matching console messages and their value locations in a
mode-0600 `console-matches.json` in that folder. This opt-in file holds private values for local
diagnosis only. Proof stdout still reports only the match count. The private numeric scan covers
the trimmed cell, plain and grouped decimals (Indian and western), the two-decimal rounded form,
omitted leading zeros before the decimal point, exact scientific notation, and a negative value's
unsigned forms. For finite values in range it also checks JavaScript's `String`, `toFixed(2)`, and
`Intl.NumberFormat` in `en-IN` and `en-US` with default and two-decimal formatting. Scientific
forms include upper- and lowercase exponent markers and a leading plus for positive values.
Exact plain, grouped and rounded decimal forms are skipped when the decimal point position
relative to the normalized coefficient is outside −1,024 through 1,024, or the coefficient
has more than 2,048 digits. Exact scientific forms and applicable Number/Intl forms are
still generated.
A form counts when it has at least four characters, no digit touches it (trailing fraction zeros
aside) and it isn't part of a dotted run like a version number. Shorter forms would match
Wealthfolio's own counters. The forms listed here are the full numeric scan contract.
The private proof supports rootful Linux Docker only. It requires GNU coreutils `env -S` for its
launcher and `ip` to verify the route to its Docker bridge. It uses the pinned image and refuses
a nonempty `PMS_SPIKE_IMAGE`.
The bridge can still reach services on the host, and the route can change between a check and its
connection. Eliminating both limits requires a Docker-mediated relay into the container, which
the pinned image may not support. Empty drop folders fail with `empty-drop`. Drops over Playwright's
50 MiB aggregate upload limit are unsupported.
The run prints its results folder at startup. After a hard stop such as SIGKILL, OOM, or power
loss, look for `docker-recovery.json` in that folder. You can list candidate records with
`ls -l /var/tmp/pms-proof-*/docker-recovery.json`. Timestamps only narrow the search. Before
following the recovery steps below, match the record to the folder printed at startup or to
a container name known from that run's output. If you cannot establish a run-specific match,
cleanup is unconfirmed. Results folders use `/var/tmp/pms-proof-*`. Build folders use
`/var/tmp/pms-proof-build-*` and contain no recovery record.

The private server requires login with a generated password kept in memory. When Docker cleanup
fails, the stderr notice reports the Docker engine's `daemonId` and recovery information.

- With `details`, read `docker-recovery.json` in the printed run folder and start with its `dockerHost`.
- With identifiers only, try the startup `DOCKER_HOST`, local endpoints from `docker context ls`,
  and any other known local sockets.

Resolve the socket path with `realpath` and use `unix://<resolved path>` as `<endpoint>` in
every command. Before removal, verify that `docker -H <endpoint> info --format '{{.ID}}'`
exits 0 and prints the recorded `daemonId`.

If multiple daemons report the same ID or the engine state may have been cloned, the ID alone
doesn't identify the original. First identify it independently, for example by the Docker service
that started the run and the data-root directory it uses (`docker -H <endpoint> info --format
'{{.DockerRootDir}}'`). Then run the whole sequence on that verified endpoint, from the first ID
check through both removal commands, both absence checks and the final ID check.

- Run `docker -H <endpoint> rm --force <containerId>` (use `<containerName>` if no ID is available).
- Run `docker -H <endpoint> network rm <networkName>`.
- Confirm that `docker -H <endpoint> ps -a --filter id=<containerId> --quiet` and
  `docker -H <endpoint> network ls --filter name=^<networkName>$ --quiet` both exit 0 with empty output.
  If no container ID is available, check by its exact name with `--filter name=^/<containerName>$`.

Repeat the ID check after both absence checks. Cleanup is unconfirmed if either ID check fails,
the ID or resolved path changes between commands, or no reachable endpoint reports the ID.
Until cleanup is confirmed, the container may still hold the portfolio in tmpfs. An unknown create outcome can follow a timeout, a lost daemon response, or a hard stop.
Keep the recovery record until the create has settled, then repeat the recovery checks on the
verified daemon by resource name and, for the container, by the label `pms-realhost=<nonce>`
using the suffix of the recorded container name. If daemon-side completion cannot be established,
keep the record and treat cleanup as unconfirmed even if the listings are empty. Process exit or an unbound relay does not prove removal.
The proof captures console output and attempts private server teardown before scanning that output.
If `chromium.launch()` rejects, the proof keeps its build folder.
Before removing any leftover `/var/tmp/pms-proof-build-*` folder, check that no Chromium process
still uses it. Results report retained scratch as `phaseB.scratch: "retained"`. If removal
continues to fail after the pre-scan retry, the server may remain running until recovery.
The proof then rewrites the recovery record as `unconfirmed` and prints the `docker-recovery`
notice before console scoring starts. If that rewrite fails, the record may still say `pending`;
the notice then carries the engine ID and the container and network names itself, and, if removal
remains unconfirmed, the final cleanup retries the rewrite.

The proof trusts the root-owned Docker socket to serve the same daemon throughout the run and
recovery. Engine-ID checks catch accidental changes, such as a different context, a repointed
symlink, or another daemon, but cannot detect a deliberate rebind by someone with root access.
A daemon change can still occur between the identity check and a create command. During cleanup,
a socket rebound for removal and absence checks and restored before the final ID probe can leave
the original container running even when both ID checks match. A suspected rebind leaves
cleanup unconfirmed. Independently verify the original daemon, then repeat the full recovery
sequence on that daemon. If the rebind could have happened while the run was creating its network
or container, also check the recorded identifiers on every independently verified daemon that may
have received a create command, and remove anything found there.

The relay accepts loopback connections from the proof's Linux UID. Other local users can reach
the bridge address directly, where readiness, login and frontend files are public and portfolio
data requires authentication. Direct login attempts can exhaust the login rate limit and fail the run.

`pnpm bombadil` runs [Bombadil](https://github.com/antithesishq/bombadil)'s UI properties
(`tests/bombadil/spec.ts`) on the browser test's harness, made-up fixtures only, in Playwright's
Chromium or the Chrome that `CHROME` names, for three minutes by default (`--time-limit 10m` for
longer). Bombadil is a dev dependency; its npm package carries prebuilt native binaries (Linux x64 and arm64, macOS arm64), so it doesn't
run on Windows. `pnpm test:browser` checks the same properties after every check screen. GitHub runs
Bombadil for three minutes on each pull request and ten on `main` every night. That check isn't required:
it explores at random, so what it finds needn't come from the pull request.

## Contributing

Pull requests are squash-merged, so a pull request's title becomes its commit on `main`. Titles must
be [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/), and the PR title check
(`.github/workflows/pr-title.yml`) fails on any other title:

```text
type(scope): summary
type(scope)!: summary      a breaking change: users must do something when they update
```

The type is one of `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `build`, `ci`, `chore` and
`revert`. The scope is optional: `/`-separated parts of lowercase letters, digits, `.`, `_` and `-`,
optionally starting with `@`, such as `import`, `deps`, `.github`, `parser/csv` or `@scope/pkg`. To
revert a pull request, rename GitHub's `Revert "…"` title to `revert: <the reverted title>`.
Commits on branches use the same format.

`feat` and `fix` titles go into the release notes as written, under Improvements and Fixes, so write
them for the add-on's users: `feat(import): read holdings reports`, not `feat: add HoldingsParser`.
Other types aren't listed there. Upgrading lists every breaking change, whatever its type: a `!`
in the title, or a `BREAKING CHANGE: <what to do>` (or `BREAKING-CHANGE:`) footer in the squash
commit's message. Each footer becomes an item; a `!` without a footer uses the summary. A summary
can't start with ```` ``` ```` or `~~~`, or contain a backslash before a backtick or a tab.

In titles and breaking-change footers, write a link as a plain URL (`https://...`) or as
`[text](https://...)`, without angle brackets: `<https://...>`, `[text](<https://...>)` and raw HTML
show as text in the release notes.

The check runs the pull request's own copy of its workflow and script, so in a pull request from an
outside contributor that touches `.github/`, `scripts/check-pr-title.mjs` or `.node-version`, read
those changes before trusting the check.

The **Workflow lint** check (`.github/workflows/arbitre.yml`) runs
[arbitre](https://github.com/jdx/arbitre) on the workflows with its default rules, offline, and
annotates the pull request with what it finds. Any finding fails the check, and the check is
required on `main` (in its branch ruleset). To run it before pushing, install arbitre and run
`arbitre --strict-exit` at the repository's root.

## Releasing

Each release's section in [CHANGELOG.md](CHANGELOG.md) is its release notes, in the style of
[Wealthfolio's](https://github.com/wealthfolio/wealthfolio/releases): a one-line summary, then
Highlights, Upgrading, Improvements and Fixes, each item ending with its pull requests' numbers.

- **By hand:** the summary, **Highlights** (the changes most users will notice) and **Upgrading**
  (what users must do or know when they update), each item like
  `- **Short title.** What changed, for users. (#12)`. Write them under `## [Unreleased]`, above the
  marker lines, in the pull request that makes the change or when preparing the release.
- **Generated:** the lines between each `<!-- begin generated: … -->` and `<!-- end generated: … -->`
  pair, each pair under its own heading. `pnpm changelog` rewrites them with
  [git-cliff](https://git-cliff.org) (configured in [cliff.toml](cliff.toml)) and touches nothing
  else. It's safe to run any number of times.

Release sections (`## [Unreleased]` and `## [X.Y.Z] - YYYY-MM-DD`) have a restricted format, which
`pnpm changelog`, its `--check` and the release notes all enforce, naming the line that breaks it:

- The only headings are `### Highlights`, `### Upgrading`, `### Improvements` and `### Fixes`, written
  exactly so, at the start of the line, each at most once and in that order. Put other text in a
  list item or a code block.
- Everything else (the summary, list items, blank lines, link definitions) is kept as it is.

And everywhere in CHANGELOG.md outside fenced code blocks, above the first release section too:

- Line endings are LF; a CR anywhere is refused. There are no tabs, and no backslash before a
  backtick.
- A heading that looks like a release heading (`#`s, `[`, then `Unreleased` or a version) must be
  exactly `## [Unreleased]` or `## [X.Y.Z] - YYYY-MM-DD`, at the start of the line.
- The only HTML comments are the marker lines, each alone on its line in a release section.
  `<!--` and `-->` inside a code span (`` `...` ``) are text.
- No line is only `=`, or only `-`: it would turn the line above into a heading, or
  draw a rule.
- Code blocks are fenced with ```` ``` ```` or `~~~`, and both fences start the line: never
  indented, and never inside a list item, so put a code example after the list. The closing fence
  is the same character, at least as long, with nothing after it. Inside, anything goes, except a
  line indented by one to three spaces and then a closing fence for the block, where GitHub may
  end it.

In generated items, a tab is a space, or `\t` inside a code span. Every `<` and `>` outside code
spans is written as `&lt;` and `&gt;`, so a title can't open a comment or tag; links are left as
they are. An item whose text would start a block (a fence, `#`, a list marker, or a line of `=` or
`-`) gets its first character escaped. Generated text with a backslash before a backtick is
refused.

`pnpm changelog` lists `main`'s commits since the previous release. That's the nearest commit on
`main`'s first-parent history with a `v1.2.3` tag (pre-release tags and tags in
`.release-abandoned` don't count). The release that CHANGELOG.md's next version section names must
be tagged on that same commit; if the commit has several release tags with sections, the highest
version is the one the messages name. The list stops where your branch leaves `origin/main`
(`git merge-base HEAD origin/main`), because your branch's own commits reach `main` as a single
squash commit titled by the pull request. So fetch first: `git fetch origin --tags`.

To release version 1.2.0:

1. `git fetch origin --tags`, then on a branch from `origin/main`, run `pnpm changelog` and write
   the summary, Highlights and Upgrading from the generated lists.
2. Rename `## [Unreleased]` to `## [1.2.0] - YYYY-MM-DD`, set the version in `manifest.json` and
   `package.json`, and open a `chore(release): 1.2.0` pull request. If another `feat` or `fix` pull
   request merges first, update the branch with `main` and run `pnpm changelog 1.2.0` to refresh
   the section's lists.
3. Once it's merged, check out its commit on `main`, tag it locally, and push the tag only if both
   checks pass:

   ```sh
   git fetch origin --tags &&
     git switch --detach <the release commit> &&
     git tag v1.2.0 &&
     node scripts/release-notes.mjs v1.2.0 > /dev/null &&
     pnpm changelog --check v1.2.0 &&
     git push origin v1.2.0
   ```

   If a check fails, delete the local tag (`git tag -d v1.2.0`), fix the changelog in a pull request
   and tag again.

The release workflow runs the same checks and refuses the tag if either fails. `pnpm changelog --check
v1.2.0` renders the lists for the commits after the previous release up to `v1.2.0` and fails
unless each generated list in `[1.2.0]` matches exactly, so a list that's out of date or edited by
hand stops the release. Pushed tags can't be moved, so a refused tag means releasing under a new
version: check before pushing.

Don't push the next release's tag until the previous tag's release workflow has finished: either
it published the release, or it failed and the tag is listed in `.release-abandoned` on `main`.
`pnpm changelog --check` treats an earlier release tag as shipped, so a tag whose release then
fails would leave its changes out of the next release's lists.

If a pushed tag is refused (or is otherwise never released), release its changes under the next
version, in a pull request:

1. If the tag has a GitHub release (a draft included), delete it first:
   `gh release delete v1.2.0 --yes` (this keeps the tag). Confirm it's gone with
   `gh release view v1.2.0`, which should say the release isn't found.
2. Add the tag to `.release-abandoned`, one per line with a `#` comment saying why
   (`v1.2.0  # refused: the lists were out of date`). The changelog then skips it when it looks for
   the previous release, `--check` refuses it, and the release workflow refuses to publish it, even
   in a re-run: just before publishing, it reads `.release-abandoned` from `main` as it is then.
   That check also refuses to publish any new tag while a tag listed there still has a release.
3. Rename the section to the new version (`## [1.2.1] - YYYY-MM-DD`), set that version in
   `manifest.json` and `package.json`, and run `pnpm changelog 1.2.1`: its lists cover everything
   since the last real release, the abandoned tag's changes included.
4. Confirm again that the abandoned tag has no release (`gh release view v1.2.0`), then tag and
   check the merged commit as in step 3 above.

After the release, the next `pnpm changelog` adds a new `## [Unreleased]` section. To leave a
commit out of the generated lists (a `feat` reverted before the release, say), add its full SHA to
`.cliffignore`, with a `#` comment saying why.

## Release setup

Releases are published by `.github/workflows/release.yml` when a `v*` tag is pushed on `main`. The
workflow checks the tag before and after publishing, but the tags themselves should also be
protected by a repository ruleset on `refs/tags/v*`: no updates, no deletions, and creation
restricted to maintainers. That's a repository setting, not something in this repository's files.

If the release job fails after publishing, its error says which case it is. In each case, look at
the release on GitHub and at the commit the tag names
(`gh api repos/<owner>/<repo>/commits/refs/tags/<tag> --jq .sha`, which resolves annotated tags to
their commit, as the workflow does):

- **"the release was deleted"** or **"the release couldn't be confirmed deleted"**: the published
  release didn't match the built commit. If the release still exists, delete it with
  `gh release delete <tag> --yes` (this keeps the tag).
- **"Couldn't read back … the release was left in place"**: GitHub couldn't be read. First check
  `.release-abandoned` on `main`: if the tag is listed there, delete the release as above. Otherwise,
  if the release's tag is the expected one and the tag names the commit the job built, keep the
  release, and delete it if not.
- **"After publishing, … is in .release-abandoned on main"**: the tag was abandoned while the job
  ran, so the release was deleted, as above.
- **"Couldn't read or check .release-abandoned on main after publishing"**: if the tag is listed in
  `.release-abandoned` on `main`, delete the release as above; otherwise keep it.

Then, with no release left for that version:

- if the tag is listed in `.release-abandoned` on `main`, it's abandoned for good: never re-run its
  workflow or push it again. Confirm it has no release left (`gh release view <tag>` says it isn't
  found), then release its changes under a new version as in "Releasing": bump the version, refresh
  its section with `pnpm changelog <new version>`, and tag the new version;
- if the tag names the right commit and isn't listed, re-run the failed workflow run from the
  Actions tab (a re-run reads `.release-abandoned` on `main` just before publishing, and again
  after, and stops if the tag is listed there);
- if it names another commit, protected tags can't be moved, so abandon the tag and release under
  the next version (see "Releasing").

Two more repository settings keep `main`'s commits Conventional Commits:

- Pull requests are squash-merged with **Default commit message** set to **Pull request title**
  (Settings → General → Pull Requests). With the default, a pull request with one commit is
  squash-merged under that commit's title, not the pull request's.
- The **PR title** check is required on `main` (in its branch ruleset).

Renovate titles its pull requests `chore(deps): …` (`semanticCommits` in `renovate.json`), so they
pass the check and stay out of the release notes.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE).
