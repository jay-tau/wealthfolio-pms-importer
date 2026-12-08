// The real-host probe (docs/spec.md §11, step 8): an add-on, packaged with the real manifest.json (so
// with exactly the permissions of spec §12), that runs the add-on's own host layer, core, parser and
// analysis worker through the real SDK on a throwaway Wealthfolio, and prints what it saw as JSON in
// <pre id="realhost-result">. spike/realhost.mjs installs it, answers its requests (setup the SDK
// can't make: assets made, deleted or deactivated, an account archived, the timezone unset) through
// `window.__realhost`, reads the database, and checks both. Every value is made up: the fixtures are
// the repository's (tests/fixtures/).

import type { AddonContext, AddonEnableFunction } from "@wealthfolio/addon-sdk";
import { useEffect, useState } from "react";
import { spawnAnalysisWorker } from "../src/analysis/spawn";
import { workerCompute, type WorkerLike } from "../src/analysis/worker-client";
import {
  type HostPort, KeyedQueue, PendingHolds, confirmListing, createAccount, evaluateDrop, expectedHoldings, firstRunState, holdingsMatch,
  hostDeps, importDrop, searchListings, sdkPort, toCoreListings,
} from "../src/host/index";
import { readDrop } from "../src/wealthspectrum/index";
import ts1 from "../tests/fixtures/s01-inception/transaction-statement.csv?raw";
import bb1 from "../tests/fixtures/s01-inception/bank-book.csv?raw";
import ol1 from "../tests/fixtures/s01-inception/open-lots.csv?raw";
import cg1 from "../tests/fixtures/s01-inception/capital-gain-loss.csv?raw";
import pa1 from "../tests/fixtures/s01-inception/portfolio-appraisal.csv?raw";
import cr1 from "../tests/fixtures/s01-inception/capital-register.csv?raw";

let ctx: AddonContext | undefined;
let started = false;
type Log = Record<string, unknown>;

/** A request to spike/realhost.mjs, answered through window.__realhost (Playwright reads and writes it). */
const channel = ((window as unknown as { __realhost?: unknown }).__realhost = { requests: [] as Log[], replies: {} as Record<number, unknown> }) as {
  requests: Log[]; replies: Record<number, unknown>;
};
let nextRequest = 0;
async function ask(kind: string, args: Log = {}, wait = true): Promise<unknown> {
  const id = ++nextRequest;
  channel.requests.push({ id, kind, ...args });
  if (!wait) return undefined;
  for (;;) {
    if (id in channel.replies) return channel.replies[id];
    await new Promise((r) => setTimeout(r, 100));
  }
}

const errorOf = (e: unknown) => (e && typeof e === "object" ? { name: (e as Error).name, code: (e as { code?: unknown }).code ?? null } : { name: typeof e, code: null });
const at = (date: string, s: number) => `${date}T09:00:${String(s).padStart(2, "0")}+05:30`;
const tradeRow = (accountId: string, over: Log) => ({
  accountId, activityType: "BUY", date: at("2026-11-16", 1), quantity: "2", unitPrice: "10", amount: "20", fee: "0", tax: "0", currency: "INR",
  exchangeMic: "XNSE", instrumentType: "EQUITY", quoteCcy: "INR", isDraft: false, isValid: true, comment: "realhost probe", ...over,
});
const cashRow = (accountId: string, over: Log) => ({
  accountId, activityType: "DEPOSIT", symbol: "", date: at("2026-11-16", 0), amount: "1000", fee: "0", tax: "0", currency: "INR", isDraft: false, isValid: true,
  comment: "realhost probe", ...over,
});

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

  // The full first drop (s01), through the add-on's own host layer: first run, check, import. The
  // port is timed: the mark's write, `import`'s resolution, completion events and holdings reads.
  const port = sdkPort(api);
  const times: Log = { events: [] as number[], holdings: [] as { at: number; matched: boolean | null }[] };
  let expected: ReturnType<typeof expectedHoldings> | undefined;
  const timed: HostPort = {
    ...port,
    storageSet: async (k, v) => {
      if (k.startsWith("account:") && v.includes('"submittedAt"') && !v.includes('"settled"')) times.mark = performance.now();
      return port.storageSet(k, v);
    },
    importActivities: async (rows) => {
      times.importCalled = performance.now();
      const result = await port.importActivities(rows);
      times.importResolved = performance.now();
      // The persistence probe (§11): at resolution, and a minute later, the database is read for the
      // submission's record IDs; the activity IDs found must be the persisted rows'.
      void ask("persistence", { sourceRecordIds: rows.map((r) => `addon:pms-importer:${r.sourceRecordId}`), persisted: result.persistedRows ?? [], summary: result.summary ?? null }, false);
      return result;
    },
    onUpdateComplete: (h) => port.onUpdateComplete(() => {
      (times.events as number[]).push(performance.now());
      h();
    }),
    holdings: async (id) => {
      const t = performance.now();
      const reply = await port.holdings(id);
      (times.holdings as { at: number; matched: boolean | null }[]).push({ at: t, matched: expected ? holdingsMatch(reply, expected) : null });
      return reply;
    },
  };
  const worker = { spawned: 0, answered: 0 };
  const spawn = (): WorkerLike => {
    const w = spawnAnalysisWorker();
    worker.spawned++;
    // The worker answers with its stages: count the workers that did (not a fallback to the frame).
    (w as unknown as Worker).addEventListener("message", () => {
      worker.answered++;
    }, { once: true });
    return w;
  };
  const deps = { ...hostDeps(timed), locks: new KeyedQueue(), holds: new PendingHolds(), compute: workerCompute(spawn) };
  let accountId = "";
  await step("firstDrop", async () => {
    const drop = await workerCompute(spawn).parse([ts1, bb1, ol1, cg1, pa1, cr1]);
    if (!drop.statement) throw new Error("the fixture didn't parse");
    const statement = drop.statement;
    const first = await firstRunState(deps, statement);
    const created = await createAccount(timed, deps.locks, first.fingerprint, deps.clock, deps);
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
    expected = expectedHoldings(screen.analysis!, toCoreListings(screen.listings));
    const t0 = performance.now();
    const outcome = await importDrop(deps, screen);
    const t1 = performance.now();
    const listed = (await port.listActivities(accountId)) as unknown as { date: string; createdAt?: string; id: string }[];
    return {
      accountId, confirmed, outcome: outcome.kind === "failed" ? { kind: "failed", stage: outcome.stage, error: outcome.error.code } : { kind: outcome.kind },
      sent: outcome.kind === "imported" ? outcome.sent : null, importMs: Math.round(t1 - t0),
      markToResolveMs: typeof times.mark === "number" && typeof times.importResolved === "number" ? Math.round((times.importResolved as number) - (times.mark as number)) : null,
      importCallMs: typeof times.importCalled === "number" && typeof times.importResolved === "number" ? Math.round((times.importResolved as number) - (times.importCalled as number)) : null,
      firstEventAfterImportMs: (() => {
        const e = (times.events as number[]).find((x) => x >= (times.importResolved as number));
        return e === undefined ? null : Math.round(e - (times.importResolved as number));
      })(),
      firstMatchingHoldingsReadMs: (() => {
        const h = (times.holdings as { at: number; matched: boolean | null }[]).find((x) => x.matched === true);
        return h === undefined ? null : Math.round(h.at - (times.importResolved as number));
      })(),
      holdingsReads: (times.holdings as unknown[]).length,
      newestFirst: listed.map((a) => [a.date, a.createdAt ?? "", a.id]),
      worker,
    };
  });

  // checkImport: a repeated record ID, a resolved row's quote mode, blank currencies filled.
  await step("checkImport", async () => {
    if (!accountId) throw new Error("no account");
    const search = (await api.market.searchTicker("EXIND")) as unknown as { canonicalSymbol?: string; isExisting?: boolean; quoteMode?: string; existingAssetId?: string }[];
    const exind = search.find((r) => r.isExisting && r.canonicalSymbol === "EXIND");
    const rows = [
      cashRow(accountId, { sourceRecordId: "probe-dup" }), cashRow(accountId, { sourceRecordId: "probe-dup" }),
      tradeRow(accountId, { symbol: "EXIND", sourceRecordId: "probe-resolve" }),
      tradeRow(accountId, { symbol: "", assetId: exind?.existingAssetId, currency: "", quoteCcy: undefined, sourceRecordId: "probe-by-id" }),
      cashRow(accountId, { currency: "", sourceRecordId: "probe-cash-blank" }),
    ];
    const checked = (await api.activities.checkImport(rows as never)) as unknown as Log[];
    return {
      searchQuoteMode: exind?.quoteMode ?? null,
      rows: checked.map((c) => ({ duplicateOfLineNumber: c.duplicateOfLineNumber ?? null, quoteMode: c.quoteMode ?? null, currency: c.currency ?? null, assetId: c.assetId ?? null, isValid: c.isValid ?? null })),
    };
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
    const a = (await api.accounts.create({ name: "Probe archived", accountType: "SECURITIES", currency: "INR", trackingMode: "TRANSACTIONS", isDefault: false, isActive: true, isArchived: false } as never)) as unknown as { id: string };
    const r = (await api.activities.import([cashRow(a.id, { sourceRecordId: "probe-archived" })] as never)) as unknown as Log;
    const before = ((await api.activities.getAll(a.id)) as unknown[]).length;
    await ask("archive-account", { accountId: a.id });
    const listed = ((await (raw.accounts.getAll as (x: boolean) => Promise<unknown>)(true)) as { id: string; isArchived: boolean }[]).find((x) => x.id === a.id);
    const after = ((await api.activities.getAll(a.id)) as unknown[]).length;
    return { imported: (r.summary as Log | undefined)?.imported ?? null, before, listed: listed ? { isArchived: listed.isArchived } : null, after };
  });

  // Trades on assets the node side prepared: multipliers, inactive, manual, deleted (by its ID).
  await step("assetTrades", async () => {
    const assets = (await ask("prepared-assets")) as Record<string, string>;
    const a = (await api.accounts.create({ name: "Probe assets", accountType: "SECURITIES", currency: "INR", trackingMode: "TRANSACTIONS", isDefault: false, isActive: true, isArchived: false } as never)) as unknown as { id: string };
    const rows = [cashRow(a.id, { sourceRecordId: "probe-assets-cash", amount: "100000" })];
    let k = 2;
    for (const [symbol, assetId] of Object.entries(assets)) rows.push(tradeRow(a.id, { symbol, assetId, sourceRecordId: `probe-asset-${symbol}`, date: at("2026-11-16", k++) }) as never);
    const before = (await api.portfolio.getHoldings(a.id).then((h) => ({ ok: true, n: (h as unknown[]).length }), (e) => ({ ok: false, error: errorOf(e) }))) as Log;
    const result = (await api.activities.import(rows as never)) as unknown as Log;
    // Straight after the import, before any recalculation is known to have run.
    const right = await api.portfolio.getHoldings(a.id).then((h) => ({ ok: true, n: (h as unknown[]).length, keys: [...new Set((h as unknown as Log[]).flatMap((x) => Object.keys(x)))].sort() }), (e) => ({ ok: false, error: errorOf(e) }));
    return { accountId: a.id, summary: result.summary ?? null, persisted: (result.persistedRows as unknown[] | undefined)?.length ?? null, holdingsBefore: before, holdingsRightAfter: right };
  });

  // An unset timezone: an activity booked on its UTC day.
  await step("unsetZone", async () => {
    await ask("unset-timezone");
    const a = (await api.accounts.create({ name: "Probe zone", accountType: "SECURITIES", currency: "INR", trackingMode: "TRANSACTIONS", isDefault: false, isActive: true, isArchived: false } as never)) as unknown as { id: string };
    // 01:00 in Kolkata on 16/11 is 19:30 UTC on 15/11.
    const r = (await api.activities.import([cashRow(a.id, { sourceRecordId: "probe-zone", date: "2026-11-16T01:00:00+05:30" })] as never)) as unknown as Log;
    await ask("restore-timezone");
    return { accountId: a.id, imported: (r.summary as Log | undefined)?.imported ?? null };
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
