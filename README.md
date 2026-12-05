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
removes its container.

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
- **"Couldn't read back … the release was left in place"**: GitHub couldn't be read. If the release's
  tag is the expected one and the tag names the commit the job built, keep the release. Otherwise
  delete it as above.

Then, with no release left for that version:

- if the tag names the right commit, re-run the failed workflow run from the Actions tab;
- if it names another commit, protected tags can't be moved, so bump the version and release it
  under a new tag.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE).
