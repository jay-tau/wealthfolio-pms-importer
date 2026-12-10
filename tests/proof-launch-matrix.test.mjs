import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { launchProof } from "../spike/proof.mjs";
import { DEFAULT_IMAGE } from "../spike/safety.mjs";

test("proof entrypoint latches the first signal before spawn returns and forwards the input through stdin", async () => {
  const signals = new EventEmitter();
  const errors = [];
  const kills = [];
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.kill = (event) => kills.push(event);
  child.stdin.end = (data) => {
    assert.equal(data, "fixture directory");
    signals.emit("SIGINT");
    assert.equal(signals.listenerCount("SIGHUP"), 1);
    child.emit("close", 7);
  };
  const start = (node, args, { env, stdio }) => {
    assert.equal(node, process.execPath);
    assert.match(args.at(-1), /proof-worker\.mjs$/);
    assert.deepEqual(env, { PATH: "/bin", PMS_PROOF_DEBUG_CONSOLE: "1" });
    assert.deepEqual(stdio, ["pipe", "inherit", "inherit"]);
    signals.emit("SIGTERM");
    return child;
  };
  assert.equal(await launchProof({ env: { PATH: "/bin", PMS_PROOF_DIR: "fixture directory", PMS_SPIKE_IMAGE: "",
    PMS_SPIKE_PORT: "", PMS_PROOF_DEBUG_CONSOLE: "1" }, signals, start }), 143);
  assert.deepEqual(kills, ["SIGTERM"]);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
  assert.equal(await launchProof({ env: { PMS_SPIKE_IMAGE: "override" }, start: () => assert.fail("spawned worker"),
    stderr: (line) => errors.push(JSON.parse(line)) }), 1);
  assert.deepEqual(errors, [{ verdict: "FAIL", code: "image-override" }]);
});

test("proof entrypoint keeps waiting for the worker to close after an error", async () => {
  const signals = new EventEmitter();
  const errors = [];
  const child = new EventEmitter();
  const ended = new Promise((resolve) => {
    child.stdin = Object.assign(new EventEmitter(), { end: resolve });
  });
  const result = launchProof({ env: {}, signals, start: () => child, stderr: (line) => errors.push(JSON.parse(line)) });
  await ended;
  child.emit("error", new Error("fixture message"));
  await new Promise(setImmediate);
  assert.equal(signals.listenerCount("SIGTERM"), 1);
  child.emit("close", 0);
  assert.equal(await result, 1);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
  assert.deepEqual(errors, [{ verdict: "FAIL", code: "worker" }]);
});

const axes = [
  ["existing", "missing", "empty", "unset"],
  ["unset", "empty", "split", "spaces", "newlines", "tagged", "pinned"],
  ["unset", "empty", "on"],
  ["unset", "empty", "on"],
  ["accepted", "failed", "killed", "spawn-error", "SIGINT", "SIGTERM", "SIGHUP", "during-spawn"],
];
const product = (axes) => axes.reduce((rows, axis) => rows.flatMap((row) => axis.map((value) => [...row, value])), [[]]);
const pairs = (row) => row.flatMap((left, i) => row.slice(i + 1).map((right, j) => JSON.stringify([i, i + j + 1, left, right])));
const refused = (image) => image !== "unset" && image !== "empty";
const coverage = (row) => {
  const keys = pairs(row);
  if (!refused(row[1])) {
    // An override can veto the requested worker behavior. Exercise the same
    // pairs with the override guard open as well.
    for (const i of [0, 1, 2, 3]) keys.push(JSON.stringify(["exercised", i, row[i], row[4]]));
  }
  return keys;
};

function launchRows() {
  const candidates = product(axes);
  // Keep the flag grids for successful and refused launches. Seed the remaining timing
  // and error cases, then add only rows that cover missing pairs.
  const rows = candidates.filter(([, , , , outcome]) => outcome === "accepted");
  rows.push(
    ["existing", "unset", "unset", "on", "failed"],
    ["existing", "unset", "unset", "on", "killed"],
    ["existing", "unset", "unset", "unset", "failed"],
    ["existing", "unset", "unset", "unset", "killed"],
    ["existing", "unset", "unset", "unset", "spawn-error"],
    ...["SIGINT", "SIGTERM", "SIGHUP"].flatMap((signal) => ["empty", "on"].map((debug) =>
      ["existing", "unset", "unset", debug, signal])),
    ["existing", "unset", "unset", "unset", "during-spawn"],
  );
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
const recipe = "exec sh spike/proof-launch.sh";
const packageManager = JSON.parse(await readFile("package.json", "utf8")).packageManager;
const traceArgs = ["-D", "-f", "-e", "trace=execve,execveat", "-s", "65535", "-xx"];
const preImport = "data:text/javascript,process.kill(process.pid,%22SIGTERM%22)";
const signalStatus = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
const settings = [
  "PATH", "HOME", "PMS_PROOF_DIR", "PMS_PROOF_OFFLINE_ONLY", "PMS_PROOF_DEBUG_CONSOLE",
  "PMS_SPIKE_IMAGE", "PMS_SPIKE_PORT", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "PLAYWRIGHT_BROWSERS_PATH",
];
const split = [...settings.map((name) => name + "=$" + "{" + name + "}"), "node", nodeFlag, proofScript].join(" ");
const environment = (dir) => ({ PATH: dirname(process.execPath) + ":/usr/bin", HOME: dir });
const strace = spawnSync("strace", ["-V"], { env: environment("/var/tmp"), stdio: "ignore" }).status === 0;
const workerSource = `
import { existsSync, writeFileSync } from "node:fs";
writeFileSync("worker-imported", "");
const waiting = existsSync("stub-wait");
let cleanup;
if (waiting) {
  cleanup = new Promise((resolve) => {
    const deadline = setTimeout(() => process.exit(92), 5000);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => {
      clearTimeout(deadline);
      resolve(signal);
    });
  });
  console.log("worker-ready");
}
let directory = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) directory += chunk;
const input = JSON.stringify({ directory, env: process.env });
writeFileSync("worker-input.json", input);
if (waiting) {
  const signal = await cleanup;
  await new Promise((resolve) => setTimeout(resolve, 40));
  writeFileSync("cleaned-" + signal, "done");
  process.exitCode = 37;
} else {
  console.log(input);
  if (existsSync("stub-fail")) process.exitCode = 1;
}
`;

async function scratch(t) {
  const dir = await mkdtemp("/var/tmp/pms-proof-launch-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeFixture(dir, outcome) {
  const spike = join(dir, "spike");
  await mkdir(spike);
  for (const file of ["proof-launch.sh", "proof-safety.mjs", "safety.mjs"]) {
    await copyFile(join("spike", file), join(spike, file));
  }
  const launcher = await readFile(proofScript, "utf8");
  const entry = "process.exitCode = await launchProof();";
  assert.ok(launcher.includes(entry));
  await writeFile(join(dir, proofScript), launcher.replace(entry,
    'process.exitCode = await launchProof((await import("./fixture.mjs")).options);'));
  const signal = signalStatus[outcome] ? outcome : "";
  await writeFile(join(spike, "fixture.mjs"), [
    'import { spawn } from "node:child_process";',
    'import { existsSync, writeFileSync } from "node:fs";',
    'writeFileSync("launcher.json", JSON.stringify({ env: process.env, pid: process.pid }));',
    'const outcome = ' + JSON.stringify(outcome) + ';',
    'const signal = ' + JSON.stringify(signal) + ';',
    'export const options = {',
    '  start(command, args, options) {',
    '    writeFileSync("spawn-called", "");',
    '    if (outcome === "spawn-error") options = { ...options, cwd: "nonexistent-worker-cwd" };',
    '    if (outcome === "killed") args = ["--import", ' + JSON.stringify(preImport) + ', ...args];',
    '    const worker = spawn(command, args, options);',
    '    worker.once("spawn", () => writeFileSync("spawned", ""));',
    '    if (outcome === "during-spawn") {',
    '      const wait = new Int32Array(new SharedArrayBuffer(4));',
    '      const deadline = Date.now() + 5000;',
    '      while (!existsSync("release-spawn") && Date.now() < deadline) Atomics.wait(wait, 0, 0, 10);',
    '      writeFileSync("spawn-returned", "");',
    '    }',
    '    return worker;',
    '  },',
    '};',
    'if (signal) options.pause = () => new Promise((resolve) => {',
    '  const watchdog = setTimeout(() => { throw new Error("signal watchdog"); }, 5000);',
    '  process.once(signal, () => { clearTimeout(watchdog); resolve(); });',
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
  await writeFile(join(dir, workerScript), workerSource);
  if (outcome === "failed") await writeFile(join(dir, "stub-fail"), "");
  if (outcome === "during-spawn" || outcome.startsWith("running-")) await writeFile(join(dir, "stub-wait"), "");
}

async function launch(dir, env, cancel, ready, during) {
  const trace = join(dir, "execve.log");
  let command = "sh";
  let args = [script];
  let expected = [["sh", script]];
  if (cancel) {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "fixture-launcher", private: true, packageManager,
      scripts: { "fixture-proof": recipe } }));
    const bashEnv = join(dir, "recipe-env");
    await writeFile(bashEnv, 'trap ":" EXIT\nexport PATH="$FIXTURE_PATH"\n');
    let recipeShell = "/bin/bash";
    expected = [[recipeShell, "-c", recipe], ...expected];
    if (strace) {
      // Detached tracing leaves the real recipe shell as pnpm's direct child.
      const wrapper = join(dir, "trace-recipe");
      await writeFile(wrapper, '#!/bin/sh\nexec strace ' + traceArgs.join(" ") + ' -o "$FIXTURE_TRACE" /bin/bash "$@"\n', { mode: 0o700 });
      recipeShell = wrapper;
    }
    command = "pnpm";
    args = ["--config.script-shell=" + recipeShell, "--silent", "run", "fixture-proof"];
    env = { ...env, PATH: process.env.PATH, BASH_ENV: bashEnv, FIXTURE_PATH: env.PATH, FIXTURE_TRACE: trace,
      npm_config_manage_package_manager_versions: "false", npm_config_update_notifier: "false" };
  } else if (strace) {
    command = "strace";
    args = [...traceArgs, "-o", trace, "sh", script];
  }
  const child = spawn(command, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  const result = once(child, "close");
  const readAll = async (stream) => {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  const stdout = readAll(child.stdout);
  const stderr = readAll(child.stderr);
  let cancellationError;
  if (ready) {
    const lines = createInterface({ input: child.stdout });
    try {
      const line = await Promise.race([once(lines, "line"), result.then(() => [])]);
      assert.equal(line[0], ready);
      // The pinned pnpm forwards INT and TERM. HUP targets its Node recipe PID.
      const delivered = cancel === "SIGHUP"
        ? process.kill(JSON.parse(await readFile(join(dir, "launcher.json"), "utf8")).pid, cancel)
        : child.kill(cancel);
      assert.equal(delivered, true);
      if (during) {
        await sleep(50);
        await assert.rejects(stat(join(dir, "spawn-returned")), { code: "ENOENT" });
      }
    } catch (error) {
      cancellationError = error;
    } finally {
      lines.close();
      if (during) await writeFile(join(dir, "release-spawn"), "");
    }
  }
  const [[status, signal], out, err] = await Promise.all([result, stdout, stderr]);
  if (cancellationError) throw cancellationError;
  return { status, signal, out, err, trace, expected };
}

const present = (path) => stat(path).then(() => true, (error) => {
  if (error.code !== "ENOENT") throw error;
  return false;
});

async function assertTrace(trace, expected, privateValues) {
  const entries = (await readFile(trace, "utf8")).split("\n").flatMap((line) => {
    const list = /exec(?:ve|veat)\(.*?\[(.*?)\], 0x/.exec(line)?.[1];
    if (list === undefined) return [];
    return [[...list.matchAll(/"((?:\\x[0-9a-f]{2})*)"/g)].map(([, bytes]) => Buffer.from(bytes.replaceAll("\\x", ""), "hex"))];
  });
  for (const argv of entries) {
    for (const arg of argv) {
      for (const value of privateValues) assert.ok(!arg.includes(value), "no private bytes in argv");
    }
  }
  // PATH resolution can repeat the same argv for multiple exec attempts.
  const decoded = entries.map((args) => args.map((arg) => arg.toString("utf8")));
  const actual = decoded.filter((args, i) => i === 0 || JSON.stringify(args) !== JSON.stringify(decoded[i - 1]));
  assert.deepEqual(actual, expected, "each exec argv matches the expected launcher chain");
}

async function runRow(t, [folder, image, offline, debug, outcome], { extraEnv = {}, symlinked = false, configured = true } = {}) {
  const root = await scratch(t);
  const dir = symlinked ? join(root, "scratch-alias") : root;
  if (symlinked) await symlink(root, dir);
  await makeFixture(dir, outcome);
  const marker = (name) => "zq7" + name + randomBytes(6).toString("hex");
  const mark = Object.fromEntries(["folder", "drop", "missing", "image", "host", "context", "config", "browser"]
    .map((name) => [name, marker(name)]));
  const existing = join(dir, "fictional " + mark.folder + " 雪 $HOME \\path \"double\" 'single'\t\n  ");
  const drop = join(existing, "01 " + mark.drop);
  const missing = join(dir, mark.missing + " missing exports");
  await mkdir(drop, { recursive: true });
  const imageValues = { unset: undefined, empty: "", split: "fixture " + mark.image + " image:1",
    spaces: "   ", newlines: "\n\n\n", tagged: "fixture/image:1", pinned: DEFAULT_IMAGE };
  const flags = { unset: undefined, empty: "", on: "1" };
  const location = configured ? {
    DOCKER_HOST: "unix:///fixture " + mark.host + " 接口.sock",
    DOCKER_CONTEXT: "fixture-大阪 " + mark.context + " $HOME \\context \t",
    DOCKER_CONFIG: "/fixture/'équipe'\n" + mark.config,
    PLAYWRIGHT_BROWSERS_PATH: '/fixture/"δοκιμή"\\' + mark.browser + "\\dir",
  } : {};
  const directory = { existing, missing, empty: "", unset: undefined }[folder];
  const options = {
    PMS_PROOF_DIR: directory,
    PMS_SPIKE_IMAGE: imageValues[image],
    PMS_PROOF_OFFLINE_ONLY: flags[offline],
    PMS_PROOF_DEBUG_CONSOLE: flags[debug],
    PMS_SPIKE_PORT: configured ? "19001" : undefined,
  };
  const before = Object.hasOwn(signalStatus, outcome);
  const during = outcome === "during-spawn";
  const running = outcome.startsWith("running-");
  const native = outcome.startsWith("native");
  const override = refused(image) && !before && !native;
  const cancel = before ? outcome : during ? "SIGTERM" : running ? outcome.slice("running-".length) : undefined;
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
  const privateValues = [existing, drop, missing, ...Object.values(mark), ...Object.values(location), imageValues[image], heap]
    .filter(Boolean).map((value) => Buffer.from(value));

  const { status, signal, out, err, trace, expected } = await launch(dir, env, cancel, ready, during);
  for (const value of privateValues) assert.ok(!err.includes(value), "no private bytes in stderr");
  assert.equal(signal, null);
  const expectedStatus = before ? signalStatus[outcome] : native ? 143 : override ? 1
    : during || running ? signalStatus[cancel] : outcome === "accepted" ? 0 : 1;
  assert.equal(status, expectedStatus);
  const expectedError = override ? '{"verdict":"FAIL","code":"image-override"}\n'
    : outcome === "spawn-error" && attempted ? '{"verdict":"FAIL","code":"worker"}\n' : "";
  assert.equal(err.toString(), expectedError);
  const expectedOutput = ready ? ready + "\n" : imported ? expectedInput + "\n" : "";
  assert.equal(out.toString(), expectedOutput);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "launcher.json"), "utf8")).env,
    Object.fromEntries(settings.map((key) => [key, allowed[key] ?? ""])));
  for (const [file, want] of [["spawn-called", attempted], ["spawned", spawned], ["worker-imported", imported]]) {
    assert.equal(await present(join(dir, file)), want, file);
  }
  if (imported) assert.equal(await readFile(join(dir, "worker-input.json"), "utf8"), expectedInput);
  if ((during || running) && imported) assert.equal(await readFile(join(dir, "cleaned-" + cancel), "utf8"), "done");
  if (strace) {
    expected.push(["env", "-i", "-S", split], ["node", nodeFlag, proofScript]);
    if (spawned) expected.push([
      process.execPath, ...(outcome === "killed" ? ["--import", preImport] : []), nodeFlag, await realpath(join(dir, workerScript)),
    ]);
    await assertTrace(trace, expected, privateValues);
  }
  assert.equal(await readFile(heap, "utf8"), "fixture heap");
}

const rows = launchRows();
for (const row of rows) {
  test("launcher matrix: " + row.join(" / "), (t) => runRow(t, row));
}

test("launcher trace resolves the worker path under symlinked scratch", (t) =>
  runRow(t, ["existing", "unset", "unset", "unset", "accepted"], { symlinked: true }));

test("launcher retains bare-environment acceptance and refusal", async (t) => {
  for (const image of ["unset", "split"]) {
    await t.test(image, (t) => runRow(t, ["unset", image, "unset", "unset", "accepted"], { configured: false }));
  }
});

test("proof launcher handles inherited names and a pending native signal", async (t) => {
  const padding = Object.fromEntries(Array.from({ length: 24 }, (_, i) => ["PROOF_PADDING_" + i + "_" + "a".repeat(64_000), "discard"]));
  for (const [name, extra] of [
    ["large environment", padding], ["newline name", { "fixture\nname": "discard" }], ["glob name", { "fixture*": "discard" }],
  ]) await t.test(name, (t) => runRow(t, ["unset", "unset", "unset", "unset", "accepted"], { extraEnv: extra }));
  for (const outcome of ["native", "native-next"]) {
    await t.test(outcome, (t) => runRow(t, ["existing", "unset", "unset", "unset", outcome]));
  }
});

test("pnpm PID-only cancellation waits for running-worker cleanup", async (t) => {
  for (const signal of Object.keys(signalStatus)) {
    await t.test(signal, (t) => runRow(t, ["existing", "unset", "unset", "unset", "running-" + signal]));
  }
});
