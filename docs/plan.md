# Plan

Each step is one issue and one build session, in order. Each ends with tests passing and a PR.

1. **Scaffold and Wealthfolio spike.** Repo layout, manifest, Vite/TS, lint, `node --test`, CI and
   release workflows modelled on `wealthfolio-cas-importer`, `.gitignore` for `*.db`, `*.sqlite*`,
   `proof*/`. Empty page with a drop zone. README with the scope wording. Spike in a throwaway
   Wealthfolio profile, recorded as a test script: an explicit unrounded `amount` is stored as given and gives lot unit cost =
   amount ÷ qty and SELL proceeds = amount; same-day ordering by time; which rounding CREDIT subtype
   (`REFUND` or `FEE_REFUND`) is internal and accepted; FEE drops its symbol; `getAll` returns
   prefixed record IDs and wrapped add-on metadata; `events.portfolio.onUpdateComplete` fires after an
   import that inserts rows; an empty import fails; default `meta.accounting` is FIFO, generic,
   account-scoped; the `accounts.create` payload; the SDK names of every permission in spec §12. Any surprise goes back into the spec before step 3.
2. **Fixtures.** Hand-written made-up CSVs for spec §11 scenarios, in the exact layouts of
   `docs/wealthspectrum-layouts.md`, with hand-calculated expected results and the fixture manifest
   test. Hegel set up, with the period generator and CSV renderer (spec §11).
3. **WealthSpectrum parser.** Detection and parsing of the six reports into `Statement`. Unknown
   rows refused. Personal fields dropped. Hegel round-trip property.
4. **Core: build.** Trades, STT, deposits, record IDs, same-day times (spec §3.1–3.7, §4).
5. **Core: match existing, settlement pairing, rounding, periods and overlaps** (spec §3.4, §3.6, §7).
   Hegel stateful tests over sequences of drops.
6. **Core: checks C1–C11** with FIFO replay. Hegel tampering properties (each fails its own check).
   `analyseDrop` computes C5's footer results (Bank Total and Grand Total) from the statement.
   C4 requires a complete matching and C5 checks cash independently of which pairs C4 found (spec §3.6).
7. **Host layer and first-run questions.** Read normalisation, account choice and checks, listing
   confirmation, storage, write protocol and recovery, "Forget this account".
8. **Check screen and import**, read-back and checkpoint write. Browser test with the CAS importer's
   sandbox harness, and Bombadil UI properties on the same harness. Real-host test against a
   throwaway profile.
9. **Private proof run** of the user's real exports in a throwaway, unpaired profile, outside the
   repo. Results kept private.
10. **Release v0.1.0**; making the repo public is the user's call.

Before step 9 or release: a real Bank Book that contains the settlement of a pending trade must be
checked against spec §3.6. Two overlapping real exports must list same-day trades with the same
ISIN, side and settlement date in the same Transaction Statement order, since §3.7 times them by
file position.

Undecided, not planned: a Lean model of the core rules, compared with the TypeScript in CI and
used for proofs of key properties. Revisit after step 6.
