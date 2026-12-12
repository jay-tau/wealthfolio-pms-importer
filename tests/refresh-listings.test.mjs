import { deepEqual, throws } from "node:assert/strict";
import { test } from "node:test";
import { buildTable } from "../scripts/refresh-listings.mjs";

test("refresh merges exchange CSVs, preserving quoted names and NSE classification", () => {
  const sources = [
    { path: "equity.csv", text: '\uFEFFSYMBOL,NAME OF COMPANY,ISIN NUMBER\r\nMOONWORK,"Moonwork, Limited",INE99ZZ01015\r\n' },
    { path: "etf.csv", text: "SYMBOL,ETF NAME,ISIN\nMOONETF,Moonwork ETF,INF99ZZ01012\n" },
    { path: "bse.csv", text: "Security Code,Security Name,ISIN No\n999901,Moonwork,INE99ZZ01015\n999902,Cloudwork,INE98ZZ01017\n" },
  ];
  deepEqual(buildTable(sources), {
    INE98ZZ01017: ["", "999902", "share", "Cloudwork"],
    INE99ZZ01015: ["MOONWORK", "999901", "share", "Moonwork, Limited"],
    INF99ZZ01012: ["MOONETF", "", "fund", "Moonwork ETF"],
  });
  throws(() => buildTable([{ path: "bad.csv", text: "SYMBOL,NAME\nX,X" }]), /bad\.csv: missing column/);
});
