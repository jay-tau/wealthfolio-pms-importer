import { assertProblemText } from "./support/problem-text.ts";
// Hegel properties of the real parser (spec §11): parse(render(period)) gives back the generated
// period's statement fields, for any period and for every drop of a consecutive chain, and layouts
// tampered in ways the layouts doc doesn't allow are refused with a fixed problem that never echoes
// the file's text.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type Decimal, type Problem, type ProblemCode, type Statement, readDrop } from "../src/wealthspectrum/index.ts";
import { addDays, dec, dmy, plain, weekday } from "./support/decimal.ts";
import { parseCsv } from "./support/layout.ts";
import { type History, type Period, SECURITIES, consecutive, histories, periods, slice } from "./support/period.ts";
import { type ReportKind, type Rendered, render } from "./support/render.ts";
import { tamperings } from "./support/tamper.ts";

const s = (d: Decimal) => d.toString();

/** The statement fields a period's files print, in file order, as plain strings. */
function expected(p: Period) {
  const tsOrder = [true, false].flatMap((settled) =>
    [false, true].flatMap((etf) => p.ts.filter((r) => r.settled === settled && r.trade.security.etf === etf)));
  const lots = [false, true].flatMap((etf) => p.openLots.lots.filter((l) => l.security.etf === etf));
  const totals = [];
  if (p.openLots.listed) totals.push({ label: "Shares-Listed Total", ...p.openLots.listed });
  if (p.openLots.etf) totals.push({ label: "Shares-Equity ETF Total", ...p.openLots.etf });
  for (const label of ["Equity Total", "Detailed Total", ""]) totals.push({ label, ...p.openLots.overall });
  const amounts = (a: { buySell: bigint; income: bigint; expenses: bigint; depWith: bigint; balance: bigint }) => ({
    buySell: plain(a.buySell), income: plain(a.income), expenses: plain(a.expenses), depWith: plain(a.depWith), balance: plain(a.balance),
  });
  const names = new Map<string, string>();
  for (const l of lots) names.set(l.security.name, l.security.isin);
  for (const g of p.gains) names.set(g.sale.security.name, g.sale.security.isin);
  return {
    period: { from: p.from, to: p.to },
    clientCode: p.clientCode,
    trades: tsOrder.map((r, position) => ({
      side: r.trade.side === "Buy" ? "BUY" : "SELL", tradeDate: r.trade.tradeDate, settlementDate: r.trade.settlementDate,
      name: r.trade.security.name, exchange: r.trade.exchange, quantity: plain(r.trade.quantity), unitPrice: plain(r.trade.unitPrice),
      brkg: plain(r.trade.brkg), stt: plain(r.stt), settlementAmount: plain(r.settlementAmount), settled: r.settled, position,
    })),
    ledger: p.bank.rows.map((r) => ({
      kind: r.kind, tranDate: r.tranDate, setDate: r.setDate, name: r.security?.name, ...amounts(r),
    })),
    openingBalance: p.bank.opening === undefined ? undefined : plain(p.bank.opening),
    footers: { bankTotal: amounts(p.bank.totals), grandTotal: amounts(p.bank.totals) },
    openLots: lots.map((l) => ({
      group: l.security.etf ? "Shares-Equity ETF" : "Shares-Listed", name: l.security.name, isin: l.security.isin, buyDate: l.buyDate,
      quantity: plain(l.quantity), unitCost: plain(l.unitCost), totalCost: plain(l.totalCost),
    })),
    openLotTotals: totals.map((t) => ({ label: t.label, quantity: plain(t.quantity), totalCost: plain(t.totalCost) })),
    realised: p.gains.map((g, position) => ({
      isin: g.sale.security.isin, name: g.sale.security.name, saleDate: g.sale.tradeDate, saleQuantity: plain(g.quantity),
      saleAmount: plain(g.saleAmount), purchaseDate: g.buy.tradeDate, purchaseQuantity: plain(g.quantity),
      purchaseAmount: plain(g.purchaseAmount), gain: plain(g.gain), position,
    })),
    appraisal: p.appraisal ? { cash: plain(p.appraisal.cash), recPayable: plain(p.appraisal.recPayable) } : undefined,
    capitalFlows: p.capital?.map((c) => ({ kind: "Cash Deposits", tranDate: c.date, setDate: c.date, credit: plain(c.credit), debit: "0" })),
    isinByName: [...names].sort(),
  };
}

/** The parsed statement in the same shape: decimals as strings, no source positions or Sale Refs. */
function parsed(st: Statement) {
  return {
    period: st.period,
    clientCode: st.clientCode,
    trades: st.trades.map(({ source: _, ...t }) => ({ ...t, quantity: s(t.quantity), unitPrice: s(t.unitPrice), brkg: s(t.brkg), stt: s(t.stt), settlementAmount: s(t.settlementAmount) })),
    ledger: st.ledger.map(({ source: _, ...r }) => ({
      kind: r.kind, tranDate: r.tranDate, setDate: r.setDate, name: r.name,
      buySell: s(r.buySell), income: s(r.income), expenses: s(r.expenses), depWith: s(r.depWith), balance: s(r.balance),
    })),
    openingBalance: st.openingBalance && s(st.openingBalance),
    footers: Object.fromEntries(Object.entries(st.footers).map(([k, a]) => [k, {
      buySell: s(a.buySell), income: s(a.income), expenses: s(a.expenses), depWith: s(a.depWith), balance: s(a.balance),
    }])),
    openLots: st.openLots.map(({ source: _, ...l }) => ({ ...l, quantity: s(l.quantity), unitCost: s(l.unitCost), totalCost: s(l.totalCost) })),
    openLotTotals: st.openLotTotals.map((t) => ({ label: t.label, quantity: s(t.quantity), totalCost: s(t.totalCost) })),
    realised: st.realised.map(({ source: _, saleRef: __, ...g }) => ({
      ...g, saleQuantity: s(g.saleQuantity), saleAmount: s(g.saleAmount), purchaseQuantity: s(g.purchaseQuantity),
      purchaseAmount: s(g.purchaseAmount), gain: s(g.gain),
    })),
    appraisal: st.appraisal && { cash: s(st.appraisal.cash), recPayable: s(st.appraisal.recPayable) },
    capitalFlows: st.capitalFlows?.map(({ source: _, ...c }) => ({ ...c, credit: s(c.credit), debit: s(c.debit) })),
    isinByName: [...st.isinByName].sort(),
  };
}

const plainJson = (x: unknown) => JSON.parse(JSON.stringify(x));

/** Parses a period's rendered files in file order and checks the statement against the period. */
function roundTrip(p: Period): Statement {
  const d = readDrop(Object.values(render(p)));
  assert.deepEqual(d.problems, [], `${p.from}–${p.to}`);
  assert.deepEqual(plainJson(parsed(d.statement!)), plainJson(expected(p)), `${p.from}–${p.to}`);
  return d.statement!;
}

test("parse(render(period)) gives back the period's statement fields", () =>
  hegel.test((tc) => {
    const p = tc.draw(periods());
    const files = render(p);
    const kinds = Object.keys(files) as ReportKind[];
    const order = tc.draw(gs.permutations(kinds));
    const d = readDrop(order.map((k) => files[k]!));
    assert.deepEqual(d.problems, []);
    assert.deepEqual(plainJson(parsed(d.statement!)), plainJson(expected(p)));
    // Each report is recognised by its content, wherever it is in the drop: statement.files is exactly
    // the dropped kinds, each at its position in the drop, and nothing else.
    assert.deepStrictEqual(d.statement!.files, Object.fromEntries(order.map((k, i) => [k, i + 1])));
    // Rows of one sale share a Sale Ref, and different sales have different ones.
    const bySale = new Map<string, string>();
    p.gains.forEach((g, i) => {
      const key = `${g.sale.seq}`;
      const ref = d.statement!.realised[i].saleRef;
      assert.equal(bySale.get(key) ?? ref, ref);
      bySale.set(key, ref);
    });
    assert.equal(new Set(bySale.values()).size, bySale.size);
  }));

/** Open Lots with every lot row's Unit Cost (the field after Buy Date and Quantity) edited. */
const editUnitCosts = (openLots: string, edit: (cost: string) => string) =>
  openLots.replace(/^(.*,\d\d\/\d\d\/\d{4},(?:"[^"]*"|[^,]*),)("[^"]*"|[^,]*)/gm, (_, before: string, cost: string) => before + edit(cost));
const dropLastZero = (cost: string) => cost.replace(/0("?)$/, "$1");
const dropZeros = (cost: string) => cost.replace(/\.?0+("?)$/, "$1");

test("Open Lots Unit Costs printed without one or all of their trailing zeros read the same", () => {
  // Generated costs rarely end in 0, so the edits themselves are checked on fixed rows.
  const row = (qty: string, cost: string) => `EXAMPLE,ZZ0001,17/11/2026,${qty},${cost},304.10,110.5000,`;
  for (const [cost, one, all] of [["101.3900", "101.390", "101.39"], ["100.0000", "100.000", "100"], ['"1,200.0500"', '"1,200.050"', '"1,200.05"'], ["101.3941", "101.3941", "101.3941"]]) {
    for (const qty of ["3.000", '"3,000.000"']) {
      assert.deepEqual([dropLastZero, dropZeros].map((f) => editUnitCosts(row(qty, cost), f)), [row(qty, one), row(qty, all)]);
    }
  }
  hegel.test((tc) => {
    const files = render(tc.draw(periods()));
    const whole = readDrop(Object.values(files));
    for (const edit of [dropLastZero, dropZeros]) {
      assert.deepEqual(readDrop(Object.values({ ...files, openLots: editUnitCosts(files.openLots!, edit) })), whole);
    }
  });
});

// ---- discarded fields (spec §2.1, §10)

/** Extra text a synthetic value may carry, so quoting, commas and number-like text are exercised. */
const NOISE = ["", ", Esq.", ' "Jr"', " A/C 0000 1111", "; 5,000.00 cr"];

/** The files with a distinct synthetic value (`ZQ<n>X`, plus drawn noise) in every field the parser
 * discards: manager, address, captions' client text, scheme names, the Bank Book's name, bank,
 * account, broker, narration and reference fields, Open Lots' account and unread columns, Capital
 * Gain/Loss client name, codes, rates and references, Open Lots total rows' Market Value and Unrealized
 * Gain/Loss, the Appraisal's equity rows and unread cash
 * columns, and the Capital Register's narration and market-value columns. Line counts are kept (the
 * address keeps four lines), so file positions don't move. */
function injectDiscarded(files: Rendered, tc: TestCase): { files: Rendered; markers: string[] } {
  const markers: string[] = [];
  const mark = () => {
    const m = `ZQ${markers.length}X`;
    markers.push(m);
    return m + tc.draw(gs.sampledFrom(NOISE));
  };
  const out: Rendered = {};
  for (const [kind, text] of Object.entries(files) as [ReportKind, string][]) {
    const recs = parseCsv(text).records.map((r) => r.map((f) => f.value));
    const set = (i: number, cols: number[]) => {
      for (const c of cols) recs[i][c] = mark();
    };
    const address = () => (recs[1][0] = [mark(), mark(), mark(), mark()].join("\n"));
    const caption = (i: number) => {
      const m = /^(Account : \S+ +)\S/.exec(recs[i][0])!;
      recs[i][0] = m[1] + mark();
    };
    const rows = (from: number, pick: (r: string[]) => boolean, cols: (r: string[]) => number[]) => {
      for (let i = from; i < recs.length; i++) if (pick(recs[i])) set(i, cols(recs[i]));
    };
    const DATE = /^\d\d\/\d\d\/\d{4}$/;
    switch (kind) {
      case "transactionStatement":
        set(0, [0]);
        address();
        caption(4);
        set(5, [0]);
        break;
      case "bankBook":
        set(0, [0]);
        address();
        set(4, [0]);
        rows(6, (r) => DATE.test(r[5]), (r) => [1, 2, 3, 7, 8, 15, 16, 17, 18, ...(r[4] === "Buy" || r[4] === "Sell" || r[4] === "Sec. Tran. Tax" ? [] : [9])]);
        break;
      case "openLots":
        set(0, [0]);
        address();
        caption(4);
        set(5, [0]);
        rows(9, (r) => DATE.test(r[2]), () => [1, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
        // Total rows: Market Value and Unrealized Gain/Loss (columns 8 and 9) aren't kept.
        rows(9, (r) => r[1] === "" && r[2] === "" && r[3] !== "", () => [7, 8]);
        break;
      case "capitalGainLoss":
        rows(1, () => true, () => [1, 3, 6, 8, 11, 16, 18, 19, 20, 21, 23, 24]);
        break;
      case "portfolioAppraisal": {
        caption(1);
        set(2, [0]);
        let i = 9;
        for (; recs[i][0] !== ""; i++) set(i, [0, 1, 2, 4, 5, 6, 7, 8]);
        rows(i, (r) => r[0] === "" || r[0] === "Cash" || r[0] === "Cash Rec/Payable", (r) => (r[0] === "" ? [5, 6, 7, 8] : [1, 5, 6, 7, 8]));
        break;
      }
      case "capitalRegister":
        caption(1);
        set(2, [0]);
        rows(6, (r) => r[0] === "Cash Deposits", () => [3, 6, 7, 8, 9]);
        break;
    }
    const field = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    out[kind] = recs.map((r) => r.map(field).join(",")).join("\n") + "\n";
  }
  return { files: out, markers };
}

/** Each part of the statement has exactly the allowlisted keys of spec §2.1 (plus file positions):
 * a parser that keeps another column fails here even if the value is equal in every drop. */
function assertKeys(st: Statement, files: Rendered) {
  const keys = (x: object) => Object.keys(x).sort();
  const want = (...k: string[]) => k.sort();
  const top = ["period", "clientCode", "trades", "ledger", "footers", "sources", "openLots", "openLotTotals", "realised", "isinByName", "files"];
  for (const k of ["openingBalance", "appraisal", "capitalFlows"]) if (k in st) top.push(k);
  assert.deepEqual(keys(st), want(...top), "statement");
  const amounts = want("buySell", "income", "expenses", "depWith", "balance");
  for (const t of st.trades) {
    assert.deepEqual(keys(t), want("side", "tradeDate", "settlementDate", "name", "exchange", "quantity", "unitPrice", "brkg", "stt", "settlementAmount", "settled", "position", "source"), "trade");
  }
  for (const r of st.ledger) {
    assert.deepEqual(keys(r), want("kind", "tranDate", "setDate", ...(r.kind === "Cash Deposits" ? [] : ["name"]), ...amounts, "source"), `${r.kind} row`);
  }
  assert.deepEqual(keys(st.footers), want("bankTotal", "grandTotal"));
  for (const a of Object.values(st.footers)) assert.deepEqual(keys(a), amounts, "footer");
  for (const l of st.openLots) assert.deepEqual(keys(l), want("group", "name", "isin", "buyDate", "quantity", "unitCost", "totalCost", "source"), "lot");
  for (const t of st.openLotTotals) assert.deepEqual(keys(t), want("label", "quantity", "totalCost"), "Open Lots total");
  for (const g of st.realised) {
    assert.deepEqual(keys(g), want("saleRef", "isin", "name", "saleDate", "saleQuantity", "saleAmount", "purchaseDate", "purchaseQuantity", "purchaseAmount", "gain", "position", "source"), "gains row");
  }
  if (st.appraisal) assert.deepEqual(keys(st.appraisal), want("cash", "recPayable"), "appraisal");
  // Positions of the single-row figures only: the footers always, the Opening Balance and the
  // Appraisal's cash rows when there are.
  const sourceKeys = ["bankTotal", "grandTotal", ...("openingBalance" in st ? ["opening"] : []), ...(st.appraisal ? ["appraisalCash", ...(/^Cash Rec\/Payable,/m.test(files.portfolioAppraisal ?? "") ? ["appraisalRecPayable"] : [])] : [])];
  assert.deepEqual(keys(st.sources), want(...sourceKeys, ...(/^Opening Balance,/m.test(files.capitalRegister ?? "") ? ["capitalOpening"] : [])), "sources");
  for (const src of Object.values(st.sources)) assert.deepEqual(keys(src), want("file", "record", "line"), "source");
  for (const c of st.capitalFlows ?? []) assert.deepEqual(keys(c), want("kind", "tranDate", "setDate", "credit", "debit", "source"), "capital flow");
  for (const s of [...st.trades, ...st.ledger, ...st.openLots, ...st.realised, ...(st.capitalFlows ?? [])]) assert.deepEqual(keys(s.source), want("file", "record", "line"));
}

test("synthetic values in discarded fields change nothing in the result and appear nowhere in it", () =>
  hegel.test((tc) => {
    const p = tc.draw(periods());
    const files = render(p);
    const clean = readDrop(Object.values(files));
    const { files: noisy, markers } = injectDiscarded(files, tc);
    for (const m of markers) assert.ok(Object.values(noisy).some((t) => t!.includes(m)), `${m} was injected`);
    const d = readDrop(Object.values(noisy));
    // The complete public result: per-file results, problems and the statement, sources included.
    assert.deepEqual(d, clean);
    assert.deepEqual(d.files, Object.keys(files).map((kind, i) => ({ file: i + 1, kind, problems: [] })));
    assert.deepEqual(plainJson(parsed(d.statement!)), plainJson(expected(p)));
    const json = JSON.stringify(d, (_, v) => (v instanceof Map ? [...v] : v));
    for (const m of markers) assert.ok(!json.includes(m), `${m} reached the result`);
    assertKeys(d.statement!, files);
    tc.note(`${markers.length} synthetic values`);
  }));

test("every drop of a consecutive chain parses back, from the inception and from a Saturday after a Friday", () => {
  let saturdays = 0;
  hegel.test(
    (tc) => {
      const h = tc.draw(histories({ maxDays: 8 }));
      const starts = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 7 }), { maxSize: 4 })).sort((a, b) => a - b);
      const drops = consecutive(h, starts);
      for (const [i, p] of drops.entries()) {
        const st = roundTrip(p);
        // Only the first drop starts at the inception, without an Opening Balance row; every later one
        // has one, dated its `from` (the parser refuses any other date).
        assert.equal(st.openingBalance === undefined, i === 0, `${p.from}: Opening Balance row`);
        if (weekday(p.from) === 6) saturdays++;
      }
    },
    { testCases: 200 },
  );
  assert.ok(saturdays > 0, "a drop starting on a Saturday was generated");
});

// ---- the layouts doc's optional and grouped forms

const sec = (n: string) => SECURITIES.find((x) => x.name === n)!;

test("a Transaction Statement without the Settled section parses (every trade in the period pending)", () => {
  const I = sec("EXAMPLE INDUSTRIES LTD");
  const closes = Object.fromEntries(SECURITIES.map((x) => [x.isin, dec("100")]));
  const h: History = {
    clientCode: "ZZ0001", inception: "2026-11-16", days: ["2026-11-16", "2026-11-17"], rounding: "half-even",
    deposits: [{ seq: 100, date: "2026-11-16", amount: dec("1000") }, { seq: 101, date: "2026-11-17", amount: dec("50") }],
    trades: [
      { seq: 0, side: "Buy", security: I, exchange: "NSE", tradeDate: "2026-11-16", settlementDate: "2026-11-16", quantity: dec("5"),
        unitPrice: dec("100"), brkg: dec("0.01"), sttExact: dec("0.5") },
      { seq: 1, side: "Sell", security: I, exchange: "NSE", tradeDate: "2026-11-17", settlementDate: "2026-11-18", quantity: dec("2"),
        unitPrice: dec("101"), brkg: dec("0.01"), sttExact: dec("0.202") },
    ],
    closes: { "2026-11-16": closes, "2026-11-17": closes },
  };
  const p = slice(h, "2026-11-17", "2026-11-17");
  assert.ok(!render(p).transactionStatement!.includes("Current Period Settled  Transactions"));
  const st = roundTrip(p);
  assert.deepEqual(st.trades.map((t) => [t.side, t.settled]), [["SELL", false]]);
  assert.ok(st.appraisal);
});

test("grouped, quoted percentages and quantities in the Appraisal and Capital Gain/Loss parse", () => {
  const I = sec("EXAMPLE INDUSTRIES LTD");
  const E = sec("EXAMPLE NIFTY 50 ETF");
  const closes = { [I.isin]: dec("100"), [E.isin]: dec("210.03"), INE000Y01012: dec("100"), INE000W01016: dec("100") };
  const h: History = {
    clientCode: "ZZ0001", inception: "2026-11-16", days: ["2026-11-16", "2026-11-17"], rounding: "half-even",
    deposits: [{ seq: 100, date: "2026-11-16", amount: dec("200000") }],
    trades: [
      { seq: 0, side: "Buy", security: E, exchange: "NSE", tradeDate: "2026-11-16", settlementDate: "2026-11-16", quantity: dec("1"),
        unitPrice: dec("10"), brkg: dec("0.03"), sttExact: 0n },
      { seq: 1, side: "Buy", security: I, exchange: "NSE", tradeDate: "2026-11-16", settlementDate: "2026-11-16", quantity: dec("1200"),
        unitPrice: dec("100"), brkg: dec("0.01"), sttExact: dec("120") },
      { seq: 2, side: "Sell", security: I, exchange: "NSE", tradeDate: "2026-11-17", settlementDate: "2026-11-18", quantity: dec("1100"),
        unitPrice: dec("102"), brkg: dec("0.01"), sttExact: dec("112.2") },
    ],
    closes: { "2026-11-16": closes, "2026-11-17": closes },
  };
  const p = slice(h, "2026-11-16", "2026-11-17");
  const files = render(p);
  // ETF: 1 at 10.03, priced 210.03: % G/L 1,994.02%.
  assert.ok(files.portfolioAppraisal!.includes('"1,994.02%"'), files.portfolioAppraisal);
  assert.ok(files.capitalGainLoss!.includes(',"1,100",'), files.capitalGainLoss);
  const st = roundTrip(p);
  assert.equal(st.realised[0].purchaseQuantity.toString(), "1100");
});

test("an Opening Balance not dated `from` is refused", () => {
  const h: History = {
    clientCode: "ZZ0001", inception: "2026-11-16", days: ["2026-11-16", "2026-11-17", "2026-11-18"], rounding: "half-even",
    deposits: [{ seq: 100, date: "2026-11-16", amount: dec("1000") }],
    trades: ["2026-11-16", "2026-11-17", "2026-11-18"].map((day, seq) => ({
      seq, side: "Buy" as const, security: sec("EXAMPLE NIFTY 50 ETF"), exchange: "NSE" as const, tradeDate: day, settlementDate: day,
      quantity: dec("1"), unitPrice: dec("20"), brkg: dec("0.01"), sttExact: 0n,
    })),
    closes: Object.fromEntries(["2026-11-16", "2026-11-17", "2026-11-18"].map((d) => [d, Object.fromEntries(SECURITIES.map((x) => [x.isin, dec("20")]))])),
  };
  const files = render(slice(h, "2026-11-17", "2026-11-18"));
  assert.match(files.bankBook!, /,Opening Balance,17\/11\/2026,17\/11\/2026,/);
  for (const date of ["16/11/2026,17/11/2026", "17/11/2026,16/11/2026", "18/11/2026,18/11/2026"]) {
    const d = readDrop(Object.values({ ...files, bankBook: files.bankBook!.replace(",Opening Balance,17/11/2026,17/11/2026,", `,Opening Balance,${date},`) }));
    assert.deepEqual(d.problems.map((x) => [x.code, x.report, x.record]), [["opening-date", "bankBook", 7]], date);
  }
});

// ---- tampered layouts

/** Text injected by tamperings; it must never appear in a problem. */
const MARK = "ZQXJ";

interface Tampering {
  name: string;
  /** Any of these codes shows the tampering was caught. */
  codes: ProblemCode[];
  apply: (files: Rendered, tc: TestCase) => Rendered | undefined;
}

/** Lines of a file that are whole records after the four-line quoted address, if any. */
function recordLines(text: string): { lines: string[]; first: number } {
  const lines = text.slice(0, -1).split("\n");
  const end = lines.findIndex((l) => l.startsWith('INDIA"'));
  return { lines, first: end + 1 };
}
const join = (lines: string[]) => lines.join("\n") + "\n";

function editLine(kind: ReportKind, pick: (lines: string[], first: number) => number[], edit: (line: string) => string | null) {
  return (files: Rendered, tc: TestCase): Rendered | undefined => {
    const text = files[kind];
    if (!text) return undefined;
    const { lines, first } = recordLines(text);
    const candidates = pick(lines, first);
    if (candidates.length === 0) return undefined;
    const i = tc.draw(gs.sampledFrom(candidates));
    const changed = edit(lines[i]);
    if (changed === lines[i]) return undefined;
    if (changed === null) lines.splice(i, 1);
    else lines[i] = changed;
    return { ...files, [kind]: join(lines) };
  };
}

const allLines = (lines: string[], first: number) => lines.map((_, i) => i).filter((i) => i >= first);
const KINDS: ReportKind[] = ["transactionStatement", "bankBook", "openLots", "capitalGainLoss", "portfolioAppraisal", "capitalRegister"];
const HEADER_LINE: Record<ReportKind, RegExp> = {
  transactionStatement: /^Transaction Description,Tran Date,Settlement/,
  bankBook: /^Code,Name,/,
  openLots: /^,Account,Buy Date/,
  capitalGainLoss: /^Remarks,/,
  portfolioAppraisal: /^Security,Quantity/,
  capitalRegister: /^Transaction Description,Tran Date,Set Date/,
};

const TAMPERINGS: Tampering[] = [
  ...KINDS.flatMap((kind): Tampering[] => [
    {
      name: `${kind}: a column heading renamed`,
      codes: ["header-changed", "unrecognised"],
      apply: editLine(kind, (ls) => ls.map((_, i) => i).filter((i) => HEADER_LINE[kind].test(ls[i])),
        (l) => l.replace(/(Quantity|Balance|Tran Date|Sale Amount|Security|Code)/, `$1 ${MARK}`)),
    },
    {
      name: `${kind}: a record with an extra field`,
      codes: ["field-count", "unrecognised", "header-changed"],
      apply: editLine(kind, allLines, (l) => `${l},${MARK}`),
    },
    {
      name: `${kind}: a record with its first field removed`,
      codes: ["field-count", "unrecognised", "header-changed", "title-changed", "unknown-section", "bad-date", "bad-number", "bad-cell",
        "unexpected-row", "missing-row", "unknown-row-kind", "unknown-total-row", "period-line", "bad-isin", "unseen-gains-kind"],
      apply: editLine(kind, allLines, (l) => l.slice(l.indexOf(",") + 1)),
    },
    {
      name: `${kind}: a date printed in ISO form`,
      codes: ["bad-date", "period-line"],
      apply: editLine(kind, (ls, f) => allLines(ls, f).filter((i) => /\d\d\/\d\d\/\d{4}/.test(ls[i])),
        (l) => l.replace(/(\d\d)\/(\d\d)\/(\d{4})/, "$3-$2-$1")),
    },
    {
      name: `${kind}: Windows line endings`,
      codes: ["encoding"],
      apply: (files) => (files[kind] ? { ...files, [kind]: files[kind]!.replace(/\n/g, "\r\n") } : undefined),
    },
    {
      name: `${kind}: dropped twice`,
      codes: ["duplicate-kind"],
      apply: (files) => (files[kind] ? { ...files, [`${kind}2`]: files[kind] } as Rendered : undefined),
    },
  ]),
  {
    name: "Bank Book: an unknown row kind",
    codes: ["unknown-row-kind"],
    apply: editLine("bankBook", (ls, f) => allLines(ls, f).filter((i) => /^ZZ0001,.*,(Buy|Sell|Cash Deposits|Sec\. Tran\. Tax),/.test(ls[i])),
      (l) => l.replace(/,(Buy|Sell|Cash Deposits|Sec\. Tran\. Tax),/, `,${MARK} Dividend,`)),
  },
  {
    name: "Bank Book: an unknown total row",
    codes: ["unknown-total-row"],
    apply: editLine("bankBook", (ls) => ls.map((_, i) => i).filter((i) => ls[i].startsWith("Bank Total ")),
      (l) => `${MARK} Day Total,,,,,,,,,,0.00,0.00,0.00,0.00,0.00,,,,\n${l}`),
  },
  {
    name: "Bank Book: the final empty record removed",
    codes: ["missing-row"],
    apply: (files) => ({ ...files, bankBook: files.bankBook!.replace(/,{18}\n$/, "") }),
  },
  {
    name: "Transaction Statement: an unknown section label",
    codes: ["unknown-section", "missing-row"],
    apply: editLine("transactionStatement", (ls, f) => allLines(ls, f).filter((i) => i > f + 4), (l) => `${MARK} Cancelled Transactions,,,,,,,,,\n${l}`),
  },
  {
    name: "Transaction Statement: an unknown row kind",
    codes: ["unknown-row-kind"],
    apply: editLine("transactionStatement", (ls, f) => allLines(ls, f).filter((i) => /^(Buy|Sell),/.test(ls[i])), (l) => l.replace(/^(Buy|Sell)/, `${MARK}`)),
  },
  {
    name: "Transaction Statement: a Settlement Amount with three decimals",
    codes: ["bad-number"],
    apply: editLine("transactionStatement", (ls, f) => allLines(ls, f).filter((i) => /^(Buy|Sell),/.test(ls[i])), (l) => l.replace(/(\d)("?)$/, "$10$2")),
  },
  {
    name: "Transaction Statement: a trade on another exchange",
    codes: ["unknown-exchange"],
    apply: editLine("transactionStatement", (ls, f) => allLines(ls, f).filter((i) => /^(Buy|Sell),/.test(ls[i])), (l) => l.replace(/,(NSE|BSE),/, ",MCX,")),
  },
  {
    name: "Open Lots: an unknown total row",
    codes: ["unknown-total-row"],
    apply: editLine("openLots", (ls) => ls.map((_, i) => i).filter((i) => /^Shares-(Listed|Equity ETF) Total,/.test(ls[i])),
      (l) => `Shares-Listed Sub ${MARK} Total,,,1.000,,1.00,,1.00,0.00,,,,,,,\n${l}`),
  },
  {
    name: "Open Lots: an unknown asset class",
    codes: ["unknown-section"],
    apply: editLine("openLots", (ls) => ls.map((_, i) => i).filter((i) => ls[i].startsWith("Equity Total,")), (l) => `${MARK} Debt,,,,,,,,,,,,,,,\n${l}`),
  },
  {
    name: "Open Lots: an ISIN that isn't one",
    codes: ["bad-isin"],
    apply: editLine("openLots", (ls, f) => allLines(ls, f).filter((i) => /,IN[EF]000/.test(ls[i])), (l) => l.replace(/,IN([EF])000/, ",I$1000")),
  },
  {
    name: "Capital Gain/Loss: an unseen Remarks",
    codes: ["unseen-gains-kind"],
    apply: editLine("capitalGainLoss", (ls) => ls.map((_, i) => i).filter((i) => i > 0), (l) => l.replace(/^[^,]+/, `${MARK} Unlisted`)),
  },
  {
    name: "Capital Gain/Loss: an unseen Security Type",
    codes: ["unseen-gains-kind"],
    apply: editLine("capitalGainLoss", (ls) => ls.map((_, i) => i).filter((i) => i > 0), (l) => l.replace(",Shares,", ",ETF,")),
  },
  {
    name: "Capital Gain/Loss: a Security whose ISIN suffix differs",
    codes: ["security-isin-mismatch"],
    apply: editLine("capitalGainLoss", (ls) => ls.map((_, i) => i).filter((i) => i > 0), (l) => l.replace(/-IN([EF])000/, "-IN$1111")),
  },
  {
    name: "Portfolio Appraisal: an unknown cash row",
    codes: ["unknown-row-kind"],
    apply: editLine("portfolioAppraisal", (ls) => ls.map((_, i) => i).filter((i) => ls[i].startsWith("Cash Rec/Payable,")), (l) => l.replace("Cash Rec/Payable", `${MARK} Margin`)),
  },
  {
    name: "Capital Register: an unknown row kind",
    codes: ["unknown-row-kind"],
    apply: editLine("capitalRegister", (ls) => ls.map((_, i) => i).filter((i) => ls[i].startsWith("Cash Deposits,")), (l) => l.replace("Cash Deposits", `${MARK} Withdrawal`)),
  },
  {
    name: "Bank Book: a different period",
    codes: ["period-differs"],
    apply: (files, tc) => {
      const m = / To (\d\d)\/(\d\d)\/(\d{4}),/.exec(files.bankBook!)!;
      const to = `${m[3]}-${m[2]}-${m[1]}`;
      return { ...files, bankBook: files.bankBook!.replace(m[0], ` To ${dmy(addDays(to, tc.draw(gs.integers({ minValue: 1, maxValue: 9 }))))},`) };
    },
  },
  {
    name: "Open Lots: another client's caption",
    codes: ["client-code-differs"],
    apply: (files) => ({ ...files, openLots: files.openLots!.replace("Account : ZZ0001 ", "Account : ZZ0009 ") }),
  },
  {
    name: "a required report left out",
    codes: ["missing-transaction-statement", "missing-bank-book", "missing-open-lots", "missing-capital-gain-loss"],
    apply: (files, tc) => {
      const required = (["transactionStatement", "bankBook", "openLots", "capitalGainLoss"] as const).filter((k) => files[k]);
      const k = tc.draw(gs.sampledFrom([...required]));
      const { [k]: _, ...rest } = files;
      return rest;
    },
  },
];

function assertFixed(problems: Problem[]) {
  for (const p of problems) {
    assertProblemText(p);
    assert.ok(!p.message.includes(MARK) && !p.message.includes("ZZ00") && !p.message.includes("EXAMPLE"));
  }
}

test("tampered layouts are refused with a fixed problem that doesn't echo the file", () =>
  hegel.test((tc) => {
    const p = tc.draw(periods());
    const files = render(p);
    const t = tc.draw(gs.sampledFrom(TAMPERINGS));
    const tampered = t.apply(files, tc);
    tc.assume(tampered !== undefined);
    tc.note(t.name);
    const d = readDrop(Object.values(tampered!));
    assert.equal(d.statement, undefined, `${t.name}: no statement`);
    assert.ok(d.problems.some((x) => t.codes.includes(x.code)), `${t.name}: expected one of ${t.codes.join(", ")}; got ${d.problems.map((x) => x.code).join(", ")}`);
    assertFixed(d.problems);
  }, { testCases: 400 }));

test("every tampering applies to some period", () => {
  const applied = new Set<string>();
  hegel.test((tc) => {
    const files = render(tc.draw(periods()));
    for (const t of TAMPERINGS) if (t.apply(files, tc)) applied.add(t.name);
  }, { testCases: 60 });
  assert.deepEqual(TAMPERINGS.map((t) => t.name).filter((n) => !applied.has(n)), []);
});

test("the generator's tampered variants: C1 and C2 ones are refused by the parser, the others parse", () =>
  hegel.test((tc) => {
    const p = tc.draw(periods());
    // The stored state it's dropped onto (which only steers the C4 and C5 tamperings away from
    // committed days): nothing in the period committed, or committed through one of its days.
    const days = p.history.days.filter((d) => d >= p.from && d <= p.to);
    const committedTo = tc.draw(gs.sampledFrom([undefined, ...days]));
    for (const v of tamperings(p, committedTo)) {
      const d = readDrop(Object.values(render(v.period)));
      assertFixed(d.problems);
      if (v.check === "C1") assert.deepEqual(d.problems.map((x) => x.code), ["group-total"], v.description);
      else if (v.check === "C2") {
        // Open Lots as of the day before `to`: the drop names the as-of date, and the file refuses each
        // lot bought after it (on `to`).
        const after = v.period.openLots.lots.filter((l) => l.buyDate > v.period.openLots.asOf).length;
        assert.deepEqual(d.problems.map((x) => x.code), ["as-of-differs", ...Array<string>(after).fill("buy-date-after-as-of")], v.description);
      }
      else assert.deepEqual(d.problems, [], `${v.check}: ${v.description} is for a later check, not the parser`);
    }
  }));
