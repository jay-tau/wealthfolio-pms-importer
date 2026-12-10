import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { offlineProof } from "./proof-offline.ts";
import { countConsoleMatches } from "./proof-privacy.ts";
import { comparePortfolio } from "./realhost-compare.ts";
import { driveDrop, realhost, storedFor } from "./realhost-runner.mjs";
import { parsePort } from "./safety.mjs";

let work;
let runner;
let failure = "output";
const results = { phaseA: { verdict: "FAIL", drops: [] }, phaseB: { verdict: "NOT RUN", drops: [], comparisons: [], consoleMatches: 0 } };
try {
  work = await mkdtemp("/var/tmp/pms-proof-");
  await chmod(work, 0o700);
  failure = "input";
  if (!process.env.PMS_PROOF_DIR) throw new Error("input");
  const { drops, input, symbols, fakeSymbols, accounts } = await offlineProof(process.env.PMS_PROOF_DIR);
  if (!drops.length) throw new Error("input");
  results.phaseA = { verdict: drops.every((d) => d.outcome === (d.importable ? "imported" : "refused")) ? "PASS" : "FAIL", drops };
  console.log(JSON.stringify(results.phaseA));

  console.log("Phase B: START");
  if (process.env.PMS_PROOF_OFFLINE_ONLY !== "1") {
    failure = "port";
    const port = parsePort(process.env.PMS_SPIKE_PORT ?? "18088");
    failure = "setup";
    // Playwright debug output may include the file payloads.
    delete process.env.DEBUG;
    delete process.env.PWDEBUG;
    const scratch = await mkdtemp("/var/tmp/pms-proof-build-");
    process.on("exit", () => {
      try { rmSync(scratch, { recursive: true, force: true }); } catch {}
    });
    runner = await realhost(work, { privateRun: true, scratch, port });
    failure = "build";
    const zip = await runner.zipOf("src/addon.tsx", "addon");
    failure = "server";
    const isins = new Set(Object.keys(symbols));
    const blockSearch = (request) => {
      const url = new URL(request.url());
      return [...url.searchParams.values()].some((v) => isins.has(v))
        || (/search/i.test(url.pathname) && [...isins].some((isin) => url.pathname.includes(isin) || request.postData()?.includes(isin)));
    };
    await runner.withServer("ui", zip, async ({ request, query, capture, addonFrame, seeded }) => {
      failure = "page";
      const frame = await addonFrame('input[type="file"]');
      for (const [index, { buffers }] of input.entries()) {
        const { drop, importable, outcome: expected } = drops[index];
        let outcome = "not-checked";
        try {
          if (buffers.length) ({ outcome } = await driveDrop(frame, buffers, symbols, { pressImport: importable }));
        } catch {
          outcome = "failed";
        }
        results.phaseB.drops.push(outcome === expected
          ? { drop, outcome, verdict: "PASS" }
          : { drop, outcome, verdict: "FAIL", field: "outcome" });
      }
      failure = "comparison";
      await capture();
      const realAccounts = query("SELECT id FROM accounts WHERE name = 'PMS' ORDER BY rowid");
      if (realAccounts.length !== accounts.length) {
        results.phaseB.comparisons.push({ section: "accounts", field: "count", count: realAccounts.length, verdict: "FAIL" });
      }
      for (const [index, { id }] of realAccounts.entries()) {
        const expected = accounts[index];
        if (!expected) break;
        const { drop, fifo, activities } = expected;
        const holdings = await request("GET", `/holdings?accountId=${encodeURIComponent(id)}`);
        const want = { fifo, activities, sourceRecordIds: activities.map((a) => a.sourceRecordId) };
        const comparison = comparePortfolio(storedFor(query, id, true), holdings, want, seeded, symbols, fakeSymbols);
        results.phaseB.comparisons.push(...comparison.map((c) => ({ drop, ...c })));
      }
    }, {
      symbols: Object.values(symbols),
      blockSearch,
      onConsole: (lines) => {
        const texts = input.flatMap((d) => d.texts.flatMap((text, i) =>
          typeof text === "string" ? [text]
            : text.refused === "invalid-utf8" ? [d.buffers[i].buffer.toString("utf8")] : [],
        ));
        const names = input.flatMap((d) => [...d.names, ...d.buffers.map((f) => f.name)]);
        results.phaseB.consoleMatches = countConsoleMatches(lines, texts, names);
      },
    });
    const passed = results.phaseB.consoleMatches === 0
      && [...results.phaseB.drops, ...results.phaseB.comparisons].every((r) => r.verdict === "PASS");
    results.phaseB.verdict = passed ? "PASS" : "FAIL";
  }
} catch {
  const phase = failure === "input" || failure === "output" ? results.phaseA : results.phaseB;
  phase.verdict = "FAIL";
  phase.code = failure;
  if (phase === results.phaseA) console.log(JSON.stringify(phase));
} finally {
  if (runner && !runner.cleanup()) {
    results.phaseB.verdict = "FAIL";
    results.phaseB.code = "cleanup";
  }
  console.log(JSON.stringify(results.phaseB));
  try {
    if (work) await writeFile(join(work, "results.json"), JSON.stringify(results, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  } catch {
    console.error('{"verdict":"FAIL","code":"output"}');
    process.exitCode = 1;
  }
  if (work) console.log(work);
  if (results.phaseA.verdict !== "PASS" || results.phaseB.verdict === "FAIL") process.exitCode = 1;
}
