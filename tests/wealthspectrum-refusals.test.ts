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
