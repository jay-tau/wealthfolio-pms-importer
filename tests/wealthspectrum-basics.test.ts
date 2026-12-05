// Unit and Hegel tests of the parser's building blocks: exact decimals, dates, printed numbers, name
// normalisation and CSV records with their record and line numbers.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { isRow, readCsv } from "../src/wealthspectrum/csv.ts";
import { Decimal, normaliseName, parseDate, parseNumber, sum } from "../src/wealthspectrum/index.ts";
import * as ref from "./support/decimal.ts";

const D = Decimal.parse;

test("decimals are exact and normalised", () => {
  assert.equal(D("100.1250").add(D("0.0633")).toString(), "100.1883");
  assert.equal(D("7").mul(D("100.0633")).toString(), "700.4431");
  assert.deepEqual(D("1.50"), D("1.5"));
  assert.deepEqual(D("-0.00"), Decimal.ZERO);
  assert.equal(D("0.1").add(D("0.2")).toString(), "0.3");
  assert.equal(D("-0.7").toFixed(2), "-0.70");
  assert.equal(D("12").toFixed(0), "12");
  assert.equal(sum([D("701.32"), D("966.10"), D("-0.005")]).toString(), "1667.415");
  assert.throws(() => D("1,234.5"));
  assert.throws(() => D("1e5"));
  assert.equal(Decimal.tryParse("x"), undefined);
  assert.throws(() => D("1.25").toFixed(1));
});

test("rounding: half-even and half-up, both signs", () => {
  assert.equal(D("2948.365").round(2).toString(), "2948.36");
  assert.equal(D("2948.375").round(2).toString(), "2948.38");
  assert.equal(D("2948.365").round(2, "half-up").toString(), "2948.37");
  assert.equal(D("-0.0050").round(2).toString(), "0");
  assert.equal(D("-0.0050").round(2, "half-up").toString(), "-0.01");
  assert.equal(D("6013.648175").round(2).toString(), "6013.65");
  assert.equal(D("1.2").round(4).toString(), "1.2");
});

test("rounding and fixed formatting take a safe whole number of decimal places ≥ 0", () => {
  const refused = /^RangeError: decimal places must be a safe integer ≥ 0$/;
  for (const dp of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, Number.MAX_VALUE]) {
    assert.throws(() => D("1234.5678").round(dp), refused, `round(${dp})`);
    assert.throws(() => D("12").toFixed(dp), refused, `toFixed(${dp})`);
  }
  assert.equal(D("1.5").round(Number.MAX_SAFE_INTEGER).toString(), "1.5");
  assert.equal(D("1234.5678").round(0).toString(), "1235");
  assert.equal(D("12").toFixed(0), "12");
});

test("decimal arithmetic agrees with the test suite's independent reference", () =>
  hegel.test((tc) => {
    const draw = () => {
      const n = tc.draw(gs.integers({ minValue: -10_000_000_000, maxValue: 10_000_000_000 }));
      const dp = tc.draw(gs.integers({ minValue: 0, maxValue: 4 }));
      return { d: Decimal.of(n, dp), r: ref.units(n, dp) };
    };
    const a = draw();
    const b = draw();
    const mode = tc.draw(gs.sampledFrom(["half-even", "half-up"] as const));
    const dp = tc.draw(gs.integers({ minValue: 0, maxValue: 4 }));
    assert.equal(a.d.add(b.d).toString(), ref.plain(a.r + b.r));
    assert.equal(a.d.sub(b.d).toString(), ref.plain(a.r - b.r));
    assert.equal(a.d.mul(b.d).toString(), ref.plain(ref.mul(a.r, b.r)));
    assert.equal(a.d.round(dp, mode).toString(), ref.plain(ref.round(a.r, dp, mode)));
    assert.equal(a.d.cmp(b.d), a.r < b.r ? -1 : a.r > b.r ? 1 : 0);
    assert.equal(D(a.d.toFixed(4)).toString(), a.d.toString());
  }));

test("dates: DD/MM/YYYY calendar dates only", () => {
  assert.equal(parseDate("16/11/2026"), "2026-11-16");
  assert.equal(parseDate("29/02/2028"), "2028-02-29");
  for (const bad of ["29/02/2026", "31/04/2026", "00/01/2026", "1/1/2026", "2026-11-16", "16/13/2026", " 16/11/2026"]) {
    assert.equal(parseDate(bad), undefined, bad);
  }
});

test("printed numbers: western grouping, a leading minus and the column's decimals", () => {
  assert.equal(parseNumber("1,234,567.89", 2)?.toString(), "1234567.89");
  assert.equal(parseNumber("-1,000.60", 2)?.toString(), "-1000.6");
  assert.equal(parseNumber("10.000", 3)?.toString(), "10");
  assert.equal(parseNumber("0.06", [0, 4])?.toString(), "0.06");
  assert.equal(parseNumber("7", 0)?.toString(), "7");
  assert.equal(parseNumber("0.00", 2)?.toString(), "0");
  assert.equal(parseNumber("-0.70", 2)?.toString(), "-0.7");
  assert.equal(parseNumber("100,000.00", 2)?.toString(), "100000");
  for (const [bad, dp] of [["1234.00", 2], ["12,34,567.00", 2], ["1.5", 2], ["1.500", 2], ["", 2], ["+1.00", 2], ["1,000", 2], ["(1.00)", 2],
    ["00.00", 2], ["0,123.00", 2], ["012", 0], ["-01.00", 2], ["01,234.00", 2]] as const) {
    assert.equal(parseNumber(bad, dp), undefined, bad);
  }
});

test("name normalisation: trim, collapse whitespace, ASCII upper-case", () => {
  assert.equal(normaliseName("  Example   Industries\tLtd "), "EXAMPLE INDUSTRIES LTD");
  assert.equal(normaliseName("é ltd"), "é LTD");
});

test("fixed rows are compared cell by cell, not as joined text", () => {
  const rec = (cells: string[]) => ({ cells, record: 1, line: 1 });
  assert.ok(isRow(rec(["", "", "", "", "", "Accrued Income", "", "", ""]), ",,,,,Accrued Income,,,"));
  // The same text once joined, but a comma inside a cell: two headings merged, or a heading split.
  assert.ok(!isRow(rec(["", "", "", "", ",Accrued Income", "", "", ""]), ",,,,,Accrued Income,,,"));
  assert.ok(!isRow(rec(["Quantity,Unit Price", "Brkg."]), "Quantity,Unit Price,Brkg."));
  assert.ok(!isRow(rec(["a", "b"]), "a,b,"));
  assert.ok(!isRow(undefined, "a"));
});

test("CSV records keep their record and first-line numbers across a quoted multi-line field", () => {
  const { records, problems } = readCsv('A,,\n"x\ny\nz",,\nB,"1,234.00",\n', 1);
  assert.deepEqual(problems, []);
  assert.deepEqual(records.map((r) => [r.record, r.line, r.cells]), [
    [1, 1, ["A", "", ""]], [2, 2, ["x\ny\nz", "", ""]], [3, 5, ["B", "1,234.00", ""]],
  ]);
  assert.deepEqual(readCsv('a,"b""c"', 1).records[0].cells, ["a", 'b"c']);
  for (const bad of ['a,"b\n', 'a,b"c\n', 'a,"b"c\n']) assert.deepEqual(readCsv(bad, 2).problems.map((p) => [p.code, p.file]), [["not-csv", 2]]);
  assert.deepEqual(readCsv("\uFEFFa\n", 1).problems.map((p) => p.code), ["encoding"]);
  assert.deepEqual(readCsv("a\r\n", 1).problems.map((p) => p.code), ["encoding"]);
});
