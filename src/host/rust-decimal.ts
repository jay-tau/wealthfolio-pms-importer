// rust_decimal 1.43.0's conversions that Wealthfolio 3.13.1 applies to values the add-on checks,
// reproduced exactly over bigint (the crate's source, read-only in the cargo registry):
//
// - `Decimal::from_f64` (decimal.rs `from_f64` and `base2_to_decimal`, with `remove_excess_bits`):
//   3.13.1 reads a numeric `metadata.contractMultiplier` this way;
// - `Decimal::from_str` (str.rs `parse_str_radix_10`, then decimal.rs `from_scientific_lossy` for text
//   with an exponent), byte for byte, its rounding included (tests/support/pinned-decimal is the
//   crate itself, run on a corpus the tests compare against);
// - `to_f64` (decimal.rs `as_f64`): how every holdings value is sent as a float.

/** A rust_decimal value: an unsigned 96-bit mantissa, a scale of 0 to 28, and a sign. */
export interface RustDecimal {
  mantissa: bigint;
  scale: number;
  negative: boolean;
}

const MAX_SCALE = 28;
const TWO_96 = 1n << 96n;

/** `Decimal::from_f64(n)`: undefined for NaN, an infinity, or a value past what a Decimal holds. */
export function rustDecimalFromF64(n: number): RustDecimal | undefined {
  if (!Number.isFinite(n)) return undefined;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, n);
  const raw = view.getBigUint64(0);
  const positive = raw >> 63n === 0n;
  const biased = Number((raw >> 52n) & 0x7ffn);
  let bits = raw & 0xf_ffff_ffff_ffffn;
  if (biased === 0 && bits === 0n) return { mantissa: 0n, scale: 0, negative: !positive };
  let exponent2 = biased - 1023;
  if (biased === 0) exponent2 += 1;
  else bits |= 1n << 52n;
  exponent2 -= 52;
  return base2ToDecimal(bits, exponent2, positive);
}

function base2ToDecimal(start: bigint, exponent2: number, positive: boolean): RustDecimal | undefined {
  let bits = start;
  let exponent5 = -exponent2;
  let exponent10 = exponent2;
  while (exponent5 > 0) {
    if ((bits & 1n) === 0n) {
      exponent10 += 1;
      exponent5 -= 1;
      bits >>= 1n;
    } else {
      exponent5 -= 1;
      const temp = bits * 5n;
      if (temp < TWO_96) bits = temp;
      else {
        exponent10 += 1;
        bits >>= 1n;
      }
    }
  }
  while (exponent5 < 0) {
    if ((bits & (1n << 95n)) === 0n) {
      exponent10 -= 1;
      exponent5 += 1;
      bits <<= 1n;
    } else if (exponent10 * 2 > -exponent5) {
      return undefined;
    } else {
      exponent5 += 1;
      bits /= 5n;
    }
  }
  while (exponent10 > 0) {
    const temp = bits * 10n;
    if (temp >= TWO_96) return undefined;
    bits = temp;
    exponent10 -= 1;
  }
  while (exponent10 < -MAX_SCALE) {
    const rem = bits % 10n;
    bits /= 10n;
    exponent10 += 1;
    if (bits === 0n) exponent10 = 0;
    else if (rem >= 5n) bits += 1n;
  }
  // remove_excess_bits, 64-bit: down to the precision a double guarantees (below 2^52).
  while (exponent10 < 0 && bits >> 52n !== 0n) {
    const rem = bits % 10n;
    bits /= 10n;
    exponent10 += 1;
    if (rem >= 5n) bits += 1n;
  }
  while (exponent10 < 0 && bits % 10n === 0n) {
    bits /= 10n;
    exponent10 += 1;
  }
  return { mantissa: bits, scale: -exponent10, negative: !positive };
}

const DOT = 0x2e;
const UNDERSCORE = 0x5f;
const isDigit = (b: number) => b >= 0x30 && b <= 0x39;
/** str.rs: a string this long or longer takes the `BIG` path, which can reach 96 bits and 28 places. */
const BYTES_TO_OVERFLOW_U64 = 18;
/** constants.rs: `u64::MAX / 10 - u8::MAX`, where the `BIG` path leaves 64 bits for 128. */
const WILL_OVERFLOW_U64 = (1n << 64n) / 10n - 255n;

/**
 * `parse_str_radix_10` (str.rs), byte for byte as rust_decimal 1.43.0 runs it with rounding on:
 * an optional sign as the first byte; digits with at most one point; underscores only after a digit
 * (separators). A string of 18 bytes or more takes the `BIG` path. On it, while the mantissa is under
 * `WILL_OVERFLOW_U64` (the 64-bit stage), reaching 28 places rounds on the very next byte, an
 * underscore there counting as 0; past that (the 128-bit stage), reaching 28 places rounds on the
 * next byte that isn't an underscore, and a digit that would take the mantissa to 96 bits rounds on
 * that digit (an error before the point). Rounding (`maybe_round`) adds one for 5 or more, dropping a
 * place if that overflows, and the bytes after it must still be digits, underscores or a first
 * point. "error" wherever the crate refuses: no digit, a second point, any other byte (surrounding
 * spaces included: it doesn't trim).
 */
function parseRadix10(text: string): RustDecimal | "error" {
  // handle_data's `Decimal::from_parts` (str.rs, decimal.rs): a zero, read as one or rounded to one,
  // has no sign.
  const d = parseRadix10Signed(text);
  return d !== "error" && d.mantissa === 0n ? { ...d, negative: false } : d;
}

function parseRadix10Signed(text: string): RustDecimal | "error" {
  const bytes = new TextEncoder().encode(text);
  const len = bytes.length;
  if (len === 0) return "error";
  // (Equivalent mutant, step 7 round 6 sweep RD1: an 18-byte text can't reach 28 places, or a
  // mantissa near 64 bits, so the path it takes is the same either way; this follows the crate.)
  const big = len >= BYTES_TO_OVERFLOW_U64;
  let point = false;
  let negative = false;
  let has = false;
  let data = 0n;
  let scale = 0;
  // The 64-bit stage: `byte_dispatch_u64` and `handle_digit_64`.
  for (let i = 0; ; ) {
    if (i >= len) return has ? { mantissa: data, scale, negative } : "error";
    const first = i === 0;
    const b = bytes[i++];
    if (isDigit(b)) {
      data = data * 10n + BigInt(b - 0x30);
      scale = point ? scale + 1 : 0;
      has = true;
      if (i >= len) return { mantissa: data, scale, negative };
      const next = bytes[i];
      if (point && big && scale >= 28) return maybeRound(data, next, bytes.subarray(i + 1), scale, point, negative);
      if (big && data >= WILL_OVERFLOW_U64) return full128(data, bytes, i + 1, scale, next, point, negative);
      continue;
    }
    if (b === DOT && !point) {
      point = true;
      continue;
    }
    if (b === 0x2d && first && !has) negative = true;
    else if (b === 0x2b && first && !has) continue;
    else if (b === UNDERSCORE && has) continue;
    else return "error";
  }
}

/** `handle_full_128` (str.rs): the 128-bit stage, from byte `b`, with `i` the index after it. */
function full128(data: bigint, bytes: Uint8Array, i: number, scale: number, b: number, point: boolean, negative: boolean): RustDecimal | "error" {
  const len = bytes.length;
  for (;;) {
    if (isDigit(b)) {
      const next = data * 10n + BigInt(b - 0x30);
      if (next >= TWO_96) return point ? maybeRound(data, b, bytes.subarray(i), scale, point, negative) : "error";
      data = next;
      if (point) scale += 1;
      if (i >= len) return { mantissa: data, scale, negative };
      const after = bytes[i++];
      if (point && scale >= 28) {
        if (after !== UNDERSCORE) return maybeRound(data, after, bytes.subarray(i), scale, point, negative);
        let j = i;
        while (j < len && bytes[j] === UNDERSCORE) j++;
        return j < len ? maybeRound(data, bytes[j], bytes.subarray(j + 1), scale, point, negative) : { mantissa: data, scale, negative };
      }
      b = after;
      continue;
    }
    if ((b === DOT && !point) || b === UNDERSCORE) {
      if (b === DOT) point = true;
      if (i >= len) return { mantissa: data, scale, negative };
      b = bytes[i++];
      continue;
    }
    return "error";
  }
}

/** `maybe_round` (str.rs): round on `next`, then check that what follows is still a number's bytes. */
function maybeRound(data: bigint, next: number, rest: Uint8Array, scale: number, point: boolean, negative: boolean): RustDecimal | "error" {
  let digit: number;
  if (isDigit(next)) digit = next - 0x30;
  else if (next === UNDERSCORE || (next === DOT && !point)) digit = 0;
  else return "error";
  if (digit >= 5) {
    data += 1n;
    if (data >= TWO_96) {
      if (scale === 0) return "error";
      data = (data + 4n) / 10n;
      scale -= 1;
    }
  }
  // (Equivalent mutant, step 7 round 6 sweep RD10: the crate only rounds past the point, so `point`
  // is always set here; this follows the crate.)
  let seenDot = point || next === DOT;
  for (const b of rest) {
    if (isDigit(b) || b === UNDERSCORE) continue;
    if (b === DOT && !seenDot) seenDot = true;
    else return "error";
  }
  return { mantissa: data, scale, negative };
}

/**
 * `Decimal::rescale` to fewer places (ops/array.rs, `rescale::<true>`): every dropped digit but the
 * most significant is discarded, and that one alone rounds (5 or more up).
 */
function rescaleDown(d: RustDecimal, newScale: number): RustDecimal {
  if (d.mantissa === 0n) return { ...d, scale: newScale };
  const diff = d.scale - newScale;
  const kept = d.mantissa / 10n ** BigInt(diff - 1);
  const mantissa = kept / 10n + (kept % 10n >= 5n ? 1n : 0n);
  return { mantissa, scale: newScale, negative: d.negative };
}

/**
 * `Decimal::from_str` (decimal.rs): parse_str_radix_10, and, when that fails and the text has an
 * `e` or `E`, `from_scientific_lossy`: split at the first one, the base read by `from_str`, the
 * exponent an optional `-` then a `u32` as Rust reads one (an optional `+`, digits). A negative
 * exponent past 28 is an error; one pushing the scale past 28 rescales the base to 28 less the
 * exponent (rounding as `rescaleDown` does) and then sets the scale to 28. A positive exponent at
 * most the scale lowers it; past 28 it's an error; otherwise the base is multiplied by powers of
 * ten (`checked_mul`, whose scale-down here only ever drops the zeros it multiplied in, so the
 * result is exact), an error when the value itself passes 96 bits, and then normalised (normalize).
 * The representation (mantissa, scale, sign) is the crate's, not only the value.
 */
export function rustDecimalFromStr(text: string): RustDecimal | "error" {
  const plain = parseRadix10(text);
  if (plain !== "error") return plain;
  const at = text.search(/[eE]/);
  if (at < 0) return "error";
  const base = parseRadix10(text.slice(0, at));
  if (base === "error") return "error";
  let exp = text.slice(at + 1);
  const negativeExp = exp.startsWith("-");
  if (negativeExp) exp = exp.slice(1);
  if (!/^\+?\d+$/.test(exp)) return "error";
  const n = BigInt(exp.replace("+", ""));
  // The crate's u32 parse. (Equivalent mutant, step 7 round 5 sweep D5: an exponent past u32 is
  // past 28 too, refused below either way; kept to follow the crate's order.)
  if (n > 4_294_967_295n) return "error";
  const e = Number(n);
  if (negativeExp) {
    if (e > MAX_SCALE) return "error";
    if (base.scale + e > MAX_SCALE) return { ...rescaleDown(base, MAX_SCALE - e), scale: MAX_SCALE };
    return { ...base, scale: base.scale + e };
  }
  if (e <= base.scale) return { ...base, scale: base.scale - e };
  if (e > MAX_SCALE) return "error";
  const mantissa = base.mantissa * 10n ** n;
  if (mantissa < TWO_96) return normalize({ mantissa, scale: base.scale, negative: base.negative });
  // Past 96 bits at this scale: the scale comes down over the zeros just multiplied in, as far as
  // 0; the value, an integer here, must fit.
  // At scale 0 already, as normalize_assign leaves it (no zero can pass 96 bits).
  const value = mantissa / 10n ** BigInt(base.scale);
  return value < TWO_96 ? { mantissa: value, scale: 0, negative: base.negative } : "error";
}

/**
 * `normalize_assign` (decimal.rs), which ends the positive exponent's branch: trailing zeros
 * stripped while the scale is above 0 (`1.2e2`: 120 at scale 0, not 1200 at scale 1), and a zero
 * made 0 at scale 0 with no sign.
 */
function normalize(d: RustDecimal): RustDecimal {
  // (Equivalent mutant, step 7 round 7 sweep R2: a zero only reaches here from parseRadix10, which
  // leaves it unsigned, and the loop strips its scale to 0; kept to follow the crate.)
  if (d.mantissa === 0n) return { mantissa: 0n, scale: 0, negative: false };
  let { mantissa, scale } = d;
  while (scale > 0 && mantissa % 10n === 0n) {
    mantissa /= 10n;
    scale -= 1;
  }
  return { mantissa, scale, negative: d.negative };
}

const ONE: RustDecimal = { mantissa: 1n, scale: 0, negative: false };

/**
 * 3.13.1's contract multiplier for a non-option asset (assets_model.rs,
 * `explicit_contract_multiplier_from_asset_metadata`): `metadata.contractMultiplier` as a JSON number
 * through `Decimal::from_f64`, or as text through `Decimal::from_str`, kept when above zero; anything
 * else (absent, not a number or text, text the crate refuses, zero or less) is the default, 1.
 */
export function effectiveContractMultiplier(metadata: unknown): RustDecimal {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return ONE;
  const v = (metadata as Record<string, unknown>).contractMultiplier;
  if (typeof v === "number") {
    const d = rustDecimalFromF64(v);
    return d && isPositive(d) ? d : ONE;
  }
  if (typeof v === "string") {
    const d = rustDecimalFromStr(v);
    return d !== "error" && isPositive(d) ? d : ONE;
  }
  return ONE;
}

/** Whether a rust_decimal value is exactly 1. */
export const isOne = (d: RustDecimal) => !d.negative && d.mantissa === 10n ** BigInt(d.scale);
/** Whether a rust_decimal value is above zero. */
export const isPositive = (d: RustDecimal) => !d.negative && d.mantissa > 0n;

/**
 * rust_decimal 1.43.0's `to_f64` (decimal.rs, `as_f64`), which Wealthfolio's serde-float serializer
 * uses for every holdings value: scale 0 converts the integer once; otherwise the integral part and
 * the fraction (fraction mantissa / 10^scale) are converted separately and added, then that sum is
 * scaled by 10^scale, rounded half away from zero, and divided back. `Number(bigint)` and
 * `Number("1e" + scale)` round to nearest as Rust's `as f64` and `10f64.powi(scale)` do here.
 */
export function rustDecimalF64(d: RustDecimal): number {
  const sign = (x: number) => (d.negative ? -x : x);
  if (d.scale === 0) return sign(Number(d.mantissa));
  const precision = 10n ** BigInt(d.scale);
  const integral = Number(d.mantissa / precision);
  const frac = Number(d.mantissa % precision) / Number(precision);
  if (frac === 0) return sign(integral);
  const value = integral + frac;
  const roundTo = Number(`1e${d.scale}`);
  return sign(Math.round(value * roundTo) / roundTo);
}
