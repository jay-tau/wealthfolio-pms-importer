import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { argon2Sync, randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { ADDON_ID, CHECK_IDS, accountKey, digestOf, fingerprintOf, intervalKey, serializeRecord } from "../src/core/index.ts";
import { SALT_KEY, clientKey, normaliseActivities } from "../src/host/index.ts";
import { checkpointOf } from "../spike/proof-accounts.ts";
import { launchProof } from "../spike/proof.mjs";
import { runProof } from "../spike/proof-worker.mjs";
import { realhost, runPrivateBuild } from "../spike/realhost-runner.mjs";
import { DEFAULT_IMAGE, PROXY_VARIABLES } from "../spike/safety.mjs";

async function scratch(t) {
  const dir = await mkdtemp("/var/tmp/pms-proof-wiring-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function shellProofFixture(t, launchOptions) {
  const dir = await scratch(t);
  const spike = join(dir, "spike");
  await mkdir(spike);
  for (const file of ["proof-launch.sh", "proof-safety.mjs", "safety.mjs"]) {
    await copyFile(join("spike", file), join(spike, file));
  }
  let launcher = await readFile("spike/proof.mjs", "utf8");
  if (launchOptions) launcher = launcher.replace("process.exitCode = await launchProof();",
    (entry) => entry.replace("launchProof()", launchOptions));
  await writeFile(join(spike, "proof.mjs"), [
    'import { existsSync, writeFileSync } from "node:fs";',
    'writeFileSync("launcher-env.json", JSON.stringify(process.env));',
    'writeFileSync("launcher-pid", String(process.pid));',
    launcher,
  ].join("\n"));
  await writeFile(join(spike, "proof-worker.mjs"), `
import { existsSync, writeFileSync } from "node:fs";
writeFileSync("worker-imported", "");
// A test that cancels a running worker asks for this waiting mode with a file, so debug mode stays free.
if (existsSync("stub-wait")) {
  const deadline = setTimeout(() => process.exit(92), 3000);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => {
    clearTimeout(deadline);
    setTimeout(() => {
      writeFileSync("cleaned-" + signal, "done");
      process.exit(37);
    }, 40);
  });
  writeFileSync("worker-started", "");
  console.log("worker-ready");
}
let directory = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) directory += chunk;
console.log(JSON.stringify({ directory, env: process.env }));
`);
  return dir;
}

const fixtureEnv = (dir) => ({ PATH: `${dirname(process.execPath)}:/usr/bin`, HOME: dir });
const launcherEnv = async (dir) => JSON.parse(await readFile(join(dir, "launcher-env.json"), "utf8"));
const emptySettings = {
  PMS_PROOF_DIR: "", PMS_PROOF_OFFLINE_ONLY: "", PMS_PROOF_DEBUG_CONSOLE: "", PMS_SPIKE_IMAGE: "", PMS_SPIKE_PORT: "",
  DOCKER_HOST: "", DOCKER_CONTEXT: "", DOCKER_CONFIG: "", PLAYWRIGHT_BROWSERS_PATH: "",
};

test("proof shell sanitizes the first Node environment and preserves the exact worker input", async (t) => {
  const dir = await shellProofFixture(t);
  const { scripts } = JSON.parse(await readFile("package.json", "utf8"));
  assert.equal(scripts.proof, "exec sh spike/proof-launch.sh");
  const base = fixtureEnv(dir);
  // Whole-word markers, random for each run so no install path can contain one by chance. Each stays
  // visible in argv even if the shell splits the value that carries it.
  const mark = Object.fromEntries(["priv", "accept", "host", "ctx", "cfg", "browser", "img", "real", "drop", "missing"]
    .map((key) => [key, `zq7${key}${randomBytes(4).toString("hex")}`]));
  const settings = {
    // Each setting with whitespace carries its own whole-word marker, visible in argv if the shell splits it.
    DOCKER_HOST: `unix:///fixture ${mark.host} 接口.sock`, DOCKER_CONTEXT: `fixture-大阪 ${mark.ctx} $HOME \\context \t`,
    DOCKER_CONFIG: `/fixture/'équipe'\n${mark.cfg}`, PLAYWRIGHT_BROWSERS_PATH: `/fixture/"δοκιμή"\\${mark.browser}\\dir`,
    PMS_PROOF_OFFLINE_ONLY: "1", PMS_SPIKE_PORT: "19001",
  };
  // An existing absolute folder with a drop, as a real run passes.
  const directory = join(dir, `fictional ${mark.priv} path 雪 $HOME \\folder "double" 'single' \t\n  `);
  await mkdir(directory);
  const acceptedDrop = join(directory, `01 ${mark.accept} week`);
  await mkdir(acceptedDrop);
  const heap = join(dir, "fixture.heap");
  await writeFile(heap, "fixture heap");
  const blocked = {
    NODE_OPTIONS: "--invalid", NODE_DEBUG: "child_process", NODE_V8_COVERAGE: dir,
    DEBUG: "fixture-debug", PWDEBUG: "1", SELENIUM_REMOTE_URL: "fixture-remote",
    HTTP_PROXY: "fixture-proxy", PROOF_ARBITRARY_VARIABLE: "fixture-arbitrary", GAWK_PERSIST_FILE: heap,
  };
  const env = { ...base, ...settings, PMS_PROOF_DIR: directory, ...blocked };
  const launch = (env) => {
    const run = spawnSync("sh", ["spike/proof-launch.sh"], { cwd: dir, encoding: "utf8", env });
    assert.equal(run.status, 0);
    assert.equal(run.stderr, "", "a successful launch writes nothing to stderr");
    return JSON.parse(run.stdout);
  };
  assert.deepEqual(launch(env), { directory, env: { ...base, ...settings } });
  assert.deepEqual(await launcherEnv(dir), { ...base, ...emptySettings, ...settings, PMS_PROOF_DIR: directory });

  // Accepted launches with the populated folder: offline unset, empty and on, debug off and on. Each exits 0
  // with nothing on stderr, traced or not.
  const { PMS_PROOF_OFFLINE_ONLY: _offline, ...settingsOnline } = settings;
  const { PMS_PROOF_OFFLINE_ONLY: _envOffline, ...envOnline } = env;
  const accepted = [];
  for (const offline of [undefined, "", "1"]) {
    for (const debug of [undefined, "", "1"]) {
      const { PMS_PROOF_DEBUG_CONSOLE: _debug, ...envBase } = envOnline;
      accepted.push({
        env: { ...envBase, ...(offline === undefined ? {} : { PMS_PROOF_OFFLINE_ONLY: offline }), ...(debug === undefined ? {} : { PMS_PROOF_DEBUG_CONSOLE: debug }) },
        expected: { ...base, ...settingsOnline, ...(offline ? { PMS_PROOF_OFFLINE_ONLY: offline } : {}), ...(debug ? { PMS_PROOF_DEBUG_CONSOLE: debug } : {}) },
      });
    }
  }
  for (const { env: caseEnv, expected } of accepted) assert.deepEqual(launch(caseEnv), { directory, env: expected });

  for (const env of [base, { ...base, ...emptySettings }]) {
    assert.deepEqual(launch(env), { directory: "", env: base });
    assert.deepEqual(await launcherEnv(dir), { ...base, ...emptySettings });
  }
  assert.equal(await readFile(heap, "utf8"), "fixture heap");

  // Any nonempty image override is refused, offline or not, before the worker starts.
  const image = `fixture ${mark.img} image:1`;
  // Every image value, with offline mode on and off and debug on and off, plus the bare environment.
  // The populated rows point at an existing absolute folder, as a real run would.
  const realDirectory = await mkdtemp(join(dir, `${mark.real} exports `));
  const drop = join(realDirectory, `01 ${mark.drop} week`);
  await mkdir(drop);
  const missingDirectory = join(dir, `${mark.missing} exports`);
  // The whole grid: an existing folder with a drop, a missing folder and no folder, every image value,
  // offline mode on and off, and debug on and off.
  const refusals = [{ ...base, PMS_SPIKE_IMAGE: image }];
  for (const folder of [realDirectory, missingDirectory, ""]) {
    for (const value of [image, "   ", "\n\n\n", "fixture/image:1", DEFAULT_IMAGE]) {
      for (const offline of ["1", ""]) {
        for (const debug of ["", "1"]) {
          refusals.push({ ...env, PMS_PROOF_DIR: folder, PMS_PROOF_OFFLINE_ONLY: offline, PMS_PROOF_DEBUG_CONSOLE: debug, PMS_SPIKE_IMAGE: value });
        }
      }
    }
  }
  for (const refusedEnv of refusals) {
    await rm(join(dir, "worker-imported"), { force: true });
    const refused = spawnSync("sh", ["spike/proof-launch.sh"], { cwd: dir, encoding: "utf8", env: refusedEnv });
    assert.equal(refused.status, 1);
    assert.equal(refused.stderr, '{"verdict":"FAIL","code":"image-override"}\n');
    assert.equal(refused.stdout, "");
    await assert.rejects(stat(join(dir, "worker-imported")), { code: "ENOENT" }, "the worker never starts");
  }

  await t.test("the env split string carries literal placeholders and no private values", async (t) => {
    if (spawnSync("strace", ["-V"], { stdio: "ignore", env }).error?.code === "ENOENT") {
      t.skip("strace is unavailable");
      return;
    }
    const hex = (value) => [...Buffer.from(value)].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("");
    // Only the argv arrays of execve and execveat records, not the executable pathnames. With -xx every
    // byte inside a string is escaped, so the first "]" closes the array.
    const argvOf = async (file) => (await readFile(file, "utf8")).split("\n")
      .map((line) => /exec(?:ve|veat)\(.*?\[(.*?)\], 0x/.exec(line)?.[1] ?? "").join("\n");
    // The worker is the exec whose script argument ends in proof-worker.mjs.
    const worker = `${hex("proof-worker.mjs")}"`;
    // Each exec's argv, decoded. A PATH search repeats one argv, so consecutive repeats collapse. Comparing
    // the whole list catches a private value in any encoding, not only the raw bytes searched below.
    const execsOf = async (file) => {
      const all = (await readFile(file, "utf8")).split("\n").flatMap((line) => {
        const list = /exec(?:ve|veat)\(.*?\[(.*?)\], 0x/.exec(line)?.[1];
        return list === undefined ? [] : [[...list.matchAll(/"((?:\\x[0-9a-f]{2})*)"/g)]
          .map(([, bytes]) => Buffer.from(bytes.replaceAll("\\x", ""), "hex").toString("utf8"))];
      });
      return all.filter((argv, i) => i === 0 || JSON.stringify(argv) !== JSON.stringify(all[i - 1]));
    };
    const split = /'([^']*)'/.exec(await readFile(join(dir, "spike", "proof-launch.sh"), "utf8"))[1];
    const launcherExecs = [["sh", "spike/proof-launch.sh"], ["env", "-i", "-S", split],
      ["node", "--disable-warning=ExperimentalWarning", "spike/proof.mjs"]];
    const acceptedExecs = [...launcherExecs,
      [process.execPath, "--disable-warning=ExperimentalWarning", join(dir, "spike", "proof-worker.mjs")]];
    const privateValues = [directory, mark.priv, acceptedDrop, mark.accept, mark.host, mark.ctx, mark.cfg, mark.browser,
      settings.DOCKER_HOST, settings.DOCKER_CONTEXT, settings.DOCKER_CONFIG, settings.PLAYWRIGHT_BROWSERS_PATH];
    // Every accepted case traced: the last trace stays in `log` for the checks below.
    const log = join(dir, "execve.log");
    let trace;
    for (const { env: caseEnv, expected } of accepted) {
      const run = spawnSync("strace", ["-f", "-e", "trace=execve,execveat", "-s", "65535", "-xx", "-o", log, "sh", "spike/proof-launch.sh"],
        { cwd: dir, encoding: "utf8", env: caseEnv });
      assert.equal(run.status, 0);
      assert.equal(run.stderr, "", "a traced accepted launch writes nothing to stderr");
      assert.deepEqual(JSON.parse(run.stdout), { directory, env: expected });
      trace = await argvOf(log);
      assert.deepEqual(await execsOf(log), acceptedExecs, "each exec's argv is exactly the expected one");
      assert.ok(trace.includes(worker), "trace reaches the stub worker");
      for (const value of privateValues) assert.ok(!trace.includes(hex(value)), "each exec keeps private fixture values out of argv");
    }
    assert.ok(trace.includes(`"${hex("-i")}", "${hex("-S")}"`));
    for (const name of [...Object.keys(base), ...Object.keys(emptySettings)]) {
      assert.ok(trace.includes(hex(name + "=${" + name + "}")), "env argv contains the literal placeholder");
    }
    // Executable pathnames are in the raw record: no exec of any awk.
    assert.ok(!(await readFile(log, "utf8")).includes(`${hex("/awk")}"`), "no awk process runs");
    assert.equal(await readFile(heap, "utf8"), "fixture heap");

    // Every refusal keeps the image and every other private value out of argv too, offline or not.
    const refusedLog = join(dir, "execve-refused.log");
    for (const refusedEnv of refusals) {
      const refused = spawnSync("strace", ["-f", "-e", "trace=execve,execveat", "-s", "65535", "-xx", "-o", refusedLog, "sh", "spike/proof-launch.sh"],
        { cwd: dir, encoding: "utf8", env: refusedEnv });
      assert.equal(refused.status, 1);
      assert.equal(refused.stderr, '{"verdict":"FAIL","code":"image-override"}\n');
      assert.equal(refused.stdout, "");
      const refusedTrace = await argvOf(refusedLog);
      assert.deepEqual(await execsOf(refusedLog), launcherExecs, "a refusal execs exactly the launcher chain");
      const own = refusedEnv.PMS_SPIKE_IMAGE;
      // The launcher's own argv has single spaces and no newlines, so even a whitespace-only image can't hide.
      for (const value of [...privateValues, realDirectory, mark.real, drop, mark.drop, missingDirectory, mark.missing, mark.img, own]) {
        assert.ok(!refusedTrace.includes(hex(value)), "a refusal keeps private fixture values out of argv");
      }
      assert.ok(!refusedTrace.includes(worker), "a refusal never execs the worker");
    }
  });
});

test("proof shell starts with a 1.5 MB inherited environment or unusual variable names", async (t) => {
  const dir = await shellProofFixture(t);
  const base = fixtureEnv(dir);
  const large = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [
    `PROOF_PADDING_${i}_${"a".repeat(64_000)}`, "discard",
  ]));
  await writeFile(join(dir, "fixture=bad"), "");
  for (const [label, inherited] of [
    ["large environment", large],
    ["newline in name", { "fixture\nname": "discard" }],
    ["glob in name", { "fixture*": "discard" }],
  ]) {
    const output = execFileSync("sh", ["spike/proof-launch.sh"], { cwd: dir, encoding: "utf8", env: { ...base, ...inherited } });
    assert.deepEqual(JSON.parse(output), { directory: "", env: base }, label);
    assert.deepEqual(await launcherEnv(dir), { ...base, ...emptySettings }, label);
  }
});

test("the default startup pause handles a pending native SIGTERM before spawn", async (t) => {
  for (const deliver of ['process.kill(process.pid, "SIGTERM")', 'setImmediate(() => process.kill(process.pid, "SIGTERM"))']) {
    const dir = await shellProofFixture(t, `launchProof({
      signals: {
        on(signal, handler) {
          process.on(signal, handler);
          if (signal === "SIGHUP") ${deliver};
        },
        off: (signal, handler) => process.off(signal, handler),
      },
      start(...args) {
        writeFileSync("spawn-called", "");
        return spawn(...args);
      },
    })`);
    const { status, signal, stdout } = spawnSync("sh", ["spike/proof-launch.sh"], { cwd: dir, encoding: "utf8", env: fixtureEnv(dir) });
    assert.equal(signal, null);
    assert.equal(status, 143);
    assert.equal(stdout, "");
    await assert.rejects(stat(join(dir, "spawn-called")), { code: "ENOENT" });
  }
});

test("proof exits 1 for an ordinary worker failure or a worker killed before import", async (t) => {
  const failure = await shellProofFixture(t);
  const worker = join(failure, "spike", "proof-worker.mjs");
  await writeFile(worker, (await readFile(worker, "utf8")) + "\nprocess.exitCode = 1;\n");
  // A private folder is set, and a failing worker must still leave stderr empty.
  const launch = async (cwd) => {
    const folder = await mkdtemp(join(cwd, "zq7failfolder "));
    return spawnSync("sh", ["spike/proof-launch.sh"], { cwd, encoding: "utf8", env: { ...fixtureEnv(cwd), PMS_PROOF_DIR: folder } });
  };
  const failed = await launch(failure);
  assert.equal(failed.status, 1);
  assert.equal(failed.signal, null);
  assert.equal(failed.stderr, "");
  assert.equal(await readFile(join(failure, "worker-imported"), "utf8"), "");

  const killed = await shellProofFixture(t, `launchProof({ start: (command, args, options) =>
    spawn(command, ["--import", "data:text/javascript,process.kill(process.pid,%22SIGTERM%22)", ...args], options)
  })`);
  const closed = await launch(killed);
  assert.equal(closed.status, 1);
  assert.equal(closed.signal, null);
  assert.equal(closed.stderr, "");
  assert.equal(closed.stdout, "");
  await assert.rejects(stat(join(killed, "worker-imported")), { code: "ENOENT" });
});

const cancellationStatuses = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]];

async function startPnpmProof(dir, ready, extraEnv = {}) {
  const { packageManager, scripts } = JSON.parse(await readFile("package.json", "utf8"));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "fixture-launcher", private: true, packageManager,
    scripts: { "fixture-proof": scripts.proof } }));
  // Keep the recipe shell alive unless the recipe explicitly execs the launcher.
  const bashEnv = join(dir, "recipe-shell");
  await writeFile(bashEnv, "trap ':' EXIT\n");
  await writeFile(join(dir, "stub-wait"), "");
  const child = spawn("pnpm", ["--config.script-shell=/bin/bash", "--silent", "run", "fixture-proof"], {
    cwd: dir,
    env: { ...process.env, BASH_ENV: bashEnv, PMS_PROOF_DIR: "", PMS_PROOF_DEBUG_CONSOLE: "", PMS_SPIKE_IMAGE: "",
      npm_config_manage_package_manager_versions: "false", npm_config_update_notifier: "false", ...extraEnv },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const first = await Promise.race([once(lines, "line"), exited.then(() => [])]);
  assert.equal(first[0], ready);
  const cancel = async (signal) => {
    // pnpm forwards INT and TERM. Send HUP to the recipe it launched.
    if (signal !== "SIGHUP") return child.kill(signal);
    const launcherPid = Number(await readFile(join(dir, "launcher-pid"), "utf8"));
    return process.kill(launcherPid, signal);
  };
  return { cancel, exited };
}

test("pnpm delivers PID-only cancellation and waits for worker cleanup", async (t) => {
  for (const [signal, status] of cancellationStatuses) {
    const dir = await shellProofFixture(t);
    const { cancel, exited } = await startPnpmProof(dir, "worker-ready");
    assert.equal(await cancel(signal), true);
    assert.deepEqual(await exited, [status, null], signal);
    assert.equal(await readFile(join(dir, `cleaned-${signal}`), "utf8"), "done", signal);
  }
});

test("pnpm cancellation before spawn exits with the signal status without starting a worker", async (t) => {
  // Debug off and on: debug mode must not skip the pre-spawn cancellation check.
  for (const [signal, status, debug] of cancellationStatuses.flatMap((row) => [[...row, ""], [...row, "1"]])) {
    const dir = await shellProofFixture(t, `launchProof({ pause: () => {
      console.log("before-spawn");
      return new Promise((resolve) => setTimeout(resolve, 250));
    }, start: (...args) => {
      writeFileSync("spawn-called", "");
      return spawn(...args);
    } })`);
    const { cancel, exited } = await startPnpmProof(dir, "before-spawn", { PMS_PROOF_DEBUG_CONSOLE: debug });
    assert.equal(await cancel(signal), true);
    assert.deepEqual(await exited, [status, null], `${signal} debug=${debug}`);
    await assert.rejects(stat(join(dir, "spawn-called")), { code: "ENOENT" });
    await assert.rejects(stat(join(dir, "worker-started")), { code: "ENOENT" });
  }
});

test("pnpm cancellation during spawn still waits for worker cleanup", async (t) => {
  const dir = await shellProofFixture(t, `launchProof({ start: (...args) => {
    const worker = spawn(...args);
    const delay = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 2000;
    while (!existsSync("release-spawn") && Date.now() < deadline) Atomics.wait(delay, 0, 0, 10);
    writeFileSync("spawn-returned", "");
    return worker;
  } })`);
  const { cancel, exited } = await startPnpmProof(dir, "worker-ready");
  try {
    assert.equal(await cancel("SIGTERM"), true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await assert.rejects(stat(join(dir, "spawn-returned")), { code: "ENOENT" });
  } finally {
    await writeFile(join(dir, "release-spawn"), "");
  }
  assert.deepEqual(await exited, [143, null]);
  assert.equal(await readFile(join(dir, "cleaned-SIGTERM"), "utf8"), "done");
});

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

const address = "172.20.0.2";
const image = "sha256:" + "a".repeat(64);
const networkId = "a123abcdef45" + "0".repeat(52);
const container = "b".repeat(64);
function fakeHost({ routeOnUnload = false, onLaunch = async () => {}, missingImage = false, authDisabled = false,
  failCleanup, port = 18088, fullBinary = process.execPath, wantedBinary = fullBinary, fixture = false } = {}) {
  const calls = [];
  const recovery = [];
  let network, logsDir, accept, route, passwordHash, loggedIn, browserCookie, imageChecks = 0, networkRemovals = 0;
  const token = "fixture.cookie.value";
  const refreshedToken = "refreshed.cookie.value";
  const section = (args, key) => args[args.indexOf(key) + 1];
  function run(cmd, args, options) {
    if (cmd === "ip") {
      assert.deepEqual(args, ["-j", "-4", "route", "get", address]);
      calls.push("route");
      return JSON.stringify([{ dst: address, dev: route ?? `br-${networkId.slice(0, 12)}` }]);
    }
    assert.equal(cmd, "docker");
    assert.equal(options.timeout, fixture && args[2] === "create" ? 20 * 60_000 : 30_000);
    if (args[0] === "context") return "unix:///fixture.sock";
    args = args.slice(2);
    if (args[0] === "info") return JSON.stringify({ OSType: "linux", OperatingSystem: "Fixture Linux", SecurityOptions: [] });
    if (args[0] === "create") {
      if (fixture) {
        assert.ok(args.includes("--pull=missing"));
        assert.equal(options.env.DOCKER_DEFAULT_PLATFORM, "linux/arm64");
        throw new Error("stub create");
      }
      network = section(args, "--network");
      assert.ok(!args.includes("--mount"));
      assert.match(section(args, "--tmpfs"), /^\/data:/);
      assert.equal(section(args, "--log-driver"), "none");
      assert.equal(args.at(-1), DEFAULT_IMAGE);
      assert.ok(args.includes("--pull=never"));
      assert.ok(!args.some((arg) => arg.startsWith("WF_AUTH_REQUIRED=")));
      assert.deepEqual(args.filter((arg) => arg.startsWith("WF_CORS_ALLOW_ORIGINS=")), [`WF_CORS_ALLOW_ORIGINS=http://127.0.0.1:${port}`]);
      assert.ok(args.includes("WF_SECRET_KEY"));
      assert.ok(!args.some((arg) => arg.startsWith("WF_SECRET_KEY=")));
      assert.match(options.env.WF_SECRET_KEY, /^[\w+/]{43}=$/);
      assert.ok(args.includes("WF_AUTH_PASSWORD_HASH"));
      assert.ok(!args.some((arg) => arg.startsWith("WF_AUTH_PASSWORD_HASH=")));
      passwordHash = options.env.WF_AUTH_PASSWORD_HASH;
      assert.match(passwordHash, /^\$argon2id\$v=19\$m=4096,t=3,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
      logsDir = args.find((arg) => arg.startsWith("WF_LOGS_DIR=")).slice("WF_LOGS_DIR=".length);
      return container;
    }
    if (args[0] === "image") return image;
    if (args[0] === "inspect") return JSON.stringify(args[2] === "{{json .Config.Env}}" ? PROXY_VARIABLES.map((key) => `${key}=`) : {
      Image: image, HostConfig: { NetworkMode: network, LogConfig: { Type: "none" }, Tmpfs: { "/data": "tmpfs" }, Privileged: false },
      NetworkSettings: { Networks: { [network]: { NetworkID: networkId, IPAddress: address } } },
    });
    if (args[0] === "network") return JSON.stringify({ Id: networkId, Driver: "bridge", Internal: true, EnableIPv6: false });
    if (args[0] === "start") return "";
    if (args.at(-1) === "/proc/net/route") return "Iface Destination\neth0 0014AC";
    if (args.at(-1).endsWith("disable_ipv6")) return "1";
    if (args.at(-1) === "/data/profiles.json") return Buffer.from('{"defaultProfileId":"fixture"}');
    assert.fail(`unexpected command ${args[0]}`);
  }
  const socket = () => Object.assign(new EventEmitter(), {
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit("close");
    },
    pause() {}, unshift() {}, resume() {}, pipe(peer) { return peer; },
  });
  const clients = [];
  const upstream = [];
  function connectClient() {
    const client = Object.assign(socket(), { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", remotePort: 57005, localPort: port });
    clients.push(client);
    accept(client);
    client.emit("data", Buffer.from("GET / HTTP/1.1"));
  }
  const context = new EventEmitter();
  let url;
  const page = Object.assign(new EventEmitter(), {
    context: () => context, setDefaultTimeout() {}, url: () => url,
    frames() { throw new Error("stub frame read failed"); },
    goto: async (target) => {
      if (target !== "about:blank") {
        assert.equal(browserCookie, token);
        browserCookie = refreshedToken;
      }
      url = target;
      if (target === "about:blank" && routeOnUnload) {
        context.emit("console", { text: () => "Object", type: () => "log",
          args: () => [{ evaluate: async (read) => read({ key: "fixture nested argument" }) }] });
        route = "tun0";
        connectClient();
      }
    },
  });
  Object.assign(context, { pages: () => [page], newPage: async () => page, route: async () => {},
    addCookies: async (cookies) => {
      assert.deepEqual(cookies, [{ name: "wf_session", value: token, domain: "127.0.0.1", path: "/api", httpOnly: true, sameSite: "Lax" }]);
      browserCookie = cookies[0].value;
    },
    cookies: async (url) => {
      assert.equal(url, `http://127.0.0.1:${port}/api/v1/`);
      return [{ name: "wf_session", value: browserCookie }];
    },
    close: async () => { calls.push("context close"); } });
  const spawn = (cmd, args, options) => {
    assert.equal(cmd, "docker");
    args = args.slice(2);
    assert.equal(options.timeout, args[0] === "ps" && args.at(-1).startsWith("id=") ? 500 : 30_000);
    if (args[0] === "image") {
      assert.deepEqual(args, ["image", "inspect", DEFAULT_IMAGE]);
      imageChecks++;
      return { status: missingImage ? 1 : 0 };
    }
    if (args[0] === "rm") {
      calls.push("container remove");
      if (failCleanup === "container") return { status: 1, stderr: "PRIVATE_DOCKER_OUTPUT" };
    } else if (args[0] === "network" && args[1] === "rm") {
      calls.push("network remove");
      networkRemovals++;
      if (failCleanup === "network" || failCleanup === "network-once" && networkRemovals === 1) return { status: 1, stderr: "PRIVATE_DOCKER_OUTPUT" };
    } else if (args[0] === "ps") {
      return { status: 0, stdout: failCleanup === "container" ? container : "" };
    } else if (args[0] === "network" && args[1] === "ls" && failCleanup?.startsWith("network")) {
      return { status: 0, stdout: networkId };
    } else assert.fail(`unexpected subprocess ${args[0]}`);
    return { status: 0 };
  };
  return { calls, clients, upstream, connectClient, recovery, get imageChecks() { return imageChecks; }, dependencies: {
    run, spawn, portBusy: async () => false, socketStat: async () => ({ isSocket: () => true }),
    pull: async (cmd, args, options) => {
      assert.equal(cmd, "docker");
      assert.deepEqual(args.slice(2), ["pull", DEFAULT_IMAGE]);
      assert.equal(options.timeout, 20 * 60_000);
      calls.push("pull");
    },
    report: (line) => recovery.push(line),
    http: async (_port, method, path, body, _signal, options) => {
      assert.equal(_port, port);
      if (path.endsWith("/healthz")) { connectClient(); return; }
      if (options?.expectUnauthorized) {
        assert.equal(path, "/api/v1/app/info");
        assert.equal(options.session, undefined);
        if (authDisabled) throw new Error("http");
        return;
      }
      if (path.endsWith("/auth/login")) {
        assert.equal(method, "POST");
        assert.equal(loggedIn, undefined);
        assert.match(body.password, /^[\w-]{43}$/);
        const [, , , , salt, hash] = passwordHash.split("$");
        const tag = argon2Sync("argon2id", { message: body.password, nonce: Buffer.from(salt, "base64"), memory: 4096,
          passes: 3, parallelism: 1, tagLength: 32 });
        assert.ok(tag.equals(Buffer.from(hash, "base64")));
        loggedIn = true;
        options.session.value = token;
        return;
      }
      assert.equal(options.session.value, path.endsWith("/holdings") ? refreshedToken : token);
      if (path.endsWith("/app/info")) return { logsDir };
    },
    relayOptions: {
      readTcp: (path) => {
        assert.equal(path, "/proc/net/tcp");
        return `0: 0100007F:DEAD 0100007F:${port.toString(16).toUpperCase()} 01 0:0 0:0 0 ${process.getuid()} 0 1\n`;
      },
      listen: (onClient) => {
        accept = onClient;
        return Object.assign(new EventEmitter(), { listen(_port, _host, ready) { ready(); },
          close(done) { calls.push("relay close"); done(); } });
      },
      dial() { calls.push("dial"); const peer = socket(); upstream.push(peer); return peer; },
    },
    loadChromium: async () => ({ executablePath: () => fullBinary, launch: async (options) => {
      assert.equal(options.executablePath, wantedBinary);
      assert.equal(options.handleSIGTERM, false);
      assert.ok(options.args.includes(`--proxy-server=socks5://127.0.0.1:${port}`));
      assert.ok(options.args.includes(`--proxy-bypass-list=<-loopback>;127.0.0.1:${port}`));
      calls.push("launch");
      await onLaunch();
      return { newContext: async () => { calls.push("context open"); return context; }, close: async () => { calls.push("browser close"); } };
    } }),
  } };
}

test("production runner rechecks relay connections during unload and closes both ends on mismatch", async (t) => {
  const work = await scratch(t);
  const host = fakeHost({ routeOnUnload: true });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  const scanned = [];
  try {
    await assert.rejects(runner.withServer("ui", Buffer.alloc(0), async () => { host.connectClient(); },
      { symbols: [], onConsole: (messages) => scanned.push(...messages.map(({ args }) => args)) }), { message: "network-route" });
    assert.deepEqual(scanned, [["key", "fixture nested argument"]]);
    assert.deepEqual(host.calls, ["route", "route", "dial", "launch", "context open", "route", "dial", "route",
      "relay close", "context close", "container remove", "network remove", "browser close"]);
    assert.equal(host.clients.length, 3);
    assert.equal(host.upstream.length, 2);
    assert.ok([...host.clients, ...host.upstream].every((socket) => socket.destroyed));
    assert.deepEqual(host.recovery, []);
    assert.equal(host.imageChecks, 1);
    assert.deepEqual((await readdir(work)).sort(), ["tmp", "xdg-cache", "xdg-config"]);
  } finally {
    assert.equal(runner.cleanup(), true);
  }
});

test("private runner pulls the pinned image with a separate deadline and shares one required login", async (t) => {
  const work = await scratch(t);
  const port = 19001;
  const host = fakeHost({ missingImage: true, port });
  const runner = await realhost(work, { privateRun: true, port, dependencies: host.dependencies });
  try {
    assert.equal(await runner.withServer("ui", Buffer.alloc(0), async ({ request }) => {
      await request("GET", "/holdings");
    }, { symbols: [] }), true);
    assert.equal(host.calls[0], "pull");
    assert.equal(host.calls.filter((call) => call === "pull").length, 1);
  } finally {
    assert.equal(runner.cleanup(), true);
  }
  const unprotected = fakeHost({ authDisabled: true });
  const other = await realhost(work, { privateRun: true, port: 18088, dependencies: unprotected.dependencies });
  try {
    await assert.rejects(other.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran without authentication"), { symbols: [] }),
      { message: "authentication" });
    assert.ok(!unprotected.calls.includes("launch"));
  } finally {
    assert.equal(other.cleanup(), true);
  }
});

test("private runner launches an explicit executable from a full or headless-shell installation", async (t) => {
  const work = await scratch(t);
  const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(work, "installed");
  try {
    const { default: { registry: { registry } } } = await import("playwright-core/lib/coreBundle");
    const shell = registry.findExecutable("chromium-headless-shell").executablePath();
    assert.ok(shell.startsWith(join(work, "installed") + "/"));
    await mkdir(dirname(shell), { recursive: true });
    const full = join(work, "full");
    const nonexec = join(work, "nonexec");
    const absent = join(work, "absent");
    await writeFile(full, "fixture", { mode: 0o555 });
    await chmod(full, 0o555);
    await writeFile(nonexec, "fixture", { mode: 0o600 });
    const tryInstall = async (fullBinary, wantedBinary) => {
      const host = fakeHost({ fullBinary, wantedBinary });
      const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
      try {
        const result = runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] });
        if (wantedBinary) assert.equal(await result, true);
        else await assert.rejects(result, { message: "browser-binary" });
        assert.equal(host.calls.includes("launch"), Boolean(wantedBinary));
      } finally {
        assert.equal(runner.cleanup(), true);
      }
    };
    await tryInstall(full, full);
    await tryInstall(absent, null);
    await writeFile(shell, "fixture", { mode: 0o600 });
    await tryInstall(absent, null);
    await chmod(shell, 0o700);
    await tryInstall(full, full);
    await tryInstall(absent, shell);
    await tryInstall(nonexec, shell);
    if (process.getuid() !== 0) {
      const otherExec = join(work, "other-exec-only");
      await writeFile(otherExec, "fixture", { mode: 0o601 });
      await chmod(otherExec, 0o601);
      assert.equal((await stat(otherExec)).uid, process.getuid());
      await tryInstall(otherExec, shell);
    }
    await tryInstall(dirname(shell), shell);
    assert.deepEqual(await readdir(dirname(shell)), [shell.split("/").at(-1)]);
  } finally {
    if (browsersPath === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = browsersPath;
  }
});

test("fixture create pulls a missing platform variant with the long deadline", async (t) => {
  const work = await scratch(t);
  const platform = process.env.DOCKER_DEFAULT_PLATFORM;
  process.env.DOCKER_DEFAULT_PLATFORM = "linux/arm64";
  try {
    const host = fakeHost({ fixture: true });
    const runner = await realhost(work, { port: 18088, dependencies: host.dependencies });
    await assert.rejects(runner.withServer("ui", Buffer.alloc(0), async () => {}), { message: "stub create" });
    assert.equal(runner.cleanup(), true);
    assert.equal(host.imageChecks, 0);
  } finally {
    if (platform === undefined) delete process.env.DOCKER_DEFAULT_PLATFORM;
    else process.env.DOCKER_DEFAULT_PLATFORM = platform;
    if (process.env.TMPDIR === join(work, "tmp")) process.env.TMPDIR = "/var/tmp";
  }
});

test("private runner emits only a recovery record when Docker cleanup remains incomplete", async (t) => {
  const work = await scratch(t);
  for (const failCleanup of ["container", "network", "network-once"]) {
    const host = fakeHost({ failCleanup });
    const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
    assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), false);
    assert.equal(runner.cleanup(), failCleanup === "network-once");
    if (failCleanup === "network-once") {
      assert.deepEqual(host.recovery, []);
      continue;
    }
    assert.equal(host.recovery.length, 1);
    const { containerName, networkName } = JSON.parse(host.recovery[0]);
    assert.match(containerName, /^pms-realhost-[a-f0-9]{16}$/);
    assert.equal(networkName, containerName.replace("realhost", "proof"));
    assert.deepEqual(JSON.parse(host.recovery[0]), { code: "docker-recovery", containerId: container, containerName, networkName });
  }
});

const emptyCheck = { checks: CHECK_IDS.map((check) => ({ check, status: "pass", refusals: [] })), refusals: [], hostRefusals: [] };
const noWrite = { ...emptyCheck, drop: 1, parser: { reports: {} }, importable: false, outcome: "refused", activities: {} };
const offlineResult = { drops: [noWrite], input: [], accounts: [], checkpoints: [], periods: [], symbols: {}, fakeSymbols: {} };

test("proof keeps the setup failure code when Docker cleanup also fails", async (t) => {
  for (const failCleanup of ["network", "network-once", "console"]) {
    const host = fakeHost({ authDisabled: failCleanup !== "console", failCleanup });
    let work;
    const logs = [];
    const status = await runProof("fixture directory", {
      offline: false,
      offlineRun: async () => offlineResult,
      ...(failCleanup === "console" ? { scan: () => { throw new Error("stub scan failed"); } } : {}),
      makeRunner: async (out, options) => {
        work = out;
        t.after(() => rm(out, { recursive: true, force: true }));
        const runner = await realhost(out, { ...options, port: 18088, dependencies: host.dependencies });
        runner.zipOf = async () => Buffer.alloc(0);
        return runner;
      },
      output: (line) => logs.push(line),
    });
    assert.equal(status, 1);
    assert.equal(host.recovery.length, failCleanup === "network" ? 1 : 0);
    const { phaseB } = JSON.parse(await readFile(join(work, "results.json"), "utf8"));
    assert.equal(phaseB.code, failCleanup === "console" ? "page" : "authentication");
    assert.equal(phaseB.cleanup, failCleanup === "network" ? "failed" : undefined);
    assert.ok(logs.includes(JSON.stringify(phaseB)));
    assert.ok(!logs.join("\n").includes("PRIVATE_DOCKER_OUTPUT"));
  }
});

test("worker aborts setup and waits for a pending Chromium launch before removing scratch", async (t) => {
  for (const stage of ["preflight", "port", "pull", "launch"]) {
    const signals = new EventEmitter();
    const logs = [];
    let work, build;
    const interrupt = async () => {
      assert.equal(signals.listenerCount("SIGTERM"), 1);
      signals.emit("SIGTERM");
      signals.emit("SIGINT");
      await new Promise(setImmediate);
      assert.ok((await stat(build)).isDirectory(), "scratch removed while setup was in flight");
    };
    const host = fakeHost({ missingImage: stage === "pull", onLaunch: interrupt });
    if (stage === "preflight") host.dependencies.socketStat = async () => {
      await interrupt();
      return { isSocket: () => true };
    };
    if (stage === "port") {
      let checks = 0;
      host.dependencies.portBusy = async () => {
        if (++checks === 2) await interrupt();
        return false;
      };
    }
    if (stage === "pull") {
      const pull = host.dependencies.pull;
      host.dependencies.pull = async (cmd, args, options) => {
        assert.equal(options.signal.aborted, false);
        await pull(cmd, args, options);
        await interrupt();
        assert.equal(options.signal.aborted, true);
      };
    }
    const status = await runProof("fixture directory", {
      signals, offline: false, offlineRun: async () => offlineResult,
      makeRunner: async (out, options) => {
        work = out;
        build = options.scratch;
        t.after(() => rm(out, { recursive: true, force: true }));
        t.after(() => rm(build, { recursive: true, force: true }));
        const runner = await realhost(out, { ...options, port: 18088, dependencies: host.dependencies });
        runner.zipOf = async () => Buffer.alloc(0);
        return runner;
      },
      remove: async (path) => {
        host.calls.push("scratch remove");
        await rm(path, { recursive: true, force: true });
        return true;
      },
      output: (line) => logs.push(line),
    });
    assert.equal(status, 1);
    assert.equal(signals.listenerCount("SIGTERM"), 0);
    assert.equal(JSON.parse(await readFile(join(work, "results.json"), "utf8")).phaseB.code, "interrupted");
    assert.deepEqual(host.calls, stage === "pull" ? ["pull", "scratch remove"] : stage !== "launch" ? ["scratch remove"] :
      ["route", "route", "dial", "launch", "relay close", "container remove", "network remove", "browser close", "scratch remove"]);
    assert.equal(host.imageChecks, stage === "launch" || stage === "pull" ? 1 : 0);
  }
});

test("private build aborts the subprocess group and waits for exit before removing scratch", async (t) => {
  const host = fakeHost();
  const signals = new EventEmitter();
  const logs = [];
  const calls = [];
  const child = Object.assign(new EventEmitter(), { pid: 4001 });
  host.dependencies.buildProcess = (command, args, options) => {
    assert.equal(command, process.execPath);
    assert.match(args[0], /\/vite\/bin\/vite\.js$/);
    assert.equal(args[1], "build");
    assert.ok(options.signal);
    return runPrivateBuild(command, args, options, {
      start: (_command, _args, spawnOptions) => {
        assert.equal(spawnOptions.detached, true);
        assert.equal(spawnOptions.stdio, "ignore");
        calls.push("build start");
        setImmediate(() => {
          signals.emit("SIGTERM");
          setTimeout(() => { calls.push("build exit"); child.emit("close", null); }, 25);
        });
        return child;
      },
      kill: (pid, signal) => {
        assert.equal(pid, -4001);
        assert.equal(signal, "SIGKILL");
        calls.push("build abort");
      },
    });
  };
  const status = await runProof("fixture directory", {
    offline: false, signals, offlineRun: async () => offlineResult,
    makeRunner: (work, options) => {
      t.after(() => rm(work, { recursive: true, force: true }));
      t.after(() => rm(options.scratch, { recursive: true, force: true }));
      return realhost(work, { ...options, port: 18088, dependencies: host.dependencies });
    },
    remove: async (path) => {
      calls.push("scratch remove");
      await rm(path, { recursive: true, force: true });
      return true;
    },
    output: (line) => logs.push(line),
  });
  assert.equal(status, 1);
  assert.deepEqual(calls, ["build start", "build abort", "build exit", "scratch remove"]);
  const { phaseB } = JSON.parse(await readFile(join(logs.at(-1), "results.json"), "utf8"));
  assert.equal(phaseB.code, "interrupted");
});

test("private build packages from the staged directory under scratch", async (t) => {
  const work = await scratch(t);
  const buildScratch = await scratch(t);
  const packageDir = join(buildScratch, "addon", "package");
  const host = fakeHost();
  const calls = [];
  host.dependencies.buildProcess = async (command, args, { cwd }) => {
    assert.equal(command, process.execPath);
    if (args[1] === "build") {
      assert.match(args[0], /\/vite\/bin\/vite\.js$/);
      const out = args[args.indexOf("--outDir") + 1];
      assert.equal(out, join(work, "build"));
      await mkdir(out, { recursive: true });
      await writeFile(join(out, "addon.js"), "fixture bundle");
      calls.push("build");
      return;
    }
    assert.match(args[0], /\/scripts\/package\.mjs$/);
    assert.equal(args[1], "addon.zip");
    assert.equal(cwd, packageDir);
    assert.equal(await readFile(join(cwd, "dist", "addon.js"), "utf8"), "fixture bundle");
    assert.equal(await readFile(join(cwd, "manifest.json"), "utf8"), await readFile("manifest.json", "utf8"));
    await writeFile(join(cwd, args[1]), "fixture zip");
    calls.push("package");
  };
  const runner = await realhost(work, { privateRun: true, scratch: buildScratch, port: 18088, dependencies: host.dependencies });
  try {
    assert.equal((await runner.zipOf("src/addon.tsx", "addon")).toString(), "fixture zip");
    assert.deepEqual(calls, ["build", "package"]);
  } finally {
    assert.equal(runner.cleanup(), true);
  }
});

test("private build deadline kills the subprocess group and waits for exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = Object.assign(new EventEmitter(), { pid: 4001 });
  const kills = [];
  let settled = false;
  const build = runPrivateBuild("fixture", [], {}, {
    start: () => child,
    kill: (...args) => kills.push(args),
  });
  const result = assert.rejects(build, { message: "build" }).then(() => { settled = true; });
  t.mock.timers.tick(119_999);
  assert.deepEqual(kills, []);
  t.mock.timers.tick(1);
  assert.deepEqual(kills, [[-4001, "SIGKILL"]]);
  await new Promise(setImmediate);
  assert.equal(settled, false);
  child.emit("close", 0);
  await result;
});

function importableFrame(uploads, scenario, onImport) {
  let drop = 0;
  let imported = false;
  let displaced = false;
  const id = () => String(scenario === "fresh" ? 0 : displaced ? drop + 10 : drop);
  const element = (attributes, textContent) => ({
    getAttribute: (name) => String(attributes[name] ?? "") || null,
    querySelectorAll: () => [],
    textContent,
  });
  const document = {
    querySelector(selector) {
      if (selector === "[data-drop-id]") return element({ "data-drop-id": id() });
      if (selector === "[data-verdict]") return element({ "data-verdict": "matches" });
      if (selector === "[data-period]") return element({}, scenario === "period" ? "wrong fixture period" : uploads[drop - 1].period);
    },
    querySelectorAll(selector) {
      if (selector === "[data-check]") return emptyCheck.checks.map(({ check, status }) => element({ "data-check": check, "data-status": status }));
      if (selector === '[data-report][data-recognised="true"]') return [element({ "data-report": "bankBook", "data-report-count": scenario === "reports" ? 2 : 1 })];
      return [];
    },
  };
  const evaluate = (callback, arg) => runInNewContext(`(${callback})(arg)`, { document, arg });
  return {
    evaluate: (callback, arg) => structuredClone(evaluate(callback, arg)),
    waitForFunction: async (callback, arg) => { assert.ok(evaluate(callback, arg)); },
    locator(selector) {
      if (selector === 'input[type="file"]') return { setInputFiles: async (files) => {
        assert.equal(files, uploads[drop].buffers);
        drop++;
        imported = false;
        displaced = false;
      } };
      if (selector === "[data-drop-id]") return { getAttribute: async () => id() };
      if (selector === "[data-verdict]") return { count: async () => 1, getAttribute: async () => "matches" };
      if (selector === "[data-import]") return { click: async () => {
        imported = true;
        onImport(drop);
        if (scenario === "stale" && drop === 1) displaced = true;
      } };
      assert.equal(selector, "[data-outcome], [data-rerun-notice], [data-import-error]");
      return { count: async () => Number(imported), waitFor: async () => { assert.equal(imported, true); }, getAttribute: async () => "imported" };
    },
  };
}

test("the real drop driver binds upload details and persisted checkpoints to each salted client", async (t) => {
  for (const scenario of ["pass", "period", "reports", "stale", "fresh", "delta", "missing", "swapped", "duplicate", "digest",
    "interval", "noncanonical", "reordered", "batch", "forgetting"]) {
    const salt = "f".repeat(64);
    const storage = new Map([[SALT_KEY, salt]]);
    const rows = [];
    const done = [];
    const to = "2026-01-01";
    const intervalDates = ["2025-12-31", to];
    const intervals = '["1","2"]';
    const timezone = "Asia/Kolkata";
    const accounts = Array.from({ length: 2 }, (_, i) => ({
      id: `pms-${i + 1}`, clientCode: `FIXTURE${i + 1}`, drop: i + 1, activities: [{ sourceRecordId: `fixture-${i + 1}` }],
      checkpoint: checkpointOf({ timezone, to, intervalDates }, () => intervals),
    }));
    const uploads = accounts.map(({ clientCode }) => ({
      buffers: [{ name: "file-1.csv", mimeType: "text/csv", buffer: Buffer.alloc(0) }], names: [], texts: [],
      parsed: { statement: { clientCode } }, period: "These files cover 01/01/2026 to 01/01/2026.",
    }));
    const drops = accounts.map(({ drop }) => ({ ...noWrite, drop, parser: { reports: { bankBook: 1 } },
      outcome: "imported", importable: true, activities: { DEPOSIT: 1 } }));
    const fingerprints = accounts.map(({ clientCode }) => fingerprintOf(salt, clientCode));
    const frame = importableFrame(uploads, scenario, (drop) => {
      const i = drop - 1;
      const { id } = accounts[i];
      done.push(id);
      storage.set(clientKey(fingerprints[i]), id);
      const row = { accountId: id, sourceRecordId: `addon:${ADDON_ID}:ws1:${String(drop).repeat(64)}`, activityType: "DEPOSIT",
        date: "2026-01-01T00:00:00Z", amount: String(drop), fee: "0", tax: "0", currency: "INR", status: "POSTED" };
      rows.push({ ...row, metadata: null, needsReview: 0 });
      const digest = digestOf(normaliseActivities([{ ...row, needsReview: false }], id, timezone).activities, to);
      const generation = "generation";
      const record = serializeRecord({
        fingerprint: fingerprints[i], timezone, generation, to,
        digest: scenario === "digest" && i === 1 ? digestOf([], to) : digest, intervalDates,
        ...(i === 1 && scenario === "batch" ? { batch: { from: to, to, planHash: "e".repeat(64) } } : {}),
        ...(i === 1 && scenario === "forgetting" ? { forgetting: true } : {}),
      });
      if (scenario !== "missing" || i === 0) {
        let raw = record;
        if (i === 1 && scenario === "noncanonical") raw = ` ${record}`;
        if (i === 1 && scenario === "reordered") {
          raw = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(record)).reverse()));
          assert.notEqual(raw, record);
        }
        storage.set(accountKey(id), raw);
      }
      storage.set(intervalKey(id, generation, intervalDates[0]), intervals);
      storage.set(intervalKey(id, generation, to), scenario === "interval" && i === 1 ? '["2","3"]' : intervals);
      if (i === 1 && scenario === "swapped") {
        for (const [index, fingerprint] of fingerprints.entries()) storage.set(clientKey(fingerprint), accounts[1 - index].id);
      }
      if (i === 1 && scenario === "duplicate") storage.set(clientKey(fingerprints[i]), accounts[0].id);
    });
    const holdingsCalls = [];
    const logs = [];
    let work;
    const exit = await runProof("fixture directory", {
      offline: false,
      offlineRun: async () => ({ ...offlineResult, drops, input: uploads, accounts,
        periods: uploads.map(({ period }) => period), checkpoints: accounts.map(({ checkpoint }) => checkpoint) }),
      makeRunner: async (directory, { scratch: build }) => {
        work = directory;
        t.after(() => rm(directory, { recursive: true, force: true }));
        t.after(() => rm(build, { recursive: true, force: true }));
        return {
          zipOf: async () => Buffer.alloc(0), cleanup: () => true,
          withServer: async (_name, _zip, phase, { onConsole }) => {
            await phase({ addonFrame: async () => frame, seeded: {}, capture: async () => {},
              request: async (_method, path) => { holdingsCalls.push(path); return []; },
              query: (sql, ...keys) => {
                if (sql.includes("FROM accounts")) return [...done].reverse().map((id) => ({ id }));
                if (sql.includes("FROM addon_storage")) return storage.has(keys[1]) ? [{ value: storage.get(keys[1]) }] : [];
                if (sql.includes("GROUP BY")) return scenario !== "delta" && rows.length ? [{ kind: "DEPOSIT", n: rows.length }] : [];
                if (sql.includes("COUNT(*)")) return [{ n: rows.length }];
                if (sql.includes("FROM activities")) return rows.filter(({ accountId }) => accountId === keys[0]);
                return [];
              },
            });
            await onConsole([]);
          },
        };
      },
      compare: () => Array.from({ length: 5 }, () => ({ verdict: "PASS" })),
      output: (line) => logs.push(line),
    });
    const { phaseB } = JSON.parse(await readFile(join(work, "results.json"), "utf8"));
    assert.equal(exit, scenario === "pass" ? 0 : 1, scenario);
    assert.ok(!/01\/01\/2026|FIXTURE|pms-[12]/.test(logs.join("\n")), scenario);
    if (scenario === "pass") {
      assert.deepEqual(phaseB.drops.map(({ verdict }) => verdict), ["PASS", "PASS"]);
      assert.deepEqual(holdingsCalls, accounts.map(({ id }) => `/holdings?accountId=${id}`));
    } else {
      const field = ["reports", "period"].includes(scenario) ? scenario
        : ["stale", "fresh"].includes(scenario) ? "driver" : scenario === "delta" ? "activities" : "checkpoint";
      assert.ok(phaseB.drops.some((result) => result.field === field), scenario);
      if (scenario === "stale") assert.equal(phaseB.drops[0].field, "driver");
      if (["swapped", "duplicate", "digest", "interval", "missing", "noncanonical", "reordered", "batch", "forgetting"].includes(scenario)) {
        assert.equal(phaseB.comparisons[0].field, scenario === "duplicate" ? "accounts" : "checkpoint");
      }
    }
  }
});
