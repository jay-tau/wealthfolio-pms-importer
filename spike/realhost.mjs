// The real-host test (spec §11, step 8): the built add-on, and a probe built from the add-on's own
// host layer, on throwaway Wealthfolio servers (the step-1 spike's pinned Docker image, run as
// safely: spike/safety.mjs), with the repository's made-up fixtures only. Not in CI.
//
// 1. The add-on itself, on a fresh server, driven through its page as a user would, in Wealthfolio's
//    sandboxed frame: each drop of realhost-expected.ts's list, through the first run and the check
//    screen, imported; then Wealthfolio's stored activities, lots, disposals, cash and holdings are
//    read (the profile's database, and /holdings) and compared with the core's replay of the same
//    drops (the host layer on the fake, in Node).
// 2. The probe (spike/realhost-addon.tsx), on another fresh server: the full first drop through the
//    host layer, timed from the mark to `import`'s resolution, with the persistence probe; then each
//    item of §11's list it can show on this build, with setup the SDK can't make (assets made,
//    deleted or deactivated, an account archived, the timezone unset) answered here through
//    `window.__realhost`.
//
// Usage: pnpm realhost
//   PMS_SPIKE_IMAGE  Docker image (default: DEFAULT_IMAGE in spike/safety.mjs, pinned by digest)
//   PMS_SPIKE_PORT   local port, 1024–65535 (default 18088; never 1719, 1720 or 1723)
// Needs the local Docker daemon and Chromium for playwright-core. Each container is capped at 2 GB
// (swap included), runs alone, and is removed however the run ends; everything else goes under a
// new /var/tmp/pms-realhost-XXXXXX, printed at the end. Prints each item's verdict; exits non-zero
// unless every required item passes.

import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  checkProfileId, clearedProxyArgs, containerCleanup, dataFile, DEFAULT_IMAGE, dockerCommand, dockerEndpoint, fetchLocal, parsePort, profileDatabase, proxyProblem,
} from "./safety.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const IMAGE = process.env.PMS_SPIKE_IMAGE || DEFAULT_IMAGE;
const PORT = parsePort(process.env.PMS_SPIKE_PORT ?? "18088");
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", ...options });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listening = (port) => new Promise((done) => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.once("connect", () => (socket.destroy(), done(true)));
  socket.once("error", () => done(false));
});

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

// The run folder: builds, packages, each server's data, Chromium's profiles and temporary files.
const work = await mkdtemp("/var/tmp/pms-realhost-");
const dirs = Object.fromEntries(["data-ui", "data-probe", "tmp", "chromium", "xdg-cache", "xdg-config", "addon", "probe"].map((n) => [n, join(work, n)]));
for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
process.env.TMPDIR = dirs.tmp;
const childEnv = { ...process.env, TMPDIR: dirs.tmp, XDG_CACHE_HOME: dirs["xdg-cache"], XDG_CONFIG_HOME: dirs["xdg-config"] };
console.log(`run folder: ${work}`);

/** An add-on's zip with the real manifest.json: `entry` is the add-on or the probe. */
async function zipOf(entry, dir) {
  run("pnpm", ["exec", "vite", "build", "--configLoader", "runner", "--config", "spike/realhost.vite.config.ts", "--outDir", join(dir, "build"), "--emptyOutDir", "--logLevel", "warn"], {
    stdio: "inherit", env: { ...childEnv, PMS_SPIKE_VITE_CACHE: join(work, "vite-cache"), PMS_REALHOST_ENTRY: entry },
  });
  const pkg = join(dir, "package");
  await mkdir(join(pkg, "dist"), { recursive: true });
  for (const file of ["manifest.json", "package.json", "README.md", "LICENSE"]) await copyFile(join(ROOT, file), join(pkg, file));
  await copyFile(join(dir, "build", "addon.js"), join(pkg, "dist/addon.js"));
  run(process.execPath, [join(ROOT, "scripts/package.mjs"), "addon.zip"], { cwd: pkg, env: { ...childEnv, SOURCE_DATE_EPOCH: "315532800" } });
  return readFile(join(pkg, "addon.zip"));
}
const addonZip = await zipOf("src/addon.tsx", dirs.addon);
const probeZip = await zipOf("spike/realhost-addon.tsx", dirs.probe);

// What the core expects of the fixtures: the same drops through the host layer on the fake, in Node.
const { expectations, compareStored, probeItems } = await import("./realhost-expected.ts");

const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const item = (required, name, verdict, evidence) => {
  results.push({ required, item: name, verdict, evidence });
  console.log(`${verdict.padEnd(9)} ${name}\n          ${evidence}`);
};
/** A made-up market asset on XNSE in INR, for POST /assets. */
const newAsset = (symbol, over = {}) => ({
  kind: "INVESTMENT", name: `MADE-UP ${symbol}`, displayCode: symbol, isActive: true, quoteMode: "MARKET", quoteCcy: "INR", instrumentType: "EQUITY",
  instrumentSymbol: symbol, instrumentExchangeMic: "XNSE", ...over,
});

// Every container this run starts, removed however the run ends.
const cleanups = [];
process.on("exit", () => cleanups.forEach((c) => c.run()));
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => {
    console.error(`${signal}: removing the container`);
    cleanups.forEach((c) => c.run());
    process.exit(code);
  });
}
let removedAll = true;

/**
 * A throwaway Wealthfolio server for one phase, in a container of its own (a fresh profile), with
 * the three made-up securities as market-priced assets and `zip` installed; `phase` gets what it
 * needs to drive it. The container is removed when the phase ends, however it ends.
 */
async function withServer(name, zip, phase) {
  const data = dirs[`data-${name}`];
  const cleanup = containerCleanup({
    host: DOCKER,
    remove: (id) => dockerQuiet(["rm", "--force", id]),
    find: (label) => {
      const found = dockerQuiet(["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${label}`]);
      if (!found.ok) throw new Error(found.detail);
      return found.stdout.split("\n").filter(Boolean);
    },
  });
  cleanups.push(cleanup);
  const nonce = randomBytes(8).toString("hex");
  cleanup.watch(`pms-realhost=${nonce}`);
  const logsDir = `/data/logs-${nonce}`;
  let browser;
  try {
    if (await listening(PORT)) throw new Error(`something already listens on 127.0.0.1:${PORT}`);
    cleanup.track(docker([
      "create", "--rm", "--name", `pms-realhost-${nonce}`, "--label", `pms-realhost=${nonce}`, "--user", `${process.getuid()}:${process.getgid()}`,
      // At most 2 GB of memory, swap included: the laptop it runs on has 14 GB.
      "--memory", "2g", "--memory-swap", "2g",
      "-p", `127.0.0.1:${PORT}:8088`, "--mount", `type=bind,source=${data},target=/data`,
      "-e", "WF_LISTEN_ADDR=0.0.0.0:8088", "-e", "WF_AUTH_REQUIRED=false", "-e", `WF_LOGS_DIR=${logsDir}`, "-e", `WF_SECRET_KEY=${randomBytes(32).toString("base64")}`,
      ...clearedProxyArgs(), IMAGE,
    ]).trim());
    const container = cleanup.id;
    const proxies = proxyProblem(JSON.parse(docker(["inspect", "--format", "{{json .Config.Env}}", container])));
    if (proxies) throw new Error(proxies);
    docker(["start", container]);
    const published = docker(["port", container, "8088/tcp"]).trim().split("\n");
    if (!published.includes(`127.0.0.1:${PORT}`)) throw new Error(`container ${container} publishes ${published.join(", ")}, not 127.0.0.1:${PORT}`);
    const request = async (method, path, body) => {
      const response = await fetchLocal(`${BASE}/api/v1${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await response.text();
      if (!response.ok) throw Object.assign(new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`), { status: response.status });
      return text ? JSON.parse(text) : undefined;
    };
    for (let i = 0; ; i++) {
      try {
        if ((await fetchLocal(`${BASE}/api/v1/healthz`)).ok) break;
      } catch {}
      if (i > 240) throw new Error("Wealthfolio didn't start");
      await sleep(500);
    }
    const appInfo = await request("GET", "/app/info");
    if (appInfo?.logsDir !== logsDir) throw new Error(`the server on 127.0.0.1:${PORT} isn't this run's`);
    if (!(await dataFile(data, "profiles.json", { optional: true }))) throw new Error(`the server didn't write profiles.json into ${data}`);
    console.log(`\n${name}: Wealthfolio ${appInfo.version ?? "?"} in container ${container.slice(0, 12)}`);
    await request("PUT", "/settings", { baseCurrency: "INR", timezone: "Asia/Kolkata", onboardingCompleted: true });
    const seeded = {};
    for (const symbol of ["EXIND", "EXPOW", "EXETF"]) seeded[symbol] = (await request("POST", "/assets", newAsset(symbol))).id;
    const profiles = JSON.parse(await readFile(await dataFile(data, "profiles.json"), "utf8"));
    const dbPath = await profileDatabase(data, checkProfileId(profiles.defaultProfileId));
    const query = (sql, ...params) => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return db.prepare(sql).all(...params);
      } finally {
        db.close();
      }
    };
    await request("POST", "/addons/install-zip", { zipDataB64: zip.toString("base64"), enableAfterInstall: true });
    const { chromium } = await import("playwright-core");
    browser = await chromium.launchPersistentContext(join(dirs.chromium, name), { env: childEnv });
    const page = browser.pages()[0] ?? (await browser.newPage());
    page.setDefaultTimeout(60_000);
    const consoleLines = [];
    page.on("console", (m) => consoleLines.push(m.text()));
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
    await phase({ request, query, page, addonFrame, seeded });
    // No console message carries a dropped file's name or a value from the files.
    const leaked = consoleLines.filter((l) => /private-|ZZ000\d|EXAMPLE [A-Z]/.test(l)).length;
    item(true, `${name}: no console message carries a file name or a value from the files`, leaked ? "FAIL" : "PASS", `${consoleLines.length} console messages, ${leaked} with a file name or value`);
  } finally {
    try {
      await browser?.close();
    } catch (error) {
      console.error(`Closing Chromium failed: ${error.message}`);
    }
    const removed = cleanup.run();
    removedAll &&= removed.ok;
    console.log(removed.ok ? `${name}: the container is removed.` : `${name}: the container could NOT be removed: see above.`);
  }
}

// ---------------------------------------------------------------------------------------------------
// 1. The add-on itself, through its page.

const FIX = join(ROOT, "tests/fixtures");
async function uiPhase({ request, query, addonFrame, seeded }) {
  const frame = await addonFrame('input[type="file"]');
  const uiDrops = [];
  for (const drop of expectations.drops) {
    await frame.locator('input[type="file"]').setInputFiles(drop.files.map((p, i) => ({ name: `private-${drop.label}-${i}.csv`, mimeType: "text/csv", buffer: readFileSync(join(FIX, p)) })));
    const end = Date.now() + 240_000;
    while (Date.now() < end) {
      if (await frame.locator("[data-verdict]").count()) break;
      const create = frame.getByRole("button", { name: "Create an account named PMS", exact: true });
      if ((await create.count()) && (await create.isEnabled())) {
        await create.click();
        await sleep(500);
        continue;
      }
      // Each open listing card: a typed search for its symbol, its existing asset picked, confirmed.
      for (const card of await frame.locator("[data-listing-card]").all()) {
        const confirm = card.getByRole("button", { name: "Confirm this listing" });
        if (!(await confirm.count())) continue;
        if (await confirm.isEnabled()) {
          await confirm.click();
          await sleep(500);
          break;
        }
        const text = (await card.textContent()) ?? "";
        const symbol = /INDUSTRIES/.test(text) ? "EXIND" : /POWER/.test(text) ? "EXPOW" : "EXETF";
        const radio = card.getByRole("radio", { name: new RegExp(`^${symbol}\\b`) });
        if ((await radio.count()) && (await radio.first().isEnabled())) {
          await radio.first().check();
          continue;
        }
        const input = card.getByRole("textbox");
        if ((await input.count()) && (await input.isEnabled()) && !(await card.getByText("Searching…").count())) {
          await input.fill(symbol);
          await card.getByRole("button", { name: "Search" }).click();
          await sleep(1_000);
        }
      }
      await sleep(250);
    }
    await frame.waitForFunction(() => !document.querySelector('[role="status"][aria-busy="true"]') && document.querySelector("[data-verdict]"), null, { timeout: 240_000 });
    const verdict = await frame.locator("[data-verdict]").getAttribute("data-verdict");
    if (verdict !== "matches") {
      const why = await frame.evaluate(() => [...document.querySelectorAll('[data-status="fail"], [data-blocker]')].map((e) => e.getAttribute("data-check") ?? e.getAttribute("data-blocker")));
      throw new Error(`${drop.label}: the check screen doesn't match (${why.join(", ")})`);
    }
    const t0 = Date.now();
    await frame.locator("[data-import]").click();
    await frame.locator("[data-outcome]").waitFor({ timeout: 300_000 });
    const outcome = { label: drop.label, outcome: await frame.locator("[data-outcome]").getAttribute("data-outcome"), text: await frame.locator("[data-outcome]").textContent(), ms: Date.now() - t0 };
    uiDrops.push(outcome);
    console.log(`ui ${drop.label}: ${outcome.text} (${outcome.ms} ms)`);
  }
  const account = query("SELECT id FROM accounts WHERE name = 'PMS'")[0]?.id;
  const stored = {
    activities: query("SELECT id, source_record_id, activity_type, status, needs_review, asset_id FROM activities WHERE account_id = ?", account),
    lots: query("SELECT * FROM lots WHERE account_id = ?", account),
    disposals: query("SELECT * FROM lot_disposals WHERE account_id = ?", account),
  };
  const holdings = await request("GET", `/holdings?accountId=${encodeURIComponent(account)}`);
  await writeFile(join(work, "ui.json"), JSON.stringify({ uiDrops, stored, holdings, seeded }, null, 2));
  for (const r of compareStored(stored, holdings, uiDrops, seeded)) item(true, r.item, r.verdict, r.evidence);
  // An asset with activities can't be deleted.
  try {
    await request("DELETE", `/assets/${encodeURIComponent(seeded.EXIND)}`);
    item(true, "An asset with activities can't be deleted", "FAIL", "DELETE /assets of EXIND, which has trades, succeeded");
  } catch (e) {
    item(true, "An asset with activities can't be deleted", "PASS", `DELETE /assets of EXIND, which has trades, was refused (HTTP ${e.status})`);
  }
}

// ---------------------------------------------------------------------------------------------------
// 2. The probe: what it asks for (through window.__realhost), answered here.

async function probePhase({ request, query, addonFrame, seeded }) {
  const frame = await addonFrame("#realhost-running, #realhost-result");
  const persistence = [];
  const later = [];
  const prepared = {};
  const handled = new Set();
  const reply = async (r) => {
    switch (r.kind) {
      case "persistence": {
        const ids = r.sourceRecordIds;
        const found = () => query(`SELECT id FROM activities WHERE source_record_id IN (${ids.map(() => "?").join(",")})`, ...ids).map((x) => x.id).sort();
        const persisted = r.persisted.map((p) => p.activityId).sort();
        persistence.push({ when: "at resolution", found: found(), persisted, summary: r.summary });
        later.push(sleep(60_000).then(() => persistence.push({ when: "a minute later", found: found(), persisted, summary: r.summary })));
        return undefined;
      }
      case "deleted-asset": {
        const a = await request("POST", "/assets", newAsset("EXDEL"));
        await request("DELETE", `/assets/${encodeURIComponent(a.id)}`);
        return { assetId: a.id };
      }
      case "archive-account": {
        const a = (await request("GET", "/accounts")).find((x) => x.id === r.accountId);
        await request("PUT", `/accounts/${encodeURIComponent(r.accountId)}`, { ...a, isArchived: true });
        return {};
      }
      case "prepared-assets": {
        const mk = async (symbol, over) => (prepared[symbol] = (await request("POST", "/assets", newAsset(symbol, over))).id);
        await mk("EXMULT", { metadata: { contractMultiplier: 10 } });
        await mk("EXMONE", { metadata: { contractMultiplier: 1.0000000000000002 } });
        await mk("EXMTXT", { metadata: { contractMultiplier: "1e0" } });
        await mk("EXMUND", { metadata: { contractMultiplier: "1_0e-1" } });
        await mk("EXMNON", { metadata: { contractMultiplier: "none" } });
        await mk("EXMBAD", { metadata: { contractMultiplier: "1e" } });
        await mk("EXINAC", { isActive: false });
        await mk("EXMAN", { quoteMode: "MANUAL" });
        await mk("EXGONE");
        await request("DELETE", `/assets/${encodeURIComponent(prepared.EXGONE)}`);
        return { ...prepared };
      }
      case "unset-timezone":
        await request("PUT", "/settings", { timezone: "" });
        return {};
      case "restore-timezone":
        await request("PUT", "/settings", { timezone: "Asia/Kolkata" });
        return {};
      default:
        return { error: "unknown request" };
    }
  };
  let probeOut;
  const end = Date.now() + 900_000;
  while (Date.now() < end) {
    const state = await frame.evaluate(() => ({ requests: window.__realhost?.requests ?? [], done: document.querySelector("#realhost-result")?.textContent ?? null }));
    for (const r of state.requests) {
      if (handled.has(r.id)) continue;
      handled.add(r.id);
      const value = await reply(r);
      if (value !== undefined) await frame.evaluate(([id, v]) => (window.__realhost.replies[id] = v), [r.id, value]);
    }
    if (state.done) {
      probeOut = JSON.parse(state.done);
      break;
    }
    await sleep(200);
  }
  if (!probeOut) throw new Error("the probe didn't finish");
  await Promise.all(later);
  await writeFile(join(work, "probe.json"), JSON.stringify({ probeOut, persistence, prepared, seeded }, null, 2));
  for (const r of probeItems(probeOut, persistence, prepared, seeded, query)) item(r.required, r.item, r.verdict, r.evidence);
}

try {
  await withServer("ui", addonZip, uiPhase);
  await withServer("probe", probeZip, probePhase);
} catch (error) {
  item(true, "The run", "ERROR", error.message);
} finally {
  await writeFile(join(work, "results.json"), JSON.stringify(results, null, 2));
  const failed = results.filter((r) => r.required && r.verdict !== "PASS");
  console.log(`\n${results.filter((r) => r.verdict === "PASS").length} passed, ${failed.length} required not passed, ${results.length} items; containers ${removedAll ? "removed" : "NOT all removed"}. Run folder: ${work}`);
  process.exitCode = failed.length || !removedAll ? 1 : 0;
}
