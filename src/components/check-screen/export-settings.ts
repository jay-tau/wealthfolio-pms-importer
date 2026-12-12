export const EXPORT_ROUTE = "Menu → Reports → All Reports. Select the report by name and check that the form heading matches.";
export const EXPORT_DATES = "Use the same period for every report. For the first drop, start on the account’s start date or any earlier supported date. For later drops, start no later than the day after the last date successfully covered by an import. Overlap is fine.";
export const EXPORT_DEFAULTS = "Set Output: CSV for every report (the default is PDF). Leave Email off and keep all other fields at their defaults except where specified below.";

const RANGE = "Set From Date and To Date for the period.";
export const EXPORT_REPORTS = {
  transactionStatement: ["Provides the trades.", `${RANGE} Keep Report Type: Regular Transaction Statement.`],
  bankBook: ["Provides cash movements and checks payments for trades settled in the period.", `${RANGE} Keep Show report for: Detail Report.`],
  openLots: ["Provides ISINs and checks holdings and lot costs.", "Set As on Date to the period’s To Date and Generate Upload File: With Gain / Load. Keep Exclude STT From Cost ticked."],
  capitalGainLoss: ["Checks realised gains when the period has a sale.", `${RANGE} Keep Price Option: Cost of Acquisition and leave its checkboxes as they are. If the portal shows “No Data”, the period has no sale and there is nothing to export.`],
  portfolioAppraisal: ["Checks cash, including trades still settling at the period’s end.", "Set As on date to the period’s To Date. Keep Show report for: Detail and Group by: Asset Class."],
  capitalRegister: ["Checks deposits.", RANGE],
};
