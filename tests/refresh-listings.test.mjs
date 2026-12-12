import { deepEqual, throws } from "node:assert/strict";
import { test } from "node:test";
import { buildTable } from "../scripts/refresh-listings.mjs";

test("refresh merges official exchange CSV layouts and keeps only eligible shares and ETFs", () => {
  const bseHeader = "Security Code,Issuer Name,Security Id,Security Name,Status,Group,Face Value,ISIN No,Instrument\n";
  const sources = [
    { path: "equity.csv", text: '\uFEFFSYMBOL,NAME OF COMPANY, SERIES, DATE OF LISTING, PAID UP VALUE, MARKET LOT, ISIN NUMBER, FACE VALUE\r\n'
      + 'MOONWORK,"Moonwork, Limited", EQ,,,,INE99ZZ01015,\r\n'
      + 'STARWORK,Starwork Limited,BE,,,,INE97ZZ01019,\r\n'
      + 'SUNWORK,Sunwork Limited,BZ,,,,INE96ZZ01011,\r\n'
      + 'OTHERWORK,Otherwork Limited,SM,,,,INE95ZZ01013,\r\n' },
    { path: "etf.csv", text: "Symbol,Underlying Asset,SecurityName,DateofListing,MarketLot,ISINNumber,FaceValue,ETF Underlying,Underlying Key\n"
      + "MOONETF,,Moonwork ETF,,,INF99ZZ01012,,,\n" },
    { path: "bse.csv", text: bseHeader
      + '999901,,MOONWORK,Moonwork,"Active",,,INE99ZZ01015,Equity\n'
      + '999902,,CLOUDWORK,"Cloudwork, Limited", Active ,,,INE98ZZ01017,Equity\n'
      + '999906,,CLOSED,Closed "Fund,Delisted,,,INE98ZZ01017,Equity\n' },
    { path: "bse-mf.csv", text: bseHeader
      + "999903,,MOONFUND,Moonwork Fund,Active,,,INF99ZZ01012,MF\n"
      + "999904,,OTHERETF,Other Fund ETF Series,Active,,,INF98ZZ01014,MF\n"
      + "999905,,LEGACY,Legacy Closed End Fund,Active,,,INE98ZZ01017,Equity\n"
      + "999906,,ORDINARY,Ordinary Fund,Active,,,INF97ZZ01016,MF\n" },
  ];
  deepEqual(buildTable(sources), {
    INE96ZZ01011: ["SUNWORK", "", "share", "Sunwork Limited"],
    INE97ZZ01019: ["STARWORK", "", "share", "Starwork Limited"],
    INE98ZZ01017: ["", "999902", "share", "Cloudwork, Limited"],
    INE99ZZ01015: ["MOONWORK", "999901", "share", "Moonwork, Limited"],
    INF98ZZ01014: ["", "999904", "fund", "Other Fund ETF Series"],
    INF99ZZ01012: ["MOONETF", "999903", "fund", "Moonwork ETF"],
  });
  throws(() => buildTable([{ path: "bad.csv", text: "SYMBOL,NAME\nX,X" }]), /bad\.csv: missing column/);
});
