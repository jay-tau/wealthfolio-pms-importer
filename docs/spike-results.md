# Step 1 spike: Wealthfolio behaviour on a real host

Plan step 1 lists behaviours the spec takes from Wealthfolio v3.13.1's source. This historical report
checks each of them on that running release. `pnpm spike` now runs the same checks against the
pinned 3.14.0 image, where all 15 required checks also pass. All values are made up.

Repeat it with `pnpm spike` (prerequisites in the README; a run takes about a minute). The script is
[`spike/run.mjs`](../spike/run.mjs), its guards are in [`spike/safety.mjs`](../spike/safety.mjs), the
add-on it installs is [`spike/addon.tsx`](../spike/addon.tsx), and the checks are in
[`spike/checks.mjs`](../spike/checks.mjs). Each required check is a set of assertions: PASS when all
of them hold, FAIL or ERROR otherwise, and `pnpm spike` exits non-zero unless every required check
is PASS. Observations are recorded as OBSERVED; nothing depends on them. The run recorded here
passed all 15 required checks on Node 26.14.0, and left the checkout unchanged.
[`tests/spike-checks.test.mjs`](../tests/spike-checks.test.mjs) replays a recorded run through the
checks and tampers with it, so each check is shown to fail when Wealthfolio behaves otherwise.

## Host

The host for this recorded run was the official Docker image `wealthfolio/wealthfolio:3.13.1`, pinned by digest
`sha256:a51bf08440ec3c517b728e4d5a7d9134cc564e1749eec45bd4f0b7f39573336e` (its multi-platform
index). Its labels say version v3.13.1, revision `e9410048b7291e4c308cf2cceeb66e6570a90f75`, and
`/api/v1/app/info` reports 3.13.1. Each run prints the image and writes it into its `results.json`.
It's Wealthfolio's server and its web frontend.

- **Why this host.** It was the released 3.13.1 build at the time, so there was nothing to compile. Building the
  server from source would be a long, memory-heavy cargo build on this laptop. The image runs the
  same Rust core as the desktop app: the import service, lot engine, valuations and database
  migrations. It also runs the same frontend add-on runtime, including the bridge that guards
  permissions and adds the `addon:<id>:` prefix (`type-bridge.ts`). The only difference from the
  desktop app is transport. The desktop app uses Tauri IPC and Tauri events; the web app uses HTTP
  and a server-sent event stream (`/api/v1/events/stream`). So item 6 shows the event reaching an
  add-on in the web app. The desktop app's event path wasn't run.
- **Throwaway run.** Each run creates a new run folder, `/var/tmp/pms-spike-XXXXXX`. Everything the
  run writes goes there: the spike add-on's Vite build (its config loaded in memory with
  `--configLoader runner`, and Vite's cache), its package, the server's data (bind-mounted with
  `--mount type=bind`, so a missing folder fails instead of being created), Chromium's profile and
  every temporary file (`TMPDIR` points into it). The folder stays, for inspection. The run fails if
  the checkout changed: it compares `git status`, `git diff` and Vite's default folders
  (`node_modules/.vite-temp`, `node_modules/.vite`) before and after.
- **Safety.** The script refuses a `DOCKER_HOST` or Docker context that isn't a local `unix://`
  socket, a port outside 1024–65535 or one of 1719, 1720 and 1723, and a port something already
  listens on. It resolves the Docker endpoint once at startup and passes it to every docker command,
  cleanup included, with `--host` and `DOCKER_HOST`. It creates the container (labelled with a
  per-run nonce), records its ID, and only then starts it, on `127.0.0.1` only, with auth off, a
  random secret key and every proxy variable (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`,
  `FTP_PROXY`, upper and lower case) set empty, which it checks with `docker inspect`. Its requests
  to the server refuse redirects. Before its first write it checks that `docker port` shows the
  container publishing the chosen port, that `/api/v1/app/info` echoes the nonce the run passed in
  `WF_LOGS_DIR` (so the listener is this container), and that the server wrote `profiles.json` into
  the run's data folder. It reads `profiles.json` and opens the database only as regular files, not
  links, whose real paths are inside the run's data folder; the database's `-wal` and `-shm`, beside
  the path actually opened, must be too. It reads the profile ID only as a single folder name. It
  removes the container (`docker rm --force`) when the run ends, fails, or gets SIGINT or SIGTERM,
  even if closing Chromium fails; interrupted while `docker create` runs, it finds the container by
  its label. If removal fails it prints the command to run. `--keep` leaves the server running after
  a run that passed (README).
- **Setup.** The script sets the base currency to INR and the timezone to Asia/Kolkata, marks
  onboarding done, and installs the spike add-on through `POST /api/v1/addons/install-zip`.
- **The add-on.** The spike's zip uses the real `manifest.json`: id `pms-importer`, with exactly the
  permissions of spec §12. Only its bundle is the spike's. The script opens `/addons/pms-importer`
  in headless Chromium through playwright-core. That page makes every call through `ctx.api` and
  prints what it saw as JSON. The script then reads the profile's database
  (`profiles/<id>/app.db`) read-only for the stored activities, lots, disposals and daily valuations,
  and the server's single-holding read (`GET /api/v1/holdings/item`, behind the SDK's
  `portfolio.getHolding`) for item 12.
- **Made-up data.** One SECURITIES account in INR and one made-up listing, `SPKA` on XNSE with manual
  pricing, so no quotes are fetched.
  - 16/11: a 10,000 deposit; BUY 7 × 100.0633 with amount 700.4458 (0.0027 over the product,
    700.4431); two FEEs; a CREDIT with subtype REFUND that also carries add-on metadata.
  - 17/11: BUY 5 @ 200, SELL 9 × 109.9341 with amount 989.4096 (0.0027 over the product, 989.4069)
    and BUY 5 @ 300, sent in that order but timed 09:00:02, 09:00:03 and 09:00:01; then a CREDIT with
    subtype FEE_REFUND.
  - 18–21/11: CREDITs that test the external flag.

The source behaviour behind the spec was first read from a local clone of Wealthfolio's `main`
branch, which is later than v3.13.1. For example, it has a migration that changes how activities
with the *same* timestamp are ordered, which 3.13.1 doesn't have. The add-on gives every activity
its own timestamp (spec §3.7), so that doesn't matter here, and this spike tests the released
3.13.1 image itself. The current spike default is v3.14.0; future source reading should use that tag.

## Results

| # | Behaviour (each asserted) | Result |
| --- | --- | --- |
| 1 | The amount sent is stored as given and drives lot cost and SELL proceeds, even when it differs from quantity × unit price by under half a paisa | PASS |
| 2 | Same-day order by time | PASS |
| 3 | Rounding CREDIT: REFUND and FEE_REFUND with `isExternal` false, absent and true | PASS (all six internal unless flagged external) |
| 4 | A FEE drops its symbol | PASS |
| 5 | Record IDs and metadata at `checkImport`, `import` and `getAll` | PASS |
| 6 | `onUpdateComplete` fires after an import that inserts rows | PASS |
| 6b | A duplicate-only import succeeds with nothing imported | PASS |
| 7 | An empty import resolves with `success: false` and stores nothing | PASS (it doesn't throw; same activity IDs before and after) |
| 8 | Default `meta.accounting` is FIFO, generic, account-scoped | PASS (written out in full, never absent, for new accounts) |
| 9 | The `accounts.create` payload | PASS |
| 10 | SDK names of every permission in spec §12, and the permission guard | PASS |
| 11 | Holdings after the import: cash, quantity, cost basis | PASS |
| 12 | What an add-on could read of lots and disposals | PASS (open lots only, through the undeclared `getHolding`) |
| 13 | Ticker search returns the existing listing's canonical fields | PASS |
| 14 | Dates and decimals: unset timezone, UTC dates, numbers from `checkImport`, exact strings imported | PASS |

Observations: no event followed the duplicate-only import within 5 s; the host image as above.

### Evidence

1. The BUY of 7 × 100.0633 (= 700.4431) was sent with amount `700.4458`, 0.0027 over the product.
   `getAll` and the database both hold `700.4458`, and the row isn't flagged for review. Its lot has
   `original_cost_basis` 700.44579999999999999999999997 and `cost_per_unit`
   100.06368571428571428571428571: the sent amount ÷ 7, at Wealthfolio's 28 decimal places, not
   100.0633. The SELL of 9 × 109.9341 (= 989.4069) was sent with `989.4096`, stored as sent, and
   produced disposals of 7 for 769.5408 (cost 700.4458) and 2 for 219.8688 (cost 600). The proceeds
   total 989.4096 exactly: each disposal's share of the sent amount, prorated by quantity.
2. The rows were sent in the order BUY 5 @ 200 (09:00:02), SELL 9 (09:00:03), BUY 5 @ 300
   (09:00:01). The SELL relieved 7 from the 16/11 lot and 2 from the **300** lot, the one that's first
   by time. The holding is 8 shares with cost basis 1,900; by the order sent it would be 2,100.
3. `checkImport` returned all six CREDITs valid, with no errors or warnings and the subtype and
   `isExternal` sent, and `import` stored them POSTED with that subtype. Each day's net contribution
   comes from the `daily_account_valuation` table.

   | Subtype | `isExternal` sent | Stored metadata (`getAll` and database) | Net contribution change |
   | --- | --- | --- | --- |
   | REFUND (with add-on metadata) | false | `{"addons":{"pms-importer":{"roundingDate":"2026-11-16"}},"flow":{"is_external":false}}` | 0 |
   | FEE_REFUND | false | `{"flow":{"is_external":false}}` | 0 |
   | REFUND | absent | `null` | 0 |
   | FEE_REFUND | absent | `null` | 0 |
   | REFUND | true | `{"flow":{"is_external":true}}` | +0.05 (its amount) |
   | FEE_REFUND | true | `{"flow":{"is_external":true}}` | +0.06 (its amount) |

   So in a SECURITIES account both subtypes are internal unless flagged external, and the measure
   does pick up external flows. The engine recognises `REFUND` (`normalize.rs`); `FEE_REFUND` isn't
   an engine subtype, so the engine treats it as a plain CREDIT.
4. A FEE sent with symbol `SPKA` came back from `checkImport` with symbol `""`. It was stored with
   `asset_id` NULL; `getAll` gives `assetId: ""` and `assetSymbol: ""`.
5. `checkImport` and `import` return the 13 record IDs exactly as sent, in order (e.g.
   `ws1:spike-buy-1`), with the add-on's metadata as sent and rows sent without metadata having none.
   `getAll` returns exactly the 13 as `addon:pms-importer:<id as sent>`, matching the database's
   `source_record_id`. The BUY's metadata is `{"addons":{"pms-importer":{…as sent…}}}`. The REFUND
   CREDIT sent with both add-on metadata and `isExternal: false` is stored, in `getAll` and in the
   database, as `{"addons":{"pms-importer":{"roundingDate":"2026-11-16"}},"flow":{"is_external":false}}`:
   `flow` and `addons` are siblings, and both are kept. Rows with neither have `metadata: null`.
   `import`'s `persistedRows` name exactly the 13 activities `getAll` returns.
6. The add-on subscribed first, then created the account. Creating the account fired one
   `onUpdateComplete` on its own; the add-on waited for it, and a quiet second, before importing.
   `import` returned after about 10 ms with `success: true`, 13 imported and 13 persisted rows, and
   `onUpdateComplete` fired once, about 1 s after it was called. The payload was
   `{"event":"portfolio:update-complete","id":13,"payload":null}`, which doesn't name the account.
   No `onUpdateError`.
   - 6b. A second `checkImport` of the same rows marks every one with
     `warnings: {"_duplicate":["Duplicate activity already exists"]}` and `duplicateOfId` = the stored
     activity. `import` of those rows resolves with
     `{"total":13,"imported":0,"skipped":13,"duplicates":13,"assetsCreated":0,"success":true,"errorMessage":null}`
     and no persisted rows. Observed: no event followed within 5 s.
7. `activities.import([])` **resolves** with `summary.success: false`, `imported: 0`, the message
   "Account is required for all activities." and `persistedRows: []`. It doesn't throw. The account's sorted
   activity IDs are the same before and after, and are the 13 imported. Other failures can still
   reject the call (spec §4.1).
8. `accounts.create` stores and returns `meta` as
   `{"accounting":{"costBasisMethod":"FIFO","costBasisProfile":"GENERIC","poolingScope":"ACCOUNT","lotSelectionStrategy":null,"settingsJson":{},"createdAt":"…","updatedAt":"…"}}`.
   All 3 lots and 2 disposals have `cost_basis_method` FIFO.
9. The payload of spec §8 was accepted as written:
   `{ name: "PMS", accountType: "SECURITIES", currency: "INR", trackingMode: "TRANSACTIONS", isDefault: false, isActive: true, isArchived: false }`.
   The returned account has the same fields and a new `id`.
10. Wealthfolio installed the manifest. All nine declared calls worked: `settings.get`,
    `accounts.create`, `accounts.getAll`, `activities.checkImport`, `activities.import`,
    `activities.getAll`, `portfolio.getHoldings`, `assets.getProfile` and `market.searchTicker`.
    Both event subscriptions worked too. The undeclared `activities.create` and
    `portfolio.getHolding` were refused with "Addon 'pms-importer' is not allowed to call …", so the
    guard is per function. The SDK catalogue's names match spec §12. The SDK namespace for
    `market-data` is `ctx.api.market`. `tests/manifest.test.mjs` checks the manifest against the SDK's
    `PERMISSION_CATEGORIES` and against §12.
11. `getHoldings` returns one cash and one security holding. Cash is 7,788.1738 = 10,000 − 700.4458
    − 0.7 − 0.3 + 0.01 − 1,000 + 989.4096 − 1,500 + 0.02 + 0.03 + 0.04 + 0.05 + 0.06, all rows
    included. (The 17/11 valuation, before the 18–21/11 CREDITs, has 7,787.9938.) The security's
    quantity and cost basis are in item 2; its `lots` is `null`.
12. `getHoldings` gives no lots. The SDK's `portfolio.getHolding(accountId, assetId)` (singular) does:
    the server's single-holding read returned the asset's 2 open lots (3 left of the 300 lot at cost
    900, and the 200 lot's 5 at 1,000), equal to the database's open lots. It returns nothing about
    closed lots or disposals, and no SDK call does. The manifest doesn't declare `getHolding`, so the
    add-on can't call it as it stands (item 10).
13. `searchTicker("SPIKE EXAMPLE")` returned one existing result for the manual asset, with
    `canonicalSymbol` `SPKA`, `canonicalExchangeMic` `XNSE` (spec §5), `exchangeMic` `XNSE`,
    `currency` INR, `quoteMode` MANUAL and `existingAssetId` = the BUY's stored asset. Its `symbol` is
    `SPKA.NS`. The check validated only this local (existing) result's canonical fields. Wealthfolio
    also attempts a provider (Yahoo) search for the query; whatever that returned, or failed to
    return, wasn't asserted.
14. On a fresh install, Wealthfolio's timezone setting is `""`, not missing. A row sent as
    `2026-11-16T09:00:01+05:30` comes back from `getAll`, and is stored, as
    `2026-11-16T03:30:01+00:00` (UTC, RFC 3339). `checkImport` returns decimals as JSON numbers
    (`7`, `100.0633`, `700.4458`); `getAll` returns them as strings. The add-on imported
    `checkImport`'s rows with its own decimal strings put back by record ID (spec §4.1); the recorded
    import payload carries all 47 decimal fields as the exact strings sent, and Wealthfolio accepted
    it.

## Changes the spike implies for the spec

None of these change the design; they pin down details. This PR makes them in `docs/spec.md`.

1. **§3.4 and §4.1, the rounding CREDIT subtype.** Use `REFUND`, the subtype the engine recognises,
   with `isExternal: false`. Both `REFUND` and `FEE_REFUND` are accepted, and in a SECURITIES account
   both are internal unless flagged external. `FEE_REFUND` is just an SDK UI label.
2. **§4.1 and §7.1, import results.** The spike shows two specific results, not a general rule:
   `import([])` resolves with `success: false` ("Account is required for all activities."), and a
   duplicate-only import resolves with `success: true` and `imported: 0`. It didn't show which other
   failures resolve and which reject; a failed account lookup, for example, may reject the call. So
   the host layer handles both a rejected `import` and a resolved summary that isn't a full success,
   checking `summary.success`, `summary.imported` and `persistedRows` after every `import`. The
   add-on never sends known rows, and calls nothing when none are new.
3. **§6 C3, `meta.accounting`.** An account created by 3.14.0, through the add-on or the app, never
   has `meta.accounting` absent. It's written in full, with `settingsJson: {}` and its own
   `createdAt`/`updatedAt`. C3 compares only `costBasisMethod` = FIFO, `costBasisProfile` =
   GENERIC, `poolingScope` = ACCOUNT and `lotSelectionStrategy` = null, and ignores the other keys.
   "Absent" still applies to accounts made before this field existed; the recorded spike saw this on 3.13.1.
4. **§4.2, reading back.**
   - `getAll` gives `assetId: ""`, not null, for cash rows.
   - `date` is a UTC RFC 3339 string.
   - Rows with neither add-on metadata nor a flow flag have `metadata: null`.
   - A CREDIT's `metadata.flow` sits beside, not inside, `metadata.addons`.

   The normaliser should treat `""` as no asset.
5. **§4.1, decimals sent to `import`.** `checkImport` returns decimals as JS numbers, which can
   lose digits for large values (e.g. 200000.001 × 10000.0001 = 2000000030.0000001 doesn't survive
   a binary64 round trip). The add-on always puts its own exact decimal strings back into the
   returned rows and never relies on the returned numbers; comparing through JS numbers can't detect
   that loss.
6. **§3.7, timezone unset.** Wealthfolio's setting is `""` when unset, so §3.7 says "UTC if it's
   unset or `""`". The spike didn't test how Wealthfolio assigns activities to days when the
   timezone is `""`; it set Asia/Kolkata first. The step that pins the timezone (step 7) should check
   that on the host.
7. **§6, after import, and §11, real-host test.**
   - `onUpdateComplete` isn't specific to an import or to an account. Creating an account fires one,
     with `payload: null`. The holdings read-back loop of §6 already copes with that.
   - `getHoldings` returns `lots: null`. `getHolding` returns an asset's open lots but isn't
     declared, and nothing in the SDK returns disposals or closed lots. So the release gate
     ("Wealthfolio's stored lots and disposals equal the replay") and the §11 real-host test have to
     read the profile's database, as `spike/run.mjs` does.
8. **Source reference.** Re-read any cited behaviour at the v3.14.0 tag (revision `f6b68c25`), or
   check it with this spike. The recorded run used v3.13.1 (revision `e9410048`).

## Not done

- The desktop (Tauri) app wasn't run. Its import and lot engine are the same Rust crates; only the
  event transport differs (see Host).
- How Wealthfolio assigns activities to days when its timezone is `""` (change 6 above).
- An asserted provider (Yahoo) `searchTicker` result, e.g. for an ISIN. Wealthfolio attempts the
  provider search, but the check looks only at the local result. Checking provider results needs the
  network, and belongs to step 7's listing cards.
