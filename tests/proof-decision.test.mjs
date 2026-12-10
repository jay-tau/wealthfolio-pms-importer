import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CHECK_IDS } from "../src/core/index.ts";
import { compareDrop, phaseAPasses, phaseBPasses, proofExit } from "../spike/proof-decision.ts";
import { runProof } from "../spike/proof-worker.mjs";
import { captureConsole, finishConsoleAfterClose } from "../spike/realhost-runner.mjs";
import { reportConsoleMatches } from "../spike/proof-privacy.ts";
import { fixtureConsoleVerdict } from "./support/fixture-privacy.mjs";

const sentinel = "PRIVATE_SENTINEL";
const check = { checks: CHECK_IDS.map((check) => ({ check, status: "pass", refusals: [] })), refusals: [], hostRefusals: [] };
const expected = { ...check, drop: 1, importable: false, outcome: "refused", activities: {} };
const pass = { verdict: "PASS" };
const fail = { verdict: "FAIL" };

test("proof decisions require the expected outcome, every check, account section and a completed console scan", () => {
  const got = { outcome: "refused", check };
  assert.equal(compareDrop(expected, got, {}).verdict, "PASS");
  assert.equal(compareDrop(expected, { ...got, outcome: "failed" }, {}).field, "outcome");
  assert.equal(compareDrop(expected, { outcome: "refused" }, {}).field, "checks");
  assert.equal(compareDrop(expected, { ...got, check: { ...check, checks: check.checks.slice(1) } }, {}).field, "checks");
  assert.equal(compareDrop(expected, { ...got, check: { ...check, refusals: ["gap"] } }, {}).field, "refusals");
  assert.equal(compareDrop(expected, { ...got, check: { ...check, hostRefusals: ["listing-needed"] } }, {}).field, "hostRefusals");
  assert.equal(compareDrop(expected, got, { BUY: 1 }).field, "activities");
  assert.equal(phaseAPasses([expected]), true);
  assert.equal(phaseAPasses([{ ...expected, importable: true }]), false);
  assert.equal(phaseAPasses([]), false);
  const phase = { drops: [pass], comparisons: Array(6).fill(pass), consoleMatches: 0 };
  assert.equal(phaseBPasses(phase, 1, 1), true);
  for (const changes of [{ drops: [] }, { drops: [fail] }, { comparisons: [] },
    { comparisons: [...phase.comparisons.slice(1), fail] }, { consoleMatches: 1 }, { consoleMatches: null }]) {
    assert.equal(phaseBPasses({ ...phase, ...changes }, 1, 1), false);
  }
  assert.equal(proofExit("PASS", "PASS", true, false), 0);
  assert.equal(proofExit("PASS", "NOT RUN", true, true), 0);
  for (const args of [["FAIL", "PASS", true, false], ["PASS", "FAIL", true, false],
    ["PASS", "PASS", false, false], ["PASS", "NOT RUN", true, false]]) assert.equal(proofExit(...args), 1);
});

test("private console capture receives structured arguments and errors across the context", async () => {
  const context = new EventEmitter();
  const page = { context: () => context, frames: () => [] };
  const nested = { body: [sentinel] };
  const finish = captureConsole(page, true, true);
  context.emit("console", { text: () => "Object", type: () => "warning", page: () => page, location: () => ({ url: "blob:fixture" }),
    args: () => [{ evaluate: async (read) => read(nested) }] });
  context.emit("weberror", { page: () => null, error: () => new Error(sentinel), location: () => ({ url: "about:srcdoc" }) });
  const { messages } = await finish();
  assert.equal(messages.length, 2);
  assert.equal(messages[0].source, "add-on-frame");
  assert.equal(messages[0].level, "warning");
  assert.ok(messages[0].args.includes(sentinel));
  assert.equal(messages[1].text, sentinel);
  assert.equal(messages[1].level, "error");
  const failed = captureConsole(page, true, true);
  context.emit("console", { text: () => "Object", type: () => "warning", page: () => page, location: () => ({ url: "" }),
    args: () => [{ evaluate: async () => { throw new Error(sentinel); } }] });
  await assert.rejects(failed(), { message: "console-capture" });
});

test("default privacy scan sees values captured during the browser close", async (t) => {
  setDebugOff(t);
  const context = new EventEmitter();
  const page = { context: () => context };
  const finish = captureConsole(page, false, true);
  const cases = [
    ["nested", "NESTED_SENTINEL", () => consoleEntry("Object", { child: [{ identifier: "NESTED_SENTINEL" }] })],
    ["map", "MAP_VALUE_SENTINEL", () => consoleEntry("Map(1)", new Map([["identifier", "MAP_VALUE_SENTINEL"]]))],
    ["stack", "STACK_SENTINEL", () => {
      context.emit("weberror", { page: () => page, error: () => ({ message: "fixture error", stack: "at STACK_SENTINEL" }) });
    }],
    ["caption", "Account : OTHER_CODE     CAPTION_SENTINEL", () => consoleEntry("CAPTION_SENTINEL")],
    ["caption code", "Account : CODE_SENTINEL     OTHER_CAPTION", () => consoleEntry("CODE_SENTINEL")],
  ];
  function consoleEntry(text, value) {
    context.emit("console", { text: () => text, type: () => "log",
      args: () => value === undefined ? [] : [{ evaluate: async (read) => { await new Promise(setImmediate); return read(value); } }] });
  }
  await finishConsoleAfterClose(async () => {
    for (const [, , emit] of cases) emit();
  }, finish, async (messages, incomplete) => {
    assert.equal(incomplete, false);
    for (const [label, text] of cases) {
      assert.equal(await reportConsoleMatches(undefined, messages, [{ names: [], buffers: [], texts: [text], parsed: {} }]), 1, label);
    }
  });
  assert.equal(context.listenerCount("console"), 0);
  assert.equal(context.listenerCount("weberror"), 0);
});

test("fixture capture overflow records a failed console verdict and returns to the fixture runner", async () => {
  const context = new EventEmitter();
  const page = Object.assign(new EventEmitter(), { context: () => context });
  const finish = captureConsole(page);
  await finishConsoleAfterClose(async () => {
    const message = { text: () => "benign fixture message", type: () => "log" };
    for (let i = 0; i < 10_001; i++) page.emit("console", message);
  }, finish, (lines, incomplete) => {
    assert.equal(lines.length, 10_000);
    assert.equal(incomplete, true);
    assert.deepEqual(fixtureConsoleVerdict(lines, ["private value"], incomplete), { leaked: 0, verdict: "FAIL" });
    assert.deepEqual(fixtureConsoleVerdict(lines, ["private value"], false), { leaked: 0, verdict: "PASS" });
  });
  assert.equal(page.listenerCount("console"), 0);
});

function setDebugOff(t) {
  const current = process.env.PMS_PROOF_DEBUG_CONSOLE;
  delete process.env.PMS_PROOF_DEBUG_CONSOLE;
  t.after(() => {
    if (current !== undefined) process.env.PMS_PROOF_DEBUG_CONSOLE = current;
  });
}

test("stubbed proof worker keeps stdout, stderr and results private and fails closed", async () => {
  const original = process.env.PMS_PROOF_DEBUG_CONSOLE;
  try {
    for (const scenario of ["pass", "phase-a", "driver", "extra-account", "extra-activity", "comparison", "cleanup", "scratch", "write", "scan", "match", "debug"]) {
      if (scenario === "debug") process.env.PMS_PROOF_DEBUG_CONSOLE = "1";
      else delete process.env.PMS_PROOF_DEBUG_CONSOLE;
      const logs = [];
      let folder;
      let scratch;
      let started = false;
      const account = ["comparison", "extra-activity"].includes(scenario);
      const thrown = () => { throw new Error(sentinel); };
      const result = await runProof(sentinel, {
        offline: false,
        offlineRun: async () => ({
          drops: [scenario === "phase-a" ? { ...expected, outcome: "failed" } : expected],
          input: [{ names: [`${sentinel}.csv`], buffers: [], texts: [sentinel], parsed: {} }], symbols: {}, fakeSymbols: {},
          accounts: account ? [{ drop: 1, activities: [] }] : [], checkpoints: [],
        }),
        makeRunner: async (work, options) => {
          started = true;
          folder = work;
          scratch = options.scratch;
          return {
            zipOf: async () => Buffer.alloc(0),
            cleanup: () => scenario !== "cleanup",
            withServer: async (_name, _zip, phase, { onConsole }) => {
              try {
                await phase({
                  request: async () => [],
                  capture: async () => {},
                  addonFrame: async () => ({}),
                  query: (sql) => sql.includes("FROM accounts") ? account || scenario === "extra-account" ? [{ id: "a" }] : []
                    : sql.includes("GROUP BY") ? []
                    : sql.includes("COUNT(*)") ? [{ n: scenario === "extra-activity" ? 1 : 0 }] : [],
                });
              } finally {
                await onConsole(["match", "debug", "scan"].includes(scenario) ? [{ text: sentinel, level: "log", source: "host-page" }] : []);
              }
            },
          };
        },
        drive: scenario === "driver" ? thrown : async () => ({ outcome: "refused", check }),
        compare: scenario === "comparison" ? thrown : () => Array(5).fill(pass),
        ...(scenario === "scan" ? { scan: thrown } : {}),
        ...(scenario === "scratch" ? { remove: async () => false } : {}),
        ...(scenario === "write" ? { write: thrown } : {}),
        output: (line) => logs.push(line), stderr: (line) => logs.push(line),
      });
      folder ??= logs.at(-1);
      try {
        assert.equal(result, scenario === "pass" ? 0 : 1, scenario);
        assert.equal(started, scenario !== "phase-a");
        assert.ok(!logs.join("\n").includes(sentinel), scenario);
        if (scenario === "write") assert.ok(logs.some((line) => line.includes('"code":"output"')));
        else {
          const report = await readFile(join(folder, "results.json"), "utf8");
          assert.ok(!report.includes(sentinel), scenario);
          const { phaseB } = JSON.parse(report);
          assert.equal(phaseB.verdict, scenario === "pass" ? "PASS" : scenario === "phase-a" ? "NOT RUN" : "FAIL", scenario);
        }
        const debug = join(folder, "console-matches.json");
        if (scenario === "debug") assert.match(await readFile(debug, "utf8"), /PRIVATE_SENTINEL/);
        else await assert.rejects(stat(debug), { code: "ENOENT" });
      } finally {
        await Promise.all([folder, scratch].filter(Boolean).map((path) => rm(path, { recursive: true, force: true })));
      }
    }
  } finally {
    if (original === undefined) delete process.env.PMS_PROOF_DEBUG_CONSOLE;
    else process.env.PMS_PROOF_DEBUG_CONSOLE = original;
  }
});
