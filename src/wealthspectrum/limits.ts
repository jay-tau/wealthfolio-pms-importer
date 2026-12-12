// The input budget: what the parser refuses before reading a file's content, so a mistaken drop (a
// large unrelated file, or a folder's worth of files) can't tie the add-on up. Documented in
// docs/wealthspectrum-layouts.md ("Limits"). The checks are linear scans that stop as soon as a limit
// is passed; the problems name only the file's position.

import { type Problem, problem } from "./problems.ts";

export const LIMITS = {
  /** Files in one drop. */
  files: 12,
  /** Listed and incoming files combined, before deduplication or replacement. */
  listedFiles: 24,
  /** UTF-8 bytes in one file: 5 MiB. */
  bytes: 5 * 1024 * 1024,
  /** CSV records in one file (a quoted multi-line field is one record). */
  records: 20_000,
  /** Fields in one record: the widest report, Capital Gain/Loss, has 26. */
  fields: 64,
  /** Digits before a number's decimal point (grouping commas and sign aside): up to
   * 999,999,999,999,999.99, far beyond any amount in these reports. */
  integerDigits: 15,
} as const;

/** True when the number text has more than `max` digits before its decimal point (or end). Stops
 * once past it, and looks at nothing else: it runs before the text is matched or converted. */
export function moreIntegerDigitsThan(text: string, max: number): boolean {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x2e) break; // "."
    if (c >= 0x30 && c <= 0x39 && ++n > max) return true;
  }
  return false;
}

/** True when the text's UTF-8 encoding is longer than `max` bytes. Stops once past it. */
export function moreBytesThan(text: string, max: number): boolean {
  // UTF-8 never takes fewer bytes than UTF-16 code units, so a long enough string is over at once.
  if (text.length > max) return true;
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4; // a surrogate pair: one code point
        i++;
      } else n += 3;
    } else n += 3;
    if (n > max) return true;
  }
  return false;
}

/** True when the text has more than `max` CSV records, counted as readCsv reads them: a record ends
 * at a line feed outside quotes, and a final line feed doesn't start another. Stops once past it. */
export function moreRecordsThan(text: string, max: number): boolean {
  let n = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) quoted = !quoted; // "" inside a quoted field toggles twice
    else if (c === 0x0a && !quoted && ++n > max) return true;
  }
  if (text.length > 0 && text[text.length - 1] !== "\n") n++;
  return n > max;
}

/** The file's budget problem, if any: size first, then records. */
export function limitProblem(text: string, file: number): Problem | undefined {
  if (moreBytesThan(text, LIMITS.bytes)) return problem("file-too-large", { file });
  if (moreRecordsThan(text, LIMITS.records)) return problem("too-many-records", { file });
  return undefined;
}
