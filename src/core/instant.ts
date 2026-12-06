// Exact instants (spec §4.2, §7.2): Wealthfolio can return timestamps finer than a millisecond, and
// `Date.parse` truncates to milliseconds. Everything that compares or hashes a stored instant (the
// digest, ranks and ties, carry-in order, recovery offsets) uses these exact values.

import { Decimal } from "../wealthspectrum/decimal.ts";

// Anchored, with no space allowed anywhere, so trimming the text first changes nothing (an
// equivalent mutant, round 11, Codex 14).
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;

/**
 * Seconds since 1970-01-01T00:00:00Z, exactly, with every fractional digit kept; undefined when the
 * text isn't an RFC 3339 date-time with a valid calendar date, time and offset.
 */
export function instantSeconds(text: string): Decimal | undefined {
  const m = RFC3339.exec(text);
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return undefined;
  // A day past the month's end (30 February, 31 April) rolls over in Date.UTC; the round trip
  // catches it. The month and day checks each catch every rollover on their own, so a mutant of one
  // is masked by the other; the year check covers years Date.UTC maps (0–99 → 1900–1999), outside
  // any activity date. tests/core-match-review.test.ts keeps invalid-calendar vectors here.
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(wall);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return undefined;
  let offset = 0;
  if (!m[8]) {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) return undefined;
    offset = (m[9] === "-" ? -1 : 1) * (oh * 3600 + om * 60);
  }
  const whole = Decimal.of(wall / 1000 - offset);
  return m[7] ? whole.add(Decimal.parse("0." + m[7])) : whole;
}

/**
 * "2026-11-16T03:30:01.0000015Z": UTC, whole seconds (the floor, also before 1970), then exactly the
 * fractional digits the instant has (none when it has none).
 */
export function canonicalSeconds(seconds: Decimal): string {
  const [int, frac] = seconds.abs().toString().split(".");
  let whole = BigInt(int) * BigInt(seconds.sign() < 0 ? -1 : 1);
  let fraction = frac ?? "";
  if (seconds.sign() < 0 && fraction) {
    // −0.25 s is 0.75 s into the second before the epoch.
    whole -= 1n;
    fraction = Decimal.of(1).sub(Decimal.parse("0." + fraction)).toString().slice(2);
  }
  const base = new Date(Number(whole) * 1000).toISOString().slice(0, 19);
  return base + (fraction ? "." + fraction : "") + "Z";
}

/** The canonical text of an instant, or `invalid:<text>` when it doesn't parse. */
export function canonicalInstant(text: string): string {
  const s = instantSeconds(text);
  return s === undefined ? `invalid:${text}` : canonicalSeconds(s);
}

/** Compares two instants exactly; an unparseable one sorts last. */
export function compareInstants(a: string, b: string): number {
  const x = instantSeconds(a);
  const y = instantSeconds(b);
  if (x === undefined || y === undefined) return x === undefined ? (y === undefined ? 0 : 1) : -1;
  return x.cmp(y);
}
