import { readFile, writeFile } from "node:fs/promises";
import { readCsv, isIsin } from "../src/wealthspectrum/csv.ts";

const defaults = ["EQUITY_L.csv", "eq_etfseclist.csv", "bse.csv"].map((name) => `/var/tmp/pms-isin-lists/${name}`);

export function buildTable(sources) {
  const table = new Map();
  for (const [file, { path, text }] of sources.entries()) {
    const { records, problems } = readCsv(text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"), file + 1);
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
    const bse = file === 2;
    const isinCol = column("ISINNUMBER", "ISIN", "ISINNO");
    const symbolCol = bse ? column("SECURITYCODE", "SCRIPCODE", "SECURITYID") : column("SYMBOL");
    const nameCol = column("SECURITYNAME", "ISSUERNAME", "NAMEOFCOMPANY", "COMPANYNAME", "NAME", "ETFNAME", "SCHEMENAME");
    let count = 0;
    for (const { cells } of rows) {
      const [isin, symbol, name] = [isinCol, symbolCol, nameCol].map((index) => cells[index]?.trim() ?? "");
      if (!isIsin(isin) || !symbol || !name) continue;
      const kind = file === 1 ? "fund" : "share";
      const entry = table.get(isin) ?? ["", "", kind, name];
      if (bse) entry[1] = symbol;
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
    const paths = process.argv.length > 2 ? process.argv.slice(2) : defaults;
    if (paths.length !== 3) throw new Error("Usage: node scripts/refresh-listings.mjs [EQUITY_L.csv eq_etfseclist.csv bse.csv]");
    const sources = await Promise.all(paths.map(async (path) => {
      try {
        return { path, text: await readFile(path, "utf8") };
      } catch (error) {
        if (error.code === "ENOENT") throw new Error(`Missing exchange CSV: ${path}`);
        throw error;
      }
    }));
    await writeFile(new URL("../src/host/exchange-listings.json", import.meta.url), JSON.stringify(buildTable(sources)) + "\n");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
