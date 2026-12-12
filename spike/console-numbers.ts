import { Decimal } from "../src/wealthspectrum/decimal.ts";

const digits = String.raw`(?:\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:,\d{3})+|\d+)`;
const number = String.raw`[+-]?(?:${digits}(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?`;
const wholeNumber = new RegExp(`^${number}$`);
export const isConsoleNumber = (value: string): boolean => wholeNumber.test(value);

function exactNumber(value: string) {
  const plain = value.replace(/,/g, "");
  const parts = /^([+-]?)(\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(plain);
  if (!parts) return undefined;
  const [, sign, whole, fraction = "", exponent = "0"] = parts;
  const significant = (whole + fraction).replace(/^0+/, "");
  if (!significant) return { sign: "", coefficient: "0", power: 0n };
  const coefficient = significant.replace(/0+$/, "");
  // Keep an exact coefficient and power instead of expanding exponents or rounding through Number.
  const shift = significant.length - coefficient.length - fraction.length;
  const power = BigInt(exponent) + BigInt(shift);
  return { sign: sign === "-" ? "-" : "", coefficient, power };
}

export function canonicalConsoleNumber(value: string): string {
  const exact = exactNumber(value);
  if (!exact) return value.replace(/,/g, "");
  return exact.coefficient === "0" ? "0" : `${exact.sign}${exact.coefficient}e${exact.power}`;
}

function grouped(digits: string, groupSize: number): string {
  const groups = [digits.slice(-3)];
  for (let end = digits.length - 3; end > 0; end -= groupSize) {
    groups.push(digits.slice(Math.max(0, end - groupSize), end));
  }
  return groups.reverse().join(",");
}

export function printedConsoleNumbers(value: string): Set<string> {
  const raw = value.trim();
  const forms = new Set([raw]);
  const exact = exactNumber(raw);
  if (!exact) return forms;
  const { sign, coefficient, power } = exact;
  const point = BigInt(coefficient.length) + power;
  const exponent = point - 1n;
  function addVariants(form: string) {
    for (const spelling of [form, form.replace("e", "E")]) {
      forms.add(spelling);
      if (!spelling.startsWith("-") && !spelling.startsWith("+")) forms.add(`+${spelling}`);
    }
  }
  if (coefficient !== "0") {
    const mantissa = sign + coefficient[0] + (coefficient.length > 1 ? `.${coefficient.slice(1)}` : "");
    addVariants(`${mantissa}e${exponent}`);
    if (exponent >= 0n) addVariants(`${mantissa}e+${exponent}`);
  }
  if (exponent >= -324n && exponent <= 308n) {
    const js = Number(raw.replace(/,/g, ""));
    if (Number.isFinite(js)) {
      addVariants(String(js));
      // What the browser prints for the float: toFixed rounds the binary value (1.005 gives 1.00),
      // and Intl rounds to three decimals by default, or two for money.
      if (Math.abs(js) < 1e21) forms.add(js.toFixed(2));
      for (const locale of ["en-IN", "en-US"]) {
        forms.add(new Intl.NumberFormat(locale).format(js));
        forms.add(new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(js));
      }
    }
  }
  // A sign can be printed apart from the digits ("12345-98765", "(₹1,234.50)"), so a negative
  // value's unsigned forms are scanned too.
  if (sign === "-") for (const form of printedConsoleNumbers(raw.replace(/^-/, ""))) forms.add(form);
  // Huge exponents stay exact in scientific form without materializing their zero padding.
  if (point < -1_024n || point > 1_024n || coefficient.length > 2_048) return forms;
  const at = Number(point);
  const whole = at <= 0 ? "0" : coefficient.slice(0, at).padEnd(at, "0");
  const fraction = at <= 0 ? "0".repeat(-at) + coefficient : coefficient.slice(at);
  const dot = fraction ? `.${fraction}` : "";
  const decimal = sign + whole + dot;
  forms.add(decimal);
  forms.add(sign + grouped(whole, 3) + dot);
  forms.add(sign + grouped(whole, 2) + dot);
  forms.add(Decimal.parse(decimal).round(2, "half-up").toFixed(2));
  if (whole === "0" && dot) forms.add(sign + dot);
  return forms;
}

// A form is printed on its own unless a digit touches it, or it continues a dotted run of digits on
// either side: "13.1" isn't printed in "3.13.1" (a version) or in "13.1.2". Commas still separate, so
// array entries such as "[12,987.65]" match. Zeros padding a fraction ("1234.5000") are the same value.
export function containsPrintedNumber(text: string, form: string): boolean {
  for (let i = text.indexOf(form); i !== -1; i = text.indexOf(form, i + 1)) {
    let end = i + form.length;
    if (/\.\d+$/.test(form)) while (text[end] === "0") end++;
    const before = text.slice(Math.max(0, i - 3), i);
    const after = text.slice(end, end + 3);
    if (/\p{Nd}\.?$/u.test(before) || /^\.?\p{Nd}/u.test(after)) continue;
    return true;
  }
  return false;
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
