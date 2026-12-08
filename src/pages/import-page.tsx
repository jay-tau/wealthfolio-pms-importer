// The add-on's page (spec §8): drop the reports, answer the first-run questions, read the check
// screen, import. Each drop is a job of its own: reading its files and checking it run in the analysis
// worker (src/analysis), with their stage, the seconds they've taken, and Cancel; a new drop cancels
// the running one, whose results are then never shown. The import itself can't be cancelled (it holds
// the account's lock and writes), so while it runs nothing else can be dropped or pressed. The page
// shows positions, counts and fixed text only (components/check-screen/view.ts).

import { Button } from "@wealthfolio/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Compute, type ComputeStage, inlineCompute } from "../analysis/compute.ts";
import { Cancelled, type WorkerLike, workerCompute } from "../analysis/worker-client.ts";
import { problemReport } from "../core/index.ts";
import { type Evaluation, type HostDeps, type ImportOutcome, type ImportStage, HostError, clearDeletedAsset, evaluateDrop, importDrop } from "../host/index.ts";
import { LIMITS } from "../wealthspectrum/limits.ts";
import type { Drop } from "../wealthspectrum/index.ts";
import { FirstRunQuestions } from "../components/first-run/index.ts";
import { CheckScreen } from "../components/check-screen/check-screen.tsx";
import { DropZone, ReportChecklist } from "../components/check-screen/drop-zone.tsx";
import { SettingsPanel } from "../components/check-screen/settings-panel.tsx";
import { IMPORT_STAGES, TEXT } from "../components/check-screen/texts.ts";
import { duration, holdLeft } from "../components/check-screen/view.ts";

/** A fixed text for an error: a host error's own, or a fixed sentence (never a thrown value's text). */
const errorText = (e: unknown) => (e instanceof HostError ? e.message : "Wealthfolio couldn't be reached. Try again.");

/**
 * A dropped file's text, read as the portal's UTF-8 with any byte-order mark kept (the parser refuses
 * one). A file over the parser's byte limit is read only that far and a byte more, so the parser
 * refuses it for its size without the page holding all of it.
 */
async function fileText(file: File): Promise<string> {
  const bytes = await file.slice(0, LIMITS.bytes + 1).arrayBuffer();
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

type Busy = { kind: "reading" | "checking"; stage: ComputeStage | "host"; since: number };

const STAGE_TEXT: Record<Busy["stage"], string> = {
  host: TEXT.readingWealthfolio, start: TEXT.analysing, read: TEXT.reading, analyse: TEXT.analysing, check: TEXT.checking,
};

export function ImportPage({ deps, spawn }: {
  deps: HostDeps;
  /** Starts an analysis worker; without one, the work runs in this frame. */
  spawn?: () => WorkerLike;
}) {
  const [drop, setDrop] = useState<Drop | undefined>(undefined);
  const [accountId, setAccountId] = useState<string | undefined>(undefined);
  const [evaluation, setEvaluation] = useState<Evaluation | undefined>(undefined);
  const [busy, setBusy] = useState<Busy | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [importing, setImporting] = useState<ImportStage | undefined>(undefined);
  const [outcome, setOutcome] = useState<ImportOutcome | undefined>(undefined);
  const [clearText, setClearText] = useState<string | undefined>(undefined);
  const [refresh, setRefresh] = useState(0);
  const [, setTick] = useState(0);
  /** The running job: a new drop or Cancel aborts it, and only its own results land. */
  const job = useRef<{ id: number; controller: AbortController } | undefined>(undefined);
  const jobs = useRef(0);

  const newJob = () => {
    job.current?.controller.abort();
    const next = { id: ++jobs.current, controller: new AbortController() };
    job.current = next;
    return next;
  };
  const current = (id: number) => job.current?.id === id;
  const compute = useCallback((signal: AbortSignal | undefined, onStage: (s: ComputeStage) => void): Compute => {
    if (!spawn) return inlineCompute;
    return workerCompute(spawn, { ...(signal ? { signal } : {}), onStage });
  }, [spawn]);

  // The seconds a job has taken, redrawn each second (and with them the hold's time left).
  useEffect(() => {
    if (!busy && !evaluation?.blockers.some((b) => b.code === "import-pending")) return;
    const timer = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(timer);
  }, [busy, evaluation]);

  /** Checks the drop against Wealthfolio (evaluateDrop), its analysis in the worker. */
  const check = useCallback(async (statementDrop: Drop, account: string) => {
    const mine = newJob();
    setEvaluation(undefined);
    setOutcome(undefined);
    setProblem(undefined);
    setClearText(undefined);
    setBusy({ kind: "checking", stage: "host", since: Date.now() });
    const onStage = (stage: ComputeStage) => current(mine.id) && setBusy((b) => (b ? { ...b, stage } : b));
    const worker = compute(mine.controller.signal, onStage);
    const tracked: Compute = {
      parse: worker.parse,
      analyse: async (input) => {
        try {
          return await worker.analyse(input);
        } finally {
          if (current(mine.id)) setBusy((b) => (b ? { ...b, stage: "host" } : b));
        }
      },
    };
    try {
      const e = await evaluateDrop({ ...deps, compute: tracked }, account, statementDrop.statement!);
      if (!current(mine.id)) return;
      setEvaluation(e);
      // What Settings lists may have changed (the first run's answers, another tab's): it reads again.
      setRefresh((r) => r + 1);
    } catch (e) {
      if (!current(mine.id) || e instanceof Cancelled) return;
      setProblem(errorText(e));
    } finally {
      if (current(mine.id)) setBusy(undefined);
    }
  }, [deps, compute]);

  const onFiles = useCallback(async (files: File[]) => {
    if (importing) return;
    const mine = newJob();
    setDrop(undefined);
    setAccountId(undefined);
    setEvaluation(undefined);
    setOutcome(undefined);
    setNotice(undefined);
    setProblem(undefined);
    setClearText(undefined);
    setBusy({ kind: "reading", stage: "read", since: Date.now() });
    try {
      // More files than the parser takes aren't read at all: it refuses them by their count.
      const texts = files.length > LIMITS.files ? files.map(() => "") : await Promise.all(files.map(fileText));
      if (!current(mine.id)) return;
      const read = await compute(mine.controller.signal, (stage) => current(mine.id) && setBusy((b) => (b ? { ...b, stage } : b))).parse(texts);
      if (!current(mine.id)) return;
      setDrop(read);
    } catch (e) {
      if (!current(mine.id) || e instanceof Cancelled) return;
      setProblem(e instanceof Error && e.name === "AnalysisFailed" ? e.message : errorText(e));
    } finally {
      if (current(mine.id)) setBusy(undefined);
    }
  }, [importing, compute]);

  const cancel = () => {
    job.current?.controller.abort();
    job.current = undefined;
    setBusy(undefined);
    setNotice(TEXT.cancelled);
  };

  const checkAgain = () => {
    if (drop?.statement && accountId !== undefined) void check(drop, accountId);
  };

  const onImport = async () => {
    if (!evaluation || !evaluation.importable || importing) return;
    setImporting("rerun");
    setNotice(undefined);
    try {
      const o = await importDrop({ ...deps, compute: compute(undefined, () => {}) }, evaluation, setImporting);
      if (o.kind === "changed" || o.kind === "refused") {
        setEvaluation(o.evaluation);
        setNotice(o.kind === "changed" ? TEXT.changed : TEXT.refusedOnRerun);
      } else setOutcome(o);
    } finally {
      setImporting(undefined);
      setRefresh((r) => r + 1);
    }
  };

  const onClearAsset = async (security: number) => {
    if (!evaluation) return;
    try {
      const r = await clearDeletedAsset(deps.host, deps.locks, evaluation.isins[security]);
      setClearText(r.ok ? TEXT.cleared : TEXT.notCleared);
    } catch (e) {
      setClearText(errorText(e));
    }
  };

  const statement = drop?.statement;
  const parserReport = useMemo(() => (drop && !drop.statement ? problemReport(drop.problems) : undefined), [drop]);
  const left = evaluation ? holdLeft(evaluation, deps) : undefined;
  const recovery = evaluation?.analysis?.batch.kind === "recovery";
  // The Import button shows with every check screen (disabled unless the drop is importable), and
  // goes once the import has an outcome.
  const showImport = (parserReport !== undefined || evaluation !== undefined) && outcome === undefined;
  const importable = evaluation?.importable === true;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 p-6">
      <h1 className="text-2xl font-semibold">{TEXT.title}</h1>
      <DropZone disabled={importing !== undefined} onFiles={(f) => void onFiles(f)} />
      <ReportChecklist drop={drop} />
      {busy && (
        <div role="status" aria-busy="true" className="flex items-center gap-3 text-sm">
          <span>{STAGE_TEXT[busy.stage]}</span>
          <span className="text-muted-foreground" data-elapsed>{TEXT.elapsed(Math.floor((Date.now() - busy.since) / 1000))}</span>
          <Button type="button" variant="outline" onClick={cancel}>{TEXT.cancel}</Button>
        </div>
      )}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {notice === TEXT.cancelled && statement && accountId !== undefined && (
        <div><Button type="button" variant="outline" onClick={checkAgain}>{TEXT.checkAgain}</Button></div>
      )}
      {problem && (
        <div role="alert" className="flex flex-col gap-2 text-sm text-destructive">
          <p>{problem}</p>
          {statement && accountId !== undefined && !busy && (
            <div><Button type="button" variant="outline" onClick={checkAgain}>{TEXT.readAgain}</Button></div>
          )}
        </div>
      )}
      {parserReport && <CheckScreen report={parserReport} />}
      {statement && accountId === undefined && (
        <FirstRunQuestions deps={deps} statement={statement} onDone={(id) => {
          setAccountId(id);
          void check(drop!, id);
        }} />
      )}
      {evaluation && <CheckScreen report={evaluation.report} evaluation={evaluation} onClearAsset={(s) => void onClearAsset(s)} />}
      {clearText && <p role="status" className="text-sm">{clearText}</p>}
      {evaluation && left !== undefined && (
        <div className="flex flex-col gap-2 text-sm" data-hold>
          <p className="font-medium">{TEXT.heldTitle}</p>
          <p>{left > 0 ? TEXT.heldLeft(duration(left)) : TEXT.heldOver}</p>
          <div><Button type="button" variant="outline" disabled={importing !== undefined || busy !== undefined} onClick={checkAgain}>{TEXT.checkAgain}</Button></div>
        </div>
      )}
      {showImport && (
        <div className="flex flex-col gap-2">
          <div>
            <Button type="button" data-import disabled={!importable || importing !== undefined || busy !== undefined} onClick={() => void onImport()}>
              {recovery ? TEXT.finishButton : TEXT.importButton}
            </Button>
          </div>
          {!importable && <p className="text-sm text-muted-foreground">{TEXT.importDisabled}</p>}
        </div>
      )}
      {importing && (
        <p role="status" aria-busy="true" data-stage={importing} className="text-sm">{IMPORT_STAGES[importing]}…</p>
      )}
      {outcome && <Outcome outcome={outcome} onCheckAgain={checkAgain} />}
      <SettingsPanel deps={deps} disabled={importing !== undefined} refresh={refresh} onChanged={() => {
        if (evaluation && !importing) checkAgain();
      }} />
    </div>
  );
}

function Outcome({ outcome, onCheckAgain }: { outcome: ImportOutcome; onCheckAgain: () => void }) {
  if (outcome.kind === "imported") {
    return (
      <div role="status" data-outcome="imported" className="flex flex-col gap-1 text-sm">
        <p className="font-medium">{TEXT.imported(outcome.sent)}</p>
        {outcome.holdingsChecked && <p>{TEXT.holdingsMatched}</p>}
      </div>
    );
  }
  if (outcome.kind !== "failed") return null;
  return (
    <div role="alert" data-outcome="failed" data-error={outcome.error.code} data-batch-open={String(outcome.batchOpen)} className="flex flex-col gap-2 text-sm">
      <p className="font-medium text-destructive">{TEXT.failedTitle}</p>
      <p>{outcome.error.message}</p>
      <p>{outcome.batchOpen === true ? TEXT.batchOpen : outcome.batchOpen === false ? TEXT.batchClosed : TEXT.batchUnknown}</p>
      <div><Button type="button" variant="outline" onClick={onCheckAgain}>{outcome.batchOpen === "unknown" ? TEXT.readAgain : TEXT.checkAgain}</Button></div>
    </div>
  );
}
