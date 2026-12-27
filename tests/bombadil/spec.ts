// Bombadil's UI properties (spec §11), on the browser test's harness (tests/browser/harness.tsx): the
// add-on's page on step 7's fake host with made-up fixtures only. tests/bombadil/run.mjs builds the
// harness into a page of its own (top level: Bombadil reads and acts on the top document, which a
// sandboxed frame's isn't), writes the fixtures under made-up file names beside it with
// `drops.ts`, which names them, and runs `bombadil browser test` on it. Never against a real
// Wealthfolio or real data.
//
// Type-checked by `pnpm lint` against tests/bombadil/drops.ts, an empty stand-in for the run's own.

import { always, eventually, now } from "@antithesishq/bombadil";
import { actions, extract, registerCustomAction, weighted } from "@antithesishq/bombadil/browser";
import { clicks, inputs, scroll, waitOnce } from "@antithesishq/bombadil/browser/defaults/actions";
import { noUncaughtExceptions, noUnhandledPromiseRejections } from "@antithesishq/bombadil/browser/defaults/properties";
// Written by run.mjs: each drop's file paths, and the values those files hold that must never show.
import { DROPS, FORBIDDEN } from "./drops.ts";

export { noUncaughtExceptions, noUnhandledPromiseRejections };

// ---------------------------------------------------------------------------------------------------
// What the page shows

const verdict = extract((s) => s.document.querySelector("[data-verdict]")?.getAttribute("data-verdict") ?? null);
const failing = extract((s) => s.document.querySelectorAll('[data-check][data-status="fail"]').length);
const blockers = extract((s) => s.document.querySelectorAll("[data-blocker]").length);
const importOn = extract((s) => {
  const b = s.document.querySelector("[data-import]") as HTMLButtonElement | null;
  return b !== null && !b.disabled;
});
const importing = extract((s) => s.document.querySelector("[data-stage]") !== null);
/** A write, or the Settings read after it, holds the page's turn: the drop zone waits for it. */
const writing = extract((s) => s.document.querySelector("[data-writing]") !== null);
/** A failing check with no text saying what to compare or do. */
const hintless = extract((s) => [...s.document.querySelectorAll('[data-check][data-status="fail"]')].filter((e) => !e.querySelector("[data-hint]")).length);
const dropOn = extract((s) => !(s.document.querySelector('input[type="file"]') as HTMLInputElement | null)?.disabled);
/** Writes Wealthfolio saw while a refusal showed and no settings action ran (the harness counts them). */
const refusedWrites = extract((s) => (s.window as unknown as { harness: { refusedWrites(): number } }).harness.refusedWrites());
/**
 * The visible text outside the listing details allowed by spec §10, each block and each item of a flex or grid row on a line of its own: a line ending "2026."
 * above one that starts "16 activities" doesn't say 6.16.
 */
const text = extract((s) => {
  const copy = s.document.body.cloneNode(true) as HTMLElement;
  for (const e of copy.querySelectorAll("[data-listing-card], [data-match-names], [data-mapping], [data-mapping-detail], [data-mapping-notice], [data-locking-listing-name], [data-listing-filter-value], script, style")) e.remove();
  for (const e of copy.querySelectorAll("p, div, section, ul, ol, li, h1, h2, h3, button, summary, details, label, legend, fieldset, option, table, tr, th, td, .flex > *, [style*=\"grid\"] > *")) {
    e.before("\n");
    e.after("\n");
  }
  return copy.textContent ?? "";
});
/** An import refused for the listing's spelling, and what Settings offers then. */
const spellingRefused = extract((s) => s.document.querySelector('[data-outcome="failed"][data-error="listing-spelling"]') !== null);
const settingsBusy = extract((s) => s.document.querySelector('section[aria-label="Settings"]')?.getAttribute("aria-busy") === "true");
const releaseOffered = extract((s) => [...s.document.querySelectorAll('section[aria-label="Settings"] button')].some((b) => b.textContent === "Release the unfinished import" && !(b as HTMLButtonElement).disabled));
const releasePending = extract((s) => (s.window as unknown as { harness: { spellingReleasePending(): boolean } }).harness.spellingReleasePending());
const releaseDue = extract((s) => (s.window as unknown as { harness: { spellingReleaseDue(): boolean } }).harness.spellingReleaseDue());
const imported = extract((s) => s.document.querySelector('[data-outcome="imported"]') !== null);
const spellingIsin = "INE000X01014";
/** The pencil says when it can be used, and an open card is usable after the refusal. */
const changeOffered = extract((s) => {
  if (s.document.querySelector('[data-outcome="failed"][data-error="listing-spelling"]')) return false;
  return s.document.querySelector(`[data-mapping="${spellingIsin}"] [data-change-available="change"]`) !== null
    || (s.document.querySelector('section[aria-label="Settings"]')?.getAttribute("aria-busy") !== "true"
      && s.document.querySelector(`[data-mapping-detail="${spellingIsin}"] [data-listing-card]`) !== null);
});
const consoleText = extract((s) => s.console.map((c) => JSON.stringify(c.args)).join("\n"));

// ---------------------------------------------------------------------------------------------------
// The properties

/** Import is enabled only when the drop is importable: the verdict matches, nothing fails, no refusal stands. */
export const importOnlyWhenImportable = always(() => !importOn.current || (verdict.current === "matches" && failing.current === 0 && blockers.current === 0));

/** The verdict never says "Matches" while a cross is shown. */
export const noMatchBesideACross = always(() => !(verdict.current === "matches" && failing.current > 0));

/** Nothing is written while a refusal shows (the settings panel's own Forget and release aside). */
export const nothingWrittenWhileRefused = always(() => refusedWrites.current === 0);

/** No on-screen text outside the allowed listing details carries a cell value or a file name. */
export const noValueOnScreen = always(() => !FORBIDDEN.some((v) => text.current.includes(v)));

/** No statement value or file name reaches the console. */
export const noValueInConsole = always(() => !FORBIDDEN.some((v) => consoleText.current.includes(v)));

/** Every refusal has a way out: each failing check says what to do, and new files can be dropped once no write runs. */
export const everyRefusalHasAWayOut = always(() => verdict.current !== "differs" || writing.current || (hintless.current === 0 && dropOn.current));

/**
 * listing-spelling's way out (spec §8, Settings): the refusal offers release; after it succeeds,
 * Change becomes available (or is already open), unless the user takes another import path. Its
 * deadline starts when Settings is idle, including after the status scan.
 */
export const listingSpellingHasAWayOut = always(() => !spellingRefused.current || settingsBusy.current || releaseOffered.current);
export const releasedSpellingOffersChange = always(now(() => releaseDue.current).implies(eventually(() => !releasePending.current || changeOffered.current || importing.current || imported.current).within(10, "seconds")));

/** An import that starts always ends: its stage gives way to an outcome. */
export const importsEnd = always(now(() => importing.current).implies(eventually(() => !importing.current).within(150, "seconds")));

// ---------------------------------------------------------------------------------------------------
// The actions: the defaults (clicks, typing, scrolling, waiting), and the harness's own

const advance = registerCustomAction("advance", async (_document, window, ms: number) => {
  (window as unknown as { harness: { advance(ms: number): void } }).harness.advance(ms);
});
const reset = registerCustomAction("reset", async (_document, window) => {
  (window as unknown as { harness: { reset(): void } }).harness.reset();
});
const setTimezone = registerCustomAction("timezone", async (_document, window, tz: string) => {
  (window as unknown as { harness: { setTimezone(tz: string): void } }).harness.setTimezone(tz);
});

/** Drops one of the fixture sets through the page's file input. */
const dropFiles = actions(() => DROPS.map((files) => ({ SetFileInputFiles: { selector: 'input[type="file"]', files } })));

/** A migrated asset Wealthfolio would respell (lower case), and the user deleting unused assets: listing-spelling's way in. */
const migrated = registerCustomAction("migrated", async (_document, window) => {
  (window as unknown as { harness: { addAsset(a: { symbol: string; name: string }): string } }).harness.addAsset({ symbol: "exind", name: "EXAMPLE INDUSTRIES LTD" });
});
const deleteUnused = registerCustomAction("deleteUnused", async (_document, window) => {
  (window as unknown as { harness: { deleteUnusedAssets(): void } }).harness.deleteUnusedAssets();
});

/** A typed search for that migrated asset on the first open listing card (Enter searches). */
const searchExind = registerCustomAction("searchExind", async (document) => {
  const input = document.querySelector("[data-listing-card] input:not([type=radio])") as HTMLInputElement | null;
  if (!input || input.disabled) return;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, "exind");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
});

const harnessActions = weighted([
  [1, actions(() => [reset()])],
  [1, actions(() => [advance(10 * 60_000 + 1_000)])],
  [1, actions(() => [setTimezone("UTC"), setTimezone("Asia/Kolkata")])],
  [1, actions(() => [migrated(), deleteUnused()])],
  [1, actions(() => [searchExind()])],
]);

/** The one generator Bombadil registers: the defaults and the harness's own, weighted. */
// Drops start a flow over, so they're rarer than clicks and waits, which let a check finish and an
// import run its course (a first 3-minute run at 4 drops to 6 clicks pressed Import 8 times in 4,390
// actions, and never confirmed a Forget).
export const explore = weighted([
  [10, clicks],
  [2, dropFiles],
  [1, inputs],
  [1, scroll],
  [3, waitOnce],
  [1, harnessActions],
]);
