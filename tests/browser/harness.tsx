// Runs inside the sandboxed iframe that tests/browser/browser.test.mjs builds (sandbox="allow-scripts",
// srcdoc, Wealthfolio 3.14.0's add-on CSP): the add-on's real page, with its real analysis worker
// (Vite's inline classic worker from a blob URL, as the add-on ships it), on step 7's fake host
// (src/host/fake.ts) with the fixtures' made-up securities. No second fake: everything a test needs
// to change or inspect goes through `window.harness`, which the test drives with frame.evaluate.

import { renderGate } from "./render-gate.ts";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { spawnAnalysisWorker } from "../../src/analysis/spawn.ts";
import type { WorkerLike } from "../../src/analysis/worker-client.ts";
import { accountKey, parseRecord, serializeRecord } from "../../src/core/index.ts";
import { FakeHost, fakeRandom } from "../../src/host/fake.ts";
import { type HostDeps, INDEX_KEY, KeyedQueue, PendingHolds, assetOwnerKey, confirmListing, forgetAccount, listingKey, listingNameKey, listingOwnerKey, readListing, realClock, releaseBatch, searchListings, serializeListing } from "../../src/host/index.ts";
import { ImportPage } from "../../src/pages/import-page.tsx";
import { EXCHANGE_ASSET, IND, TICKERS, TZ } from "../support/tickers.ts";

/** Today, for the fake and the evaluation: after every fixture date, so nothing is future-dated. */
const BASE = Date.parse("2027-06-01T00:00:00Z");
/** Time the test moved on by hand (harness.advance): both clocks run on from it. */
let skew = 0;
/** Both clocks stopped here (harness.freezeClock), so only harness.advance moves them. */
let frozen: number | undefined;
const elapsed = () => (frozen ?? performance.now()) + skew;
let fastSettingsDeadline = false;
let analysesUntilHang: number | undefined;
let fastWorkerDeadline = false;
let settingsDeadlines = 0;
const spelling = { seen: false, refused: false, release: null as string | null, importing: false, pending: false };
const clock = {
  now: () => BASE + Math.floor(elapsed()),
  monotonic: elapsed,
  sleep: async (ms: number, signal?: AbortSignal) => {
    if (fastWorkerDeadline && ms === 300_000) return realClock.sleep(750, signal);
    if (ms !== 30_000) return realClock.sleep(ms, signal);
    settingsDeadlines++;
    try {
      await realClock.sleep(fastSettingsDeadline ? 250 : ms, signal);
    } finally {
      settingsDeadlines--;
    }
  },
};
const tickers = new Set<number>();
const startInterval = window.setInterval.bind(window);
const stopInterval = window.clearInterval.bind(window);
window.setInterval = ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
  const id = startInterval(handler, ms, ...args);
  if (ms === 1000) tickers.add(id);
  return id;
}) as typeof window.setInterval;
window.clearInterval = (id) => {
  tickers.delete(id as number);
  stopInterval(id);
};
const readFileBytes = File.prototype.arrayBuffer;
const sliceFile = File.prototype.slice;

/** The analysis workers alive now, and how many were started: each must end when its job does. */
const live = new Set<WorkerLike>();
let started = 0;
/**
 * Blob URLs this frame made and hasn't revoked. A worker revokes its own URL from inside it, which
 * this frame doesn't see: so each URL left here is one the page didn't revoke when its worker ended.
 */
const blobs = new Set<string>();
const createURL = URL.createObjectURL.bind(URL);
const revokeURL = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = (o: Blob | MediaSource) => {
  const url = createURL(o);
  blobs.add(url);
  return url;
};
URL.revokeObjectURL = (url: string) => {
  blobs.delete(url);
  revokeURL(url);
};
/** Analysis jobs ("analyse", not "parse") still to fail, as a worker that runs out of memory would. */
let failAnalyses = 0;
let holdSelection = false;
let unreadableSelectionFile = false;
/** Analysis jobs still to start and then run on until cancelled (no analysis takes long by itself). */
let longAnalyses = 0;
/** Calls held by holdCalls until releaseCalls. */
const gates = new Map<string, (() => void)[]>();
const RealWorker = globalThis.Worker;
/** What the page showed each time its write turn ended (watchTurnEnds). */
const turnEnds: { checking: boolean; importEnabled: boolean | null }[] = [];
let turnWatch: MutationObserver | undefined;
/** The job kind ("parse" or "analyse") whose next result holds React's renders (holdRendersOnResult). */
let holdOnResult: string | undefined;
const spawn = (): WorkerLike => {
  const w = spawnAnalysisWorker();
  started++;
  live.add(w);
  const terminate = w.terminate.bind(w);
  w.terminate = () => {
    live.delete(w);
    terminate();
  };
  const kinds = new Map<number, string>();
  // Registered before the client's own handler: the hold starts as the result arrives, before the
  // page sets anything from it.
  (w as unknown as Worker).addEventListener("message", (e: MessageEvent) => {
    const d = e.data as { id?: number; result?: unknown } | null;
    if (holdOnResult !== undefined && d && typeof d === "object" && "result" in d && kinds.get(d.id!) === holdOnResult) {
      holdOnResult = undefined;
      renderGate.hold();
    }
  });
  const post = w.postMessage.bind(w);
  w.postMessage = (message: unknown) => {
    const m = message as { id: number; kind: string };
    kinds.set(m.id, m.kind);
    if (unreadableSelectionFile && m.kind === "selection") {
      unreadableSelectionFile = false;
      const selection = message as { files: (Blob | undefined)[] };
      selection.files[0] = undefined;
    }
    if (holdSelection && m.kind === "selection") {
      holdSelection = false;
      return;
    }
    if (m.kind === "analyse" && analysesUntilHang !== undefined && analysesUntilHang-- === 0) {
      analysesUntilHang = undefined;
      return;
    }
    if (failAnalyses > 0 && m.kind === "analyse") {
      failAnalyses--;
      // The job started in the worker, then failed a moment later: its fixed failure, as worker-core
      // sends it (the render hold, if asked for, starting as it arrives).
      setTimeout(() => w.onmessage?.({ data: { id: m.id, stage: "start" } }), 0);
      setTimeout(() => {
        // A cancelled job's worker has no handler left: its late failure neither holds renders nor lands.
        if (!w.onmessage) return;
        if (holdOnResult === "analyse") {
          holdOnResult = undefined;
          renderGate.hold();
        }
        w.onmessage?.({ data: { id: m.id, failed: true } });
      }, 300);
      return;
    }
    if (longAnalyses > 0 && m.kind === "analyse") {
      longAnalyses--;
      // The job started in the worker and runs on, as a long analysis would: its worker says "start"
      // and nothing more until the page cancels it or the worker deadline (5 minutes) ends it.
      setTimeout(() => w.onmessage?.({ data: { id: m.id, stage: "start" } }), 0);
      return;
    }
    post(message);
  };
  return w;
};

/**
 * Writes Wealthfolio saw while the page showed a refusal, outside a settings action (Forget and
 * release write on purpose) and outside an import (whose own screen matched): Bombadil's
 * "nothing is written while a refusal shows" (tests/bombadil/spec.ts).
 */
let refusedWrites = 0;
const WRITES = new Set(["storageSet", "storageDelete", "importActivities", "createAccount"]);
// A refusal shows, and none of the page's own writes runs (an import, a Settings action, the
// refusal's own Clear: data-writing).
const refusalShows = () =>
  document.querySelector('[data-verdict="differs"]') !== null && document.querySelector("[data-writing]") === null;

let host: FakeHost;
const checkOwners: (string | null)[] = [];
const onCheckStart = (owner: string | undefined) => checkOwners.push(owner ?? null);
let deps: HostDeps;
let generation = 0;
const root = createRoot(document.getElementById("root")!);

/** A fresh Wealthfolio and a fresh page (a reload, with a new profile). */
function reset(): void {
  // Renders a failed test left held go first.
  holdOnResult = undefined;
  fastSettingsDeadline = false;
  frozen = undefined;
  analysesUntilHang = undefined;
  longAnalyses = 0;
  fastWorkerDeadline = false;
  File.prototype.arrayBuffer = readFileBytes;
  File.prototype.slice = sliceFile;
  renderGate.release();
  for (const waiting of gates.values()) for (const open of waiting) open();
  gates.clear();
  Object.assign(spelling, { seen: false, refused: false, release: null, importing: false, pending: false });
  host = new FakeHost();
  host.timezoneSetting = TZ;
  host.loadExchangeTable = async () => EXCHANGE_ASSET;
  host.tickers = TICKERS.map((t) => ({ ...t, result: { ...t.result } }));
  host.now = clock.now;
  host.hooks.push((e) => {
    if (e.phase === "before" && WRITES.has(e.name) && refusalShows()) refusedWrites++;
  });
  deps = { host, clock, random: fakeRandom(), locks: new KeyedQueue(), holds: new PendingHolds() };
  generation++;
  // Tests can upload as soon as reset returns, so commit the new chooser before returning.
  flushSync(() => root.render(<ImportPage key={generation} deps={deps} spawn={spawn} onCheckStart={onCheckStart} />));
}

/** The page reloaded on the same Wealthfolio: a new lock queue and holds, the listeners gone. */
function reload(): void {
  host.restart();
  deps = { ...deps, locks: new KeyedQueue(), holds: new PendingHolds() };
  generation++;
  root.render(<ImportPage key={generation} deps={deps} spawn={spawn} onCheckStart={onCheckStart} />);
}

const harness = {
  reset,
  reload,
  unmount: () => root.render(null),
  settingsDeadlines: () => settingsDeadlines,
  advance(ms: number) {
    skew += ms;
  },
  freezeClock() {
    frozen = Math.floor(performance.now());
  },
  /** The clocks run on from where they stopped. */
  resumeClock() {
    skew += frozen! - performance.now();
    frozen = undefined;
  },
  /** The page's one-second timers now running. */
  tickers: () => tickers.size,
  setTimezone(tz: string) {
    host.timezoneSetting = tz;
  },
  /** What Wealthfolio's state is, as text: "nothing written" checks compare two of these. */
  snapshot: () => host.snapshot(),
  hideListingDuringDiscovery(symbol: string) {
    const search = host.searchTicker.bind(host);
    let hidden = true;
    host.searchTicker = async (text) =>
      (await search(text)).filter((result) => !hidden || result.canonicalSymbol !== symbol);
    return () => { hidden = false; };
  },
  addBlockDealResult(symbol: string) {
    const search = host.searchTicker.bind(host);
    host.searchTicker = async (text) => (await search(text)).flatMap((result) => {
      if (result.canonicalSymbol !== symbol || result.canonicalExchangeMic !== "XNSE") return [result];
      const block = `${symbol}-BL`;
      return [{ ...result, symbol: block, canonicalSymbol: block, providerSymbol: `${block}.NS` }, result];
    });
  },
  holdEmptyListingSearch(query: string) {
    const search = host.searchTicker.bind(host);
    const queries: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    host.searchTicker = async (text) => {
      queries.push(text);
      if (text !== query) return search(text);
      await held;
      return [];
    };
    return { queries, release };
  },
  calls: () => [...host.calls],
  watchExchangeTable(available = true) {
    const duringWrite: boolean[] = [];
    host.loadExchangeTable = async () => {
      duringWrite.push(document.querySelector("[data-writing]") !== null);
      if (!available) throw new Error("exchange table unavailable");
      return EXCHANGE_ASSET;
    };
    return duringWrite;
  },
  settingsRefreshes: 0,
  watchSettingsRefreshes() {
    harness.settingsRefreshes = 0;
    let previous: string | undefined;
    host.hooks.push((e) => {
      if (e.phase !== "before") return;
      if (previous === "listAccounts" && e.name === "storageGet" && e.args[0] === "isins") {
        harness.settingsRefreshes++;
      }
      previous = e.name;
    });
  },
  accounts: () => host.accounts.map((a) => ({ id: a.id, name: a.name })),
  addonRows: (accountId: string) => host.addonRows(accountId).length,
  /** The account's stored record (to, batch, forgetting, generation), read straight from storage. */
  record(accountId: string) {
    const text = host.storage.get(accountKey(accountId));
    if (text === undefined) return null;
    const r = parseRecord(text);
    return r ? { to: r.to, batch: r.batch ? { from: r.batch.from, to: r.batch.to, marked: r.batch.submittedAt !== undefined } : null, forgetting: r.forgetting === true, generation: r.generation } : "unreadable";
  },
  releaseInAnotherTab(accountId: string) {
    return releaseBatch({ ...deps, locks: new KeyedQueue() }, accountId);
  },
  forgetInAnotherTab(accountId: string) {
    return forgetAccount({ ...deps, locks: new KeyedQueue() }, accountId);
  },
  /** An asset already in Wealthfolio (a migrated one, say), as the fake makes it. */
  addAsset(over: { symbol: string; name?: string }) {
    return host.addAsset(over).id;
  },
  editAssetForSettings(assetId: string, name: string, providerConfig: Record<string, unknown>) {
    const asset = host.assets.find((a) => a.id === assetId)!;
    Object.assign(asset, { name, providerConfig });
  },
  seedSettingsListings(rows: { isin: string; symbol: string; exchangeMic: string; name: string; locked?: boolean; recorded?: boolean }[]) {
    host.storage.set(INDEX_KEY, JSON.stringify(rows.map(({ isin }) => isin).sort()));
    for (const { isin, symbol, exchangeMic, name, locked, recorded } of rows) {
      const listing = { symbol, exchangeMic, quoteCcy: "INR", instrumentType: "EQUITY" };
      const assetId = locked || recorded ? host.addAsset({ symbol, exchangeMic, name }).id : undefined;
      host.storage.set(listingKey(isin), serializeListing({ ...listing, assetId }));
      if (locked) {
        const account = host.addAccount();
        host.addForeignRow(account.id, { activityType: "BUY", assetId, sourceRecordId: "addon:pms-importer:example-settings-trade" });
      } else host.storage.set(listingNameKey(isin), JSON.stringify([serializeListing(listing), name]));
    }
    reload();
  },
  forgetListingName(isin: string) {
    host.storage.delete(listingNameKey(isin));
  },
  removeSettingsListing(isin: string) {
    const index = JSON.parse(host.storage.get(INDEX_KEY) ?? "[]") as string[];
    host.storage.set(INDEX_KEY, JSON.stringify(index.filter((item) => item !== isin)));
    host.storage.delete(listingKey(isin));
  },
  restoreSettingsListing(isin: string, symbol: string, exchangeMic = "XNSE", assetId?: string) {
    const index = JSON.parse(host.storage.get(INDEX_KEY) ?? "[]") as string[];
    host.storage.set(INDEX_KEY, JSON.stringify([...new Set([...index, isin])].sort()));
    host.storage.set(listingKey(isin), serializeListing({ symbol, exchangeMic, quoteCcy: "INR", instrumentType: "EQUITY", ...(assetId === undefined ? {} : { assetId }) }));
  },
  claimListing(isin: string, symbol: string, exchangeMic = "XNSE") {
    const key = listingKey(isin);
    host.storage.set(key, JSON.stringify({ ...JSON.parse(host.storage.get(key)!), symbol, exchangeMic }));
    host.storage.set(listingOwnerKey(exchangeMic, symbol), isin);
  },
  async changeListingInAnotherTab(isin: string, symbol: string) {
    const mapping = await readListing(host, isin);
    const { options } = await searchListings(host, isin, symbol);
    return confirmListing(host, new KeyedQueue(), isin, options.find(({ listing }) => listing?.symbol === symbol)!, deps, { mapping });
  },
  stageNextImport(accountId: string) {
    const key = accountKey(accountId);
    const record = parseRecord(host.storage.get(key)!)!;
    host.storage.set(key, serializeRecord({ ...record, batch: { from: record.to!, to: "2027-01-01", planHash: "e".repeat(64) } }));
  },
  /** The user deletes every asset no activity is on (Wealthfolio refuses the rest). */
  deleteUnusedAssets() {
    for (const a of [...host.assets]) if (a.instrumentType !== "FX" && !host.rows.some((r) => r.assetId === a.id)) host.deleteAsset(a.id);
  },
  /** The user deletes an asset in Wealthfolio (refused while an activity is on it). */
  deleteAsset(assetId: string) {
    host.deleteAsset(assetId);
  },
  dropOwnershipKeys(assetId: string, symbol: string) {
    host.storage.delete(listingOwnerKey("XNSE", symbol));
    host.storage.delete(assetOwnerKey(assetId));
  },
  /** An ISIN's confirmed listing as stored: its symbol and recorded asset, or null. */
  mapping(isin: string) {
    const text = host.storage.get(`isin:${isin}`);
    if (text === undefined) return null;
    const l = JSON.parse(text) as { symbol: string; assetId?: string };
    return { symbol: l.symbol, assetId: l.assetId ?? null };
  },
  /** The symbols of the assets the account's trades are on. */
  tradeSymbols(accountId: string) {
    const symbols = host.rows.filter((r) => r.accountId === accountId && (r.activityType === "BUY" || r.activityType === "SELL"))
      .map((r) => host.assets.find((a) => a.id === r.assetId)?.symbol ?? "?");
    return [...new Set(symbols)].sort();
  },
  addForeignRow(accountId: string) {
    host.addForeignRow(accountId);
  },
  moveTradeToArchivedAccount(accountId: string, isin: string, name: string) {
    const account = host.addAccount({ name, isArchived: true });
    harness.moveTradeToAccount(accountId, isin, account.id);
    return account.id;
  },
  moveTradeToAccount(accountId: string, isin: string, destination: string) {
    const assetId = JSON.parse(host.storage.get(listingKey(isin))!).assetId;
    host.addonRows(accountId).find((row) => row.assetId === assetId)!.accountId = destination;
  },
  addArchivedAccount(name: string, saved = false) {
    const account = host.addAccount({ name, isArchived: true });
    if (saved) host.storage.set(accountKey(account.id), serializeRecord({
      fingerprint: "e".repeat(64), timezone: TZ, generation: "archived", to: "2027-01-01", digest: "e".repeat(64), intervalDates: [],
    }));
    return account.id;
  },
  setAccountArchived(accountId: string, archived: boolean) {
    host.accounts.find(({ id }) => id === accountId)!.isArchived = archived;
  },
  enrichAssets: () => host.enrichAssets(),
  /** Once every mapping is gone, the index read after Start over's own last look fails: Settings' refresh. */
  failIndexReadAfterStartOver() {
    let reads = 0;
    host.hooks.push(({ name, phase, args }) => {
      if (name !== "storageGet" || phase !== "before" || args[0] !== INDEX_KEY || [...host.storage.keys()].some((key) => key.startsWith("isin:"))) return;
      if (++reads === 2) throw new Error("unreachable");
    });
  },
  /** Another tab confirms a listing. */
  confirmElsewhere(isin: string, symbol: string) {
    const index = JSON.parse(host.storage.get(INDEX_KEY) ?? "[]") as string[];
    host.storage.set(INDEX_KEY, JSON.stringify([...new Set([...index, isin])].sort()));
    host.storage.set(listingOwnerKey("XNSE", symbol), isin);
    host.storage.set(listingKey(isin), serializeListing({ symbol, exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" }));
  },
  /** The nth mapping deleted from now isn't: the call fails first. */
  failNthDelete(nth: number) {
    let n = 0;
    host.hooks.push(({ name, phase, args }) => {
      if (name === "storageDelete" && phase === "before" && String(args[0]).startsWith("isin:") && ++n === nth) throw new Error("unreachable");
    });
  },
  /** A mapping in a form the add-on never writes. */
  breakListing: (isin: string) => void host.storage.set(listingKey(isin), "{}"),
  /** The user deletes an account in Wealthfolio, and everything in it. */
  deleteAccount(accountId: string) {
    host.accounts = host.accounts.filter((account) => account.id !== accountId);
    host.rows = host.rows.filter((row) => row.accountId !== accountId);
  },
  deleteImportedRows(accountId: string, count?: number) {
    const ids = new Set(host.addonRows(accountId).slice(0, count ?? Infinity).map(({ id }) => id));
    host.rows = host.rows.filter(({ id }) => !ids.has(id));
  },
  /** The user deletes every activity of the account in Wealthfolio. */
  deleteRows(accountId: string) {
    host.rows = host.rows.filter((r) => r.accountId !== accountId);
  },
  /** The user deletes one of the add-on's activities (by its record ID as sent). */
  deleteRow(recordId: string) {
    host.rows = host.rows.filter((r) => r.sourceRecordId !== `addon:pms-importer:${recordId}`);
  },
  /** The next import stores only the rows dated before `before`, then the add-on crashes. */
  crashImportAfterPart(before: string) {
    let crashed = false;
    host.hooks.push((e) => {
      if (e.name !== "importActivities" || crashed) return;
      const rows = e.args[0] as { date: string }[];
      if (e.phase === "before") rows.splice(0, rows.length, ...rows.filter((r) => r.date < before));
      else {
        crashed = true;
        throw new Error("crash");
      }
    });
  },
  /** The add-on crashes after the nth storage write of a key starting `prefix`. */
  crashAfterSet(prefix: string, nth: number) {
    let n = 0;
    host.hooks.push((e) => {
      if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith(prefix) && ++n === nth) throw new Error("crash");
    });
  },
  /** The add-on crashes before the nth storage delete. */
  crashBeforeDelete(nth: number) {
    let n = 0;
    host.hooks.push((e) => {
      if (e.name === "storageDelete" && e.phase === "before" && ++n === nth) throw new Error("crash");
    });
  },
  /** Drops every test hook but the write watch. */
  clearHooks() {
    host.hooks = host.hooks.slice(0, 1);
  },
  /**
   * Another account with a saved history: `from`'s account and record copied under a new ID and
   * name, listed at position `at` in Wealthfolio's accounts (so the panel lists it there).
   */
  addSavedAccount(from: string, name: string, at: number) {
    const source = host.accounts.find((a) => a.id === from)!;
    const id = `saved-${name.toLowerCase()}-${host.accounts.length}`;
    host.accounts.splice(at, 0, { ...source, id, name });
    host.storage.set(accountKey(id), host.storage.get(accountKey(from))!);
    return id;
  },
  /** Every Worker constructor refuses (on), as a policy that forbids workers would; or not (off). */
  refuseWorkers(on: boolean) {
    globalThis.Worker = on ? (class { constructor() { throw new Error("refused"); } } as unknown as typeof Worker) : RealWorker;
  },
  /**
   * From now on, each time the page's write turn ends (its root loses data-writing), what the page
   * shows at that moment: whether a check is running, and whether Import can be pressed.
   */
  watchTurnEnds() {
    turnEnds.length = 0;
    checkOwners.length = 0;
    turnWatch?.disconnect();
    turnWatch = new MutationObserver((records) => {
      for (const r of records) {
        if (r.oldValue !== null && !(r.target as Element).hasAttribute("data-writing")) {
          const b = document.querySelector<HTMLButtonElement>("[data-import]");
          turnEnds.push({ checking: document.querySelector('[role="status"][aria-busy="true"]') !== null, importEnabled: b ? !b.disabled : null });
        }
      }
    });
    turnWatch.observe(document.getElementById("root")!.firstElementChild!, { attributes: true, attributeFilter: ["data-writing"], attributeOldValue: true });
  },
  turnEnds: () => [...turnEnds],
  checkOwners: () => [...checkOwners],
  /**
   * React's renders are held from the moment the next result of this job kind ("parse" or
   * "analyse") reaches the page, until releaseRenders: what the page sets from it waits unshown.
   */
  holdRendersOnResult(kind: "selection" | "analyse") {
    holdOnResult = kind;
  },
  rendersHeld: () => renderGate.held(),
  releaseRenders() {
    holdOnResult = undefined;
    renderGate.release();
  },
  refusedWrites: () => refusedWrites,
  spellingReleasePending: () => { observeSpellingRelease(); return spelling.pending; },
  spellingReleaseDue: () => {
    observeSpellingRelease();
    const settings = document.querySelector('section[aria-label="Settings"]');
    return spelling.pending && settings?.getAttribute("aria-busy") === "false" && !settings.hasAttribute("data-settings-scanning");
  },
  /** Each call to Wealthfolio takes this long (as a real one does), so each stage shows. */
  setLatency(ms: number) {
    host.hooks.push(async (e) => {
      if (e.phase === "before") await new Promise((r) => setTimeout(r, ms));
    });
  },
  /** The next call of this name rejects, as Wealthfolio unreachable would. */
  failNext(name: string, arg?: string) {
    let done = false;
    host.hooks.push((e) => {
      if (!done && e.phase === "before" && e.name === name && (arg === undefined || e.args[0] === arg)) {
        done = true;
        throw new Error("unreachable");
      }
    });
  },
  failAssetOwnerCleanup(isin: string) {
    harness.failNext("storageDelete", assetOwnerKey(harness.mapping(isin)!.assetId!));
  },
  interruptFinalForget(id: string, deleteLands: boolean, omitAccount = false) {
    const key = accountKey(id);
    let done = false;
    host.hooks.push((e) => {
      if (done || e.name !== "storageDelete" || e.args[0] !== key || e.phase !== (deleteLands ? "after" : "before")) return;
      done = true;
      if (omitAccount) {
        host.accounts = host.accounts.filter((account) => account.id !== id);
        harness.failAccountRecord(id);
      } else {
        harness.failNext("storageGet", key);
        harness.failNext("storageGet", key);
      }
      throw new Error("unreachable");
    });
  },
  removeAccountRecordAfterRead(id: string) {
    const key = accountKey(id);
    host.hooks.push((e) => {
      if (e.phase === "after" && e.name === "storageGet" && e.args[0] === key) host.storage.delete(key);
    });
  },
  interruptListingSwitch(isin: string, failure: "verification" | "lost reply" | "rejected write", failReadBack = true) {
    const key = listingKey(isin);
    let written = false;
    let done = false;
    host.hooks.push((e) => {
      if (done) return;
      const writing = e.name === "storageSet" && e.args[0] === key;
      if (writing && e.phase === "after") written = true;
      const interrupt = failure === "verification"
        ? written && e.name === "storageGet" && e.args[0] === INDEX_KEY && e.phase === "before"
        : writing && e.phase === (failure === "lost reply" ? "after" : "before");
      if (!interrupt) return;
      done = true;
      if (failReadBack) {
        harness.failNext("storageGet", key);
        harness.failNext("storageGet", INDEX_KEY);
      }
      throw new Error("unreachable");
    });
  },
  /** The next lock request rejects before entering the write. */
  failNextLock() {
    const locks = deps.locks;
    const run = locks.run;
    locks.run = async () => {
      locks.run = run;
      throw new Error("unreachable");
    };
  },
  /**
   * Every read of the confirmed listings' index rejects, until clearHooks: Settings' own read
   * (its listings list) fails, and nothing a check or an import does reads it.
   */
  listingRefreshFailures: 0,
  failListingRefreshAfterConfirm(isin: string) {
    harness.listingRefreshFailures = 0;
    let saved = false;
    let settingsReads = 0;
    host.hooks.push((e) => {
      if (e.phase === "after" && e.name === "storageSet" && e.args[0] === listingKey(isin)) saved = true;
      if (saved && e.phase === "before" && e.name === "listAccounts") settingsReads++;
      if (settingsReads > 0 && e.phase === "before" && e.name === "storageGet" && e.args[0] === "isins") {
        settingsReads--;
        harness.listingRefreshFailures++;
        throw new Error("unreachable");
      }
    });
  },
  failListingsIndex() {
    host.hooks.push((e) => {
      if (e.phase === "before" && e.name === "storageGet" && e.args[0] === "isins") throw new Error("unreachable");
    });
  },
  failAccountRecord(id: string) {
    host.hooks.push((e) => {
      if (e.phase === "before" && e.name === "storageGet" && e.args[0] === accountKey(id)) throw new Error("unreachable");
    });
  },
  failAccountsReadAfterRelease(id: string) {
    const key = accountKey(id);
    host.hooks.push((e) => {
      if (e.phase === "after" && e.name === "storageDelete" && e.args[0] === key) harness.failNext("listAccounts");
    });
  },
  /**
   * The next checkImport rejects (after the import's staging), and so does the record read after it:
   * the failed import can't tell whether its batch is open.
   */
  failCheckImportThenStatus() {
    let stage = 0;
    host.hooks.push((e) => {
      if (e.phase !== "before") return;
      if (stage === 0 && e.name === "checkImport") {
        stage = 1;
        throw new Error("unreachable");
      }
      if (stage === 1 && e.name === "storageGet") {
        stage = 2;
        throw new Error("unreachable");
      }
    });
  },
  /** Which build's errors the fake gives: "web" says not_found for a deleted asset. */
  setBuild(build: "web" | "desktop") {
    host.build = build;
  },
  /** An asset's ID by its symbol (the first). */
  assetIdOf: (symbol: string) => host.assets.find((a) => a.symbol === symbol)?.id ?? null,
  /** Analysis workers alive now, and started so far; blob URLs made and not revoked from this frame. */
  workers: () => ({ live: live.size, started, blobsLeft: blobs.size }),
  /** The next `n` analysis jobs fail in their worker. */
  refuseFirstSelectedFile() { unreadableSelectionFile = true; },
  holdNextSelection() { holdSelection = true; },
  failAnalyses(n: number) {
    failAnalyses = n;
  },
  /** The next `n` analysis jobs start in their worker and run on until cancelled. */
  longAnalyses(n: number) {
    longAnalyses = n;
  },
  hangAnalysis(after = 0) {
    analysesUntilHang = after;
    fastWorkerDeadline = true;
  },
  speedUpSettingsDeadline() {
    fastSettingsDeadline = true;
  },
  refuseOversizedReads() {
    File.prototype.arrayBuffer = function () {
      if (this.size > 5 * 1024 * 1024) throw new Error("oversized file was read");
      return readFileBytes.call(this);
    };
    File.prototype.slice = function (...args) {
      if (this.size > 5 * 1024 * 1024 && (args[1] ?? this.size) - (args[0] ?? 0) > 5 * 1024 * 1024) {
        throw new Error("oversized slice was requested");
      }
      return sliceFile.apply(this, args);
    };
  },
  afterListingChange(isin: string, action: "hold" | { unreadableAccount: string }) {
    let armed = false;
    host.hooks.push((event) => {
      if (!armed && event.name === "storageSet" && event.phase === "after" && event.args[0] === listingKey(isin)) {
        armed = true;
        if (action === "hold") harness.holdCalls("listAccounts", undefined, "read-back");
        else harness.failAccountRecord(action.unreadableAccount);
      }
    });
  },
  /** Every call of this name (and, given one, this first argument) waits until releaseCalls. */
  holdSettingsReadBack(isin: string) {
    let saved = false;
    let previous: string | undefined;
    const waiting: (() => void)[] = [];
    gates.set("later read-back", waiting);
    host.hooks.push(async (e) => {
      if (e.phase === "after" && e.name === "storageSet" && e.args[0] === listingKey(isin)) saved = true;
      if (e.phase !== "before") return;
      const precededByAccounts = previous === "listAccounts";
      previous = e.name;
      if (saved && precededByAccounts && e.name === "storageGet" && e.args[0] === "isins"
        && gates.get("later read-back") === waiting) await new Promise<void>((open) => waiting.push(open));
    });
  },
  holdListingReadBack(isin: string) {
    const key = listingKey(isin);
    let written = false;
    let reads = 0;
    const waiting: (() => void)[] = [];
    gates.set("targeted read-back", waiting);
    host.hooks.push(async (e) => {
      if (e.args[0] !== key) return;
      if (e.name === "storageSet" && e.phase === "after") written = true;
      // The confirmation checks the old owner and verifies the new owner and mapping. The optional
      // name save then re-reads the mapping before the card starts its own read-back.
      if (written && e.name === "storageGet" && e.phase === "before" && ++reads === 5) {
        await new Promise<void>((open) => waiting.push(open));
      }
    });
  },
  holdCalls(name: string, arg?: string, label = "", afterListingWrite?: string, phase: "before" | "after" = "before", ready = () => true) {
    let armed = afterListingWrite === undefined;
    const waiting: (() => void)[] = [];
    gates.set(label, waiting);
    host.hooks.push(async (e) => {
      if (e.phase === "after" && e.name === "storageSet" && afterListingWrite !== undefined && e.args[0] === listingKey(afterListingWrite)) armed = true;
      if (armed && e.phase === phase && e.name === name && (arg === undefined || e.args[0] === arg) && gates.get(label) === waiting && ready()) {
        await new Promise<void>((open) => waiting.push(open));
      }
    });
  },
  heldCalls: (label = "") => gates.get(label)?.length ?? 0,
  releaseCalls(label = "") {
    for (const open of gates.get(label) ?? []) open();
    gates.delete(label);
  },
  /**
   * The page's thread, watched for `ms`: the longest gap between 20 ms timer ticks. A blocked thread
   * (the analysis running here) shows as one long gap.
   */
  probe(ms: number): Promise<number> {
    return new Promise((resolve) => {
      let last = performance.now();
      let worst = 0;
      const timer = setInterval(() => {
        const now = performance.now();
        worst = Math.max(worst, now - last);
        last = now;
      }, 20);
      setTimeout(() => {
        clearInterval(timer);
        resolve(Math.round(worst));
      }, ms);
    });
  },
};

// Only the latest spelling release is pending; an import attempt or available Change retires it.
function observeSpellingRelease() {
  const settings = document.querySelector('section[aria-label="Settings"]');
  const refused = document.querySelector('[data-outcome="failed"][data-error="listing-spelling"]') !== null;
  const importing = document.querySelector("[data-stage]") !== null;
  const release = settings?.getAttribute("data-settings-release") ?? null;
  if ((importing && !spelling.importing) || (refused && !spelling.refused) || document.querySelector('[data-outcome="imported"]')) {
    spelling.pending = false;
    if (importing && !spelling.importing) spelling.seen = false;
  }
  spelling.importing = importing;
  spelling.refused = refused;
  if (refused) spelling.seen = true;
  if (release !== null && release !== spelling.release) {
    spelling.release = release;
    if (spelling.seen) spelling.pending = true;
  }
  if (spelling.pending && !refused) {
    const trigger = document.querySelector(`[data-mapping="${IND}"] [data-change-available]`);
    const card = document.querySelector(`[data-mapping-detail="${IND}"] [data-listing-card]`);
    if (trigger || (card && settings?.getAttribute("aria-busy") !== "true")) spelling.pending = false;
  }
}

/** Each import stage the page showed, in order (a MutationObserver sees every commit). */
const stagesSeen: string[] = [];
new MutationObserver(() => {
  const v = document.querySelector("[data-stage]")?.getAttribute("data-stage");
  if (v && stagesSeen.at(-1) !== v) stagesSeen.push(v);
  observeSpellingRelease();
}).observe(document, {
  subtree: true, childList: true, attributes: true,
  attributeFilter: ["data-stage", "data-outcome", "data-error", "data-settings-release", "data-settings-scanning", "aria-label", "aria-busy", "aria-disabled", "data-mapping", "data-mapping-detail", "data-change-available", "data-listing-card"],
});
const withStages = Object.assign(harness, {
  /** The stages seen since the last call. */
  stages: () => stagesSeen.splice(0),
});

declare global {
  interface Window {
    harness: typeof withStages;
  }
}
window.harness = withStages;
reset();
parent.postMessage({ ready: true }, "*");
