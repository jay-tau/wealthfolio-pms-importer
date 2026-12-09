// Values that crossed to or from the analysis worker (spec §2: the core's exact numbers) made whole
// again. `postMessage` copies by the structured clone algorithm, which keeps plain objects, arrays,
// Maps, Sets, bigints, `undefined` members and shared references, but not a class's prototype: a
// Decimal or a Fraction arrives as a plain object with the same own fields. Each is given its
// prototype back here, in place, so it compares, does arithmetic and serialises (`toJSON`, the
// host's canonical digest) exactly as the original did. Both classes are immutable and keep their
// fields normalised, so the copied fields are already a valid value.

import { Fraction } from "../core/fraction.ts";
import { Decimal } from "../wealthspectrum/decimal.ts";

const keysAre = (o: object, a: string, b: string) => {
  const keys = Object.keys(o);
  return keys.length === 2 && keys[0] === a && keys[1] === b;
};

/** A Decimal's own fields, as a structured clone leaves them: `coefficient` (a bigint), then `scale` (a whole number ≥ 0). */
export function isDecimalShape(o: object): o is { coefficient: bigint; scale: number } {
  if (!keysAre(o, "coefficient", "scale")) return false;
  const { coefficient, scale } = o as { coefficient: unknown; scale: unknown };
  return typeof coefficient === "bigint" && typeof scale === "number" && Number.isSafeInteger(scale) && scale >= 0;
}

/** A Fraction's own fields: `num`, then `den`, both bigints, the denominator positive. */
export function isFractionShape(o: object): o is { num: bigint; den: bigint } {
  if (!keysAre(o, "num", "den")) return false;
  const { num, den } = o as { num: unknown; den: unknown };
  return typeof num === "bigint" && typeof den === "bigint" && den > 0n;
}

const isPlain = (o: object) => {
  const p = Object.getPrototypeOf(o);
  return p === Object.prototype || p === null;
};

/**
 * Gives every Decimal and Fraction in `value` its prototype back, in place, and returns `value`.
 * Visits each object once (shared references and cycles included). Objects that aren't plain (a
 * value already revived, a Date) are left as they are.
 */
export function revive<T>(value: T): T {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v !== "object" || v === null || seen.has(v)) continue;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const x of v) stack.push(x);
    } else if (v instanceof Map) {
      for (const [k, x] of v) stack.push(k, x);
    } else if (v instanceof Set) {
      for (const x of v) stack.push(x);
    } else if (isPlain(v)) {
      if (isDecimalShape(v)) Object.setPrototypeOf(v, Decimal.prototype);
      else if (isFractionShape(v)) Object.setPrototypeOf(v, Fraction.prototype);
      else for (const k of Object.keys(v)) stack.push((v as Record<string, unknown>)[k]);
    }
  }
  return value;
}
