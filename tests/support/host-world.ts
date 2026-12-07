// Test helper: a made-up Wealthfolio (the fake host, src/host/fake.ts) with the fixtures' three
// made-up securities searchable, and the host layer's deps on it: a fake clock, numbered randomness
// and a fresh lock queue. Drops go through the host layer exactly as step 8's screen will call it.

import { readFileSync } from "node:fs";
import { type Statement, readDrop } from "../../src/wealthspectrum/index.ts";
import { FakeHost, type FakeTicker, fakeClock, fakeRandom } from "../../src/host/fake.ts";
import {
  type Evaluation, type HostDeps, type ImportOutcome, KeyedQueue, confirmListing, createAccount, evaluateDrop, firstRunState, importDrop, suggestListings,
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
  const clock = fakeClock(1_000_000);
  return { host, clock, deps: { host, clock, random: fakeRandom(), locks: new KeyedQueue() } };
}

/** A fresh deps on the same host, as after a restart: a new lock queue, the clock and randomness kept. */
export const restart = (w: World): World => ({ ...w, deps: { ...w.deps, locks: new KeyedQueue() } });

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
export async function answerFirstRun(w: World, statement: Statement): Promise<string> {
  let state = await firstRunState(w.deps, statement);
  const accountId = state.account?.id ?? (await createAccount(w.host, w.deps.locks, state.fingerprint)).id;
  for (const q of state.listingQuestions) {
    const s = await suggestListings(w.host, q.isin);
    if (s.preselected === undefined) throw new Error("no preselected listing");
    const r = await confirmListing(w.host, w.deps.locks, q.isin, s.options[s.preselected]);
    if (!r.ok) throw new Error(`listing not confirmed: ${r.reason}`);
  }
  state = await firstRunState(w.deps, statement);
  if (!state.done) throw new Error("first run not done");
  return accountId;
}

/** Evaluate the drop as the screen would, then press Import. */
export async function drop(w: World, accountId: string, statement: Statement): Promise<{ screen: Evaluation; outcome: ImportOutcome }> {
  const screen = await evaluateDrop(w.host, accountId, statement);
  return { screen, outcome: await importDrop(w.deps, screen) };
}
