// The input budget (src/wealthspectrum/limits.ts, docs/wealthspectrum-layouts.md "Limits"), with
// generated synthetic input at each boundary: a drop of more than 12 files, a file of more than
// 5 MiB (UTF-8) or more than 20,000 records, and a second file of a kind, which is refused from its
// first records without reading the rest. Problems name only the file position.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { csvReads } from "../src/wealthspectrum/csv.ts";
import { readDrop, readReport } from "../src/wealthspectrum/index.ts";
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

test("the limits are 12 files, 5 MiB and 20,000 records", () => {
  assert.deepEqual(LIMITS, { files: 12, bytes: 5_242_880, records: 20_000 });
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
    problems: [{ code: "too-many-files", check: "C1", message: "More than 12 files were dropped at once; drop one file per report." }],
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
  // Second files whose bodies, after their headers, would be refused if read: a Bank Book with an
  // unknown row kind and a broken quote at the end; a Capital Gain/Loss with an unterminated quote
  // after its rows; a Bank Book with a CR in record 10.
  const brokenBankBook = BANK_BOOK.replace(",Cash Deposits,18/11/2026,", ",ZQX Dividend,18/11/2026,").replace(/\n$/, '\nBank Total ,"broken\n');
  const brokenGains = `${S01[3]}"ZQX unterminated,`;
  const lines = BANK_BOOK.split("\n");
  const crBankBook = [...lines.slice(0, 12), `${lines[12]}\r`, ...lines.slice(13)].join("\n");
  assert.ok(lines[12].startsWith("ZZ0001,") && crBankBook.split("\n").length === lines.length, "the CR is in record 10 (line 13)");
  const alone: [string, string][] = [[brokenBankBook, "not-csv"], [brokenGains, "not-csv"], [crBankBook, "encoding"]];
  for (const [text, code] of alone) assert.deepEqual(readReport(text, 7).problems.map((p) => p.code), [code]);
  for (const [second, kind] of [[brokenBankBook, "bankBook"], [brokenGains, "capitalGainLoss"], [crBankBook, "bankBook"]]) {
    const { result: d, read } = spied(() => readDrop([...S01, second]));
    assert.deepStrictEqual(d.files[6], { file: 7, kind, problems: [] }, kind);
    assert.deepEqual(codes(d), [["duplicate-kind", 7]], kind);
    assert.deepEqual(read, [1, 2, 3, 4, 5, 6], `${kind}: the second file isn't read in full`);
  }
  // A file whose first records aren't a report is read in full and named for what it is.
  const other = readDrop([...S01, "hello,world\n"]);
  assert.deepEqual(codes(other), [["unrecognised", 7]]);
});
