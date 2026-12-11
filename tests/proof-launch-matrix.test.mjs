import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_IMAGE } from "../spike/safety.mjs";

const unitStatus = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
const proofUrl = new URL("../spike/proof.mjs", import.meta.url).href;
// Each unit case runs in its own Node, with and without debug, so stray stdout or
// stderr output fails it. The scenario's source is sent as is; assert, EventEmitter,
// launchProof and startOnce are in scope there. Every fake start() calls startOnce(),
// which marks fd 3 before throwing on a repeat, so even a caught repeat fails. Its settings are also the child's environment.
// Title and argument-array hooks installed before the launcher loads write to fd 3 at once, and the
// child writes "done" there only after the scenario resolves. Only "done" passes,
// so an early exit or a title set at any time (even in an exit listener) fails.
function isolatedTest(name, scenario, values) {
  for (const debug of [false, true]) {
    test(name + (debug ? " (debug)" : ""), () => {
      const env = { ...values.env, ...(debug && { PMS_PROOF_DEBUG_CONSOLE: "1" }) };
      const result = spawnSync(process.execPath, ["--input-type=module", "--eval", [
        'import assert from "node:assert/strict";',
        'import { EventEmitter } from "node:events";',
        'import { writeSync } from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        'for (const name of ["argv", "execArgv"]) {',
        '  const flag = () => writeSync(3, name + " written;");',
        '  const proxy = new Proxy(process[name], {',
        '    set: (target, key, value) => { flag(); return Reflect.set(target, key, value); },',
        '    defineProperty: (target, key, descriptor) => { flag(); return Reflect.defineProperty(target, key, descriptor); },',
        '    deleteProperty: (target, key) => { flag(); return Reflect.deleteProperty(target, key); },',
        '  });',
        '  Object.defineProperty(process, name, { configurable: true, enumerable: true, get: () => proxy, set: flag });',
        '}',
        "let title = process.title;",
        'Object.defineProperty(process, "title", { configurable: true, enumerable: true, get: () => title,',
        '  set(value) { writeSync(3, "title set;"); title = String(value); } });',
        "// Named imports from node:process see the hooks too.",
        "syncBuiltinESMExports();",
        "let starts = 0;",
        'const startOnce = () => { starts += 1; if (starts !== 1) writeSync(3, "start again;"); assert.equal(starts, 1, "start() runs once"); };',
        "const { launchProof } = await import(" + JSON.stringify(proofUrl) + ");",
        "await (" + scenario + ")(" + JSON.stringify({ ...values, env }) + ");",
        'assert.equal(starts, 1, "start() ran once");',
        'writeSync(3, "done");',
      ].join("\n")], { env, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe", "pipe"] });
      assert.ifError(result.error);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout, "");
      assert.equal(result.status, 0);
      assert.equal(result.output[3], "done", "the scenario ran to the end");
    });
  }
}

for (const [first, second, status] of Object.keys(unitStatus).flatMap((first) => Object.keys(unitStatus)
  .filter((second) => second !== first).map((second) => [first, second, unitStatus[first]]))) {
  isolatedTest("proof entrypoint latches " + first + " before spawn returns and forwards the input through stdin", async ({ first, second, status, env }) => {
    const signals = new EventEmitter();
    const errors = [];
    const kills = [];
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.kill = (event) => kills.push(event);
    child.stdin.end = (data) => {
      assert.equal(data, "fixture directory");
      signals.emit(second);
      assert.equal(signals.listenerCount("SIGHUP"), 1);
      child.emit("close", 7);
    };
    const start = (node, args, { env: workerEnv, stdio }) => {
      startOnce();
      assert.equal(node, process.execPath);
      assert.match(args.at(-1), /proof-worker\.mjs$/);
      assert.deepEqual(workerEnv, { PATH: "/bin", ...(env.PMS_PROOF_DEBUG_CONSOLE && { PMS_PROOF_DEBUG_CONSOLE: "1" }) });
      assert.deepEqual(stdio, ["pipe", "inherit", "inherit"]);
      signals.emit(first);
      return child;
    };
    assert.equal(await launchProof({ env, signals, start, stderr: (...args) => errors.push(args) }), status);
    assert.deepEqual(errors, []);
    assert.deepEqual(kills, [first]);
    assert.equal(signals.listenerCount("SIGTERM"), 0);
    assert.equal(await launchProof({ env: { ...env, PMS_SPIKE_IMAGE: "override" },
      start: () => startOnce(), stderr: (...args) => errors.push(args) }), 1);
    assert.deepEqual(errors, [['{"verdict":"FAIL","code":"image-override"}']]);
  }, { first, second, status, env: { PATH: "/bin", PMS_PROOF_DIR: "fixture directory", PMS_SPIKE_IMAGE: "", PMS_SPIKE_PORT: "" } });
}

for (const [signal, status] of Object.entries(unitStatus)) {
  for (const errorFirst of [false, true]) {
    const order = errorFirst ? "a worker error then " + signal : signal + " then a worker error";
    isolatedTest("proof entrypoint forwards and reports " + order, async ({ signal, status, errorFirst, env }) => {
      const signals = new EventEmitter();
      const errors = [];
      const kills = [];
      const child = new EventEmitter();
      child.kill = (event) => kills.push(event);
      child.stdin = Object.assign(new EventEmitter(), {
        end() {
          child.emit("error", new Error("fixture message"));
          if (errorFirst) signals.emit(signal);
          child.emit("close", 0);
        },
      });
      const start = () => {
        startOnce();
        if (!errorFirst) signals.emit(signal);
        return child;
      };
      assert.equal(await launchProof({ env, signals, start, stderr: (...args) => errors.push(args) }), status);
      assert.deepEqual(kills, [signal]);
      assert.deepEqual(errors, [['{"verdict":"FAIL","code":"worker"}']]);
    }, { signal, status, errorFirst, env: { PMS_PROOF_DIR: "fixture directory" } });
  }
}

isolatedTest("proof entrypoint preserves the worker close status after EPIPE without logging", async ({ env }) => {
  const { Writable } = await import("node:stream");
  const child = new EventEmitter();
  child.stdin = new Writable({
    write(_chunk, _encoding, callback) {
      callback(Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
    },
  });
  child.stdin.once("close", () => child.emit("close", 7));
  const start = () => { startOnce(); return child; };
  assert.equal(await launchProof({ env, start }), 7);
}, { env: { PMS_PROOF_DIR: "fixture directory" } });

isolatedTest("proof entrypoint keeps waiting for the worker to close after an error", async ({ env }) => {
  const signals = new EventEmitter();
  const errors = [];
  const child = new EventEmitter();
  const ended = new Promise((resolve) => {
    child.stdin = Object.assign(new EventEmitter(), { end: (data) => resolve(assert.equal(data, "fixture directory")) });
  });
  const result = launchProof({ env, signals, start: () => { startOnce(); return child; }, stderr: (...args) => errors.push(args) });
  await ended;
  child.emit("error", new Error("fixture message"));
  await new Promise(setImmediate);
  assert.equal(signals.listenerCount("SIGTERM"), 1);
  child.emit("close", 0);
  assert.equal(await result, 1);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
  assert.deepEqual(errors, [['{"verdict":"FAIL","code":"worker"}']]);
}, { env: { PMS_PROOF_DIR: "fixture directory" } });

const axes = [
  ["existing", "plain", "relative", "dot-relative", "parent-relative", "missing", "plain-missing", "empty", "unset"],
  ["unset", "empty", "split", "spaces", "newlines", "tagged", "pinned"],
  ["unset", "empty", "on"],
  ["unset", "empty", "on"],
  ["accepted", "failed", "exit-13", "killed", "spawn-error", "SIGINT", "SIGTERM", "SIGHUP", "during-spawn",
    "running-SIGINT", "running-SIGTERM", "running-SIGHUP", "running-SIGTERM-0"],
];
const product = (axes) => axes.reduce((rows, axis) => rows.flatMap((row) => axis.map((value) => [...row, value])), [[]]);
const pairs = (row) => row.flatMap((left, i) => row.slice(i + 1).map((right, j) => JSON.stringify([i, i + j + 1, left, right])));
const refused = (image) => image !== "unset" && image !== "empty";
const early = (outcome) => Object.hasOwn(signalStatus, outcome);
const coverage = (row) => {
  const outcome = row[4];
  // A cancel before spawn returns before the image guard, so it covers only its outcome pairs.
  const keys = early(outcome) ? pairs(row).filter((key) => JSON.parse(key).slice(0, 2).includes(4)) : pairs(row);
  if (!refused(row[1])) {
    // An override can veto the requested worker behavior. Exercise the same
    // pairs with the override guard open as well.
    for (const i of [0, 1, 2, 3]) keys.push(JSON.stringify(["exercised", i, row[i], outcome]));
    // Folder and flag pairs count as exercised only where the worker is exec'd under
    // the trace (the held-spawn row runs untraced; a spawn error never execs).
    if (!early(outcome) && outcome !== "during-spawn" && outcome !== "spawn-error") {
      for (const [i, j] of [[0, 2], [0, 3], [2, 3]]) {
        keys.push(JSON.stringify(["exercised", i, j, row[i], row[j]]));
      }
    }
  }
  return keys;
};

function launchRows() {
  const candidates = product(axes);
  // Seed timing and error cases, then add rows until every pair is covered.
  const rows = [
    ["existing", "unset", "unset", "on", "failed"],
    ["existing", "unset", "unset", "on", "killed"],
    ["existing", "unset", "unset", "unset", "failed"],
    ["existing", "unset", "unset", "unset", "killed"],
    ["existing", "unset", "unset", "unset", "spawn-error"],
    ["existing", "unset", "unset", "on", "spawn-error"],
    ...["SIGINT", "SIGTERM", "SIGHUP"].flatMap((signal) => ["empty", "on"].map((debug) =>
      ["existing", "unset", "unset", debug, signal])),
    ["existing", "unset", "unset", "unset", "during-spawn"],
  ];
  const allPairs = new Set(candidates.flatMap(coverage));
  const uncovered = new Set(allPairs);
  for (const pair of rows.flatMap(coverage)) uncovered.delete(pair);
  const choices = candidates.map((row) => ({ row, pairs: coverage(row) }));
  while (uncovered.size) {
    let best;
    let score = 0;
    for (const choice of choices) {
      const covered = choice.pairs.filter((pair) => uncovered.has(pair)).length;
      if (covered > score) { best = choice; score = covered; }
    }
    assert.ok(best);
    rows.push(best.row);
    for (const pair of best.pairs) uncovered.delete(pair);
  }
  assert.deepEqual(new Set(rows.flatMap(coverage)), allPairs);
  assert.equal(new Set(rows.map((row) => JSON.stringify(row))).size, rows.length);
  return rows;
}

const script = "spike/proof-launch.sh";
const nodeFlag = "--disable-warning=ExperimentalWarning";
const proofScript = "spike/proof.mjs";
const workerScript = "spike/proof-worker.mjs";
const { packageManager, scripts } = JSON.parse(await readFile("package.json", "utf8"));
const recipe = scripts.proof;
assert.equal(recipe, "exec sh spike/proof-launch.sh");
const traceArgs = ["-D", "-f", "-e", "trace=execve,execveat", "-s", "65535", "-xx"];
const killScript = "spike/check-before-kill.mjs";
const signalStatus = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
const settings = [
  "PATH", "HOME", "PMS_PROOF_DIR", "PMS_PROOF_OFFLINE_ONLY", "PMS_PROOF_DEBUG_CONSOLE",
  "PMS_SPIKE_IMAGE", "PMS_SPIKE_PORT", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "PLAYWRIGHT_BROWSERS_PATH",
];
const split = [...settings.map((name) => name + "=$" + "{" + name + "}"), "node", nodeFlag, proofScript].join(" ");
const environment = (dir) => ({ PATH: dirname(process.execPath) + ":/usr/bin", HOME: dir });
async function findStrace() {
  for (const dir of new Set([...(process.env.PATH ?? "").split(delimiter), "/usr/bin"])) {
    const candidate = resolve(dir, "strace");
    const path = await realpath(candidate).catch(() => undefined);
    if (!path) continue;
    if (await access(path, constants.X_OK).then(() => true, () => false)
      && spawnSync(path, [...traceArgs, "-o", "/dev/null", "/bin/true"], { env: environment("/var/tmp"), stdio: "ignore" }).status === 0) return path;
  }
}
const linux = { skip: process.platform !== "linux" && "requires Linux procfs and GNU env" };
const strace = linux.skip ? undefined : await findStrace();
if (!linux.skip && !strace) test("trace availability", (t) => t.diagnostic("strace probe failed; trace assertions skipped"));
const linuxTest = (name, run) => test(name, linux, run);
// The launcher runs as "node <flag> spike/proof.mjs" and the worker as
// "<execPath> <flag> <worker>", each with its default
// title (argv[0]). Any other title or command line counts as a leak.
const privateCheckSource = `
import { readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const flag = ${JSON.stringify(nodeFlag)};
const launcherCmdline = ["node", flag, ${JSON.stringify(proofScript)}, ""].join("\\0");
// Fixture files live in the fixture root, whatever the current directory is.
export const at = (name) => join(import.meta.dirname, "..", name);
// The launcher's observer imports this module first, before any launcher code runs.
const initialArgs = JSON.stringify([process.argv, process.execArgv, process.argv0]);
function leak(check) {
  writeFileSync(at("leak"), check);
  process.exit(79);
}
export function checkWorker() {
  const worker = join(import.meta.dirname, "proof-worker.mjs");
  const workerCmdline = [process.execPath, flag, worker, ""].join("\\0");
  if (process.argv.length !== 2 || process.argv[0] !== process.execPath || process.argv[1] !== worker) leak("worker argv");
  if (process.argv0 !== process.execPath) leak("worker argv0");
  if (process.cwd() !== at("")) leak("worker cwd");
  if (process.title !== process.execPath || readFileSync("/proc/self/cmdline", "utf8") !== workerCmdline) leak("worker title");
  if (readFileSync("/proc/" + process.ppid + "/cmdline", "utf8") !== launcherCmdline) leak("launcher title");
  // stdout and stderr are inherited, so the launcher can't rewrite the worker's output.
  for (const fd of [1, 2]) {
    if (readlinkSync("/proc/self/fd/" + fd) !== readlinkSync("/proc/" + process.ppid + "/fd/" + fd)) leak("worker fd " + fd);
  }
}
export function checkLauncher(check) {
  const args = JSON.stringify([process.argv, process.execArgv, process.argv0]);
  if (readFileSync("/proc/self/cmdline", "utf8") !== launcherCmdline || process.title !== "node" || args !== initialArgs
      || process.argv0 !== "node" || process.execArgv.length !== 1 || process.execArgv[0] !== flag) {
    writeFileSync(at("leak"), check);
  }
}
`;
const workerReport = '{"verdict":"PASS","code":"fixture-report"}';
const workerSource = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { at, checkWorker } from "./private-check.mjs";
appendFileSync(at("worker-imported"), "1");
checkWorker();
if (!existsSync(at("launcher.json"))) {
  const pid = process.ppid;
  const env = Object.fromEntries(readFileSync("/proc/" + pid + "/environ", "utf8").split("\\0").filter(Boolean).map((setting) => {
    const equals = setting.indexOf("=");
    return [setting.slice(0, equals), setting.slice(equals + 1)];
  }));
  writeFileSync(at("launcher.json"), JSON.stringify({ env, pid }));
}
const waiting = existsSync(at("stub-wait"));
let cleanup;
if (waiting) {
  cleanup = new Promise((resolve) => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => {
      checkWorker();
      resolve(signal);
    });
  });
  console.log("worker-ready");
}
let directory = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) directory += chunk;
checkWorker();
const input = JSON.stringify({ directory, env: process.env });
writeFileSync(at("worker-input.json"), input);
if (waiting) {
  const keepAlive = setInterval(() => {}, 1000);
  const signal = await cleanup;
  clearInterval(keepAlive);
  await new Promise((resolve) => setTimeout(resolve, 40));
  process.exitCode = existsSync(at("stub-zero")) ? 0 : signal === "SIGTERM" ? 1 : 37;
  writeFileSync(at("cleaned-") + signal, String(process.exitCode));
} else {
  console.log(${JSON.stringify(workerReport)});
  if (existsSync(at("stub-fail"))) process.exitCode = Number(readFileSync(at("stub-fail"), "utf8"));
}
`;

async function scratch(t) {
  const dir = await mkdtemp("/var/tmp/pms-proof-launch-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeFixture(dir, outcome, production, { exitListener = false } = {}) {
  const spike = join(dir, "spike");
  await mkdir(spike);
  for (const file of ["proof-launch.sh", "proof-safety.mjs", "safety.mjs"]) {
    await copyFile(join("spike", file), join(spike, file));
  }
  await writeFile(join(dir, workerScript), (outcome === "killed" ? 'import "./check-before-kill.mjs";\n' : "") + workerSource);
  await writeFile(join(spike, "private-check.mjs"), privateCheckSource);
  if (outcome === "killed") {
    await writeFile(join(dir, killScript), [
      'import { appendFileSync } from "node:fs";',
      'import { at, checkWorker } from "./private-check.mjs";',
      'checkWorker();',
      'appendFileSync(at("checked-before-kill"), "1");',
      'process.kill(process.pid, "SIGKILL");',
    ].join("\n"));
  }
  if (outcome === "failed" || outcome === "exit-13") {
    await writeFile(join(dir, "stub-fail"), outcome === "failed" ? "1" : "13");
  }
  // Every launcher copy imports the observer first. Only rows with an injected
  // start, pause or signals pass the fixture's options; the rest keep launchProof().
  await writeFile(join(spike, "observe.mjs"), [
    'import { readFileSync, writeFileSync } from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { at, checkLauncher } from "./private-check.mjs";',
    'let checked = false;',
    'const finish = () => {',
    '  if (checked) return;',
    '  checked = true;',
    '  checkLauncher("launcher exit title");',
    '  writeFileSync(at("launcher-exit-checked"), "");',
    '};',
    'const emit = process.emit;',
    'process.emit = function (event, ...args) {',
    '  const emitted = emit.call(this, event, ...args);',
    '  if (event === "exit") finish();',
    '  return emitted;',
    '};',
    '// process.exit() inside an exit listener skips the rest of the dispatch.',
    'const reallyExit = process.reallyExit;',
    'process.reallyExit = function (...args) {',
    '  finish();',
    '  return reallyExit.apply(this, args);',
    '};',
    '// The launcher never writes its argument arrays. Any write is a leak, even if reverted.',
    'for (const name of ["argv", "execArgv"]) {',
    '  const flag = () => writeFileSync(at("leak"), "launcher " + name + " written");',
    '  const proxy = new Proxy(process[name], {',
    '    set: (target, key, value) => { flag(); return Reflect.set(target, key, value); },',
    '    defineProperty: (target, key, descriptor) => { flag(); return Reflect.defineProperty(target, key, descriptor); },',
    '    deleteProperty: (target, key) => { flag(); return Reflect.deleteProperty(target, key); },',
    '  });',
    '  Object.defineProperty(process, name, { configurable: true, enumerable: true, get: () => proxy, set: flag });',
    '}',
    '// The launcher never sets its title. Any set is a leak, however brief.',
    'let title = process.title;',
    'Object.defineProperty(process, "title", { configurable: true, enumerable: true, get: () => title,',
    '  set(value) { writeFileSync(at("leak"), "launcher title set"); title = String(value); } });',
    '// Named imports from node:process (argv, execArgv, title) see the hooks too.',
    'syncBuiltinESMExports();',
    ...(exitListener ? [
      'process.on("exit", () => {',
      '  process.title = readFileSync(at("exit-title"), "utf8");',
      '  process.exit(13);',
      '});',
    ] : []),
  ].join("\n"));
  const entry = "process.exitCode = await launchProof();";
  let launcher = await readFile(proofScript, "utf8");
  assert.ok(launcher.includes(entry));
  // Rows without a test seam keep the CLI's own launchProof() call.
  const seam = customStarts.includes(outcome) || Object.hasOwn(signalStatus, outcome) || outcome.startsWith("native");
  if (!production) {
    launcher = seam ? launcher.replace(entry, 'process.exitCode = await launchProof((await import("./fixture.mjs")).options);')
      : 'import "./fixture.mjs";\n' + launcher;
  }
  await writeFile(join(dir, proofScript), 'import "./observe.mjs";\n' + launcher);
  if (production) return;
  const signal = signalStatus[outcome] ? outcome : "";
  await writeFile(join(spike, "fixture.mjs"), [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'import { at, checkLauncher } from "./private-check.mjs";',
    'writeFileSync(at("launcher.json"), JSON.stringify({ env: process.env, pid: process.pid }));',
    'const outcome = ' + JSON.stringify(outcome) + ';',
    'const signal = ' + JSON.stringify(signal) + ';',
    '// Only these outcomes need their own start(); the rest use the default spawn.',
    'export const options = {};',
    'if (' + JSON.stringify(customStarts) + '.includes(outcome)) options.start = (command, args, options) => {',
    '    checkLauncher("launcher spawn title");',
    '    writeFileSync(at("spawn-called"), "");',
    '    if (outcome === "spawn-error") options = { ...options, cwd: "nonexistent-worker-cwd" };',
    '    const worker = spawn(command, args, options);',
    '    worker.once("spawn", () => writeFileSync(at("spawned"), ""));',
    '    if (outcome === "during-spawn") {',
    '      process.kill(process.pid, "SIGSTOP");',
    '      writeFileSync(at("spawn-returned"), "");',
    '    }',
    '    return worker;',
    '};',
    'if (signal) options.pause = () => new Promise((resolve) => {',
    '  const keepAlive = setInterval(() => {}, 1000);',
    '  process.once(signal, () => { clearInterval(keepAlive); checkLauncher("launcher signal title"); resolve(); });',
    '  checkLauncher("launcher pause title");',
    '  console.log("before-spawn");',
    '});',
    'if (outcome.startsWith("native")) options.signals = {',
    '  on(signal, handler) {',
    '    process.on(signal, handler);',
    '    if (signal === "SIGHUP") {',
    '      const interrupt = () => process.kill(process.pid, "SIGTERM");',
    '      if (outcome === "native") interrupt(); else setImmediate(interrupt);',
    '    }',
    '  },',
    '  off: (signal, handler) => process.off(signal, handler),',
    '};',
  ].join("\n"));
  if (outcome === "during-spawn" || outcome.startsWith("running-")) await writeFile(join(dir, "stub-wait"), "");
}

const customStarts = ["spawn-error", "during-spawn"];
const jobStopped = (status) => /^State:\s+T\b/m.test(status);

async function allThreadsStopped(taskDir) {
  const tids = (await readdir(taskDir)).sort();
  const statuses = await Promise.all(tids.map((tid) => readFile(join(taskDir, tid, "status"), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  })));
  return statuses.length > 0 && statuses.every(jobStopped)
    && tids.join(",") === (await readdir(taskDir)).sort().join(",");
}

async function waitForProcess(pid, predicate, state, watchdog) {
  let observed = [];
  while (!watchdog.aborted) {
    const status = await readFile("/proc/" + pid + "/status", "utf8");
    if (await predicate(status)) return;
    observed = status.match(/^(?:State|SigPnd|ShdPnd):.*$/gm) ?? [];
    try { await sleep(10, undefined, { signal: watchdog }); } catch { break; }
  }
  assert.fail("launcher did not reach " + state + " (" + observed.join(", ") + ")");
}

async function launch(dir, env, { cancel, ready, during, bashShim, inheritedShellEnv }) {
  // ptrace stops can occur before SIGSTOP has halted the whole thread group.
  const trace = strace && !during ? join(dir, "execve.log") : undefined;
  let command = "sh";
  let args = [script];
  let expected = [["sh", script]];
  if (cancel) {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "fixture-launcher", private: true, packageManager,
      scripts: { "fixture-proof": recipe } }));
    const bashEnv = join(dir, "recipe-env");
    await writeFile(bashEnv, [
      '[ "${BASH_EXECUTION_STRING-}" = "$FIXTURE_RECIPE" ] || return 0',
      'if [ "$HOME" != "$FIXTURE_PNPM_HOME" ]; then',
      '  printf "%s\\n" "fixture package manager HOME changed" >&2; exit 93',
      'fi',
      'if [ -n "$FIXTURE_TRACE" ]; then',
      '  trace=$FIXTURE_TRACE',
      '  unset FIXTURE_TRACE',
      '  PATH="$FIXTURE_PATH" exec "$FIXTURE_STRACE" ' + traceArgs.join(" ") + ' -o "$trace" /bin/bash -c "$BASH_EXECUTION_STRING"',
      'fi',
      'trap ":" EXIT',
      'export PATH="$FIXTURE_PATH" HOME="$FIXTURE_HOME"',
      "",
    ].join("\n"));
    expected = [["/bin/bash", "-c", recipe], ...expected];
    command = "pnpm";
    args = ["--config.script-shell=/bin/bash", "--silent", "run", "fixture-proof"];
    if (bashShim) {
      const shim = join(dir, "pnpm-shim");
      await writeFile(shim, 'exec pnpm "$@"\n');
      command = "/bin/bash";
      args.unshift(shim);
    }
    const excluded = [...settings, "POSIXLY_CORRECT", "SHELLOPTS"];
    const bootstrap = Object.fromEntries(Object.entries({ ...process.env, ...inheritedShellEnv })
      .filter(([name]) => !excluded.includes(name)));
    env = { ...bootstrap, ...env, PATH: process.env.PATH, HOME: process.env.HOME, BASH_ENV: bashEnv,
      FIXTURE_PATH: env.PATH, FIXTURE_HOME: env.HOME, FIXTURE_PNPM_HOME: process.env.HOME ?? "",
      FIXTURE_RECIPE: recipe, FIXTURE_STRACE: strace, FIXTURE_TRACE: trace ?? "",
      npm_config_manage_package_manager_versions: "false", npm_config_update_notifier: "false" };
  } else if (trace) {
    command = strace;
    args = [...traceArgs, "-o", trace, "sh", script];
  }
  const child = spawn(command, args, { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const result = once(child, "close");
  const watchdog = new AbortController();
  const stop = () => {
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  };
  const deadline = setTimeout(() => {
    watchdog.abort(new Error("launcher fixture timed out"));
    stop();
  }, 20_000);
  const readAll = async (stream) => {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  const stdout = readAll(child.stdout);
  const stderr = readAll(child.stderr);
  let cancellationError;
  try {
    if (ready) {
      const lines = createInterface({ input: child.stdout });
      try {
        const line = await Promise.race([once(lines, "line", { signal: watchdog.signal }), result.then(() => [])]);
        assert.equal(line[0], ready);
        // pnpm forwards INT and TERM. HUP and the held start() target the recorded Node PID.
        const { pid } = JSON.parse(await readFile(join(dir, "launcher.json"), "utf8"));
        if (during) {
          const taskDir = "/proc/" + pid + "/task";
          await waitForProcess(pid, (status) => {
            assert.match(status, /^TracerPid:\s+0$/m, "the SIGSTOP gate runs untraced");
            return allThreadsStopped(taskDir);
          }, "the SIGSTOP gate", watchdog.signal);
          try {
            assert.equal(await present(join(dir, "spawn-returned")), false);
            assert.equal(process.kill(pid, cancel), true);
            // SIGTERM is process-directed. Confirm its bit in the stopped Node's shared queue.
            const mask = 1n << BigInt(osConstants.signals[cancel] - 1);
            const pending = async (status) => {
              assert.ok(await allThreadsStopped(taskDir), "all launcher threads stay stopped until the signal is queued");
              return (BigInt("0x" + /^ShdPnd:\s+([0-9a-f]+)/mi.exec(status)[1]) & mask) !== 0n;
            };
            await waitForProcess(pid, pending, "queued SIGTERM", watchdog.signal);
            await assert.rejects(stat(join(dir, "spawn-returned")), { code: "ENOENT" });
          } finally {
            if (!watchdog.signal.aborted) process.kill(pid, "SIGCONT");
          }
        } else {
          assert.equal(cancel === "SIGHUP" ? process.kill(pid, cancel) : child.kill(cancel), true);
        }
      } catch (error) {
        cancellationError = error;
        stop();
      } finally {
        lines.close();
      }
    }
    const [[status, signal], out, err] = await Promise.all([result, stdout, stderr]);
    if (cancellationError) throw cancellationError;
    if (watchdog.signal.aborted) throw watchdog.signal.reason;
    return { status, signal, out, err, trace, expected };
  } finally {
    clearTimeout(deadline);
  }
}

const count = (path) => readFile(path, "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return "";
});

const present = (path) => stat(path).then(() => true, (error) => {
  if (error.code !== "ENOENT") throw error;
  return false;
});

async function assertTrace(trace, expected, privateValues) {
  // Every exec attempt is checked for private bytes. Only successful ones (= 0) form
  // the chain, so a failed PATH lookup isn't counted and a repeated launch is.
  const attempts = [];
  const succeeded = [];
  const pending = new Map();
  for (const line of (await readFile(trace, "utf8")).split("\n")) {
    const pid = /^(\d+) /.exec(line)?.[1];
    const list = /exec(?:ve|veat)\(.*?\[(.*?)\], 0x/.exec(line)?.[1];
    if (list !== undefined) {
      const argv = [...list.matchAll(/"((?:\\x[0-9a-f]{2})*)"/g)].map(([, bytes]) => Buffer.from(bytes.replaceAll("\\x", ""), "hex"));
      attempts.push(argv);
      if (line.endsWith("<unfinished ...>")) pending.set(pid, argv);
      else if (line.endsWith(") = 0")) succeeded.push(argv);
    } else if (pending.has(pid) && /<\.\.\. exec(?:ve|veat) resumed>/.test(line)) {
      if (line.endsWith(" = 0")) succeeded.push(pending.get(pid));
      pending.delete(pid);
    }
  }
  for (const argv of attempts) {
    for (const arg of argv) {
      for (const value of privateValues) assert.ok(!arg.includes(value), "no private bytes in argv");
    }
  }
  const actual = succeeded.map((args) => args.map((arg) => arg.toString("utf8")));
  assert.deepEqual(actual, expected, "each successful exec matches the expected launcher chain");
}

async function runRow(t, [folder, image, offline, debug, outcome, setting = "configured"], {
  extraEnv = {}, symlinked = false, configured = setting === "configured", production = false, bashShim, inheritedShellEnv,
} = {}) {
  const root = await scratch(t);
  const dir = symlinked ? join(root, "scratch-alias") : root;
  if (symlinked) await symlink(root, dir);
  await makeFixture(dir, outcome, production);
  // running-SIGTERM-0: the worker closes cleanly with 0 after the cancellation.
  const cleanExit = outcome.endsWith("-0");
  if (cleanExit) await writeFile(join(dir, "stub-zero"), "");
  const marker = (name) => "zq7" + name + randomBytes(6).toString("hex");
  const mark = Object.fromEntries(["parent", "folder", "drop", "missing", "image", "hostParent", "host", "context", "configParent", "config", "browserParent", "browser"]
    .map((name) => [name, marker(name)]));
  const existing = join(dir, mark.parent, "fictional " + mark.folder + " 雪 $HOME \\path \"double\" 'single'\t\n  ");
  const drop = join(existing, "01 " + mark.drop);
  const missing = join(dir, mark.parent, mark.missing + " missing exports");
  // Plain folders have no whitespace or quoting characters.
  const plain = join(dir, mark.parent, mark.folder);
  await mkdir(drop, { recursive: true });
  await mkdir(plain);
  const imageValues = { unset: undefined, empty: "", split: "fixture " + mark.image + " image:1",
    spaces: "   ", newlines: "\n\n\n", tagged: "fixture/image:1", pinned: DEFAULT_IMAGE };
  const flags = { unset: undefined, empty: "", on: "1" };
  const location = configured ? {
    DOCKER_HOST: "unix:///" + mark.hostParent + "/fixture " + mark.host + " 接口.sock",
    DOCKER_CONTEXT: "fixture-大阪 " + mark.context + " $HOME \\context \t",
    DOCKER_CONFIG: "/" + mark.configParent + "/'équipe'\n" + mark.config,
    PLAYWRIGHT_BROWSERS_PATH: '/' + mark.browserParent + '/"δοκιμή"\\' + mark.browser + "\\dir",
  } : {};
  // The launcher and worker run in the scratch folder, so each relative form names the same folder.
  const nearby = relative(dir, existing);
  const directory = { existing, plain, relative: nearby, "dot-relative": "./" + nearby,
    "parent-relative": "../" + basename(dir) + "/" + nearby, missing, "plain-missing": join(dir, mark.parent, mark.missing),
    empty: "", unset: undefined }[folder];
  const options = {
    PMS_PROOF_DIR: directory,
    PMS_SPIKE_IMAGE: imageValues[image],
    PMS_PROOF_OFFLINE_ONLY: flags[offline],
    PMS_PROOF_DEBUG_CONSOLE: flags[debug],
    PMS_SPIKE_PORT: configured ? "19001" : undefined,
  };
  const before = Object.hasOwn(signalStatus, outcome);
  const during = outcome === "during-spawn";
  const custom = !production && customStarts.includes(outcome);
  const running = outcome.startsWith("running-");
  const native = outcome.startsWith("native");
  const override = refused(image) && !before && !native;
  const cancel = before ? outcome : during ? "SIGTERM" : running ? outcome.split("-")[1] : undefined;
  const ready = before ? "before-spawn" : (during || running) && !override ? "worker-ready" : "";
  const attempted = !before && !native && !override;
  const spawned = attempted && outcome !== "spawn-error";
  const imported = spawned && outcome !== "killed";
  const heap = join(dir, "fixture.heap");
  await writeFile(heap, "fixture heap");
  await writeFile(join(dir, "fixture=bad"), "");
  const blocked = {
    NODE_OPTIONS: "--invalid", NODE_DEBUG: "child_process", NODE_V8_COVERAGE: dir,
    DEBUG: "fixture-debug", PWDEBUG: "1", SELENIUM_REMOTE_URL: "fixture-remote",
    HTTP_PROXY: "fixture-proxy", PROOF_ARBITRARY_VARIABLE: "fixture-arbitrary", GAWK_PERSIST_FILE: heap,
  };
  const allowed = { ...environment(dir), ...location, ...options };
  const env = Object.fromEntries(Object.entries({ ...allowed, ...(!cancel && blocked), ...extraEnv })
    .filter(([, value]) => value !== undefined));
  const workerKeys = ["PATH", "HOME", ...Object.keys(location), "PMS_SPIKE_PORT", "PMS_PROOF_OFFLINE_ONLY", "PMS_PROOF_DEBUG_CONSOLE"];
  const workerEnv = Object.fromEntries(workerKeys.filter((key) => allowed[key]).map((key) => [key, allowed[key]]));
  const expectedInput = JSON.stringify({ directory: directory ?? "", env: workerEnv });
  const privateValues = [existing, directory, drop, missing, ...Object.values(mark), ...Object.values(location), imageValues[image], heap]
    .filter(Boolean).map((value) => Buffer.from(value));

  const { status, signal, out, err, trace, expected } = await launch(dir, env, { cancel, ready, during: during && !override, bashShim, inheritedShellEnv });
  assert.equal(await present(join(dir, "launcher-exit-checked")), true);
  assert.equal(await present(join(dir, "leak")), false, "worker found private data or unexpected argv");
  for (const value of privateValues) assert.ok(!err.includes(value), "no private bytes in stderr");
  assert.equal(signal, null);
  const expectedStatus = before ? signalStatus[outcome] : native ? 143 : override ? 1
    : during || running ? signalStatus[cancel] : outcome === "accepted" ? 0 : outcome === "exit-13" ? 13 : 1;
  assert.equal(status, expectedStatus);
  const expectedError = override ? '{"verdict":"FAIL","code":"image-override"}\n'
    : outcome === "spawn-error" && attempted ? '{"verdict":"FAIL","code":"worker"}\n' : "";
  assert.equal(err.toString(), expectedError);
  for (const value of privateValues) assert.ok(!out.includes(value), "no private bytes in stdout");
  const expectedOutput = ready ? ready + "\n" : imported ? workerReport + "\n" : "";
  assert.equal(out.toString(), expectedOutput);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "launcher.json"), "utf8")).env,
    Object.fromEntries(settings.map((key) => [key, allowed[key] ?? ""])));
  for (const [file, want] of [["spawn-called", attempted && custom], ["spawned", spawned && custom]]) {
    assert.equal(await present(join(dir, file)), want, file);
  }
  // Each started worker appends one mark, so a second launch fails even without strace.
  assert.equal(await count(join(dir, "worker-imported")), imported ? "1" : "");
  assert.equal(await count(join(dir, "checked-before-kill")), spawned && outcome === "killed" ? "1" : "");
  if (imported) assert.equal(await readFile(join(dir, "worker-input.json"), "utf8"), expectedInput);
  if ((during || running) && imported) {
    assert.equal(await readFile(join(dir, "cleaned-" + cancel), "utf8"), cleanExit ? "0" : cancel === "SIGTERM" ? "1" : "37");
  }
  if (trace || symlinked) {
    const checkTrace = async () => {
      expected.push(["env", "-i", "-S", split], ["node", nodeFlag, proofScript]);
      if (spawned) expected.push([
        process.execPath, nodeFlag, await realpath(join(dir, workerScript)),
      ]);
      await assertTrace(trace, expected, privateValues);
    };
    if (symlinked) await t.test("trace assertions", { skip: !trace && "strace unavailable" }, checkTrace);
    else await checkTrace();
  }
  assert.equal(await readFile(heap, "utf8"), "fixture heap");
}

// Most users set no Docker or Playwright overrides, so every pairwise row runs in
// both environments: configured and bare. Rows added after the generator cover
// three-way combinations a review found; they don't change the generated rows.
const extraRows = [["existing", "unset", "unset", "on", "running-SIGTERM-0"]];
const rows = [...launchRows(), ...extraRows].flatMap((row) => [[...row, "configured"], [...row, "bare"]]);
for (const row of rows) {
  linuxTest("launcher matrix: " + row.join(" / "), (t) => runRow(t, row));
}

for (const debug of ["", "1"]) {
  for (const offline of ["", "1"]) {
    linuxTest(`production launcher keeps private settings out of its live process title (debug=${debug}, offline=${offline})`, async (t) => {
      const dir = await scratch(t);
      await makeFixture(dir, "accepted", true);
      const marker = () => "pms-" + randomBytes(6).toString("hex");
      const privatePath = () => "/" + marker() + "/" + marker();
      const privateSettings = {
        PMS_PROOF_DIR: privatePath(),
        DOCKER_HOST: "unix://" + privatePath(),
        DOCKER_CONTEXT: marker(),
        DOCKER_CONFIG: privatePath(),
        PLAYWRIGHT_BROWSERS_PATH: privatePath(),
      };
      const result = spawnSync("sh", ["spike/proof-launch.sh"], {
        cwd: dir, env: { ...environment(dir), ...privateSettings, PMS_PROOF_DEBUG_CONSOLE: debug, PMS_PROOF_OFFLINE_ONLY: offline }, encoding: "utf8", timeout: 5000,
      });
      assert.ifError(result.error);
      assert.equal(await present(join(dir, "leak")), false, "worker found private data or unexpected argv");
      assert.equal(await present(join(dir, "launcher-exit-checked")), true);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "", "an accepted launch writes nothing to stderr");
      assert.equal(await count(join(dir, "worker-imported")), "1");
      // Both streams are exact: stdout is only the stub worker's own line.
      const input = await readFile(join(dir, "worker-input.json"), "utf8");
      assert.equal(result.stdout, workerReport + "\n", "an accepted launch writes only the worker's output to stdout");
      assert.equal(JSON.parse(input).directory, privateSettings.PMS_PROOF_DIR);
    });
  }
}

for (const signal of ["INT", "TERM", "HUP"]) {
  linuxTest(signal + " during the shell-to-Node handoff terminates before worker startup", async (t) => {
    const dir = await scratch(t);
    await makeFixture(dir, "accepted", true);
    await writeFile(join(dir, "env"), `#!/bin/sh\nkill -${signal} "$$"\nexec /usr/bin/env "$@"\n`, { mode: 0o755 });
    const env = environment(dir);
    const result = spawnSync("sh", ["spike/proof-launch.sh"], {
      cwd: dir, env: { ...env, PATH: dir + delimiter + env.PATH }, timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(await present(join(dir, "leak")), false);
    assert.equal(result.signal, "SIG" + signal);
    assert.equal(await count(join(dir, "worker-imported")), "");
  });
}

linuxTest("accepted launch uses production spawn without worker arguments", (t) =>
  runRow(t, ["existing", "unset", "unset", "unset", "accepted"], { production: true }));

linuxTest("debug launch uses production spawn without worker arguments", (t) =>
  runRow(t, ["existing", "unset", "unset", "on", "accepted"], { production: true }));

linuxTest("production launcher preserves an uncancelled worker exit 13", (t) =>
  runRow(t, ["existing", "unset", "unset", "unset", "exit-13"], { production: true }));

linuxTest("instrumented launcher checks privacy after an uncancelled worker exit 13", (t) =>
  runRow(t, ["existing", "unset", "unset", "unset", "exit-13"]));

linuxTest("the launcher exit check runs when an exit listener calls process.exit", async (t) => {
  const dir = await scratch(t);
  await makeFixture(dir, "exit-13", false, { exitListener: true });
  await writeFile(join(dir, "exit-title"), "zq7exit" + randomBytes(6).toString("hex"));
  const { status } = await launch(dir, { ...environment(dir), PMS_PROOF_DIR: "fixture" }, {});
  assert.equal(status, 13);
  assert.equal(await present(join(dir, "launcher-exit-checked")), true);
  assert.equal(await readFile(join(dir, "leak"), "utf8"), "launcher exit title");
});

linuxTest("launcher trace resolves the worker path under symlinked scratch", (t) =>
  runRow(t, ["existing", "unset", "unset", "unset", "accepted"], { symlinked: true }));

linuxTest("launcher retains bare-environment acceptance and refusal", async (t) => {
  for (const image of ["unset", "split"]) {
    await t.test(image, (t) => runRow(t, ["unset", image, "unset", "unset", "accepted"], { configured: false }));
  }
});

linuxTest("proof launcher handles inherited names and a pending native signal", async (t) => {
  const padding = Object.fromEntries(Array.from({ length: 24 }, (_, i) => ["PROOF_PADDING_" + i + "_" + "a".repeat(64_000), "discard"]));
  for (const [name, extra] of [
    ["large environment", padding], ["newline name", { "fixture\nname": "discard" }], ["glob name", { "fixture*": "discard" }],
  ]) await t.test(name, (t) => runRow(t, ["unset", "unset", "unset", "unset", "accepted"], { extraEnv: extra }));
  for (const outcome of ["native", "native-next"]) {
    await t.test(outcome, (t) => runRow(t, ["existing", "unset", "unset", "unset", outcome]));
  }
});

linuxTest("pnpm PID-only cancellation waits for running-worker cleanup", async (t) => {
  for (const signal of Object.keys(signalStatus)) {
    await t.test(signal, (t) => runRow(t, ["existing", "unset", "unset", "unset", "running-" + signal]));
  }
});

linuxTest("the recipe hook leaves a Bash pnpm shim alone", (t) =>
  runRow(t, ["existing", "unset", "unset", "on", "SIGHUP"], { bashShim: true }));

linuxTest("pnpm fixtures discard inherited Bash startup modes", async (t) => {
  for (const inheritedShellEnv of [{ POSIXLY_CORRECT: "1" }, { SHELLOPTS: "posix" }]) {
    await t.test(Object.keys(inheritedShellEnv)[0], (t) =>
      runRow(t, ["existing", "unset", "unset", "on", "SIGHUP"], { inheritedShellEnv }));
  }
});

test("the held-start gate requires every thread to be job-stopped", async (t) => {
  const taskDir = await scratch(t);
  for (const tid of ["1", "2"]) {
    await mkdir(join(taskDir, tid));
    await writeFile(join(taskDir, tid, "status"), "State:\tT (stopped)\n");
  }
  assert.equal(await allThreadsStopped(taskDir), true);
  for (const state of ["t (tracing stop)", "S (sleeping)"]) {
    await writeFile(join(taskDir, "2", "status"), "State:\t" + state + "\n");
    assert.equal(await allThreadsStopped(taskDir), false);
  }
});
