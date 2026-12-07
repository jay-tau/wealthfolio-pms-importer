// Child process for tests/core-match-dense.test.ts: the check report (spec §6) on a dense drop,
// timed. Mode "lots": n identical pending ₹1 buys (made up) with matching Open Lots, as CSV
// through the parser (C8's matching). Mode "sales": n identical one-share sales on one day, each
// its own Sale Ref group, against n identical one-share lots (C9's matching), the replay given
// directly. Prints one JSON line: { n, ms, statuses, findings }.

import { type AccountFacts, type ReplayItem, checkDrop, fifoReplay } from "../../src/core/index.ts";
import { Decimal } from "../../src/wealthspectrum/index.ts";
import { csvDrop } from "./csv-drop.ts";
import { analyse, emptyFake } from "./stored-fake.ts";

const n = Number(process.argv[2]);

/** Money with two decimals from paise. */
const rupees = (paise: number) => `${Math.floor(paise / 100)}.${String(paise % 100).padStart(2, "0")}`;
interface Shape {
  lots: string[]; sales: { quantity: string; amount: string }[]; nudge?: (k: number) => string; nudgeCost?: (k: number) => string; scramble?: boolean; forward?: boolean;
  /** A wrong gain printed on relief j of sale k (the group then fails, so its diagnostics run). */
  wrongGain?: (k: number, j: number) => string;
  /** The groups printed as given (Purchase Amount and gain per row, Sale Amount ₹15), not from the disposals. */
  printed?: { purchaseAmount: string; gain: string }[][];
}

/** Codex's (round 8) asymmetric-capacity groups: see "asymmetric" below. */
function asymmetric(n: number): Shape {
  const lots = Array.from({ length: 2 * n }, (_, i) => [rupees(i < n ? 1000 : 1001), "11", "12", "13"]).flat();
  const sales = Array.from({ length: 2 * n }, () => ({ quantity: "4", amount: "60" }));
  // Paisa offsets per relief: every combination of −1, 0, +1 on the last three, after a given first,
  // whose sum lies in [lo, hi].
  const offsets: number[][] = [];
  for (const a of [-1, 0, 1]) for (const b of [-1, 0, 1]) for (const c of [-1, 0, 1]) offsets.push([a, b, c]);
  const vs = (first: number[], lo: number, hi: number) => first.flatMap((x) => offsets.map((o) => [x, ...o]).filter((v) => {
    const sum = v.reduce((t, k) => t + k, 0);
    return sum >= lo && sum <= hi;
  }));
  const fitsEither = vs([0, 1], -1, 2).flatMap((c) => vs([-1, 0], -2, 1).map((g) => [c, g])).slice(0, n);
  const fitsFirst = Array.from({ length: n }, () => [[-1, 0, 0, 0], [1, 0, 0, 0]]);
  const printed = [...fitsEither, ...fitsFirst].map(([c, g]) => c.map((v, j) => ({ purchaseAmount: rupees(1000 + j * 100 + v), gain: rupees(500 - j * 100 + g[j]) })));
  return { lots, sales, printed };
}
const SHAPES: Record<string, (n: number) => Shape> = {
  // Codex's: n one-share sales at ₹15, relieving lots at distinct costs (₹10.00, ₹10.02, …).
  "equal-proceeds": (n) => ({ lots: Array.from({ length: n }, (_, k) => rupees(1000 + 2 * k)), sales: Array.from({ length: n }, () => ({ quantity: "1", amount: "15" })) }),
  // Equal costs (₹10), distinct proceeds (₹15.00, ₹15.02, …).
  "equal-costs": (n) => ({ lots: Array.from({ length: n }, () => "10"), sales: Array.from({ length: n }, (_, k) => ({ quantity: "1", amount: rupees(1500 + 2 * k) })) }),
  // Both distinct, on a diagonal.
  diagonal: (n) => ({ lots: Array.from({ length: n }, (_, k) => rupees(1000 + 2 * k)), sales: Array.from({ length: n }, (_, k) => ({ quantity: "1", amount: rupees(1500 + 2 * k) })) }),
  // Proceeds a paisa apart (each group's window holds three sales), every other group printed a
  // paisa low: overlapping windows that a careless greedy pass would chain through.
  chain: (n) => ({ lots: Array.from({ length: n }, () => "10"), sales: Array.from({ length: n }, (_, k) => ({ quantity: "1", amount: rupees(1500 + k) })), nudge: (k) => (k % 2 ? "-0.01" : "0") }),
  // One sale of n shares relieving n lots at distinct costs: the row assignment inside one group.
  "one-sale-distinct": (n) => ({ lots: Array.from({ length: n }, (_, k) => rupees(1000 + 2 * k)), sales: [{ quantity: String(n), amount: rupees(1500 * n) }] }),
  // One sale of n shares relieving n identical lots.
  "one-sale-identical": (n) => ({ lots: Array.from({ length: n }, () => "10"), sales: [{ quantity: String(n), amount: rupees(1500 * n) }] }),
  // The chain on cost: proceeds equal (₹15), costs a paisa apart, every other group printed a paisa
  // high on Purchase Amount: the greedy order (by proceeds) gives no help.
  "cost-chain": (n) => ({ lots: Array.from({ length: n }, (_, k) => rupees(1000 + k)), sales: Array.from({ length: n }, () => ({ quantity: "1", amount: "15" })), nudgeCost: (k) => (k % 2 ? "0.01" : "0") }),
  // Both chains at once, the groups in a scrambled order.
  shuffled: (n) => ({ lots: Array.from({ length: n }, (_, k) => rupees(1000 + k)), sales: Array.from({ length: n }, (_, k) => ({ quantity: "1", amount: rupees(1500 + k) })), nudge: (k) => (k % 3 === 1 ? "-0.01" : "0"), nudgeCost: (k) => (k % 3 === 2 ? "0.01" : "0"), scramble: true }),
  // Codex's (round 5): pairs of one-share lots at ₹10 + ₹0.03k and ₹990 − ₹0.03k, each pair sold
  // for ₹300: equal totals, told apart only by their reliefs' costs.
  "equal-totals": (n) => ({ lots: Array.from({ length: n }, (_, k) => [rupees(1000 + 3 * k), rupees(99000 - 3 * k)]).flat(), sales: Array.from({ length: n }, () => ({ quantity: "2", amount: "300" })) }),
  // The same, the groups in FIFO order.
  "equal-totals-forward": (n) => ({ ...SHAPES["equal-totals"](n), forward: true }),
  // Beyond the windows (round 5): four-share sales whose reliefs share their dates, totals, cheapest
  // and dearest costs (₹10 and ₹990), differing only in the middle two: the matching budget's case.
  // Round 6 (Codex 1): one sale of n shares relieving n lots over 201 nearby costs, each row printed
  // with its own wrong gain: the group fails, and the diagnostics' row matching must stay bounded.
  "one-sale-diagnostics": (n) => ({
    lots: Array.from({ length: n }, (_, k) => rupees(1000 + (k % 201))), sales: [{ quantity: String(n), amount: rupees(1500 * n) }],
    wrongGain: (_k, j) => rupees(2 + (j % 9_000)),
    // Each Sale Amount a paisa high: within a row's tolerance, but the group's total is past its
    // window, so the predicate never runs and only the diagnostics match the rows.
    nudge: () => "0.01",
  }),
  "middle-costs": (n) => ({ lots: Array.from({ length: n }, (_, k) => ["10", rupees(49000 + 3 * k), rupees(49000 - 3 * k), "990"]).flat(), sales: Array.from({ length: n }, () => ({ quantity: "4", amount: "1200" })) }),
  // Every group fits every sale: proceeds within a paisa of each other (₹15.00 and ₹15.01), costs ₹10.
  // Codex's (round 8): 2n four-share sales at ₹60, n relieving lots at ₹10.00, ₹11, ₹12, ₹13 and n
  // at ₹10.01, ₹11, ₹12, ₹13. n groups fit either kind of sale (paisa offsets on each relief within
  // the totals' window); n fit only the first kind (Purchase Amount ₹9.99): the first kind is
  // saturated, and each augmenting search visits its many holders.
  asymmetric,
  "all-compatible": (n) => ({ lots: Array.from({ length: n }, () => "10"), sales: Array.from({ length: n }, (_, k) => ({ quantity: "1", amount: k % 2 ? "15.01" : "15" })) }),
};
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
} else if (mode === "lots-overlap") {
  // C8 (rounds 4, 5): n one-share lots bought on 13/11 at ₹10.00000, ₹10.00001, …, each row printed
  // from one (Unit Cost to 4 places, Total Cost to 2), so each row's effective cost interval (its
  // unit-cost band within its total-cost band) holds about 10 lots; the rows listed in reverse.
  const st0 = csvDrop({ from: day, to: day, trades: [{ date: day, price: "1" }], rows: [{ kind: "dep", date: day, amount: "100000", balance: "100000" }, { kind: "buy", date: day, amount: "1", balance: "99999" }] });
  const a = analyse(emptyFake(), st0, listings, "Asia/Kolkata");
  built = a.built;
  const cost = (k: number) => D("10").add(D("0.00001").mul(D(String(k))));
  analysis = { ...a.analysis, replay: Array.from({ length: n }, (_, k): ReplayItem => ({ origin: "stored", recordId: `BUY-${k}`, type: "BUY", localDate: "2026-11-13", instant: "2026-11-13T03:30:01+00:00", dayOrder: k, isin: ISIN, quantity: D("1"), amount: cost(k), cash: D("0") })) };
  const lot = { ...st0.openLots[0], isin: ISIN, buyDate: "2026-11-13", quantity: D("1") };
  st = { ...st0, realised: [], openLots: Array.from({ length: n }, (_, k) => ({ ...lot, unitCost: cost(n - 1 - k).round(4), totalCost: cost(n - 1 - k).round(2) })) };
} else if (mode.startsWith("shape:")) {
  // Adversarial but valid C9 shapes (round 4): one-share lots bought on 13/11 in order, sales on 16/11
  // relieving them FIFO; each sale's gains rows printed from its replayed disposals (exact, two
  // decimals), the groups listed in reverse. See SHAPES below for each.
  const shape = SHAPES[mode.slice(6)];
  if (!shape) throw new Error(`unknown shape ${mode}`);
  const { lots, sales, nudge, nudgeCost, scramble, forward, wrongGain, printed } = shape(n);
  const st0 = csvDrop({ from: day, to: day, trades: [{ date: day, price: "1" }], rows: [{ kind: "dep", date: day, amount: "100000", balance: "100000" }, { kind: "buy", date: day, amount: "1", balance: "99999" }] });
  const a = analyse(emptyFake(), st0, listings, "Asia/Kolkata");
  built = a.built;
  const item = (type: string, k: number, date: string, quantity: string, amount: string): ReplayItem => ({ origin: type === "SELL" ? "rebuilt" : "stored", recordId: `${type}-${k}`, type, localDate: date, instant: `${date}T03:30:01+00:00`, dayOrder: k, isin: ISIN, quantity: D(quantity), amount: D(amount), cash: D("0") });
  const replay = [...lots.map((c, k) => item("BUY", k, "2026-11-13", "1", c)), ...sales.map((x, k) => item("SELL", lots.length + k, day, x.quantity, x.amount))];
  analysis = { ...a.analysis, replay };
  const disposals = fifoReplay(replay).disposals;
  // The disposals' exact two-decimal amounts, as decimals.
  const plain = (f: { num: bigint; den: bigint }) => D(String(f.num * (1_000_000n / f.den))).mul(D("0.000001"));
  const row = { ...st0.realised[0], isin: ISIN, name: "EXAMPLE NIFTY 50 ETF", saleDate: day, saleQuantity: D("1"), purchaseQuantity: D("1"), purchaseDate: "2026-11-13", position: 0, source: { file: 4, record: 2, line: 2 } };
  // The disposals by sale, indexed once (CodeRabbit, PR #7: filtering per sale was quadratic setup).
  const bySale = new Map<string, typeof disposals>();
  for (const d of disposals) {
    const list = bySale.get(d.saleRecordId);
    if (list) list.push(d);
    else bySale.set(d.saleRecordId, [d]);
  }
  const groups = sales.map((_, k) => (bySale.get(`SELL-${lots.length + k}`) ?? []).map((d, j) => {
    const sa = plain(d.proceeds).add(D(nudge?.(k) ?? "0"));
    const pa = plain(d.cost).add(D(nudgeCost?.(k) ?? "0"));
    return { ...row, saleRef: `SR${k}`, saleQuantity: d.quantity, purchaseQuantity: d.quantity, saleAmount: sa, purchaseAmount: pa, gain: sa.sub(pa).add(D(wrongGain?.(k, j) ?? "0")) };
  }).reverse());
  if (printed) {
    groups.splice(0, groups.length, ...printed.map((g, k) => g.map((x) => ({ ...row, saleRef: `G${k}`, saleAmount: D("15"), purchaseAmount: D(x.purchaseAmount), gain: D(x.gain) }))));
  } else if (!forward) groups.reverse();
  // A fixed scramble (a multiplicative step through the indexes) instead of the reverse.
  if (scramble) {
    const order = Array.from({ length: groups.length }, (_, k) => (k * 7919) % groups.length);
    if (new Set(order).size === groups.length) groups.splice(0, groups.length, ...order.map((k) => groups[k]));
  }
  st = { ...st0, openLots: [], openLotTotals: [], realised: groups.flat() };
} else throw new Error(`unknown mode ${mode}`);

const t0 = performance.now();
const budget = process.argv[4] ? Number(process.argv[4]) : undefined;
const rep = checkDrop({ statement: st, built, analysis, account, ...(budget !== undefined ? { matchingBudget: budget } : {}) });
const ms = performance.now() - t0;
console.log(JSON.stringify({ n, ms: Math.round(ms), statuses: Object.fromEntries(rep.checks.map((c) => [c.check, c.status])), findings: rep.checks.reduce((t, c) => t + c.findings.length, 0), work: rep.matchingWork, codes: rep.checks.find((c) => c.check === "C9")!.findings.map((f) => f.code).slice(0, 5) }));
