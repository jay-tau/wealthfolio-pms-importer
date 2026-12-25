// The step-1 spike (docs/plan.md step 1, results in docs/spike-results.md). Starts a throwaway
// Wealthfolio server from the official Docker image, pinned by digest, with a new run folder under
// /var/tmp, installs the spike add-on (spike/addon.tsx with the real manifest.json), opens its page
// in headless Chromium, then checks what the add-on saw and what Wealthfolio stored.
//
// Usage: pnpm spike [--keep]
//   PMS_SPIKE_IMAGE  Docker image (default: DEFAULT_IMAGE in spike/safety.mjs, pinned by digest)
//   PMS_SPIKE_PORT   local port, 1024–65535 (default 18088; never 1719, 1720 or 1723)
//   --keep           leave the server running after a successful run and print its address and
//                    the command that stops it
//
// Needs the local Docker daemon, and Chromium for playwright-core
// (`pnpm exec playwright-core install chromium`). Exits non-zero unless every required check passes.
// Writes nothing outside its run folder and container: the Vite build (and Vite's config loading
// and cache), the package, the server's data, Chromium's profile and every temporary file go under
// /var/tmp/pms-spike-XXXXXX, and the run fails if the checkout changed. Every value is made up.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  checkProfileId, clearedProxyArgs, containerCleanup, dataFile, DEFAULT_IMAGE, dockerCommand, dockerEndpoint, fetchLocal,
  parsePort, profileDatabase, proxyProblem,
} from "./safety.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const IMAGE = process.env.PMS_SPIKE_IMAGE || DEFAULT_IMAGE;
const PORT = parsePort(process.env.PMS_SPIKE_PORT ?? "18088");
const KEEP = process.argv.includes("--keep");

const run = (cmd, args, options = {}) => execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", ...options });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listening = (port) => new Promise((done) => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.once("connect", () => (socket.destroy(), done(true)));
  socket.once("error", () => done(false));
});

// What the checkout looks like: git's status and diff (untracked files included), and the places
// Vite writes to by default, which git ignores. The run fails if this changes.
const VITE_PATHS = ["node_modules/.vite-temp", "node_modules/.vite", "spike/node_modules", ".cache", "dist"];
async function checkoutState() {
  // --no-optional-locks: git status would otherwise refresh .git/index, writing to the checkout.
  const git = (...args) => run("git", ["--no-optional-locks", ...args], { maxBuffer: 256 * 1024 * 1024 });
  const status = git("status", "--porcelain=v1", "--untracked-files=all");
  const diff = createHash("sha256").update(git("diff", "HEAD", "--binary")).digest("hex");
  const paths = {};
  for (const path of VITE_PATHS) {
    const stats = await lstat(join(ROOT, path)).catch(() => null);
    paths[path] = stats ? `${stats.isDirectory() ? "dir" : "file"} ${stats.mtimeMs}` : "absent";
  }
  return { status, diff, paths };
}
const checkoutBefore = await checkoutState();

// 1. Only the local Docker daemon, pinned once: every docker command below, cleanup included, names
// this endpoint with --host and DOCKER_HOST. And only a free port.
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
console.log(`docker: ${DOCKER}`);
if (await listening(PORT)) throw new Error(`something already listens on 127.0.0.1:${PORT}; set PMS_SPIKE_PORT to a free port`);

// 2. The run folder. Child processes (Vite, the packager, Chromium) and playwright-core's own
// temporary files follow TMPDIR into it.
await mkdir("/var/tmp", { recursive: true });
const work = await mkdtemp("/var/tmp/pms-spike-");
const dirs = Object.fromEntries(["data", "package/dist", "build", "tmp", "chromium", "xdg-cache", "xdg-config"]
  .map((name) => [name, join(work, name)]));
for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
process.env.TMPDIR = dirs.tmp;
const childEnv = { ...process.env, TMPDIR: dirs.tmp, XDG_CACHE_HOME: dirs["xdg-cache"], XDG_CONFIG_HOME: dirs["xdg-config"] };
console.log(`run folder: ${work}`);

// 3. The spike add-on's zip: the real manifest.json with the spike's bundle as dist/addon.js. The
// runner config loader loads the config in memory: the default bundles it to a file in
// node_modules/.vite-temp. Vite's cache goes into the run folder too.
run("pnpm", ["exec", "vite", "build", "--configLoader", "runner", "--config", "spike/vite.config.ts", "--outDir", dirs.build,
  "--emptyOutDir", "--logLevel", "warn"], { stdio: "inherit", env: { ...childEnv, PMS_SPIKE_VITE_CACHE: join(work, "vite-cache") } });
const pkg = join(work, "package");
for (const file of ["manifest.json", "package.json", "README.md", "LICENSE"]) await copyFile(join(ROOT, file), join(pkg, file));
await copyFile(join(dirs.build, "addon.js"), join(pkg, "dist/addon.js"));
// The base config emits the bundled exchange table (spec §5) next to addon.js; the package script
// requires it, as in spike/realhost-runner.mjs.
await mkdir(join(pkg, "dist/assets"), { recursive: true });
await copyFile(join(dirs.build, "assets/exchange-listings.json"), join(pkg, "dist/assets/exchange-listings.json"));
run(process.execPath, [join(ROOT, "scripts/package.mjs"), "spike.zip"], { cwd: pkg, env: { ...childEnv, SOURCE_DATE_EPOCH: "315532800" } });
const zip = await readFile(join(pkg, "spike.zip"));

// 4. A throwaway Wealthfolio server, removed however this run ends: by ID once `docker create` has
// returned one, by this run's label before that.
const cleanup = containerCleanup({
  host: DOCKER,
  remove: (id) => dockerQuiet(["rm", "--force", id]),
  find: (label) => {
    const found = dockerQuiet(["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${label}`]);
    if (!found.ok) throw new Error(found.detail);
    return found.stdout.split("\n").filter(Boolean);
  },
});
let keepRunning = false;
process.on("exit", () => keepRunning || cleanup.run());
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => {
    console.error(`${signal}: removing the spike's container`);
    cleanup.run();
    process.exit(code);
  });
}

// WF_LOGS_DIR carries a nonce that GET /app/info echoes, so the listener can be told apart from
// any other server on the port. The container's label carries it too, for cleanup.
const nonce = randomBytes(8).toString("hex");
cleanup.watch(`pms-spike=${nonce}`);
const logsDir = `/data/logs-${nonce}`;
const BASE = `http://127.0.0.1:${PORT}`;
let browser;
let failed = true;
try {
  // Create, track, then start: the container exists only once its ID is tracked (or, while
  // `docker create` runs, findable by this run's label). Proxy variables are set empty so the Docker
  // client's proxy settings aren't injected.
  cleanup.track(docker([
    "create", "--rm", "--name", `pms-spike-${nonce}`, "--label", `pms-spike=${nonce}`,
    // At most 2 GB of memory, swap included: the laptop it runs on has 14 GB.
    "--memory", "2g", "--memory-swap", "2g",
    "--user", `${process.getuid()}:${process.getgid()}`,
    "-p", `127.0.0.1:${PORT}:8088`, "--mount", `type=bind,source=${dirs.data},target=/data`,
    "-e", "WF_LISTEN_ADDR=0.0.0.0:8088", "-e", "WF_AUTH_REQUIRED=false", "-e", `WF_LOGS_DIR=${logsDir}`,
    "-e", `WF_SECRET_KEY=${randomBytes(32).toString("base64")}`,
    ...clearedProxyArgs(),
    IMAGE,
  ]).trim());
  const container = cleanup.id;
  const proxies = proxyProblem(JSON.parse(docker(["inspect", "--format", "{{json .Config.Env}}", container])));
  if (proxies) throw new Error(proxies);
  docker(["start", container]);
  const image = JSON.parse(docker(["image", "inspect", IMAGE, "--format",
    '{"id":{{json .Id}},"repoDigests":{{json .RepoDigests}},"version":{{json (index .Config.Labels "org.opencontainers.image.version")}},"revision":{{json (index .Config.Labels "org.opencontainers.image.revision")}}}']));
  image.reference = IMAGE;
  console.log(`image: ${IMAGE}\n       id ${image.id}, version ${image.version}, revision ${image.revision}`);

  // 5. Before any write: the port is published by this container, the listener answers with this
  // run's nonce, and the server wrote its profile into this run's data folder.
  const published = docker(["port", container, "8088/tcp"]).trim().split("\n");
  if (!published.includes(`127.0.0.1:${PORT}`)) throw new Error(`container ${container} publishes ${published.join(", ")}, not 127.0.0.1:${PORT}`);
  const get = async (path) => {
    const response = await fetchLocal(`${BASE}/api/v1${path}`);
    const text = await response.text();
    if (!response.ok) throw new Error(`GET ${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  for (let i = 0; ; i++) {
    try {
      if ((await fetchLocal(`${BASE}/api/v1/healthz`)).ok) break;
    } catch {}
    if (i > 120) throw new Error("Wealthfolio didn't start");
    await sleep(500);
  }
  const appInfo = await get("/app/info");
  if (appInfo?.logsDir !== logsDir) throw new Error(`the server on 127.0.0.1:${PORT} isn't this run's: /app/info gives logsDir ${JSON.stringify(appInfo?.logsDir)}, not ${logsDir}`);
  if (!(await dataFile(dirs.data, "profiles.json", { optional: true }))) {
    throw new Error(`the server didn't write profiles.json into ${dirs.data}`);
  }
  const running = docker(["inspect", "--format", "{{.State.Running}}", container]).trim();
  if (running !== "true") throw new Error(`container ${container} isn't running`);

  const api = async (method, path, body) => {
    const response = await fetchLocal(`${BASE}/api/v1${path}`, {
      method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  const freshSettings = await get("/settings");
  // Without the update check, whose popup about a newer Wealthfolio covers the page.
  await api("PUT", "/settings", { baseCurrency: "INR", timezone: "Asia/Kolkata", onboardingCompleted: true, autoUpdateCheckEnabled: false });
  const installed = await api("POST", "/addons/install-zip", { zipDataB64: zip.toString("base64"), enableAfterInstall: true });

  // 6. The add-on's page. Add-ons run in a sandboxed iframe, so look in every frame.
  const { chromium } = await import("playwright-core");
  const context = await chromium.launchPersistentContext(dirs.chromium, { env: childEnv });
  browser = context;
  const page = context.pages()[0] ?? (await context.newPage());
  const console_ = [];
  page.on("console", (m) => console_.push(`${m.type()}: ${m.text()}`));
  await page.goto(`${BASE}/addons/pms-importer`);
  let text;
  for (let i = 0; i < 600 && text === undefined; i++) {
    for (const frame of page.frames()) {
      const found = await frame.$("#spike-result").catch(() => null);
      if (found) text = await found.textContent();
    }
    if (text === undefined) await sleep(500);
  }
  if (text === undefined) {
    await page.screenshot({ path: join(work, "page.png") });
    throw new Error(`the spike add-on didn't finish; see ${work}/page.png\n${console_.slice(-20).join("\n")}`);
  }
  const seen = JSON.parse(text);
  await writeFile(join(work, "addon.json"), JSON.stringify(seen, null, 2));

  // 7. What Wealthfolio stored. The host's single-holding read, which the manifest doesn't declare,
  // straight from the server; then the profile's database, opened read-only while the server runs.
  const accountId = seen.created?.value?.id;
  const assetId = (seen.holdings?.value ?? []).find((h) => h.holdingType === "security")?.instrument?.id;
  const holding = accountId && assetId
    ? await get(`/holdings/item?accountId=${encodeURIComponent(accountId)}&assetId=${encodeURIComponent(assetId)}`).catch((e) => ({ error: e.message }))
    : { error: "no account or asset" };
  const profiles = JSON.parse(await readFile(await dataFile(dirs.data, "profiles.json"), "utf8"));
  const db = new DatabaseSync(await profileDatabase(dirs.data, checkProfileId(profiles.defaultProfileId)), { readOnly: true });
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const stored = {
    image,
    appInfo,
    freshSettings,
    installed: { id: installed?.id ?? installed?.metadata?.id, permissions: installed?.permissions ?? installed?.metadata?.permissions },
    holding,
    account: all("SELECT * FROM accounts WHERE id = ?", accountId),
    activities: all("SELECT * FROM activities WHERE account_id = ? ORDER BY activity_date", accountId),
    lots: all("SELECT * FROM lots WHERE account_id = ? ORDER BY open_date, id", accountId),
    disposals: all("SELECT * FROM lot_disposals WHERE account_id = ? ORDER BY disposal_date, id", accountId),
    valuations: all("SELECT * FROM daily_account_valuation WHERE account_id = ? ORDER BY valuation_date", accountId),
    assets: all("SELECT * FROM assets WHERE id IN (SELECT asset_id FROM activities WHERE account_id = ?)", accountId),
  };
  db.close();
  await writeFile(join(work, "stored.json"), JSON.stringify(stored, null, 2));

  // 8. The checks.
  const { checks, summarize } = await import("./checks.mjs");
  const results = checks(seen, stored);
  await writeFile(join(work, "results.json"), JSON.stringify({ image, results }, null, 2));
  for (const { item, verdict, evidence } of results) console.log(`${verdict.padEnd(11)} ${item}\n            ${evidence}`);
  const summary = summarize(results);
  console.log(`\n${summary.line}`);
  console.log(`Add-on output: ${work}/addon.json; database rows: ${work}/stored.json`);
  // Nothing in the checkout changed.
  const checkoutAfter = await checkoutState();
  const unchanged = JSON.stringify(checkoutAfter) === JSON.stringify(checkoutBefore);
  if (!unchanged) {
    // Name only what changed, never file names or contents (untracked files can be private).
    const changed = [
      checkoutAfter.status !== checkoutBefore.status && "git status",
      checkoutAfter.diff !== checkoutBefore.diff && "the tracked diff",
      ...Object.keys(checkoutAfter.paths).filter((p) => checkoutAfter.paths[p] !== checkoutBefore.paths[p]),
    ].filter(Boolean);
    console.error(`The run changed the checkout: ${changed.join(", ")}.`);
  } else {
    console.log("The checkout is unchanged (git status, diff and Vite's default folders).");
  }
  failed = !summary.ok || !unchanged;
  process.exitCode = failed ? 1 : 0;
} finally {
  try {
    await browser?.close();
  } catch (error) {
    console.error(`Closing Chromium failed: ${error.message}`);
  }
  if (KEEP && !failed) {
    keepRunning = true;
    console.log(`Wealthfolio is still running at ${BASE} (container ${cleanup.id}); stop it with: docker --host ${DOCKER} stop ${cleanup.id}`);
  } else if (!cleanup.run().ok) {
    process.exitCode = 1;
  }
}
