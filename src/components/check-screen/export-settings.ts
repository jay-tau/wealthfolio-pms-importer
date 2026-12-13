export const EXPORT_ROUTE = "Menu → Reports → All Reports. Select the report by name and check that the form heading matches.";
export const EXPORT_DATES = "Use the same period for every report. For the first drop, start on the account’s start date or any earlier supported date. For later drops, start no later than the day after the last date successfully covered by an import. Overlap is fine.";
export const EXPORT_DEFAULTS = "Set Output: CSV for every report (the default is PDF). Leave Email off and keep all other fields at their defaults except where specified below.";

const RANGE = ["From Date and To Date", "Set both dates for the period."] as const;
export const EXPORT_REPORTS = {
  transactionStatement: { purpose: "Trades", settings: [RANGE, ["Report Type", "Keep Regular Transaction Statement."]] },
  bankBook: { purpose: "Cash movements and settled trade payments", settings: [RANGE, ["Show report for", "Keep Detail Report."]] },
  openLots: { purpose: "ISINs, holdings and lot costs", settings: [
    ["As on Date", "Use the period’s To Date."],
    ["Generate Upload File", "Set With Gain / Load."],
    ["Exclude STT From Cost", "Keep ticked."],
  ] },
  capitalGainLoss: { purpose: "Realised gains", settings: [RANGE, ["Price Option", "Keep Cost of Acquisition and leave the checkboxes as they are."]],
    note: "If the portal shows “No Data”, the period has no sale and there is nothing to export." },
  portfolioAppraisal: { purpose: "Cash, including trades still settling at period end", settings: [
    ["As on date", "Use the period’s To Date."],
    ["Show report for", "Keep Detail."],
    ["Group by", "Keep Asset Class."],
  ] },
  capitalRegister: { purpose: "Deposits", settings: [RANGE] },
} as const;
