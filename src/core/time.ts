// Same-day times (spec §3.7): an activity's time is 09:00:00 plus k seconds on its date, in the
// timezone pinned at the first import (UTC when Wealthfolio's setting is "" or missing).

import type { LocalDate } from "../wealthspectrum/types.ts";

/** A day as the check screen shows it: DD/MM/YYYY. */
export const day = (d: string): string => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;

/** The timezone to use: the pinned IANA name, or UTC when it's "" or missing. */
export function effectiveTimezone(pinned: string | undefined): string {
  return pinned === undefined || pinned === "" ? "UTC" : pinned;
}

const formats = new Map<string, Intl.DateTimeFormat>();

/** Undefined when the runtime doesn't know the timezone. */
function formatFor(timezone: string): Intl.DateTimeFormat | undefined {
  let f = formats.get(timezone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      });
    } catch {
      return undefined;
    }
    formats.set(timezone, f);
  }
  return f;
}

export function isKnownTimezone(timezone: string): boolean {
  return formatFor(timezone) !== undefined;
}

/** The zone's offset from UTC, in seconds, at a UTC instant (ms). */
function offsetAt(f: Intl.DateTimeFormat, utcMs: number): number {
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(new Date(utcMs))) if (part.type !== "literal") p[part.type] = Number(part.value);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((wall - Math.floor(utcMs / 1000) * 1000) / 1000);
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** "+05:30" for 19800 seconds, "-00:30" for −1800. Offsets are whole minutes within ±23:59 (the builder's and recovery's). */
export function offsetText(seconds: number): string {
  const sign = seconds < 0 ? "-" : "+";
  const a = Math.abs(seconds);
  return `${sign}${pad(Math.floor(a / 3600))}:${pad(Math.floor((a % 3600) / 60))}`;
}

export interface ActivityTime {
  /** RFC 3339 wall time with the zone's offset, as sent: "2026-11-16T09:00:01+05:30". */
  date: string;
  /** The same instant in UTC, as Wealthfolio reads it back: "2026-11-16T03:30:01+00:00". */
  instant: string;
}

/** The earliest activity date (spec §3.7). Before it, zones had offsets with seconds, which RFC 3339
 * can't write, and Date.UTC reads years 0–99 as 1900–1999; no statement goes back that far. */
export const DATE_FLOOR: LocalDate = "1990-01-01";
/** The latest activity date (spec §3.7). Past it, a time can cross into year 10000, which ISO
 * strings write as "+010000-…" (9999-12-31 at 12:00 in Etc/GMT+12). */
export const DATE_CEILING: LocalDate = "2099-12-31";

/** Within DATE_FLOOR … DATE_CEILING. */
export const inDateRange = (date: LocalDate): boolean => date >= DATE_FLOOR && date <= DATE_CEILING;

/**
 * The time of the k-th activity (k from 1) on a date, in a timezone (spec §3.7), or undefined when
 * the date is outside DATE_FLOOR … DATE_CEILING or that local date and time don't exist there (a day or hour the zone
 * skipped, as Pacific/Apia skipped 30/12/2011): the computed instant must read back, in the zone, as
 * the requested wall time. Throws RangeError for an unknown timezone or a k outside 1 … MAX_ORDER;
 * the builder checks both first.
 */
export function wallTime(date: LocalDate, k: number, timezone: string): ActivityTime | undefined {
  const f = formatFor(timezone);
  if (!f) throw new RangeError("unknown timezone");
  if (!Number.isInteger(k) || k < 1 || k > MAX_ORDER) throw new RangeError("k must be 1 … MAX_ORDER");
  if (!inDateRange(date)) return undefined;
  const seconds = 9 * 3600 + k;
  const [y, m, d] = date.split("-").map(Number);
  const wallMs = Date.UTC(y, m - 1, d, 0, 0, seconds);
  // The offset at the wall time: guess with the offset at the wall time read as UTC, then correct
  // once (needed only near a DST change).
  let offset = offsetAt(f, wallMs);
  const second = offsetAt(f, wallMs - offset * 1000);
  if (second !== offset) offset = second;
  const utcMs = wallMs - offset * 1000;
  // The round trip: the instant, read in the zone, must be the requested date and wall time.
  if (offsetAt(f, utcMs) !== offset) return undefined;
  const wall = `${date}T${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
  return { date: wall + offsetText(offset), instant: new Date(utcMs).toISOString().slice(0, 19) + "+00:00" };
}

/** wallTime, throwing RangeError when the date is outside DATE_FLOOR … DATE_CEILING or the local
 * time doesn't exist in the zone. */
export function activityTime(date: LocalDate, k: number, timezone: string): ActivityTime {
  const t = wallTime(date, k, timezone);
  if (!t) throw new RangeError("the local time doesn't exist in the timezone");
  return t;
}

/**
 * The largest k a day can have: 09:00:00 + k ≤ 20:59:59 (spec §3.7). Every time is then more than
 * 3 hours before the next midnight (and 9 hours after the last), so if Wealthfolio's timezone rules
 * and the browser's disagree by up to 3 hours, an activity still lands on its date: 20:59:59 + 3 h
 * is 23:59:59, where 21:00:00 + 3 h would be midnight, the next date. The last slot is the day's
 * rounding, so a day holds MAX_ORDER − 1 other activities.
 */
export const MAX_ORDER = 12 * 3600 - 1;
