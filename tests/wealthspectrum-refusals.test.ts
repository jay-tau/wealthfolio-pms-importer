// The parser's refusals, one edit of a hand-written fixture at a time: each test changes a file the
// way a real export could differ from the layouts doc and checks the exact problem (code, record,
// column). Drop-level codes are checked with a whole drop.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Problem, readDrop, readReport } from "../src/wealthspectrum/index.ts";

const FIX = "tests/fixtures/";
const read = (p: string) => readFileSync(FIX + p, "utf8");
type Edit = (lines: string[]) => string[];
const apply = (path: string, edit: Edit) => edit(read(path).split("\n")).join("\n");

/** The problems of one edited fixture file: code, record and column. */
function edited(path: string, edit: Edit): [string, number | undefined, number | undefined][] {
  return readReport(apply(path, edit), 1).problems.map((p) => [p.code, p.record, p.column]);
}
/** Replaces the text of the lines that start with `start` (the first match in each line). */
const on = (start: string, from: string | RegExp, to: string): Edit => (ls) => ls.map((l) => (l.startsWith(start) ? l.replace(from, to) : l));

/** Scenario 1's drop with some files edited (by file name), in its expected order. */
const S01 = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"];
function s01(edits: Record<string, Edit> = {}, dir = "s01-inception", names = S01): ReturnType<typeof readDrop> {
  return readDrop(names.map((n) => apply(`${dir}/${n}.csv`, edits[n] ?? ((ls) => ls))));
}
const codes = (ps: Problem[]) => ps.map((p) => [p.code, p.file, p.record]);

test("Bank Book detail rows must be in Set Date order; same-day order is kept as printed", () => {
  // The 18/11 deposit (record 15) dated 19/11 without moving it: the 18/11 Buy after it is out of order.
  const later = on("ZZ0001,EXAMPLE CLIENT,000000000000,EXAMPLE BANK,Cash Deposits,18/11/2026,18/11/2026,", "18/11/2026,18/11/2026", "19/11/2026,19/11/2026");
  assert.deepEqual(edited("s01-inception/bank-book.csv", later), [["set-date-order", 16, 7]]);
  // Within a day, any order: the 16/11 STT row before the day's Buy rows parses.
  const sameDay: Edit = (ls) => {
    const i = ls.findIndex((l) => l.includes(",Buy,16/11/2026,"));
    const j = ls.findIndex((l) => l.includes(",Sec. Tran. Tax,16/11/2026,"));
    const out = [...ls];
    [out[i], out[j]] = [ls[j], ls[i]];
    return out;
  };
  assert.deepEqual(edited("s01-inception/bank-book.csv", sameDay), []);
});

test("a report is recognised by its title and header together: an Appraisal or Capital Register whose scheme line reads BANK BOOK", () => {
  // Record 3 of both is the scheme name, where the Bank Book prints its title.
  for (const [path, kind] of [["s01-inception/portfolio-appraisal.csv", "portfolioAppraisal"], ["s01-inception/capital-register.csv", "capitalRegister"]]) {
    const text = apply(path, on("EXAMPLE EQUITY STRATEGY,", "EXAMPLE EQUITY STRATEGY", "BANK BOOK"));
    assert.match(text.split("\n")[2], /^BANK BOOK,/);
    const r = readReport(text, 1);
    assert.deepEqual([r.kind, r.problems], [kind, []], path);
  }
  // With no exact match, the title alone still names the report whose header changed.
  assert.deepEqual(edited("s01-inception/bank-book.csv", on("Code,Name,", "Code,Name,", "Code,Nome,")), [["header-changed", 6, undefined]]);
  assert.deepEqual(readReport(apply("s01-inception/bank-book.csv", on("Code,Name,", "Code,Name,", "Code,Nome,")), 1).kind, "bankBook");
});

test("the Appraisal's cash rows are refused inside the Equity group", () => {
  const path = "s01-inception/portfolio-appraisal.csv";
  // A misplaced cash row with a non-zero amount among the equity rows (records 10–12).
  for (const row of ["Cash Rec/Payable,100.000,1.00,100.00,1.00,100.00,0,0.00%,0.79%", 'Cash,"1,000.000",1.00,"1,000.00",1.00,"1,000.00",0,0.00%,7.89%']) {
    const insert: Edit = (ls) => {
      const i = ls.findIndex((l) => l.startsWith("EXAMPLE NIFTY 50 ETF,"));
      return [...ls.slice(0, i), row, ...ls.slice(i)];
    };
    assert.deepEqual(edited(path, insert), [["unexpected-row", 11, undefined]], row);
  }
  // The Equity label again, and the cash group starting before the equity subtotal.
  assert.deepEqual(edited(path, (ls) => ls.map((l) => (l.startsWith("EXAMPLE NIFTY 50 ETF,") ? `Equity,,,,,,,,\n${l}` : l))), [["unexpected-row", 11, undefined]]);
  assert.deepEqual(edited(path, (ls) => ls.filter((l) => !l.startsWith(',,,"4,595.30",'))), [["missing-row", 13, undefined]]);
});

test("a sale's Brkg. must be below its Unit Price (its net unit price > 0); a buy's needn't be", () => {
  const path = "s01-inception/transaction-statement.csv";
  const sell = "Sell,19/11/2026,20/11/2026,EXAMPLE INDUSTRIES LTD,NSE,9.000,";
  // Record 20 is the first Sell row (line 23; the address takes four lines).
  for (const brkg of ["110.0000", "110.0001", "120.5000"]) {
    assert.deepEqual(edited(path, on(sell, "110.0000,0.0659,", `110.0000,${brkg},`)), [["row-shape", 20, undefined]], brkg);
  }
  assert.deepEqual(edited(path, on(sell, "110.0000,0.0659,", "110.0000,109.9999,")), []);
  assert.deepEqual(edited(path, on("Buy,16/11/2026,16/11/2026,EXAMPLE INDUSTRIES LTD,", "100.1250,0.0633,", "100.1250,100.1250,")), []);
});

test("a gains row with a Short Position Remark is refused as unsupported, without echoing the remark", () => {
  // The last field of each gains row is the (empty) Short Position Remark.
  const short: Edit = (ls) => ls.map((l, i) => (i === 2 ? `${l}ZQXJ SHORT SALE` : l));
  assert.deepEqual(edited("s01-inception/capital-gain-loss.csv", short), [["short-position", 3, 26]]);
  const [p] = readReport(apply("s01-inception/capital-gain-loss.csv", short), 4).problems;
  assert.equal(p.message, "File 4 (Statement of Capital Gain/Loss), record 3 (line 3), column 26 has a gains row marked as a short position. This add-on doesn't handle this yet.");
});

test("ISINs need a valid check digit in Open Lots and Capital Gain/Loss", () => {
  // INE000X01014 is valid; every other last digit has the right shape but the wrong check digit.
  for (const d of "0123456789".replace("4", "")) {
    const bad = `INE000X0101${d}`;
    const swap: Edit = (ls) => ls.map((l) => l.split("INE000X01014").join(bad));
    // Open Lots: the first EXAMPLE INDUSTRIES lot (record 11), its ISIN Code (column 16).
    assert.deepEqual(edited("s01-inception/open-lots.csv", swap).slice(0, 1), [["bad-isin", 11, 16]], bad);
    // Capital Gain/Loss: the two EXAMPLE INDUSTRIES rows (records 2 and 3), their ISIN (column 6).
    assert.deepEqual(edited("s01-inception/capital-gain-loss.csv", swap), [["bad-isin", 2, 6], ["bad-isin", 3, 6]], bad);
  }
  assert.deepEqual(edited("s01-inception/open-lots.csv", (ls) => ls), []);
});

test("a refused drop returns file positions, kinds and problems only: no caption text or client-code candidates", () => {
  // Made-up names in malformed captions: the Appraisal's reads "Ramesh" as its code, the Transaction
  // Statement's (five spaces) too, and a single-space one reads no code at all.
  const cases: [string, Edit][] = [
    ["portfolio-appraisal", on("Account : ZZ0001 ", "Account : ZZ0001 EXAMPLE CLIENT", "Account : Ramesh Quixotename")],
    ["transaction-statement", on("Account : ZZ0001 ", /^Account : ZZ0001 {5}EXAMPLE CLIENT/, "Account : Ramesh     Quixotename")],
    ["transaction-statement", on("Account : ZZ0001 ", /^Account : ZZ0001 {5}EXAMPLE CLIENT/, "Account : Ramesh Quixotename")],
  ];
  for (const [file, edit] of cases) {
    const d = s01({ [file]: edit });
    assert.equal(d.statement, undefined, file);
    assert.ok(d.problems.some((p) => p.code === "client-code-differs" || p.code === "title-changed"), `${file}: ${codes(d.problems)}`);
    const json = JSON.stringify(d);
    for (const secret of ["Ramesh", "Quixotename", "ZZ0001", "EXAMPLE CLIENT"]) assert.ok(!json.includes(secret), `${file}: "${secret}" in ${json}`);
    // Each file's entry has exactly these keys.
    for (const f of d.files) assert.deepEqual(Object.keys(f).sort(), ["file", "kind", "problems"], `${file}: file ${f.file}`);
  }
});

test("an Open Lots lot bought after the report's as-of date is refused", () => {
  // As of 19/11 (`to`); the EXAMPLE INDUSTRIES lot (file 3, record 11) bought 20/11, then on 19/11 itself.
  const lot = "EXAMPLE INDUSTRIES LTD,ZZ0001,17/11/2026,";
  const d = s01({ "open-lots": on(lot, "17/11/2026", "20/11/2026") });
  assert.deepEqual(d.problems.map((p) => [p.code, p.file, p.record, p.column, p.check]), [["buy-date-after-as-of", 3, 11, 3, "C2"]]);
  assert.deepEqual(codes(s01({ "open-lots": on(lot, "17/11/2026", "19/11/2026") }).problems), []);
  // As of another day, the as-of date is the problem reported (scenario 6's C2 tampering).
  const asOf = s01({ "open-lots": (ls) => on(lot, "17/11/2026", "20/11/2026")(ls).map((l) => (l.startsWith("19/11/2026,") ? l.replace("19/11/2026", "18/11/2026") : l)) });
  assert.deepEqual(codes(asOf.problems), [["as-of-differs", 3, undefined]]);
});

test("a Transaction Statement group appears once per section", () => {
  const path = "s01-inception/transaction-statement.csv";
  // Shares - Listed again at the end of the Settled section (record 18), with a trade.
  const again: Edit = (ls) => {
    const i = ls.findIndex((l) => l.startsWith("Current Period Not Settled Transactions,"));
    return [...ls.slice(0, i), "Shares - Listed,,,,,,,,,", "Buy,19/11/2026,19/11/2026,EXAMPLE POWER LTD,NSE,1.000,249.8000,0.1499,0.25,250.20", ...ls.slice(i)];
  };
  assert.deepEqual(edited(path, again), [["unexpected-row", 18, undefined]]);
  // The same group in each section is the layout (scenario 1 has Shares - Listed in both).
  assert.deepEqual(edited(path, (ls) => ls), []);
});

test("an Open Lots lot row that can't be read is its one problem: its group isn't also empty or off its total", () => {
  const path = "s01-inception/open-lots.csv";
  // Both ETF lots (records 16 and 17) with a 13th month: the group has lot rows, just unreadable ones.
  const etf: Edit = (ls) => ls.map((l) => l.replace(/^(EXAMPLE NIFTY 50 ETF,ZZ0001,\d\d)\/11\//, "$1/13/"));
  assert.deepEqual(edited(path, etf), [["bad-date", 16, 3], ["bad-date", 17, 3]]);
  // One of three Shares-Listed lots (record 11): the group and overall totals aren't checked against the other two.
  assert.deepEqual(edited(path, on("EXAMPLE INDUSTRIES LTD,ZZ0001,", "17/11/2026", "17/13/2026")), [["bad-date", 11, 3]]);
  // A group with no lot rows at all is still empty.
  assert.deepEqual(edited(path, (ls) => ls.filter((l) => !l.startsWith("EXAMPLE NIFTY 50 ETF,"))).slice(0, 1), [["empty-section", 15, undefined]]);
});
