/** Values and file names the fixture console scans must keep out of their output. */
export function forbiddenFixtureValues(texts, names) {
  const out = new Set(names);
  for (const text of texts) {
    for (const [cell] of text.matchAll(/"(?:[^"]|"")*"|[^",\r\n]+/g)) {
      const c = (cell.startsWith('"') ? cell.slice(1, -1).replaceAll('""', '"') : cell).trim();
      if (/EXAMPLE|^IN[EF]000[A-Z0-9]{5}\d$|^ZZ\d{4}$/.test(c) && c.length >= 6) out.add(c);
      // Amounts, prices and balances with a decimal point.
      if (/^-?\d[\d,]*\.\d+$/.test(c) && Number(c.replace(/,/g, "")) !== 0) out.add(c);
    }
  }
  return out;
}
