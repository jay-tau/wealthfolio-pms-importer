// The step-1 spike (docs/plan.md step 1, results in docs/spike-results.md). Starts a throwaway
// Wealthfolio server from the official Docker image, with a new data directory under /var/tmp,
// installs the spike add-on (spike/addon.tsx with the real manifest.json), opens its page in
// headless Chromium, then checks what the add-on saw and what Wealthfolio stored.
//
// Usage: pnpm spike [--keep]
//   PMS_SPIKE_IMAGE  Docker image (default wealthfolio/wealthfolio:3.13.1)
//   PMS_SPIKE_PORT   local port (default 18088; never 1719, 1720 or 1723)
//   --keep           leave the server running and print its address
//
// Needs Docker, and Chromium for playwright-core (`pnpm exec playwright-core install chromium`).
// Touches nothing outside its own data directory and container. Every value is made up.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright-core";

const ROOT = resolve(import.meta.dirname, "..");
const IMAGE = process.env.PMS_SPIKE_IMAGE ?? "wealthfolio/wealthfolio:3.13.1";
const PORT = Number(process.env.PMS_SPIKE_PORT ?? 18088);
const KEEP = process.argv.includes("--keep");
if ([1719, 1720, 1723].includes(PORT)) throw new Error(`port ${PORT} is reserved; choose another`);

const run = (cmd, args, options = {}) => execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", ...options });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. The spike add-on's zip: the real manifest.json with the spike's bundle as dist/addon.js.
await mkdir("/var/tmp", { recursive: true });
const work = await mkdtemp("/var/tmp/pms-spike-");
const data = join(work, "data");
const pkg = join(work, "package");
await mkdir(data);
await mkdir(join(pkg, "dist"), { recursive: true });
console.log(`work directory: ${work}`);
run("pnpm", ["exec", "vite", "build", "--config", "spike/vite.config.ts", "--logLevel", "warn"], { stdio: "inherit" });
for (const file of ["manifest.json", "package.json", "README.md", "LICENSE"]) await copyFile(join(ROOT, file), join(pkg, file));
await copyFile(join(ROOT, "spike/dist/addon.js"), join(pkg, "dist/addon.js"));
run(process.execPath, [join(ROOT, "scripts/package.mjs"), "spike.zip"], { cwd: pkg, env: { ...process.env, SOURCE_DATE_EPOCH: "315532800" } });
const zip = await readFile(join(pkg, "spike.zip"));

// 2. A throwaway Wealthfolio server.
const name = `pms-spike-${randomBytes(4).toString("hex")}`;
run("docker", [
  "run", "-d", "--rm", "--name", name, "--user", `${process.getuid()}:${process.getgid()}`,
  "-p", `127.0.0.1:${PORT}:8088`, "-v", `${data}:/data`,
  "-e", "WF_LISTEN_ADDR=0.0.0.0:8088", "-e", "WF_AUTH_REQUIRED=false",
  "-e", `WF_SECRET_KEY=${randomBytes(32).toString("base64")}`,
  IMAGE,
]);
const stop = () => spawnSync("docker", ["stop", name], { stdio: "ignore" });
const BASE = `http://127.0.0.1:${PORT}`;
const api = async (method, path, body) => {
  const response = await fetch(`${BASE}/api/v1${path}`, {
    method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
};

let browser;
try {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${BASE}/api/v1/healthz`)).ok) break;
    } catch {}
    if (i > 60) throw new Error("Wealthfolio didn't start");
    await sleep(500);
  }
  const appInfo = await api("GET", "/app/info").catch((e) => ({ error: e.message }));
  const freshSettings = await api("GET", "/settings");
  await api("PUT", "/settings", { baseCurrency: "INR", timezone: "Asia/Kolkata", onboardingCompleted: true });
  const installed = await api("POST", "/addons/install-zip", { zipDataB64: zip.toString("base64"), enableAfterInstall: true });

  // 3. The add-on's page. Add-ons run in a sandboxed iframe, so look in every frame.
  browser = await chromium.launch();
  const page = await browser.newPage();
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

  // 4. What Wealthfolio stored.
  // The profile's database, opened read-only while the server still runs.
  const profiles = JSON.parse(await readFile(join(data, "profiles.json"), "utf8"));
  const db = new DatabaseSync(join(data, "profiles", profiles.defaultProfileId, "app.db"), { readOnly: true });
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const accountId = seen.created?.value?.id;
  const stored = {
    appInfo,
    freshSettings,
    installed: { id: installed?.id ?? installed?.metadata?.id, permissions: installed?.permissions ?? installed?.metadata?.permissions },
    account: all("SELECT * FROM accounts WHERE id = ?", accountId),
    activities: all("SELECT * FROM activities WHERE account_id = ? ORDER BY activity_date", accountId),
    lots: all("SELECT * FROM lots WHERE account_id = ? ORDER BY open_date, id", accountId),
    disposals: all("SELECT * FROM lot_disposals WHERE account_id = ? ORDER BY disposal_date, id", accountId),
    valuations: all("SELECT * FROM daily_account_valuation WHERE account_id = ? ORDER BY valuation_date", accountId),
    assets: all("SELECT * FROM assets WHERE id IN (SELECT asset_id FROM activities WHERE account_id = ?)", accountId),
  };
  db.close();
  await writeFile(join(work, "stored.json"), JSON.stringify(stored, null, 2));

  // 5. The checks.
  const { checks } = await import("./checks.mjs");
  const results = checks(seen, stored);
  await writeFile(join(work, "results.json"), JSON.stringify(results, null, 2));
  for (const { item, verdict, evidence } of results) console.log(`${verdict.padEnd(8)} ${item}\n         ${evidence}`);
  console.log(`\nAdd-on output: ${work}/addon.json; database rows: ${work}/stored.json`);
  process.exitCode = results.some((r) => r.verdict === "ERROR") ? 1 : 0;
} finally {
  await browser?.close();
  if (KEEP) console.log(`Wealthfolio is still running at ${BASE} (container ${name}); stop it with: docker stop ${name}`);
  else stop();
}
