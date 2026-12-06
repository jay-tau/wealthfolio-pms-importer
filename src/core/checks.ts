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
// - C5: the footers (footers.ts) and the feasibility interval (interval.ts, analyseDrop's refusals).
// - C6: the pending trades and the replay's cash, here.
// - C7–C9: the FIFO replay (fifo.ts) over analyseDrop's replay set, here.
// - C10: the Capital Register against the deposits, here.
// - C11: the overlap, recovery-time and history-order refusals (periods.ts, recovery.ts).

import { Decimal } from "../wealthspectrum/decimal.ts";
import { type Position, type Problem, REPORT_NAMES, type ReportKind } from "../wealthspectrum/problems.ts";
import type { LocalDate, Source, Statement } from "../wealthspectrum/types.ts";
import type { BuildResult } from "./build.ts";
import type { DropAnalysis, Refusal } from "./drop.ts";
import { type Disposal, type ReplayLot, fifoReplay } from "./fifo.ts";
import { footerMismatches } from "./footers.ts";
import { Fraction } from "./fraction.ts";
import type { BuildProblem } from "./problems.ts";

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
}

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
  gap: { check: "C2", text: "The files start after the day after the last imported date, which would leave days out" },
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
  "unpaired-leg": { check: "C4", text: "has a trade or STT whose settlement isn't in the Bank Book" },
  "unpaired-carry-in": { check: "C4", text: "An earlier import's pending trade settles in this period, but its settlement isn't in the Bank Book" },
  "unpaired-row": { check: "C4", text: "has a row that no trade, STT or deposit in the files accounts for" },
  "settlement-amount": { check: "C4", text: "has a trade whose Settlement Amount isn't within ₹0.01 of its amount and STT (₹0.005 without STT)" },
  // C5
  footers: { check: "C5", text: "has a Bank Total or Grand Total that doesn't match its rows" },
  "interval-empty": { check: "C5", text: "has a Balance no exact amount of the rows before it can reach" },
  "pairing-budget": { check: "C5", text: "has too many interchangeable settlement rows to check within the work budget" },
  "opening-balance": { check: "C5", text: "has an Opening Balance that doesn't continue the last imported day's balance (or is missing)" },
  "interval-differs": { check: "C5", text: "gives a different balance on an already imported day than the earlier import stored" },
  "interval-missing": { check: "C5", text: "The stored balance of an already imported day is missing" },
  // C6
  "appraisal-missing": { check: "C6", text: "Trades are pending at the period's end, but the Portfolio Appraisal is missing" },
  "appraisal-cash": { check: "C6", text: "has a Cash that isn't the Bank Book's closing balance" },
  "appraisal-rec-payable": { check: "C6", text: "has a Cash Rec/Payable that doesn't match the pending trades' Settlement Amounts" },
  "replay-cash": { check: "C6", text: "The replayed cash at the period's end doesn't match the Bank Book's closing balance and the pending trades" },
  // C7
  "holding-differs": { check: "C7", text: "has a security whose quantity differs from the replay's" },
  "holding-missing": { check: "C7", text: "The replay holds a security that Open Lots doesn't list" },
  oversold: { check: "C7", text: "A sale sells more of a security than the replay holds" },
  malformed: { check: "C7", text: "A trade has no quantity, so it can't open or relieve a lot" },
  // C8
  "lot-unmatched": { check: "C8", text: "has a lot the replay doesn't have (no replayed lot with that buy date and quantity)" },
  "replay-lot-unmatched": { check: "C8", text: "The replay has a lot that Open Lots doesn't list" },
  "lot-cost": { check: "C8", text: "has a lot whose unit cost or total cost differs from the replay's" },
  // C9
  "gains-group-unmatched": { check: "C9", text: "has a sale (its rows with one Sale Ref) that matches none of the period's sales by security, sale date and quantity" },
  "sale-without-gains": { check: "C9", text: "A sale in the period has no rows in the Statement of Capital Gain/Loss" },
  "gains-row-quantity": { check: "C9", text: "has a row whose Purchase Quantity isn't its Sale Quantity" },
  "gains-row-unmatched": { check: "C9", text: "has a row that matches none of the replay's lots for that sale" },
  "gains-row-amounts": { check: "C9", text: "has a row whose Sale Amount, Purchase Amount or Realized Gain/Loss differs from the replay's by more than ₹0.01" },
  "gains-disposal-unmatched": { check: "C9", text: "The replay relieves a lot for a sale that the Statement of Capital Gain/Loss doesn't list" },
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

/** Every fixed description, for tests that check no message carries anything else. */
export const findingDescriptions = (): string[] => Object.values(CODES).map((c) => c.text);

function where(p: Position): string {
  const parts: string[] = [];
  if (p.file !== undefined) parts.push(`File ${p.file}${p.report ? ` (${REPORT_NAMES[p.report]})` : ""}`);
  else if (p.report) parts.push(REPORT_NAMES[p.report]);
  if (p.record !== undefined) parts.push(`record ${p.record}${p.line !== undefined ? ` (line ${p.line})` : ""}`);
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

const fromProblem = (p: Problem | BuildProblem): Finding => {
  const at: Position = {};
  for (const k of ["file", "report", "record", "line", "column"] as const) if (k in p && p[k as keyof typeof p] !== undefined) (at as Record<string, unknown>)[k] = p[k as keyof typeof p];
  return { code: p.code, message: p.message, at: Object.keys(at).length ? [at] : [], recordIds: [], dates: [] };
};

const pos = (report: ReportKind, s: Source): Position => ({ file: s.file, report, record: s.record, line: s.line });
const reportPos = (statement: Statement, report: ReportKind): Position =>
  statement.files[report] !== undefined ? { file: statement.files[report], report } : { report };

// ---------------------------------------------------------------------------------------------------
// The report

type Results = Record<CheckId, { status: CheckStatus; findings: Finding[] }>;

function report(results: Results, other: Finding[]): CheckReport {
  const checks = CHECK_IDS.map((check) => ({ check, title: CHECK_TITLES[check], ...results[check] }));
  return { checks, other, importable: other.length === 0 && checks.every((c) => c.status === "pass" || c.status === "not-applicable") };
}

const evaluated = (findings: Finding[]) => ({ status: (findings.length ? "fail" : "pass") as CheckStatus, findings });
const notEvaluated = () => ({ status: "not-evaluated" as CheckStatus, findings: [] as Finding[] });
const notApplicable = () => ({ status: "not-applicable" as CheckStatus, findings: [] as Finding[] });

/**
 * The report for a drop refused before analysis: the parser's problems (C1, C2; securities ones
 * belong to no check), or, once the files read, the build's (no check: a missing listing, an
 * ambiguous order, a time the zone skips). Checks the problems don't reach aren't evaluated; C2
 * isn't evaluated when a file failed C1, since a file that didn't read wasn't compared.
 */
export function problemReport(problems: readonly Problem[], buildProblems: readonly BuildProblem[] = []): CheckReport {
  const results = Object.fromEntries(CHECK_IDS.map((c) => [c, notEvaluated()])) as Results;
  const c1 = problems.filter((p) => p.check === "C1").map(fromProblem);
  const c2 = problems.filter((p) => p.check === "C2").map(fromProblem);
  results.C1 = evaluated(c1);
  results.C2 = c2.length ? evaluated(c2) : c1.length ? notEvaluated() : evaluated([]);
  const other = [...problems.filter((p) => p.check === undefined), ...buildProblems].map(fromProblem);
  return report(results, other);
}

export interface CheckInput {
  statement: Statement;
  built: BuildResult;
  analysis: DropAnalysis;
  account: AccountFacts;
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
  results.C5 = full && analysis.pairing.complete ? evaluated([...footerFindings(statement), ...by.C5]) : notEvaluated();
  const fifo = fifoReplay(analysis.replay);
  results.C6 = pendingCheck(statement, analysis, fifo.cash);
  results.C7 = evaluated(holdingFindings(statement, fifo.lots, fifo.oversold, fifo.malformed));
  results.C8 = evaluated(lotFindings(statement, fifo.lots));
  results.C9 = realisedCheck(statement, analysis, fifo.disposals);
  results.C10 = capitalCheck(statement);
  results.C11 = by.C11.length ? evaluated(by.C11) : !analysis.overlap.applicable ? notApplicable() : full ? evaluated([]) : notEvaluated();
  return report(results, other);
}

// ---------------------------------------------------------------------------------------------------
// Refusals from analyseDrop

const rebuiltPos = (analysis: DropAnalysis, i: number): Position => {
  const p = analysis.plan[i];
  return pos(p.role === "trade" || p.role === "stt" ? "transactionStatement" : "bankBook", p.source);
};

/** The Bank Book row that closes each date (its last row), for findings about a date's stored key. */
const closingRows = (statement: Statement, dates: readonly LocalDate[]): Position[] => dates.flatMap((d) => {
  const rows = statement.ledger.filter((r) => r.setDate === d);
  return rows.length ? [pos("bankBook", rows[rows.length - 1].source)] : [];
});

function refusalFindings(r: Refusal, statement: Statement, built: BuildResult, analysis: DropAnalysis): Finding[] {
  switch (r.code) {
    case "period-out-of-range":
    case "time":
      return [fromProblem(r.problem)];
    case "timezone":
    case "client-code":
    case "digest":
    case "generation":
    case "pairing-budget":
    case "record-size":
    case "forgetting":
      return [finding(r.code)];
    case "gap":
      // The gap's own message names the day to download from: a date, not a value from the files.
      return [{ ...finding("gap"), message: r.gap.message, dates: [r.gap.downloadFrom] }];
    case "open-batch":
      return [{ ...finding("open-batch"), message: r.message }];
    case "not-posted":
      return [finding("not-posted", [], r.recordIds)];
    case "footers":
      // Reported by footerFindings, column by column.
      return [];
    case "unpaired-ledger": {
      const { pairing } = analysis;
      const out: Finding[] = [];
      for (const leg of pairing.unpairedLegs) {
        const due = pairing.due[leg.due];
        if (due.origin === "drop") out.push(finding("unpaired-leg", [pos("transactionStatement", built.trades[due.trade!].trade.source)]));
        else out.push(finding("unpaired-carry-in", [], [due.recordId]));
      }
      for (const row of pairing.unpairedRows) out.push(finding("unpaired-row", [pos("bankBook", statement.ledger[row].source)]));
      return out;
    }
    case "interval-empty":
      return [finding("interval-empty", [pos("bankBook", statement.ledger[r.row].source)])];
    case "opening-balance":
      return [finding("opening-balance", [reportPos(statement, "bankBook")])];
    case "interval-differs":
      return [finding("interval-differs", closingRows(statement, r.dates).length ? closingRows(statement, r.dates) : [reportPos(statement, "bankBook")], [], r.dates)];
    case "interval-missing":
      return [finding("interval-missing", [], [], r.dates)];
    case "recovery-times":
      return [finding("recovery-times", [], [], r.dates)];
    case "history-order":
      return [finding("history-order", [], r.recordIds)];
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

// ---------------------------------------------------------------------------------------------------
// C2: first import

function firstImportFindings(statement: Statement, analysis: DropAnalysis): Finding[] {
  if (!analysis.firstImport) return [];
  const { from } = statement.period;
  const out: Finding[] = [];
  if (statement.openingBalance !== undefined) out.push(finding("first-import-opening", [reportPos(statement, "bankBook")]));
  for (const l of statement.openLots) if (l.buyDate < from) out.push(finding("first-import-lot", [pos("openLots", l.source)]));
  for (const g of statement.realised) if (g.purchaseDate < from) out.push(finding("first-import-purchase", [pos("capitalGainLoss", g.source)]));
  return out;
}

// ---------------------------------------------------------------------------------------------------
// C3: the account

function accountFindings(a: AccountFacts): Finding[] {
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
// C5: footers

function footerFindings(statement: Statement): Finding[] {
  return footerMismatches(statement).length ? [finding("footers", [reportPos(statement, "bankBook")])] : [];
}

// ---------------------------------------------------------------------------------------------------
// C6: pending at `to`

function pendingCheck(statement: Statement, analysis: DropAnalysis, replayCash: Decimal): { status: CheckStatus; findings: Finding[] } {
  const pending = analysis.pendingAtTo;
  const appraisal = statement.appraisal;
  if (pending.length === 0 && !appraisal) return notApplicable();
  // The replay's cash needs the day's roundings, which need a complete pairing.
  if (!analysis.rounding.computed) return notEvaluated();
  const byId = new Map(analysis.replay.map((x) => [x.recordId, x]));
  const printed = pending.reduce((t, p) => t.add(byId.get(p.recordId)?.settlementAmount ?? Decimal.ZERO), Decimal.ZERO);
  const n = count(pending.length);
  const close = statement.footers.grandTotal.balance;
  const out: Finding[] = [];
  if (pending.length > 0 && !appraisal) out.push(finding("appraisal-missing"));
  if (appraisal) {
    const at = [reportPos(statement, "portfolioAppraisal")];
    if (!appraisal.cash.eq(close)) out.push(finding("appraisal-cash", at));
    if (appraisal.recPayable.sub(printed).abs().gt(HALF_PAISA.mul(n).add(HALF_PAISA))) out.push(finding("appraisal-rec-payable", at));
  }
  if (replayCash.sub(close).sub(printed).abs().gt(PAISA.mul(n).add(HALF_PAISA))) out.push(finding("replay-cash"));
  return evaluated(out);
}

// ---------------------------------------------------------------------------------------------------
// C7: holdings

function holdingFindings(statement: Statement, lots: readonly ReplayLot[], oversold: readonly string[], malformed: readonly string[]): Finding[] {
  const replay = new Map<string, Decimal>();
  for (const l of lots) replay.set(l.holding, (replay.get(l.holding) ?? Decimal.ZERO).add(l.quantity));
  const listed = new Map<string, Decimal>();
  for (const l of statement.openLots) listed.set(l.isin, (listed.get(l.isin) ?? Decimal.ZERO).add(l.quantity));
  const out: Finding[] = [];
  for (const [isin, q] of listed) {
    if (!(replay.get(isin) ?? Decimal.ZERO).eq(q)) {
      out.push(finding("holding-differs", statement.openLots.filter((l) => l.isin === isin).map((l) => pos("openLots", l.source))));
    }
  }
  for (const [holding] of replay) {
    if (!listed.has(holding)) out.push(finding("holding-missing", [], lots.filter((l) => l.holding === holding).map((l) => l.recordId)));
  }
  if (oversold.length) out.push(finding("oversold", [], [...oversold]));
  if (malformed.length) out.push(finding("malformed", [], [...malformed]));
  return out;
}

// ---------------------------------------------------------------------------------------------------
// C8: lots

const UNIT_HALF = Decimal.parse("0.00005");

/** The replayed lot rounds to the printed unit cost (4 dp) and is within ₹0.01 of the printed total. */
function lotCostsMatch(l: ReplayLot, unitCost: Decimal, totalCost: Decimal): boolean {
  // |cost ÷ quantity − unit cost| ≤ 0.00005, multiplied out by the (positive) quantity.
  const unitOk = l.cost.within(unitCost.mul(l.quantity), UNIT_HALF.mul(l.quantity));
  return unitOk && l.cost.within(totalCost, PAISA);
}

function lotFindings(statement: Statement, lots: readonly ReplayLot[]): Finding[] {
  const used = new Set<ReplayLot>();
  const out: Finding[] = [];
  for (const row of statement.openLots) {
    const same = lots.filter((l) => !used.has(l) && l.holding === row.isin && l.buyDate === row.buyDate && l.quantity.eq(row.quantity));
    const match = same.find((l) => lotCostsMatch(l, row.unitCost, row.totalCost)) ?? same[0];
    if (!match) {
      out.push(finding("lot-unmatched", [pos("openLots", row.source)]));
      continue;
    }
    used.add(match);
    if (!lotCostsMatch(match, row.unitCost, row.totalCost)) out.push(finding("lot-cost", [pos("openLots", row.source)]));
  }
  const left = lots.filter((l) => !used.has(l));
  if (left.length) out.push(finding("replay-lot-unmatched", [], left.map((l) => l.recordId)));
  return out;
}

// ---------------------------------------------------------------------------------------------------
// C9: realised gains

function realisedCheck(statement: Statement, analysis: DropAnalysis, disposals: readonly Disposal[]): { status: CheckStatus; findings: Finding[] } {
  const { from, to } = statement.period;
  const sales = analysis.replay.filter((x) => x.origin === "rebuilt" && x.type === "SELL" && from <= x.localDate && x.localDate <= to);
  const rows = statement.realised;
  if (sales.length === 0 && rows.length === 0) return notApplicable();
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const g = groups.get(r.saleRef);
    if (g) g.push(r);
    else groups.set(r.saleRef, [r]);
  }
  const at = (g: typeof rows) => g.map((r) => pos("capitalGainLoss", r.source));
  const out: Finding[] = [];
  const matched = new Set<string>();
  for (const g of groups.values()) {
    const first = g[0];
    const quantity = g.reduce((t, r) => t.add(r.saleQuantity), Decimal.ZERO);
    const consistent = g.every((r) => r.isin === first.isin && r.saleDate === first.saleDate);
    const sale = consistent
      ? sales.find((s) => !matched.has(s.recordId) && s.isin === first.isin && s.localDate === first.saleDate && s.quantity !== undefined && s.quantity.eq(quantity))
      : undefined;
    if (!sale) {
      out.push(finding("gains-group-unmatched", at(g)));
      continue;
    }
    matched.add(sale.recordId);
    out.push(...groupFindings(g, disposals.filter((d) => d.saleRecordId === sale.recordId)));
  }
  for (const s of sales) if (!matched.has(s.recordId)) out.push(finding("sale-without-gains", [], [s.recordId]));
  return evaluated(out);
}

function groupFindings(group: Statement["realised"], disposals: readonly Disposal[]): Finding[] {
  const out: Finding[] = [];
  const at = (r: Statement["realised"][number]) => [pos("capitalGainLoss", r.source)];
  const amountsMatch = (r: Statement["realised"][number], d: Disposal) =>
    d.proceeds.within(r.saleAmount, PAISA) && d.cost.within(r.purchaseAmount, PAISA) && d.proceeds.sub(d.cost).within(r.gain, PAISA);
  const used = new Set<Disposal>();
  for (const r of group) {
    if (!r.purchaseQuantity.eq(r.saleQuantity)) out.push(finding("gains-row-quantity", at(r)));
    const same = disposals.filter((d) => !used.has(d) && d.purchaseDate === r.purchaseDate && d.quantity.eq(r.saleQuantity));
    const match = same.find((d) => amountsMatch(r, d)) ?? same[0];
    if (!match) {
      out.push(finding("gains-row-unmatched", at(r)));
      continue;
    }
    used.add(match);
    if (!amountsMatch(r, match)) out.push(finding("gains-row-amounts", at(r)));
  }
  const left = disposals.filter((d) => !used.has(d));
  if (left.length) out.push(finding("gains-disposal-unmatched", [], [...new Set(left.map((d) => d.saleRecordId))]));
  // Per sale: the printed sums against the replay's unrounded totals.
  const tolerance = HALF_PAISA.mul(count(group.length)).add(HALF_PAISA);
  const proceeds = disposals.reduce((t, d) => t.add(d.proceeds), Fraction.ZERO);
  const cost = disposals.reduce((t, d) => t.add(d.cost), Fraction.ZERO);
  const sum = (f: (r: Statement["realised"][number]) => Decimal) => group.reduce((t, r) => t.add(f(r)), Decimal.ZERO);
  if (!proceeds.within(sum((r) => r.saleAmount), tolerance) || !cost.within(sum((r) => r.purchaseAmount), tolerance) || !proceeds.sub(cost).within(sum((r) => r.gain), tolerance)) {
    out.push(finding("gains-sale-totals", group.map((r) => pos("capitalGainLoss", r.source))));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// C10: deposits

function capitalCheck(statement: Statement): { status: CheckStatus; findings: Finding[] } {
  const flows = statement.capitalFlows;
  if (!flows) return notApplicable();
  const out: Finding[] = [];
  for (const f of flows) if (f.debit.sign() > 0) out.push(finding("capital-debit", [pos("capitalRegister", f.source)]));
  const deposits = statement.ledger.filter((r) => r.kind === "Cash Deposits");
  const used = new Set<number>();
  for (const f of flows) {
    if (f.credit.sign() <= 0) continue;
    const i = deposits.findIndex((d, k) => !used.has(k) && d.setDate === f.setDate && d.depWith.eq(f.credit));
    if (i < 0) out.push(finding("capital-unmatched", [pos("capitalRegister", f.source)]));
    else used.add(i);
  }
  for (const [k, d] of deposits.entries()) if (!used.has(k)) out.push(finding("deposit-unmatched", [pos("bankBook", d.source)]));
  return evaluated(out);
}
