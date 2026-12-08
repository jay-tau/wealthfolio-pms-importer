// Runs Bombadil's UI properties (tests/bombadil/spec.ts) on the browser test's harness: the add-on's
// page on step 7's fake host, made-up fixtures only, in a throwaway folder under /var/tmp. Never
// against a real Wealthfolio or real data, and on no port (a file:// page).
//
// Usage: pnpm bombadil [--time-limit 3m]
//
// Needs, beside this repository's own dependencies:
// - Bombadil 0.8.1: `pnpm add -D @antithesishq/bombadil@0.8.1`. Its npm package carries prebuilt
//   native binaries (Linux x64 and arm64, macOS arm64; about 48 MB unpacked, no install script)
//   and the TypeScript types the specification uses. Not a dependency yet: the coordinator decides.
// - A Chromium: Playwright's headless shell, which CI already installs
//   (`pnpm exec playwright-core install chromium`), passed to Bombadil as CHROME.
// Exit codes: 0, no property violated within the time limit; 2, a property violated (Bombadil's
// own); 1, anything else, Bombadil missing included.

import { existsSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const bin = resolve("node_modules/@antithesishq/bombadil/bin/bombadil.js");
if (!existsSync(bin)) {
  console.error([
    "Bombadil isn't installed, so its properties can't run. It needs:",
    "  pnpm add -D @antithesishq/bombadil@0.8.1   (prebuilt native binaries in the npm package; no install script)",
    "  pnpm exec playwright-core install chromium  (its Chromium, passed as CHROME; CI installs it already)",
    "The same properties are checked after every check screen by pnpm test:browser.",
  ].join("\n"));
  process.exit(1);
}
const limit = process.argv.includes("--time-limit") ? process.argv[process.argv.indexOf("--time-limit") + 1] : "3m";

const { chromium } = await import("playwright-core");
const chrome = chromium.executablePath();
if (!existsSync(chrome)) {
  console.error("Playwright's Chromium isn't installed: pnpm exec playwright-core install chromium");
  process.exit(1);
}

const dir = mkdtempSync("/var/tmp/pms-bombadil-");
const FIX = "tests/fixtures/";
const steps = (d) => JSON.parse(readFileSync(`${FIX}${d}/expected.json`, "utf8")).steps;
const s01 = steps("s01-inception")[0].files;

// The fixture sets Bombadil may drop: whole drops, and each tampering over scenario 1.
const sets = [
  s01, steps("s02-overlap")[0].files, steps("s03-next-day")[0].files,
  ...steps("s05-refusals").map((s) => s.files), ...steps("s06-each-check").filter((s) => s.files).map((s) => ({ ...s01, ...s.files })),
  ...steps("s07-unknown-rows").map((s) => s.files), ...steps("s08-restated").map((s) => s.files),
  ...steps("s11-ledger-precision").filter((s) => s.files).map((s) => s.files), ...steps("s12-pending-across").filter((s) => s.files).map((s) => s.files),
];
const forbidden = new Set();
let n = 0;
const drops = sets.map((files) => Object.values(files).map((p) => {
  const name = `private-statement-${++n}.csv`;
  forbidden.add(name);
  const text = readFileSync(FIX + p, "utf8");
  for (const cell of text.split(/[,\n"]/)) {
    const c = cell.trim();
    if ((/EXAMPLE|^IN[EF]000[A-Z0-9]{5}\d$|^ZZ\d{4}$/.test(c) && c.length >= 6) || (/^-?\d[\d,]*\.\d+$/.test(c) && Number(c.replace(/,/g, "")) !== 0)) forbidden.add(c);
  }
  writeFileSync(join(dir, name), text);
  return join(dir, name);
}));
writeFileSync(join(dir, "drops.ts"), `// Written by tests/bombadil/run.mjs: made-up fixtures only.\nexport const DROPS: string[][] = ${JSON.stringify(drops)};\nexport const FORBIDDEN: string[] = ${JSON.stringify([...forbidden])};\n`);
copyFileSync("tests/bombadil/spec.ts", join(dir, "spec.ts"));

// The harness, at top level, under Wealthfolio 3.13.1's add-on CSP with its own hash.
const output = await build({
  configFile: false, logLevel: "silent", cacheDir: join(dir, "vite-cache"), plugins: [react()],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: { write: false, minify: false, lib: { entry: "tests/browser/harness.tsx", formats: ["iife"], name: "harness" } },
});
const script = (Array.isArray(output) ? output[0] : output).output[0].code.replace(/<\/script/gi, "<\\/script");
const hash = createHash("sha256").update(script).digest("base64");
const csp = `default-src 'none'; script-src 'sha256-${hash}' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
// The harness posts to its parent when it's ready; at top level that's itself, which is harmless.
writeFileSync(join(dir, "harness.html"), `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><div id="root"></div><script>${script}</script>`);

const run = spawnSync(process.execPath, [bin, "browser", "test", "--headless", "--exit-on-violation", "--time-limit", limit, "--output-path", join(dir, "out"), `file://${join(dir, "harness.html")}`, join(dir, "spec.ts")], {
  stdio: "inherit", env: { ...process.env, CHROME: chrome },
});
const code = run.status ?? 1;
console.log(code === 0 ? "Bombadil: no property violated" : code === 2 ? "Bombadil: a property was violated" : `Bombadil failed (exit ${code})`);
console.log(`Run folder (made-up fixtures only): ${dir}`);
process.exit(code === 0 || code === 2 ? code : 1);
