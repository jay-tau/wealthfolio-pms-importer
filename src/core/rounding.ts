// Daily rounding (spec §3.4): one FEE or CREDIT per ledger date that snaps Wealthfolio's settled cash
// to the Bank Book's printed Balance.
//
// For a day d:
// - in force on d: stored POSTED add-on activities dated before `from`, rebuilt non-rounding
//   activities dated in [from, d], and rebuilt roundings dated before d;
// - pending on d: trades (and their STT) with trade date ≤ d < settlement date. A stored trade's
//   settlement date and STT come from its metadata, so its STT FEE needn't be found;
// - settled(d) = cash in force on d − cash pending on d;
// - rounding(d) = the Balance after d's last Bank Book row − settled(d).
//
// Rounding is computed only once every ledger row is paired (C4): otherwise it could stand in for a
// missing or wrong row.

import { Decimal } from "../wealthspectrum/decimal.ts";
import type { LocalDate, Source, Statement } from "../wealthspectrum/types.ts";
import type { ActivityRow, BuildResult, BuiltActivity } from "./build.ts";
import { timeOf } from "./build.ts";
import { type BuildProblem, buildProblem } from "./problems.ts";
import { day, inDateRange } from "./time.ts";
import type { Pairing } from "./pairing.ts";
import { type RoundingTuple, recordId } from "./record-id.ts";
import { type StoredState, isPosted, storedCash, tradeMetadata } from "./stored.ts";

export interface RoundingDay {
  date: LocalDate;
  /** The Balance after the date's last Bank Book row. */
  balance: Decimal;
  settled: Decimal;
  /** balance − settled; zero means no activity. */
  rounding: Decimal;
}

export type RoundingResult =
  | { computed: false; reason: "unpaired-ledger" }
  /** The drop was refused before rounding (an unfinished Forget, a period out of range). */
  | { computed: false; reason: "refused" }
  /** A rounding falls on a date the pinned zone skipped, or outside the dates handled (spec §3.7). */
  | { computed: false; reason: "time"; problem: BuildProblem }
  | {
    computed: true; days: RoundingDay[]; activities: BuiltActivity[];
    /**
     * The cash booked as settled at `to`: the stored and rebuilt activities whose cash reaches the
     * ledger by then, with the roundings. With Bank Book rows it's the last printed close; with
     * none it's the last close the stored rows book (spec §6 C6).
     */
    settledAtTo: Decimal;
  };

/** A trade whose cash reaches the ledger after its trade date. */
interface LateTrade { side: "BUY" | "SELL"; date: LocalDate }

/**
 * What a rounding alone on its date is for (spec §3.4): the earlier trades whose cash the ledger
 * books that day, by trade date ("sales of 19/11/2026").
 */
function settledTrades(trades: readonly LateTrade[]): string | undefined {
  if (trades.length === 0) return undefined;
  const sides = new Set(trades.map((t) => t.side));
  const kind = sides.size > 1 ? "trade" : sides.has("SELL") ? "sale" : "buy";
  const dates = [...new Set(trades.map((t) => t.date))].sort().map(day);
  const listed = dates.length === 1 ? dates[0] : `${dates.slice(0, -1).join(", ")} and ${dates[dates.length - 1]}`;
  return `${kind}${trades.length === 1 ? "" : "s"} of ${listed}`;
}

/**
 * The rounding activity of a date (spec §3.4, §4.1), as the day's last activity, or undefined when
 * its time doesn't exist in the pinned timezone or the date is out of range. `settles` is what it's
 * for, when nothing else is on its date.
 */
export function roundingActivity(date: LocalDate, rounding: Decimal, order: number, timezone: string, source: Source, settles?: string): BuiltActivity | undefined {
  const time = timeOf(date, order, timezone);
  if (!time) return undefined;
  const tuple: RoundingTuple = ["rounding", date];
  const credit = rounding.sign() > 0;
  const amount = rounding.abs().toString();
  const row: ActivityRow = {
    activityType: credit ? "CREDIT" : "FEE",
    ...(credit ? { subtype: "REFUND" as const } : {}),
    symbol: "", amount, fee: "0", tax: "0",
    ...(credit ? { isExternal: false as const } : {}),
    currency: "INR", date: time.date, description: settles === undefined ? "Cash rounding" : `Cash rounding · ${settles}`,
    comment: `${credit ? "+" : "−"}₹${amount} · brings cash to the PMS Bank Book balance for ${day(date)}`,
    sourceRecordId: recordId(tuple), isDraft: false, isValid: true,
  };
  return { role: "rounding", localDate: date, order, instant: time.instant, tuple, cash: rounding, cashDate: date, source, row, ...(settles === undefined ? {} : { settles }) };
}

export function computeRounding(statement: Statement, built: BuildResult, stored: StoredState, pairing: Pairing): RoundingResult {
  if (!pairing.complete) return { computed: false, reason: "unpaired-ledger" };
  const { from } = statement.period;

  // The last row of each ledger date, in date order. (The parser already refuses a Bank Book whose
  // Set Dates go backwards, so the sort below changes nothing today; it keeps this pass correct
  // without that guarantee. A mutant that drops it is equivalent under the parser.)
  const lastRow = new Map<LocalDate, { balance: Decimal; source: Source }>();
  for (const row of statement.ledger) lastRow.set(row.setDate, { balance: row.balance, source: row.source });
  const dates = [...lastRow.keys()].sort();

  // settled(d) as a running sum over dates, in one chronological pass: each change to it is an event
  // on a date. A rebuilt activity counts from the day its cash reaches the ledger (it's pending
  // before); a stored trade before `from` stops counting, with its STT, from its trade date until it
  // settles.
  const events = new Map<LocalDate, Decimal>();
  const add = (d: LocalDate, c: Decimal) => events.set(d, (events.get(d) ?? Decimal.ZERO).add(c));
  /** The trades settling on a date after their own, by that date. */
  const late = new Map<LocalDate, LateTrade[]>();
  const settles = (d: LocalDate, side: string, date: LocalDate) => {
    if (d <= date || (side !== "BUY" && side !== "SELL")) return;
    const trades = late.get(d);
    if (trades) trades.push({ side, date });
    else late.set(d, [{ side, date }]);
  };
  let settled = Decimal.ZERO;
  for (const a of stored.activities) {
    if (!isPosted(a) || a.localDate >= from) continue;
    settled = settled.add(storedCash(a));
    const m = tradeMetadata(a);
    if (!m) continue;
    // A pending stored trade takes its STT FEE with it.
    const cash = storedCash(a).sub(Decimal.parse(m.stt));
    // Its pending span starts at its trade date, before `from`; every ledger date inspected is ≥
    // `from`, so starting it at `from` instead would give the same sums. A trade that settled
    // before `from` adds both events before the first date inspected, where they cancel, so
    // skipping it would give the same sums too (round 10, Codex 14: an equivalent mutant).
    add(a.localDate, cash.neg());
    add(m.settlementDate, cash);
    settles(m.settlementDate, a.activityType, a.localDate);
  }
  // The builder and parser give every activity cashDate ≥ localDate (a trade's settlement date is
  // never before its trade date; other rows have cashDate = localDate), so the max is cashDate today;
  // it's kept as a guard, and a mutant that takes cashDate alone is equivalent under that invariant.
  for (const a of built.activities) {
    add(a.cashDate > a.localDate ? a.cashDate : a.localDate, a.cash);
    settles(a.cashDate, a.row.activityType, a.localDate);
  }
  const eventDates = [...events.keys()].sort();
  let e = 0;

  const days: RoundingDay[] = [];
  const activities: BuiltActivity[] = [];
  for (const d of dates) {
    while (e < eventDates.length && eventDates[e] <= d) settled = settled.add(events.get(eventDates[e++])!);
    const { balance, source } = lastRow.get(d)!;
    const rounding = balance.sub(settled);
    days.push({ date: d, balance, settled, rounding });
    if (!rounding.isZero()) {
      const others = built.dayCounts[d] ?? 0;
      const a = roundingActivity(d, rounding, others + 1, built.timezone, source, others === 0 ? settledTrades(late.get(d) ?? []) : undefined);
      if (!a) {
        // The builder's own problem for a time it can't give, at the Bank Book row; positions only.
        const at = { file: source.file, report: "bankBook" as const, record: source.record, line: source.line };
        return { computed: false, reason: "time", problem: buildProblem(inDateRange(d) ? "skipped-local-time" : "date-out-of-range", at) };
      }
      activities.push(a);
      // Rounding counts from the next date on (in force: roundings before d). settled + rounding is
      // the printed close, so assigning the close directly is the same (round 12: an equivalent mutant).
      settled = settled.add(rounding);
    }
  }
  // Everything that settles after the last ledger date, by `to`. (`< to` here is an equivalent
  // mutant: with pairing complete, every event dated in [from, to] is on a ledger date the loop above
  // already consumed; only stored events before `from` can remain when there's no ledger date. Step 6,
  // round 15.)
  const { to } = statement.period;
  while (e < eventDates.length && eventDates[e] <= to) settled = settled.add(events.get(eventDates[e++])!);
  return { computed: true, days, activities, settledAtTo: settled };
}
