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
  // The day's rows keep the printed order in the statement: the deposit, the STT row, then the two Buys
  // (records 7–10), not regrouped as Buy rows then STT rows.
  const d = s01({ "bank-book": sameDay });
  assert.deepEqual(d.problems, []);
  assert.deepEqual(d.statement!.ledger.filter((r) => r.setDate === "2026-11-16").map((r) => [r.source.record, r.kind, r.name ?? null]), [
    [7, "Cash Deposits", null],
    [8, "Sec. Tran. Tax", "EXAMPLE INDUSTRIES LTD"],
    [9, "Buy", "EXAMPLE NIFTY 50 ETF"],
    [10, "Buy", "EXAMPLE INDUSTRIES LTD"],
  ]);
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

test("Open Lots prints Unit Cost with up to 4 decimals; Unit Price keeps all 4", () => {
  // Record 11 is the first lot (line 14).
  const path = "s01-inception/open-lots.csv";
  const unit = (to: string) => on("EXAMPLE INDUSTRIES LTD,ZZ0001,17/11/2026,3.000,", ",101.3941,", `,${to},`);
  for (const [to, value] of [["101.394", "101.394"], ["101.390", "101.39"], ["101.39", "101.39"], ["101.3", "101.3"], ["101.000", "101"], ["101.00", "101"], ["101", "101"], ['"1,101.394"', "1101.394"]]) {
    const d = s01({ "open-lots": unit(to) });
    assert.deepEqual([d.problems, d.statement?.openLots[0].unitCost.toString()], [[], value], to);
  }
  for (const to of ["101.39410", "101.", "", "1101.394", "0101.394"]) assert.deepEqual(edited(path, unit(to)), [["bad-number", 11, 5]], to);
  const sell = "Sell,19/11/2026,20/11/2026,EXAMPLE INDUSTRIES LTD,NSE,9.000,";
  for (const to of ["110.000", "110.00000"]) assert.deepEqual(edited("s01-inception/transaction-statement.csv", on(sell, "110.0000,", `${to},`)), [["bad-number", 20, 7]], to);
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
  // Made-up names in malformed captions: the Appraisal's reads "SYNTHETICCODE" as its code, the Transaction
  // Statement's (five spaces) too, and a single-space one reads no code at all.
  const cases: [string, Edit][] = [
    ["portfolio-appraisal", on("Account : ZZ0001 ", "Account : ZZ0001 EXAMPLE CLIENT", "Account : SYNTHETICCODE SYNTHETICCAPTION")],
    ["transaction-statement", on("Account : ZZ0001 ", /^Account : ZZ0001 {5}EXAMPLE CLIENT/, "Account : SYNTHETICCODE     SYNTHETICCAPTION")],
    ["transaction-statement", on("Account : ZZ0001 ", /^Account : ZZ0001 {5}EXAMPLE CLIENT/, "Account : SYNTHETICCODE SYNTHETICCAPTION")],
  ];
  for (const [file, edit] of cases) {
    const d = s01({ [file]: edit });
    assert.equal(d.statement, undefined, file);
    assert.ok(d.problems.some((p) => p.code === "client-code-differs" || p.code === "title-changed"), `${file}: ${codes(d.problems)}`);
    const json = JSON.stringify(d);
    for (const secret of ["SYNTHETICCODE", "SYNTHETICCAPTION", "ZZ0001", "EXAMPLE CLIENT"]) assert.ok(!json.includes(secret), `${file}: "${secret}" in ${json}`);
    // Each file's entry has exactly these keys.
    for (const f of d.files) assert.deepEqual(Object.keys(f).sort(), ["file", "kind", "problems"], `${file}: file ${f.file}`);
  }
  // readReport on its own: the complete result. The Appraisal's caption yields a code ("SYNTHETICCODE"), which
  // is only compared within a drop, so the file alone has no problem and nothing else is returned.
  const pa = apply("s01-inception/portfolio-appraisal.csv", cases[0][1]);
  assert.deepStrictEqual(readReport(pa, 5), { file: 5, kind: "portfolioAppraisal", problems: [] });
  const ts = apply("s01-inception/transaction-statement.csv", cases[2][1]);
  assert.deepStrictEqual(readReport(ts, 1), {
    file: 1, kind: "transactionStatement", problems: [{
      code: "title-changed", check: "C1", file: 1, report: "transactionStatement", record: 5, line: 8,
      message: "File 1 (Transaction Statement), record 5 (line 8) has a title line that differs from the known layout. This add-on doesn't handle this yet.",
    }],
  });
});

test("an Open Lots lot bought after the report's as-of date is refused, by the file alone too", () => {
  const path = "s01-inception/open-lots.csv";
  // As of 19/11; the EXAMPLE INDUSTRIES lot (record 11) bought 20/11, then on 19/11 itself.
  const lot = "EXAMPLE INDUSTRIES LTD,ZZ0001,17/11/2026,";
  const later = on(lot, "17/11/2026", "20/11/2026");
  assert.deepEqual(edited(path, later), [["buy-date-after-as-of", 11, 3]]);
  assert.deepEqual(edited(path, on(lot, "17/11/2026", "19/11/2026")), []);
  const d = s01({ "open-lots": later });
  assert.deepEqual(d.problems.map((p) => [p.code, p.file, p.record, p.column, p.check]), [["buy-date-after-as-of", 3, 11, 3, "C2"]]);
  // The complete per-file result, alone and in the drop: position, kind and the problem, nothing else
  // (the as-of date the drop compares stays internal).
  const result = {
    file: 3, kind: "openLots", problems: [{
      code: "buy-date-after-as-of", check: "C2", file: 3, report: "openLots", record: 11, line: 14, column: 3,
      message: "File 3 (Open Lots), record 11 (line 14), column 3 has a lot whose Buy Date is after the report's as-of date.",
    }],
  };
  assert.deepStrictEqual(readReport(apply(path, later), 3), result);
  assert.deepStrictEqual(d.files[2], result);
  // As of 18/11 instead: the lots bought after it (records 11 and 13) are refused, and the drop still
  // names the wrong as-of date (scenario 6's C2 tampering).
  const asOf18 = s01({ "open-lots": (ls) => later(ls).map((l) => (l.startsWith("19/11/2026,") ? l.replace("19/11/2026", "18/11/2026") : l)) });
  assert.deepEqual(codes(asOf18.problems), [["as-of-differs", 3, undefined], ["buy-date-after-as-of", 3, 11], ["buy-date-after-as-of", 3, 13]]);
  assert.deepStrictEqual(Object.keys(asOf18.files[2]), ["file", "kind", "problems"]);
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

// ---- each problem code the parser can give, from a one-line edit (record numbers count the
// four-line address as one record: line n is record n − 3 from line 5 on)

/** Edits line `n` (1-based) of a file. */
const line = (n: number, f: (l: string) => string): Edit => (ls) => ls.map((l, i) => (i === n - 1 ? f(l) : l));
const only = (start: RegExp): Edit => (ls) => ls.filter((l) => !start.test(l));

test("C2 dates: trades and ledger rows outside the period or out of their section", () => {
  const cases: [string, string, Edit, [string, number, number][]][] = [
    ["a trade before `from`", "transaction-statement", line(14, (l) => l.replace("Buy,16/11/2026,", "Buy,15/11/2026,")), [["trade-date-outside", 1, 11]]],
    ["a sale settling before its trade date", "transaction-statement", line(23, (l) => l.replace("19/11/2026,20/11/2026", "19/11/2026,18/11/2026")), [["settlement-before-trade", 1, 20]]],
    ["a sale settled by `to` in Not Settled", "transaction-statement", line(23, (l) => l.replace("19/11/2026,20/11/2026", "19/11/2026,19/11/2026")), [["wrong-section", 1, 20]]],
    ["a ledger row set after `to`", "bank-book", line(21, (l) => l.replace("Sec. Tran. Tax,19/11/2026,19/11/2026", "Sec. Tran. Tax,19/11/2026,20/11/2026")), [["set-date-outside", 2, 18]]],
    ["a ledger row traded after it's set", "bank-book", line(21, (l) => l.replace("Sec. Tran. Tax,19/11/2026,19/11/2026", "Sec. Tran. Tax,20/11/2026,19/11/2026")), [["tran-after-set", 2, 18]]],
  ];
  for (const [name, file, edit, want] of cases) {
    const d = s01({ [file]: edit });
    assert.deepEqual(codes(d.problems), want, name);
    assert.ok(d.problems.every((p) => p.check === "C2"), name);
  }
});

test("spec §5: one name with two ISINs, and a traded name without an ISIN in the drop", () => {
  // Capital Gain/Loss row 2 gives EXAMPLE INDUSTRIES LTD another (valid) ISIN than Open Lots does.
  const two = s01({ "capital-gain-loss": line(2, (l) => l.split("INE000X01014").join("INE000Y01012")) });
  assert.deepEqual(codes(two.problems), [["name-two-isins", 4, 2]]);
  // A trade in a security neither Open Lots nor Capital Gain/Loss lists.
  const none = s01({ "transaction-statement": line(14, (l) => l.replace("EXAMPLE INDUSTRIES LTD", "EXAMPLE MYSTERY LTD")) });
  assert.deepEqual(codes(none.problems), [["name-without-isin", 1, 11]]);
  assert.match(none.problems[0].message, /Add a corrected report for the same period/);
  assert.ok([...two.problems, ...none.problems].every((p) => p.check === undefined && !p.message.includes("EXAMPLE")));
});

test("C1 row shapes: signs and zero columns per row kind, and positive quantities", () => {
  const cases: [string, string, Edit, number][] = [
    ["s01-inception/transaction-statement.csv", "a trade of quantity 0", line(14, (l) => l.replace(",7.000,", ",0.000,")), 11],
    ["s01-inception/bank-book.csv", "a Buy with a positive amount", line(11, (l) => l.replace(",-701.32,", ",701.32,")), 8],
    ["s01-inception/bank-book.csv", "a deposit with Expenses", line(10, (l) => l.replace("FUNDS FROM CLIENT,0.00,0.00,0.00,", "FUNDS FROM CLIENT,0.00,0.00,1.00,")), 7],
    ["s02-overlap/bank-book.csv", "an Opening Balance with Income", line(10, (l) => l.replace(",0.00,0.00,0.00,0.00,", ",0.00,1.00,0.00,0.00,")), 7],
    ["s01-inception/open-lots.csv", "a lot of quantity 0", line(14, (l) => l.replace(",3.000,", ",0.000,")), 11],
    ["s01-inception/capital-gain-loss.csv", "a gains row selling 0", line(2, (l) => l.replace(/,19\/11\/2026,\d+\.00,/, ",19/11/2026,0.00,")), 2],
    ["s01-inception/capital-register.csv", "a negative deposit", line(7, (l) => l.replace('FUNDS FROM CLIENT,"10,000.00",', 'FUNDS FROM CLIENT,"-10,000.00",')), 7],
  ];
  for (const [path, name, edit, record] of cases) {
    assert.notEqual(apply(path, edit), read(path), `${name}: the edit applies`);
    assert.deepEqual(edited(path, edit), [["row-shape", record, undefined]], name);
  }
});

test("client codes: another code or none within a file, and another across files, never echoed", () => {
  const bb = "s01-inception/bank-book.csv";
  const cgl = "s01-inception/capital-gain-loss.csv";
  assert.deepEqual(edited(bb, line(11, (l) => l.replace(/^ZZ0001,/, "ZZ0009,"))), [["client-code-in-file", 8, 1]]);
  assert.deepEqual(edited(bb, line(11, (l) => l.replace(/^ZZ0001,/, ","))), [["no-client-code", 8, 1]]);
  assert.deepEqual(edited(cgl, line(3, (l) => l.replace(",ST,ZZ0001,", ",ST,ZZ0009,"))), [["client-code-in-file", 3, 3]]);
  assert.deepEqual(edited(cgl, line(3, (l) => l.replace(",ST,ZZ0001,", ",ST,,"))), [["no-client-code", 3, 3]]);
  const d = s01({ "capital-gain-loss": (ls) => ls.map((l) => l.replace(",ST,ZZ0001,", ",ST,ZZ0009,")) });
  assert.deepEqual(codes(d.problems), [["client-code-differs", 4, undefined]]);
  assert.ok(!JSON.stringify(d).includes("ZZ000"));
});

test("empty reports and empty sections are refused until a real export shows them", () => {
  const empty: [string, Edit][] = [
    ["s01-inception/transaction-statement.csv", (ls) => [...ls.slice(0, 11), ""]],
    ["s01-inception/bank-book.csv", only(/^ZZ0001,/)],
    ["s01-inception/open-lots.csv", (ls) => [...ls.slice(0, 12), ...ls.slice(ls.findIndex((l) => l.startsWith("Equity Total,")))]],
    ["s01-inception/capital-gain-loss.csv", (ls) => [ls[0], ""]],
    ["s01-inception/capital-register.csv", only(/^Cash Deposits,/)],
  ];
  for (const [path, edit] of empty) assert.deepEqual(edited(path, edit).map(([c]) => c), ["empty-report"], path);
  // A group with no trades (record 15), a settlement section with no groups (record 18), an
  // Appraisal with no equity rows (its Equity label, record 9).
  assert.deepEqual(edited("s01-inception/transaction-statement.csv", only(/^Buy,1[68]\/11\/2026,1[68]\/11\/2026,EXAMPLE NIFTY/)), [["empty-section", 15, undefined]]);
  assert.deepEqual(edited("s01-inception/transaction-statement.csv", (ls) => [...ls.slice(0, 21), ""]), [["empty-section", 18, undefined]]);
  assert.deepEqual(edited("s01-inception/portfolio-appraisal.csv", (ls) => [...ls.slice(0, 9), ...ls.slice(12)]), [["empty-section", 9, undefined]]);
});

test("a wrong as-of date is named even when the file's body stops early", () => {
  // Scenario 1's Open Lots as of 18/11, with the Shares-Listed group's total renamed Equity Total: the
  // body stops at that row (record 14), after refusing the 19/11 lot (record 13).
  const d = s01({
    "open-lots": (ls) => ls.map((l) => (l.startsWith("19/11/2026,") ? l.replace("19/11/2026", "18/11/2026") : l.startsWith("Shares-Listed Total,") ? l.replace("Shares-Listed Total", "Equity Total") : l)),
  });
  assert.deepEqual(codes(d.problems), [["as-of-differs", 3, undefined], ["buy-date-after-as-of", 3, 13], ["missing-row", 3, 14]]);
  // An Appraisal as of 18/11 whose records aren't all 9 fields wide is still named too.
  const pa = s01({ "portfolio-appraisal": (ls) => ls.map((l) => (l.startsWith("As of 19/11/2026,") ? "As of 18/11/2026,,,,,,,," : l.startsWith("Cash,") ? `${l},` : l)) });
  assert.deepEqual(codes(pa.problems), [["as-of-differs", 5, undefined], ["field-count", 5, 15]]);
});

test("Appraisal requires Cash first and allows Cash Rec/Payable to be absent", () => {
  const path = "s01-inception/portfolio-appraisal.csv";
  const cash = (line: string) => line.startsWith("Cash,");
  const payable = (line: string) => line.startsWith("Cash Rec/Payable,");
  assert.deepEqual(edited(path, (ls) => ls.filter((l) => !payable(l))), []);
  assert.deepEqual(edited(path, (ls) => ls.flatMap((l) => payable(l) ? [l, l] : [l])), [["unexpected-row", 17, undefined]]);
  assert.equal(edited(path, (ls) => ls.filter((l) => !cash(l) && !payable(l)))[0]?.[0], "missing-row");
  assert.equal(edited(path, (ls) => ls.filter((l) => !cash(l)))[0]?.[0], "unexpected-row");
  assert.equal(edited(path, (ls) => ls.map((l) => cash(l) ? ls.find(payable)! : payable(l) ? ls.find(cash)! : l))[0]?.[0], "unexpected-row");
  assert.equal(edited(path, on("Cash Rec/Payable,", "Cash Rec/Payable", "Other"))[0]?.[0], "unknown-row-kind");
});

test("Capital Register allows one well-formed Opening Balance before deposits", () => {
  const path = "s01-inception/capital-register.csv";
  const opening = ["Opening Balance", "16/11/2026", "16/11/2026", "", "0.00", "0.00", "250.00", "0.00", "0.00", "250.00"];
  const row = opening.join(",");
  const insert = (index: number, ...rows: string[]): Edit => (ls) => [...ls.slice(0, index), ...rows, ...ls.slice(index)];
  assert.deepEqual(edited(path, insert(6, row)), []);
  assert.deepEqual(edited(path, (ls) => [...ls.slice(0, 6), row, "Total,,,Closing Balance,0.00,0.00,250.00,0.00,0.00,250.00"]), []);
  assert.equal(edited(path, insert(6, row, row))[0]?.[0], "unknown-row-kind");
  assert.equal(edited(path, insert(7, row))[0]?.[0], "unknown-row-kind");
  assert.equal(edited(path, insert(5, row))[0]?.[0], "header-changed");
  for (const index of [1, 2]) {
    for (const [value, code] of [["15/11/2026", "opening-date"], ["17/11/2026", "opening-date"], ["invalid", "bad-date"]]) {
      const malformed = opening.map((cell, i) => i === index ? value : cell);
      assert.deepEqual(edited(path, insert(6, malformed.join(","))), [[code, 7, index + 1]]);
    }
  }
  for (const index of [4, 5, 7, 8]) {
    for (const value of ["1.00", "-1.00"]) {
      const malformed = opening.map((cell, i) => i === index ? value : cell);
      assert.deepEqual(edited(path, insert(6, malformed.join(","))), [["row-shape", 7, index + 1]]);
    }
  }
  for (const [index, value] of [ [3, "Notes"], [6, "invalid"], [9, "invalid"]] as const) {
    const malformed = opening.map((cell, i) => i === index ? value : cell);
    assert.ok(edited(path, insert(6, malformed.join(","))).length > 0, String(index));
  }
});

test("standard Open Lots names the upload setting and STT default", () => {
  const csv = `SYNTHETIC EXPORT,,,,,,,,,,
SYNTHETIC ADDRESS,,,,,,,,,,
OPEN LOTS,,,,,,,,,,
19/11/2026,,,,,,,,,,
Account : ZZ0000     SYNTHETIC CLIENT,,,,,,,,,,
SYNTHETIC STRATEGY,,,,,,,,,,
DETAILED REPORT,,,,,,,,,,
,Account,Buy Date,Quantity,Unit Cost,Total Cost,Price,Market Value,Unrealized Gain/Loss,No.of Days Held,
Equity,,,,,,,,,,
Shares-Listed,,,,,,,,,,
SYNTHETIC SECURITY,ZZ0000,18/11/2026,2,10.00,20.00,12.00,24.00,4.00,1,ST
`;
  const [refusal] = readReport(csv, 1).problems;
  assert.equal(refusal.code, "standard-open-lots");
  assert.equal(refusal.record, 8);
  const [changed] = readReport(csv.replace(",Buy Date,", ",Sell Date,"), 1).problems;
  assert.equal(changed.code, "header-changed");
  assert.match(refusal.message, /Generate Upload File: With Gain \/ Load \(and Exclude STT From Cost ticked\)/);
});
