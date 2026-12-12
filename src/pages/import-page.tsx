// The add-on's page (spec §8): drop the reports, answer the first-run questions, read the check
// screen, import. Each drop is a job of its own: reading its files and checking it run in the analysis
// worker (src/analysis), with their stage, the seconds they've taken, and Cancel; a new drop cancels
// the running one, whose results are then never shown. Everything asynchronous is bound to the drop
// it started for: a check, an import's outcome, a cleared asset or a Settings change lands only while
// that drop is still the one shown, and a new drop voids the old one's evaluation. The page's writes
// (an import, a Settings action, a clear) take turns, each holding the turn to its end: an import
// until its outcome is set, a Settings action until the panel is read again and the drop's re-check
// has started, a clear until it says so. While one runs, nothing else that writes can be pressed and
// nothing can be dropped, so no drop is replaced under a write. A Settings change checks the drop
// again unless its check was cancelled (until Check again or a new drop) or it was imported. The page
// shows positions, counts and fixed text only (components/check-screen/view.ts).

import { Button } from "@wealthfolio/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Compute, type ComputeStage, inlineCompute } from "../analysis/compute.ts";
import { AnalysisFailed, Cancelled, type WorkerLike, workerCompute } from "../analysis/worker-client.ts";
import { problemReport } from "../core/index.ts";
import { sha256Bytes } from "../core/sha256.ts";
import {
  type Evaluation, type HostDeps, type ImportOutcome, type ImportStage, HostError, clearDeletedAsset, evaluateDrop, importDrop, periodGateReport,
} from "../host/index.ts";
import { LIMITS } from "../wealthspectrum/limits.ts";
import { selectReport } from "../wealthspectrum/selection.ts";
import { readReport } from "../wealthspectrum/detect.ts";
import { REPORT_NAMES } from "../wealthspectrum/problems.ts";
import type { Drop, DropText } from "../wealthspectrum/index.ts";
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
 * one). Preflight refusals go to the parser in the file's original position.
 */
async function readFile(file: File, signal: AbortSignal) {
  if (file.size > LIMITS.bytes) {
    // Chain fixed-size chunks so deduplication does not allocate the whole oversized file.
    let hash: Uint8Array = new Uint8Array(32);
    for (let offset = 0; offset < file.size; offset += LIMITS.bytes) {
      signal.throwIfAborted();
      const chunk = new Uint8Array(await file.slice(offset, offset + LIMITS.bytes).arrayBuffer());
      const block = new Uint8Array(hash.length + chunk.length);
      block.set(hash);
      block.set(chunk, hash.length);
      hash = sha256Bytes(block);
    }
    return { digest: `${file.size}:${hash.join(",")}`, text: { refused: "file-too-large" } as DropText, kind: undefined };
  }
  const bytes = await file.arrayBuffer();
  const digest = sha256Bytes(new Uint8Array(bytes)).join(",");
  let text: DropText;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    text = { refused: "invalid-utf8" };
  }
  return { digest, text, kind: typeof text === "string" ? readReport(text, 1).kind : undefined };
}

type SelectedFile = Awaited<ReturnType<typeof readFile>>;

type Entry = SelectedFile | { digest: string; overflow: File; kind: undefined };

type Busy = { kind: "reading" | "checking"; stage: ComputeStage | "host"; since: number };

const STAGE_TEXT: Record<Busy["stage"], string> = {
  host: TEXT.readingWealthfolio, start: TEXT.analysing, read: TEXT.reading, analyse: TEXT.analysing, check: TEXT.checking,
};

/** The drop on screen: every asynchronous result lands only while its drop is still this one. */
interface Shown {
  id: number;
  drop?: Drop;
  /** The account the first run settled, once it has. */
  accountId?: string;
  /** Its check was cancelled: nothing checks it again until Check again (or a new drop). */
  cancelled?: boolean;
  /** It was imported: its outcome stays; a Settings change doesn't check it again. */
  imported?: boolean;
}

/** What went wrong with the last read or check, and how to try again. */
type Problem = { text: string; retry: "read" | "check"; importError?: true };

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
  const [problem, setProblem] = useState<Problem | undefined>(undefined);
  const [importing, setImporting] = useState<ImportStage | undefined>(undefined);
  const [outcome, setOutcome] = useState<ImportOutcome | undefined>(undefined);
  const [clearText, setClearText] = useState<string | undefined>(undefined);
  const [refresh, setRefresh] = useState(0);
  /** A Settings action is writing: Import waits for it (and Settings for an import). */
  const [settingsBusy, setSettingsBusy] = useState(false);
  /** A deleted asset is being cleared from its listing (a write, offered by its refusal). */
  const [clearing, setClearing] = useState(false);
  const [, setTick] = useState(0);
  /** The running job, reading a drop's files or checking it: a new drop or Cancel aborts it, and only its own results land. */
  const job = useRef<{ id: number; kind: "read" | "check"; controller: AbortController } | undefined>(undefined);
  const jobs = useRef(0);
  const shown = useRef<Shown>({ id: 0 });
  const drops = useRef(0);
  const unreadable = useRef(new WeakMap<File, string>());
  const failures = useRef(0);
  const selected = useRef<Entry[]>([]);

  const [replacement, setReplacement] = useState("");
  /** Who is writing now, set synchronously: Import, Settings' actions and Clear take turns. */
  const writing = useRef<"import" | "settings" | "clear" | "first-run" | undefined>(undefined);

  const newJob = (kind: "read" | "check") => {
    job.current?.controller.abort();
    const next = { id: ++jobs.current, kind, controller: new AbortController() };
    job.current = next;
    return next;
  };
  const current = (id: number) => job.current?.id === id;
  const compute = useCallback((signal: AbortSignal | undefined, onStage: (s: ComputeStage) => void): Compute => {
    if (!spawn) return inlineCompute;
    return workerCompute(spawn, { ...(signal ? { signal } : {}), onStage, sleep: deps.clock.sleep });
  }, [spawn, deps.clock]);

  // The seconds a job has taken, redrawn each second (and with them the hold's time left).
  useEffect(() => {
    if (!busy && !evaluation?.blockers.some((b) => b.code === "import-pending")) return;
    const timer = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(timer);
  }, [busy, evaluation]);

  // The page goes: its job ends with it (its worker too), and nothing it started lands.
  useEffect(() => () => {
    job.current?.controller.abort();
    shown.current = { id: -1 };
  }, []);

  /** Checks the shown drop against Wealthfolio (evaluateDrop), its analysis in the worker. */
  const check = useCallback(async (dropId: number) => {
    const s = shown.current;
    if (s.id !== dropId || !s.drop?.statement || s.accountId === undefined) return;
    const statement = s.drop.statement;
    const mine = newJob("check");
    const live = () => current(mine.id) && shown.current.id === dropId;
    setEvaluation(undefined);
    setOutcome(undefined);
    setProblem(undefined);
    setNotice(undefined);
    setClearText(undefined);
    setBusy({ kind: "checking", stage: "host", since: Date.now() });
    const onStage = (stage: ComputeStage) => live() && setBusy((b) => (b ? { ...b, stage } : b));
    const worker = compute(mine.controller.signal, onStage);
    const tracked: Compute = {
      parse: worker.parse,
      analyse: async (input) => {
        try {
          return await worker.analyse(input);
        } finally {
          if (live()) setBusy((b) => (b ? { ...b, stage: "host" } : b));
        }
      },
    };
    try {
      const e = await evaluateDrop({ ...deps, compute: tracked }, s.accountId, statement);
      if (!live()) return;
      setEvaluation(e);
      // What Settings lists may have changed (the first run's answers, another tab's): it reads again.
      setRefresh((r) => r + 1);
    } catch (e) {
      if (!live() || e instanceof Cancelled) return;
      setProblem(e instanceof AnalysisFailed ? { text: e.message, retry: "check" } : { text: errorText(e), retry: "read" });
    } finally {
      if (live()) {
        job.current = undefined;
        setBusy(undefined);
      }
    }
  }, [deps, compute]);

  /** The shown drop checked again at the user's word (Check again): never another drop. */
  const checkAgain = () => {
    if (shown.current.id !== shownId || job.current || writing.current !== undefined) return;
    shown.current.cancelled = false;
    if (shown.current.drop?.statement) void check(shown.current.id);
    else void onFiles([]);
  };
  /**
   * The shown drop checked again after a Settings change: not once its check was cancelled (until the
   * user asks), and not once it was imported (its outcome stays).
   */
  const recheckAfterSettings = () => {
    const s = shown.current;
    if (s.id !== shownId) return;
    if (!s.cancelled && !s.imported) void check(s.id);
  };

  const onFiles = useCallback(async (files: File[], remove?: string) => {
    // Nothing is dropped while one of the page's writes runs (the drop zone is off too).
    if (job.current || writing.current !== undefined) {
      if (files.length) setNotice("Wait until the current operation finishes before adding files.");
      return;
    }
    selected.current = selected.current.filter(({ digest }) => digest !== remove);
    const mine = newJob("read");
    const dropId = ++drops.current;
    // From here the old drop's evaluation, outcome and follow-ups are void.
    shown.current = { id: dropId };
    setDrop(undefined);
    setAccountId(undefined);
    setEvaluation(undefined);
    setOutcome(undefined);
    setNotice(undefined);
    setProblem(undefined);
    setClearText(undefined);
    setBusy({ kind: "reading", stage: "read", since: Date.now() });
    const live = () => current(mine.id) && shown.current.id === dropId;
    try {
      const next = selected.current.filter((entry): entry is SelectedFile => !("overflow" in entry));
      const queue = [...selected.current.flatMap((entry) => "overflow" in entry ? [entry.overflow] : []), ...files];
      const overflow: Entry[] = [];
      const replaced: string[] = [];
      for (const file of queue) {
        const id = unreadable.current.get(file) ?? `file:${++failures.current}`;
        unreadable.current.set(file, id);
        if (next.length >= LIMITS.files) {
          if (!overflow.some((entry) => entry.digest === id)) overflow.push({ digest: id, overflow: file, kind: undefined });
          continue;
        }
        let incoming: SelectedFile;
        try {
          incoming = await readFile(file, mine.controller.signal);
        } catch {
          incoming = { digest: id, text: { refused: "file-unreadable" }, kind: undefined };
        }
        if (!live()) return;
        const position = selectReport(next, incoming);
        if (position && incoming.kind) replaced.push(`Replaced the ${REPORT_NAMES[incoming.kind]} (file ${position}).`);
      }
      selected.current = [...next, ...overflow];
      setReplacement(replaced.join(" "));
      if (!next.length && !overflow.length) return;
      const read = await compute(mine.controller.signal, (stage) => live() && setBusy((b) => (b ? { ...b, stage } : b))).parse(overflow.length ? Array<string>(LIMITS.files + 1).fill("") : next.map(({ text }) => text));
      if (!live()) return;
      shown.current = { id: dropId, drop: read };
      setDrop(read);
    } catch (e) {
      if (!live() || e instanceof Cancelled) return;
      setProblem({ text: e instanceof AnalysisFailed ? e.message : errorText(e), retry: "check" });
    } finally {
      if (live()) {
        job.current = undefined;
        setBusy(undefined);
      }
    }
  }, [compute]);

  const clearFiles = () => {
    if (job.current || writing.current !== undefined) return;
    selected.current = [];
    void onFiles([]);
  };

  const cancel = () => {
    const kind = job.current?.kind;
    job.current?.controller.abort();
    job.current = undefined;
    // Whatever the cancelled job already set and React hasn't shown yet goes with it: a check's
    // verdict or problem, and a read's drop (so nothing it read starts a first run or a check).
    setEvaluation(undefined);
    setProblem(undefined);
    if (kind === "read") {
      // (Equivalent mutant, step 8 sweep round 5 L4: with the drop's state gone, nothing reads the
      // ref's drop: a check needs the account the first run settles, and the first run never mounts.
      // The ref is the drop shown, so it goes too.)
      shown.current = { id: shown.current.id };
      setDrop(undefined);
      setAccountId(undefined);
    }
    shown.current.cancelled = true;
    setBusy(undefined);
    setNotice(TEXT.cancelled);
  };

  const onImport = async (dropId: number) => {
    if (shown.current.id !== dropId) return;
    if (!evaluation || !evaluation.importable || job.current || writing.current !== undefined) return;
    writing.current = "import";
    setImporting("rerun");
    setNotice(undefined);
    try {
      const o = await importDrop({ ...deps, compute: compute(undefined, () => {}) }, evaluation, setImporting);
      // (Equivalent mutant, step 8 sweep round 4: no drop can replace this one while the import
      // holds the turn, the drop zone being off; the guard states the rule all the same.)
      if (shown.current.id !== dropId) return;
      if (o.kind === "changed" || o.kind === "refused") {
        setEvaluation(o.evaluation);
        setNotice(o.kind === "changed" ? TEXT.changed : TEXT.refusedOnRerun);
      } else {
        if (o.kind === "imported") {
          selected.current = [];
          shown.current = { id: ++drops.current, imported: true };
          setReplacement("");
          setDrop(undefined);
          setAccountId(undefined);
          setEvaluation(undefined);
          setClearText(undefined);
        }
        setOutcome(o);
      }
    } catch (e) {
      if (shown.current.id === dropId) {
        setEvaluation(undefined);
        setProblem({ text: errorText(e), retry: "read", importError: true });
      }
    } finally {
      writing.current = undefined;
      setImporting(undefined);
      setRefresh((r) => r + 1);
    }
  };

  const onClearAsset = async (dropId: number, security: number) => {
    if (shown.current.id !== dropId) return;
    if (!evaluation || job.current || writing.current !== undefined) return;
    writing.current = "clear";
    setClearing(true);
    try {
      const r = await clearDeletedAsset(deps.host, deps.locks, evaluation.isins[security]);
      if (shown.current.id === dropId) setClearText(r.ok ? TEXT.cleared : TEXT.notCleared);
    } catch (e) {
      if (shown.current.id === dropId) setClearText(errorText(e));
    } finally {
      writing.current = undefined;
      setClearing(false);
    }
  };

  const statement = drop?.statement;
  // C2's period gate: a drop outside the dates the add-on handles is refused here, before the first
  // run reads anything from Wealthfolio (the salt included).
  const periodReport = useMemo(() => (statement ? periodGateReport(statement) : undefined), [statement]);
  const parserReport = useMemo(() => (drop && !drop.statement ? problemReport(drop.problems) : undefined), [drop]);
  const left = evaluation ? holdLeft(evaluation, deps) : undefined;
  const recovery = evaluation?.analysis?.batch.kind === "recovery";
  // The Import button shows with every check screen (disabled unless the drop is importable), and
  // goes once the import has an outcome.
  const showImport = (parserReport !== undefined || periodReport !== undefined || evaluation !== undefined) && outcome === undefined;
  const importable = evaluation?.importable === true;
  const shownId = shown.current.id;
  // One of the page's writes is running (an import, a Settings action, a clear): the others wait.
  const [firstRunBusy, setFirstRunBusy] = useState(false);
  const writingNow = firstRunBusy || importing !== undefined || settingsBusy || clearing;
  const filesDisabled = writingNow || busy !== undefined;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 p-6" data-drop-id={shownId} data-writing={writingNow ? "" : undefined}>
      <h1 className="text-2xl font-semibold">{TEXT.title}</h1>
      <DropZone disabled={filesDisabled} onFiles={(f) => void onFiles(f)} />
      <ReportChecklist drop={drop} />
      {replacement && <p role="status">{replacement}</p>}
      {selected.current.length > 0 && (
        <ul aria-label="Selected files">
          {selected.current.map(({ digest, kind }, index) => (
            <li key={digest}>
              File {index + 1}: {kind ? REPORT_NAMES[kind] : "not recognised"}{" "}
              <Button type="button" variant="outline" disabled={filesDisabled}
                aria-label={`Remove file ${index + 1}`} onClick={() => void onFiles([], digest)}>×</Button>
            </li>
          ))}
        </ul>
      )}
      {selected.current.length > 0 && (
        <div><Button type="button" variant="outline" disabled={filesDisabled} onClick={clearFiles}>Clear all</Button></div>
      )}
      {busy && (
        <div role="status" aria-busy="true" className="flex items-center gap-3 text-sm">
          <span>{STAGE_TEXT[busy.stage]}</span>
          <span className="text-muted-foreground" data-elapsed>{TEXT.elapsed(Math.floor((Date.now() - busy.since) / 1000))}</span>
          <Button type="button" variant="outline" onClick={cancel}>{TEXT.cancel}</Button>
        </div>
      )}
      {notice && <p role="status" className="text-sm" data-rerun-notice={notice === TEXT.changed || notice === TEXT.refusedOnRerun ? "" : undefined}>{notice}</p>}
      {notice === TEXT.cancelled && selected.current.length > 0 && (
        <div><Button type="button" variant="outline" disabled={filesDisabled} onClick={checkAgain}>{TEXT.checkAgain}</Button></div>
      )}
      {problem && (
        <div role="alert" data-import-error={problem.importError ? "" : undefined} className="flex flex-col gap-2 text-sm text-destructive">
          <p>{problem.text}</p>
          {statement && accountId !== undefined && !busy && (
            <div><Button type="button" variant="outline" disabled={filesDisabled} onClick={checkAgain}>{problem.retry === "read" ? TEXT.readAgain : TEXT.checkAgain}</Button></div>
          )}
        </div>
      )}
      {parserReport && <CheckScreen report={parserReport} />}
      {periodReport && <CheckScreen report={periodReport} reason="period" />}
      {statement && !periodReport && accountId === undefined && (
        <FirstRunQuestions deps={deps} statement={statement} onBusy={(b) => {
          if (b && (shown.current.id !== shownId || job.current || writing.current !== undefined)) return false;
          if (b || writing.current === "first-run") writing.current = b ? "first-run" : undefined;
          setFirstRunBusy(b);
          return true;
        }} onDone={(id) => {
          // Only the first run of the drop still shown settles its account.
          if (shown.current.id !== shownId || shown.current.drop?.statement !== statement) return;
          shown.current.accountId = id;
          setAccountId(id);
          void check(shownId);
        }} />
      )}
      {evaluation && <CheckScreen report={evaluation.report} evaluation={evaluation} onClearAsset={(s) => void onClearAsset(shownId, s)} writing={writingNow} />}
      {clearText && <p role="status" className="text-sm">{clearText}</p>}
      {evaluation && left !== undefined && (
        <div className="flex flex-col gap-2 text-sm" data-hold>
          <p className="font-medium">{TEXT.heldTitle}</p>
          <p>{left > 0 ? TEXT.heldLeft(duration(left)) : TEXT.heldOver}</p>
          <div><Button type="button" variant="outline" disabled={writingNow || busy !== undefined} onClick={checkAgain}>{TEXT.checkAgain}</Button></div>
        </div>
      )}
      {showImport && (
        <div className="flex flex-col gap-2">
          <div>
            <Button type="button" data-import disabled={!importable || busy !== undefined || writingNow} onClick={() => void onImport(shownId)}>
              {recovery ? TEXT.finishButton : TEXT.importButton}
            </Button>
          </div>
          {!importable && <p className="text-sm text-muted-foreground">{TEXT.importDisabled}</p>}
        </div>
      )}
      {importing && (
        <p role="status" aria-busy="true" data-stage={importing} className="text-sm">{IMPORT_STAGES[importing]}…</p>
      )}
      {outcome && <Outcome outcome={outcome} onCheckAgain={checkAgain} writing={filesDisabled} />}
      <SettingsPanel
        deps={deps}
        disabled={firstRunBusy || importing !== undefined || clearing}
        refresh={refresh}
        dropId={shownId}
        onBusy={(b) => {
          // Settings' writes and Import take turns: whichever starts first holds the other off.
          // (Equivalent mutant, step 8 sweep round 3 R8: Settings is disabled while an import or a
          // clear holds the turn, so none of its actions can ask then; the guard states the rule.)
          if (b && (shown.current.id !== shownId || job.current || writing.current !== undefined)) return false;
          if (b || writing.current === "settings") writing.current = b ? "settings" : undefined;
          setSettingsBusy(b);
          return true;
        }}
        onChanged={recheckAfterSettings}
      />
    </div>
  );
}

function Outcome({ outcome, onCheckAgain, writing }: { outcome: ImportOutcome; onCheckAgain: () => void; writing: boolean }) {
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
      <div><Button type="button" variant="outline" disabled={writing} onClick={onCheckAgain}>{outcome.batchOpen === "unknown" ? TEXT.readAgain : TEXT.checkAgain}</Button></div>
    </div>
  );
}
