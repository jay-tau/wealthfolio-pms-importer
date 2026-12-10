/** Numeric cells may include a sign, comma grouping, decimal point or exponent. */
export const isConsoleNumber = (value: string): boolean => /^[+-]?(?:\d+(?:,\d+)*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value);

export function consoleNumberTokens(text: string): string[] {
  const tokens: string[] = [];
  // Consume a whole numeric run before testing it, including version or exponent suffixes.
  for (const { 0: value, index } of text.matchAll(/[+-]?(?:\d+|\.\d+)(?:[.,]\d+)*(?:[eE][+-]?\d+)?/g)) {
    const end = index + value.length;
    if (value.length < 4 || /[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0, index - 2), index))
      || /^[\p{L}\p{N}_]/u.test(text.slice(end, end + 2))) continue;
    tokens.push(value);
  }
  return tokens;
}
