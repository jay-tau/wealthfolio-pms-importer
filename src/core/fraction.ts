// Exact fractions over bigint, for the FIFO replay (spec §6): relieving part of a lot prorates its
// cost by quantity, and a sale's proceeds across the lots it relieves, so the replay divides. A
// Decimal can't hold a third; a float would lose digits (spec §2). Values are kept reduced, with a
// positive denominator.

import type { Decimal } from "../wealthspectrum/decimal.ts";

// Negation is written 0n − x: exact for bigints (the float guard reads a unary minus as a coercion).
const absBig = (a: bigint): bigint => (a < 0n ? 0n - a : a);

const gcd = (a: bigint, b: bigint): bigint => {
  let x = absBig(a);
  let y = absBig(b);
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
};

export class Fraction {
  readonly num: bigint;
  readonly den: bigint;

  private constructor(num: bigint, den: bigint) {
    if (den === 0n) throw new RangeError("a fraction's denominator can't be 0");
    if (den < 0n) {
      num = 0n - num;
      den = 0n - den;
    }
    const g = gcd(num, den);
    // gcd(0, den) is den, so 0 is stored as 0/1.
    this.num = num / g;
    this.den = den / g;
  }

  static readonly ZERO = new Fraction(0n, 1n);

  static from(d: Decimal): Fraction {
    return new Fraction(d.coefficient, 10n ** BigInt(d.scale));
  }

  add(o: Fraction): Fraction {
    return new Fraction(this.num * o.den + o.num * this.den, this.den * o.den);
  }

  sub(o: Fraction): Fraction {
    return new Fraction(this.num * o.den - o.num * this.den, this.den * o.den);
  }

  mul(o: Fraction): Fraction {
    return new Fraction(this.num * o.num, this.den * o.den);
  }

  /** this ÷ o; o must not be 0. */
  div(o: Fraction): Fraction {
    return new Fraction(this.num * o.den, this.den * o.num);
  }

  cmp(o: Fraction): -1 | 0 | 1 {
    const l = this.num * o.den;
    const r = o.num * this.den;
    return l < r ? -1 : l > r ? 1 : 0;
  }

  eq(o: Fraction): boolean {
    return this.num === o.num && this.den === o.den;
  }

  isZero(): boolean {
    return this.num === 0n;
  }

  /** |this − d| ≤ tolerance, exactly. */
  within(d: Decimal, tolerance: Decimal): boolean {
    const diff = this.sub(Fraction.from(d));
    return new Fraction(absBig(diff.num), diff.den).cmp(Fraction.from(tolerance)) <= 0;
  }

  /** In a JSON key: the value as num/den (exact, and equal for equal values: it's kept reduced). */
  toJSON(): string {
    return this.toString();
  }

  /** For tests and diagnostics: the value as num/den. */
  toString(): string {
    return this.den === 1n ? `${this.num}` : `${this.num}/${this.den}`;
  }
}
