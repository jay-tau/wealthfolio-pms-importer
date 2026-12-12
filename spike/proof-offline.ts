import { createHash } from "node:crypto";
import { readReport, sniffKind } from "../src/wealthspectrum/detect.ts";
import { setImmediate as nextTurn } from "node:timers/promises";
import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { accountKey, intervalKey, parseRecord, fifoReplay, problemReport, replaySet, type ActivityRow, type CheckReport } from "../src/core/index.ts";
import { evaluateDrop, importDrop, normaliseActivities, periodGateReport, readListings, toCoreListings, tradedIsins, type Evaluation } from "../src/host/index.ts";
import { readDrop, type Drop, type DropText, type ReportKind } from "../src/wealthspectrum/index.ts";
import { LIMITS, limitProblem } from "../src/wealthspectrum/limits.ts";
import { answerFirstRun, TZ, world } from "../tests/support/host-world.ts";
import { summary } from "../src/components/check-screen/view.ts";
import { TEXT } from "../src/components/check-screen/texts.ts";
import { checkpointOf } from "./proof-accounts.ts";

const sorted = <T extends { name: string }>(items: T[]) => items.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function readCsv(path: string, signal?: AbortSignal) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("input-file");
    if (stat.size > LIMITS.bytes) {
      const hash = createHash("sha256");
      for await (const chunk of file.createReadStream({ autoClose: false, ...(signal ? { signal } : {}) })) hash.update(chunk);
      return { buffer: Buffer.alloc(LIMITS.bytes + 1), digest: hash.digest("hex") };
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buffer, length, buffer.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > stat.size) throw new Error("input-changed");
    const content = buffer.subarray(0, length);
    return { buffer: content, digest: createHash("sha256").update(content).digest("hex") };
  } finally {
    await file.close();
  }
}

function decode(buffer: Buffer): DropText {
  if (buffer.length > LIMITS.bytes) return { refused: "file-too-large" };
  try {
    return decoder.decode(buffer);
  } catch {
    return { refused: "invalid-utf8" };
  }
}

function dropReport(drop: number, fileCount: number, parsed: Drop, report: CheckReport, evaluation?: Evaluation) {
  const reports: Partial<Record<ReportKind, number>> = {};
  for (const { kind } of parsed.files) if (kind) reports[kind] = (reports[kind] ?? 0) + 1;
  const activities: Partial<Record<ActivityRow["activityType"], number>> = {};
  const analysis = evaluation?.analysis;
  if (analysis) {
    for (const index of analysis.toSend) {
      const kind = analysis.plan[index].row.activityType;
      activities[kind] = (activities[kind] ?? 0) + 1;
    }
  }
  return {
    drop,
    fileCount,
    parser: {
      reports,
      refusals: parsed.problems.map(({ code, file, record, column }) => ({ code, file, row: record, column })),
    },
    checks: report.checks.map(({ check, status, findings }) => ({
      check,
      status: status === "pass" || status === "fail" ? status : "not-checked",
      refusals: findings.map(({ code }) => code),
    })),
    refusals: report.other.map(({ code }) => code),
    hostRefusals: evaluation?.blockers.map(({ code }) => code) ?? [],
    activities,
    importable: evaluation?.importable === true,
  };
}

// Offline and UI use the same bytes, order, input budgets and clock date.
export async function offlineProof(directory: string, now = Date.now(), signal?: AbortSignal) {
  signal?.throwIfAborted();
  const root = await realpath(directory);
  const dirs = sorted((await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()));
  const input = [];
  for (const dir of dirs) {
    signal?.throwIfAborted();
    const path = join(root, dir.name);
    if (await realpath(path) !== path) throw new Error("input-directory");
    const files = sorted((await readdir(path, { withFileTypes: true })).filter((e) => e.isFile() && /\.csv$/i.test(e.name)));
    if (!files.length) throw new Error("empty-drop");
    if (files.length > LIMITS.files) throw new Error("unclean-drop");
    const digests = new Set<string>();
    const kinds = new Set<ReportKind>();
    const texts: DropText[] = [];
    const buffers = [];
    for (const [index, file] of files.entries()) {
      signal?.throwIfAborted();
      const { buffer, digest } = await readCsv(join(path, file.name), signal);
      const text = decode(buffer);
      const kind = typeof text === "string" && !limitProblem(text, 1)
        ? readReport(text, 1).kind ?? sniffKind(text, 1)
        : undefined;
      if (digests.has(digest) || (kind !== undefined && kinds.has(kind))) throw new Error("unclean-drop");
      digests.add(digest);
      if (kind !== undefined) kinds.add(kind);
      texts.push(text);
      buffers.push({ name: `file-${index + 1}.csv`, mimeType: "text/csv", buffer });
    }
    signal?.throwIfAborted();
    const parsed = readDrop(texts);
    input.push({ fileCount: files.length, buffers, texts, names: files.map((f) => f.name), parsed });
  }
  const isins = [...new Set(input.flatMap(({ parsed }) => parsed.statement ? tradedIsins(parsed.statement) : []))].sort();
  const symbols = Object.fromEntries(isins.map((isin, i) => [isin, `PROOF${String(i + 1).padStart(2, "0")}`]));
  const w = world();
  w.clock.advance(now - w.clock.now());
  w.host.tickers = [];
  w.host.build = "web";
  const fakeSymbols = Object.fromEntries(Object.values(symbols).map((symbol) => [
    w.host.addAsset({ symbol, name: `MADE-UP ${symbol}`, quoteMode: "MARKET" }).id, symbol,
  ]));
  const drops = [];
  const checkpoints: (ReturnType<typeof checkpointOf> | undefined)[] = [];
  const periods = [];
  const accountDrops = new Map<string, { clientCode: string; drop: number; last: number }>();
  const checkpoint = async () => {
    if (signal) {
      await nextTurn();
      signal.throwIfAborted();
    }
  };
  for (const [i, { fileCount, parsed }] of input.entries()) {
    await checkpoint();
    const drop = i + 1;
    const statement = parsed.statement;
    const early = statement ? periodGateReport(statement) : problemReport(parsed.problems);
    if (early || !statement) {
      periods.push(null);
      checkpoints.push(undefined);
      drops.push({ ...dropReport(drop, fileCount, parsed, early!), outcome: "refused" });
      continue;
    }
    const account = await answerFirstRun(w, statement, symbols);
    const first = accountDrops.get(account)?.drop ?? drop;
    accountDrops.set(account, { clientCode: statement.clientCode, drop: first, last: i });
    signal?.throwIfAborted();
    const evaluation = await evaluateDrop(w.deps, account, statement);
    signal?.throwIfAborted();
    const shown = summary(evaluation);
    periods.push(shown ? TEXT.period(shown.period.from, shown.period.to) : null);
    const report = dropReport(drop, fileCount, parsed, evaluation.report, evaluation);
    const result = evaluation.importable ? await importDrop(w.deps, evaluation) : undefined;
    const raw = w.host.storage.get(accountKey(account));
    const record = raw ? parseRecord(raw) : undefined;
    checkpoints.push(record && checkpointOf(record, (date) => w.host.storage.get(intervalKey(account, record.generation, date))));
    drops.push({ ...report, outcome: result?.kind ?? "refused", ...(result?.kind === "failed" ? { error: result.error.code } : {}) });
  }

  signal?.throwIfAborted();
  const listings = toCoreListings(await readListings(w.host, isins));
  const accounts = await Promise.all([...accountDrops].map(async ([id, { clientCode, drop, last }]) => {
    const activities = w.host.addonRows(id);
    const { activities: stored } = normaliseActivities(await w.host.listActivities(id), id, TZ);
    const end = "2100-01-01";
    const fifo = fifoReplay(replaySet([], { activities: [], trades: [], dayCounts: {}, timezone: TZ, problems: [] }, stored, end, end, listings));
    return { drop, clientCode, checkpoint: checkpoints[last], activities, fifo, holdings: await w.host.holdings(id) };
  }));
  await checkpoint();
  return { drops, input, symbols, fakeSymbols, accounts, checkpoints, periods };
}
