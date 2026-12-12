// The analysis off the page's thread (spec §2; step 8): each job (reading a drop's files, or
// analysing and checking it) runs in a worker of its own, started for it and ended when it settles.
// Cancelling a job (its AbortSignal: the user's Cancel or the page unmounting) ends its worker at once,
// wherever the work is, even inside a pairing's long augmenting search, and the job rejects with
// `Cancelled`. Values cross by structured clone and are made whole again (revive.ts).
//
// A worker that can't start (its constructor throws, or it fails before it has the job: a WebView
// whose policy refuses it, say) leaves the job to this thread, as tests run it: slower to refuse a
// pathological drop, but every drop still reads. A worker that fails after it had the job, or whose
// job throws, rejects with `AnalysisFailed`, a fixed text (the error's own could quote a value).

import { type AnalyseInput, type Analysed, type Compute, type ComputeStage, analyseAndCheck, parseTexts } from "./compute.ts";
import { readSelection, type Selection } from "./selection.ts";
import { revive } from "./revive.ts";
import type { WorkerReply, WorkerRequest } from "./worker-core.ts";
import type { Drop } from "../wealthspectrum/index.ts";
import { type Clock, realClock } from "../host/port.ts";

const WORKER_DEADLINE_MS = 5 * 60_000;

/** The part of a Worker the client uses. */
export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { preventDefault?: () => void }) => void) | null;
  /** A reply that couldn't be copied across (a structured clone that failed on arrival). */
  onmessageerror?: ((event: unknown) => void) | null;
}

/** The job was cancelled: the user's Cancel or the page unmounting. Nothing it would have returned is used. */
export class Cancelled extends Error {
  constructor() {
    super("The check was cancelled.");
    this.name = "Cancelled";
  }
}

/** The worker stopped, or the job failed, after it started: a fixed text. */
export class AnalysisFailed extends Error {
  constructor() {
    super("The add-on couldn't finish reading these files. Press Check again.");
    this.name = "AnalysisFailed";
  }
}

export interface WorkerComputeOptions {
  /** Cancels every job of this compute: each ends its worker and rejects with `Cancelled`. */
  signal?: AbortSignal;
  /** Each job's stage as it reaches it ("start" first). */
  onStage?: (stage: ComputeStage) => void;
  sleep?: Clock["sleep"];
}

let nextId = 0;

/**
 * Runs a job in this thread, after letting the page paint its stage. Cancelling can only end it
 * before it starts: once it runs, it runs to the end in one task (nothing it calls aborts), and
 * its result is the job's.
 */
async function inline<T>(run: (stage: (s: ComputeStage) => void) => T | Promise<T>, signal: AbortSignal | undefined, onStage: (s: ComputeStage) => void): Promise<T> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (signal?.aborted) throw new Cancelled();
  onStage("start");
  return run(onStage);
}

export function workerCompute(spawn: () => WorkerLike, options: WorkerComputeOptions = {}): Compute & { select(files: (Blob | undefined)[]): Promise<Selection> } {
  const { signal, sleep = realClock.sleep } = options;
  const onStage = options.onStage ?? (() => {});
  function job<T>(request: (id: number) => WorkerRequest, local: (stage: (s: ComputeStage) => void) => T | Promise<T>): Promise<T> {
    if (signal?.aborted) return Promise.reject(new Cancelled());
    let worker: WorkerLike;
    try {
      worker = spawn();
    } catch {
      return inline(local, signal, onStage);
    }
    const id = ++nextId;
    return new Promise<T>((resolve, reject) => {
      let started = false;
      let settled = false;
      const deadline = new AbortController();
      const end = () => {
        settled = true;
        deadline.abort();
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        worker.terminate();
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        // (Equivalent mutant, step 8 sweep L7: end() removes this listener, so an abort after the
        // job settles never reaches it; the guard states the rule all the same.)
        if (settled) return;
        end();
        reject(new Cancelled());
      };
      signal?.addEventListener("abort", abort);
      void sleep(WORKER_DEADLINE_MS, deadline.signal).then(() => {
        if (settled) return;
        end();
        reject(new AnalysisFailed());
      });
      worker.onmessage = ({ data }) => {
        const reply = data as WorkerReply;
        if (settled || typeof reply !== "object" || reply === null || reply.id !== id) return;
        if ("stage" in reply) {
          started = true;
          onStage(reply.stage);
        } else if ("result" in reply) {
          end();
          // A result that can't be made whole is a failed job, never one left pending.
          try {
            resolve(revive(reply.result) as T);
          } catch {
            reject(new AnalysisFailed());
          }
        } else {
          end();
          reject(new AnalysisFailed());
        }
      };
      worker.onmessageerror = () => {
        if (settled) return;
        end();
        reject(new AnalysisFailed());
      };
      worker.onerror = (event) => {
        event.preventDefault?.();
        if (settled) return;
        end();
        // A worker that never had the job couldn't start: the job runs here instead.
        if (!started) inline(local, signal, onStage).then(resolve, reject);
        else reject(new AnalysisFailed());
      };
      try {
        worker.postMessage(request(id));
      } catch {
        end();
        reject(new AnalysisFailed());
      }
    });
  }
  return {
    select: (files) => job<Selection>((id) => ({ id, kind: "selection", files }), (stage) => {
      stage("read");
      return readSelection(files, signal);
    }),
    parse: (texts) => job<Drop>((id) => ({ id, kind: "parse", texts: [...texts] }), (stage) => parseTexts(texts, stage)),
    analyse: (input: AnalyseInput) => job<Analysed>((id) => ({ id, kind: "analyse", input }), (stage) => analyseAndCheck(input, stage)),
  };
}
