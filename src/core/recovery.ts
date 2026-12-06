// Recovery times (spec §7.2 recovery, §3.7): an open batch's missing rows on a date that already has
// some of its rows stored.
//
// Normally every row's time is 09:00:00 + k on its date in the pinned timezone with the device's
// current rules. If those rules changed between the crash and the recovery, rows sent now would get
// a different UTC offset from the rows of the same date already stored, and could interleave with
// them in the wrong same-day order. So on such a date the missing rows are sent at 09:00:00 + k with
// the UTC offset that date's stored rows imply. All of them must imply one offset, a whole number of
// minutes (RFC 3339 offsets have no seconds); otherwise the drop is refused before `import`. Then the
// date's rows, stored ones at their instants and missing ones at the computed instants, must be
// strictly increasing in planned order and each must read back on the planned date. Dates without
// stored rows use the current rules.

import type { LocalDate } from "../wealthspectrum/types.ts";
import type { BuiltActivity } from "./build.ts";
import type { StoredActivity } from "./stored.ts";

const pad = (n: number) => String(n).padStart(2, "0");

/** 09:00:00 + k on `date`, as if it were UTC (ms). */
export const wallMs = (date: LocalDate, order: number) => {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d, 9, 0, order);
};

/** "+05:30" for 19800 seconds. */
export function offsetText(seconds: number): string {
  const a = Math.abs(seconds);
  return `${seconds < 0 ? "-" : "+"}${pad(Math.floor(a / 3600))}:${pad(Math.floor((a % 3600) / 60))}`;
}

const dateFormats = new Map<string, Intl.DateTimeFormat>();
/** The date of a UTC instant in `timezone`, with the device's current rules. */
export function localDateOf(ms: number, timezone: string): LocalDate {
  let f = dateFormats.get(timezone);
  if (!f) dateFormats.set(timezone, (f = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" })));
  return f.format(new Date(ms));
}

export type RecoveryTimes =
  | { ok: true; plan: BuiltActivity[]; adjusted: LocalDate[] }
  | { ok: false; dates: LocalDate[] };

/** The plan with missing rows on partly stored dates re-timed, or the dates that can't be. */
export function recoveryTimes(plan: readonly BuiltActivity[], stored: readonly StoredActivity[], timezone: string): RecoveryTimes {
  const storedById = new Map(stored.map((a) => [a.recordId, a]));
  const byDate = new Map<LocalDate, number[]>();
  for (const [i, a] of plan.entries()) byDate.set(a.localDate, [...(byDate.get(a.localDate) ?? []), i]);
  const out = [...plan];
  const adjusted: LocalDate[] = [];
  const bad: LocalDate[] = [];
  for (const [date, idx] of [...byDate].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const have = idx.filter((i) => storedById.has(plan[i].row.sourceRecordId));
    const missing = idx.filter((i) => !storedById.has(plan[i].row.sourceRecordId));
    if (have.length === 0 || missing.length === 0) continue;
    const offsets = new Set(have.map((i) => (wallMs(date, plan[i].order) - Date.parse(storedById.get(plan[i].row.sourceRecordId)!.instant)) / 1000));
    const [offset] = offsets;
    if (offsets.size !== 1 || !Number.isInteger(offset) || offset % 60 !== 0) {
      bad.push(date);
      continue;
    }
    for (const i of missing) {
      const a = plan[i];
      const ms = wallMs(date, a.order) - offset * 1000;
      const wall = new Date(wallMs(date, a.order)).toISOString().slice(0, 19);
      out[i] = { ...a, instant: new Date(ms).toISOString().slice(0, 19) + "+00:00", row: { ...a.row, date: wall + offsetText(offset) } };
    }
    // The date's rows in planned order: strictly increasing instants, each on the planned date.
    const rows = [...idx].sort((x, y) => plan[x].order - plan[y].order).map((i) => {
      const s = storedById.get(plan[i].row.sourceRecordId);
      return s ? { ms: Date.parse(s.instant), date: s.localDate } : { ms: Date.parse(out[i].instant), date: localDateOf(Date.parse(out[i].instant), timezone) };
    });
    const ordered = rows.every((r, k) => r.date === date && !Number.isNaN(r.ms) && (k === 0 || rows[k - 1].ms < r.ms));
    if (!ordered) bad.push(date);
    else adjusted.push(date);
  }
  return bad.length ? { ok: false, dates: bad } : { ok: true, plan: out, adjusted };
}
