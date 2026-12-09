// The analysis worker's entry (a classic Worker the add-on starts from a blob URL: spawn.ts). It
// imports the parser and the core only: no host, SDK or React code runs here.

import { type WorkerReply, type WorkerRequest, handleRequest } from "./worker-core.ts";

const scope = self as unknown as { onmessage: ((e: { data: WorkerRequest }) => void) | null; postMessage(m: WorkerReply): void };
scope.onmessage = (e) => handleRequest(e.data, (reply) => scope.postMessage(reply));
