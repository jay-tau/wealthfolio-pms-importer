// The analysis worker's side of its messages (worker.ts runs it in the Worker; tests call it
// directly). One job per worker: the client starts a worker for each, and cancelling one ends its
// worker (worker-client.ts). Replies carry positions and fixed text only, as everything the core
// returns does (spec §10): a thrown error's own text is never sent, since it could quote a value.

import { type AnalyseInput, type Analysed, type ComputeStage, analyseAndCheck, parseTexts } from "./compute.ts";
import { revive } from "./revive.ts";
import type { Drop, DropText } from "../wealthspectrum/index.ts";

import { readSelection, type Selection } from "./selection.ts";

export type WorkerRequest =
  | { id: number; kind: "parse"; texts: DropText[] }
  | { id: number; kind: "selection"; files: (Blob | undefined)[] }
  | { id: number; kind: "analyse"; input: AnalyseInput };

export type WorkerReply =
  /** Where the job is; "start" comes first, as soon as the worker has the job. */
  | { id: number; stage: ComputeStage }
  | { id: number; result: Drop | Analysed | Selection }
  /** The job threw: a fixed reply, never the error's text. */
  | { id: number; failed: true };

/** Runs one job, posting its stages and then its result (or `failed`). */
export function handleRequest(request: WorkerRequest, post: (reply: WorkerReply) => void): void {
  const { id } = request;
  post({ id, stage: "start" });
  const stage = (s: ComputeStage) => post({ id, stage: s });
  if (request.kind === "selection") {
    stage("read");
    void readSelection(request.files).then(
      (result) => post({ id, result }),
      () => post({ id, failed: true }),
    );
    return;
  }
  let result: Drop | Analysed;
  try {
    result = request.kind === "parse" ? parseTexts(request.texts, stage) : analyseAndCheck(revive(request.input), stage);
  } catch {
    post({ id, failed: true });
    return;
  }
  post({ id, result });
}
