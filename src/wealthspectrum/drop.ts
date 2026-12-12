// A drop: the set of files a user drops at once (spec §3.1). Recognises each file, enforces one file
// per kind and the required kinds, and the pure file parts of C1 and C2: equal periods, as-of dates
// equal to `to`, one client code across files, and the trade and ledger dates. Then assembles the
// Statement, with each security's ISIN by normalised name (spec §5).

import { parseReport, sniffKind, type FileResult, type ParsedFile, type ParsedReport } from "./detect.ts";
import { LIMITS, limitProblem } from "./limits.ts";
import { REPORT_NAMES, type Problem, type ReportKind, problem } from "./problems.ts";
import type { LocalDate, Source, Statement } from "./types.ts";

export interface Drop {
  /** Each dropped file, in drop order: its position, recognised kind and own problems. Never its
   * parsed values: client codes and captions are compared inside readDrop and not returned. Empty
   * when the drop has more files than the input budget allows (too-many-files). */
  files: FileResult[];
  /** Every problem: the files' own, then the set's. Sorted by file, record. */
  problems: Problem[];
  /** Present only when there are no problems. */
  statement?: Statement;
}

type Reports = { [K in ParsedReport["kind"]]?: Extract<ParsedReport, { kind: K }>["data"] };

export type DropText = string | { refused: "file-too-large" | "invalid-utf8" | "file-unreadable" };

const at = (kind: ReportKind, s: Source) => ({ file: s.file, report: kind, record: s.record, line: s.line });

/** Reads a drop of file texts, in the order they were dropped. Within the input budget (limits.ts):
 * more than 12 files are refused before any is read; each file over the per-file limits is refused
 * before it's read; and a second file of a kind, recognised from its first records, is refused
 * without reading the rest of it. */
export function readDrop(texts: readonly DropText[], selectedKinds?: readonly (ReportKind | undefined)[]): Drop {
  if (texts.length > LIMITS.files) return { files: [], problems: [problem("too-many-files")] };
  const setProblems: Problem[] = [];
  const reports: Reports = {};
  const position: Partial<Record<ReportKind, number>> = {};
  /** As-of dates, from refused files too (see ParsedFile.asOf). */
  const asOfDates: Partial<Record<ReportKind, LocalDate>> = {};
  const parsed = texts.map((text, i): ParsedFile => {
    const file = i + 1;
    if (typeof text !== "string") return { file, problems: [problem(text.refused, { file })] };
    const over = limitProblem(text, file);
    if (over) return { file, problems: [over] };
    const sniffed = selectedKinds ? undefined : sniffKind(text, file);
    if (sniffed !== undefined && position[sniffed] !== undefined) {
      setProblems.push(problem("duplicate-kind", { file, report: sniffed }));
      return { file, kind: sniffed, problems: [] };
    }
    const f = parseReport(text, file);
    const kind = selectedKinds?.[i];
    if (kind !== undefined && f.kind === undefined) f.kind = kind;
    if (f.kind) {
      position[f.kind] = file;
      if (f.asOf !== undefined) asOfDates[f.kind] = f.asOf;
      if (f.report) (reports as Record<string, unknown>)[f.kind] = f.report.data;
    }
    return f;
  });
  const files: FileResult[] = parsed.map(({ file, kind, problems }) => (kind === undefined ? { file, problems } : { file, kind, problems }));
  const problems: Problem[] = [...files.flatMap((f) => f.problems), ...setProblems];
  const kinds = (k: ReportKind) => position[k] !== undefined;
  if (!kinds("transactionStatement")) problems.push(problem("missing-transaction-statement"));
  if (!kinds("bankBook")) problems.push(problem("missing-bank-book"));
  if (!kinds("openLots")) problems.push(problem("missing-open-lots"));

  const ts = reports.transactionStatement;
  const bb = reports.bankBook;
  const ol = reports.openLots;
  const cgl = reports.capitalGainLoss;
  const pa = reports.portfolioAppraisal;
  const cr = reports.capitalRegister;
  if (ts && !kinds("capitalGainLoss") && ts.trades.some((t) => t.side === "SELL")) problems.push(problem("missing-capital-gain-loss"));

  // C2: periods and as-of dates against the Transaction Statement's (or the Bank Book's).
  const period = ts ? { from: ts.from, to: ts.to } : bb ? { from: bb.from, to: bb.to } : cr ? { from: cr.from, to: cr.to } : undefined;
  if (period) {
    const reference = REPORT_NAMES[ts ? "transactionStatement" : bb ? "bankBook" : "capitalRegister"];
    const day = (d: LocalDate) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
    const dates = ({ from, to }: typeof period) => `${day(from)}–${day(to)}`;
    const range = (kind: ReportKind, p: { from: LocalDate; to: LocalDate } | undefined) => {
      if (p && (p.from !== period.from || p.to !== period.to)) problems.push(problem("period-differs", { file: position[kind], report: kind }, `${REPORT_NAMES[kind]} covers ${dates(p)}; the ${reference} covers ${dates(period)}.`));
    };
    range("bankBook", bb);
    range("capitalRegister", cr);
    const asOf = (kind: ReportKind, d: LocalDate | undefined) => {
      if (d !== undefined && d !== period.to) problems.push(problem("as-of-differs", { file: position[kind], report: kind }, `${REPORT_NAMES[kind]} is as of ${day(d)}; the ${reference} ends ${day(period.to)}.`));
    };
    // Also for a file refused for its own rows: an Open Lots as of the wrong day refuses the lots
    // bought after it (buy-date-after-as-of), and the wrong day is still named.
    asOf("openLots", asOfDates.openLots);
    asOf("portfolioAppraisal", asOfDates.portfolioAppraisal);
  }

  // C2: one client code in every file that prints one. Reported against the first file that has one.
  const codes = (Object.keys(reports) as ReportKind[])
    .map((k) => ({ kind: k, file: position[k]!, code: reports[k]!.clientCode }))
    .sort((a, b) => a.file - b.file);
  for (const c of codes.slice(1)) {
    if (c.code !== codes[0].code) problems.push(problem("client-code-differs", { file: c.file, report: c.kind }));
  }

  // C2: trade and ledger dates (only meaningful once the periods agree).
  if (ts) {
    for (const t of ts.trades) {
      const where = at("transactionStatement", t.source);
      if (t.tradeDate < ts.from || t.tradeDate > ts.to) problems.push(problem("trade-date-outside", where));
      if (t.settlementDate < t.tradeDate) problems.push(problem("settlement-before-trade", where));
      else if (t.settled !== t.settlementDate <= ts.to) problems.push(problem("wrong-section", where));
    }
  }
  if (bb) {
    for (const row of bb.ledger) {
      const where = at("bankBook", row.source);
      if (row.setDate < bb.from || row.setDate > bb.to) problems.push(problem("set-date-outside", where));
      if (row.tranDate > row.setDate) problems.push(problem("tran-after-set", where));
    }
  }

  // Spec §5: ISIN by normalised name, from Open Lots and Capital Gain/Loss.
  const isinByName = new Map<string, string>();
  const named: { name: string; isin: string; where: ReturnType<typeof at> }[] = [
    ...(ol?.lots ?? []).map((l) => ({ name: l.name, isin: l.isin, where: at("openLots", l.source) })),
    ...(cgl?.rows ?? []).map((g) => ({ name: g.name, isin: g.isin, where: at("capitalGainLoss", g.source) })),
  ];
  const conflicted = new Set<string>();
  for (const n of named) {
    const known = isinByName.get(n.name);
    if (known === undefined) isinByName.set(n.name, n.isin);
    else if (known !== n.isin && !conflicted.has(n.name)) {
      conflicted.add(n.name);
      problems.push(problem("name-two-isins", n.where));
    }
  }
  // Only once every dropped Open Lots and Capital Gain/Loss file has parsed, so a problem in one of
  // them isn't reported a second time as missing ISINs.
  if (ts && (ol || cgl) && (!kinds("openLots") || ol) && (!kinds("capitalGainLoss") || cgl)) {
    const reported = new Set<string>();
    for (const t of ts.trades) {
      if (!isinByName.has(t.name) && !reported.has(t.name)) {
        reported.add(t.name);
        problems.push(problem("name-without-isin", at("transactionStatement", t.source)));
      }
    }
  }

  problems.sort((a, b) => (a.file ?? Infinity) - (b.file ?? Infinity) || (a.record ?? 0) - (b.record ?? 0));
  if (problems.length || !ts || !bb || !ol || !period) return { files, problems };

  const statement: Statement = {
    period,
    clientCode: ts.clientCode,
    trades: ts.trades,
    ledger: bb.ledger,
    footers: bb.footers,
    sources: { ...bb.sources },
    openLots: ol.lots,
    openLotTotals: ol.totals,
    realised: cgl?.rows ?? [],
    isinByName,
    files: position,
  };
  if (bb.openingBalance !== undefined) statement.openingBalance = bb.openingBalance;
  if (pa) {
    statement.appraisal = { cash: pa.cash, recPayable: pa.recPayable };
    statement.sources.appraisalCash = pa.cashSource;
    if (pa.recPayableSource) statement.sources.appraisalRecPayable = pa.recPayableSource;
  }
  if (cr) {
    statement.capitalFlows = cr.flows;
    if (cr.openingSource) statement.sources.capitalOpening = cr.openingSource;
  }
  return { files, problems, statement };
}
