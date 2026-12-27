import { execFile, execFileSync, spawn as spawnProcess, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ADDON_ID } from "../src/core/index.ts";
import { listingKey, parseListing } from "../src/host/listings.ts";
import { bounded, checkPrivateContainer, checkServerIdentity, dockerDeadline, finishPrivateServer, forwardPrivate, privateBrowserArgs, privateContainerArgs, privateCredentials, privateCleanup, privateNetworkArgs, privateRoute, proofEnv, requestPrivate, requireProofBridge, requireRootfulLinuxDocker } from "./proof-safety.mjs";
import { readSnapshot } from "./proof-sqlite.mjs";
import {
  checkProfileId, clearedProxyArgs, containerCleanup, dataFile, DEFAULT_IMAGE, dockerCommand, dockerEndpoint, fetchLocal, localEndpoint, parsePort, profileDatabase, proxyProblem,
} from "./safety.mjs";

export const ROOT = resolve(import.meta.dirname, "..");
const exec = (cmd, args, options = {}) => execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: "pipe", ...options });
const execAsync = promisify(execFile);
async function headlessShellPath() {
  // The pinned Playwright package exports its registry through coreBundle.
  const { default: { registry: { registry } } } = await import("playwright-core/lib/coreBundle");
  return registry.findExecutable("chromium-headless-shell")?.executablePath();
}
async function executable(path) {
  if (!path) return false;
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function runPrivateBuild(command, args, { cwd, env, signal }, { start = spawnProcess, kill = process.kill } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = start(command, args, { cwd, env, detached: true, stdio: "ignore" });
    let failure;
    const stop = (error) => {
      if (failure) return;
      failure = error;
      // Vite can start helper processes. Signal the whole group before waiting for close.
      if (child.pid) {
        try { kill(-child.pid, "SIGKILL"); } catch {}
      }
    };
    const abort = () => stop(signal.reason);
    const timer = setTimeout(() => stop(new Error("build")), 120_000);
    child.once("error", (error) => { failure ??= error; });
    child.once("close", (status) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (failure || status !== 0) reject(failure ?? new Error("build"));
      else resolve();
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const remaining = (end) => Math.max(0, Math.ceil(end - performance.now()));
const requestSignal = (end, limit = 30_000) => {
  const ms = Math.min(remaining(end), limit);
  if (!ms) throw new Error("the HTTP request deadline expired");
  return AbortSignal.timeout(ms);
};
const listening = (port) => new Promise((done) => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.once("connect", () => (socket.destroy(), done(true)));
  socket.once("error", () => done(false));
});

export function captureConsole(page, withSource = false, privateRun = false, drainTimeout = 5_000) {
  const messages = [];
  const sources = new Set();
  let failed = false;
  let bytes = 0;
  let reserved = 0;
  const context = page.context();
  const sourceAt = (owner, url) => /^(?:blob:|about:srcdoc)|\/addon-sandbox\.html/.test(url)
    || owner?.frames().some((f) => f.parentFrame() && f.url() === url)
    ? "add-on-frame" : "host-page";
  const add = (entry) => {
    bytes += entry.text.length + (entry.details?.length ?? 0);
    if (messages.length >= 10_000 || bytes > 8 * 1024 * 1024) {
      failed = true;
      return false;
    }
    messages.push(entry);
    return true;
  };
  const onMessage = (message) => {
    try {
      collect(message);
    } catch {
      failed = true;
    }
  };
  const collect = (message) => {
    const entry = { text: message.text(), level: message.type(), source: withSource ? sourceAt(message.page(), message.location().url) : "host-page" };
    if (!add(entry) || failed || !privateRun && !withSource) return;
    const args = message.args();
    if (args.length > 64 || sources.size >= 512 || bytes + reserved + args.length * 65536 > 8 * 1024 * 1024) {
      failed = true;
      return;
    }
    const reservation = args.length * 65536;
    reserved += reservation;
    const job = Promise.allSettled(args.map(async (arg) => arg.evaluate((value) => {
      const seen = new Set();
      const values = [];
      let size = 0;
      let nodes = 0;
      const walk = (item, depth = 0) => {
        if (++nodes > 1024 || depth > 8) throw new Error("console-capture");
        if (item === null || typeof item !== "object") {
          if (typeof item !== "function" && typeof item !== "symbol") {
            const text = String(item);
            size += text.length;
            if (size > 65536) throw new Error("console-capture");
            values.push(text);
          }
          return;
        }
        if (seen.has(item)) return;
        seen.add(item);
        if (item instanceof Map || item instanceof Set) {
          for (const child of item) walk(child, depth + 1);
        } else {
          for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(item))) {
            if (!descriptor.enumerable && !(item instanceof Error)) continue;
            walk(name, depth + 1);
            if ("value" in descriptor) walk(descriptor.value, depth + 1);
          }
        }
      };
      walk(value);
      return { top: typeof window === "undefined" ? undefined : window === window.top, values };
    }))).then((results) => {
      if (privateRun && results.some((result) => result.status === "rejected")) failed = true;
      const data = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      const top = data[0]?.top;
      if (top !== undefined) entry.source = top ? "host-page" : "add-on-frame";
      if (privateRun) {
        const args = data.flatMap((d) => d.values);
        bytes += args.reduce((n, value) => n + value.length, 0);
        if (bytes > 8 * 1024 * 1024) failed = true;
        else entry.args = args;
      }
    }).catch(() => { if (privateRun) failed = true; }).finally(() => { reserved -= reservation; sources.delete(job); });
    sources.add(job);
  };
  const onError = (error) => {
    try {
      if (!privateRun && error.page() !== page) return;
      const e = error.error();
      add({ text: e.message, details: privateRun ? e.stack : undefined, level: "error",
        source: withSource ? sourceAt(error.page(), error.location().url) : "host-page" });
    } catch {
      failed = true;
    }
  };
  const emitter = privateRun ? context : page;
  emitter.on("console", onMessage);
  context.on("weberror", onError);
  const drain = async () => {
    do {
      await Promise.all(sources);
      await new Promise(setImmediate);
    } while (sources.size);
  };
  const drainCapture = async () => {
    try {
      await bounded(drain(), drainTimeout, "console-capture");
    } catch {
      failed = true;
    }
  };
  return async (stopProducers) => {
    try {
      await drainCapture();
      if (stopProducers) {
        try {
          await stopProducers(drainCapture);
        } catch {
          failed = true;
        }
        await drainCapture();
      }
      if (failed && privateRun) throw new Error("console-capture");
      return { messages, incomplete: failed };
    } finally {
      emitter.off("console", onMessage);
      context.off("weberror", onError);
    }
  };
}

export async function finishConsoleAfterClose(close, finish, onConsole) {
  try {
    await close();
  } finally {
    if (finish) {
      const { messages, incomplete } = await finish();
      await onConsole?.(messages, incomplete);
    }
  }
}

export async function finishPrivateConsole(context, close, finish, onConsole, timeout = 5_000) {
  let capture;
  let contextClosed = !context;
  try {
    if (finish) {
      // Unload the host and its add-on before removing the server or invalidating argument handles.
      capture = await finish(async (drain) => {
        const blanked = new Set();
        const end = performance.now() + timeout;
        try {
          while (true) {
            const pending = context.pages().filter((page) => !blanked.has(page) || page.url() !== "about:blank");
            if (!pending.length) break;
            const ms = remaining(end);
            if (!ms) throw new Error("console-capture");
            const navigations = await Promise.allSettled(pending.map(async (page) => {
              await bounded(page.goto("about:blank", { timeout: ms, waitUntil: "load" }), ms, "console-capture");
              if (page.url() !== "about:blank") throw new Error("console-capture");
              blanked.add(page);
            }));
            if (navigations.some((result) => result.status === "rejected")) throw new Error("console-capture");
            await drain();
          }
        } finally {
          await bounded(context.close(), timeout, "console-capture");
          contextClosed = true;
        }
      });
    } else if (context) {
      await bounded(context.close(), timeout, "console-capture");
      contextClosed = true;
    }
  } finally {
    await close(contextClosed);
  }
  if (capture) await onConsole?.(capture.messages, capture.incomplete);
}

/** A made-up market asset on XNSE in INR, for POST /assets. */
export const newAsset = (symbol, over = {}) => ({
  kind: "INVESTMENT", name: `MADE-UP ${symbol}`, displayCode: symbol, isActive: true, quoteMode: "MARKET", quoteCcy: "INR", instrumentType: "EQUITY",
  instrumentSymbol: symbol, instrumentExchangeMic: "XNSE", ...over,
});

/** Use the runner's stored fixture binding to save a symbol mapping as the 3.14.0 edit sheet does. */
export async function setYahooPriceSymbol(request, query, seededAssetId, choice) {
  const raw = query("SELECT value FROM addon_storage WHERE addon_id = ? AND key = ?", ADDON_ID, listingKey("INE000Y01012"))[0]?.value;
  const listing = typeof raw === "string" ? parseListing(raw) : undefined;
  if (!listing?.assetId || listing.assetId !== seededAssetId || listing.symbol !== "EXPOW" || listing.exchangeMic !== "XNSE") {
    return { error: "The stored EXPOW listing does not name the seeded fixture asset." };
  }
  const assetId = listing.assetId;
  const symbol = "EXPOW-PRICES.NS";
  if (choice.assetId !== assetId) return { error: "The frame requested a different asset than the recorded EXPOW asset." };
  if (choice.symbol !== symbol) return { error: "The frame requested a different Yahoo symbol than the fixture uses." };
  const id = encodeURIComponent(assetId);
  const asset = await request("GET", `/assets/profile?assetId=${id}`);
  if (asset?.id !== assetId || asset.instrumentSymbol !== listing.symbol || asset.instrumentExchangeMic !== listing.exchangeMic ||
    asset.quoteCcy !== listing.quoteCcy || asset.instrumentType !== listing.instrumentType) {
    return { error: "The recorded asset profile does not match the stored EXPOW listing." };
  }
  await request("PUT", `/assets/profile/${id}`, {
    id: assetId, displayCode: asset.displayCode, name: asset.name ?? "", notes: asset.notes ?? "",
    instrumentType: asset.instrumentType, quoteMode: asset.quoteMode, quoteCcy: asset.quoteCcy,
    instrumentExchangeMic: asset.instrumentExchangeMic ?? undefined, metadata: asset.metadata,
    providerConfig: { preferred_provider: "YAHOO", overrides: { YAHOO: { type: "equity_symbol", symbol } } },
  });
  return {};
}

export async function realhost(work, {
  privateRun = false, scratch = work, port = parsePort(process.env.PMS_SPIKE_PORT ?? "18088"), signal,
  dependencies: {
    run = exec, pull = execAsync, spawn = spawnSync, socketStat = stat, socketRealpath = realpath, portBusy = listening, relayOptions,
    buildProcess = runPrivateBuild, openRecovery = openSync, syncRecovery = fsyncSync,
    http = requestPrivate, report = console.error, loadChromium = async () => (await import("playwright-core")).chromium,
  } = {},
} = {}) {
  signal?.throwIfAborted();
  if (privateRun && process.env.PMS_SPIKE_IMAGE) throw new Error("image-override");
  const IMAGE = privateRun ? DEFAULT_IMAGE : process.env.PMS_SPIKE_IMAGE || DEFAULT_IMAGE;
  const dockerEnv = privateRun ? proofEnv(process.env) : process.env;
  const dockerLimits = dockerDeadline();
  const PORT = port;
  // The local Docker daemon only, pinned once.
  const endpoint = dockerEndpoint({
    dockerHost: process.env.DOCKER_HOST,
    contextHost: process.env.DOCKER_HOST ? undefined : run("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { ...dockerLimits, env: dockerEnv }).trim(),
  });
  const socketPath = endpoint.slice("unix://".length);
  const pinnedPath = privateRun ? await socketRealpath(socketPath).catch(() => { throw new Error("docker-platform"); }) : socketPath;
  const DOCKER = "unix://" + pinnedPath;
  if (!localEndpoint(DOCKER)) throw new Error("docker-platform");
  if (!(await socketStat(pinnedPath).catch(() => null))?.isSocket()) throw new Error(`${DOCKER} isn't a socket`);
  signal?.throwIfAborted();
  const dockerInvocation = (args, env = dockerEnv) => {
    if (!privateRun) return dockerCommand(DOCKER, args, env);
    const { DOCKER_CONTEXT, ...rest } = env;
    return { args, env: { ...rest, DOCKER_HOST: DOCKER } };
  };
  const docker = (args, { env = dockerEnv, ...options } = {}) => {
    signal?.throwIfAborted();
    const command = dockerInvocation(args, env);
    return run("docker", command.args, { ...dockerLimits, ...options, env: command.env });
  };
  const daemonId = privateRun ? requireRootfulLinuxDocker(() => docker(["info", "--format", "{{json .}}"])) : undefined;
  const dockerQuiet = (args, options = {}) => {
    const command = dockerInvocation(args);
    const result = spawn("docker", command.args, { ...dockerLimits, ...options, encoding: "utf8", env: command.env });
    return { ok: result.status === 0, stdout: result.stdout ?? "", detail: result.status === 0 ? "" : (result.stderr || result.error?.message || `exit ${result.status}`).trim() };
  };
  const sameDaemon = () => {
    const identity = dockerQuiet(["info", "--format", "{{.ID}}"]);
    return identity.ok && identity.stdout.trim() === daemonId;
  };
  const requireDaemon = () => {
    if (!sameDaemon()) throw new Error("docker-platform");
  };
  if (await portBusy(PORT)) throw new Error(`something already listens on 127.0.0.1:${PORT}; set PMS_SPIKE_PORT to a free port`);
  signal?.throwIfAborted();

  work ??= await mkdtemp("/var/tmp/pms-realhost-");
  scratch ??= work;

  const dirs = Object.fromEntries(["data-ui", "data-probe", "tmp", "chromium", "xdg-cache", "xdg-config", "addon", "probe"].map((n) => [n, join(scratch, n)]));
  for (const n of privateRun ? ["tmp", "xdg-cache", "xdg-config"] : Object.keys(dirs)) {
    signal?.throwIfAborted();
    await mkdir(dirs[n], { recursive: true });
  }
  signal?.throwIfAborted();
  const tmpdir = process.env.TMPDIR;
  process.env.TMPDIR = dirs.tmp;
  const childEnv = { ...(privateRun ? proofEnv(process.env) : process.env), TMPDIR: dirs.tmp, XDG_CACHE_HOME: dirs["xdg-cache"], XDG_CONFIG_HOME: dirs["xdg-config"] };
  /** An add-on's zip with the real manifest.json: `entry` is the add-on or the probe. */
  async function zipOf(entry, name) {
    signal?.throwIfAborted();
    const dir = dirs[name];
    const build = privateRun ? join(work, "build") : join(dir, "build");
    const args = ["build", "--configLoader", "runner", "--config", "spike/realhost.vite.config.ts", "--outDir", build, "--emptyOutDir", "--logLevel", "warn"];
    const env = { ...childEnv, PMS_SPIKE_VITE_CACHE: join(scratch, "vite-cache"), PMS_REALHOST_ENTRY: entry };
    if (privateRun) {
      const vite = fileURLToPath(new URL("./bin/vite.js", import.meta.resolve("vite/package.json")));
      await buildProcess(process.execPath, [vite, ...args], { cwd: ROOT, env, signal });
    } else run("pnpm", ["exec", "vite", ...args], { stdio: "inherit", env });
    signal?.throwIfAborted();
    const pkg = join(dir, "package");
    await mkdir(join(pkg, "dist"), { recursive: true });
    for (const file of ["manifest.json", "package.json", "README.md", "LICENSE"]) await copyFile(join(ROOT, file), join(pkg, file));
    await copyFile(join(build, "addon.js"), join(pkg, "dist/addon.js"));
    // The base config emits the bundled exchange table (spec §5) next to addon.js; the package
    // script requires it, and the add-on reads it through the host.
    await mkdir(join(pkg, "dist/assets"), { recursive: true });
    await copyFile(join(build, "assets/exchange-listings.json"), join(pkg, "dist/assets/exchange-listings.json"));
    signal?.throwIfAborted();
    const packageArgs = [join(ROOT, "scripts/package.mjs"), "addon.zip"];
    const packageEnv = { ...childEnv, SOURCE_DATE_EPOCH: "315532800" };
    if (privateRun) await buildProcess(process.execPath, packageArgs, { cwd: pkg, env: packageEnv, signal });
    else run(process.execPath, packageArgs, { cwd: pkg, env: packageEnv });
    return readFile(join(pkg, "addon.zip"));
  }
  // Every container this run starts, removed however the run ends (a removal that fails is tried
  // again on exit). An uncatchable end (SIGKILL, a power cut) leaves it: remove it by hand with
  // `docker ps -a --filter label=pms-realhost` and `docker rm --force <ID>`.
  const cleanups = [];
  let pendingBrowserClose;
  let launchUnconfirmed = false;
  if (!privateRun) {
    process.on("exit", () => cleanups.forEach((c) => c.run()));
    let stopping = false;
    for (const [event, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
      process.on(event, () => {
        if (stopping) return;
        stopping = true;
        console.error(`${event}: removing the container`);
        cleanups.forEach((c) => c.run());
        process.exit(code);
      });
    }
  }
  /** The image each server ran, as Docker says it is, and whether it's the pinned one. */
  const images = [];
  const BASE = `http://127.0.0.1:${PORT}`;

  /**
   * A throwaway Wealthfolio server for one phase, in a container of its own (a fresh profile), with
   * the supplied securities as made-up market-priced assets and `zip` installed; `phase` gets what it
   * needs to drive it. The container is removed when the phase ends, however it ends. `timezone`
   * false leaves the profile's timezone unset (""), as a fresh install has it: 3.14.0 can't set it
   * back to "" once set ("Timezone cannot be empty").
   */
  async function withServer(name, zip, phase, { timezone = true, symbols = ["EXIND", "EXPOW", "EXETF"], onConsole, onCleanupFailure, consoleSources = false, isins } = {}) {
    const data = dirs[`data-${name}`];
    const nonce = randomBytes(8).toString("hex");
    const cleanup = privateRun ? privateCleanup(dockerQuiet, DOCKER, nonce) : containerCleanup({
      host: DOCKER,
      remove: (id) => dockerQuiet(["rm", "--force", id]),
      find: (label) => {
        const found = dockerQuiet(["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${label}`]);
        if (!found.ok) throw new Error(found.detail);
        return found.stdout.split("\n").filter(Boolean);
      },
    });
    let forward;
    if (!privateRun) cleanup.watch(`pms-realhost=${nonce}`);
    const logsDir = `/data/logs-${nonce}`;
    const network = `pms-proof-${nonce}`;
    let unknownCreate = false;
    const create = (args, options) => {
      try { return docker(args, options); }
      catch (error) {
        if (privateRun) unknownCreate = true;
        throw error;
      }
    };
    let retainRelay = false;
    let removalConfirmed = false;
    let networkWatched = false;
    const removeNetwork = () => {
      if (!networkWatched) return true;
      if (!dockerQuiet(["network", "rm", network]).ok) {
        const remaining = dockerQuiet(["network", "ls", "--filter", `name=^${network}$`, "--quiet"]);
        if (!remaining.ok || remaining.stdout.trim()) return false;
      }
      return true;
    };
    const removePrivate = () => {
      if (!sameDaemon()) return { ok: false };
      const result = cleanup.run();
      const networkRemoved = removeNetwork();
      if (!sameDaemon()) {
        cleanup.forgetResult();
        return { ok: false };
      }
      if (networkRemoved && !unknownCreate) networkWatched = false;
      if (result.ok && networkRemoved && !unknownCreate) removalConfirmed = true;
      return { ok: result.ok && networkRemoved };
    };
    const details = "docker-recovery.json";
    const recoveryPath = join(work, details);
    const names = { containerName: `pms-realhost-${nonce}`, networkName: network };
    const syncDirectory = (directory) => {
      const fd = openRecovery(directory, constants.O_RDONLY | constants.O_DIRECTORY);
      try { syncRecovery(fd); }
      finally { closeSync(fd); }
    };
    let recoveryWritten = false;
    let recoveryUnlinked = false;
    const writeRecovery = (state, containerId, initial = false) => {
      const record = { dockerHost: DOCKER, daemonId, ...names, containerId, state };
      const path = initial ? recoveryPath : recoveryPath + "." + nonce + ".tmp";
      const fd = openRecovery(path, "wx", 0o600);
      try {
        try {
          writeFileSync(fd, JSON.stringify(record) + "\n");
          syncRecovery(fd);
        } finally {
          closeSync(fd);
        }
        if (!initial) renameSync(path, recoveryPath);
        syncDirectory(work);
        if (initial) syncDirectory(dirname(work));
      } catch (error) {
        try { unlinkSync(path); } catch {}
        throw error;
      }
    };
    let publishedBeforeScan;
    const publishUnconfirmed = () => {
      const containerId = cleanup.recoveryId();
      const notice = { code: "docker-recovery", daemonId };
      try {
        writeRecovery("unconfirmed", containerId ?? undefined);
        notice.details = details;
      } catch {
        Object.assign(notice, { containerId, ...names });
      }
      const line = JSON.stringify(notice);
      if (line !== publishedBeforeScan) report(line);
      return line;
    };
    cleanups.push(privateRun ? { run: () => {
      if (!retainRelay) void forward?.stop();
      const confirmed = removalConfirmed || (removePrivate().ok && !unknownCreate);
      if (recoveryWritten && confirmed) {
        removalConfirmed = true;
        try {
          if (!recoveryUnlinked) {
            unlinkSync(recoveryPath);
            recoveryUnlinked = true;
          }
          try { syncDirectory(work); }
          catch { syncDirectory(work); }
          recoveryWritten = false;
        } catch {
          return { ok: false };
        }
      } else if (recoveryWritten) {
        publishUnconfirmed();
      }
      return { ok: confirmed };
    } } : cleanup);
    let browser;
    let finishConsole;
    let privateContext;
    let snapshot;
    let removed;
    let credentials;
    let failed = false;
    try {
      if (await portBusy(PORT)) throw new Error(`something already listens on 127.0.0.1:${PORT}`);
      signal?.throwIfAborted();
      if (privateRun && !dockerQuiet(["image", "inspect", IMAGE]).ok) {
        try {
          const command = dockerInvocation(["pull", IMAGE]);
          await pull("docker", command.args, { ...dockerLimits, timeout: 20 * 60_000, signal, env: command.env });
        } catch (error) {
          signal?.throwIfAborted();
          throw new Error("image");
        }
      }
      signal?.throwIfAborted();
      if (privateRun) {
        credentials = privateCredentials();
        requireDaemon();
        try { writeRecovery("pending", undefined, true); }
        catch { throw new Error("recovery-record"); }
        recoveryWritten = true;
        networkWatched = true;
        create(privateNetworkArgs(network));
      }
      const secret = randomBytes(32).toString("base64");
      if (privateRun) requireDaemon();
      cleanup.track(create(privateRun ? privateContainerArgs({
        nonce, network, logsDir, origin: BASE, uid: process.getuid(), gid: process.getgid(),
      }) : [
        "create", "--pull=missing", "--rm", "--name", `pms-realhost-${nonce}`, "--label", `pms-realhost=${nonce}`, "--user", `${process.getuid()}:${process.getgid()}`,
        // At most 2 GB of memory, swap included: the laptop it runs on has 14 GB.
        "--memory", "2g", "--memory-swap", "2g",
        "-p", `127.0.0.1:${PORT}:8088`,
        "--mount", `type=bind,source=${data},target=/data`,
        "-e", "WF_LISTEN_ADDR=0.0.0.0:8088", "-e", "WF_AUTH_REQUIRED=false", "-e", `WF_LOGS_DIR=${logsDir}`, "-e", `WF_SECRET_KEY=${secret}`,
        ...clearedProxyArgs(), IMAGE,
      ], privateRun
        ? { env: { ...dockerEnv, WF_SECRET_KEY: secret, WF_AUTH_PASSWORD_HASH: credentials.passwordHash } }
        : { timeout: 20 * 60_000 }).trim());
      const container = cleanup.id;
      if (privateRun) {
        try { writeRecovery("pending", container); }
        catch { throw new Error("recovery-record"); }
      }
      const proxies = proxyProblem(JSON.parse(docker(["inspect", "--format", "{{json .Config.Env}}", container])));
      if (proxies) throw new Error(proxies);
      if (privateRun) {
        const pinned = docker(["image", "inspect", "--format", "{{.Id}}", DEFAULT_IMAGE]).trim();
        const inspect = () => JSON.parse(docker(["inspect", "--format", "{{json .}}", container]));
        if (inspect()?.Image !== pinned) throw new Error("image");
        const net = JSON.parse(docker(["network", "inspect", "--format", "{{json .}}", network]));
        if (!net?.Internal) throw new Error("network");
        docker(["start", container]);
        const address = checkPrivateContainer(inspect(), pinned, network, net);
        const routes = docker(["exec", container, "cat", "/proc/net/route"]);
        const ipv6 = docker(["exec", container, "cat", "/proc/sys/net/ipv6/conf/all/disable_ipv6"]).trim();
        if (!routes.startsWith("Iface") || ipv6 !== "1"
          || routes.split("\n").some((line) => line.trim().split(/\s+/)[1] === "00000000")) throw new Error("network");
        const checkRoute = () => requireProofBridge(address, net.Id, (args) => run("ip", args, { ...dockerLimits, env: dockerEnv, timeout: 5_000 }));
        checkRoute();
        forward = await forwardPrivate(PORT, address, checkRoute, relayOptions);
      } else {
        docker(["start", container]);
        const published = docker(["port", container, "8088/tcp"]).trim().split("\n");
        if (!published.includes(`127.0.0.1:${PORT}`)) throw new Error(`container ${container} publishes ${published.join(", ")}, not 127.0.0.1:${PORT}`);
      }
      const session = {};
      let browserSession;
      const httpSignal = (end, limit) => signal ? AbortSignal.any([signal, requestSignal(end, limit)]) : requestSignal(end, limit);
      const dialPrivate = (...args) => {
        forward.check();
        return http(PORT, ...args);
      };
      const request = async (method, path, body, deadline = Infinity) => {
        signal?.throwIfAborted();
        if (privateRun) {
          forward.check();
          // Browser requests can refresh the shared session during imports while Node waits.
          const current = privateContext && (await privateContext.cookies(`${BASE}/api/v1/`)).find(({ name }) => name === "wf_session")?.value;
          if (current && current !== browserSession) session.value = browserSession = current;
          return dialPrivate(method, `/api/v1${path}`, body, httpSignal(deadline), { session });
        }
        const response = await fetchLocal(`${BASE}/api/v1${path}`, {
          method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
          signal: requestSignal(deadline),
        });
        const text = await response.text();
        if (!response.ok) throw Object.assign(new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`), { status: response.status });
        return text ? JSON.parse(text) : undefined;
      };
      const startupEnd = performance.now() + 120_000;
      let healthy = false;
      while (remaining(startupEnd)) {
        signal?.throwIfAborted();
        try {
          if (privateRun) {
            await dialPrivate("GET", "/api/v1/healthz", undefined, httpSignal(startupEnd, 5_000));
            healthy = true;
            break;
          }
          const health = await fetchLocal(`${BASE}/api/v1/healthz`, { signal: requestSignal(startupEnd, 5_000) });
          await health.arrayBuffer();
          if (health.ok) {
            healthy = true;
            break;
          }
        } catch {
          forward?.check();
        }
        await sleep(Math.min(500, remaining(startupEnd)));
      }
      if (!healthy) throw new Error("Wealthfolio didn't start");
      if (privateRun) {
        try {
          await dialPrivate("GET", "/api/v1/app/info", undefined, httpSignal(Infinity), { expectUnauthorized: true });
          // Share one login across Node and Chromium; the server rate-limits login attempts.
          await request("POST", "/auth/login", { password: credentials.password });
        } catch {
          signal?.throwIfAborted();
          throw new Error("authentication");
        } finally {
          credentials = undefined;
        }
      }
      const appInfo = await request("GET", "/app/info");
      if (privateRun) checkServerIdentity(appInfo, logsDir);
      else if (appInfo?.logsDir !== logsDir) throw new Error(`the server on 127.0.0.1:${PORT} isn't this run's`);
      if (!privateRun) {
        if (!(await dataFile(data, "profiles.json", { optional: true }))) throw new Error(`the server didn't write profiles.json into ${data}`);
        console.log(`\n${name}: Wealthfolio ${appInfo.version ?? "?"} in container ${container.slice(0, 12)}`);
        // The image this container runs, by the immutable ID Docker recorded for it (not the reference,
        // which a retag could move meanwhile); pinned when it carries the pinned digest.
        const imageId = docker(["inspect", "--format", "{{.Image}}", container]).trim();
        if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) throw new Error(`container ${container} names no image ID`);
        const image = JSON.parse(docker(["image", "inspect", imageId, "--format",
          '{"id":{{json .Id}},"repoDigests":{{json .RepoDigests}},"version":{{json (index .Config.Labels "org.opencontainers.image.version")}}}']));
        const pinnedDigest = DEFAULT_IMAGE.slice(DEFAULT_IMAGE.indexOf("@"));
        images.push({ phase: name, reference: IMAGE, pinned: (image.repoDigests ?? []).some((d) => d.endsWith(pinnedDigest)), ...image, app: appInfo.version ?? null });
      }
      const fresh = await request("GET", "/settings");
      // Without the update check, whose popup about a newer Wealthfolio covers the page.
      await request("PUT", "/settings", { baseCurrency: "INR", ...(timezone ? { timezone: "Asia/Kolkata" } : {}), onboardingCompleted: true, autoUpdateCheckEnabled: false });
      const seeded = {};
      for (const symbol of symbols) seeded[symbol] = (await request("POST", "/assets", newAsset(symbol))).id;
      const readContainer = (path, optional = false) => docker(
        ["exec", container, "sh", "-c", optional ? 'if [ -f "$1" ]; then cat "$1"; fi' : 'cat "$1"', "sh", path],
        { encoding: "buffer", maxBuffer: 128 * 1024 * 1024 },
      );
      const profiles = JSON.parse(privateRun
        ? readContainer("/data/profiles.json").toString("utf8")
        : await readFile(await dataFile(data, "profiles.json"), "utf8"));
      const profile = checkProfileId(profiles.defaultProfileId);
      const dbPath = privateRun ? undefined : await profileDatabase(data, profile);
      const query = (sql, ...params) => {
        const db = privateRun ? snapshot : new DatabaseSync(dbPath, { readOnly: true });
        try {
          return db.prepare(sql).all(...params);
        } finally {
          if (!privateRun) db.close();
        }
      };
      const capture = async () => {
        snapshot?.close();
        snapshot = undefined;
        const next = await readSnapshot(readContainer, profile);
        if (signal?.aborted) {
          next.close();
          signal.throwIfAborted();
        }
        snapshot = next;
      };
      await request("POST", "/addons/install-zip", { zipDataB64: zip.toString("base64"), enableAfterInstall: true });
      const chromium = await loadChromium();
      signal?.throwIfAborted();
      let page;
      if (privateRun) {
        let executablePath = chromium.executablePath();
        if (!await executable(executablePath)) {
          executablePath = await headlessShellPath();
          if (!await executable(executablePath)) throw new Error("browser-binary");
        }
        signal?.throwIfAborted();
        launchUnconfirmed = true;
        browser = await chromium.launch({
          executablePath, env: childEnv, args: privateBrowserArgs(PORT),
          timeout: 60_000, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
        });
        launchUnconfirmed = false;
        signal?.throwIfAborted();
        const context = privateContext = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
        browserSession = session.value;
        await context.addCookies([{ name: "wf_session", value: browserSession, domain: "127.0.0.1", path: "/api", httpOnly: true, sameSite: "Lax" }]);
        await context.route("**/*", async (route) => {
          try { forward.check(); } catch { return route.abort(); }
          const req = route.request();
          const decision = privateRoute(BASE, req.url(), req.method(), seeded, isins);
          if (decision.action === "abort") return route.abort();
          if (decision.action === "fulfill") return route.fulfill({ json: decision.json });
          return route.continue();
        });
        page = await context.newPage();
      } else {
        browser = await chromium.launchPersistentContext(join(dirs.chromium, name), { env: childEnv });
        page = browser.pages()[0] ?? (await browser.newPage());
      }
      page.setDefaultTimeout(60_000);
      finishConsole = captureConsole(page, consoleSources, privateRun);
      signal?.throwIfAborted();
      await page.goto(`${BASE}/addons/pms-importer`);
      /** The add-on's frame: the one that has `selector`. */
      const addonFrame = async (selector, timeout = 180_000) => {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
          signal?.throwIfAborted();
          for (const f of page.frames()) if (await f.$(selector).catch(() => null)) return f;
          await sleep(250);
        }
        throw new Error(`no frame has ${selector}`);
      };
      signal?.throwIfAborted();
      const args = { request, query, capture, page, addonFrame, seeded, freshTimezone: fresh?.timezone };
      forward?.check();
      if (!signal) await phase(args);
      else {
        let interrupt;
        const interrupted = new Promise((_, reject) => {
          interrupt = () => reject(signal.reason);
          signal.addEventListener("abort", interrupt, { once: true });
        });
        try { await Promise.race([phase(args), interrupted]); }
        finally { signal.removeEventListener("abort", interrupt); }
      }
      forward?.check();
    } catch (error) {
      failed = true;
      forward?.check();
      throw error;
    } finally {
      // The server's own log, kept in the run folder before the container goes (made-up data only): a
      // failure the API reports only as internal_error is explained there.
      if (!privateRun && cleanup.id) {
        const command = dockerCommand(DOCKER, ["logs", cleanup.id]);
        const logs = spawn("docker", command.args, { ...dockerLimits, encoding: "utf8", env: command.env, maxBuffer: 64 * 1024 * 1024 });
        await writeFile(join(work, `${name}-server.log`), `${logs.stdout ?? ""}${logs.stderr ?? ""}`).catch((e) => console.error(`Keeping the server log failed: ${e.message}`));
      }
      const closeBrowser = async () => {
        try { snapshot?.close(); }
        finally {
          if (browser) {
            pendingBrowserClose = browser.close();
            await pendingBrowserClose;
          }
        }
      };
      if (privateRun) {
        let closeError;
        try {
          await finishPrivateConsole(privateContext, async (contextClosed) => {
            try {
              if (!contextClosed) {
                try { await bounded(closeBrowser(), 10_000, "browser-close"); }
                catch {
                  onCleanupFailure?.();
                  retainRelay = true;
                  forward?.rejectUntilExit();
                  removed = removePrivate();
                  throw new Error("browser-close");
                }
              }
              removed = { ok: await finishPrivateServer({ run: () => (removed = removePrivate()) }, forward?.close, () => true,
                contextClosed ? closeBrowser : async () => {}, onCleanupFailure) };
            } catch (error) {
              closeError = error;
            }
            if (onConsole && removed && !removed.ok) {
              removed = removePrivate();
              if (!removed.ok && recoveryWritten) publishedBeforeScan = publishUnconfirmed();
            }
          }, finishConsole, onConsole);
        } catch (error) {
          if (!failed && !retainRelay) throw error;
        }
        if (!failed && closeError) throw closeError;
      } else {
        await finishConsoleAfterClose(async () => {
          removed = cleanup.run();
          try {
            await bounded(closeBrowser(), 10_000, "browser-close");
          } catch (error) {
            console.error(`Closing Chromium failed: ${error.message}`);
          }
          console.log(removed.ok ? `${name}: the container is removed.` : `${name}: the container could NOT be removed: see above.`);
        }, finishConsole, onConsole);
      }
    }
    return removed.ok;
  }
  return { work, zipOf, withServer, images,
    browserStopped: async (ms) => {
      if (launchUnconfirmed) return false;
      if (!pendingBrowserClose) return true;
      return bounded(pendingBrowserClose, ms, "browser-close").then(() => true, () => false);
    },
    cleanup: () => {
    if (privateRun) {
      if (tmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmpdir;
    }
    return cleanups.map((c) => c.run()).every((result) => result.ok);
  } };
}

export function actOnSeededListing({ isin, symbol }) {
  const card = [...document.querySelectorAll("[data-listing-card]")].find((node) => node.dataset.isin === isin);
  if (!card || card.textContent.includes("Searching…")) return;
  const radio = [...card.querySelectorAll('input[type=radio][data-mic="XNSE"]')]
    .find((input) => input.getAttribute("data-symbol") === symbol);
  if (!radio) return "search";
  if (radio.disabled) return;
  if (!radio.checked) {
    radio.click();
    return;
  }
  const confirm = [...card.querySelectorAll("button")].find((button) => button.textContent === "Confirm this listing");
  if (confirm && !confirm.disabled) {
    confirm.click();
    return "confirmed";
  }
}

export async function driveDrop(frame, files, symbols, { pressImport = true, detail = false } = {}) {
  const clear = frame.getByRole("button", { name: "Clear all", exact: true });
  if (await clear.count()) {
    await clear.click();
  }
  const input = frame.locator('input[type="file"]:enabled');
  await input.waitFor({ state: "attached" });
  const previous = await frame.locator("[data-drop-id]").getAttribute("data-drop-id");
  await input.setInputFiles(files);
  await frame.waitForFunction((id) => {
    const current = document.querySelector("[data-drop-id]")?.getAttribute("data-drop-id");
    return current && current !== id;
  }, previous);
  const end = Date.now() + 240_000;
  while (Date.now() < end) {
    if (await frame.locator("[data-verdict]").count()) break;
    const create = frame.getByRole("button", { name: "Create account", exact: true });
    if ((await create.count()) && (await create.isEnabled())) {
      await create.click();
      await sleep(500);
      continue;
    }
    // A matched security is a line in a list: Change opens its results, whose card is answered as the others are.
    const change = frame.locator('[data-match-row][data-state="matched"] button[aria-expanded="false"]:enabled').first();
    if (await change.count()) {
      await change.click();
      continue;
    }
    // Each open listing card, by its ISIN: a typed search for its seeded asset's symbol, that
    // result picked explicitly (existing assets come first), and only then confirmed: never a
    // provider's preselection.
    const isins = await frame.locator("[data-listing-card]").evaluateAll((cards) => cards.map((card) => card.dataset.isin));
    for (const isin of isins) {
      const symbol = symbols[isin];
      if (!symbol || !/^[A-Z0-9]{12}$/.test(isin)) throw new Error("listing-card");
      const action = await frame.evaluate(actOnSeededListing, { isin, symbol });
      if (action === "confirmed") {
        await sleep(500);
        break;
      }
      if (action === "search") {
        const card = frame.locator(`[data-listing-card][data-isin="${isin}"]`);
        const input = card.getByRole("textbox");
        if ((await input.count()) && (await input.isEnabled())) {
          await input.fill(symbol);
          await card.getByRole("button", { name: "Search" }).click();
          await sleep(1_000);
        }
      }
    }
    await sleep(250);
  }
  // data-writing: a confirmation's turn, which still shows the check from before it.
  await frame.waitForFunction(() => !document.querySelector('[role="status"][aria-busy="true"], [data-stage], [data-writing]') && document.querySelector("[data-verdict]"), null, { timeout: 240_000 });
  const verdict = await frame.locator("[data-verdict]").getAttribute("data-verdict");
  const check = detail ? undefined : await frame.evaluate(() => ({
    dropId: document.querySelector("[data-drop-id]")?.getAttribute("data-drop-id"),
    period: document.querySelector("[data-period]")?.textContent ?? null,
    reports: Object.fromEntries([...document.querySelectorAll('[data-report][data-recognised="true"]')].map((e) =>
      [e.getAttribute("data-report"), Number(e.getAttribute("data-report-count"))])),
    checks: [...document.querySelectorAll("[data-check]")].map((e) => ({
      check: e.getAttribute("data-check"),
      status: e.getAttribute("data-status")?.startsWith("not-") ? "not-checked" : e.getAttribute("data-status"),
      refusals: [...e.querySelectorAll("[data-finding]")].map((f) => f.getAttribute("data-finding")),
    })),
    refusals: [...document.querySelectorAll("[data-other]")].map((e) => e.getAttribute("data-other")),
    hostRefusals: [...document.querySelectorAll("[data-blocker]")].map((e) => e.getAttribute("data-blocker")),
  }));
  const button = frame.locator("[data-import]");
  if (verdict !== "matches" || !pressImport) {
    const why = detail
      ? await frame.evaluate(() => [...document.querySelectorAll('[data-status="fail"], [data-blocker]')].map((e) => e.getAttribute("data-check") ?? e.getAttribute("data-blocker")))
      : [];
    return { outcome: verdict === "differs" && !await button.isEnabled() ? "refused" : "mismatch", why, check };
  }
  if (!detail && await frame.locator("[data-outcome], [data-rerun-notice], [data-import-error]").count()) throw new Error("stale-outcome");
  const t0 = Date.now();
  await button.click();
  const settled = frame.locator("[data-outcome], [data-rerun-notice], [data-import-error]");
  await settled.waitFor({ timeout: 300_000 });
  const kind = await settled.getAttribute("data-outcome");
  if (!detail) {
    const outcomeDropId = kind === "imported"
      ? await settled.getAttribute("data-outcome-drop-id")
      : await frame.locator("[data-drop-id]").getAttribute("data-drop-id");
    if (outcomeDropId !== check.dropId) throw new Error("stale-outcome");
  }
  return {
    check,
    outcome: kind === "imported" || kind === "failed" ? kind : "rerun",
    text: detail ? await settled.textContent() : undefined,
    ms: Date.now() - t0,
  };
}

export function storedFor(query, account, full = false) {
  return {
    activities: full
      ? query("SELECT * FROM activities WHERE account_id = ?", account)
      : query("SELECT id, source_record_id, activity_type, status, needs_review, asset_id FROM activities WHERE account_id = ?", account),
    lots: query("SELECT * FROM lots WHERE account_id = ?", account),
    disposals: query("SELECT * FROM lot_disposals WHERE account_id = ?", account),
  };
}
