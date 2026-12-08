// rust-decimal.ts's `Decimal::from_str` against rust_decimal 1.43.0 itself: every case of the pinned
// corpus (support/rust-decimal-pinned.json, written by support/pinned-decimal from the crate), in the
// guard (multiplierIsOne) and the fake (contractMultiplier, which decides a trade flagged for
// review). Made-up values only.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { contractMultiplier } from "../src/host/fake.ts";
import { Decimal } from "../src/wealthspectrum/decimal.ts";
import { evaluateDrop, importDrop, multiplierIsOne, readListing, rustDecimalFromStr } from "../src/host/index.ts";
import type { RustDecimal } from "../src/host/rust-decimal.ts";
import { IND, answerFirstRun, statementOf, world } from "./support/host-world.ts";

const pinned = JSON.parse(readFileSync(new URL("./support/rust-decimal-pinned.json", import.meta.url), "utf8")) as { crate: string; cases: [string, string][] };

/** The crate's answer as a value: undefined for an error. */
const answer = (line: string): RustDecimal | undefined => {
  if (line === "err") return undefined;
  const [, m, s, n] = line.split(" ");
  return { mantissa: BigInt(m), scale: Number(s), negative: n === "true" };
};
/** Equal as values (a zero's sign aside), whatever the scale. */
const same = (a: RustDecimal, b: RustDecimal) =>
  a.mantissa * 10n ** BigInt(b.scale) === b.mantissa * 10n ** BigInt(a.scale) && (a.mantissa === 0n || a.negative === b.negative);
const one = (d: RustDecimal | undefined) => d === undefined || d.negative || d.mantissa === 0n || d.mantissa === 10n ** BigInt(d.scale);

test("pinned: Decimal::from_str agrees with rust_decimal 1.43.0 on every case of the corpus, in its representation (mantissa, scale, sign)", () => {
  assert.equal(pinned.crate, "rust_decimal 1.43.0, Decimal::from_str");
  assert.ok(pinned.cases.length > 5000);
  const wrong: string[] = [];
  for (const [text, line] of pinned.cases) {
    const want = answer(line);
    const got = rustDecimalFromStr(text);
    if (want === undefined ? got !== "error" : got === "error" || got.mantissa !== want.mantissa || got.scale !== want.scale || got.negative !== want.negative) wrong.push(`${JSON.stringify(text)}: ${line}, not ${got === "error" ? "err" : `${got.mantissa} ${got.scale} ${got.negative}`}`);
  }
  assert.deepEqual(wrong.slice(0, 20), [], `${wrong.length} of ${pinned.cases.length}`);
});

test("pinned: the guard's multiplier and the fake's agree with the crate's on every case", () => {
  const wrong: string[] = [];
  for (const [text, line] of pinned.cases) {
    const want = answer(line);
    // 3.13.1 keeps a value above zero, and otherwise (an error, zero or less) uses the default, 1.
    const effective = want && !want.negative && want.mantissa > 0n ? want : { mantissa: 1n, scale: 0, negative: false };
    const asset = { id: "a", symbol: "EXIND", metadata: { contractMultiplier: text } } as never;
    if (multiplierIsOne(asset) !== one(effective)) wrong.push(`guard ${JSON.stringify(text)}`);
    if (!contractMultiplier(asset).eq(Decimal.of(effective.mantissa, effective.scale))) wrong.push(`fake ${JSON.stringify(text)}`);
  }
  assert.deepEqual(wrong.slice(0, 20), [], `${wrong.length} wrong`);
});

test("pinned (C3, C8): an underscore at the 64-bit stage's rounding place reads 0, and a definite overflow is the default 1", () => {
  const codex = "0." + "0".repeat(27) + "9_5e27";
  assert.equal(pinned.cases.find(([t]) => t === codex)?.[1], "ok 9 1 false", "the crate: 0.9");
  assert.equal(pinned.cases.find(([t]) => t === "9e28")?.[1], "err", "the crate: an overflow");
  const d = rustDecimalFromStr(codex);
  assert.ok(d !== "error" && same(d, { mantissa: 9n, scale: 1, negative: false }));
  assert.equal(rustDecimalFromStr("9e28"), "error");
  const asset = (v: string) => ({ id: "a", metadata: { contractMultiplier: v } }) as never;
  assert.equal(multiplierIsOne(asset(codex)), false);
  assert.equal(multiplierIsOne(asset("9e28")), true);
});

test("pinned (C3): an import whose asset's multiplier text the crate reads as 0.9 stops at the asset check before importActivities; at 1 it's sent", async () => {
  for (const multiplier of ["0." + "0".repeat(27) + "9_5e27", "1"]) {
    const w = world();
    const s01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
    const accountId = await answerFirstRun(w, statementOf(s01));
    // An existing asset for IND's listing, its multiplier given as text.
    const listing = (await readListing(w.host, IND))!;
    w.host.addAsset({ symbol: listing.symbol, name: "MADE-UP INDUSTRIES", metadata: { contractMultiplier: multiplier } });
    const screen = await evaluateDrop(w.deps, accountId, statementOf(s01));
    const base = w.host.calls.length;
    const o = await importDrop(w.deps, screen);
    const sent = w.host.calls.slice(base).includes("importActivities");
    if (multiplier === "1") {
      assert.equal(o.kind, "imported", "the control: the same asset at 1");
      assert.ok(sent);
      continue;
    }
    assert.ok(o.kind === "failed" && o.error.code === "check-import-asset", JSON.stringify(o));
    assert.equal(sent, false);
    assert.equal(w.host.rows.filter((r) => r.accountId === accountId).length, 0);
  }
});
