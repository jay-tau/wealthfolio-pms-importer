import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { ADDON_ID, CHECK_IDS, accountKey, digestOf, fingerprintOf, intervalKey, serializeRecord } from "../src/core/index.ts";
import { SALT_KEY, clientKey, normaliseActivities } from "../src/host/index.ts";
import { checkpointOf } from "../spike/proof-accounts.ts";
import { launchProof } from "../spike/proof.mjs";
import { runProof } from "../spike/proof-worker.mjs";
import { realhost } from "../spike/realhost-runner.mjs";
import { DEFAULT_IMAGE, PROXY_VARIABLES } from "../spike/safety.mjs";

async function scratch(t) {
  const dir = await mkdtemp("/var/tmp/pms-proof-wiring-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("proof shell launcher curates the first Node environment", async (t) => {
  const dir = await scratch(t);
  await writeFile(join(dir, "node"), "#!/bin/sh\nexec /usr/bin/env\n", { mode: 0o700 });
  const { scripts } = JSON.parse(await readFile("package.json", "utf8"));
  assert.equal(scripts.proof, "sh spike/proof-launch.sh");
  const env = execFileSync("sh", ["spike/proof-launch.sh"], { encoding: "utf8", env: {
    PATH: `${dir}:/usr/bin`, HOME: dir, PMS_PROOF_DIR: "fictional path", PMS_SPIKE_IMAGE: "", PMS_SPIKE_PORT: "",
    PMS_PROOF_DEBUG_CONSOLE: "1", NODE_OPTIONS: "--invalid", NODE_V8_COVERAGE: dir, HTTPS_PROXY: "example.invalid", DOCKER_HOST: "ignored",
  } });
  assert.deepEqual(env.trim().split("\n").filter((line) => !/^(?:PWD|SHLVL)=/.test(line)).sort(), [
    `HOME=${dir}`, `PATH=${dir}:/usr/bin`, "PMS_PROOF_DEBUG_CONSOLE=1", "PMS_PROOF_DIR=fictional path",
  ].sort());
});

test("proof entrypoint forwards the directory through stdin and relays the first signal", async () => {
  const signals = new EventEmitter();
  const errors = [];
  const kills = [];
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.kill = (event) => kills.push(event);
  child.stdin.end = (data) => {
    assert.equal(data, "fixture directory");
    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    child.emit("close", 7);
  };
  const start = (node, args, { env, stdio }) => {
    assert.equal(node, process.execPath);
    assert.match(args.at(-1), /proof-worker\.mjs$/);
    assert.deepEqual(env, { PATH: "/bin", PMS_PROOF_DEBUG_CONSOLE: "1" });
    assert.deepEqual(stdio, ["pipe", "inherit", "inherit"]);
    return child;
  };
  assert.equal(await launchProof({ env: { PATH: "/bin", PMS_PROOF_DIR: "fixture directory", PMS_SPIKE_IMAGE: "",
    PMS_SPIKE_PORT: "", PMS_PROOF_DEBUG_CONSOLE: "1" }, signals, start }), 7);
  assert.deepEqual(kills, ["SIGTERM"]);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
  assert.equal(await launchProof({ env: { PMS_SPIKE_IMAGE: "override" }, start: () => assert.fail("spawned worker"),
    stderr: (line) => errors.push(JSON.parse(line)) }), 1);
  assert.deepEqual(errors, [{ verdict: "FAIL", code: "image-override" }]);
});

const address = "172.20.0.2";
const image = "sha256:" + "a".repeat(64);
const networkId = "a123abcdef45" + "0".repeat(52);
const container = "b".repeat(64);
const executablePath = "/fixture/chromium";

function fakeHost({ routeOnUnload = false, onLaunch = async () => {} } = {}) {
  const calls = [];
  let network, logsDir, accept, route;
  const section = (args, key) => args[args.indexOf(key) + 1];
  function run(cmd, args, options) {
    if (cmd === "ip") {
      assert.deepEqual(args, ["-j", "-4", "route", "get", address]);
      calls.push("route");
      return JSON.stringify([{ dst: address, dev: route ?? `br-${networkId.slice(0, 12)}` }]);
    }
    assert.equal(cmd, "docker");
    assert.equal(options.timeout, 30_000);
    if (args[0] === "context") return "unix:///fixture.sock";
    args = args.slice(2);
    if (args[0] === "info") return JSON.stringify({ OSType: "linux", OperatingSystem: "Fixture Linux", SecurityOptions: [] });
    if (args[0] === "create") {
      network = section(args, "--network");
      assert.ok(!args.includes("--mount"));
      assert.match(section(args, "--tmpfs"), /^\/data:/);
      assert.equal(section(args, "--log-driver"), "none");
      assert.equal(args.at(-1), DEFAULT_IMAGE);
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
    const client = socket();
    clients.push(client);
    accept(client);
    client.emit("data", Buffer.from("GET / HTTP/1.1"));
  }
  const context = new EventEmitter();
  let url;
  const page = Object.assign(new EventEmitter(), { context: () => context, setDefaultTimeout() {}, url: () => url, goto: async (target) => {
    url = target;
    if (target === "about:blank" && routeOnUnload) {
      context.emit("console", { text: () => "Object", type: () => "log",
        args: () => [{ evaluate: async (read) => read({ key: "fixture nested argument" }) }] });
      route = "tun0";
      connectClient();
    }
  } });
  Object.assign(context, { pages: () => [page], newPage: async () => page, route: async () => {},
    close: async () => { calls.push("context close"); } });
  const spawn = (cmd, args, options) => {
    assert.equal(cmd, "docker");
    assert.equal(options.timeout, 30_000);
    args = args.slice(2);
    if (args[0] === "rm") calls.push("container remove");
    else if (args[0] === "network" && args[1] === "rm") calls.push("network remove");
    else assert.fail(`unexpected subprocess ${args[0]}`);
    return { status: 0 };
  };
  return { calls, clients, upstream, connectClient, dependencies: {
    run, spawn, portBusy: async () => false, socketStat: async () => ({ isSocket: () => true }),
    http: async (_port, method, path) => {
      if (path.endsWith("/healthz")) connectClient();
      if (path.endsWith("/app/info")) return { logsDir };
    },
    relayOptions: {
      listen: (onClient) => {
        accept = onClient;
        return Object.assign(new EventEmitter(), { listen(_port, _host, ready) { ready(); },
          close(done) { calls.push("relay close"); done(); } });
      },
      dial() { calls.push("dial"); const peer = socket(); upstream.push(peer); return peer; },
    },
    loadChromium: async () => ({ executablePath: () => executablePath, launch: async (options) => {
      assert.equal(options.executablePath, executablePath);
      assert.equal(options.handleSIGTERM, false);
      assert.ok(options.args.includes("--proxy-server=socks5://127.0.0.1:18088"));
      assert.ok(options.args.includes("--proxy-bypass-list=<-loopback>;127.0.0.1:18088"));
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
    assert.deepEqual((await readdir(work)).sort(), ["tmp", "xdg-cache", "xdg-config"]);
  } finally {
    assert.equal(runner.cleanup(), true);
  }
});

const emptyCheck = { checks: CHECK_IDS.map((check) => ({ check, status: "pass", refusals: [] })), refusals: [], hostRefusals: [] };
const noWrite = { ...emptyCheck, drop: 1, parser: { reports: {} }, importable: false, outcome: "refused", activities: {} };
const offlineResult = { drops: [noWrite], input: [], accounts: [], checkpoints: [], periods: [], symbols: {}, fakeSymbols: {} };

test("worker aborts setup and waits for a pending Chromium launch before removing scratch", async (t) => {
  for (const stage of ["preflight", "launch"]) {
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
    const host = fakeHost({ onLaunch: interrupt });
    if (stage === "preflight") host.dependencies.socketStat = async () => {
      await interrupt();
      return { isSocket: () => true };
    };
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
    assert.deepEqual(host.calls, stage === "preflight" ? ["scratch remove"] :
      ["route", "route", "dial", "launch", "relay close", "container remove", "network remove", "browser close", "scratch remove"]);
  }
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
  for (const scenario of ["pass", "period", "reports", "stale", "fresh", "delta", "missing", "swapped", "duplicate", "digest", "interval"]) {
    const salt = "f".repeat(64);
    const storage = new Map([[SALT_KEY, salt]]);
    const rows = [];
    const done = [];
    const to = "2026-01-01";
    const intervals = '["1","2"]';
    const timezone = "Asia/Kolkata";
    const accounts = Array.from({ length: 2 }, (_, i) => ({
      id: `pms-${i + 1}`, clientCode: `FIXTURE${i + 1}`, drop: i + 1, activities: [{ sourceRecordId: `fixture-${i + 1}` }],
      checkpoint: checkpointOf({ timezone, to, intervalDates: [to] }, () => intervals),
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
      if (scenario !== "missing" || i === 0) storage.set(accountKey(id), serializeRecord({
        fingerprint: fingerprints[i], timezone, generation, to,
        digest: scenario === "digest" && i === 1 ? digestOf([], to) : digest, intervalDates: [to],
      }));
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
      if (["swapped", "duplicate", "digest", "interval", "missing"].includes(scenario)) {
        assert.equal(phaseB.comparisons[0].field, scenario === "duplicate" ? "accounts" : "checkpoint");
      }
    }
  }
});
