// Exact decimals over bigint (spec §2: numbers never become JS floats). A value is
// coefficient × 10^-scale, kept normalised (no trailing zeros in the fraction), so two equal values
// are structurally equal and compare with deepEqual.

export type RoundingMode = "half-even" | "half-up";

export class Decimal {
  readonly coefficient: bigint;
  readonly scale: number;

  private constructor(coefficient: bigint, scale: number) {
    while (scale > 0 && coefficient % 10n === 0n) {
      coefficient /= 10n;
      scale--;
    }
    if (coefficient === 0n) scale = 0;
    this.coefficient = coefficient;
    this.scale = scale;
  }

  static readonly ZERO = new Decimal(0n, 0);

  /** coefficient × 10^-scale. */
  static of(coefficient: bigint | number, scale = 0): Decimal {
    if (typeof coefficient === "number" && !Number.isSafeInteger(coefficient)) throw new RangeError("Decimal.of needs an integer");
    if (!Number.isInteger(scale) || scale < 0) throw new RangeError("Decimal.of needs a scale ≥ 0");
    return new Decimal(BigInt(coefficient), scale);
  }

  /** Plain decimal text: optional leading "-", digits, optional fraction. No grouping. */
  static parse(text: string): Decimal {
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
    if (!m) throw new SyntaxError("not a plain decimal");
    const frac = m[3] ?? "";
    const v = BigInt(m[2] + frac);
    return new Decimal(m[1] ? -v : v, frac.length);
  }

  /** Like parse, but returns undefined instead of throwing. */
  static tryParse(text: string): Decimal | undefined {
    return /^-?\d+(?:\.\d+)?$/.test(text) ? Decimal.parse(text) : undefined;
  }

  private static align(a: Decimal, b: Decimal): [bigint, bigint, number] {
    const s = Math.max(a.scale, b.scale);
    return [a.coefficient * 10n ** BigInt(s - a.scale), b.coefficient * 10n ** BigInt(s - b.scale), s];
  }

  add(o: Decimal): Decimal {
    const [x, y, s] = Decimal.align(this, o);
    return new Decimal(x + y, s);
  }

  sub(o: Decimal): Decimal {
    const [x, y, s] = Decimal.align(this, o);
    return new Decimal(x - y, s);
  }

  mul(o: Decimal): Decimal {
    return new Decimal(this.coefficient * o.coefficient, this.scale + o.scale);
  }

  neg(): Decimal {
    return new Decimal(-this.coefficient, this.scale);
  }

  abs(): Decimal {
    return this.coefficient < 0n ? this.neg() : this;
  }

  /** -1, 0 or 1. */
  sign(): -1 | 0 | 1 {
    return this.coefficient < 0n ? -1 : this.coefficient > 0n ? 1 : 0;
  }

  isZero(): boolean {
    return this.coefficient === 0n;
  }

  cmp(o: Decimal): -1 | 0 | 1 {
    const [x, y] = Decimal.align(this, o);
    return x < y ? -1 : x > y ? 1 : 0;
  }

  eq(o: Decimal): boolean {
    return this.cmp(o) === 0;
  }

  lt(o: Decimal): boolean {
    return this.cmp(o) < 0;
  }

  lte(o: Decimal): boolean {
    return this.cmp(o) <= 0;
  }

  gt(o: Decimal): boolean {
    return this.cmp(o) > 0;
  }

  gte(o: Decimal): boolean {
    return this.cmp(o) >= 0;
  }

  /** Rounded to dp decimals (a safe integer ≥ 0). */
  round(dp: number, mode: RoundingMode = "half-even"): Decimal {
    checkDp(dp);
    if (this.scale <= dp) return this;
    const step = 10n ** BigInt(this.scale - dp);
    const neg = this.coefficient < 0n;
    const a = neg ? -this.coefficient : this.coefficient;
    let q = a / step;
    const r = a % step;
    if (2n * r > step || (2n * r === step && (mode === "half-up" || q % 2n === 1n))) q += 1n;
    return new Decimal(neg ? -q : q, dp);
  }

  /** Shortest form: no grouping, no trailing zeros ("-0.7", "12"). */
  toString(): string {
    return this.toFixed(this.scale);
  }

  /** Exactly dp decimals (a safe integer ≥ 0); dp must be at least the value's own scale. */
  toFixed(dp: number): string {
    checkDp(dp);
    if (dp < this.scale) throw new RangeError("toFixed would round; use round() first");
    const neg = this.coefficient < 0n;
    const digits = (neg ? -this.coefficient : this.coefficient) * 10n ** BigInt(dp - this.scale);
    const s = digits.toString().padStart(dp + 1, "0");
    const int = s.slice(0, s.length - dp);
    return (neg ? "-" : "") + int + (dp > 0 ? "." + s.slice(s.length - dp) : "");
  }

  toJSON(): string {
    return this.toString();
  }
}

/** A number of decimal places: a safe integer ≥ 0 (a negative or fractional one would build a
 * malformed decimal, and an unsafe one isn't an exact count). */
function checkDp(dp: number): void {
  if (!Number.isSafeInteger(dp) || dp < 0) throw new RangeError("decimal places must be a safe integer ≥ 0");
}

/** Sum of a list. */
export function sum(xs: readonly Decimal[]): Decimal {
  return xs.reduce((s, x) => s.add(x), Decimal.ZERO);
}
