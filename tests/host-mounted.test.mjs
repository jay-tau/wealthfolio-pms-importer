import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";

// The first-run components mounted in headless Chromium (playwright-core), driven as a user would:
// clicks, typing and searches that answer out of order, against the fake host (src/host/fake.ts)
// bundled into the page with esbuild (Vite's own). Made-up accounts and listings only. No server and
// no port: the page is set from a string. Skipped where Playwright's Chromium isn't installed
// (`pnpm exec playwright-core install chromium`). The bundle is built in the repository's gitignored
// `.cache/` (never in node_modules, which may be shared or read-only); esbuild resolves the
// dependencies from the repository's node_modules above it. Every console message, of every level,
// is kept, and none may carry the drops' distinctive made-up values.

const { chromium } = await import("playwright-core");
const browserPath = chromium.executablePath();
const skip = existsSync(browserPath) ? false : "Playwright's Chromium isn't installed";

const esbuild = createRequire(createRequire(import.meta.url).resolve("vite"))("esbuild");
await mkdir(resolve(".cache"), { recursive: true });
const temporary = await mkdtemp(resolve(".cache/pms-mounted-test-"));
const entry = join(temporary, "entry.tsx");
const src = (p) => JSON.stringify(resolve(p));
await writeFile(entry, `
import { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { FirstRunQuestions, ListingCard } from ${src("src/components/first-run/index.ts")};
import { ImportPage } from ${src("src/pages/import-page.tsx")};
import { FakeHost, fakeRandom } from ${src("src/host/fake.ts")};
import { accountKey, digestOf, fingerprintOf, serializeRecord } from ${src("src/core/index.ts")};
import { KeyedQueue } from ${src("src/host/lock.ts")};
import { PendingHolds } from ${src("src/host/deps.ts")};
import { createAccount, createPending } from ${src("src/host/accounts.ts")};
import { EXCHANGE_ASSET } from ${src("tests/support/tickers.ts")};

const ticker = (symbol, quoteType, name, mic = "XNSE") => ({
  symbol: symbol + (mic === "XNSE" ? ".NS" : ".BO"), canonicalSymbol: symbol, canonicalExchangeMic: mic, exchangeMic: mic,
  exchange: mic === "XNSE" ? "NSE" : "BSE", currency: "INR", quoteType, shortName: name, longName: name, score: 1,
});
const statement = (code, names, period = { from: "2026-11-16", to: "2026-11-19" }) => ({
  clientCode: code, trades: names.map(([name]) => ({ name })), isinByName: new Map(names), period,
});
const host = new FakeHost();
host.loadExchangeTable = async () => EXCHANGE_ASSET;
host.timezoneSetting = "Asia/Kolkata";
host.tickers = [
  { isins: ["INE000X01014"], result: ticker("EXIND", "EQUITY", "EXAMPLE INDUSTRIES LTD") },
  { isins: ["INE000Y01012"], result: ticker("EXPOW", "EQUITY", "EXAMPLE POWER LTD", "XBOM") },
  { isins: ["INE000Y01012"], result: ticker("EXPOW", "EQUITY", "EXAMPLE POWER LTD") },
  { result: ticker("ALPHA", "EQUITY", "ALPHA MADE-UP LTD") },
  { result: ticker("BETA", "EQUITY", "BETA MADE-UP LTD") },
];
/** Time the test moved on by hand (harness.advance): the wall clock runs on from it. */
let skew = 0;
/**
 * The monotonic clock moves only when the test moves it, so a step's timing (a read begun at 1:59 of
 * a create's two minutes) doesn't depend on how fast the browser and the driver are. No mounted
 * test waits on it: nothing here sleeps until a monotonic deadline.
 */
let ticks = performance.now();
const deps = {
  host, clock: { now: () => Date.now() + skew, monotonic: () => ticks, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }, random: fakeRandom(),
  locks: new KeyedQueue(), holds: new PendingHolds(),
};
const root = createRoot(document.getElementById("root"));
function Releaser({ q }) {
  useLayoutEffect(() => window.harness.release(q), [q]);
  return null;
}
let lastSuggestions;
function StandaloneCard(props) {
  const [pick, setPick] = useState();
  return <ListingCard searching={false} searchId={0} busy={false} onSearch={() => {}} onConfirm={(o) => (window.confirmed = o)} {...props} pick={pick} onPick={setPick} />;
}
const searches = [];
window.done = [];
window.harness = {
  host, deps, statement,
  importer() { root.render(<ImportPage deps={deps} />); },
  /** Another client's record on an account, as its first import stages it. */
  otherClientRecord(accountId) {
    host.storage.set(accountKey(accountId), serializeRecord({
      fingerprint: "e".repeat(64), timezone: "Asia/Kolkata", generation: "other-tab", to: null, digest: digestOf([], null), intervalDates: [],
      batch: { from: "2026-11-01", to: "2026-12-31", planHash: "e".repeat(64) },
    }));
  },
  /** Another tab's saved choice of an account for a client. */
  saveChoice(code, accountId) {
    host.storage.set("client:" + fingerprintOf(host.storage.get("salt"), code), accountId);
  },
  startCreate(code, name) {
    return createAccount(host, deps.locks, fingerprintOf(host.storage.get("salt"), code), name, deps.clock, deps);
  },
  /** Whether a create for a client may still land, as the page's lock queue holds it. */
  createHeld(code) {
    return createPending(deps.locks, fingerprintOf(host.storage.get("salt"), code));
  },
  /** The screen unmounted, nothing in its place. */
  clear() {
    root.render(null);
  },
  /**
   * The screen replaced by one whose layout effect releases a held search: in the commit that
   * unmounts the screen, before its passive cleanups run.
   */
  replaceReleasing(q) {
    root.render(<Releaser q={q} />);
  },
  /** Moves both clocks on. */
  advance(ms) {
    skew += ms;
    ticks += ms;
  },
  /** Typed searches wait for the test to answer them, in any order. */
  holdSearches() {
    const real = host.searchTicker.bind(host);
    const automatic = new Set([
      ...Object.values(EXCHANGE_ASSET.listings).map(([symbol]) => symbol),
      ...host.tickers.map(({ result }) => result.shortName),
      ...host.tickers.filter(({ isins }) => isins?.length).map(({ result }) => result.canonicalSymbol),
    ]);
    host.searchTicker = (q) => /^IN[A-Z0-9]{10}$/.test(q) || automatic.has(q)
      ? real(q) : new Promise((resolve) => searches.push({ q, release: () => resolve(real(q)) }));
  },
  pending: () => searches.map((s) => s.q),
  release(q) {
    const i = searches.findIndex((s) => s.q === q);
    searches.splice(i, 1)[0].release();
  },
  firstRun(code, names, period, onBusy) {
    const st = statement(code, names, period);
    root.render(<FirstRunQuestions deps={deps} statement={st} onBusy={onBusy} registerReload={(reload) => { window.harness.reloadFirstRun = reload; }} onDone={(id) => window.done.push(id)} />);
  },
  /** A card on its own; \`suggestions: "same"\` ranks the last set's results again (a new set object, the same results). */
  card(props) {
    if (props.suggestions === "same") props = { ...props, suggestions: { ...lastSuggestions } };
    else lastSuggestions = props.suggestions;
    root.render(<StandaloneCard {...props} />);
  },
};
`);
const bundle = join(temporary, "bundle.js");
await esbuild.build({
  entryPoints: [entry], outfile: bundle, bundle: true, format: "iife", platform: "browser", jsx: "automatic", logLevel: "silent",
  plugins: [{
    name: "observe-settled-search-before-render",
    setup(build) {
      build.onLoad({ filter: /first-run-questions\.tsx$/ }, async ({ path }) => {
        const { readFile } = await import("node:fs/promises");
        const source = await readFile(path, "utf8");
        const marker = "settledNow.current.set(isin, suggestions);";
        assert.ok(source.includes(marker));
        return { loader: "tsx", contents: source.replace(marker, marker + "\nwindow.beforeSearchRender?.(isin);")
          .replace('const approved = renderedMatches;', 'const approved = renderedMatches; window.beforeBatchValidation?.(settledNow.current);')
          .replace("  // Each card's automatic search runs once.\n  useEffect(() => {", "  // Each card's automatic search runs once.\n  const discover = () => {")
          .replace("  }, [deps, state, searchFor, isCurrent]);", "  };\n  useEffect(() => { discover(); window.captureDiscoveryEffect?.(discover); }, [deps, state, searchFor, isCurrent]);")
          .replace("        closeCard(isin);", "        closeCard(isin); window.afterCloseCard?.(isin);") };
      });
    },
  }],
  define: { "process.env.NODE_ENV": '"production"' },
});
const script = (await import("node:fs/promises")).readFile(bundle, "utf8");

let browser;
before(async () => {
  if (!skip) browser = await chromium.launch({ executablePath: browserPath });
});
after(async () => {
  await browser?.close();
  await rm(temporary, { recursive: true, force: true });
});

/** The drops' distinctive made-up values: no console message, of any level, may carry one. */
const CLIENT = "ZZ0001";
const CREATE_RETRY_TEXT = /Two minutes after that attempt, press Refresh to bring Create back\./;
const DISTINCTIVE = [CLIENT, "ZQXV", "unreachable", "lost reply"];

async function page() {
  const p = await browser.newPage();
  // A wait that fails, fails in seconds (a mutant then fails the file well inside its 120 s).
  p.setDefaultTimeout(5_000);
  const errors = [];
  /** Every console message, whatever its level, and each of its arguments' values (an object's nested fields too). */
  const logs = [];
  const pending = [];
  p.on("pageerror", (e) => errors.push(String(e)));
  p.on("console", (m) => {
    logs.push(`${m.type()}: ${m.text()}`);
    if (m.type() === "error") errors.push(m.text());
    for (const a of m.args()) {
      pending.push(a.jsonValue().then((v) => logs.push(JSON.stringify(v)), () => logs.push("(an argument that can't be read)")));
    }
  });
  await p.setContent(`<!doctype html><html><body><div id="root"></div><script>${await script}</script></body></html>`);
  const quiet = async () => {
    await Promise.all(pending);
    for (const v of DISTINCTIVE) assert.ok(logs.every((l) => !l.includes(v)), `no console message carries ${v}`);
  };
  return { p, errors, logs, quiet };
}
// Made-up securities; ZQXV marks a name no console message may show.
const IND = ["EXAMPLE INDUSTRIES LTD", "INE000X01014"];
const POW = ["EXAMPLE POWER LTD", "INE000Y01012"];

test("mounted: the first run asks for the account with the note, then each listing; answered, it's done once", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByText("Import into this account from one device only.").waitFor();
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("ISIN INE000X01014").waitFor();
  assert.equal(await p.getByText("Import into this account from one device only.").count(), 0, "the note goes with the question");
  // Each card preselects its NSE listing (POW's BSE listing, ranked first by the search, isn't).
  const confirm = p.getByRole("button", { name: "Confirm this listing" });
  await assert.rejects(p.waitForFunction(() => window.done.length > 0, null, { timeout: 200 }));
  await confirm.first().click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await confirm.first().click();
  await p.waitForFunction(() => window.done.length === 1);
  assert.deepEqual(await p.evaluate(() => window.done), ["acct-0001"]);
  // A new drop is a new session: its completion is reported too, though nothing is left to ask.
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.waitForFunction(() => window.done.length === 2);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: only a card's latest search lands, and Confirm waits while one runs", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => window.harness.holdSearches());
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("NSE · EXIND", { exact: true }).waitFor();
  const box = p.getByLabel("Search for EXAMPLE INDUSTRIES LTD's listing");
  await box.fill("ALPHA");
  await p.getByRole("button", { name: "Search" }).click();
  await box.fill("BETA");
  await p.getByRole("button", { name: "Search" }).click();
  await p.waitForFunction(() => window.harness.pending().length === 2);
  await p.getByText("Searching…").waitFor();
  assert.ok(await p.getByRole("button", { name: "Confirm this listing" }).isDisabled(), "no confirming a hidden pick while searching");
  await p.evaluate(() => window.harness.release("BETA"));
  await p.getByText("NSE · BETA", { exact: true }).waitFor();
  await p.evaluate(() => window.harness.release("ALPHA"));
  await p.waitForTimeout(100);
  assert.equal(await p.getByText("NSE · ALPHA", { exact: true }).count(), 0, "the older search doesn't overwrite the newer");
  assert.equal(await p.getByText("NSE · BETA", { exact: true }).count(), 1);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a refused account choice keeps its message through the refresh, and the pick is cleared", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const h = window.harness.host;
    h.addAccount({ name: "Made-up empty" });
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByLabel(/Made-up empty/).check();
  // The account gets an activity before the click: no longer offered.
  await p.evaluate(() => window.harness.host.addForeignRow("acct-0001"));
  await p.getByRole("button", { name: "Use this account" }).click();
  await p.getByText("That account can't be used any more. Choose again.").waitFor();
  await p.waitForTimeout(100);
  assert.equal(await p.getByText("That account can't be used any more. Choose again.").count(), 1, "still shown after the refresh");
  assert.equal(await p.getByRole("button", { name: "Use this account" }).count(), 0, "nothing offered, nothing picked");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: an answered listing is retired even when the refresh after it fails, and nothing else is answered until a read succeeds", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("ISIN INE000X01014").waitFor();
  await p.getByText("NSE · EXIND", { exact: true }).waitFor();
  await p.evaluate(() => {
    window.harness.host.listAccounts = () => Promise.reject(new Error("unreachable"));
  });
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.getByText("ISIN INE000Y01012").waitFor();
  await p.getByRole("alert").first().waitFor();
  assert.ok(errors.every((e) => !e.includes("unreachable")), "the thrown text isn't shown or logged");
  // Until a read succeeds, nothing else can be answered; a read-only retry is offered.
  await p.getByText("NSE · EXPOW", { exact: true }).waitFor();
  assert.ok(await p.getByRole("button", { name: "Confirm this listing" }).isDisabled(), "no answer on a stale screen");
  await p.evaluate(() => {
    delete window.harness.host.listAccounts;
  });
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor({ state: "detached" });
  assert.ok(await p.getByRole("button", { name: "Confirm this listing" }).isEnabled(), "a successful read lets answers go on");
  await quiet();
  await p.close();
});

test("mounted: a read that asks for a listing again wins over the answer just given", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("NSE · EXIND", { exact: true }).waitFor();
  // The mapping is saved, then gone again (another tab, say) before the screen reads.
  await p.evaluate(() => {
    const h = window.harness.host;
    h.hooks.push((e) => {
      if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("isin:")) {
        h.hooks = [];
        h.storage.delete(String(e.args[0]));
      }
    });
  });
  await p.getByRole("button", { name: "Confirm this listing" }).click();
  await p.waitForFunction(() => window.harness.host.calls.filter((c) => c === "listAccounts").length >= 3);
  await p.waitForTimeout(100);
  assert.equal(await p.getByText("ISIN INE000X01014").count(), 1, "the question is asked again");
  assert.deepEqual(await p.evaluate(() => window.done), [], "not finished");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: the last answer doesn't finish the questions until a read after it succeeds", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("NSE · EXIND", { exact: true }).waitFor();
  await p.evaluate(() => {
    window.harness.host.listAccounts = () => Promise.reject(new Error("unreachable"));
  });
  await p.getByRole("button", { name: "Confirm this listing" }).click();
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  await p.waitForTimeout(50);
  assert.deepEqual(await p.evaluate(() => window.done), [], "not finished on a failed read");
  await p.evaluate(() => {
    delete window.harness.host.listAccounts;
  });
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.waitForFunction(() => window.done.length === 1);
  await quiet();
  await p.close();
});

test("mounted: a create whose reply is lost keeps Create off across a successful read until its account lands, and offers that one", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    window.harness.host.createMode = "late";
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText(/Wealthfolio didn't confirm the new account/).waitFor();
  // The read after it succeeded, before the account landed: Create stays off.
  await p.getByText(CREATE_RETRY_TEXT).waitFor();
  assert.ok(await p.getByRole("button", { name: "Create account" }).isDisabled());
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.waitForTimeout(50);
  assert.ok(await p.getByRole("button", { name: "Create account" }).isDisabled(), "still off: under two minutes, nothing new");
  // The create lands and the next read offers it.
  await p.evaluate(() => window.harness.host.landCreates());
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  // Offered to pick, but Create stays off: a new account proves nothing about this create.
  await p.getByLabel(/PMS/).check();
  assert.ok(await p.getByRole("button", { name: "Create account" }).isDisabled());
  await p.getByRole("button", { name: "Use this account" }).click();
  await p.getByText("ISIN INE000X01014").waitFor();
  assert.equal(await p.evaluate(() => window.harness.host.accounts.length), 1, "one account");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: after a lost create, Create comes back only with a read two minutes after it that shows no new account", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    window.harness.host.createMode = "late";
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  const hold = p.getByText(CREATE_RETRY_TEXT);
  await hold.waitFor();
  assert.match(await hold.textContent(), /A new account may still appear/);
  await p.evaluate(() => {
    window.harness.host.createMode = "normal";
    window.harness.host.lateCreates = [];
    window.harness.advance(119_000);
  });
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.waitForTimeout(50);
  assert.ok(await p.getByRole("button", { name: "Create account" }).isDisabled(), "a read under two minutes after it");
  await p.evaluate(() => window.harness.advance(1_000));
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await hold.waitFor({ state: "detached" });
  assert.ok(await p.getByRole("button", { name: "Create account" }).isEnabled());
  assert.equal(await p.getByText(/Other accounts can also be named “PMS”/).count(), 1);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a refused account choice keeps the unconfirmed create warning after expiry", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const id = await p.evaluate(() => {
    const h = window.harness.host;
    h.createMode = "late";
    return h.addAccount({ name: "Made-up empty" }).id;
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  const name = p.getByRole("textbox", { name: "New account name" });
  const create = p.getByRole("button", { name: "Create account" });
  const retry = p.getByRole("button", { name: "Refresh", exact: true });
  await name.fill("Made-up portfolio");
  await create.click();
  await retry.waitFor();

  const offered = p.getByRole("radio", { name: /Made-up empty/ });
  await offered.check();
  await p.evaluate((id) => {
    window.harness.host.accounts.find((account) => account.id === id).isArchived = true;
  }, id);
  await p.getByRole("button", { name: "Use this account" }).click();
  const refusal = p.getByText("That account can't be used any more. Choose again.");
  const unconfirmed = p.getByText("Wealthfolio didn't confirm the new account.", { exact: true });
  const warning = p.getByText(/Other accounts can also be named “Made-up portfolio”/);
  const hold = p.getByText(CREATE_RETRY_TEXT);
  await offered.waitFor({ state: "detached" });
  assert.ok(await refusal.isVisible());
  assert.ok(await unconfirmed.isVisible());
  assert.equal(await warning.count(), 1);
  assert.ok(await hold.isVisible());

  await p.evaluate(() => window.harness.advance(120_000));
  await retry.click();
  await hold.waitFor({ state: "detached" });
  assert.ok(await create.isEnabled());
  assert.equal(await warning.count(), 1, "the refused choice did not replace the create warning");
  assert.ok(await unconfirmed.isVisible());
  assert.ok(await refusal.isVisible());

  await name.fill("Made-up replacement");
  await create.click();
  await p.getByText(/Other accounts can also be named “Made-up replacement”/).waitFor();
  assert.equal(await warning.count(), 0);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a read's reply that comes after a later answer is dropped", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    window.harness.host.addAccount({ name: "Made-up empty" });
    window.harness.host.createMode = "late";
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText(CREATE_RETRY_TEXT).waitFor();
  // The retry's read is held; meanwhile the user picks the empty account.
  await p.evaluate(() => {
    const h = window.harness.host;
    let first = true;
    h.listAccounts = () => {
      if (!first) return Object.getPrototypeOf(h).listAccounts.call(h);
      first = false;
      const answer = Object.getPrototypeOf(h).listAccounts.call(h);
      return new Promise((resolve) => (window.releaseRead = () => resolve(answer)));
    };
  });
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.waitForFunction(() => window.releaseRead !== undefined);
  await p.getByLabel(/Made-up empty/).check();
  const reads = () => p.evaluate(() => window.harness.host.calls.filter((c) => c === "listAccounts").length);
  await p.getByRole("button", { name: "Use this account" }).click();
  await p.getByText("ISIN INE000X01014").waitFor();
  await p.waitForFunction(() => window.harness.host.calls.includes("storageSet"));
  await p.waitForTimeout(100);
  // The answer's own read waits behind the held one: one read at a time, so nothing is called after
  // the choice's write while the old read is held.
  const during = await reads();
  assert.deepEqual(await p.evaluate(() => {
    const c = window.harness.host.calls;
    return c.slice(c.lastIndexOf("storageSet") + 1);
  }), [], "the answer's read waits for the one in flight");
  // The old read, from before the choice, lands now: dropped, the question stays answered; then the answer's read runs.
  await p.evaluate(() => window.releaseRead());
  await p.waitForFunction((n) => window.harness.host.calls.filter((c) => c === "listAccounts").length > n, during);
  await p.waitForTimeout(100);
  assert.equal(await p.getByRole("button", { name: "Use this account" }).count(), 0, "the account question isn't brought back");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a failed typed search leaves no result set to confirm, only its error and the search", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("NSE · EXIND", { exact: true }).waitFor();
  await p.evaluate(() => {
    window.harness.host.searchTicker = () => Promise.reject(new Error("unreachable"));
  });
  await p.getByLabel("Search for EXAMPLE INDUSTRIES LTD's listing").fill("ALPHA");
  await p.getByRole("button", { name: "Search" }).click();
  await p.getByText(/A call to Wealthfolio failed|Wealthfolio couldn't be reached/).waitFor();
  assert.equal(await p.getByText("NSE · EXIND", { exact: true }).count(), 0, "the older results are gone");
  assert.ok(await p.getByRole("button", { name: "Confirm this listing" }).isDisabled(), "nothing to confirm");
  assert.ok(await p.getByRole("button", { name: "Search" }).isEnabled(), "the search stays");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: two clicks in one tick do exactly what one does", { skip }, async () => {
  const run = async (clicks) => {
    const { p, errors, quiet } = await page();
    await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
    await p.getByRole("button", { name: "Create account" }).waitFor();
    await p.evaluate((n) => {
      const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Create account");
      for (let i = 0; i < n; i++) button.click();
    }, clicks);
    await p.getByText("ISIN INE000X01014").waitFor();
    await p.waitForTimeout(100);
    const calls = await p.evaluate(() => window.harness.host.calls);
    assert.deepEqual(errors, []);
    await quiet();
    await p.close();
    return calls;
  };
  const one = await run(1);
  assert.equal(one.filter((c) => c === "createAccount").length, 1);
  assert.deepEqual(await run(2), one, "the second click does nothing at all");
});

test("mounted: a create that fails before anything is sent doesn't hold Create", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const h = window.harness.host;
    let thrown = false;
    h.hooks.push((e) => {
      if (!thrown && e.name === "storageGet" && e.phase === "before" && String(e.args[0]).startsWith("client:") && h.calls.includes("listAccounts")) {
        thrown = true;
        throw new Error("unreachable");
      }
    });
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText(/A call to Wealthfolio failed/).waitFor();
  await p.waitForTimeout(50);
  assert.equal(await p.getByText(CREATE_RETRY_TEXT).count(), 0);
  assert.ok(await p.getByRole("button", { name: "Create account" }).isEnabled());
  assert.equal(await p.evaluate(() => window.harness.host.calls.filter((c) => c === "createAccount").length), 0, "nothing was sent");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a lost create's hold survives a new drop's remount on the same page", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    window.harness.host.createMode = "late";
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  const name = p.getByRole("textbox", { name: "New account name" });
  await name.fill(" \u0085 ");
  const create = p.getByRole("button", { name: "Create account" });
  assert.ok(await create.isDisabled());
  for (const invalid of [" Z ", " ☕ ", "🌿".repeat(25) + "Z", "🇮🇳".repeat(13)]) {
    await name.fill(invalid);
    assert.equal(await name.getAttribute("aria-invalid"), "true");
    assert.ok(await create.isDisabled());
    assert.ok(await p.getByText(/Use 2 to 50 characters/).isVisible());
  }
  await name.fill("  Made-up  account & Co.  ");
  await create.click();
  await p.getByText("Wealthfolio didn't confirm the new account.", { exact: true }).waitFor();
  const held = p.getByText(CREATE_RETRY_TEXT);
  await held.waitFor();
  assert.match(await held.textContent(), /Made-up  account & Co\./);
  assert.match(await held.getAttribute("class"), /whitespace-pre-wrap/);
  // The same client's files dropped again: a new session, the same page. Its own read finishes
  // before anything is looked at (the old session's text would otherwise still be on screen).
  const before = await p.evaluate(() => window.harness.host.calls.length);
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.waitForFunction((n) => window.harness.host.calls.length > n, before);
  await p.waitForTimeout(100);
  await held.waitFor();
  assert.match(await held.textContent(), /Made-up  account & Co\./);
  assert.match(await held.getAttribute("class"), /whitespace-pre-wrap/);
  assert.ok(await create.isDisabled(), "still held after the remount");
  await p.evaluate(() => window.harness.advance(120_000));
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await held.waitFor({ state: "detached" });
  assert.equal(await p.getByText(/Other accounts can also be named/).count(), 1);
  assert.match(await p.getByText(/Other accounts can also be named/).textContent(), /Made-up  account & Co\./);
  assert.ok(await create.isEnabled(), "the hold ended after the remount");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: same-client redrops recover an unconfirmed create before account reads finish", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => {
    window.harness.host.createMode = "late";
    window.harness.firstRun(c, [a]);
  }, [CLIENT, IND]);
  await p.getByRole("textbox", { name: "New account name" }).fill("Made-up portfolio");
  const create = p.getByRole("button", { name: "Create account" });
  const retry = p.getByRole("button", { name: "Refresh", exact: true });
  await create.click();
  await retry.waitFor();

  await p.evaluate(([c, a]) => {
    window.harness.host.listAccounts = () => Promise.reject(new Error("unreachable"));
    window.harness.firstRun(c, [a]);
  }, [CLIENT, IND]);
  const error = p.getByRole("alert").filter({ hasText: "A call to Wealthfolio failed" });
  const unconfirmed = p.getByText("Wealthfolio didn't confirm the new account.", { exact: true });
  const warning = p.getByText(/Other accounts can also be named “Made-up portfolio”/);
  const hold = p.getByText(CREATE_RETRY_TEXT);
  await error.waitFor();
  assert.equal(await warning.count(), 1, "the failed initial read still shows the create warning");
  assert.ok(await hold.isVisible());
  assert.ok(await unconfirmed.isVisible());
  assert.ok(await retry.isEnabled());

  // Another drop starts a new session whose first read begins at the cutoff.
  await p.evaluate(([c, a]) => {
    delete window.harness.host.listAccounts;
    window.harness.advance(120_000);
    window.harness.firstRun(c, [a]);
  }, [CLIENT, IND]);
  await create.waitFor();
  assert.ok(await create.isEnabled());
  assert.equal(await warning.count(), 1, "the first successful read did not lose the warning at the cutoff");
  assert.ok(await unconfirmed.isVisible());
  assert.equal(await hold.count(), 0);
  assert.equal(await p.evaluate((c) => window.harness.createHeld(c), CLIENT), false);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: one read at a time: the retry button waits while a read is in flight", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("NSE · EXIND", { exact: true }).waitFor();
  // The read after the answer fails; the retry's read is held.
  await p.evaluate(() => {
    const h = window.harness.host;
    h.listAccounts = () => Promise.reject(new Error("unreachable"));
  });
  await p.getByRole("button", { name: "Confirm this listing" }).click();
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  await p.evaluate(() => {
    const h = window.harness.host;
    window.releaseRead = undefined;
    h.listAccounts = () => new Promise((resolve) => (window.releaseRead = () => resolve(Object.getPrototypeOf(h).listAccounts.call(h))));
  });
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.waitForFunction(() => window.releaseRead !== undefined);
  assert.ok(await p.getByRole("button", { name: "Refresh", exact: true }).isDisabled(), "a second read can't start");
  await p.evaluate(() => {
    delete window.harness.host.listAccounts;
    window.releaseRead();
  });
  await p.waitForFunction(() => window.done.length === 1);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a create that lands, loses its reply and can't be refreshed can't create again until a read succeeds", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const h = window.harness.host;
    h.hooks.push((e) => {
      if (e.name === "createAccount" && e.phase === "after") {
        h.hooks = [];
        h.listAccounts = () => Promise.reject(new Error("unreachable"));
        throw new Error("lost reply");
      }
    });
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText(/Wealthfolio didn't confirm the new account/).waitFor();
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  assert.ok(await p.getByRole("button", { name: "Create account" }).isDisabled(), "no second create before a read");
  assert.ok(await p.getByText(/Wealthfolio couldn't be read after the last answer/).isVisible());
  assert.equal(await p.getByText(CREATE_RETRY_TEXT).count(), 1);
  assert.equal(await p.getByText(/Other accounts can also be named “PMS”/).count(), 1);
  // The retry only reads; while Wealthfolio is still unreachable it changes nothing.
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.waitForTimeout(50);
  assert.ok(await p.getByRole("button", { name: "Create account" }).isDisabled());
  assert.equal(await p.evaluate(() => window.harness.host.calls.filter((c) => c === "createAccount").length), 1);
  await p.evaluate(() => {
    delete window.harness.host.listAccounts;
  });
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.getByLabel(/PMS/).check();
  await p.getByRole("button", { name: "Use this account" }).click();
  await p.getByText("ISIN INE000X01014").waitFor();
  assert.equal(await p.evaluate(() => window.harness.host.accounts.length), 1, "one account, not two");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a listing write whose reply is lost is retired once the read shows it landed", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("NSE · EXIND", { exact: true }).waitFor();
  await p.evaluate(() => {
    const h = window.harness.host;
    h.hooks.push((e) => {
      if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("isin:")) {
        h.hooks = [];
        throw new Error("lost reply");
      }
    });
  });
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.getByText("ISIN INE000Y01012").waitFor();
  assert.equal(await p.getByRole("button", { name: "Refresh", exact: true }).count(), 0, "the read succeeded");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a read that asks for the account again wins over the choice just made, and the session doesn't finish", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => window.harness.host.addAccount({ name: "Made-up empty" }));
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  // The choice is saved, then the account leaves Wealthfolio's list before the screen reads again.
  await p.evaluate(() => {
    const h = window.harness.host;
    h.hooks.push((e) => {
      if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("client:")) {
        h.hooks = [];
        h.accounts = [];
      }
    });
  });
  await p.getByLabel(/Made-up empty/).check();
  await p.getByRole("button", { name: "Use this account" }).click();
  await p.getByRole("button", { name: "Use this account" }).waitFor({ state: "detached" });
  await p.getByRole("button", { name: "Create account" }).waitFor();
  await p.waitForTimeout(50);
  assert.ok(await p.getByRole("button", { name: "Create account" }).isEnabled(), "the account question is asked again");
  assert.deepEqual(await p.evaluate(() => window.done), [], "not finished");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a create whose reply is lost refreshes the choices, where the new account is offered to pick", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    window.harness.host.hooks.push((e) => {
      if (e.name === "createAccount" && e.phase === "after") throw new Error("lost reply");
    });
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText(/Wealthfolio didn't confirm the new account/).waitFor();
  await p.getByLabel(/PMS/).check();
  await p.evaluate(() => {
    window.harness.host.hooks = [];
  });
  await p.getByRole("button", { name: "Use this account" }).click();
  await p.getByText("ISIN INE000X01014").waitFor();
  assert.equal(await p.evaluate(() => window.harness.host.accounts.length), 1, "one account, not two");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a card's pick belongs to its result set; a new set brings its own preselection", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const option = (symbol) => ({
    result: { symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeName: "NSE", longName: `${symbol} LTD`, currency: "INR", quoteType: "EQUITY" },
    listing: { symbol, exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" }, blocked: [], kind: "fits",
  });
  await p.evaluate((s) => window.harness.card({ isin: "INE000X01014", name: "X", suggestions: s }), { options: [option("ONE"), option("TWO")], preselected: 1, searched: true });
  await p.getByLabel(/ONE/).check();
  await p.evaluate((s) => window.harness.card({ isin: "INE000X01014", name: "X", suggestions: s }), { options: [option("THREE"), option("FOUR")], preselected: 1, searched: true });
  await p.getByRole("button", { name: "Confirm this listing" }).click();
  assert.equal(await p.evaluate(() => window.confirmed.listing.symbol), "FOUR", "not the old pick's index");
  await p.evaluate((s) => window.harness.card({ isin: "INE000X01014", name: "X", suggestions: s, searching: true }), { options: [option("FIVE")], preselected: 0, searched: true });
  await p.getByText("Searching…").waitFor();
  assert.ok(await p.getByRole("button", { name: "Confirm this listing" }).isDisabled());
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a lost create's hold runs from when it was sent, not from its late reply", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const h = window.harness.host;
    h.createMode = "late";
    // The reply takes a minute to fail.
    h.hooks.push((e) => {
      if (e.name === "createAccount" && e.phase === "before") window.harness.advance(60_000);
    });
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText(CREATE_RETRY_TEXT).waitFor();
  // Two minutes and a second after it was sent, a minute and a second after its reply.
  await p.evaluate(() => window.harness.advance(61_000));
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.getByText(CREATE_RETRY_TEXT).waitFor({ state: "detached" });
  assert.ok(await p.getByRole("button", { name: "Create account" }).isEnabled());
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a lost create offers no same-name account as the one it made", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const h = window.harness.host;
    h.addAccount({ name: "Made-up portfolio" });
    h.createMode = "late";
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("textbox", { name: "New account name" }).fill("Made-up portfolio");
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("Wealthfolio didn't confirm the new account.", { exact: true }).waitFor();
  const pending = p.getByText(CREATE_RETRY_TEXT);
  await pending.waitFor();
  assert.equal((await p.locator("#root").innerText()).match(/Other accounts can also be named/g)?.length, 1);
  assert.match(await pending.textContent(), /A new account may still appear/);
  assert.match(await pending.textContent(), /Other accounts can also be named “Made-up portfolio”/);
  assert.match(await pending.textContent(), /make sure it's the one you meant/);
  assert.doesNotMatch(await pending.textContent(), /choose it\b/);
  const offered = p.getByRole("radio", { name: /Made-up portfolio/ });
  assert.equal(await offered.count(), 1, "only the old account is listed");
  assert.equal(await p.getByRole("radio", { name: /Just created/ }).count(), 0);
  assert.equal(await offered.isChecked(), false);
  assert.ok(await p.getByRole("button", { name: "Use this account" }).isDisabled());
  assert.ok(await p.getByRole("button", { name: "Create account" }).isDisabled(), "the same-name account can't settle the hold");
  assert.equal(await p.evaluate((client) => window.harness.createHeld(client), CLIENT), true);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: Create reports an earlier pending attempt once and uses its name", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  const create = p.getByRole("button", { name: "Create account" });
  await create.waitFor();
  const earlier = await p.evaluate(async (client) => {
    window.harness.host.createMode = "late";
    return window.harness.startCreate(client, "Made-up earlier");
  }, CLIENT);
  assert.equal(earlier.reason, "uncertain");
  await create.click();
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  const text = await p.locator("#root").innerText();
  assert.equal(text.match(new RegExp(CREATE_RETRY_TEXT, "g"))?.length, 1);
  const warning = p.getByText(/Other accounts can also be named/);
  assert.equal(text.match(/Other accounts can also be named/g)?.length, 1);
  assert.match(await warning.textContent(), /Other accounts can also be named “Made-up earlier”/);
  assert.ok(await create.isDisabled());
  assert.equal(await p.evaluate(() => window.harness.host.calls.filter((call) => call === "createAccount").length), 1);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a choice saved after a lost create ends its hold", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    window.harness.host.addAccount({ name: "Made-up empty" });
    window.harness.host.createMode = "late";
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText(CREATE_RETRY_TEXT).waitFor();
  await p.getByLabel(/Made-up empty/).check();
  await p.getByRole("button", { name: "Use this account" }).click();
  await p.getByText("ISIN INE000X01014").waitFor();
  await p.waitForTimeout(100);
  assert.equal(await p.getByText(/A new account may still appear/).count(), 0);
  assert.equal(await p.getByText(CREATE_RETRY_TEXT).count(), 0);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a saved choice gone at the cutoff does not restore an unconfirmed create advisory", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const id = await p.evaluate(() => {
    const { host } = window.harness;
    host.createMode = "late";
    return host.addAccount({ name: "Made-up empty" }).id;
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText(CREATE_RETRY_TEXT).waitFor();
  await p.getByLabel(/Made-up empty/).check();
  await p.evaluate((id) => {
    const { host } = window.harness;
    host.hooks.push(({ name, phase, args }) => {
      if (name === "storageSet" && phase === "after" && String(args[0]).startsWith("client:")) {
        host.accounts = host.accounts.filter((account) => account.id !== id);
        window.harness.advance(120_000);
      }
    });
  }, id);
  await p.getByRole("button", { name: "Use this account" }).click();
  await p.getByRole("button", { name: "Create account", disabled: false }).waitFor();
  const saved = await p.evaluate(() => [...window.harness.host.storage].filter(([k]) => k.startsWith("client:")).map(([, v]) => v));
  assert.deepEqual(saved, [id]);
  assert.equal(await p.evaluate((c) => window.harness.createHeld(c), CLIENT), false);
  assert.equal(await p.getByText(/Other accounts can also be named/).count(), 0, "the cutoff read did not restore a cleared create warning");
  assert.equal(await p.getByText("Wealthfolio didn't confirm the new account.", { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a read begun before the two minutes doesn't end a lost create's hold, however late it finishes", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    window.harness.host.createMode = "late";
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText(CREATE_RETRY_TEXT).waitFor();
  await p.evaluate(() => {
    const h = window.harness.host;
    window.harness.advance(119_000);
    window.releaseRead = undefined;
    let held = false;
    h.listAccounts = () => {
      if (held) return Object.getPrototypeOf(h).listAccounts.call(h);
      held = true;
      const answer = Object.getPrototypeOf(h).listAccounts.call(h);
      return new Promise((resolve) => (window.releaseRead = () => resolve(answer)));
    };
  });
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.waitForFunction(() => window.releaseRead !== undefined);
  await p.evaluate(() => {
    window.harness.advance(2_000);
    window.releaseRead();
  });
  await p.waitForTimeout(100);
  assert.ok(await p.getByRole("button", { name: "Create account" }).isDisabled(), "begun at 1:59, it proves nothing");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a created account another client took meanwhile isn't remembered, and the screen says so", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const h = window.harness.host;
    h.hooks.push((e) => {
      if (e.name === "createAccount" && e.phase === "after") window.harness.otherClientRecord(e.result.id);
    });
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText(/another client's statements were imported into it meanwhile/).waitFor();
  await p.waitForTimeout(100);
  assert.ok(await p.getByRole("button", { name: "Create account" }).isEnabled(), "another can be created");
  assert.equal(await p.evaluate(() => [...window.harness.host.storage.keys()].some((k) => k.startsWith("client:"))), false, "no choice saved");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a new drop while a create is still in flight can't send a second one", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const h = window.harness.host;
    h.createMode = "late";
    // The create's reply is held: it's in flight when the new drop comes.
    h.hooks.push((e) => {
      if (e.name === "createAccount" && e.phase === "before") return new Promise((resolve) => (window.releaseCreate = resolve));
    });
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => window.releaseCreate !== undefined);
  const before = await p.evaluate(() => window.harness.host.calls.length);
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.waitForFunction((n) => window.harness.host.calls.length > n, before);
  await p.waitForTimeout(100);
  assert.ok(await p.getByRole("button", { name: "Create account" }).isDisabled(), "pending from its dispatch");
  await p.evaluate(() => window.releaseCreate());
  await p.waitForTimeout(100);
  assert.equal(await p.evaluate(() => window.harness.host.calls.filter((c) => c === "createAccount").length), 1);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a created account given activities before its choice is saved isn't remembered, and the screen says why", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const h = window.harness.host;
    h.hooks.push((e) => {
      if (e.name === "createAccount" && e.phase === "after") h.addForeignRow(e.result.id);
    });
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText(/it changed in Wealthfolio meanwhile/).waitFor();
  assert.equal(await p.evaluate(() => [...window.harness.host.storage.keys()].some((k) => k.startsWith("client:"))), false, "no choice saved");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a listing another card confirms is ranked again on the cards that offered it, without searching again", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const t = (symbol, name) => ({
      symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", exchange: "NSE", currency: "INR",
      quoteType: "EQUITY", shortName: name, longName: name, score: 1,
    });
    // Both ISINs' searches find the shared listing first; the second also finds one of its own.
    window.harness.host.tickers = [
      { isins: ["INE000X01014", "INE000Y01012"], result: { ...t("EXSHR", "SHARED MADE-UP LTD"), shortName: "EXAMPLE INDUSTRIES LTD", longName: "SHARED MADE-UP LTD EXPOW", score: 0 } },
      { isins: ["INE000Y01012"], result: t("EXPOW", "EXAMPLE POWER LTD") },
    ];
  });
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  const radios = () => p.evaluate(() => {
    const card = [...document.querySelectorAll("div")].filter((d) => d.textContent?.includes("ISIN INE000Y01012") && d.querySelector("fieldset")).at(-1);
    return [...card.querySelectorAll("label")].map((l) => ({ text: l.querySelector("span > span").textContent.split(" · ").at(-1), checked: l.querySelector("input").checked, disabled: l.querySelector("input").disabled }));
  });
  await p.waitForFunction(() => document.querySelectorAll("fieldset").length === 2);
  assert.deepEqual((await radios()).map((r) => [r.text, r.checked]), [["EXPOW", true], ["EXSHR", false]], "only the name match is selected");
  const searches = await p.evaluate(() => window.harness.host.calls.filter((c) => c === "searchTicker").length);
  await p.getByRole("radio", { name: /^NSE · EXSHR\b/ }).first().check();
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  await p.waitForFunction(() => document.querySelectorAll("fieldset").length === 1);
  await p.waitForTimeout(100);
  assert.deepEqual(await radios(), [{ text: "EXPOW", checked: true, disabled: false }, { text: "EXSHR", checked: false, disabled: true }], "taken now: its own listing preselected");
  assert.equal(await p.evaluate(() => window.harness.host.calls.filter((c) => c === "searchTicker").length), searches, "no new search");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a drop outside the dates the add-on handles asks nothing and calls Wealthfolio not at all", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a], { from: "2100-01-01", to: "2100-01-05" }), [CLIENT, IND]);
  await p.getByText(/outside the dates this add-on handles/).waitFor();
  await p.waitForTimeout(100);
  assert.deepEqual(await p.evaluate(() => window.harness.host.calls), []);
  assert.equal(await p.getByRole("button", { name: "Create account" }).count(), 0);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a denied first-run lookup can be retried", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([code, name]) => {
    let denied = true;
    window.harness.firstRun(code, [name], undefined, (busy) => {
      if (!busy || !denied) return true;
      denied = false;
      return false;
    });
  }, [CLIENT, IND]);
  await p.getByRole("alert").getByText("Wait until the current operation finishes, then press Refresh.", { exact: true }).waitFor();
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.getByRole("button", { name: "Create account" }).waitFor();
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a first read that fails can be retried without dropping the files again", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const h = window.harness.host;
    h.listAccounts = () => Promise.reject(new Error("unreachable"));
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  await p.evaluate(() => {
    delete window.harness.host.listAccounts;
  });
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.getByRole("button", { name: "Create account" }).waitFor();
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a pick made stale by another tab's choice isn't saved over it; the screen says so and reads again", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const [mine, theirs] = await p.evaluate(() => {
    const h = window.harness.host;
    return [h.addAccount({ name: "Made-up first" }).id, h.addAccount({ name: "Made-up second" }).id];
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByLabel(/Made-up first/).check();
  // Another tab saves the other account for the same statements before the click.
  await p.evaluate(([c, id]) => window.harness.saveChoice(c, id), [CLIENT, theirs]);
  await p.getByRole("button", { name: "Use this account" }).click();
  await p.getByText("Another tab has already chosen an account for these statements, and that choice stands.").waitFor();
  // The read after the refusal finds the saved choice: no account question any more.
  await p.getByLabel(/Made-up first/).waitFor({ state: "detached" });
  await p.waitForTimeout(100);
  assert.equal(await p.getByText("Another tab has already chosen an account for these statements, and that choice stands.").count(), 1, "kept through the read");
  const saved = await p.evaluate(() => [...window.harness.host.storage].filter(([k]) => k.startsWith("client:")).map(([, v]) => v));
  assert.deepEqual(saved, [theirs], "the other tab's choice stands");
  assert.notEqual(mine, theirs);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: another tab's saved choice hides the expired create advisory even if the refresh fails", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const theirs = await p.evaluate(() => {
    const { host } = window.harness;
    host.createMode = "late";
    host.addAccount({ name: "Made-up first" });
    return host.addAccount({ name: "Made-up second" }).id;
  });
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  const retry = p.getByRole("button", { name: "Refresh", exact: true });
  const hold = p.getByText(CREATE_RETRY_TEXT);
  const warning = p.getByText(/Other accounts can also be named/);
  await p.getByRole("button", { name: "Create account" }).click();
  await hold.waitFor();
  await p.evaluate(() => window.harness.advance(120_000));
  await retry.click();
  await hold.waitFor({ state: "detached" });
  assert.ok(await warning.isVisible());

  await p.getByLabel(/Made-up first/).check();
  await p.evaluate(([c, id]) => {
    window.harness.saveChoice(c, id);
    let failed = false;
    window.harness.host.hooks.push(({ name, phase, args }) => {
      if (!failed && name === "storageGet" && phase === "before" && args[0] === "salt") {
        failed = true;
        throw new Error("unreachable");
      }
    });
  }, [CLIENT, theirs]);
  await p.getByRole("button", { name: "Use this account" }).click();
  const notice = p.getByText("Another tab has already chosen an account for these statements, and that choice stands.");
  await p.getByRole("alert").filter({ hasText: "A call to Wealthfolio failed" }).waitFor();
  assert.ok(await notice.isVisible());
  assert.equal(await warning.count(), 0, "the failed refresh did not leave advice to pick an account beside the saved choice");
  assert.equal(await p.getByText("Wealthfolio didn't confirm the new account.", { exact: true }).count(), 0);
  await retry.click();
  await retry.waitFor({ state: "detached" });
  assert.ok(await notice.isVisible());
  assert.equal(await p.getByRole("button", { name: "Use this account" }).count(), 0);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a choice another tab saves while Create runs: the read after it says that choice stands, not to choose below", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const theirs = await p.evaluate(() => window.harness.host.addAccount({ name: "Made-up theirs" }).id);
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).waitFor();
  // Another tab saves its choice while the create is on its way.
  await p.evaluate(([c, id]) => {
    window.harness.host.hooks.push((e) => {
      if (e.name === "createAccount" && e.phase === "after") window.harness.saveChoice(c, id);
    });
  }, [CLIENT, theirs]);
  await p.getByRole("button", { name: "Create account" }).click();
  // The read after the create finds the other tab's choice: no picker, and the notice says why.
  await p.getByText("Another tab has already chosen an account for these statements, and that choice stands.").waitFor();
  await p.getByRole("button", { name: "Create account" }).waitFor({ state: "detached" });
  assert.equal(await p.getByText(/the choice couldn't be saved/).count(), 0);
  await p.getByText("ISIN INE000X01014").waitFor();
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a choice another tab saves before Create dispatches: nothing is created, and the read after it says that choice stands", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const theirs = await p.evaluate(() => window.harness.host.addAccount({ name: "Made-up theirs" }).id);
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).waitFor();
  const accounts = await p.evaluate(() => window.harness.host.accounts.length);
  // Another tab saves its choice during Create's preflight: after its first look for a remembered
  // account (the choice it read, none), before the re-reads right before the create.
  await p.evaluate(([c, id]) => {
    let reads = 0;
    window.harness.host.hooks.push((e) => {
      if (e.name === "storageGet" && e.phase === "after" && String(e.args[0]).startsWith("client:") && ++reads === 2) window.harness.saveChoice(c, id);
    });
  }, [CLIENT, theirs]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("Another tab has already chosen an account for these statements, and that choice stands.").waitFor();
  await p.getByRole("button", { name: "Create account" }).waitFor({ state: "detached" });
  assert.equal(await p.evaluate(() => window.harness.host.calls.filter((c) => c === "createAccount").length), 0, "nothing was sent");
  assert.equal(await p.evaluate(() => window.harness.host.accounts.length), accounts);
  await p.getByText("ISIN INE000X01014").waitFor();
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a choice another tab saves before Create's first look for one: nothing is created, and the screen says that choice stands", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const theirs = await p.evaluate(() => window.harness.host.addAccount({ name: "Made-up theirs" }).id);
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).waitFor();
  const accounts = await p.evaluate(() => window.harness.host.accounts.length);
  // Another tab saves its choice right after Create's first read of this client's choice, before
  // its first look for a remembered account.
  await p.evaluate(([c, id]) => {
    let reads = 0;
    window.harness.host.hooks.push((e) => {
      if (e.name === "storageGet" && e.phase === "after" && String(e.args[0]).startsWith("client:") && ++reads === 1) window.harness.saveChoice(c, id);
    });
  }, [CLIENT, theirs]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("Another tab has already chosen an account for these statements, and that choice stands.").waitFor();
  await p.getByRole("button", { name: "Create account" }).waitFor({ state: "detached" });
  await p.waitForTimeout(100);
  assert.equal(await p.getByText("Another tab has already chosen an account for these statements, and that choice stands.").count(), 1, "kept through the read");
  assert.equal(await p.evaluate(() => window.harness.host.calls.filter((c) => c === "createAccount").length), 0, "nothing was sent");
  assert.equal(await p.evaluate(() => window.harness.host.accounts.length), accounts);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a choice found saved when Create looks, gone before the read after it: the picker asks again, and no notice says the choice stands", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const theirs = await p.evaluate(() => window.harness.host.addAccount({ name: "Made-up theirs" }).id);
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).waitFor();
  // Another tab saves its choice right after Create's first read of it; then, before the read after
  // the answer looks again, that account is deleted in Wealthfolio.
  await p.evaluate(([c, id]) => {
    let reads = 0;
    window.harness.host.hooks.push((e) => {
      if (e.name !== "storageGet" || !String(e.args[0]).startsWith("client:")) return;
      if (e.phase === "after" && ++reads === 1) window.harness.saveChoice(c, id);
      if (e.phase === "before" && reads === 2) {
        reads++;
        window.harness.host.accounts = window.harness.host.accounts.filter((a) => a.id !== id);
      }
    });
  }, [CLIENT, theirs]);
  await p.getByRole("button", { name: "Create account" }).click();
  // The read finds no usable choice: the account question again.
  await p.getByRole("button", { name: "Create account" }).waitFor();
  await p.waitForTimeout(100);
  assert.equal(await p.getByText("Another tab has already chosen an account for these statements, and that choice stands.").count(), 0);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

for (const staysEligible of [true, false]) {
  test(`mounted: an unsaved choice marks the returned ID ${staysEligible ? "among duplicate names" : "only while offered"}`, { skip }, async () => {
    const { p, errors, quiet } = await page();
    await p.evaluate((eligible) => {
      const { host } = window.harness;
      host.addAccount({ name: "Made-up portfolio" });
      let saves = 0;
      host.hooks.push((e) => {
        if (e.name === "createAccount" && e.phase === "after") window.justCreatedId = e.result.id;
        if (e.name === "storageSet" && e.phase === "before" && String(e.args[0]).startsWith("client:") && ++saves <= 2) {
          if (saves === 2 && !eligible) host.addForeignRow(window.justCreatedId);
          throw new Error("unreachable");
        }
      });
    }, staysEligible);
    await p.evaluate(([client, security]) => window.harness.firstRun(client, [security]), [CLIENT, IND]);
    await p.getByRole("textbox", { name: "New account name" }).fill("Made-up portfolio");
    const create = p.getByRole("button", { name: "Create account" });
    await create.click();
    const notice = p.getByText(/the choice couldn't be saved/);
    await notice.waitFor();
    await create.and(p.locator("button:enabled")).waitFor();
    assert.match(await notice.textContent(), /If it's still offered, choose the account marked Just created/);
    assert.doesNotMatch(await notice.textContent(), /Made-up portfolio/);
    const named = p.getByRole("radio", { name: /Made-up portfolio/ });
    const marked = p.getByRole("radio", { name: /Just created/ });
    const use = p.getByRole("button", { name: "Use this account" });
    assert.equal(await named.count(), staysEligible ? 2 : 1);
    assert.equal(await marked.count(), staysEligible ? 1 : 0);
    assert.ok(await use.isDisabled(), "the user still needs to pick a row");
    if (staysEligible) {
      const createdId = await p.evaluate(() => window.justCreatedId);
      assert.equal(await marked.inputValue(), createdId);
      await marked.check();
      await use.click();
      await create.waitFor({ state: "detached" });
      const chosen = await p.evaluate(() => [...window.harness.host.storage].filter(([key]) => key.startsWith("client:")).map(([, id]) => id));
      assert.deepEqual(chosen, [createdId]);
    }
    assert.deepEqual(errors, []);
    await quiet();
    await p.close();
  });
}

test("mounted: a create whose choice write landed though its reply was lost, its retry failing: the read finds this account chosen, and credits no other tab", { skip }, async (t) => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).waitFor();
  // The choice write lands and its reply is lost; the retry's account read fails.
  await p.evaluate(() => {
    const h = window.harness.host;
    let created = false;
    let lost = false;
    h.hooks.push((e) => {
      if (e.name === "createAccount" && e.phase === "after") created = true;
      if (created && !lost && e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("client:")) {
        lost = true;
        throw new Error("lost reply");
      }
      if (lost && !window.retried && e.name === "listAccounts" && e.phase === "before") {
        window.retried = true;
        throw new Error("unreachable");
      }
    });
  });
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => window.retried === true);
  // The read after it finds the choice this create wrote: the screen goes on, the picker gone.
  await p.getByRole("button", { name: "Create account" }).waitFor({ state: "detached" });
  await p.waitForTimeout(100);
  assert.equal(await p.getByText("Another tab has already chosen an account for these statements, and that choice stands.").count(), 0);
  const notice = p.getByText(/the choice couldn't be saved/);
  assert.equal(await notice.count(), 0);
  const chosen = await p.evaluate(() => [...window.harness.host.storage].filter(([k]) => k.startsWith("client:")).map(([, v]) => v));
  const pms = await p.evaluate(() => window.harness.host.accounts.filter((a) => a.name === "PMS").map((a) => a.id));
  assert.deepEqual(chosen, pms, "the choice is this create's account");

  await t.test("the create notice and mark stay cleared if another tab removes the choice", async () => {
    await p.evaluate(() => {
      const { storage } = window.harness.host;
      const choice = [...storage.keys()].find((key) => key.startsWith("client:"));
      storage.delete(choice);
    });
    const listing = p.locator(`[data-listing-card][data-isin="${IND[1]}"]`);
    await listing.getByRole("button", { name: "Confirm this listing" }).click();
    await p.getByRole("button", { name: "Create account" }).waitFor();
    await p.getByText(`ISIN ${POW[1]}`).waitFor();
    assert.equal(await notice.count(), 0);
    assert.equal(await p.getByRole("radio", { name: /Just created/ }).count(), 0);
  });
  assert.deepEqual(errors.filter((x) => !/lost reply|unreachable/.test(x)), []);
  await quiet();
  await p.close();
});

test("mounted: a choice found saved when Create looks, the read after it failing: the notice stands beside the stale text until a read succeeds", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const theirs = await p.evaluate(() => window.harness.host.addAccount({ name: "Made-up theirs" }).id);
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).waitFor();
  // Another tab saves its choice right after Create's first read of it; the read after the answer
  // fails at its first call.
  await p.evaluate(([c, id]) => {
    let reads = 0;
    window.harness.host.hooks.push((e) => {
      if (e.name === "storageGet" && e.phase === "after" && String(e.args[0]).startsWith("client:") && ++reads === 1) window.harness.saveChoice(c, id);
      if (reads > 0 && !window.failed && e.name === "storageGet" && e.phase === "before" && e.args[0] === "salt") {
        window.failed = true;
        throw new Error("unreachable");
      }
    });
  }, [CLIENT, theirs]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => window.failed === true);
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  assert.equal(await p.getByText("Another tab has already chosen an account for these statements, and that choice stands.").count(), 1, "shown while the read can't confirm it");
  // A read that succeeds shows the choice: the notice stands.
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor({ state: "detached" });
  assert.equal(await p.getByText("Another tab has already chosen an account for these statements, and that choice stands.").count(), 1);
  assert.deepEqual(errors.filter((x) => !/unreachable/.test(x)), []);
  await quiet();
  await p.close();
});

test("mounted: a refused confirmation keeps its message through the read and the ranking after it", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("NSE · EXIND", { exact: true }).waitFor();
  await p.evaluate(() => {
    const h = window.harness.host;
    // The mapping's write fails once, before anything is written.
    h.hooks.push((e) => {
      if (e.name === "storageSet" && e.phase === "before" && String(e.args[0]).startsWith("isin:")) {
        h.hooks = [];
        throw new Error("unreachable");
      }
    });
  });
  await p.getByRole("button", { name: "Confirm this listing" }).click();
  await p.getByText("A call to Wealthfolio failed").waitFor();
  // The read after the answer (the button comes back after it), then the card's ranking against it.
  await p.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "Confirm this listing" && !b.disabled));
  await p.waitForTimeout(200);
  assert.equal(await p.getByText("A call to Wealthfolio failed").count(), 1, "still shown after the read and the ranking");
  assert.equal(await p.getByText("ISIN INE000X01014").count(), 1, "the card is still open");
  // A new search the user starts is a new result set: the refusal goes with the old one.
  await p.getByLabel("Search for EXAMPLE INDUSTRIES LTD's listing").fill("EXAMPLE");
  await p.getByRole("button", { name: "Search" }).click();
  await p.getByText("A call to Wealthfolio failed").waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a pick stays through the ranking after another card's answer; a new search brings its own preselection", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const t = (symbol, name) => ({
      symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", exchange: "NSE", currency: "INR",
      quoteType: "EQUITY", shortName: name, longName: name, score: 1,
    });
    window.harness.host.tickers = [
      { isins: ["INE000X01014"], result: t("EXIND", "EXAMPLE INDUSTRIES LTD") },
      { isins: ["INE000Y01012"], result: t("EXPOW", "EXAMPLE POWER LTD") },
      { isins: ["INE000Y01012"], result: t("EXPWA", "EXAMPLE POWER ALT LTD EXPOW") },
    ];
  });
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("fieldset").length === 2);
  await p.getByLabel(/EXPWA/).check();
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.waitForTimeout(200);
  assert.equal(await p.getByLabel(/EXPWA/).isChecked(), true, "the user's pick, not the preselection");
  assert.equal(await p.getByRole("radio", { name: /^NSE · EXPOW\b/ }).isChecked(), false);
  // The same results by a new search: the pick was the older search's.
  await p.getByLabel("Search for EXAMPLE POWER LTD's listing").fill("EXAMPLE POWER");
  await p.getByRole("button", { name: "Search" }).click();
  await p.waitForTimeout(200);
  assert.equal(await p.getByRole("radio", { name: /^NSE · EXPOW\b/ }).isChecked(), true, "the new search's preselection");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a card's pick is a result of its search: ranked again it stays, a new search resets it", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const option = (symbol) => ({
    result: { symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeName: "NSE", longName: `${symbol} LTD`, currency: "INR", quoteType: "EQUITY" },
    listing: { symbol, exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" }, blocked: [], kind: "fits",
  });
  await p.evaluate((s) => window.harness.card({ isin: "INE000X01014", name: "X", searchId: 1, suggestions: s }), { options: [option("ONE"), option("TWO")], preselected: 1, searched: true });
  await p.getByLabel(/ONE/).check();
  // Each render's title says it has landed.
  await p.evaluate(() => window.harness.card({ isin: "INE000X01014", name: "Ranked again", searchId: 1, suggestions: "same" }));
  await p.getByText("Ranked again").waitFor();
  assert.equal(await p.getByLabel(/ONE/).isChecked(), true, "ranked again: the pick stays");
  await p.evaluate(() => window.harness.card({ isin: "INE000X01014", name: "Searched again", searchId: 2, suggestions: "same" }));
  await p.getByText("Searched again").waitFor();
  assert.equal(await p.getByLabel(/TWO/).isChecked(), true, "a new search: its preselection");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a search whose ranking read ownership before another card's answer is ranked again before it shows", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => {
    const t = (symbol, name) => ({
      symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", exchange: "NSE", currency: "INR",
      quoteType: "EQUITY", shortName: name, longName: name, score: 1,
    });
    window.harness.host.tickers = [
      { isins: ["INE000X01014"], result: { ...t("EXSHR", "SHARED MADE-UP LTD"), shortName: "EXAMPLE INDUSTRIES LTD" } },
      { result: t("EXSLW", "SLOW MADE-UP LTD") },
      { isins: ["INE000Y01012"], result: t("EXPOW", "EXAMPLE POWER LTD") },
    ];
  });
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("fieldset").length === 2);
  await p.evaluate(() => {
    const h = window.harness.host;
    const hex = (s) => [...new TextEncoder().encode(s)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const slow = `listing:${hex("XNSE")}:${hex("EXSLW")}`;
    // The typed search's ranking waits on its second result's owner, once: by then it has read the
    // first's as free.
    window.gate = new Promise((r) => (window.letGo = r));
    h.hooks.push(async (e) => {
      if (e.name === "storageGet" && e.phase === "before" && e.args[0] === slow && !window.held) {
        window.held = true;
        await window.gate;
      }
    });
  });
  await p.getByLabel("Search for EXAMPLE POWER LTD's listing").fill("MADE-UP");
  await p.getByRole("button", { name: "Search" }).nth(1).click();
  await p.waitForFunction(() => window.held === true);
  // The other card takes the shared listing meanwhile; the read after it lands.
  await p.getByRole("radio", { name: /^NSE · EXSHR\b/ }).first().check();
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  // The answer retires its card at once; the read after it lands when the remaining card's Search
  // comes back (the answer and its read hold every control).
  await p.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "Search" && !b.disabled));
  await p.evaluate(() => window.letGo());
  await p.getByText("SLOW MADE-UP LTD", { exact: false }).waitFor();
  await p.waitForTimeout(200);
  const radios = await p.evaluate(() => [...document.querySelectorAll("fieldset label")].map((l) => ({ text: l.querySelector("span > span").textContent.split(" · ").at(-1), checked: l.querySelector("input").checked, disabled: l.querySelector("input").disabled })));
  assert.deepEqual(radios, [{ text: "EXSHR", checked: false, disabled: true }, { text: "EXSLW", checked: false, disabled: false }], "taken meanwhile: shown taken");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a second confirmation clears the card's last refusal while it runs", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("NSE · EXIND", { exact: true }).waitFor();
  await p.evaluate(() => {
    const h = window.harness.host;
    let writes = 0;
    window.gate = new Promise((r) => (window.letGo = r));
    h.hooks.push(async (e) => {
      if (e.name !== "storageSet" || e.phase !== "before" || !String(e.args[0]).startsWith("isin:")) return;
      // The first mapping write fails; the second waits for the test.
      if (++writes === 1) throw new Error("unreachable");
      if (writes === 2) await window.gate;
    });
  });
  await p.getByRole("button", { name: "Confirm this listing" }).click();
  await p.getByText("A call to Wealthfolio failed").waitFor();
  await p.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "Confirm this listing" && !b.disabled));
  await p.getByRole("button", { name: "Confirm this listing" }).click();
  await p.getByText("A call to Wealthfolio failed").waitFor({ state: "detached" });
  await p.evaluate(() => window.letGo());
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a retired screen's read that comes back late doesn't settle the new screen's create hold", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).waitFor();
  await p.evaluate(() => {
    const h = window.harness.host;
    window.chosen = h.addAccount({ name: "Made-up chosen" }).id;
    window.gate = new Promise((r) => (window.letGo = r));
    // The next read of the listing waits: the retired screen's, which has already found the choice.
    h.hooks.push(async (e) => {
      if (e.name === "storageGet" && e.phase === "before" && e.args[0] === "isin:INE000X01014" && !window.held) {
        window.held = true;
        await window.gate;
      }
    });
  });
  await p.evaluate(([c]) => window.harness.saveChoice(c, window.chosen), [CLIENT]);
  // A second drop's questions (a screen of their own) read and find the choice; the read waits.
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.waitForFunction(() => window.held === true);
  // The chosen account goes; a third drop's questions replace that screen, and a create is lost.
  await p.evaluate(([c, a]) => {
    const h = window.harness.host;
    h.accounts = h.accounts.filter((x) => x.id !== window.chosen);
    h.createMode = "late";
    window.harness.firstRun(c, [a]);
  }, [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(([c]) => window.harness.createHeld(c), [CLIENT]);
  // The retired screen's read comes back, with the choice it saw.
  await p.evaluate(() => window.letGo());
  await p.waitForTimeout(200);
  assert.equal(await p.evaluate(([c]) => window.harness.createHeld(c), [CLIENT]), true, "the hold stands");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

/** Counts the reads of the salt (each first-run read starts with one) from now on. */
const countSaltReads = (p) => p.evaluate(() => {
  window.saltReads = 0;
  window.harness.host.hooks.push((e) => {
    if (e.name === "storageGet" && e.phase === "before" && e.args[0] === "salt") window.saltReads++;
  });
});

test("mounted: a confirmation's follow-up read doesn't start once its screen is retired", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByText("NSE · EXIND", { exact: true }).waitFor();
  await p.evaluate(() => {
    window.gate = new Promise((r) => (window.letGo = r));
    // The mapping write waits for the test.
    window.harness.host.hooks.push(async (e) => {
      if (e.name === "storageSet" && e.phase === "before" && String(e.args[0]).startsWith("isin:") && !window.held) {
        window.held = true;
        await window.gate;
      }
    });
  });
  await p.getByRole("button", { name: "Confirm this listing" }).click();
  await p.waitForFunction(() => window.held === true);
  await p.evaluate(() => window.harness.clear());
  // React unmounts on its own schedule: the screen is gone once its card is.
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await countSaltReads(p);
  await p.evaluate(() => window.letGo());
  await p.waitForTimeout(200);
  assert.equal(await p.evaluate(() => window.saltReads), 0, "no read after the screen was retired");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a read queued behind one in flight doesn't start once its screen is retired; kept mounted, it starts when the gate opens", { skip }, async () => {
  for (const retire of [true, false]) {
    const { p, errors, quiet } = await page();
    await p.evaluate(() => window.harness.host.addAccount({ name: "Made-up empty" }));
    await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
    // A create whose reply is lost: Create stays off, and the screen offers to read again.
    await p.evaluate(() => (window.harness.host.createMode = "late"));
    await p.getByRole("button", { name: "Create account" }).click();
    await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
    await p.evaluate(() => {
      window.gate = new Promise((r) => (window.letGo = r));
      // The next read waits for the test, after its salt read.
      window.harness.host.hooks.push(async (e) => {
        if (e.name === "listAccounts" && e.phase === "before" && !window.held) {
          window.held = true;
          await window.gate;
        }
      });
    });
    await p.getByRole("button", { name: "Refresh", exact: true }).click();
    await p.waitForFunction(() => window.held === true);
    // An answer meanwhile: its write lands, and its follow-up read queues behind the one in flight.
    await p.getByLabel(/Made-up empty/).check();
    await p.getByRole("button", { name: "Use this account" }).click();
    await p.waitForFunction(() => [...window.harness.host.storage.keys()].some((k) => k.startsWith("client:")));
    if (retire) {
      await p.evaluate(() => window.harness.clear());
      // React unmounts on its own schedule: the screen is gone once its card is.
      await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
    }
    await countSaltReads(p);
    await p.evaluate(() => window.letGo());
    if (retire) {
      await p.waitForTimeout(200);
      assert.equal(await p.evaluate(() => window.saltReads), 0, "the queued read never started");
    } else {
      // The control: the same answer's follow-up, its screen kept, starts once the read before it settles.
      await p.waitForFunction(() => window.saltReads > 0);
    }
    assert.deepEqual(errors, []);
    await quiet();
    await p.close();
  }
});

/** Made-up results: IND's search finds a listing a typed search on POW's card finds too, beside one of its own. */
const sharedTickers = (p) => p.evaluate(() => {
  const t = (symbol, name) => ({
    symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", exchange: "NSE", currency: "INR",
    quoteType: "EQUITY", shortName: name, longName: name, score: 1,
  });
  window.harness.host.tickers = [
    { isins: ["INE000X01014"], result: { ...t("EXSHR", "SHARED MADE-UP LTD"), shortName: "EXAMPLE INDUSTRIES LTD" } },
    { result: t("EXSLW", "SLOW MADE-UP LTD") },
    { isins: ["INE000Y01012"], result: t("EXPOW", "EXAMPLE POWER LTD") },
  ];
});

test("mounted: a search that settles in the same batch as the read after another card's answer is ranked again", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await sharedTickers(p);
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("fieldset").length === 2);
  await p.evaluate(() => {
    const h = window.harness.host;
    const hex = (s) => [...new TextEncoder().encode(s)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const slow = `listing:${hex("XNSE")}:${hex("EXSLW")}`;
    window.gateA = new Promise((r) => (window.letGoA = r));
    window.gateB = new Promise((r) => (window.letGoB = r));
    h.hooks.push(async (e) => {
      if (e.name !== "storageGet" || e.phase !== "before") return;
      // The typed search's ranking waits on its second result's owner, having read the first as free.
      if (e.args[0] === slow && !window.heldA) {
        window.heldA = true;
        await window.gateA;
      }
      // The read after the answer waits on POW's mapping, once the answer is in.
      if (e.args[0] === "isin:INE000Y01012" && window.answered && !window.heldB) {
        window.heldB = true;
        await window.gateB;
      }
    });
  });
  await p.getByLabel("Search for EXAMPLE POWER LTD's listing").fill("MADE-UP");
  await p.getByRole("button", { name: "Search" }).nth(1).click();
  await p.waitForFunction(() => window.heldA === true);
  await p.evaluate(() => (window.answered = true));
  await p.getByRole("radio", { name: /^NSE · EXSHR\b/ }).first().check();
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  await p.waitForFunction(() => window.heldB === true);
  // Both settle in one task: the search's (stale) result first, then the read.
  await p.evaluate(() => {
    window.letGoA();
    window.letGoB();
  });
  await p.getByText("SLOW MADE-UP LTD", { exact: false }).waitFor();
  await p.waitForTimeout(300);
  const radios = await p.evaluate(() => [...document.querySelectorAll("fieldset label")].map((l) => ({ text: l.querySelector("span > span").textContent.split(" · ").at(-1), checked: l.querySelector("input").checked, disabled: l.querySelector("input").disabled })));
  assert.deepEqual(radios, [{ text: "EXSHR", checked: false, disabled: true }, { text: "EXSLW", checked: false, disabled: false }], "taken by the other card: shown taken");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a retired screen's search that comes back after a read ranks nothing again", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await sharedTickers(p);
  await p.evaluate(() => window.harness.holdSearches());
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("fieldset").length === 2);
  await p.getByLabel("Search for EXAMPLE POWER LTD's listing").fill("MADE-UP");
  await p.getByRole("button", { name: "Search" }).nth(1).click();
  await p.waitForFunction(() => window.harness.pending().length === 1);
  // The other card's answer, and the read after it, land while the search waits.
  await p.getByRole("radio", { name: /^NSE · EXSHR\b/ }).first().check();
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "Search" && !b.disabled));
  await p.evaluate(() => window.harness.clear());
  await p.getByText("ISIN INE000Y01012").waitFor({ state: "detached" });
  await p.evaluate(() => {
    window.ownerReads = 0;
    window.harness.host.hooks.push((e) => {
      if (e.name === "storageGet" && e.phase === "before" && String(e.args[0]).startsWith("listing:")) window.ownerReads++;
    });
  });
  await p.evaluate(() => window.harness.release("MADE-UP"));
  await p.waitForTimeout(300);
  assert.equal(await p.evaluate(() => window.ownerReads), 0, "no ownership reads after the screen was retired");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: a retired screen's search released by its replacement's layout effect, in the commit that unmounts it, ranks nothing again", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await sharedTickers(p);
  await p.evaluate(() => window.harness.holdSearches());
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("fieldset").length === 2);
  await p.getByLabel("Search for EXAMPLE POWER LTD's listing").fill("MADE-UP");
  await p.getByRole("button", { name: "Search" }).nth(1).click();
  await p.waitForFunction(() => window.harness.pending().length === 1);
  // The other card's answer, and the read after it, land while the search waits.
  await p.getByRole("radio", { name: /^NSE · EXSHR\b/ }).first().check();
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "Search" && !b.disabled));
  await p.evaluate(() => {
    window.ownerReads = 0;
    window.harness.host.hooks.push((e) => {
      if (e.name === "storageGet" && e.phase === "before" && String(e.args[0]).startsWith("listing:")) window.ownerReads++;
    });
    // The replacement's layout effect releases the search: it settles before the old screen's
    // passive cleanups would run.
    window.harness.replaceReleasing("MADE-UP");
  });
  await p.getByText("ISIN INE000Y01012").waitFor({ state: "detached" });
  await p.waitForTimeout(300);
  assert.equal(await p.evaluate(() => window.ownerReads), 0, "no ownership reads after the screen was retired");
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});


test("mounted: selected files accumulate and removal rechecks their positions", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(() => window.harness.importer());
  const input = p.locator('input[type="file"]');
  const list = p.getByRole("list", { name: "Selected files" });
  const upload = (text) => input.setInputFiles({
    name: "private-fixture.csv", mimeType: "text/csv", buffer: Buffer.from(text),
  });
  await upload("unknown,first");
  await list.getByText("File 1: not recognised").waitFor();
  await upload("unknown,second");
  await list.getByText("File 2: not recognised").waitFor();
  await p.getByRole("button", { name: "Remove file 1" }).click();
  await p.locator("[data-verdict]").waitFor();
  assert.equal(await list.getByRole("listitem").count(), 1);
  assert.doesNotMatch(await p.locator("body").innerText(), /private-fixture|File 2/);
  await p.getByRole("button", { name: "Clear all" }).click();
  await list.waitFor({ state: "detached" });
  assert.equal(await p.locator("[data-verdict]").count(), 0);
  assert.deepEqual(errors, []);
  await quiet();
  await p.close();
});

test("mounted: confirm all skips doubtful cards and stops after an uncertain write", { skip }, async () => {
  const { p, errors, quiet } = await page();
  const bulk = p.getByRole("button", { name: "Confirm all matched" });
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, ["Doubtful Power Ltd", b[1]]]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("fieldset").length === 2);
  await p.getByText(/The ticker matches the exchange table/).waitFor({ timeout: 3_000 });
  const manual = p.getByText("1 security still needs you to pick a listing", { exact: true });
  await manual.waitFor({ timeout: 3_000 });
  await bulk.click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.waitForFunction(() => {
    const search = document.querySelector('input[aria-label^="Search for"]');
    return search && !search.disabled;
  });
  assert.equal(await p.evaluate(() => window.harness.host.storage.has("isin:INE000Y01012")), false);
  assert.equal(await p.getByText("ISIN INE000Y01012").count(), 1);
  await bulk.waitFor({ state: "detached" });
  assert.equal(await manual.count(), 1);
  assert.equal(await p.getByRole("button", { name: "Confirm this listing" }).isDisabled(), true);
  await p.getByRole("radio", { name: /^NSE · EXPOW\b/ }).check();
  await manual.waitFor({ state: "detached" });
  assert.equal(await bulk.count(), 0);
  assert.ok(await p.getByRole("button", { name: "Confirm this listing" }).isEnabled());
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);

  const second = await page();
  await second.p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await second.p.getByRole("button", { name: "Create account" }).click();
  await second.p.waitForFunction(() => document.querySelectorAll("fieldset").length === 2);
  await second.p.evaluate(() => {
    const h = window.harness.host;
    let failed = false;
    h.hooks.push((event) => {
      if (!failed && event.name === "storageSet" && event.phase === "after" && event.args[0] === "isin:INE000X01014") {
        failed = true;
        throw new Error("reply lost");
      }
    });
  });
  await second.p.getByRole("button", { name: "Confirm all matched" }).click();
  await second.p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await second.p.waitForFunction(() => {
    const search = document.querySelector('input[aria-label^="Search for"]');
    return search && !search.disabled;
  });
  assert.equal(await second.p.evaluate(() => window.harness.host.storage.has("isin:INE000Y01012")), false);
  assert.equal(await second.p.getByText("ISIN INE000Y01012").count(), 1);
  await second.quiet();
  await second.p.close();
  assert.deepEqual(second.errors, []);
});

test("mounted: confirm all leaves a manually changed card for individual confirmation", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => {
    const { host } = window.harness;
    const original = host.tickers.find(({ isins }) => isins?.includes(a[1]));
    host.tickers.push({
      isins: [a[1]],
      result: { ...original.result, symbol: "EXALT.NS", canonicalSymbol: "EXALT", longName: "Alternate Example EXIND", shortName: "Alternate Example" },
    });
    window.harness.firstRun(c, [a, b]);
  }, [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByRole("radio", { name: /^NSE · EXALT\b/ }).check();
  await p.getByRole("button", { name: "Confirm all matched" }).click();
  await p.getByText("ISIN INE000Y01012").waitFor({ state: "detached" });
  await p.waitForFunction(() => {
    const search = document.querySelector('input[aria-label^="Search for"]');
    return search && !search.disabled;
  });
  assert.equal(await p.evaluate(() => window.harness.host.storage.has("isin:INE000X01014")), false);
  assert.equal(await p.getByRole("radio", { name: /^NSE · EXALT\b/ }).isChecked(), true);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: confirm all preserves a mapping another tab saved before the final re-read", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("fieldset").length === 2);
  await p.evaluate(() => {
    const { host } = window.harness;
    let saved = false;
    host.hooks.push(({ name, phase, args }) => {
      if (saved || name !== "storageSet" || phase !== "after" || !String(args[0]).startsWith("listing:")) return;
      saved = true;
      host.storage.set("listing:584e5345:4558414c54", "INE000X01014");
      host.storage.set("isin:INE000X01014", JSON.stringify({
        symbol: "EXALT", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY",
      }));
    });
  });
  await p.getByRole("button", { name: "Confirm all matched" }).click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.getByRole("alert").filter({ hasText: "Something this confirmation depends on changed" }).waitFor();
  await p.getByRole("button", { name: "Dismiss" }).click();
  await p.waitForFunction(() => {
    const search = document.querySelector('input[aria-label^="Search for"]');
    return search && !search.disabled;
  });
  assert.deepEqual(await p.evaluate(() => {
    const { storage } = window.harness.host;
    return [JSON.parse(storage.get("isin:INE000X01014")).symbol, storage.has("isin:INE000Y01012")];
  }), ["EXALT", false]);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: confirm all leaves a repair card for individual confirmation", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => {
    const { host } = window.harness;
    host.storage.set("isin:" + a[1], JSON.stringify({
      symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY",
    }));
    window.harness.firstRun(c, [a, b]);
  }, [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("fieldset").length === 2);
  await p.getByRole("button", { name: "Confirm all matched" }).click();
  await p.getByText("ISIN INE000Y01012").waitFor({ state: "detached" });
  assert.equal(await p.getByText("ISIN INE000X01014").count(), 1);
  assert.equal(await p.evaluate(() => window.harness.host.storage.has("listing:584e5345:4558494e44")), false);
  await p.getByRole("button", { name: "Repair EXIND on NSE" }).click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  assert.equal(await p.evaluate(() => window.harness.host.storage.get("listing:584e5345:4558494e44")), "INE000X01014");
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

for (const outcome of ["read failed", "second read failed", "mapping replaced", "mapping reopened", "next card lost its match", "owner changed after index"]) {
  test("mounted: confirm all handles " + outcome, { skip }, async () => {
    const { p, errors, quiet } = await page();
    await p.evaluate(([c, a, b, outcome]) => {
      const { host } = window.harness;
      const third = ["EXAMPLE TEXTILES LTD", "INE000W01016"];
      if (outcome === "second read failed") {
        host.tickers.push({ isins: [third[1]], result: {
          symbol: "EXTEX.NS", canonicalSymbol: "EXTEX", canonicalExchangeMic: "XNSE",
          currency: "INR", quoteType: "EQUITY", shortName: third[0],
        } });
      }
      window.harness.firstRun(c, outcome === "second read failed" ? [a, b, third] : [a, b]);
      const first = "isin:" + a[1];
      const owner = "listing:584e5345:4558494e44";
      let written = false;
      let failed = false;
      host.hooks.push(({ name, phase, args }) => {
        if (phase === "after" && name === "storageSet" && args[0] === first) {
          written = true;
          if (outcome === "mapping reopened") host.storage.delete(first);
          if (outcome === "next card lost its match") {
            host.storage.set("listing:584e5345:4558504f57", "INE000W01016");
            host.storage.set("isin:INE000W01016", JSON.stringify({
              symbol: "EXPOW", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY",
            }));
          }
        }
        if (outcome === "owner changed after index" && phase === "after" && name === "storageSet" && args[0] === "isins") {
          host.storage.set(owner, b[1]);
        }
        if (outcome === "mapping replaced" && written && !failed && name === "listAccounts" && phase === "before") {
          failed = true;
          host.storage.set("listing:584e5345:4558414c54", a[1]);
          host.storage.set(first, JSON.stringify({
            symbol: "EXALT", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY",
          }));
        }
        if (((outcome === "read failed" && written) ||
          (outcome === "second read failed" && written)) &&
          !failed && name === "listAccounts" && phase === "before") {
          failed = true;
          throw new Error("read-back failed");
        }
      });
    }, [CLIENT, IND, POW, outcome]);
    await p.getByRole("button", { name: "Create account" }).click();
    await p.waitForFunction((count) => document.querySelectorAll("fieldset").length === count, outcome === "second read failed" ? 3 : 2);
    const bulk = p.getByRole("button", { name: "Confirm all matched" });
    await bulk.click();
    if (outcome === "next card lost its match") {
      await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
      await bulk.waitFor({ state: "detached" });
      await p.waitForFunction(() => !document.querySelector('input[aria-label^="Search for"]')?.disabled);
      assert.equal(await p.getByRole("alert").count(), 0);
    } else {
      await p.getByRole("alert").filter({ hasText: outcome.endsWith("read failed") ? "A call to Wealthfolio failed" : "Something this confirmation depends on changed" }).first().waitFor();
    }
    await p.waitForFunction(() => {
      const field = document.querySelector('input[aria-label^="Search for"]');
      const retry = [...document.querySelectorAll("button")].find((button) => button.textContent === "Refresh");
      return (field && !field.disabled) || (retry && !retry.disabled);
    });
    const saved = await p.evaluate(() => {
      const { storage } = window.harness.host;
      return [storage.get("listing:584e5345:4558494e44"), storage.has("isin:INE000Y01012"), storage.has("isin:INE000X01014")];
    });
    if (outcome === "second read failed") {
      assert.deepEqual(saved.slice(1), [false, true]);
      assert.equal(await p.evaluate(() => window.harness.host.storage.has("isin:INE000W01016")), true);
      assert.equal(await p.getByRole("button", { name: "Confirm this listing" }).isDisabled(), true);
    } else {
      assert.equal(saved[1], false);
    }
    if (outcome === "owner changed after index") assert.deepEqual(saved, ["INE000Y01012", false, false]);
    await quiet();
    await p.close();
    assert.deepEqual(errors, []);
  });
}

for (const timing of ["before the owner re-read", "after the owner re-read"]) {
  test("mounted: confirm all preserves an owner changed " + timing, { skip }, async () => {
    const { p, errors, quiet } = await page();
    await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
    await p.getByRole("button", { name: "Create account" }).click();
    await p.waitForFunction(() => document.querySelectorAll("fieldset").length === 2);
    await p.evaluate((before) => {
      const { host } = window.harness;
      const key = "listing:584e5345:4558494e44";
      let changed = false;
      host.hooks.push(({ name, phase, args }) => {
        if (changed || args[0] !== key) return;
        if (before ? name !== "storageGet" || phase !== "before" : name !== "storageSet" || phase !== "after") return;
        changed = true;
        host.storage.set(key, "INE000Y01012");
      });
    }, timing.startsWith("before"));
    await p.getByRole("button", { name: "Confirm all matched" }).click();
    await p.getByRole("alert").filter({ hasText: "Something this confirmation depends on changed" }).waitFor();
    assert.deepEqual(await p.evaluate(() => {
      const { storage } = window.harness.host;
      return [storage.get("listing:584e5345:4558494e44"), storage.has("isin:INE000X01014"), storage.has("isin:INE000Y01012")];
    }), ["INE000Y01012", false, false]);
    await quiet();
    await p.close();
    assert.deepEqual(errors, []);
  });
}

test("mounted: a listing owned by another ISIN offers no Repair button", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => {
    const { host } = window.harness;
    const mapping = JSON.stringify({ symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" });
    host.storage.set("isin:" + a[1], mapping);
    host.storage.set("isin:" + b[1], mapping);
    host.storage.set("listing:584e5345:4558494e44", b[1]);
    window.harness.firstRun(c, [a]);
  }, [CLIENT, IND, POW]);
  await p.getByText("ISIN INE000X01014").waitFor();
  assert.equal(await p.getByRole("button", { name: /^Repair / }).count(), 0);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: a match that settles mid-batch requires separate confirmation", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => {
    const { host } = window.harness;
    const search = host.searchTicker.bind(host);
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    host.searchTicker = async (query) => {
      if (query === "EXPOW") await pending;
      return search(query);
    };
    host.hooks.push(async ({ name, phase, args }) => {
      if (name === "storageSet" && phase === "before" && args[0] === "isin:" + a[1]) {
        release();
        await new Promise((resolve) => {
          const observer = new MutationObserver(() => {
            if (![...document.querySelectorAll('input[type="radio"]:checked')].some((input) => input.closest("label")?.textContent.includes("EXPOW"))) return;
            observer.disconnect();
            resolve();
          });
          observer.observe(document.body, { childList: true, subtree: true });
        });
      }
    });
    window.harness.firstRun(c, [a, b]);
  }, [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByRole("button", { name: "Confirm all matched" }).click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.waitForFunction(() => [...document.querySelectorAll("button")].some(
    (button) => button.textContent === "Confirm this listing" && !button.disabled));
  assert.equal(await p.evaluate(() => window.harness.host.storage.has("isin:INE000Y01012")), false);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: an unrendered match cannot join a batch", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => {
    const { host } = window.harness;
    const search = host.searchTicker.bind(host);
    const pending = new Promise((resolve) => { window.releasePower = resolve; });
    host.searchTicker = async (query) => {
      if (query === "EXPOW") await pending;
      return search(query);
    };
    window.beforeSearchRender = (isin) => {
      if (isin !== b[1]) return;
      delete window.beforeSearchRender;
      window.wasSearching = document.body.textContent.includes("Searching…");
      [...document.querySelectorAll("button")].find((button) => button.textContent === "Confirm all matched").click();
    };
    window.harness.firstRun(c, [a, b]);
  }, [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByRole("button", { name: "Confirm all matched" }).waitFor();
  await p.waitForFunction(() => [...document.querySelectorAll("button")].some(
    (button) => button.textContent === "Confirm all matched" && !button.disabled));
  await p.evaluate(() => window.releasePower());
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.waitForFunction(() => [...document.querySelectorAll("button")].some(
    (button) => button.textContent === "Confirm this listing" && !button.disabled));
  assert.equal(await p.evaluate(() => window.wasSearching), true);
  assert.equal(await p.evaluate(() => window.harness.host.storage.has("isin:INE000Y01012")), false);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: a bulk write is acknowledged when another card cannot rerank", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => {
    const { host } = window.harness;
    const third = ["EXAMPLE NIFTY 50 ETF", "INF000Z01018"];
    host.tickers.push({ isins: [third[1]], result: {
      symbol: "EXETF.NS", canonicalSymbol: "EXETF", canonicalExchangeMic: "XNSE",
      currency: "INR", quoteType: "ETF", shortName: third[0],
    } });
    let written = false;
    host.hooks.push(({ name, phase, args }) => {
      if (name === "storageSet" && phase === "after" && args[0] === "isin:" + a[1]) written = true;
      if (written && !window.allowRerank && name === "storageGet" && phase === "before" && args[0] === "listing:584e5345:4558455446") {
        throw new Error("rerank failed");
      }
    });
    window.harness.firstRun(c, [a, b, third]);
  }, [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("input[type=radio]:checked").length === 3);
  await p.getByRole("button", { name: "Confirm all matched" }).click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.getByText("A call to Wealthfolio failed").waitFor();
  assert.equal(await p.getByText("Something this confirmation depends on changed").count(), 0);
  assert.deepEqual(await p.evaluate(() => ["INE000X01014", "INE000Y01012"].map(
    (isin) => window.harness.host.storage.has("isin:" + isin))), [true, false]);
  assert.equal(await p.locator("[role=status].sr-only").textContent(), "Confirmed 1 listing");
  const cached = p.getByText("NSE · EXETF", { exact: true });
  await cached.waitFor();
  const confirm = p.getByRole("button", { name: "Confirm all matched" });
  assert.equal(await confirm.isDisabled(), true);
  await p.evaluate(() => { window.allowRerank = true; });
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.waitForFunction(() => [...document.querySelectorAll("button")].some(
    (button) => button.textContent === "Confirm all matched" && !button.disabled));
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: cancelling the initial lookup holds the turn until the salt write settles", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => {
    const { host } = window.harness;
    host.storage.delete("salt");
    host.hooks.push(async ({ name, phase, args }) => {
      if (name === "storageSet" && phase === "before" && args[0] === "salt") {
        await new Promise((resolve) => { window.releaseSaltWrite = resolve; });
      }
    });
    window.turns = [];
    window.harness.firstRun(c, [a], undefined, (busy) => { window.turns.push(busy); return true; });
  }, [CLIENT, IND]);
  await p.waitForFunction(() => window.releaseSaltWrite);
  await p.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(await p.evaluate(() => window.turns), [true]);
  await p.evaluate(() => window.releaseSaltWrite());
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  assert.deepEqual(await p.evaluate(() => window.turns), [true, false]);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: cancelling the initial lookup offers a retry before the pending read returns", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => {
    const { host } = window.harness;
    const listAccounts = host.listAccounts.bind(host);
    host.listAccounts = async () => {
      if (!window.releaseInitialRead) {
        await new Promise((resolve) => { window.releaseInitialRead = resolve; });
      }
      return listAccounts();
    };
    window.turns = [];
    window.harness.firstRun(c, [a], undefined, (busy) => { window.turns.push(busy); return true; });
  }, [CLIENT, IND]);
  await p.getByText("Reading Wealthfolio…").waitFor();
  await p.waitForFunction(() => window.releaseInitialRead);
  await p.getByRole("button", { name: "Cancel", exact: true }).click();
  const retry = p.getByRole("button", { name: "Refresh", exact: true });
  await retry.waitFor();
  assert.equal(await p.getByText("Reading Wealthfolio…").count(), 0);
  assert.deepEqual(await p.evaluate(() => window.turns), [true, false]);
  await retry.click();
  await p.getByRole("button", { name: "Create account" }).waitFor();
  await p.evaluate(() => window.releaseInitialRead());
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

for (const action of ["Confirm this listing", "Confirm all matched"]) {
  test("mounted: a lost reply with a different saved listing blocks completion after " + action, { skip }, async () => {
    const { p, errors, quiet } = await page();
    await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
    await p.getByRole("button", { name: "Create account" }).click();
    const confirm = p.getByRole("button", { name: action });
    await confirm.waitFor();
    await p.evaluate(() => {
      const { host } = window.harness;
      host.hooks.push(({ name, phase, args }) => {
        if (name !== "storageSet" || phase !== "after" || args[0] !== "isin:INE000X01014") return;
        host.storage.set("listing:584e5345:4558414c54", "INE000X01014");
        host.storage.set("isin:INE000X01014", JSON.stringify({
          symbol: "EXALT", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY",
        }));
        throw new Error("lost reply");
      });
    });
    await confirm.click();
    await p.getByText("Something this confirmation depends on changed").waitFor();
    const retry = p.getByRole("button", { name: "Refresh", exact: true });
    await retry.click();
    await p.getByText("Wealthfolio couldn't be read after the last answer").waitFor({ state: "detached" });
    assert.equal(await p.getByText("Something this confirmation depends on changed").count(), 1);
    assert.deepEqual(await p.evaluate(() => window.done), []);
    await p.getByRole("button", { name: "Dismiss" }).click();
    await p.waitForFunction(() => window.done.length === 1);
    await quiet();
    await p.close();
    assert.deepEqual(errors, []);
  });
}

test("mounted: cancelling reconciliation stops further host reads", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("input[type=radio]:checked").length === 2);
  await p.evaluate(() => {
    const { host } = window.harness;
    const listAccounts = host.listAccounts.bind(host);
    host.listAccounts = async () => {
      if (!window.readHeld) {
        window.readHeld = true;
        await new Promise((resolve) => { window.releaseRead = resolve; });
      }
      return listAccounts();
    };
  });
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  await p.waitForFunction(() => window.readHeld);
  await p.getByRole("button", { name: "Cancel", exact: true }).click();
  const retry = p.getByRole("button", { name: "Refresh", exact: true });
  await retry.waitFor();
  assert.equal(await retry.isEnabled(), true);
  const followUpReads = await p.evaluate(async () => {
    const { host } = window.harness;
    const before = host.calls.filter((call) => call === "storageGet").length;
    window.releaseRead();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return host.calls.filter((call) => call === "storageGet").length - before;
  });
  assert.equal(followUpReads, 0);
  await retry.click();
  await retry.waitFor({ state: "detached" });
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: the final batch verification must succeed before completion", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  const confirm = p.getByRole("button", { name: "Confirm all matched" });
  await confirm.waitFor();
  await p.evaluate(() => {
    let written = false;
    let reconciling = false;
    let mappingReads = 0;
    window.verificationFailedBeforeReconciliation = false;
    window.harness.host.hooks.push(({ name, phase, args }) => {
      if (phase === "after" && name === "storageSet" && args[0] === "isin:INE000X01014") written = true;
      if (written && phase === "before" && name === "listAccounts") reconciling = true;
      // The owner verification reads the mapping twice, then the optional name save reads it once.
      if (written && !reconciling && phase === "before" && name === "storageGet" &&
        args[0] === "isin:INE000X01014" && ++mappingReads === 4) {
        window.verificationFailedBeforeReconciliation = true;
        throw new Error("verification failed");
      }
    });
  });
  await confirm.click();
  const retry = p.getByRole("button", { name: "Refresh", exact: true });
  await retry.waitFor();
  assert.equal(await p.evaluate(() => window.verificationFailedBeforeReconciliation), true);
  assert.deepEqual(await p.evaluate(() => window.done), []);
  await retry.click();
  await p.waitForFunction(() => window.done.length === 1);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: a failed reconciliation locks answers until a reload resolves the refused listing", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => window.harness.firstRun(c, [a, b]), [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("input[type=radio]:checked").length === 2);
  await p.evaluate(() => {
    const { host } = window.harness;
    host.hooks.push(({ name: operation, phase, args }) => {
      if (operation === "storageSet" && phase === "after" && args[0] === "isin:INE000X01014") {
        window.failReconciliation = true;
        throw new Error("lost confirmation reply");
      }
      if (operation === "listAccounts" && phase === "before" && window.failReconciliation) {
        throw new Error("failed reconciliation");
      }
    });
  });
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  await p.getByText(/Wealthfolio couldn't be read after the last answer/).waitFor();
  await p.getByText("A call to Wealthfolio failed").last().waitFor();
  const retry = p.getByRole("button", { name: "Refresh", exact: true });
  assert.equal(await p.getByRole("button", { name: "Confirm all matched" }).isDisabled(), true);
  await p.evaluate(() => { window.failReconciliation = false; });
  await retry.click();
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.getByText("A call to Wealthfolio failed").waitFor({ state: "detached" });
  assert.equal(await p.getByRole("button", { name: "Dismiss" }).count(), 0);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: replacing a statement stops its held discovery from sending another query", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => {
    const { host } = window.harness;
    window.oldQueries = [];
    const held = new Promise((resolve) => { window.releaseOldDiscovery = resolve; });
    host.searchTicker = async (query) => {
      window.oldQueries.push(query);
      await held;
      return [];
    };
    window.harness.firstRun(c, [a]);
  }, [CLIENT, IND]);
  await p.waitForFunction(() => window.oldQueries.length === 1);
  await p.evaluate(() => window.harness.firstRun("MADE-UP REPLACEMENT", []));
  await p.getByText("ISIN INE000X01014").waitFor({ state: "detached" });
  await p.evaluate(async () => {
    window.releaseOldDiscovery();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(await p.evaluate(() => window.oldQueries), ["EXIND"]);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: an invalidated first batch pair refreshes and unlocks the card", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => {
    window.beforeBatchValidation = (results) => results.set(a[1], "searching");
    window.harness.firstRun(c, [a]);
  }, [CLIENT, IND]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByRole("button", { name: "Confirm all matched" }).click();
  await p.getByRole("button", { name: "Search", exact: true }).waitFor();
  await p.waitForFunction(() => !document.querySelector('input[aria-label^="Search for"]').disabled);
  assert.equal(await p.evaluate(() => window.harness.host.storage.has("isin:INE000X01014")), false);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: a pending search reranks against a mapping saved during the read", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => {
    const { host } = window.harness;
    const search = host.searchTicker.bind(host);
    const held = new Promise((resolve) => { window.releaseSavedSearch = resolve; });
    host.searchTicker = async (query) => {
      if (query !== "999901") return search(query);
      await held;
      return [{ symbol: "999901.BO", canonicalSymbol: "999901", canonicalExchangeMic: "XBOM",
        currency: "INR", quoteType: "EQUITY", shortName: b[0] }];
    };
    window.harness.firstRun(c, [a, b]);
  }, [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("input[type=radio]:checked").length === 2);
  await p.getByLabel("Search for EXAMPLE POWER LTD's listing").fill("999901");
  await p.getByRole("button", { name: "Search", exact: true }).nth(1).click();
  await p.getByText("Searching…").waitFor();
  await p.evaluate(() => window.harness.host.storage.set("isin:INE000Y01012",
    JSON.stringify({ symbol: "999901", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "EQUITY" })));
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  await p.getByRole("button", { name: "Repair 999901 on BSE" }).waitFor();
  await p.evaluate(() => window.releaseSavedSearch());
  await p.getByRole("radio", { name: /BSE · 999901\b/ }).check();
  await p.getByRole("button", { name: "Confirm this listing" }).click();
  await p.getByText("ISIN INE000Y01012").waitFor({ state: "detached" });
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: a pending unrelated search failure does not stop approved pairs", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => {
    const { host } = window.harness;
    const third = ["EXAMPLE NIFTY 50 ETF", "INF000Z01018"];
    const search = host.searchTicker.bind(host);
    const held = new Promise((resolve) => { window.releaseThird = resolve; });
    host.searchTicker = async (query) => {
      if (query === "EXETF") {
        await held;
        throw new Error("search failed");
      }
      return search(query);
    };
    host.hooks.push(async ({ name, phase, args }) => {
      if (name !== "storageSet" || phase !== "after" || args[0] !== "isin:" + a[1]) return;
      const shown = new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          if (!document.body.textContent.includes("A call to Wealthfolio failed")) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(document.body, { childList: true, subtree: true });
      });
      window.releaseThird();
      await shown;
    });
    window.harness.firstRun(c, [a, b, third]);
  }, [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("input[type=radio]:checked").length === 2);
  await p.getByRole("button", { name: "Confirm all matched" }).click();
  await p.getByText("ISIN INE000Y01012").waitFor({ state: "detached" });
  assert.equal(await p.evaluate(() => window.harness.host.storage.has("isin:INE000Y01012")), true);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

/** Four made-up listings, each matched by its search, and every call to Wealthfolio slow enough to paint between. */
async function fourMatched(p, latency = 3) {
  await p.evaluate(([c, a, b, latency]) => {
    const { host } = window.harness;
    const more = [["EXAMPLE TEXTILES LTD", "INE000W01016", "EXTEX", "EQUITY"], ["EXAMPLE NIFTY 50 ETF", "INF000Z01018", "EXETF", "ETF"]];
    for (const [name, isin, symbol, quoteType] of more) host.tickers.push({ isins: [isin], result: {
      symbol: symbol + ".NS", canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", currency: "INR", quoteType, shortName: name,
    } });
    host.hooks.push(async ({ phase }) => { if (phase === "before") await new Promise((resolve) => setTimeout(resolve, latency)); });
    window.harness.firstRun(c, [a, b, ...more.map(([name, isin]) => [name, isin])]);
  }, [CLIENT, IND, POW, latency]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("input[type=radio]:checked").length === 4 &&
    [...document.querySelectorAll("button")].some((button) => button.textContent === "Confirm all matched" && !button.disabled));
  /** What each painted frame showed: the cards in view, those searching, and the progress. */
  await p.evaluate(() => {
    window.painted = [];
    const seen = (e) => e.getClientRects().length > 0;
    const look = () => {
      const cards = [...document.querySelectorAll("[data-listing-card]")].filter(seen);
      window.painted.push({
        cards: cards.length, searching: cards.filter((card) => card.textContent.includes("Searching…")).length,
        done: document.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow") ?? null,
        folding: document.querySelector("[data-folding]") !== null,
        height: document.querySelector("[data-confirm-progress]")?.getBoundingClientRect().height ?? null,
      });
      window.painting = requestAnimationFrame(look);
    };
    look();
  });
}
const savedListings = (p) => p.evaluate(() => [...window.harness.host.storage.keys()].filter((key) => key.startsWith("isin:")).length);

test("mounted: confirm all shows one steady count in place of the cards", { skip }, async () => {
  const { p, errors, quiet } = await page();
  // As the host's stylesheet has it: text for screen readers takes no room.
  await p.addStyleTag({ content: ".sr-only { position: absolute }" });
  await fourMatched(p);
  await p.evaluate(() => {
    window.focused = new Set();
    window.said = new Set();
    document.addEventListener("focusin", ({ target }) => window.focused.add(target.getAttribute("aria-label") ?? target.textContent));
    new MutationObserver(() => { const text = document.querySelector("[role=status].sr-only")?.textContent; if (text) window.said.add(text); })
      .observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await p.getByRole("button", { name: "Confirm all matched" }).press("Enter");
  await p.waitForFunction(() => window.done.length === 1);
  assert.deepEqual(await p.evaluate(() => [[...window.focused], [...window.said], document.activeElement.getAttribute("aria-label")]),
    [["Confirm all matched", "Confirming listings"], ["Confirmed 4 listings"], "Confirming listings"], "the line has the focus, and says only that it ended");
  const frames = await p.evaluate(() => { cancelAnimationFrame(window.painting); return window.painted; });
  const running = frames.slice(frames.findIndex(({ done }) => done !== null));
  assert.ok(running.length > 8, `only ${running.length} frames painted`);
  assert.deepEqual([...new Set(running.map(({ cards, searching }) => `${cards} ${searching}`))], ["0 0"], "no card shows while it runs, or after");
  assert.deepEqual([...new Set(running.map(({ done }) => done))], ["0", "1", "2", "3", "4"]);
  assert.equal(new Set(running.map(({ height }) => height)).size, 1, "the progress never changes height");
  assert.equal(await p.locator("[data-confirm-progress] p").textContent(), "Confirmed 4 listings");
  assert.equal(await savedListings(p), 4);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: Stop ends confirm all after the listing being confirmed", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await fourMatched(p);
  // The second listing's write waits.
  await p.evaluate(() => {
    const held = new Promise((resolve) => { window.releaseWrite = resolve; });
    window.harness.host.hooks.push(async ({ name, phase, args }) => {
      if (name === "storageSet" && phase === "before" && args[0] === "isin:INE000X01014") await held;
    });
  });
  await p.getByRole("button", { name: "Confirm all matched" }).click();
  await p.getByText("Confirming 2 of 4").waitFor();
  await p.getByRole("button", { name: "Stop", exact: true }).click();
  await p.getByText("Stopping after this listing…").waitFor();
  const stopNow = p.getByRole("button", { name: "Stop now" });
  assert.equal(await stopNow.isDisabled(), true, "a write isn't cut short");
  assert.equal(await stopNow.evaluate((element) => element === document.activeElement), true, "off, it still has the focus");
  await p.evaluate(() => window.releaseWrite());
  await p.getByRole("button", { name: "Confirm all matched" }).and(p.locator("button:enabled")).waitFor();
  assert.deepEqual(await p.evaluate(() => [document.activeElement === document.querySelector("[data-listing-card]").parentElement.parentElement, document.querySelector("[role=status].sr-only").textContent]),
    [true, "Confirmed 2 listings"], "the cards that come back take the focus Stop had, and the count is said");
  assert.equal(await savedListings(p), 2);
  assert.equal(await p.locator("[data-listing-card]").count(), 2);
  assert.equal(await p.locator("[data-confirm-progress]").count(), 0);
  assert.equal(await p.getByRole("button", { name: "Refresh", exact: true }).count(), 0, "nothing is left to read again");
  assert.deepEqual(await p.evaluate(() => window.done), []);
  // The rest are confirmed by pressing it again.
  await p.getByRole("button", { name: "Confirm all matched" }).click();
  await p.locator("[data-confirm-progress] p").getByText("Confirmed 2 listings").waitFor();
  assert.equal(await savedListings(p), 4);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: a finished confirm all keeps the focus its Stop had", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => {
    const held = new Promise((resolve) => { window.releaseWrite = resolve; });
    window.harness.host.hooks.push(async ({ name, phase, args }) => {
      if (name === "storageSet" && phase === "before" && args[0] === "isin:" + a[1]) await held;
    });
    window.harness.firstRun(c, [a]);
  }, [CLIENT, IND]);
  await p.getByRole("button", { name: "Confirm all matched" }).and(p.locator("button:enabled")).press("Enter");
  await p.getByText("Confirming 1 of 1").waitFor();
  await p.keyboard.press("Tab");
  assert.equal(await p.evaluate(() => document.activeElement.textContent), "Stop");
  await p.evaluate(() => window.releaseWrite());
  await p.locator("[data-confirm-progress] p").getByText("Confirmed 1 listing").waitFor();
  await p.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
  assert.equal(await p.evaluate(() => document.activeElement.getAttribute("aria-label")), "Confirming listings");
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: Stop now ends confirm all while a read hangs", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await fourMatched(p);
  await p.evaluate(() => {
    const { host } = window.harness;
    const read = host.listAccounts.bind(host);
    host.listAccounts = async () => {
      window.hung = true;
      await new Promise((resolve) => { window.releaseHung = resolve; });
      return read();
    };
  });
  await p.getByRole("button", { name: "Confirm all matched" }).click();
  await p.waitForFunction(() => window.hung);
  await p.getByRole("button", { name: "Stop", exact: true }).click();
  await p.getByRole("button", { name: "Stop now" }).click();
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  assert.equal(await savedListings(p), 1);
  assert.equal(await p.locator("[data-listing-card]").count(), 3);
  assert.equal(await p.locator("[role=status].sr-only").textContent(), "Confirmed 0 listings", "no confirmation reconciled yet");
  await p.evaluate(() => window.releaseHung());
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: a finished confirm all gives way to a later read, whose Cancel shows", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => {
    const { host } = window.harness;
    window.harness.firstRun(c, [a]);
    // The account isn't chosen yet, so the finished batch leaves the questions open.
    window.hangReads = () => {
      const read = host.listAccounts.bind(host);
      host.listAccounts = async () => { await new Promise((resolve) => { window.releaseHung = resolve; }); return read(); };
    };
  }, [CLIENT, IND]);
  const bulk = p.getByRole("button", { name: "Confirm all matched" });
  const line = p.locator("[data-confirm-progress]");
  await bulk.and(p.locator("button:enabled")).click();
  await line.locator("p").getByText("Confirmed 1 listing").waitFor();
  await p.evaluate(() => window.hangReads());
  await p.evaluate(() => { void window.harness.reloadFirstRun(); });
  await line.waitFor({ state: "detached" });
  await p.getByRole("button", { name: "Cancel", exact: true }).click();
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  assert.equal(await line.count(), 0);
  await p.evaluate(() => window.releaseHung());
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: confirm all leaves no count behind when its last answer isn't settled", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a]) => window.harness.firstRun(c, [a]), [CLIENT, IND]);
  const bulk = p.getByRole("button", { name: "Confirm all matched" });
  await bulk.and(p.locator("button:enabled")).waitFor();
  await p.evaluate(() => {
    const { host } = window.harness;
    const read = host.listAccounts.bind(host);
    host.listAccounts = async () => { host.listAccounts = read; throw new Error("read failed"); };
  });
  await bulk.click();
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
  assert.equal(await savedListings(p), 1);
  assert.equal(await p.locator("[data-confirm-progress]").count(), 0);
  assert.equal(await p.getByRole("button", { name: "Refresh", exact: true }).evaluate((element) => element.parentElement === document.activeElement), true, "the way to read again has the focus");
  await p.getByRole("button", { name: "Refresh", exact: true }).click();
  await p.getByRole("button", { name: "Refresh", exact: true }).waitFor({ state: "detached" });
  assert.equal(await p.locator("[data-confirm-progress]").count(), 0);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: a read that ends just before its Cancel is due never shows it on the folding card", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await fourMatched(p, 0);
  await p.evaluate(() => {
    const { host } = window.harness;
    const read = host.listAccounts.bind(host);
    // The read's Cancel is due 500 ms after it starts; the card folds from about 430 ms to 630 ms.
    host.listAccounts = async () => { await new Promise((resolve) => setTimeout(resolve, 420)); return read(); };
    window.cancels = 0;
    new MutationObserver(() => { if ([...document.querySelectorAll("button")].some((button) => button.textContent === "Cancel")) window.cancels++; })
      .observe(document.body, { subtree: true, childList: true });
  });
  const card = p.locator('[data-listing-card][data-isin="INE000X01014"]');
  await card.getByRole("button", { name: "Confirm this listing" }).click();
  await card.waitFor({ state: "detached" });
  assert.equal(await p.evaluate(() => window.painted.some(({ folding }) => folding)), true);
  assert.equal(await p.evaluate(() => window.cancels), 0);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

for (const reducedMotion of ["no-preference", "reduce"]) {
  test(`mounted: confirming one listing leaves the other cards in place (${reducedMotion})`, { skip }, async () => {
    const { p, errors, quiet } = await page();
    await p.emulateMedia({ reducedMotion });
    await fourMatched(p);
    // EXPOW's owner is read again only to rank its card, which isn't confirmed: that ranking waits.
    await p.evaluate(() => {
      const { host } = window.harness;
      const held = new Promise((resolve) => { window.releaseRanking = resolve; });
      host.hooks.push(async ({ name, phase, args }) => {
        if (phase !== "before" || name !== "storageGet" || args[0] !== "listing:584e5345:4558504f57") return;
        window.rankingHeld = true;
        await held;
      });
    });
    const saved = p.locator('[data-listing-card][data-isin="INE000X01014"]');
    await saved.getByRole("button", { name: "Confirm this listing" }).click();
    await p.waitForFunction(() => window.rankingHeld);
    await saved.getByText("Saving…").waitFor();
    await saved.getByRole("button", { name: "Cancel", exact: true }).waitFor();
    assert.equal(await p.getByRole("button", { name: "Cancel", exact: true }).count(), 1);
    assert.equal(await p.getByRole("button", { name: "Confirm all matched" }).isDisabled(), true);
    const other = p.locator('[data-listing-card][data-isin="INE000Y01012"]');
    assert.equal(await other.getByRole("radio", { name: /^NSE · EXPOW\b/ }).isChecked(), true);
    assert.equal(await other.getByRole("radio", { name: /^NSE · EXPOW\b/ }).isDisabled(), true);
    await p.evaluate(() => window.releaseRanking());
    await saved.waitFor({ state: "detached" });
    await other.getByRole("button", { name: "Confirm this listing" }).and(p.locator("button:enabled")).waitFor();
    const frames = await p.evaluate(() => { cancelAnimationFrame(window.painting); return window.painted; });
    assert.deepEqual([...new Set(frames.map(({ searching }) => searching))], [0], "no card went back to Searching…");
    assert.equal(frames.some(({ folding }) => folding), reducedMotion === "no-preference", "it folds away, unless less motion is asked for");
    await quiet();
    await p.close();
    assert.deepEqual(errors, []);
  });
}

for (const external of [false, true]) {
  test("mounted: " + (external ? "external storage resolving a card" : "repair closing a card") + " stops its pending discovery", { skip }, async () => {
    const { p, errors, quiet } = await page();
    await p.evaluate(([c, a, b, external]) => {
      const { host } = window.harness;
      host.storage.set("isin:" + b[1], JSON.stringify({
        symbol: "EXPOW", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "EQUITY",
      }));
      const search = host.searchTicker.bind(host);
      window.powerQueries = [];
      const held = new Promise((resolve) => { window.releasePowerDiscovery = resolve; });
      host.searchTicker = async (query) => {
        if (["EXIND", "EXTEX", "INE000W01016", "EXAMPLE TEXTILES LTD"].includes(query)) return search(query);
        window.powerQueries.push(query);
        if (query === "EXPOW") await held;
        return host.tickers.filter(({ result }) => result.canonicalExchangeMic === "XBOM").map(({ result }) => result);
      };
      const third = ["EXAMPLE TEXTILES LTD", "INE000W01016"];
      if (external) host.hooks.push(({ name, phase, args }) => {
        if (name === "storageSet" && phase === "after" && args[0] === "isin:" + a[1]) {
          host.storage.set("listing:58424f4d:4558504f57", b[1]);
        }
      });
      window.harness.firstRun(c, external ? [a, b, third] : [a, b]);
    }, [CLIENT, IND, POW, external]);
    await p.getByRole("button", { name: "Create account" }).click();
    await p.waitForFunction(() => window.powerQueries.length === 1);
    if (external) await p.getByRole("button", { name: "Confirm all matched" }).click();
    else await p.getByRole("button", { name: "Repair EXPOW on BSE" }).click();
    await p.getByText("ISIN INE000Y01012").waitFor({ state: "detached" });
    await p.getByText(external ? "ISIN INE000W01016" : "ISIN INE000X01014").waitFor();
    await p.evaluate(async () => {
      window.releasePowerDiscovery();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(await p.evaluate(() => window.powerQueries), ["EXPOW"]);
    await quiet();
    await p.close();
    assert.deepEqual(errors, []);
  });
}

for (const failRead of [false, true]) {
  test("mounted: repair retires discovery before a " + (failRead ? "failed" : "held") + " read", { skip }, async () => {
    const { p, errors, quiet } = await page();
    await p.evaluate(([c, a, b, failRead]) => {
      const { host } = window.harness;
      host.storage.set("isin:" + b[1], JSON.stringify({
        symbol: "EXPOW", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "EQUITY",
      }));
      const search = host.searchTicker.bind(host);
      window.powerQueries = [];
      const held = new Promise((resolve) => { window.releasePowerDiscovery = resolve; });
      const readGate = new Promise((resolve) => { window.releaseRepairRead = resolve; });
      host.searchTicker = async (query) => {
        if (query === "EXIND") return search(query);
        window.powerQueries.push(query);
        if (query === "EXPOW") await held;
        return [];
      };
      const read = host.listAccounts.bind(host);
      host.listAccounts = async () => {
        if (host.storage.has("listing:58424f4d:4558504f57")) {
          window.repairReadStarted = true;
          if (failRead) throw new Error("read failed");
          await readGate;
        }
        return read();
      };
      window.harness.firstRun(c, [a, b]);
    }, [CLIENT, IND, POW, failRead]);
    await p.getByRole("button", { name: "Create account" }).click();
    await p.waitForFunction(() => window.powerQueries.length === 1);
    await p.getByRole("button", { name: "Repair EXPOW on BSE" }).click();
    await p.waitForFunction(() => window.repairReadStarted);
    const repaired = p.getByText("ISIN INE000Y01012");
    // The card stays, saying so, until the read after its repair settles.
    if (failRead) await repaired.waitFor({ state: "detached" });
    else await p.getByText("Saving…").waitFor();
    if (failRead) await p.getByRole("button", { name: "Refresh", exact: true }).waitFor();
    await p.evaluate(async () => {
      window.releasePowerDiscovery();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(await p.evaluate(() => window.powerQueries), ["EXPOW"]);
    await p.evaluate(() => window.releaseRepairRead());
    await repaired.waitFor({ state: "detached" });
    await quiet();
    await p.close();
    assert.deepEqual(errors, []);
  });
}

test("mounted: reopening a question starts a new lookup and discards the old result", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => {
    const { host } = window.harness;
    const third = ["EXAMPLE NIFTY 50 ETF", "INF000Z01018"];
    host.tickers.push({ isins: [third[1]], result: {
      symbol: "EXETF.NS", canonicalSymbol: "EXETF", canonicalExchangeMic: "XNSE",
      currency: "INR", quoteType: "ETF", shortName: third[0],
    } });
    const search = host.searchTicker.bind(host);
    window.powerSearches = 0;
    const held = new Promise((resolve) => { window.releaseOldPower = resolve; });
    host.searchTicker = async (query) => {
      if (query !== "EXPOW") return search(query);
      if (++window.powerSearches !== 1) return search(query);
      await held;
      return [{ symbol: "OLD.NS", canonicalSymbol: "OLD", canonicalExchangeMic: "XNSE",
        currency: "INR", quoteType: "EQUITY", shortName: "Old result" }];
    };
    const key = "isin:" + b[1];
    const owner = "listing:584e5345:4558504f57";
    host.hooks.push(({ name, phase, args }) => {
      if (name !== "storageSet" || phase !== "after") return;
      if (args[0] === "isin:" + a[1]) {
        host.storage.set(key, JSON.stringify({ symbol: "EXPOW", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" }));
        host.storage.set(owner, b[1]);
      }
      if (args[0] === "isin:" + third[1]) host.storage.delete(owner);
    });
    window.harness.firstRun(c, [a, b, third]);
  }, [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => window.powerSearches === 1 && document.querySelectorAll("input[type=radio]:checked").length === 2);
  await p.getByRole("button", { name: "Confirm this listing" }).first().click();
  for (const isin of ["INE000Y01012", "INE000X01014"]) await p.getByText("ISIN " + isin).waitFor({ state: "detached" });
  await p.getByRole("button", { name: "Confirm this listing" }).click();
  await p.getByRole("button", { name: "Repair EXPOW on NSE" }).waitFor();
  await p.waitForFunction(() => window.powerSearches === 2);
  await p.getByRole("radio", { name: /NSE · EXPOW\b/ }).waitFor();
  await p.evaluate(async () => {
    window.releaseOldPower();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(await p.getByText("Old result").count(), 0);
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});

test("mounted: a previous discovery effect cannot restart the second confirmed card", { skip }, async () => {
  const { p, errors, quiet } = await page();
  await p.evaluate(([c, a, b]) => {
    const { host } = window.harness;
    const search = host.searchTicker.bind(host);
    window.powerSearches = 0;
    host.searchTicker = async (query) => {
      if (query === "EXPOW") window.powerSearches++;
      return search(query);
    };
    let previousEffect;
    window.captureDiscoveryEffect = (discover) => {
      if (host.storage.has("isin:" + a[1]) && !host.storage.has("isin:" + b[1])) previousEffect = discover;
    };
    const read = host.listAccounts.bind(host);
    const held = new Promise((resolve) => { window.releaseBatchRead = resolve; });
    host.listAccounts = async () => {
      if (host.storage.has("isin:" + b[1])) {
        window.batchReadHeld = true;
        await held;
      }
      return read();
    };
    host.hooks.push(async ({ name, phase, args }) => {
      if (name === "storageSet" && phase === "before" && args[0] === "isin:" + b[1]) {
        while (!previousEffect) await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });
    window.afterCloseCard = (isin) => {
      if (isin === b[1]) previousEffect();
    };
    window.harness.firstRun(c, [a, b]);
  }, [CLIENT, IND, POW]);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForFunction(() => document.querySelectorAll("input[type=radio]:checked").length === 2);
  await p.getByRole("button", { name: "Confirm all matched" }).click();
  await p.waitForFunction(() => window.batchReadHeld);
  assert.equal(await p.evaluate(() => window.powerSearches), 1);
  await p.evaluate(() => window.releaseBatchRead());
  await quiet();
  await p.close();
  assert.deepEqual(errors, []);
});
