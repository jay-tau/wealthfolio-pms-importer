// The add-on's page in a browser, the way Wealthfolio 3.14.0 runs it, driven through every fixture
// scenario of spec §11 as a user would: the drop, the first-run questions, the check screen, Import
// and its stages, the read-back and checkpoint, refusals, recovery after an interrupted import, and
// Forget. The page runs in a sandbox="allow-scripts" srcdoc iframe under 3.14.0's add-on CSP (the
// CAS importer's harness approach), with its real analysis worker, on step 7's fake host
// (tests/browser/harness.tsx); the page is set from a string (no server, no port) in Playwright's
// headless Chromium. Made-up fixtures only. Skipped where Playwright's Chromium isn't installed
// (`pnpm exec playwright-core install chromium`).
//
// After every check screen, the UI properties hold (Bombadil's, spec §11, checked here as
// invariants; tests/bombadil/spec.ts states them for Bombadil):
// - Import is enabled only when the drop is importable: the verdict matches, no check fails, no
//   refusal stands;
// - nothing is written while a refusal shows;
// - on-screen statement values are limited to the listing names and ISINs allowed by spec §10;
// - every refusal has a way out: each failing check says what to compare or do, and the drop zone
//   takes new files.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { after, before, test as nodeTest } from "node:test";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";
import { forbiddenFixtureValues } from "../support/fixture-privacy.mjs";

const { chromium } = await import("playwright-core");
const skip = existsSync(chromium.executablePath()) ? false : "Playwright's Chromium isn't installed";

/** PMS_BROWSER_PART "2/3": every third test from the second, so CI runs the parts side by side. Unset: all of them. */
const [, part, parts] = /^([1-9])\/([1-9])$/.exec(process.env.PMS_BROWSER_PART || "1/1")?.map(Number) ?? [];
if (!(part <= parts)) throw new Error(`PMS_BROWSER_PART is "${process.env.PMS_BROWSER_PART}", not a part like 2/3`);
let dealt = 0;
const test = (...args) => {
  if (dealt++ % parts === part - 1) nodeTest(...args);
};

// Wealthfolio 3.14.0's add-on CSP (apps/frontend/addon-sandbox.html), its bootstrap script's hash
// replaced by the harness's.
const csp = (hash) =>
  `default-src 'none'; script-src 'sha256-${hash}' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; ` +
  "media-src data: blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const FIX = "tests/fixtures/";
const read = (p) => readFileSync(FIX + p, "utf8");
const json = (p) => JSON.parse(read(p));
const step = (dir, name) => {
  const s = json(`${dir}/expected.json`).steps.find((x) => x.drop === name || x.drop.startsWith(name + ":") || x.drop.startsWith(name + " "));
  assert.ok(s, `${dir}: ${name}`);
  return s;
};
const S01 = () => step("s01-inception", "s01").files;
const S02 = () => step("s02-overlap", "s02").files;
const S03 = () => step("s03-next-day", "s03").files;
const UNIMPORTED_LISTINGS = "Listings with no imported activities recorded yet";

let browser;
let tab;
let frame;
/** Every console message of every level, from the page and its frames: none may carry a value. */
const consoleLines = [];
/** Forbidden names and values from every payload this process drops. */
const droppedValues = new Set();
const droppedNames = new Set();
let currentDropValues = new Set();
let drops = 0;

before(async () => {
  if (skip) return;
  const output = await build({
    configFile: false, logLevel: "silent", cacheDir: ".cache/vite-browser-test", plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, minify: false, lib: { entry: "tests/browser/harness.tsx", formats: ["iife"], name: "harness" } },
  });
  const script = (Array.isArray(output) ? output[0] : output).output[0].code.replace(/<\/script/gi, "<\\/script");
  const hash = createHash("sha256").update(script).digest("base64");
  // The add-on's styles, off by default: withStyles turns them on for the layout tests.
  const visual = await build({
    configFile: false, logLevel: "silent", cacheDir: ".cache/vite-browser-test", plugins: [tailwindcss()],
    build: { write: false, minify: false, rollupOptions: { input: "tests/browser/visual.css", output: { assetFileNames: "visual.css" } } },
  });
  const asset = (Array.isArray(visual) ? visual[0] : visual).output.find((item) => item.type === "asset" && item.fileName.endsWith(".css"));
  assert.ok(asset, "the native visual theme compiled");
  // PMS_HOST_CSS: the host's own stylesheet (see visual.css) to run the layout tests with instead.
  const styles = process.env.PMS_HOST_CSS ? readFileSync(process.env.PMS_HOST_CSS, "utf8") : asset.source.toString();
  const css = `<style id="visual" media="${process.env.PMS_SETTINGS_SHOTS ? "all" : "not all"}">${styles.replace(/<\/style/gi, "<\\/style")}</style>`;
  const doc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp(hash)}">${css}<div id="root"></div><script>${script}</script>`;
  const page = `<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts" style="width:100%;height:100vh;border:0"></iframe><script>
addEventListener("message", ({ data }) => { if (data && data.ready) window.ready = true; });
document.querySelector("iframe").srcdoc = ${JSON.stringify(doc).replace(/<\//g, "<\\/")};
</script>`;
  browser = await chromium.launch();
  tab = await browser.newPage();
  tab.setDefaultTimeout(30_000);
  tab.on("console", (m) => consoleLines.push(m.text()));
  tab.on("pageerror", (e) => consoleLines.push(`pageerror ${e.message}`));
  await tab.route("http://sandbox.test/**", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: page }));
  await tab.goto("http://sandbox.test/");
  await tab.waitForFunction(() => window.ready === true);
  frame = tab.frames()[1];
  assert.ok(frame, "the add-on's frame");
});

after(async () => {
  await browser?.close();
});

// ---------------------------------------------------------------------------------------------------
// Driving the page

const h = (fn, arg) => frame.evaluate(fn, arg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function reset() {
  await h(() => window.harness.reset());
  await frame.locator('[data-drop-id="0"] input[type="file"]').waitFor({ state: "attached" });
}
const button = (name) => frame.getByRole("button", { name, exact: true });
/** Opens something folded away, as a user would, unless it's open. */
const unfold = async (details) => {
  if (!await details.evaluate((element) => element.open)) await details.locator("summary").click();
};
const unfoldStartOver = () => unfold(frame.locator("[data-start-over] details"));

async function clearThenClickOldAction(label) {
  const before = await h(() => window.harness.snapshot());
  await h((text) => {
    const buttons = [...document.querySelectorAll("button")];
    const old = buttons.find((button) => button.textContent === text || button.getAttribute("aria-label") === text);
    if (!old || old.disabled) throw new Error("stale-action setup");
    buttons.find((button) => button.textContent === "Clear all").click();
    old.click();
  }, label);
  await frame.getByRole("list", { name: "Selected files" }).waitFor({ state: "detached" });
  assert.equal(await h(() => window.harness.snapshot()), before);
  assert.equal(await frame.locator("[data-writing]").count(), 0);
}

/** Drops the files (by kind → fixture path) through the page's file input, each under a made-up name. */
async function dropFiles(files, { append = false } = {}) {
  const clear = button("Clear all");
  if (!append && await clear.count() && await clear.isEnabled()) await clear.click();
  const paths = Array.isArray(files) ? files : Object.values(files);
  const payload = paths.map((p, i) => {
    const name = `private-statement-${++drops}-${i}.csv`;
    return { name, mimeType: "text/csv", buffer: Buffer.from(typeof p === "string" && p.endsWith(".csv") ? read(p) : p) };
  });
  for (const { name } of payload) droppedNames.add(name);
  currentDropValues = forbiddenFixtureValues(payload.map(({ buffer }) => buffer.toString("utf8")));
  for (const value of currentDropValues) droppedValues.add(value);
  await frame.locator('input[type="file"]').setInputFiles(payload);
}

/** Waits for one of: the check screen, the first-run questions, or an alert, and says which. */
async function settle(timeout = 60_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const state = await h(() => {
      if (document.querySelector('[role="status"][aria-busy="true"], [data-stage]')) return "busy";
      if (document.querySelector("[data-verdict]")) return "checked";
      if ([...document.querySelectorAll("button")].some((b) => /^(Create account|Confirm this listing|Confirm this match|Confirm all \d+|Use this account)$/.test(b.textContent ?? "") && b.style.visibility !== "hidden")) return "first-run";
      if (document.querySelector('[role="alert"]')) return "alert";
      return "busy";
    });
    if (state !== "busy") return state;
    await sleep(50);
  }
  throw new Error("the page didn't settle");
}

/** The matched listings' list: the button that confirms them together, once it can, and a security's line, or its line until it's confirmed. */
const confirmAll = () => frame.getByRole("button", { name: /^(Confirm all \d+|Confirm this match)$/, disabled: false });
const matchLine = (isin) => frame.locator(`[data-match-row][data-isin="${isin}"]`);
const unconfirmed = (isin) => frame.locator(`[data-match-row][data-isin="${isin}"]:not([data-state="saved"])`);
/** Opens a matched line's results, to pick from or confirm by itself. */
const openLine = (isin) => matchLine(isin).getByRole("button", { name: /^(Change the|Pick a) listing for / }).click();

/** Answers the first-run questions as a user would: a new account, then the matched listings together, and any other card's preselected one. */
async function answerFirstRun({ create = true, until = "[data-verdict]" } = {}) {
  const end = Date.now() + 60_000;
  const enabled = frame.locator("button:enabled");
  while (Date.now() < end) {
    if (await frame.locator(until).count()) return;
    const createButton = button("Create account").and(enabled);
    if (create && await createButton.count()) {
      await createButton.click();
      await sleep(30);
      continue;
    }
    const matched = confirmAll();
    if (await matched.count()) {
      await matched.click();
      await sleep(30);
      continue;
    }
    const confirm = button("Confirm this listing").and(enabled).first();
    if (await confirm.count()) {
      await confirm.click();
      await sleep(30);
      continue;
    }
    await sleep(50);
  }
  throw new Error("the first run didn't finish");
}

/** The check screen as data: each check's status, the verdict, Import's state, the refusals. */
const screen = () => h(() => ({
  verdict: document.querySelector("[data-verdict]")?.getAttribute("data-verdict") ?? null,
  verdictText: document.querySelector("[data-verdict]")?.textContent ?? null,
  checks: Object.fromEntries([...document.querySelectorAll("[data-check]")].map((e) => [e.getAttribute("data-check"), e.getAttribute("data-status")])),
  hints: [...document.querySelectorAll("[data-check]")].filter((e) => e.getAttribute("data-status") === "fail").map((e) => !!e.querySelector("[data-hint]")),
  blockers: [...document.querySelectorAll("[data-blocker]")].map((e) => e.getAttribute("data-blocker")),
  importEnabled: (() => {
    const b = document.querySelector("[data-import]");
    return b ? !b.disabled : null;
  })(),
  importText: document.querySelector("[data-import]")?.textContent ?? null,
  dropEnabled: !document.querySelector('input[type="file"]').disabled,
  hold: document.querySelector("[data-hold]")?.textContent ?? null,
  summary: document.querySelector("[data-summary]")?.textContent ?? null,
  period: document.querySelector("[data-period]")?.textContent ?? null,
  text: document.body.innerText,
}));

/**
 * On-screen text outside the listing details allowed by spec §10, each block and each item of a flex or grid row on a line of its own: a line ending "2026."
 * above one that starts "16 activities" doesn't say 6.16.
 */
const screenText = () => h(() => {
  const copy = document.body.cloneNode(true);
  for (const item of copy.querySelectorAll("[data-listing-card], [data-match-names], [data-mapping], [data-mapping-detail], [data-mapping-notice], [data-locking-listing-name], [data-listing-filter-value], script, style")) item.remove();
  for (const block of copy.querySelectorAll("p, div, section, ul, ol, li, h1, h2, h3, button, summary, details, label, legend, fieldset, option, table, tr, th, td, .flex > *, [style*=\"grid\"] > *")) {
    block.before("\n");
    block.after("\n");
  }
  // innerText needs layout: the copy is measured once attached and hidden.
  copy.style.display = "none";
  document.documentElement.appendChild(copy);
  const text = copy.textContent ?? "";
  copy.remove();
  return text;
});

/**
 * The UI properties, after every check screen (see the header). `writes` runs the clicks a user
 * might make on a refused screen; nothing they do may write.
 */
async function properties(label) {
  const s = await screen();
  const fail = Object.values(s.checks).includes("fail");
  // Import is enabled only when the drop is importable.
  if (s.importEnabled) {
    assert.equal(s.verdict, "matches", `${label}: Import on with a verdict that doesn't match`);
    assert.equal(fail, false, `${label}: Import on with a failing check`);
    assert.deepEqual(s.blockers, [], `${label}: Import on with a refusal`);
  }
  if (s.verdict === "matches") assert.equal(fail, false, `${label}: "Matches" beside a cross`);
  // Every refusal has a way out.
  if (s.verdict === "differs") {
    assert.equal(await frame.locator("[data-locking-listing-name]").count(), 0, `${label}: no listing summary on a refusal`);
    assert.ok(s.hints.every(Boolean), `${label}: a failing check without a way out`);
    assert.equal(s.dropEnabled, true, `${label}: the drop zone is off`);
    // Nothing is written while it shows: pressing Import (off) and waiting writes nothing.
    const before = await h(() => window.harness.snapshot());
    await frame.locator("[data-import]").click({ force: true, timeout: 2_000 }).catch(() => {});
    await sleep(100);
    assert.equal(await h(() => window.harness.snapshot()), before, `${label}: written while a refusal shows`);
  }
  for (const name of droppedNames) assert.ok(!s.text.includes(name), `${label}: the screen shows a value or file name`);
  const text = await screenText();
  for (const v of currentDropValues) assert.ok(!text.includes(v), `${label}: the screen shows a value or file name`);
  return s;
}

/** Drops the files, answers what's asked, and waits for the check screen. */
async function check(files, label, { firstRun = true } = {}) {
  await dropFiles(files);
  const state = await settle();
  if (state === "first-run") {
    assert.ok(firstRun, `${label}: asked the first-run questions again`);
    await answerFirstRun();
  }
  await frame.locator("[data-verdict]").waitFor();
  await settleChecked();
  return properties(label);
}

/** Waits until nothing is busy and the check screen is shown. */
async function settleChecked() {
  await frame.waitForFunction(() => !document.querySelector('[role="status"][aria-busy="true"], [data-stage]') && document.querySelector("[data-verdict]"), null, { timeout: 60_000 });
}

/** The statuses expected.json lists for a step. */
function expectChecks(label, want, got) {
  if (!want || typeof want === "string") return;
  const expected = Object.fromEntries(Object.entries(want).map(([k, v]) => [k, typeof v === "string" ? v : v.result]));
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((k) => [k, got[k]])), expected, `${label}: checks`);
}

/** Presses Import and waits for its outcome. */
async function pressImport(label) {
  await h(() => window.harness.stages());
  await frame.locator("[data-import]").click();
  await frame.locator("[data-outcome]").waitFor({ timeout: 150_000 });
  const outcome = await h(() => ({
    kind: document.querySelector("[data-outcome]").getAttribute("data-outcome"),
    batchOpen: document.querySelector("[data-outcome]").getAttribute("data-batch-open"),
    text: document.querySelector("[data-outcome]").textContent,
  }));
  const stages = await h(() => window.harness.stages());
  return { ...outcome, stages, label };
}

/** An admitted drop, imported: its checks as expected, its outcome, its checkpoint. */
async function imports(dir, name, { files, firstRun = true, sent, checks, checkpoint = true } = {}) {
  const s = step(dir, name);
  const label = `${dir} ${name}`;
  const scr = await check(files ?? s.files, label, { firstRun });
  expectChecks(label, checks ?? s.checks, scr.checks);
  assert.equal(scr.verdict, "matches", `${label}: ${scr.verdictText}`);
  assert.equal(scr.importEnabled, true, `${label}: Import on`);
  const o = await pressImport(label);
  assert.equal(o.kind, "imported", `${label}: ${o.text}`);
  if (sent !== undefined) assert.ok(o.text.includes(sent === 0 ? "Nothing new was sent" : `Imported ${sent} activit`), `${label}: ${o.text}`);
  const accountId = (await h(() => window.harness.accounts()))[0].id;
  if (s.checkpoint && checkpoint) {
    const r = await h((id) => window.harness.record(id), accountId);
    assert.equal(r.to, s.checkpoint.to, `${label}: checkpoint`);
    assert.equal(r.batch, null, `${label}: no batch left open`);
  }
  return { o, accountId, scr };
}

/** A refused drop: its checks as expected, Import off, and (properties) nothing written. */
async function refused(files, label, want, opts = {}) {
  const scr = await check(files, label, opts);
  expectChecks(label, want, scr.checks);
  assert.equal(scr.verdict, "differs", `${label}: refused`);
  assert.equal(scr.importEnabled, false, `${label}: Import off`);
  return scr;
}

const accountOf = async () => (await h(() => window.harness.accounts()))[0].id;
/** Settings' row of an account with a saved history, by its position (the page names no account ID). */
const accountRow = (position = 0) => frame.locator('ul[aria-label="Accounts with a saved history"] > li').nth(position);

// ---------------------------------------------------------------------------------------------------
// The scenarios

test("browser s01, s09, s11c–d, s13: inception, first run, check screen, import with each stage, read-back and checkpoint", { skip }, async () => {
  await reset();
  const disclosure = frame.locator("summary").filter({ hasText: "How to export" });
  await disclosure.waitFor({ timeout: 5_000 });
  assert.equal(await disclosure.evaluate((node) => node.parentElement.open), false);
  await disclosure.click({ timeout: 5_000 });
  await frame.locator("details[open]").getByText(/Output: CSV/).waitFor({ timeout: 5_000 });
  await frame.locator("details[open]").getByText(/Generate Upload File.*With Gain \/ Load/).waitFor({ timeout: 5_000 });
  await frame.locator("details[open]").getByText(/Exclude STT From Cost/).waitFor({ timeout: 5_000 });
  await disclosure.click();
  // Each call takes a few milliseconds, as a real one does, so every stage is drawn.
  await h(() => window.harness.setLatency(5));
  await h(() => {
    window.said = [];
    const region = document.querySelector("[data-import-said]");
    // Every change of it, even to the same words: they'd be heard again.
    new MutationObserver(() => window.said.push(region.textContent)).observe(region, { childList: true, characterData: true, subtree: true });
  });
  const workersBefore = await h(() => window.harness.workers());
  const { o, scr } = await imports("s01-inception", "s01", { sent: 20 });
  // Every step is said, once and in order, then the outcome.
  const said = await h(() => window.said);
  assert.deepEqual(said.slice(0, -1), [
    "Ready to import. Matches the statement up to 19/11/2026", "Check everything again against Wealthfolio.", "Save the import's plan.", "Send the activities to Wealthfolio.", "Read the stored activities back and check them.",
    "Wait for Wealthfolio's holdings to match the statement. This can take up to 2 minutes.", "Save the import history.",
  ]);
  assert.match(said.at(-1), /^Imported 20 activities in \d+ s\. Wealthfolio's holdings match the statement\. /);
  await h(() => window.harness.clearHooks());
  // The import's two analyses (step 1 again, and the one before the checkpoint) ran in workers too:
  // the reading and the screen's check took two, the import two more, all ended.
  const workersAfter = await h(() => window.harness.workers());
  assert.equal(workersAfter.started - workersBefore.started, 4, JSON.stringify([workersBefore, workersAfter]));
  assert.equal(workersAfter.live, 0);
  assert.ok(o.text.includes("Wealthfolio's holdings match the statement"), o.text);
  // Each stage shown, in order: step 1 again, staging, the send, the read-back, the holdings wait, step 4.
  const order = ["rerun", "stage", "import", "read-back", "wait", "publish"];
  assert.deepEqual(o.stages.filter((x, i, a) => a.indexOf(x) === i), order, JSON.stringify(o.stages));
  assert.match(scr.verdictText, /^Matches the statement up to \d\d\/\d\d\/\d{4}$/);
  assert.match(scr.summary, /20 activities to add/);
  assert.match(scr.summary, /NSE · EXIND — EXAMPLE INDUSTRIES LTD/);
  // What to do about a wrong listing comes before the list, however long that is.
  assert.match(scr.summary, /3 listings with no imported activities recorded yetTo change one, use the icon beside its ticker under Settings → Confirmed listings\. While an import is unfinished, none can change\.After you import, changing one takes more steps: .*delete all the add-on's activities in the affected accounts in Wealthfolio, then re-import from inception the accounts whose saved PMS history was forgotten\.NSE · EXIND/);
  assert.equal(scr.period, "These files cover 16/11/2026 to 19/11/2026.");
  const accountId = await accountOf();
  assert.equal(await h((id) => window.harness.addonRows(id), accountId), 20);
  const labels = await h((id) => JSON.parse(window.harness.snapshot()).rows.filter((r) => r.accountId === id && r.description !== null).map((r) => [r.description, r.comment]), accountId);
  assert.deepEqual(labels.sort(), [
    ["Cash rounding", "+₹0.001 · brings cash to the PMS Bank Book balance for 18/11/2026"],
    ["Cash rounding", "+₹0.0081 · brings cash to the PMS Bank Book balance for 17/11/2026"],
    ["Cash rounding", "−₹0.0003 · brings cash to the PMS Bank Book balance for 19/11/2026"],
    ["Cash rounding", "−₹0.0011 · brings cash to the PMS Bank Book balance for 16/11/2026"],
    ["Initial inflow", "WealthSpectrum import"],
    ["Additional inflow", "WealthSpectrum import"],
  ].sort());
  // Re-dropping asks nothing again: straight to the check screen, nothing new (the checkpoint stays).
  const { scr: redrop } = await imports("s04-redrop", "s01 again", { files: S01(), firstRun: false, sent: 0, checkpoint: false });
  assert.doesNotMatch(redrop.summary, /with no imported activities recorded yet/);
  assert.equal(await frame.locator("[data-locking-listing-name]").count(), 0);
  assert.equal((await h((id) => window.harness.record(id), accountId)).to, "2026-11-19");

  for (const [dir, names] of [["s09-same-day-lots", ["s09"]], ["s11-ledger-precision", ["c", "d"]], ["s13-start-before-ledger", ["a", "b", "c"]]]) {
    await reset();
    for (const [i, name] of names.entries()) await imports(dir, name, { firstRun: i === 0 });
  }
});

test("browser s02, s03, s04, s12: overlaps and carry-ins import only what's new; re-drops send nothing", { skip }, async () => {
  await reset();
  await imports("s01-inception", "s01");
  await imports("s02-overlap", "s02", { firstRun: false, sent: 6 });
  await reset();
  await imports("s01-inception", "s01");
  await imports("s03-next-day", "s03", { firstRun: false });
  await imports("s04-redrop", "s01 again", { files: S01(), firstRun: false, sent: 0 });
  await imports("s04-redrop", "s02 again", { files: S02(), firstRun: false, sent: 0 });
  for (const name of ["a", "b", "c"]) await imports("s12-pending-across", name, { firstRun: false });
});

test("browser s05: a gap and a changed timezone are refused with a way out; another client's files ask for their own account", { skip }, async () => {
  await reset();
  await imports("s01-inception", "s01");
  const gap = await refused(step("s05-refusals", "gap").files, "gap", step("s05-refusals", "gap").checks, { firstRun: false });
  assert.match(gap.text, /Your last import ended \d\d\/\d\d\/\d{4}\. These files start \d\d\/\d\d\/\d{4}\. Download them from \d\d\/\d\d\/\d{4}\./);
  // Another client's files: the first run asks again, and doesn't offer this client's account.
  await dropFiles(step("s05-refusals", "different client code").files);
  assert.equal(await settle(), "first-run");
  const text = (await screen()).text;
  assert.match(text, /One account isn't offered: another client's statements were imported into it/);
  await h(() => window.harness.setTimezone("UTC"));
  const zone = await refused(S03(), "timezone", step("s05-refusals", "changed timezone").checks, { firstRun: false });
  assert.match(zone.text, /Set Wealthfolio's timezone back/);
  await h(() => window.harness.setTimezone("Asia/Kolkata"));
  await imports("s03-next-day", "s03", { firstRun: false });
  assert.throws(() => assertPrivateConsole("ZZ0002"), /a value or file name reached the console/);
  const filename = droppedNames.values().next().value;
  await h((name) => {
    const leak = document.createElement("p");
    leak.id = "test-filename-leak";
    leak.textContent = name;
    document.querySelector("[data-mapping]").append(leak);
  }, filename);
  try {
    await assert.rejects(properties("earlier upload"), /the screen shows a value or file name/);
  } finally {
    await h(() => document.getElementById("test-filename-leak").remove());
  }
});

test("browser s06, s07: each tampering refuses with its check; the parser's refusals show C1 and C2 only, the rest not checked", { skip }, async () => {
  await reset();
  const inception = S01();
  const duplicate = Object.values(inception).find((path) => path.endsWith("/bank-book.csv"));
  assert.ok(duplicate);
  await check([...Object.values(inception), duplicate], "duplicate Bank Book");
  const bankBook = frame.locator('[data-report="bankBook"][data-recognised="true"]');
  assert.equal(await bankBook.getAttribute("data-report-count"), "1");
  for (const s of json("s06-each-check/expected.json").steps) {
    if (!s.checks || !s.files) continue;
    await reset();
    const files = { ...S01(), ...s.files };
    if (s.drop === "C3 tampered") {
      // A manual activity in the account: the first run is answered on the untampered files first.
      await check(S01(), "C3 setup");
      await h((id) => window.harness.addForeignRow(id), await accountOf());
      // Dropping the same files again: the evaluation sees the foreign row.
    }
    const parserRefusal = /^C[12] /.test(s.drop);
    const scr = await refused(files, s.drop, s.checks, { firstRun: !parserRefusal });
    if (parserRefusal) {
      // Every check after the refusing one is listed as not checked, with one explanation.
      const later = Object.entries(scr.checks).filter(([c]) => !["C1", "C2"].includes(c));
      assert.ok(later.length === 9 && later.every(([, st]) => st === "not-evaluated"), `${s.drop}: later checks not checked`);
      assert.match(scr.text, /The checks after these weren't run/);
    }
  }
  for (const s of json("s07-unknown-rows/expected.json").steps) {
    await reset();
    const scr = await refused(s.files, s.drop, undefined, { firstRun: false });
    assert.equal(scr.checks.C1, "fail", s.drop);
    assert.match(scr.text, /This add-on doesn't handle this yet/);
  }
});

test("browser s08: a restated overlap fails C11 and a deleted earlier activity fails C3, each saying how to start over", { skip }, async () => {
  await reset();
  await imports("s01-inception", "s01");
  const restated = await refused(step("s08-restated", "restated overlap").files, "restated", step("s08-restated", "restated overlap").checks, { firstRun: false });
  assert.match(restated.text, /forget the account in Settings below/);
  assert.doesNotMatch(restated.summary ?? "", /activit(?:y|ies) to add|\d{2}\/\d{2}\/\d{4}:/);
  // The user deletes T1's STT FEE in Wealthfolio.
  const t1 = ["trade", "INE000X01014", "2026-11-16", "2026-11-16", "BUY", "NSE", "7", "100.125", "0.0633", 0];
  const id = `ws1:${createHash("sha256").update(JSON.stringify(["stt", ...t1])).digest("hex")}`;
  await h((x) => window.harness.deleteRow(x), id);
  const deleted = await refused(step("s08-restated", "deleted earlier activity").files, "deleted", step("s08-restated", "deleted earlier activity").checks, { firstRun: false });
  assert.match(deleted.text, /changed or deleted/);
});

test("browser s10 a–c: an interrupted import is held, then recovered by the same files; another drop is refused meanwhile", { skip }, async () => {
  await reset();
  await check(S01(), "s10 first run");
  await h(() => window.harness.crashImportAfterPart("2026-11-18"));
  const first = await pressImport("s10 crash");
  assert.equal(first.kind, "failed");
  assert.equal(first.batchOpen, "true");
  assert.match(first.text, /Use Clear all before switching periods/);
  await h(() => window.harness.clearHooks());
  const accountId = await accountOf();
  assert.equal(await h((x) => window.harness.addonRows(x), accountId), 10);
  // c: another drop while the batch is open.
  const c = await refused(S03(), "s10 c", step("s10-interrupted", "c").checks, { firstRun: false });
  assert.match(c.text, /An import of \d\d\/\d\d\/\d{4} to \d\d\/\d\d\/\d{4} didn't finish/);
  // a: the same files again: held, with the time left, until the crashed submission can't land.
  const held = await refused(S01(), "s10 held", undefined, { firstRun: false });
  assert.deepEqual(held.blockers, ["import-pending"]);
  assert.match(held.hold, /About \d+ min \d\d s left/);
  assert.match(held.summary, /An import of these files was started earlier, and isn't finished\./);
  assert.doesNotMatch(held.summary, /These files finish an import/);
  // The countdown runs: it shows less time within two redraws. (Redrawn each second and rounded up, it can show one second twice.)
  await frame.waitForFunction((first) => {
    const seconds = (text) => { const m = /About (\d+) min (\d\d) s left/.exec(text ?? ""); return m ? Number(m[1]) * 60 + Number(m[2]) : undefined; };
    return seconds(document.querySelector("[data-hold]")?.textContent) < seconds(first);
  }, held.hold, { timeout: 5_000 });
  await h(() => window.harness.advance(10 * 60_000 + 1_000));
  // Shown over before anyone checks again.
  await frame.locator("[data-hold]").getByText("The wait is over: check again.").waitFor({ timeout: 3_000 });
  // Nothing is left to count (React ends the timer just after it shows that).
  await frame.waitForFunction(() => window.harness.tickers() === 0, undefined, { timeout: 5_000 });
  await button("Check again").click();
  await settleChecked();
  const recovery = await properties("s10 recovery");
  assert.equal(recovery.importEnabled, true);
  assert.equal(recovery.importText, "Finish the import");
  assert.match(recovery.summary, /finish an import of the same files/);
  await clearThenClickOldAction("Finish the import");
  await check(S01(), "s10 recovery after clearing", { firstRun: false });
  const o = await pressImport("s10 a");
  assert.equal(o.kind, "imported", o.text);
  assert.match(o.text, /Imported 10 activities/);
  assert.equal(await h((x) => window.harness.addonRows(x), accountId), 20);
});

test("browser s10 b: a crash in step 4 is recovered by the same files sending nothing, the holdings checked again", { skip }, async () => {
  await reset();
  await check(S01(), "s10 b first run");
  await h(() => window.harness.crashAfterSet("interval:", 2));
  const first = await pressImport("s10 b crash");
  assert.equal(first.kind, "failed");
  assert.equal(first.batchOpen, "true");
  await h(() => window.harness.clearHooks());
  const scr = await check(S01(), "s10 b again", { firstRun: false });
  assert.equal(scr.importText, "Finish the import");
  const o = await pressImport("s10 b");
  assert.match(o.text, /Nothing new was sent/);
  assert.match(o.text, /holdings match/);
  assert.ok(o.stages.includes("wait"), JSON.stringify(o.stages));
});

test("browser s10 d–h: Forget, behind a confirmation; an interrupted Forget refuses drops until it's pressed again; then a fresh inception", { skip }, async () => {
  await reset();
  await imports("s01-inception", "s01");
  const accountId = await accountOf();
  const oldGeneration = (await h((x) => window.harness.record(x), accountId)).generation;
  const forget = async (expected) => {
    await accountRow().getByRole("button", { name: "Forget this account…" }).click();
    const dialog = frame.getByRole("alertdialog", { name: "Forget this account?" });
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "Forget it" }).click();
    await dialog.waitFor({ state: "detached" });
    await frame.locator('section[aria-label="Settings"][aria-busy="false"]')
      .getByRole("status").filter({ hasText: expected }).waitFor();
  };
  // "Keep it" closes the confirmation, writing nothing.
  const before = await h(() => window.harness.snapshot());
  await accountRow().getByRole("button", { name: "Forget this account…" }).click();
  await frame.getByRole("button", { name: "Keep it" }).click();
  assert.equal(await h(() => window.harness.snapshot()), before);
  await forget(/still has 20 activities from this add-on/);
  // g: the user deletes the activities; Forget is interrupted after deleting two keys.
  await h((x) => window.harness.deleteRows(x), accountId);
  await h(() => window.harness.crashBeforeDelete(3));
  await forget(/Forget didn't finish: press Forget this account again/);
  const forgetBlock = frame.getByText("Finish the account’s Forget action before changing listings.", { exact: true });
  await forgetBlock.waitFor();
  assert.equal(await forgetBlock.count(), 1);
  await h(() => window.harness.clearHooks());
  assert.equal((await h((x) => window.harness.record(x), accountId)).forgetting, true);
  const g = await refused(S01(), "s10 g", step("s10-interrupted", "g").checks, { firstRun: false });
  assert.match(g.text, /Press Forget this account in Settings below again/);
  await forget(/^Forgotten/);
  assert.equal(await h((x) => window.harness.record(x), accountId), null);
  // d: a fresh inception into the same account (Forget keeps the statements' account choice, so
  // nothing is asked), under a new generation.
  const d = await check(S01(), "s10 d", { firstRun: false });
  assert.equal(d.importEnabled, true);
  const o = await pressImport("s10 d");
  assert.equal(o.kind, "imported", o.text);
  const fresh = await h((x) => window.harness.record(x), accountId);
  assert.notEqual(fresh.generation, oldGeneration, "a new generation");
  await imports("s10-interrupted", "h", { files: S02(), firstRun: false });
});

test("browser s11 a, b: prices that don't reproduce the ledger and a fabricated balance are refused", { skip }, async () => {
  for (const name of ["a", "b"]) {
    await reset();
    const s = step("s11-ledger-precision", name);
    await refused(s.files, `s11 ${name}`, s.checks);
  }
});

// ---------------------------------------------------------------------------------------------------
// Settings' confirmed listings

const ISIN = { IND: "INE000X01014", POW: "INE000Y01012", ETF: "INF000Z01018" };
const card = (isin) => frame.locator("[data-listing-card]").filter({ hasText: isin });
const mappingRow = (isin) => frame.locator(`[data-mapping="${isin}"], [data-mapping-detail="${isin}"]`);
const mappingTicker = (isin) => mappingRow(isin).getByRole("rowheader");
/** The row's one control, Change listing, whichever status its icon shows. */
const rowControl = (isin) => frame.locator(`[data-mapping="${isin}"] [data-change-listing]`);
/** That control where the listing can simply change. */
const pencil = (isin) => frame.locator(`[data-mapping="${isin}"] [data-change-listing="change"]`);
/** And where changing it takes steps: a lock, or archived accounts to review ("Fix"). */
const lock = (isin) => frame.locator(`[data-mapping="${isin}"] [data-change-listing]:not([data-change-listing="change"])`);
const controlFor = (isin, action = "Change") => action === "Change" ? pencil(isin) : lock(isin);
const actionEnabled = (item) => item.evaluate((element) => element.getAttribute("aria-disabled") !== "true");
const clickAction = (isin, action = "Change") => controlFor(isin, action).click();
async function keyboardAction(isin, action = "Change") {
  await controlFor(isin, action).focus();
  await controlFor(isin, action).press("Enter");
}
/** What has focus; a row's control is its "actions". */
const focusTarget = (isin) => h((isin) => {
  const active = document.activeElement;
  if (!active) return "null";
  const action = active.closest("[data-mapping]")?.getAttribute("data-mapping");
  if (action && active.matches("[data-change-listing]")) return action === isin ? "actions" : `actions:${action}`;
  const detail = active.closest("[data-mapping-detail]")?.getAttribute("data-mapping-detail");
  const target = (name) => detail === isin ? name : `${name}:${detail ?? "none"}`;
  if (active.matches('[role="search"] input') && active.closest("[data-listing-card]")) return target("search");
  if (active.matches('[role="alertdialog"]')) return target("guide");
  if (active.closest("[data-listing-card]")) return target(active.getAttribute("aria-label") ?? active.textContent.trim());
  if (active.matches('[role="status"]') && active.textContent.startsWith("Checking")) return target("checking");
  if (active.matches("[data-row-notice]")) {
    const notice = active.closest("[data-mapping-notice]")?.getAttribute("data-mapping-notice");
    return notice ? (notice === isin ? "notice" : `notice:${notice}`) : target("detail-notice");
  }
  if (active.matches('table[aria-label="Confirmed listings"]')) return "table";
  return active.tagName;
}, isin);
async function clickRowAction(row, action = "Change") {
  const isin = await row.first().getAttribute("data-mapping");
  assert.ok(isin);
  await clickAction(isin, action);
}
async function waitAction(isin, action = "Change") {
  await frame.locator(`[data-mapping="${isin}"] [data-change-available]${action === "Change" ? '[data-change-available="change"]' : ':not([data-change-available="change"])'}`).waitFor();
  return controlFor(isin, action);
}
/** Whether a row's one control is off, whatever its icon shows. */
const controlOff = async (isin) => !(await actionEnabled(rowControl(isin)));
/** The row's ticker cell holds one button, and no Actions menu is left beside it. */
async function oneControl(isin, name) {
  const buttons = frame.locator(`[data-mapping="${isin}"] th button`);
  assert.deepEqual(await buttons.evaluateAll((all) => all.map((b) => b.getAttribute("aria-label"))), [name]);
  assert.equal(await frame.locator(`[data-mapping="${isin}"]`).getByRole("button", { name: /^Actions for/ }).count(), 0);
}
/** The listing can simply change. */
async function assertChange(isin) {
  await oneControl(isin, `Change listing for ${isin}`);
  assert.deepEqual([await pencil(isin).count(), await controlOff(isin)], [1, false]);
}
/** It's locked, and its control still works: it opens the change with its steps. */
async function assertLocked(isin) {
  // The lock can show before the statuses are read, its control off until then.
  await waitAction(isin, "Fix");
  await oneControl(isin, `Change listing for ${isin}. Imported, so locked`);
  assert.deepEqual([await lock(isin).count(), await controlOff(isin)], [1, false]);
}
async function onlyTicker(ticker, keepFocus = false) {
  const trigger = frame.getByRole("button", { name: "Filter Ticker", exact: true });
  if (keepFocus) await h(() => {
    // The filter can change without taking focus from the pending row.
    const focus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (...args) {
      if (this.matches('button[aria-label="Filter Ticker"]') || this.closest('[role="dialog"][aria-label="Filter Ticker"]')) return;
      focus.apply(this, args);
    };
    window.restoreTickerFocus = () => { HTMLElement.prototype.focus = focus; delete window.restoreTickerFocus; };
  });
  try {
    if (keepFocus) await trigger.evaluate((element) => element.click());
    else await trigger.click();
    const menu = frame.getByRole("dialog", { name: "Filter Ticker" });
    for (const option of await menu.locator('[role="checkbox"][aria-describedby^="filter-Ticker-"]').all()) {
      if (await option.getAttribute("aria-label") !== ticker) {
        if (keepFocus) {
          if (await option.getAttribute("aria-checked") !== "false") await option.evaluate((element) => element.click());
        } else await option.uncheck();
      }
    }
    if (keepFocus) await trigger.evaluate((element) => element.click());
    else await trigger.click();
  } finally {
    if (keepFocus) await h(() => window.restoreTickerFocus());
  }
}
const settingsBlock = () => frame.getByRole("region", { name: "Settings" }).getByText("An import is unfinished, so listings can't be changed until it's finished or released.", { exact: true });

for (const action of ["Change", "Fix"]) test(`browser listings: keyboard ${action} moves focus into the card and back to its row`, { skip }, async () => {
  await reset();
  await h(({ isin, action }) => window.harness.seedSettingsListings([
    { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD", locked: action === "Fix" },
    { isin: isin.POW, symbol: "EXAAA", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD" },
  ]), { isin: ISIN, action });
  await waitAction(ISIN.IND, action);
  await clickAction(ISIN.POW);
  const other = mappingRow(ISIN.POW).locator("[data-listing-card]");
  await other.waitFor();
  assert.equal(await focusTarget(ISIN.POW), "search");
  assert.equal(await focusTarget(ISIN.IND), `search:${ISIN.POW}`);
  const picker = mappingRow(ISIN.IND).locator("[data-listing-card]");
  const trigger = controlFor(ISIN.IND, action);
  const focus = {};

  await h(() => window.harness.holdCalls("listAccounts", undefined, "focus guard"));
  await keyboardAction(ISIN.IND, action);
  await frame.waitForFunction(() => window.harness.heldCalls("focus guard") === 1);
  await mappingRow(ISIN.IND).getByText("Checking whether this listing can change…", { exact: true }).waitFor();
  assert.equal(await trigger.isDisabled(), true);
  focus.checking = await focusTarget(ISIN.IND);
  assert.equal(await other.isVisible(), true);
  await h(() => {
    window.harness.failNext("listAccounts");
    window.harness.releaseCalls("focus guard");
  });
  await mappingRow(ISIN.IND).getByText("A call to Wealthfolio failed (accounts.getAll).", { exact: true }).waitFor();
  assert.equal(await trigger.isEnabled(), true);
  focus.refusal = await focusTarget(ISIN.IND);

  await keyboardAction(ISIN.IND, action);
  await picker.waitFor();
  focus.open = await focusTarget(ISIN.IND);
  // Changing a locked listing starts with the steps it takes; any other, with the search.
  assert.equal(await mappingRow(ISIN.IND).getByText("If activities for EXIND are imported, changing its listing takes three steps:").count(), action === "Fix" ? 1 : 0);
  assert.equal(await mappingRow(ISIN.IND).getByRole("listitem").count(), action === "Fix" ? 3 : 0);
  // The focus starts at the search box, below them: they describe it.
  const about = await picker.getByRole("textbox").evaluate((input) => document.getElementById(input.getAttribute("aria-describedby"))?.textContent ?? "");
  assert.match(about, action === "Fix" ? /takes three steps:Pick the right listing here.*only from the accounts the guide then lists/ : /^$/);
  await mappingRow(ISIN.IND).getByRole("button", { name: "Close", exact: true }).click();
  await picker.waitFor({ state: "detached" });
  focus.close = await focusTarget(ISIN.IND);

  if (action === "Fix") {
    await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
    await keyboardAction(ISIN.IND, action);
    await picker.waitFor();
    await picker.getByRole("textbox").fill("EXFIXNEW");
    await picker.getByRole("button", { name: "Search", exact: true }).click();
    await picker.getByRole("radio", { name: /\bEXFIXNEW\b/ }).check();
    await picker.getByRole("button", { name: "Continue", exact: true }).click();
    const guide = mappingRow(ISIN.IND).getByRole("alertdialog", { name: "Change listing" });
    await guide.waitFor();
    focus.guide = await focusTarget(ISIN.IND);
    await guide.getByRole("button", { name: "Close", exact: true }).click();
    await guide.waitFor({ state: "detached" });
    focus.guideClose = await focusTarget(ISIN.IND);
  }

  assert.deepEqual(focus, { checking: "checking", refusal: "actions", open: "search", close: "actions",
    ...(action === "Fix" ? { guide: "guide", guideClose: "actions" } : {}) }, JSON.stringify(focus));
});

for (const action of ["Change", "Fix"]) test(`browser listings: Close returns focus after a ${action} confirmation refusal ends the menu request`, { skip }, async () => {
  await reset();
  if (action === "Change") {
    await h((isin) => window.harness.seedSettingsListings([
      { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD" },
      { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD" },
    ]), ISIN);
  } else await imports("s01-inception", "s01");
  await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
  await waitAction(ISIN.IND, action);
  const row = mappingRow(ISIN.IND);
  const picker = row.locator("[data-listing-card]");
  const reason = "A call to Wealthfolio failed (accounts.getAll).";
  let close;
  let content;
  if (action === "Change") {
    await clickAction(ISIN.IND);
    await picker.getByRole("textbox").fill("EXFIXNEW");
    await picker.getByRole("button", { name: "Search", exact: true }).click();
    await picker.getByRole("radio", { name: /\bEXFIXNEW\b/ }).check();
    await h(() => window.harness.failNext("listAccounts"));
    await picker.getByRole("button", { name: "Confirm this listing" }).click();
    await picker.getByRole("alert").getByText(reason, { exact: true }).waitFor();
    content = picker;
    close = row.getByRole("button", { name: "Close", exact: true });
  } else {
    const dialog = await repairDialog();
    await clearRepairActivities(dialog, await accountOf());
    await h(() => window.harness.failNext("listAccounts"));
    await dialog.getByRole("button", { name: "Forget and switch listing" }).click();
    await dialog.getByRole("alert").getByText(reason, { exact: true }).waitFor();
    content = dialog;
    close = dialog.getByRole("button", { name: "Close", exact: true });
  }
  await close.click();
  await content.waitFor({ state: "detached" });
  assert.equal(await focusTarget(ISIN.IND), "actions");

  if (action === "Change") {
    await clickAction(ISIN.POW);
    const other = mappingRow(ISIN.POW).locator("[data-listing-card]");
    await other.waitFor();
    await clickAction(ISIN.IND);
    await picker.waitFor();
    await other.getByRole("textbox").focus();
    await row.getByRole("button", { name: "Close", exact: true }).evaluate((element) => element.click());
    await picker.waitFor({ state: "detached" });
    assert.equal(await focusTarget(ISIN.POW), "search");
    await clickAction(ISIN.IND);
    await picker.waitFor();
    await other.getByRole("textbox").focus();
    await row.getByRole("button", { name: "Close", exact: true }).evaluate((element) => {
      const other = document.activeElement;
      element.click();
      if (other instanceof HTMLElement) other.blur();
    });
    await picker.waitFor({ state: "detached" });
    assert.equal(await focusTarget(ISIN.IND), "BODY");
  }
});

test("browser listings: a slow Change check never steals focus from another open card", { skip }, async () => {
  for (const refusal of [false, true]) {
    await reset();
    await h((isin) => window.harness.seedSettingsListings([
      { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD" },
      { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD" },
    ]), ISIN);
    await waitAction(ISIN.POW);
    await clickAction(ISIN.POW);
    const other = mappingRow(ISIN.POW).locator("[data-listing-card]");
    await other.waitFor();
      await waitAction(ISIN.IND);
    await h(() => window.harness.holdCalls("listAccounts", undefined, "slow change"));
    await keyboardAction(ISIN.IND);
    await frame.waitForFunction(() => window.harness.heldCalls("slow change") === 1);
    const checking = mappingRow(ISIN.IND).getByRole("status");
    await checking.waitFor();
    assert.equal(await focusTarget(ISIN.IND), "checking");
    await other.getByRole("textbox").focus();
    assert.equal(await focusTarget(ISIN.POW), "search");
    await h((refusal) => {
      if (refusal) window.harness.failNext("listAccounts");
      window.harness.releaseCalls("slow change");
    }, refusal);
    if (refusal) await mappingRow(ISIN.IND).getByText("A call to Wealthfolio failed (accounts.getAll).", { exact: true }).waitFor();
    else await mappingRow(ISIN.IND).locator("[data-listing-card]").waitFor();
    await frame.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
    assert.equal(await focusTarget(ISIN.POW), "search", refusal ? "refusal" : "success");
  }
});

for (const [action, refusal] of [["Change", false], ["Change", true], ["Fix", false], ["Fix", true]]) test(`browser listings: a slow ${action} ${refusal ? "refusal" : "success"} leaves focus on the body after the user moves elsewhere`, { skip }, async () => {
  await reset();
  await h(({ isin, action }) => window.harness.seedSettingsListings([
    { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD", locked: action === "Fix" },
    { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD" },
  ]), { isin: ISIN, action });
  await waitAction(ISIN.POW);
  await clickAction(ISIN.POW);
  const other = mappingRow(ISIN.POW).locator("[data-listing-card]");
  await other.waitFor();
  await waitAction(ISIN.IND, action);
  await h(() => window.harness.holdCalls("listAccounts", undefined, "left the row"));
  await keyboardAction(ISIN.IND, action);
  await frame.waitForFunction(() => window.harness.heldCalls("left the row") === 1);
  await mappingRow(ISIN.IND).getByRole("status").waitFor();
  assert.equal(await focusTarget(ISIN.IND), "checking");
  await other.getByRole("textbox").focus();
  assert.equal(await focusTarget(ISIN.POW), "search");
  await other.getByRole("textbox").evaluate((element) => element.blur());
  assert.equal(await focusTarget(ISIN.IND), "BODY");
  await h((refusal) => {
    if (refusal) window.harness.failNext("listAccounts");
    window.harness.releaseCalls("left the row");
  }, refusal);
  if (refusal) await mappingRow(ISIN.IND).getByText("A call to Wealthfolio failed (accounts.getAll).", { exact: true }).waitFor();
  else await mappingRow(ISIN.IND).locator("[data-listing-card]").waitFor();
  assert.equal(await focusTarget(ISIN.IND), "BODY");
});

for (const [action, refusal] of [["Change", false], ["Change", true], ["Fix", false], ["Fix", true]]) test(`browser listings: a slow ${action} ${refusal ? "refusal" : "success"} leaves focus in the host page`, { skip }, async () => {
  await reset();
  await h(({ isin, action }) => window.harness.seedSettingsListings([
    { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD", locked: action === "Fix" },
    { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD" },
  ]), { isin: ISIN, action });
  await waitAction(ISIN.IND, action);
  await h(() => window.harness.holdCalls("listAccounts", undefined, "host focus"));
  await keyboardAction(ISIN.IND, action);
  await frame.waitForFunction(() => window.harness.heldCalls("host focus") === 1);
  await mappingRow(ISIN.IND).getByRole("status").waitFor();
  assert.equal(await focusTarget(ISIN.IND), "checking");
  // Wealthfolio's own page, outside the add-on's frame, takes focus while the check is held.
  await tab.evaluate(() => {
    const input = document.createElement("input");
    input.id = "host-input";
    document.body.prepend(input);
    input.focus();
  });
  try {
    assert.equal(await tab.evaluate(() => document.activeElement?.id), "host-input");
    await h((refusal) => {
      if (refusal) window.harness.failNext("listAccounts");
      window.harness.releaseCalls("host focus");
    }, refusal);
    if (refusal) await mappingRow(ISIN.IND).getByText("A call to Wealthfolio failed (accounts.getAll).", { exact: true }).waitFor();
    else await mappingRow(ISIN.IND).locator("[data-listing-card]").waitFor();
      assert.equal(await tab.evaluate(() => document.activeElement?.id), "host-input");
  } finally {
    await tab.evaluate(() => document.getElementById("host-input")?.remove());
  }
});

for (const [refusal, then] of [[false, "icon"], [true, "icon"], [false, "body"], [true, "body"]]) test(`browser listings: moving to the row's own status icon ends its focus request (${refusal ? "refusal" : "success"}, focus then on ${then})`, { skip }, async () => {
  await reset();
  await h((isin) => window.harness.seedSettingsListings([
    { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD" },
  ]), ISIN);
  await waitAction(ISIN.IND);
  await h(() => window.harness.holdCalls("listAccounts", undefined, "status icon"));
  await keyboardAction(ISIN.IND);
  await frame.waitForFunction(() => window.harness.heldCalls("status icon") === 1);
  await mappingRow(ISIN.IND).getByRole("status").waitFor();
  // Moving to another control, even in the same row, is the user moving on; its tooltip stays open.
  assert.equal(await focusTarget(ISIN.IND), "checking");
  // A real Shift+Tab from the focused checking status; the row's icon comes before it.
  await tab.keyboard.press("Shift+Tab");
  const icon = pencil(ISIN.IND);
  await frame.waitForFunction((isin) => document.activeElement?.matches(`[data-mapping="${isin}"] [data-change-listing]`), ISIN.IND);
  if (then === "body") {
    // Then a click on plain text drops focus to the body; the ended request must stay ended.
    await frame.getByRole("heading", { name: "Settings", exact: true }).click();
    assert.equal(await focusTarget(ISIN.IND), "BODY");
  }
  await h((refusal) => {
    if (refusal) window.harness.failNext("listAccounts");
    window.harness.releaseCalls("status icon");
  }, refusal);
  if (refusal) await mappingRow(ISIN.IND).getByText("A call to Wealthfolio failed (accounts.getAll).", { exact: true }).waitFor();
  else await mappingRow(ISIN.IND).locator("[data-listing-card]").waitFor();
  if (then === "icon") assert.equal(await icon.evaluate((element) => element === document.activeElement), true);
  else assert.equal(await focusTarget(ISIN.IND), "BODY");
});

/** The pencil is off: its tooltip says why, and pressing it calls nothing in Wealthfolio. */
async function assertPencilOff(isin, reason) {
  assert.equal(await actionEnabled(pencil(isin)), false);
  await frame.getByRole("heading", { name: "Settings", exact: true }).hover();
  await pencil(isin).hover();
  await frame.getByRole("tooltip").getByText(reason, { exact: true }).waitFor();
  const calls = await h(() => window.harness.calls().length);
  await pencil(isin).dispatchEvent("click");
  await sleep(100);
  assert.equal(await h(() => window.harness.calls().length), calls, reason);
}

for (const [refusal, by] of [[false, "click"], [false, "Enter"], [true, "Enter"]]) test(`browser listings: the pencil opens Change listing (${by}, ${refusal ? "refusal" : "success"})`, { skip }, async () => {
  await reset();
  await h((isin) => window.harness.seedSettingsListings([
    { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD" },
    { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD", locked: true },
  ]), ISIN);
  await waitAction(ISIN.IND);
  await h(() => window.harness.holdCalls("listAccounts", undefined, "pencil"));
  assert.equal(await actionEnabled(pencil(ISIN.IND)), true);
  if (by === "click") await pencil(ISIN.IND).click();
  else {
    await pencil(ISIN.IND).focus();
    await pencil(ISIN.IND).press(by);
  }
  await frame.waitForFunction(() => window.harness.heldCalls("pencil") === 1);
  await mappingRow(ISIN.IND).getByRole("status").waitFor();
  assert.equal(await focusTarget(ISIN.IND), "checking");
  await assertPencilOff(ISIN.IND, "Checking whether this listing can change…");
  await h((refusal) => {
    if (refusal) window.harness.failNext("listAccounts");
    window.harness.releaseCalls("pencil");
  }, refusal);
  if (refusal) await mappingRow(ISIN.IND).getByText("A call to Wealthfolio failed (accounts.getAll).", { exact: true }).waitFor();
  else {
    await mappingRow(ISIN.IND).locator("[data-listing-card]").waitFor();
    assert.equal(await focusTarget(ISIN.IND), "search");
    await assertPencilOff(ISIN.IND, "Close the open card before changing this listing.");
    assert.equal(await mappingRow(ISIN.IND).locator("[data-listing-card]").count(), 1);
    await mappingRow(ISIN.IND).getByRole("button", { name: "Close", exact: true }).click();
    await mappingRow(ISIN.IND).locator("[data-listing-card]").waitFor({ state: "detached" });
  }
  assert.equal(await focusTarget(ISIN.IND), "actions");
  assert.equal(await actionEnabled(pencil(ISIN.IND)), true);
  // A locked row's icon opens the same card, which starts with the steps it takes.
  assert.equal(await pencil(ISIN.POW).count(), 0);
  await mappingRow(ISIN.POW).getByRole("button", { name: "Imported, so locked" }).click();
  await mappingRow(ISIN.POW).getByText(/^If activities for .* are imported, changing its listing takes three steps:$/).waitFor();
  await mappingRow(ISIN.POW).locator("[data-listing-card]").getByRole("button", { name: "Continue", exact: true }).waitFor();
});

/** Runs `run` with the add-on's styles on, at the given window width, with a finger for a pointer if `touch`. */
async function withStyles(width, run, touch = false) {
  const viewport = tab.viewportSize();
  const media = await h(() => document.getElementById("visual").media);
  const emulation = await tab.context().newCDPSession(tab);
  const pointer = async (enabled) => {
    await emulation.send("Emulation.setTouchEmulationEnabled", { enabled });
    await frame.waitForFunction((coarse) => matchMedia("(pointer: coarse)").matches === coarse, enabled);
  };
  const failures = [];
  try {
    if (touch) await pointer(true);
    await h(() => { document.getElementById("visual").media = "all"; });
    await tab.setViewportSize({ width, height: 760 });
    await run();
  } catch (error) {
    failures.push(error);
  }
  // Each is put back even if another can't be. The first failure is the one reported: the test's own, if it had one.
  const mouse = touch ? pointer(false) : Promise.resolve();
  const restored = await Promise.allSettled([
    mouse,
    mouse.catch(() => {}).then(() => emulation.detach()),
    h((media) => { document.getElementById("visual").media = media; }, media),
    tab.setViewportSize(viewport),
  ]);
  failures.push(...restored.filter(({ status }) => status === "rejected").map(({ reason }) => reason));
  if (failures.length) throw failures[0];
}

for (const [width, touch] of [[1700, false], [700, false], [700, true]]) test(`browser listings: long names and price symbols wrap, so every column stays in view (${width} px${touch ? ", touch" : ""})`, { skip }, async () => {
  await reset();
  const long = "Example India Mutual Fund - Example India ETF Nifty 1D Rate Liquid Fund - Daily Payout Option";
  const [unbroken, code] = ["x".repeat(120), "EXAMPLEFUND".repeat(5)];
  await h(({ isin, long, unbroken, code }) => {
    window.harness.seedSettingsListings([
      { isin: isin.IND, symbol: "EXINDUSTRIES", exchangeMic: "XNSE", name: "Example Hospitals Enterprise Limited" },
      { isin: isin.ETF, symbol: "EXLIQUID", exchangeMic: "XNSE", name: long, locked: true },
      { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: unbroken },
    ]);
    window.harness.editAssetForSettings(window.harness.mapping(isin.ETF).assetId, long, {
      preferred_provider: "CUSTOM:etf-nav", overrides: { "CUSTOM:etf-nav": { type: "equity_symbol", symbol: code } },
    });
    window.harness.addAsset({ symbol: `EXLONG${"X".repeat(100)}`, name: long });
    window.harness.reload();
  }, { isin: ISIN, long, unbroken, code });
  const texts = {
    short: mappingRow(ISIN.IND).getByText("Example Hospitals Enterprise Limited", { exact: true }),
    long: mappingRow(ISIN.ETF).getByText(long, { exact: true }),
    unbroken: mappingRow(ISIN.POW).getByText(unbroken, { exact: true }),
    price: mappingRow(ISIN.ETF).getByText(new RegExp(`^Price symbol ${code} · `)),
  };
  for (const text of Object.values(texts)) await text.waitFor();
  await waitAction(ISIN.IND);
  const region = frame.getByRole("region", { name: "Confirmed listings", exact: true });
  const assertInView = async (what) => {
    const layout = await region.evaluate((region) => {
      const right = region.getBoundingClientRect().right;
      return {
        overflow: region.scrollWidth - region.clientWidth,
        outside: [...region.querySelectorAll("th, tr[data-mapping] > td, button, input, [data-listing-card]")]
          .filter((item) => item.getClientRects().length && item.getBoundingClientRect().right > right + 1).map((item) => item.getAttribute("aria-label") ?? item.textContent),
      };
    });
    assert.deepEqual([layout.overflow, layout.outside], [0, []], `${what}: ${JSON.stringify(layout)}`);
  };
  /** Each text's lines, and whether all of it shows. */
  const lines = async () => Object.fromEntries(await Promise.all(Object.entries(texts).map(async ([key, text]) => [key, await text.evaluate((span) => {
    const range = document.createRange();
    range.selectNodeContents(span);
    const cell = span.closest("td").getBoundingClientRect();
    const rects = [...range.getClientRects()];
    return {
      lines: new Set(rects.map(({ top }) => Math.round(top))).size,
      whole: getComputedStyle(span).overflow === "visible" && rects.every((r) => r.left >= cell.left && r.right <= cell.right + 1 && r.bottom <= cell.bottom + 1),
    };
  })])));
  await withStyles(width, async () => {
    await assertInView("closed");
    const shown = await lines();
    assert.ok(Object.values(shown).every(({ whole }) => whole), JSON.stringify(shown));
    // In a full-width window the short name keeps its one line.
    if (width === 1700) assert.equal(shown.short.lines, 1);
    for (const key of ["long", "unbroken", "price"]) assert.ok(shown[key].lines > 1, `${key}: ${JSON.stringify(shown)}`);
    await pencil(ISIN.IND).click();
    const card = mappingRow(ISIN.IND).locator("[data-listing-card]");
    await card.waitFor();
    await card.getByRole("search").getByRole("textbox").fill("EXLONG");
    await card.getByRole("search").getByRole("button").click();
    // Its symbol is too long to be a listing, so the result is folded away.
    await card.getByText("Show 1 other result", { exact: true }).click({ timeout: 5_000 });
    await card.getByText(long, { exact: true }).waitFor({ timeout: 5_000 });
    await assertInView("a card with a long symbol and name in a result");
  }, touch);
});

test("browser listings: a click on the detail row's padding keeps its focus request", { skip }, async () => {
  await reset();
  await h((isin) => window.harness.seedSettingsListings([
    { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD" },
  ]), ISIN);
  await waitAction(ISIN.IND);
  await h(() => window.harness.holdCalls("listAccounts", undefined, "detail click"));
  await keyboardAction(ISIN.IND);
  await frame.waitForFunction(() => window.harness.heldCalls("detail click") === 1);
  await mappingRow(ISIN.IND).getByRole("status").waitFor();
  await frame.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  // The cell's bottom-right padding is no control; the table around it is focusable as a fallback.
  const cell = frame.locator(`[data-mapping-detail="${ISIN.IND}"] > td`);
  const box = await cell.boundingBox();
  await cell.click({ position: { x: box.width - 3, y: box.height - 3 } });
  assert.equal(await cell.evaluate((td) => td === document.activeElement), true);
  await h(() => window.harness.releaseCalls("detail click"));
  await mappingRow(ISIN.IND).locator("[data-listing-card]").waitFor();
  assert.equal(await focusTarget(ISIN.IND), "search");
});

test("browser listings: a slow Fix check ends its focus request before a later preview", { skip }, async () => {
  await reset();
  await h((isin) => {
    window.harness.seedSettingsListings([
      { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD", locked: true },
      { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD" },
    ]);
    window.harness.addAsset({ symbol: "EXFIXNEW" });
  }, ISIN);
  await waitAction(ISIN.POW);
  await clickAction(ISIN.POW);
  const other = mappingRow(ISIN.POW).locator("[data-listing-card]");
  await other.waitFor();
  await waitAction(ISIN.IND, "Fix");
  await h(() => window.harness.holdCalls("listAccounts", undefined, "abandoned fix check"));
  await keyboardAction(ISIN.IND, "Fix");
  await frame.waitForFunction(() => window.harness.heldCalls("abandoned fix check") === 1);
  const checking = mappingRow(ISIN.IND).getByRole("status");
  await checking.waitFor();
  assert.equal(await focusTarget(ISIN.IND), "checking");
  await other.getByRole("textbox").focus();
  await h(() => window.harness.releaseCalls("abandoned fix check"));
  const picker = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await picker.waitFor();
  assert.equal(await focusTarget(ISIN.POW), "search");

  await picker.getByRole("textbox").fill("EXFIXNEW");
  await picker.getByRole("button", { name: "Search", exact: true }).click();
  await picker.getByRole("radio", { name: /\bEXFIXNEW\b/ }).check();
  await h(() => window.harness.holdCalls("listAccounts", undefined, "abandoned fix preview"));
  await picker.getByRole("button", { name: "Continue", exact: true }).click();
  await frame.waitForFunction(() => window.harness.heldCalls("abandoned fix preview") === 1);
  await other.getByRole("textbox").focus();
  assert.equal(await focusTarget(ISIN.POW), "search");
  // Body would own focus again; the earlier move must still have ended the request.
  await other.getByRole("textbox").evaluate((element) => element.blur());
  assert.equal(await focusTarget(ISIN.POW), "BODY");
  await h(() => window.harness.releaseCalls("abandoned fix preview"));
  await mappingRow(ISIN.IND).getByRole("alertdialog", { name: "Change listing" }).waitFor();
  assert.equal(await focusTarget(ISIN.IND), "BODY");
});

test("browser listings: a slow Fix preview never steals focus from another open card", { skip }, async () => {
  await reset();
  await h((isin) => {
    window.harness.seedSettingsListings([
      { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD", locked: true },
      { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD" },
    ]);
    window.harness.addAsset({ symbol: "EXFIXNEW" });
  }, ISIN);
  await waitAction(ISIN.POW);
  await clickAction(ISIN.POW);
  const other = mappingRow(ISIN.POW).locator("[data-listing-card]");
  await other.waitFor();
  await waitAction(ISIN.IND, "Fix");
  await clickAction(ISIN.IND, "Fix");
  const picker = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await picker.getByRole("textbox").fill("EXFIXNEW");
  await picker.getByRole("button", { name: "Search", exact: true }).click();
  await picker.getByRole("radio", { name: /\bEXFIXNEW\b/ }).check();
  await h(() => window.harness.holdCalls("listAccounts", undefined, "slow preview"));
  await picker.getByRole("button", { name: "Continue", exact: true }).click();
  await frame.waitForFunction(() => window.harness.heldCalls("slow preview") === 1);
  await other.getByRole("textbox").focus();
  await h(() => window.harness.releaseCalls("slow preview"));
  await mappingRow(ISIN.IND).getByRole("alertdialog", { name: "Change listing" }).waitFor();
  assert.equal(await focusTarget(ISIN.POW), "search");
});

test("browser listings: Close skips a control that's off", { skip }, async () => {
  await reset();
  const extra = "INE000W01016";
  const plain = "INE000V01018";
  await h(({ extra, plain }) => window.harness.seedSettingsListings([
    { isin: extra, symbol: "EXTEX", exchangeMic: "XNSE", name: "EXAMPLE TEXTILES LTD", recorded: true },
    { isin: plain, symbol: "EXVAR", exchangeMic: "XNSE", name: "EXAMPLE VARNISH LTD" },
  ]), { extra, plain });
  await mappingTicker(extra).waitFor();
  await imports("s01-inception", "s01");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  const cardOf = (isin) => mappingRow(isin).locator("[data-listing-card]");
  const open = async (isin) => {
    await waitAction(isin);
    await clickAction(isin);
    await cardOf(isin).waitFor();
  };
  const close = async (isin) => {
    await mappingRow(isin).getByRole("button", { name: "Close", exact: true }).click();
    await cardOf(isin).waitFor({ state: "detached" });
    return focusTarget(isin);
  };
  await open(extra);
  assert.equal(await close(extra), "actions");
  // Statuses being read: the row still shows its pencil (its asset alone would make it look locked), off, and Close goes to the table.
  await open(extra);
  await h(() => window.harness.holdCalls("listAccounts", undefined, "statuses"));
  await button("Refresh").click();
  await frame.waitForFunction(() => window.harness.heldCalls("statuses") > 0);
  assert.equal(await pencil(extra).count(), 1);
  assert.equal(await mappingRow(ISIN.IND).getByRole("button", { name: "Imported, so locked" }).count(), 1);
  assert.equal(await actionEnabled(lock(ISIN.IND)), false);
  assert.equal(await close(extra), "table");
  await h(() => window.harness.releaseCalls("statuses"));
  await waitAction(extra);
  assert.equal(await focusTarget(extra), "table", "nothing took the focus when the statuses came");
  // Another tab leaves an import unfinished: the pencil is off, so Close goes to the table.
  await open(plain);
  await h((id) => window.harness.stageNextImport(id), await accountOf());
  await button("Refresh").click();
  await settingsBlock().waitFor();
  assert.equal(await close(plain), "table");
  assert.equal(await actionEnabled(pencil(plain)), false);
});

test("browser listings: tooltip descriptions exist only while open and the price notice is read once", { skip }, async () => {
  await reset();
  await h((isin) => {
    window.harness.seedSettingsListings([{ isin, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD", locked: true }]);
    window.harness.editAssetForSettings(window.harness.mapping(isin).assetId, "EXAMPLE INDUSTRIES LTD", {
      preferred_provider: "YAHOO", overrides: { YAHOO: { type: "invalid", symbol: "EXIND-PRICES.NS" } },
    });
    window.harness.reload();
  }, ISIN.IND);
  const row = mappingRow(ISIN.IND);
  await row.getByText("Price symbol EXIND-PRICES.NS · Yahoo", { exact: true }).waitFor();
  const status = row.getByRole("button", { name: "Imported, so locked" });
  const notice = row.getByRole("button", { name: "Symbol mapping notice" });
  const statusId = `listing-status-${ISIN.IND}`;
  const priceId = `listing-price-${ISIN.IND}`;
  assert.equal(await status.getAttribute("aria-describedby"), null);
  assert.equal(await frame.locator(`[id="${statusId}"]`).count(), 0);
  assert.equal(await notice.getAttribute("aria-describedby"), null);
  assert.equal(await frame.locator(`[id="${priceId}"]`).count(), 0);

  await status.hover();
  const tooltip = frame.getByRole("tooltip");
  await tooltip.getByText("It has imported activities, so changing it takes steps", { exact: true }).waitFor();
  assert.equal(await status.getAttribute("aria-describedby"), statusId);
  assert.equal(await frame.locator(`[id="${statusId}"]`).textContent(), "Change listingIt has imported activities, so changing it takes steps");
  await frame.getByRole("columnheader", { name: "Ticker" }).hover();
  await frame.locator(`[id="${statusId}"]`).waitFor({ state: "detached" });
  assert.equal(await status.getAttribute("aria-describedby"), null);

  await notice.hover();
  await tooltip.getByText("Save the symbol mappings again in Market data so Wealthfolio can use them.", { exact: true }).waitFor();
  assert.equal(await notice.getAttribute("aria-label"), "Symbol mapping notice");
  assert.equal(await notice.getAttribute("aria-describedby"), priceId);
  assert.equal(await frame.locator(`[id="${priceId}"]`).textContent(), "Save the symbol mappings again in Market data so Wealthfolio can use them.");
  await frame.getByRole("columnheader", { name: "Ticker" }).hover();
  await frame.locator(`[id="${priceId}"]`).waitFor({ state: "detached" });
  assert.equal(await notice.getAttribute("aria-describedby"), null);
});

test("browser listings: every Settings column sorts, off restores ticker order, and the table scrolls at narrow widths", { skip }, async () => {
  await reset();
  await h((isin) => window.harness.seedSettingsListings([
    { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE ZETA" },
    { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE ALPHA", locked: true },
    { isin: isin.ETF, symbol: "EXETF", exchangeMic: "XBOM", name: "EXAMPLE MIDDLE" },
  ]), ISIN);
  const table = frame.getByRole("table", { name: "Confirmed listings" });
  await table.getByRole("cell", { name: "EXAMPLE ZETA" }).waitFor();
  const header = (name) => table.getByRole("columnheader", { name, exact: true });
  const order = () => table.getByRole("rowheader").allTextContents();
  assert.equal(await header("Ticker").getAttribute("aria-sort"), "ascending");
  assert.deepEqual(await order(), ["EXETF", "EXIND", "EXPOW"]);
  await header("Ticker").getByRole("button", { name: "Ticker", exact: true }).click();
  assert.equal(await header("Ticker").getAttribute("aria-sort"), "descending");
  assert.deepEqual(await order(), ["EXPOW", "EXIND", "EXETF"]);
  await header("Ticker").getByRole("button", { name: "Ticker", exact: true }).click();
  assert.equal(await header("Ticker").getAttribute("aria-sort"), null);
  assert.deepEqual(await order(), ["EXETF", "EXIND", "EXPOW"]);
  await header("ISIN").getByRole("button", { name: "ISIN", exact: true }).click();
  assert.equal(await header("ISIN").getAttribute("aria-sort"), "ascending");
  assert.equal(await header("Ticker").getAttribute("aria-sort"), null);
  assert.deepEqual(await order(), ["EXIND", "EXPOW", "EXETF"]);
  for (const [column, ascending, descending] of [
    ["Name", ["EXPOW", "EXETF", "EXIND"], ["EXIND", "EXETF", "EXPOW"]],
    ["Exchange", ["EXETF", "EXIND", "EXPOW"], ["EXIND", "EXPOW", "EXETF"]],
  ]) {
    await header(column).getByRole("button", { name: column, exact: true }).click();
    assert.equal(await header(column).getAttribute("aria-sort"), "ascending");
    assert.deepEqual(await order(), ascending, column);
    await header(column).getByRole("button", { name: column, exact: true }).click();
    assert.equal(await header(column).getAttribute("aria-sort"), "descending");
    assert.deepEqual(await order(), descending, column);
  }
  await header("Ticker").getByRole("button", { name: "Filter Ticker" }).click();
  await frame.getByRole("button", { name: "Sort by status ascending" }).click();
  assert.equal(await header("Ticker").count(), 0);
  assert.equal(await header("Status").getAttribute("aria-sort"), "ascending");
  assert.equal(await header("Status").getByRole("button", { name: "Status", exact: true }).textContent(), "Status ↑");
  assert.deepEqual(await order(), ["EXIND", "EXETF", "EXPOW"]);
  await header("Status").getByRole("button", { name: "Filter Ticker" }).click();
  await frame.getByRole("button", { name: "Sort by status descending" }).click();
  assert.equal(await header("Status").getAttribute("aria-sort"), "descending");
  assert.equal(await header("Status").getByRole("button", { name: "Status", exact: true }).textContent(), "Status ↓");
  assert.deepEqual(await order(), ["EXPOW", "EXIND", "EXETF"]);
  await header("Status").getByRole("button", { name: "Status", exact: true }).click();
  assert.equal(await header("Status").count(), 0);
  assert.equal(await header("Ticker").getAttribute("aria-sort"), null);
  assert.deepEqual(await order(), ["EXETF", "EXIND", "EXPOW"]);
  // The region itself scrolls (it takes the focus, so the arrow keys work), as far as its last column.
  await withStyles(260, async () => {
    const seen = () => frame.getByRole("region", { name: "Confirmed listings", exact: true }).evaluate((region) => {
      const edge = region.getBoundingClientRect().right + 1;
      const before = region.querySelector("tr[data-mapping] > :last-child").getBoundingClientRect().right <= edge;
      region.scrollLeft = region.scrollWidth;
      const after = region.querySelector("tr[data-mapping] > :last-child").getBoundingClientRect().right <= edge;
      return { before, after, scrolled: region.scrollLeft > 0, overflow: getComputedStyle(region).overflowX };
    });
    assert.deepEqual(await seen(), { before: false, after: true, scrolled: true, overflow: "auto" });
  });
});

test("browser listings: filters have search, counts, select all and clear; status, chips and refresh retain selections", { skip }, async () => {
  await reset();
  await h((isin) => {
    window.harness.addArchivedAccount("Example Archive");
    window.harness.seedSettingsListings([
      { isin: isin.IND, symbol: "INFY", exchangeMic: "XNSE", name: "Infosys Limited" },
      { isin: isin.POW, symbol: "HDFCBANK", exchangeMic: "XNSE", name: "HDFC Bank Limited", locked: true },
      { isin: isin.ETF, symbol: "RELIANCE", exchangeMic: "XBOM", name: "Reliance Industries Limited", recorded: true },
      { isin: "INE154A01025", symbol: "ITC", exchangeMic: "XNSE", name: "ITC Limited" },
    ]);
  }, ISIN);
  const table = frame.getByRole("table", { name: "Confirmed listings" });
  const settings = frame.getByRole("region", { name: "Settings" });
  await table.getByRole("rowheader", { name: "ITC" }).waitFor();
  await frame.locator(`[data-mapping="${ISIN.ETF}"][data-listing-status="archived"]`).waitFor();
  assert.equal(await table.locator("tbody").count(), 1);
  assert.equal(await table.getByRole("columnheader").count(), 4, "each row's one control is its icon");
  assert.equal(await settings.getByText("Imported, so locked", { exact: true }).count(), 1);
  assert.equal(await settings.getByText("Can change", { exact: true }).count(), 1);
  assert.equal(await settings.getByText("Check archived accounts", { exact: true }).count(), 1);
  assert.equal(await table.getByRole("button", { name: "Filter Name" }).count(), 1);
  assert.equal(await table.getByRole("button", { name: "Filter ISIN" }).count(), 1);
  await mappingRow(ISIN.POW).getByRole("button", { name: "Imported, so locked" }).hover();
  await frame.getByRole("tooltip").getByText("It has imported activities, so changing it takes steps", { exact: true }).waitFor();
  await table.getByRole("columnheader", { name: "Ticker" }).hover();
  await mappingRow(ISIN.ETF).getByRole("button", { name: "Check archived accounts" }).hover();
  await frame.getByRole("tooltip").getByText(/There are archived accounts that may hold PMS trades/).waitFor();
  await table.getByRole("columnheader", { name: "Ticker" }).hover();

  // Every row has one control; a locked or archived one opens the same card, with the steps it takes.
  assert.equal(await lock(ISIN.POW).getAttribute("aria-label"), `Change listing for ${ISIN.POW}. Imported, so locked`);
  await oneControl(ISIN.ETF, `Change listing for ${ISIN.ETF}. Check archived accounts`);
  for (const isin of [ISIN.POW, ISIN.ETF]) assert.equal(await actionEnabled(lock(isin)), true);
  await assertChange(ISIN.IND);

  const exchange = table.getByRole("button", { name: "Filter Exchange" });
  await exchange.click();
  const menu = frame.getByRole("dialog", { name: "Filter Exchange" });
  const countDescription = (option) => option.evaluate((element) => {
    const target = document.getElementById(element.getAttribute("aria-describedby"));
    return { label: target.getAttribute("aria-label"), visible: target.querySelector('[aria-hidden="true"]').textContent, description: target.querySelector(".sr-only").textContent };
  });
  assert.equal(await menu.getByRole("button", { name: "Sort ascending" }).isVisible(), true);
  assert.equal(await menu.getByRole("button", { name: "Sort descending" }).isVisible(), true);
  assert.equal(await menu.getByRole("checkbox", { name: "Select all" }).isChecked(), true);
  assert.equal(await menu.getByRole("checkbox", { name: "NSE" }).isChecked(), true);
  assert.deepEqual(await countDescription(menu.getByRole("checkbox", { name: "NSE" })), { label: null, visible: "3", description: "3 listings" });
  assert.deepEqual(await countDescription(menu.getByRole("checkbox", { name: "BSE" })), { label: null, visible: "1", description: "1 listing" });
  assert.equal(await menu.getByText("3", { exact: true }).count(), 1);
  assert.equal(await menu.getByText("1", { exact: true }).count(), 1);
  await menu.getByRole("textbox", { name: "Search" }).fill("bs");
  assert.equal(await menu.getByRole("checkbox", { name: "NSE" }).count(), 0);
  assert.equal(await menu.getByRole("checkbox", { name: "BSE" }).count(), 1);
  await menu.getByRole("checkbox", { name: "Select all" }).uncheck();
  await settings.getByText("Exchange: NSE", { exact: true }).waitFor();
  await menu.getByText("Select all", { exact: true }).click();
  assert.equal(await menu.getByRole("checkbox", { name: "Select all" }).isChecked(), true);
  assert.equal(await settings.getByText("Exchange: NSE", { exact: true }).count(), 0);
  await menu.getByRole("textbox").fill("");
  await menu.getByRole("checkbox", { name: "NSE" }).uncheck();
  await settings.getByText("Exchange: BSE", { exact: true }).waitFor();
  assert.equal(await exchange.getAttribute("aria-pressed"), "true");
  assert.equal(await settings.getByText("1 of 4 listings", { exact: true }).isVisible(), true);
  assert.deepEqual(await table.getByRole("rowheader").allTextContents(), ["RELIANCE"]);
  assert.equal(await frame.locator(`[data-mapping="${ISIN.IND}"]`).getAttribute("hidden"), "");
  await exchange.click();

  const ticker = table.getByRole("button", { name: "Filter Ticker" });
  await ticker.click();
  const tickerMenu = frame.getByRole("dialog", { name: "Filter Ticker" });
  assert.equal(await tickerMenu.getByRole("checkbox", { name: "Imported, so locked" }).isChecked(), true);
  assert.equal(await tickerMenu.getByRole("checkbox", { name: "Can change" }).isChecked(), true);
  assert.equal(await tickerMenu.getByRole("checkbox", { name: "Check archived accounts" }).isChecked(), true);
  assert.equal(await tickerMenu.getByText("2", { exact: true }).count(), 1);
  await tickerMenu.getByRole("textbox").fill("inf");
  assert.equal(await tickerMenu.getByRole("checkbox", { name: "INFY" }).count(), 1);
  assert.equal(await tickerMenu.getByRole("checkbox", { name: "ITC" }).count(), 0);
  await tickerMenu.getByRole("textbox").fill("");
  await tickerMenu.getByRole("checkbox", { name: "Select all" }).uncheck();
  await settings.getByText("Ticker: 0 selected", { exact: true }).waitFor();
  await table.getByText("No listings match the filters.", { exact: true }).waitFor();
  await tickerMenu.getByRole("button", { name: "Clear filter" }).click();
  assert.equal(await settings.getByText("Ticker: 0 selected", { exact: true }).count(), 0);
  assert.equal(await settings.getByText("1 of 4 listings", { exact: true }).isVisible(), true);

  await settings.getByRole("button", { name: "Remove Exchange filter" }).click();
  await ticker.click();
  await tickerMenu.getByRole("checkbox", { name: "Imported, so locked" }).uncheck();
  await tickerMenu.getByRole("checkbox", { name: "Check archived accounts" }).uncheck();
  await settings.getByText("Status: Can change", { exact: true }).waitFor();
  assert.deepEqual(await table.getByRole("rowheader").allTextContents(), ["INFY", "ITC"]);
  assert.equal(await settings.getByText("2 of 4 listings", { exact: true }).isVisible(), true);
  await ticker.click();
  await settings.getByRole("button", { name: "Clear all filters" }).click();
  assert.equal(await settings.getByText("4 of 4 listings", { exact: true }).count(), 0);

  await table.getByRole("button", { name: "Name", exact: true }).click();
  await table.getByRole("button", { name: "Name", exact: true }).click();
  await exchange.click();
  await menu.getByRole("checkbox", { name: "NSE" }).uncheck();
  await exchange.click();
  await settings.getByRole("button", { name: "Refresh", exact: true }).click();
  await settings.getByText("Exchange: BSE", { exact: true }).waitFor();
  assert.equal(await table.getByRole("columnheader", { name: "Name" }).getAttribute("aria-sort"), "descending");
  await h((isin) => window.harness.removeSettingsListing(isin), ISIN.ETF);
  await settings.getByRole("button", { name: "Refresh", exact: true }).click();
  await settings.getByText("0 of 3 listings", { exact: true }).waitFor();
  assert.equal(await settings.getByText("Exchange: BSE", { exact: true }).isVisible(), true);
  await table.getByText("No listings match the filters.", { exact: true }).waitFor();
  await exchange.click();
  assert.equal(await menu.getByRole("checkbox", { name: "BSE" }).isChecked(), true);
  assert.deepEqual(await countDescription(menu.getByRole("checkbox", { name: "BSE" })), { label: null, visible: "0", description: "0 listings" });
  assert.equal(await menu.getByText("0", { exact: true }).isVisible(), true);
  assert.equal(await menu.getByRole("checkbox", { name: "NSE" }).isChecked(), false);
  assert.equal(await menu.getByRole("checkbox", { name: "Select all" }).getAttribute("aria-checked"), "mixed");
  await menu.getByText("NSE", { exact: true }).click();
  assert.equal(await menu.getByRole("checkbox", { name: "BSE" }).isChecked({ timeout: 4_000 }), true);
  assert.equal(await menu.getByText("0", { exact: true }).isVisible(), true);
  assert.equal(await settings.getByText("Exchange: 2 selected", { exact: true }).isVisible(), true);
  assert.equal(await menu.getByRole("checkbox", { name: "Select all" }).isChecked(), true);
  await menu.getByText("NSE", { exact: true }).click();
  assert.equal(await menu.getByRole("checkbox", { name: "BSE" }).isChecked(), true);
  assert.equal(await settings.getByText("Exchange: BSE", { exact: true }).isVisible(), true);
  assert.equal(await menu.getByRole("checkbox", { name: "Select all" }).getAttribute("aria-checked"), "mixed");
  await menu.getByText("Select all", { exact: true }).click();
  assert.equal(await menu.getByRole("checkbox", { name: "BSE" }).isChecked(), true);
  assert.equal(await settings.getByText("Exchange: 2 selected", { exact: true }).isVisible(), true);
  assert.equal(await menu.getByRole("checkbox", { name: "Select all" }).isChecked(), true);
  assert.equal(await menu.getByRole("checkbox", { name: "Select all" }).getAttribute("aria-checked"), "true");
  await menu.getByRole("checkbox", { name: "Select all" }).uncheck();
  assert.equal(await menu.getByRole("checkbox", { name: "NSE" }).isChecked(), false);
  assert.equal(await menu.getByRole("checkbox", { name: "Select all" }).isChecked(), false);
  assert.equal(await settings.getByText("Exchange: 0 selected", { exact: true }).isVisible(), true);
  assert.equal(await menu.getByRole("checkbox", { name: "BSE" }).count(), 0);
  await exchange.click();
  await settings.getByRole("button", { name: "Clear all filters" }).click();
  assert.equal(await table.getByRole("rowheader").count(), 3);
  assert.equal(await table.getByRole("columnheader", { name: "Name" }).getAttribute("aria-sort"), "descending");

  await settings.getByRole("button", { name: "About Refresh" }).click();
  const about = frame.getByRole("dialog", { name: "About Refresh" });
  await about.getByText("Reloads Settings from Wealthfolio: your accounts, the saved listings, and whether each has imported activities.", { exact: true }).waitFor();
  assert.equal(await about.getByText("Press it after deleting activities or editing Market data in Wealthfolio.", { exact: true }).isVisible(), true);
  await settings.getByRole("button", { name: "About Refresh" }).click();
});

test("browser listings: a failed refresh hides the filter count but keeps the filter for retry", { skip }, async () => {
  await reset();
  await h((isin) => window.harness.seedSettingsListings([
    { isin: isin.IND, symbol: "INFY", exchangeMic: "XNSE", name: "Infosys Limited" },
    { isin: isin.POW, symbol: "ITC", exchangeMic: "XNSE", name: "ITC Limited" },
  ]), ISIN);
  const settings = frame.getByRole("region", { name: "Settings" });
  const table = settings.getByRole("table", { name: "Confirmed listings" });
  await table.getByRole("rowheader", { name: "ITC" }).waitFor();
  await frame.waitForFunction(() => !document.querySelector('section[aria-label="Settings"]')?.hasAttribute("data-settings-scanning"));
  const filter = table.getByRole("button", { name: "Filter Name" });
  await filter.click();
  const menu = frame.getByRole("dialog", { name: "Filter Name" });
  await menu.getByRole("checkbox", { name: "ITC Limited" }).uncheck();
  await filter.click();
  await settings.getByText("1 of 2 listings", { exact: true }).waitFor();
  await h(() => window.harness.failListingsIndex());
  await settings.getByRole("button", { name: "Refresh", exact: true }).click();
  await settings.getByText("Couldn't read the confirmed listings.", { exact: true }).waitFor();
  assert.equal(await settings.getAttribute("aria-busy"), "false");
  assert.equal(await settings.getAttribute("data-settings-scanning"), null);
  assert.equal(await settings.getByText(/of 2 listings/).count(), 0);
  assert.equal(await table.isVisible(), false);
  assert.equal(await settings.getByText("Name: Infosys Limited", { exact: true }).isVisible(), true);
  assert.equal(await settings.getByRole("button", { name: "Remove Name filter" }).isEnabled(), true);
  assert.equal(await settings.getByRole("button", { name: "Clear all filters" }).isEnabled(), true);
  await h(() => window.harness.clearHooks());
  await settings.getByRole("button", { name: "Refresh", exact: true }).click();
  await settings.getByText("1 of 2 listings", { exact: true }).waitFor();
  assert.equal(await settings.getByText("Name: Infosys Limited", { exact: true }).isVisible(), true);
});

test("browser listings: an open card stays visible under filters and a filtered-out row keeps its state", { skip }, async () => {
  await reset();
  await h((isin) => window.harness.seedSettingsListings([
    { isin: isin.IND, symbol: "INFY", exchangeMic: "XNSE", name: "Infosys Limited" },
    { isin: isin.POW, symbol: "ITC", exchangeMic: "XNSE", name: "ITC Limited" },
    { isin: isin.ETF, symbol: "RELIANCE", exchangeMic: "XBOM", name: "Reliance Industries Limited" },
  ]), ISIN);
  const settings = frame.getByRole("region", { name: "Settings" });
  const table = settings.getByRole("table", { name: "Confirmed listings" });
  await table.getByRole("rowheader", { name: "RELIANCE" }).waitFor();
  await waitAction(ISIN.POW);
  await h(() => window.harness.failNext("listAccounts"));
  await changeListing(ISIN.POW);
  const failure = settings.getByText("A call to Wealthfolio failed (accounts.getAll).", { exact: false });
  await failure.waitFor();
  await changeListing(ISIN.IND);
  const picker = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await picker.getByRole("textbox").fill("EXALT");
  const exchange = table.getByRole("button", { name: "Filter Exchange" });
  await exchange.click();
  const menu = frame.getByRole("dialog", { name: "Filter Exchange" });
  await menu.getByRole("checkbox", { name: "NSE" }).uncheck();
  await exchange.click();
  assert.equal(await picker.isVisible(), true);
  assert.equal(await frame.locator(`[data-mapping="${ISIN.IND}"]`).isVisible(), true);
  assert.equal(await frame.locator(`[data-mapping="${ISIN.POW}"]`).getAttribute("hidden"), "");
  assert.equal(await failure.count(), 1);
  assert.equal(await settings.locator(`[data-mapping-notice="${ISIN.POW}"]`).getByRole("status").isVisible(), true);
  assert.equal(await settings.getByText("2 of 3 listings", { exact: true }).isVisible(), true);
  await settings.getByRole("button", { name: "Remove Exchange filter" }).click();
  assert.equal(await mappingRow(ISIN.POW).getByText("A call to Wealthfolio failed (accounts.getAll).", { exact: true }).isVisible(), true);
  assert.equal(await settings.locator(`[data-mapping-notice="${ISIN.POW}"]`).count(), 0);
  assert.equal(await picker.getByRole("textbox").inputValue(), "EXALT");
});

for (const action of ["Change", "Fix"]) test(`browser listings: an initial ${action} refusal stays visible outside a filtered row`, { skip }, async () => {
  await reset();
  if (action === "Change") await check(S01(), "filtered Change guard: first run");
  else await imports("s01-inception", "s01");
  await waitAction(ISIN.IND, action);
  await h(() => window.harness.holdCalls("listAccounts", undefined, "initial guard"));
  await clickAction(ISIN.IND, action);
  await frame.waitForFunction(() => window.harness.heldCalls("initial guard") === 1);
  await mappingRow(ISIN.IND).getByText("Checking whether this listing can change…", { exact: true }).waitFor();
  await onlyTicker("EXPOW", true);
  const settings = frame.getByRole("region", { name: "Settings" });
  const reason = "A call to Wealthfolio failed (accounts.getAll).";
  assert.equal(await frame.locator(`[data-mapping="${ISIN.IND}"]`).isVisible(), true);
  assert.equal(await focusTarget(ISIN.IND), "checking");
  await h(() => window.harness.failNext("listAccounts"));
  await h(() => window.harness.releaseCalls("initial guard"));
  const outside = settings.locator(`[data-mapping-notice="${ISIN.IND}"]`);
  await frame.waitForFunction((isin) => document.querySelector(`[data-mapping="${isin}"]`)?.hidden === true, ISIN.IND);
  assert.equal(await outside.getByRole("status").count(), 1);
  await outside.getByRole("status").getByText(reason, { exact: false }).waitFor({ timeout: 4_000 });
  assert.equal(await outside.getByRole("status").getAttribute("tabindex"), "-1");
  assert.equal(await focusTarget(ISIN.IND), "notice");
  assert.equal(await frame.locator(`[data-mapping="${ISIN.IND}"]`).getAttribute("hidden"), "");
  assert.equal(await frame.locator(`[data-mapping-detail="${ISIN.IND}"]`).getByText(reason, { exact: true }).count(), 0);
  assert.equal(await settings.getByText(reason, { exact: false }).count(), 1);
  const filter = settings.getByRole("button", { name: "Filter Ticker", exact: true });
  await filter.focus();
  await settings.getByRole("button", { name: "Remove Ticker filter" }).evaluate((element) => element.click());
  await mappingRow(ISIN.IND).getByText(reason, { exact: true }).waitFor();
  assert.equal(await filter.evaluate((element) => element === document.activeElement), true);
  assert.notEqual(await focusTarget(ISIN.IND), "actions");
  assert.equal(await outside.count(), 0);
  await onlyTicker("EXPOW");
  await outside.getByRole("status").getByText(reason, { exact: false }).waitFor();
  assert.notEqual(await focusTarget(ISIN.IND), "actions");
  await outside.getByRole("button", { name: "Dismiss" }).click();
  assert.equal(await settings.getByText(reason, { exact: false }).count(), 0);
});

test("browser listings: opening a refused change again clears why it was refused, at once and for good", { skip }, async () => {
  await reset();
  await imports("s01-inception", "s01");
  await waitAction(ISIN.IND, "Fix");
  await h(() => window.harness.failNext("listAccounts"));
  await clickAction(ISIN.IND, "Fix");
  const settings = frame.getByRole("region", { name: "Settings" });
  const refusal = settings.getByText("A call to Wealthfolio failed (accounts.getAll).", { exact: false });
  await refusal.waitFor();
  await h(() => window.harness.holdCalls("listAccounts", undefined, "again"));
  await clickAction(ISIN.IND, "Fix");
  await frame.waitForFunction(() => window.harness.heldCalls("again") > 0);
  assert.equal(await refusal.count(), 0);
  await h(() => window.harness.releaseCalls("again"));
  await mappingRow(ISIN.IND).locator("[data-listing-card]").waitFor();
  await onlyTicker("EXPOW");
  assert.equal(await refusal.count(), 0);
});

test("browser listings: Continue moves the focus into the guide, though it had left the card since", { skip }, async () => {
  await reset();
  await imports("s01-inception", "s01");
  await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
  await waitAction(ISIN.IND, "Fix");
  await clickAction(ISIN.IND, "Fix");
  const card = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await card.getByRole("textbox").fill("EXFIXNEW");
  await card.getByRole("button", { name: "Search", exact: true }).click();
  await card.getByRole("radio", { name: /\bEXFIXNEW\b/ }).check();
  await frame.getByRole("region", { name: "Settings" }).getByRole("button", { name: "About Refresh" }).focus();
  await card.getByRole("button", { name: "Continue", exact: true }).press("Enter");
  await mappingRow(ISIN.IND).getByRole("alertdialog", { name: "Change listing" }).waitFor();
  assert.equal(await focusTarget(ISIN.IND), "guide");
});

test("browser listings: closing a filtered card skips another row's notice above the table", { skip }, async () => {
  await reset();
  await h((isin) => window.harness.seedSettingsListings([
    { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD" },
    { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD" },
    { isin: isin.ETF, symbol: "EXETF", exchangeMic: "XNSE", name: "EXAMPLE ETF" },
  ]), ISIN);
  const settings = frame.getByRole("region", { name: "Settings" });
  // POW's initial check is refused; once POW is filtered out, its refusal shows above the table.
  await waitAction(ISIN.POW);
  await h(() => window.harness.failNext("listAccounts"));
  await changeListing(ISIN.POW);
  await mappingRow(ISIN.POW).getByText("A call to Wealthfolio failed (accounts.getAll).", { exact: true }).waitFor();
  await waitAction(ISIN.IND);
  await clickAction(ISIN.IND);
  const picker = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await picker.waitFor();
  await onlyTicker("EXETF");
  await settings.locator(`[data-mapping-refusal="${ISIN.POW}"] [data-row-notice]`).waitFor();
  assert.equal(await picker.isVisible(), true);
  await mappingRow(ISIN.IND).getByRole("button", { name: "Close", exact: true }).click();
  await frame.waitForFunction((isin) => document.querySelector(`[data-mapping="${isin}"]`)?.hidden === true, ISIN.IND);
  assert.equal(await focusTarget(ISIN.IND), "table");
});

for (const action of ["Change", "Fix"]) test(`browser listings: closing a filtered card focuses the table once (${action})`, { skip }, async () => {
  await reset();
  if (action === "Change") {
    await h((isin) => window.harness.seedSettingsListings([
      { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD" },
      { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD" },
    ]), ISIN);
  } else {
    const { accountId } = await imports("s01-inception", "s01");
    await waitAction(ISIN.IND, "Fix");
    await clickAction(ISIN.IND, "Fix");
    const initial = mappingRow(ISIN.IND).locator("[data-listing-card]");
    await initial.waitFor();
    await onlyTicker("EXPOW");
    assert.equal(await initial.isVisible(), true);
    await mappingRow(ISIN.IND).getByRole("button", { name: "Close", exact: true }).click();
    await frame.waitForFunction((isin) => document.querySelector(`[data-mapping="${isin}"]`)?.hidden === true, ISIN.IND);
    assert.equal(await focusTarget(ISIN.IND), "table");
    await frame.getByRole("button", { name: "Remove Ticker filter" }).evaluate((element) => element.click());
    await frame.waitForFunction((isin) => document.querySelector(`[data-mapping="${isin}"]`)?.hidden === false, ISIN.IND);
    await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
    const dialog = await repairDialog();
    await clearRepairActivities(dialog, accountId);
    await dialog.getByRole("button", { name: "Forget and switch listing" }).click();
    await mappingRow(ISIN.IND).getByRole("rowheader", { name: "EXFIXNEW" }).waitFor();
    await mappingRow(ISIN.IND).getByText("Listing switched.", { exact: true }).waitFor();
  }
  await waitAction(ISIN.IND);
  await clickAction(ISIN.IND);
  const picker = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await picker.waitFor();
  const oldNotice = mappingRow(ISIN.IND).getByText("Listing switched.", { exact: true });
  if (action === "Fix") assert.equal(await oldNotice.isVisible(), true);
  await onlyTicker("EXPOW");
  assert.equal(await picker.isVisible(), true);
  if (action === "Fix") {
    assert.equal(await oldNotice.isVisible(), true);
    assert.equal(await frame.locator(`[data-mapping-notice="${ISIN.IND}"]`).count(), 0);
  }
  await mappingRow(ISIN.IND).getByRole("button", { name: "Close", exact: true }).click();
  await frame.waitForFunction((isin) => document.querySelector(`[data-mapping="${isin}"]`)?.hidden === true, ISIN.IND);
  assert.equal(await focusTarget(ISIN.IND), "table");
  const settings = frame.getByRole("region", { name: "Settings" });
  if (action === "Fix") {
    await settings.locator(`[data-mapping-notice="${ISIN.IND}"]`).getByText(/Listing switched\./).waitFor();
    assert.equal(await focusTarget(ISIN.IND), "table");
  }
  await settings.getByRole("button", { name: "Remove Ticker filter" }).evaluate((element) => element.click());
  await frame.waitForFunction((isin) => document.querySelector(`[data-mapping="${isin}"]`)?.hidden === false, ISIN.IND);
  assert.equal(await focusTarget(ISIN.IND), "table");
  await settings.getByRole("button", { name: "Refresh", exact: true }).evaluate((element) => element.click());
  await frame.waitForFunction(() => !document.querySelector('section[aria-label="Settings"]')?.hasAttribute("data-settings-scanning"));
  assert.equal(await focusTarget(ISIN.IND), "table");
  await clickAction(ISIN.POW);
  await mappingRow(ISIN.POW).locator("[data-listing-card]").waitFor();
  assert.equal(await focusTarget(ISIN.POW), "search");
  assert.notEqual(await focusTarget(ISIN.IND), "actions");
});

test("browser listings: a locked row whose imports are gone by its check simply opens the change, without the steps", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  await waitAction(ISIN.IND, "Fix");
  await h(() => window.harness.holdCalls("listAccounts", undefined, "initial fix guard"));
  await clickAction(ISIN.IND, "Fix");
  await frame.waitForFunction(() => window.harness.heldCalls("initial fix guard") === 1);
  await onlyTicker("EXPOW");
  assert.equal(await frame.locator(`[data-mapping="${ISIN.IND}"]`).isVisible(), true, "a row being changed stays, whatever the filter");
  await h((id) => window.harness.deleteImportedRows(id), accountId);
  await h(() => window.harness.releaseCalls("initial fix guard"));
  const row = mappingRow(ISIN.IND);
  const card = row.locator("[data-listing-card]");
  await card.getByRole("button", { name: "Confirm this listing" }).waitFor();
  assert.equal(await row.getByText(/takes three steps/).count(), 0);
  await row.getByRole("button", { name: "Close", exact: true }).click();
  await card.waitFor({ state: "detached" });
  // An archived account may hold trades: the next check says so, and what it picks is reviewed.
  await frame.getByRole("region", { name: "Settings" }).getByRole("button", { name: "Remove Ticker filter" }).click();
  await h(() => window.harness.addArchivedAccount("Example Archive"));
  await clickAction(ISIN.IND, "Fix");
  await row.getByText(/^An archived account may hold trades for this listing\./).waitFor();
  await card.getByRole("button", { name: "Continue", exact: true }).waitFor();
});

for (const replacement of ["symbol", "exchange"]) test(`browser listings: a refusal survives a missing listing and clears when a different listing returns for its ISIN (${replacement})`, { skip }, async () => {
  await reset();
  await h((isin) => window.harness.seedSettingsListings([
    { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE INDUSTRIES LTD" },
    { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD" },
  ]), ISIN);
  await waitAction(ISIN.IND);
  await h(() => window.harness.failNext("listAccounts"));
  await changeListing(ISIN.IND);
  await onlyTicker("EXPOW");
  const settings = frame.getByRole("region", { name: "Settings" });
  const table = settings.getByRole("table", { name: "Confirmed listings" });
  const refresh = settings.getByRole("button", { name: "Refresh", exact: true });
  const outside = settings.locator(`[data-mapping-notice="${ISIN.IND}"]`);
  const row = table.locator(`[data-mapping="${ISIN.IND}"]`);
  const reason = "A call to Wealthfolio failed (accounts.getAll).";
  await outside.getByRole("status").getByText(reason, { exact: false }).waitFor();
  const assetId = await h(() => window.harness.addAsset({ symbol: "EXIND" }));

  for (const { symbol, exchangeMic, asset } of [
    { symbol: "EXIND", exchangeMic: "XNSE" },
    { symbol: "EXIND", exchangeMic: "XNSE", asset: assetId },
    { symbol: replacement === "symbol" ? "EXOTHER" : "EXIND", exchangeMic: replacement === "exchange" ? "XBOM" : "XNSE" },
  ]) {
    await h((isin) => window.harness.removeSettingsListing(isin), ISIN.IND);
    await refresh.click();
    await settings.getByText("1 of 1 listings", { exact: true }).waitFor();
    await row.waitFor({ state: "detached" });
    assert.equal(await outside.getByRole("status").getByText(reason, { exact: false }).isVisible(), true);
    await h(({ isin, symbol, exchangeMic, asset }) => window.harness.restoreSettingsListing(isin, symbol, exchangeMic, asset), { isin: ISIN.IND, symbol, exchangeMic, asset });
    await refresh.click();
    await row.waitFor({ state: "attached" });
    assert.equal(await row.locator("th").textContent(), symbol);
    assert.equal(await row.getByRole("cell", { name: exchangeMic === "XNSE" ? "NSE" : "BSE", exact: true, includeHidden: true }).textContent(), exchangeMic === "XNSE" ? "NSE" : "BSE");
    assert.equal((await h((isin) => window.harness.mapping(isin), ISIN.IND)).assetId, asset ?? null);
    if (symbol === "EXIND" && exchangeMic === "XNSE") assert.equal(await outside.getByRole("status").getByText(reason, { exact: false }).isVisible(), true);
  }
  assert.equal(await outside.count(), 0);
  await settings.getByRole("button", { name: "Remove Ticker filter" }).click();
  await row.getByRole("rowheader", { name: replacement === "symbol" ? "EXOTHER" : "EXIND" }).waitFor();
  assert.equal(await settings.getByText(reason, { exact: false }).count(), 0);
});

test("browser listings: a Change result stays visible when its new ticker no longer matches the filter", { skip }, async () => {
  await reset();
  await check(S01(), "filtered Change: first run");
  await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
  await onlyTicker("EXIND");
  await changeListing(ISIN.IND);
  const settings = frame.getByRole("region", { name: "Settings" });
  const card = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await card.getByRole("textbox").fill("EXFIXNEW");
  await card.getByRole("button", { name: "Search", exact: true }).click();
  await card.getByRole("radio", { name: /\bEXFIXNEW\b/ }).check();
  await card.getByRole("button", { name: "Confirm this listing" }).click();
  const outside = settings.locator(`[data-mapping-notice="${ISIN.IND}"]`);
  await outside.getByText(/Listing changed\./).waitFor();
  await settings.getByText("0 of 3 listings", { exact: true }).waitFor();
  assert.equal(await frame.locator(`[data-mapping="${ISIN.IND}"]`).getAttribute("hidden"), "");
  assert.equal(await frame.locator(`[data-mapping-detail="${ISIN.IND}"]`).getByText(/Listing changed\./).count(), 0);
  assert.equal(await settings.getByText(/Listing changed\./).count(), 1);
  await settings.getByRole("button", { name: "Remove Ticker filter" }).click();
  await frame.locator(`[data-mapping-detail="${ISIN.IND}"]`).getByText("Listing changed.", { exact: true }).waitFor();
  assert.equal(await outside.count(), 0);
  assert.equal(await settings.getByText(/Listing changed\./).count(), 1);
});

const startOverPanel = () => frame.getByRole("alertdialog", { name: "Start over", exact: true });
test("browser listings: visual panel in Chromium", { skip: skip || !process.env.PMS_SETTINGS_SHOTS }, async () => {
  const dir = process.env.PMS_SETTINGS_SHOTS;
  mkdirSync(dir, { recursive: true });
  await reset();
  await h((isin) => {
    window.harness.addArchivedAccount("Example Archive");
    window.harness.seedSettingsListings([
      { isin: "INE000A01012", symbol: "BAJAJ-AUTO", exchangeMic: "XNSE", name: "Bajaj Auto Limited" },
      { isin: isin.IND, symbol: "HDFCBANK", exchangeMic: "XNSE", name: "HDFC Bank Limited", locked: true },
      { isin: isin.ETF, symbol: "INFY", exchangeMic: "XNSE", name: "Infosys Limited", locked: true },
      { isin: "INE000B01010", symbol: "ITC", exchangeMic: "XNSE", name: "ITC Limited" },
      { isin: "INE000C01018", symbol: "RELIANCE", exchangeMic: "XNSE", name: "Reliance Industries Limited" },
      { isin: isin.POW, symbol: "TATAMOTORS", exchangeMic: "XBOM", name: "Tata Motors Limited", recorded: true },
      { isin: "INE000D01016", symbol: "EXONE", exchangeMic: "XNSE", name: "Example One Limited" },
      { isin: "INE000E01014", symbol: "EXTWO", exchangeMic: "XNSE", name: "Example Two Limited" },
    ]);
    window.harness.editAssetForSettings(window.harness.mapping(isin.ETF).assetId, "Infosys Limited", {
      preferred_provider: "YAHOO", overrides: { YAHOO: { type: "equity_symbol", symbol: "INFY.NS" } },
    });
  }, ISIN);
  const section = frame.locator('section[aria-label="Settings"]');
  const table = section.getByRole("table", { name: "Confirmed listings" });
  const region = section.getByRole("region", { name: "Confirmed listings" });
  await table.getByText("Price symbol INFY.NS · Yahoo", { exact: true }).waitFor();
  await frame.locator(`[data-mapping="${ISIN.POW}"][data-listing-status="archived"]`).waitFor();
  const viewport = tab.viewportSize();
  try {
    for (const width of [900, 320]) {
      await tab.setViewportSize({ width, height: 760 });
      for (const dark of [false, true]) {
        await h((dark) => document.documentElement.classList.toggle("dark", dark), dark);
        await region.evaluate((element) => { element.scrollLeft = 0; });
        const metrics = await table.evaluate((element) => ({
          bodies: element.tBodies.length,
          header: getComputedStyle(element.tHead).backgroundColor,
          heights: [...element.tBodies[0].rows].filter((row) => row.hasAttribute("data-mapping")).map((row) => row.getBoundingClientRect().height),
        }));
        assert.equal(metrics.bodies, 1);
        assert.notEqual(metrics.header, "rgba(0, 0, 0, 0)");
        if (width === 900) assert.ok(metrics.heights.every((height) => height <= 50), JSON.stringify(metrics));
        await section.screenshot({ path: `${dir}/settings-${width === 900 ? "normal" : "narrow"}-${dark ? "dark" : "light"}.png`, animations: "disabled" });
      }
    }
    await h(() => document.documentElement.classList.remove("dark"));
    await tab.setViewportSize({ width: 900, height: 760 });
    const exchange = table.getByRole("button", { name: "Filter Exchange" });
    await exchange.click();
    const exchangeMenu = frame.getByRole("dialog", { name: "Filter Exchange" });
    await exchangeMenu.getByRole("checkbox", { name: "NSE" }).uncheck();
    await exchange.click();
    await section.getByText("Exchange: BSE", { exact: true }).waitFor();
    await section.screenshot({ path: `${dir}/settings-chips-normal-light.png`, animations: "disabled" });
    await section.getByRole("button", { name: "Remove Exchange filter" }).click();
    await section.evaluate((element) => element.scrollIntoView({ block: "start" }));
    await table.getByRole("button", { name: "Filter Ticker" }).click();
    await frame.getByRole("dialog", { name: "Filter Ticker" }).waitFor();
    await tab.screenshot({ path: `${dir}/settings-filter-normal-light.png`, animations: "disabled" });
    await table.getByRole("button", { name: "Filter Ticker" }).click();
    await lock(ISIN.IND).click();
    await mappingRow(ISIN.IND).locator("[data-listing-card] fieldset").waitFor();
    // Imported, with an archived account about: both are said.
    assert.equal(await mappingRow(ISIN.IND).getByText(/^If activities for HDFCBANK are imported|^An archived account may hold trades/).count(), 2);
    await section.screenshot({ path: `${dir}/settings-change-normal-light.png`, animations: "disabled" });
    await mappingRow(ISIN.IND).getByRole("button", { name: "Close", exact: true }).click();
    await unfoldStartOver();
    await button("Start over…").click();
    await startOverPanel().getByRole("button", { name: "Check again" }).waitFor();
    await frame.locator("[data-start-over]").screenshot({ path: `${dir}/start-over-normal-light.png`, animations: "disabled" });
    await startOverPanel().getByRole("button", { name: "Close", exact: true }).click();
    await tab.setViewportSize({ width: 320, height: 760 });
    await h(() => document.documentElement.classList.add("dark"));
    await region.evaluate((element) => { element.scrollLeft = 0; });
    await table.getByRole("columnheader", { name: "Ticker" }).evaluate((element) => element.scrollIntoView({ block: "start" }));
    await table.getByRole("button", { name: "Filter Ticker" }).click();
    const filter = frame.getByRole("dialog", { name: "Filter Ticker" });
    await filter.waitFor();
    await tab.screenshot({ path: `${dir}/settings-filter-narrow-dark.png`, animations: "disabled" });
    const geometry = await filter.evaluate((element) => ({
      bounds: element.getBoundingClientRect().toJSON(), max: getComputedStyle(element).maxHeight, available: getComputedStyle(element).getPropertyValue("--available-height"),
      anchor: document.querySelector('[aria-label="Filter Ticker"]').getBoundingClientRect().toJSON(), scroll: window.scrollY,
      list: (() => { const list = element.querySelector("label").parentElement; return { height: list.clientHeight, row: list.querySelector("label").getBoundingClientRect().height, scroll: list.scrollHeight > list.clientHeight }; })(),
    }));
    const { bounds } = geometry;
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 320 && bounds.y >= 0 && bounds.y + bounds.height <= 760, JSON.stringify(geometry));
    assert.equal(geometry.list.scroll, true);
    assert.equal(geometry.list.height, geometry.list.row * 8);
    await table.getByRole("button", { name: "Filter Ticker" }).click();
    await tab.setViewportSize({ width: 320, height: 400 });
    await table.getByRole("button", { name: "Filter Ticker" }).click();
    await filter.waitFor();
    assert.equal(await filter.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      return element.scrollTop > 0 && getComputedStyle(element).overflowY === "auto";
    }), true);
    await filter.getByRole("button", { name: "Clear filter" }).scrollIntoViewIfNeeded();
    assert.equal(await filter.getByRole("button", { name: "Clear filter" }).isVisible(), true);
    await table.getByRole("button", { name: "Filter Ticker" }).click();
    await tab.setViewportSize({ width: 320, height: 760 });
    await section.getByRole("button", { name: "About Refresh" }).click();
    const about = frame.getByRole("dialog", { name: "About Refresh" });
    await about.getByText("Press it after deleting activities or editing Market data in Wealthfolio.", { exact: true }).waitFor();
    const popover = await about.boundingBox();
    assert.ok(popover.x >= 0 && popover.x + popover.width <= 320 && popover.y >= 0 && popover.y + popover.height <= 760, JSON.stringify(popover));
    await tab.screenshot({ path: `${dir}/settings-refresh-narrow-dark.png`, animations: "disabled" });
    await section.getByRole("button", { name: "About Refresh" }).click();
    await h(() => {
      document.documentElement.classList.remove("dark");
      window.harness.addAsset({ symbol: "EXFIXNEW" });
    });
    await tab.setViewportSize({ width: 900, height: 760 });
    await region.evaluate((element) => { element.scrollLeft = 0; });
    await onlyTicker("BAJAJ-AUTO");
    await changeListing("INE000A01012");
    const card = frame.locator('[data-mapping-detail="INE000A01012"] [data-listing-card]');
    await section.screenshot({ path: `${dir}/settings-focus-normal-light.png`, animations: "disabled" });
    await card.getByRole("textbox").fill("EXFIXNEW");
    await card.getByRole("button", { name: "Search", exact: true }).click();
    await card.getByRole("radio", { name: /\bEXFIXNEW\b/ }).check();
    await card.getByRole("button", { name: "Confirm this listing" }).click();
    await section.locator('[data-mapping-notice="INE000A01012"]').getByText(/Listing changed\./).waitFor();
    await section.getByText("0 of 8 listings", { exact: true }).waitFor();
    await section.screenshot({ path: `${dir}/settings-result-filter-normal-light.png`, animations: "disabled" });
    await section.getByRole("button", { name: "Remove Ticker filter" }).click();
    await section.locator('[data-mapping-detail="INE000A01012"]').getByRole("button", { name: "Dismiss" }).click();
    await h(() => window.harness.failNext("listAccounts"));
    await changeListing("INE000B01010");
    await onlyTicker("EXFIXNEW");
    await section.locator('[data-mapping-notice="INE000B01010"]').getByRole("status").waitFor();
    await section.screenshot({ path: `${dir}/settings-refusal-filter-normal-light.png`, animations: "disabled" });
    await section.locator('[data-mapping-notice="INE000B01010"]').getByRole("button", { name: "Dismiss" }).click();
    await section.getByRole("button", { name: "Remove Ticker filter" }).click();
    await exchange.click();
    await exchangeMenu.getByRole("checkbox", { name: "NSE" }).uncheck();
    await exchange.click();
    await h((isin) => window.harness.removeSettingsListing(isin), ISIN.POW);
    await section.getByRole("button", { name: "Refresh", exact: true }).click();
    await section.getByText("0 of 7 listings", { exact: true }).waitFor();
    await exchange.click();
    await exchangeMenu.getByRole("checkbox", { name: "NSE" }).check();
    await section.getByText("Exchange: 2 selected", { exact: true }).waitFor();
    await tab.screenshot({ path: `${dir}/settings-stale-filter-normal-light.png`, animations: "disabled" });
  } finally {
    await tab.setViewportSize(viewport);
  }
});

/**
 * The first run, each matched listing but for the ISINs `picks` names: those are searched
 * for (when `search` is given) and the option whose label matches `pick` is confirmed.
 */
async function firstRunPicking(picks) {
  const end = Date.now() + 60_000;
  const act = async () => {
    const createButton = button("Create account");
    if ((await createButton.count()) && (await createButton.isEnabled())) return createButton.click();
    const toOpen = await frame.locator('[data-match-row]:is([data-state="matched"], [data-state="unsure"])').evaluateAll((lines) => lines
      .filter((line) => line.querySelector('button[aria-expanded="false"]:enabled')).map((line) => line.dataset.isin));
    const mine = toOpen.find((isin) => picks[isin]);
    if (mine) return openLine(mine);
    // The cards that can be answered now, by ISIN and read at one moment: one being saved, or folding
    // away since, can go at any time, but these stay until they're answered.
    const open = await frame.locator("[data-listing-card]").evaluateAll((cards) => cards
      .filter((card) => !card.querySelector('[role="search"] input').disabled && !card.textContent.includes("Searching…"))
      .map((card) => card.dataset.isin));
    for (const isin of open) {
      const c = frame.locator(`[data-listing-card][data-isin="${isin}"]`);
      const confirm = c.getByRole("button", { name: "Confirm this listing" });
      if (!picks[isin]) {
        if (await confirm.isEnabled()) return confirm.click();
        continue;
      }
      const { search, pick } = picks[isin];
      const radio = c.getByRole("radio", { name: pick });
      if (!(await radio.count())) {
        if (search && (await c.getByRole("textbox").isEnabled())) {
          // Enter searches (there's no form to submit in Wealthfolio's sandbox).
          await c.getByRole("textbox").fill(search);
          for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
            const accepted = await c.getByRole("textbox").evaluate((input, init) => input.dispatchEvent(
              new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
            ), init);
            assert.equal(accepted, true, "Enter can confirm an IME candidate without starting a search");
          }
          return c.getByRole("textbox").press("Enter");
        }
        continue;
      }
      if (!(await radio.first().isChecked())) {
        if (await radio.first().isEnabled()) return radio.first().check();
        continue;
      }
      if (await confirm.isEnabled()) return confirm.click();
    }
    if (open.length === 0 && await confirmAll().count()) return confirmAll().click();
  };
  while (Date.now() < end) {
    if (await frame.locator("[data-verdict]").count()) return;
    await act();
    await sleep(80);
  }
  throw new Error(`the first run didn't finish${process.env.PMS_DEBUG ? `: ${JSON.stringify(await frame.locator("[data-listing-card]").allTextContents())}` : ""}`);
}

/** Settings: "Change" on the ISIN's row; the reason it can't, or the open card. */
async function changeListing(isin) {
  await clickAction(isin);
  await frame.waitForFunction((i) => {
    const row = document.querySelector(`[data-mapping-detail="${i}"]`);
    return row && (row.querySelector("[data-listing-card]") || (row.querySelector('[role="status"]') && !/Checking/.test(row.textContent ?? "")));
  }, isin);
}

test("browser listings: a wrong listing confirmed in the first run is changed in Settings before the import, which then uses it", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  assert.equal(await settle(), "first-run");
  // The ETF confirmed as its asset manager's share: a listing whose kind differs, confirmable.
  await firstRunPicking({ [ISIN.ETF]: { search: "EXAMC", pick: /\bEXAMC\b/ } });
  await settleChecked();
  assert.equal((await h((i) => window.harness.mapping(i), ISIN.ETF)).symbol, "EXAMC");
  // Settings lists the ISIN and its listing; changing it searches by the ISIN, and the right one is confirmed.
  assert.equal(await mappingTicker(ISIN.ETF).textContent(), "EXAMC");
  // Wealthfolio unreachable while it asks whether the listing can change: a fixed error, and the
  // button to ask again.
  await h(() => window.harness.failNext("listAccounts"));
  await changeListing(ISIN.ETF);
  assert.match((await mappingRow(ISIN.ETF).allTextContents()).join(" "), /A call to Wealthfolio failed \(accounts\.getAll\)\./);
  await changeListing(ISIN.ETF);
  const c = mappingRow(ISIN.ETF).locator("[data-listing-card]");
  await c.getByText("If an archived account holds PMS trades, unarchive it first.", { exact: true }).waitFor();
  // A typed search, by its button, in the sandboxed frame; a failed one leaves its fixed error.
  await c.getByRole("radio").first().waitFor();
  await h(() => window.harness.failNext("searchTicker"));
  await c.getByRole("textbox").fill("EXETF");
  await c.getByRole("button", { name: "Search" }).click();
  await c.getByText("A call to Wealthfolio failed (market.searchTicker).").waitFor();
  assert.equal(await c.getByRole("radio", { name: /Current/ }).isChecked(), true);
  await c.getByRole("button", { name: "Search" }).click();
  await c.getByRole("radio", { name: /\bEXETF\b/ }).waitFor();
  assert.equal(await c.getByRole("radio").count(), 2, "the current listing and the typed result");
  await c.getByRole("radio", { name: /\bEXETF\b/ }).check();
  // While the change is confirmed, the panel is busy and nothing else in it can be pressed.
  await h(() => window.harness.setLatency(150));
  await c.getByRole("button", { name: "Confirm this listing" }).click();
  await frame.waitForFunction(() => document.querySelector('section[aria-label="Settings"]')?.getAttribute("aria-busy") === "true", null, { timeout: 2_000 });
  assert.equal(await pencil(ISIN.IND).isDisabled(), true);
  const filter = frame.getByRole("button", { name: "Filter Ticker", exact: true });
  assert.equal(await filter.isDisabled(), true);
  assert.equal(await filter.getAttribute("data-disabled"), "");
  await mappingRow(ISIN.ETF).getByText("Listing changed.").waitFor();
  await h(() => window.harness.clearHooks());
  assert.equal(await mappingRow(ISIN.ETF).locator("[data-listing-card]").count(), 0, "a change closes its card");
  // The panel is read again: it shows the new listing.
  await mappingRow(ISIN.ETF).getByRole("rowheader", { name: "EXETF" }).waitFor({ timeout: 5_000 });
  const success = mappingRow(ISIN.ETF).getByText("Listing changed.");
  await success.waitFor();
  assert.equal(await success.count(), 1, "the confirmation survives a successful read-back");
  await mappingRow(ISIN.ETF).getByRole("button", { name: "Dismiss" }).click();
  assert.equal(await success.count(), 0);
  assert.equal((await h((i) => window.harness.mapping(i), ISIN.ETF)).symbol, "EXETF");
  // The page checked its drop again with the new listing; the import puts the ETF's trades on it.
  await settleChecked();
  const scr = await properties("after a listing change");
  assert.equal(scr.importEnabled, true);
  const o = await pressImport("listing changed");
  assert.equal(o.kind, "imported", o.text);
  const symbols = await h((id) => window.harness.tradeSymbols(id), await accountOf());
  assert.ok(symbols.includes("EXETF") && !symbols.includes("EXAMC"), JSON.stringify(symbols));
});

test("browser listings: after import a row is locked and shows its Wealthfolio name and price symbol after reload", { skip }, async () => {
  await reset();
  await imports("s01-inception", "s01");
  const row = mappingRow(ISIN.IND);
  await row.getByRole("button", { name: "Imported, so locked" }).waitFor();
  await assertLocked(ISIN.IND);
  assert.equal(await row.getByText(/^Price symbol /).count(), 0);
  const before = await h((isin) => {
    window.harness.editAssetForSettings(window.harness.mapping(isin).assetId, "EXAMPLE RENAMED INDUSTRIES", {
      preferred_provider: "YAHOO", overrides: { YAHOO: { type: "equity_symbol", symbol: "EXIND-PRICES.NS" } },
    });
    const snapshot = window.harness.snapshot();
    window.harness.reload();
    return snapshot;
  }, ISIN.IND);
  await row.getByRole("cell", { name: "EXAMPLE RENAMED INDUSTRIES" }).waitFor();
  await row.getByText("Price symbol EXIND-PRICES.NS · Yahoo", { exact: true }).waitFor();
  assert.equal(await frame.getByText(/Edit → Market data → Symbol mapping/).count(), 1);
  assert.equal(await h(() => window.harness.snapshot()), before, "Settings wrote nothing");
});

async function repairPicker() {
  await clickAction(ISIN.IND, "Fix");
  const card = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await card.getByRole("textbox").fill("EXFIXNEW");
  await card.getByRole("button", { name: "Search" }).click();
  await card.getByRole("radio", { name: /\bEXFIXNEW\b/ }).check();
  await card.getByText("NSE · EXIND · Current", { exact: true }).waitFor();
  assert.equal(await card.getByRole("radio", { name: /\bCurrent\b/ }).count(), 0);
  return card;
}

async function repairDialog() {
  const card = await repairPicker();
  await card.getByRole("button", { name: "Continue" }).click();
  const dialog = mappingRow(ISIN.IND).getByRole("alertdialog", { name: "Change listing" });
  await dialog.waitFor();
  return dialog;
}

async function clearRepairActivities(dialog, accountId) {
  await h((id) => window.harness.deleteImportedRows(id), accountId);
  await dialog.getByRole("button", { name: "Check again" }).click();
  await dialog.getByText("PMS · 0 imported activities remaining", { exact: true }).waitFor();
}

test("browser listings: Fix listing guides manual deletion, takes the write turn and reimports", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
  const before = await h(() => window.harness.snapshot());
  const dialog = await repairDialog();
  const count = await h((id) => window.harness.addonRows(id), accountId);
  await dialog.getByText(`PMS · ${count} imported activities remaining`, { exact: true }).waitFor();
  assert.match(await dialog.textContent(), /Deleting an activity also deletes any activities linked to it, even in other accounts/);
  assert.match(await dialog.textContent(), /Activities.*Account.*Edit mode.*Delete.*Save/);
  assert.equal(await dialog.getByRole("button", { name: "Forget and switch listing" }).count(), 0);
  assert.equal(await h(() => window.harness.snapshot()), before);

  await h((id) => window.harness.deleteImportedRows(id, 1), accountId);
  await dialog.getByRole("button", { name: "Check again" }).click();
  await dialog.getByText(`PMS · ${count - 1} imported activities remaining`, { exact: true }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Forget and switch listing" }).count(), 0);

  await h((id) => window.harness.deleteImportedRows(id), accountId);
  await dialog.getByRole("button", { name: "Check again" }).click();
  await dialog.getByText("PMS · 0 imported activities remaining", { exact: true }).waitFor();
  assert.notEqual(await h((id) => window.harness.record(id), accountId), null);
  await onlyTicker("EXIND");
  assert.equal(await dialog.isVisible(), true);
  await h((id) => window.harness.holdCalls("storageDelete", `account:${id}`, "forget"), accountId);
  await h((isin) => window.harness.failAssetOwnerCleanup(isin), ISIN.IND);
  await dialog.getByRole("button", { name: "Forget and switch listing" }).click();
  await frame.waitForFunction(() => window.harness.heldCalls("forget") === 1);
  assert.equal(await frame.locator('input[type="file"]').isDisabled(), true);
  assert.equal(await button("Refresh").isDisabled(), true);
  await h(() => window.harness.releaseCalls("forget"));
  const row = mappingRow(ISIN.IND);
  const settings = frame.getByRole("region", { name: "Settings" });
  const outside = settings.locator(`[data-mapping-notice="${ISIN.IND}"]`);
  await outside.getByText(/Listing switched\./).waitFor();
  assert.equal(await outside.getByText("Re-import from inception for PMS.", { exact: true }).isVisible(), true);
  assert.equal(await outside.getByRole("alert").filter({ hasText: "Ownership records for the old listing or asset may still be saved." }).isVisible(), true);
  assert.equal(await frame.locator(`[data-mapping="${ISIN.IND}"]`).getAttribute("hidden"), "");
  assert.equal(await frame.locator(`[data-mapping-detail="${ISIN.IND}"]`).getByText(/Listing switched\./).count(), 0);
  assert.equal(await settings.getByText(/Listing switched\./).count(), 1);
  await settings.getByRole("button", { name: "Remove Ticker filter" }).click();
  await row.getByText("Listing switched.", { exact: true }).waitFor();
  await row.getByText("Re-import from inception for PMS.", { exact: true }).waitFor();
  await row.getByRole("alert").filter({ hasText: "Ownership records for the old listing or asset may still be saved." }).waitFor();
  await row.getByRole("rowheader", { name: "EXFIXNEW" }).waitFor();
  assert.equal(await outside.count(), 0);
  assert.equal(await settings.getByText(/Listing switched\./).count(), 1);
  assert.equal(await h((id) => window.harness.record(id), accountId), null);
  await waitAction(ISIN.POW);
  await imports("s01-inception", "s01", { firstRun: false });
  assert.equal(await accountOf(), accountId);
  assert.ok((await h((id) => window.harness.tradeSymbols(id), accountId)).includes("EXFIXNEW"));
});

test("browser listings: Fix reports a written switch when its final checks fail", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
  const dialog = await repairDialog();
  await clearRepairActivities(dialog, accountId);
  await h((isin) => window.harness.interruptListingSwitch(isin, "verification", false), ISIN.IND);
  await dialog.getByRole("button", { name: "Forget and switch listing" }).click();

  const row = mappingRow(ISIN.IND);
  await row.getByRole("rowheader", { name: "EXFIXNEW" }).waitFor();
  await dialog.waitFor({ state: "detached" });
  const notice = row.getByRole("alert").filter({ hasText: /^The replacement listing was found\. Its final checks are still unverified\.$/ });
  await notice.waitFor({ timeout: 5000 });
  await row.getByRole("alert").filter({ hasText: "Re-import from inception for PMS." }).waitFor();
  assert.equal(await frame.getByText(/Listing switched\./).count(), 0);
  assert.equal(await h((id) => window.harness.record(id), accountId), null);
  await button("Refresh").click();
  await waitAction(ISIN.IND);
  await notice.waitFor();
});

for (const failure of ["verification", "lost reply", "rejected write"]) {
  test(`browser listings: Fix keeps forgotten names through a failed read-back after ${failure}`, { skip }, async () => {
    await reset();
    const { accountId } = await imports("s01-inception", "s01");
    await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
    const dialog = await repairDialog();
    await clearRepairActivities(dialog, accountId);
    await h(({ isin, failure }) => window.harness.interruptListingSwitch(isin, failure), { isin: ISIN.IND, failure });
    await dialog.getByRole("button", { name: "Forget and switch listing" }).click();

    const row = mappingRow(ISIN.IND);
    const notice = row.getByRole("alert").filter({ hasText: "Re-import from inception for PMS." });
    await row.getByRole("rowheader").waitFor({ state: "detached" });
    await row.getByRole("alert").filter({ hasText: "The listing switch may not have been saved. Press Refresh to see the listing." }).waitFor({ timeout: 5000 });
    await notice.waitFor({ timeout: 5000 });
    assert.equal(await h((id) => window.harness.record(id), accountId), null);
    await button("Refresh").click();

    const written = failure !== "rejected write";
    await row.getByRole("rowheader", { name: written ? "EXFIXNEW" : "EXIND" }).waitFor();
    const resolved = row.getByRole("alert").filter({ hasText: written
      ? /^The replacement listing was found\. Its final checks are still unverified\.$/
      : "The selected replacement wasn’t found" });
    await resolved.waitFor({ timeout: 5000 });
    assert.equal(await frame.getByText(/Listing switched\./).count(), 0);
    await dropFiles(S01());
    await frame.getByRole("list", { name: "Selected files" }).waitFor();
    await notice.waitFor();
    await row.getByRole("button", { name: "Dismiss" }).click();
    await notice.waitFor({ state: "detached" });
  });
}

test("browser listings: Fix keeps the first forgotten account after the second Forget fails and the guide reopens", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  const second = await h(({ id, isin }) => {
    window.harness.addAsset({ symbol: "EXFIXNEW" });
    const second = window.harness.addSavedAccount(id, "Beta", 1);
    window.harness.moveTradeToAccount(id, isin, second);
    window.harness.addArchivedAccount("Empty Archive");
    window.harness.reload();
    return second;
  }, { id: accountId, isin: ISIN.IND });
  const dialog = await repairDialog();
  await dialog.getByRole("checkbox", { name: "None of these archived accounts holds PMS trades" }).check();
  await dialog.getByText("Beta · 1 imported activity remaining", { exact: true }).waitFor();
  await h((id) => window.harness.deleteImportedRows(id), second);
  await clearRepairActivities(dialog, accountId);
  await h((id) => window.harness.failNext("storageSet", `account:${id}`), second);
  await dialog.getByRole("button", { name: "Forget and switch listing" }).click();

  const row = mappingRow(ISIN.IND);
  const reimport = row.getByText("Re-import from inception for PMS.", { exact: true });
  await reimport.waitFor({ timeout: 5000 });
  await row.getByRole("alert").filter({ hasText: "The selected replacement wasn’t found" }).waitFor();
  assert.equal(await h((id) => window.harness.record(id), accountId), null);
  assert.notEqual(await h((id) => window.harness.record(id), second), null);
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });
  await repairDialog();
  await reimport.waitFor({ timeout: 5000 });
});

for (const deleteLands of [true, false]) {
  test(`browser listings: Fix resolves a pending Forget when Check again finds the record ${deleteLands ? "gone" : "present"}`, { skip }, async () => {
    await reset();
    const { accountId } = await imports("s01-inception", "s01");
    await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
    const dialog = await repairDialog();
    await clearRepairActivities(dialog, accountId);
    await h(({ id, deleteLands }) => window.harness.interruptFinalForget(id, deleteLands), { id: accountId, deleteLands });
    const finish = dialog.getByRole("button", { name: "Forget and switch listing" });
    await finish.click();

    const row = mappingRow(ISIN.IND);
    const reimport = row.getByText("Re-import from inception for PMS.", { exact: true });
    const check = dialog.getByRole("button", { name: "Check again" });
    await frame.getByText("Couldn't read the accounts with a saved history.", { exact: true }).waitFor();
    assert.equal(await reimport.count(), 0);
    assert.equal((await h((id) => window.harness.record(id), accountId)) === null, deleteLands);

    await check.click();
    if (deleteLands) {
      await reimport.waitFor({ timeout: 5000 });
    } else {
      await dialog.getByRole("alert").filter({ hasText: /Forget/ }).waitFor();
      assert.equal((await h((id) => window.harness.forgetInAnotherTab(id), accountId)).kind, "forgotten");
      await check.click();
    }
    await finish.click();
    await row.getByRole("rowheader", { name: "EXFIXNEW" }).waitFor();
    assert.equal(await reimport.count(), deleteLands ? 1 : 0);
  });
}

for (const deleteLands of [true, false]) {
  test(`browser listings: Fix checks an omitted account by ID when its record is ${deleteLands ? "gone" : "present"}`, { skip }, async () => {
    await reset();
    const { accountId } = await imports("s01-inception", "s01");
    await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
    const dialog = await repairDialog();
    await clearRepairActivities(dialog, accountId);
    await h(({ id, deleteLands }) => window.harness.interruptFinalForget(id, deleteLands, true), { id: accountId, deleteLands });
    await dialog.getByRole("button", { name: "Forget and switch listing" }).click();

    const row = mappingRow(ISIN.IND);
    const reimport = row.getByText("Re-import from inception for PMS.", { exact: true });
    const check = dialog.getByRole("button", { name: "Check again" });
    const hidden = dialog.getByText("Unarchive or activate the account in Wealthfolio, then check again.");
    await dialog.getByRole("alert").filter({ hasText: /storage\.delete/ }).waitFor();
    assert.equal((await h(() => window.harness.accounts())).some(({ id }) => id === accountId), false);

    await check.click();
    await hidden.waitFor();
    assert.equal(await reimport.count(), 0);

    await h(() => window.harness.clearHooks());
    if (!deleteLands) await h((id) => window.harness.removeAccountRecordAfterRead(id), accountId);
    await check.click();
    if (deleteLands) {
      await reimport.waitFor({ timeout: 5000 });
    } else {
      await frame.waitForFunction((id) => window.harness.record(id) === null, accountId, { timeout: 5000 });
      await h((id) => window.harness.holdCalls("storageGet", `account:${id}`, "resolved pending"), accountId);
      await check.click();
      await hidden.waitFor();
      assert.equal(await h(() => window.harness.heldCalls("resolved pending")), 0);
      assert.equal(await reimport.count(), 0);
    }
  });
}

test("browser listings: Fix shows no recovery notice for another tab’s switch before Forget", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
  const dialog = await repairDialog();
  await clearRepairActivities(dialog, accountId);
  assert.equal((await h((isin) => window.harness.changeListingInAnotherTab(isin, "EXFIXNEW"), ISIN.IND)).ok, true);
  await dialog.getByRole("button", { name: "Forget and switch listing" }).click();

  await mappingRow(ISIN.IND).getByRole("rowheader", { name: "EXFIXNEW" }).waitFor();
  await dialog.waitFor({ state: "detached" });
  assert.notEqual(await h((id) => window.harness.record(id), accountId), null);
  assert.equal(await frame.getByText(/Re-import from inception for PMS|The listing switch (was written|may not have been saved)|Listing switched\./).count(), 0);
});

test("browser listings: Fix tells the replacement picker to retry with Continue", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
  const card = await repairPicker();
  await h((id) => window.harness.stageNextImport(id), accountId);
  const proceed = card.getByRole("button", { name: "Continue" });
  await proceed.click();
  await card.getByRole("alert").filter({ hasText: /Forget this account… after any required wait\. Then press Continue again\./ }).waitFor();
  assert.equal(await proceed.isEnabled(), true);
});

test("browser listings: Fix lists archives first and limits Forget and re-import to saved PMS accounts", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  const destination = await h(({ id, isin }) => {
    window.harness.addAsset({ symbol: "EXFIXNEW" });
    window.harness.addForeignRow(id);
    window.harness.addArchivedAccount("Example Empty Archive");
    const destination = window.harness.moveTradeToArchivedAccount(id, isin, "Example Moved Trade");
    window.harness.reload();
    return destination;
  }, { id: accountId, isin: ISIN.IND });
  const row = mappingRow(ISIN.IND);
  await row.getByRole("button", { name: "Imported, so locked" }).waitFor();
  await assertLocked(ISIN.IND);
  const dialog = await repairDialog();
  const archives = dialog.getByRole("group", { name: "Archived accounts" });
  await archives.getByText("Example Moved Trade", { exact: true }).waitFor();
  await archives.getByText("Example Empty Archive", { exact: true }).waitFor();
  assert.equal(await dialog.getByText(/Deleting an activity also deletes/).count(), 0);
  await h((id) => window.harness.setAccountArchived(id, false), destination);
  await dialog.getByRole("button", { name: "Check again" }).click();
  await archives.getByText("Example Moved Trade", { exact: true }).waitFor({ state: "detached" });
  await archives.getByRole("checkbox", { name: "None of these archived accounts holds PMS trades" }).check();
  await dialog.getByText("Example Moved Trade · 1 imported activity remaining", { exact: true }).waitFor();
  await h(({ id, moved }) => {
    window.harness.deleteImportedRows(id);
    window.harness.deleteImportedRows(moved);
  }, { id: accountId, moved: destination });
  await dialog.getByRole("button", { name: "Check again" }).click();
  await dialog.getByText("Example Moved Trade · 0 imported activities remaining", { exact: true }).waitFor();
  await dialog.getByText(/Forget the saved PMS history for PMS and switch the listing/).waitFor();
  await dialog.getByText(/Other activities remain in PMS. Manual entries and other imports block re-import/).waitFor();
  const historyNote = dialog.getByText(/If the guide closes/);
  assert.match(await historyNote.textContent(), /accounts marked as having saved PMS history/);
  assert.match(await dialog.getByText(/Example Moved Trade · 0 imported activities remaining/).textContent(), /^Example Moved Trade · 0 imported activities remaining$/);
  await dialog.getByRole("button", { name: "Forget and switch listing" }).click();
  await frame.getByText("Listing switched.", { exact: true }).waitFor();
  await frame.getByText("Re-import from inception for PMS.", { exact: true }).waitFor();
  await row.getByRole("rowheader", { name: "EXFIXNEW" }).waitFor();
  assert.equal(await h((id) => window.harness.record(id), accountId), null);
});

test("browser listings: after a guide closes, Forget and Change work after manual deletion", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
  await repairDialog();
  await h((id) => {
    window.harness.deleteImportedRows(id);
    window.harness.reload();
  }, accountId);
  await button("Forget this account…").click();
  await button("Forget it").click();
  await frame.waitForFunction((id) => window.harness.record(id) === null, accountId);
  await clickAction(ISIN.IND);
  const card = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await card.getByRole("textbox").fill("EXFIXNEW");
  assert.equal(await card.getByText("If an archived account holds PMS trades, unarchive it first.", { exact: true }).count(), 0);
  await card.getByRole("button", { name: "Search" }).click();
  await card.getByRole("radio", { name: /\bEXFIXNEW\b/ }).check();
  await card.getByRole("button", { name: "Confirm this listing" }).click();
  await mappingRow(ISIN.IND).getByRole("rowheader", { name: "EXFIXNEW" }).waitFor();
});

test("browser listings: Settings applies the table venue rule in both searches", { skip }, async () => {
  await reset();
  await check(S01(), "NSE settings: first run");
  await h((isin) => window.harness.claimListing(isin, "EXPOW", "XNSE"), ISIN.POW);
  await check(S01(), "NSE settings: recheck", { firstRun: false });
  await changeListing(ISIN.POW);
  const card = mappingRow(ISIN.POW).locator("[data-listing-card]");
  const reason = card.getByText("Use NSE unless this security trades only on BSE.");
  await card.getByText("Current", { exact: true }).waitFor();
  assert.equal(await card.getByRole("radio", { name: /Current/ }).isChecked(), true);
  assert.equal(await card.getByRole("button", { name: "Confirm this listing" }).isDisabled(), true);
  assert.equal(await reason.isVisible(), false);
  await card.getByText("Show 1 other result", { exact: true }).click();
  await reason.waitFor();
  await card.getByRole("textbox").fill("EXPOW.BO");
  await card.getByRole("button", { name: "Search", exact: true }).click();
  await card.getByText("Show 1 other result", { exact: true }).click();
  await reason.waitFor();
  assert.equal(await card.getByRole("radio", { name: /Use NSE unless/ }).isDisabled(), true);
  assert.equal(await card.getByRole("button", { name: "Confirm this listing" }).isDisabled(), true);
  await h((isin) => {
    window.harness.addAsset({ symbol: "EXTAKEN" });
    window.harness.claimListing(isin, "EXTAKEN");
  }, ISIN.ETF);
  await card.getByRole("textbox").fill("EXTAKEN");
  await card.getByRole("button", { name: "Search", exact: true }).click();
  const taken = card.getByRole("radio", { name: /EXTAKEN.*Another security already uses this listing/ });
  await taken.waitFor({ timeout: 5_000 });
  assert.equal(await taken.isDisabled(), true);
});

test("browser listings: Settings refuses a mapping changed after opening the card", { skip }, async () => {
  await reset();
  await check(S01(), "Settings stale mapping: first run");
  await h((isin) => window.harness.claimListing(isin, "EXOLD", "XNSE"), ISIN.IND);
  await check(S01(), "Settings stale mapping: recheck", { firstRun: false });
  await changeListing(ISIN.IND);
  const card = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await card.getByRole("radio", { name: /\bEXIND/ }).check();
  await h((isin) => window.harness.claimListing(isin, "EXOTHER", "XNSE"), ISIN.IND);
  await frame.locator("[data-import]").click();
  await frame.locator("[data-rerun-notice]").waitFor();
  await mappingRow(ISIN.IND).getByRole("rowheader", { name: "EXOTHER" }).waitFor();
  const refreshed = card.getByRole("radio", { name: /EXOTHER.*Current/ });
  assert.equal(await refreshed.count(), 1);
  assert.equal(await card.getByRole("radio", { name: /\bEXIND/ }).isChecked(), true);
  await card.getByRole("button", { name: "Confirm this listing" }).click();
  await mappingRow(ISIN.IND).getByRole("rowheader", { name: "EXOTHER" }).waitFor();
  await card.getByText("Something this confirmation depends on changed").waitFor();
  await frame.waitForFunction(() => {
    const card = document.querySelector('[data-mapping-detail="INE000X01014"] [data-listing-card]');
    return [...(card?.querySelectorAll("label") ?? [])].some((label) =>
      label.textContent.includes("EXOTHER") && label.querySelector("input").checked);
  });
  assert.equal((await h((isin) => window.harness.mapping(isin), ISIN.IND)).symbol, "EXOTHER");
});

test("browser listings: Settings shows the exchange of a saved BSE listing", { skip }, async () => {
  await reset();
  await check(S01(), "BSE settings: first run");
  await h((isin) => window.harness.claimListing(isin, "999901", "XBOM"), ISIN.IND);
  const screen = await check(S01(), "BSE settings: recheck", { firstRun: false });
  assert.match(screen.summary, /BSE · 999901 — EXAMPLE INDUSTRIES LTD/);
  await mappingRow(ISIN.IND).getByRole("rowheader", { name: "999901" }).waitFor();
  assert.equal(await mappingRow(ISIN.IND).getByRole("cell", { name: "BSE", exact: true }).count(), 1);
});

test("browser listings: retry clears a cached open-batch block after another tab releases it", { skip }, async () => {
  await reset();
  await check(S01(), "cached listing block setup");
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("cached listing block")).batchOpen, "true");
  const block = settingsBlock();
  const retry = frame.getByRole("region", { name: "Settings" }).getByRole("button", { name: "Refresh", exact: true });
  const change = pencil(ISIN.IND);
  await block.waitFor();
  await assertPencilOff(ISIN.IND, await block.textContent());

  assert.equal((await h((id) => window.harness.releaseInAnotherTab(id), await accountOf())).kind, "released");
  assert.equal(await block.isVisible(), true, "the panel still has its prior read");
  const before = await h(() => ({ snapshot: window.harness.snapshot(), checks: window.harness.checkOwners() }));
  const outcome = await frame.locator("[data-outcome]").textContent();
  const dropId = await frame.locator("[data-drop-id]").getAttribute("data-drop-id");
  await retry.click({ timeout: 4_000 });

  await waitAction(ISIN.IND);
  assert.equal(await change.isEnabled(), true);
  assert.equal(await block.count(), 0);
  assert.equal(await frame.locator("[data-drop-id]").getAttribute("data-drop-id"), dropId);
  assert.equal(await frame.locator("[data-outcome]").textContent(), outcome);
  assert.deepEqual(await h(() => ({ snapshot: window.harness.snapshot(), checks: window.harness.checkOwners() })), before);
});

test("browser listings: refresh clears a trade-only lock after another tab forgets the account", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await h((isin) => window.harness.seedSettingsListings([
    { isin, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE POWER LTD" },
  ]), ISIN.POW);
  await frame.locator('[data-outcome="imported"]').waitFor({ state: "detached" });
  const settings = frame.getByRole("region", { name: "Settings" });
  const retry = settings.getByRole("button", { name: "Refresh", exact: true });
  const row = mappingRow(ISIN.POW);
  const locked = row.getByRole("button", { name: "Imported, so locked" });
  await locked.waitFor();
  assert.equal((await h((isin) => window.harness.mapping(isin), ISIN.POW)).assetId, null);
  await assertLocked(ISIN.POW);
  assert.equal(await settings.getByRole("status").filter({ hasText: /\S/ }).count(), 0);
  assert.equal(await settings.getByRole("alert").count(), 0);

  assert.equal((await h(async (id) => {
    window.harness.deleteRows(id);
    return window.harness.forgetInAnotherTab(id);
  }, accountId)).kind, "forgotten");
  assert.equal(await locked.isVisible(), true);
  const before = await h(() => ({ snapshot: window.harness.snapshot(), checks: window.harness.checkOwners() }));
  assert.equal(await retry.count(), 1, "a trade-only lock has a refresh even without a block or failure");
  assert.equal(await retry.isEnabled(), true);
  await retry.click();
  await waitAction(ISIN.POW);
  assert.equal(await locked.count(), 0);
  assert.deepEqual(await h(() => ({ snapshot: window.harness.snapshot(), checks: window.harness.checkOwners() })), before);
});

test("browser listings: listing-spelling's way out: release the unsent import, change the listing in Settings and recheck automatically", { skip }, async () => {
  await reset();
  // A migrated asset whose symbol Wealthfolio would respell (lower case), confirmed by a typed search.
  const migrated = await h(() => window.harness.addAsset({ symbol: "exind", name: "EXAMPLE INDUSTRIES LTD" }));
  await dropFiles(S01());
  assert.equal(await settle(), "first-run");
  await firstRunPicking({ [ISIN.IND]: { search: "exind", pick: /\bexind\b/ } });
  await settleChecked();
  assert.equal((await h((i) => window.harness.mapping(i), ISIN.IND)).symbol, "exind");
  // The asset goes before the import: Wealthfolio would make EXIND, which isn't the listing.
  await h((id) => window.harness.deleteAsset(id), migrated);
  const failed = await pressImport("listing-spelling");
  assert.equal(failed.kind, "failed");
  assert.equal(await frame.locator("[data-outcome]").getAttribute("data-error"), "listing-spelling");
  assert.match(failed.text, /use the icon beside this security’s ticker under Settings → Confirmed listings/);
  // The way out is on the page: the unsent import's release, and the listing's change.
  const accountId = await accountOf();
  const account = accountRow();
  await account.getByRole("button", { name: "Release the unfinished import" }).waitFor();
  await settingsBlock().waitFor();
  assert.equal(await settingsBlock().count(), 1);
  assert.equal(await controlOff(ISIN.IND), true);
  await account.getByRole("button", { name: "Release the unfinished import" }).click();
  // Before the first checkpoint the release deletes the record: the account leaves the list, and
  // the outcome is said below it.
  await frame.locator('section[aria-label="Settings"]').getByText("Released: the unfinished import is cleared.").waitFor();
  await changeListing(ISIN.IND);
  const c = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await c.getByRole("radio", { name: /\bEXIND\b/ }).check();
  await c.getByRole("button", { name: "Confirm this listing" }).click();
  await mappingRow(ISIN.IND).getByText("Listing changed.").waitFor();
  assert.equal((await h((i) => window.harness.mapping(i), ISIN.IND)).symbol, "EXIND");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await settleChecked();
  assert.equal((await screen()).importEnabled, true);
  const o = await pressImport("after the change");
  assert.equal(o.kind, "imported", o.text);
  assert.ok((await h((id) => window.harness.tradeSymbols(id), accountId)).includes("EXIND"));
});

test("browser listings: spelling release events retire when another import starts, even with an open Change card", { skip }, async () => {
  await reset();
  const migrated = await h(() => window.harness.addAsset({ symbol: "exind", name: "EXAMPLE INDUSTRIES LTD" }));
  await dropFiles(S01());
  assert.equal(await settle(), "first-run");
  await firstRunPicking({ [ISIN.IND]: { search: "exind", pick: /\bexind\b/ } });
  await settleChecked();
  await changeListing(ISIN.IND);
  const card = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await card.getByRole("radio", { name: /Current/ }).waitFor();
  await h((id) => window.harness.deleteAsset(id), migrated);
  const failed = await pressImport("spelling with an open card");
  assert.equal(failed.kind, "failed");
  assert.equal(await frame.locator("[data-outcome]").getAttribute("data-error"), "listing-spelling");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  const settings = frame.getByRole("region", { name: "Settings" });
  const release = accountRow().getByRole("button", { name: "Release the unfinished import" });
  assert.equal(await card.isVisible(), true);
  assert.equal(await release.isEnabled(), true);
  assert.equal(await h(() => window.harness.spellingReleasePending()), false);
  const drop = await frame.locator("[data-drop-id]").getAttribute("data-drop-id");
  for (const [index, label] of [[1, "first release refresh"], [2, "second release refresh"]]) {
    await h((label) => window.harness.holdCalls("storageGet", "isins", label), label);
    await release.click();
    await frame.waitForFunction((index) => document.querySelector('section[aria-label="Settings"]')?.getAttribute("data-settings-release") === String(index), index);
    await frame.waitForFunction((label) => window.harness.heldCalls(label) === 1, label);
    assert.equal(await h(() => window.harness.spellingReleasePending()), true);
    assert.equal(await h(() => window.harness.spellingReleaseDue()), false);
    assert.equal(await settings.getAttribute("data-settings-scanning"), "");
    await h((label) => window.harness.releaseCalls(label), label);
    if (index === 1) {
      await frame.locator('[data-outcome="failed"][data-error="listing-spelling"]').waitFor({ state: "detached" });
      await frame.locator("[data-writing]").waitFor({ state: "detached" });
      await frame.waitForFunction(() => { const s = document.querySelector('section[aria-label="Settings"]'); return s?.getAttribute("aria-busy") === "false" && !s.hasAttribute("data-settings-scanning"); });
      assert.equal(await card.isVisible(), true);
      assert.equal(await controlOff(ISIN.IND), true);
      assert.equal(await h(() => window.harness.spellingReleasePending()), false);
      await mappingRow(ISIN.IND).getByRole("button", { name: "Close", exact: true }).click();
    }
    await frame.locator(`[data-mapping="${ISIN.IND}"] [data-change-available]`).waitFor();
    assert.equal(await h(() => window.harness.spellingReleasePending()), false);
    if (index === 2) break;
    await settleChecked();
    const retry = await pressImport("same spelling after release");
    assert.equal(retry.kind, "failed");
    assert.equal(await frame.locator("[data-outcome]").getAttribute("data-error"), "listing-spelling");
    assert.equal(await frame.locator("[data-drop-id]").getAttribute("data-drop-id"), drop);
    await frame.locator("[data-writing]").waitFor({ state: "detached" });
    assert.equal(await settings.getAttribute("data-settings-release"), "1");
    assert.equal(await h(() => window.harness.spellingReleasePending()), false);
    assert.equal(await release.isEnabled(), true);
    assert.equal(await frame.locator(`[data-mapping="${ISIN.IND}"] [data-change-available]`).count(), 0);
  }
});

test("browser listings: a spelling release is due when idle Settings still cannot offer Change", { skip }, async () => {
  await reset();
  const migrated = await h(() => window.harness.addAsset({ symbol: "exind", name: "EXAMPLE INDUSTRIES LTD" }));
  await dropFiles(S01());
  assert.equal(await settle(), "first-run");
  await firstRunPicking({ [ISIN.IND]: { search: "exind", pick: /\bexind\b/ } });
  await settleChecked();
  await h((id) => window.harness.deleteAsset(id), migrated);
  assert.equal((await pressImport("spelling with archived accounts")).kind, "failed");
  assert.equal(await frame.locator("[data-outcome]").getAttribute("data-error"), "listing-spelling");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  const settings = frame.getByRole("region", { name: "Settings" });
  const row = frame.locator(`[data-mapping="${ISIN.IND}"]`);
  assert.equal(await mappingRow(ISIN.IND).locator("[data-listing-card]").count(), 0);
  assert.equal(await h(() => window.harness.spellingReleasePending()), false);
  // Let the post-import status scan publish first, or Release can abort it and leave the scanning attribute set.
  await settingsBlock().waitFor();
  await frame.waitForFunction(() => !document.querySelector('section[aria-label="Settings"]')?.hasAttribute("data-settings-scanning"));
  // An archived saved history blocks Change even though this listing has no asset ID.
  const accountId = await accountOf();
  const archived = await h(() => window.harness.addArchivedAccount("Example Archive", true));
  // The release's own read-back of the record keeps Settings busy with no scan running: not due yet.
  await h((id) => window.harness.holdCalls("storageGet", `account:${id}`, "release read-back", undefined, "before", () => window.harness.record(id) === null), accountId);
  await accountRow().getByRole("button", { name: "Release the unfinished import" }).click();
  await frame.waitForFunction(() => window.harness.heldCalls("release read-back") === 1);
  await frame.waitForFunction(() => document.querySelector('section[aria-label="Settings"]')?.hasAttribute("data-settings-release"));
  assert.equal(await settings.getAttribute("aria-busy"), "true");
  assert.equal(await settings.getAttribute("data-settings-scanning"), null);
  assert.equal(await h(() => window.harness.spellingReleasePending()), true);
  assert.equal(await h(() => window.harness.spellingReleaseDue()), false);
  await h(() => window.harness.releaseCalls("release read-back"));
  await settings.getByText("Released: the unfinished import is cleared.").waitFor();
  await frame.locator(`[data-mapping="${ISIN.IND}"][data-listing-status="archived"]`).waitFor();
  await frame.waitForFunction(() => { const s = document.querySelector('section[aria-label="Settings"]'); return s?.getAttribute("aria-busy") === "false" && !s.hasAttribute("data-settings-scanning"); });
  await settleChecked();
  assert.equal(await mappingRow(ISIN.IND).locator("[data-listing-card]").count(), 0);
  assert.equal(await lock(ISIN.IND).getAttribute("data-change-available"), "archived");
  assert.equal(await h(() => window.harness.spellingReleasePending()), true);
  assert.equal(await h(() => window.harness.spellingReleaseDue()), true);

  await h((id) => window.harness.setAccountArchived(id, false), archived);
  await settings.getByRole("button", { name: "Refresh", exact: true }).click();
  await row.locator('[data-change-available="change"]').waitFor();
  assert.equal(await h(() => window.harness.spellingReleasePending()), false);
  assert.equal(await h(() => window.harness.spellingReleaseDue()), false);
});

test("browser listings: Import retires a pending spelling release while the retry is still running", { skip }, async () => {
  await reset();
  const migrated = await h(() => window.harness.addAsset({ symbol: "exind", name: "EXAMPLE INDUSTRIES LTD" }));
  await dropFiles(S01());
  assert.equal(await settle(), "first-run");
  await firstRunPicking({ [ISIN.IND]: { search: "exind", pick: /\bexind\b/ } });
  await settleChecked();
  await h((id) => window.harness.deleteAsset(id), migrated);
  assert.equal((await pressImport("closed card spelling")).kind, "failed");
  assert.equal(await frame.locator("[data-outcome]").getAttribute("data-error"), "listing-spelling");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  const settings = frame.getByRole("region", { name: "Settings" });
  const accountId = await accountOf();
  assert.equal(await mappingRow(ISIN.IND).locator("[data-listing-card]").count(), 0);
  assert.equal(await h(() => window.harness.spellingReleasePending()), false);
  await h((id) => window.harness.holdCalls("listActivities", id, "release status", undefined, "before", () =>
    document.querySelector('section[aria-label="Settings"]')?.hasAttribute("data-settings-release") && !document.querySelector("[data-writing]")), accountId);
  await accountRow().getByRole("button", { name: "Release the unfinished import" }).click();
  await frame.waitForFunction(() => window.harness.heldCalls("release status") === 1);
  await frame.waitForFunction(() => { const b = document.querySelector("[data-import]"); return b && !b.disabled; });
  assert.equal(await h(() => window.harness.spellingReleasePending()), true);
  assert.equal(await h(() => window.harness.spellingReleaseDue()), false);
  assert.equal(await settings.getAttribute("data-settings-scanning"), "");
  assert.equal(await settings.getAttribute("aria-busy"), "false");
  assert.ok(await h(() => window.harness.settingsDeadlines()) > 0);

  await h(() => window.harness.holdCalls("checkImport", undefined, "retry import"));
  await frame.locator("[data-import]").click();
  await frame.waitForFunction(() => window.harness.heldCalls("retry import") === 1);
  assert.equal(await frame.locator("[data-stage]").count(), 1);
  assert.equal(await frame.locator('[data-outcome="failed"][data-error="listing-spelling"]').count(), 0);
  assert.equal(await h(() => window.harness.spellingReleasePending()), false);
  assert.equal(await h(() => window.harness.spellingReleaseDue()), false);
  await h(() => { window.harness.releaseCalls("release status"); window.harness.releaseCalls("retry import"); });
  await frame.locator('[data-outcome="failed"][data-error="listing-spelling"]').waitFor();
  assert.equal(await h(() => window.harness.spellingReleasePending()), false);
});

test("browser listings: the spelling observer filters unrelated attributes and skips Change queries without a release", { skip }, async () => {
  await reset();
  const settings = frame.getByRole("region", { name: "Settings" });
  await settings.getByText("No listing is confirmed yet.", { exact: true }).waitFor();
  await h(() => {
    const query = document.querySelector;
    window.spellingObserverOriginal = query;
    window.spellingObserverDescriptor = Object.getOwnPropertyDescriptor(document, "querySelector");
    window.spellingObserverQueries = { settings: 0, change: 0 };
    document.querySelector = (selector) => {
      if (selector === 'section[aria-label="Settings"]') window.spellingObserverQueries.settings++;
      if (selector.includes("[data-change-listing]") || selector.includes("[data-change-available") || selector.includes("[data-mapping-detail=") && selector.includes("[data-listing-card]")) window.spellingObserverQueries.change++;
      return query.call(document, selector);
    };
  });
  try {
    await h(async () => {
      document.body.setAttribute("data-unrelated-observer", "1");
      await Promise.resolve();
    });
    assert.deepEqual(await h(() => window.spellingObserverQueries), { settings: 0, change: 0 });
    assert.equal(await h(() => window.harness.spellingReleasePending()), false);
    assert.deepEqual(await h(() => window.spellingObserverQueries), { settings: 1, change: 0 });
    await h(() => document.body.setAttribute("aria-disabled", "false"));
    await frame.waitForFunction(() => window.spellingObserverQueries.settings === 2, null, { timeout: 2_000 });
    assert.deepEqual(await h(() => window.spellingObserverQueries), { settings: 2, change: 0 });
  } finally {
    assert.equal(await h(() => {
      const own = window.spellingObserverDescriptor;
      if (own) Object.defineProperty(document, "querySelector", own);
      else delete document.querySelector;
      document.body.removeAttribute("data-unrelated-observer");
      document.body.removeAttribute("aria-disabled");
      const restored = document.querySelector === window.spellingObserverOriginal
        && Object.hasOwn(document, "querySelector") === Boolean(own)
        && !document.body.hasAttribute("data-unrelated-observer") && !document.body.hasAttribute("aria-disabled");
      delete window.spellingObserverOriginal;
      delete window.spellingObserverDescriptor;
      delete window.spellingObserverQueries;
      return restored;
    }), true);
  }
});

// ---------------------------------------------------------------------------------------------------
// Races, refusals and failures (Codex round 1)

test("browser race: no drop replaces the one shown while a Settings release runs; its follow-up checks the drop shown, importing nothing", { skip }, async () => {
  await reset();
  await check(S01(), "race: first run");
  // The import fails after staging, before anything is sent: an unsent batch, releasable.
  await h(() => window.harness.failNext("checkImport"));
  const failed = await pressImport("race: staged");
  assert.equal(failed.kind, "failed");
  assert.equal(failed.batchOpen, "true");
  const accountId = await accountOf();
  // The release, its panel read held (only the panel reads the listings' index): it holds the turn,
  // so the drop zone is off, and a drop (a file that isn't a report) reads nothing.
  await h(() => window.harness.holdCalls("storageGet", "isins"));
  // A retry in the same event loop turn also waits, before the disabled buttons reach the DOM.
  await h(() => {
    const retry = document.querySelector("[data-outcome] button");
    const release = [...document.querySelectorAll("button")].find((b) => b.textContent === "Release the unfinished import");
    release.click();
    retry.click();
  });
  await frame.waitForFunction(() => window.harness.heldCalls() > 0, null, { timeout: 30_000 });
  assert.equal(await frame.locator('input[type="file"]').isDisabled(), true, "the drop zone is off");
  const started = (await h(() => window.harness.workers())).started;
  await dropFiles(["not,a,report\n"]).catch(() => {});
  await sleep(500);
  assert.equal((await h(() => window.harness.workers())).started, started, "the drop wasn't read");
  assert.equal(await frame.locator('[data-outcome="failed"]').count(), 1, "the failed import's outcome still shows");
  assert.equal(await frame.locator('[data-outcome="failed"]').getByRole("button", { name: "Check again" }).isDisabled(), true);
  await h(() => window.harness.releaseCalls());
  await h(() => window.harness.clearHooks());
  // Its follow-up checks the drop shown (S01, its batch released): importable again, nothing imported.
  await settleChecked();
  assert.equal((await screen()).importEnabled, true);
  assert.equal(await h((id) => window.harness.addonRows(id), accountId), 0, "nothing imported");
});

test("browser turns: release waits for a check to finish", { skip }, async () => {
  await reset();
  await check(S01(), "post-release refresh: first run");
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("post-release refresh: staged")).batchOpen, "true");
  await h((id) => window.harness.addSavedAccount(id, "Alpha", 1), await accountOf());
  await check(S01(), "post-release refresh: show Alpha", { firstRun: false });
  const release = namedRow("Alpha").getByRole("button", { name: "Release the unfinished import" });
  await release.waitFor();

  await h(() => window.harness.holdCalls("timezone", undefined, "check"));
  await dropFiles(S01());
  await frame.waitForFunction(() => window.harness.heldCalls("check") > 0);
  await button("Cancel").click();
  await h(() => window.harness.releaseCalls("check"));
  await h(() => window.harness.holdCalls("timezone", undefined, "retry"));
  await h(() => {
    const buttons = [...document.querySelectorAll("button")];
    const retry = buttons.find((button) => button.textContent === "Check again");
    const row = [...document.querySelectorAll('ul[aria-label="Accounts with a saved history"] > li')].find((item) => item.textContent.includes("Alpha"));
    const release = [...row.querySelectorAll("button")]
      .find((button) => button.textContent === "Release the unfinished import");
    retry.click();
    release.click();
  });
  await frame.waitForFunction(() => window.harness.heldCalls("retry") > 0);
  assert.equal(await release.isDisabled(), true);
  assert.equal(await frame.locator("[data-writing]").count(), 0);
  await h(() => window.harness.releaseCalls("retry"));
  await settleChecked();
  assert.equal(await release.isEnabled(), true);
  await release.click();
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await settleChecked();
});

test("browser turns: unmount aborts the Settings deadline", { skip }, async () => {
  await reset();
  await check(S01(), "unmount: first run");
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("unmount: staged")).batchOpen, "true");
  await h(() => window.harness.reload());
  await frame.locator('[data-drop-id="0"] input[type="file"]').waitFor();
  await frame.locator("[data-outcome]").waitFor({ state: "detached" });
  const release = accountRow().getByRole("button", { name: "Release the unfinished import" });
  await release.waitFor();
  await h(() => window.harness.holdCalls("storageGet", "isins"));
  await release.click();
  await frame.waitForFunction(() => window.harness.heldCalls() === 1);
  assert.equal(await h(() => window.harness.settingsDeadlines()), 1);
  await h(() => window.harness.unmount());
  await frame.getByRole("region", { name: "Settings" }).waitFor({ state: "detached" });
  await frame.waitForFunction(() => window.harness.settingsDeadlines() === 0, null, { timeout: 4_000 });
  assert.equal(await h(() => window.harness.heldCalls()), 1, "the unmounted panel did not start another read");
  await h(() => window.harness.releaseCalls());
});

for (const retireBy of ["release", "new drop"]) test(`browser: a listing confirmation keeps its refusal until ${retireBy}`, { skip }, async () => {
  await reset();
  await check(S01(), "listing confirmation refusal: first run");
  await changeListing(ISIN.IND);
  const card = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await card.getByRole("textbox").fill("EXALTERNATE");
  await h(() => window.harness.addAsset({ symbol: "EXALTERNATE" }));
  await card.getByRole("button", { name: "Search", exact: true }).click();
  await card.getByRole("radio", { name: /\bEXALTERNATE\b/ }).check();
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("listing confirmation refusal: staged")).batchOpen, "true");
  await h(() => window.harness.failListingsIndex());
  await card.getByRole("button", { name: "Confirm this listing" }).click();
  const settings = frame.getByRole("region", { name: "Settings" });
  await settings.getByText("Couldn't read the confirmed listings.").waitFor();
  const refusal = /An import is unfinished, so listings can't be changed until it's finished or released/;
  await mappingRow(ISIN.IND).getByRole("alert").filter({ hasText: refusal }).waitFor();
  assert.equal(await settings.getByRole("table", { name: "Confirmed listings" }).isVisible(), false);
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await settleChecked();
  if (retireBy === "new drop") {
    await dropFiles(["not,a,report\n"]);
    await frame.locator('[data-verdict="differs"]').waitFor();
    assert.equal(await settings.getByText(refusal).count(), 0);
    await settings.getByText("Couldn't read the confirmed listings.").waitFor();
    return;
  }
  await h((id) => {
    window.harness.clearHooks();
    window.harness.failAccountRecord(id);
  }, await accountOf());
  // A successful retry restores the same open card and its refusal.
  const retry = settings.getByRole("button", { name: "Refresh", exact: true });
  await retry.evaluateAll((buttons) => buttons[0]?.click());
  await mappingRow(ISIN.IND).getByRole("button", { name: "Close" }).waitFor();
  assert.equal(await settings.getByText(refusal).count(), 1);
  await settings.getByText("Couldn't read the accounts with a saved history.").waitFor();
  await h(() => {
    window.harness.clearHooks();
    window.harness.failListingsIndex();
  });
  await retry.click();
  await settings.getByText("Couldn't read the confirmed listings.").waitFor();
  await mappingRow(ISIN.IND).getByText(refusal).waitFor();
  await settings.getByRole("button", { name: "Release the unfinished import" }).click();
  await settings.getByText("Released: the unfinished import is cleared.").waitFor();
  assert.equal(await settings.getByText(refusal).count(), 0, "release retired the refusal");
});

test("browser turns: the old listing row's automatic search leaves the replacement card's refusal alone", { skip }, async () => {
  await reset();
  await check(S01(), "listing row race: first run");
  await h(() => window.harness.holdCalls("listAccounts", undefined, "old row"));
  const row = mappingRow(ISIN.IND);
  await clickRowAction(row);
  await frame.waitForFunction(() => window.harness.heldCalls("old row") === 1);
  await h(() => window.harness.clearHooks());
  await h(() => window.harness.holdCalls("timezone", undefined, "check"));
  await dropFiles(S01());
  await frame.waitForFunction(() => window.harness.heldCalls("check") > 0);
  await h(() => window.harness.releaseCalls("check"));
  await settleChecked();
  const settings = frame.getByRole("region", { name: "Settings" });
  await changeListing(ISIN.IND);
  const card = row.locator("[data-listing-card]");
  await h(() => window.harness.addAsset({ symbol: "EXALTERNATE" }));
  await card.getByRole("textbox").fill("EXALTERNATE");
  await card.getByRole("button", { name: "Search", exact: true }).click();
  await card.getByRole("radio", { name: /\bEXALTERNATE\b/ }).check();
  await h((isin) => window.harness.claimListing(isin, "EXALTERNATE"), ISIN.POW);
  await h(() => {
    window.harness.holdCalls("storageGet", "isins", "read-back");
    window.harness.failListingsIndex();
  });
  await card.getByRole("button", { name: "Confirm this listing" }).click();
  const reason = "Something this confirmation depends on changed";
  const refusal = card.getByText(reason);
  await refusal.waitFor();
  await frame.waitForFunction(() => window.harness.heldCalls("read-back") === 1);
  const searches = await h(() => window.harness.calls().filter((name) => name === "searchTicker").length);
  await h(() => window.harness.releaseCalls("old row"));
  await h(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(await h(() => window.harness.calls().filter((name) => name === "searchTicker").length), searches);
  assert.equal(await refusal.count(), 1);
  await h(() => window.harness.releaseCalls("read-back"));
  await settings.getByText("Couldn't read the confirmed listings.").waitFor();
  await row.getByRole("alert").filter({ hasText: reason }).waitFor();
});

for (const refresh of ["retry", "refresh on reload"]) {
  test(`browser turns: releasing an unfinished import stops a pending Settings ${refresh}`, { skip }, async () => {
    await reset();
    await check(S01(), "release during Settings refresh setup");
    await h(() => window.harness.failNext("checkImport"));
    assert.equal((await pressImport("release during Settings refresh: staged")).batchOpen, "true");
    await frame.locator("[data-writing]").waitFor({ state: "detached" });
    await h((id) => {
      window.harness.holdCalls("storageGet", "isins", "settings index");
      window.harness.holdCalls("storageDelete", `account:${id}`, "release record");
    }, await accountOf());
    if (refresh === "retry") {
      await frame.getByRole("region", { name: "Settings" }).getByRole("button", { name: "Refresh", exact: true }).click();
    } else {
      await h(() => window.harness.reload());
    }
    await frame.waitForFunction(() => window.harness.heldCalls("settings index") === 1);
    await button("Release the unfinished import").click();
    await frame.waitForFunction(() => window.harness.heldCalls("release record") === 1);
    await frame.locator("[data-writing]").waitFor();
    const followUps = await h(async () => {
      const before = window.harness.calls().length;
      window.harness.releaseCalls("settings index");
      await new Promise((resolve) => setTimeout(resolve, 0));
      return window.harness.calls().slice(before);
    });
    assert.deepEqual(followUps, [], "the refresh issued reads after Release claimed the turn");
    await h(() => window.harness.releaseCalls("release record"));
    await frame.getByText("Released: the unfinished import is cleared.", { exact: true }).waitFor();
    await frame.locator("[data-writing]").waitFor({ state: "detached" });
    await waitAction(ISIN.IND);
    assert.equal(await pencil(ISIN.IND).isEnabled(), true);
  });
}

test("browser turns: taking a write turn cancels a late Fix account lookup", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  const other = await h((id) => {
    window.harness.addAsset({ symbol: "EXFIXNEW" });
    return window.harness.addSavedAccount(id, "Beta", 1);
  }, accountId);
  const dialog = await repairDialog();
  await clearRepairActivities(dialog, accountId);
  await h((id) => window.harness.interruptFinalForget(id, true, true), accountId);
  await dialog.getByRole("button", { name: "Forget and switch listing" }).click();
  await dialog.getByRole("alert").filter({ hasText: /storage\.delete/ }).waitFor();

  const check = dialog.getByRole("button", { name: "Check again" });
  const ready = check.and(frame.locator("button:enabled"));
  const reimport = mappingRow(ISIN.IND).getByText("Re-import from inception for PMS.", { exact: true });
  await ready.waitFor();
  await h(({ id, other }) => {
    window.harness.clearHooks();
    window.harness.holdCalls("storageGet", `account:${id}`, "omitted record");
    window.harness.holdCalls("storageDelete", `account:${other}`, "other Forget");
  }, { id: accountId, other });
  await check.click();
  await frame.waitForFunction(() => window.harness.heldCalls("omitted record") === 1);
  await dialog.getByText("Unarchive or activate the account in Wealthfolio, then check again.").waitFor();
  await ready.waitFor();

  await namedRow("Beta").getByRole("button", { name: "Forget this account…" }).click();
  await namedRow("Beta").getByRole("button", { name: "Forget it" }).click();
  await frame.waitForFunction(() => window.harness.heldCalls("other Forget") === 1);
  try {
    await h(() => window.harness.releaseCalls("omitted record"));
    await assert.rejects(reimport.waitFor({ timeout: 500 }), { name: "TimeoutError" });
    assert.equal(await frame.locator("[data-writing]").count(), 1);
  } finally {
    await h(() => window.harness.releaseCalls("other Forget"));
  }
  await reimport.waitFor();
});

test("browser turns: Import cancels pending Settings Change checks and searches", { skip }, async () => {
  await reset();
  await check(S01(), "import during Settings row reads");
  await changeListing(ISIN.ETF);
  const picker = mappingRow(ISIN.ETF).locator("[data-listing-card]");
  await picker.getByRole("radio", { name: /\bEXETF\b/ }).waitFor();
  await h(() => window.harness.holdCalls("searchTicker", "EXETF.NS", "old search"));
  await picker.getByRole("textbox").fill("EXETF.NS");
  await picker.getByRole("button", { name: "Search", exact: true }).click();
  await frame.waitForFunction(() => window.harness.heldCalls("old search") === 1);

  await h(() => window.harness.holdCalls("listAccounts", undefined, "change accounts"));
  const row = mappingRow(ISIN.IND);
  const change = pencil(ISIN.IND);
  await clickAction(ISIN.IND);
  await frame.waitForFunction(() => window.harness.heldCalls("change accounts") === 1);
  await h(() => {
    window.harness.clearHooks();
    window.harness.holdCalls("timezone", undefined, "import rerun");
  });
  await frame.locator("[data-import]").click();
  await frame.waitForFunction(() => window.harness.heldCalls("import rerun") === 1);
  const followUps = await h(async () => {
    const before = window.harness.calls().length;
    window.harness.releaseCalls("change accounts");
    window.harness.releaseCalls("old search");
    await new Promise((resolve) => setTimeout(resolve, 0));
    return window.harness.calls().slice(before);
  });
  assert.deepEqual(followUps, [], "the cancelled row reads issued no follow-ups during Import");
  await row.getByText("Checking whether this listing can change…").waitFor({ state: "detached" });
  await picker.waitFor({ state: "detached" });

  await h(() => {
    window.harness.failNext("listAccounts");
    window.harness.releaseCalls("import rerun");
  });
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await change.and(frame.locator("button:enabled")).waitFor();
  await h(() => window.harness.holdCalls("listAccounts", undefined, "retry change accounts"));
  await clickAction(ISIN.IND);
  const reopened = row.locator("[data-listing-card]");
  await frame.waitForFunction((isin) => window.harness.heldCalls("retry change accounts") === 1 ||
    document.querySelector(`[data-mapping-detail="${isin}"] [data-listing-card]`) !== null, ISIN.IND);
  assert.equal(await h(() => window.harness.heldCalls("retry change accounts")), 1, "the retried Change runs a fresh account check");
  assert.equal(await reopened.count(), 0, "the card waits for the account reply");
  await h(() => window.harness.releaseCalls("retry change accounts"));
  await reopened.waitFor();
});

test("browser turns: the cold BSE discrepancy lookup waits for the post-write check", { skip }, async () => {
  await reset();
  await h(() => window.harness.watchExchangeTable(false));
  await dropFiles(S01());
  await firstRunPicking({
    [ISIN.IND]: { pick: /\bEXIND\b/ },
    [ISIN.POW]: { search: "EXPOW", pick: /NSE · EXPOW\b/ },
    [ISIN.ETF]: { pick: /\bEXETF\b/ },
  });
  await settleChecked();
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("cold BSE lookup: staged")).batchOpen, "true");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });

  await h((isin) => {
    window.harness.claimListing(isin, "999901", "XBOM");
    window.exchangeTableReads = window.harness.watchExchangeTable();
    window.harness.holdCalls("timezone", undefined, "release check");
  }, ISIN.POW);
  await button("Release the unfinished import").click();
  await frame.waitForFunction(() => window.harness.heldCalls("release check") === 1);
  await mappingRow(ISIN.POW).getByRole("rowheader", { name: "999901" }).waitFor();
  assert.equal(await frame.locator("[data-writing]").count(), 1);
  assert.deepEqual(await h(() => window.exchangeTableReads), [], "the BSE row appeared without reading the exchange table yet");

  await h(() => window.harness.releaseCalls("release check"));
  await mappingRow(ISIN.POW).getByText("The current exchange table lists BSE scrip EXPOW for this ISIN.").waitFor();
  assert.deepEqual(await h(() => window.exchangeTableReads), [false]);
});

test("browser turns: a release read-back can settle while an older Settings retry is still pending", { skip }, async () => {
  await reset();
  await check(S01(), "superseded retry setup");
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("superseded retry: staged")).batchOpen, "true");
  await h(() => window.harness.failListingsIndex());
  await h(() => window.harness.reload());
  const settings = frame.getByRole("region", { name: "Settings" });
  const retry = settings.getByRole("button", { name: "Refresh", exact: true });
  const release = settings.getByRole("button", { name: "Release the unfinished import" });
  await release.waitFor();
  await h(() => {
    window.harness.clearHooks();
    window.harness.holdCalls("storageGet", "isins", "old retry");
    window.harness.failListingsIndex();
  });
  await retry.click();
  await frame.waitForFunction(() => window.harness.heldCalls("old retry") === 1);
  await h(() => window.harness.clearHooks());
  await release.click();
  await release.waitFor({ state: "detached" });
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  const listing = settings.locator("[data-mapping] button[aria-label^='Change listing for ']").first();
  await waitAction(ISIN.IND);
  assert.equal(await listing.isEnabled(), true);
  assert.equal(await h(() => window.harness.heldCalls("old retry")), 1);
  await h(() => window.harness.releaseCalls("old retry"));
  await sleep(100);
  assert.equal(await listing.isEnabled(), true, "the superseded failure did not erase the listings");
  assert.equal(await retry.count(), 1);
  assert.equal(await settings.getByText("Couldn't read the confirmed listings.").count(), 0);
});

test("browser turns: a held targeted listing read-back expires and Settings offers retry", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  await firstRunPicking({ [ISIN.ETF]: { search: "EXAMC", pick: /\bEXAMC\b/ } });
  await settleChecked();
  await changeListing(ISIN.ETF);
  const listing = mappingRow(ISIN.ETF).locator("[data-listing-card]");
  await listing.getByRole("radio", { name: /\bEXETF\b/ }).check();
  await h((isin) => {
    window.harness.speedUpSettingsDeadline();
    window.harness.holdListingReadBack(isin);
  }, ISIN.ETF);
  await listing.getByRole("button", { name: "Confirm this listing" }).click();
  await frame.waitForFunction(() => window.harness.heldCalls("targeted read-back") === 1);
  await frame.locator("[data-writing]").waitFor({ state: "detached", timeout: 4_000 });
  const settings = frame.getByRole("region", { name: "Settings" });
  await settings.getByText("Couldn't read the confirmed listings.").waitFor();
  assert.equal((await h((isin) => window.harness.mapping(isin), ISIN.ETF)).symbol, "EXETF");
  await settings.getByRole("button", { name: "Refresh", exact: true }).click();
  await settings.getByText("Couldn't read the confirmed listings.").waitFor({ state: "detached" });
  await h(() => window.harness.releaseCalls("targeted read-back"));
});

test("browser turns: a missing Settings reply expires and late data cannot restore the failed section", { skip }, async () => {
  await reset();
  await check(S01(), "missing Settings reply setup");
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("missing Settings reply: staged")).batchOpen, "true");
  const settings = frame.getByRole("region", { name: "Settings" });
  const release = settings.getByRole("button", { name: "Release the unfinished import" });
  const mapping = settings.locator("[data-mapping] button[aria-label^='Change listing for ']");
  await release.waitFor();
  await settingsBlock().waitFor();
  await h(() => {
    // Reload so the release has no drop to recheck, leaving the failed section visible.
    window.harness.reload();
  });
  await frame.locator("[data-outcome]").waitFor({ state: "detached" });
  await release.waitFor();
  await h(() => {
    window.harness.speedUpSettingsDeadline();
    window.harness.holdCalls("storageGet", "isins");
  });
  await release.click();
  await frame.waitForFunction(() => window.harness.heldCalls() === 1);
  await settings.getByText("Couldn't read the confirmed listings.").waitFor({ timeout: 4_000 });
  assert.equal(await settings.getByRole("button", { name: "Refresh", exact: true }).isEnabled(), true);
  assert.equal(await mapping.count(), 0);
  assert.equal(await release.count(), 0);
  assert.equal(await frame.locator('input[type="file"]').isEnabled(), true);
  await h(() => window.harness.releaseCalls());
  await sleep(100);
  assert.equal(await mapping.count(), 0, "the timed-out reply was ignored");
  await settings.getByRole("button", { name: "Refresh", exact: true }).click();
  await mapping.first().waitFor();
});

test("browser: Settings shows Release and Forget after a fresh listing read fails", { skip }, async () => {
  await reset();
  await check(S01(), "listing read failure: first run");
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("listing read failure: staged")).batchOpen, "true");
  await h(() => {
    window.harness.failListingsIndex();
    window.harness.reload();
  });
  const settings = frame.getByRole("region", { name: "Settings" });
  await settings.getByRole("alert").getByText("Couldn't read the confirmed listings.").waitFor();
  assert.equal(await settings.getByRole("button", { name: "Release the unfinished import" }).isEnabled(), true);
  assert.equal(await settings.getByRole("button", { name: "Forget this account…" }).isEnabled(), true);

  await h(() => {
    window.harness.clearHooks();
    window.harness.failNext("listAccounts");
    window.harness.reload();
  });
  await settings.getByRole("alert").getByText("Couldn't read the accounts with a saved history.").waitFor();
  await settings.getByText("Couldn't check which listings can change.", { exact: false }).waitFor();
  assert.equal(await settings.getByRole("table", { name: "Confirmed listings" }).isVisible(), true);
  for (const isin of Object.values(ISIN)) await assertChange(isin);
});

test("browser turns: a failed release read-back clears stale account rows and Change still checks for an unfinished import", { skip }, async () => {
  await reset();
  await check(S01(), "stale accounts setup");
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("stale accounts: staged")).batchOpen, "true");
  const other = await h((id) => {
    const copy = window.harness.addSavedAccount(id, "Alpha", 1);
    window.harness.reload();
    return copy;
  }, await accountOf());
  await frame.locator("[data-outcome]").waitFor({ state: "detached" });
  const release = namedRow("Alpha").getByRole("button", { name: "Release the unfinished import" });
  await release.waitFor();
  await h((id) => window.harness.failAccountsReadAfterRelease(id), other);
  await release.click();
  const settings = frame.getByRole("region", { name: "Settings" });
  await settings.getByText("Couldn't read the accounts with a saved history.").waitFor({ timeout: 4_000 });
  assert.equal(await settings.getByRole("button", { name: "Release the unfinished import" }).count(), 0);
  assert.equal(await settings.getByRole("button", { name: "Forget this account…" }).count(), 0);
  await settings.getByText("Couldn't check which listings can change.", { exact: false }).waitFor();
  const row = mappingRow(ISIN.IND);
  await pencil(ISIN.IND).waitFor();
  await clickRowAction(row);
  await settingsBlock().waitFor();
  assert.equal(await row.locator("[data-listing-card]").count(), 0);
});

test("browser turns: a held Settings enrichment leaves the file input free and stops when superseded", { skip }, async () => {
  await reset();
  await check(S01(), "enrichment turn setup");
  await h((id) => {
    let held = false;
    window.harness.holdCalls("assetProfile", undefined, "old enrichment", undefined, "before", () => {
      if (held || !window.harness.record(id)?.to) return false;
      held = true;
      return true;
    });
  }, await accountOf());
  assert.equal((await pressImport("separate enrichment")).kind, "imported");
  await frame.waitForFunction(() => window.harness.heldCalls("old enrichment") === 1);
  await frame.locator('input[type="file"]:enabled').waitFor({ state: "attached", timeout: 4_000 });
  await h((isin) => window.harness.editAssetForSettings(window.harness.mapping(isin).assetId, "EXAMPLE CURRENT SCAN", {}), ISIN.IND);
  await check(S03(), "next drop during enrichment", { firstRun: false });
  await mappingRow(ISIN.IND).getByRole("cell", { name: "EXAMPLE CURRENT SCAN" }).waitFor();
  const extra = await h(async () => {
    const before = window.harness.calls().length;
    window.harness.releaseCalls("old enrichment");
    await new Promise((resolve) => setTimeout(resolve, 0));
    return window.harness.calls().slice(before);
  });
  assert.deepEqual(extra, []);
});

test("browser turns: unavailable listing proof offers retry and Change runs the live guard", { skip }, async () => {
  await reset();
  const extraIsin = "INE000W01016";
  await h((isin) => window.harness.seedSettingsListings([
    { isin, symbol: "EXTEX", exchangeMic: "XNSE", name: "EXAMPLE TEXTILES LTD" },
  ]), extraIsin);
  await mappingTicker(extraIsin).waitFor();
  await imports("s01-inception", "s01");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  const settings = frame.getByRole("region", { name: "Settings" });
  const retry = settings.getByRole("button", { name: "Refresh", exact: true });
  const row = mappingRow(extraIsin);
  const proofNotice = settings.getByText(/Couldn't check which listings can change/);
  for (const problem of ["reject", "expire"]) {
    await h((problem) => {
      if (problem === "reject") window.harness.failNext("listActivities");
      else {
        window.harness.speedUpSettingsDeadline();
        window.harness.holdCalls("listActivities", undefined, "expired proof");
      }
      window.harness.reload();
    }, problem);
    await proofNotice.waitFor({ timeout: 4_000 });
    assert.equal(await settings.getByRole("table", { name: "Confirmed listings" }).isVisible(), true);
    assert.equal(await proofNotice.count(), 1);
    await pencil(extraIsin).hover();
    await frame.getByRole("tooltip").getByText("Not checked yet", { exact: true }).waitFor();
    await assertChange(extraIsin);
    await assertLocked(ISIN.IND);
    if (problem === "expire") {
      const extra = await h(async () => {
        const before = window.harness.calls().length;
        window.harness.releaseCalls("expired proof");
        await new Promise((resolve) => setTimeout(resolve, 0));
        return window.harness.calls().slice(before);
      });
      assert.deepEqual(extra, []);
      await h(() => window.harness.holdCalls("listActivities", undefined, "live change guard"));
      await clickAction(extraIsin);
      await frame.waitForFunction(() => window.harness.heldCalls("live change guard") === 1);
      assert.equal(await row.locator("[data-listing-card]").count(), 0);
      assert.equal(await h(() => window.harness.settingsDeadlines()), 0, "the guard has no Settings deadline");
      await h(() => window.harness.releaseCalls("live change guard"));
      await row.locator("[data-listing-card]").waitFor();
    }
    await retry.click();
    await proofNotice.waitFor({ state: "detached" });
    await frame.waitForFunction(() => window.harness.settingsDeadlines() === 0);
    assert.equal(await proofNotice.count(), 0);
    assert.equal(await retry.count(), 1);
  }
});

test("browser turns: the archive notice offers Fix only after the open Change card closes", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  await h((id) => {
    window.harness.deleteImportedRows(id);
    window.harness.addAsset({ symbol: "EXFIXNEW" });
    window.harness.reload();
  }, accountId);
  const row = mappingRow(ISIN.IND);
  await changeListing(ISIN.IND);
  const card = row.locator("[data-listing-card]");
  await card.getByRole("radio", { name: /Current/ }).waitFor();
  await card.getByRole("textbox").fill("EXFIXNEW");
  await card.getByRole("button", { name: "Search", exact: true }).click();
  await card.getByRole("radio", { name: /EXFIXNEW/ }).check();

  await h((id) => window.harness.setAccountArchived(id, true), accountId);
  await card.getByRole("button", { name: "Confirm this listing" }).click();
  await card.getByRole("alert").filter({ hasText: "There are archived accounts that may hold PMS trades. Close this card and press Refresh." }).waitFor();
  await button("Refresh").click();
  await row.getByRole("button", { name: "Check archived accounts" }).waitFor();
  assert.equal(await card.isVisible(), true);
  assert.equal(await actionEnabled(lock(ISIN.IND)), false, "one change at a time");
  await row.getByRole("button", { name: "Close", exact: true }).click();
  await waitAction(ISIN.IND, "Fix");
  await lock(ISIN.IND).hover();
  await frame.getByRole("tooltip").getByText("There are archived accounts that may hold PMS trades.", { exact: true }).waitFor();
  await clickAction(ISIN.IND, "Fix");
  await row.getByText("An archived account may hold trades for this listing. Pick the right listing here; the next step names the archived accounts.", { exact: true }).waitFor();
});

test("browser turns: an unfinished import still blocks Change when listing proof expires", { skip }, async () => {
  await reset();
  await check(S01(), "unfinished import before expiry");
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("unfinished import before expiry: staged")).batchOpen, "true");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await h(() => {
    window.harness.speedUpSettingsDeadline();
    window.harness.holdCalls("listActivities", undefined, "blocked proof");
    window.harness.reload();
  });
  await frame.waitForFunction(() => window.harness.heldCalls("blocked proof") === 1);
  const block = settingsBlock();
  await block.waitFor({ timeout: 4_000 });
  assert.equal(await frame.getByRole("region", { name: "Settings" }).getByRole("button", { name: "Refresh", exact: true }).isEnabled(), true);
  assert.equal(await controlOff(ISIN.IND), true);
  await h(() => window.harness.releaseCalls("blocked proof"));
});

test("browser turns: a later account read failure preserves the unfinished import block", { skip }, async () => {
  await reset();
  await check(S01(), "unfinished import before a later account read fails");
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("later account read failure: staged")).batchOpen, "true");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  const other = await h((id) => window.harness.addSavedAccount(id, "Beta", 1), await accountOf());
  const settings = frame.getByRole("region", { name: "Settings" });
  const block = settingsBlock();
  for (const failure of ["reject", "expire"]) {
    await h(({ other, failure }) => {
      window.harness.clearHooks();
      if (failure === "reject") window.harness.failAccountRecord(other);
      else {
        window.harness.speedUpSettingsDeadline();
        window.harness.holdCalls("storageGet", `account:${other}`, "later record");
      }
      window.harness.reload();
    }, { other, failure });
    // reload() schedules a remount: wait for the new scan to reach the held read, so the checks
    // below can't match the previous iteration's notices.
    if (failure === "expire") await frame.waitForFunction(() => window.harness.heldCalls("later record") === 1);
    await settings.getByText("Couldn't read the accounts with a saved history.").waitFor({ timeout: 4_000 });
    await block.or(settings.getByText("Couldn't check which listings can change.", { exact: false })).waitFor({ timeout: 4_000 });
    assert.equal(await block.count(), 1, `${failure}: the earlier record still blocks Change`);
    assert.equal(await settings.getByRole("table", { name: "Confirmed listings" }).isVisible(), true);
    assert.equal(await settings.getByRole("button", { name: "Refresh", exact: true }).isEnabled(), true);
    assert.equal(await controlOff(ISIN.IND), true);
    if (failure === "expire") {
      assert.equal(await h(() => window.harness.heldCalls("later record")), 1);
      await h(() => window.harness.releaseCalls("later record"));
    }
  }
});

test("browser turns: stalled display data leaves listing proof and other names available", { skip }, async () => {
  await reset();
  await h((isin) => {
    window.harness.speedUpSettingsDeadline();
    window.harness.holdCalls("storageGet", `listing-name:${isin.IND}`, "late name");
    window.harness.holdCalls("assetProfile", undefined, "late profile");
    window.harness.seedSettingsListings([
      { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "EXAMPLE LATE NAME" },
      { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "EXAMPLE READY NAME" },
      { isin: isin.ETF, symbol: "EXETF", exchangeMic: "XNSE", name: "EXAMPLE LATE PROFILE", recorded: true },
    ]);
    window.harness.editAssetForSettings(window.harness.mapping(isin.ETF).assetId, "EXAMPLE LATE PROFILE", {
      overrides: { YAHOO: { type: "equity_symbol", symbol: "EXETF-FIXTURE.NS" } },
    });
  }, ISIN);
  await frame.waitForFunction(() => window.harness.heldCalls("late name") === 1);
  const change = pencil(ISIN.IND);
  await change.waitFor({ timeout: 4_000 });
  await mappingRow(ISIN.POW).getByRole("cell", { name: "EXAMPLE READY NAME" }).waitFor({ timeout: 4_000 });
  assert.equal(await h(() => window.harness.heldCalls("late profile")), 1);
  await assertChange(ISIN.ETF);
  await frame.waitForFunction(() => window.harness.settingsDeadlines() === 0);
  await h(async () => {
    window.harness.releaseCalls("late name");
    window.harness.releaseCalls("late profile");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await assertChange(ISIN.IND);
  const settings = frame.getByRole("region", { name: "Settings" });
  assert.equal(await settings.getByRole("button", { name: "Refresh", exact: true }).count(), 1);
  assert.equal(await settings.getByText(/Couldn't check which listings can change/).count(), 0);
  assert.equal(await settings.getByText(/EXAMPLE LATE|EXETF-FIXTURE/).count(), 0);
  await pencil(ISIN.IND).hover();
  await frame.getByRole("tooltip").getByText("Change listing", { exact: true }).waitFor({ timeout: 4_000 });
  assert.equal(await frame.getByRole("tooltip").getByText("Not checked yet", { exact: true }).count(), 0);
});

test("browser race: a cancelled check past its analysis, still reading Wealthfolio, shows nothing", { skip }, async () => {
  await reset();
  await imports("s01-inception", "s01");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  // Hold the check's profile read after analysis. The Settings refresh also reads profiles
  // before the check begins.
  const before = (await h(() => window.harness.workers())).started;
  await h((before) => window.harness.holdCalls("assetProfile", undefined, "", undefined, "before",
    () => window.harness.workers().started >= before + 2), before);
  await dropFiles(S03());
  await frame.waitForFunction(() => window.harness.heldCalls() > 0, null, { timeout: 60_000 });
  const jobs = await h(() => window.harness.workers());
  assert.ok(jobs.started >= before + 2 && jobs.live === 0, `the drop's read and analysis ended in workers first (${JSON.stringify(jobs)})`);
  assert.equal(await frame.locator("[data-verdict]").count(), 0, "the check is still running");
  await button("Cancel").click();
  await h(() => window.harness.releaseCalls());
  await sleep(1_500);
  await h(() => window.harness.clearHooks());
  assert.equal(await frame.locator("[data-verdict]").count(), 0, "the cancelled check stayed retired");
  assert.equal(await frame.locator("[data-import]:enabled").count(), 0);
});

test("browser turns: while an import runs, Settings is off: Close, Keep it and Refresh too", { skip }, async () => {
  await reset();
  await check(S01(), "off: first run");
  await changeListing(ISIN.IND);
  await mappingRow(ISIN.IND).getByRole("button", { name: "Close" }).waitFor();
  // A listing change whose panel account read fails: Refresh shows.
  await changeListing(ISIN.ETF);
  const etf = mappingRow(ISIN.ETF).locator("[data-listing-card]");
  await etf.getByRole("textbox").fill("EXAMC");
  await etf.getByRole("button", { name: "Search", exact: true }).click();
  await etf.getByRole("radio", { name: /\bEXAMC\b/ }).check();
  await h(({ account, isin }) => {
    const unreadableAccount = window.harness.addSavedAccount(account, "Alpha", 1);
    window.harness.afterListingChange(isin, { unreadableAccount });
  }, { account: await accountOf(), isin: ISIN.ETF });
  await etf.getByRole("button", { name: "Confirm this listing" }).click();
  const settings = frame.locator('section[aria-label="Settings"]');
  await settings.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  await settleChecked();
  const ticker = settings.getByRole("button", { name: "Filter Ticker" });
  await ticker.click();
  await frame.getByRole("dialog", { name: "Filter Ticker" }).getByRole("checkbox", { name: "EXPOW" }).uncheck();
  await ticker.click();
  // The import, slowed: everything in Settings is off while it runs.
  await h(() => window.harness.setLatency(40));
  await frame.locator("[data-import]").click();
  await frame.locator("[data-stage]").waitFor();
  for (const name of ["Refresh", "Close", "Ticker"]) {
    const buttons = await settings.getByRole("button", { name, exact: true }).all();
    assert.ok(buttons.length > 0, `${name} shows`);
    for (const b of buttons) assert.equal(await b.isDisabled(), true, name);
  }
  assert.equal(await settings.getByRole("button", { name: "About Refresh" }).isEnabled(), true);
  assert.equal(await settings.getByRole("button", { name: "Remove Ticker filter" }).isDisabled(), true);
  assert.equal(await settings.getByRole("button", { name: "Clear all filters" }).isDisabled(), true);
  await frame.locator("[data-outcome]").waitFor({ timeout: 60_000 });
  await h(() => window.harness.clearHooks());
  // The next drop's import, with a Forget confirmation open: Keep it is off too.
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.equal(await settings.getByRole("button", { name: "Remove Ticker filter" }).isEnabled(), true);
  assert.equal(await settings.getByRole("button", { name: "Clear all filters" }).isEnabled(), true);
  await check(S03(), "off: next", { firstRun: false });
  await accountRow().getByRole("button", { name: "Forget this account…" }).click();
  await settings.getByRole("button", { name: "Keep it" }).waitFor();
  await h(() => window.harness.setLatency(40));
  await frame.locator("[data-import]").click();
  await frame.locator("[data-stage]").waitFor();
  assert.equal(await settings.getByRole("button", { name: "Keep it" }).isDisabled(), true);
  assert.equal(await settings.getByRole("button", { name: "Forget it" }).isDisabled(), true);
  await frame.locator("[data-outcome]").waitFor({ timeout: 60_000 });
  await h(() => window.harness.clearHooks());
});

test("browser turns: Import waits for Settings' writes: off while a listing change or a Forget writes", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  assert.equal(await settle(), "first-run");
  await firstRunPicking({ [ISIN.ETF]: { search: "EXAMC", pick: /\bEXAMC\b/ } });
  await settleChecked();
  const settings = frame.locator('section[aria-label="Settings"]');
  const ticker = settings.getByRole("button", { name: "Filter Ticker" });
  await ticker.click();
  await frame.getByRole("dialog", { name: "Filter Ticker" }).getByRole("checkbox", { name: "EXPOW" }).uncheck();
  await ticker.click();
  // The write finishes its read-back before the check takes over. Import stays off through both.
  await h(() => window.harness.watchTurnEnds());
  // A listing change, slowed: Import is off while it writes.
  await changeListing(ISIN.ETF);
  const etf = mappingRow(ISIN.ETF).locator("[data-listing-card]");
  await etf.getByRole("radio", { name: /\bEXETF\b/ }).check();
  await h(() => window.harness.setLatency(150));
  await h((isin) => window.harness.holdCalls("listAccounts", undefined, "listing read-back", isin), ISIN.ETF);
  await etf.getByRole("button", { name: "Confirm this listing" }).click();
  await frame.locator("[data-writing]").waitFor();
  assert.equal(await frame.locator("[data-import]").isDisabled(), true, "Import waits for the listing change");
  assert.equal(await settings.getByRole("button", { name: "Remove Ticker filter" }).isDisabled(), true);
  assert.equal(await settings.getByRole("button", { name: "Clear all filters" }).isDisabled(), true);
  await frame.waitForFunction(() => window.harness.heldCalls("listing read-back") > 0);
  assert.equal(await frame.getByText("Listing changed; checking the files again.", { exact: true }).count(), 0);
  await h(() => window.harness.releaseCalls("listing read-back"));
  await frame.locator("[data-writing]").waitFor({ state: "detached", timeout: 30_000 });
  await h(() => window.harness.clearHooks());
  await settleChecked();
  assert.equal(await frame.locator("[data-import]").isEnabled(), true, "and comes back on after it");
  assert.deepEqual(await h(() => window.harness.checkOwners()), ["settings"]);
  assert.deepEqual(await h(() => window.harness.turnEnds()), [{ checking: false, importEnabled: true }], "the listing change's turn ended after its re-check");
  // Imported; the next drop checked. A Forget, slowed: Import is off while it runs.
  assert.equal((await pressImport("turns: import")).kind, "imported");
  await check(S03(), "turns: next", { firstRun: false });
  assert.equal(await frame.locator("[data-import]").isEnabled(), true);
  await h(() => window.harness.watchTurnEnds());
  await h(() => window.harness.setLatency(150));
  await accountRow().getByRole("button", { name: "Forget this account…" }).click();
  await settings.getByRole("button", { name: "Forget it" }).click();
  await frame.locator("[data-writing]").waitFor();
  assert.equal(await frame.locator("[data-import]").isDisabled(), true, "Import waits for Forget");
  await frame.locator("[data-writing]").waitFor({ state: "detached", timeout: 30_000 });
  await h(() => window.harness.clearHooks());
  assert.deepEqual(await h(() => window.harness.turnEnds()), [{ checking: false, importEnabled: true }], "Forget's turn ended after its re-check");
});

/** A row of Settings' saved-history list, by its account's name. */
const namedRow = (name) => frame.locator('ul[aria-label="Accounts with a saved history"] > li').filter({ hasText: name });

test("browser turns: a Forget confirmation stays with its account when a row appears above it, and forgets that account", { skip }, async () => {
  await reset();
  await imports("s01-inception", "s01");
  const pms = await accountOf();
  const beta = await h((id) => window.harness.addSavedAccount(id, "Beta", 1), pms);
  const gamma = await h((id) => window.harness.addSavedAccount(id, "Gamma", 2), pms);
  // The next drop's check reads Settings again: PMS, Beta, Gamma. Gamma's confirmation opened.
  await check(S03(), "forget rows: next", { firstRun: false });
  await namedRow("Gamma").getByRole("button", { name: "Forget this account…" }).click();
  await namedRow("Gamma").getByRole("alertdialog", { name: "Forget this account?" }).waitFor();
  // An account with a saved history appears first (another import, say); the panel reads again.
  await h((id) => window.harness.addSavedAccount(id, "Alpha", 0), pms);
  await check(S03(), "forget rows: again", { firstRun: false });
  await namedRow("Alpha").waitFor();
  assert.equal(await namedRow("Gamma").getByRole("alertdialog").count(), 1, "the confirmation stays with Gamma");
  assert.equal(await frame.getByRole("alertdialog").count(), 1, "and only there");
  await namedRow("Gamma").getByRole("button", { name: "Forget it" }).click();
  await frame.locator('section[aria-label="Settings"]').getByText(/^Forgotten/).waitFor();
  assert.equal(await h((id) => window.harness.record(id), gamma), null, "Gamma's record is forgotten");
  assert.notEqual(await h((id) => window.harness.record(id), beta), null, "Beta's is kept");
});

test("browser turns: a release holds the turn until Settings is read again and the drop re-checked; the import after it keeps its outcome", { skip }, async () => {
  await reset();
  await check(S01(), "release turn: first run");
  // The import fails after staging: PMS has an unsent batch; Alpha and Beta, listed after it, copies.
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("release turn: staged")).batchOpen, "true");
  const pms = await accountOf();
  await h((id) => window.harness.addSavedAccount(id, "Alpha", 1), pms);
  await h((id) => window.harness.addSavedAccount(id, "Beta", 2), pms);
  // PMS's files again: they finish its unsent batch.
  await check(S01(), "release turn: finish", { firstRun: false });
  assert.equal((await screen()).importEnabled, true);
  // Alpha's release, Settings' read after it held: the turn is still held, so Import and the drop
  // zone are off.
  await h(() => window.harness.holdCalls("storageGet", "isins"));
  await namedRow("Alpha").getByRole("button", { name: "Release the unfinished import" }).click();
  await frame.waitForFunction(() => window.harness.heldCalls() > 0, null, { timeout: 30_000 });
  assert.equal(await frame.locator("[data-import]").isDisabled(), true, "Import waits for the release's read");
  assert.equal(await frame.locator('input[type="file"]').isDisabled(), true, "so does the drop zone");
  await h(() => window.harness.releaseCalls());
  await h(() => window.harness.clearHooks());
  // The re-check it started, then the import: its outcome stays, and a later Settings action (Beta
  // forgotten; Alpha, released, has no saved history left) doesn't check the imported drop again.
  await settleChecked();
  assert.equal((await pressImport("release turn: import")).kind, "imported");
  await namedRow("Beta").getByRole("button", { name: "Forget this account…" }).click();
  await namedRow("Beta").getByRole("button", { name: "Forget it" }).click();
  await frame.locator('section[aria-label="Settings"]').getByText(/^Forgotten/).waitFor();
  await sleep(500);
  assert.equal(await frame.locator('[data-outcome="imported"]').count(), 1, "the import's outcome stays");
  assert.equal(await frame.locator("[data-import]").count(), 0, "Import doesn't come back");
});

test("browser turns: a Cancel that lands after the check's result is set, before it shows, leaves nothing of it", { skip }, async () => {
  await reset();
  await check(S01(), "late cancel: first run");
  // The same files again (their account remembered): the check's result arrives, and React's renders
  // are held from then, so its verdict is set but not shown when Cancel is pressed.
  await h(() => window.harness.holdRendersOnResult("analyse"));
  await dropFiles(S01());
  await frame.waitForFunction(() => window.harness.rendersHeld(), null, { timeout: 60_000 });
  await sleep(300);
  await button("Cancel").click();
  await h(() => window.harness.releaseRenders());
  await frame.getByText("Stopped. Your files are still selected.").waitFor();
  await sleep(500);
  assert.equal(await frame.locator("[data-verdict]").count(), 0, "no verdict beside Stopped");
  assert.equal(await frame.locator("[data-import]").count(), 0, "no Import");
  // Check again checks it.
  await button("Check again").click();
  await settleChecked();
  assert.equal((await screen()).verdict, "matches");
  // A check that fails, its failure set but not shown when Cancel is pressed: no failure shows.
  await h(() => window.harness.failAnalyses(1));
  await h(() => window.harness.holdRendersOnResult("analyse"));
  await dropFiles(S01());
  await frame.waitForFunction(() => window.harness.rendersHeld(), null, { timeout: 60_000 });
  await sleep(300);
  await button("Cancel").click();
  await h(() => window.harness.releaseRenders());
  await frame.getByText("Stopped. Your files are still selected.").waitFor();
  await sleep(500);
  assert.equal(await frame.getByText("The add-on couldn't finish processing these files.").count(), 0, "no failure beside Stopped");
  assert.equal(await frame.locator("[data-verdict]").count(), 0);
});

test("browser turns: a Cancel that lands after the files are read, before they show, leaves no drop", { skip }, async () => {
  await reset();
  const before = (await h(() => window.harness.workers())).started;
  // A first drop: its files read, React's renders held from then, so the read drop is set but not
  // shown when Cancel is pressed.
  await h(() => window.harness.holdRendersOnResult("selection"));
  await dropFiles(S01());
  await frame.waitForFunction(() => window.harness.rendersHeld(), null, { timeout: 60_000 });
  await sleep(300);
  await button("Cancel").click();
  await h(() => window.harness.releaseRenders());
  await frame.getByText("Stopped. No files are selected.").waitFor();
  await sleep(500);
  assert.equal(await button("Create account").count(), 0, "no first-run question for the cancelled read");
  assert.equal(await frame.locator("[data-verdict]").count(), 0);
  assert.equal((await h(() => window.harness.workers())).started, before + 1, "only the read's worker ran");
  // Dropped again, the files are read and asked about as a first drop.
  await dropFiles(S01());
  assert.equal(await settle(), "first-run");
});

test("browser turns: after Cancel, a Settings change checks nothing until Check again", { skip }, async () => {
  await reset();
  await check(S01(), "cancel: first run");
  // A listing change; the re-check it starts, slowed, cancelled.
  await changeListing(ISIN.ETF);
  const etf = mappingRow(ISIN.ETF).locator("[data-listing-card]");
  await etf.getByRole("textbox").fill("EXAMC");
  await etf.getByRole("button", { name: "Search", exact: true }).click();
  await etf.getByRole("radio", { name: /\bEXAMC\b/ }).check();
  await h(() => window.harness.holdCalls("timezone", undefined, "cancelled follow-up"));
  await etf.getByRole("button", { name: "Confirm this listing" }).click();
  const rechecking = frame.getByText("Listing changed; checking the files again.", { exact: true });
  await frame.waitForFunction(() => window.harness.heldCalls("cancelled follow-up") > 0);
  await rechecking.waitFor({ timeout: 30_000 });
  assert.equal(await frame.locator("[data-writing]").count(), 1);
  await button("Cancel").click({ timeout: 30_000 });
  await frame.getByText("Stopped. Your files are still selected.").waitFor();
  await h(() => window.harness.clearHooks());
  await frame.locator("[data-writing]").waitFor({ state: "detached", timeout: 4_000 });
  await h(() => window.harness.releaseCalls("cancelled follow-up"));
  // Another listing change: its follow-up leaves the cancelled drop alone.
  await changeListing(ISIN.IND);
  const ind = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await h(() => window.harness.addAsset({ symbol: "EXNEW" }));
  await ind.getByRole("textbox").fill("EXNEW");
  await ind.getByRole("button", { name: "Search", exact: true }).click();
  await ind.getByRole("radio", { name: /\bEXNEW\b/ }).check();
  await h((isin) => window.harness.afterListingChange(isin, "hold"), ISIN.IND);
  await ind.getByRole("button", { name: "Confirm this listing" }).click();
  await frame.waitForFunction(() => window.harness.heldCalls("read-back") > 0);
  await mappingRow(ISIN.IND).getByText("Listing changed.").waitFor();
  assert.equal(await button("Check again").isDisabled(), true);
  assert.equal(await mappingRow(ISIN.IND).getByRole("button", { name: "Dismiss" }).isDisabled(), true, "Dismiss waits for the read-back");
  await h(() => window.harness.releaseCalls("read-back"));
  await mappingRow(ISIN.IND).getByRole("status").waitFor();
  await frame.locator("[data-writing]").waitFor({ state: "detached", timeout: 30_000 });
  await sleep(500);
  assert.equal(await frame.getByText("Stopped. Your files are still selected.").count(), 1, "Stopped stays");
  assert.equal(await frame.locator("[data-verdict]").count(), 0, "no check ran");
  assert.equal(await frame.locator('[role="status"][aria-busy="true"], [data-stage]').count(), 0);
  // Check again checks it.
  await button("Check again").click();
  await settleChecked();
  assert.equal((await screen()).verdict, "matches");
  // And ends the cancellation: the next Settings change checks the drop again.
  await h(() => window.harness.watchTurnEnds());
  await changeListing(ISIN.ETF);
  await etf.getByRole("radio", { name: /\bEXETF\b/ }).waitFor();
  await etf.getByRole("radio", { name: /\bEXETF\b/ }).check();
  await etf.getByRole("button", { name: "Confirm this listing" }).click();
  await frame.waitForFunction(() => window.harness.turnEnds().length > 0, null, { timeout: 30_000 });
  assert.deepEqual(await h(() => window.harness.turnEnds()), [{ checking: false, importEnabled: true }], "the change re-checked the drop");
  await settleChecked();
});

test("browser: files dated outside 1990–2099 get C2's refusal before the first run, reading nothing from Wealthfolio", { skip }, async () => {
  await reset();
  const texts = Object.values(S01()).map((p) => read(p).replaceAll("/2026", "/1989"));
  // Settings' own first read done (a fresh Wealthfolio: nothing saved), so only the drop's calls count.
  await frame.getByText("No account has a saved history yet.").waitFor();
  await frame.getByText("No listing is confirmed yet.").waitFor();
  const calls = (await h(() => window.harness.calls())).length;
  await dropFiles(texts);
  await frame.locator("[data-verdict]").waitFor();
  const s = await properties("out of range");
  assert.equal(s.checks.C1, "pass");
  assert.equal(s.checks.C2, "fail");
  assert.ok(["C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11"].every((c) => s.checks[c] === "not-evaluated"), JSON.stringify(s.checks));
  assert.match(s.text, /These files cover dates this add-on doesn't handle/);
  assert.match(s.text, /The add-on handles dates from 1 January 1990 to 31 December 2099\./);
  assert.equal(s.importEnabled, false);
  assert.equal(await button("Create account").count(), 0, "no first-run question");
  assert.equal(await frame.locator('[role="alert"]').count(), 0, "no first-run alert beside the refusal");
  assert.deepEqual((await h(() => window.harness.calls())).slice(calls), [], "no call to Wealthfolio, the salt's included");
});

test("browser turns: a Settings write leaves the period refusal as the only verdict", { skip }, async () => {
  await reset();
  await check(S01(), "period refusal setup");
  await dropFiles(Object.values(S01()).map((p) => read(p).replaceAll("/2026", "/1989")));
  await frame.getByText(/These files cover dates this add-on doesn't handle/).waitFor();
  await changeListing(ISIN.IND);
  const row = mappingRow(ISIN.IND);
  await h(() => window.harness.addAsset({ symbol: "EXALT" }));
  await row.getByRole("textbox").fill("EXALT");
  await row.getByRole("button", { name: "Search", exact: true }).click();
  await row.getByRole("radio", { name: /\bEXALT\b/ }).check();
  await row.getByRole("button", { name: "Confirm this listing" }).click();
  await row.getByText("Listing changed.").waitFor();
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.equal(await frame.locator("[data-verdict]").count(), 1);
});

test("browser: a change between the check and Import shows the new check, its refusal and Import off, writing nothing", { skip }, async () => {
  await reset();
  await check(S01(), "rerun: first run");
  const accountId = await accountOf();
  // A manual activity added in Wealthfolio after the green screen.
  await h((id) => window.harness.addForeignRow(id), accountId);
  const before = await h(() => window.harness.snapshot());
  await frame.locator("[data-import]").click();
  const notice = frame.locator("[data-rerun-notice]");
  await notice.waitFor();
  assert.equal(await notice.textContent(), "Something changed in Wealthfolio since the check, so nothing was imported. These are the new results.");
  // Said once, in the region that said the import's steps, with the new verdict after it.
  assert.equal(await frame.locator("[data-import-said]").textContent(), `${await notice.textContent()} ${await frame.locator("[data-verdict]").textContent()}`);
  assert.equal(await frame.locator("[data-verdict]").evaluate((element) => element.closest("[role=status], [aria-live]")), null);
  assert.equal(await notice.evaluate((element) => element.closest("[role=status], [aria-live]")), null);
  await settleChecked();
  const s = await screen();
  assert.equal(s.verdict, "differs");
  assert.equal(s.checks.C3, "fail");
  assert.equal(s.importEnabled, false);
  assert.equal(await h(() => window.harness.snapshot()), before, "nothing written");
});

test("browser: Clear removes the deleted asset of the security its refusal names, and no other's", { skip }, async () => {
  await reset();
  await h(() => window.harness.setBuild("web"));
  await imports("s01-inception", "s01");
  const accountId = await accountOf();
  // The account's activities deleted and the account forgotten; then two of its assets deleted.
  await h((id) => window.harness.deleteRows(id), accountId);
  await accountRow().getByRole("button", { name: "Forget this account…" }).click();
  await frame.getByRole("alertdialog", { name: "Forget this account?" }).getByRole("button", { name: "Forget it" }).click();
  await frame.locator('section[aria-label="Settings"]').getByText(/^Forgotten/).waitFor();
  for (const symbol of ["EXIND", "EXPOW"]) await h((s) => window.harness.deleteAsset(window.harness.assetIdOf(s)), symbol);
  const ind = (await h((i) => window.harness.mapping(i), ISIN.IND)).assetId;
  assert.ok(ind);
  await h(() => window.harness.dropOwnershipKeys(window.harness.mapping("INE000Y01012").assetId, "EXPOW"));
  await dropFiles(S01());
  await button("Repair EXPOW on NSE").waitFor();
  await clearThenClickOldAction("Repair EXPOW on NSE");
  await dropFiles(S01());
  await button("Repair EXPOW on NSE").click();
  await settleChecked();
  const scr = await screen();
  assert.deepEqual(scr.blockers.filter((b) => b === "asset-deleted").length, 2, JSON.stringify(scr.blockers));
  await clearThenClickOldAction("Clear the deleted asset from this security's listing");
  await check(S01(), "deleted assets after clearing", { firstRun: false });
  // The second refusal's button: POW's (the securities in ISIN order). The clear, slowed: while it
  // writes, the other Clear, Settings and the drop zone are off (no drop replaces this one under it).
  await h(() => window.harness.setLatency(150));
  await h(() => window.harness.failNext("storageDelete"));
  await frame.getByRole("button", { name: "Clear the deleted asset from this security's listing" }).nth(1).click();
  await frame.locator("[data-writing]").waitFor();
  assert.equal(await frame.getByRole("button", { name: "Clear the deleted asset from this security's listing" }).nth(0).isDisabled(), true, "the other Clear waits");
  assert.equal(await frame.getByRole("table", { name: "Confirmed listings" }).getByRole("button", { name: "Ticker", exact: true }).isDisabled(), true, "Settings waits");
  assert.equal(await frame.locator('input[type="file"]').isDisabled(), true, "the drop zone waits");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await settleChecked();
  await h(() => window.harness.clearHooks());
  assert.equal((await h((i) => window.harness.mapping(i), ISIN.POW)).assetId, null);
  assert.equal((await h((i) => window.harness.mapping(i), ISIN.IND)).assetId, ind, "the other's binding stays");
  // The automatic check now refuses only IND’s deleted asset.
  const again = await screen();
  assert.deepEqual(again.blockers.filter((b) => b === "asset-deleted").length, 1, JSON.stringify(again.blockers));
});

test("browser turns: Clear refreshes Settings even when the automatic check fails", { skip }, async () => {
  await reset();
  await h(() => window.harness.setBuild("web"));
  await imports("s01-inception", "s01");
  await h((id) => window.harness.deleteRows(id), await accountOf());
  await accountRow().getByRole("button", { name: "Forget this account…" }).click();
  await frame.getByRole("alertdialog", { name: "Forget this account?" }).getByRole("button", { name: "Forget it" }).click();
  await frame.locator('section[aria-label="Settings"]').getByText(/^Forgotten/).waitFor();
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await h(() => window.harness.deleteAsset(window.harness.assetIdOf("EXIND")));
  await check(S01(), "deleted listing before Clear", { firstRun: false });
  await h(() => {
    window.harness.watchSettingsRefreshes();
    window.harness.failNext("timezone");
  });
  await button("Clear the deleted asset from this security's listing").click();
  await frame.getByRole("alert").getByRole("button", { name: "Refresh", exact: true }).waitFor();
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.equal(await h(() => window.harness.settingsRefreshes), 1);
  assert.equal((await h((isin) => window.harness.mapping(isin), ISIN.IND)).assetId, null);
});

test("browser: when no worker can be made, the drop is checked in the frame and no blob URL is left", { skip }, async () => {
  await reset();
  const before = await h(() => window.harness.workers());
  await h(() => window.harness.refuseWorkers(true));
  try {
    const scr = await check(S01(), "no workers");
    assert.equal(scr.verdict, "matches");
    const after = await h(() => window.harness.workers());
    assert.equal(after.started, before.started, "no worker started");
    assert.equal(after.blobsLeft, before.blobsLeft, "the refused worker's blob URL revoked");
  } finally {
    await h(() => window.harness.refuseWorkers(false));
  }
});

/**
 * A window much shorter than the page, as a long list of securities makes it, in a browser that doesn't
 * hold its place when what's above changes (Chromium does by itself; not every browser has that). `room` is more page below,
 * as long as Settings is with many listings from earlier imports.
 */
async function inShortWindow(run, { width = 1000, height = 420, anchored = false, room = 0 } = {}) {
  const viewport = tab.viewportSize();
  // (On both: with it off on the root alone, Chromium holds the page by its end.)
  const anchoring = (value) => h((value) => { for (const { style } of [document.documentElement, document.body]) style.overflowAnchor = value; }, value);
  await tab.setViewportSize({ width, height });
  const padding = (value) => h((value) => { document.body.style.paddingBottom = value; }, value);
  if (!anchored) await anchoring("none");
  await padding(`${room}px`);
  try {
    await run();
  } finally {
    await anchoring("");
    await padding("");
    await tab.setViewportSize(viewport);
  }
}
/** Whether all of an element is in the window, and how far down the page the window is. */
const inWindow = (locator) => locator.evaluate((element) => {
  const { top, bottom } = element.getBoundingClientRect();
  return top >= 0 && bottom <= window.innerHeight;
});
/** Import is above everything the check folds away. */
const importAboveFolds = () => h(() => document.querySelector("[data-import]").getBoundingClientRect().bottom <= document.querySelector("[data-summary] details").getBoundingClientRect().top);
const toEnd = () => h(() => window.scrollTo(0, document.documentElement.scrollHeight));

test("browser: each step an answer leads to is brought into view: Import after Confirm all, then what the import did", { skip }, async () => {
  await reset();
  await inShortWindow(async () => {
    await dropFiles(S01());
    assert.equal(await settle(), "first-run");
    await button("Create account").click();
    await button("Create account").waitFor({ state: "detached" });
    await confirmAll().waitFor();
    await toEnd();
    await h(() => window.harness.setLatency(20));
    // Pressed from the keyboard, so the window stays at the page's end, as a list too long for it leaves it.
    await confirmAll().press("Enter");
    await frame.locator('[data-page-step="checked"]').waitFor();
    await settleChecked();
    await frame.locator("[data-writing]").waitFor({ state: "detached" });
    assert.ok(await inWindow(frame.locator("[data-import]")), "Import is in the window");
    assert.ok(await inWindow(frame.locator("[data-verdict]")));
    assert.equal(await h(() => document.activeElement.getAttribute("data-page-step")), "checked", "the focus the list's button had goes with it");
    assert.equal(await frame.getByRole("heading", { name: "Ready to import", exact: true }).count(), 1);
    // Every list is folded away, and Import is above them.
    assert.equal(await frame.locator("[data-summary] details[open]").count(), 0);
    assert.equal(await frame.locator("[data-summary] details").count(), 3);
    assert.ok(await importAboveFolds());

    // The step is over: what a screen reader presses next (a click with no key or pointer) in Settings doesn't bring it back.
    const press = (locator) => locator.evaluate((element) => element.click());
    await press(pencil(ISIN.ETF));
    const card = mappingRow(ISIN.ETF).locator("[data-listing-card]");
    await card.getByRole("textbox").fill("EXAMC");
    await press(card.getByRole("button", { name: "Search" }));
    await press(card.getByRole("radio", { name: /\bEXAMC\b/ }));
    await toEnd();
    await press(card.getByRole("button", { name: "Confirm this listing" }));
    await mappingRow(ISIN.ETF).getByText("Listing changed.").waitFor();
    await frame.locator("[data-writing]").waitFor({ state: "detached" });
    await settleChecked();
    assert.equal(await inWindow(frame.locator("[data-verdict]")), false, "a listing changed in Settings leaves the window there");

    await h(() => window.harness.holdCalls("holdings"));
    await button("Import").press("Enter");
    await frame.waitForFunction(() => window.harness.heldCalls() > 0);
    assert.ok(await inWindow(frame.locator('[data-page-step="import"] [aria-current="step"]')), "the step it's on is in the window");
    assert.equal(await frame.locator("[data-verdict]").count(), 0, "the check makes way for its import");
    // Scrolled a little meanwhile, with the import still in view.
    await tab.mouse.move(300, 200);
    const before = await h(() => window.scrollY);
    await tab.mouse.wheel(0, 12);
    await frame.waitForFunction((from) => window.scrollY > from, before);
    await h(() => window.harness.releaseCalls());
    await frame.locator('[data-outcome="imported"]').waitFor({ timeout: 60_000 });
    await frame.locator("[data-writing]").waitFor({ state: "detached" });
    assert.ok(await inWindow(frame.locator('[data-outcome="imported"]')), "the files and the check above it are gone, and it's still in the window");
  });
});

test("browser: the window stays where the user takes it", { skip }, async () => {
  await reset();
  await inShortWindow(async () => {
    // A user who scrolls while the files are checked isn't brought back for the result.
    await dropFiles(S01());
    assert.equal(await settle(), "first-run");
    await button("Create account").click();
    await button("Create account").waitFor({ state: "detached" });
    await confirmAll().waitFor();
    await h(() => window.harness.setLatency(60));
    await confirmAll().click();
    await frame.locator('[data-page-step="busy"]').waitFor();
    await tab.mouse.move(300, 200);
    await tab.mouse.wheel(0, 5_000);
    await frame.waitForFunction(() => window.scrollY > 0 && window.scrollY >= document.documentElement.scrollHeight - window.innerHeight - 1);
    const at = await h(() => window.scrollY);
    await settleChecked();
    await frame.locator("[data-writing]").waitFor({ state: "detached" });
    await h(() => window.harness.setLatency(0));
    assert.equal(await h(() => window.scrollY), at);
    assert.ok(await frame.locator("[data-page-step]").evaluate((element) => element.getBoundingClientRect().top < 0), "the result starts above the window");
  });
});

test("browser: a listing changed in Settings leaves everything there where it was, whether the check it starts ends, fails or says more", { skip }, async () => {
  await reset();
  await check(S01(), "changed in place: first run");
  const change = async (symbol) => {
    await changeListing(ISIN.ETF);
    const card = mappingRow(ISIN.ETF).locator("[data-listing-card]");
    await card.getByRole("textbox").fill(symbol);
    await card.getByRole("button", { name: "Search" }).click();
    await card.getByRole("radio", { name: new RegExp(`\\b${symbol}\\b`) }).check();
    await h(() => {
      const step = document.querySelector("[data-page-step]");
      window.stepsSeen = [];
      window.stepWatch?.disconnect();
      window.stepWatch = new MutationObserver(() => window.stepsSeen.push([step.getAttribute("data-page-step"), step.offsetHeight]));
      window.stepWatch.observe(step, { attributes: true, childList: true });
    });
    // Where Settings starts, from the top of the window: all of it is below that.
    const place = () => h(() => Math.round(document.querySelector('section[aria-label="Settings"]').getBoundingClientRect().top));
    const confirm = card.getByRole("button", { name: "Confirm this listing" });
    await confirm.scrollIntoViewIfNeeded();
    const before = await place();
    await confirm.click();
    await mappingRow(ISIN.ETF).getByText("Listing changed.").waitFor();
    await frame.locator("[data-writing]").waitFor({ state: "detached" });
    assert.equal(await place(), before, symbol);
    return h(() => window.stepsSeen);
  };
  // With Wealthfolio's styles, in a browser that holds its place by itself and in one that doesn't.
  // (500 pixels wide, only one of the drop zone's two messages wraps.) There's room below, so a card that closes doesn't bring
  // the page's end up, and the window shows a whole card: closing one gives its row the focus, and that brings the row into view.
  for (const { width, anchored } of [{ width: 1000, anchored: false }, { width: 1000, anchored: true }, { width: 500, anchored: false }]) {
    await withStyles(width, () => inShortWindow(async () => {
      for (const details of await frame.locator("[data-summary] details").all()) await unfold(details);
      const same = await change("EXAMC");
      assert.deepEqual([...new Set(same.map(([step]) => step))], ["busy", "checked"]);
      assert.equal(new Set(same.map(([, height]) => height)).size, 1, "it keeps its height while they're checked");
      assert.equal(await frame.locator("[data-summary] details[open]").count(), 3, "what they opened is still open");
      // A check that fails says much less, and the next one much more again.
      await h(() => window.harness.failNext("timezone"));
      const failed = await change("EXETF");
      assert.deepEqual([failed.at(-1)[0], failed.at(-1)[1] < same.at(-1)[1] - 500], ["problem", true], JSON.stringify(failed));
      const more = await change("EXAMC");
      assert.deepEqual([more.at(-1)[0], more.at(-1)[1] > failed.at(-1)[1] + 500], ["checked", true], JSON.stringify(more));
      await change("EXETF");
    }, { width, height: 1400, anchored, room: 1400 }));
  }
});

test("browser: an answer that empties the page's step still brings the check into view, and Refresh gives its focus to what it brings", { skip }, async () => {
  await reset();
  // Both the account and the listings are asked once Wealthfolio can be read.
  await h(() => window.harness.failNext("listAccounts"));
  await dropFiles(S01());
  await frame.locator("[data-page-step]").getByRole("button", { name: "Refresh", exact: true }).press("Enter");
  await confirmAll().waitFor();
  await frame.waitForFunction(() => document.activeElement !== document.body);
  assert.equal(await button("Create account").count(), 1);
  await tab.keyboard.press("Tab");
  assert.equal(await frame.getByRole("textbox", { name: "New account name", exact: true }).evaluate((input) => input === document.activeElement), true, "the first question's own control");
  await confirmAll().click();
  await frame.waitForFunction(() => document.querySelectorAll('[data-match-row][data-state="saved"]').length === 3 && !document.querySelector("[data-writing]"));
  // The same files again: only the account is asked, once Wealthfolio can be read.
  await h(() => window.harness.failNext("listAccounts"));
  await dropFiles(S01());
  const retry = frame.locator("[data-page-step]").getByRole("button", { name: "Refresh", exact: true });
  await retry.press("Enter");
  const create = button("Create account");
  await create.waitFor();
  await frame.waitForFunction(() => document.activeElement !== document.body);
  // On what holds every question, so the next Tab is the first of them.
  assert.equal(await create.evaluate((element) => document.activeElement.contains(element)), true);
  await inShortWindow(async () => {
    // The window is just at the button.
    await create.evaluate((element) => window.scrollBy(0, element.getBoundingClientRect().top - 5));
    await create.press("Enter");
    await settleChecked();
    await frame.locator("[data-writing]").waitFor({ state: "detached" });
    assert.ok(await inWindow(frame.locator("[data-import]")));
    assert.ok(await frame.locator("[data-page-step]").evaluate((element) => element.getBoundingClientRect().top >= 0), "from its start");
  }, { room: 600 });
});

test("browser: a user who moves on while Refresh reads keeps the focus where they left it", { skip }, async () => {
  await reset();
  await h(() => window.harness.failNext("listAccounts"));
  await dropFiles(S01());
  const retry = frame.locator("[data-page-step]").getByRole("button", { name: "Refresh", exact: true });
  await retry.waitFor();
  await h(() => window.harness.holdCalls("listAccounts"));
  await retry.press("Enter");
  await frame.waitForFunction(() => window.harness.heldCalls() > 0);
  await frame.locator("summary").getByText("How to export", { exact: true }).click();
  // A click on plain text leaves the focus on nothing, as Refresh going did.
  await frame.getByRole("heading", { name: "PMS Importer", exact: true }).click();
  assert.equal(await h(() => document.activeElement === document.body), true);
  await h(() => window.harness.releaseCalls());
  await confirmAll().waitFor();
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.equal(await h(() => document.activeElement === document.body), true);
});

test("browser: a user who goes to Settings while the listings are confirmed isn't brought back for the check", { skip }, async () => {
  await reset();
  await inShortWindow(async () => {
    await dropFiles(S01());
    assert.equal(await settle(), "first-run");
    await button("Create account").click();
    await button("Create account").waitFor({ state: "detached" });
    await confirmAll().waitFor();
    // The last listing's write waits.
    await h((isin) => window.harness.holdCalls("storageSet", `isin:${isin}`, "last"), ISIN.ETF);
    await confirmAll().click();
    await frame.waitForFunction(() => window.harness.heldCalls("last") > 0);
    await tab.mouse.move(300, 200);
    await tab.mouse.wheel(0, 5_000);
    await frame.waitForFunction(() => document.querySelector("[data-page-step]").getBoundingClientRect().bottom < 0);
    await h(() => window.harness.releaseCalls("last"));
    await settleChecked();
    await frame.locator("[data-writing]").waitFor({ state: "detached" });
    assert.equal(await inWindow(frame.locator("[data-verdict]")), false);
    assert.equal(await h(() => document.activeElement === document.body), true);
  }, { room: 600 });
});

test("browser: a user who leaves Settings while the files are checked again stays where they went", { skip }, async () => {
  await reset();
  await check(S01(), "left Settings: first run");
  const change = async (symbol) => {
    await changeListing(ISIN.ETF);
    const card = mappingRow(ISIN.ETF).locator("[data-listing-card]");
    await card.getByRole("textbox").fill(symbol);
    await card.getByRole("button", { name: "Search" }).click();
    await card.getByRole("radio", { name: new RegExp(`\\b${symbol}\\b`) }).check();
    await card.getByRole("button", { name: "Confirm this listing" }).click();
  };
  const leaves = {
    "to the page's start": () => window.scrollTo(0, 0),
    // Only the gap before Settings is left in the window.
    "just above Settings": () => window.scrollBy(0, document.querySelector("[data-page-step]").getBoundingClientRect().bottom - window.innerHeight + 10),
  };
  await withStyles(1000, () => inShortWindow(async () => {
    for (const [where, leave] of Object.entries(leaves)) {
      // A check that fails, so the next result is much taller.
      await h(() => window.harness.failNext("timezone"));
      await change("EXAMC");
      await frame.locator('[data-page-step="problem"]').waitFor();
      await frame.locator("[data-writing]").waitFor({ state: "detached" });
      await h(() => window.harness.holdCalls("timezone"));
      await change("EXETF");
      await frame.locator('[data-page-step="busy"]').waitFor();
      await frame.waitForFunction(() => window.harness.heldCalls() > 0);
      await h(leave);
      const at = await h(() => ({ y: window.scrollY, settings: document.querySelector('section[aria-label="Settings"]').getBoundingClientRect().top >= window.innerHeight }));
      assert.equal(at.settings, true, where);
      await h(() => window.harness.releaseCalls());
      await settleChecked();
      await frame.locator("[data-writing]").waitFor({ state: "detached" });
      assert.equal(await h(() => window.scrollY), at.y, where);
    }
  }, { room: 600 }));
});

test("browser: in a narrow window, with Wealthfolio's styles, Import is still in view and above what's folded away", { skip }, async () => {
  await reset();
  await check(S01(), "narrow: first run");
  await h(() => window.harness.failCheckImportThenStatus());
  assert.equal((await pressImport("narrow: unfinished")).kind, "failed");
  await h(() => window.harness.clearHooks());
  await withStyles(320, async () => {
    await inShortWindow(async () => {
      await toEnd();
      await frame.locator("[data-outcome]").getByRole("button", { name: "Refresh", exact: true }).press("Enter");
      await settleChecked();
      // A recovery says more than any other: its button is the longest, too.
      assert.equal(await frame.getByRole("heading", { name: "Ready to finish the import", exact: true }).count(), 1);
      assert.ok(await inWindow(button("Finish the import")));
      assert.ok(await importAboveFolds());
      // step-in-view.ts takes a step whose first 300 pixels are in the window as in view: Import is within them, with room for a notice above.
      const { step, end } = await h(() => ({ step: document.querySelector("[data-page-step]").getBoundingClientRect().top, end: document.querySelector("[data-import]").getBoundingClientRect().bottom }));
      assert.ok(end - step < 200, String(end - step));
    }, { width: 320 });
  });
});

test("browser: clearing the last deleted asset brings the new result into view", { skip }, async () => {
  await reset();
  await h(() => window.harness.setBuild("web"));
  await imports("s01-inception", "s01");
  await h((id) => window.harness.deleteRows(id), await accountOf());
  await accountRow().getByRole("button", { name: "Forget this account…" }).click();
  await frame.getByRole("alertdialog", { name: "Forget this account?" }).getByRole("button", { name: "Forget it" }).click();
  await frame.locator('section[aria-label="Settings"]').getByText(/^Forgotten/).waitFor();
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await h(() => window.harness.deleteAsset(window.harness.assetIdOf("EXIND")));
  await check(S01(), "deleted asset, before Clear", { firstRun: false });
  await inShortWindow(async () => {
    const clear = button("Clear the deleted asset from this security's listing");
    await clear.scrollIntoViewIfNeeded();
    assert.equal(await inWindow(frame.locator("[data-import]")), false, "the refusal is below every check");
    await clear.press("Enter");
    await clear.waitFor({ state: "detached" });
    await settleChecked();
    await frame.locator("[data-writing]").waitFor({ state: "detached" });
    assert.ok(await inWindow(frame.locator("[data-import]")));
    assert.ok(await frame.locator("[data-page-step]").evaluate((element) => element.getBoundingClientRect().top >= 0), "from its start");
    assert.equal(await frame.locator("[data-import]").isEnabled(), true);
  });
});

test("browser: the privacy check reads each line by itself, and a value split by markup in one as a whole", { skip }, async () => {
  await reset();
  await h(() => {
    const probe = document.createElement("div");
    probe.id = "privacy-probe";
    probe.innerHTML = "<p>to 19/11/2026.</p><p>16 activities</p><ul><li>1<b>2.3</b>4</li><li>5</li></ul>"
      + '<div class="flex"><span>7.</span><span>89</span></div><div style="display: grid"><span>9.</span><span>87</span></div>';
    document.body.append(probe);
  });
  try {
    const text = await screenText();
    assert.equal(text.includes("6.16"), false, "two lines aren't one value");
    assert.equal(text.includes("12.34"), true, "one value is, however it's marked up");
    assert.deepEqual(["12.345", "7.89", "9.87"].filter((value) => text.includes(value)), []);
  } finally {
    await h(() => document.getElementById("privacy-probe").remove());
  }
});

test("browser: a failed import says whether its batch is open, closed or unknown, with the way to try again", { skip }, async () => {
  await reset();
  await check(S01(), "failures: first run");
  const unimportedListings = frame.getByRole("list", { name: UNIMPORTED_LISTINGS });
  /** They're folded away, under how many there are. */
  const listed = async ({ opened = false } = {}) => {
    assert.equal(await unimportedListings.count(), opened ? 1 : 0);
    if (!opened) await frame.locator("summary").getByText("3 listings with no imported activities recorded yet", { exact: true }).click();
    assert.ok(await unimportedListings.isVisible());
  };
  const unlisted = async () => {
    assert.equal(await frame.locator("[data-locking-listing-name], [data-verdict], [data-import]").count(), 0);
  };
  await listed();
  // Before staging (step 1's zone read): nothing was left unfinished.
  await h(() => window.harness.failNext("timezone"));
  const before = await pressImport("failed before staging");
  assert.equal(before.batchOpen, "false");
  assert.match(before.text, /Nothing was left unfinished\./);
  await unlisted();
  assert.equal(await frame.locator("[data-outcome]").getByRole("button", { name: "Check again" }).count(), 1);
  // After staging, the status read failing too: unknown, and Wealthfolio read again.
  await frame.locator("[data-outcome]").getByRole("button", { name: "Check again" }).click();
  await settleChecked();
  await listed({ opened: true }); // the same files, so what was opened stays open
  await h(() => window.harness.failCheckImportThenStatus());
  const unknown = await pressImport("status unknown");
  assert.equal(unknown.batchOpen, "unknown");
  assert.match(unknown.text, /The add-on couldn't read whether the import is unfinished\./);
  assert.equal(await frame.locator("[data-outcome]").getByRole("button", { name: "Refresh", exact: true }).count(), 1);
  await h(() => window.harness.clearHooks());
  await frame.locator("[data-outcome]").getByRole("button", { name: "Refresh", exact: true }).click();
  await settleChecked();
  const recovery = await screen();
  assert.equal(recovery.importText, "Finish the import");
  await listed({ opened: true }); // the same files, so what was opened stays open
  assert.match(recovery.summary, /This import is unfinished, so Settings can't change listings/);
  assert.doesNotMatch(recovery.summary, /Settings → Confirmed listings/);
});

test("browser: saved bindings stay out of the listing summary after a holdings timeout", { skip }, async () => {
  await reset();
  await check(S01(), "holdings timeout: first run");
  const unimportedListings = frame.getByRole("list", { name: UNIMPORTED_LISTINGS });
  /** They're folded away, under how many there are. */
  const listed = async ({ opened = false } = {}) => {
    assert.equal(await unimportedListings.count(), opened ? 1 : 0);
    if (!opened) await frame.locator("summary").getByText("3 listings with no imported activities recorded yet", { exact: true }).click();
    assert.ok(await unimportedListings.isVisible());
  };
  const unlisted = async () => {
    assert.equal(await frame.locator("[data-locking-listing-name], [data-verdict], [data-import]").count(), 0);
  };
  await listed();
  await h(() => window.harness.holdCalls("holdings"));
  await button("Import").click();
  await frame.waitForFunction(() => window.harness.heldCalls() > 0);
  assert.ok((await h((isin) => window.harness.mapping(isin), ISIN.IND)).assetId);
  await unlisted();
  await h(() => { window.harness.advance(120_001); window.harness.releaseCalls(); });
  const failed = frame.locator('[data-outcome="failed"][data-error="holdings-timeout"]');
  await failed.waitFor();
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await unlisted();
  await failed.getByRole("button", { name: "Check again" }).click();
  await settleChecked();
  assert.equal(await frame.locator("[data-locking-listing-name]").count(), 0);
});

test("browser: an import lists its steps and how long it has run, its only count, through the wait for the holdings", { skip }, async () => {
  await reset();
  await check(S01(), "import timer: first run");
  assert.equal(await h(() => window.harness.tickers()), 0);
  // The clock stands still between these steps, so each time shown is exact however slow the machine is.
  const time = frame.locator("[data-import-elapsed]");
  const at = async (ms, text) => {
    await h((ms) => window.harness.advance(ms), ms);
    await frame.waitForFunction((text) => document.querySelector("[data-import-elapsed]")?.textContent === text, text, { timeout: 5_000 });
  };
  const slow = frame.locator("[data-slow-wait]");
  const steps = () => frame.locator("[data-step]").evaluateAll((all) => all.map((s) => [s.dataset.step, s.getAttribute("aria-current") ?? (s.textContent.includes("(done)") ? "done" : "")].join(" ").trim()));
  const waiting = frame.locator('[data-step="wait"]');
  // What a screen reader hears, in a region that's there before the import starts.
  const heard = () => h(() => window.heard.splice(0));
  assert.equal(await frame.locator('[data-import-said][role="status"]').textContent(), `Ready to import. ${await frame.locator("[data-verdict]").textContent()}`);
  await h(() => {
    window.heard = [];
    const said = document.querySelector("[data-import-said]");
    new MutationObserver(() => window.heard.push(said.textContent)).observe(said, { childList: true, characterData: true, subtree: true });
  });
  await h(() => { window.harness.freezeClock(); window.harness.holdCalls("checkImport"); });
  await button("Import").click();
  await frame.waitForFunction(() => window.harness.heldCalls() > 0);
  await at(0, "0 s");
  await at(20_000, "20 s");
  await at(39_999, "59 s");
  await at(1, "1 min 00 s");
  assert.deepEqual(await steps(), ["rerun done", "stage done", "import step", "read-back", "wait", "publish"]);
  assert.equal(await waiting.textContent(), "Wait for Wealthfolio's holdings to match the statementThis can take up to 2 minutes.");
  assert.equal(await h(() => window.harness.tickers()), 1);
  await h(() => { window.harness.releaseCalls(); window.harness.holdCalls("holdings"); });
  await frame.locator('[data-stage="wait"]').waitFor();
  // The count runs on through the wait, whose limit is in words; its 30 seconds start with it, a minute into the import.
  await at(0, "1 min 00 s");
  assert.equal((await heard()).at(-1), "Wait for Wealthfolio's holdings to match the statement. This can take up to 2 minutes.");
  assert.deepEqual(await steps(), ["rerun done", "stage done", "import done", "read-back done", "wait step", "publish"]);
  await at(29_999, "1 min 29 s");
  assert.equal(await slow.count(), 0);
  await at(1, "1 min 30 s");
  const note = "This is taking a while. The activities are stored and checked, but Wealthfolio's holdings aren't confirmed yet. If the 2 minutes run out, the page says how to finish the import.";
  assert.equal(await slow.textContent(), note);
  // Slow, it's said once, without the step again; the ticking time is in no live region.
  assert.deepEqual(await heard(), [note]);
  assert.equal(await h(() => document.querySelector("[data-import-progress]").closest("[role=status], [aria-live], [aria-busy=true]") === null
    && document.querySelector("[data-import-progress] [role=status], [data-import-progress] [aria-live]") === null), true);
  // Past the limit, until the wait sees it.
  await at(91_001, "3 min 01 s");
  assert.equal(await slow.textContent(), note);
  assert.deepEqual(await heard(), []);
  // The time runs out while Settings' read after the import is held: the outcome shows alone, its timer stopped.
  await h(() => { window.harness.holdCalls("storageGet", "isins", "settings after"); window.harness.releaseCalls(); });
  const failed = frame.locator('[data-outcome="failed"][data-error="holdings-timeout"]');
  await failed.waitFor();
  assert.deepEqual([await time.count(), await frame.locator("[data-stage]").count()], [0, 0]);
  await frame.waitForFunction(() => window.harness.tickers() === 0, undefined, { timeout: 5_000 });
  assert.equal(await frame.locator("[data-writing]").count(), 1, "the turn is still held");
  await h(() => { window.harness.releaseCalls("settings after"); window.harness.clearHooks(); window.harness.resumeClock(); });
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  // As the note says, the page says how to finish it.
  await failed.getByRole("button", { name: "Check again" }).click();
  await settleChecked();
  // Every step it lists, and the one it's on, whenever either changes.
  await h(() => {
    window.seenSteps = [];
    new MutationObserver(() => {
      const all = [...document.querySelectorAll("[data-step]")];
      const seen = `${all.map((s) => s.dataset.step).join(" ")}: ${all.filter((s) => s.ariaCurrent === "step").map((s) => s.dataset.step).join(" ")}`;
      if (all.length && window.seenSteps.at(-1) !== seen) window.seenSteps.push(seen);
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-current"] });
  });
  const seenSteps = () => h(() => window.seenSteps.splice(0));
  const current = () => frame.locator('[data-step][aria-current="step"]').evaluateAll((all) => all.map((s) => s.dataset.step));
  // The activities are read back once more after the wait: that's part of saving, so the steps never go back.
  await h(() => { window.harness.freezeClock(); window.harness.holdCalls("holdings", undefined, "the wait"); });
  await button("Finish the import").click();
  await frame.locator('[data-stage="wait"]').waitFor();
  await h(() => { window.harness.holdCalls("listActivities", undefined, "after the wait"); window.harness.releaseCalls("the wait"); });
  // With nothing sent, the holdings count once two reads a poll apart match: the clock moves on between them.
  await sleep(500);
  await h(() => window.harness.advance(10_000));
  await frame.waitForFunction(() => window.harness.heldCalls("after the wait") > 0);
  await frame.locator('[data-stage="read-back"]').waitFor();
  assert.deepEqual(await current(), ["publish"]);
  // All its activities had landed, so that step sent none, and says so.
  assert.equal(await frame.locator('[data-step="import"]').textContent(), "No new activities to send (done)");
  await at(55_000, "1 min 05 s");
  await h(() => { window.harness.holdCalls("storageGet", "isins", "settings after"); window.harness.releaseCalls("after the wait"); });
  const imported = frame.locator('[data-outcome="imported"]');
  await imported.waitFor();
  const done = "Done in 1 min 05 s. Nothing new was sent.";
  assert.equal(await imported.locator("p").first().textContent(), done);
  const said = await heard();
  assert.equal(new Set(said).size, said.length, "nothing is said twice");
  assert.match(said.at(-1), new RegExp(`^${done.replaceAll(".", "\\.")} Wealthfolio's holdings match the statement\\. The account's import history is saved\\.`));
  // Settings is read after it, ten seconds on, and the page drawn again: the same.
  await h(() => { window.harness.advance(10_000); window.harness.releaseCalls("settings after"); });
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.equal(await imported.locator("p").first().textContent(), done);
  await h(() => window.harness.resumeClock());
  // (Steps that pass within one render are never drawn.)
  const all = ["rerun", "stage", "import", "read-back", "wait", "publish"];
  const forward = async (listed) => {
    const seen = await seenSteps();
    assert.deepEqual(seen, listed.map((step) => `${listed.join(" ")}: ${step}`).filter((s) => seen.includes(s)));
    return seen.map((s) => s.split(": ")[1]);
  };
  assert.deepEqual((await forward(all)).slice(-2), ["wait", "publish"]);
  // With nothing to send there's no wait for the holdings, and none is listed.
  await check(S01(), "import timer: again", { firstRun: false });
  await button("Import").click();
  await imported.waitFor();
  assert.equal((await forward(all.filter((step) => step !== "wait"))).at(-1), "publish");
});

test("browser: a finished import says how long it took, whatever comes after it", { skip }, async () => {
  await reset();
  await check(S01(), "import duration: first run");
  await h(() => { window.harness.freezeClock(); window.harness.holdCalls("checkImport"); });
  await button("Import").click();
  await frame.waitForFunction(() => window.harness.heldCalls() > 0);
  await h(() => {
    window.harness.advance(61_000);
    window.harness.holdCalls("storageGet", "isins", "settings after");
    window.harness.releaseCalls();
  });
  const title = frame.locator('[data-outcome="imported"] p').first();
  await title.waitFor();
  assert.equal(await title.textContent(), "Imported 20 activities in 1 min 01 s.");
  await h(() => window.harness.advance(10_000));
  await sleep(1_200);
  assert.equal(await title.textContent(), "Imported 20 activities in 1 min 01 s.", "Settings' read after it isn't counted");
  await h(() => { window.harness.releaseCalls("settings after"); window.harness.clearHooks(); });
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.equal(await title.textContent(), "Imported 20 activities in 1 min 01 s.", "nor when that's done and the page is drawn again");
  await h(() => window.harness.resumeClock());
});

test("browser: an import whose lock request rejects shows a fixed retry error", { skip }, async () => {
  await reset();
  await check(S01(), "import lock failure: first run");
  assert.equal(await frame.locator('input[type="file"]').getAttribute("tabindex"), "-1");
  const before = await h(() => window.harness.snapshot());
  await h(() => window.harness.failNextLock());
  await frame.locator("[data-import]").click();
  const alert = frame.locator("[data-import-error]");
  await alert.getByText("Wealthfolio couldn't be reached. Try again.").waitFor();
  assert.equal(await h(() => window.harness.snapshot()), before);
  await alert.getByRole("button", { name: "Refresh", exact: true }).click();
  await settleChecked();
  assert.equal((await screen()).importEnabled, true);
});

test("browser: malformed UTF-8 is refused before replacement characters can equalize client codes", { skip }, async () => {
  const files = Object.values(S01());
  const encoded = (path, byte) => Buffer.from(read(path).replaceAll("ZZ0001", "ZZ000~")).map((b) => b === 0x7e ? byte : b);
  const [first, second, ...rest] = files;
  const invalidFirst = encoded(first, 0x80);
  const invalidSecond = encoded(second, 0x81);
  assert.ok(invalidFirst.includes(0x80) && invalidSecond.includes(0x81));
  for (const [payload, position] of [
    [[invalidFirst, invalidSecond, ...rest], 1],
    [[first, invalidSecond, ...rest], 2],
  ]) {
    await reset();
    await dropFiles(payload);
    assert.equal(await settle(), "checked");
    assert.match((await screen()).text, new RegExp(`File ${position} isn't valid UTF-8`));
  }
});

test("browser: the chooser preserves the parser's BOM and size refusals", { skip }, async () => {
  const expectRefusal = async (buffer, message) => {
    await reset();
    await dropFiles([buffer]);
    await frame.locator("[data-verdict]").waitFor();
    assert.equal((await screen()).checks.C1, "fail");
    assert.match((await screen()).text, message);
  };
  await expectRefusal(Buffer.from("\uFEFF" + read(Object.values(S01())[0])), /byte-order mark/i);
  await expectRefusal(Buffer.alloc(5 * 1024 * 1024 + 1, 0x80), /larger than 5 MiB/);
  await reset();
  await h(() => window.harness.refuseOversizedReads());
  assert.equal(await h(() => {
    const file = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "test.csv");
    try {
      file.slice();
      return false;
    } catch {
      return true;
    }
  }), true);
  await dropFiles([Buffer.alloc(5 * 1024 * 1024 + 1), Buffer.from([0x80]), Buffer.from([0x81])]);
  assert.equal(await settle(), "checked");
  const { text } = await screen();
  assert.match(text, /File 1 is larger than 5 MiB/);
  assert.match(text, /File 2 isn't valid UTF-8/);
  assert.match(text, /File 3 isn't valid UTF-8/);
  await reset();
  assert.equal(await h(() => {
    const file = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "test.csv");
    return file.slice(0, 1).size;
  }), 1);
});

test("browser: a silent analysis worker releases the check and leaves a sent import recoverable", { skip }, async () => {
  await reset();
  await check(S01(), "worker deadline: first run");
  const accountId = await accountOf();
  await h(() => window.harness.hangAnalysis());
  await dropFiles(S01());
  const alert = frame.getByRole("alert").filter({ hasText: "The add-on couldn't finish processing these files." });
  await alert.waitFor({ timeout: 4_000 });
  assert.equal((await h(() => window.harness.workers())).live, 0);
  await alert.getByRole("button", { name: "Check again" }).click();
  await settleChecked();

  // The import's first analysis admits the drop. Its analysis before the checkpoint stays silent.
  await h(() => window.harness.hangAnalysis(1));
  await frame.locator("[data-import]").click();
  const failed = frame.locator('[data-outcome="failed"]');
  await failed.waitFor({ timeout: 8_000 });
  assert.equal(await failed.getAttribute("data-batch-open"), "true");
  assert.equal((await h(() => window.harness.workers())).live, 0);
  assert.equal(await h((id) => window.harness.record(id).to, accountId), null, "the checkpoint was not published");
  const sent = await h((id) => window.harness.addonRows(id), accountId);
  assert.ok(sent > 0);
  await failed.getByRole("button", { name: "Check again" }).click();
  await settleChecked();
  const recovered = await pressImport("worker deadline: recovery");
  assert.equal(recovered.kind, "imported");
  assert.equal(await h((id) => window.harness.addonRows(id), accountId), sent);
});

test("browser: an analysis that fails in its worker says so, not Wealthfolio, and Check again checks again", { skip }, async () => {
  await reset();
  await h(() => window.harness.failAnalyses(1));
  await dropFiles(S01());
  assert.equal(await settle(), "first-run");
  await answerFirstRun({ until: '[role="alert"]' });
  const alert = frame.locator('[role="alert"]');
  await alert.getByText("The add-on couldn't finish processing these files.").waitFor();
  assert.equal(await alert.getByRole("button", { name: "Check again" }).count(), 1);
  assert.equal(await alert.getByRole("button", { name: "Refresh", exact: true }).count(), 0);
  await alert.getByRole("button", { name: "Check again" }).click();
  await settleChecked();
  assert.equal((await screen()).verdict, "matches");
});

test("browser: a pairing stress case near the parser's limit runs in its worker, the page's thread free, and is refused at C4", { skip }, async () => {
  // Spec §3.6's stress case: the maximum matching on a chain of overlapping bands near the
  // parser's record limit, about 10⁸ edge visits.
  const { pathologicalDrop } = await import("../support/pathological.ts");
  await reset();
  await dropFiles(pathologicalDrop());
  if ((await settle()) === "first-run") await answerFirstRun({ until: "[data-elapsed]" });
  // While it works, no timer tick on the page's thread is held up for long.
  const worst = await h((ms) => window.harness.probe(ms), 1_000);
  assert.ok(worst < 250, `the page's thread was blocked for ${worst} ms`);
  console.log(`responsiveness: the longest gap between 20 ms ticks during the chain's analysis was ${worst} ms`);
  await settleChecked();
  const s = await screen();
  assert.equal(s.verdict, "differs");
  assert.equal(s.checks.C4, "fail");
  assert.equal(s.checks.C5, "not-evaluated");
  assert.equal((await h(() => window.harness.workers())).live, 0);
});

test("browser: a long analysis leaves the page responsive and cancellable; drops during it are ignored", { skip }, async () => {
  // The harness keeps each job started in its worker and running until it's cancelled.
  const long = async () => {
    await dropFiles(S01());
    if ((await settle()) === "first-run") await answerFirstRun({ until: "[data-elapsed]" });
    // The analysis is running in the worker.
    await frame.getByText("Pairing the Bank Book with the trades and replaying the lots…").waitFor({ timeout: 30_000 });
  };
  await reset();
  await h(() => window.harness.longAnalyses(1));
  await long();
  // The page unmounted mid-job (reset mounts a new one): the job, and its worker, end with it.
  assert.equal((await h(() => window.harness.workers())).live, 1);
  await reset();
  await frame.waitForFunction(() => window.harness.workers().live === 0, null, { timeout: 2_000 });
  // This one and its Check again run on; the new drop after them is checked as usual.
  await h(() => window.harness.longAnalyses(2));
  await long();
  // The page's thread stays free while the job runs: no timer tick is held up for long.
  const worst = await h((ms) => window.harness.probe(ms), 3_000);
  assert.ok(worst < 250, `the page's thread was blocked for ${worst} ms`);
  console.log(`responsiveness: the longest gap between 20 ms ticks during the analysis was ${worst} ms`);
  assert.equal((await h(() => window.harness.workers())).live, 1);
  // The elapsed seconds keep counting.
  const elapsed = await frame.locator("[data-elapsed]").textContent();
  // Within a few seconds (the page's one-second tick restarts with each stage, so a fixed wait just
  // over a second can lose the race on a loaded machine).
  await frame.waitForFunction((was) => {
    const text = document.querySelector("[data-elapsed]")?.textContent;
    return text != null && text !== was;
  }, elapsed, { timeout: 3_000 });
  // Cancel ends the worker at once, and the page says so.
  const t0 = Date.now();
  await button("Cancel").click();
  await frame.getByText("Stopped. Your files are still selected.").waitFor({ timeout: 2_000 });
  assert.ok(Date.now() - t0 < 2_000);
  assert.equal((await h(() => window.harness.workers())).live, 0);
  assert.equal(await frame.locator("[data-verdict]").count(), 0, "a cancelled check shows no result");
  // Files dropped while a Settings change is saved are refused for as long as that takes, and the cancelled check can still be started again.
  await changeListing(ISIN.ETF);
  const card = mappingRow(ISIN.ETF).locator("[data-listing-card]");
  await card.getByRole("textbox").fill("EXAMC");
  await card.getByRole("button", { name: "Search" }).click();
  await card.getByRole("radio", { name: /\bEXAMC\b/ }).check();
  await h(() => window.harness.holdCalls("storageSet"));
  await card.getByRole("button", { name: "Confirm this listing" }).click();
  await frame.waitForFunction(() => window.harness.heldCalls() > 0);
  const refused = frame.locator('[role="status"]').filter({ hasText: "Wait until the current operation finishes before adding files." });
  assert.equal(await refused.count(), 0);
  await h(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["made,up"], "example.csv"));
    document.querySelector('[aria-label="Drop zone"]').dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true }));
  });
  await refused.waitFor();
  await h(() => window.harness.releaseCalls());
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await refused.waitFor({ state: "detached" });
  assert.equal(await frame.locator("[data-verdict]").count(), 0, "a cancelled check isn't started by the change");
  assert.equal(await frame.getByText("Stopped. Your files are still selected.").count(), 1);
  // Check again restarts it, and only Cancel can end that check.
  await button("Check again").click();
  await frame.getByText("Pairing the Bank Book with the trades and replaying the lots…").waitFor({ timeout: 30_000 });
  // The check, started again, takes the notice and its button away: no second restart meanwhile.
  assert.equal(await frame.getByText("Stopped. Your files are still selected.").count(), 0, "the notice goes once the check starts again");
  assert.equal(await button("Check again").count(), 0, "and its button with it");
  const id = await frame.locator("[data-drop-id]").getAttribute("data-drop-id");
  await h(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["made,up"], "example.csv"));
    document.querySelector('[aria-label="Drop zone"]').dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true }));
  });
  await frame.locator('[role="status"]').filter({ hasText: "Wait until the current operation finishes before adding files." }).waitFor();
  assert.equal(await frame.locator("[data-drop-id]").getAttribute("data-drop-id"), id);
  assert.equal(await button("Clear all").isDisabled(), true);
  await button("Cancel").click();
  await dropFiles(S01());
  // The same files: the account and its listings, answered for the cancelled drop, don't ask again.
  const state = await settle();
  assert.ok(state === "first-run" || state === "checked", state);
  assert.equal((await h(() => window.harness.workers())).live, 0, "the running job's worker ended");
  if (state === "first-run") await answerFirstRun();
  await settleChecked();
  const scr = await properties("after a cancelled drop");
  assert.equal(scr.verdict, "matches", "the new drop's result, not the cancelled one's");
});

/** What every browser script checks last, over the scenarios it ran. */
function assertPrivateConsole(text) {
  for (const value of [...droppedNames, ...droppedValues]) assert.ok(!text.includes(value), "a value or file name reached the console");
}

async function cleanRun() {
  assertPrivateConsole(consoleLines.join("\n"));
  assert.equal((await h(() => window.harness.workers())).live, 0);
  // Each worker's blob URL was revoked by the page when the worker ended, started or not.
  const { started, blobsLeft } = await h(() => window.harness.workers());
  assert.ok(started > 0);
  assert.equal(blobsLeft, 0, "a worker's blob URL left unrevoked");
  // Bombadil's write watch (tests/bombadil/spec.ts) saw nothing written while a refusal showed.
  assert.equal(await h(() => window.harness.refusedWrites()), 0);
}

test("browser: files accumulate, replace in place, and can be removed or cleared", { skip }, async () => {
  await reset();
  const list = frame.getByRole("list", { name: "Selected files" });
  const [first, ...rest] = Object.values(S01());
  await dropFiles([first]);
  await settleChecked();
  assert.equal(await list.getByRole("listitem").count(), 1);
  assert.equal(await list.evaluate((node) => Boolean(
    node.compareDocumentPosition(document.querySelector('[aria-label="Reports"]')) & Node.DOCUMENT_POSITION_FOLLOWING
  )), true, "selected files precede the report checklist");
  await dropFiles([first, "unknown,fixture\n"], { append: true });
  await settleChecked();
  assert.equal(await list.getByRole("listitem").count(), 2);
  assert.match(await list.textContent(), /File 2: not recognised/);
  await button("Remove file 2").click();
  await settleChecked();
  assert.equal(await list.getByRole("listitem").count(), 1);
  await dropFiles([Buffer.from(read(first).replace("EXAMPLE CITY", "FIXTURE CITY"))], { append: true });
  await settleChecked();
  assert.equal(await list.getByRole("listitem").count(), 1);
  await frame.getByText(/Replaced the .* \(file 1\)/).waitFor();
  for (const file of rest) {
    await dropFiles([file], { append: true });
    await frame.waitForFunction(() => !document.querySelector('[role="status"][aria-busy="true"], [data-stage]'));
  }
  if (await settle() === "first-run") await answerFirstRun();
  await settleChecked();
  assert.equal((await screen()).importEnabled, true);
  await button("Remove file 1").click();
  await settleChecked();
  assert.equal((await screen()).importEnabled, false);
  await button("Clear all").click();
  await list.waitFor({ state: "detached" });
  assert.equal(await frame.locator("[data-verdict]").count(), 0);
  await imports("s01-inception", "s01");
  assert.equal(await list.count(), 0);
});

test("browser turns: Clear all invalidates Import in the same turn", { skip }, async () => {
  await reset();
  await check(S01(), "same-turn clear");
  await clearThenClickOldAction("Import");
});

test("browser turns: Clear all invalidates Create in the same turn", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  await button("Create account").waitFor();
  await clearThenClickOldAction("Create account");
});

test("browser turns: Clear all invalidates Confirm all in the same turn", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  await button("Create account").click();
  await frame.getByRole("button", { name: "Confirm all 3", disabled: false }).waitFor();
  await button("Clear all").and(frame.locator("button:enabled")).waitFor();
  await clearThenClickOldAction("Confirm all 3");
});

test("browser turns: the final first-run answer refreshes Settings once and holds writes through the check", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  await button("Create account").click();
  await frame.getByText("No listing is confirmed yet.").waitFor();
  await frame.getByRole("button", { name: "Confirm all 3", disabled: false }).waitFor();
  await h(() => {
    window.harness.watchSettingsRefreshes();
    window.harness.watchTurnEnds();
    window.harness.holdCalls("timezone", undefined, "final check");
  });
  await confirmAll().click();
  await frame.waitForFunction(() => window.harness.heldCalls("final check") > 0);
  assert.deepEqual(await h(() => window.harness.checkOwners()), ["first-run"]);
  assert.equal(await frame.locator("[data-writing]").count(), 1);
  await h(() => window.harness.releaseCalls("final check"));
  await settleChecked();
  assert.equal(await h(() => window.harness.settingsRefreshes), 1);
});

test("browser turns: Settings refreshes after a partial first-run confirmation", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  await button("Create account").click();
  await frame.getByText("No listing is confirmed yet.").waitFor();
  await openLine(ISIN.IND);
  await matchLine(ISIN.IND).getByRole("button", { name: "Confirm this listing" }).click();
  await mappingRow(ISIN.IND).waitFor({ timeout: 10_000 });
  await matchLine(ISIN.ETF).getByRole("button", { name: /^Change / }).waitFor();
  assert.equal(await frame.locator("[data-verdict]").count(), 0);
});

test("browser turns: Settings replacement settles the pending first-run questions", { skip }, async () => {
  await reset();
  await check(S01(), "before removing listing ownership");
  await h(() => window.harness.dropOwnershipKeys("", "EXIND"));
  await dropFiles(S01());
  await button("Repair EXIND on NSE").waitFor();
  await changeListing(ISIN.IND);
  const row = mappingRow(ISIN.IND);
  await h(() => window.harness.addAsset({ symbol: "EXALT" }));
  await row.getByRole("textbox").fill("EXALT");
  await row.getByRole("button", { name: "Search", exact: true }).click();
  await row.getByRole("radio", { name: /\bEXALT\b/ }).check();
  await row.getByRole("button", { name: "Confirm this listing" }).click();
  await settleChecked();
  assert.equal(await button("Repair EXIND on NSE").count(), 0);
});

test("browser turns: a failed listing refresh preserves the open change card", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  assert.equal(await settle(), "first-run");
  await firstRunPicking({ [ISIN.ETF]: { search: "EXAMC", pick: /\bEXAMC\b/ } });
  await settleChecked();
  await changeListing(ISIN.IND);
  const row = mappingRow(ISIN.IND);
  await h(() => window.harness.addAsset({ symbol: "EXALT" }));
  await row.getByRole("textbox").fill("EXALT");
  await row.getByRole("button", { name: "Search", exact: true }).click();
  await row.getByRole("radio", { name: /\bEXALT\b/ }).check();
  await changeListing(ISIN.ETF);
  const etf = mappingRow(ISIN.ETF);
  await etf.getByRole("radio", { name: /\bEXETF\b/ }).check();
  await h((isin) => window.harness.failListingRefreshAfterConfirm(isin), ISIN.ETF);
  await etf.getByRole("button", { name: "Confirm this listing" }).click();
  await frame.getByText("Couldn't read the confirmed listings.").waitFor();
  await settleChecked();
  assert.equal(await row.getByRole("textbox").count(), 0);
  await frame.waitForFunction(() => window.harness.listingRefreshFailures >= 1);
  await h(() => window.harness.clearHooks());
  await frame.getByRole("region", { name: "Settings" }).getByRole("button", { name: "Refresh", exact: true }).click();
  await row.getByRole("textbox").waitFor();
  assert.equal(await row.getByRole("textbox").inputValue(), "EXALT");
  assert.equal(await row.getByRole("radio", { name: /\bEXALT\b/ }).isChecked(), true);
});

test("browser turns: a first-run write waits for the previous Settings refresh", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  await button("Create account").click();
  await frame.getByText("No listing is confirmed yet.").waitFor();
  for (const isin of [ISIN.IND, ISIN.POW]) await openLine(isin);
  await h((isin) => window.harness.holdSettingsReadBack(isin), ISIN.IND);
  await matchLine(ISIN.IND).getByRole("button", { name: "Confirm this listing" }).click();
  await frame.waitForFunction(() => window.harness.heldCalls("later read-back") > 0);
  const next = matchLine(ISIN.POW).getByRole("button", { name: "Confirm this listing" });
  assert.equal(await frame.locator("[data-writing]").count(), 1);
  const before = (await h(() => window.harness.calls())).length;
  await next.evaluate((button) => button.click());
  assert.deepEqual((await h(() => window.harness.calls())).slice(before)
    .filter((name) => name === "storageSet" || name === "storageDelete"), []);
  assert.equal(await h((isin) => window.harness.mapping(isin), ISIN.POW), null);
  await h(() => window.harness.releaseCalls("later read-back"));
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await next.click();
  await mappingRow(ISIN.POW).waitFor();
});

test("browser turns: Confirm all locks file controls through read-back", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  await button("Create account").click();
  const confirm = confirmAll();
  await confirm.waitFor();
  await h(() => window.harness.holdCalls("storageGet", "salt", "bulk read-back"));
  await confirm.click();
  await frame.waitForFunction(() => window.harness.heldCalls("bulk read-back") > 0);
  assert.equal(await frame.locator('input[type="file"]').isDisabled(), true);
  assert.equal(await button("Remove file 1").isDisabled(), true);
  assert.equal(await button("Clear all").isDisabled(), true);
  await h(() => window.harness.releaseCalls("bulk read-back"));
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await settleChecked();
  assert.equal(await frame.locator('input[type="file"]').isEnabled(), true);
});

test("browser turns: Clear all rejects a same-turn typed listing search", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  await openLine(ISIN.IND);
  const listing = matchLine(ISIN.IND);
  await listing.getByRole("textbox").fill("EXSTALE");
  await h(() => { window.staleSearch = window.harness.holdEmptyListingSearch("EXSTALE"); });
  await listing.getByRole("button", { name: "Search", exact: true }).evaluate((search) => {
    [...document.querySelectorAll("button")].find((item) => item.textContent === "Clear all").click();
    search.click();
  });
  assert.equal(await h(() => window.staleSearch.queries.includes("EXSTALE")), false);
});

for (const heldPhase of ["change check", "discovery"]) {
  test(`browser listings: Clear all retires Settings ${heldPhase}`, { skip }, async () => {
    await reset();
    await check(S01(), "Settings selection lifetime");
    const row = mappingRow(ISIN.IND);
    await h((phase) => {
      window.staleSettingsSearch = window.harness.holdEmptyListingSearch("EXIND");
      if (phase === "change check") window.harness.holdCalls("listAccounts", undefined, "change check");
    }, heldPhase);
    await clickRowAction(row);
    await frame.waitForFunction((phase) => phase === "change check"
      ? window.harness.heldCalls("change check") > 0
      : window.staleSettingsSearch.queries.includes("EXIND"), heldPhase);
    await button("Clear all").click();
    await waitAction(ISIN.IND);
    const before = (await h(() => window.harness.calls())).length;
    await h(async () => {
      window.harness.releaseCalls("change check");
      window.staleSettingsSearch.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    if (heldPhase === "change check") {
      const calls = (await h(() => window.harness.calls())).slice(before);
      assert.deepEqual(calls.filter((name) => name === "listAccounts" || name === "storageGet"), []);
    }
    assert.deepEqual(await h(() => window.staleSettingsSearch.queries), heldPhase === "discovery" ? ["EXIND"] : []);
    assert.equal(await row.locator("[data-listing-card]").count(), 0);
  });
}

test("browser listings: Clear all stops ranking a held ticker reply", { skip }, async () => {
  await reset();
  await check(S01(), "retired ranking setup");
  await changeListing(ISIN.IND);
  const picker = mappingRow(ISIN.IND).locator("[data-listing-card]");
  await picker.getByRole("radio", { name: /\bEXIND/ }).waitFor();
  await h(() => window.harness.holdCalls("searchTicker", "EXIND.NS", "ranking"));
  await picker.getByRole("textbox").fill("EXIND.NS");
  await picker.getByRole("button", { name: "Search", exact: true }).click();
  await frame.waitForFunction(() => window.harness.heldCalls("ranking") === 1);
  await button("Clear all").click();
  await picker.waitFor({ state: "detached" });
  const calls = await h(async () => {
    const before = window.harness.calls().length;
    window.harness.releaseCalls("ranking");
    await new Promise((resolve) => setTimeout(resolve, 0));
    return window.harness.calls().slice(before);
  });
  assert.deepEqual(calls.filter((name) => name === "storageGet"), []);
});

test("browser turns: Clear all stops first-run discovery after a held query", { skip }, async () => {
  await reset();
  await h(() => { window.heldListingSearch = window.harness.holdEmptyListingSearch("EXIND"); });
  await dropFiles(S01());
  await frame.waitForFunction(() => window.heldListingSearch.queries.includes("EXIND"));
  await button("Clear all").click();
  await frame.locator("[data-match-row]").first().waitFor({ state: "detached" });
  const queries = await h(async () => {
    const held = window.heldListingSearch;
    const before = [...held.queries];
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { before, after: held.queries };
  });
  assert.deepEqual(queries.after, queries.before);
});

test("browser turns: Clear all invalidates Settings release in the same turn", { skip }, async () => {
  await reset();
  await check(S01(), "stale release setup");
  await h(() => window.harness.failNext("checkImport"));
  assert.equal((await pressImport("stale release: staged")).batchOpen, "true");
  await button("Release the unfinished import").waitFor();
  await clearThenClickOldAction("Release the unfinished import");
  await button("Release the unfinished import").waitFor();
});

test("browser turns: Clear all invalidates Check again in the same turn", { skip }, async () => {
  await reset();
  await h(() => window.harness.longAnalyses(1));
  await dropFiles(S01());
  if (await settle() === "first-run") await answerFirstRun({ until: "[data-elapsed]" });
  await frame.getByText("Pairing the Bank Book with the trades and replaying the lots…").waitFor();
  await button("Cancel").click();
  const page = frame.locator("[data-drop-id]");
  const id = Number(await page.getAttribute("data-drop-id"));
  await h(() => {
    const buttons = [...document.querySelectorAll("button")];
    const oldCheck = buttons.find((b) => b.textContent === "Check again");
    buttons.find((b) => b.textContent === "Clear all").click();
    oldCheck.click();
  });
  await frame.getByRole("list", { name: "Selected files" }).waitFor({ state: "detached" });
  assert.equal(Number(await page.getAttribute("data-drop-id")), id + 1);
});

test("browser: oversized files are removable without reading their bytes", { skip }, async () => {
  await reset();
  await h(() => {
    const slice = File.prototype.slice;
    window.oversizedSlices = 0;
    window.restoreOversizedSlice = () => { File.prototype.slice = slice; };
    File.prototype.slice = function (...args) {
      if (this.size <= 5 * 1024 * 1024) return slice.apply(this, args);
      window.oversizedSlices++;
      throw new Error("oversized read attempted");
    };
  });
  try {
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 1);
    await dropFiles([oversized, oversized]);
    await settleChecked();
    assert.match((await screen()).text, /File 1 is larger than 5 MiB/);
    assert.match((await screen()).text, /File 2 is larger than 5 MiB/);
    assert.equal(await h(() => window.oversizedSlices), 0);
    await button("Remove file 2").click();
    await settleChecked();
    assert.equal(await frame.getByRole("list", { name: "Selected files" }).getByRole("listitem").count(), 1);
  } finally {
    await h(() => {
      window.restoreOversizedSlice();
      delete window.restoreOversizedSlice;
      delete window.oversizedSlices;
    });
  }
});

test("browser: cancelling a hung digest unlocks the chooser without recording an unreadable file", { skip }, async () => {
  await reset();
  await dropFiles([S01().bankBook]);
  await settleChecked();
  let unreadable;
  try {
    await h(() => {
      const file = new File(["x".repeat(65537)], "held-digest.csv");
      const chunk = new Blob(["held"]);
      const set = WeakMap.prototype.set;
      const read = FileReader.prototype.readAsArrayBuffer;
      const abort = FileReader.prototype.abort;
      let unreadable = 0;
      let heldReader;
      let aborted = false;
      window.stopWatchingDigest = () => {
        WeakMap.prototype.set = set;
        FileReader.prototype.readAsArrayBuffer = read;
        FileReader.prototype.abort = abort;
        return { unreadable, aborted };
      };
      WeakMap.prototype.set = function (key, value) {
        if (key === file) unreadable++;
        return set.call(this, key, value);
      };
      FileReader.prototype.readAsArrayBuffer = function (blob) {
        if (blob !== chunk) return read.call(this, blob);
        heldReader = this;
        window.digestPending = true;
      };
      FileReader.prototype.abort = function () {
        if (this !== heldReader) return abort.call(this);
        aborted = true;
      };
      chunk.arrayBuffer = () => {
        window.digestPending = true;
        return new Promise(() => {});
      };
      file.slice = () => chunk;
      const drop = new DragEvent("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(drop, "dataTransfer", { value: { files: [file] } });
      document.querySelector('[aria-label="Drop zone"]').dispatchEvent(drop);
    });
    await frame.waitForFunction(() => window.digestPending);
    const chooser = frame.locator('input[type="file"]');
    assert.equal(await chooser.isDisabled(), true);
    await button("Cancel").click();
    await frame.getByText("Stopped. Your files are still selected.").waitFor({ timeout: 4_000 });
    assert.equal(await chooser.isEnabled(), true);
  } finally {
    unreadable = await h(() => {
      const result = window.stopWatchingDigest?.();
      delete window.digestPending;
      delete window.stopWatchingDigest;
      return result;
    });
  }
  assert.deepEqual(unreadable, { unreadable: 0, aborted: true });
  assert.equal(await frame.getByRole("list", { name: "Selected files" }).getByRole("listitem").count(), 1);
});

test("browser: cancelling a replacement preserves the committed selection", { skip }, async () => {
  await reset();
  await dropFiles([S01().bankBook]);
  await settleChecked();
  const started = (await h(() => window.harness.workers())).started;
  await h(() => window.harness.holdNextSelection());
  await dropFiles([Buffer.from(read(S01().bankBook) + "\n")], { append: true });
  await frame.waitForFunction((count) => window.harness.workers().started > count, started);
  await button("Cancel").click();
  await button("Remove file 1").click();
  await frame.getByRole("list", { name: "Selected files" }).waitFor({ state: "detached" });
});

test("browser: worker clears a stale report kind when a file becomes unreadable", { skip }, async () => {
  await reset();
  await dropFiles([S01().bankBook]);
  await settleChecked();
  await h(() => window.harness.refuseFirstSelectedFile());
  await dropFiles(["example,extra"], { append: true });
  await settleChecked();
  const list = frame.getByRole("list", { name: "Selected files" });
  assert.match(await list.getByRole("listitem").first().textContent(), /File 1: not recognised/);
  assert.match((await screen()).text, /File 1 could not be read/);
});

test("browser: an over-cap addition is refused without reading any chunks", { skip }, async () => {
  await reset();
  await dropFiles(Array.from({ length: 12 }, (_, i) => `example,${i}`));
  await settleChecked();
  const list = frame.getByRole("list", { name: "Selected files" });
  assert.equal(await list.getByRole("listitem").count(), 12);
  const before = await list.textContent();
  const page = frame.locator("[data-drop-id]");
  const dropId = await page.getAttribute("data-drop-id");
  await h(() => {
    const slice = File.prototype.slice;
    let reads = 0;
    window.restoreCapSlice = () => {
      File.prototype.slice = slice;
      delete window.restoreCapSlice;
      return reads;
    };
    File.prototype.slice = function (...args) {
      reads++;
      return slice.apply(this, args);
    };
  });
  let reads;
  try {
    await dropFiles(Array.from({ length: 13 }, (_, i) => `added,${i}`), { append: true });
    await frame.getByText("Too many files. Remove some before adding more.").waitFor({ timeout: 4_000 });
  } finally {
    reads = await h(() => window.restoreCapSlice());
  }
  assert.equal(reads, 0);
  assert.equal(await list.textContent(), before);
  assert.equal(await page.getAttribute("data-drop-id"), dropId);
});

test("browser: overflow file 13 remains removable", { skip }, async () => {
  await reset();
  await dropFiles(Array.from({ length: 13 }, (_, i) => `example,${i}`));
  await settleChecked();
  const list = frame.getByRole("list", { name: "Selected files" });
  assert.equal(await list.getByRole("listitem").count(), 13);
  assert.match((await screen()).text, /More than 12 files are selected/);
  await button("Remove file 13").click();
  await settleChecked();
  assert.equal(await list.getByRole("listitem").count(), 12);
  assert.doesNotMatch((await screen()).text, /More than 12 files are selected/);
});

test("browser: file count follows deduplication and worker replacement", { skip }, async () => {
  await reset();
  const good = read(S01().bankBook);
  await dropFiles([...Array(13).fill(Buffer.from(good)), Buffer.from(good + "\r")]);
  await settleChecked();
  const list = frame.getByRole("list", { name: "Selected files" });
  assert.equal(await list.getByRole("listitem").count(), 1);
  assert.match(await list.textContent(), /File 1: Bank Book/);
  assert.match((await screen()).text, /File 1/i);
  assert.doesNotMatch((await screen()).text, /More than 12 files/);
});

test("browser: two fresh reports of the same kind keep the corrected bytes", { skip }, async () => {
  await reset();
  const good = read(S01().bankBook);
  const bad = good.replace(/From \d\d\/\d\d\/\d{4}/, "From 01/01/2020");
  assert.notEqual(bad, good);
  await dropFiles([Buffer.from(bad), Buffer.from(good)]);
  await settleChecked();
  const list = frame.getByRole("list", { name: "Selected files" });
  assert.equal(await list.getByRole("listitem").count(), 1);
  await frame.getByText(/Replaced the Bank Book/).waitFor();
  for (const name of droppedNames) assert.ok(!(await screenText()).includes(name));
  await dropFiles(Object.values(S01()).filter((file) => file !== S01().bankBook), { append: true });
  if (await settle() === "first-run") await answerFirstRun();
  await settleChecked();
  assert.equal((await screen()).importEnabled, true);
});

test("browser turns: first-run writes lock the selected files", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  const create = button("Create account");
  await create.waitFor();
  await h(() => window.harness.holdCalls("createAccount"));
  await create.click();
  await frame.waitForFunction(() => window.harness.heldCalls() > 0);
  assert.equal(await frame.locator('input[type="file"]').isDisabled(), true);
  assert.equal(await button("Remove file 1").isDisabled(), true);
  assert.equal(await button("Clear all").isDisabled(), true);
  await h((isin) => {
    window.harness.holdCalls("storageGet", `isin:${isin}`, "first-run read");
    window.harness.releaseCalls();
  }, ISIN.IND);
  await frame.waitForFunction(() => window.harness.heldCalls("first-run read") > 0);
  assert.equal(await button("Clear all").isDisabled(), true);
  await h(() => window.harness.releaseCalls("first-run read"));
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.equal(await button("Clear all").isEnabled(), true);
});


for (const typed of [false, true]) {
  test("browser listings: Settings " + (typed ? "typed search supersedes" : "close retires") + " held discovery", { skip }, async () => {
    await reset();
    await check(S01(), "Settings discovery lifetime");
    await h(() => { window.heldListingSearch = window.harness.holdEmptyListingSearch("EXIND"); });
    await changeListing(ISIN.IND);
    await frame.waitForFunction(() => window.heldListingSearch.queries.length === 1);
    const card = mappingRow(ISIN.IND).locator("[data-listing-card]");
    if (typed) {
      await card.getByRole("textbox").fill("EXIND.NS");
      await card.getByRole("button", { name: "Search", exact: true }).click();
      await card.getByRole("radio", { name: /\bEXIND/ }).waitFor();
    } else {
      await mappingRow(ISIN.IND).getByRole("button", { name: "Close", exact: true }).click();
      await card.waitFor({ state: "detached" });
    }
    await h(async () => {
      window.heldListingSearch.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(await h(() => window.heldListingSearch.queries), typed ? ["EXIND", "EXIND.NS"] : ["EXIND"]);
  });
}

test("browser listings: Refresh keeps each name, price symbol and BSE note in view until the new ones are read", { skip }, async () => {
  await reset();
  await h((isin) => {
    window.harness.seedSettingsListings([
      { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "Example Zinc" },
      { isin: isin.POW, symbol: "999901", exchangeMic: "XBOM", name: "Example Power" },
      { isin: isin.ETF, symbol: "EXETF", exchangeMic: "XNSE", name: "Example Fund", locked: true },
    ]);
    window.harness.editAssetForSettings(window.harness.mapping(isin.ETF).assetId, "Example Fund", {
      overrides: { YAHOO: { type: "equity_symbol", symbol: "EXETF-FIXTURE.NS" } },
    });
    window.harness.reload();
  }, ISIN);
  const shown = async () => (await Promise.all(Object.values(ISIN).map((isin) => mappingRow(isin).allInnerTexts()))).map((texts) => texts.join(" ").replace(/\s+/g, " "));
  const refresh = button("Refresh");
  await mappingRow(ISIN.IND).getByText("Example Zinc").waitFor();
  await mappingRow(ISIN.POW).getByText("The current exchange table lists BSE scrip EXPOW for this ISIN.").waitFor();
  await mappingRow(ISIN.ETF).getByText("Price symbol EXETF-FIXTURE.NS · Yahoo").waitFor();
  const before = await shown();
  assert.match(before.join("\n"), /Example Zinc[^]*Example Power[^]*Example Fund/);
  // First nothing of the new read has come, then all of it but one name.
  await h((isin) => window.harness.holdCalls("storageGet", `listing-name:${isin}`, "names"), ISIN.IND);
  await h(() => window.harness.holdCalls("assetProfile", undefined, "profiles"));
  await refresh.click();
  await frame.waitForFunction(() => window.harness.heldCalls("profiles") > 0);
  assert.deepEqual(await shown(), before);
  await h(() => window.harness.releaseCalls("profiles"));
  await frame.waitForFunction(() => window.harness.heldCalls("names") > 0);
  assert.deepEqual(await shown(), before);
  // Refreshed again before that name came: still nothing blinks.
  await refresh.click();
  await frame.waitForFunction(() => window.harness.heldCalls("names") > 1);
  assert.deepEqual(await shown(), before);
  // What's read replaces it: a name since removed goes.
  await h((isin) => window.harness.forgetListingName(isin), ISIN.IND);
  await h(() => window.harness.releaseCalls("names"));
  await mappingRow(ISIN.IND).getByText("Example Zinc").waitFor({ state: "detached" });
  assert.deepEqual((await shown()).slice(1), before.slice(1));
});

test("browser listings: a name that came before the rest of its read stays through the next Refresh", { skip }, async () => {
  await reset();
  await h((isin) => {
    window.harness.holdCalls("storageGet", `listing-name:${isin.POW}`, "late name");
    window.harness.seedSettingsListings([
      { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "Example Zinc" },
      { isin: isin.POW, symbol: "EXPOW", exchangeMic: "XNSE", name: "Example Power" },
    ]);
  }, ISIN);
  // EXPOW's name never comes, so this read never finishes.
  await mappingRow(ISIN.IND).getByText("Example Zinc").waitFor();
  await h((isin) => window.harness.holdCalls("storageGet", `listing-name:${isin}`, "second read"), ISIN.IND);
  await button("Refresh").click();
  await frame.waitForFunction(() => window.harness.heldCalls("second read") > 0);
  assert.equal(await mappingRow(ISIN.IND).getByText("Example Zinc").count(), 1);
  await h(() => { window.harness.releaseCalls("late name"); window.harness.releaseCalls("second read"); });
  await mappingRow(ISIN.POW).getByText("Example Power").waitFor();
});

test("browser listings: a price symbol goes with the asset cleared from its listing, or replaced, at once", { skip }, async () => {
  await reset();
  await h((isin) => {
    window.harness.seedSettingsListings([
      { isin: isin.IND, symbol: "EXIND", exchangeMic: "XNSE", name: "Example Zinc", locked: true },
      { isin: isin.ETF, symbol: "EXETF", exchangeMic: "XNSE", name: "Example Fund", recorded: true },
    ]);
    window.harness.editAssetForSettings(window.harness.mapping(isin.ETF).assetId, "Example Fund", {
      overrides: { YAHOO: { type: "equity_symbol", symbol: "EXETF-FIXTURE.NS" } },
    });
    window.harness.reload();
  }, ISIN);
  const row = mappingRow(ISIN.ETF);
  const recorded = (await h((isin) => window.harness.mapping(isin), ISIN.ETF)).assetId;
  const other = await h(() => window.harness.addAsset({ symbol: "EXOTHER", name: "Example Other" }));
  // The same listing without its asset, then with another one, and the read of what it shows now held up.
  for (const now of [undefined, other]) {
    await row.getByText("Price symbol EXETF-FIXTURE.NS · Yahoo").waitFor();
    await h(({ isin, now }) => window.harness.restoreSettingsListing(isin, "EXETF", "XNSE", now), { isin: ISIN.ETF, now });
    await h(() => window.harness.holdCalls("assetProfile", undefined, "profiles"));
    await button("Refresh").click();
    await frame.waitForFunction(() => window.harness.heldCalls("profiles") > 0);
    await row.getByText("Price symbol EXETF-FIXTURE.NS").waitFor({ state: "detached", timeout: 4_000 });
    assert.equal(await row.getByText("Example Fund").count(), 1, "the listing's own name stays");
    await h(({ isin, recorded }) => {
      window.harness.clearHooks();
      window.harness.releaseCalls("profiles");
      window.harness.restoreSettingsListing(isin, "EXETF", "XNSE", recorded);
    }, { isin: ISIN.ETF, recorded });
    await button("Refresh").click();
  }

  // A listing with no recorded asset shows the symbol of its trades' asset, which another read may find changed: it isn't kept either.
  await h((isin) => {
    window.harness.clearHooks();
    window.harness.editAssetForSettings(window.harness.mapping(isin).assetId, "Example Zinc", {
      overrides: { YAHOO: { type: "equity_symbol", symbol: "EXIND-FIXTURE.NS" } },
    });
    window.harness.restoreSettingsListing(isin, "EXIND");
  }, ISIN.IND);
  const traded = mappingRow(ISIN.IND);
  await button("Refresh").click();
  await traded.getByText("Price symbol EXIND-FIXTURE.NS · Yahoo").waitFor();
  await h(() => window.harness.holdCalls("assetProfile", undefined, "profiles"));
  await button("Refresh").click();
  await frame.waitForFunction(() => window.harness.heldCalls("profiles") > 0);
  await traded.getByText("Price symbol EXIND-FIXTURE.NS").waitFor({ state: "detached", timeout: 4_000 });
  assert.equal(await traded.getByRole("button", { name: "Imported, so locked" }).count(), 1, "its lock stays until its status is read");
  await h(() => window.harness.releaseCalls("profiles"));
  await traded.getByText("Price symbol EXIND-FIXTURE.NS · Yahoo").waitFor();
});

test("browser listings: re-adding files after confirming matches before account selection", { skip }, async () => {
  await reset();
  await h(() => {
    window.restoreIndustries = window.harness.hideListingDuringDiscovery("EXIND");
    window.restoreFund = window.harness.hideListingDuringDiscovery("EXETF");
  });
  await dropFiles(S01());
  const count = frame.getByText(/^\d+ securit(?:y|ies) still needs? you to pick a listing$/);
  await count.filter({ hasText: /^2 securities/ }).waitFor();
  await confirmAll().click();
  await frame.locator(`[data-match-row][data-isin="${ISIN.POW}"][data-state="saved"]`).waitFor();
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.equal(await count.textContent(), "2 securities still need you to pick a listing");
  assert.equal((await h((isin) => window.harness.mapping(isin), ISIN.POW)).symbol, "EXPOW");
  assert.equal((await h(() => window.harness.accounts())).length, 0);
  await h(() => window.restoreIndustries());
  const industry = card(ISIN.IND);
  await industry.getByRole("textbox").fill("EXIND");
  await industry.getByRole("button", { name: "Search", exact: true }).click();
  await industry.locator("input:checked").waitFor();
  assert.equal(await count.textContent(), "1 security still needs you to pick a listing");
  assert.equal(await confirmAll().count(), 0);
  await button("Clear all").click();
  await count.waitFor({ state: "detached" });
  await h(() => window.restoreFund());
  await dropFiles(S01());
  await button("Create account").waitFor();
  for (const isin of [ISIN.IND, ISIN.ETF]) await matchLine(isin).locator('xpath=self::*[@data-state="matched"]').waitFor();
  assert.equal(await confirmAll().textContent(), "Confirm all 2");
  assert.equal(await count.count(), 0);
  assert.equal(await frame.getByRole("button", { name: /^Repair / }).count(), 0);
});

test("browser listings: block-deal results fold and bulk confirmation saves the normal ticker", { skip }, async () => {
  await reset();
  await h(() => window.harness.addBlockDealResult("EXIND"));
  await dropFiles(S01());
  const card = matchLine(ISIN.IND);
  await openLine(ISIN.IND);
  const block = card.getByRole("radio", { name: /EXIND-BL/ });
  const normal = card.getByRole("radio", { name: / · EXIND(?: |$)/ });
  await normal.waitFor({ timeout: 5_000 });
  assert.equal(await normal.isChecked(), true);
  assert.equal(await block.isVisible(), false);
  await card.getByText("Show 1 other result", { exact: true }).click();
  assert.equal(await block.isDisabled(), true);
  await card.getByRole("button", { name: /^Close / }).click();
  await normal.waitFor({ state: "detached" });
  await button("Confirm all 3").click();
  await unconfirmed(ISIN.IND).waitFor({ state: "detached", timeout: 5_000 });
  assert.equal((await h((isin) => window.harness.mapping(isin), ISIN.IND)).symbol, "EXIND");
});

test("browser listings: a failed batch can be retried after clearing and re-adding files", { skip }, async () => {
  await reset();
  await dropFiles(S01());
  await frame.getByRole("button", { name: "Confirm all 3", disabled: false }).waitFor();
  await h(() => window.harness.failNext("storageSet"));
  const batch = confirmAll();
  await batch.click();
  await frame.getByText(/A call to Wealthfolio failed.*storage/).first().waitFor();
  await button("Clear all").click();
  await dropFiles(S01());
  await frame.getByRole("button", { name: "Confirm all 3", disabled: false }).waitFor();
  await batch.click();
  for (const [isin, symbol] of [[ISIN.IND, "EXIND"], [ISIN.POW, "EXPOW"], [ISIN.ETF, "EXETF"]]) {
    await frame.locator(`[data-match-row][data-isin="${isin}"][data-state="saved"]`).getByText(`NSE · ${symbol}`, { exact: true }).waitFor();
    assert.equal((await h((i) => window.harness.mapping(i), isin)).symbol, symbol);
  }
});

test("browser listings: a mapping owned by another security explains individual confirmation", { skip }, async () => {
  await reset();
  await check(S01(), "conflicting ownership: first run");
  await h(({ ind, pow }) => {
    window.harness.claimListing(ind, "EXCONFLICT");
    window.harness.claimListing(pow, "EXCONFLICT");
  }, { ind: ISIN.IND, pow: ISIN.POW });
  await dropFiles(S01());
  await card(ISIN.IND).getByRole("radio", { name: /^NSE · EXIND\b/ }).waitFor();
  assert.equal(await card(ISIN.IND).locator("input:checked").count(), 1);
  assert.equal(await confirmAll().count(), 0);
  assert.equal(await frame.getByRole("button", { name: /^Repair / }).count(), 0);
  await frame.getByText(/The saved listing belongs to another security/).waitFor();
});

const confirmedIsins = () => h((isins) => isins.filter((isin) => window.harness.mapping(isin)), Object.values(ISIN));

test("browser listings: Start over names what to delete first, then clears everything and starts the page again", { skip }, async () => {
  await reset();
  assert.equal(await frame.locator("[data-start-over]").count(), 0, "nothing is saved yet");
  const { accountId } = await imports("s01-inception", "s01");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await check(S01(), "start over: the files still shown", { firstRun: false });
  assert.equal(await button("Start over…").count(), 0, "it's folded away until it's opened");
  await unfoldStartOver();
  await button("Start over…").press("Enter");
  await startOverPanel().getByText("PMS · 20 imported activities", { exact: true }).waitFor();
  assert.equal(await startOverPanel().evaluate((panel) => panel === document.activeElement), true);
  assert.equal(await startOverPanel().getByText(/all 3 confirmed listings\. It deletes no account or activity in Wealthfolio\.$/).count(), 1);
  assert.equal(await button("Clear everything").count(), 0, "not while activities are left");
  await startOverPanel().getByRole("button", { name: "Close", exact: true }).press("Enter");
  assert.equal(await button("Start over…").evaluate((element) => element === document.activeElement), true);

  await unfoldStartOver();
  await button("Start over…").click();
  await h((id) => window.harness.deleteAccount(id), accountId);
  const before = await h(() => window.harness.snapshot());
  // Each step takes the focus the last one's button had, and is said.
  const heard = () => frame.locator("[data-start-over-heard]").textContent();
  const told = () => frame.locator("[data-start-over-said]").textContent();
  assert.equal(await heard(), "These accounts still have activities this add-on imported: PMS.");
  assert.equal(await told(), "", "what's left is said with the panel, not outside what can be folded away");
  await startOverPanel().getByRole("button", { name: "Check again" }).press("Enter");
  await button("Clear everything").waitFor();
  assert.equal(await startOverPanel().evaluate((panel) => panel === document.activeElement), true);
  assert.equal(await heard(), "No activity this add-on imported is left in Wealthfolio's accounts.");
  assert.equal(await h(() => window.harness.snapshot()), before, "looking changes nothing");
  // Folded away while it clears, it still says how that went.
  await h(() => window.harness.holdCalls("storageDelete"));
  await button("Clear everything").press("Enter");
  await frame.waitForFunction(() => window.harness.heldCalls() > 0);
  await frame.locator("[data-start-over] summary").press("Enter");
  assert.equal(await startOverPanel().count(), 0);
  await h(() => window.harness.releaseCalls());
  const outcome = frame.locator('[data-start-over-outcome="done"]');
  await outcome.waitFor();
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.match(await outcome.textContent(), /^Cleared: /);
  assert.equal(await told(), await outcome.textContent());
  assert.equal(await frame.locator("[data-start-over] summary").evaluate((element) => element === document.activeElement), true, "where the user left the focus");
  assert.deepEqual(await confirmedIsins(), []);
  await frame.getByRole("list", { name: "Selected files" }).waitFor({ state: "detached" });
  assert.equal(await frame.locator("[data-verdict]").count(), 0);
  assert.equal(await button("Start over…").count(), 0, "nothing is left to clear");

  // The same files are a first import again: every listing is asked, matched to the asset Wealthfolio kept, and the notice goes once something is saved.
  await h(() => window.harness.enrichAssets());
  await imports("s01-inception", "s01");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.equal((await confirmedIsins()).length, 3);
  assert.equal(await frame.getByText(/^Cleared: /).count(), 0);
});

test("browser listings: Start over waits for an answer about archived accounts, and stops when something is imported meanwhile", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await h((id) => {
    window.harness.deleteAccount(id);
    window.harness.addArchivedAccount("Example Archive");
  }, accountId);
  await unfoldStartOver();
  await button("Start over…").click();
  const clear = button("Clear everything");
  await startOverPanel().getByRole("group", { name: "Archived accounts" }).getByText("Example Archive", { exact: true }).waitFor();
  assert.equal(await clear.isDisabled(), true);
  await startOverPanel().getByRole("checkbox", { name: "None of these archived accounts holds an activity this add-on imported" }).check();
  await h(() => window.harness.addArchivedAccount("Example Second Archive"));
  await clear.click();
  await frame.locator('[data-start-over-outcome="stopped"]').getByText("The archived accounts changed, so it stopped. Press Start over again to check them.", { exact: true }).waitFor();
  assert.equal((await confirmedIsins()).length, 3);

  // Asked again, the new list needs its own answer.
  await unfoldStartOver();
  await button("Start over…").click();
  await startOverPanel().getByText("Example Second Archive", { exact: true }).waitFor();
  assert.equal(await clear.isDisabled(), true);
  await startOverPanel().getByRole("checkbox").check();
  // Settings read again: so is this, and the answer given to the last reading goes with it.
  await h(() => window.harness.addArchivedAccount("Example Third Archive"));
  await button("Refresh").click();
  await startOverPanel().getByText("Example Third Archive", { exact: true }).waitFor();
  assert.equal(await clear.isDisabled(), true);
  await startOverPanel().getByRole("checkbox").check();
  await clear.click();
  await frame.locator('[data-start-over-outcome="done"]').waitFor();
  assert.deepEqual(await confirmedIsins(), []);
});

test("browser listings: Start over says when it can't check what's left, and can check again", { skip }, async () => {
  await reset();
  await imports("s01-inception", "s01");
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  await h(() => window.harness.failNext("listAccounts"));
  await unfoldStartOver();
  await button("Start over…").click();
  await startOverPanel().getByText("Couldn't check what's left in Wealthfolio.", { exact: true }).waitFor();
  assert.equal(await button("Clear everything").count(), 0);
  await startOverPanel().getByRole("button", { name: "Check again" }).click();
  await startOverPanel().getByText("PMS · 20 imported activities", { exact: true }).waitFor();
});

test("browser listings: Start over is there for saved listings the add-on can't read, and clears them", { skip }, async () => {
  await reset();
  await check(S01(), "unreadable listing: first run");
  await h((isin) => { window.harness.breakListing(isin); window.harness.addArchivedAccount("Example Archive"); }, ISIN.IND);
  await button("Refresh").click();
  await frame.getByText("Couldn't read the confirmed listings.").waitFor();
  await unfoldStartOver();
  await button("Start over…").click();
  await startOverPanel().getByText(/all 3 confirmed listings/).waitFor();
  assert.match(await frame.locator("[data-start-over-heard]").textContent(), /It can't see archived ones, and asks about them\.$/);
  await startOverPanel().getByRole("checkbox").check();
  // A Refresh that fails again still reads this again, and its answer goes.
  await button("Refresh").click();
  await frame.waitForFunction(() => { const box = document.querySelector("[data-start-over] input[type=checkbox]"); return box && !box.checked; });
  await startOverPanel().getByRole("checkbox").check();
  await button("Clear everything").click();
  await frame.locator('[data-start-over-outcome="done"]').waitFor();
  await frame.getByText("No listing is confirmed yet.").waitFor();
  assert.equal(await frame.getByText("Couldn't read the confirmed listings.").count(), 0);
});

test("browser listings: Start over's \"cleared\" goes once Settings reads something saved again, though its own refresh failed", { skip }, async () => {
  await reset();
  await check(S01(), "cleared notice: first run");
  // Settings' read of the listings right after the clearing (Start over's own last look is the first) fails, so it still shows what it had.
  await h(() => window.harness.failIndexReadOnceCleared(2));
  await unfoldStartOver();
  await button("Start over…").click();
  await button("Clear everything").click();
  const notice = frame.locator('[data-start-over-outcome="done"]');
  await notice.waitFor();
  await frame.getByText("Couldn't read the confirmed listings.").waitFor();
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.equal(await notice.count(), 1);
  // Another tab confirms a listing; Refresh finds it.
  await h((isin) => window.harness.confirmElsewhere(isin, "EXIND"), ISIN.IND);
  await button("Refresh").click();
  await frame.getByText("Couldn't read the confirmed listings.").waitFor({ state: "detached" });
  await mappingRow(ISIN.IND).first().waitFor();
  assert.equal(await notice.count(), 0);
  // Cleared again; another tab imports. Refresh finds the account, though it can't read the listings.
  await unfoldStartOver();
  await button("Start over…").click();
  await button("Clear everything").click();
  await notice.waitFor();
  await frame.getByText("No listing is confirmed yet.").waitFor();
  await h(() => { window.harness.failIndexReadOnceCleared(1); window.harness.addArchivedAccount("Example Other Tab", true); });
  await button("Refresh").click();
  await frame.getByText("Couldn't read the confirmed listings.").waitFor();
  await frame.getByText("Example Other Tab").first().waitFor();
  assert.equal(await notice.count(), 0);
});

test("browser listings: a Start over that fails part of the way says so, and pressed again clears the rest", { skip }, async () => {
  await reset();
  await check(S01(), "partial start over: first run");
  await h(() => window.harness.failNthDelete(2));
  await unfoldStartOver();
  await button("Start over…").click();
  await button("Clear everything").click();
  await frame.locator('[data-start-over-outcome="stopped"]').getByText(/Press Start over again to finish\.$/).waitFor();
  await frame.locator("[data-writing]").waitFor({ state: "detached" });
  assert.equal((await confirmedIsins()).length, 2);
  await unfoldStartOver();
  await button("Start over…").click();
  await startOverPanel().getByText(/the 2 confirmed listings/).waitFor();
  await button("Clear everything").click();
  await frame.locator('[data-start-over-outcome="done"]').waitFor();
  assert.deepEqual(await confirmedIsins(), []);
});

test("browser listings: a Start over that stops leaves the re-import a changed listing asked for", { skip }, async () => {
  await reset();
  const { accountId } = await imports("s01-inception", "s01");
  await h(() => window.harness.addAsset({ symbol: "EXFIXNEW" }));
  const dialog = await repairDialog();
  await clearRepairActivities(dialog, accountId);
  await dialog.getByRole("button", { name: "Forget and switch listing" }).click();
  await frame.getByText("Re-import from inception for PMS.", { exact: true }).waitFor();
  await h(() => window.harness.addArchivedAccount("Example Archive"));
  await unfoldStartOver();
  await button("Start over…").click();
  await startOverPanel().getByRole("checkbox").check();
  await h(() => window.harness.addArchivedAccount("Example Second Archive"));
  await button("Clear everything").click();
  await frame.locator('[data-start-over-outcome="stopped"]').waitFor();
  assert.equal(await frame.getByText("Re-import from inception for PMS.", { exact: true }).count(), 1);
});

// Last, and in every part: each filtered run (package.json's test:browser:*) checks itself, whatever tests it was dealt.
nodeTest("browser: no console message carries a value or a file name; every analysis worker ended with its job", { skip }, cleanRun);
nodeTest("browser turns: no console message carries a value or a file name; every analysis worker ended with its job", { skip }, cleanRun);
nodeTest("browser s01–s12: no console message carries a value or a file name; every analysis worker ended with its job", { skip }, cleanRun);
