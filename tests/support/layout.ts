// TEST HELPER ONLY: a minimal layout validator written from docs/wealthspectrum-layouts.md, used to
// check that hand-written fixtures and the generator's renderer produce the exact layouts. It checks
// shape (encoding, quoting, field counts, fixed labels and headers, number and date formats), not
// arithmetic. The add-on's real parser is plan step 3 and must not import this.

export interface Field {
  value: string;
  quoted: boolean;
}
export type Kind = "transactionStatement" | "bankBook" | "openLots" | "capitalGainLoss" | "portfolioAppraisal" | "capitalRegister";
export interface Validation {
  kind?: Kind;
  records: Field[][];
  /** The 1-based line each record starts on (a quoted multi-line field spans several). */
  lines: number[];
  problems: string[];
}

/** RFC 4180-style parse that remembers which fields were quoted. */
export function parseCsv(text: string): { records: Field[][]; lines: number[]; problems: string[] } {
  const problems: string[] = [];
  if (text.startsWith("\uFEFF")) problems.push("starts with a BOM");
  if (text.includes("\r")) problems.push("has a CR; line endings must be LF");
  if (!text.endsWith("\n")) problems.push("doesn't end with a line feed");
  const records: Field[][] = [];
  const lines: number[] = [];
  let line = 1;
  let start = 1;
  let rec: Field[] = [];
  let i = 0;
  while (i < text.length) {
    if (rec.length === 0) start = line;
    let value = "";
    let quoted = false;
    if (text[i] === '"') {
      quoted = true;
      i++;
      for (;;) {
        if (i >= text.length) {
          problems.push(`record ${records.length + 1}: unterminated quote`);
          break;
        }
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (text[i] === "\n") line++;
        value += text[i++];
      }
    } else {
      while (i < text.length && text[i] !== "," && text[i] !== "\n") value += text[i++];
      if (value.includes('"')) problems.push(`record ${records.length + 1}: stray quote`);
    }
    if (quoted && !/[,\n"]/.test(value)) problems.push(`record ${records.length + 1}: needless quotes`);
    rec.push({ value, quoted });
    if (text[i] === ",") {
      i++;
      continue;
    }
    if (text[i] === "\n" || i >= text.length) {
      records.push(rec);
      lines.push(start);
      rec = [];
      line++;
      i++;
    } else {
      problems.push(`record ${records.length + 1}: junk after a quoted field`);
      while (i < text.length && text[i] !== "\n") i++;
    }
  }
  return { records, lines, problems };
}

const DATE = /^\d\d\/\d\d\/\d{4}$/;

/** The labels the layouts know, by report: anything else in those cells is unknown (spec §9). */
export const KNOWN = {
  bankBookKinds: ["Opening Balance", "Cash Deposits", "Buy", "Sell", "Sec. Tran. Tax"],
  transactionStatementLabels: ["Current Period Transactions", "Current Period Settled  Transactions", "Current Period Not Settled Transactions",
    "Shares - Listed", "Shares - Equity ETF"],
  openLotsTotals: ["Shares-Listed Total", "Shares-Equity ETF Total", "Equity Total", "Detailed Total"],
};
const num = (dp: number) => new RegExp(`^-?\\d{1,3}(,\\d{3})*${dp ? `\\.\\d{${dp}}` : ""}$`);
/** 0 to 4 decimals: Open Lots Unit Cost, which can leave out trailing zeros. */
const UP_TO_4 = /^\d{1,3}(,\d{3})*(\.\d{1,4})?$/;
const ISIN = /^IN[EF][0-9A-Z]{9}$/;
/** A percentage to 2 dp, grouped like other numbers: "8.98%", "1,994.21%". */
const PCT = /^-?\d{1,3}(,\d{3})*\.\d{2}%$/;
const HEADERS: Record<Kind, string> = {
  transactionStatement: "Transaction Description,Tran Date,Settlement Date,Security,Exchg,Quantity,Unit Price,Brkg.,STT,Settlement Amount",
  bankBook: "Code,Name,Bank Account,Bank Name,Transaction Description,Tran Date,Set Date,Tran Account,Symbol Code,Security,Buy/Sell Amount,Income,Expenses,Dep/With,Balance,Custodian Account,Tran Ref.,Desc/Notes,Account Code",
  openLots: ",Account,Buy Date,Quantity,Unit Cost,Total Cost,Price,Market Value,Unrealized Gain/Loss,No.of Days Held,,FMV on 31.01.2018,Effective Cost,Price Indicator,Effective Gain,ISIN Code,",
  capitalGainLoss: "Remarks,Gain Loss Flag,Client ID,Client Name,Security Type,ISIN,Security Code,Security,Demat,Sale Date,Sale Quantity,Sale Rate (S),Sale Amount,Sale Ref,Purchase Date,Purchase Quantity,Purchase Rate (P),Purchase Amount,Purchase Ref,Price on 31-jan-18 (M),Effective Cost/Indexed Cost,Days Held,Realized Gain/Loss,Effective Gain-LT,Lot Number,Short Position Remark",
  portfolioAppraisal: "Security,Quantity,Unit Cost,Cost,Price,Market Value,Gain / Loss (+/-),% G/L,% Assets",
  capitalRegister: "Transaction Description,Tran Date,Set Date,Desc/Notes,Credit,Debit,Balance,Credit,Debit,Balance",
};

function detect(r: Field[][]): Kind | undefined {
  const cell = (i: number, j = 0) => r[i]?.[j]?.value;
  if (cell(2) === "TRANSACTION STATEMENT") return "transactionStatement";
  if (cell(2) === "BANK BOOK") return "bankBook";
  if (cell(2) === "OPEN LOTS") return "openLots";
  if (cell(0) === "Portfolio Appraisal") return "portfolioAppraisal";
  if (cell(0) === "Capital Register") return "capitalRegister";
  if (r[0]?.map((f) => f.value).join(",") === HEADERS.capitalGainLoss) return "capitalGainLoss";
  return undefined;
}

export function validate(text: string): Validation {
  const { records, lines, problems } = parseCsv(text);
  const kind = detect(records);
  if (!kind) return { records, lines, problems: [...problems, "unrecognised report"] };
  const p = (i: number, what: string) => problems.push(`record ${i + 1}: ${what}`);
  const vals = (i: number) => records[i]?.map((f) => f.value) ?? [];
  /** A fixed row (a header or heading), field by field. */
  const fixedRow = (i: number, text: string, what: string) => {
    const want = text.split(",");
    const got = vals(i);
    if (got.length !== want.length) p(i, `${what} has ${got.length} fields, expected ${want.length}`);
    want.forEach((w, j) => {
      if (got[j] !== w) p(i, `${what} field ${j + 1} differs`);
    });
  };
  /** Only the first cell is set (a label or title row). */
  const label = (i: number, text?: string | RegExp) => {
    const v = vals(i);
    if (v.slice(1).some((x) => x !== "")) return false;
    return text === undefined ? true : typeof text === "string" ? v[0] === text : text.test(v[0] ?? "");
  };
  const fmtCheck = (i: number, cols: [number, RegExp][]) => {
    for (const [c, re] of cols) {
      const f = records[i][c];
      if (!f || !re.test(f.value)) p(i, `field ${c + 1} isn't in the expected format`);
      else if (f.value.includes(",") !== f.quoted) p(i, `field ${c + 1} quoting`);
    }
  };
  const width = (n: number, from = 0, to = records.length) => {
    for (let i = from; i < to; i++) if (records[i].length !== n) p(i, `has ${records[i].length} fields, expected ${n}`);
  };
  const header = (i: number) => fixedRow(i, HEADERS[kind], "header");
  /** Cells a total row leaves empty. */
  const reserved = (i: number, cols: number[]) => {
    for (const c of cols) if ((vals(i)[c] ?? "") !== "") p(i, `total row field ${c + 1} must be empty`);
  };
  /** Title records 0 … n−1: only their first cell is filled. */
  const titles = (n: number) => {
    for (let i = 0; i < n; i++) if (!label(i) || vals(i)[0] === "") p(i, "title record must fill only its first cell");
  };
  /** Record 2 (index 1) is the manager's address: one quoted field spanning several lines. */
  const address = () => {
    const f = records[1]?.[0];
    if (!f || !f.quoted || !f.value.includes("\n")) p(1, "the address must be a quoted multi-line field");
  };

  if (kind === "transactionStatement") {
    width(10);
    titles(6);
    address();
    if (!label(3, /^From \d\d\/\d\d\/\d{4} To \d\d\/\d\d\/\d{4}$/)) p(3, "period line");
    if (!label(4, /^Account : \S+ {5}\S/)) p(4, "account caption");
    header(6);
    if (!label(7, "Current Period Transactions")) p(7, "expected Current Period Transactions");
    const sections = ["Current Period Settled  Transactions", "Current Period Not Settled Transactions"];
    let section = -1;
    let group = false;
    // The record of the open section or group label and how many trades follow it.
    let sectionAt = -1, sectionGroups = 0, groupAt = -1, groupTrades = 0, trades = 0;
    const closeGroup = () => {
      if (groupAt >= 0 && groupTrades === 0) p(groupAt, "group has no trades");
      groupAt = -1;
    };
    const closeSection = () => {
      closeGroup();
      if (sectionAt >= 0 && sectionGroups === 0) p(sectionAt, "section has no groups");
      sectionAt = -1;
    };
    for (let i = 8; i < records.length; i++) {
      const v = vals(i);
      if (label(i) && sections.indexOf(v[0]) > section) {
        closeSection();
        section = sections.indexOf(v[0]);
        group = false;
        sectionAt = i;
        sectionGroups = 0;
      } else if (label(i) && section >= 0 && (v[0] === "Shares - Listed" || v[0] === "Shares - Equity ETF")) {
        closeGroup();
        group = true;
        groupAt = i;
        groupTrades = 0;
        sectionGroups++;
      } else if (group && (v[0] === "Buy" || v[0] === "Sell")) {
        groupTrades++;
        trades++;
        fmtCheck(i, [[1, DATE], [2, DATE], [5, num(3)], [6, num(4)], [7, /^\d+\.\d{1,4}$/], [8, num(2)], [9, num(2)]]);
        if (!/^(NSE|BSE)$/.test(v[4]) || v[3] === "") p(i, "security or exchange");
      } else if (label(i) && KNOWN.transactionStatementLabels.includes(v[0])) p(i, "section out of place");
      else if (label(i)) p(i, "unknown section label");
      else p(i, "unknown row");
    }
    closeSection();
    if (section < 0) p(8, "no settlement section");
    if (trades === 0) p(8, "no trades");
  }

  if (kind === "bankBook") {
    width(19);
    titles(5);
    address();
    if (!label(3, /^From \d\d\/\d\d\/\d{4} To \d\d\/\d\d\/\d{4}$/)) p(3, "period line");
    header(5);
    const last = records.length - 1;
    if (vals(last).some((x) => x !== "")) p(last, "the last record must be empty");
    const kinds = ["Cash Deposits", "Buy", "Sell", "Sec. Tran. Tax"];
    let i = 6;
    if (vals(i)[4] === "Opening Balance") {
      fmtCheck(i, [[5, DATE], [6, DATE], [14, num(2)]]);
      if (vals(i).slice(10, 14).some((x) => x !== "0.00")) p(i, "Opening Balance movement cells must be 0.00");
      i++;
    }
    if (i >= last - 2) p(i, "no detail rows");
    for (; i < last - 2; i++) {
      if (!kinds.includes(vals(i)[4])) p(i, KNOWN.bankBookKinds.includes(vals(i)[4]) ? "row out of place" : "unknown row kind");
      fmtCheck(i, [[5, DATE], [6, DATE], [10, num(2)], [11, num(2)], [12, num(2)], [13, num(2)], [14, num(2)]]);
    }
    const bt = vals(last - 2);
    const gt = vals(last - 1);
    if (bt[0] !== "Bank Total " || bt.slice(1, 10).some((x) => x !== "") || bt.slice(15).some((x) => x !== "")) p(last - 2, "Bank Total row");
    if (gt[0] !== "Grand Total" || gt.slice(1, 5).join("|") !== "|||" || gt.slice(5, 8).join("|") !== " | | " || gt[8] !== "" || gt[9] !== "Closing Balance" || gt.slice(15).some((x) => x !== "")) p(last - 1, "Grand Total row");
    for (const j of [last - 2, last - 1]) fmtCheck(j, [[10, num(2)], [11, num(2)], [12, num(2)], [13, num(2)], [14, num(2)]]);
  }

  if (kind === "openLots") {
    for (let i = 0; i < 8; i++) if (records[i]?.length !== 17) p(i, "title records have 17 fields");
    titles(8);
    address();
    if (!label(3, DATE)) p(3, "as-of date");
    if (!label(4, /^Account : \S+ {5}\S/)) p(4, "account caption");
    if (!label(6, "DETAILED REPORT") || !label(7, "Equity")) p(6, "DETAILED REPORT / Equity");
    header(8);
    let open: string | undefined;
    let first = true;
    let seenFirst = false;
    let i = 9;
    let lots = 0;
    const totals = ["Equity Total", "Detailed Total", ""];
    const TOTAL_RESERVED = [1, 2, 4, 6, 9, 10, 11, 12, 13, 14, 15];
    for (; i < records.length; i++) {
      const v = vals(i);
      const n = records[i].length;
      if ((v[0] === "Shares-Listed" || v[0] === "Shares-Equity ETF") && v.slice(1).every((x) => x === "")) {
        if (open !== undefined) p(i, `group ${open} has no total before the next group`);
        if (seenFirst) first = false;
        seenFirst = true;
        open = v[0];
        lots = 0;
        if (n !== (first ? 17 : 16)) p(i, `section label has ${n} fields`);
      } else if (open !== undefined && v[0] === `${open} Total`) {
        if (n !== 16) p(i, "total rows have 16 fields");
        if (lots === 0) p(i, `group ${open} has no lots`);
        fmtCheck(i, [[3, num(3)], [5, num(2)], [7, num(2)], [8, num(2)]]);
        reserved(i, TOTAL_RESERVED);
        open = undefined;
        first = false;
      } else if (open !== undefined && v[1] !== "" && DATE.test(v[2] ?? "")) {
        lots++;
        if (n !== (first ? 17 : 16) || (n === 17 && v[16] !== "")) p(i, `lot row has ${n} fields`);
        fmtCheck(i, [[2, DATE], [3, num(3)], [4, UP_TO_4], [5, num(2)], [6, num(4)], [7, num(2)], [8, num(2)], [14, num(2)]]);
        if (v[0].trim() === "") p(i, "lot row has no security");
        if (!/^\d+$/.test(v[9]) || !/^(ST|LT)$/.test(v[10]) || v[13] !== " " || !ISIN.test(v[15])) p(i, "lot row fields");
      } else if (/ Total$/.test(v[0]) && KNOWN.openLotsTotals.includes(v[0]) && (open !== undefined || !totals.includes(v[0]))) {
        // A known total where it doesn't belong: another group's total, or an overall total inside a group.
        p(i, "total row out of place");
        break;
      } else if (/ Total$/.test(v[0]) && !KNOWN.openLotsTotals.includes(v[0])) {
        p(i, "unknown total row");
        break;
      } else break;
    }
    if (open !== undefined) p(i, `group ${open} has no total before the overall totals`);
    if (!seenFirst) p(9, "no Open Lots group");
    for (const t of totals) {
      if (vals(i)[0] !== t || records[i]?.length !== 16) p(i, `expected the ${t || "final"} total row`);
      else {
        fmtCheck(i, [[3, num(3)], [5, num(2)], [7, num(2)], [8, num(2)]]);
        reserved(i, TOTAL_RESERVED);
      }
      i++;
    }
    if (i < records.length) p(i, "records after the final total");
  }

  if (kind === "capitalGainLoss") {
    width(26);
    if (records.length < 2) p(0, "no gains rows");
    for (let i = 1; i < records.length; i++) {
      const v = vals(i);
      if (v[0] !== "Listed Shares/Equity Mutual Funds (STT paid on Sale)" || v[4] !== "Shares") p(i, "unseen Remarks or Security Type");
      if (!ISIN.test(v[5]) || v[7] !== `${v[7].slice(0, -13)}-${v[5]}`) p(i, "ISIN / Security");
      fmtCheck(i, [[9, DATE], [10, num(2)], [11, num(2)], [12, num(2)], [14, DATE], [15, num(0)], [16, num(4)], [17, num(2)], [22, num(2)]]);
    }
  }

  if (kind === "portfolioAppraisal") {
    width(9);
    titles(5);
    if (!label(1, /^Account : \S+ \S/) || !label(3, /^As of \d\d\/\d\d\/\d{4}$/) || !label(4, "By Asset Class") || !label(5, "")) p(1, "preamble");
    header(6);
    fixedRow(7, ",,,,,Accrued Income,,,", "Accrued Income row");
    if (!label(8, "Equity")) p(8, "Equity label");
    let i = 9;
    const subtotal = (j: number) => vals(j)[0] === "" && vals(j)[1] === "" && vals(j)[2] === "" && num(2).test(vals(j)[3] ?? "");
    const percents: [number, RegExp][] = [[7, PCT], [8, PCT]];
    /** Cash rows: Unit Cost and Price are 1.00. */
    const unitOne = (j: number) => {
      if (vals(j)[2] !== "1.00" || vals(j)[4] !== "1.00") p(j, "cash row Unit Cost and Price must be 1.00");
    };
    const checkSubtotal = (j: number) => {
      reserved(j, [0, 1, 2, 4]);
      fmtCheck(j, [[3, num(2)], [5, num(2)], [6, num(0)], ...percents]);
    };
    for (; i < records.length && !subtotal(i); i++) {
      fmtCheck(i, [[1, num(0)], [2, num(2)], [3, num(2)], [4, num(2)], [5, num(2)], [6, num(0)], ...percents]);
    }
    if (i === 9) p(9, "no Equity rows");
    if (i < records.length) checkSubtotal(i);
    i++;
    if (!label(i, "Cash and Equivalent")) p(i, "Cash and Equivalent label");
    i++;
    if (vals(i)[0] !== "Cash") p(i, "Cash row");
    else {
      fmtCheck(i, [[1, num(3)], [3, num(2)], [5, num(2)], [6, num(0)], ...percents]);
      unitOne(i);
    }
    i++;
    if (vals(i)[0] === "Cash Rec/Payable") {
      fmtCheck(i, [[1, num(3)], [3, num(2)], [5, num(2)], [6, num(0)], ...percents]);
      unitOne(i);
      i++;
    }
    if (!subtotal(i) || !subtotal(i + 1) || i + 2 !== records.length) p(i, "cash subtotal and grand total, then the end");
    else {
      checkSubtotal(i);
      checkSubtotal(i + 1);
    }
  }

  if (kind === "capitalRegister") {
    width(10);
    titles(4);
    if (!label(1, /^Account : \S+ \S/) || !label(3, /^From \d\d\/\d\d\/\d{4} to \d\d\/\d\d\/\d{4}$/)) p(1, "preamble");
    fixedRow(4, ",,,,<---------- Capital at Cost ----------->,,,<---- Capital flow at market value ----->,,", "group heading");
    header(5);
    const last = records.length - 1;
    if (last <= 6) p(6, "no opening balance or deposit rows");
    for (let i = 6; i < last; i++) {
      if (i === 6 && vals(i)[0] === "Opening Balance") {
        const from = vals(3)[0].slice(5, 15);
        if (vals(i)[1] !== from || vals(i)[2] !== from || vals(i)[3] !== "" ||
            [4, 5, 7, 8].some((c) => vals(i)[c] !== "0.00")) p(i, "Opening Balance shape");
      } else if (vals(i)[0] !== "Cash Deposits") p(i, "unknown row kind");
      fmtCheck(i, [[1, DATE], [2, DATE], [4, num(2)], [5, num(2)], [6, num(2)], [7, num(2)], [8, num(2)], [9, num(2)]]);
    }
    if (vals(last)[0] !== "Total" || vals(last)[3] !== "Closing Balance") p(last, "Total row");
    else {
      reserved(last, [1, 2]);
      fmtCheck(last, [[4, num(2)], [5, num(2)], [6, num(2)], [7, num(2)], [8, num(2)], [9, num(2)]]);
    }
  }

  return { kind, records, lines, problems };
}
