# wealthfolio-pms-importer

Import the reports a portfolio management service (PMS) gives its clients into
[Wealthfolio](https://wealthfolio.app), so that Wealthfolio shows the same cash, share counts, lot
costs and realised gains as the PMS's own statements.

**Early work.** This add-on doesn't import anything yet: the page shows a drop zone that does
nothing. The design is in [docs/spec.md](docs/spec.md) and the build order in
[docs/plan.md](docs/plan.md).

## What it will do

You drop a period's report CSVs on the add-on's page. It recognises each report, builds Wealthfolio
activities (trades, deposits, STT and small rounding entries), checks them against the statements
and imports them. Dropping the same period again, or an overlapping one, imports only what's new.
It refuses to import when cash, share counts or costs don't match the statements, and says why.

- Reads WealthSpectrum reports; tested with one PMS. Other PMS firms may customise these reports,
  and firms on other back-office software produce different files.
- Indian listed shares and ETFs, in INR, on NSE.
- It needs a fresh INR account, imported from the PMS account's inception. Starting part-way
  through an account's life isn't supported.
- Import into an account from one device only. Two devices importing into the same account can
  create the same activities twice.
- Everything runs inside Wealthfolio. Like any Wealthfolio data, the imported activities and the
  add-on's saved settings sync to your paired devices.

## Development

```sh
pnpm install
pnpm lint     # type-check
pnpm test     # node --test
pnpm bundle   # build dist/wealthfolio-pms-importer-<version>.zip and check it
```

`pnpm spike` runs the Wealthfolio behaviour checks of [docs/spike-results.md](docs/spike-results.md)
against a throwaway Wealthfolio server in Docker.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE).
