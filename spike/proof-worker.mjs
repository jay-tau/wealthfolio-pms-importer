import { readFileSync } from "node:fs";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { offlineProof } from "./proof-offline.ts";
import { reportConsoleMatches } from "./proof-privacy.ts";
import { comparePortfolio } from "./realhost-compare.ts";
import { driveDrop, realhost, storedFor } from "./realhost-runner.mjs";
import { parsePort } from "./safety.mjs";
import { removeScratch } from "./proof-safety.mjs";
import { compareDrop, phaseAPasses, phaseBPasses, proofExit } from "./proof-decision.ts";
import { proofAccounts } from "./proof-accounts.ts";

export async function runProof(directory, {
  offline = process.env.PMS_PROOF_OFFLINE_ONLY === "1",
  offlineRun = offlineProof, makeRunner = realhost, drive = driveDrop, compare = comparePortfolio,
  scan = reportConsoleMatches, remove = removeScratch, write = writeFile,
  output = console.log, stderr = console.error, signals = process,
} = {}) {
  let work;
  let scratch;
  let runner;
  let code = "output";
  let outputOk = true;
  const results = { phaseA: { verdict: "FAIL", drops: [] }, phaseB: { verdict: "NOT RUN", drops: [], comparisons: [], consoleMatches: null } };
  const { phaseB } = results;
  const abort = new AbortController();
  const { signal } = abort;
  const interrupt = () => abort.abort(new Error("interrupted"));
  const watched = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const event of watched) signals.on(event, interrupt);
  try {
    signal.throwIfAborted();
    work = await mkdtemp("/var/tmp/pms-proof-");
    await chmod(work, 0o700);
    output(work);
    signal.throwIfAborted();
    code = "input";
    if (!directory) throw new Error(code);
    const { drops, input, symbols, fakeSymbols, accounts, checkpoints, periods } = await offlineRun(directory, undefined, signal);
    signal.throwIfAborted();
    results.phaseA = { verdict: phaseAPasses(drops) ? "PASS" : "FAIL", drops };
    output(JSON.stringify(results.phaseA));
    if (results.phaseA.verdict === "PASS" && !offline) {
      output("Phase B: START");
      code = "port";
      const port = parsePort(process.env.PMS_SPIKE_PORT || "18088");
      code = "setup";
      scratch = await mkdtemp("/var/tmp/pms-proof-build-");
      signal.throwIfAborted();
      runner = await makeRunner(work, { privateRun: true, scratch, port, signal });
      signal.throwIfAborted();
      code = "build";
      const zip = await runner.zipOf("src/addon.tsx", "addon");
      signal.throwIfAborted();
      code = "server";
      await runner.withServer("ui", zip, async ({ request, query, capture, addonFrame, seeded }) => {
        const activityCounts = async () => {
          await capture();
          return Object.fromEntries(query("SELECT activity_type AS kind, COUNT(*) AS n FROM activities GROUP BY activity_type").map(({ kind, n }) => [kind, n]));
        };
        code = "page";
        const frame = await addonFrame('input[type="file"]');
        const baseline = Object.values(await activityCounts()).reduce((a, n) => a + n, 0);
        for (const [index, { buffers, parsed }] of input.entries()) {
          signal.throwIfAborted();
          const previous = await activityCounts();
          const expected = drops[index];
          let result;
          try {
            result = await drive(frame, buffers, symbols, { pressImport: expected.importable });
          } catch {
            signal.throwIfAborted();
            phaseB.drops.push({ drop: index + 1, outcome: "failed", verdict: "FAIL", field: "driver" });
            continue;
          }
          const current = await activityCounts();
          signal.throwIfAborted();
          const delta = Object.fromEntries([...new Set([...Object.keys(previous), ...Object.keys(current)])]
            .map((kind) => [kind, (current[kind] ?? 0) - (previous[kind] ?? 0)]).filter(([, n]) => n));
          const verdict = compareDrop(expected, { period: periods[index], reports: expected.parser.reports }, result, delta);
          if (verdict.verdict === "PASS" && expected.importable
            && (!checkpoints[index] || !proofAccounts(query).matches(parsed.statement.clientCode, checkpoints[index]))) {
            phaseB.drops.push({ drop: index + 1, outcome: result.outcome, verdict: "FAIL", field: "checkpoint" });
          } else phaseB.drops.push(verdict);
        }
        code = "comparison";
        const real = proofAccounts(query);
        const located = accounts.map(({ clientCode }) => real.locate(clientCode)?.id);
        const count = query("SELECT COUNT(*) AS n FROM activities")[0].n;
        const accountsMatch = real.count === accounts.length && located.every(Boolean) && new Set(located).size === accounts.length;
        const checkpointsMatch = accountsMatch && accounts.every(({ clientCode, checkpoint }) => real.matches(clientCode, checkpoint));
        const countMatches = count === baseline + accounts.reduce((n, a) => n + a.activities.length, 0);
        phaseB.comparisons.push({ section: "profile", count, verdict: checkpointsMatch && countMatches ? "PASS" : "FAIL",
          ...(!accountsMatch ? { field: "accounts" } : !checkpointsMatch ? { field: "checkpoint" } : !countMatches ? { field: "activities" } : {}) });
        for (const [index, expected] of accounts.entries()) {
          signal.throwIfAborted();
          const id = located[index];
          if (!id) continue;
          const { drop, fifo, activities } = expected;
          const holdings = await request("GET", `/holdings?accountId=${encodeURIComponent(id)}`);
          const want = { fifo, activities, sourceRecordIds: activities.map((a) => a.sourceRecordId), holdings: expected.holdings };
          phaseB.comparisons.push(...compare(storedFor(query, id, true), holdings, want, seeded, symbols, fakeSymbols).map((c) => ({ drop, ...c })));
        }
      }, {
        symbols: Object.values(symbols),
        isins: new Set(Object.keys(symbols)),
        consoleSources: process.env.PMS_PROOF_DEBUG_CONSOLE === "1",
        onCleanupFailure: () => { phaseB.cleanup = "failed"; },
        onConsole: async (lines) => {
          try {
            phaseB.consoleMatches = await scan(work, lines, input);
          } catch {
            throw new Error("console-output");
          }
        },
      });
      signal.throwIfAborted();
      phaseB.verdict = phaseBPasses(phaseB, drops.length, accounts.length) ? "PASS" : "FAIL";
    }
  } catch (error) {
    const phase = code === "input" || code === "output" ? results.phaseA : phaseB;
    phase.verdict = "FAIL";
    phase.code = ["empty-drop", "unclean-drop", "interrupted", "network", "network-route", "docker-platform", "image", "container-isolation", "authentication", "server-identity", "browser-binary", "browser-close", "console-capture", "console-output", "recovery-record", "cleanup", "http"]
      .find((fixed) => error?.message === fixed) ?? code;
    if (phase === results.phaseA) output(JSON.stringify(phase));
  } finally {
    if (runner && !runner.cleanup()) {
      phaseB.verdict = "FAIL";
      phaseB.cleanup = "failed";
      phaseB.code ??= "cleanup";
    }
    // Playwright allows 30 seconds for graceful browser shutdown before killing it.
    if (scratch && ((runner?.browserStopped && !await runner.browserStopped(35_000)) || !await remove(scratch))) {
      phaseB.verdict = "FAIL";
      phaseB.cleanup = "failed";
      phaseB.scratch = "retained";
      phaseB.code ??= "scratch-cleanup";
    }
    if (signal.aborted && results.phaseA.verdict === "PASS" && !phaseB.code) {
      phaseB.verdict = "FAIL";
      phaseB.code = "interrupted";
    }
    output(JSON.stringify(phaseB));
    try {
      if (work) await write(join(work, "results.json"), JSON.stringify(results, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    } catch {
      stderr('{"verdict":"FAIL","code":"output"}');
      outputOk = false;
    }
    if (work) output(work);
    for (const event of watched) signals.off(event, interrupt);
  }
  return proofExit(results.phaseA.verdict, phaseB.verdict, outputOk, offline);
}

if (import.meta.main) process.exitCode = await runProof(readFileSync(0, "utf8"));
