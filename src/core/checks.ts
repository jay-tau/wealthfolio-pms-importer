// The checks (spec §6): one typed report of C1–C11 for a drop. Each check passes, fails, doesn't
// apply, or wasn't evaluated because an earlier stage refused the drop. A failing check lists
// findings: a code with one fixed description, and where it is: file positions (file, report,
// record, line), record IDs for stored rows, and dates for stored interval keys. Never a value read
// from the files (spec §10); the screen reads the numbers it shows from the rows named.
//
// What each check reuses:
// - C1, C2: the parser's problems (readDrop), the period gate and the identity refusals (analyseDrop),
//   and the first-import rules here.
// - C3: analyseDrop's not-posted, digest, open-batch and generation refusals, and the account's own
//   facts (AccountFacts), which the host reads from Wealthfolio.
// - C4: settlement pairing (pairing.ts) and the Settlement Amount tolerance here.
// - C5: the footers (footers.ts) and the feasibility interval (interval.ts), both from analyseDrop.
// - C6: the pending trades and the replay's cash, here.
// - C7–C9: the FIFO replay (fifo.ts) over analyseDrop's replay set, here. Rows are assigned to
//   replayed lots, disposals and sales one-to-one by a maximum matching within each bucket of equal
//   keys, so the order rows are printed in never makes a valid drop fail.
// - C10: the Capital Register against the deposits, here.
// - C11: the overlap, recovery-time and history-order refusals (periods.ts, recovery.ts).

import { Decimal } from "../wealthspectrum/decimal.ts";
import { type Position, type Problem, REPORT_NAMES, type ReportKind } from "../wealthspectrum/problems.ts";
import type { LocalDate, Source, Statement } from "../wealthspectrum/types.ts";
import type { BuildResult } from "./build.ts";
import type { DropAnalysis, Refusal } from "./drop.ts";
import { type Disposal, type ReplayLot, type TradeRef, fifoReplay } from "./fifo.ts";
import type { FooterMismatch } from "./footers.ts";
import { Fraction } from "./fraction.ts";
import { Work, around, assign, assignToIntervals } from "./assign.ts";
import { nameHash } from "./record-id.ts";
import type { BuildProblem } from "./problems.ts";
import type { ReplayItem } from "./replay.ts";

export const CHECK_IDS = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11"] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export const CHECK_TITLES: Record<CheckId, string> = {
  C1: "Files", C2: "Period and identity", C3: "Account", C4: "Ledger legs", C5: "Ledger cash", C6: "Pending at the period's end",
  C7: "Holdings", C8: "Lots", C9: "Realised gains", C10: "Deposits", C11: "Overlap",
};

/**
 * "not-applicable": the check has nothing to compare (no pending trade and no Appraisal, no sale
 * and no gains rows, no Capital Register, no committed day in the period). "not-evaluated": an
 * earlier stage refused the drop before this check could run.
 */
export type CheckStatus = "pass" | "fail" | "not-applicable" | "not-evaluated";

/** Where a finding is: rows of the dropped files, stored rows by record ID, stored interval keys by date. */
export interface Finding {
  code: string;
  /**
   * A fixed explanation added to the finding: "order-sensitive" when a sale in the security relieves
   * a buy of its own day, which the replay orders BUY before SELL (spec §3.7) and the reports may not.
   */
  note?: "order-sensitive";
  /** The fixed description, then where: built only from the code and the positions below. */
  message: string;
  at: Position[];
  recordIds: string[];
  dates: LocalDate[];
}

export interface CheckResult {
  check: CheckId;
  title: string;
  status: CheckStatus;
  findings: Finding[];
}

export interface CheckReport {
  /** C1 … C11, in order. */
  checks: CheckResult[];
  /** Refusals that belong to no check: build problems, securities, storage size, an unfinished Forget. */
  other: Finding[];
  /** Every check passes or doesn't apply, and nothing else refuses the drop. */
  importable: boolean;
  /** The work units C8's and C9's matchings used (of the budget each has, MATCHING_BUDGET). */
  matchingWork: { C8: number; C9: number };
}

/**
 * The work budget of each of C8's and C9's matchings (spec §6), like pairing's (§3.6): every item
 * read and every candidate examined costs one unit. Every valid shape the dense tests build uses a
 * small fraction of it; running it out takes about 2 seconds on a laptop, and the check fails
 * (`matching-budget`).
 */
export const MATCHING_BUDGET = 1_000_000;

/** The Wealthfolio account, as the host reads it (C3). */
export interface AccountFacts {
  isActive: boolean;
  isArchived: boolean;
  currency: string;
  accountType: string;
  trackingMode: string;
  /**
   * `meta.accounting`, undefined when absent (Wealthfolio's defaults, which are FIFO, generic,
   * account-scoped). Only these keys are compared; others (settingsJson, timestamps) are ignored.
   */
  accounting?: { costBasisMethod?: unknown; costBasisProfile?: unknown; poolingScope?: unknown; lotSelectionStrategy?: unknown };
  /** Activities in the account without this add-on's record ID, at any date. */
  foreignActivities: number;
}

// ---------------------------------------------------------------------------------------------------
// Findings

const CODES = {
  // C2
  timezone: { check: "C2", text: "Wealthfolio's timezone setting isn't the one this account's first import was made in" },
  "client-code": { check: "C2", text: "The files are for a different client from the one this account was imported from" },
  gap: { check: "C2", text: "The files start after the day after the last imported date, which would leave days out; download the missing days first" },
  "first-import-opening": { check: "C2", text: "has an Opening Balance row, but this is the account's first import: drop files that start at the account's inception" },
  "first-import-lot": { check: "C2", text: "has a lot bought before the period's first day, but this is the account's first import: drop files that start at the account's inception" },
  "first-import-purchase": { check: "C2", text: "has a gains row for a purchase before the period's first day, but this is the account's first import: drop files that start at the account's inception" },
  // C3
  "foreign-activity": { check: "C3", text: "The account has activities this add-on didn't import; use an account that only this add-on writes to" },
  "account-inactive": { check: "C3", text: "The account isn't active" },
  "account-archived": { check: "C3", text: "The account is archived" },
  "account-currency": { check: "C3", text: "The account's currency isn't INR" },
  "account-type": { check: "C3", text: "The account isn't a securities account" },
  "account-tracking": { check: "C3", text: "The account doesn't track transactions" },
  "account-accounting": { check: "C3", text: "The account's cost basis isn't FIFO, generic and per account, or it has a lot-selection override" },
  "not-posted": { check: "C3", text: "The account has activities from this add-on that aren't posted" },
  digest: { check: "C3", text: "Activities this add-on imported earlier have been changed or deleted since" },
  "open-batch": { check: "C3", text: "An earlier import didn't finish; drop its files again to complete it" },
  generation: { check: "C3", text: "The add-on's stored record for this account can't be read" },
  // C4
  "printed-prices": { check: "C4", text: "This PMS's printed prices don't reproduce its cash; this add-on can't match it exactly" },
  "unpaired-leg": { check: "C4", text: "has a trade or STT whose settlement isn't in the Bank Book" },
  "unpaired-carry-in": { check: "C4", text: "An earlier import's pending trade settles in this period, but its settlement isn't in the Bank Book" },
  "unpaired-row": { check: "C4", text: "has a row that no trade, STT or deposit in the files accounts for" },
  "settlement-amount": { check: "C4", text: "has a trade whose Settlement Amount doesn't match its amount and STT within the tolerance" },
  // C5
  footers: { check: "C5", text: "has a Bank Total or Grand Total column that doesn't match its rows" },
  "interval-empty": { check: "C5", text: "has a Balance that the rows before it can't reach, by their exact or their printed amounts" },
  "pairing-budget": { check: "C5", text: "has too many interchangeable settlement rows to check within the work budget" },
  "opening-balance": { check: "C5", text: "has an Opening Balance that doesn't continue the last imported day's balance (or is missing)" },
  "interval-differs": { check: "C5", text: "gives a different balance on an already imported day than the earlier import stored" },
  "interval-missing": { check: "C5", text: "The stored balance of an already imported day is missing" },
  // C6
  "appraisal-missing": { check: "C6", text: "Trades are pending at the period's end, but the Portfolio Appraisal is missing" },
  "appraisal-cash": { check: "C6", text: "has a Cash that isn't the Bank Book's closing balance" },
  "appraisal-rec-payable": { check: "C6", text: "has a Cash Rec/Payable that doesn't match the pending trades' Settlement Amounts" },
  "replay-cash": { check: "C6", text: "The replayed cash at the period's end doesn't match the settled cash it's compared with and the pending trades" },
  // C7
  "holding-differs": { check: "C7", text: "has a security whose quantity differs from the replay's" },
  "holding-missing": { check: "C7", text: "The replay holds a security that Open Lots doesn't list" },
  oversold: { check: "C7", text: "A sale sells more of a security than the replay holds" },
  malformed: { check: "C7", text: "A trade has no positive quantity, so it can't open or relieve a lot" },
  // C8
  "lot-unmatched": { check: "C8", text: "has a lot that no remaining replayed lot of that security, buy date and quantity matches" },
  "replay-lot-unmatched": { check: "C8", text: "The replay has a lot that no remaining Open Lots row matches" },
  "lot-cost": { check: "C8", text: "has a lot whose unit cost or total cost differs from the replay's" },
  // C9
  "gains-group-unmatched": { check: "C9", text: "has a sale (its rows with one Sale Ref) that no remaining sale of the period matches by security, sale date and quantity" },
  "sale-without-gains": { check: "C9", text: "A sale in the period has no remaining group of rows in the Statement of Capital Gain/Loss" },
  "gains-row-quantity": { check: "C9", text: "has a row whose Purchase Quantity isn't its Sale Quantity" },
  "gains-row-unmatched": { check: "C9", text: "has a row that no remaining relief of that sale matches by purchase date and quantity" },
  "gains-row-amounts": { check: "C9", text: "has a row whose Sale Amount, Purchase Amount or Realized Gain/Loss differs from the replay's beyond the tolerance" },
  "matching-budget": { check: undefined, text: "has too many interchangeable sales or lots to check within the work budget" },
  "gains-disposal-unmatched": { check: "C9", text: "The replay relieves a lot for a sale that no remaining row of the Statement of Capital Gain/Loss matches" },
  "period-out-of-range": { check: "C2", text: "has a period outside the dates this add-on handles" },
  "gains-sale-totals": { check: "C9", text: "has a sale whose summed Sale Amount, Purchase Amount or Realized Gain/Loss differs from the replay's" },
  // C10
  "capital-debit": { check: "C10", text: "has a Debit row; withdrawals aren't supported" },
  "capital-unmatched": { check: "C10", text: "has a credit that matches no Cash Deposits row in the Bank Book by date and amount" },
  "deposit-unmatched": { check: "C10", text: "has a Cash Deposits row that matches no Capital Register credit by date and amount" },
  // C11
  "overlap-stored-unmatched": { check: "C11", text: "An imported activity on an already imported day isn't in these files" },
  "overlap-rebuilt-unmatched": { check: "C11", text: "gives an activity on an already imported day that wasn't imported" },
  "overlap-differs": { check: "C11", text: "An imported activity on an already imported day differs from what these files give" },
  "overlap-after-to": { check: "C11", text: "The account has activities from this add-on after the last imported date that no unfinished import explains" },
  "overlap-duplicate": { check: "C11", text: "An activity from this add-on is stored more than once" },
  "recovery-times": { check: "C11", text: "The unfinished import's saved activities can't be completed in order on a day" },
  "history-order": { check: "C11", text: "An activity would come before already imported ones in Wealthfolio's order" },
  // Not a check
  "record-size": { check: undefined, text: "The add-on's stored record for this account would be over Wealthfolio's storage limit" },
  forgetting: { check: undefined, text: "\"Forget this account\" didn't finish; run it again before importing" },
} as const satisfies Record<string, { check: CheckId | undefined; text: string }>;

export type FindingCode = keyof typeof CODES;

/** The fixed explanation of an order-sensitive finding (spec §3.7), added after its description. */
export const ORDER_SENSITIVE_NOTE =
  "A sale of this security relieves a buy of the same day: the replay processes a day's buys before its sells, still relieving the oldest lots first, and the reports may have used another order";

/** Every fixed description, for tests that check no message carries anything else. */
export const findingDescriptions = (): string[] => Object.values(CODES).map((c) => c.text);

function where(p: Position): string {
  const parts: string[] = [];
  if (p.file !== undefined) parts.push(`File ${p.file}${p.report ? ` (${REPORT_NAMES[p.report]})` : ""}`);
  else if (p.report) parts.push(REPORT_NAMES[p.report]);
  if (p.record !== undefined) parts.push(`record ${p.record}${p.line !== undefined ? ` (line ${p.line})` : ""}`);
  if (p.column !== undefined) parts.push(`column ${p.column}`);
  return parts.join(", ");
}

/** A finding: its fixed text, with the first position as its subject when the text has none. */
export function finding(code: FindingCode, at: Position[] = [], recordIds: string[] = [], dates: LocalDate[] = []): Finding {
  const text: string = CODES[code].text;
  const subject = text[0] === text[0].toUpperCase();
  const places = at.map(where).filter((w) => w !== "");
  let message: string;
  if (subject) message = `${text}.${places.length ? ` At ${places.join("; ")}.` : ""}`;
  else message = `${places[0] ?? "A file"} ${text}.${places.length > 1 ? ` Also at ${places.slice(1).join("; ")}.` : ""}`;
  return { code, message, at, recordIds, dates };
}

/** The finding with the order-sensitive explanation added (spec §3.7). */
const orderSensitive = (f: Finding): Finding => ({ ...f, note: "order-sensitive", message: `${f.message} ${ORDER_SENSITIVE_NOTE}.` });

const fromProblem = (p: Problem | BuildProblem): Finding => {
  const at: Position = {};
  for (const k of ["file", "report", "record", "line", "column"] as const) if (k in p && p[k as keyof typeof p] !== undefined) (at as Record<string, unknown>)[k] = p[k as keyof typeof p];
  const where = Object.keys(at).length ? [at] : [];
  // A date out of range keeps its code and position, with the fixed text that has no calendar bounds
  // (the screen gives them), as the period gate's finding has (round 13).
  if (p.code === "date-out-of-range") return { ...finding("period-out-of-range", where), code: p.code };
  return { code: p.code, message: p.message, at: where, recordIds: [], dates: [] };
};

const pos = (report: ReportKind, s: Source): Position => ({ file: s.file, report, record: s.record, line: s.line });
const reportPos = (statement: Statement, report: ReportKind): Position =>
  statement.files[report] !== undefined ? { file: statement.files[report], report } : { report };
/** A single-row figure's row, or its report when the row isn't known. */
const rowPos = (statement: Statement, report: ReportKind, s: Source | undefined): Position => (s ? pos(report, s) : reportPos(statement, report));

/** The Bank Book's columns of a footer's figures (1-based; docs/wealthspectrum-layouts.md). */
const FOOTER_COLUMN: Record<FooterMismatch["column"], number> = { buySell: 11, income: 12, expenses: 13, depWith: 14, balance: 15 };
/** The Grand Total's Balance: the close a C6 comparison uses, by its row and column (round 26). */
const grandTotalBalance = (statement: Statement): Position => ({ ...rowPos(statement, "bankBook", statement.sources.grandTotal), column: FOOTER_COLUMN.balance });

/**
 * Where a replayed row is: a rebuilt trade by its Transaction Statement row, a stored one by its
 * record ID (it has no row in these files), by its origin even when the two share a record ID
 * (round 9).
 */
function trades(built: BuildResult) {
  const rowOf = new Map(built.trades.map((t) => [built.activities[t.activity].row.sourceRecordId, pos("transactionStatement", t.trade.source)]));
  const inFiles = (r: TradeRef) => r.origin === "rebuilt" && rowOf.has(r.recordId);
  return (refs: readonly TradeRef[]): { at: Position[]; recordIds: string[] } => ({
    at: refs.flatMap((r) => (inFiles(r) ? [rowOf.get(r.recordId)!] : [])),
    recordIds: refs.filter((r) => !inFiles(r)).map((r) => r.recordId),
  });
}
/** A pending trade's replay reference. */
const pendingRef = (p: DropAnalysis["pendingAtTo"][number]): TradeRef => ({ recordId: p.recordId, origin: p.origin === "drop" ? "rebuilt" : "stored" });

// ---------------------------------------------------------------------------------------------------
// The report

type Results = Record<CheckId, { status: CheckStatus; findings: Finding[] }>;

function report(results: Results, other: Finding[], matchingWork = { C8: 0, C9: 0 }): CheckReport {
  const checks = CHECK_IDS.map((check) => ({ check, title: CHECK_TITLES[check], ...results[check] }));
  return { checks, other, importable: other.length === 0 && checks.every((c) => c.status === "pass" || c.status === "not-applicable"), matchingWork };
}

const evaluated = (findings: Finding[]) => ({ status: (findings.length ? "fail" : "pass") as CheckStatus, findings });
const notEvaluated = () => ({ status: "not-evaluated" as CheckStatus, findings: [] as Finding[] });
const notApplicable = () => ({ status: "not-applicable" as CheckStatus, findings: [] as Finding[] });

/**
 * The report for a drop refused before analysis: the parser's problems (C1, C2; securities ones
 * belong to no check), or, once the files read, the build's (no check: a missing listing, an
 * ambiguous order, a time the zone skips). A C1 failure comes first: C2 isn't evaluated then, since
 * a file that didn't read wasn't compared. Without a C2 problem, C2 isn't evaluated either: its
 * rules on the stored record (the gap, the fingerprint, the timezone) never ran.
 */
export function problemReport(problems: readonly Problem[], buildProblems: readonly BuildProblem[] = []): CheckReport {
  const results = Object.fromEntries(CHECK_IDS.map((c) => [c, notEvaluated()])) as Results;
  const c1 = problems.filter((p) => p.check === "C1").map(fromProblem);
  const c2 = problems.filter((p) => p.check === "C2").map(fromProblem);
  results.C1 = evaluated(c1);
  if (c1.length === 0 && c2.length > 0) results.C2 = evaluated(c2);
  const other = [...problems.filter((p) => p.check === undefined), ...buildProblems].map(fromProblem);
  return report(results, other);
}

export interface CheckInput {
  statement: Statement;
  built: BuildResult;
  analysis: DropAnalysis;
  account: AccountFacts;
  /** The C8 and C9 matchings' work budget (default MATCHING_BUDGET); tests use small ones. */
  matchingBudget?: number;
}

/** C1–C11 for an analysed drop. */
export function checkDrop(input: CheckInput): CheckReport {
  const { statement, built, analysis, account } = input;
  const other: Finding[] = [];
  const by = Object.fromEntries(CHECK_IDS.map((c) => [c, [] as Finding[]])) as Record<CheckId, Finding[]>;
  for (const r of analysis.refusals) {
    for (const f of refusalFindings(r, statement, built, analysis)) {
      const check = r.check === "timezone" ? "C2" : r.check;
      if ((CHECK_IDS as readonly string[]).includes(check)) by[check as CheckId].push(f);
      else other.push(f);
    }
  }
  const results = {} as Results;
  results.C1 = evaluated([]);
  if (analysis.scope === "early") {
    // The period, the generation or an unfinished Forget: nothing else was read.
    for (const c of CHECK_IDS) if (c !== "C1") results[c] = notEvaluated();
    if (by.C2.length) results.C2 = evaluated(by.C2);
    if (by.C3.length) results.C3 = evaluated(by.C3);
    return report(results, other);
  }
  results.C2 = evaluated([...by.C2, ...firstImportFindings(statement, analysis)]);
  results.C3 = evaluated([...accountFindings(account), ...by.C3]);
  const full = analysis.scope === "full";
  results.C4 = full ? evaluated([...by.C4, ...settlementAmountFindings(built)]) : notEvaluated();
  results.C5 = full && analysis.pairing.complete ? evaluated(by.C5) : notEvaluated();
  const fifo = fifoReplay(analysis.replay);
  const where = trades(built);
  // Sales that relieve a buy of their own day: their holding's lots and their gains rows depend on
  // the BUY-before-SELL order (spec §3.7).
  const sameDay = fifo.disposals.filter((d) => d.purchaseDate === d.saleDate);
  const sensitiveHolding = new Set(sameDay.map((d) => d.holding));
  // (Sales by the rebuilt ones' reliefs only: a stored sale may share a rebuilt one's record ID, round 10.)
  const sensitiveSale = new Set(sameDay.filter((d) => d.saleOrigin === "rebuilt").map((d) => d.saleRecordId));
  results.C6 = full ? pendingCheck(statement, analysis, fifo.cash, where) : notEvaluated();
  results.C7 = evaluated(holdingFindings(statement, fifo, where));
  const work = { C8: new Work(input.matchingBudget ?? MATCHING_BUDGET), C9: new Work(input.matchingBudget ?? MATCHING_BUDGET) };
  results.C8 = evaluated(lotFindings(statement, fifo.lots, where, sensitiveHolding, work.C8));
  results.C9 = realisedCheck(statement, analysis, fifo.disposals, where, sensitiveSale, work.C9);
  results.C10 = capitalCheck(statement);
  // C11 compares the whole plan: it's evaluated only when the analysis built it, roundings included.
  const compared = full && analysis.rounding.computed;
  results.C11 = by.C11.length ? evaluated(by.C11) : !analysis.overlap.applicable ? notApplicable() : compared ? evaluated([]) : notEvaluated();
  return report(results, other, { C8: work.C8.used, C9: work.C9.used });
}

// ---------------------------------------------------------------------------------------------------
// Refusals from analyseDrop

const rebuiltPos = (analysis: DropAnalysis, i: number): Position => {
  const p = analysis.plan[i];
  return pos(p.role === "trade" || p.role === "stt" ? "transactionStatement" : "bankBook", p.source);
};

/** Plan rows by record ID: a row not stored yet by its row in the files, a stored (saved) one by its record ID. */
function planRows(analysis: DropAnalysis, ids: readonly string[]): { at: Position[]; recordIds: string[] } {
  const stored = new Set(analysis.alreadyImported.map((i) => analysis.plan[i].row.sourceRecordId));
  const index = new Map(analysis.plan.map((p, i) => [p.row.sourceRecordId, i]));
  const at: Position[] = [];
  const recordIds: string[] = [];
  for (const id of ids) {
    const i = index.get(id);
    if (i !== undefined && !stored.has(id)) at.push(rebuiltPos(analysis, i));
    else recordIds.push(id);
  }
  return { at, recordIds };
}

/** The Bank Book row that closes each date (its last row), for findings about a date's stored key. */
function closingRows(statement: Statement, dates: readonly LocalDate[]): Position[] {
  // Each date's last row, indexed in one pass over the ledger.
  const last = new Map<LocalDate, Source>();
  for (const r of statement.ledger) last.set(r.setDate, r.source);
  return dates.flatMap((d) => (last.has(d) ? [pos("bankBook", last.get(d)!)] : []));
}

function refusalFindings(r: Refusal, statement: Statement, built: BuildResult, analysis: DropAnalysis): Finding[] {
  switch (r.code) {
    // Fixed text without the calendar's bounds (the screen gives them): the period, or a rounding on
    // a date out of range; a rounding on a time the zone skips is the build's own problem.
    case "period-out-of-range":
      return [finding("period-out-of-range", r.problem.file !== undefined ? [{ file: r.problem.file, report: "transactionStatement" }] : [])];
    case "time":
      return r.problem.code === "date-out-of-range" ? [finding("period-out-of-range", fromProblem(r.problem).at)] : [fromProblem(r.problem)];
    case "timezone":
    case "client-code":
    case "digest":
    case "generation":
    case "record-size":
    case "forgetting":
    // Fixed text only: the screen formats the days to download, or the unfinished import's period,
    // from the analysis and the record (spec §6, §10).
    case "gap":
    case "open-batch":
      return [finding(r.code)];
    case "pairing-budget":
      return [finding(r.code, [reportPos(statement, "bankBook")])];
    case "not-posted":
      return [finding("not-posted", [], r.recordIds)];
    case "footers":
      // Each failing column, at its footer row; a Balance with the closing row it's compared with
      // too: the last detail row, or with none the Opening Balance row (round 16).
      return analysis.footers.map((m) => {
        const at = rowPos(statement, "bankBook", statement.sources[m.footer]);
        const last = statement.ledger.length ? statement.ledger[statement.ledger.length - 1].source : statement.sources.opening;
        const closing = m.column === "balance" && last ? [pos("bankBook", last)] : [];
        return finding("footers", [{ ...at, column: FOOTER_COLUMN[m.column] }, ...closing]);
      });
    case "unpaired-ledger":
      return unpairedFindings(statement, built, analysis);
    case "interval-empty":
      return [finding("interval-empty", [pos("bankBook", statement.ledger[r.row].source)])];
    case "opening-balance": {
      // With a stored start, the stored key it was compared with, by its date.
      const start = analysis.interval?.start;
      return [finding("opening-balance", [rowPos(statement, "bankBook", statement.sources.opening)], [], start?.kind === "stored" ? [start.date] : [])];
    }
    case "interval-differs": {
      const rows = closingRows(statement, r.dates);
      return [finding("interval-differs", rows.length ? rows : [reportPos(statement, "bankBook")], [], r.dates)];
    }
    case "interval-missing":
      return [finding("interval-missing", [], [], r.dates)];
    // Rows of the plan: an unsent one by its row in the files, a saved one by its record ID.
    case "recovery-times": {
      const w = planRows(analysis, r.rows.map((i) => analysis.plan[i].row.sourceRecordId));
      return [finding("recovery-times", w.at, w.recordIds)];
    }
    case "history-order": {
      // Both sides (round 15): the rows that would come too early, and the committed row they'd
      // come before (stored: by its record ID).
      const w = planRows(analysis, r.recordIds);
      return [finding("history-order", w.at, w.recordIds.includes(r.committed) ? w.recordIds : [...w.recordIds, r.committed])];
    }
    case "overlap": {
      const o = analysis.overlap;
      const out: Finding[] = [];
      if (o.storedUnmatched.length) out.push(finding("overlap-stored-unmatched", [], o.storedUnmatched));
      if (o.rebuiltUnmatched.length) out.push(finding("overlap-rebuilt-unmatched", o.rebuiltUnmatched.map((i) => rebuiltPos(analysis, i))));
      if (o.differing.length) out.push(finding("overlap-differs", o.differing.map((d) => rebuiltPos(analysis, d.plan)), o.differing.map((d) => d.recordId)));
      if (o.afterToUnexplained.length) out.push(finding("overlap-after-to", [], o.afterToUnexplained));
      if (o.duplicates.length) out.push(finding("overlap-duplicate", [], o.duplicates));
      return out;
    }
  }
}

/**
 * C4's pairing, leg by leg and row by row. A trade leg left unpaired whose Bank Book row is there by
 * side, name and dates, only its amount more than ₹0.005 off, is the printed-prices case (spec §3.2):
 * one finding names both, with the fixed explanation. The leg's own side, name hash and dates decide
 * it, for this drop's trades (named by their row) and carry-ins (by the stored trade's record ID).
 */
function unpairedFindings(statement: Statement, built: BuildResult, analysis: DropAnalysis): Finding[] {
  const { pairing } = analysis;
  const out: Finding[] = [];
  // The unpaired Buy and Sell rows, indexed once by side, name hash and both dates, in Bank Book order.
  const key = (side: "BUY" | "SELL", hash: string, tran: LocalDate, set: LocalDate) => `${side}|${hash}|${tran}|${set}`;
  const near = new Map<string, number[]>();
  for (const r of pairing.unpairedRows) {
    const row = statement.ledger[r];
    if ((row.kind !== "Buy" && row.kind !== "Sell") || row.name === undefined) continue;
    const k = key(row.kind === "Buy" ? "BUY" : "SELL", nameHash(row.name), row.tranDate, row.setDate);
    const list = near.get(k);
    if (list) list.push(r);
    else near.set(k, [r]);
  }
  for (const list of near.values()) list.reverse();
  const taken = new Set<number>();
  for (const leg of pairing.unpairedLegs) {
    const due = pairing.due[leg.due];
    const where = due.origin === "drop" ? { at: [pos("transactionStatement", built.trades[due.trade!].trade.source)], recordIds: [] as string[] } : { at: [] as Position[], recordIds: [due.recordId] };
    const r = leg.kind === "trade" ? near.get(key(due.side, due.nameHash, due.tradeDate, due.settlementDate))?.pop() : undefined;
    if (r === undefined) {
      out.push(due.origin === "drop" ? finding("unpaired-leg", where.at) : finding("unpaired-carry-in", [], where.recordIds));
      continue;
    }
    taken.add(r);
    out.push(finding("printed-prices", [...where.at, pos("bankBook", statement.ledger[r].source)], where.recordIds));
  }
  for (const row of pairing.unpairedRows) if (!taken.has(row)) out.push(finding("unpaired-row", [pos("bankBook", statement.ledger[row].source)]));
  return out;
}

// ---------------------------------------------------------------------------------------------------
// C2: first import

function firstImportFindings(statement: Statement, analysis: DropAnalysis): Finding[] {
  if (!analysis.firstImport) return [];
  const { from } = statement.period;
  const out: Finding[] = [];
  if (statement.openingBalance !== undefined) out.push(finding("first-import-opening", [rowPos(statement, "bankBook", statement.sources.opening)]));
  for (const l of statement.openLots) if (l.buyDate < from) out.push(finding("first-import-lot", [pos("openLots", l.source)]));
  for (const g of statement.realised) if (g.purchaseDate < from) out.push(finding("first-import-purchase", [pos("capitalGainLoss", g.source)]));
  return out;
}

// ---------------------------------------------------------------------------------------------------
// C3: the account

/** C3's account rules (spec §6): the host also offers only accounts that pass them (§8 step 2). */
export function accountFindings(a: AccountFacts): Finding[] {
  const out: Finding[] = [];
  if (a.foreignActivities > 0) out.push(finding("foreign-activity"));
  if (!a.isActive) out.push(finding("account-inactive"));
  if (a.isArchived) out.push(finding("account-archived"));
  if (a.currency !== "INR") out.push(finding("account-currency"));
  if (a.accountType !== "SECURITIES") out.push(finding("account-type"));
  if (a.trackingMode !== "TRANSACTIONS") out.push(finding("account-tracking"));
  const m = a.accounting;
  if (m && (m.costBasisMethod !== "FIFO" || m.costBasisProfile !== "GENERIC" || m.poolingScope !== "ACCOUNT" || (m.lotSelectionStrategy !== null && m.lotSelectionStrategy !== undefined))) {
    out.push(finding("account-accounting"));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// C4: Settlement Amounts

const PAISA = Decimal.parse("0.01");
const HALF_PAISA = Decimal.parse("0.005");
const count = (n: number) => Decimal.parse(String(n));

function settlementAmountFindings(built: BuildResult): Finding[] {
  return built.trades.flatMap((t) => {
    const { stt, settlementAmount, side, source } = t.trade;
    const expected = side === "BUY" ? t.amount.add(stt) : t.amount.sub(stt);
    const tolerance = stt.isZero() ? HALF_PAISA : PAISA;
    return settlementAmount.sub(expected).abs().gt(tolerance) ? [finding("settlement-amount", [pos("transactionStatement", source)])] : [];
  });
}

// ---------------------------------------------------------------------------------------------------
// C6: pending at `to`

function pendingCheck(statement: Statement, analysis: DropAnalysis, replayCash: Decimal, where: Where): { status: CheckStatus; findings: Finding[] } {
  const pending = analysis.pendingAtTo;
  const appraisal = statement.appraisal;
  if (pending.length === 0 && !appraisal) return notApplicable();
  // The replay's cash needs the day's roundings, which need a complete pairing.
  if (!analysis.rounding.computed) return notEvaluated();
  // Each pending entry's own printed amount (round 10: not looked up by record ID, which two stored
  // rows may share).
  const printed = pending.reduce((t, p) => t.add(p.settlementAmount), Decimal.ZERO);
  const n = count(pending.length);
  const close = statement.footers.grandTotal.balance;
  const out: Finding[] = [];
  if (pending.length > 0 && !appraisal) {
    // The pending trades that make it required (round 23).
    const trades = where(pending.map(pendingRef));
    out.push(finding("appraisal-missing", trades.at, trades.recordIds));
  }
  if (appraisal) {
    // Both sides: the Appraisal row, and the Grand Total or the pending trades it's compared with.
    if (!appraisal.cash.eq(close)) {
      out.push(finding("appraisal-cash", [rowPos(statement, "portfolioAppraisal", statement.sources.appraisalCash), grandTotalBalance(statement)]));
    }
    if (appraisal.recPayable.sub(printed).abs().gt(HALF_PAISA.mul(n).add(HALF_PAISA))) {
      const trades = where(pending.map(pendingRef));
      out.push(finding("appraisal-rec-payable", [rowPos(statement, "portfolioAppraisal", statement.sources.appraisalRecPayable), ...trades.at], trades.recordIds));
    }
  }
  // With no detail row, the Opening Balance (the close) may print the last committed day's
  // half-paisa balance the other way from the day that committed it (C5 allows either): the replay
  // books that day's own print, so its cash is compared with the close it books (spec §6 C6).
  const booked = statement.ledger.length === 0 ? analysis.rounding.settledAtTo : close;
  if (replayCash.sub(booked).sub(printed).abs().gt(PAISA.mul(n).add(HALF_PAISA))) {
    // The close it used, and the pending trades: the Grand Total; or, with no detail row, the
    // committed close it booked, by that ledger date, with the Opening Balance as context (it may
    // print that close's half paisa the other way, so it isn't the figure compared: round 9).
    const trades = where(pending.map(pendingRef));
    if (statement.ledger.length > 0) out.push(finding("replay-cash", [grandTotalBalance(statement), ...trades.at], trades.recordIds));
    else {
      // By the checkpoint's listed date, whether or not its key could be read (round 10).
      const date = analysis.lastCommittedDate;
      out.push(finding("replay-cash", [rowPos(statement, "bankBook", statement.sources.opening), ...trades.at], trades.recordIds, date ? [date] : []));
    }
  }
  return evaluated(out);
}

// ---------------------------------------------------------------------------------------------------
// C7: holdings

type Where = ReturnType<typeof trades>;

function holdingFindings(statement: Statement, fifo: ReturnType<typeof fifoReplay>, where: Where): Finding[] {
  // Per holding, in one pass each: the quantity and the rows (replayed BUYs, Open Lots rows).
  const replay = new Map<string, { quantity: Decimal; ids: TradeRef[] }>();
  for (const l of fifo.lots) {
    const h = replay.get(l.holding);
    if (h) {
      h.quantity = h.quantity.add(l.quantity);
      h.ids.push(l);
    } else replay.set(l.holding, { quantity: l.quantity, ids: [l] });
  }
  const listed = new Map<string, { quantity: Decimal; at: Position[] }>();
  for (const l of statement.openLots) {
    const h = listed.get(l.isin);
    if (h) {
      h.quantity = h.quantity.add(l.quantity);
      h.at.push(pos("openLots", l.source));
    } else listed.set(l.isin, { quantity: l.quantity, at: [pos("openLots", l.source)] });
  }
  const out: Finding[] = [];
  for (const [isin, { quantity, at }] of listed) {
    const held = replay.get(isin);
    if (!(held?.quantity ?? Decimal.ZERO).eq(quantity)) {
      // The Open Lots rows, and the replay's BUYs still holding the security.
      const buys = where(held?.ids ?? []);
      out.push(finding("holding-differs", [...at, ...buys.at], buys.recordIds));
    }
  }
  const of = (ids: readonly TradeRef[], code: FindingCode) => {
    const w = where(ids);
    return finding(code, w.at, w.recordIds);
  };
  for (const [holding, { ids }] of replay) if (!listed.has(holding)) out.push(of(ids, "holding-missing"));
  if (fifo.oversold.length) {
    // The sales, and the BUYs each did relieve, as the replay recorded them (rounds 16, 17).
    const sales = fifo.oversold.map((s): TradeRef => ({ recordId: s.recordId, origin: s.origin }));
    // One reference per lot relieved (by its replay position), not per record ID: two stored BUYs
    // may share one (round 18).
    const relieved = fifo.oversold.flatMap((s) => s.relieved);
    out.push(of([...sales, ...new Map(relieved.map((r) => [r.seq, { recordId: r.recordId, origin: r.origin }])).values()], "oversold"));
  }
  if (fifo.malformed.length) out.push(of(fifo.malformed, "malformed"));
  return out;
}

// ---------------------------------------------------------------------------------------------------
// C8: lots

const UNIT_HALF = Decimal.parse("0.00005");

/**
 * The costs a replayed lot of the row's quantity may have to match it: its unit cost (cost ÷
 * quantity) within ₹0.00005 of the printed one, and its cost within ₹0.01 of the printed total. An
 * interval, exactly; undefined when the two don't overlap.
 */
function lotCostRange(row: Statement["openLots"][number]): [Fraction, Fraction] | undefined {
  const [ulo, uhi] = around(row.unitCost.mul(row.quantity), UNIT_HALF.mul(row.quantity));
  const [tlo, thi] = around(row.totalCost, PAISA);
  const lo = ulo.cmp(tlo) > 0 ? ulo : tlo;
  const hi = uhi.cmp(thi) < 0 ? uhi : thi;
  return lo.cmp(hi) <= 0 ? [lo, hi] : undefined;
}

/** C8's assignment: printed lots to replayed lots of one security, buy date and quantity, by cost (assign.ts). */
function matchLots(rows: readonly Statement["openLots"][number][], lots: readonly ReplayLot[], work?: Work) {
  return assignToIntervals(rows, lots, (r) => `${r.isin}|${r.buyDate}|${r.quantity.toString()}`, (l) => `${l.holding}|${l.buyDate}|${l.quantity.toString()}`, lotCostRange, (l) => l.cost, work);
}

/**
 * Each Open Lots row to one replayed lot of its security, buy date and quantity, costs matching
 * where they can (an interval assignment, assign.ts). A cost finding names the row and the lot.
 */
function lotFindings(statement: Statement, lots: readonly ReplayLot[], where: Where, sensitive: ReadonlySet<string>, work: Work): Finding[] {
  const a = matchLots(statement.openLots, lots, work);
  if (work.out) return [finding("matching-budget", [reportPos(statement, "openLots")])];
  const note = (f: Finding, holding: string) => (sensitive.has(holding) ? orderSensitive(f) : f);
  const out: Finding[] = [];
  for (const p of a.pairs) {
    if (p.ok) continue;
    const w = where([p.right]);
    out.push(note(finding("lot-cost", [pos("openLots", p.left.source), ...w.at], w.recordIds), p.left.isin));
  }
  for (const row of a.left) out.push(note(finding("lot-unmatched", [pos("openLots", row.source)]), row.isin));
  for (const l of a.right) {
    const w = where([l]);
    out.push(note(finding("replay-lot-unmatched", w.at, w.recordIds), l.holding));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// C9: realised gains

type GainsRow = Statement["realised"][number];

/** Everything C9 reads of a gains row when matching it. */
interface RowView { purchaseDate: LocalDate; quantity: Decimal; purchaseQuantity: Decimal; saleAmount: Decimal; purchaseAmount: Decimal; gain: Decimal }
/** Everything C9 reads of a replayed disposal when matching it. */
interface DisposalView { purchaseDate: LocalDate; quantity: Decimal; proceeds: Fraction; cost: Fraction }
const rowView = (r: GainsRow): RowView => ({ purchaseDate: r.purchaseDate, quantity: r.saleQuantity, purchaseQuantity: r.purchaseQuantity, saleAmount: r.saleAmount, purchaseAmount: r.purchaseAmount, gain: r.gain });
const disposalView = (d: Disposal): DisposalView => ({ purchaseDate: d.purchaseDate, quantity: d.quantity, proceeds: d.proceeds, cost: d.cost });
const rowKey = (v: { purchaseDate: LocalDate; quantity: Decimal }) => `${v.purchaseDate}|${v.quantity.toString()}`;

/**
 * A row and a disposal agree: the row's Purchase Quantity is its Sale Quantity (so a row with a bad
 * quantity never takes a disposal another row could: round 6), and Sale Amount, Purchase Amount and
 * Realized Gain/Loss are each within ₹0.01. The candidate windows (`near`) are filters only: each
 * row scans the narrowest of them, so the predicate must test every bound itself (round 7).
 */
const rowAmounts = (r: RowView, d: DisposalView) =>
  d.proceeds.within(r.saleAmount, PAISA) && d.cost.within(r.purchaseAmount, PAISA) && d.proceeds.sub(d.cost).within(r.gain, PAISA);
const rowMatches = (r: RowView, d: DisposalView) => r.purchaseQuantity.eq(r.quantity) && rowAmounts(r, d);

/** Rows to disposals, one-to-one by purchase date and quantity, amounts matching where they can. */
function matchRows<R, D>(rows: readonly R[], disposals: readonly D[], rv: (r: R) => RowView, dv: (d: D) => DisposalView, work?: Work) {
  return assign(rows, disposals, {
    keyL: (r) => rowKey(rv(r)), keyR: (d) => rowKey(dv(d)), viewL: rv, viewR: dv, ok: rowMatches, work,
    // Windows on proceeds and on cost: a sale's equal-proceeds reliefs of different lots are told
    // apart by cost, equal-cost ones by proceeds.
    near: [{ range: (v) => around(v.saleAmount, PAISA), value: (v) => v.proceeds }, { range: (v) => around(v.purchaseAmount, PAISA), value: (v) => v.cost }],
  });
}

const totalsTolerance = (rows: number) => HALF_PAISA.mul(count(rows)).add(HALF_PAISA);

/**
 * Per sale, the printed sums against the replay's unrounded totals, each within ₹0.005 × rows + ₹0.005.
 * (Comparing the Purchase Amount total's magnitude instead is an equivalent mutant: the parser
 * refuses a negative Purchase Amount, so the sum is never negative: round 10, Codex 12.)
 */
function totalsMatch(rows: readonly RowView[], disposals: readonly DisposalView[]): boolean {
  const tolerance = totalsTolerance(rows.length);
  const proceeds = disposals.reduce((t, d) => t.add(d.proceeds), Fraction.ZERO);
  const cost = disposals.reduce((t, d) => t.add(d.cost), Fraction.ZERO);
  const sum = (f: (r: RowView) => Decimal) => rows.reduce((t, r) => t.add(f(r)), Decimal.ZERO);
  return proceeds.within(sum((r) => r.saleAmount), tolerance) && cost.within(sum((r) => r.purchaseAmount), tolerance) && proceeds.sub(cost).within(sum((r) => r.gain), tolerance);
}

/**
 * A group passes against a sale: groupFindings would give nothing (the same conditions, no
 * diagnostics). (Under matchSales's index, equal reliefs, no row or disposal is ever left over, so
 * dropping that condition here is an equivalent mutant there, round 3; it's kept so the predicate
 * stands on its own.)
 */
function groupMatches(rows: readonly RowView[], disposals: readonly DisposalView[], work?: Work): boolean {
  const a = matchRows(rows, disposals, (r) => r, (d) => d, work);
  // Out of budget, the matching wasn't finished: not a pass.
  if (work?.out) return false;
  return a.left.length === 0 && a.right.length === 0 && a.pairs.every((p) => p.ok) && totalsMatch(rows, disposals);
}

const byJson = <T>(xs: readonly T[]) => [...xs].sort((a, b) => {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  return x < y ? -1 : x > y ? 1 : 0;
});
/** The multiset of (purchase date, quantity) of a group's rows or a sale's disposals: equal for any pair that passes. */
const reliefs = (xs: readonly { purchaseDate: LocalDate; quantity: Decimal }[]) => JSON.stringify(xs.map(rowKey).sort());

/**
 * C9's assignment of gains groups to sales of one security, sale date and quantity, where the rows
 * match the sale's disposals. Candidates: the same reliefs (purchase dates and quantities), and
 * proceeds within the summed Sale Amount's tolerance.
 */
function matchSales<S extends ReplayItem>(groups: readonly GainsRow[][], sales: readonly S[], disposalsOf: ReadonlyMap<string, readonly Disposal[]>, work?: Work, precharged = false) {
  const quantity = (g: readonly GainsRow[]) => g.reduce((t, r) => t.add(r.saleQuantity), Decimal.ZERO);
  // Each view holds its reliefs key, computed once, for the index.
  type GroupView = { rows: RowView[]; reliefs: string; saleAmount: Decimal; purchaseAmount: Decimal; cheapest: Decimal; dearest: Decimal };
  type SaleView = { disposals: DisposalView[]; reliefs: string; proceeds: Fraction; cost: Fraction; cheapest: Fraction; dearest: Fraction };
  const least = <T>(xs: T[], cmp: (a: T, b: T) => number) => xs.reduce((m, x) => (cmp(x, m) < 0 ? x : m), xs[0]);
  // Every row and disposal the views read is charged before any view is built (round 7), unless the
  // caller charged them already (realisedCheck, round 8: it reads them first, to group them).
  if (work && !precharged) {
    const rows = groups.reduce((t, g) => t + g.length, 0) + sales.reduce((t, s) => t + (disposalsOf.get(s.recordId)?.length ?? 0), 0);
    if (!work.charge(rows)) return { pairs: [], left: [], right: [] };
  }
  return assign<GainsRow[], S, GroupView, SaleView>(groups, sales, {
    work,
    keyL: (g) => `${g[0].isin}|${g[0].saleDate}|${quantity(g).toString()}`,
    keyR: (s) => `${s.isin ?? ""}|${s.localDate}|${s.quantity?.toString() ?? ""}`,
    viewL: (g) => {
      const pa = g.map((r) => r.purchaseAmount);
      const rows = byJson(g.map(rowView));
      return {
        rows, reliefs: reliefs(rows), saleAmount: g.reduce((t, r) => t.add(r.saleAmount), Decimal.ZERO), purchaseAmount: pa.reduce((t, x) => t.add(x), Decimal.ZERO),
        cheapest: least(pa, (a, b) => a.cmp(b)), dearest: least(pa, (a, b) => b.cmp(a)),
      };
    },
    viewR: (s) => {
      const ds = byJson((disposalsOf.get(s.recordId) ?? []).map(disposalView));
      const costs = ds.map((d) => d.cost);
      return {
        disposals: ds, reliefs: reliefs(ds), proceeds: ds.reduce((t, d) => t.add(d.proceeds), Fraction.ZERO), cost: costs.reduce((t, x) => t.add(x), Fraction.ZERO),
        cheapest: costs.length ? least(costs, (a, b) => a.cmp(b)) : Fraction.ZERO, dearest: costs.length ? least(costs, (a, b) => b.cmp(a)) : Fraction.ZERO,
      };
    },
    ok: (g, s) => groupMatches(g.rows, s.disposals, work),
    index: { l: (g) => g.reliefs, r: (s) => s.reliefs },
    // Windows on the totals, and on the cheapest and dearest relief: when each row is within ₹0.01 of
    // its own disposal, the two sorted lists of costs are within ₹0.01 place by place, so their
    // extremes are too. (Sales of equal totals that differ only in their reliefs' costs are told
    // apart by these: round 5.)
    near: [
      { range: (g) => around(g.saleAmount, totalsTolerance(g.rows.length)), value: (s) => s.proceeds },
      { range: (g) => around(g.purchaseAmount, totalsTolerance(g.rows.length)), value: (s) => s.cost },
      { range: (g) => around(g.cheapest, PAISA), value: (s) => s.cheapest },
      { range: (g) => around(g.dearest, PAISA), value: (s) => s.dearest },
    ],
  });
}

/** For tests: C8's and C9's assignments, exactly as checkDrop makes them. */
export const matchingsForTests = {
  lots: matchLots,
  gainsRows: (rows: readonly GainsRow[], disposals: readonly Disposal[]) => matchRows(rows, disposals, rowView, disposalView),
  sales: matchSales,
};

function realisedCheck(statement: Statement, analysis: DropAnalysis, disposals: readonly Disposal[], where: Where, sensitive: ReadonlySet<string>, work: Work): { status: CheckStatus; findings: Finding[] } {
  const { from, to } = statement.period;
  // (The origin test is a defensive guard: replaySet takes stored rows from before `from` only, so the
  // date test already leaves them out; dropping it is an equivalent mutant, round 14.)
  const sales = analysis.replay.filter((x) => x.origin === "rebuilt" && x.type === "SELL" && from <= x.localDate && x.localDate <= to);
  const rows = statement.realised;
  if (sales.length === 0 && rows.length === 0) return notApplicable();
  // Every gains row and every disposal is read below (grouped, indexed, checked for consistency),
  // so each is charged first, once: matchSales doesn't charge them again (round 8).
  const budgetOut = () => evaluated([finding("matching-budget", [reportPos(statement, "capitalGainLoss")])]);
  // Only this period's sales' reliefs, the rebuilt ones (every rebuilt sale is in `sales`): a stored
  // sale's (before `from`, even under the same record ID) is no gains row's, and costs no work (round 9).
  // (Filtering by `saleDate >= from` instead is an equivalent mutant: the replay puts every stored
  // sale before `from` and every rebuilt one in the period. Round 15.)
  const reliefs_ = disposals.filter((d) => d.saleOrigin === "rebuilt");
  if (!work.charge(rows.length + reliefs_.length)) return budgetOut();
  const groups = new Map<string, GainsRow[]>();
  for (const r of rows) {
    const g = groups.get(r.saleRef);
    if (g) g.push(r);
    else groups.set(r.saleRef, [r]);
  }
  const at = (g: readonly GainsRow[]) => g.map((r) => pos("capitalGainLoss", r.source));
  const disposalsOf = new Map<string, Disposal[]>();
  for (const d of reliefs_) {
    const list = disposalsOf.get(d.saleRecordId);
    if (list) list.push(d);
    else disposalsOf.set(d.saleRecordId, [d]);
  }
  const out: Finding[] = [];
  // A group whose rows disagree on the security or the sale date is no sale's.
  const all = [...groups.values()];
  const consistent: GainsRow[][] = [];
  for (const g of all) {
    if (g.every((r) => r.isin === g[0].isin && r.saleDate === g[0].saleDate)) consistent.push(g);
    else out.push(finding("gains-group-unmatched", at(g)));
  }
  // Each group to one sale with its security, sale date and quantity whose disposals its rows match,
  // wherever such a one-to-one assignment exists (matchSales).
  const a = matchSales(consistent, sales, disposalsOf, work, true);
  if (work.out) return budgetOut();
  const note = (f: Finding, saleId: string) => (sensitive.has(saleId) ? orderSensitive(f) : f);
  // Diagnostics only for what's left over.
  for (const p of a.pairs) {
    if (p.ok) continue;
    out.push(...groupFindings(p.left, p.right, disposalsOf.get(p.right.recordId) ?? [], where, work).map((f) => note(f, p.right.recordId)));
    // The diagnostics charge the same budget: out of it, they stop there.
    if (work.out) return budgetOut();
  }
  for (const g of a.left) out.push(finding("gains-group-unmatched", at(g)));
  for (const s of a.right) {
    const w = where([s]);
    out.push(note(finding("sale-without-gains", w.at, w.recordIds), s.recordId));
  }
  return evaluated(out);
}

/**
 * A sale's gains rows against its replayed disposals: one-to-one by purchase date and quantity,
 * amounts matching where they can. Amount findings name the row, the sale and the relieved buy;
 * the totals finding names the gains rows, the SELL and the BUYs it relieves.
 */
function groupFindings(group: readonly GainsRow[], saleRef: TradeRef, disposals: readonly Disposal[], where: Where, work?: Work): Finding[] {
  const out: Finding[] = [];
  const at = (r: GainsRow) => [pos("capitalGainLoss", r.source)];
  const sale = where([saleRef]);
  const lotOf = (d: Disposal): TradeRef => ({ recordId: d.lotRecordId, origin: d.lotOrigin });
  // The row matching first: it charges the rows and disposals before anything reads them (round 8).
  const a = matchRows(group, disposals, rowView, disposalView, work);
  if (work?.out) return [];
  for (const r of group) if (!r.purchaseQuantity.eq(r.saleQuantity)) out.push(finding("gains-row-quantity", at(r)));
  for (const p of a.pairs) {
    // A pair that fails on the row's quantity alone has its quantity finding above.
    if (p.ok || rowAmounts(rowView(p.left), disposalView(p.right))) continue;
    const lot = where([lotOf(p.right)]);
    out.push(finding("gains-row-amounts", [...at(p.left), ...sale.at, ...lot.at], [...sale.recordIds, ...lot.recordIds]));
  }
  for (const r of a.left) out.push(finding("gains-row-unmatched", [...at(r), ...sale.at], sale.recordIds));
  if (a.right.length) {
    const lots = where([...new Map(a.right.map((d) => [d.lotSeq, lotOf(d)])).values()]);
    out.push(finding("gains-disposal-unmatched", [...sale.at, ...lots.at], [...sale.recordIds, ...lots.recordIds]));
  }
  if (!totalsMatch(group.map(rowView), disposals.map(disposalView))) {
    // Both sides (round 16): the gains rows summed, and the SELL and the BUYs it relieves (the
    // replay's totals).
    // One per lot (by replay position), not per record ID (round 18).
    const lots = where([...new Map(disposals.map((d) => [d.lotSeq, lotOf(d)])).values()]);
    out.push(finding("gains-sale-totals", [...group.map((r) => pos("capitalGainLoss", r.source)), ...sale.at, ...lots.at], [...sale.recordIds, ...lots.recordIds]));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// C10: deposits

function capitalCheck(statement: Statement): { status: CheckStatus; findings: Finding[] } {
  const flows = statement.capitalFlows;
  if (!flows) return notApplicable();
  const out: Finding[] = [];
  // (A Debit is never negative here: C1 refuses one, so `!isZero()` would be an equivalent mutant.)
  for (const f of flows) if (f.debit.sign() > 0) out.push(finding("capital-debit", [pos("capitalRegister", f.source)]));
  const deposits = statement.ledger.filter((r) => r.kind === "Cash Deposits");
  // Deposits by Set Date and exact amount, each list in Bank Book order, consumed from the front.
  const key = (date: LocalDate, amount: Decimal) => `${date}|${amount.toString()}`;
  const byKey = new Map<string, number[]>();
  for (const [k, d] of deposits.entries()) {
    const list = byKey.get(key(d.setDate, d.depWith));
    if (list) list.push(k);
    else byKey.set(key(d.setDate, d.depWith), [k]);
  }
  for (const list of byKey.values()) list.reverse();
  const used = new Set<number>();
  for (const f of flows) {
    if (f.credit.sign() <= 0) continue;
    const i = byKey.get(key(f.setDate, f.credit))?.pop();
    if (i === undefined) out.push(finding("capital-unmatched", [pos("capitalRegister", f.source)]));
    else used.add(i);
  }
  for (const [k, d] of deposits.entries()) if (!used.has(k)) out.push(finding("deposit-unmatched", [pos("bankBook", d.source)]));
  return evaluated(out);
}
