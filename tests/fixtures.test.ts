// The hand-written fixtures (tests/fixtures/): ISINs, internal arithmetic of the shared trade table,
// layouts, expected-file references, and a cross-check that the generator's renderer reproduces the
// hand-written base chain byte for byte. The fixtures' expected values were calculated by hand; this
// file doesn't recompute them, it only checks the two independent sources agree on the CSV text.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { dec, mul, plain, round } from "./support/decimal.ts";
import { KNOWN, validate } from "./support/layout.ts";
import { type History, SECURITIES, type Side, type Trade, consecutive, slice } from "./support/period.ts";
import { type ReportKind, render } from "./support/render.ts";

const FIX = "tests/fixtures/";
const read = (p: string) => readFileSync(FIX + p, "utf8");
const manifest: { files: { path: string; synthetic: boolean; report: ReportKind }[] } = JSON.parse(read("manifest.json"));
const base = JSON.parse(read("base-trades.json"));

function isinCheckDigitOk(isin: string): boolean {
  const digits = [...isin.slice(0, 11)].map((c) => parseInt(c, 36).toString()).join("");
  let sum = 0;
  [...digits].reverse().forEach((c, i) => {
    let n = Number(c);
    if (i % 2 === 0) n *= 2;
    sum += Math.floor(n / 10) + (n % 10);
  });
  return (10 - (sum % 10)) % 10 === Number(isin[11]);
}

test("made-up ISINs have valid check digits", () => {
  for (const s of SECURITIES) assert.ok(isinCheckDigitOk(s.isin), s.isin);
  for (const [name, s] of Object.entries<{ isin: string }>(base.securities)) assert.ok(isinCheckDigitOk(s.isin), name);
  assert.ok(!isinCheckDigitOk("INE000X01015"), "the check catches a wrong digit");
});

test("the shared trade table is internally consistent", () => {
  for (const [id, t] of Object.entries<Record<string, string>>(base.trades)) {
    const unit = t.side === "BUY" ? dec(t.printedUnitPrice) + dec(t.brkg) : dec(t.printedUnitPrice) - dec(t.brkg);
    assert.equal(plain(unit), t.unitPrice, `${id} unit price`);
    assert.equal(plain(mul(dec(t.quantity), unit)), t.amount, `${id} amount`);
    assert.equal(plain(round(dec(t.sttExact), 2)), t.stt, `${id} STT`);
    const settle = t.side === "BUY" ? dec(t.amount) + dec(t.sttExact) : dec(t.amount) - dec(t.sttExact);
    assert.equal(plain(round(settle, 2)), t.settlementAmount, `${id} Settlement Amount`);
    const bank = round(dec(t.amount), 2);
    assert.equal(plain(t.side === "BUY" ? -bank : bank), t.bankAmount, `${id} Bank Book amount`);
  }
});

test("every fixture CSV has the exact layout, except the deliberately unknown rows of scenario 7", () => {
  for (const { path, report } of manifest.files) {
    const v = validate(readFileSync(path, "utf8"));
    assert.equal(v.kind, report, `${path} is recognised as ${report}`);
    if (path.includes("/s07-unknown-rows/")) {
      assert.ok(v.problems.length >= 1, `${path} should be refused`);
    } else {
      assert.deepEqual(v.problems, [], path);
    }
  }
});

test("scenario 7's unknown rows get the intended diagnostic at the record and line its expected file names", () => {
  const exp = JSON.parse(read("s07-unknown-rows/expected.json"));
  const diagnostic: [RegExp, string][] = [[/row kind/, "unknown row kind"], [/section label/, "unknown section label"], [/total row/, "unknown total row"]];
  assert.equal(exp.steps.length, diagnostic.length);
  for (const step of exp.steps) {
    const want = diagnostic.find(([re]) => re.test(step.drop));
    assert.ok(want, `${step.drop}: which diagnostic?`);
    const key = Object.keys(step.files).find((k) => step.files[k].startsWith("s07-"))!;
    const v = validate(read(step.files[key]));
    const { record, line } = step.message.position;
    assert.equal(v.problems[0], `record ${record}: ${want[1]}`, step.drop);
    assert.equal(v.lines[record - 1], line, `${step.drop}: line of record ${record}`);
    // The offending cell holds a label no layout knows, and the message mustn't echo it.
    const cell = v.records[record - 1][key === "bankBook" ? 4 : 0].value;
    const known = { bankBook: KNOWN.bankBookKinds, transactionStatement: KNOWN.transactionStatementLabels, openLots: KNOWN.openLotsTotals }[key as "bankBook"];
    assert.ok(known && !known.includes(cell), `${step.drop}: "${cell}" is a known label`);
    assert.ok(step.message.mustNotContain.some((x: string) => cell.includes(x)), `${step.drop}: mustNotContain names the label`);
  }
  // One variant per report.
  assert.deepEqual(exp.steps.map((st: { files: Record<string, string> }) => Object.keys(st.files).find((k) => st.files[k].startsWith("s07-"))).sort(),
    ["bankBook", "openLots", "transactionStatement"]);
});

test("the layout validator tells a known label out of place from an unknown one", () => {
  const problems = (path: string, edit: (lines: string[]) => string[]) => validate(edit(read(path).split("\n")).join("\n")).problems;
  const first = (p: string[]) => p[0];
  // Transaction Statement: the Settled section label again after Not Settled.
  assert.equal(first(problems("s01-inception/transaction-statement.csv", (ls) => [...ls.slice(0, -1), "Current Period Settled  Transactions,,,,,,,,,", ""])),
    "record 22: section out of place");
  // Open Lots: the overall Equity Total inside the Shares-Listed group, and the ETF group's total under Shares-Listed.
  for (const total of ["Equity Total", "Shares-Equity ETF Total"]) {
    assert.equal(first(problems("s01-inception/open-lots.csv", (ls) => ls.map((l) => (l.startsWith("Shares-Listed Total,") ? total + l.slice("Shares-Listed Total".length) : l)))),
      "record 14: total row out of place", total);
  }
  // Bank Book: an Opening Balance row after the first detail row.
  assert.equal(first(problems("s02-overlap/bank-book.csv", (ls) => {
    const i = ls.findIndex((l) => l.includes(",Opening Balance,"));
    return [...ls.slice(0, i), ls[i + 1], ls[i], ...ls.slice(i + 2)];
  })), "record 8: row out of place");
});

test("expected files parse and name files that exist", () => {
  const dirs = [...new Set(manifest.files.map((f) => f.path.split("/")[2]))];
  for (const d of new Set(["s04-redrop", "s10-interrupted", ...dirs])) {
    const exp = JSON.parse(read(`${d}/expected.json`));
    assert.ok(existsSync(`${FIX}${d}/NOTES.md`), `${d}/NOTES.md`);
    for (const step of exp.steps) {
      for (const p of Object.values<string>(step.files ?? {})) assert.ok(existsSync(FIX + p), `${d}: ${p}`);
    }
  }
});

// ---- the renderer against the hand-written fixtures

const sec = (name: string) => SECURITIES.find((s) => s.name === name)!;
let seq = 0;
function trade(t: Record<string, string>): Trade {
  return {
    seq: seq++, side: (t.side === "BUY" ? "Buy" : "Sell") as Side, security: sec(t.name), exchange: t.exchange as "NSE" | "BSE",
    tradeDate: t.tradeDate, settlementDate: t.settlementDate, quantity: dec(t.quantity), unitPrice: dec(t.printedUnitPrice),
    brkg: dec(t.brkg), sttExact: dec(t.sttExact),
  };
}
function history(trades: Trade[], deposits: [string, string][], days: string[], closes: Record<string, Record<string, string>>, inception = days[0]): History {
  const all: History["closes"] = {};
  for (const d of days) {
    all[d] = Object.fromEntries(SECURITIES.map((s) => [s.isin, dec(closes[d]?.[s.name] ?? "100")]));
  }
  return {
    clientCode: "ZZ0001", inception, days, rounding: "half-even", trades,
    deposits: deposits.map(([date, amount], i) => ({ seq: 1000 + i, date, amount: dec(amount) })), closes: all,
  };
}
const I = "EXAMPLE INDUSTRIES LTD", P = "EXAMPLE POWER LTD", E = "EXAMPLE NIFTY 50 ETF";

function compare(h: History, from: string, to: string, dir: string) {
  const rendered = render(slice(h, from, to));
  const expected = manifest.files.filter((f) => f.path.startsWith(`${FIX}${dir}/`));
  assert.deepEqual(Object.keys(rendered).sort(), expected.map((f) => f.report).sort(), `${dir}: report set`);
  for (const f of expected) assert.equal(rendered[f.report], readFileSync(f.path, "utf8"), f.path);
}

test("the renderer reproduces the hand-written base chain (scenarios 1, 2, 3, 12 and 10's re-drop)", () => {
  seq = 0;
  const ids = ["T1", "T2", "T3", "T4", "T5", "T6", "S1", "S2", "T7", "S3", "T8", "S4", "T9", "T10"];
  const trades = ids.map((id) => trade(base.trades[id]));
  const days = ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-23", "2026-11-24",
    "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30"];
  const h = history(trades, [["2026-11-16", "10000"], ["2026-11-18", "2500"]], days, {
    "2026-11-19": { [I]: "110.5", [P]: "251", [E]: "20.4" },
    "2026-11-25": { [I]: "111.2", [P]: "256.4", [E]: "20.55" },
    "2026-11-26": { [P]: "252.3", [E]: "20.58" },
    "2026-11-27": { [P]: "252.8", [E]: "20.62" },
    "2026-11-30": { [P]: "253.4", [E]: "20.65" },
  });
  compare(h, "2026-11-16", "2026-11-19", "s01-inception");
  compare(h, "2026-11-19", "2026-11-25", "s02-overlap");
  compare(h, "2026-11-20", "2026-11-25", "s03-next-day");
  compare(h, "2026-11-26", "2026-11-26", "s12-pending-across/a");
  compare(h, "2026-11-27", "2026-11-27", "s12-pending-across/b");
  // 12 c starts Sat 28/11, the calendar day after b's Fri 27/11 (spec §7.2); scenario 10 re-drops a
  // 30/11-only copy of it.
  compare(h, "2026-11-28", "2026-11-30", "s12-pending-across/c");
  compare(h, "2026-11-30", "2026-11-30", "s10-interrupted/s12c-30");
});

test("the renderer reproduces scenario 11c's half-even ties and its continuation 11d", () => {
  seq = 0;
  const t = (day: string, name: string, q: string, p: string, b: string, stt: string): Record<string, string> => ({
    side: "BUY", name, exchange: "NSE", tradeDate: day, settlementDate: day, quantity: q, printedUnitPrice: p, brkg: b, sttExact: stt,
  });
  const h = history(
    [trade(t("2026-11-16", E, "50", "20.115", "0.0119", "0")), trade(t("2026-11-16", I, "5", "125", "0.0751", "0.625")),
      trade(t("2026-11-17", E, "4", "20.2", "0.0121", "0"))],
    [["2026-11-16", "3000.01"]], ["2026-11-16", "2026-11-17"],
    { "2026-11-16": { [I]: "125.5", [E]: "20.15" }, "2026-11-17": { [I]: "126", [E]: "20.25" } });
  compare(h, "2026-11-16", "2026-11-16", "s11-ledger-precision/c-ties");
  compare(h, "2026-11-17", "2026-11-17", "s11-ledger-precision/d-next");
});

test("the renderer reproduces scenario 13: 11c's day from an inception three days earlier, and a re-drop opening at 0.00", () => {
  seq = 0;
  const t = (name: string, q: string, p: string, b: string, stt: string): Record<string, string> => ({
    side: "BUY", name, exchange: "NSE", tradeDate: "2026-11-16", settlementDate: "2026-11-16", quantity: q, printedUnitPrice: p, brkg: b, sttExact: stt,
  });
  const h = history([trade(t(E, "50", "20.115", "0.0119", "0")), trade(t(I, "5", "125", "0.0751", "0.625"))],
    [["2026-11-16", "3000.01"]], ["2026-11-16"], { "2026-11-16": { [I]: "125.5", [E]: "20.15" } }, "2026-11-13");
  compare(h, "2026-11-13", "2026-11-16", "s13-start-before-ledger/a-inception");
  compare(h, "2026-11-14", "2026-11-16", "s13-start-before-ledger/b-redrop");
  // consecutive() starts its first drop at the inception, not the first trading day: one drop
  // covering the history is step a, with no Opening Balance row and the inception Capital Register.
  const drops = consecutive(h, []);
  assert.equal(drops.length, 1);
  assert.equal(drops[0].from, "2026-11-13");
  assert.equal(drops[0].bank.opening, undefined);
  const files = render(drops[0]);
  assert.ok(files.capitalRegister, "inception Capital Register");
  assert.ok(!files.bankBook!.includes(",Opening Balance,"));
  for (const f of manifest.files.filter((x) => x.path.startsWith(`${FIX}s13-start-before-ledger/a-inception/`))) {
    assert.equal(files[f.report], readFileSync(f.path, "utf8"), f.path);
  }
});


// ---- expected-file conventions (README): per-date interval keys, C5 starts and record tuples

const expectedFiles = () =>
  [...new Set([...manifest.files.map((f) => f.path.split("/")[2]), "s04-redrop", "s10-interrupted"])].map((d) => ({ d, exp: JSON.parse(read(`${d}/expected.json`)) }));

type Intervals = Record<string, [string, string]>;
interface Step {
  drop: string;
  files?: Record<string, string>;
  openingBalance?: string;
  state?: string | {
    record?: { to: string | null; generation?: string; intervals?: Intervals } | null;
    /** Uncommitted keys under the record's generation. */
    intervalKeys?: Intervals;
    /** Keys under generations no record names (left by an interrupted Forget). */
    otherGenerations?: Record<string, Intervals>;
  };
  period?: { from: string; to: string };
  checks?: { C5?: { start?: { storedDate: string | null; stored: [string, string]; opening: string | null; overlap: [string, string] } } };
  checkpoint?: { to: string; generation?: string; intervals?: Intervals };
}

/** Stored state: the record's `to` ("" with no record or `to` null) and generation, and every stored
 * interval key of the account by generation, committed or not. A record without a `generation` in
 * its expected file has the generation "current" (only scenario 10 names generations). */
interface Stored { record: boolean; generation?: string; to: string; keys: Record<string, Intervals> }
const CURRENT = "current";

/** The stored state before `step`. A state "after x" is the state after the step whose drop starts
 * with "x:" in the same file. */
function storedBefore(steps: Step[], step: Step, where: string): Stored {
  const s = step.state;
  if (typeof s === "string") {
    const m = /^after (\S+)$/.exec(s);
    assert.ok(m, `${where}: state "${s}" isn't "after x"`);
    const pred = steps.find((x) => x.drop.startsWith(`${m[1]}:`));
    assert.ok(pred, `${where}: no step "${m[1]}:"`);
    return storedAfter(steps, pred, `${where} ← ${pred.drop}`);
  }
  assert.ok(s, `${where}: no state`);
  const keys: Record<string, Intervals> = {};
  for (const [g, k] of Object.entries(s.otherGenerations ?? {})) keys[g] = { ...k };
  const r = s.record;
  if (r === null || r === undefined) {
    assert.equal(s.intervalKeys, undefined, `${where}: keys under no generation`);
    return { record: false, to: "", keys };
  }
  const generation = r.generation ?? CURRENT;
  assert.ok(!(generation in keys), `${where}: the record's generation is also listed as another`);
  keys[generation] = { ...r.intervals, ...s.intervalKeys };
  return { record: true, generation, to: r.to ?? "", keys };
}

/** The stored state after `step` (spec §7.2): a fresh record gets a new generation and nothing is
 * deleted; step 4 writes the checkpoint's keys under the record's generation and moves `to` forward. */
function storedAfter(steps: Step[], step: Step, where: string): Stored {
  const before = storedBefore(steps, step, where);
  const cp = step.checkpoint;
  assert.ok(cp, `${where}: step "${step.drop}" has no checkpoint`);
  const keys = { ...before.keys };
  let generation = before.generation;
  if (!before.record) {
    generation = cp.generation ?? CURRENT;
    assert.ok(!(generation in keys), `${where}: a fresh record's generation ${generation} must be new`);
    keys[generation] = {};
  } else if (cp.generation !== undefined) {
    assert.equal(cp.generation, generation, `${where}: the generation doesn't change`);
  }
  keys[generation!] = { ...keys[generation!], ...cp.intervals };
  return { record: true, generation, to: cp.to > before.to ? cp.to : before.to, keys };
}

/** The record before `step`: its `to` and the interval keys under its generation (the only ones read). */
function committedBefore(steps: Step[], step: Step, where: string): { to: string; intervals: Intervals } {
  const { to, generation, keys } = storedBefore(steps, step, where);
  return { to, intervals: generation === undefined ? {} : keys[generation] ?? {} };
}

/** A Bank Book's period and Opening Balance (plain decimal, or null without the row). */
function bankBookHead(path: string | undefined, where: string): { from: string; to: string; opening: string | null } {
  assert.ok(path, `${where}: no Bank Book`);
  const v = validate(read(path));
  assert.equal(v.kind, "bankBook", `${where}: ${path}`);
  const iso = (dmy: string) => dmy.split("/").reverse().join("-");
  const m = /^From (\S+) To (\S+)$/.exec(v.records[3][0].value);
  assert.ok(m, `${where}: period line`);
  const row = v.records[6].map((f) => f.value);
  if (row[4] !== "Opening Balance") return { from: iso(m[1]), to: iso(m[2]), opening: null };
  assert.equal(iso(row[5]), iso(m[1]), `${where}: Opening Balance dated from`);
  return { from: iso(m[1]), to: iso(m[2]), opening: plain(dec(row[14].replace(/,/g, ""))) };
}

/** A Bank Book's ledger dates: the Set Dates of its detail rows (not the Opening Balance), ISO, sorted. */
function ledgerDates(path: string): string[] {
  const v = validate(read(path));
  const rows = v.records.slice(6, v.records.length - 3).map((r) => r.map((f) => f.value)).filter((r) => r[4] !== "Opening Balance");
  return [...new Set(rows.map((r) => r[6].split("/").reverse().join("-")))].sort();
}

test("every checkpoint's interval dates are the Bank Book ledger dates of the drop that wrote them", () => {
  let n = 0;
  for (const { d, exp } of expectedFiles()) {
    for (const step of exp.steps as Step[]) {
      const bank = step.files?.bankBook;
      if (!step.checkpoint?.intervals || !bank) continue;
      n++;
      assert.deepEqual(Object.keys(step.checkpoint.intervals).sort(), ledgerDates(bank), `${d} ${step.drop}`);
    }
  }
  assert.ok(n >= 15, `checkpoints checked: ${n}`);
});

test("each step's stored interval keys afterwards are the ones its expected file lists", () => {
  let n = 0;
  for (const { d, exp } of expectedFiles()) {
    const steps: (Step & { storedKeysAfter?: Record<string, string[]> })[] = exp.steps;
    for (const step of steps) {
      if (!step.storedKeysAfter) continue;
      n++;
      const where = `${d} ${step.drop}`;
      const got = Object.fromEntries(Object.entries(storedAfter(steps, step, where).keys).map(([g, k]) => [g, Object.keys(k).sort()]));
      const want = Object.fromEntries(Object.entries(step.storedKeysAfter).map(([g, k]) => [g, [...k].sort()]));
      assert.deepEqual(got, want, where);
    }
  }
  assert.ok(n >= 3, `steps with storedKeysAfter: ${n}`);
});

test("every later drop's C5 start is the latest committed key before `from` (or [0, 0] if there is none), overlapped with the Opening Balance ± 0.005", () => {
  const half = dec("0.005");
  let n = 0;
  let none = 0;
  for (const { d, exp } of expectedFiles()) {
    const steps: Step[] = exp.steps;
    for (const step of steps) {
      const start = step.checks?.C5?.start;
      if (!start) continue;
      n++;
      const where = `${d} ${step.drop}`;
      // The period and Opening Balance as the dropped Bank Book prints them.
      const bank = bankBookHead(step.files?.bankBook, where);
      assert.deepEqual(step.period, { from: bank.from, to: bank.to }, `${where}: period against the Bank Book`);
      assert.equal(start.opening === null ? null : plain(dec(start.opening)), bank.opening, `${where}: opening against the Bank Book`);
      if (step.openingBalance !== undefined) assert.equal(plain(dec(step.openingBalance)), bank.opening, `${where}: openingBalance`);
      const { to, intervals } = committedBefore(steps, step, where);
      const from = step.period!.from;
      const candidates = Object.keys(intervals).filter((k) => k < from && k <= to).sort();
      let stored: [string, string];
      if (candidates.length === 0) {
        // No committed ledger date before `from` (spec §3.4): start at [0, 0]; the Opening Balance is
        // absent or 0.00.
        none++;
        assert.equal(start.storedDate, null, `${where}: no committed key before ${from}`);
        stored = ["0", "0"];
        assert.ok(start.opening === null || dec(start.opening) === 0n, `${where}: Opening Balance must be absent or 0.00`);
      } else {
        const latest = candidates[candidates.length - 1];
        assert.equal(start.storedDate, latest, `${where}: the latest committed key before from`);
        stored = intervals[latest];
        assert.ok(start.opening !== null, `${where}: an Opening Balance`);
      }
      assert.deepEqual(start.stored, stored, `${where}: stored value`);
      let lo = dec(stored[0]);
      let hi = dec(stored[1]);
      if (start.opening !== null) {
        const o = dec(start.opening);
        lo = lo > o - half ? lo : o - half;
        hi = hi < o + half ? hi : o + half;
      }
      assert.ok(lo <= hi, `${where}: overlap is empty`);
      assert.deepEqual([plain(lo), plain(hi)], start.overlap, `${where}: overlap`);
    }
  }
  assert.ok(n >= 10, `C5 starts checked: ${n}`);
  assert.ok(none >= 2, `starts without a committed key: ${none}`);
});

test("scenario 10: a fresh record's new generation leaves an older generation's keys unread, including one no drop writes", () => {
  const steps: Step[] = JSON.parse(read("s10-interrupted/expected.json")).steps;
  const i = steps.findIndex((s) => s.drop.startsWith("d: s01 after an interrupted Forget"));
  const fresh = steps[i];
  assert.ok(typeof fresh.state === "object" && fresh.state.record === null, "no record");
  const old = fresh.state.otherGenerations ?? {};
  const oldGens = Object.keys(old);
  assert.ok(oldGens.length > 0, "an older generation's keys");
  assert.ok(fresh.checkpoint!.generation && !oldGens.includes(fresh.checkpoint!.generation), "the fresh record gets a new generation");
  const unwritten = oldGens.flatMap((g) => Object.keys(old[g]).filter((k) => !(k in fresh.checkpoint!.intervals!)).map((k) => [g, k] as const));
  assert.ok(unwritten.length > 0, "an old key on a date the fresh drop doesn't write");
  // Nothing is deleted: the old keys are still stored after the fresh import.
  const after = storedAfter(steps, fresh, "s10 d");
  for (const g of oldGens) assert.deepEqual(after.keys[g], old[g], `${g} keys still stored`);
  const overlap = steps.slice(i + 1).find((s) => s.checks?.C5?.start)!;
  assert.equal(overlap.state, "after e", "the overlap reads the state the setup step leaves");
  assert.equal(steps.find((s) => s.drop.startsWith("e:"))!.state, "after d", "the setup step reads the state the fresh import leaves");
  const stored = storedBefore(steps, overlap, "s10 overlap");
  const { to, intervals } = committedBefore(steps, overlap, "s10 overlap");
  for (const [g, k] of unwritten) {
    assert.ok(k in stored.keys[g], `${g}:${k} is still stored`);
    assert.ok(!(k in intervals), `${k} isn't under the record's generation`);
    // Had it been read, it would be committed and later than the right start: the step guards that.
    assert.ok(k < overlap.period!.from && k <= to && k > overlap.checks!.C5!.start!.storedDate!, `${k} would have been picked`);
  }
});

/** Problems with a record tuple (spec §4.3): deposit and trade tuples (and an STT tuple, which
 * flattens a trade's) end with an integer n ≥ 0 after string elements; a rounding tuple is exactly
 * ["rounding", date], strings only. */
function tupleProblem(t: unknown[]): string | undefined {
  const strings = (xs: unknown[]) => xs.every((x) => typeof x === "string");
  const n = t[t.length - 1];
  const endsWithN = Number.isInteger(n) && (n as number) >= 0 && strings(t.slice(0, -1));
  switch (t[0]) {
    case "deposit":
      return t.length === 4 && endsWithN ? undefined : "deposit: [\"deposit\", setDate, amount, n]";
    case "trade":
      return t.length === 10 && endsWithN ? undefined : "trade: 9 strings then n";
    case "stt":
      return t.length === 11 && t[1] === "trade" && endsWithN ? undefined : "stt: \"stt\" then a trade tuple";
    case "rounding":
      return t.length === 2 && strings(t) && /^\d{4}-\d\d-\d\d$/.test(t[1] as string) ? undefined : "rounding: [\"rounding\", date]";
    default:
      return "unknown tuple kind";
  }
}

test("record tuples have their kind's shape: integer n only on deposit, trade and STT tuples", () => {
  const tuples: unknown[][] = [];
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") {
      for (const [k, v] of Object.entries(x)) if (k === "record" && Array.isArray(v)) tuples.push(v); else walk(v);
    }
  };
  for (const { exp } of expectedFiles()) walk(exp.steps);
  assert.ok(tuples.length > 0);
  for (const t of tuples) assert.equal(tupleProblem(t), undefined, JSON.stringify(t));
  // The shapes the expected files don't list (spec §4.3's examples), and what each rule refuses.
  const trade = ["trade", "INE000X01014", "2026-11-16", "2026-11-16", "BUY", "NSE", "7", "100.125", "0.0633", 0];
  for (const ok of [trade, ["stt", ...trade], ["rounding", "2026-11-16"], ["deposit", "2026-11-16", "10000", 1]]) {
    assert.equal(tupleProblem(ok), undefined, JSON.stringify(ok));
  }
  for (const bad of [["rounding", "2026-11-16", 0], ["rounding", 0], ["deposit", "2026-11-16", "10000", "0"],
    ["deposit", "2026-11-16", "10000"], [...trade.slice(0, -1), 0.5], ["stt", ...trade.slice(1)]]) {
    assert.notEqual(tupleProblem(bad), undefined, JSON.stringify(bad));
  }
});

// ---- the layout validator refuses what the layouts doc rules out

test("the layout validator catches a missing group total, filled title cells and an unquoted address", () => {
  const problems = (path: string, edit: (lines: string[]) => string[]) => {
    const text = edit(read(path).split("\n")).join("\n");
    return validate(text).problems;
  };
  // Open Lots: drop the Shares-Listed group's total, so the ETF group follows an open group.
  assert.ok(
    problems("s01-inception/open-lots.csv", (ls) => ls.filter((l) => !l.startsWith("Shares-Listed Total,"))).some((x) => /Shares-Listed has no total/.test(x)),
  );
  // Open Lots: drop the last group's total, so the overall totals follow an open group.
  assert.ok(
    problems("s01-inception/open-lots.csv", (ls) => ls.filter((l) => !l.startsWith("Shares-Equity ETF Total,"))).some((x) => /Shares-Equity ETF has no total before the overall totals/.test(x)),
  );
  // A title record with a second cell filled.
  for (const [path, title] of [
    ["s01-inception/transaction-statement.csv", "TRANSACTION STATEMENT,"],
    ["s01-inception/bank-book.csv", "BANK BOOK,"],
    ["s01-inception/open-lots.csv", "OPEN LOTS,"],
    ["s01-inception/portfolio-appraisal.csv", "Portfolio Appraisal,"],
    ["s01-inception/capital-register.csv", "Capital Register,"],
  ]) {
    const p = problems(path, (ls) => ls.map((l) => (l.startsWith(title) ? `${title}X${l.slice(title.length + 1)}` : l)));
    assert.ok(p.some((x) => /title record must fill only its first cell/.test(x)), `${path}: ${p}`);
  }
  // The address as four plain records instead of one quoted multi-line field.
  for (const path of ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv"]) {
    const p = problems(path, (ls) => {
      const start = ls.findIndex((l) => l.startsWith('"'));
      const tail = ls[start + 3].slice(ls[start + 3].indexOf('"') + 1);
      return [...ls.slice(0, start), "1 EXAMPLE ROAD EXAMPLE NAGAR EXAMPLE CITY 000000 INDIA" + tail, ...ls.slice(start + 4)];
    });
    assert.ok(p.some((x) => /address must be a quoted multi-line field/.test(x)), `${path}: ${p}`);
  }
});

test("the layout validator compares header rows field by field, keeps total rows' reserved cells empty and needs detail rows", () => {
  const problems = (path: string, edit: (lines: string[]) => string[]) => validate(edit(read(path).split("\n")).join("\n")).problems;
  const sub = (from: string, to: string) => (ls: string[]) => ls.map((l) => (l.startsWith(from) ? to + l.slice(from.length) : l));
  const has = (p: string[], re: RegExp, what: string) => assert.ok(p.some((x) => re.test(x)), `${what}: ${p.join("; ")}`);

  // Headers: two fields merged into one quoted field read the same when joined, but not field by field.
  has(problems("s01-inception/transaction-statement.csv", sub("Transaction Description,Tran Date,Settlement Date,Security,Exchg,Quantity,Unit Price,",
    'Transaction Description,Tran Date,Settlement Date,Security,Exchg,"Quantity,Unit Price",')), /^record 7: header has 9 fields, expected 10$/, "merged header fields");
  has(problems("s01-inception/bank-book.csv", sub("Code,Name,", "Code,Nome,")), /^record 6: header field 2 differs$/, "Bank Book header");
  has(problems("s01-inception/open-lots.csv", sub(",Account,Buy Date,", ",Account,Sell Date,")), /header field 3 differs/, "Open Lots header");
  has(problems("s01-inception/portfolio-appraisal.csv", sub("Security,Quantity,", "Security,Qty,")), /header field 2 differs/, "Appraisal header");
  has(problems("s01-inception/portfolio-appraisal.csv", sub(",,,,,Accrued Income,,,", ",,,,Accrued Income,,,,")), /Accrued Income row field 5 differs/, "Accrued Income row");
  has(problems("s01-inception/capital-register.csv", sub("Transaction Description,Tran Date,Set Date,", "Transaction Description,Set Date,Tran Date,")), /header field 2 differs/, "Register header");

  // Reserved cells of total rows.
  has(problems("s01-inception/open-lots.csv", sub("Shares-Listed Total,,,", "Shares-Listed Total,ZZ0001,,")), /total row field 2 must be empty/, "Open Lots group total");
  has(problems("s01-inception/open-lots.csv", sub("Detailed Total,,,92.000,,", "Detailed Total,,,92.000,1,")), /total row field 5 must be empty/, "Open Lots overall total");
  has(problems("s01-inception/portfolio-appraisal.csv", sub(',,,"4,595.30",,', ',,,"4,595.30",1.00,')), /^record 1[0-9]: total row field 5 must be empty$/, "Appraisal subtotal");
  has(problems("s01-inception/capital-register.csv", sub("Total,,,", "Total,,16/11/2026,")), /total row field 3 must be empty/, "Register total");

  // Detail rows: a group with no trades, a group with no lots, no gains rows.
  has(problems("s01-inception/transaction-statement.csv", (ls) => ls.filter((l) => !/^Buy,1[68]\/11\/2026,.*NIFTY/.test(l))), /group has no trades/, "Transaction Statement group");
  has(problems("s01-inception/open-lots.csv", (ls) => ls.filter((l) => !l.startsWith("EXAMPLE NIFTY 50 ETF,"))), /group Shares-Equity ETF has no lots/, "Open Lots group");
  has(problems("s01-inception/capital-gain-loss.csv", (ls) => [ls[0], ""]), /no gains rows/, "Capital Gain/Loss");
  has(problems("s01-inception/bank-book.csv", (ls) => ls.filter((l) => !l.startsWith("ZZ0001,"))), /no detail rows/, "Bank Book");
  has(problems("s01-inception/capital-register.csv", (ls) => ls.filter((l) => !l.startsWith("Cash Deposits,"))), /no opening balance or deposit rows/, "Capital Register");
});

test("the layout validator checks Opening Balance movements, lot securities and the Appraisal's cash unit prices", () => {
  const problems = (path: string, edit: (lines: string[]) => string[]) => validate(edit(read(path).split("\n")).join("\n")).problems;
  const has = (p: string[], re: RegExp, what: string) => assert.ok(p.some((x) => re.test(x)), `${what}: ${p.join("; ")}`);
  // Opening Balance with a movement: every one of the four cells must be 0.00.
  for (const [k, cells] of [[0, "1.00,0.00,0.00,0.00"], [1, "0.00,1.00,0.00,0.00"], [2, "0.00,0.00,1.00,0.00"], [3, "0.00,0.00,0.00,1.00"]] as const) {
    has(problems("s02-overlap/bank-book.csv", (ls) => ls.map((l) => l.replace(/(Opening Balance,[^,]*,[^,]*,,,,)0\.00,0\.00,0\.00,0\.00,/, `$1${cells},`))),
      /^record 7: Opening Balance movement cells must be 0\.00$/, `movement cell ${k + 1}`);
  }
  // An Open Lots lot row without its security.
  has(problems("s01-inception/open-lots.csv", (ls) => ls.map((l) => (l.startsWith("EXAMPLE POWER LTD,ZZ0001,19/11") ? l.slice("EXAMPLE POWER LTD".length) : l))),
    /lot row has no security/, "lot security");
  has(problems("s01-inception/open-lots.csv", (ls) => ls.map((l) => (l.startsWith("EXAMPLE POWER LTD,ZZ0001,19/11") ? "   " + l.slice("EXAMPLE POWER LTD".length) : l))),
    /lot row has no security/, "blank lot security");
  // A lot's Unit Cost has up to 4 decimals; its Price has exactly 4.
  const lot = (from: string, to: string) => problems("s01-inception/open-lots.csv", (ls) => ls.map((l) => l.replace(from, to)));
  for (const cost of ["101.394", "101.390", "101.39", "101.3", "101"]) assert.deepEqual(lot(",101.3941,", `,${cost},`), [], cost);
  for (const cost of ["101.39410", "101.", ""]) has(lot(",101.3941,", `,${cost},`), /^record 11: field 5 /, `Unit Cost ${cost}`);
  for (const price of ["110.500", "110.50000"]) has(lot(",110.5000,", `,${price},`), /^record 11: field 7 /, `Price ${price}`);
  // Cash rows with Unit Cost or Price other than 1.00.
  for (const [row, from, to] of [["Cash,", ',1.00,"6,012.90",1.00,', ',1.01,"6,012.90",1.00,'], ["Cash,", ',1.00,"6,012.90",1.00,', ',1.00,"6,012.90",2.00,'],
    ["Cash Rec/Payable,", ',1.00,"1,987.22",1.00,', ',0.00,"1,987.22",1.00,']]) {
    has(problems("s01-inception/portfolio-appraisal.csv", (ls) => ls.map((l) => (l.startsWith(row) ? l.replace(from, to) : l))),
      /cash row Unit Cost and Price must be 1\.00/, `${row} ${to}`);
  }
});

const s10 = () => JSON.parse(read("s10-interrupted/expected.json")).steps as (Step & Record<string, unknown>)[];
const s10step = (steps: Step[], label: string) => steps.find((x) => x.drop.startsWith(`${label}:`))!;

test("scenario 10's setup step is the merge of the scenarios it names, and the overlap reproduces the stored 30/11 interval", () => {
  const steps = s10();
  const e = s10step(steps, "e") as Step & { builtFrom: string[] };
  // Build the setup's checkpoint from the referenced steps' checkpoints, checking each one's dates
  // against its own Bank Book's ledger dates.
  let to = "";
  const intervals: Intervals = {};
  const written: string[] = [];
  for (const ref of e.builtFrom) {
    const [dir, label] = ref.split("/");
    const src = (JSON.parse(read(`${dir}/expected.json`)).steps as Step[]).find((x) => x.drop === label || x.drop.startsWith(`${label}:`));
    assert.ok(src?.checkpoint?.intervals && src.files?.bankBook, ref);
    assert.deepEqual(Object.keys(src.checkpoint.intervals).sort(), ledgerDates(src.files.bankBook), `${ref}: dates`);
    Object.assign(intervals, src.checkpoint.intervals);
    written.push(...ledgerDates(src.files.bankBook));
    to = src.checkpoint.to > to ? src.checkpoint.to : to;
  }
  assert.equal(e.checkpoint!.to, to, "e's to");
  assert.deepEqual(e.checkpoint!.intervals, intervals, "e's intervals");
  assert.deepEqual(Object.keys(e.checkpoint!.intervals!).sort(), [...new Set(written)].sort(), "e's dates are the referenced drops' ledger dates");
  // The overlap f: it starts within the committed period, and its rebuild of each committed date it
  // covers equals the stored value before its own writes merge (C5).
  const f = s10step(steps, "f");
  const before = committedBefore(steps, f, "s10 f");
  assert.ok(f.period!.from <= before.to, "f overlaps the committed period");
  for (const [date, iv] of Object.entries(f.checkpoint!.intervals!)) {
    if (date <= before.to) assert.deepEqual(iv, before.intervals[date], `f rebuilds the stored ${date}`);
  }
  assert.deepEqual(before.intervals["2026-11-30"], ["8137.415", "8137.425"], "the stored 30/11 interval");
  assert.deepEqual(f.checkpoint!.intervals!["2026-11-30"], ["8137.415", "8137.425"]);
});

test("scenario 10's records list every interval date: planned ones in an open batch, remaining ones while forgetting", () => {
  const steps = s10();
  type Rec = { intervals?: Intervals; intervalDates?: string[]; forgetting?: boolean; batch?: unknown; generation?: string };
  const rec = (label: string) => (s10step(steps, label).state as { record: Rec; intervalKeys?: Intervals }).record;
  for (const label of ["a", "b"]) {
    const step = s10step(steps, label);
    const st = step.state as { record: Rec; intervalKeys?: Intervals };
    assert.ok(st.record.batch, `${label}: an open batch`);
    // Every ledger date the batch's drop will write is listed before its key exists.
    for (const date of ledgerDates(step.files!.bankBook)) assert.ok(st.record.intervalDates?.includes(date), `${label}: ${date} listed`);
    for (const date of Object.keys({ ...st.record.intervals, ...st.intervalKeys })) assert.ok(st.record.intervalDates?.includes(date), `${label}: written ${date} listed`);
  }
  // b has planned dates whose keys aren't written yet: they're listed all the same.
  const b = s10step(steps, "b").state as { record: Rec; intervalKeys?: Intervals };
  assert.ok(b.record.intervalDates!.some((x) => !(x in (b.intervalKeys ?? {}))), "b lists a date with no key yet");
  // g: an interrupted Forget. The record is marked, and lists every key that remains.
  const g = rec("g");
  assert.equal(g.forgetting, true, "g's record has forgetting");
  for (const date of Object.keys(g.intervals ?? {})) assert.ok(g.intervalDates?.includes(date), `g: remaining ${date} listed`);
  assert.equal(g.generation, (s10step(steps, "d").checkpoint as { generation: string }).generation, "g forgets the current generation");
});

test("scenario 10's s02 re-drop reads G1's 18/11, not G0's on the same date", () => {
  const steps = s10();
  const h = s10step(steps, "h");
  const start = h.checks!.C5!.start!;
  const stored = storedBefore(steps, h, "s10 h");
  const { intervals } = committedBefore(steps, h, "s10 h");
  assert.deepEqual(intervals[start.storedDate!], start.stored, "the start is the record's generation's key");
  const half = dec("0.005");
  const o = dec(start.opening!);
  // G0 also has a key on the start date, and reading it would fail C5.
  const g0 = stored.keys["G0"];
  assert.notEqual(stored.generation, "G0");
  assert.ok(g0 && start.storedDate! in g0, `G0 has a key on ${start.storedDate}, so this step tests a date both generations share`);
  const [lo, hi] = g0[start.storedDate!].map(dec);
  assert.ok(lo > o + half || hi < o - half, `G0's ${start.storedDate} would be disjoint from the opening band`);
});
