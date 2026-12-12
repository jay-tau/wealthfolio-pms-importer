import { readFile, writeFile } from "node:fs/promises";
import { readCsv, isIsin } from "../src/wealthspectrum/csv.ts";

const defaults = ["EQUITY_L.csv", "eq_etfseclist.csv", "bse-Equity.csv", "bse-MF.csv"].map((name) => `/var/tmp/pms-isin-lists/${name}`);

export function buildTable(sources) {
  const table = new Map();
  for (const [file, { path, text }] of sources.entries()) {
    const bse = file >= 2;
    const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    // BSE sometimes emits literal quotes in unquoted fields. Escape those fields without
    // splitting records, so quoted commas and newlines still belong to their original cells.
    const input = bse ? source.replace(/(^|[,\n])("(?:[^"]|"")*"(?=[,\n]|$)|[^,\n]*)/g,
      (field, delimiter, value) => value.includes('"') && !/^"(?:[^"]|"")*"$/.test(value)
        ? delimiter + '"' + value.replaceAll('"', '""') + '"' : field) : source;
    const { records, problems } = readCsv(input, file + 1);
    if (problems.length) throw new Error(`${path}: invalid CSV`);
    const [header, ...rows] = records;
    const headers = header?.cells.map((cell) => cell.toUpperCase().replace(/[^A-Z0-9]/g, "")) ?? [];
    const column = (...names) => {
      for (const name of names) {
        const index = headers.indexOf(name);
        if (index >= 0) return index;
      }
      throw new Error(`${path}: missing column (${names.join(", ")})`);
    };
    const bseFunds = file === 3;
    const isinCol = column("ISINNUMBER", "ISIN", "ISINNO");
    const symbolCol = bse ? column("SECURITYCODE", "SCRIPCODE", "SECURITYID") : column("SYMBOL");
    const nameCol = column("SECURITYNAME", "ISSUERNAME", "NAMEOFCOMPANY", "COMPANYNAME", "NAME", "ETFNAME", "SCHEMENAME");
    const seriesCol = file === 0 ? column("SERIES") : -1;
    const statusCol = bse ? column("STATUS") : -1;
    const instrumentCol = bse ? column("INSTRUMENT") : -1;
    const idCol = bseFunds ? column("SECURITYID") : -1;
    let count = 0;
    for (const { cells } of rows) {
      const [isin, symbol, name] = [isinCol, symbolCol, nameCol].map((index) => cells[index]?.trim() ?? "");
      if (!isIsin(isin) || !symbol || !name) continue;
      if (file === 0 && !["EQ", "BE", "BZ"].includes(cells[seriesCol]?.trim().toUpperCase())) continue;
      if (bse && cells[statusCol]?.trim().toUpperCase() !== "ACTIVE") continue;
      const instrument = cells[instrumentCol]?.trim().toUpperCase();
      if (bse && instrument !== "EQUITY" && !(bseFunds && instrument === "MF")) continue;
      // The mixed segment uses both Equity and MF for ETFs and also contains ordinary funds. Require independent ETF evidence.
      if (bseFunds && table.get(isin)?.[2] !== "fund" &&
        !/\bETF\b|BEES\b/i.test(name + " " + (cells[idCol] ?? "").replace(/ETF$/i, " ETF"))) continue;
      if (file === 2 && !isin.startsWith("INE") && !table.has(isin)) continue;
      const kind = file === 1 || bseFunds ? "fund" : "share";
      const entry = table.get(isin) ?? ["", "", kind, name];
      if (bse) {
        entry[1] = symbol;
        if (bseFunds && !entry[0]) entry[2] = "fund";
      }
      else {
        entry[0] = symbol;
        entry[2] = kind;
        entry[3] = name;
      }
      table.set(isin, entry);
      count++;
    }
    if (!count) throw new Error(`${path}: no usable securities`);
  }
  return Object.fromEntries([...table].sort(([a], [b]) => a.localeCompare(b)));
}

if (import.meta.main) {
  try {
    const [flag, date, ...explicitPaths] = process.argv.slice(2);
    const paths = explicitPaths.length ? explicitPaths : defaults;
    if (flag !== "--as-of" || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "") || paths.length !== 4)
      throw new Error("Usage: node scripts/refresh-listings.mjs --as-of YYYY-MM-DD [EQUITY_L.csv eq_etfseclist.csv bse-Equity.csv bse-MF.csv]");
    if (new Date(date).toISOString().slice(0, 10) !== date) throw new Error("Invalid --as-of date");
    const sources = await Promise.all(paths.map(async (path) => {
      try {
        return { path, text: await readFile(path, "utf8") };
      } catch (error) {
        if (error.code === "ENOENT") throw new Error(`Missing exchange CSV: ${path}`);
        throw error;
      }
    }));
    await writeFile(new URL("../src/host/exchange-listings.json", import.meta.url), JSON.stringify({ date, listings: buildTable(sources) }) + "\n");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
