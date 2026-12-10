const digits = String.raw`(?:\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:,\d{3})+|\d+)`;
const number = String.raw`[+-]?(?:${digits}(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?`;
const wholeNumber = new RegExp(`^${number}$`);
export const isConsoleNumber = (value: string): boolean => wholeNumber.test(value);

export function canonicalConsoleNumber(value: string): string {
  const plain = value.replace(/,/g, "");
  const parts = /^([+-]?)(\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(plain);
  if (!parts) return plain;
  const [, sign, whole, fraction = "", exponent = "0"] = parts;
  const significant = (whole + fraction).replace(/^0+/, "");
  if (!significant) return "0";
  const coefficient = significant.replace(/0+$/, "");
  // Keep an exact coefficient and power instead of expanding exponents or rounding through Number.
  const shift = significant.length - coefficient.length - fraction.length;
  const power = BigInt(exponent) + BigInt(shift);
  return `${sign === "-" ? "-" : ""}${coefficient}e${power}`;
}

export function consoleNumberTokens(text: string): string[] {
  const tokens: string[] = [];
  // The right boundary must participate in backtracking when a comma separates array entries.
  const pattern = new RegExp(String.raw`(?<![\p{L}\p{N}_.+\-])${number}(?:\.\d+)*(?![\p{L}\p{N}_]|\.\d)`, "gu");
  for (const [value] of text.matchAll(pattern)) {
    if (value.length >= 4) tokens.push(canonicalConsoleNumber(value));
  }
  return tokens;
}
