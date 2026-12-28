// Build (spec §3.2, §3.3, §3.5, §3.7, §4.1, §4.3): the non-rounding activities of a drop.
//
// Pure: no UI, no host calls. Input is the parsed Statement, the confirmed listing of each ISIN, the
// pinned timezone and the stored activities (read only to tell the account's first deposits from
// later ones, §3.5). Output is every BUY, SELL, STT FEE and DEPOSIT with its fields as decimal
// strings, its record ID and time, plus what the later steps need: each activity's exact signed cash
// and the date it reaches the ledger, each trade's pending information, and how many activities each
// day already has (rounding comes last on its day, spec §3.7).
//
// Rounding (§3.4, rounding.ts), settlement pairing (§3.6, pairing.ts), matching existing activities
// and storage (§7, drop.ts, periods.ts, stored.ts) build on this; the checks (§6) are step 6.

import type { Decimal } from "../wealthspectrum/decimal.ts";
import type { LedgerRow, LocalDate, Source, Statement, Trade } from "../wealthspectrum/types.ts";
import { type BuildProblem, buildProblem } from "./problems.ts";
import type { StoredActivity } from "./stored.ts";
import { type DepositTuple, type RecordTuple, type SttTuple, type TradeTuple, nameHash, occurrenceCounter, recordId, tupleDecimal } from "./record-id.ts";
import { type ActivityTime, MAX_ORDER, effectiveTimezone, inDateRange, isKnownTimezone, wallTime } from "./time.ts";

/** A confirmed NSE listing (spec §5), as the caller resolved it. */
export interface Listing {
  symbol: string;
  exchangeMic: string;
  quoteCcy: string;
  instrumentType: string;
  assetId?: string;
}

/** ISIN → confirmed listing. */
export type Listings = Readonly<Record<string, Listing>>;

/** A trade's add-on metadata (spec §3.2, §4.1). */
export interface TradeMetadata {
  settlementDate: LocalDate;
  /** Printed STT. */
  stt: string;
  /** Printed Settlement Amount, signed: + for a sale, − for a buy. */
  settlementAmount: string;
  nameHash: string;
}

/** The fields sent to Wealthfolio (spec §4.1), all decimals as strings. The host adds `accountId`. */
export interface ActivityRow {
  activityType: "BUY" | "SELL" | "FEE" | "DEPOSIT" | "CREDIT";
  /** Rounding CREDITs only (spec §3.4). */
  subtype?: "REFUND";
  symbol: string;
  exchangeMic?: string;
  quoteCcy?: string;
  instrumentType?: string;
  assetId?: string;
  quantity?: string;
  unitPrice?: string;
  amount: string;
  fee: "0";
  tax: "0";
  currency: "INR";
  /** RFC 3339 in the pinned timezone. */
  date: string;
  /** Rounding CREDITs only: an internal flow (spec §3.4). */
  isExternal?: false;
  /** Deposits and roundings only: Wealthfolio's activity list title. */
  description?: string;
  comment: string;
  metadata?: TradeMetadata;
  sourceRecordId: string;
  isDraft: false;
  isValid: true;
}

/** "rounding" activities are made by rounding.ts (spec §3.4), not by build. */
export type Role = "trade" | "stt" | "deposit" | "rounding";

export interface BuiltActivity {
  role: Role;
  /** The activity's date: trade date for trades and STT, set date for deposits. */
  localDate: LocalDate;
  /** 1-based position among the date's activities (spec §3.7); the time is 09:00:00 + order s. */
  order: number;
  /** The time as a UTC instant, in the form Wealthfolio returns: "2026-11-16T03:30:01+00:00". */
  instant: string;
  tuple: RecordTuple;
  /** The cash the activity moves in Wealthfolio, signed and exact. */
  cash: Decimal;
  /** The date that cash reaches the ledger: settlement date for trades and STT, set date for deposits. */
  cashDate: LocalDate;
  /** Index into BuildResult.trades for trades and STT. */
  trade?: number;
  /** A rounding alone on its date: the earlier trades it's for, as its title says ("sales of 19/11/2026"). */
  settles?: string;
  /**
   * Where it came from: the Transaction Statement row (trades, STT) or Bank Book row (deposits); for
   * a rounding, the Bank Book row whose Balance it snaps to (the day's last).
   */
  source: Source;
  row: ActivityRow;
}

/** A trade with what pairing, pending and checks need (spec §3.6, C4, C6). */
export interface BuiltTrade {
  trade: Trade;
  isin: string;
  nameHash: string;
  /** Unit Price ± Brkg. */
  unitPrice: Decimal;
  /** quantity × unitPrice, exact. */
  amount: Decimal;
  /** Printed Settlement Amount, signed: + for a sale, − for a buy. */
  settlementAmount: Decimal;
  /** Index into BuildResult.activities of the BUY or SELL. */
  activity: number;
  /** Index of its STT FEE, when STT isn't zero. */
  stt?: number;
}

export interface BuildResult {
  /** Empty when there are problems. Sorted by date, then order. */
  activities: BuiltActivity[];
  trades: BuiltTrade[];
  /** Number of non-rounding activities per date; a rounding on that date gets order count + 1. Dates
   * with no activity (a ledger date with only settlement legs) are absent: read them as 0. */
  dayCounts: Record<LocalDate, number>;
  /** The timezone used ("UTC" when the pinned one is "" or missing). */
  timezone: string;
  problems: BuildProblem[];
}

const COMMENT = "WealthSpectrum import";
/**
 * Deposits' titles: the account's first (each one on its date, if several) as the PMS's portal names
 * it, and any later one after the Bank Book's label, "Cash Deposits": what the portal calls those
 * hasn't been seen (issue #49).
 */
const INITIAL_INFLOW = "Initial inflow";
const LATER_DEPOSIT = "Cash deposit";
const at = (report: "transactionStatement" | "bankBook", s: Source) => ({ file: s.file, report, record: s.record, line: s.line });

/** Unit Price + Brkg. for a buy, − for a sale (spec §3.2). */
export function netUnitPrice(t: Trade): Decimal {
  return t.side === "BUY" ? t.unitPrice.add(t.brkg) : t.unitPrice.sub(t.brkg);
}

/** Pending on d: trade date ≤ d < settlement date (spec §3.4). */
export function isPendingOn(t: Trade, d: LocalDate): boolean {
  return t.tradeDate <= d && d < t.settlementDate;
}

/**
 * The time of the k-th activity of a date in the pinned timezone, for activities built later (a
 * rounding). Undefined when the date is outside DATE_FLOOR … DATE_CEILING or the zone skipped that date or time
 * (spec §3.7), so the caller can report a typed problem: build checks only the dates it builds
 * activities on, not a ledger date that has only settlement legs. Throws RangeError for an unknown
 * timezone or an order outside 1 … MAX_ORDER, which the caller checks first.
 */
export function timeOf(date: LocalDate, order: number, pinnedTimezone: string | undefined): ActivityTime | undefined {
  return wallTime(date, order, effectiveTimezone(pinnedTimezone));
}

/**
 * Same-ISIN same-side same-day trades whose FIFO order the drop can't fix (spec §3.7): two that settle
 * on different days and differ in net unit price or quantity. Reported at the first trade, in file
 * order, that completes such a pair.
 *
 * Linear per group: a group has a pair differing in both settlement date and (net price, quantity)
 * iff it has at least two settlement dates and at least two (net price, quantity) keys. (If a and b
 * have different dates they share a key k, or they're already such a pair; a trade c with another key
 * can't share both a's and b's dates, so it differs in date from at least one of them and forms an
 * ambiguous pair with it.) So the first trade at which the group so far has two of each completes the
 * first such pair.
 */
function orderAmbiguities(trades: readonly Trade[], isinOf: (t: Trade) => string | undefined): BuildProblem[] {
  const groups = new Map<string, { dates: Set<LocalDate>; keys: Set<string>; done: boolean }>();
  const out: BuildProblem[] = [];
  for (const t of trades) {
    const isin = isinOf(t);
    if (isin === undefined) continue;
    const k = JSON.stringify([t.tradeDate, isin, t.side]);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { dates: new Set(), keys: new Set(), done: false }));
    if (g.done) continue;
    g.dates.add(t.settlementDate);
    g.keys.add(`${netUnitPrice(t).toString()} ${t.quantity.toString()}`);
    if (g.dates.size > 1 && g.keys.size > 1) {
      g.done = true;
      out.push(buildProblem("order-ambiguous", at("transactionStatement", t.source)));
    }
  }
  return out;
}

/**
 * Builds a drop's BUY, SELL, STT FEE and DEPOSIT activities. `stored` is what earlier drops imported:
 * its deposits say whether one of this drop's is the account's first.
 */
export function build(
  statement: Statement, listings: Listings, pinnedTimezone: string | undefined, stored: readonly Pick<StoredActivity, "activityType" | "localDate">[] = [],
): BuildResult {
  const timezone = effectiveTimezone(pinnedTimezone);
  const problems: BuildProblem[] = [];
  const empty = (): BuildResult => ({ activities: [], trades: [], dayCounts: {}, timezone, problems });
  if (!isKnownTimezone(timezone)) problems.push(buildProblem("unknown-timezone"));

  // Spec §5: every traded security has an ISIN and a confirmed listing before anything is built.
  const trades = [...statement.trades].sort((a, b) => a.position - b.position);
  const isinOf = (t: Trade) => statement.isinByName.get(t.name);
  for (const t of trades) {
    const isin = isinOf(t);
    if (isin === undefined) problems.push(buildProblem("no-isin", at("transactionStatement", t.source)));
    else if (!Object.prototype.hasOwnProperty.call(listings, isin)) problems.push(buildProblem("no-listing", at("transactionStatement", t.source)));
  }
  problems.push(...orderAmbiguities(trades, isinOf));
  if (problems.length) return empty();

  // Record tuples. `n` counts identical tuples in file order (spec §4.3).
  const tradeN = occurrenceCounter();
  const builtTrades: (BuiltTrade & { tuple: TradeTuple })[] = trades.map((t) => {
    const isin = isinOf(t)!;
    const key = ["trade", isin, t.tradeDate, t.settlementDate, t.side, t.exchange, tupleDecimal(t.quantity), tupleDecimal(t.unitPrice), tupleDecimal(t.brkg)] as const;
    const tuple: TradeTuple = [...key, tradeN(key)];
    const unitPrice = netUnitPrice(t);
    return {
      trade: t, isin, nameHash: nameHash(t.name), unitPrice, amount: t.quantity.mul(unitPrice),
      settlementAmount: t.side === "SELL" ? t.settlementAmount : t.settlementAmount.neg(), activity: -1, tuple,
    };
  });
  const depositN = occurrenceCounter();
  const deposits = statement.ledger
    .filter((r) => r.kind === "Cash Deposits")
    .map((r): { row: LedgerRow; tuple: DepositTuple } => {
      const key = ["deposit", r.setDate, tupleDecimal(r.depWith)] as const;
      return { row: r, tuple: [...key, depositN(key)] };
    });

  // Same-day order (spec §3.7): deposits by exact amount, then occurrence number (n, counted in Bank
  // Book order), so two exports listing a day's deposits in different orders give them the same
  // times; then trades by ISIN, BUY before SELL,
  // settlement date, then file position, each followed by its STT.
  type Pending = Omit<BuiltActivity, "order" | "instant" | "row"> & { row: Omit<ActivityRow, "date" | "sourceRecordId"> };
  const byDate = new Map<LocalDate, Pending[]>();
  const push = (p: Pending) => {
    const day = byDate.get(p.localDate);
    if (day) day.push(p);
    else byDate.set(p.localDate, [p]);
  };
  const depositDates = [...deposits.map((d) => d.row.setDate), ...stored.filter((a) => a.activityType === "DEPOSIT").map((a) => a.localDate)];
  const firstDeposit = depositDates.reduce((m, d) => (d < m ? d : m), depositDates[0]);
  const depositOrder = [...deposits].sort((a, b) => a.row.depWith.cmp(b.row.depWith) || a.tuple[3] - b.tuple[3]);
  for (const d of depositOrder) {
    push({
      role: "deposit", localDate: d.row.setDate, tuple: d.tuple, cash: d.row.depWith, cashDate: d.row.setDate, source: d.row.source,
      row: {
        activityType: "DEPOSIT", symbol: "", amount: d.row.depWith.toString(), fee: "0", tax: "0", currency: "INR",
        description: d.row.setDate === firstDeposit ? INITIAL_INFLOW : LATER_DEPOSIT, comment: COMMENT, isDraft: false, isValid: true,
      },
    });
  }
  const tradeOrder = builtTrades
    .map((b, i) => ({ b, i }))
    .sort((x, y) => {
      const a = x.b, b = y.b;
      if (a.trade.tradeDate !== b.trade.tradeDate) return a.trade.tradeDate < b.trade.tradeDate ? -1 : 1;
      if (a.isin !== b.isin) return a.isin < b.isin ? -1 : 1;
      if (a.trade.side !== b.trade.side) return a.trade.side === "BUY" ? -1 : 1;
      // Settlement date first: same-day trades settling on different days can sit in different
      // report sections, so their file order can change between drops; their settlement dates can't.
      if (a.trade.settlementDate !== b.trade.settlementDate) return a.trade.settlementDate < b.trade.settlementDate ? -1 : 1;
      return a.trade.position - b.trade.position;
    });
  for (const { b, i } of tradeOrder) {
    const t = b.trade;
    const listing = listings[b.isin];
    const instrument: Pick<ActivityRow, "symbol" | "exchangeMic" | "quoteCcy" | "instrumentType" | "assetId"> = {
      symbol: listing.symbol, exchangeMic: listing.exchangeMic, quoteCcy: listing.quoteCcy, instrumentType: listing.instrumentType,
    };
    if (listing.assetId !== undefined) instrument.assetId = listing.assetId;
    push({
      role: "trade", localDate: t.tradeDate, tuple: b.tuple, cash: t.side === "BUY" ? b.amount.neg() : b.amount, cashDate: t.settlementDate,
      trade: i, source: t.source,
      row: {
        activityType: t.side, ...instrument, quantity: t.quantity.toString(), unitPrice: b.unitPrice.toString(),
        amount: b.amount.toString(), fee: "0", tax: "0", currency: "INR", comment: COMMENT,
        metadata: { settlementDate: t.settlementDate, stt: t.stt.toString(), settlementAmount: b.settlementAmount.toString(), nameHash: b.nameHash },
        isDraft: false, isValid: true,
      },
    });
    if (!t.stt.isZero()) {
      const tuple: SttTuple = ["stt", ...b.tuple];
      push({
        role: "stt", localDate: t.tradeDate, tuple, cash: t.stt.neg(), cashDate: t.settlementDate, trade: i, source: t.source,
        row: { activityType: "FEE", symbol: "", amount: t.stt.toString(), fee: "0", tax: "0", currency: "INR", comment: "STT", isDraft: false, isValid: true },
      });
    }
  }

  const activities: BuiltActivity[] = [];
  const dayCounts: Record<LocalDate, number> = {};
  for (const date of [...byDate.keys()].sort()) {
    const day = byDate.get(date)!;
    // One slot is kept for the day's rounding.
    if (day.length + 1 > MAX_ORDER) {
      problems.push(buildProblem("too-many-activities"));
      return empty();
    }
    dayCounts[date] = day.length;
    for (const [j, p] of day.entries()) {
      const order = j + 1;
      const time = wallTime(date, order, timezone);
      if (!time) {
        // Outside the date range, or a date (or time) the pinned timezone skipped (spec §3.7).
        const where = at(p.role === "deposit" ? "bankBook" : "transactionStatement", p.source);
        problems.push(buildProblem(inDateRange(date) ? "skipped-local-time" : "date-out-of-range", where));
        return empty();
      }
      const { row, ...rest } = p;
      const { metadata, ...fields } = row;
      const full: ActivityRow = { ...fields, date: time.date, ...(metadata ? { metadata } : {}), sourceRecordId: recordId(p.tuple) };
      const index = activities.push({ ...rest, order, instant: time.instant, row: full }) - 1;
      if (p.trade !== undefined) {
        if (p.role === "trade") builtTrades[p.trade].activity = index;
        else builtTrades[p.trade].stt = index;
      }
    }
  }

  return {
    activities,
    trades: builtTrades.map(({ tuple: _, ...b }) => b),
    dayCounts,
    timezone,
    problems,
  };
}
