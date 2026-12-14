import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

// The first-run components (spec §8 step 2), bundled with esbuild (Vite's own) as tests/addon.test.mjs
// does, and rendered to static markup: what each question shows, what's preselected, and what can't
// be chosen. Made-up accounts and listings only.

const esbuild = createRequire(createRequire(import.meta.url).resolve("vite"))("esbuild");
// Built in the repository's gitignored `.cache/`, never in node_modules (which may be shared or
// read-only); Node resolves the external packages from the repository's node_modules above it.
await mkdir(resolve(".cache"), { recursive: true });
const temporary = await mkdtemp(resolve(".cache/pms-components-test-"));
after(() => rm(temporary, { recursive: true, force: true }));
const entry = join(temporary, "entry.tsx");
await writeFile(entry, `
import { renderToStaticMarkup } from "react-dom/server";
import { AccountPicker, ListingCard, OneDeviceNote, ONE_DEVICE_NOTE, OTHER_TABS } from ${JSON.stringify(resolve("src/components/first-run/index.ts"))};
export { ONE_DEVICE_NOTE, OTHER_TABS };
const noop = () => {};
export const note = () => renderToStaticMarkup(<OneDeviceNote />);
export const picker = (choices, busy = false) => renderToStaticMarkup(<AccountPicker choices={choices} busy={busy} onChoose={noop} onCreate={noop} />);
export const card = (props) => renderToStaticMarkup(<ListingCard searching={false} searchId={0} busy={false} onSearch={noop} onPick={noop} onConfirm={noop} {...props} />);
`);
const outfile = join(temporary, "entry.mjs");
await esbuild.build({ entryPoints: [entry], outfile, bundle: true, format: "esm", platform: "node", jsx: "automatic", packages: "external", logLevel: "silent" });
const ui = await import(pathToFileURL(outfile).href);

const account = (id, name) => ({ id, name, accountType: "SECURITIES", currency: "INR", isActive: true, isArchived: false, trackingMode: "TRANSACTIONS" });
const inputs = (html) => [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]);

test("the one-device note says to import from one device only", () => {
  assert.ok(ui.note().includes(ui.ONE_DEVICE_NOTE));
  assert.equal(ui.ONE_DEVICE_NOTE, "Import into this account from one device only.");
  // The markup escapes apostrophes.
  assert.ok(ui.note().includes(ui.OTHER_TABS.replaceAll("'", "&#x27;")));
  // Another tab is stopped, not promised safety: the re-read before each write leaves one call's window.
  assert.ok(ui.OTHER_TABS.includes("stops when it detects") && !/same moment|safe/i.test(ui.note()));
});

test("the account picker lists the offered accounts and defaults a new account name to PMS", () => {
  const html = ui.picker({
    offered: [{ account: account("a1", "Made-up  empty"), kind: "empty" }, { account: account("a2", "Made-up earlier"), kind: "this-client" }],
    notOffered: [{ account: account("a3", "Made-up busy"), reason: "not-empty" }, { account: account("a4", "Made-up other"), reason: "other-client" }],
  });
  assert.match(html, /<span class="[^"]*whitespace-pre-wrap[^"]*">Made-up  empty<\/span>/);
  assert.ok(html.includes("Made-up earlier"));
  assert.ok(!html.includes("Made-up busy") && !html.includes("Made-up other"), "accounts not offered aren't listed by name");
  assert.ok(html.includes("2 accounts aren&#x27;t offered: it already has activities; another client&#x27;s statements were imported into it."));
  assert.equal(inputs(html).filter((i) => i.includes('type="radio"')).length, 2);
  assert.ok(inputs(html).every((i) => !i.includes("checked")), "no account is preselected");
  assert.ok(html.includes("Create account"));
  assert.ok(html.includes('value="PMS"') && html.includes("You can rename it later in Wealthfolio."));
  assert.ok(html.includes("Some symbols count as more than one (🌿 counts as two)."));
  // With nothing offered, creating is the one way on.
  const none = ui.picker({ offered: [], notOffered: [] });
  assert.ok(!none.includes("Use this account") && none.includes("Create account"));
  // Busy: every control waits.
  assert.ok(/<button[^>]*disabled/.test(ui.picker({ offered: [], notOffered: [] }, true)));
  // Entries Wealthfolio returned that can't be read are counted with the rest, never named.
  const unreadable = ui.picker({ offered: [], notOffered: [{ account: account("a3", "Made-up busy"), reason: "not-empty" }], unreadable: 2 });
  assert.ok(unreadable.includes("3 accounts aren&#x27;t offered: it already has activities; Wealthfolio returned it in a form this add-on can&#x27;t use."), unreadable);
});

test("a listing card says an existing asset's kind isn't known, and a provider result's kind isn't known, in different words", () => {
  const result = (over) => ({ symbol: "EXIDX.NS", canonicalSymbol: "EXIDX", canonicalExchangeMic: "XNSE", exchangeName: "NSE", quoteType: "INDEX", longName: "EXAMPLE INDEX", currency: "INR", ...over });
  const listing = { symbol: "EXIDX", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" };
  const html = (r) => ui.card({ isin: "INE000X01014", name: "X", suggestions: { searched: true, options: [{ result: r, listing, blocked: [], kind: "unknown" }] } });
  const provider = html(result({}));
  assert.ok(provider.includes("Check the search result&#x27;s name to make sure it matches."), provider);
  assert.ok(!provider.includes("the saved asset"), "a provider result isn't called an existing asset");
  const existing = html(result({ quoteType: "EQUITY", isExisting: true, existingAssetId: "asset-1" }));
  assert.ok(existing.includes("Check the saved asset&#x27;s name to make sure it matches."));
});

test("a listing card shows the printed name and ISIN, preselects the top NSE result, and can't confirm a blocked one", () => {
  const result = (symbol, mic, quoteType, name) => ({ symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: mic, exchangeName: mic === "XNSE" ? "NSE" : "BSE", quoteType, longName: name, currency: "INR" });
  const listing = (symbol, mic) => ({ symbol, exchangeMic: mic, quoteCcy: "INR", instrumentType: "EQUITY" });
  const html = ui.card({
    isin: "INF000Z01018", name: "EXAMPLE NIFTY 50 ETF",
    suggestions: {
      searched: true, preselected: 1, manualReason: "different-name",
      options: [
        { result: result("EXAMC", "XNSE", "EQUITY", "EXAMPLE ASSET MANAGEMENT LTD"), listing: listing("EXAMC", "XNSE"), blocked: [], kind: "differs" },
        { result: result("EXETF", "XNSE", "ETF", "EXAMPLE NIFTY ETF"), listing: listing("EXETF", "XNSE"), blocked: [], kind: "fits" },
        { result: result("EXETF", "XBOM", "ETF", "EXAMPLE NIFTY ETF"), listing: listing("EXETF", "XBOM"), blocked: ["not-nse"], kind: "fits" },
      ],
    },
  });
  assert.ok(html.includes("EXAMPLE NIFTY 50 ETF") && html.includes("ISIN INF000Z01018"));
  const radios = inputs(html).filter((i) => i.includes('type="radio"'));
  assert.equal(radios.length, 3);
  assert.match(radios[1], /data-mic="XNSE"/);
  assert.match(radios[2], /data-mic="XBOM"/);
  assert.match(radios[1], /data-symbol="EXETF"/);
  assert.match(radios[2], /data-symbol="EXETF"/);
  assert.ok(!radios[0].includes("checked") && radios[1].includes("checked") && !radios[2].includes("checked"), "the ETF is preselected");
  assert.ok(radios[2].includes("disabled"), "the BSE listing can't be chosen");
  assert.ok(html.includes("Use NSE unless this security trades only on BSE."));
  assert.ok(html.includes("Looks like a share, but this ISIN belongs to a fund."));
  assert.ok(html.includes("Confirm this listing"));
  assert.match(html, /<details><summary>Show 1 other result<\/summary>/);
  assert.ok(html.includes('title="EXAMPLE NIFTY ETF"'));
  assert.doesNotMatch(html, /The ticker matches the exchange table/);
});

test("Fix shows the current listing as text with a preselected replacement", () => {
  const listing = (symbol) => ({ symbol, exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" });
  const option = (symbol, providerSymbol = symbol) => ({ listing: listing(symbol), result: { symbol: providerSymbol }, blocked: [], kind: "fits" });
  for (const options of [
    [option("EXNEW")],
    [option("EXNEW"), option("EXOLD")],
    [option("EXNEW"), option("EXOLD"), option("EXOLD", "EXOLD.NS")],
  ]) {
    const html = ui.card({
      isin: "INE000X01014", name: "EXAMPLE", currentListing: listing("EXOLD"), reviewFirst: true,
      suggestions: { searched: true, options, preselected: 0 },
    });
    assert.match(html, /NSE · EXOLD · Current/);
    const radios = inputs(html).filter((input) => input.includes('type="radio"'));
    assert.equal(radios.length, 1);
    assert.match(radios[0], /data-symbol="EXNEW"/);
    assert.match(radios[0], /checked/);
  }
});

test("a listing card without results says why and offers a typed search", () => {
  const unsearched = ui.card({ isin: "INE000X01015", name: "EXAMPLE INDUSTRIES LTD", suggestions: { options: [], searched: false } });
  assert.ok(unsearched.includes("This ISIN isn&#x27;t searched automatically. Type a search below."));
  const empty = ui.card({ isin: "INE000X01014", name: "EXAMPLE INDUSTRIES LTD", suggestions: { options: [], searched: true }, problem: "That listing is already confirmed for another security." });
  assert.ok(empty.includes("No usable listings found.") && empty.includes('role="alert"'));
  assert.ok(empty.includes("Search for EXAMPLE INDUSTRIES LTD"));
  assert.ok(ui.card({ isin: "INE000X01014", name: "X", suggestions: undefined }).includes("Searching…"));
});

test("exchange data alerts distinguish a read failure from damaged packaged data", () => {
  const result = { canonicalSymbol: "EXIND", canonicalExchangeMic: "XNSE", longName: "EXAMPLE INDUSTRIES LTD" };
  for (const tableDamaged of [false, true]) {
    const html = ui.card({
      isin: "INE000X01014", name: "EXAMPLE INDUSTRIES LTD",
      suggestions: { options: [{ result, blocked: [], kind: "fits" }], searched: true,
        tableUnavailable: true, tableDamaged, manualReason: "table-unavailable" },
    });
    assert.match(html, tableDamaged ? /Reinstall the add-on.*Manual NSE search still works/ : /search again to retry/i);
    if (tableDamaged) assert.doesNotMatch(html, /search again to retry/i);
    assert.match(html, /aria-label="Search for /);
  }
});
