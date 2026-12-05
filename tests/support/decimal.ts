// Test helper: exact fixed-point decimals as bigint in units of 10^-8, and calendar days. Enough for
// the made-up period generator; the add-on's own decimal type comes in step 3.

export type Dec = bigint;
const SCALE = 8;
const ONE = 10n ** BigInt(SCALE);
export type Rounding = "half-even" | "half-up";

/** Parses "1,234.5678", "-0.70" or "12". */
export function dec(text: string): Dec {
  const s = text.replace(/,/g, "");
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m || (m[3] ?? "").length > SCALE) throw new Error(`not a decimal: ${text}`);
  const v = BigInt(m[2]) * ONE + BigInt((m[3] ?? "").padEnd(SCALE, "0"));
  return m[1] ? -v : v;
}

/** n × 10^-dp, for an integer n. */
export function units(n: number | bigint, dp: number): Dec {
  return BigInt(n) * 10n ** BigInt(SCALE - dp);
}

/** Exact product; throws if it needs more than 8 decimals. */
export function mul(a: Dec, b: Dec): Dec {
  const p = a * b;
  if (p % ONE !== 0n) throw new Error("product needs more than 8 decimals");
  return p / ONE;
}

export function round(a: Dec, dp: number, mode: Rounding = "half-even"): Dec {
  const step = 10n ** BigInt(SCALE - dp);
  const neg = a < 0n;
  const abs = neg ? -a : a;
  let q = abs / step;
  const r = abs % step;
  if (2n * r > step || (2n * r === step && (mode === "half-up" || q % 2n === 1n))) q += 1n;
  const v = q * step;
  return neg ? -v : v;
}

/** True when a has exactly half a unit of the dp-th decimal left over (a tie at dp). */
export function isTie(a: Dec, dp: number): boolean {
  const step = 10n ** BigInt(SCALE - dp);
  const r = (a < 0n ? -a : a) % step;
  return 2n * r === step;
}

export function abs(a: Dec): Dec {
  return a < 0n ? -a : a;
}

/** Fixed dp, optional western comma grouping. a must already have at most dp decimals. */
export function fmt(a: Dec, dp: number, group = false): string {
  if (round(a, dp) !== a) throw new Error(`fmt: ${a} has more than ${dp} decimals`);
  const neg = a < 0n;
  const v = neg ? -a : a;
  let int = (v / ONE).toString();
  const frac = (v % ONE).toString().padStart(SCALE, "0").slice(0, dp);
  if (group) int = int.replace(/\B(?=(\d{3})+$)/g, ",");
  return (neg ? "-" : "") + int + (dp > 0 ? "." + frac : "");
}

/** A CSV number field: grouped, quoted when it has a comma. */
export function csvNum(a: Dec, dp: number): string {
  const s = fmt(a, dp, true);
  return s.includes(",") ? `"${s}"` : s;
}

/** Shortest form, no grouping or trailing zeros (record tuples and expected files). */
export function plain(a: Dec): string {
  const neg = a < 0n;
  const v = neg ? -a : a;
  const frac = (v % ONE).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + (v / ONE).toString() + (frac ? "." + frac : "");
}

// ---- days: ISO strings "2026-11-16" (UTC calendar arithmetic)

export type Day = string;

export function addDays(d: Day, n: number): Day {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

export function weekday(d: Day): number {
  return new Date(`${d}T00:00:00Z`).getUTCDay();
}

export function nextWeekday(d: Day): Day {
  let n = addDays(d, 1);
  while (weekday(n) === 0 || weekday(n) === 6) n = addDays(n, 1);
  return n;
}

export function daysBetween(a: Day, b: Day): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** "16/11/2026" */
export function dmy(d: Day): string {
  return `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
}

/** a ÷ b rounded to dp decimals (exact rational rounding). */
export function div(a: Dec, b: Dec, dp: number, mode: Rounding = "half-even"): Dec {
  if (b === 0n) throw new Error("division by zero");
  const neg = a < 0n !== b < 0n;
  const A = a < 0n ? -a : a;
  const B = b < 0n ? -b : b;
  const k = 10n ** BigInt(dp);
  let q = (A * k) / B;
  const r = (A * k) % B;
  if (2n * r > B || (2n * r === B && (mode === "half-up" || q % 2n === 1n))) q += 1n;
  const v = units(q, dp);
  return neg ? -v : v;
}
