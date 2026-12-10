import { canonicalConsoleNumber, consoleNumberTokens, isConsoleNumber } from "../../spike/console-numbers.ts";

function* fixtureCells(texts) {
  for (const text of texts) {
    for (const [cell] of text.matchAll(/"(?:[^"]|"")*"|[^",\r\n]+/g)) {
      yield (cell.startsWith('"') ? cell.slice(1, -1).replaceAll('""', '"') : cell).trim();
    }
  }
}

const isFixtureText = (cell) => cell.length >= 6 && /EXAMPLE|^IN[EF]000[A-Z0-9]{5}\d$|^ZZ\d{4}$/.test(cell);

/** Values and file names checked by the browser fixture invariants. */
export function forbiddenFixtureValues(texts, names) {
  const out = new Set(names);
  for (const cell of fixtureCells(texts)) {
    if (isFixtureText(cell) || (/^-?\d[\d,]*\.\d+$/.test(cell) && Number(cell.replace(/,/g, "")) !== 0)) out.add(cell);
  }
  return out;
}

/** Matches console messages using the same numeric tokens as the private proof. */
export function fixtureConsoleMatcher(texts, names) {
  const textValues = new Set(names);
  const numbers = new Set();
  for (const cell of fixtureCells(texts)) {
    if (isFixtureText(cell)) textValues.add(cell);
    else if (isConsoleNumber(cell)) numbers.add(canonicalConsoleNumber(cell));
  }
  const substrings = [...textValues];
  return (line) => substrings.some((value) => line.includes(value)) || consoleNumberTokens(line).some((value) => numbers.has(value));
}


export function fixtureConsoleVerdict(lines, forbidden, incomplete) {
  const leaked = lines.filter(({ text }) => forbidden.some((value) => text.includes(value))).length;
  return { leaked, verdict: leaked || incomplete ? "FAIL" : "PASS" };
}
