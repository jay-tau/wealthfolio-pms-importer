import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readSnapshot } from "./proof-sqlite.mjs";
import {
  checkProfileId, clearedProxyArgs, containerCleanup, dataFile, DEFAULT_IMAGE, dockerCommand, dockerEndpoint, fetchLocal, parsePort, profileDatabase, proxyProblem,
} from "./safety.mjs";

export const ROOT = resolve(import.meta.dirname, "..");
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: "pipe", ...options });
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

export function captureConsole(page, withSource = false) {
  const messages = [];
  const sources = [];
  // Browser-generated messages and exceptions may carry a script location instead of a JS handle.
  const sourceAt = (url) => /^(?:blob:|about:srcdoc)|\/addon-sandbox\.html/.test(url)
    || page.frames().some((f) => f.parentFrame() && f.url() === url)
    ? "add-on-frame" : "host-page";
  const onMessage = (message) => {
    const entry = { text: message.text(), level: message.type(), source: withSource ? sourceAt(message.location().url) : "host-page" };
    messages.push(entry);
    const arg = withSource && message.args()[0];
    if (arg) {
      sources.push(arg.evaluate(() => typeof window === "undefined" ? undefined : window === window.top).then((top) => {
        if (top !== undefined) entry.source = top ? "host-page" : "add-on-frame";
      }, () => {}));
    }
  };
  const onError = (error) => {
    if (error.page() !== page) return;
    messages.push({ text: error.error().message, level: "error", source: withSource ? sourceAt(error.location().url) : "host-page" });
  };
  page.on("console", onMessage);
  page.context().on("weberror", onError);
  return async () => {
    page.off("console", onMessage);
    page.context().off("weberror", onError);
    await Promise.all(sources);
    return messages;
  };
}

/** A made-up market asset on XNSE in INR, for POST /assets. */
export const newAsset = (symbol, over = {}) => ({
  kind: "INVESTMENT", name: `MADE-UP ${symbol}`, displayCode: symbol, isActive: true, quoteMode: "MARKET", quoteCcy: "INR", instrumentType: "EQUITY",
  instrumentSymbol: symbol, instrumentExchangeMic: "XNSE", ...over,
});

export async function realhost(work, { privateRun = false, scratch = work, port = parsePort(process.env.PMS_SPIKE_PORT ?? "18088") } = {}) {
  const IMAGE = process.env.PMS_SPIKE_IMAGE || DEFAULT_IMAGE;
  const PORT = port;
  // The local Docker daemon only, pinned once.
  const DOCKER = dockerEndpoint({
    dockerHost: process.env.DOCKER_HOST,
    contextHost: process.env.DOCKER_HOST ? undefined : run("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]).trim(),
  });
  if (!(await stat(DOCKER.slice("unix://".length)).catch(() => null))?.isSocket()) throw new Error(`${DOCKER} isn't a socket`);
  const docker = (args, options = {}) => {
    const command = dockerCommand(DOCKER, args);
    return run("docker", command.args, { ...options, env: command.env });
  };
  const dockerQuiet = (args) => {
    const command = dockerCommand(DOCKER, args);
    const result = spawnSync("docker", command.args, { encoding: "utf8", env: command.env });
    return { ok: result.status === 0, stdout: result.stdout ?? "", detail: result.status === 0 ? "" : (result.stderr || result.error?.message || `exit ${result.status}`).trim() };
  };
  if (await listening(PORT)) throw new Error(`something already listens on 127.0.0.1:${PORT}; set PMS_SPIKE_PORT to a free port`);

  const dirs = Object.fromEntries(["data-ui", "data-probe", "tmp", "chromium", "xdg-cache", "xdg-config", "addon", "probe"].map((n) => [n, join(scratch, n)]));
  for (const n of privateRun ? ["tmp", "xdg-cache", "xdg-config"] : Object.keys(dirs)) await mkdir(dirs[n], { recursive: true });
  process.env.TMPDIR = dirs.tmp;
  const childEnv = { ...process.env, TMPDIR: dirs.tmp, XDG_CACHE_HOME: dirs["xdg-cache"], XDG_CONFIG_HOME: dirs["xdg-config"] };
  /** An add-on's zip with the real manifest.json: `entry` is the add-on or the probe. */
  async function zipOf(entry, name) {
    const dir = dirs[name];
    const build = privateRun ? join(work, "build") : join(dir, "build");
    run("pnpm", ["exec", "vite", "build", "--configLoader", "runner", "--config", "spike/realhost.vite.config.ts", "--outDir", build, "--emptyOutDir", "--logLevel", "warn"], {
      stdio: privateRun ? "pipe" : "inherit", env: { ...childEnv, PMS_SPIKE_VITE_CACHE: join(scratch, "vite-cache"), PMS_REALHOST_ENTRY: entry },
    });
    const pkg = join(dir, "package");
    await mkdir(join(pkg, "dist"), { recursive: true });
    for (const file of ["manifest.json", "package.json", "README.md", "LICENSE"]) await copyFile(join(ROOT, file), join(pkg, file));
    await copyFile(join(build, "addon.js"), join(pkg, "dist/addon.js"));
    run(process.execPath, [join(ROOT, "scripts/package.mjs"), "addon.zip"], { cwd: pkg, env: { ...childEnv, SOURCE_DATE_EPOCH: "315532800" } });
    return readFile(join(pkg, "addon.zip"));
  }
  // Every container this run starts, removed however the run ends (a removal that fails is tried
  // again on exit). An uncatchable end (SIGKILL, a power cut) leaves it: remove it by hand with
  // `docker ps -a --filter label=pms-realhost` and `docker rm --force <ID>`.
  const cleanups = [];
  process.on("exit", () => cleanups.forEach((c) => c.run()));
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    process.once(signal, () => {
      if (!privateRun) console.error(`${signal}: removing the container`);
      cleanups.forEach((c) => c.run());
      process.exit(code);
    });
  }
  /** The image each server ran, as Docker says it is, and whether it's the pinned one. */
  const images = [];
  const BASE = `http://127.0.0.1:${PORT}`;

  /**
   * A throwaway Wealthfolio server for one phase, in a container of its own (a fresh profile), with
   * the supplied securities as made-up market-priced assets and `zip` installed; `phase` gets what it
   * needs to drive it. The container is removed when the phase ends, however it ends. `timezone`
   * false leaves the profile's timezone unset (""), as a fresh install has it: 3.13.1 can't set it
   * back to "" once set ("Timezone cannot be empty").
   */
  async function withServer(name, zip, phase, { timezone = true, symbols = ["EXIND", "EXPOW", "EXETF"], onConsole, blockSearch, consoleSources = false } = {}) {
    const data = dirs[`data-${name}`];
    const cleanup = containerCleanup({
      host: DOCKER,
      remove: (id) => dockerQuiet(["rm", "--force", id]),
      find: (label) => {
        const found = dockerQuiet(["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${label}`]);
        if (!found.ok) throw new Error(found.detail);
        return found.stdout.split("\n").filter(Boolean);
      },
    }, privateRun ? () => {} : console.error);
    cleanups.push(cleanup);
    const nonce = randomBytes(8).toString("hex");
    cleanup.watch(`pms-realhost=${nonce}`);
    const logsDir = `/data/logs-${nonce}`;
    let browser;
    let snapshot;
    let removed;
    try {
      if (await listening(PORT)) throw new Error(`something already listens on 127.0.0.1:${PORT}`);
      cleanup.track(docker([
        "create", "--rm", "--name", `pms-realhost-${nonce}`, "--label", `pms-realhost=${nonce}`, "--user", `${process.getuid()}:${process.getgid()}`,
        // At most 2 GB of memory, swap included: the laptop it runs on has 14 GB.
        "--memory", "2g", "--memory-swap", "2g",
        "-p", `127.0.0.1:${PORT}:8088`,
        ...(privateRun
          ? ["--log-driver", "none", "--tmpfs", `/data:rw,nosuid,nodev,uid=${process.getuid()},gid=${process.getgid()},mode=0700`]
          : ["--mount", `type=bind,source=${data},target=/data`]),
        "-e", "WF_LISTEN_ADDR=0.0.0.0:8088", "-e", "WF_AUTH_REQUIRED=false", "-e", `WF_LOGS_DIR=${logsDir}`, "-e", `WF_SECRET_KEY=${randomBytes(32).toString("base64")}`,
        ...clearedProxyArgs(), IMAGE,
      ]).trim());
      const container = cleanup.id;
      const proxies = proxyProblem(JSON.parse(docker(["inspect", "--format", "{{json .Config.Env}}", container])));
      if (proxies) throw new Error(proxies);
      docker(["start", container]);
      const published = docker(["port", container, "8088/tcp"]).trim().split("\n");
      if (!published.includes(`127.0.0.1:${PORT}`)) throw new Error(`container ${container} publishes ${published.join(", ")}, not 127.0.0.1:${PORT}`);
      const request = async (method, path, body, deadline = Infinity) => {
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
        try {
          const health = await fetchLocal(`${BASE}/api/v1/healthz`, { signal: requestSignal(startupEnd, 5_000) });
          await health.arrayBuffer();
          if (health.ok) {
            healthy = true;
            break;
          }
        } catch {}
        await sleep(Math.min(500, remaining(startupEnd)));
      }
      if (!healthy) throw new Error("Wealthfolio didn't start");
      const appInfo = await request("GET", "/app/info");
      if (appInfo?.logsDir !== logsDir) throw new Error(`the server on 127.0.0.1:${PORT} isn't this run's`);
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
      await request("PUT", "/settings", { baseCurrency: "INR", ...(timezone ? { timezone: "Asia/Kolkata" } : {}), onboardingCompleted: true });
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
        snapshot = await readSnapshot(readContainer, profile);
      };
      await request("POST", "/addons/install-zip", { zipDataB64: zip.toString("base64"), enableAfterInstall: true });
      const { chromium } = await import("playwright-core");
      let page;
      if (privateRun) {
        browser = await chromium.launch({ env: childEnv, args: ["--disable-crash-reporter"] });
        const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
        await context.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (/^https?:$/.test(url.protocol) && url.origin !== BASE) return route.abort();
          if (blockSearch?.(req)) return route.fulfill({ json: [] });
          return route.continue();
        });
        page = await context.newPage();
      } else {
        browser = await chromium.launchPersistentContext(join(dirs.chromium, name), { env: childEnv });
        page = browser.pages()[0] ?? (await browser.newPage());
      }
      page.setDefaultTimeout(60_000);
      const finishConsole = captureConsole(page, consoleSources);
      try {
        await page.goto(`${BASE}/addons/pms-importer`);
        /** The add-on's frame: the one that has `selector`. */
        const addonFrame = async (selector, timeout = 180_000) => {
          const end = Date.now() + timeout;
          while (Date.now() < end) {
            for (const f of page.frames()) if (await f.$(selector).catch(() => null)) return f;
            await sleep(250);
          }
          throw new Error(`no frame has ${selector}`);
        };
        await phase({ request, query, capture, page, addonFrame, seeded, freshTimezone: fresh?.timezone });
      } finally {
        await onConsole?.(await finishConsole());
      }
    } finally {
      try {
        snapshot?.close();
        await browser?.close();
      } catch (error) {
        if (!privateRun) console.error(`Closing Chromium failed: ${error.message}`);
      }
      // The server's own log, kept in the run folder before the container goes (made-up data only): a
      // failure the API reports only as internal_error is explained there.
      if (!privateRun && cleanup.id) {
        const command = dockerCommand(DOCKER, ["logs", cleanup.id]);
        const logs = spawnSync("docker", command.args, { encoding: "utf8", env: command.env, maxBuffer: 64 * 1024 * 1024 });
        await writeFile(join(work, `${name}-server.log`), `${logs.stdout ?? ""}${logs.stderr ?? ""}`).catch((e) => console.error(`Keeping the server log failed: ${e.message}`));
      }
      removed = cleanup.run();
      if (!privateRun) console.log(removed.ok ? `${name}: the container is removed.` : `${name}: the container could NOT be removed: see above.`);
    }
    return removed.ok;
  }
  return { zipOf, withServer, images, cleanup: () => cleanups.map((c) => c.run()).every((result) => result.ok) };
}

export async function driveDrop(frame, files, symbols, { pressImport = true, detail = false } = {}) {
  await frame.locator('input[type="file"]').setInputFiles(files);
  const end = Date.now() + 240_000;
  while (Date.now() < end) {
    if (await frame.locator("[data-verdict]").count()) break;
    const create = frame.getByRole("button", { name: "Create an account named PMS", exact: true });
    if ((await create.count()) && (await create.isEnabled())) {
      await create.click();
      await sleep(500);
      continue;
    }
    // Each open listing card, by its ISIN: a typed search for its seeded asset's symbol, that
    // result picked explicitly (existing assets come first), and only then confirmed: never a
    // provider's preselection.
    for (const card of await frame.locator("[data-listing-card]").all()) {
      if (await card.getByText("Searching…").count()) continue;
      const description = await card.locator('[data-slot="card-description"]').textContent();
      const isin = description?.match(/^ISIN ([A-Z0-9]{12})\./)?.[1];
      const symbol = symbols[isin];
      if (!symbol) throw new Error("listing-card");
      const radio = card.getByRole("radio", { name: new RegExp(`^${symbol}\\b`) }).first();
      if (!(await radio.count())) {
        const input = card.getByRole("textbox");
        if ((await input.count()) && (await input.isEnabled())) {
          await input.fill(symbol);
          await card.getByRole("button", { name: "Search" }).click();
          await sleep(1_000);
        }
        continue;
      }
      if (!(await radio.isChecked())) {
        if (await radio.isEnabled()) await radio.check();
        continue;
      }
      const confirm = card.getByRole("button", { name: "Confirm this listing" });
      if (await confirm.isEnabled()) {
        await confirm.click();
        await sleep(500);
        break;
      }
    }
    await sleep(250);
  }
  await frame.waitForFunction(() => !document.querySelector('[role="status"][aria-busy="true"]') && document.querySelector("[data-verdict]"), null, { timeout: 240_000 });
  const verdict = await frame.locator("[data-verdict]").getAttribute("data-verdict");
  const button = frame.locator("[data-import]");
  if (verdict !== "matches" || !pressImport || !await button.isEnabled()) {
    const why = detail
      ? await frame.evaluate(() => [...document.querySelectorAll('[data-status="fail"], [data-blocker]')].map((e) => e.getAttribute("data-check") ?? e.getAttribute("data-blocker")))
      : [];
    return { outcome: verdict === "differs" && !await button.isEnabled() ? "refused" : "mismatch", why };
  }
  const t0 = Date.now();
  await button.click();
  const settled = frame.locator("[data-outcome], [data-rerun-notice], [data-import-error]");
  await settled.waitFor({ timeout: 300_000 });
  const kind = await settled.getAttribute("data-outcome");
  return {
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
