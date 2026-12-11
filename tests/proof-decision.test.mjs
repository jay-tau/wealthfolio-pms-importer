import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CHECK_IDS, fingerprintOf } from "../src/core/index.ts";
import { clientKey, SALT_KEY } from "../src/host/index.ts";
import { compareDrop, phaseAPasses, phaseBPasses, proofExit } from "../spike/proof-decision.ts";
import { runProof } from "../spike/proof-worker.mjs";
import { captureConsole, finishConsoleAfterClose, finishPrivateConsole } from "../spike/realhost-runner.mjs";
import { reportConsoleMatches } from "../spike/proof-privacy.ts";
import { fixtureConsoleVerdict } from "./support/fixture-privacy.mjs";
import { isolateRunnerSettings } from "./support/runner-env.mjs";

isolateRunnerSettings();

const sentinel = "PRIVATE_SENTINEL";
const upload = { period: null, reports: {} };
const check = { ...upload, checks: CHECK_IDS.map((check) => ({ check, status: "pass", refusals: [] })), refusals: [], hostRefusals: [] };
const expected = { ...check, drop: 1, parser: { reports: {} }, importable: false, outcome: "refused", activities: {} };
const pass = { verdict: "PASS" };
const fail = { verdict: "FAIL" };

test("proof decisions require the expected outcome, every check, account section and a completed console scan", () => {
  const got = { outcome: "refused", check };
  assert.equal(compareDrop(expected, upload, got, {}).verdict, "PASS");
  assert.equal(compareDrop(expected, upload, { ...got, outcome: "failed" }, {}).field, "outcome");
  assert.equal(compareDrop(expected, upload, { outcome: "refused" }, {}).field, "checks");
  assert.equal(compareDrop(expected, upload, { ...got, check: { ...check, checks: check.checks.slice(1) } }, {}).field, "checks");
  assert.equal(compareDrop(expected, upload, { ...got, check: { ...check, refusals: ["gap"] } }, {}).field, "refusals");
  assert.equal(compareDrop(expected, upload, { ...got, check: { ...check, hostRefusals: ["listing-needed"] } }, {}).field, "hostRefusals");
  assert.equal(compareDrop(expected, upload, { ...got, check: { ...check, period: sentinel } }, {}).field, "period");
  assert.equal(compareDrop(expected, upload, { ...got, check: { ...check, reports: { bankBook: 1 } } }, {}).field, "reports");
  assert.equal(compareDrop(expected, upload, got, { BUY: 1 }).field, "activities");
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

test("default privacy scan sees values captured during page unload", async (t) => {
  setDebugOff(t);
  const context = new EventEmitter();
  const page = {
    context: () => context,
    url: () => "about:blank",
    goto: async () => { for (const [, , emit] of cases) emit(); },
  };
  context.pages = () => [page];
  context.close = async () => {};
  const finish = captureConsole(page, false, true);
  const cases = [
    ["nested", "NESTED_SENTINEL", () => consoleEntry("Object", { child: [{ identifier: "NESTED_SENTINEL" }] })],
    ["second argument", "SECOND_ARG_SENTINEL", () => consoleEntry("Object Object", { first: "benign" }, { second: "SECOND_ARG_SENTINEL" })],
    ["map", "MAP_VALUE_SENTINEL", () => consoleEntry("Map(1)", new Map([["identifier", "MAP_VALUE_SENTINEL"]]))],
    ["stack", "STACK_SENTINEL", () => {
      context.emit("weberror", { page: () => page, error: () => ({ message: "fixture error", stack: "at STACK_SENTINEL" }) });
    }],
    ["caption", "Account : OTHER_CODE     CAPTION_SENTINEL", () => consoleEntry("CAPTION_SENTINEL")],
    ["caption code", "Account : CODE_SENTINEL     OTHER_CAPTION", () => consoleEntry("CODE_SENTINEL")],
  ];
  function consoleEntry(text, ...values) {
    context.emit("console", { text: () => text, type: () => "log",
      args: () => values.map((value) => ({ evaluate: async (read) => { await new Promise(setImmediate); return read(value); } })) });
  }
  await finishPrivateConsole(context, async () => {}, finish, async (messages, incomplete) => {
    assert.equal(incomplete, false);
    for (const [label, text] of cases) {
      assert.equal(await reportConsoleMatches(undefined, messages, [{ names: [], buffers: [], texts: [text], parsed: {} }]), 1, label);
    }
  });
  assert.equal(context.listenerCount("console"), 0);
  assert.equal(context.listenerCount("weberror"), 0);
});

test("private teardown drains, blanks every page, drains again and detaches before server removal", async () => {
  const context = new EventEmitter();
  const calls = [];
  let serverRemoved = false;
  let lateEvaluations = 0;
  function message(text, evaluate) {
    context.emit("console", { text: () => text, type: () => "log", args: () => [{ evaluate }] });
  }
  const pages = ["host", "popup"].map((name) => {
    let url = name === "popup" ? "about:blank" : "http://fixture.invalid";
    return {
      context: () => context,
      url: () => url,
      goto: async (target, options) => {
        assert.equal(target, "about:blank");
        assert.ok(options.timeout > 0 && options.timeout <= 5_000);
        assert.equal(options.waitUntil, "load");
        assert.ok(calls.includes("pending captured"));
        assert.equal(serverRemoved, false);
        calls.push(`blank ${name}`);
        if (name === "host") open.push(pages[1]);
        url = target;
        message(`unload ${name}`, async (read) => {
          await new Promise(setImmediate);
          calls.push(`captured ${name}`);
          return read(name);
        });
      },
    };
  });
  const open = [pages[0]];
  context.pages = () => [...open];
  context.close = async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(serverRemoved, false);
    assert.equal(context.listenerCount("console"), 1);
    message("closing sentinel", async (read) => read("closing sentinel"));
    calls.push("context closed");
  };
  const finish = captureConsole(pages[0], false, true);
  message("pending", async (read) => {
    await new Promise(setImmediate);
    calls.push("pending captured");
    return read("pending");
  });
  await finishPrivateConsole(context, async () => {
    calls.push("server removed");
    serverRemoved = true;
    message("connection lost after server removal", async () => {
      lateEvaluations++;
      throw new Error("synthetic target closed");
    });
    calls.push("browser closed");
  }, finish, (messages, incomplete) => {
    calls.push("scan");
    assert.equal(incomplete, false);
    assert.deepEqual(messages.map(({ text, args }) => [text, args]), [
      ["pending", ["pending"]], ["unload host", ["host"]], ["unload popup", ["popup"]], ["closing sentinel", ["closing sentinel"]],
    ]);
  });
  assert.deepEqual(calls, ["pending captured", "blank host", "captured host", "blank popup", "captured popup", "context closed", "server removed", "browser closed", "scan"]);
  assert.equal(lateEvaluations, 0);
  assert.equal(context.listenerCount("console"), 0);
  assert.equal(context.listenerCount("weberror"), 0);
});

test("private teardown still removes the server on incomplete page unload", async () => {
  for (const mode of ["navigation rejected", "navigation timed out", "page still live", "argument rejected"]) {
    const context = new EventEmitter();
    const calls = [];
    let url = "http://fixture.invalid";
    const page = {
      context: () => context,
      url: () => url,
      goto: async (target) => {
        calls.push("navigate");
        if (mode === "navigation rejected") {
          url = target;
          throw new Error(sentinel);
        }
        if (mode === "navigation timed out") await new Promise((resolve) => setTimeout(resolve, 40));
        if (mode === "page still live") return;
        url = target;
        context.emit("console", { text: () => "during unload", type: () => "log",
          args: () => [
            { evaluate: async () => { throw new Error(sentinel); } },
            { evaluate: async (read) => {
              await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
              calls.push("other argument drained");
              return read("fixture");
            } },
          ] });
      },
    };
    context.pages = () => [page];
    context.close = async () => {};
    await assert.rejects(finishPrivateConsole(context, async () => {
      calls.push("remove server");
      assert.equal(context.listenerCount("console"), 0, mode);
    }, captureConsole(page, false, true), () => assert.fail("incomplete capture was accepted"), 10), { message: "console-capture" }, mode);
    assert.deepEqual(calls, mode === "argument rejected" ? ["navigate", "other argument drained", "remove server"] : ["navigate", "remove server"], mode);
  }
});

test("a stalled private console argument fails capture and still runs cleanup", async () => {
  const context = new EventEmitter();
  const page = { context: () => context, url: () => "about:blank", goto: async () => {} };
  context.pages = () => [page];
  context.close = async () => {};
  const finish = captureConsole(page, false, true, 5);
  let release;
  const stalled = new Promise((resolve) => { release = resolve; });
  context.emit("console", { text: () => "Object", type: () => "log",
    args: () => [{ evaluate: async (read) => { await stalled; return read("fixture"); } }] });
  let cleaned = false;
  try {
    await assert.rejects(finishPrivateConsole(context, async () => {
      cleaned = true;
      assert.equal(context.listenerCount("console"), 0);
    }, finish), { message: "console-capture" });
    assert.equal(cleaned, true);
  } finally {
    release();
  }
});

test("fixture capture overflow records a failed console verdict and returns to the fixture runner", async () => {
  const context = new EventEmitter();
  const page = Object.assign(new EventEmitter(), { context: () => context });
  const finish = captureConsole(page);
  let checked = false;
  await finishConsoleAfterClose(async () => {
    const message = { text: () => "benign fixture message", type: () => "log" };
    for (let i = 0; i < 10_001; i++) page.emit("console", message);
  }, finish, (lines, incomplete) => {
    checked = true;
    assert.equal(lines.length, 10_000);
    assert.equal(incomplete, true);
    assert.deepEqual(fixtureConsoleVerdict(lines, ["private value"], incomplete), { leaked: 0, verdict: "FAIL" });
    assert.deepEqual(fixtureConsoleVerdict(lines, ["private value"], false), { leaked: 0, verdict: "PASS" });
    assert.deepEqual(fixtureConsoleVerdict([{ text: "private value" }], ["private value"], false), { leaked: 1, verdict: "FAIL" });
  });
  assert.equal(checked, true);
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
    for (const scenario of ["pass", "cleanup-retry", "phase-a", "empty-drop", "driver", "extra-account", "extra-activity", "comparison", "cleanup", "scratch", "write", "scan", "match", "debug"]) {
      if (scenario === "debug") process.env.PMS_PROOF_DEBUG_CONSOLE = "1";
      else delete process.env.PMS_PROOF_DEBUG_CONSOLE;
      const logs = [];
      const passed = ["pass", "cleanup-retry"].includes(scenario);
      let folder;
      let scratch;
      let started = false;
      const account = ["comparison", "extra-activity"].includes(scenario);
      const salt = "f".repeat(64);
      const thrown = () => { throw new Error(sentinel); };
      const result = await runProof(sentinel, {
        offline: false,
        offlineRun: scenario === "empty-drop" ? async () => { throw new Error("empty-drop"); } : async () => ({
          drops: [scenario === "phase-a" ? { ...expected, outcome: "failed" } : expected],
          input: [{ names: [`${sentinel}.csv`], buffers: [], texts: [sentinel], parsed: {} }], symbols: {}, fakeSymbols: {},
          accounts: account ? [{ drop: 1, clientCode: "CLIENT", activities: [] }] : [], checkpoints: [], periods: [null],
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
                  query: (sql, _addon, key) => sql.includes("FROM accounts") ? account || scenario === "extra-account" ? [{ id: "a" }] : []
                    : sql.includes("FROM addon_storage") ? [{ value: key === SALT_KEY ? salt : key === clientKey(fingerprintOf(salt, "CLIENT")) ? "a" : undefined }]
                    : sql.includes("GROUP BY") ? []
                    : sql.includes("COUNT(*)") ? [{ n: scenario === "extra-activity" ? 1 : 0 }] : [],
                });
              } finally {
                await onConsole(["match", "debug", "scan"].includes(scenario) ? [{ text: sentinel, level: "log", source: "host-page" }] : []);
              }
              return scenario !== "cleanup-retry";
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
        assert.equal(result, passed ? 0 : 1, scenario);
        const refusedEarly = ["phase-a", "empty-drop"].includes(scenario);
        assert.equal(started, !refusedEarly);
        assert.ok(!logs.join("\n").includes(sentinel), scenario);
        if (scenario === "write") assert.ok(logs.some((line) => line.includes('"code":"output"')));
        else {
          const report = await readFile(join(folder, "results.json"), "utf8");
          assert.ok(!report.includes(sentinel), scenario);
          const { phaseA, phaseB } = JSON.parse(report);
          assert.equal(phaseB.verdict, passed ? "PASS" : refusedEarly ? "NOT RUN" : "FAIL", scenario);
          if (scenario === "cleanup-retry") assert.equal(phaseB.cleanup, undefined);
          if (scenario === "empty-drop") assert.equal(phaseA.code, scenario);
          if (scenario === "scan") assert.equal(phaseB.code, "console-output");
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
