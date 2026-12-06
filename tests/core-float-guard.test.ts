// A static guard (rounds 14–16): money, quantities, cash and instants in the core are exact
// (Decimal, bigint); a conversion to a JS float loses digits at ₹ trillions and below a paisa at
// fractions, and rounding a Decimal to a few places loses them on purpose. Every such construct in
// src/core must be one listed here, with the reason it's safe. A new one fails this test until it's
// reviewed and listed.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

/** Constructs that turn a value into a float, or a float into a Decimal. */
const PATTERNS: [string, RegExp][] = [
  ["Number", /\bNumber\b/],
  ["parseFloat", /\bparseFloat\b/],
  ["parseInt", /\bparseInt\b/],
  [".toFixed(", /\.toFixed\(/],
  [".toPrecision(", /\.toPrecision\(/],
  [".toNumber(", /\.toNumber\(/],
  ["Math.round/floor/trunc/ceil", /\bMath\.(round|floor|trunc|ceil)\b/],
  ["Decimal.of(", /\bDecimal\.of\(/],
  // A unary plus on a value: after an operator, bracket, comma or `return`, not `++` or `+=`.
  ["unary +", /(?:^|[=(,:?!&|[{;]|\breturn)\s*\+(?![+=])\s*[A-Za-z_($]/],
  // A unary minus on a value (it coerces a string to a float: -a.amount.toString()), likewise (round 15).
  ["unary -", /(?:^|[=(,:?!&|[{;]|\breturn)\s*-(?![-=])\s*[A-Za-z_($]/],
  // Arithmetic that only coerces: x * 1, x - 0 (round 15).
  ["* 1", /\*\s*1(?![\d.])/],
  ["- 0", /[^-]-\s*0(?![\d.])/],
  // Rounding an exact value to fewer places (round 16): money, quantities and cash keep every
  // digit in the core; Decimal's own round() is for display and tests only.
  ["Decimal rounding", /(?<!\bMath)\.round\(/],
  ["toDecimalPlaces", /\btoDecimalPlaces\b/],
  ["toSignificantDigits", /\btoSignificantDigits\b/],
];

/** Each allowed use: the file, a snippet of the line, and why it's not money, quantity or an exact instant. */
const ALLOWED: { file: string; snippet: string; why: string }[] = [
  { file: "instant.ts", snippet: "m.slice(1, 7).map(Number)", why: "RFC 3339 date and time fields: at most four digits each" },
  { file: "instant.ts", snippet: "const oh = Number(m[10]);", why: "offset hours: two digits" },
  { file: "instant.ts", snippet: "const om = Number(m[11]);", why: "offset minutes: two digits" },
  { file: "instant.ts", snippet: "Decimal.of(wall / 1000 - offset)", why: "whole epoch seconds: Date.UTC's whole-second milliseconds / 1000, less a whole-minute offset" },
  { file: "instant.ts", snippet: "new Date(Number(whole) * 1000)", why: "whole epoch seconds (an exact bigint) to milliseconds, only to format the date and time" },
  { file: "instant.ts", snippet: "Decimal.of(1).sub(", why: "the literal 1" },
  { file: "record.ts", snippet: "Number.isNaN(t)", why: "Date.parse's result for a calendar date" },
  { file: "record.ts", snippet: "new Uint8Array(Math.ceil(RANGE_DAYS / 8))", why: "the bitmap's byte count" },
  { file: "record.ts", snippet: "bin.length > Math.ceil(RANGE_DAYS / 8)", why: "the bitmap's byte count" },
  { file: "sha256.ts", snippet: "Math.ceil((data.length + 9) / 64) * 64", why: "SHA-256 block padding length" },
  { file: "sha256.ts", snippet: "Math.floor(bitLength / 2 ** 32)", why: "the message length's high 32 bits" },
  { file: "time.ts", snippet: "p[part.type] = Number(part.value)", why: "Intl date and time parts: small integers" },
  { file: "time.ts", snippet: "Math.round((wall - Math.floor(utcMs / 1000) * 1000) / 1000)", why: "a zone's offset in seconds, from epoch milliseconds" },
  { file: "time.ts", snippet: "pad(Math.floor(a / 3600))}:${pad(Math.floor((a % 3600) / 60))}", why: "an offset's hours and minutes, as text" },
  { file: "time.ts", snippet: "Number.isInteger(k)", why: "an activity's order k" },
  { file: "time.ts", snippet: "date.split(\"-\").map(Number)", why: "ISO date fields" },
  { file: "time.ts", snippet: "pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}", why: "a wall time's hours and minutes, as text" },
  { file: "recovery.ts", snippet: "date.split(\"-\").map(Number)", why: "ISO date fields" },
  { file: "recovery.ts", snippet: "Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second)", why: "Intl time parts" },
  { file: "recovery.ts", snippet: "return Number(whole) * 1000;", why: "floorMs: exact whole epoch seconds (bigint) to milliseconds for Intl" },
  { file: "recovery.ts", snippet: "Decimal.of(wallMs(date, plan[i].order) / 1000)", why: "a wall time in whole epoch seconds" },
  { file: "recovery.ts", snippet: "whole ? Number(first.coefficient) : NaN", why: "a whole-minute offset in seconds (|x| ≤ 86,340), checked exact first" },
  { file: "recovery.ts", snippet: "Decimal.of(MAX_OFFSET)", why: "a constant" },
];

/** The source without comments (block and line); string and regex contents are left as they are. */
function code(text: string): string[] {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).split("\n").map((l) => l.replace(/(^|[^:"'\\])\/\/.*$/, "$1"));
}

test("float guard: every float conversion in src/core is a listed, reviewed one", () => {
  const dir = "src/core";
  const hits: { file: string; line: number; text: string; pattern: string }[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts")).sort()) {
    code(readFileSync(`${dir}/${file}`, "utf8")).forEach((text, i) => {
      for (const [name, re] of PATTERNS) if (re.test(text)) hits.push({ file, line: i + 1, text: text.trim(), pattern: name });
    });
  }
  const unlisted = hits.filter((h) => !ALLOWED.some((a) => a.file === h.file && h.text.includes(a.snippet)));
  assert.deepEqual(unlisted.map((h) => `${h.file}:${h.line} (${h.pattern}) ${h.text}`), [], "a float conversion not in ALLOWED");
  // And every listed use still exists: the list doesn't keep stale entries.
  const stale = ALLOWED.filter((a) => !hits.some((h) => h.file === a.file && h.text.includes(a.snippet)));
  assert.deepEqual(stale.map((a) => `${a.file}: ${a.snippet}`), []);
});

test("float guard: the patterns catch what they're for", () => {
  const caught = (line: string) => PATTERNS.some(([, re]) => re.test(line));
  for (const bad of [
    "const x = Number(a.amount.toString());", "const y = parseFloat(s);", "const n = parseInt(s, 10);", "a.toFixed(2)", "x.toPrecision(3)",
    "const z = +a.amount;", "return +s;", "f(+x)", "Math.round(a)", "Math.trunc(b)", "Decimal.of(x)", "Number.parseFloat(s)", "s.map(Number)",
    "Decimal.parse(String(-a.amount.toString()))", "return -s;", "const n = -x;", "const c = s * 1;", "const d = s - 0;", "f(x-0)",
    "amount: b.amount.round(4),", "d.round(2, \"half-up\")", "x.toDecimalPlaces(2)",
  ]) assert.ok(caught(bad), bad);
  for (const ok of ["a + b", "i++", "x += 1", "a.add(b)", "`${a}+${b}`", "const s = a.toString();", "a - b", "i--", "x -= 1", "const k = -1;", "n * 10", "x - 0.5", "a.sub(b)", "y * 1000", "z - 01"]) {
    assert.ok(!caught(ok), ok);
  }
  assert.deepEqual(code("const a = 1; // Number(x)\n/* parseFloat */ const b = 2;"), ["const a = 1; ", " ".repeat(16) + " const b = 2;"]);
});
