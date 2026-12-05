// CSV reading and cell helpers shared by the report parsers. Records keep their 1-based record and
// line numbers; cells are plain strings that the parsers read once and drop.

import { Decimal } from "./decimal.ts";
import { LIMITS, moreIntegerDigitsThan } from "./limits.ts";
import { type Problem, type ProblemCode, type ReportKind, problem } from "./problems.ts";
import type { LocalDate, Source } from "./types.ts";

export interface Rec {
  cells: string[];
  /** 1-based record number. */
  record: number;
  /** 1-based physical line the record starts on. */
  line: number;
}

/** Test hooks, so tests can prove a refused file was never read: `onRead` is told the file position
 * each time readCsv reads a whole file, `onRecord` the file position and record number each time
 * csvRecords starts reading a record, and `onField` each time it starts decoding a field. Not
 * exported from index.ts. */
export const csvReads: {
  onRead?: (file: number) => void;
  onRecord?: (file: number, record: number) => void;
  onField?: (file: number, record: number) => void;
} = {};

/**
 * RFC 4180 reading: `"` quoting, `""` for a quote inside a quoted field, LF record ends. A final
 * line feed doesn't start another record. A BOM or CR is refused (the portal writes neither), and so
 * is broken quoting. Problems carry only the file position.
 */
export function readCsv(text: string, file: number): { records: Rec[]; problems: Problem[] } {
  csvReads.onRead?.(file);
  // A CR anywhere is an encoding problem, whatever else the file has.
  if (text.startsWith("\uFEFF") || text.includes("\r")) return { records: [], problems: [problem("encoding", { file })] };
  const records: Rec[] = [];
  const it = csvRecords(text, file);
  for (let r = it.next(); ; r = it.next()) {
    if (r.done) return r.value ? { records: [], problems: [r.value] } : { records, problems: [] };
    records.push(r.value);
  }
}

/**
 * The records of a CSV text one at a time, as readCsv reads them, consuming only as much text as the
 * records taken so far: a caller can stop after a prefix (sniffKind). A BOM, or a CR within the text
 * consumed, ends it with an encoding problem; broken quoting with not-csv; a record's 65th field
 * (LIMITS.fields), as soon as the comma before it is read, with too-many-fields.
 */
export function* csvRecords(text: string, file: number): Generator<Rec, Problem | undefined> {
  if (text.startsWith("\uFEFF")) return problem("encoding", { file });
  let cells: string[] = [];
  let record = 1;
  let line = 1;
  let start = 1;
  let i = 0;
  const broken = () => problem("not-csv", { file, record, line: start });
  while (i < text.length) {
    if (cells.length === 0) csvReads.onRecord?.(file, record);
    csvReads.onField?.(file, record);
    let value = "";
    if (text[i] === '"') {
      i++;
      for (;;) {
        if (i >= text.length) return broken();
        const c = text[i];
        if (c === "\r") return problem("encoding", { file });
        if (c === '"') {
          if (text[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (c === "\n") line++;
        value += c;
        i++;
      }
      if (text[i] === "\r") return problem("encoding", { file });
      if (i < text.length && text[i] !== "," && text[i] !== "\n") return broken();
    } else {
      while (i < text.length && text[i] !== "," && text[i] !== "\n") {
        if (text[i] === "\r") return problem("encoding", { file });
        if (text[i] === '"') return broken();
        value += text[i++];
      }
    }
    cells.push(value);
    if (text[i] === ",") {
      // Another field starts: refused before any of it is decoded if the record already has the
      // most allowed.
      if (cells.length >= LIMITS.fields) return problem("too-many-fields", { file, record, line: start });
      i++;
      if (i < text.length) continue;
      csvReads.onField?.(file, record);
      cells.push(""); // a final comma: an empty last field
    }
    yield { cells, record: record++, line: start };
    cells = [];
    i++; // past the LF (or the end)
    line++;
    start = line;
  }
  return undefined;
}

/** Western grouping with no leading zeros: "0.00", "12.50", "1,234.00"; never "00.00" or "0,123.00". */
const NUMBER = /^-?(?:0|[1-9]\d{0,2}(?:,\d{3})*)(?:\.(\d+))?$/;
const DATE = /^(\d\d)\/(\d\d)\/(\d{4})$/;

/** "16/11/2026" → "2026-11-16", or undefined if it isn't a real calendar date. */
export function parseDate(text: string): LocalDate | undefined {
  const m = DATE.exec(text);
  if (!m) return undefined;
  const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1) return undefined;
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (d > days) return undefined;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/** A printed number: western comma groups, leading "-", `dp` decimals (exact or a [min, max] range),
 * at most 15 digits before the decimal point (LIMITS.integerDigits). */
export function parseNumber(text: string, dp: number | readonly [number, number]): Decimal | undefined {
  // Bounded before anything else: a long digit string is never matched or converted to a BigInt.
  if (moreIntegerDigitsThan(text, LIMITS.integerDigits)) return undefined;
  const m = NUMBER.exec(text);
  if (!m) return undefined;
  const n = (m[1] ?? "").length;
  const [lo, hi] = typeof dp === "number" ? [dp, dp] : dp;
  if (n < lo || n > hi) return undefined;
  return Decimal.parse(text.replace(/,/g, ""));
}

/** Name normalisation (spec §2.1): trim, collapse whitespace runs to one space, ASCII upper-case. */
export function normaliseName(name: string): string {
  return name.trim().replace(/\s+/g, " ").replace(/[a-z]/g, (c) => c.toUpperCase());
}

export const ISIN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

/** An ISIN (ISO 6166): the shape above and a valid check digit, the Luhn digit of the first 11
 * characters with letters read as numbers (A = 10 … Z = 35). */
export function isIsin(v: string): boolean {
  if (!ISIN.test(v)) return false;
  const digits = [...v.slice(0, 11)].map((c) => parseInt(c, 36).toString()).join("");
  let total = 0;
  [...digits].reverse().forEach((c, i) => {
    const n = Number(c) * (i % 2 === 0 ? 2 : 1);
    total += Math.floor(n / 10) + (n % 10);
  });
  return (10 - (total % 10)) % 10 === Number(v[11]);
}

/** Per-file reading context: collects problems at record positions. */
export class FileReader {
  readonly file: number;
  readonly report: ReportKind;
  readonly problems: Problem[] = [];
  /** The report's as-of date (Open Lots, Appraisal), set as soon as its title line is read and valid,
   * whatever happens to the rest of the file: the drop compares it with `to` even when the body is
   * refused, since a wrong as-of date is often the cause. */
  asOf?: LocalDate;

  constructor(file: number, report: ReportKind) {
    this.file = file;
    this.report = report;
  }

  add(code: ProblemCode, rec?: Rec, column?: number): void {
    this.problems.push(
      problem(code, { file: this.file, report: this.report, record: rec?.record, line: rec?.line, column }),
    );
  }

  source(rec: Rec): Source {
    return { file: this.file, record: rec.record, line: rec.line };
  }

  /** Cell at a 0-based index (reported 1-based). */
  date(rec: Rec, index: number): LocalDate | undefined {
    const v = parseDate(rec.cells[index] ?? "");
    if (v === undefined) this.add("bad-date", rec, index + 1);
    return v;
  }

  num(rec: Rec, index: number, dp: number | readonly [number, number]): Decimal | undefined {
    const text = rec.cells[index] ?? "";
    if (moreIntegerDigitsThan(text, LIMITS.integerDigits)) {
      this.add("number-too-large", rec, index + 1);
      return undefined;
    }
    const v = parseNumber(text, dp);
    if (v === undefined) this.add("bad-number", rec, index + 1);
    return v;
  }

  isin(rec: Rec, index: number): string | undefined {
    const v = rec.cells[index] ?? "";
    if (!isIsin(v)) {
      this.add("bad-isin", rec, index + 1);
      return undefined;
    }
    return v;
  }

  /** The cells at these 0-based indexes must equal `value` (default empty). */
  fixed(rec: Rec, indexes: Iterable<number>, value = ""): boolean {
    for (const i of indexes) {
      if ((rec.cells[i] ?? "") !== value) {
        this.add("bad-cell", rec, i + 1);
        return false;
      }
    }
    return true;
  }

  /** Every record must have `n` fields. Returns false if any doesn't. */
  width(records: Rec[], n: number): boolean {
    let ok = true;
    for (const r of records) {
      if (r.cells.length !== n) {
        this.add("field-count", r);
        ok = false;
      }
    }
    return ok;
  }
}

/** The record's cells are exactly `text` split at its commas, cell by cell (a fixed row: a header,
 * a heading). A cell holding a comma doesn't match two cells, though the joined text would. */
export function isRow(rec: Rec | undefined, text: string): boolean {
  if (!rec) return false;
  const want = text.split(",");
  return rec.cells.length === want.length && rec.cells.every((c, i) => c === want[i]);
}

/** True when every cell after the first is empty (a label or title line). */
export function isLabel(rec: Rec | undefined): boolean {
  return !!rec && rec.cells.slice(1).every((c) => c === "");
}

export function range(from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from; i < to; i++) out.push(i);
  return out;
}

/** "Account : <code>     <caption>": the code only. The caption is never kept. */
export function captionCode(rec: Rec | undefined, spaces: "one-or-more" | "five"): string | undefined {
  if (!isLabel(rec)) return undefined;
  const re = spaces === "five" ? /^Account : (\S+) {5}\S/ : /^Account : (\S+) +\S/;
  return re.exec(rec!.cells[0])?.[1];
}
