import { execFileSync, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs, { closeSync, fstatSync, fsyncSync, openSync, readFileSync, renameSync, statSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import assert from "node:assert/strict";
import { argon2Sync } from "node:crypto";
import { EventEmitter } from "node:events";
import fsPromises, { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { ADDON_ID, CHECK_IDS, accountKey, digestOf, fingerprintOf, intervalKey, serializeRecord } from "../src/core/index.ts";
import { SALT_KEY, clientKey, normaliseActivities } from "../src/host/index.ts";
import { checkpointOf } from "../spike/proof-accounts.ts";
import { runProof } from "../spike/proof-worker.mjs";
import { captureConsole, realhost, runPrivateBuild } from "../spike/realhost-runner.mjs";
import { DEFAULT_IMAGE, PROXY_VARIABLES } from "../spike/safety.mjs";
import { isolateRunnerSettings } from "./support/runner-env.mjs";
isolateRunnerSettings();


async function scratch(t) {
  const dir = await mkdtemp("/var/tmp/pms-proof-wiring-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const linuxDocker = { skip: process.platform !== "linux" && "requires Linux Docker networking" };
const daemonId = "fixture-engine";
const address = "172.20.0.2";
const image = "sha256:" + "a".repeat(64);
const networkId = "a123abcdef45" + "0".repeat(52);
const container = "b".repeat(64);
function fakeHost({ routeOnUnload = false, onLaunch = async () => {}, missingImage = false, authDisabled = false,
  missingDaemonId, pinnedEndpoint = "unix:///fixture.sock", teardownId = daemonId, teardownStatus = 0, onIdentity, onPull, onNetworkCreate, absenceFallbacks = false, failCleanup, onHealth, onContextClose, onBrowserClose, connectingUpstream = false, rejectNewPage, port = 18088, fullBinary = process.execPath, wantedBinary = fullBinary, fixture = false } = {}) {
  const calls = [];
  const httpCalls = [];
  const cleanupProbes = [];
  let teardownRetries = false;
  let identityChecks = 0;
  const recovery = [];
  let containerName, networkName, network, logsDir, accept, browserRoute, cookieRead, route, passwordHash, loggedIn, browserCookie, imageChecks = 0, networkRemovals = 0;
  const token = "fixture.cookie.value";
  const refreshedToken = "refreshed.cookie.value";
  const section = (args, key) => args[args.indexOf(key) + 1];
  function dockerArgs(args, env) {
    if (fixture) {
      assert.deepEqual(args.slice(0, 2), ["--host", pinnedEndpoint]);
      return args.slice(2);
    }
    assert.ok(args.every((arg) => !arg.includes(pinnedEndpoint.slice("unix://".length))));
    assert.ok(!args.includes("--host"));
    assert.equal(env.DOCKER_HOST, pinnedEndpoint);
    assert.equal(Object.hasOwn(env, "DOCKER_CONTEXT"), false);
    return args;
  }
  function run(cmd, args, options) {
    if (cmd === "ip") {
      assert.deepEqual(args, ["-j", "-4", "route", "get", address]);
      calls.push("route");
      return JSON.stringify([{ dst: address, dev: route ?? `br-${networkId.slice(0, 12)}` }]);
    }
    assert.equal(cmd, "docker");
    assert.equal(options.timeout, fixture && args[2] === "create" ? 20 * 60_000 : 30_000);
    if (args[0] === "context") return "unix:///fixture.sock";
    args = dockerArgs(args, options.env);
    if (args[0] === "info") {
      assert.deepEqual(args, ["info", "--format", "{{json .}}"]);
      return JSON.stringify({ ID: missingDaemonId ? undefined : daemonId, OSType: "linux", OperatingSystem: "Fixture Linux", SecurityOptions: [] });
    }
    if (args[0] === "create") {
      if (fixture) {
        assert.ok(args.includes("--pull=missing"));
        assert.equal(options.env.DOCKER_DEFAULT_PLATFORM, "linux/arm64");
        throw new Error("stub create");
      }
      containerName = section(args, "--name");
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
    if (args[0] === "network" && args[1] === "create") {
      networkName = args.at(-1);
      onNetworkCreate?.();
    }
    if (args[0] === "network") return JSON.stringify({ Id: networkId, Driver: "bridge", Internal: true, EnableIPv6: false });
    if (args[0] === "start") {
      calls.push("container start");
      return "";
    }
    if (args.at(-1) === "/proc/net/route") return "Iface Destination\neth0 0014AC";
    if (args.at(-1).endsWith("disable_ipv6")) return "1";
    if (args.at(-1) === "/data/profiles.json") return Buffer.from('{"defaultProfileId":"fixture"}');
    assert.fail(`unexpected command ${args[0]}`);
  }
  const socket = () => Object.assign(new EventEmitter(), {
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      queueMicrotask(() => this.emit("close"));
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
  Object.assign(context, { pages: () => [page], newPage: async () => {
    if (rejectNewPage) throw rejectNewPage;
    return page;
  }, route: async (_pattern, handler) => { browserRoute = handler; },
    addCookies: async (cookies) => {
      assert.deepEqual(cookies, [{ name: "wf_session", value: token, domain: "127.0.0.1", path: "/api", httpOnly: true, sameSite: "Lax" }]);
      browserCookie = cookies[0].value;
    },
    cookies: async (url) => {
      cookieRead?.();
      assert.equal(url, `http://127.0.0.1:${port}/api/v1/`);
      return [{ name: "wf_session", value: browserCookie }];
    },
    close: async () => { calls.push("context close"); await onContextClose?.(); } });
  const spawn = (cmd, args, options) => {
    assert.equal(cmd, "docker");
    args = dockerArgs(args, options.env);
    if (args[0] === "info") {
      assert.deepEqual(args, ["info", "--format", "{{.ID}}"]);
      cleanupProbes.push("identity");
      identityChecks++;
      return onIdentity?.(identityChecks) ?? (identityChecks <= 2 || teardownRetries && cleanupProbes.length === 1
        ? { status: 0, stdout: daemonId }
        : { status: teardownStatus, stdout: teardownId + "\n" });
    }
    assert.equal(options.timeout, args[0] === "ps" && args.at(-1).startsWith("id=") ? 500 : 30_000);
    if (args[0] === "image") {
      assert.deepEqual(args, ["image", "inspect", DEFAULT_IMAGE]);
      imageChecks++;
      return { status: missingImage ? 1 : 0 };
    }
    if (args[0] === "rm") {
      calls.push("container remove");
      if (absenceFallbacks || failCleanup === "container") return { status: 1, stderr: "PRIVATE_DOCKER_OUTPUT" };
    } else if (args[0] === "network" && args[1] === "rm") {
      calls.push("network remove");
      networkRemovals++;
      if (absenceFallbacks || failCleanup === "network" || failCleanup === "network-once" && networkRemovals === 1) return { status: 1, stderr: "PRIVATE_DOCKER_OUTPUT" };
    } else if (args[0] === "ps") {
      cleanupProbes.push("container absence");
      return { status: 0, stdout: failCleanup === "container" || absenceFallbacks && !teardownRetries ? container : "" };
    } else if (args[0] === "network" && args[1] === "ls" && (absenceFallbacks || failCleanup?.startsWith("network"))) {
      cleanupProbes.push("network absence");
      if (absenceFallbacks && teardownRetries) return { status: 0, stdout: "" };
      return { status: 0, stdout: networkId };
    } else assert.fail(`unexpected subprocess ${args[0]}`);
    return { status: 0 };
  };
  return { calls, httpCalls, cleanupProbes,
    retryCleanup() { teardownRetries = true; cleanupProbes.length = 0; }, get containerName() { return containerName; }, get networkName() { return networkName; }, clients, upstream, connectClient, recovery,
    breakRoute() { route = "tun0"; connectClient(); },
    onCookieRead(callback) { cookieRead = callback; },
    handleRoute: (request) => browserRoute(request), get imageChecks() { return imageChecks; }, dependencies: {
    run, spawn, portBusy: async () => false, socketRealpath: async (path) => path, socketStat: async () => ({ isSocket: () => true }),
    pull: async (cmd, args, options) => {
      assert.equal(cmd, "docker");
      assert.deepEqual(dockerArgs(args, options.env), ["pull", DEFAULT_IMAGE]);
      assert.equal(options.timeout, 20 * 60_000);
      calls.push("pull");
      onPull?.();
    },
    report: (line) => recovery.push(line),
    http: async (_port, method, path, body, _signal, options) => {
      httpCalls.push(path);
      if (path.endsWith("/never-dial")) assert.fail("dial after route failure");
      assert.equal(_port, port);
      if (path.endsWith("/healthz")) {
        connectClient();
        return onHealth?.();
      }
      if (options?.expectUnauthorized) {
        calls.push("unauthenticated probe");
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
          unref() { calls.push("relay unref"); },
          close(done) { calls.push("relay close"); done(); } });
      },
      dial() { calls.push("dial"); const peer = Object.assign(socket(), { connecting: connectingUpstream }); upstream.push(peer); return peer; },
    },
    loadChromium: async () => {
      const chromium = {
        executablePath: () => fullBinary,
        async launch(options) {
          // Count every attempt, including one that fails the checks below.
          calls.push("launch");
          assert.equal(this, chromium);
          assert.equal(options.executablePath, wantedBinary);
          assert.equal(options.handleSIGTERM, false);
          assert.ok(options.args.includes(`--proxy-server=socks5://127.0.0.1:${port}`));
          assert.ok(options.args.includes(`--proxy-bypass-list=<-loopback>;127.0.0.1:${port}`));
          await onLaunch(options);
          const browser = Object.assign(new EventEmitter(), {
            newContext: async () => { calls.push("context open"); return context; },
            async close(options) {
              assert.equal(this, browser);
              assert.ok(options === undefined || (options !== null && Object.getPrototypeOf(options) === Object.prototype));
              calls.push("browser close");
              await onBrowserClose?.(browser);
            },
          });
          return browser;
        },
      };
      return chromium;
    },
  } };
}

test("a latch on successful readiness blocks the unauthenticated probe", linuxDocker, async (t) => {
  const work = await scratch(t);
  const host = fakeHost({ onHealth: () => host.breakRoute() });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  try {
    await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }),
      { message: "network-route" });
    assert.deepEqual(host.httpCalls, ["/api/v1/healthz"]);
  } finally {
    runner.cleanup();
  }
});

test("page setup failure closes context before relay", linuxDocker, async (t) => {
  const work = await scratch(t);
  const host = fakeHost({ rejectNewPage: new Error("page setup") });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  try {
    await assert.rejects(runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), { message: "page setup" });
    assert.deepEqual(host.calls.slice(-5), ["context close", "relay close", "container remove", "network remove", "browser close"]);
  } finally {
    runner.cleanup();
  }
});

for (const setupFails of [false, true]) {
  test(setupFails ? "page and context failures wait for browser shutdown" : "context close timeout waits for browser shutdown",
    linuxDocker, async (t) => {
      const work = await scratch(t);
      const closing = Promise.withResolvers();
      const release = Promise.withResolvers();
      const pageError = new Error("page setup");
      const contextError = new Error("context close");
      const host = fakeHost({
        rejectNewPage: setupFails ? pageError : undefined,
        onContextClose: async () => {
          if (setupFails) throw contextError;
          await new Promise(() => {});
        },
        onBrowserClose: async () => {
          closing.resolve();
          await release.promise;
          host.calls.push("browser closed");
        },
      });
      let results, serverError;
      const run = setupFails ? runProof("fixture", {
        offline: false, offlineRun: async () => offlineResult,
        makeRunner: async () => {
          const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
          return {
            ...runner, zipOf: async () => Buffer.alloc(0),
            async withServer(...args) {
              try { return await runner.withServer(...args); }
              catch (error) { serverError = error; throw error; }
            },
          };
        },
        output: () => {},
        write: async (path, data) => {
          t.after(() => rm(dirname(path), { recursive: true, force: true }));
          results = JSON.parse(data);
        },
      }) : (async () => {
        const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
        try {
          await assert.rejects(runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), { message: "console-capture" });
          return 1;
        } finally {
          runner.cleanup();
        }
      })();
      try {
        await Promise.race([closing.promise, run.then(() => assert.fail("browser shutdown never started"))]);
        await nextTurn();
        assert.deepEqual(host.calls.slice(-2), ["context close", "browser close"]);
      } finally {
        release.resolve();
        await run;
      }
      assert.equal(await run, 1);
      assert.deepEqual(host.calls.slice(-6), ["context close", "browser close", "browser closed", "relay close", "container remove", "network remove"]);
      if (setupFails) {
        assert.equal(serverError, pageError);
        assert.equal(results.phaseB.code, "server");
      }
    });
}

test("a latch during the readiness delay blocks the next health dial", linuxDocker, async (t) => {
  const work = await scratch(t);
  let healthCalls = 0;
  const host = fakeHost({ onHealth: () => {
    healthCalls++;
    setImmediate(() => host.breakRoute());
    throw new Error("http");
  } });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  try {
    await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }),
      { message: "network-route" });
    assert.equal(healthCalls, 1);
  } finally {
    runner.cleanup();
  }
});

test("worker passes its abort signal into pending offline proof", async (t) => {
  const signals = new EventEmitter();
  let results;
  const exit = await runProof("fixture", {
    signals, offline: true, stderr: assert.fail,
    output: () => {},
    write: async (path, data) => {
      t.after(() => rm(dirname(path), { recursive: true, force: true }));
      results = JSON.parse(data);
    },
    offlineRun: async (_directory, _now, signal) => {
      await nextTurn();
      signals.emit("SIGTERM");
      assert.equal(signal?.aborted, true);
      signal.throwIfAborted();
    },
  });
  assert.equal(exit, 1);
  assert.equal(results.phaseA.code, "interrupted");
});

test("console capture releases settled argument reservations", async () => {
  const context = new EventEmitter();
  const finish = captureConsole({ context: () => context }, false, true);
  const arg = { evaluate: async (read) => read("short") };
  for (let i = 0; i < 3; i++) {
    context.emit("console", { text: () => "batch", type: () => "log", args: () => Array(64).fill(arg) });
    await nextTurn();
  }
  const { messages, incomplete } = await finish();
  assert.equal(incomplete, false);
  assert.deepEqual(messages.map(({ args }) => args.length), [64, 64, 64]);
});

test("latched relay failure blocks Node and browser requests", linuxDocker, async (t) => {
  const work = await scratch(t);
  const host = fakeHost();
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  let exercised = false;
  try {
    await assert.rejects(runner.withServer("ui", Buffer.alloc(0), async ({ request }) => {
      host.onCookieRead(() => host.breakRoute());
      await assert.rejects(request("GET", "/never-dial"), { message: "network-route" });
      for (const url of ["http://127.0.0.1:18088/api/v1/healthz", "http://127.0.0.1:18088/api/v1/market-data/search"]) {
        let aborted = false;
        await host.handleRoute({
          request: () => ({ url: () => url, method: () => "GET" }),
          abort: () => { aborted = true; },
          continue: () => assert.fail("browser continued after route failure"),
          fulfill: () => assert.fail("browser fulfilled after route failure"),
        });
        assert.equal(aborted, true);
      }
      exercised = true;
    }, { symbols: [] }), { message: "network-route" });
    assert.equal(exercised, true);
  } finally {
    runner.cleanup();
  }
});

test("console capture reserves budget before evaluating a burst", async () => {
  const context = new EventEmitter();
  const page = { context: () => context };
  const finish = captureConsole(page, false, true);
  let evaluations = 0;
  const arg = { evaluate: async (read) => { evaluations++; return read("x".repeat(65536)); } };
  for (let i = 0; i < 4; i++) {
    context.emit("console", { text: () => "burst", type: () => "log", args: () => Array(64).fill(arg) });
  }
  assert.equal(evaluations, 64);
  await assert.rejects(finish(), { message: "console-capture" });
});

test("production runner rechecks relay connections during unload and closes both ends on mismatch", linuxDocker, async (t) => {
  const work = await scratch(t);
  const host = fakeHost({ routeOnUnload: true });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  const scanned = [];
  try {
    await assert.rejects(runner.withServer("ui", Buffer.alloc(0), async () => { host.connectClient(); },
      { symbols: [], onConsole: (messages) => scanned.push(...messages.map(({ args }) => args)) }), { message: "network-route" });
    assert.deepEqual(scanned, [["key", "fixture nested argument"]]);
    assert.deepEqual(host.calls, ["container start", "route", "route", "dial", "unauthenticated probe", "launch", "context open", "route", "dial", "route",
      "context close", "relay close", "container remove", "network remove", "browser close"]);
    assert.equal(host.clients.length, 3);
    assert.equal(host.upstream.length, 2);
    assert.ok([...host.clients, ...host.upstream].every((socket) => socket.destroyed));
    assert.deepEqual(host.recovery, []);
    assert.equal(host.imageChecks, 1);
    assert.deepEqual((await readdir(work)).sort(), ["docker-recovery.json", "tmp", "xdg-cache", "xdg-config"]);
  } finally {
    assert.equal(runner.cleanup(), true);
  }
});

test("private runner pulls the pinned image with a separate deadline and shares one required login", linuxDocker, async (t) => {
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

test("private runner launches an explicit executable from a full or headless-shell installation", linuxDocker, async (t) => {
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
    const tryInstall = async (fullBinary, wantedBinary, abortLookup = false) => {
      const host = fakeHost({ fullBinary, wantedBinary });
      if (!wantedBinary) {
        let buildScratch, results;
        const stopChecks = [];
        const exit = await runProof("fixture", {
          offline: false, offlineRun: async () => offlineResult,
          makeRunner: async (out, options) => {
            buildScratch = options.scratch;
            t.after(() => rm(out, { recursive: true, force: true }));
            t.after(() => rm(buildScratch, { recursive: true, force: true }));
            const runner = await realhost(out, { ...options, port: 18088, dependencies: host.dependencies });
            return { ...runner, zipOf: async () => Buffer.alloc(0), async browserStopped(ms) {
              const stopped = await runner.browserStopped(ms);
              stopChecks.push([ms, stopped]);
              return stopped;
            } };
          },
          output: () => {},
          write: async (_path, data) => { results = JSON.parse(data); },
        });
        assert.equal(exit, 1);
        assert.equal(results.phaseB.code, "browser-binary");
        assert.deepEqual(stopChecks, [[35_000, true]]);
        assert.ok(!host.calls.includes("launch"));
        await assert.rejects(stat(buildScratch), { code: "ENOENT" });
        return;
      }
      const controller = new AbortController();
      const interruption = new Error("fixture lookup interruption");
      const runner = await realhost(work, { privateRun: true, port: 18088, signal: controller.signal, dependencies: host.dependencies });
      const access = fsPromises.access;
      try {
        if (abortLookup) {
          fsPromises.access = async (path, ...args) => {
            await access(path, ...args);
            if (path === wantedBinary) controller.abort(interruption);
          };
          syncBuiltinESMExports();
        }
        const result = runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] });
        if (abortLookup) {
          await assert.rejects(result, (error) => error === interruption);
          assert.ok(!host.calls.includes("launch"));
          assert.equal(await runner.browserStopped(35_000), true);
        } else {
          assert.equal(await result, true);
          assert.ok(host.calls.includes("launch"));
          if (wantedBinary === shell) assert.equal(await runner.browserStopped(35_000), true);
        }
      } finally {
        if (abortLookup) {
          fsPromises.access = access;
          syncBuiltinESMExports();
        }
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
    await tryInstall(absent, shell, true);
    await tryInstall(full, full, true);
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

test("fixture create pulls a missing platform variant with the long deadline", { skip: typeof process.getuid !== "function" }, async (t) => {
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

test("private runner requires a daemon ID before container creation", linuxDocker, async (t) => {
  const work = await scratch(t);
  const host = fakeHost({ missingDaemonId: true });
  await assert.rejects(realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies }),
    { message: "docker-platform" });
  assert.equal(host.containerName, undefined);
});

test("private runner rejects a resolved socket with whitespace before invoking Docker", linuxDocker, async (t) => {
  const work = await scratch(t);
  const targetDir = join(work, "socket directory");
  await mkdir(targetDir);
  const target = join(targetDir, "socket");
  await writeFile(target, "");
  const alias = join(work, "alias");
  await symlink(target, alias);
  process.env.DOCKER_HOST = "unix://" + alias;
  t.after(() => { delete process.env.DOCKER_HOST; });
  let calls = 0;
  const forbidden = () => { calls++; assert.fail("Docker was invoked"); };
  await assert.rejects(realhost(work, { privateRun: true, port: 18088,
    dependencies: { run: forbidden, spawn: forbidden, socketStat: async () => ({ isSocket: () => true }) } }),
  { message: "docker-platform" });
  assert.equal(calls, 0);
});

test("phase cleanup on a changed daemon does not cache absence", linuxDocker, async (t) => {
  const work = await scratch(t);
  const host = fakeHost({ absenceFallbacks: true, onIdentity: (n) => ({
    status: 0, stdout: n === 4 ? "other-engine" : daemonId,
  }) });
  host.retryCleanup();
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), false);
  host.retryCleanup();
  assert.equal(runner.cleanup(), true);
  assert.deepEqual(host.cleanupProbes, ["identity", "container absence", "network absence", "identity"]);
  host.retryCleanup();
  assert.equal(runner.cleanup(), true);
  assert.deepEqual(host.cleanupProbes, []);
});

test("daemon change after network creation blocks container creation", linuxDocker, async (t) => {
  const work = await scratch(t);
  let changed = false;
  const host = fakeHost({ onNetworkCreate: () => { changed = true; },
    onIdentity: () => ({ status: 0, stdout: changed ? "other-engine" : daemonId }) });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }),
    { message: "docker-platform" });
  assert.ok(host.networkName);
  assert.equal(host.containerName, undefined);
  changed = false;
  assert.equal(runner.cleanup(), true);
  assert.equal(host.calls.filter((call) => call === "network remove").length, 1);
});

test("cleanup sends no removal commands to a mismatched daemon", linuxDocker, async (t) => {
  const work = await scratch(t);
  let changed = false;
  const host = fakeHost({ onIdentity: () => ({ status: 0, stdout: changed ? "other-engine" : daemonId }) });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {
    changed = true;
    host.cleanupProbes.length = 0;
  }, { symbols: [] }), false);
  assert.deepEqual(host.cleanupProbes, ["identity"]);
  const removals = () => host.calls.filter((call) => call === "container remove" || call === "network remove");
  assert.deepEqual(removals(), []);
  changed = false;
  assert.equal(runner.cleanup(), true);
  assert.deepEqual(removals(), ["container remove", "network remove"]);
});

test("daemon change after image pull stops before creating resources", linuxDocker, async (t) => {
  const work = await scratch(t);
  let pulled = false;
  const host = fakeHost({ missingImage: true, onPull: () => { pulled = true; },
    onIdentity: () => ({ status: 0, stdout: pulled ? "other-engine" : daemonId }) });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }),
    { message: "docker-platform" });
  assert.equal(pulled, true);
  assert.equal(host.networkName, undefined);
  assert.equal(host.containerName, undefined);
  assert.equal(runner.cleanup(), false);
});

test("private runner pins the resolved socket and rejects a different teardown daemon", linuxDocker, async (t) => {
  const work = await realpath(await scratch(t));
  const alias = join(work, "socket-link");
  const target = join(work, "fixture-socket");
  const replacement = join(work, "other-socket");
  await writeFile(target, "");
  await writeFile(replacement, "");
  await symlink(target, alias);
  process.env.DOCKER_HOST = "unix://" + alias;
  process.env.DOCKER_CONTEXT = "fixture-context";
  t.after(() => { delete process.env.DOCKER_CONTEXT; });
  t.after(() => { delete process.env.DOCKER_HOST; });
  const pinnedEndpoint = "unix://" + target;
  const host = fakeHost({ pinnedEndpoint, teardownId: "other-engine", missingImage: true });
  host.dependencies.socketRealpath = realpath;
  host.dependencies.socketStat = async (path) => {
    assert.equal(path, target);
    return { isSocket: () => true };
  };
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  await symlink(replacement, join(work, "replacement-link"));
  await rename(join(work, "replacement-link"), alias);
  assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), false);
  assert.equal(host.calls.filter((call) => call === "pull").length, 1);
  assert.equal(runner.cleanup(), false);
  assert.deepEqual(host.recovery.map(JSON.parse), [{ code: "docker-recovery", daemonId, details: "docker-recovery.json" }]);
  assert.equal(JSON.parse(await readFile(join(work, "docker-recovery.json"), "utf8")).dockerHost, pinnedEndpoint);
});

test("cleanup checks daemon identity after both absence probes and requires success", linuxDocker, async (t) => {
  const work = await scratch(t);
  const host = fakeHost({ absenceFallbacks: true, teardownStatus: 1 });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), false);
  host.retryCleanup();
  assert.equal(runner.cleanup(), false);
  assert.deepEqual(host.cleanupProbes, ["identity", "container absence", "network absence", "identity"]);
  assert.deepEqual(host.recovery.map(JSON.parse), [{ code: "docker-recovery", daemonId, details: "docker-recovery.json" }]);
  assert.equal(JSON.parse(await readFile(join(work, "docker-recovery.json"), "utf8")).daemonId, daemonId);
});

function spyRecoveryRename(t, path, inspect) {
  const rename = renameSync;
  fs.renameSync = (from, to) => {
    if (to === path) inspect(from);
    rename(from, to);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  });
}

test("unconfirmed recovery update atomically replaces the pending record", linuxDocker, async (t) => {
  const work = await realpath(await scratch(t));
  const path = join(work, "docker-recovery.json");
  const host = fakeHost({ failCleanup: "network" });
  const synced = [];
  let observe = false;
  host.dependencies.syncRecovery = (fd) => {
    if (observe) {
      const file = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (file === work) {
        synced.push(["directory", JSON.parse(readFileSync(path, "utf8")), fs.existsSync(staged)]);
      } else {
        synced.push(["stage", JSON.parse(readFileSync(file, "utf8"))]);
      }
    }
    fsyncSync(fd);
  };
  let staged;
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), false);
  const fd = openSync(path, "r");
  t.after(() => closeSync(fd));
  let renames = 0;
  let destinationInode;
  spyRecoveryRename(t, path, (from) => {
    staged = from;
    renames++;
    destinationInode = statSync(path).ino;
    synced.push(["rename"]);
  });
  observe = true;
  assert.equal(runner.cleanup(), false);
  const expected = {
    dockerHost: "unix:///fixture.sock", daemonId, containerName: host.containerName,
    networkName: host.networkName, containerId: container, state: "unconfirmed",
  };
  assert.deepEqual(synced, [["stage", expected], ["rename"], ["directory", expected, false]]);
  assert.equal(renames, 1);
  assert.equal(destinationInode, fstatSync(fd).ino);
  assert.equal(JSON.parse(readFileSync(fd, "utf8")).state, "pending");
  assert.equal(JSON.parse(await readFile(path, "utf8")).state, "unconfirmed");
});

test("unconfirmed recovery rename failure preserves the pending record and reports identifiers", linuxDocker, async (t) => {
  const work = await scratch(t);
  const path = join(work, "docker-recovery.json");
  const host = fakeHost({ failCleanup: "network" });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), false);
  const original = await readFile(path, "utf8");
  const { ino } = await stat(path);
  assert.equal(JSON.parse(original).state, "pending");
  let staged;
  spyRecoveryRename(t, path, (from) => {
    staged = from;
    throw Object.assign(new Error("fixture rename failure"), { code: "EIO" });
  });

  assert.equal(runner.cleanup(), false);
  assert.ok(staged);
  await assert.rejects(stat(staged), { code: "ENOENT" });
  assert.equal((await stat(path)).ino, ino);
  assert.equal(await readFile(path, "utf8"), original);
  assert.deepEqual(host.recovery.map(JSON.parse), [{
    code: "docker-recovery", daemonId, containerId: container,
    containerName: host.containerName, networkName: host.networkName,
  }]);
});

test("recovery rename failure stops before start and cleans up Docker resources", linuxDocker, async (t) => {
  const work = await scratch(t);
  const path = join(work, "docker-recovery.json");
  const host = fakeHost();
  let staged;
  spyRecoveryRename(t, path, (from) => {
    if (staged !== undefined) return;
    staged = from;
    throw Object.assign(new Error("fixture rename failure"), { code: "EIO" });
  });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }),
    { message: "recovery-record" });
  assert.ok(staged);
  await assert.rejects(stat(staged), { code: "ENOENT" });
  const pending = JSON.parse(await readFile(path, "utf8"));
  assert.equal(pending.state, "pending");
  assert.equal(Object.hasOwn(pending, "containerId"), false);
  assert.equal(host.calls.includes("container start"), false);
  assert.deepEqual(host.calls.filter((call) => call.endsWith(" remove")), ["container remove", "network remove"]);
  assert.equal(runner.cleanup(), true);
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("private recovery record precedes creation and is removed after confirmed cleanup", linuxDocker, async (t) => {
  const work = await scratch(t);
  const path = join(work, "docker-recovery.json");
  let originalFd, original;
  const opened = new Map();
  const synced = [];
  t.after(() => { if (originalFd !== undefined) closeSync(originalFd); });
  const host = fakeHost({ onNetworkCreate: () => {
    assert.deepEqual(synced, [path, work, dirname(work)]);
    originalFd = openSync(path, "r");
    original = readFileSync(path, "utf8");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const { networkName } = host;
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
      dockerHost: "unix:///fixture.sock", daemonId, networkName,
      containerName: networkName.replace("proof", "realhost"), state: "pending",
    });
  } });
  host.dependencies.openRecovery = (file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    opened.set(fd, file);
    return fd;
  };
  const updated = () => ({ ...JSON.parse(original), containerId: container });
  host.dependencies.syncRecovery = (fd) => {
    const file = opened.get(fd);
    if (synced.length === 0) {
      const record = JSON.parse(readFileSync(file, "utf8"));
      assert.match(record.networkName, /^pms-proof-[a-f0-9]{16}$/);
      assert.deepEqual(record, {
        dockerHost: "unix:///fixture.sock", daemonId, networkName: record.networkName,
        containerName: record.networkName.replace("proof", "realhost"), state: "pending",
      });
    } else if (synced.length === 3) {
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), updated());
    } else if (synced.length === 4) {
      assert.equal(file, work);
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), updated());
      assert.throws(() => statSync(synced[3]), { code: "ENOENT" });
    }
    if (synced.length === 5) assert.throws(() => statSync(path), { code: "ENOENT" });
    synced.push(file);
    fsyncSync(fd);
  };
  let renames = 0;
  spyRecoveryRename(t, path, () => {
    renames++;
    assert.equal(statSync(path).ino, fstatSync(originalFd).ino);
  });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {
    assert.equal(renames, 1);
    assert.equal(readFileSync(originalFd, "utf8"), original);
    assert.match(synced[3], /docker-recovery\.json\..+\.tmp$/);
    assert.equal(synced[4], work);
    assert.equal(synced.length, 5);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
      dockerHost: "unix:///fixture.sock", daemonId, networkName: host.networkName,
      containerName: host.containerName, containerId: container, state: "pending",
    });
  }, { symbols: [] }), true);
  assert.equal(runner.cleanup(), true);
  assert.deepEqual(synced.slice(5), [work]);
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("confirmed recovery deletion retries a failed directory sync", linuxDocker, async (t) => {
  const work = await scratch(t);
  const path = join(work, "docker-recovery.json");
  let available = true;
  let identityProbes = 0;
  const host = fakeHost({ onIdentity: () => {
    identityProbes++;
    return { status: available ? 0 : 1, stdout: available ? daemonId : "" };
  } });
  let deleting = false;
  let syncs = 0;
  host.dependencies.syncRecovery = (fd) => {
    if (deleting) {
      assert.throws(() => statSync(path), { code: "ENOENT" });
      if (++syncs <= 4) throw new Error("fixture deletion sync failure");
    }
    fsyncSync(fd);
  };
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), true);
  deleting = true;
  assert.equal(runner.cleanup(), false);
  await assert.rejects(stat(path), { code: "ENOENT" });
  const probesBeforeRetry = identityProbes;
  available = false;
  assert.equal(runner.cleanup(), false);
  await assert.rejects(stat(path), { code: "ENOENT" });
  available = true;
  assert.equal(runner.cleanup(), true);
  await assert.rejects(stat(path), { code: "ENOENT" });
  assert.equal(identityProbes, probesBeforeRetry);
  assert.deepEqual(host.recovery, []);
  assert.equal(syncs, 5);
});

test("deletion sync retry bypasses Docker after failed phase cleanup", linuxDocker, async (t) => {
  const work = await realpath(await scratch(t));
  const path = join(work, "docker-recovery.json");
  const host = fakeHost({ failCleanup: "network-once" });
  let failSync = false;
  let directorySyncs = 0;
  host.dependencies.syncRecovery = (fd) => {
    if (failSync && fs.readlinkSync(`/proc/self/fd/${fd}`) === work) {
      assert.throws(() => statSync(path), { code: "ENOENT" });
      if (++directorySyncs <= 2) throw new Error("fixture deletion sync failure");
    }
    fsyncSync(fd);
  };
  let dockerCalls = 0;
  let available = true;
  const spawn = host.dependencies.spawn;
  host.dependencies.spawn = (...args) => {
    if (!available) {
      dockerCalls++;
      return { status: 1, stderr: "fixture Docker unavailable" };
    }
    return spawn(...args);
  };
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), false);
  failSync = true;
  assert.equal(runner.cleanup(), false);
  await assert.rejects(stat(path), { code: "ENOENT" });
  available = false;
  assert.equal(runner.cleanup(), true);
  await assert.rejects(stat(path), { code: "ENOENT" });
  assert.equal(dockerCalls, 0);
  assert.equal(directorySyncs, 3);
});

test("confirmed recovery deletion retries unlink after EIO", linuxDocker, async (t) => {
  const work = await scratch(t);
  const path = join(work, "docker-recovery.json");
  let offline = false;
  let offlineProbes = 0;
  const host = fakeHost({ onIdentity: () => {
    if (offline) offlineProbes++;
    return { status: offline ? 1 : 0, stdout: offline ? "" : daemonId };
  } });
  const events = [];
  let deleting = false;
  host.dependencies.syncRecovery = (fd) => {
    if (deleting) {
      assert.throws(() => statSync(path), { code: "ENOENT" });
      events.push("sync");
    }
    fsyncSync(fd);
  };
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (file) => {
    if (file === path) {
      events.push("unlink");
      if (events.length === 1) throw Object.assign(new Error("fixture unlink failure"), { code: "EIO" });
    }
    unlink(file);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), true);
  deleting = true;
  offline = true;
  assert.equal(runner.cleanup(), false);
  assert.equal((await stat(path)).isFile(), true);
  assert.deepEqual(events, ["unlink"]);
  assert.equal(runner.cleanup(), true);
  assert.equal(offlineProbes, 0);
  assert.deepEqual(host.recovery, []);
  assert.deepEqual(events, ["unlink", "unlink", "sync"]);
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("confirmed recovery deletion retries one failed sync in the same call", linuxDocker, async (t) => {
  const work = await scratch(t);
  const host = fakeHost();
  let deleting = false;
  let attempts = 0;
  host.dependencies.syncRecovery = (fd) => {
    if (deleting && ++attempts === 1) throw new Error("fixture deletion sync failure");
    fsyncSync(fd);
  };
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), true);
  deleting = true;
  assert.equal(runner.cleanup(), true);
  assert.equal(attempts, 2);
  await assert.rejects(stat(join(work, "docker-recovery.json")), { code: "ENOENT" });
});

test("unknown network creation keeps the recovery record after an empty absence check", linuxDocker, async (t) => {
  const work = await scratch(t);
  const host = fakeHost({ absenceFallbacks: true, onNetworkCreate: () => {
    throw Object.assign(new Error("fixture create timeout"), { code: "ETIMEDOUT" });
  } });
  host.retryCleanup();
  let published = false;
  const spawn = host.dependencies.spawn;
  host.dependencies.spawn = (cmd, args, options) => {
    if (published && args[0] === "network" && args[1] === "rm") {
      published = false;
      return { status: 0 };
    }
    return spawn(cmd, args, options);
  };
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }), { code: "ETIMEDOUT" });
  assert.ok(host.cleanupProbes.includes("network absence"));
  published = true;
  assert.equal(runner.cleanup(), false);
  assert.equal(published, false);
  assert.deepEqual(host.recovery.map(JSON.parse), [{ code: "docker-recovery", daemonId, details: "docker-recovery.json" }]);
  assert.equal(JSON.parse(await readFile(join(work, "docker-recovery.json"), "utf8")).state, "unconfirmed");
});

function captureCreateError(command, args, options) {
  try {
    execFileSync(command, args, { stdio: "pipe", ...options });
  } catch (error) {
    return error;
  }
  assert.fail("fixture subprocess unexpectedly succeeded");
}

const createTimeout = captureCreateError(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeout: 50, killSignal: "SIGKILL" });
const createFailures = [
  ["timeout", createTimeout],
  ["lost response", captureCreateError(process.execPath, ["-e", "process.exit(1)"])],
  ["signal kill", captureCreateError(process.execPath, ["-e", 'process.kill(process.pid, "SIGKILL")'])],
  ["spawn error", captureCreateError(join(process.execPath, "nonexistent-executable"), [])],
  // Node also reports a signal or spawn error when there is no exit status.
  ["null status alone", Object.assign(new Error("fixture create failure"), { status: null })],
];

test("unknown creates keep recovery records after empty lookups", linuxDocker, async (t) => {
  assert.deepEqual([createTimeout.code, createTimeout.status, createTimeout.signal], ["ETIMEDOUT", null, "SIGKILL"]);
  for (const resource of ["network", "container"]) {
    for (const [scenario, failure] of createFailures) {
      await t.test(`${resource} / ${scenario}`, async (t) => {
        const work = await scratch(t);
        const host = fakeHost({ absenceFallbacks: resource === "network" });
        host.retryCleanup();
        const run = host.dependencies.run;
        const spawn = host.dependencies.spawn;
        let createLabel, networkName;
        const lookups = [];
        host.dependencies.run = (cmd, args, options) => {
          if (resource === "network" && args[0] === "network" && args[1] === "create") {
            networkName = args.at(-1);
            throw failure;
          }
          if (resource === "container" && args[0] === "create") {
            createLabel = args[args.indexOf("--label") + 1];
            throw failure;
          }
          return run(cmd, args, options);
        };
        host.dependencies.spawn = (cmd, args, options) => {
          if (args[0] === "ps" || args[0] === "network" && args[1] === "ls") lookups.push(args);
          return spawn(cmd, args, options);
        };
        const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
        await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }),
          (error) => error === failure);
        assert.equal(runner.cleanup(), false);
        if (resource === "container") {
          assert.match(createLabel, /^pms-realhost=[a-f0-9]{16}$/);
          const lookup = ["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${createLabel}`];
          assert.deepEqual(lookups, [lookup, lookup]);
        } else {
          assert.match(networkName, /^pms-proof-[a-f0-9]{16}$/);
          const lookup = ["network", "ls", "--filter", `name=^${networkName}$`, "--quiet"];
          assert.deepEqual(lookups.filter(([command]) => command === "network"), [lookup, lookup]);
        }
        assert.deepEqual(host.recovery.map(JSON.parse), [{ code: "docker-recovery", daemonId, details: "docker-recovery.json" }]);
        assert.equal(JSON.parse(await readFile(join(work, "docker-recovery.json"), "utf8")).state, "unconfirmed");
      });
    }
  }
});

test("fallback browser failure preserves the original page setup error", linuxDocker, async (t) => {
  const work = await scratch(t);
  const error = new Error("fixture page setup");
  const host = fakeHost({ rejectNewPage: error,
    onContextClose: async () => { throw new Error("fixture context close"); },
    onBrowserClose: async () => { throw new Error("fixture browser close"); },
  });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  let failures = 0;
  await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), {
    symbols: [], onCleanupFailure: () => { failures++; },
  }), (actual) => actual === error);
  assert.equal(failures, 1);
  assert.equal(runner.cleanup(), true);
  assert.equal(await Promise.race([runner.browserStopped(35_000), nextTurn("pending")]), false);
});

test("rejected Chromium launch is unconfirmed without a signal", linuxDocker, async (t) => {
  const work = await scratch(t);
  const error = new Error("fixture launch rejection");
  const host = fakeHost({ onLaunch: async () => { throw error; } });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  try {
    await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }),
      (actual) => actual === error);
    assert.equal(await runner.browserStopped(35_000), false);
  } finally {
    assert.equal(runner.cleanup(), true);
  }
});

const rejectedLaunchCases = ["early-exit", "abort", "timeout", "headless-shell", "spawn", "spawn-debug"];
const rejectedLaunchBinary = process.env.PROOF_TEST_REJECTED_LAUNCH_BINARY;
if (!rejectedLaunchBinary) {
  test("rejected Chromium launch keeps its executable path out of subprocess streams", linuxDocker, async (t) => {
    const root = await scratch(t);
    const marker = `browser-cache-${basename(root)}`;
    const cache = join(root, marker);
    const privatePath = join(cache, "chromium");
    await mkdir(cache);
    await writeFile(privatePath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const env = { ...process.env, PROOF_TEST_REJECTED_LAUNCH_BINARY: privatePath };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, [
      "--test", "--test-concurrency=1", "--test-reporter=spec", "--test-isolation=none",
      "--test-name-pattern=^rejected Chromium launch retains scratch",
      import.meta.filename,
    ], { timeout: 30_000, killSignal: "SIGKILL", env });
    assert.ifError(child.error);
    for (const stream of [child.stdout, child.stderr]) {
      assert.ok(!stream.toString("utf8").includes(marker));
    }
    assert.equal(child.status, 0, child.stdout.toString("utf8") + child.stderr.toString("utf8"));
    const stdout = child.stdout.toString("utf8");
    assert.match(stdout, /tests 6\b/);
    for (const kind of rejectedLaunchCases) {
      assert.ok(stdout.split(/\r?\n/).includes(`intended launch rejected: ${kind}`));
    }
  });
} else {
  for (const kind of rejectedLaunchCases) {
    test(`rejected Chromium launch retains scratch and preserves the phase error (${kind})`, linuxDocker, async (t) => {
      let privatePath = rejectedLaunchBinary;
      const cache = dirname(privatePath);
      const marker = basename(cache);
      process.env.PLAYWRIGHT_BROWSERS_PATH = cache;
      t.after(() => { delete process.env.PLAYWRIGHT_BROWSERS_PATH; });
      const createTemp = fsPromises.mkdtemp;
      const tempMock = t.mock.method(fsPromises, "mkdtemp", (prefix) =>
        createTemp(join(dirname(cache), basename(prefix))));
      t.after(() => {
        tempMock.mock.restore();
        syncBuiltinESMExports();
      });
      syncBuiltinESMExports();
      const { errors } = await import("playwright-core");
      const LaunchError = kind === "timeout" ? errors.TimeoutError : Error;
      const fullBinary = kind === "headless-shell" ? join(cache, "missing") : privatePath;
      if (kind === "headless-shell") {
        const { default: { registry: { registry } } } = await import("playwright-core/lib/coreBundle");
        privatePath = registry.findExecutable("chromium-headless-shell").executablePath();
        assert.ok(privatePath.startsWith(cache + "/"));
        await mkdir(dirname(privatePath), { recursive: true });
        await writeFile(privatePath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      }
      if (kind === "spawn-debug") {
        process.env.PMS_PROOF_DEBUG_CONSOLE = "1";
        t.after(() => { delete process.env.PMS_PROOF_DEBUG_CONSOLE; });
      }
      const output = [];
      const stderr = [];
      const signals = new EventEmitter();
      let intendedRejection = false;
      const host = fakeHost({ fullBinary, wantedBinary: privatePath, onLaunch: async () => {
        await nextTurn();
        if (kind === "abort") signals.emit("SIGTERM");
        const log = `<launching> ${privatePath} --headless`;
        const message = kind === "timeout"
          ? `Timeout 60000ms exceeded.\nCall log:\n  - ${log}`
          : kind.startsWith("spawn")
            ? `spawn ${privatePath} ENOENT`
            : `Failed to launch the browser process.\nBrowser logs:\n${log}`;
        const error = new LaunchError(`browserType.launch: ${message}`);
        error.log = [log];
        intendedRejection = true;
        throw error;
      } });
      let scratchPath, results;
      const exit = await runProof("fixture", {
        signals, offline: false, offlineRun: async () => offlineResult,
        makeRunner: async (out, options) => {
          scratchPath = options.scratch;
          t.after(() => rm(scratchPath, { recursive: true, force: true }));
          t.after(() => rm(out, { recursive: true, force: true }));
          const runner = await realhost(out, { ...options, port: 18088, dependencies: host.dependencies });
          return { ...runner, zipOf: async () => Buffer.alloc(0), async browserStopped(ms) {
            const stopped = await Promise.race([runner.browserStopped(ms), nextTurn("pending")]);
            assert.equal(stopped, false);
            return stopped;
          } };
        },
        remove: async () => assert.fail("scratch removed after rejected launch"),
        output: (line) => output.push(line),
        stderr: (line) => stderr.push(line),
        write: async (_path, data) => { results = JSON.parse(data); },
      });
      assert.equal(exit, 1);
      assert.equal(host.calls.filter((call) => call === "launch").length, 1);
      assert.deepEqual(host.recovery, []);
      assert.ok(!output.join("\n").includes(marker));
      assert.ok(!stderr.join("\n").includes(marker));
      assert.equal((await stat(scratchPath)).isDirectory(), true);
      assert.equal(results.phaseB.verdict, "FAIL");
      assert.equal(results.phaseB.code, "server");
      assert.equal(results.phaseB.cleanup, "failed");
      assert.equal(results.phaseB.scratch, "retained");
      if (intendedRejection) console.log(`intended launch rejected: ${kind}`);
    });
  }
}

for (const closeRejects of [false, true]) {
  test(`abort during a resolved launch follows browser close (rejects: ${closeRejects})`, linuxDocker, async (t) => {
    const work = await scratch(t);
    const controller = new AbortController();
    const interruption = new Error("fixture interruption");
    const host = fakeHost({
      onLaunch: async () => controller.abort(interruption),
      onBrowserClose: async () => { if (closeRejects) throw new Error("fixture close failure"); },
    });
    const runner = await realhost(work, { privateRun: true, port: 18088, signal: controller.signal,
      dependencies: host.dependencies });
    try {
      await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }),
        (actual) => actual === interruption);
      assert.equal(await runner.browserStopped(35_000), !closeRejects);
    } finally {
      assert.equal(runner.cleanup(), true);
    }
  });
}

for (const scenario of ["persistent", "retry succeeds", "write fails", "fallback timeout"]) {
  test(`private recovery before console scoring (${scenario})`, linuxDocker, async (t) => {
    const work = await scratch(t);
    const path = join(work, "docker-recovery.json");
    const fallback = scenario === "fallback timeout";
    const succeeds = scenario === "retry succeeds";
    const host = fakeHost({
      failCleanup: succeeds ? "network-once" : "network",
      onContextClose: fallback ? async () => { throw new Error("fixture context close"); } : undefined,
      onBrowserClose: fallback ? () => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        queueMicrotask(() => t.mock.timers.tick(10_000));
        return new Promise(() => {});
      } : undefined,
    });
    let stage = 0;
    host.dependencies.openRecovery = (file, flags, mode) => {
      if (file.endsWith(".tmp")) {
        stage++;
        if (stage === 2 && scenario === "write fails") throw new Error("fixture write failure");
      }
      return openSync(file, flags, mode);
    };
    const report = host.dependencies.report;
    host.dependencies.report = (line) => {
      host.calls.push("recovery notice");
      report(line);
    };
    const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
    let cleanupFailed = false;
    let scored = false;
    let cleanedUp;
    let bodyPassed = false;
    try {
      const run = runner.withServer("ui", Buffer.alloc(0), async () => {}, {
        symbols: [],
        onCleanupFailure: () => { cleanupFailed = true; },
        async onConsole() {
          host.calls.push("console scoring");
          scored = true;
          assert.equal(JSON.parse(await readFile(path, "utf8")).state,
            succeeds || scenario === "write fails" ? "pending" : "unconfirmed");
          assert.equal(host.recovery.length, succeeds ? 0 : 1);
        },
      });
      if (fallback) {
        await assert.rejects(run, { message: "browser-close" });
        assert.equal(cleanupFailed, true);
        // Published by the teardown itself, before the final cleanup could rewrite the record.
        assert.equal(JSON.parse(await readFile(path, "utf8")).state, "unconfirmed");
        assert.equal(host.recovery.length, 1);
      } else {
        await run;
      }
      assert.equal(scored, !fallback);
      assert.deepEqual(host.calls.filter((call) => ["network remove", "recovery notice", "console scoring"].includes(call)),
        ["network remove", "network remove", ...succeeds ? [] : ["recovery notice"], ...fallback ? [] : ["console scoring"]]);
      if (scenario === "write fails") {
        assert.deepEqual(JSON.parse(host.recovery[0]), {
          code: "docker-recovery", daemonId, containerId: container,
          containerName: host.containerName, networkName: host.networkName,
        });
      }
      bodyPassed = true;
    } finally {
      // Always restore TMPDIR and run the final cleanup, even after a failed assertion above,
      // without letting a cleanup error replace that earlier failure.
      try { cleanedUp = runner.cleanup(); }
      catch (error) { if (bodyPassed) throw error; }
    }
    assert.equal(cleanedUp, succeeds);
    assert.equal(host.recovery.length, succeeds ? 0 : scenario === "write fails" ? 2 : 1);
    if (succeeds) {
      assert.equal(stage, 1);
      await assert.rejects(stat(path), { code: "ENOENT" });
    } else {
      assert.equal(JSON.parse(await readFile(path, "utf8")).state, "unconfirmed");
      assert.equal(JSON.parse(host.recovery.at(-1)).details, "docker-recovery.json");
    }
  });
}

test("empty console capture is scored after retrying private removal", linuxDocker, async (t) => {
  const work = await scratch(t);
  const host = fakeHost({ failCleanup: "network-once", onBrowserClose: async () => { throw new Error("fixture close failure"); } });
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  let matches;
  await assert.rejects(runner.withServer("ui", Buffer.alloc(0), async () => {}, {
    symbols: [],
    onConsole(messages, incomplete) {
      assert.deepEqual(messages, []);
      assert.equal(incomplete, false);
      assert.equal(host.calls.filter((call) => call === "network remove").length, 2);
      matches = messages.length;
    },
  }), { message: "browser-close" });
  assert.equal(matches, 0);
  assert.equal(runner.cleanup(), true);
});

test("worker retains scratch when browser shutdown is unconfirmed", linuxDocker, async (t) => {
  let scratchPath, results;
  const exit = await runProof("fixture", {
    offline: false, offlineRun: async () => offlineResult,
    makeRunner: async (out, options) => {
      scratchPath = options.scratch;
      t.after(() => rm(scratchPath, { recursive: true, force: true }));
      t.after(() => rm(out, { recursive: true, force: true }));
      return {
        zipOf: async () => Buffer.alloc(0), cleanup: () => true,
        withServer: async () => { throw new Error("browser-close"); },
        browserStopped: async (ms) => { assert.equal(ms, 35_000); return false; },
      };
    },
    remove: async () => assert.fail("scratch removed during browser shutdown"),
    output: () => {},
    write: async (_path, data) => { results = JSON.parse(data); },
  });
  assert.equal(exit, 1);
  assert.equal((await stat(scratchPath)).isDirectory(), true);
  assert.equal(results.phaseB.code, "browser-close");
  assert.equal(results.phaseB.cleanup, "failed");
  assert.equal(results.phaseB.scratch, "retained");
});

test("abort during executable validation leaves browser shutdown confirmed", linuxDocker, async (t) => {
  const work = await scratch(t);
  const controller = new AbortController();
  const interruption = new Error("fixture interruption");
  const host = fakeHost();
  const load = host.dependencies.loadChromium;
  host.dependencies.loadChromium = async () => ({
    ...await load(),
    executablePath() {
      controller.abort(interruption);
      return process.execPath;
    },
  });
  const runner = await realhost(work, { privateRun: true, port: 18088, signal: controller.signal, dependencies: host.dependencies });
  try {
    await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }),
      (actual) => actual === interruption);
    assert.ok(!host.calls.includes("launch"));
    assert.equal(await runner.browserStopped(35_000), true);
  } finally {
    assert.equal(runner.cleanup(), true);
  }
});

for (const resolveOnAbort of [false, true]) {
  test(`normal browser close remains tracked after teardown times out (resolve on abort: ${resolveOnAbort})`, linuxDocker, async (t) => {
    const work = await scratch(t);
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const close = Promise.withResolvers();
    const host = fakeHost({ onBrowserClose: (browser) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      started.resolve(browser);
      return close.promise;
    } });
    const runner = await realhost(work, { privateRun: true, port: 18088, signal: controller.signal, dependencies: host.dependencies });
    try {
      const rejected = assert.rejects(runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }),
        { message: "browser-close" });
      const browser = await Promise.race([started.promise, rejected.then(() => assert.fail("browser close did not start"))]);
      browser.emit("disconnected");
      assert.equal(await Promise.race([rejected, nextTurn("pending")]), "pending");
      t.mock.timers.tick(10_000);
      await rejected;
      for (const ms of [1_000, 35_000]) {
        const stopped = runner.browserStopped(ms);
        browser.emit("disconnected");
        t.mock.timers.tick(ms - 1);
        assert.equal(await Promise.race([stopped, nextTurn("pending")]), "pending");
        t.mock.timers.tick(1);
        assert.equal(await Promise.race([stopped, nextTurn("pending")]), false);
      }
      const schedule = t.mock.method(globalThis, "setTimeout");
      const clear = t.mock.method(globalThis, "clearTimeout");
      const interruptedWait = runner.browserStopped(35_000);
      const timer = schedule.mock.calls.at(-1).result;
      controller.abort();
      t.mock.timers.tick(34_999);
      assert.equal(await Promise.race([interruptedWait, nextTurn("pending")]), "pending");
      if (resolveOnAbort) {
        close.resolve();
        assert.equal(await interruptedWait, true);
        assert.ok(clear.mock.calls.some(({ arguments: [handle] }) => handle === timer));
        return;
      }

      const abortedWait = runner.browserStopped(35_000);
      t.mock.timers.tick(1);
      assert.equal(await Promise.race([interruptedWait, nextTurn("pending")]), false);
      t.mock.timers.tick(34_998);
      assert.equal(await Promise.race([abortedWait, nextTurn("pending")]), "pending");
      t.mock.timers.tick(1);
      assert.equal(await Promise.race([abortedWait, nextTurn("pending")]), false);

      const finished = runner.browserStopped(35_000);
      t.mock.timers.tick(34_999);
      assert.equal(await Promise.race([finished, nextTurn("pending")]), "pending");
      close.resolve();
      assert.equal(await finished, true);
    } finally {
      close.resolve();
      assert.equal(runner.cleanup(), true);
    }
  });
}

test("worker removes scratch when fallback close resolves during its first stop check", linuxDocker, async (t) => {
  const close = Promise.withResolvers();
  const host = fakeHost({
    onContextClose: async () => { throw new Error("fixture context close"); },
    onBrowserClose: async () => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      queueMicrotask(() => t.mock.timers.tick(10_000));
      await close.promise;
    },
  });
  let scratchPath, results;
  const checks = [];
  const exit = await runProof("fixture", {
    offline: false, offlineRun: async () => offlineResult,
    makeRunner: async (out, options) => {
      scratchPath = options.scratch;
      t.after(() => rm(out, { recursive: true, force: true }));
      t.after(() => rm(scratchPath, { recursive: true, force: true }));
      const runner = await realhost(out, { ...options, port: 18088, dependencies: host.dependencies });
      return { ...runner, zipOf: async () => Buffer.alloc(0), async browserStopped(ms) {
        const relayUnreferenced = host.calls.includes("relay unref");
        const stopped = runner.browserStopped(ms);
        close.resolve();
        const result = await stopped;
        checks.push([ms, result, relayUnreferenced]);
        return result;
      } };
    },
    output: () => {},
    write: async (_path, data) => { results = JSON.parse(data); },
  });
  assert.equal(exit, 1);
  assert.deepEqual(checks, [[35_000, true, true]]);
  assert.equal(results.phaseB.scratch, undefined);
  await assert.rejects(stat(scratchPath), { code: "ENOENT" });
});

test("stalled fallback browser close retains the rejecting relay until exit", linuxDocker, async (t) => {
  const work = await scratch(t);
  const closing = Promise.withResolvers();
  let active;
  let cleanupFailures = 0;
  const host = fakeHost({
    connectingUpstream: true,
    onContextClose: async () => { throw new Error("fixture context close"); },
    onBrowserClose: () => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      closing.resolve();
      return new Promise(() => {});
    },
  });
  const spawn = host.dependencies.spawn;
  host.dependencies.spawn = (cmd, args, options) => {
    if (args[0] === "rm") assert.ok(active.every((socket) => socket.destroyed));
    return spawn(cmd, args, options);
  };
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  let settled = false;
  const run = runner.withServer("ui", Buffer.alloc(0), async () => {
    const pair = () => {
      host.connectClient();
      return [host.clients.at(-1), host.upstream.at(-1)];
    };
    const pending = pair();
    const connected = pair();
    const closed = pair();
    const upstreamClosed = pair();
    assert.equal(pending[1].connecting, true);
    for (const [, upstream] of [connected, closed, upstreamClosed]) {
      upstream.connecting = false;
      upstream.emit("connect");
    }
    closed[0].destroy();
    upstreamClosed[1].destroy();
    await nextTurn();
    for (const socket of [...closed, ...upstreamClosed]) {
      assert.equal(socket.destroyed, true);
      socket.destroy = () => assert.fail("closed socket destroyed again");
    }
    active = [...pending, ...connected];
    assert.ok(active.every((socket) => !socket.destroyed));
  }, { symbols: [], onCleanupFailure: () => { cleanupFailures++; } }).finally(() => { settled = true; });
  const rejected = assert.rejects(run, { message: "browser-close" });
  await Promise.race([closing.promise, rejected.then(() => assert.fail("fallback close did not start"))]);
  t.mock.timers.tick(9_999);
  await nextTurn();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await rejected;
  const stopped = runner.browserStopped(35_000);
  t.mock.timers.tick(35_000);
  assert.equal(await stopped, false);
  assert.equal(cleanupFailures, 1);
  assert.deepEqual(host.calls.slice(-4), ["browser close", "relay unref", "container remove", "network remove"]);
  assert.equal(runner.cleanup(), true);
  assert.ok(active.every((socket) => socket.destroyed));
  const dials = host.upstream.length;
  host.connectClient();
  assert.equal(host.clients.at(-1).destroyed, true);
  assert.equal(host.upstream.length, dials);
  assert.equal(host.calls.includes("relay close"), false);
});

test("recovery sync failure stops before Docker resource creation", linuxDocker, async (t) => {
  const work = await scratch(t);
  const host = fakeHost();
  let syncs = 0;
  host.dependencies.syncRecovery = (fd) => {
    if (++syncs === 3) throw new Error("fixture sync failure");
    fsyncSync(fd);
  };
  const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
  await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }),
    { message: "recovery-record" });
  assert.equal(syncs, 3);
  assert.equal(host.networkName, undefined);
  assert.equal(host.containerName, undefined);
  assert.equal(runner.cleanup(), true);
});

test("private runner emits only a recovery record when Docker cleanup remains incomplete", linuxDocker, async (t) => {
  const dockerHost = "unix:///fixture.sock";
  t.after(() => { delete process.env.DOCKER_HOST; });
  for (const failCleanup of ["container", "network", "network-once", "file-exists"]) {
    delete process.env.DOCKER_HOST;
    const work = await scratch(t);
    const path = join(work, "docker-recovery.json");
    const host = fakeHost({ failCleanup: failCleanup === "file-exists" ? "network" : failCleanup });
    const runner = await realhost(work, { privateRun: true, port: 18088, dependencies: host.dependencies });
    process.env.DOCKER_HOST = "unix:///different-fixture.sock";
    if (failCleanup === "file-exists") await writeFile(path, "existing");
    if (failCleanup === "file-exists") {
      await assert.rejects(runner.withServer("ui", Buffer.alloc(0), () => assert.fail("phase ran"), { symbols: [] }),
        { message: "recovery-record" });
      assert.equal(host.networkName, undefined);
      assert.equal(host.containerName, undefined);
      assert.equal(await readFile(path, "utf8"), "existing");
      assert.deepEqual(host.recovery, []);
      assert.equal(runner.cleanup(), true);
      continue;
    }
    assert.equal(await runner.withServer("ui", Buffer.alloc(0), async () => {}, { symbols: [] }), false);
    assert.equal(runner.cleanup(), failCleanup === "network-once");
    if (failCleanup === "network-once") {
      assert.deepEqual(host.recovery, []);
      await assert.rejects(stat(path), { code: "ENOENT" });
      continue;
    }
    assert.equal(host.recovery.length, 1);
    const notice = JSON.parse(host.recovery[0]);
    assert.ok(!host.recovery[0].includes(dockerHost));
    assert.deepEqual(notice, { code: "docker-recovery", daemonId, details: "docker-recovery.json" });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const record = JSON.parse(await readFile(path, "utf8"));
    assert.match(record.containerName, /^pms-realhost-[a-f0-9]{16}$/);
    assert.deepEqual(record, { containerId: container, containerName: host.containerName, networkName: host.networkName, daemonId, dockerHost, state: "unconfirmed" });
  }
});

const emptyCheck = { checks: CHECK_IDS.map((check) => ({ check, status: "pass", refusals: [] })), refusals: [], hostRefusals: [] };
const noWrite = { ...emptyCheck, drop: 1, parser: { reports: {} }, importable: false, outcome: "refused", activities: {} };
const offlineResult = { drops: [noWrite], input: [], accounts: [], checkpoints: [], periods: [], symbols: {}, fakeSymbols: {} };

test("proof keeps the setup failure code when Docker cleanup also fails", linuxDocker, async (t) => {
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
        assert.equal(logs[0], work);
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
    if (failCleanup === "network") {
      const printed = logs.at(-1);
      assert.equal(printed, work);
      const { details } = JSON.parse(host.recovery[0]);
      assert.equal(details, "docker-recovery.json");
      const path = join(printed, details);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
        containerId: container, containerName: host.containerName, networkName: host.networkName, daemonId, dockerHost: "unix:///fixture.sock", state: "unconfirmed",
      });
    }
    assert.ok(!logs.join("\n").includes("PRIVATE_DOCKER_OUTPUT"));
  }
});

test("worker aborts setup and waits for a pending Chromium launch before removing scratch", linuxDocker, async (t) => {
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
      ["container start", "route", "route", "dial", "unauthenticated probe", "launch", "relay close", "container remove", "network remove", "browser close", "scratch remove"]);
    assert.equal(host.imageChecks, stage === "launch" || stage === "pull" ? 1 : 0);
  }
});

test("private build aborts the subprocess group and waits for exit before removing scratch", linuxDocker, async (t) => {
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

test("private build packages from the staged directory under scratch", linuxDocker, async (t) => {
  const work = await scratch(t);
  const buildScratch = await scratch(t);
  const packageDir = join(buildScratch, "addon", "package");
  const host = fakeHost();
  const calls = [];
  const exchangeTable = JSON.stringify({ date: "2026-01-01", listings: {} });
  host.dependencies.buildProcess = async (command, args, { cwd }) => {
    assert.equal(command, process.execPath);
    if (args[1] === "build") {
      assert.match(args[0], /\/vite\/bin\/vite\.js$/);
      const out = args[args.indexOf("--outDir") + 1];
      assert.equal(out, join(work, "build"));
      await mkdir(join(out, "assets"), { recursive: true });
      await writeFile(join(out, "addon.js"), "fixture bundle");
      await writeFile(join(out, "assets", "exchange-listings.json"), exchangeTable);
      calls.push("build");
      return;
    }
    assert.match(args[0], /\/scripts\/package\.mjs$/);
    assert.equal(args[1], "addon.zip");
    assert.equal(cwd, packageDir);
    assert.equal(await readFile(join(cwd, "dist", "addon.js"), "utf8"), "fixture bundle");
    assert.equal(await readFile(join(cwd, "dist", "assets", "exchange-listings.json"), "utf8"), exchangeTable);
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
  let selected = true;
  let imported = false;
  let displaced = false;
  const id = () => String(scenario === "fresh" ? 0 : 2 * drop + Number(imported));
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
    getByRole(role, options) {
      assert.equal(role, "button");
      assert.deepEqual(options, { name: "Clear all", exact: true });
      return { count: async () => Number(selected), click: async () => { selected = false; } };
    },
    locator(selector) {
      if (selector === 'input[type="file"]:enabled') return {
        waitFor: async ({ state }) => { assert.equal(state, "attached"); },
        setInputFiles: async (files) => {
          assert.equal(selected, false);
          selected = true;
          assert.equal(files, uploads[drop].buffers);
          drop++;
          imported = false;
          displaced = false;
        },
      };
      if (selector === "[data-drop-id]") return { getAttribute: async () => id() };
      if (selector === "[data-verdict]") return { count: async () => 1, getAttribute: async () => "matches" };
      if (selector === "[data-import]") return { click: async () => {
        imported = true;
        onImport(drop);
        if (scenario === "stale" && drop === 1) displaced = true;
      } };
      assert.equal(selector, "[data-outcome], [data-rerun-notice], [data-import-error]");
      return {
        count: async () => Number(imported),
        waitFor: async () => { assert.equal(imported, true); },
        getAttribute: async (name) => name === "data-outcome" ? "imported" : String(2 * drop + (displaced ? 10 : 0)),
      };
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
      if (scenario === "stale") {
        assert.equal(phaseB.drops[0].field, "driver");
        assert.equal(phaseB.drops[1].verdict, "PASS");
      }
      if (["swapped", "duplicate", "digest", "interval", "missing", "noncanonical", "reordered", "batch", "forgetting"].includes(scenario)) {
        assert.equal(phaseB.comparisons[0].field, scenario === "duplicate" ? "accounts" : "checkpoint");
      }
    }
  }
});
