// What the page shows, as plain data computed from the parser's drop and the host's evaluation, so
// it can be tested without rendering. Every text is fixed (texts.ts) or built from positions: a
// file's position, report, record, line and column, a day (a position in time: a stored key's date,
// the days to download, an unfinished import's period, the drop's own period), and counts the
// add-on computes. The list of listings without recorded imports also shows the statement's security
// names. The view excludes statement figures, ISINs, client codes and file names (spec §10).

import { type CheckId, type CheckStatus, type Finding, day } from "../../core/index.ts";
import { type Blocker, type ChangeBlock, type ConfirmResult, type Evaluation, type ForgetOutcome, type HostDeps, type ReleaseOutcome, type StartOverOutcome, PendingHolds, blockerText } from "../../host/index.ts";
import { CONFIRM_REFUSED } from "../first-run/texts.ts";
import { type Drop, REPORT_NAMES, type ReportKind } from "../../wealthspectrum/index.ts";
import { CHECK_HINTS, FINDING_HINTS, FORGET_OUTCOMES, RELEASE_OUTCOMES, START_OVER_OUTCOMES, STATUS_LABELS, TEXT, plural } from "./texts.ts";

export { day } from "../../core/index.ts";

/** The reports a drop is made of, in the order the checklist lists them, and when each is needed. */
export const REPORTS: readonly { kind: ReportKind; need: "required" | "sale" | "pending" | "optional" }[] = [
  { kind: "transactionStatement", need: "required" },
  { kind: "bankBook", need: "required" },
  { kind: "openLots", need: "required" },
  { kind: "capitalGainLoss", need: "sale" },
  { kind: "portfolioAppraisal", need: "pending" },
  { kind: "capitalRegister", need: "optional" },
];

export interface ChecklistItem {
  kind: ReportKind;
  name: string;
  need: (typeof REPORTS)[number]["need"];
  /** The 1-based position of the file recognised as this report, if one was. */
  file?: number;
}

/** The checklist: each report, ticked with its file's position once a dropped file is recognised as it. */
export function checklist(drop: Drop | undefined): ChecklistItem[] {
  return REPORTS.map(({ kind, need }) => {
    const file = drop?.files.find((f) => f.kind === kind)?.file;
    return { kind, name: REPORT_NAMES[kind], need, ...(file !== undefined ? { file } : {}) };
  });
}

/** A dropped file the parser didn't recognise, by its position, with its problems' fixed texts. */
export interface UnrecognisedFile {
  file: number;
  problems: string[];
}

export function unrecognisedFiles(drop: Drop): UnrecognisedFile[] {
  return drop.files.filter((f) => f.kind === undefined).map((f) => ({ file: f.file, problems: f.problems.map((p) => p.message) }));
}

export interface FindingView {
  code: string;
  /** The finding's fixed text with its positions. */
  message: string;
  /** Stored days the finding names (interval keys), as the screen shows them. */
  days: string[];
  /** How many stored activities it names (by record ID, which the screen doesn't show). */
  storedRows: number;
}

export interface CheckView {
  check: CheckId;
  title: string;
  status: CheckStatus;
  statusLabel: string;
  findings: FindingView[];
  /** What to compare, or what to do, when the check fails: fixed text. */
  hint?: string;
}

const findingView = (f: Finding): FindingView => ({ code: f.code, message: f.message, days: f.dates.map(day), storedRows: f.recordIds.length });

/** A finding's own hint, when its code has one; else its check's. */
function hintFor(check: CheckId, findings: readonly Finding[], evaluation: Evaluation | undefined): string | undefined {
  const own = findings.map((f) =>
    specialHint(f, evaluation) ?? FINDING_HINTS[f.code] ?? (check === "C1" ? CHECK_HINTS.C1 : undefined)
  ).filter((h): h is string => h !== undefined);
  return own.length ? [...new Set(own)].join(" ") : CHECK_HINTS[check];
}

/** The hints that name days from the analysis (spec §6: the screen formats them). */
function specialHint(f: Finding, evaluation: Evaluation | undefined): string | undefined {
  const refusals = evaluation?.analysis?.refusals ?? [];
  if (f.code === "gap") {
    const gap = refusals.find((r) => r.code === "gap");
    if (gap?.code === "gap") return TEXT.gap(day(gap.gap.lastTo), day(gap.gap.from), day(gap.gap.downloadFrom));
  }
  if (f.code === "open-batch") {
    const open = refusals.find((r) => r.code === "open-batch");
    if (open?.code === "open-batch") return TEXT.openBatch(day(open.batch.from), day(open.batch.to));
  }
  return undefined;
}

/** Every check, C1 … C11, with its findings and, when it fails, what to compare or do. */
export function checkViews(report: Evaluation["report"], evaluation?: Evaluation): CheckView[] {
  return report.checks.map((c) => ({
    check: c.check, title: c.title, status: c.status, statusLabel: STATUS_LABELS[c.status], findings: c.findings.map(findingView),
    ...(c.status === "fail" ? { hint: hintFor(c.check, c.findings, evaluation) } : {}),
  }));
}

/** Refusals that belong to no check (build problems, securities, storage size, an unfinished Forget). */
export function otherViews(report: Evaluation["report"], evaluation?: Evaluation): { finding: FindingView; hint?: string }[] {
  return report.other.map((f) => {
    const hint = specialHint(f, evaluation) ?? FINDING_HINTS[f.code];
    return { finding: findingView(f), ...(hint ? { hint } : {}) };
  });
}

/** A host refusal (evaluate.ts's blockers): its fixed text, and which security or stored rows, by position or count. */
export interface BlockerView {
  code: Blocker["code"];
  text: string;
  where?: string;
}

/** Where a security's first trade is in the files: how the screen names a security without its name or ISIN. */
function securityWhere(evaluation: Evaluation, security: number): string | undefined {
  const isin = evaluation.isins[security];
  const trade = evaluation.statement.trades.find((t) => evaluation.statement.isinByName.get(t.name) === isin);
  if (!trade) return undefined;
  const file = evaluation.statement.files.transactionStatement;
  return TEXT.securityAt(file, trade.source);
}

export function blockerViews(evaluation: Evaluation): BlockerView[] {
  return evaluation.blockers.map((b) => {
    const where = b.security !== undefined ? securityWhere(evaluation, b.security) : b.recordIds?.length ? TEXT.storedRows(b.recordIds.length) : undefined;
    return { code: b.code, text: blockerText(b), ...(where ? { where } : {}) };
  });
}

/** The verdict line (spec §8): "Matches the statement up to …" or "Doesn't match: N problems". */
export function verdict(evaluation: Evaluation): { ok: boolean; text: string } {
  if (evaluation.importable) return { ok: true, text: TEXT.matches(day(evaluation.statement.period.to)) };
  // A failing check always has a finding (checks.ts: a check fails exactly when it has one).
  const problems = evaluation.report.checks.reduce((n, c) => n + (c.status === "fail" ? c.findings.length : 0), 0)
    + evaluation.report.other.length + evaluation.blockers.length;
  return { ok: false, text: TEXT.doesNotMatch(Math.max(1, problems)) };
}

/** The same line for a drop that was refused before Wealthfolio was read: only its report. */
export function screenVerdict(report: Evaluation["report"], evaluation?: Evaluation): { ok: boolean; text: string } {
  if (evaluation) return verdict(evaluation);
  return { ok: false, text: TEXT.doesNotMatch(Math.max(1, report.checks.reduce((n, c) => n + c.findings.length, 0) + report.other.length)) };
}

/** The screen's heading when Import is the next step. With nothing new to add there's none: the verdict says enough. */
export function readyHeading(evaluation?: Evaluation): string | undefined {
  const a = evaluation?.importable ? evaluation.analysis : undefined;
  if (!a) return undefined;
  return a.batch.kind === "recovery" ? TEXT.readyToFinish : a.toSend.length > 0 ? TEXT.ready : undefined;
}

/** What a screen reader hears of the check screen: its heading and verdict. */
export function screenSaid(report: Evaluation["report"], evaluation?: Evaluation): string {
  const heading = readyHeading(evaluation);
  return `${heading ? `${heading}. ` : ""}${screenVerdict(report, evaluation).text}`;
}

const KIND_ORDER = ["DEPOSIT", "BUY", "SELL", "FEE", "CREDIT"] as const;

/** What an importable drop adds, grouped by day, and what it finds already there (spec §8). */
export interface Summary {
  /** The drop's period, as days. */
  period: { from: string; to: string };
  /** Each day with activities to add: the day and its counts by kind, in fixed words. */
  days: { day: string; count: number; kinds: string }[];
  toAdd: number;
  alreadyImported: number;
  /** Earlier imports' pending trades this drop settles (carry-ins, spec §3.6). */
  settlements: number;
  /** Trades still pending at the period's end (C6). */
  pending: number;
  /** The drop finishes an unfinished import of these files (spec §7.2's recovery). */
  recovery: boolean;
  /** Whether the import waits for Wealthfolio's holdings to match (spec §6). */
  holdingsCheck: boolean;
  /** Traded listings with no recorded import in the evaluation. */
  lockingListings: { label: string; name: string }[];
}

export function summary(evaluation: Evaluation): Summary | undefined {
  const a = evaluation.analysis;
  if (!a || a.scope !== "full") return undefined;
  const byDay = new Map<string, Map<string, number>>();
  /** What a day's rounding is for, when nothing else is on that day. */
  const settles = new Map<string, string>();
  for (const i of a.toSend) {
    const p = a.plan[i];
    const kinds = byDay.get(p.localDate) ?? new Map<string, number>();
    const kind = p.role === "stt" ? "STT" : p.role === "rounding" ? "ROUNDING" : p.row.activityType;
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    byDay.set(p.localDate, kinds);
    if (p.settles) settles.set(p.localDate, p.settles);
  }
  const days = [...byDay.keys()].sort().map((d) => {
    const kinds = byDay.get(d)!;
    const order = [...KIND_ORDER, "STT", "ROUNDING"];
    const words = order.filter((k) => kinds.has(k)).map((k) => TEXT.kindCount(k, kinds.get(k)!) + (k === "ROUNDING" && settles.has(d) ? ` for the ${settles.get(d)}` : ""));
    return { day: day(d), count: [...kinds.values()].reduce((s, n) => s + n, 0), kinds: words.join(", ") };
  });
  const lockingListings: Summary["lockingListings"] = [];
  if (evaluation.importable && evaluation.unimportedIsins.length > 0) {
    const names = new Map(evaluation.built.trades.map(({ isin, trade }) => [isin, trade.name]));
    for (const isin of evaluation.unimportedIsins) {
      const { exchangeMic, symbol } = evaluation.listings[isin];
      lockingListings.push({ label: `${exchangeMic === "XBOM" ? "BSE" : "NSE"} · ${symbol}`, name: names.get(isin)! });
    }
  }
  return {
    period: { from: day(a.from), to: day(a.to) }, days, toAdd: a.toSend.length, alreadyImported: a.alreadyImported.length,
    settlements: a.pairing.carryIns.length, pending: a.pendingAtTo.length, recovery: a.batch.kind === "recovery", holdingsCheck: a.holdingsCheck,
    lockingListings,
  };
}

/**
 * The totals block (spec §8), without figures: cash, cost and realised gains, each as the checks
 * that compare it with the statement found it.
 */
export function totals(report: Evaluation["report"]): { label: string; status: "match" | "differ" | "unchecked" | "none" }[] {
  const by = Object.fromEntries(report.checks.map((c) => [c.check, c.status])) as Record<CheckId, CheckStatus>;
  const of = (...ids: CheckId[]) => {
    const s = ids.map((id) => by[id]);
    if (s.some((x) => x === "fail")) return "differ" as const;
    if (s.some((x) => x === "not-evaluated")) return "unchecked" as const;
    if (s.every((x) => x === "not-applicable")) return "none" as const;
    return "match" as const;
  };
  return [
    { label: TEXT.totalCash, status: of("C5", "C6") },
    { label: TEXT.totalHoldings, status: of("C7", "C8") },
    { label: TEXT.totalRealised, status: of("C9") },
  ];
}

/**
 * An unsettled submission's wait (spec §7.2), when the evaluation is held by it: the milliseconds
 * left on this session's clocks, or undefined when it isn't held.
 */
export function holdLeft(evaluation: Evaluation, deps: Pick<HostDeps, "holds" | "clock">): number | undefined {
  if (!evaluation.blockers.some((b) => b.code === "import-pending")) return undefined;
  const batch = evaluation.record.kind === "ok" ? evaluation.record.record.batch : undefined;
  if (batch?.submittedAt === undefined || batch.submissionId === undefined) return undefined;
  return deps.holds.remaining(PendingHolds.key(evaluation.accountId, batch.submissionId), batch.submittedAt, deps.clock) ?? 0;
}

/** Minutes and seconds, "4 min 05 s", for a wait. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

/** What a Forget's outcome says (spec §7.3): fixed text, counts and a wait. */
export function forgetText(o: ForgetOutcome): string {
  switch (o.kind) {
    case "forgotten": return FORGET_OUTCOMES.forgotten;
    case "nothing": return FORGET_OUTCOMES.nothing;
    case "activities-remain": return FORGET_OUTCOMES.activitiesRemain(o.count);
    case "account-hidden": return FORGET_OUTCOMES.accountHidden;
    case "import-pending": return FORGET_OUTCOMES.pending(duration(o.waitMs));
    case "stopped": return FORGET_OUTCOMES.stopped;
    case "failed": return `${o.error.message} ${o.recordState === "gone" ? FORGET_OUTCOMES.forgotten : FORGET_OUTCOMES.failed}`;
  }
}

/** What Start over's outcome says (spec §7.3). */
export function startOverText(o: StartOverOutcome): string {
  switch (o.kind) {
    case "done": return START_OVER_OUTCOMES.done;
    case "stopped": return START_OVER_OUTCOMES.stopped[o.reason];
    case "account": return START_OVER_OUTCOMES.account(o.name, forgetText(o.outcome));
    case "failed": return `${o.error.message} ${START_OVER_OUTCOMES.again}`;
  }
}

export function releaseText(o: ReleaseOutcome): string {
  switch (o.kind) {
    case "released": return RELEASE_OUTCOMES.released;
    case "nothing": return RELEASE_OUTCOMES.nothing;
    case "submitted": return RELEASE_OUTCOMES.submitted;
    case "rows-written": return RELEASE_OUTCOMES.rowsWritten(o.count);
    case "history-changed": return RELEASE_OUTCOMES.historyChanged;
    case "account-hidden": return RELEASE_OUTCOMES.accountHidden;
    case "stopped": return RELEASE_OUTCOMES.stopped;
    case "failed": return o.error.message;
  }
}

/** Why a listing can't change now (changeBlock, spec §5), in the confirmation's own fixed words. */
export const changeBlockText = (block: ChangeBlock): string => CONFIRM_REFUSED[block];

/** What a listing change's confirmation says: changed, or its refusal's fixed text. */
export function changeText(r: ConfirmResult): string {
  if (r.ok) return TEXT.listingChanged;
  if (r.reason === "archived") return `${TEXT.archivedMayHoldTrades} Close this card and press Refresh.`;
  return CONFIRM_REFUSED[r.reason];
}

export { plural };
