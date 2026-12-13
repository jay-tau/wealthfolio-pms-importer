// The real-host probe (docs/spec.md §11, step 8): an add-on, packaged with the real manifest.json (so
// with exactly the permissions of spec §12), that runs the add-on's own host layer, core, parser and
// analysis worker through the real SDK on a throwaway Wealthfolio, and prints what it saw as JSON in
// <pre id="realhost-result">. spike/realhost.mjs installs it, answers its requests (setup the SDK
// can't make: assets made, deleted or deactivated, an account archived, the timezone set once the
// unset zone's booking is read; and database reads) through `window.__realhost`, reads the database,
// and checks both. Every value is made up: the fixtures are the repository's (tests/fixtures/).

import type { AddonContext, AddonEnableFunction } from "@wealthfolio/addon-sdk";
import { useEffect, useState } from "react";
import { spawnAnalysisWorker } from "../src/analysis/spawn";
import { workerCompute, type WorkerLike } from "../src/analysis/worker-client";
import {
  type HostAsset, type HostHolding, type HostPort, KeyedQueue, PendingHolds, assetIssue, confirmListing, createAccount, evaluateDrop, expectedHoldings, firstRunState, holdingsMatch,
  hostDeps, importDrop, readListing, readListings, readProfile, searchListings, sdkPort, toCoreListings,
} from "../src/host/index";
import { readDrop } from "../src/wealthspectrum/index";
import ts1 from "../tests/fixtures/s01-inception/transaction-statement.csv?raw";
import bb1 from "../tests/fixtures/s01-inception/bank-book.csv?raw";
import ol1 from "../tests/fixtures/s01-inception/open-lots.csv?raw";
import cg1 from "../tests/fixtures/s01-inception/capital-gain-loss.csv?raw";
import pa1 from "../tests/fixtures/s01-inception/portfolio-appraisal.csv?raw";
import cr1 from "../tests/fixtures/s01-inception/capital-register.csv?raw";
import ts3 from "../tests/fixtures/s03-next-day/transaction-statement.csv?raw";
import bb3 from "../tests/fixtures/s03-next-day/bank-book.csv?raw";
import ol3 from "../tests/fixtures/s03-next-day/open-lots.csv?raw";
import cg3 from "../tests/fixtures/s03-next-day/capital-gain-loss.csv?raw";

let ctx: AddonContext | undefined;
let started = false;
type Log = Record<string, unknown>;

/** A request to spike/realhost.mjs, answered through window.__realhost (Playwright reads and writes it). */
const channel = ((window as unknown as { __realhost?: unknown }).__realhost = { requests: [] as Log[], replies: {} as Record<number, unknown> }) as {
  requests: Log[]; replies: Record<number, unknown>;
};
let nextRequest = 0;
async function ask(kind: string, args: Log = {}): Promise<unknown> {
  const id = ++nextRequest;
  channel.requests.push({ id, kind, ...args });
  for (;;) {
    if (id in channel.replies) return channel.replies[id];
    await new Promise((r) => setTimeout(r, 100));
  }
}

const errorOf = (e: unknown) => (e && typeof e === "object"
  ? { name: (e as Error).name, code: (e as { code?: unknown }).code ?? null, httpStatus: (e as { httpStatus?: unknown }).httpStatus ?? null }
  : { name: typeof e, code: null, httpStatus: null });
/** A date the SDK gives as text (web) or a Date; "" when it's neither, so a missing one can't compare equal. */
const text = (v: unknown) => (typeof v === "string" ? v : v instanceof Date ? v.toISOString() : "");
const at = (date: string, s: number) => `${date}T09:00:${String(s).padStart(2, "0")}+05:30`;
const tradeRow = (accountId: string, over: Log) => ({
  accountId, activityType: "BUY", date: at("2026-11-16", 1), quantity: "2", unitPrice: "10", amount: "20", fee: "0", tax: "0", currency: "INR",
  exchangeMic: "XNSE", instrumentType: "EQUITY", quoteCcy: "INR", isDraft: false, isValid: true, comment: "realhost probe", ...over,
});
const cashRow = (accountId: string, over: Log) => ({
  accountId, activityType: "DEPOSIT", symbol: "", date: at("2026-11-16", 0), amount: "1000", fee: "0", tax: "0", currency: "INR", isDraft: false, isValid: true,
  comment: "realhost probe", ...over,
});
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The assets spike/realhost.mjs prepares for the asset-trade items (its "prepared-assets" reply). */
const PREPARED = ["EXMULT", "EXMONE", "EXMTXT", "EXMUND", "EXMNON", "EXMBAD", "EXINAC", "EXMAN", "EXGONE"] as const;
const checkedFields = (asset: HostAsset) => [
  asset.instrumentSymbol, asset.instrumentExchangeMic, asset.quoteCcy, asset.instrumentType,
  asset.metadata?.contractMultiplier ?? null, asset.quoteMode,
];

async function probe(api: AddonContext["api"]): Promise<Log> {
  const out: Log = {};
  const step = async (name: string, f: () => Promise<unknown>) => {
    try {
      out[name] = { ok: true, value: await f() };
    } catch (e) {
      out[name] = { ok: false, error: errorOf(e) };
    }
  };
  const raw = api as unknown as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>;
  const newAccount = async (name: string) => (await api.accounts.create({
    name, accountType: "SECURITIES", currency: "INR", trackingMode: "TRANSACTIONS", isDefault: false, isActive: true, isArchived: false,
  } as never)) as unknown as { id: string };

  // First, while the profile's timezone is still a fresh install's unset "": a deposit at 01:00 on
  // 16/11 in Kolkata (19:30 UTC on 15/11). The activity's stored date and the account's first
  // valuation are read (the valuation once the recalculation the import starts has written it, up to
  // a minute), and only then is the zone set to Kolkata for the rest of the probe.
  await step("unsetZone", async () => {
    const a = await newAccount("Probe zone");
    const r = (await api.activities.import([cashRow(a.id, { sourceRecordId: "probe-zone", date: "2026-11-16T01:00:00+05:30" })] as never)) as unknown as Log;
    let seen: Log = {};
    const end = performance.now() + 60_000;
    while (performance.now() < end) {
      seen = (await ask("utc-day", { accountId: a.id })) as Log;
      if (seen.valuation) break;
      await pause(1_000);
    }
    return { accountId: a.id, imported: (r.summary as Log | undefined)?.imported ?? null, ...seen };
  });
  await ask("set-timezone");

  // The frame: Web Locks, randomUUID, a secure context.
  await step("frame", async () => {
    const locks = (navigator as unknown as { locks?: { request: (n: string, o: unknown, f: () => unknown) => Promise<unknown> } }).locks;
    let request: unknown = "missing";
    if (locks) request = await locks.request("pms-importer:probe", { mode: "exclusive" }, () => "ran").catch((e) => ({ rejected: errorOf(e) }));
    return { locks: locks ? "present" : "missing", request, randomUUID: typeof crypto.randomUUID, secureContext: globalThis.isSecureContext };
  });

  // An event unsubscribe returns a promise.
  await step("unsubscribe", async () => {
    const off = (await api.events.portfolio.onUpdateComplete(() => {})) as unknown as () => unknown;
    const r = off();
    const promise = r instanceof Promise || (typeof r === "object" && r !== null && typeof (r as { then?: unknown }).then === "function");
    if (promise) await r;
    return { returnsPromise: promise };
  });

  // The full first drop (s01), through the add-on's own host layer: first run, check, import. Timed:
  // the mark (the monotonic instant the host layer takes for it), `import`'s resolution, completion
  // events and holdings reads, all on performance.now(), the host layer's monotonic clock.
  const port = sdkPort(api);
  // Each holdings read is kept with its time and compared with the replay after the import: the
  // expected holdings name assets by ID, and a listing confirmed against an existing asset gets its
  // ID recorded only once the import's trades are read back (spec §5).
  const times: { mark?: number; importCalled?: number; importResolved?: number; persistenceLagMs?: number; events: number[]; holdings: { at: number; reply: HostHolding[] }[] } = {
    events: [], holdings: [],
  };
  class TimedHolds extends PendingHolds {
    override marked(key: string, monotonic: number): void {
      times.mark = monotonic;
      super.marked(key, monotonic);
    }
  }
  const timed: HostPort = {
    ...port,
    importActivities: async (rows) => {
      times.importCalled = performance.now();
      const result = await port.importActivities(rows);
      const resolved = (times.importResolved = performance.now());
      // The persistence probe (§11): before anything else happens here, the database is read for the
      // submission's record IDs in the probe's account (and again a minute later); the activity IDs
      // found must be the persisted rows'. The read happened within the recorded lag of the resolution.
      await ask("persistence", {
        accountId: rows[0]?.accountId ?? "", sourceRecordIds: rows.map((r) => `addon:pms-importer:${r.sourceRecordId}`), persisted: result.persistedRows ?? [],
        summary: result.summary ?? null,
      });
      times.persistenceLagMs = Math.round(performance.now() - resolved);
      return result;
    },
    onUpdateComplete: (h) => port.onUpdateComplete(() => {
      times.events.push(performance.now());
      h();
    }),
    holdings: async (id) => {
      const t = performance.now();
      const reply = await port.holdings(id);
      times.holdings.push({ at: t, reply });
      return reply;
    },
  };
  // Each job's worker, counted once it delivers its job's result: not a stage, and not a job that
  // fell back to this frame.
  const worker = { spawned: 0, results: 0 };
  const spawn = (): WorkerLike => {
    const w = spawnAnalysisWorker();
    worker.spawned++;
    let delivered = false;
    (w as unknown as Worker).addEventListener("message", (e: MessageEvent) => {
      if (!delivered && e.data !== null && typeof e.data === "object" && "result" in e.data) {
        delivered = true;
        worker.results++;
      }
    });
    return w;
  };
  const deps = { ...hostDeps(timed), locks: new KeyedQueue(), holds: new TimedHolds(), compute: workerCompute(spawn) };
  let accountId = "";
  let imported = false;
  await step("firstDrop", async () => {
    const drop = await workerCompute(spawn).parse([ts1, bb1, ol1, cg1, pa1, cr1]);
    if (!drop.statement) throw new Error("the fixture didn't parse");
    const statement = drop.statement;
    const first = await firstRunState(deps, statement);
    const created = await createAccount(timed, deps.locks, first.fingerprint, "PMS", deps.clock, deps);
    if (!created.ok) throw new Error(`create: ${created.reason}`);
    accountId = created.account.id;
    const symbols: Record<string, string> = { INE000X01014: "EXIND", INE000Y01012: "EXPOW", INF000Z01018: "EXETF" };
    const confirmed: Log = {};
    for (const q of first.listingQuestions) {
      const s = await searchListings(timed, q.isin, symbols[q.isin]);
      const option = s.options.find((o) => o.result.isExisting === true && o.result.canonicalSymbol === symbols[q.isin]);
      if (!option) throw new Error(`no existing asset found for ${symbols[q.isin]}`);
      confirmed[q.isin] = { quoteMode: option.result.quoteMode ?? null, confirm: (await confirmListing(timed, deps.locks, q.isin, option, deps)).ok };
    }
    const screen = await evaluateDrop(deps, accountId, statement);
    if (!screen.importable) return { importable: false, report: screen.report.checks.map((c) => [c.check, c.status]), blockers: screen.blockers.map((b) => b.code) };
    const t0 = performance.now();
    const outcome = await importDrop(deps, screen);
    imported = outcome.kind === "imported";
    const t1 = performance.now();
    // The replay's holdings on the assets the import recorded, then each read taken during it compared.
    const recorded = toCoreListings(await readListings(timed, Object.keys(screen.listings)));
    let expected: ReturnType<typeof expectedHoldings> | undefined;
    let expectedError: Log | null = null;
    try {
      if (outcome.kind === "imported") expected = expectedHoldings(screen.analysis!, recorded);
    } catch (e) {
      expectedError = errorOf(e);
    }
    const listed = (await port.listActivities(accountId)) as unknown as { date?: unknown; createdAt?: unknown; id: string }[];
    const resolved = times.importResolved;
    return {
      accountId, confirmed, outcome: outcome.kind === "failed" ? { kind: "failed", stage: outcome.stage, error: outcome.error.code } : { kind: outcome.kind },
      sent: outcome.kind === "imported" ? outcome.sent : null, importMs: Math.round(t1 - t0),
      markToResolveMs: times.mark !== undefined && resolved !== undefined ? Math.round(resolved - times.mark) : null,
      importCallMs: times.importCalled !== undefined && resolved !== undefined ? Math.round(resolved - times.importCalled) : null,
      persistenceLagMs: times.persistenceLagMs ?? null,
      firstEventAfterImportMs: (() => {
        const e = resolved === undefined ? undefined : times.events.find((x) => x >= resolved);
        return e === undefined || resolved === undefined ? null : Math.round(e - resolved);
      })(),
      firstMatchingHoldingsReadMs: (() => {
        const h = expected && times.holdings.find((x) => holdingsMatch(x.reply, expected));
        return !h || resolved === undefined ? null : Math.round(h.at - resolved);
      })(),
      holdingsReads: times.holdings.length,
      expectedError,
      newestFirst: listed.map((a) => [text(a.date), text(a.createdAt), a.id]),
      worker: { ...worker },
    };
  });

  await step("priceOverride", async () => {
    if (!imported) throw new Error("no imported account");
    const listing = await readListing(port, "INE000Y01012");
    if (!listing?.assetId) throw new Error("EXPOW has no recorded asset");
    const before = await readProfile(port, listing.assetId);
    if (before.kind !== "ok") throw new Error("no profile before the edit");
    const symbol = "EXPOW-PRICES.NS";
    const edit = await ask("set-yahoo-price-symbol", { assetId: listing.assetId, symbol }) as { error?: string };
    if (edit.error) throw new Error("The runner refused the Yahoo symbol edit.");
    const after = await readProfile(port, listing.assetId);
    if (after.kind !== "ok") throw new Error("no profile after the edit");
    const config = after.profile.providerConfig;
    const overrides = config?.overrides as { YAHOO?: { type?: unknown; symbol?: unknown } } | undefined;
    const drop = await deps.compute.parse([ts3, bb3, ol3, cg3]);
    if (!drop.statement) throw new Error("the next fixture didn't parse");
    const next = await evaluateDrop(deps, accountId, drop.statement);
    return {
      saved: config?.preferred_provider === "YAHOO" && overrides?.YAHOO?.type === "equity_symbol" && overrides.YAHOO.symbol === symbol,
      fieldsUnchanged: JSON.stringify(checkedFields(before.profile)) === JSON.stringify(checkedFields(after.profile)),
      assetIssue: (await assetIssue(port, listing.assetId, listing)) ?? null,
      importable: next.importable,
      blockers: next.blockers.map((b) => b.code),
      checks: next.report.checks.filter((c) => c.status === "fail").map((c) => c.check),
    };
  });

  // checkImport: a repeated record ID, a resolved row's quote mode, blank currencies filled (by ID from
  // an asset quoted in USD, in an INR account, so the account's currency can't pass for the asset's),
  // and an ETF's row, sent without an asset ID, resolved to its existing EQUITY asset.
  await step("checkImport", async () => {
    if (!accountId) throw new Error("no account");
    const search = (await api.market.searchTicker("EXIND")) as unknown as { canonicalSymbol?: string; isExisting?: boolean; quoteMode?: string; existingAssetId?: string }[];
    const exind = search.find((r) => r.isExisting && r.canonicalSymbol === "EXIND");
    const { assetId: usd } = (await ask("currency-asset")) as { assetId: string };
    const rows = [
      cashRow(accountId, { sourceRecordId: "probe-dup" }), cashRow(accountId, { sourceRecordId: "probe-dup" }),
      tradeRow(accountId, { symbol: "EXIND", sourceRecordId: "probe-resolve" }),
      tradeRow(accountId, { symbol: "", assetId: usd, currency: "", quoteCcy: undefined, sourceRecordId: "probe-by-id" }),
      cashRow(accountId, { currency: "", sourceRecordId: "probe-cash-blank" }),
      tradeRow(accountId, { symbol: "EXETF", sourceRecordId: "probe-etf" }),
    ];
    const checked = (await api.activities.checkImport(rows as never)) as unknown as Log[];
    return {
      searchQuoteMode: exind?.quoteMode ?? null,
      rows: checked.map((c) => ({ duplicateOfLineNumber: c.duplicateOfLineNumber ?? null, quoteMode: c.quoteMode ?? null, currency: c.currency ?? null, assetId: c.assetId ?? null, isValid: c.isValid ?? null })),
    };
  });

  // getAll's order on a tie: two deposits at the same instant, imported a second and a half apart.
  // Newest first by date, then by creation, lists the later one first.
  await step("tie", async () => {
    const a = await newAccount("Probe tie");
    const ids: string[] = [];
    for (const n of [1, 2]) {
      if (n === 2) await pause(1_500);
      const r = (await api.activities.import([cashRow(a.id, { sourceRecordId: `probe-tie-${n}` })] as never)) as unknown as { persistedRows?: { activityId: string }[] };
      ids.push(r.persistedRows?.[0]?.activityId ?? "");
    }
    const listed = (await api.activities.getAll(a.id)) as unknown as { id: string; date?: unknown; createdAt?: unknown }[];
    return { older: ids[0], newer: ids[1], listed: listed.map((x) => [x.id, text(x.date), text(x.createdAt)]) };
  });

  // A deleted asset's profile: its rejection's code (web build).
  await step("deletedProfile", async () => {
    const { assetId } = (await ask("deleted-asset")) as { assetId: string };
    try {
      await api.assets.getProfile(assetId);
      return { rejected: false };
    } catch (e) {
      return { rejected: true, ...errorOf(e) };
    }
  });

  // Archived accounts: listed with includeArchived, their activities left out.
  await step("archived", async () => {
    const a = await newAccount("Probe archived");
    const r = (await api.activities.import([cashRow(a.id, { sourceRecordId: "probe-archived" })] as never)) as unknown as Log;
    const before = ((await api.activities.getAll(a.id)) as unknown[]).length;
    await ask("archive-account", { accountId: a.id });
    const listed = ((await (raw.accounts.getAll as (x: boolean) => Promise<unknown>)(true)) as { id: string; isArchived: boolean }[]).find((x) => x.id === a.id);
    const after = ((await api.activities.getAll(a.id)) as unknown[]).length;
    return { imported: (r.summary as Log | undefined)?.imported ?? null, before, listed: listed ? { isArchived: listed.isArchived } : null, after };
  });

  // Trades on assets the node side prepared: multipliers, inactive, manual, deleted (by its ID). Only
  // these symbols' assets: the reply also carries the runner's own notes (the manual asset's quote
  // count), which aren't assets.
  await step("assetTrades", async () => {
    const assets = (await ask("prepared-assets")) as Record<string, unknown>;
    const a = await newAccount("Probe assets");
    const rows = [cashRow(a.id, { sourceRecordId: "probe-assets-cash", amount: "100000" })];
    let k = 2;
    for (const symbol of PREPARED) {
      const assetId = assets[symbol];
      if (typeof assetId !== "string" || !assetId) throw new Error(`the runner prepared no ${symbol}`);
      rows.push(tradeRow(a.id, { symbol, assetId, sourceRecordId: `probe-asset-${symbol}`, date: at("2026-11-16", k++) }) as never);
    }
    const before = (await api.portfolio.getHoldings(a.id).then((h) => ({ ok: true, n: (h as unknown[]).length }), (e) => ({ ok: false, error: errorOf(e) }))) as Log;
    const result = (await api.activities.import(rows as never)) as unknown as Log;
    // Straight after the import, before any recalculation is known to have run.
    const right = await api.portfolio.getHoldings(a.id).then((h) => ({ ok: true, n: (h as unknown[]).length, keys: [...new Set((h as unknown as Log[]).flatMap((x) => Object.keys(x)))].sort() }), (e) => ({ ok: false, error: errorOf(e) }));
    return {
      accountId: a.id, summary: result.summary ?? null, persisted: (result.persistedRows as unknown[] | undefined)?.length ?? null,
      // Which rows Wealthfolio refused, and on which fields (the fields' names only).
      rowErrors: ((result.activities as Log[] | undefined) ?? []).map((r, i) => [i, Object.keys((r.errors as Log | null | undefined) ?? {})]).filter(([, f]) => (f as string[]).length),
      holdingsBefore: before, holdingsRightAfter: right,
    };
  });
  return out;
}

function ProbePage() {
  const [result, setResult] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!ctx || started) return;
    started = true;
    probe(ctx.api).then((r) => setResult(JSON.stringify(r)), (e) => setResult(JSON.stringify({ fatal: errorOf(e) })));
  }, []);
  return <pre id={result ? "realhost-result" : "realhost-running"}>{result ?? "running"}</pre>;
}

const enable: AddonEnableFunction = (context) => {
  ctx = context;
  context.router.add({ id: "pms-importer", path: "/addons/pms-importer", component: ProbePage });
  context.onDisable(() => {
    ctx = undefined;
  });
};

export default enable;
