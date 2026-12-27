// The add-on's page (spec §8): drop the reports, answer the first-run questions, read the check
// screen, import. Each drop is a job of its own: reading its files and checking it run in the analysis
// worker (src/analysis), with their stage, the seconds they've taken, and Cancel. File controls wait
// for the running operation. Everything asynchronous is bound to the drop
// it started for: a check, an import's outcome, a cleared asset or a Settings change lands only while
// that drop is still the one shown, and a new drop voids the old one's evaluation. The page's writes
// hold the turn through the write, any targeted read-back, any first-run reconciliation, the Settings
// refresh and any automatic check, in that order. Cancel ends the check and releases its turn.
// File controls and competing writes stay disabled while the turn is held. The page
// also holds the same turn during initial first-run state reads and cached re-ranking. The first-run
// lookup and reconciliation can be cancelled. The page waits up to 30 seconds for targeted read-back
// after a save. Provider searches run outside
// that lookup turn. The page shows positions, counts and fixed text only (components/check-screen/view.ts).

import { readWithinDeadline } from "../host/read-deadline.ts";
import { Button } from "@wealthfolio/ui";
import { CircleCheck } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type Compute, type ComputeStage, inlineCompute } from "../analysis/compute.ts";
import { AnalysisFailed, Cancelled, type WorkerLike, workerCompute } from "../analysis/worker-client.ts";
import { problemReport } from "../core/index.ts";
import { sha256Bytes } from "../core/sha256.ts";
import {
  type Evaluation, type HostDeps, type ImportOutcome, type ImportStage, HostError, clearDeletedAsset, evaluateDrop, importDrop, periodGateReport, readListing,
} from "../host/index.ts";
import { LIMITS } from "../wealthspectrum/limits.ts";
import { readBytes, readSelection } from "../analysis/selection.ts";
import type { ReportKind } from "../wealthspectrum/problems.ts";
import { REPORT_NAMES } from "../wealthspectrum/problems.ts";
import type { Drop } from "../wealthspectrum/index.ts";
import { FirstRunQuestions } from "../components/first-run/index.ts";
import { CheckScreen, type Folded } from "../components/check-screen/check-screen.tsx";
import { DropZone, ReportChecklist } from "../components/check-screen/drop-zone.tsx";
import { SettingsPanel, type SettingsRefresh } from "../components/check-screen/settings-panel.tsx";
import { TEXT } from "../components/check-screen/texts.ts";
import { ImportProgress, type Progress, progressSaid } from "../components/check-screen/import-progress.tsx";
import { usePlaceBelow, useStepInView } from "../components/step-in-view.ts";
import { duration, holdLeft, screenSaid } from "../components/check-screen/view.ts";

/** A fixed text for an error: a host error's own, or a fixed sentence (never a thrown value's text). */
const errorText = (e: unknown) => (e instanceof HostError ? e.message : "Wealthfolio couldn't be reached. Try again.");

async function digestFile(file: File, signal: AbortSignal): Promise<string> {
  const chunkSize = 64 * 1024;
  let hash: Uint8Array = new Uint8Array(32);
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    signal.throwIfAborted();
    const chunk = new Uint8Array(await readBytes(file.slice(offset, offset + chunkSize), signal));
    signal.throwIfAborted();
    const block = new Uint8Array(hash.length + chunk.length);
    block.set(hash);
    block.set(chunk, hash.length);
    hash = sha256Bytes(block);
  }
  return `${file.size}:${hash.join(",")}`;
}

type Entry = { digest: string; file?: File; kind?: ReportKind | undefined };
type Busy = {
  kind: "reading" | "checking"; stage: ComputeStage | "host"; since: number; listingChanged?: boolean;
  /** The height the step had, kept while a change in Settings has the files checked again: what the user looks at below stays where it is. */
  height?: number;
};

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
type Problem = { text: string; retry: "read" | "check" | "selection"; importError?: true; };

export function ImportPage({ deps, spawn, onCheckStart }: {
  onCheckStart?: (owner: string | undefined) => void;
  deps: HostDeps;
  /** Starts an analysis worker; without one, the work runs in this frame. */
  spawn?: () => WorkerLike;
}) {
  /** Where the page's step shows: a check, the questions, an import. */
  const step = useRef<HTMLDivElement>(null);
  const keepBelow = usePlaceBelow(step);
  const [drop, setDrop] = useState<Drop | undefined>(undefined);
  const [accountId, setAccountId] = useState<string | undefined>(undefined);
  const [evaluation, setEvaluation] = useState<Evaluation | undefined>(undefined);
  const [busy, setBusy] = useState<Busy | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [problem, setProblem] = useState<Problem | undefined>(undefined);
  /** An import holds the page's turn, until Settings is read again after it. */
  const [importing, setImporting] = useState(false);
  /** The import itself, while it runs. */
  const [progress, setProgress] = useState<Progress | undefined>(undefined);
  const [outcome, setOutcome] = useState<{ value: ImportOutcome; dropId: number; took: number } | undefined>(undefined);
  const [clearText, setClearText] = useState<string | undefined>(undefined);
  /** A Settings action is writing: Import waits for it (and Settings for an import). */
  const [settingsBusy, setSettingsBusy] = useState(false);
  /** A deleted asset is being cleared from its listing (a write, offered by its refusal). */
  const [clearing, setClearing] = useState(false);
  const [, setTick] = useState(0);
  /** The running job, reading a drop's files or checking it: Cancel aborts it, and only its own results land. */
  const job = useRef<{ id: number; controller: AbortController } | undefined>(undefined);
  const jobs = useRef(0);
  const shown = useRef<Shown>({ id: 0 });
  const drops = useRef(0);
  const unreadable = useRef(new WeakMap<File, string>());
  const failures = useRef(0);
  const selected = useRef<Entry[]>([]);
  const [shownFiles, setShownFiles] = useState<Entry[]>([]);

  const [replacement, setReplacement] = useState("");
  /** Who is writing now, set synchronously: Import, Settings' actions and Clear take turns. */
  const writing = useRef<"import" | "settings" | "clear" | "first-run" | undefined>(undefined);

  const refreshSettings = useRef<SettingsRefresh | undefined>(undefined);
  const reloadQuestions = useRef<(() => Promise<string | undefined>) | undefined>(undefined);
  const claimTurn = useCallback((owner: NonNullable<typeof writing.current>) => {
    if (writing.current || job.current) return false;
    writing.current = owner;
    refreshSettings.current?.abort();
    return true;
  }, []);

  const newJob = () => {
    job.current?.controller.abort();
    const next = { id: ++jobs.current, controller: new AbortController() };
    job.current = next;
    return next;
  };
  const current = (id: number) => job.current?.id === id;
  const compute = useCallback((signal: AbortSignal | undefined, onStage: (s: ComputeStage) => void) => {
    if (!spawn) return { ...inlineCompute, select: (files: (Blob | undefined)[]) => readSelection(files, signal) };
    return workerCompute(spawn, { ...(signal ? { signal } : {}), onStage, sleep: deps.clock.sleep });
  }, [spawn, deps.clock]);

  // The seconds a job or an import has taken, and a hold's time left, redrawn each second while there is one.
  const left = evaluation ? holdLeft(evaluation, deps) : undefined;
  const ticking = busy !== undefined || progress !== undefined || (left ?? 0) > 0;
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  // The page goes: its job ends with it (its worker too), and nothing it started lands.
  useLayoutEffect(() => () => {
    job.current?.controller.abort();
    shown.current = { id: -1 };
  }, []);

  /** Checks the shown drop against Wealthfolio (evaluateDrop), its analysis in the worker. */
  const check = useCallback(async (dropId: number, listingChanged = false, inTurn = false) => {
    if (writing.current && !inTurn) return;
    const s = shown.current;
    if (s.id !== dropId || !s.drop?.statement || s.accountId === undefined) return;
    onCheckStart?.(writing.current);
    const statement = s.drop.statement;
    const mine = newJob();
    const live = () => current(mine.id) && shown.current.id === dropId && !mine.controller.signal.aborted;
    const height = writing.current === "settings" ? step.current?.offsetHeight : undefined;
    setEvaluation(undefined);
    setOutcome(undefined);
    setProblem(undefined);
    setNotice(undefined);
    setOverFileCap(false);
    setClearText(undefined);
    setBusy({ kind: "checking", stage: "host", since: Date.now(), listingChanged, height });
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
      const signal = mine.controller.signal;
      const evaluation = evaluateDrop({ ...deps, compute: tracked }, s.accountId, statement, signal);
      let stop!: () => void;
      const cancelled = new Promise<undefined>((resolve) => { stop = () => resolve(undefined); });
      signal.addEventListener("abort", stop, { once: true });
      const e = await Promise.race([evaluation, cancelled]).finally(() => signal.removeEventListener("abort", stop));
      if (!e) return;
      if (!live()) return;
      if (height !== undefined) keepBelow();
      setEvaluation(e);
    } catch (e) {
      if (!live() || e instanceof Cancelled) return;
      if (height !== undefined) keepBelow();
      setProblem(e instanceof AnalysisFailed ? { text: e.message, retry: "check" } : { text: errorText(e), retry: "read" });
    } finally {
      if (current(mine.id)) {
        job.current = undefined;
        setBusy(undefined);
      }
    }
  }, [deps, compute, onCheckStart, keepBelow]);

  /** The shown drop checked again at the user's word (Check again): never another drop. */
  const checkAgain = () => {
    if (shown.current.id !== shownId || job.current || writing.current !== undefined) return;
    shown.current.cancelled = false;
    follow();
    if (shown.current.drop?.statement) void check(shown.current.id);
    else void onFiles([]);
  };
  /**
   * The shown drop checked again after a Settings change: not once its check was cancelled (until the
   * user asks), and not once it was imported (its outcome stays).
   */
  const finishTurn = useCallback(async (dropId: number, options: { reconcile?: boolean; refresh?: boolean; recheck?: boolean; listingChanged?: boolean; account?: string }) => {
    const live = () => shown.current.id === dropId;
    try {
      if (!live()) return;
      const account = options.reconcile ? await reloadQuestions.current?.() : options.account;
      if (!live()) return;
      if (options.refresh) await refreshSettings.current?.read();
      if (!live()) return;
      if (account) {
        shown.current.accountId = account;
        // The questions themselves settled it (a Settings change that does leaves the user there).
        if (options.account) followIfSeen();
        setAccountId(account);
      }
      if ((account || options.recheck) && !shown.current.cancelled && !shown.current.imported) {
        await check(dropId, options.listingChanged, true);
      }
    } finally {
      writing.current = undefined;
    }
  }, [check]);

  const [overFileCap, setOverFileCap] = useState(false);
  /** Files were dropped while the page works: said until it's done. */
  const [dropRefused, setDropRefused] = useState(false);
  /** What the check screen folds away and the user opened, for the files shown. */
  const [opened, setOpened] = useState<ReadonlySet<Folded>>(new Set());
  const retrySelection = useRef<(() => void) | undefined>(undefined);
  const onFiles = useCallback(async function selectFiles(files: File[], remove?: string) {
    // Nothing is dropped while one of the page's writes runs (the drop zone is off too).
    if (job.current || writing.current !== undefined) {
      if (files.length) setDropRefused(true);
      return;
    }
    if (selected.current.length + files.length > LIMITS.listedFiles) {
      setOverFileCap(true);
      return;
    }
    setOverFileCap(false);
    retrySelection.current = () => void selectFiles(files, remove);
    setReplacement("");
    const mine = newJob();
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
    setOpened(new Set());
    setBusy({ kind: "reading", stage: "read", since: Date.now() });
    const live = () => current(mine.id) && shown.current.id === dropId && !mine.controller.signal.aborted;
    try {
      const next = new Map(selected.current.filter(({ digest }) => digest !== remove).map((entry) => [entry.digest, entry]));
      for (const file of files) {
        let entry: Entry;
        try {
          entry = { digest: file.size > LIMITS.bytes ? `file:${++failures.current}` : await digestFile(file, mine.controller.signal), file };
        } catch {
          if (!live()) return;
          const digest = unreadable.current.get(file) ?? `file:${++failures.current}`;
          unreadable.current.set(file, digest);
          entry = { digest };
        }
        if (!live()) return;
        if (!next.has(entry.digest)) next.set(entry.digest, entry);
      }
      const candidates = [...next.values()];
      if (!candidates.length) {
        selected.current = [];
        retrySelection.current = undefined;
        setShownFiles([]);
        return;
      }
      const result = await compute(mine.controller.signal, (stage) => live() && setBusy((b) => (b ? { ...b, stage } : b))).select(candidates.map(({ file }) => file));
      if (!live()) return;
      retrySelection.current = undefined;
      selected.current = result.files.map(({ index, kind }) => ({ ...candidates[index], kind }));
      setShownFiles(selected.current);
      setReplacement(result.replacements.map((index) => {
        const kind = result.files[index].kind!;
        return `Replaced the ${REPORT_NAMES[kind]} (file ${index + 1}).`;
      }).join(" "));
      const read = result.drop;
      shown.current = { id: dropId, drop: read };
      setDrop(read);
    } catch (e) {
      if (!live() || e instanceof Cancelled) return;
      setProblem({ text: e instanceof AnalysisFailed ? e.message : errorText(e), retry: "selection" });
    } finally {
      if (current(mine.id)) {
        job.current = undefined;
        setBusy(undefined);
        if (mine.controller.signal.aborted && shown.current.id === dropId) setNotice(selected.current.length ? TEXT.cancelled : "Stopped. No files are selected.");
      }
    }
  }, [compute]);

  const clearFiles = () => {
    if (job.current || writing.current !== undefined) return;
    selected.current = [];
    void onFiles([]);
  };

  const cancel = (kind: Busy["kind"], dropId: number) => {
    if (shown.current.id !== dropId) return;
    job.current?.controller.abort();
    if (kind !== "reading") job.current = undefined;
    // Whatever the cancelled job already set and React hasn't shown yet goes with it: a check's
    // verdict or problem, and a read's drop (so nothing it read starts a first run or a check).
    setEvaluation(undefined);
    setProblem(undefined);
    if (kind === "reading") {
      retrySelection.current = undefined;
      if (!job.current) selected.current = shownFiles;
      setShownFiles(shownFiles);
      setReplacement("");
      // (Equivalent mutant, step 8 sweep round 5 L4: with the drop's state gone, nothing reads the
      // ref's drop: a check needs the account the first run settles, and the first run never mounts.
      // The ref is the drop shown, so it goes too.)
      shown.current = { id: shown.current.id };
      setDrop(undefined);
      setAccountId(undefined);
    }
    shown.current.cancelled = true;
    if (kind === "reading" && job.current) return;
    setBusy(undefined);
    setNotice(selected.current.length ? TEXT.cancelled : "Stopped. No files are selected.");
  };

  const onImport = async (dropId: number) => {
    if (shown.current.id !== dropId) return;
    if (!evaluation?.importable || !claimTurn("import")) return;
    let followUpDropId = dropId;
    const since = deps.clock.monotonic();
    const waits = evaluation.analysis?.holdingsCheck === true;
    const sends = Boolean(evaluation.analysis?.toSend.length);
    let waited = false;
    const onStage = (stage: ImportStage) => {
      setProgress({ stage, since, stageSince: deps.clock.monotonic(), sends, waits, waited });
      if (stage === "wait") waited = true;
    };
    follow();
    setImporting(true);
    onStage("rerun");
    setOutcome(undefined);
    setNotice(undefined);
    setOverFileCap(false);
    try {
      const o = await importDrop({ ...deps, compute: compute(undefined, () => {}) }, evaluation, onStage);
      // (Equivalent mutant, step 8 sweep round 4: no drop can replace this one while the import
      // holds the turn, the drop zone being off; the guard states the rule all the same.)
      if (shown.current.id !== dropId) return;
      followIfSeen();
      if (o.kind === "changed" || o.kind === "refused") {
        setEvaluation(o.evaluation);
        setNotice(o.kind === "changed" ? TEXT.changed : TEXT.refusedOnRerun);
      } else {
        if (o.kind === "imported") {
          selected.current = [];
          setOverFileCap(false);
          setShownFiles([]);
          setReplacement("");
          // A successful import clears its own selection, but still owes Settings a refresh.
          followUpDropId = ++drops.current;
          shown.current = { id: followUpDropId, imported: true };
          setDrop(undefined);
          setAccountId(undefined);
          setEvaluation(undefined);
          setClearText(undefined);
        }
        setOutcome({ value: o, dropId, took: Math.floor((deps.clock.monotonic() - since) / 1000) });
      }
    } catch (e) {
      if (shown.current.id === dropId) {
        followIfSeen();
        setEvaluation(undefined);
        setProblem({ text: errorText(e), retry: "read", importError: true });
      }
    } finally {
      // The import has settled: its time stops here, not after the Settings read that follows.
      setProgress(undefined);
      await finishTurn(followUpDropId, { refresh: true });
      setImporting(false);
    }
  };

  const onClearAsset = async (dropId: number, security: number) => {
    if (shown.current.id !== dropId) return;
    if (!evaluation || !claimTurn("clear")) return;
    follow();
    setClearing(true);
    let recheck = false;
    const isin = evaluation.isins[security];
    const binding = evaluation.listings[isin];
    try {
      if (!binding?.assetId) return;
      const r = await clearDeletedAsset(deps.host, deps.locks, isin, binding);
      recheck = r.ok || r.reason === "changed";
      if (!recheck && shown.current.id === dropId) setClearText(TEXT.notCleared);
    } catch (e) {
      if (shown.current.id !== dropId) return;
      const result = await readWithinDeadline(deps.clock, readListing(deps.host, isin).then((listing) => ({ listing })));
      recheck = result !== undefined && result.listing?.assetId !== binding?.assetId;
      if (!result && shown.current.id === dropId) {
        setProblem({ text: TEXT.listingsReadFailed, retry: "read" });
      }
      if (!recheck && shown.current.id === dropId) setClearText(errorText(e));
    } finally {
      await finishTurn(dropId, { refresh: true, recheck });
      setClearing(false);
    }
  };

  const statement = drop?.statement;
  // C2's period gate: a drop outside the dates the add-on handles is refused here, before the first
  // run reads anything from Wealthfolio (the salt included).
  const periodReport = useMemo(() => (statement ? periodGateReport(statement) : undefined), [statement]);
  const parserReport = useMemo(() => (drop && !drop.statement ? problemReport(drop.problems) : undefined), [drop]);
  const recovery = evaluation?.analysis?.batch.kind === "recovery";
  const importable = evaluation?.importable === true;
  const shownId = shown.current.id;
  // One of the page's writes is running (an import, a Settings action, a clear): the others wait.
  const [firstRunBusy, setFirstRunBusy] = useState(false);
  const firstRunCurrent = useCallback(() => shown.current.id === shownId && !shown.current.cancelled, [shownId]);
  const firstRunTurn = useCallback((b: boolean, account?: string) => {
    if (b && (!firstRunCurrent() || !claimTurn("first-run"))) return false;
    if (b) setFirstRunBusy(true);
    else if (writing.current === "first-run") {
      void finishTurn(shownId, { refresh: true, account }).finally(() => setFirstRunBusy(false));
    }
    return true;
  }, [firstRunCurrent, claimTurn, finishTurn, shownId]);
  const writingNow = firstRunBusy || importing || settingsBusy || clearing;
  const filesDisabled = writingNow || busy !== undefined;
  useLayoutEffect(() => setDropRefused(false), [filesDisabled]);
  /** Why an import stopped at its own check of everything, with nothing imported. */
  const rerunNotice = notice === TEXT.changed || notice === TEXT.refusedOnRerun;
  const now = deps.clock.monotonic();
  /** What the check screen on the page reports. */
  const checked = evaluation?.report ?? parserReport ?? periodReport;
  const asking = statement !== undefined && !periodReport && accountId === undefined;
  /** The step the page is on. A check or an import that runs isn't where it rests: the next follows by itself. */
  const stage = busy ? "busy" : progress ? "import" : outcome ? "outcome" : checked ? "checked"
    : problem ? "problem" : asking ? "questions" : notice || clearText ? "notice" : "none";
  const { follow, followIfSeen } = useStepInView(step, stage, stage !== "busy" && stage !== "import");
  /** Beside every check screen's verdict, disabled unless the drop is importable. */
  const importButton = (
    <Button type="button" data-import disabled={!importable || busy !== undefined || writingNow} onClick={() => void onImport(shownId)}>
      {recovery ? TEXT.finishButton : TEXT.importButton}
    </Button>
  );

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 p-6" data-drop-id={shownId} data-writing={writingNow ? "" : undefined}>
      <h1 className="text-2xl font-semibold">{TEXT.title}</h1>
      <DropZone disabled={filesDisabled} onFiles={(f) => void onFiles(f)} />
      {overFileCap && <p role="status">Too many files. Remove some before adding more.</p>}
      {dropRefused && <p role="status" className="text-sm">{TEXT.dropDisabled}</p>}
      {shownFiles.length > 0 && (
        <ul aria-label="Selected files">
          {shownFiles.map(({ digest, kind }, index) => (
            <li key={digest}>
              File {index + 1}: {kind ? REPORT_NAMES[kind] : "not recognised"}{" "}
              <Button type="button" variant="outline" disabled={filesDisabled}
                aria-label={`Remove file ${index + 1}`} onClick={() => {
                  if (shown.current.id === shownId) void onFiles([], digest);
                }}>Remove</Button>
            </li>
          ))}
        </ul>
      )}
      {shownFiles.length > 0 && (
        <div><Button type="button" variant="outline" disabled={filesDisabled} onClick={() => {
          if (shown.current.id === shownId) clearFiles();
        }}>Clear all</Button></div>
      )}
      <ReportChecklist drop={drop} />
      {replacement && <p role="status">{replacement}</p>}
      {/* The step the page is on, all in one place: each follows the last there. Nothing in it, no gap for it. */}
      <div ref={step} data-page-step={stage} tabIndex={-1} className="flex flex-col gap-6 outline-none" style={stage === "none" ? { display: "contents" } : { scrollMarginTop: 16, minHeight: busy?.height }}>
        {busy && (
          <div role="status" aria-busy="true" className="flex items-center gap-3 text-sm">
            <span>{busy.listingChanged ? TEXT.listingRecheck : STAGE_TEXT[busy.stage]}</span>
            <span className="text-muted-foreground" data-elapsed>{TEXT.elapsed(Math.floor((Date.now() - busy.since) / 1000))}</span>
            <Button type="button" variant="outline" onClick={() => cancel(busy.kind, shownId)}>{TEXT.cancel}</Button>
          </div>
        )}
        {/* What stopped an import is said where its steps were (below). */}
        {notice && <p role={rerunNotice ? undefined : "status"} className="text-sm" data-rerun-notice={rerunNotice ? "" : undefined}>{notice}</p>}
        {notice === TEXT.cancelled && selected.current.length > 0 && (
          <div><Button type="button" variant="outline" disabled={filesDisabled} onClick={checkAgain}>{TEXT.checkAgain}</Button></div>
        )}
        {problem && (
          <div role="alert" data-import-error={problem.importError ? "" : undefined} className="flex flex-col gap-2 text-sm text-destructive">
            <p>{problem.text}</p>
            {(problem.retry === "selection" || (statement && accountId !== undefined)) && !busy && (
              <div><Button type="button" variant="outline" disabled={filesDisabled} onClick={() => {
                if (shown.current.id !== shownId || job.current || writing.current) return;
                if (problem.retry === "selection") {
                  follow();
                  retrySelection.current?.();
                }
                else checkAgain();
              }}>{problem.retry === "read" ? TEXT.readAgain : TEXT.checkAgain}</Button></div>
            )}
          </div>
        )}
        {progress && <ImportProgress progress={progress} now={now} />}
        {/* The check's verdict, the import's steps and its outcome, as a screen reader hears them. There before it has
            anything to say: one can miss a status that arrives with its text. */}
        <p role="status" data-import-said className="sr-only">
          {progress ? progressSaid(progress, now) : outcome?.value.kind === "imported" ? importedText(outcome.value, outcome.took).join(" ")
            : [rerunNotice ? notice : "", checked && !outcome ? screenSaid(checked, evaluation) : ""].filter(Boolean).join(" ")}
        </p>
        {outcome && <Outcome outcome={outcome.value} dropId={outcome.dropId} took={outcome.took} onCheckAgain={checkAgain} writing={filesDisabled} />}
        {parserReport && <CheckScreen report={parserReport} importButton={importButton} />}
        {periodReport && <CheckScreen report={periodReport} reason="period" importButton={importButton} />}
        {asking && (
          <FirstRunQuestions disabled={filesDisabled} key={shownId} registerReload={(reload) => { reloadQuestions.current = reload; }} deps={deps} statement={statement} isCurrent={firstRunCurrent} onBusy={firstRunTurn} onAnswer={follow} onDone={(id) => {
            // Only the first run of the drop still shown settles its account.
            if (shown.current.id !== shownId || shown.current.drop?.statement !== statement) return;
            const complete = () => {
              if (shown.current.id !== shownId) return;
              shown.current.accountId = id;
              followIfSeen();
              setAccountId(id);
              void check(shownId);
            };
            if (!writing.current) complete();
          }} />
        )}
        {/* It makes way for its import, and for how that failed: by then the import may have changed what it says. */}
        {evaluation && !progress && !outcome && <CheckScreen report={evaluation.report} evaluation={evaluation} importButton={importButton} opened={opened}
          onToggle={(name, open) => setOpened((before) => before.has(name) === open ? before : new Set(open ? [...before, name] : [...before].filter((n) => n !== name)))}
          onClearAsset={(s) => void onClearAsset(shownId, s)} writing={writingNow} />}
        {clearText && <p role="status" className="text-sm">{clearText}</p>}
        {evaluation && left !== undefined && (
          <div className="flex flex-col gap-2 text-sm" data-hold>
            <p className="font-medium">{TEXT.heldTitle}</p>
            <p>{left > 0 ? TEXT.heldLeft(duration(left)) : TEXT.heldOver}</p>
            <div><Button type="button" variant="outline" disabled={writingNow || busy !== undefined} onClick={checkAgain}>{TEXT.checkAgain}</Button></div>
          </div>
        )}
      </div>
      <SettingsPanel
        deps={deps}
        disabled={filesDisabled}
        writing={writingNow}
        registerRefresh={(refresh) => { refreshSettings.current = refresh; }}
        listingRechecking={busy?.listingChanged === true}
        dropId={shownId}
        isCurrent={() => shown.current.id === shownId}
        canOpen={() => shown.current.id === shownId && !job.current && !writing.current}
        onBusy={(b, listingChanged, startedOver) => {
          if (b && (shown.current.id !== shownId || !claimTurn("settings"))) return false;
          if (b) setSettingsBusy(true);
          else if (writing.current === "settings") {
            if (startedOver) {
              // The files shown were for what's now cleared: they go, as Clear all does.
              void finishTurn(shownId, { refresh: true }).finally(() => {
                setSettingsBusy(false);
                if (shown.current.id === shownId) clearFiles();
              });
              return true;
            }
            const reconcile = Boolean(statement && !periodReport && shown.current.accountId === undefined);
            void finishTurn(shownId, { reconcile, refresh: true, recheck: !reconcile && !periodReport, listingChanged }).finally(() => setSettingsBusy(false));
          }
          return true;
        }}
      />
    </div>
  );
}

/** A finished import's outcome: how many activities and how long, whether the holdings matched, and what comes next. */
const importedText = ({ sent, holdingsChecked }: Extract<ImportOutcome, { kind: "imported" }>, took: number) =>
  [TEXT.imported(sent, TEXT.elapsed(took)), ...(holdingsChecked ? [TEXT.holdingsMatched] : []), TEXT.importedNext];

function Outcome({ outcome, dropId, took, onCheckAgain, writing }: { outcome: ImportOutcome; dropId: number; /** Seconds since Import was pressed. */ took: number; onCheckAgain: () => void; writing: boolean }) {
  if (outcome.kind === "imported") {
    const [title, ...rest] = importedText(outcome, took);
    return (
      <div data-outcome="imported" data-outcome-drop-id={dropId} className="flex items-start gap-3 rounded-lg border bg-card p-4 text-sm">
        <span aria-hidden="true" className="flex h-5 shrink-0 items-center"><CircleCheck className="size-4 text-success" /></span>
        <div className="flex min-w-0 flex-col gap-1">
          <p className="font-semibold">{title}</p>
          {rest.map((text) => <p key={text} className={text === TEXT.importedNext ? "text-muted-foreground" : undefined}>{text}</p>)}
        </div>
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
