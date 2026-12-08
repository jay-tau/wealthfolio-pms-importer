// Test helper: a made-up Wealthfolio (the fake host, src/host/fake.ts) with the fixtures' three
// made-up securities searchable, and the host layer's deps on it: a fake clock, numbered randomness
// and a fresh lock queue. Drops go through the host layer exactly as step 8's screen will call it.

import { readFileSync } from "node:fs";
import { type Statement, readDrop } from "../../src/wealthspectrum/index.ts";
import { FakeHost, type FakeTicker, fakeClock, fakeRandom } from "../../src/host/fake.ts";
import {
  type Evaluation, type HostDeps, type ImportOutcome, KeyedQueue, confirmListing, createAccount, evaluateDrop, firstRunState, importDrop, searchListings,
  suggestListings, PendingHolds,
} from "../../src/host/index.ts";

export const TZ = "Asia/Kolkata";
export const IND = "INE000X01014";
export const POW = "INE000Y01012";
export const ETF = "INF000Z01018";
export const TEX = "INE000W01016";

const result = (symbol: string, quoteType: string, name: string, mic = "XNSE", suffix = ".NS", currency = "INR") => ({
  symbol: `${symbol}${suffix}`, canonicalSymbol: symbol, canonicalExchangeMic: mic, exchangeMic: mic, exchange: mic === "XNSE" ? "NSE" : "BSE",
  currency, quoteType, shortName: name, longName: name, providerId: "YAHOO", providerSymbol: `${symbol}${suffix}`, score: 1,
});

/** Made-up search results: each ISIN finds its NSE listing, and a BSE listing ranked above it for one. */
export const TICKERS: FakeTicker[] = [
  { isins: [IND], result: result("EXIND", "EQUITY", "EXAMPLE INDUSTRIES LTD") },
  { isins: [POW], result: result("EXPOW", "EQUITY", "EXAMPLE POWER LTD", "XBOM", ".BO") },
  { isins: [POW], result: result("EXPOW", "EQUITY", "EXAMPLE POWER LTD") },
  { isins: [ETF], result: result("EXAMC", "EQUITY", "EXAMPLE ASSET MANAGEMENT LTD") },
  { isins: [ETF], result: result("EXETF", "ETF", "EXAMPLE NIFTY ETF") },
  { isins: [TEX], result: result("EXTEX", "EQUITY", "EXAMPLE TEXTILES LTD") },
];

export interface World {
  host: FakeHost;
  deps: HostDeps;
  clock: ReturnType<typeof fakeClock>;
}

export function world(): World {
  const host = new FakeHost();
  host.timezoneSetting = TZ;
  host.tickers = TICKERS.map((t) => ({ ...t, result: { ...t.result } }));
  // Today is after every fixture and generated date: nothing is future-dated unless a test says so.
  const clock = fakeClock(Date.parse("2027-06-01T00:00:00Z"));
  host.now = () => clock.now();
  return { host, clock, deps: { host, clock, random: fakeRandom(), locks: new KeyedQueue(), holds: new PendingHolds() } };
}

/**
 * A fresh deps on the same host, as after a page reload: a new lock queue, Wealthfolio's event
 * listeners gone, the clock and randomness kept.
 */
export const restart = (w: World): World => {
  w.host.restart();
  return { ...w, deps: { ...w.deps, locks: new KeyedQueue(), holds: new PendingHolds() } };
};

const FIX = "tests/fixtures/";
export const read = (p: string) => readFileSync(FIX + p, "utf8");
export function statementOf(files: Record<string, string> | string[]): Statement {
  const d = readDrop(Object.values(files).map(read));
  if (!d.statement || d.problems.length) throw new Error(`fixture doesn't parse: ${d.problems.map((p) => p.code).join(",")}`);
  return d.statement;
}

/**
 * The first-run questions answered as a user would: a new account (or the remembered one), and each
 * card's preselected listing. Returns the account ID.
 */
/**
 * The first run, each listing its search's preselection, but for the ISINs `typed` names: those take
 * the existing asset a typed search finds with exactly that symbol (a migrated asset, say).
 */
export async function answerFirstRun(w: World, statement: Statement, typed: Record<string, string> = {}): Promise<string> {
  let state = await firstRunState(w.deps, statement);
  let accountId = state.account?.id;
  if (accountId === undefined) {
    const created = await createAccount(w.host, w.deps.locks, state.fingerprint);
    if (!created.ok) throw new Error(`account not created: ${created.reason}`);
    accountId = created.account.id;
  }
  for (const q of state.listingQuestions) {
    const symbol = typed[q.isin];
    let option;
    if (symbol !== undefined) {
      const s = await searchListings(w.host, q.isin, symbol);
      option = s.options.find((o) => o.result.isExisting === true && o.result.canonicalSymbol === symbol);
      if (!option) throw new Error("the typed search didn't find the asset");
    } else {
      const s = await suggestListings(w.host, q.isin);
      if (s.preselected === undefined) throw new Error("no preselected listing");
      option = s.options[s.preselected];
    }
    const r = await confirmListing(w.host, w.deps.locks, q.isin, option);
    if (!r.ok) throw new Error(`listing not confirmed: ${r.reason}`);
  }
  state = await firstRunState(w.deps, statement);
  if (!state.done) throw new Error("first run not done");
  return accountId;
}

/** Evaluate the drop as the screen would, then press Import. */
export async function drop(w: World, accountId: string, statement: Statement): Promise<{ screen: Evaluation; outcome: ImportOutcome }> {
  const screen = await evaluateDrop(w.deps, accountId, statement);
  return { screen, outcome: await importDrop(w.deps, screen) };
}
