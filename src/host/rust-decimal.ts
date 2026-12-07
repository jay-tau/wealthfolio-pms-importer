// rust_decimal 1.43.0's conversions that Wealthfolio 3.13.1 applies to values the add-on checks,
// reproduced exactly over bigint (the crate's source, read-only in the cargo registry):
//
// - `Decimal::from_f64` (decimal.rs `from_f64` and `base2_to_decimal`, with `remove_excess_bits`):
//   3.13.1 reads a numeric `metadata.contractMultiplier` this way;
// - `Decimal::from_str` (str.rs `parse_str_radix_10`, then decimal.rs `from_scientific_lossy` for text
//   with an exponent): a sign, digits, one point and underscores after the first digit; digits past
//   what 96 bits and 28 places hold rounded on the next digit alone (5 or more rounds up); exponents
//   exactly, but for the two cases the crate itself rounds, which are reported as not known;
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

/**
 * `parse_str_radix_10` (str.rs): an optional sign first, digits with at most one point, and
 * underscores anywhere after the first digit (separators, skipped); digits past what 96 bits and
 * 28 places hold are rounded on the next digit alone (5 or more rounds up). "error" for anything
 * else (no digit, a second point, any other character, surrounding spaces included: it doesn't
 * trim), and for an integer part past 96 bits.
 */
function parseRadix10(text: string): RustDecimal | "error" {
  let i = 0;
  let negative = false;
  if (text[0] === "-" || text[0] === "+") {
    negative = text[0] === "-";
    i = 1;
  }
  let int = "";
  let frac = "";
  let point = false;
  let seen = false;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c >= "0" && c <= "9") {
      seen = true;
      if (point) frac += c;
      else int += c;
    } else if (c === "." && !point) point = true;
    else if (c === "_" && seen) continue;
    else return "error";
  }
  if (!seen) return "error";
  let data = 0n;
  let scale = 0;
  for (const d of int) {
    data = data * 10n + BigInt(d);
    if (data >= TWO_96) return "error";
  }
  const fraction = [...frac].map(Number);
  for (let k = 0; k < fraction.length; k++) {
    const next = data * 10n + BigInt(fraction[k]);
    // Past 28 places, or past 96 bits: the crate rounds on this digit alone and stops.
    if (scale >= MAX_SCALE || next >= TWO_96) {
      if (fraction[k] >= 5) {
        data += 1n;
        if (data >= TWO_96) {
          if (scale === 0) return "error";
          data = (data + 4n) / 10n;
          scale -= 1;
        }
      }
      return { mantissa: data, scale, negative };
    }
    data = next;
    scale += 1;
  }
  return { mantissa: data, scale, negative };
}

/**
 * `Decimal::from_str` (decimal.rs): parse_str_radix_10, and, when that fails and the text has an
 * `e` or `E`, `from_scientific_lossy`: split at the first one, the base read by parse_str_radix_10,
 * the exponent an optional `-` then a `u32` as Rust reads one (an optional `+`, digits). "error"
 * where the crate refuses; "unsupported" for the two cases whose rounding this module doesn't
 * reproduce (a negative exponent pushing the scale past 28, which rescales; a positive one pushing
 * the mantissa past 96 bits, which `checked_mul` may round), counted as not known.
 */
export function rustDecimalFromStr(text: string): RustDecimal | "unsupported" | "error" {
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
    if (base.scale + e > MAX_SCALE) return "unsupported";
    return { ...base, scale: base.scale + e };
  }
  if (e <= base.scale) return { ...base, scale: base.scale - e };
  if (e > MAX_SCALE) return "error";
  const mantissa = base.mantissa * 10n ** n;
  if (mantissa >= TWO_96) return "unsupported";
  return { mantissa, scale: base.scale, negative: base.negative };
}

const ONE: RustDecimal = { mantissa: 1n, scale: 0, negative: false };

/**
 * 3.13.1's contract multiplier for a non-option asset (assets_model.rs,
 * `explicit_contract_multiplier_from_asset_metadata`): `metadata.contractMultiplier` as a JSON number
 * through `Decimal::from_f64`, or as text through `Decimal::from_str`, kept when above zero; anything
 * else (absent, not a number or text, text the crate refuses, zero or less) is the default, 1.
 * Undefined only for the two scientific cases whose rounding isn't reproduced: not known.
 */
export function effectiveContractMultiplier(metadata: unknown): RustDecimal | undefined {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return ONE;
  const v = (metadata as Record<string, unknown>).contractMultiplier;
  if (typeof v === "number") {
    const d = rustDecimalFromF64(v);
    return d && isPositive(d) ? d : ONE;
  }
  if (typeof v === "string") {
    const d = rustDecimalFromStr(v);
    if (d === "unsupported") return undefined;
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
