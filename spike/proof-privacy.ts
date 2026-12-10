import { writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { isIsin, normaliseName, type DropText, type Statement } from "../src/wealthspectrum/index.ts";
import { canonicalConsoleNumber, consoleNumberTokens, isConsoleNumber } from "./console-numbers.ts";

export interface ConsoleEntry {
  source: "add-on-frame" | "host-page";
  level: string;
  text: string;
  args?: string[];
  details?: string;
}

interface ConsoleDrop {
  names: readonly string[];
  texts: readonly DropText[];
  buffers: readonly { name: string; buffer: Buffer }[];
  parsed: { statement?: Pick<Statement, "clientCode" | "isinByName"> & Partial<Pick<Statement, "trades" | "ledger" | "openLots" | "realised">> };
}

interface Match {
  value: string;
  kind: "name" | "isin" | "client-code" | "decimal-cell" | "file-name" | "other-cell";
  drop: number;
  file: number;
  row?: number;
}

const token = /^[\p{L}\p{N}]+$/u;

function cellKind(value: string, statement: ConsoleDrop["parsed"]["statement"]): Match["kind"] {
  if (value === statement?.clientCode || /^Account : \S+ +\S/.test(value)) return "client-code";
  if (isIsin(value)) return "isin";
  const suffix = /-([A-Z]{2}[A-Z0-9]{9}[0-9])$/.exec(value);
  if (suffix && isIsin(suffix[1])) return "name";
  if (statement?.isinByName.has(normaliseName(value))) return "name";
  return isConsoleNumber(value) ? "decimal-cell" : "other-cell";
}

/** Counts matching messages. With the opt-in, the diagnostic holds private values for local diagnosis only. */
export async function reportConsoleMatches(work: string, lines: readonly ConsoleEntry[], drops: readonly ConsoleDrop[]): Promise<number> {
  const debug = process.env.PMS_PROOF_DEBUG_CONSOLE === "1";
  if (!debug && !lines.length) return 0;
  const cells = new Map<string, Match[] | undefined>();
  const tokens = new Map<string, Match[] | undefined>();
  const numbers = new Map<string, Match[] | undefined>();
  function index(value: string, file: number, drop: number, statement?: ConsoleDrop["parsed"]["statement"], row?: number, kindHint?: Match["kind"]) {
    if (!value) return;
    const numeric = row !== undefined && !kindHint && isConsoleNumber(value)
      && value !== statement?.clientCode && !statement?.isinByName.has(value);
    const entries = numeric ? numbers : row !== undefined && value.length < 4 && token.test(value) ? tokens : cells;
    const key = numeric ? canonicalConsoleNumber(value) : value;
    if (!debug) {
      entries.set(key, undefined);
      return;
    }
    const kind = kindHint ?? (row === undefined ? "file-name" : cellKind(value, statement));
    const match = { value, kind, drop, file, ...(row === undefined ? {} : { row }) };
    const previous = entries.get(key);
    // The first location per value and kind is sufficient even when a cell repeats on every row.
    if (!previous) entries.set(key, [match]);
    else if (!previous.some((m) => m.kind === kind)) previous.push(match);
  }
  for (const [i, { names, texts, buffers, parsed }] of drops.entries()) {
    const drop = i + 1;
    const fileName = (name: string, j: number) => {
      index(name, j + 1, drop);
      const extension = extname(name);
      if (extension) index(name.slice(0, -extension.length), j + 1, drop);
    };
    const statement = parsed.statement;
    for (const item of [...(statement?.trades ?? []), ...(statement?.ledger ?? []), ...(statement?.openLots ?? []), ...(statement?.realised ?? [])]) {
      if (item.name) index(item.name, item.source.file, drop, statement, item.source.record, "name");
      if ("isin" in item) index(item.isin, item.source.file, drop, statement, item.source.record, "isin");
    }
    names.forEach(fileName);
    buffers.forEach(({ name }, j) => fileName(name, j));
    for (const [j, input] of texts.entries()) {
      const text = typeof input === "string" ? input : input.refused === "invalid-utf8" ? buffers[j].buffer.toString("utf8") : "";
      let row = 1;
      // Match the previous scanner's cells, including malformed CSV. Quoted newlines stay in their record.
      for (const [cell] of text.matchAll(/"(?:[^"]|"")*"|[^",\r\n]+|\r\n|[\r\n]/g)) {
        if (cell === "\n" || cell === "\r" || cell === "\r\n") {
          row++;
          continue;
        }
        const value = (cell.startsWith('"') ? cell.slice(1, -1).replace(/""/g, '"') : cell).trim();
        const file = j + 1;
        index(value, file, drop, parsed.statement, row);
        const caption = /^Account : (\S+) +(.+)$/.exec(value);
        if (caption) {
          index(caption[1], file, drop, parsed.statement, row, "client-code");
          index(caption[2], file, drop, parsed.statement, row, "other-cell");
        }
        for (const [isin] of value.matchAll(/(?<![A-Z0-9])[A-Z]{2}[A-Z0-9]{9}[0-9](?![A-Z0-9])/g)) {
          if (isIsin(isin)) index(isin, file, drop, parsed.statement, row, "isin");
        }
        const security = normaliseName(value.replace(/-[A-Z]{2}[A-Z0-9]{9}[0-9]$/, ""));
        if (security !== value && (parsed.statement?.isinByName.has(security) || cellKind(value, parsed.statement) === "name")) {
          index(security, file, drop, parsed.statement, row, "name");
        }
      }
    }
  }

  const substrings = [...cells.keys()];
  const diagnostic = [];
  let count = 0;
  for (const line of lines) {
    const texts = [line.text, ...(line.args ?? []), ...(line.details ? [line.details] : [])];
    const tokensInLine = new Set(texts.flatMap((text) => text.match(/[\p{L}\p{N}]+/gu) ?? []));
    const numbersInLine = numbers.size ? texts.flatMap(consoleNumberTokens) : [];
    const contains = (value: string) => texts.some((text) => text.includes(value));
    if (debug) {
      const matches = [];
      for (const actual of tokensInLine) matches.push(...(tokens.get(actual) ?? []));
      for (const [value, positions] of cells) if (contains(value)) matches.push(...positions!);
      for (const actual of new Set(numbersInLine)) matches.push(...(numbers.get(actual) ?? []));
      if (matches.length) diagnostic.push({ ...line, matches });
    } else if (numbersInLine.some((value) => numbers.has(value))
      || [...tokensInLine].some((word) => tokens.has(word)) || substrings.some((value) => contains(value))) {
      count++;
    }
  }
  if (!debug) return count;
  await writeFile(join(work, "console-matches.json"), JSON.stringify(diagnostic, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  return diagnostic.length;
}
