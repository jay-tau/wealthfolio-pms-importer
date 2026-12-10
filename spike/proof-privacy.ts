// Keep the source strings in memory. Count each message once, even if several cells match.
export function countConsoleMatches(lines: readonly string[], texts: readonly string[], names: readonly string[]): number {
  const cells = new Set(names);
  const tokens = new Set<string>();
  for (const text of texts) {
    for (const [cell] of text.matchAll(/"(?:[^"]|"")*"|[^",\r\n]+/g)) {
      const value = (cell.startsWith('"') ? cell.slice(1, -1).replace(/""/g, '"') : cell).trim();
      if (value.length < 4 && /^[\p{L}\p{N}]+$/u.test(value)) tokens.add(value);
      else if (value) cells.add(value);
    }
  }
  const substrings = [...cells];
  return lines.filter((line) => line.match(/[\p{L}\p{N}]+/gu)?.some((token) => tokens.has(token))
    || substrings.some((value) => line.includes(value))).length;
}
