// Child process for tests/core-match-dense.test.ts: the check report (spec §6) on a dense drop,
// timed. Mode "lots": n identical pending ₹1 buys (made up) with matching Open Lots, as CSV
// through the parser (C8's matching). Mode "sales": n identical one-share sales on one day, each
// its own Sale Ref group, against n identical one-share lots (C9's matching), the replay given
// directly. Prints one JSON line: { n, ms, statuses, findings }.

import { type AccountFacts, type ReplayItem, checkDrop } from "../../src/core/index.ts";
import { Decimal } from "../../src/wealthspectrum/index.ts";
import { csvDrop } from "./csv-drop.ts";
import { analyse, emptyFake } from "./stored-fake.ts";

const n = Number(process.argv[2]);
const mode = process.argv[3];
const D = Decimal.parse;
const ISIN = "INF000Z01018";
const listings = { [ISIN]: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF", assetId: "asset-exetf" } };
const account: AccountFacts = { isActive: true, isArchived: false, currency: "INR", accountType: "SECURITIES", trackingMode: "TRANSACTIONS", foreignActivities: 0 };
const day = "2026-11-16";

let st;
let analysis;
let built;
if (mode === "lots") {
  st = csvDrop({ from: day, to: day, trades: Array.from({ length: n }, () => ({ date: day, settle: "2026-11-17", price: "1" })), rows: [{ kind: "dep", date: day, amount: "100000", balance: "100000" }] });
  ({ built, analysis } = analyse(emptyFake(), st, listings, "Asia/Kolkata"));
} else if (mode === "sales") {
  const st0 = csvDrop({ from: day, to: day, trades: [{ date: day, price: "1" }], rows: [{ kind: "dep", date: day, amount: "100000", balance: "100000" }, { kind: "buy", date: day, amount: "1", balance: "99999" }] });
  const a = analyse(emptyFake(), st0, listings, "Asia/Kolkata");
  built = a.built;
  const item = (type: string, k: number, amount: string): ReplayItem => ({ origin: "rebuilt", recordId: `${type}-${k}`, type, localDate: day, instant: `${day}T03:30:01+00:00`, dayOrder: k, isin: ISIN, quantity: D("1"), amount: D(amount), cash: D("0") });
  analysis = { ...a.analysis, replay: [...Array.from({ length: n }, (_, k) => item("BUY", k, "1")), ...Array.from({ length: n }, (_, k) => item("SELL", n + k, "2"))] };
  const row = { ...st0.realised[0], saleRef: "", isin: ISIN, name: "EXAMPLE NIFTY 50 ETF", saleDate: day, saleQuantity: D("1"), saleAmount: D("2"), purchaseDate: day, purchaseQuantity: D("1"), purchaseAmount: D("1"), gain: D("1"), position: 0, source: { file: 4, record: 2, line: 2 } };
  st = { ...st0, openLots: [], openLotTotals: [], realised: Array.from({ length: n }, (_, k) => ({ ...row, saleRef: `SR${k}`, position: k })) };
} else if (mode === "dated-sales" || mode === "compatible-sales") {
  // "dated-sales": n one-share sales at ₹2 on one day, each relieving a ₹1 lot bought on its own
  // earlier date (round 3, Codex 1). "compatible-sales": n one-share sales whose proceeds differ by
  // fractions of a paisa, all from ₹1 lots of one date, and n gains groups each fitting every sale.
  const st0 = csvDrop({ from: day, to: day, trades: [{ date: day, price: "1" }], rows: [{ kind: "dep", date: day, amount: "100000", balance: "100000" }, { kind: "buy", date: day, amount: "1", balance: "99999" }] });
  const a = analyse(emptyFake(), st0, listings, "Asia/Kolkata");
  built = a.built;
  const dated = mode === "dated-sales";
  const dateOf = (k: number) => (dated ? new Date(Date.UTC(2000, 0, 1) + k * 86_400_000).toISOString().slice(0, 10) : "2026-11-13");
  const step = (k: number) => D("0.000002").mul(D(String(k)));
  const item = (type: string, k: number, date: string, amount: Decimal): ReplayItem => ({ origin: type === "SELL" ? "rebuilt" : "stored", recordId: `${type}-${k}`, type, localDate: date, instant: `${date}T03:30:01+00:00`, dayOrder: k, isin: ISIN, quantity: D("1"), amount, cash: D("0") });
  analysis = { ...a.analysis, replay: [
    ...Array.from({ length: n }, (_, k) => item("BUY", k, dateOf(k), D("1"))),
    ...Array.from({ length: n }, (_, k) => item("SELL", n + k, day, dated ? D("2") : D("2").add(step(k)))),
  ] };
  const row = { ...st0.realised[0], saleRef: "", isin: ISIN, name: "EXAMPLE NIFTY 50 ETF", saleDate: day, saleQuantity: D("1"), purchaseQuantity: D("1"), purchaseAmount: D("1"), position: 0, source: { file: 4, record: 2, line: 2 } };
  st = { ...st0, openLots: [], openLotTotals: [], realised: Array.from({ length: n }, (_, k) => ({
    ...row, saleRef: `SR${k}`, position: k, purchaseDate: dateOf(dated ? n - 1 - k : 0),
    saleAmount: dated ? D("2") : D("2").add(step(n - 1 - k)), gain: dated ? D("1") : D("1").add(step(n - 1 - k)),
  })) };
} else throw new Error(`unknown mode ${mode}`);

const t0 = performance.now();
const rep = checkDrop({ statement: st, built, analysis, account });
const ms = performance.now() - t0;
console.log(JSON.stringify({ n, ms: Math.round(ms), statuses: Object.fromEntries(rep.checks.map((c) => [c.check, c.status])), findings: rep.checks.reduce((t, c) => t + c.findings.length, 0) }));
