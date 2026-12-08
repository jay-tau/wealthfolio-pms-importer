// The add-on's analysis worker, started from Vite's inline bundle of worker.ts: a classic Worker from
// a blob URL, which Wealthfolio 3.13.1's add-on frame allows (its CSP's script-src has `blob:`, and
// worker-src falls back to it), and which Chromium starts in an opaque-origin frame (a module
// Worker from a blob URL it doesn't). Kept apart from worker-client.ts so that tests in Node never
// import Vite's `?worker` module.

import AnalysisWorker from "./worker.ts?worker&inline";
import type { WorkerLike } from "./worker-client.ts";

export const spawnAnalysisWorker = (): WorkerLike => new AnalysisWorker() as unknown as WorkerLike;
