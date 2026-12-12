// The input budget (src/wealthspectrum/limits.ts, docs/wealthspectrum-layouts.md "Limits"), with
// generated synthetic input at each boundary: a drop of more than 12 files, a file of more than
// 5 MiB (UTF-8) or more than 20,000 records, and a second file of a kind, which is refused from its
// first records without reading the rest. Problems name only the file position.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { csvReads, readCsv } from "../src/wealthspectrum/csv.ts";
import { sniffKind } from "../src/wealthspectrum/detect.ts";
import { Decimal, parseNumber, readDrop, readReport } from "../src/wealthspectrum/index.ts";
import { LIMITS } from "../src/wealthspectrum/limits.ts";

const read = (p: string) => readFileSync(`tests/fixtures/${p}`, "utf8");
const S01 = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((n) => read(`s01-inception/${n}.csv`));
const BANK_BOOK = S01[1];
const NARRATION = "FUNDS FROM CLIENT";
const utf8 = (t: string) => new TextEncoder().encode(t).length;
const codes = (d: ReturnType<typeof readDrop>) => d.problems.map((p) => [p.code, p.file]);

/** Runs `f` and returns its result with the positions of the files the full CSV reader read, and
 * the records the record reader started on, by file (any reading at all, sniffing included). */
function spied<T>(f: () => T): { result: T; read: number[]; records: Record<number, number[]> } {
  const read: number[] = [];
  const records: Record<number, number[]> = {};
  csvReads.onRead = (file) => read.push(file);
  csvReads.onRecord = (file, record) => (records[file] ??= []).push(record);
  try {
    return { result: f(), read, records };
  } finally {
    csvReads.onRead = undefined;
    csvReads.onRecord = undefined;
  }
}
/** Only what `spied` says about full reads and the files it doesn't name. */
const fullReads = <T>(s: { result: T; read: number[]; records: Record<number, number[]> }, untouched: number[]) => {
  for (const f of untouched) assert.equal(s.records[f], undefined, `file ${f}: no record read at all`);
  return { result: s.result, read: s.read };
};

/** Scenario 1's Bank Book with its first deposit's narration (a discarded cell) padded: `fill`
 * repeated, then ASCII "x" up to exactly `bytes` UTF-8 bytes. */
function bankBookOf(bytes: number, fill = "x"): string {
  const base = utf8(BANK_BOOK);
  const n = Math.floor((bytes - base) / utf8(fill));
  const pad = fill.repeat(n) + "x".repeat(bytes - base - n * utf8(fill));
  const text = BANK_BOOK.replace(NARRATION, NARRATION + pad);
  assert.equal(utf8(text), bytes);
  return text;
}

/** Scenario 1's Bank Book with its last detail row (19/11 STT) repeated up to exactly `records`. */
function bankBookWithRecords(records: number): string {
  const lines = BANK_BOOK.slice(0, -1).split("\n");
  const i = lines.findIndex((l) => l.startsWith("Bank Total "));
  const physical = lines.length - 3; // the quoted address spans four lines
  const extra = records - physical;
  return [...lines.slice(0, i), ...Array<string>(extra).fill(lines[i - 1]), ...lines.slice(i)].join("\n") + "\n";
}

test("the limits are 12 reports, 24 listed and incoming files, 5 MiB, 20,000 records, 64 fields and 15 integer digits", () => {
  assert.deepEqual(LIMITS, { files: 12, listedFiles: 24, bytes: 5_242_880, records: 20_000, fields: 64, integerDigits: 15 });
});

test("a drop of more than 12 files is refused before any file is read", () => {
  // Generated files that would each be refused for their content if they were read.
  const files = (n: number) => Array.from({ length: n }, (_, i) => `\uFEFFZQ${i}X,secret\r\n`);
  // Any access to a file's text fails the test: only the count may be read.
  const untouchable = new Proxy(files(13), {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) throw new Error(`file ${Number(key) + 1} was read`);
      return Reflect.get(target, key, receiver);
    },
  });
  const d = readDrop(untouchable);
  assert.deepStrictEqual(d, {
    files: [],
    problems: [{ code: "too-many-files", check: "C1", message: "More than 12 files are selected; remove files to continue." }],
  });
  // Twelve are read: each gets its own result.
  const twelve = readDrop(files(12));
  assert.equal(twelve.files.length, 12);
  assert.ok(twelve.problems.every((p) => p.code !== "too-many-files"));
  assert.equal(twelve.problems.filter((p) => p.code === "encoding").length, 12);
});

test("a file of more than 5 MiB (UTF-8) is refused before it's read, by readReport and in a drop", () => {
  const refused = { file: 2, problems: [{ code: "file-too-large", check: "C1", file: 2, message: "File 2 is larger than 5 MiB, more than any report this add-on reads." }] };
  // Exactly 5 MiB parses; one byte more is refused. Two- and three-byte characters and four-byte
  // ones (UTF-16 surrogate pairs) count by their UTF-8 length.
  for (const fill of ["x", "é", "€", "😀"]) {
    const atLimit = fullReads(spied(() => readReport(bankBookOf(LIMITS.bytes, fill), 2)), []);
    assert.deepStrictEqual(atLimit, { result: { file: 2, kind: "bankBook", problems: [] }, read: [2] }, `${fill}: at the limit`);
    const over = bankBookOf(LIMITS.bytes + 1, fill);
    if (fill !== "x") assert.ok(over.length <= LIMITS.bytes, `${fill}: fewer UTF-16 units than the limit`);
    assert.deepStrictEqual(fullReads(spied(() => readReport(over, 2)), [2]), { result: refused, read: [] }, `${fill}: one byte over, never read`);
  }
  // In a drop: refused unread, so the drop also lacks its Bank Book.
  const { result: d, read } = fullReads(spied(() => readDrop([S01[0], bankBookOf(LIMITS.bytes + 1, "é"), ...S01.slice(2)])), [2]);
  assert.deepEqual(read, [1, 3, 4, 5, 6]);
  assert.deepStrictEqual(d.files[1], refused);
  assert.deepEqual(codes(d), [["file-too-large", 2], ["missing-bank-book", undefined]]);
  assert.ok(!JSON.stringify(d).includes("FUNDS"));
});

test("a file of more than 20,000 records is refused before it's read; quoted line breaks don't count", () => {
  const atLimit = bankBookWithRecords(LIMITS.records);
  assert.ok(utf8(atLimit) < LIMITS.bytes);
  assert.deepStrictEqual(fullReads(spied(() => readReport(atLimit, 2)), []), { result: { file: 2, kind: "bankBook", problems: [] }, read: [2] });
  const refused = { file: 2, problems: [{ code: "too-many-records", check: "C1", file: 2, message: "File 2 has more than 20,000 records, more than any report this add-on reads." }] };
  assert.deepStrictEqual(fullReads(spied(() => readReport(bankBookWithRecords(LIMITS.records + 1), 2)), [2]), { result: refused, read: [] });
  // A file with no final line feed counts its last record too.
  assert.deepStrictEqual(readReport(bankBookWithRecords(LIMITS.records + 1).slice(0, -1), 2), refused);
  // 25,000 line breaks inside the quoted address are one record: the file parses.
  const address = BANK_BOOK.replace(/^"[^"]*"/m, `"${Array.from({ length: 25_000 }, (_, i) => `LINE ${i}`).join("\n")}"`);
  assert.ok(address.split("\n").length > 25_000);
  assert.deepStrictEqual(readReport(address, 2), { file: 2, kind: "bankBook", problems: [] });
  // In a drop, unread.
  const { result: d, read } = fullReads(spied(() => readDrop([S01[0], bankBookWithRecords(LIMITS.records + 1), ...S01.slice(2)])), [2]);
  assert.deepEqual(read, [1, 3, 4, 5, 6]);
  assert.deepStrictEqual(d.files[1], refused);
  assert.deepEqual(codes(d), [["too-many-records", 2], ["missing-bank-book", undefined]]);
});

test("a second file of a kind is recognised from its first records and refused without reading the rest", () => {
  // Second files malformed in their first body record, right after the records that identify them:
  // a Capital Gain/Loss with an unterminated quote in record 2; Bank Books with a stray quote or a CR
  // in record 7 (the first detail row, line 10 after the four-line address).
  const gains = S01[3].split("\n");
  const brokenGains = `${gains[0]}\n"ZQX unterminated,${gains[1]}\n`;
  const lines = BANK_BOOK.split("\n");
  assert.ok(lines[9].startsWith("ZZ0001,") && !lines[8].startsWith("ZZ0001,"), "line 10 is record 7, the first detail row");
  const record7 = (f: (l: string) => string) => [...lines.slice(0, 9), f(lines[9]), ...lines.slice(10)].join("\n");
  const quoteBankBook = record7((l) => l.replace("EXAMPLE CLIENT", 'EXAMPLE "CLIENT'));
  const crBankBook = record7((l) => `${l}\r`);
  const cases: [string, string, string, number][] = [
    ["Capital Gain/Loss, unterminated quote", brokenGains, "not-csv", 1],
    ["Bank Book, stray quote", quoteBankBook, "not-csv", 6],
    ["Bank Book, CR", crBankBook, "encoding", 6],
  ];
  for (const [name, second, alone, lastRecord] of cases) {
    assert.deepEqual(readReport(second, 7).problems.map((p) => [p.code, p.record]), [[alone, alone === "encoding" ? undefined : lastRecord + 1]], `${name}, alone`);
    const { result: d, read, records } = spied(() => readDrop([...S01, second]));
    const kind = name.startsWith("Bank") ? "bankBook" : "capitalGainLoss";
    assert.deepStrictEqual(d.files[6], { file: 7, kind, problems: [] }, name);
    assert.deepEqual(codes(d), [["duplicate-kind", 7]], name);
    assert.deepEqual(read, [1, 2, 3, 4, 5, 6], `${name}: the second file isn't read in full`);
    // Reading stopped at the identifying header: the malformed record was never started.
    assert.deepEqual(records[7], Array.from({ length: lastRecord }, (_, i) => i + 1), `${name}: records read`);
  }
  // A file whose first records aren't a report is read in full and named for what it is.
  const other = readDrop([...S01, "hello,world\n"]);
  assert.deepEqual(codes(other), [["unrecognised", 7]]);
});

/** Runs `f`, recording every text Decimal.parse converts and every string BigInt is given. */
function conversions<T>(f: () => T): { result: T; parsed: string[]; bigints: string[] } {
  const parse = Decimal.parse;
  const big = globalThis.BigInt;
  const parsed: string[] = [];
  const bigints: string[] = [];
  Decimal.parse = (t: string) => {
    parsed.push(t);
    return parse.call(Decimal, t);
  };
  globalThis.BigInt = Object.assign((v: string | number | bigint | boolean) => {
    if (typeof v === "string") bigints.push(v);
    return big(v);
  }, { asIntN: big.asIntN, asUintN: big.asUintN }) as unknown as BigIntConstructor;
  try {
    return { result: f(), parsed, bigints };
  } finally {
    Decimal.parse = parse;
    globalThis.BigInt = big;
  }
}

test("a number with more than 15 digits before the decimal point is refused before it's converted", () => {
  // 15 integer digits parse, 16 don't, signs and grouping commas aside.
  assert.equal(parseNumber("999,999,999,999,999.99", 2)?.toString(), "999999999999999.99");
  assert.equal(parseNumber("-999,999,999,999,999", 0)?.toString(), "-999999999999999");
  // The 16-digit values are refused before conversion: neither Decimal.parse nor BigInt sees them.
  const unconverted = (c: { parsed: string[]; bigints: string[] }, text: string) => {
    const plain = text.replace(/,/g, "");
    assert.ok(!c.parsed.includes(plain), `${text} reached Decimal.parse`);
    assert.ok(!c.bigints.includes(plain.replace(/^-/, "").replace(".", "")), `${text} reached BigInt`);
  };
  for (const [text, dp] of [["1,000,000,000,000,000.00", 2], ["-1,000,000,000,000,000", 0]] as const) {
    const c = conversions(() => parseNumber(text, dp));
    assert.deepStrictEqual(c, { result: undefined, parsed: [], bigints: [] }, text);
    unconverted(c, text);
  }
  // In a file: the Bank Total's Balance (record 19, column 15).
  const balance = (v: string) => BANK_BOOK.replace('Bank Total ,,,,,,,,,,"-6,482.20",0.00,4.90,"12,500.00","6,012.90",', `Bank Total ,,,,,,,,,,"-6,482.20",0.00,4.90,"12,500.00","${v}",`);
  assert.deepStrictEqual(readReport(balance("999,999,999,999,999.99"), 2), { file: 2, kind: "bankBook", problems: [] });
  const tooLarge = (file: number) => ({ file, kind: "bankBook", problems: [{
    code: "number-too-large", check: "C1", file, report: "bankBook", record: 19, line: 22, column: 15,
    message: `File ${file} (Bank Book), record 19 (line 22), column 15 has a number with more than 15 digits before the decimal point.`,
  }] });
  const sixteen = conversions(() => readReport(balance("1,000,000,000,000,000.00"), 2));
  assert.deepStrictEqual(sixteen.result, tooLarge(2));
  assert.ok(sixteen.parsed.length > 0, "the file's other numbers were converted");
  unconverted(sixteen, "1,000,000,000,000,000.00");
  // Exactly the conversions of the same file with that cell not a number at all: no part of the
  // 16-digit value (with or without its decimals) is converted.
  const notNumber = conversions(() => readReport(balance("ZQX"), 2));
  assert.deepEqual(notNumber.result.problems.map((p) => [p.code, p.record, p.column]), [["bad-number", 19, 15]]);
  assert.deepStrictEqual({ parsed: sixteen.parsed, bigints: sixteen.bigints }, { parsed: notNumber.parsed, bigints: notNumber.bigints });
  // A 1 MB number, grouped (so it has the shape of one) or not, is refused without converting it.
  const grouped = "1" + ",000".repeat(262_144);
  const ungrouped = "1".repeat(1_048_576);
  for (const huge of [grouped, ungrouped]) {
    const alone = conversions(() => parseNumber(huge, 0));
    assert.deepStrictEqual(alone, { result: undefined, parsed: [], bigints: [] });
  }
  const inFile = conversions(() => readReport(balance(`${grouped}.00`), 2));
  assert.deepStrictEqual(inFile.result, tooLarge(2));
  assert.deepEqual(inFile.parsed.filter((t) => t.length > 32), [], "no long text converted");
  assert.deepEqual(inFile.bigints.filter((t) => t.length > 32), []);
  assert.ok(inFile.parsed.length > 0, "the file's other numbers were converted");
});

/** Runs `f`, counting the fields the record reader starts decoding, by "file:record". */
function fieldsDecoded<T>(f: () => T): { result: T; fields: Record<string, number> } {
  const fields: Record<string, number> = {};
  csvReads.onField = (file, record) => {
    fields[`${file}:${record}`] = (fields[`${file}:${record}`] ?? 0) + 1;
  };
  try {
    return { result: f(), fields };
  } finally {
    csvReads.onField = undefined;
  }
}

test("a record with more than 64 fields is refused as its 65th field starts, in full reads and the kind check", () => {
  const tooMany = (file: number, record: number, line: number) => ({
    code: "too-many-fields", check: "C1", file, record, line,
    message: `File ${file}, record ${record} (line ${line}) has more than 64 fields, more than any report this add-on reads.`,
  });
  // The reader: 64 fields pass, 65 don't, with or without a final line feed.
  assert.deepStrictEqual(readCsv(",".repeat(63) + "\n", 4), { records: [{ cells: Array<string>(64).fill(""), record: 1, line: 1 }], problems: [] });
  for (const text of [",".repeat(64) + "\n", ",".repeat(64)]) {
    assert.deepStrictEqual(fieldsDecoded(() => readCsv(text, 4)), { result: { records: [], problems: [tooMany(4, 1, 1)] }, fields: { "4:1": 64 } });
  }
  // Field 65 isn't decoded at all: when it starts with an unterminated quote, the record is still
  // refused for its width, not for its quoting.
  const quoted = fieldsDecoded(() => readCsv(`${",".repeat(64)}"ZQX unterminated`, 4));
  assert.deepStrictEqual(quoted, { result: { records: [], problems: [tooMany(4, 1, 1)] }, fields: { "4:1": 64 } });
  assert.deepEqual(readCsv(`${",".repeat(63)}"ZQX unterminated`, 4).problems.map((p) => p.code), ["not-csv"], "field 64 is decoded");
  // A Bank Book detail row (record 7, line 10; 19 fields) widened: to 64 fields it's read, and its
  // layout refuses it; to 65 the reader refuses it.
  const lines = BANK_BOOK.split("\n");
  const widened = (n: number, at = 9) => [...lines.slice(0, at), lines[at] + ",".repeat(n - 19), ...lines.slice(at + 1)].join("\n");
  assert.deepEqual(readReport(widened(64), 2).problems.map((p) => [p.code, p.record]), [["field-count", 7]]);
  assert.deepStrictEqual(readReport(widened(65), 2), { file: 2, problems: [tooMany(2, 7, 10)] });
  // The kind check reads with the same reader: a second Bank Book with 65 fields in record 3 (its
  // title, line 6) isn't recognised from its first records, so it's read in full and refused for
  // that; one with 65 fields in record 7, after its header, is a duplicate, unread.
  const title65 = [...lines.slice(0, 5), "BANK BOOK" + ",".repeat(64), ...lines.slice(6)].join("\n");
  assert.equal(sniffKind(title65, 7), undefined);
  assert.deepEqual(codes(readDrop([...S01, title65])), [["too-many-fields", 7]]);
  const body65 = readDrop([...S01, widened(65)]);
  assert.deepEqual(codes(body65), [["duplicate-kind", 7]]);
  // One 1 MB record of commas: refused after decoding 64 fields, in a full read and in the kind check.
  const commas = ",".repeat(1_048_576);
  const full = fieldsDecoded(() => readCsv(`${commas}\n`, 1));
  assert.deepStrictEqual(full, { result: { records: [], problems: [tooMany(1, 1, 1)] }, fields: { "1:1": 64 } });
  const sniffed = fieldsDecoded(() => sniffKind([...lines.slice(0, 5), `BANK BOOK${commas}`, ...lines.slice(6)].join("\n"), 7));
  assert.equal(sniffed.result, undefined);
  assert.equal(sniffed.fields["7:3"], 64, "the title record stopped after decoding 64 fields");
});
