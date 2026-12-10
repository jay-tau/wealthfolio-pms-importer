import { Decimal } from "../src/wealthspectrum/decimal.ts";

const digits = String.raw`(?:\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:,\d{3})+|\d+)`;
const number = String.raw`[+-]?(?:${digits}(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?`;
const wholeNumber = new RegExp(`^${number}$`);
export const isConsoleNumber = (value: string): boolean => wholeNumber.test(value);

export function canonicalConsoleNumber(value: string): string {
  const plain = value.replace(/,/g, "").replace(/^\+/, "").replace(/^(-?)\./, "$10.");
  // Inputs outside the add-on's decimal grammar can still match their literal token.
  return Decimal.tryParse(plain)?.toString() ?? plain;
}

export function consoleNumberTokens(text: string): string[] {
  const tokens: string[] = [];
  const pattern = new RegExp(`${number}(?:\\.\\d+)*`, "g");
  for (const { 0: value, index } of text.matchAll(pattern)) {
    const end = index + value.length;
    if (value.length < 4 || /[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0, index - 2), index))
      || /^[\p{L}\p{N}_]/u.test(text.slice(end, end + 2))) continue;
    tokens.push(canonicalConsoleNumber(value));
  }
  return tokens;
}
