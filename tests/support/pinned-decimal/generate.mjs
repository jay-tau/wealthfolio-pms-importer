// Writes ../rust-decimal-pinned.json: a corpus of text contract multipliers and what rust_decimal
// 1.43.0 itself makes of each (the binary built from this directory). Deterministic: a seeded
// generator. Usage, from this directory: cargo build --locked --release && node generate.mjs (the
// first build fetches the pinned crate; once it's cached, --offline builds without the network)
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const inputs = new Set();
const add = (s) => inputs.add(s);

// The 28-place boundary on the 64-bit stage (a small mantissa reaching 28 places), every kind of
// byte at and after the rounding position, and every kind of exponent after it.
const EXPS = ["", "e0", "e1", "e27", "e28", "e29", "e-1", "e-2", "e-28", "e-29", "E3", "e+1", "e-+1", "e", "e-", "e+", "e1.0", "e4294967296"];
for (const lead of ["0.", "-0.", "1.", "0._"]) {
  for (const zeros of [26, 27, 28]) {
    for (const d of ["1", "5", "9"]) {
      for (const sep of ["", "_", "__", "."]) {
        for (const r of ["", "4", "5", "5_", "_5", "5x", "."]) {
          for (const e of ["", "e27", "e-1"]) add(lead + "0".repeat(zeros) + d + sep + r + e);
        }
      }
    }
  }
}
// The 128-bit stage: mantissas around 96 bits, with the point at every place, then what follows.
const M = ["79228162514264337593543950335", "79228162514264337593543950336", "7922816251426433759354395033", "99999999999999999999999999999", "18446744073709551615", "1844674407370955161", "10000000000000000000000000000"];
for (const m of M) {
  for (let at = 0; at <= m.length; at++) {
    const base = at === m.length ? m : m.slice(0, at) + "." + m.slice(at);
    for (const tail of ["", "4", "5", "_5", "__5", ".5", "x", "_"]) add(base + tail);
    add("-" + base + "5");
    for (const e of ["e1", "e28", "e-1", "e-28", "e29"]) add(base + e);
  }
}
// The 64-bit stage's way out (WILL_OVERFLOW_U64 = u64::MAX / 10 - 255): a mantissa either side of
// it, the next digit reaching 28 places, then an underscore and a rounding digit.
for (const v of ["1844674407370954905", "1844674407370954906", "1844674407370955000", "1844674407370955160", "1844674407370955161"]) {
  for (const tail of ["0_5", "0_4", "05", "0_", "0__5", "9_9"]) add("0." + "0".repeat(8) + v + tail);
}
// Exponents on ordinary bases.
for (const b of ["0", "1", "-1", "1.5", "0.5", "12.34", "1_0", "9", "8", "1.2", "0.0001", "100", "7.9228162514264337593543950335", "7.9228162514264337593543950336", "1.00000000000000000000000000004", "_1", "1_", "", ".", "-", "+"]) {
  for (const e of EXPS) add(b + e);
}
// Every string of up to three bytes over a small alphabet: signs, points, separators, letters.
const A = ["0", "1", "5", ".", "_", "-", "+", "e", " ", "x"];
const walk = (prefix, n) => {
  if (prefix) add(prefix);
  if (n === 0) return;
  for (const c of A) walk(prefix + c, n - 1);
};
walk("", 3);
// Seeded random strings, digit-heavy, up to 40 bytes.
let seed = 0x9e3779b9;
const rand = () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) / 2 ** 32);
const R = "00112233445566778899.._-+eE";
for (let i = 0; i < 1000; i++) {
  const n = 1 + Math.floor(rand() * 40);
  let s = "";
  for (let k = 0; k < n; k++) s += R[Math.floor(rand() * R.length)];
  add(s);
}
// The positive exponent past the scale, which ends in normalize_assign: trailing zeros stripped
// down to scale 0 (1.2e2 is 120 at scale 0), and a zero made 0 at scale 0 with no sign.
for (const b of ["1.2", "1.20", "-1.2", "12.340", "0.0", "-0.0", "-0", "0.00", "1.05", "2.500", "-2.500", "0.10", "7.9228162514264337593543950335"]) {
  for (const e of ["e1", "e2", "e3", "e5", "e28"]) add(b + e);
}
// Text outside ASCII, and surrounding spaces.
for (const s of [" 1", "1 ", "\t1", "1\n", "\u00a01", "\uff11", "1\u0301"]) add(s);

const list = [...inputs];
const run = spawnSync("./target/release/pinned-decimal", { input: list.map((s) => JSON.stringify(s)).join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 26 });
if (run.status !== 0) throw new Error(run.stderr);
const out = run.stdout.trimEnd().split("\n");
if (out.length !== list.length) throw new Error(`${out.length} answers for ${list.length} inputs`);
writeFileSync(new URL("../rust-decimal-pinned.json", import.meta.url), JSON.stringify({
  crate: "rust_decimal 1.43.0, Decimal::from_str",
  cases: list.map((s, i) => [s, out[i]]),
}) + "\n");
console.log(`${list.length} cases`);
