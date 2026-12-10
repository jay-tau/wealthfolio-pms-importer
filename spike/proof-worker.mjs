import { isDeepStrictEqual } from "node:util";
import { ADDON_ID, accountKey, parseRecord } from "../src/core/index.ts";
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

export async function runProof(directory, {
  offline = process.env.PMS_PROOF_OFFLINE_ONLY === "1",
  offlineRun = offlineProof, makeRunner = realhost, drive = driveDrop, compare = comparePortfolio,
  scan = reportConsoleMatches, remove = removeScratch, write = writeFile,
  output = console.log, stderr = console.error,
} = {}) {
  let work;
  let scratch;
  let runner;
  let code = "output";
  let outputOk = true;
  const results = { phaseA: { verdict: "FAIL", drops: [] }, phaseB: { verdict: "NOT RUN", drops: [], comparisons: [], consoleMatches: null } };
  const { phaseB } = results;
  try {
    work = await mkdtemp("/var/tmp/pms-proof-");
    await chmod(work, 0o700);
    code = "input";
    if (!directory) throw new Error(code);
    const { drops, input, symbols, fakeSymbols, accounts, checkpoints } = await offlineRun(directory);
    results.phaseA = { verdict: phaseAPasses(drops) ? "PASS" : "FAIL", drops };
    output(JSON.stringify(results.phaseA));
    if (results.phaseA.verdict === "PASS" && !offline) {
      output("Phase B: START");
      code = "port";
      const port = parsePort(process.env.PMS_SPIKE_PORT ?? "18088");
      code = "setup";
      scratch = await mkdtemp("/var/tmp/pms-proof-build-");
      runner = await makeRunner(work, { privateRun: true, scratch, port });
      code = "build";
      const zip = await runner.zipOf("src/addon.tsx", "addon");
      code = "server";
      await runner.withServer("ui", zip, async ({ request, query, capture, addonFrame, seeded }) => {
        const activityCounts = async () => {
          await capture();
          return Object.fromEntries(query("SELECT activity_type AS kind, COUNT(*) AS n FROM activities GROUP BY activity_type").map(({ kind, n }) => [kind, n]));
        };
        code = "page";
        const frame = await addonFrame('input[type="file"]');
        let previous = await activityCounts();
        const baseline = Object.values(previous).reduce((a, n) => a + n, 0);
        for (const [index, { buffers }] of input.entries()) {
          const expected = drops[index];
          let result;
          try {
            result = await drive(frame, buffers, symbols, { pressImport: expected.importable });
          } catch {
            phaseB.drops.push({ drop: index + 1, outcome: "failed", verdict: "FAIL", field: "driver" });
            continue;
          }
          const current = await activityCounts();
          const delta = Object.fromEntries([...new Set([...Object.keys(previous), ...Object.keys(current)])]
            .map((kind) => [kind, (current[kind] ?? 0) - (previous[kind] ?? 0)]).filter(([, n]) => n));
          const verdict = compareDrop(expected, result, delta);
          if (verdict.verdict === "PASS" && expected.importable) {
            const account = query("SELECT id FROM accounts WHERE name = 'PMS'")[0]?.id;
            const raw = account && query("SELECT value FROM addon_storage WHERE addon_id = ? AND key = ?", ADDON_ID, accountKey(account))[0]?.value;
            const record = raw && parseRecord(raw);
            const checkpoint = record && { to: record.to, timezone: record.timezone, intervalDates: record.intervalDates, batch: Boolean(record.batch) };
            if (!checkpoint || !isDeepStrictEqual(checkpoint, checkpoints[index])) {
              phaseB.drops.push({ drop: index + 1, outcome: result.outcome, verdict: "FAIL", field: "checkpoint" });
            } else phaseB.drops.push(verdict);
          } else phaseB.drops.push(verdict);
          previous = current;
        }
        code = "comparison";
        const realAccounts = query("SELECT id FROM accounts WHERE name = 'PMS' ORDER BY rowid");
        const count = query("SELECT COUNT(*) AS n FROM activities")[0].n;
        const accountsMatch = realAccounts.length === accounts.length;
        const countMatches = count === baseline + accounts.reduce((n, a) => n + a.activities.length, 0);
        phaseB.comparisons.push({ section: "profile", count, verdict: accountsMatch && countMatches ? "PASS" : "FAIL",
          ...(!accountsMatch ? { field: "accounts" } : !countMatches ? { field: "activities" } : {}) });
        for (const [index, { id }] of realAccounts.entries()) {
          const expected = accounts[index];
          if (!expected) break;
          const { drop, fifo, activities } = expected;
          const holdings = await request("GET", `/holdings?accountId=${encodeURIComponent(id)}`);
          const want = { fifo, activities, sourceRecordIds: activities.map((a) => a.sourceRecordId), holdings: expected.holdings };
          phaseB.comparisons.push(...compare(storedFor(query, id, true), holdings, want, seeded, symbols, fakeSymbols).map((c) => ({ drop, ...c })));
        }
      }, {
        symbols: Object.values(symbols),
        isins: new Set(Object.keys(symbols)),
        consoleSources: process.env.PMS_PROOF_DEBUG_CONSOLE === "1",
        onConsole: async (lines) => {
          try {
            phaseB.consoleMatches = await scan(work, lines, input);
          } catch {
            code = "console-output";
            throw new Error(code);
          }
        },
      });
      phaseB.verdict = phaseBPasses(phaseB, drops.length, accounts.length) ? "PASS" : "FAIL";
    }
  } catch (error) {
    const phase = code === "input" || code === "output" ? results.phaseA : phaseB;
    phase.verdict = "FAIL";
    phase.code = ["network", "network-route", "docker-platform", "image", "container-isolation", "server-identity", "browser-close", "console-capture", "cleanup", "http"]
      .find((fixed) => error?.message === fixed) ?? code;
    if (phase === results.phaseA) output(JSON.stringify(phase));
  } finally {
    if (runner && !runner.cleanup()) {
      phaseB.verdict = "FAIL";
      phaseB.code = "cleanup";
    }
    if (scratch && !await remove(scratch)) {
      phaseB.verdict = "FAIL";
      phaseB.code = "scratch-cleanup";
    }
    output(JSON.stringify(phaseB));
    try {
      if (work) await write(join(work, "results.json"), JSON.stringify(results, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    } catch {
      stderr('{"verdict":"FAIL","code":"output"}');
      outputOk = false;
    }
    if (work) output(work);
  }
  return proofExit(results.phaseA.verdict, phaseB.verdict, outputOk, offline);
}

if (import.meta.main) process.exitCode = await runProof(readFileSync(0, "utf8"));
