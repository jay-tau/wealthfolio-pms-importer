// The add-on's analysis worker, started from Vite's inline bundle of worker.ts: a classic Worker from
// a blob URL, which Wealthfolio 3.13.1's add-on frame allows (its CSP's script-src has `blob:`, and
// worker-src falls back to it), and which Chromium starts in an opaque-origin frame (a module
// Worker from a blob URL it doesn't). Kept apart from worker-client.ts so that tests in Node never
// import Vite's `?worker` module.
//
// Vite's wrapper revokes the blob URL once the worker starts (its script does) or on an error; a
// worker ended before it starts (a job cancelled at once) would keep it. So the URLs the wrapper makes
// are noted as it makes them, and revoked when the worker ends (a second revoke does nothing), or at
// once when no worker could be made (the blob URL refused and the wrapper's data: URL fallback too).

import AnalysisWorker from "./worker.ts?worker&inline";
import type { WorkerLike } from "./worker-client.ts";

export function spawnAnalysisWorker(): WorkerLike {
  const made: string[] = [];
  const create = URL.createObjectURL;
  // Synchronous, and put back at once: nothing else runs while the wrapper makes its worker.
  URL.createObjectURL = (blob: Blob | MediaSource) => {
    const url = create.call(URL, blob);
    made.push(url);
    return url;
  };
  let worker: WorkerLike;
  try {
    worker = new AnalysisWorker() as unknown as WorkerLike;
  } catch (e) {
    // No worker to end (its blob URL and its fallback both refused): the URLs made go now.
    for (const url of made.splice(0)) URL.revokeObjectURL(url);
    throw e;
  } finally {
    URL.createObjectURL = create;
  }
  const terminate = worker.terminate.bind(worker);
  worker.terminate = () => {
    terminate();
    for (const url of made.splice(0)) URL.revokeObjectURL(url);
  };
  return worker;
}
