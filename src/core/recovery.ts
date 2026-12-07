// Recovery times (spec §7.2 recovery, §3.7): an open batch's missing rows on a date that already has
// some of its rows stored.
//
// Normally every row's time is 09:00:00 + k on its date in the pinned timezone with the device's
// current rules. If those rules changed between the crash and the recovery, rows sent now would get
// a different UTC offset from the rows of the same date already stored, and could interleave with
// them in the wrong same-day order. So on a date whose stored rows aren't at the times the current
// rules give, the missing rows are sent at 09:00:00 + k with the UTC offset those stored rows imply.
// (When they are, nothing changed: the missing rows keep their rebuilt times, even on a day with two
// offsets.) All of them must imply one offset, a whole number of
// minutes (RFC 3339 offsets have no seconds); otherwise the drop is refused before `import`. Then the
// date's rows, stored ones at their instants and missing ones at the computed instants, must be
// strictly increasing in planned order and each must read back on the planned date (between
// 03:00:00 and 20:59:59 there, the day's 3-hour margin, spec §3.7: saved rows of the batch as
// well as missing ones), and across all
// dates the planned rows' instants must increase in planned (date, order) order. Dates without
// stored rows use the current rules.

import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate } from "../wealthspectrum/types.ts";
import type { BuiltActivity } from "./build.ts";
import { instantSeconds } from "./instant.ts";
import { offsetText } from "./time.ts";

export { offsetText };
import type { StoredActivity } from "./stored.ts";


/** 09:00:00 + k on `date`, as if it were UTC (ms). */
export const wallMs = (date: LocalDate, order: number) => {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d, 9, 0, order);
};

/** The largest offset RFC 3339 can write: 23:59. */
export const MAX_OFFSET = 23 * 3600 + 59 * 60;

const dateFormats = new Map<string, Intl.DateTimeFormat>();
/**
 * The date of a UTC instant in `timezone`, with the device's current rules, composed from the
 * formatter's parts: display formats differ by locale and CLDR version (en-US is month-first), so
 * the formatted string itself is never parsed.
 */
export function localDateOf(ms: number, timezone: string, locale = "en-US"): LocalDate {
  const key = `${locale} ${timezone}`;
  let f = dateFormats.get(key);
  if (!f) {
    // The Gregorian calendar and Latin digits whatever the locale (th-TH would give Buddhist years).
    f = new Intl.DateTimeFormat(locale, { timeZone: timezone, calendar: "gregory", year: "numeric", month: "2-digit", day: "2-digit", numberingSystem: "latn" });
    dateFormats.set(key, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(new Date(ms))) p[part.type] = part.value;
  return `${p.year.padStart(4, "0")}-${p.month.padStart(2, "0")}-${p.day.padStart(2, "0")}`;
}

const timeFormats = new Map<string, Intl.DateTimeFormat>();
/** The wall-clock time of a UTC instant in `timezone`, with the device's current rules, as seconds after midnight. */
export function localSecondsOf(ms: number, timezone: string): number {
  let f = timeFormats.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit", numberingSystem: "latn" });
    timeFormats.set(timezone, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(new Date(ms))) p[part.type] = part.value;
  return Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second);
}

/**
 * The window a retimed row must read back in, in the pinned zone with today's rules (spec §7.2):
 * 03:00:00 … 20:59:59, at least 3 hours from either midnight, as the day's own times are (§3.7).
 */
export const RETIMED_WINDOW = { from: 3 * 3600, to: 21 * 3600 - 1 };

/**
 * The whole second an exact instant falls in, as epoch milliseconds: floored exactly, before any
 * conversion to a float (02:59:59.9999999 as a float is 03:00:00), so a wall clock read from it
 * is the second the instant is in.
 */
export function floorMs(at: Decimal): number {
  const unit = 10n ** BigInt(at.scale);
  let whole = at.coefficient / unit;
  if (at.coefficient % unit < 0n) whole -= 1n;
  return Number(whole) * 1000;
}

/**
 * Whether an instant reads, in `timezone` with the device's current rules, on `date` between
 * 03:00:00 and 20:59:59: the day's 3-hour margin (spec §3.7), which every row of an unfinished batch
 * must keep, saved or about to be sent (§7.2).
 */
export function inMargin(instant: string, date: LocalDate, timezone: string): boolean {
  const at = instantSeconds(instant);
  if (at === undefined) return false;
  const ms = floorMs(at);
  const secs = localSecondsOf(ms, timezone);
  return localDateOf(ms, timezone) === date && secs >= RETIMED_WINDOW.from && secs <= RETIMED_WINDOW.to;
}

export type RecoveryTimes =
  | { ok: true; plan: BuiltActivity[] }
  /** The dates that can't be completed, and the plan indexes of the rows that make them so. */
  | { ok: false; dates: LocalDate[]; rows: number[] };

/**
 * The plan with missing rows on partly stored dates re-timed, or the dates that can't be. Dates
 * after `committedTo` (all of them when it's null) are the batch's: there every saved row must also
 * keep the day's margin (inMargin), whether or not anything is missing.
 */
export function recoveryTimes(
  plan: readonly BuiltActivity[], stored: readonly StoredActivity[], timezone: string, committedTo: LocalDate | null = null,
): RecoveryTimes {
  const storedById = new Map(stored.map((a) => [a.recordId, a]));
  const byDate = new Map<LocalDate, number[]>();
  for (const [i, a] of plan.entries()) {
    const day = byDate.get(a.localDate);
    if (day) day.push(i);
    else byDate.set(a.localDate, [i]);
  }
  const out = [...plan];
  const bad: LocalDate[] = [];
  const badRows = new Set<number>();
  for (const [date, idx] of [...byDate].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const have = idx.filter((i) => storedById.has(plan[i].row.sourceRecordId));
    const missing = idx.filter((i) => !storedById.has(plan[i].row.sourceRecordId));
    // A saved row of the batch outside the day's margin: under rules 3 hours from the browser's,
    // Wealthfolio could book it on another date. Refused before anything is sent.
    const outside = committedTo === null || date > committedTo ? have.filter((i) => !inMargin(storedById.get(plan[i].row.sourceRecordId)!.instant, date, timezone)) : [];
    if (outside.length) {
      bad.push(date);
      for (const i of outside) badRows.add(i);
      continue;
    }
    if (have.length === 0 || missing.length === 0) continue;
    // The stored rows are at the times the current rules give: the missing ones go at theirs too
    // (a day can legitimately have two offsets, as on a daylight-saving change).
    const same = have.every((i) => {
      const at = instantSeconds(storedById.get(plan[i].row.sourceRecordId)!.instant);
      return at !== undefined && at.eq(instantSeconds(plan[i].instant)!);
    });
    if (same) continue;
    // Each stored row's implied offset, exactly (instants may have sub-millisecond digits).
    const implied = have.map((i) => {
      const at = instantSeconds(storedById.get(plan[i].row.sourceRecordId)!.instant);
      return at === undefined ? undefined : Decimal.of(wallMs(date, plan[i].order) / 1000).sub(at);
    });
    const first = implied[0];
    const one = first !== undefined && implied.every((o) => o !== undefined && o.eq(first));
    // One offset, whole minutes, within what RFC 3339 can write (±23:59): checked on the exact
    // decimal, before any conversion to a float could round a fraction away.
    // (Widening the bound to ±24:00 would change nothing: the payload re-parse below rejects a
    // "24:00" offset; an equivalent mutant, round 11, Codex 14.)
    const whole = one && first.scale === 0 && first.coefficient % 60n === 0n && first.abs().lte(Decimal.of(MAX_OFFSET));
    const offset = whole ? Number(first.coefficient) : NaN;
    if (!whole) {
      // The saved rows don't agree on one offset: they're the ones named.
      bad.push(date);
      for (const i of have) badRows.add(i);
      continue;
    }
    // Only the missing rows are retimed. Retiming the stored ones too would change nothing that's
    // read: the offset is inferred from them, so it gives back their own stored instants, and
    // stored rows aren't sent (round 10, Codex 14: an equivalent mutant).
    for (const i of missing) {
      const a = plan[i];
      const ms = wallMs(date, a.order) - offset * 1000;
      const wall = new Date(wallMs(date, a.order)).toISOString().slice(0, 19);
      out[i] = { ...a, instant: new Date(ms).toISOString().slice(0, 19) + "+00:00", row: { ...a.row, date: wall + offsetText(offset) } };
    }
    // The date's rows in planned order: strictly increasing instants, each on the planned date. A
    // missing row is checked from its emitted payload: `row.date` must parse to its instant. The
    // date's plan indexes are sorted once, for both the rows and the names of the rows out of place.
    const sortedIdx = [...idx].sort((x, y) => plan[x].order - plan[y].order);
    const rows = sortedIdx.map((i) => {
      const s = storedById.get(plan[i].row.sourceRecordId);
      if (s) return { at: instantSeconds(s.instant), date: s.localDate };
      // The emitted payload (`row.date`) is what Wealthfolio will read, so that's what's checked. With
      // a whole-minute offset within ±23:59 and this formatter, it encodes the same instant as
      // `instant`; parsing `instant` instead is an equivalent mutant on current inputs (round 22),
      // and `same` below keeps the two tied.
      const at = instantSeconds(out[i].row.date);
      const same = at !== undefined && at.eq(instantSeconds(out[i].instant)!);
      // An emitted payload always parses (it's built here); `at` undefined already fails the order
      // check, so the empty date only names the failure (round 12: an equivalent mutant).
      if (at === undefined) return { at: undefined, date: "" };
      // A retimed row keeps the day's 3-hour margin: a saved row moved late (or early) makes the
      // inferred offset carry the missing rows towards midnight, where a 3-hour difference between
      // the browser's rules and Wealthfolio's would put them on another date.
      // Retimed payloads are whole seconds, so flooring changes nothing here; it's kept for one rule
      // throughout (round 14: an equivalent mutant on valid inputs).
      const ms = floorMs(at);
      const secs = localSecondsOf(ms, timezone);
      const inWindow = secs >= RETIMED_WINDOW.from && secs <= RETIMED_WINDOW.to;
      return { at: same && inWindow ? at : undefined, date: localDateOf(ms, timezone) };
    });
    // Each row out of place: no time, another date, or not after the row before it.
    const wrong = sortedIdx.filter((_, k) => {
      const r = rows[k];
      const prev = k === 0 ? undefined : rows[k - 1].at;
      // Compared with the row before only when both have a usable time: a row after one that has
      // none is named only for its own faults (step 6, round 23).
      return r.at === undefined || r.date !== date || (prev !== undefined && !prev.lt(r.at));
    });
    if (wrong.length) {
      bad.push(date);
      for (const i of wrong) badRows.add(i);
    }
  }
  if (bad.length) return { ok: false, dates: bad, rows: [...badRows].sort((x, y) => x - y) };
  // Across dates too: every planned row, stored ones at their instants and the rest at the instants
  // they'll be sent with, strictly increasing in planned (date, order) order. Wealthfolio's FIFO
  // orders lots by instant, so a row that lands before an earlier date's row would change it.
  const times = out.map((a) => {
    const s = storedById.get(a.row.sourceRecordId);
    return instantSeconds(s ? s.instant : a.instant);
  });
  // This also covers each date's own rows (the plan is in (date, order) order), so the within-date
  // check above is a second line that only names the date; and two rows on different local dates
  // can't share an instant, so equality here can only be within a date, where both checks are strict.
  for (let k = 1; k < out.length; k++) {
    const [prev, cur] = [times[k - 1], times[k]];
    if (!prev || !cur || !prev.lt(cur)) {
      // Both rows of the inversion (round 15): the one before, and the one not after it.
      bad.push(out[k].localDate);
      badRows.add(k - 1);
      badRows.add(k);
    }
  }
  return bad.length ? { ok: false, dates: [...new Set(bad)], rows: [...badRows].sort((x, y) => x - y) } : { ok: true, plan: out };
}
