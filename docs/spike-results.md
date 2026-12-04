# Step 1 spike: Wealthfolio behaviour on a real host

Plan step 1 lists behaviours the spec takes from Wealthfolio v3.13.1's source. This report checks
each of them on a running Wealthfolio. All values are made up.

Repeat it with `pnpm spike` (needs Docker; it took about a minute here). The script is
[`spike/run.mjs`](../spike/run.mjs), the add-on it installs is [`spike/addon.tsx`](../spike/addon.tsx),
and the checks are in [`spike/checks.mjs`](../spike/checks.mjs). Each item below is PASS when
Wealthfolio behaves as the spec says and DIFFERS when it doesn't. The run recorded here passed every
item, and three runs gave the same results.

## Host

The host is the official Docker image `wealthfolio/wealthfolio:3.13.1`. Its label says v3.13.1,
revision `e9410048`. It's Wealthfolio's server and its web frontend.

- **Why this host.** It's the released 3.13.1 build, so there's nothing to compile. Building the
  server from source would be a long, memory-heavy cargo build on this laptop. The image runs the
  same Rust core as the desktop app: the import service, lot engine, valuations and database
  migrations. It also runs the same frontend add-on runtime, including the bridge that guards
  permissions and adds the `addon:<id>:` prefix (`type-bridge.ts`). The only difference from the
  desktop app is transport. The desktop app uses Tauri IPC and Tauri events; the web app uses HTTP
  and a server-sent event stream (`/api/v1/events/stream`). So item 6 shows the event reaching an
  add-on in the web app. The desktop app's event path wasn't run.
- **Throwaway profile.** Each run creates a new data directory, `/var/tmp/pms-spike-XXXXXX/data`,
  and a container named `pms-spike-<random>`, published on `127.0.0.1:18088` only. Auth is off and the
  secret key is random. The script sets the base currency to INR and the timezone to Asia/Kolkata,
  and marks onboarding done. Then it installs the spike add-on through `POST /api/v1/addons/install-zip`.
  The container is removed at the end. The data directory stays, for inspection.
- **The add-on.** The spike's zip uses the real `manifest.json`: id `pms-importer`, with exactly the
  permissions of spec §12. Only its bundle is the spike's. The script opens `/addons/pms-importer`
  in headless Chromium through playwright-core. That page makes every call through `ctx.api` and
  prints what it saw as JSON. The script then reads the profile's database
  (`profiles/<id>/app.db`) read-only for the stored activities, lots, disposals and daily valuations.
- **Made-up data.** One SECURITIES account in INR and one made-up listing, `SPKA` on XNSE with manual
  pricing, so no quotes are fetched.
  - 16/11: a 10,000 deposit; BUY 7 × 100.0633 with amount 700.4431; two FEEs; a CREDIT with
    subtype REFUND.
  - 17/11: BUY 5 @ 200, SELL 9 × 109.9341 with amount 989.4069 and BUY 5 @ 300, sent in that order
    but timed 09:00:02, 09:00:03 and 09:00:01; then a CREDIT with subtype FEE_REFUND.
  - 18–21/11: CREDITs that test the external flag.

`/var/tmp/wf-src` isn't exactly v3.13.1. It's a later `main` snapshot (head `ee9e0c2`, 3 Dec 2026). For
example, its migration `2026-12-02-000001_reproject_same_instant_activities` changes how activities
with the *same* timestamp are ordered, and 3.13.1 doesn't have it. The add-on gives every activity its
own timestamp (spec §3.7), so this doesn't matter here. Future source reading should use the
v3.13.1 tag, though.

## Results

| # | Behaviour | Result |
| --- | --- | --- |
| 1 | Explicit unrounded `amount` stored as given; lot unit cost = amount ÷ qty; SELL proceeds = amount | PASS |
| 2 | Same-day order by time | PASS |
| 3 | Rounding CREDIT subtype: accepted and internal | PASS (both subtypes; see below) |
| 4 | FEE drops its symbol | PASS |
| 5 | `getAll` returns prefixed record IDs and wrapped add-on metadata | PASS |
| 6 | `events.portfolio.onUpdateComplete` fires after an import that inserts rows | PASS |
| 7 | An empty import fails | PASS (it resolves with `success: false`; it doesn't throw) |
| 8 | Default `meta.accounting` is FIFO, generic, account-scoped | PASS (but it's written out, never absent, for new accounts) |
| 9 | The `accounts.create` payload | PASS |
| 10 | SDK names of every permission in spec §12 | PASS |

### Evidence

1. The BUY of 7 was sent with amount `700.4431`. `getAll` and the database both hold `700.4431`. Its
   lot has `cost_per_unit` 100.0633 and `original_cost_basis` 700.4431. The SELL of 9 with amount
   `989.4069` produced disposals of 7 for 769.5387 and 2 for 219.8682. Those total 989.4069 exactly:
   each disposal's share of the amount is prorated by quantity, unrounded.
2. The rows were sent in the order BUY 5 @ 200 (09:00:02), SELL 9 (09:00:03), BUY 5 @ 300
   (09:00:01). The SELL relieved 7 from the 16/11 lot and 2 from the **300** lot, the one that's first
   by time. The holding's cost basis is 1,900; by the order sent it would be 2,100.
3. `checkImport` accepted all six CREDITs, with either subtype, and `import` stored them POSTED. Each
   day's net contribution comes from the `daily_account_valuation` table.
   - With `isExternal: false`, both are stored with metadata `{"flow":{"is_external":false}}`, and
     net contribution stays 10,000 on both days.
   - With no flag, both are still internal in a SECURITIES account: REFUND +0.03 and FEE_REFUND +0.04
     change net contribution by 0.
   - The controls, with `isExternal: true`, change it by exactly +0.05 (REFUND) and +0.06
     (FEE_REFUND). So the measure picks up external flows.
   - The engine recognises `REFUND` (`normalize.rs`). `FEE_REFUND` isn't an engine subtype, so the
     engine treats it as a plain CREDIT.
4. A FEE sent with symbol `SPKA` came back from `checkImport` with symbol `""`. It was stored with
   `asset_id` NULL; `getAll` gives `assetId: ""` and `assetSymbol: ""`.
5. All 13 rows from `getAll` have `sourceRecordId` = `addon:pms-importer:<id as sent>`. The BUY's
   metadata is `{"addons":{"pms-importer":{…as sent…}}}`. `checkImport` and `import` return rows with
   the prefix removed and the metadata unwrapped.
6. The add-on subscribed first and then created the account. Creating the account fired one
   `onUpdateComplete` on its own, before any import. The add-on then waited 5 s and imported. `import`
   returned after 12 ms, and `onUpdateComplete` fired once, about 1 s after it was called. The payload
   was `{"event":"portfolio:update-complete","id":13,"payload":null}`, which doesn't name the account.
   No `onUpdateError`. Re-importing the same rows inserted none, and no event followed in the next 5 s.
7. `activities.import([])` **resolves** with `summary.success: false` and the message "Account is
   required for all activities.", and `persistedRows: []`. It doesn't throw.
8. `accounts.create` stores and returns `meta` as
   `{"accounting":{"costBasisMethod":"FIFO","costBasisProfile":"GENERIC","poolingScope":"ACCOUNT","lotSelectionStrategy":null,"settingsJson":{},"createdAt":"…","updatedAt":"…"}}`.
   Every lot and disposal row has `cost_basis_method` FIFO.
9. The payload of spec §8 was accepted as written:
   `{ name: "PMS", accountType: "SECURITIES", currency: "INR", trackingMode: "TRANSACTIONS", isDefault: false, isActive: true, isArchived: false }`.
   The returned account has the same fields and a new `id`.
10. Wealthfolio installed the manifest. All nine declared calls worked: `settings.get`,
    `accounts.create`, `accounts.getAll`, `activities.checkImport`, `activities.import`,
    `activities.getAll`, `portfolio.getHoldings`, `assets.getProfile` and `market.searchTicker`.
    Both event subscriptions worked too. The undeclared `activities.create` was refused with "Addon
    'pms-importer' is not allowed to call activities.create", so the guard is active. The SDK
    catalogue's names match spec §12. The SDK namespace for `market-data` is `ctx.api.market`.
    `tests/manifest.test.mjs` checks the manifest against the SDK's `PERMISSION_CATEGORIES` and against
    §12.

### Other observations

- **Timezone.** On a fresh install, Wealthfolio's timezone setting is `""`, not missing. A row sent as
  `2026-11-16T09:00:01+05:30` comes back from `getAll`, and is stored, as
  `2026-11-16T03:30:01+00:00` (UTC, RFC 3339).
- **Decimals.** `getAll` returns decimals as strings. `checkImport` and `import` return them as JSON
  numbers (`700.4431`). Passing `checkImport`'s rows on to `import` still stored the amounts exactly.
  That works because a JS number prints back exactly for up to 15 significant digits.
- **Duplicates.** A second `checkImport` of the same rows marks each one with
  `warnings: {"_duplicate":["Duplicate activity already exists"]}` and `duplicateOfId`. `import` then
  stores none of them and returns `success: true, duplicates: 13`.
- **Holdings.** `getHoldings` gives quantity, cost basis and cash. Cash was exactly 10,000 − 700.4431 −
  0.7 − 0.3 + 0.01 − 1,000 + 989.4069 − 1,500 + 0.02 = 7,787.9938 (before the external-flag rows). Its
  `lots` is `null`. The SDK has no call that reads disposals.
- **Ticker search.** `searchTicker` returned `canonicalSymbol` and `canonicalExchangeMic` (spec §5) for
  the existing manual asset. It wasn't tried against Yahoo.

## Changes the spike implies for the spec

None of these change the design; they pin down details. The spec is unchanged here, as the brief asked.

1. **§3.4 and §4.1, the rounding CREDIT subtype.** Use `REFUND`, the subtype the engine recognises,
   with `isExternal: false`. Both `REFUND` and `FEE_REFUND` are accepted, and in a SECURITIES account
   both are internal, with or without the flag. `FEE_REFUND` is just an SDK UI label.
2. **§7.1, empty import.** `import([])` resolves with `summary.success: false`; it doesn't reject. The
   host layer must check `summary.success` (and `persistedRows`) after every `import` call, not only
   catch errors.
3. **§6 C3, `meta.accounting`.** An account created by 3.13.1, through the add-on or the app, never
   has `meta.accounting` absent. It's written in full, with `settingsJson: {}` and its own
   `createdAt`/`updatedAt`. C3 should compare only `costBasisMethod` = FIFO, `costBasisProfile` =
   GENERIC, `poolingScope` = ACCOUNT and `lotSelectionStrategy` = null, and ignore the other keys.
   "Absent" still applies to accounts made before this field existed.
4. **§4.2, reading back.**
   - `getAll` gives `assetId: ""`, not null, for cash rows.
   - `date` is a UTC RFC 3339 string.
   - Rows with neither add-on metadata nor a flow flag have `metadata: null`.
   - A CREDIT's `metadata.flow` sits beside, not inside, `metadata.addons`.

   The normaliser should treat `""` as no asset.
5. **§4.1, decimals sent to `import`.** `checkImport` returns decimals as JS numbers. Either send the
   add-on's own decimal strings in the returned rows, or check that each returned number equals the
   planned decimal before sending. Spec amounts are quantity (3 dp) × unit price (4 dp), well inside
   15 significant digits, so they survive as numbers. The check makes that a guarantee rather than an
   assumption.
6. **§3.7, timezone unset.** Wealthfolio's setting is `""` when unset. "Or UTC if unset" should say
   "empty or missing". The spike didn't test how Wealthfolio assigns activities to days when the
   timezone is `""`; it set Asia/Kolkata first. The step that pins the timezone (step 7) should check
   that on the host.
7. **§6, after import, and §11, real-host test.**
   - `onUpdateComplete` isn't specific to an import or to an account. Creating an account fires one,
     with `payload: null`.
   - The holdings read-back loop of §6 already copes with that.
   - The SDK doesn't expose lots or disposals: `getHoldings` returns `lots: null`. So the release gate
     ("Wealthfolio's stored lots and disposals equal the replay") and the §11 real-host test have to
     read the profile's database, as `spike/run.mjs` does.
8. **Source reference.** The spec cites "v3.13.1's source", but the local clone is a later `main`.
   Re-read any cited behaviour at the v3.13.1 tag (revision `e9410048`), or check it with this spike.

## Not done

- The desktop (Tauri) app wasn't run. Its import and lot engine are the same Rust crates; only the
  event transport differs (see Host).
- How Wealthfolio assigns activities to days when its timezone is `""` (change 6 above).
- A real Yahoo `searchTicker` result for an ISIN. That needs the network, and it belongs to step 7's
  listing cards.
