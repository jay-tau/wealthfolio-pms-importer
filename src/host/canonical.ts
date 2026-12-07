// Canonical JSON of a computed value, for exact comparisons (spec §7.2 step 1).

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/**
 * Canonical JSON of a computed value: plain objects with their keys sorted (so two objects that
 * differ only in key order are one text), Decimals and Fractions by their exact text, Maps and Sets
 * as sorted entries.
 */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (typeof v === "bigint") return `${v}n`;
    if (v instanceof Map) return { "@map": [...v.entries()].map(([k, x]) => [canonical(k), x]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) };
    if (v instanceof Set) return { "@set": [...v].map((x) => canonical(x)).sort() };
    if (v === undefined) return null;
    if (isPlain(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
    return v;
  });
}
