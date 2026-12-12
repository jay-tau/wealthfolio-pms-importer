// The made-up securities' search results, shared by the Node tests (host-world.ts) and the browser
// harness (tests/browser/harness.tsx), which can't read files: no Node imports here.

import type { FakeTicker } from "../../src/host/fake.ts";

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
  { result: result("EXPOW", "EQUITY", "EXAMPLE POWER LTD") },
  { isins: [ETF], result: result("EXAMC", "EQUITY", "EXAMPLE ASSET MANAGEMENT LTD") },
  { isins: [ETF], result: result("EXETF", "ETF", "EXAMPLE NIFTY 50 ETF") },
  { isins: [TEX], result: result("EXTEX", "EQUITY", "EXAMPLE TEXTILES LTD") },
];


export const EXCHANGE_ASSET = {
  date: "2026-12-12",
  listings: {
    [IND]: ["EXIND", "", "share", "EXAMPLE INDUSTRIES LTD"],
    [POW]: ["EXPOW", "EXPOW", "share", "EXAMPLE POWER LTD"],
    [ETF]: ["EXETF", "", "fund", "EXAMPLE NIFTY 50 ETF"],
    [TEX]: ["EXTEX", "", "share", "EXAMPLE TEXTILES LTD"],
  },
};
