// The analysis off the page's thread (step 8): values that cross to and from the worker come back
// whole, the worker's replies carry fixed text only, and the client cancels, falls back and fails as
// worker-client.ts says. The worker here runs in this process: each message crosses by
// structuredClone, as postMessage copies it. Made-up fixtures only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { inlineCompute } from "../src/analysis/compute.ts";
import { revive } from "../src/analysis/revive.ts";
import { type WorkerReply, type WorkerRequest, handleRequest } from "../src/analysis/worker-core.ts";
import { AnalysisFailed, Cancelled, type WorkerLike, workerCompute } from "../src/analysis/worker-client.ts";
import { Fraction } from "../src/core/fraction.ts";
import { canonical, evaluateDrop } from "../src/host/index.ts";
import { Decimal, readDrop } from "../src/wealthspectrum/index.ts";
import { answerFirstRun, read, statementOf, world } from "./support/host-world.ts";

const S01 = ["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((f) => `s01-inception/${f}.csv`);

test("revive: Decimals and Fractions come back from a structured clone whole, in place, shared references and Maps included", () => {
  const d = Decimal.parse("-12.345");
  const f = Fraction.from(Decimal.parse("1.5")).div(Fraction.from(Decimal.parse("3")));
  const shared = { d };
  const value = { a: shared, b: shared, list: [d, f, null, undefined, 3n], map: new Map([["k", { f }]]), set: new Set([d]), plain: { coefficient: 1n, scale: -1 } };
  const back = revive(structuredClone(value));
  assert.ok(back.a.d instanceof Decimal && back.list[1] instanceof Fraction && back.map.get("k")!.f instanceof Fraction && [...back.set][0] instanceof Decimal);
  assert.equal(back.a, back.b, "a shared reference stays shared");
  assert.equal(back.a.d.add(Decimal.parse("0.345")).toString(), "-12");
  assert.equal(back.list[1].toString(), f.toString());
  assert.equal(Object.getPrototypeOf(back.plain), Object.prototype, "a negative scale isn't a Decimal's");
  assert.equal(canonical(back), canonical(value));
});

test("revive: only a Decimal's or a Fraction's exact shape is revived; Map keys, Sets, cycles and null-prototype objects are walked", { timeout: 10_000 }, () => {
  // Shapes that aren't a Decimal's or a Fraction's stay plain.
  const lookalikes = revive(structuredClone({
    extra: { coefficient: 1n, scale: 0, more: 1 }, numeric: { coefficient: 1, scale: 0 }, zeroDen: { num: 1n, den: 0n }, swapped: { scale: 0, coefficient: 1n },
  }));
  for (const [k, v] of Object.entries(lookalikes)) assert.equal(Object.getPrototypeOf(v), Object.prototype, k);
  // A Decimal only a Map key or a Set holds is revived too.
  const key = structuredClone(Decimal.parse("1.5"));
  const inSet = structuredClone(Decimal.parse("2.5"));
  const holder = revive({ map: new Map([[key, "x"]]), set: new Set([inSet]) });
  assert.ok([...holder.map.keys()][0] instanceof Decimal && [...holder.set][0] instanceof Decimal);
  // A cycle ends: each object is visited once.
  const a: Record<string, unknown> = { d: structuredClone(Decimal.parse("3")) };
  a.self = a;
  assert.ok((revive(a).d as unknown) instanceof Decimal);
  // A null-prototype object is walked as a plain one.
  const bare = Object.assign(Object.create(null) as Record<string, unknown>, { coefficient: 7n, scale: 1 });
  assert.ok((revive({ bare }).bare as unknown) instanceof Decimal);
});

/** A worker in this process: each message crosses by structuredClone, each reply on a later task. */
class LocalWorker implements WorkerLike {
  onmessage: WorkerLike["onmessage"] = null;
  onerror: WorkerLike["onerror"] = null;
  terminated = false;
  readonly mode: "ok" | "no-start" | "crash" | "hang";
  constructor(mode: "ok" | "no-start" | "crash" | "hang" = "ok") {
    this.mode = mode;
  }
  postMessage(message: unknown): void {
    const request = structuredClone(message) as WorkerRequest;
    setTimeout(() => {
      if (this.terminated) return;
      if (this.mode === "no-start") return this.onerror?.({ preventDefault: () => {} });
      const post = (reply: WorkerReply) => {
        if (!this.terminated) this.onmessage?.({ data: structuredClone(reply) });
      };
      if (this.mode === "hang" || this.mode === "crash") {
        post({ id: request.id, stage: "start" });
        if (this.mode === "crash") setTimeout(() => !this.terminated && this.onerror?.({ preventDefault: () => {} }), 0);
        return;
      }
      handleRequest(request, post);
    }, 0);
  }
  terminate(): void {
    this.terminated = true;
  }
}

test("the worker's replies: its stages, then the result; a job that throws gives a fixed failure, never its error's text", () => {
  const replies: WorkerReply[] = [];
  handleRequest({ id: 7, kind: "parse", texts: S01.map(read) }, (r) => replies.push(r));
  assert.deepEqual(replies.slice(0, 2), [{ id: 7, stage: "start" }, { id: 7, stage: "read" }]);
  assert.ok("result" in replies[2] && (replies[2].result as { statement?: unknown }).statement);
  const failed: WorkerReply[] = [];
  handleRequest({ id: 8, kind: "analyse", input: null as never }, (r) => failed.push(r));
  assert.deepEqual(failed.at(-1), { id: 8, failed: true });
  assert.ok(failed.every((r) => !("result" in r)) && JSON.stringify(failed).length < 200, "stages and a fixed failure only");
});

test("worker compute: a drop read and evaluated through the worker is the one read and evaluated in this thread, digest and all", async () => {
  const stages: string[] = [];
  const workers: LocalWorker[] = [];
  const compute = workerCompute(() => {
    const w = new LocalWorker();
    workers.push(w);
    return w;
  }, { onStage: (s) => stages.push(s) });
  const drop = await compute.parse(S01.map(read));
  assert.equal(canonical(drop), canonical(readDrop(S01.map(read))));
  assert.ok(drop.statement!.trades[0].quantity instanceof Decimal);
  const w = world();
  const statement = statementOf(S01);
  const accountId = await answerFirstRun(w, statement);
  const viaWorker = await evaluateDrop({ ...w.deps, compute }, accountId, drop.statement!);
  const inline = await evaluateDrop({ ...w.deps, compute: inlineCompute }, accountId, statement);
  assert.equal(viaWorker.digest, inline.digest);
  assert.equal(viaWorker.importable, true);
  assert.deepEqual(stages, ["start", "read", "start", "analyse", "check"]);
  assert.ok(workers.length === 2 && workers.every((x) => x.terminated), "a worker per job, each ended when it settles");
});

test("worker compute: file preflight refusals keep their original positions", async () => {
  const compute = workerCompute(() => new LocalWorker());
  const drop = await compute.parse([{ refused: "file-too-large" }, { refused: "invalid-utf8" }]);
  assert.equal(drop.statement, undefined);
  assert.deepEqual(drop.files.map((file) => file.problems.map(({ code, file }) => [code, file])), [
    [["file-too-large", 1]], [["invalid-utf8", 2]],
  ]);
  assert.match(drop.problems[1].message, /File 2 isn't valid UTF-8/);
});

test("worker compute: cancelling ends the job's worker at once and rejects; a cancelled compute starts nothing more", { timeout: 10_000 }, async () => {
  const controller = new AbortController();
  const workers: LocalWorker[] = [];
  const compute = workerCompute(() => {
    const w = new LocalWorker("hang");
    workers.push(w);
    return w;
  }, { signal: controller.signal });
  const job = compute.parse(["x"]);
  await new Promise((r) => setTimeout(r, 5));
  controller.abort();
  await assert.rejects(job, Cancelled);
  assert.equal(workers[0].terminated, true);
  await assert.rejects(compute.parse(["x"]), Cancelled);
  assert.equal(workers.length, 1, "no worker for a job cancelled before it starts");
});

test("worker compute: a job with no reply fails at the deadline and terminates its worker", { timeout: 1_000 }, async () => {
  const worker = new LocalWorker();
  worker.postMessage = () => {};
  let expire!: () => void;
  let timer: AbortSignal | undefined;
  const compute = workerCompute(() => worker, {
    sleep: (ms, signal) => {
      assert.equal(ms, 300_000);
      timer = signal;
      return new Promise<void>((resolve) => { expire = resolve; });
    },
  });
  const job = compute.parse(["x"]);
  const failed = assert.rejects(job, AnalysisFailed);
  assert.equal(worker.terminated, false);
  expire();
  await failed;
  assert.equal(worker.terminated, true);
  assert.equal(worker.onmessage, null);
  assert.equal(timer?.aborted, true);
});

test("worker compute: a worker that can't start leaves the job to this thread; one that fails once it has the job, or can't take it, fails it", { timeout: 10_000 }, async () => {
  // The constructor throws (a policy that refuses workers): inline.
  const thrown = workerCompute(() => {
    throw new Error("refused");
  });
  assert.ok((await thrown.parse(S01.map(read))).statement);
  // It errors before it has the job (a script that never loaded): inline.
  const noStart = new LocalWorker("no-start");
  assert.ok((await workerCompute(() => noStart).parse(S01.map(read))).statement);
  assert.equal(noStart.terminated, true);
  // It errors after it had the job (out of memory, say): a fixed failure.
  const crash = new LocalWorker("crash");
  await assert.rejects(workerCompute(() => crash).parse(["x"]), AnalysisFailed);
  assert.equal(crash.terminated, true);
  // A message it can't take (a value no structured clone copies): a fixed failure.
  const clone: WorkerLike = { onmessage: null, onerror: null, terminate() {}, postMessage: () => structuredClone(() => {}) };
  await assert.rejects(workerCompute(() => clone).parse(["x"]), AnalysisFailed);
  // A reply that can't be copied across (messageerror), or a result that can't be made whole: a
  // fixed failure, never a job left pending.
  const unreadable: WorkerLike & { onmessageerror?: ((e: unknown) => void) | null } = {
    onmessage: null, onerror: null, onmessageerror: null, terminate() {},
    postMessage() {
      setTimeout(() => this.onmessageerror?.({}), 0);
    },
  };
  await assert.rejects(workerCompute(() => unreadable).parse(["x"]), AnalysisFailed);
  const broken: WorkerLike = {
    onmessage: null, onerror: null, terminate() {},
    postMessage(m: unknown) {
      const { id } = m as { id: number };
      const result = Object.defineProperty({}, "boom", { enumerable: true, get: () => { throw new Error("x"); } });
      setTimeout(() => this.onmessage?.({ data: { id, result } }), 0);
    },
  };
  await assert.rejects(workerCompute(() => broken).parse(["x"]), AnalysisFailed);
  // A reply for another job is ignored.
  const stray = new LocalWorker();
  const original = stray.postMessage.bind(stray);
  stray.postMessage = (m) => {
    setTimeout(() => stray.onmessage?.({ data: { id: -1, failed: true } }), 0);
    original(m);
  };
  assert.ok((await workerCompute(() => stray).parse(S01.map(read))).statement);
});

test("worker selects the newest kind at capacity and keeps overflow removable", async () => {
  const bank = read(S01[1]);
  const candidates = [new Blob([bank]), ...Array.from({ length: 11 }, (_, i) => new Blob([`fake,${i}`]))];
  const worker = workerCompute(() => new LocalWorker());
  const corrected = new Blob([bank + "\r"]);
  const selection = await worker.select([...candidates, corrected]);
  assert.deepEqual(selection.replacements, [0]);
  assert.deepEqual(selection.files[0], { index: 12, kind: "bankBook" });
  assert.equal(selection.files.length, 12);
  assert.equal(selection.drop.files[0].kind, "bankBook");
  assert.equal(selection.drop.files[0].file, 1);
  assert.ok(selection.drop.files[0].problems.some(({ file }) => file === 1));

  const overflow = await worker.select([...candidates, corrected, new Blob(["fake,overflow"])]);
  assert.deepEqual(overflow.files[12], { index: 13, kind: undefined });
  assert.deepEqual(overflow.drop.problems.map(({ code }) => code), ["too-many-files"]);
});

test("an aborted final inline candidate cannot return a selection", async () => {
  const { readSelection } = await import("../src/analysis/selection.ts");
  const controller = new AbortController();
  const file = new Blob(["example"]);
  const bytes = await file.arrayBuffer();
  let release!: () => void;
  file.arrayBuffer = () => new Promise((resolve) => { release = () => resolve(bytes); });
  const result = readSelection([file], controller.signal);
  controller.abort();
  release();
  await assert.rejects(result, { name: "AbortError" });
});
