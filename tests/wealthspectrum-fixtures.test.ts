import { assertProblemText } from "./support/problem-text.ts";
// The real parser (src/wealthspectrum/) against the hand-written fixtures: every drop in every
// expected.json parses to what the expected file and NOTES.md imply at the statement level, and the
// refusal fixtures (scenario 7, and scenario 6's C1 and C2 tamperings) give the right problem.
// Activities and checks C3–C11 belong to later plan steps.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { Decimal, type Drop, type Problem, type Statement, UNSUPPORTED, readDrop, readReport } from "../src/wealthspectrum/index.ts";

const FIX = "tests/fixtures/";
const read = (p: string) => readFileSync(FIX + p, "utf8");
const D = (s: string) => Decimal.parse(s);
const manifest: { files: { path: string; report: string }[] } = JSON.parse(read("manifest.json"));

interface TradeRow {
  side: "BUY" | "SELL"; name: string; exchange: string; tradeDate: string; settlementDate: string; quantity: string;
  printedUnitPrice: string; brkg: string; stt: string; settlementAmount: string; bankAmount: string;
}
/** A check's result: `pass`, `fail`, `not-applicable` or `not-evaluated`, alone or with a `why`. */
type CheckResult = string | { result: string; why?: string; start?: { opening: string | null } };
interface Step {
  drop: string;
  /** The stored state before the drop; `record: null` is a first import. */
  state?: string | { record?: unknown };
  files?: Record<string, string>;
  period?: { from: string; to: string };
  clientCode?: string;
  openingBalance?: string;
  /** An array, or a sentence when the step reuses another scenario's activities. */
  activities?: { type: string; trade?: string; amount?: string; record?: unknown[]; date: string }[] | string;
  pendingAtTo?: string[];
  replay?: {
    lots?: { isin: string; buyDate: string; quantity: string; unitCost: string; cost: string }[];
    disposals?: { sale: string; buyDate: string; quantity: string; proceeds: string; cost: string; gain: string }[];
  };
  /** Per check, or one sentence for every check ("as scenario 1, all pass"). */
  checks?: Record<string, CheckResult> | string;
  restatement?: unknown;
  checkpoint?: { intervals?: Record<string, [string, string]> };
  message?: { mustNotContain: string[]; position: { record: number; line: number } };
}
interface Expected {
  scenario: number;
  /** The base chain's file, a table of trade IDs, or another expected file's table (`base`) plus the
   * scenario's `own` trades (a table, or IDs taken from `base`). */
  trades?: string | Record<string, TradeRow> | { base: string; own: Record<string, TradeRow> | string[] };
  securities?: Record<string, { isin: string }>;
  steps: Step[];
}

const base = JSON.parse(read("base-trades.json"));
const scenarios = readdirSync(FIX, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

/** The expected file a `trades.base` names, or undefined for the base chain's base-trades.json. */
function baseOf(e: Expected): Expected | undefined {
  const t = e.trades;
  if (t === undefined || typeof t === "string" || !("base" in t) || t.base === "base-trades.json") return undefined;
  return JSON.parse(read(t.base as string));
}

function tradeTable(e: Expected): Record<string, TradeRow> {
  const t = e.trades;
  if (t === undefined || typeof t === "string") return base.trades;
  if (!("own" in t)) return t as Record<string, TradeRow>;
  const from: Record<string, TradeRow> = baseOf(e) ? tradeTable(baseOf(e)!) : base.trades;
  if (!Array.isArray(t.own)) return { ...from, ...(t.own as Record<string, TradeRow>) };
  for (const id of t.own) assert.ok(from[id], `trade ${id} is in ${t.base}`);
  return from;
}

function securities(e: Expected): Record<string, { isin: string }> {
  const b = baseOf(e);
  return { ...(b ? securities(b) : base.securities), ...(e.securities ?? {}) };
}

/** A check's result. A sentence for every check counts as `pass` only when it says so. */
function result(step: Step, check: string): string | undefined {
  const c = step.checks;
  if (typeof c === "string") return /\ball pass\b/.test(c) ? "pass" : undefined;
  const r = c?.[check];
  return typeof r === "string" ? r : r?.result;
}

function dropOf(step: Step): Drop {
  return readDrop(Object.values(step.files!).map(read));
}

/** Refusals the parser must make, by scenario directory and drop name. */
const REFUSALS: Record<string, Record<string, { code: Problem["code"]; report: string }>> = {
  "s06-each-check": {
    "C1 tampered": { code: "group-total", report: "openLots" },
    "C2 tampered": { code: "as-of-differs", report: "openLots" },
  },
  "s07-unknown-rows": {
    "unknown Bank Book row kind": { code: "unknown-row-kind", report: "bankBook" },
    "unknown Transaction Statement section label": { code: "unknown-section", report: "transactionStatement" },
    "unknown Open Lots total row": { code: "unknown-total-row", report: "openLots" },
  },
};

const sameTrade = (p: Statement["trades"][number], t: TradeRow) =>
  p.side === t.side && p.name === t.name && p.exchange === t.exchange && p.tradeDate === t.tradeDate &&
  p.settlementDate === t.settlementDate && p.quantity.eq(D(t.quantity)) && p.unitPrice.eq(D(t.printedUnitPrice)) &&
  p.brkg.eq(D(t.brkg)) && p.stt.eq(D(t.stt)) && p.settlementAmount.eq(D(t.settlementAmount));

const within = (a: Decimal, b: Decimal, tol: string) => a.sub(b).abs().lte(D(tol));

type Disposal = NonNullable<NonNullable<Step["replay"]>["disposals"]>[number];

/** Why the gains rows aren't the expected disposals grouped by sale, or undefined if they are. Each
 * row is matched one-to-one to a disposal (sale's name and date, purchase date, quantities, and
 * amounts within ₹0.005), which names its sale ID; then each Sale Ref's rows must all be one sale's,
 * and each sale's rows must share one Sale Ref (C9 groups by Sale Ref). */
function saleGroupsProblem(rows: Statement["realised"], disposals: Disposal[], table: Record<string, TradeRow>): string | undefined {
  if (rows.length !== disposals.length) return `${rows.length} gains rows for ${disposals.length} disposals`;
  const saleOf = new Map<Statement["realised"][number], string>();
  for (const d of disposals) {
    const sale = table[d.sale];
    const row = rows.find((g) => !saleOf.has(g) && g.saleDate === sale.tradeDate && g.name === sale.name && g.purchaseDate === d.buyDate &&
      g.saleQuantity.eq(D(d.quantity)) && g.purchaseQuantity.eq(D(d.quantity)) && within(g.saleAmount, D(d.proceeds), "0.005") &&
      within(g.purchaseAmount, D(d.cost), "0.005") && within(g.gain, D(d.gain), "0.005"));
    if (!row) return `no gains row for ${d.sale} from ${d.buyDate}`;
    saleOf.set(row, d.sale);
  }
  const salesByRef = new Map<string, Set<string>>();
  const refsBySale = new Map<string, Set<string>>();
  for (const [row, sale] of saleOf) {
    salesByRef.set(row.saleRef, (salesByRef.get(row.saleRef) ?? new Set()).add(sale));
    refsBySale.set(sale, (refsBySale.get(sale) ?? new Set()).add(row.saleRef));
  }
  for (const [ref, sales] of salesByRef) if (sales.size !== 1) return `Sale Ref ${ref} groups rows of ${[...sales].sort().join(" and ")}`;
  for (const [sale, refs] of refsBySale) if (refs.size !== 1) return `${sale}'s rows have ${refs.size} Sale Refs`;
  return undefined;
}

/** How often each statement-level rule below was applied, so none passes vacuously. */
const applied = { legs: 0, c5Openings: 0, firstImports: 0, ledgerDates: 0, weekendFrom: 0 };

function checkStatement(dir: string, e: Expected, step: Step, s: Statement) {
  const label = `${dir} / ${step.drop}`;
  const table = tradeTable(e);
  if (step.period) assert.deepEqual(s.period, step.period, `${label}: period`);
  assert.equal(s.clientCode, step.clientCode ?? "ZZ0001", `${label}: client code`);
  const { from, to } = s.period;

  // Opening Balance: printed in a later period's Bank Book only, as the expected file gives it.
  if (step.openingBalance !== undefined) assert.equal(s.openingBalance?.toString(), step.openingBalance, `${label}: opening balance`);
  const c5 = typeof step.checks === "object" ? step.checks.C5 : undefined;
  const start = typeof c5 === "object" ? c5.start : undefined;
  if (start) {
    applied.c5Openings++;
    assert.equal(s.openingBalance?.toString() ?? null, start.opening === null ? null : D(start.opening).toString(), `${label}: C5 start's opening`);
  }
  // A first import that passes C2 has no Opening Balance row (spec §6).
  if (typeof step.state === "object" && step.state.record === null && result(step, "C2") === "pass") {
    applied.firstImports++;
    assert.equal(s.openingBalance, undefined, `${label}: no opening balance on a first import`);
  }
  // A period may start on a weekend (spec §7.2: the day after a Friday `to`); its Opening Balance
  // is dated that day, which the parser checks.
  if ([0, 6].includes(new Date(`${from}T00:00:00Z`).getUTCDay()) && s.openingBalance !== undefined) applied.weekendFrom++;
  // The interval keys a drop writes are its ledger dates: the Set Dates of its detail rows, never the
  // Opening Balance's date on its own (spec §3.4, §7.2).
  if (step.checkpoint?.intervals) {
    applied.ledgerDates++;
    assert.deepEqual(Object.keys(step.checkpoint.intervals).sort(), [...new Set(s.ledger.map((r) => r.setDate))].sort(), `${label}: ledger dates`);
  }

  // Trades: the activities' trades dated in the period, one parsed row each.
  if (Array.isArray(step.activities)) {
    const ids = step.activities.filter((a) => a.trade && table[a.trade].tradeDate >= from).map((a) => a.trade!);
    assert.equal(s.trades.length, ids.length, `${label}: trade count`);
    const left = [...ids];
    for (const t of s.trades) {
      const k = left.findIndex((id) => sameTrade(t, table[id]));
      assert.ok(k >= 0, `${label}: trade at record ${t.source.record} matches an expected trade`);
      const id = left.splice(k, 1)[0];
      assert.equal(t.settled, table[id].settlementDate <= to, `${label}: ${id} section`);
      if (step.pendingAtTo) assert.equal(!t.settled, step.pendingAtTo.includes(id), `${label}: ${id} pending at to`);
    }
    // Deposits: Cash Deposits rows are the DEPOSIT activities.
    const deposits = step.activities.filter((a) => a.type === "DEPOSIT").map((a) => `${a.date} ${a.amount}`).sort();
    const rows = s.ledger.filter((r) => r.kind === "Cash Deposits").map((r) => `${r.setDate} ${r.depWith}`).sort();
    assert.deepEqual(rows, deposits, `${label}: deposits`);
  }

  // Ledger legs: each Buy/Sell row is a trade's bank amount, each STT row a trade's STT (unless the
  // step is one where C4 fails on purpose, or a restated trade isn't in the table).
  const legsKnown = (result(step, "C4") ?? "pass") === "pass" && step.restatement === undefined;
  for (const r of legsKnown ? s.ledger : []) {
    if (r.kind === "Cash Deposits") continue;
    applied.legs++;
    const match = Object.values(table).some((t) => t.name === r.name && t.tradeDate === r.tranDate && t.settlementDate === r.setDate &&
      (r.kind === "Sec. Tran. Tax" ? D(t.stt).eq(r.expenses) : D(t.bankAmount).eq(r.buySell) && (r.kind === "Buy") === (t.side === "BUY")));
    assert.ok(match, `${label}: ledger record ${r.source.record} is a known trade leg`);
    assert.ok(r.setDate >= from && r.setDate <= to);
  }
  const last = s.ledger[s.ledger.length - 1];
  assert.ok(last.balance.eq(s.footers.grandTotal.balance) && s.footers.bankTotal.balance.eq(last.balance), `${label}: footers' balance`);
  assert.deepEqual(s.footers.bankTotal, s.footers.grandTotal, `${label}: Bank Total = Grand Total`);

  // Open Lots: the replay's lots at `to`, printed (unit cost to 4 dp, cost to the paisa).
  if (step.replay?.lots) {
    const want = step.replay.lots.map((l) => `${l.isin} ${l.buyDate} ${l.quantity} ${D(l.unitCost).round(4)}`).sort();
    const got = s.openLots.map((l) => `${l.isin} ${l.buyDate} ${l.quantity} ${l.unitCost}`).sort();
    assert.deepEqual(got, want, `${label}: open lots`);
    for (const l of s.openLots) {
      const r = step.replay.lots.find((x) => x.isin === l.isin && x.buyDate === l.buyDate && D(x.quantity).eq(l.quantity))!;
      assert.ok(within(l.totalCost, D(r.cost), "0.005"), `${label}: lot cost`);
    }
  }
  const labels = s.openLotTotals.map((t) => t.label);
  assert.deepEqual(labels.slice(-3), ["Equity Total", "Detailed Total", ""], `${label}: final total rows`);

  // Capital Gain/Loss: one row per disposal of a sale traded in the period, grouped by Sale Ref.
  if (step.replay?.disposals) {
    const disposals = step.replay.disposals.filter((d) => table[d.sale].tradeDate >= from);
    assert.equal(saleGroupsProblem(s.realised, disposals, table), undefined, label);
  }

  // Appraisal: Cash is the closing balance (C6 relies on it).
  if (s.appraisal && (result(step, "C6") ?? "pass") === "pass") assert.ok(s.appraisal.cash.eq(s.footers.grandTotal.balance), `${label}: appraisal cash`);
  if (s.capitalFlows) {
    assert.ok(s.capitalFlows.every((f) => f.debit.isZero()), `${label}: no debits`);
  }

  // ISINs by name: from Open Lots and Capital Gain/Loss, as in the security table.
  const secs = securities(e);
  for (const [name, isin] of s.isinByName) assert.equal(isin, secs[name]?.isin, `${label}: ISIN of ${name}`);
  for (const t of s.trades) assert.ok(s.isinByName.has(t.name), `${label}: ${t.name} has an ISIN`);
}

for (const dir of scenarios) {
  const e: Expected = JSON.parse(read(`${dir}/expected.json`));
  test(`${dir}: every drop parses as the expected file implies`, () => {
    let drops = 0;
    for (const step of e.steps) {
      if (!step.files) continue;
      drops++;
      const d = dropOf(step);
      const refusal = REFUSALS[dir]?.[step.drop];
      if (!refusal) {
        assert.deepEqual(d.problems.map((p) => p.message), [], `${dir} / ${step.drop}: no problems`);
        assert.ok(d.statement);
        checkStatement(dir, e, step, d.statement);
        continue;
      }
      assert.equal(d.statement, undefined, `${dir} / ${step.drop}: no statement`);
      const file = Object.keys(step.files).indexOf(refusal.report) + 1;
      assert.ok(d.problems.length >= 1);
      const p = d.problems.find((x) => x.code === refusal.code);
      assert.ok(p, `${dir} / ${step.drop}: a ${refusal.code} problem (got ${d.problems.map((x) => x.code).join(", ")})`);
      assert.equal(p.file, file, "names the file by its position");
      assert.equal(p.report, refusal.report);
      assert.equal(p.check, result(step, "C2") === "fail" ? "C2" : "C1", "the check the expected file fails");
      assert.equal(result(step, p.check!), "fail");
      if (step.message) {
        assert.deepEqual({ record: p.record, line: p.line }, step.message.position, "record and line");
        assert.ok(p.message.includes(UNSUPPORTED.replace(/\.$/, "")));
        for (const s of step.message.mustNotContain) assert.ok(!JSON.stringify(d).includes(s), `the label "${s}" isn't echoed`);
        assert.equal(d.problems.length, 1, "exactly one problem");
      }
      // Messages may include positions and the dates in period mismatches.
      for (const q of d.problems) assertProblemText(q);
    }
    assert.ok(drops > 0, `${dir}: a drop with files`);
  });
}

test("the statement-level rules above were each applied", () => {
  assert.ok(applied.legs >= 200, `ledger legs: ${applied.legs}`);
  assert.ok(applied.c5Openings >= 10, `C5 starts: ${applied.c5Openings}`);
  assert.ok(applied.firstImports >= 10, `first imports: ${applied.firstImports}`);
  assert.ok(applied.ledgerDates >= 15, `checkpoints: ${applied.ledgerDates}`);
  assert.ok(applied.weekendFrom >= 2, `weekend starts: ${applied.weekendFrom}`);
});

/** Fixture files the parser must refuse on their own, by the problem code: scenario 7's unknown rows
 * (its expected file names the record), scenario 6's C1 tampering (a group total that doesn't add up)
 * and its C2 tampering (as of 18/11, with a lot bought 19/11; its drop also names the as-of date). */
const REFUSED_FILES: Record<string, string> = {
  "tests/fixtures/s07-unknown-rows/bank-book.csv": "unknown-row-kind",
  "tests/fixtures/s07-unknown-rows/transaction-statement.csv": "unknown-section",
  "tests/fixtures/s07-unknown-rows/open-lots.csv": "unknown-total-row",
  "tests/fixtures/s06-each-check/c01-open-lots.csv": "group-total",
  "tests/fixtures/s06-each-check/c02-open-lots.csv": "buy-date-after-as-of",
};

test("every fixture CSV is recognised as its report and parses, except the deliberately refused ones", () => {
  assert.ok(manifest.files.length > 50);
  for (const { path, report } of manifest.files) {
    const r = readReport(readFileSync(path, "utf8"), 1);
    assert.equal(r.kind, report, `${path} is recognised as ${report}`);
    assert.deepEqual(r.problems.map((p) => p.code), REFUSED_FILES[path] ? [REFUSED_FILES[path]] : [], path);
  }
});

// ---- what the layouts doc fixes and the parser checks (edits of scenario 1's files)

/** The problems of one edited fixture file: code, record and column. */
function edited(path: string, edit: (lines: string[]) => string[]): [string, number | undefined, number | undefined][] {
  return readReport(edit(read(path).split("\n")).join("\n"), 1).problems.map((p) => [p.code, p.record, p.column]);
}
const sub = (from: string, to: string) => (ls: string[]) => ls.map((l) => (l.startsWith(from) ? to + l.slice(from.length) : l));

test("header rows are compared field by field: two headings merged into one quoted field are a changed header", () => {
  assert.deepEqual(edited("s01-inception/transaction-statement.csv", sub("Transaction Description,Tran Date,Settlement Date,Security,Exchg,Quantity,Unit Price,",
    'Transaction Description,Tran Date,Settlement Date,Security,Exchg,"Quantity,Unit Price",')), [["header-changed", 7, undefined]]);
  assert.deepEqual(edited("s01-inception/bank-book.csv", sub("Code,Name,Bank Account,", '"Code,Name",Bank Account,')), [["header-changed", 6, undefined]]);
  assert.deepEqual(edited("s01-inception/open-lots.csv", sub(",Account,Buy Date,Quantity,", ',Account,"Buy Date,Quantity",')), [["header-changed", 9, undefined]]);
  assert.deepEqual(edited("s01-inception/portfolio-appraisal.csv", sub("Security,Quantity,", '"Security,Quantity",')), [["header-changed", 7, undefined]]);
  assert.deepEqual(edited("s01-inception/capital-register.csv", sub("Transaction Description,Tran Date,Set Date,", '"Transaction Description,Tran Date",Set Date,')),
    [["header-changed", 6, undefined]]);
  // The Capital Gain/Loss file is recognised by its header alone.
  assert.deepEqual(edited("s01-inception/capital-gain-loss.csv", sub("Remarks,Gain Loss Flag,", '"Remarks,Gain Loss Flag",')), [["unrecognised", undefined, undefined]]);
});

test("Appraisal subtotals leave Price empty, and its cash rows print Unit Cost and Price 1.00", () => {
  assert.deepEqual(edited("s01-inception/portfolio-appraisal.csv", sub(',,,"4,595.30",,', ',,,"4,595.30",1.00,')), [["bad-cell", 13, 5]]);
  assert.deepEqual(edited("s01-inception/portfolio-appraisal.csv", sub(',,,"12,595.42",,', ',,,"12,595.42",1.00,')), [["bad-cell", 18, 5]]);
  for (const [row, from, to, record, column] of [
    ["Cash,", ',1.00,"6,012.90",1.00,', ',1.01,"6,012.90",1.00,', 15, 3],
    ["Cash,", ',1.00,"6,012.90",1.00,', ',1.00,"6,012.90",2.00,', 15, 5],
    ["Cash Rec/Payable,", ',1.00,"1,987.22",1.00,', ',0.00,"1,987.22",1.00,', 16, 3],
    ["Cash Rec/Payable,", ',1.00,"1,987.22",1.00,', ',1.00,"1,987.22",,', 16, 5],
  ] as const) {
    // One problem: the cash row that follows isn't reported as unknown as well.
    assert.deepEqual(edited("s01-inception/portfolio-appraisal.csv", (ls) => ls.map((l) => (l.startsWith(row) ? l.replace(from, to) : l))),
      [["bad-cell", record, column]], `${row} ${to}`);
  }
});

test("a known label or total row out of place is told from an unknown one, with one problem", () => {
  const swap = (find: (l: string) => boolean) => (ls: string[]) => {
    const i = ls.findIndex(find);
    return [...ls.slice(0, i), ls[i + 1], ls[i], ...ls.slice(i + 2)];
  };
  const appendRow = (row: string) => (ls: string[]) => [...ls.slice(0, -1), row, ""];
  const cases: [string, string, (ls: string[]) => string[], [string, number][]][] = [
    // Transaction Statement: the Settled section, or the Current Period Transactions label, again at the end.
    ["Settled section again", "s01-inception/transaction-statement.csv", appendRow("Current Period Settled  Transactions,,,,,,,,,"), [["unexpected-row", 22]]],
    ["Current Period Transactions again", "s01-inception/transaction-statement.csv", appendRow("Current Period Transactions,,,,,,,,,"), [["unexpected-row", 22]]],
    // Open Lots: another total where the Shares-Listed group's total belongs, or no total at all.
    ...["Equity Total", "Shares-Equity ETF Total", "Detailed Total"].map((t): [string, string, (ls: string[]) => string[], [string, number][]] =>
      [`${t} inside Shares-Listed`, "s01-inception/open-lots.csv", sub("Shares-Listed Total", t), [["missing-row", 14]]]),
    ["no Shares-Listed Total", "s01-inception/open-lots.csv", (ls) => ls.filter((l) => !l.startsWith("Shares-Listed Total,")), [["missing-row", 14]]],
    ["no Shares-Equity ETF Total", "s01-inception/open-lots.csv", (ls) => ls.filter((l) => !l.startsWith("Shares-Equity ETF Total,")), [["missing-row", 18]]],
    ["Shares-Listed twice", "s01-inception/open-lots.csv", sub("Shares-Equity ETF,", "Shares-Listed,"), [["unexpected-row", 15]]],
    ["Detailed Total before Equity Total", "s01-inception/open-lots.csv", swap((l) => l.startsWith("Equity Total,")), [["unexpected-row", 19]]],
    // Bank Book: the Opening Balance after a detail row; Grand Total without Bank Total.
    ["Opening Balance second", "s02-overlap/bank-book.csv", swap((l) => l.includes(",Opening Balance,")), [["unexpected-row", 8]]],
    ["no Bank Total", "s01-inception/bank-book.csv", (ls) => ls.filter((l) => !l.startsWith("Bank Total ,")), [["missing-row", 19]]],
    // Appraisal: Cash twice, or Cash Rec/Payable before Cash.
    ["Cash twice", "s01-inception/portfolio-appraisal.csv", sub("Cash Rec/Payable,", "Cash,"), [["unexpected-row", 16]]],
    ["Cash Rec/Payable first", "s01-inception/portfolio-appraisal.csv", swap((l) => l.startsWith("Cash,")), [["unexpected-row", 15]]],
  ];
  for (const [name, path, edit, want] of cases) {
    assert.deepEqual(edited(path, edit).map(([code, record]) => [code, record]), want, name);
  }
});

test("Sale Refs group exactly one sale's rows: scenario 9's same-day sales X2 and X3 sharing one is caught", () => {
  const e: Expected = JSON.parse(read("s09-same-day-lots/expected.json"));
  const step = e.steps[0];
  const texts = (cgl: (t: string) => string) => Object.entries(step.files!).map(([k, p]) => (k === "capitalGainLoss" ? cgl(read(p)) : read(p)));
  const groups = (cgl: (t: string) => string) => {
    const d = readDrop(texts(cgl));
    assert.deepEqual(d.problems, []);
    return saleGroupsProblem(d.statement!.realised, step.replay!.disposals!, tradeTable(e));
  };
  assert.equal(groups((t) => t), undefined);
  // X2's row (Sale Ref SR0102) under X3's Sale Ref: two sales of one security on one day in one group.
  assert.equal(groups((t) => t.replace(",629.62,SR0102,", ",629.62,SR0103,")), "Sale Ref SR0103 groups rows of X2 and X3");
  // X3's second row under X2's Sale Ref: X3's rows split across two.
  assert.equal(groups((t) => t.replace(",210.27,SR0103,17/11/2026,", ",210.27,SR0102,17/11/2026,")), "Sale Ref SR0102 groups rows of X2 and X3");
  // X3's second row under a Sale Ref of its own: every Sale Ref holds one sale, but X3 is split.
  assert.equal(groups((t) => t.replace(",210.27,SR0103,17/11/2026,", ",210.27,SR0104,17/11/2026,")), "X3's rows have 2 Sale Refs");
});

test("a net payable Cash Rec/Payable (pending purchases over sales) parses as a negative Cost", () => {
  const files = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"]
    .map((n) => read(`s01-inception/${n}.csv`));
  const row = 'Cash Rec/Payable,"1,987.216",1.00,"1,987.22",1.00,"1,987.22",0,0.00%,15.67%';
  assert.ok(files[4].includes(row));
  files[4] = files[4].replace(row, 'Cash Rec/Payable,"-1,987.216",1.00,"-1,987.22",1.00,"-1,987.22",0,0.00%,-15.67%');
  const d = readDrop(files);
  assert.deepEqual(d.problems, []);
  assert.equal(d.statement!.appraisal!.recPayable.toString(), "-1987.22");
  assert.equal(d.statement!.appraisal!.cash.toString(), "6012.9");
});

test("Bank Total and Grand Total are read independently, each from its own row", () => {
  const files = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"]
    .map((n) => read(`s01-inception/${n}.csv`));
  // Every amount of the Grand Total differs from the Bank Total's.
  files[1] = files[1].replace('Closing Balance,"-6,482.20",0.00,4.90,"12,500.00","6,012.90",', 'Closing Balance,"-6,482.21",0.01,4.91,"12,500.01","6,012.91",');
  const d = readDrop(files);
  assert.deepEqual(d.problems, []);
  const plainAmounts = (a: Statement["footers"]["bankTotal"]) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v.toString()]));
  assert.deepEqual(plainAmounts(d.statement!.footers.bankTotal), { buySell: "-6482.2", income: "0", expenses: "4.9", depWith: "12500", balance: "6012.9" });
  assert.deepEqual(plainAmounts(d.statement!.footers.grandTotal), { buySell: "-6482.21", income: "0.01", expenses: "4.91", depWith: "12500.01", balance: "6012.91" });
});

/** The statement without file positions. */
function withoutFiles(s: Statement): unknown {
  const strip = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(strip);
    if (x instanceof Decimal || x instanceof Map || x === null || typeof x !== "object") return x;
    const noFile = (v: unknown) => ({ ...(v as object), file: 0 });
    return Object.fromEntries(Object.entries(x).filter(([k]) => k !== "files").map(([k, v]) => [k,
      k === "source" ? noFile(v) : k === "sources" ? Object.fromEntries(Object.entries(v as object).map(([n, s]) => [n, noFile(s)])) : strip(v)]));
  };
  return strip(s);
}

test("the dropped files' order doesn't matter, and file names are never needed", () => {
  const step = (JSON.parse(read("s01-inception/expected.json")) as Expected).steps[0];
  const texts = Object.values(step.files!).map(read);
  const a = readDrop(texts).statement!;
  const b = readDrop([...texts].reverse()).statement!;
  assert.deepEqual(withoutFiles(a), withoutFiles(b));
  assert.equal(a.files.transactionStatement, 1);
  assert.equal(b.files.transactionStatement, 6);
});

test("a set of files: missing, duplicate and unrecognised files are problems of the set", () => {
  const ts = read("s01-inception/transaction-statement.csv");
  const bb = read("s01-inception/bank-book.csv");
  const d = readDrop([ts, bb, bb, "hello,world\n"]);
  const codes = d.problems.map((p) => p.code);
  assert.deepEqual(codes.sort(), ["duplicate-kind", "missing-capital-gain-loss", "missing-open-lots", "unrecognised"]);
  assert.equal(d.files[3].kind, undefined);
  assert.equal(d.problems.find((p) => p.code === "duplicate-kind")!.file, 3);
  assert.ok(!JSON.stringify(d.problems).includes("hello"));
  // Capital Gain/Loss is only needed with a sale.
  const c = readDrop([read("s12-pending-across/c/transaction-statement.csv"), read("s12-pending-across/c/bank-book.csv"),
    read("s12-pending-across/c/open-lots.csv")]);
  assert.deepEqual(c.problems, []);
});

test("client codes must agree across files (s05's ZZ0002 files mixed with ZZ0001 ones)", () => {
  const d = readDrop([read("s03-next-day/transaction-statement.csv"), read("s05-refusals/client-code/bank-book.csv"),
    read("s03-next-day/open-lots.csv"), read("s03-next-day/capital-gain-loss.csv")]);
  assert.deepEqual(d.problems.map((p) => [p.code, p.file]), [["client-code-differs", 2]]);
  assert.ok(!JSON.stringify(d.problems).includes("ZZ000"));
});

test("period and as-of findings name the exact dates and reference report", () => {
  const ts = read("s01-inception/transaction-statement.csv");
  const bb = read("s02-overlap/bank-book.csv");
  const cr = read("s01-inception/capital-register.csv").replace("From 16/11/2026", "From 15/11/2026");
  const ol = read("s02-overlap/open-lots.csv");
  const pa = read("s01-inception/portfolio-appraisal.csv").replace("As of 19/11/2026", "As of 20/11/2026");
  const messages = (files: string[]) => readDrop(files).problems
    .filter((p) => p.code === "period-differs" || p.code === "as-of-differs").map((p) => p.message);
  const gains = read("s01-inception/capital-gain-loss.csv");
  const main = readDrop([ts, bb, cr, ol, pa, gains]).problems;
  assert.deepEqual(main.map(({ check, code }) => [check, code]), [
    ["C2", "period-differs"], ["C2", "period-differs"], ["C2", "as-of-differs"], ["C2", "as-of-differs"],
  ]);
  assert.deepEqual(main.map((p) => p.message), [
    "File 2 (Bank Book) covers a different period. Bank Book covers 19/11/2026–25/11/2026; the Transaction Statement covers 16/11/2026–19/11/2026.",
    "File 3 (Capital Register) covers a different period. Capital Register covers 15/11/2026–19/11/2026; the Transaction Statement covers 16/11/2026–19/11/2026.",
    "File 4 (Open Lots) isn't as of the period's last day. Open Lots is as of 25/11/2026; the Transaction Statement ends 19/11/2026.",
    "File 5 (Portfolio Appraisal) isn't as of the period's last day. Portfolio Appraisal is as of 20/11/2026; the Transaction Statement ends 19/11/2026.",
  ]);
  assert.deepEqual(messages([bb, cr, pa]), [
    "File 2 (Capital Register) covers a different period. Capital Register covers 15/11/2026–19/11/2026; the Bank Book covers 19/11/2026–25/11/2026.",
    "File 3 (Portfolio Appraisal) isn't as of the period's last day. Portfolio Appraisal is as of 20/11/2026; the Bank Book ends 25/11/2026.",
  ]);
  assert.deepEqual(messages([cr, ol]), [
    "File 2 (Open Lots) isn't as of the period's last day. Open Lots is as of 25/11/2026; the Capital Register ends 19/11/2026.",
  ]);
});
