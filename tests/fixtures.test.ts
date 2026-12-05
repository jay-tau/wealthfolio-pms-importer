// The hand-written fixtures (tests/fixtures/): ISINs, internal arithmetic of the shared trade table,
// layouts, expected-file references, and a cross-check that the generator's renderer reproduces the
// hand-written base chain byte for byte. The fixtures' expected values were calculated by hand; this
// file doesn't recompute them, it only checks the two independent sources agree on the CSV text.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { dec, mul, plain, round } from "./support/decimal.ts";
import { validate } from "./support/layout.ts";
import { type History, SECURITIES, type Side, type Trade, slice } from "./support/period.ts";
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

test("scenario 7's unknown rows are found at the records its expected file names", () => {
  const exp = JSON.parse(read("s07-unknown-rows/expected.json"));
  for (const step of exp.steps) {
    const key = Object.keys(step.files).find((k) => step.files[k].startsWith("s07-"))!;
    const v = validate(read(step.files[key]));
    assert.match(v.problems[0], new RegExp(`^record ${step.message.position.record}: `));
  }
});

test("expected files parse and name files that exist", () => {
  const dirs = [...new Set(manifest.files.map((f) => f.path.split("/")[2]))];
  for (const d of ["s04-redrop", "s10-interrupted", ...dirs]) {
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
function history(trades: Trade[], deposits: [string, string][], days: string[], closes: Record<string, Record<string, string>>): History {
  const all: History["closes"] = {};
  for (const d of days) {
    all[d] = Object.fromEntries(SECURITIES.map((s) => [s.isin, dec(closes[d]?.[s.name] ?? "100")]));
  }
  return {
    clientCode: "ZZ0001", inception: days[0], days, rounding: "half-even", trades,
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

test("the renderer reproduces the hand-written base chain (scenarios 1, 2, 3, 12)", () => {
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
  compare(h, "2026-11-30", "2026-11-30", "s12-pending-across/c");
});

test("the renderer reproduces scenario 11c's half-even ties", () => {
  seq = 0;
  const t = (side: "BUY", name: string, q: string, p: string, b: string, stt: string): Record<string, string> => ({
    side, name, exchange: "NSE", tradeDate: "2026-11-16", settlementDate: "2026-11-16", quantity: q, printedUnitPrice: p, brkg: b, sttExact: stt,
  });
  const h = history([trade(t("BUY", E, "50", "20.115", "0.0119", "0")), trade(t("BUY", I, "5", "125", "0.0751", "0.625"))],
    [["2026-11-16", "3000.01"]], ["2026-11-16"], { "2026-11-16": { [I]: "125.5", [E]: "20.15" } });
  compare(h, "2026-11-16", "2026-11-16", "s11-ledger-precision/c-ties");
});

