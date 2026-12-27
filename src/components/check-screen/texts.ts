// The page's fixed texts (spec §10): each is fixed, or built only from positions (files, records,
// lines, columns, days) and counts. Tests read every one of them to check that nothing else ever
// reaches the screen.

import type { CheckId, CheckStatus } from "../../core/index.ts";
import type { ImportStage } from "../../host/index.ts";
import { REPORT_NAMES, type Source } from "../../wealthspectrum/index.ts";

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const STATUS_LABELS: Record<CheckStatus, string> = {
  pass: "Passes",
  fail: "Fails",
  "not-applicable": "Nothing to check",
  "not-evaluated": "Not checked",
};

/** What to compare, or what to do, when a check fails (the finding's positions say where). */
export const CHECK_HINTS: Record<CheckId, string> = {
  C1: "Review the named file and rows against a fresh portal export of the same period.",
  C2: "Drop the reports of one client for one period, all exported for the same dates.",
  C3: "Use an active, unarchived INR securities account that tracks transactions, uses FIFO cost basis and holds only this add-on's activities, or fix this one in Wealthfolio.",
  C4: "Compare the named Bank Book rows with the trades, STT and deposits they should settle, in the files.",
  C5: "Compare the named Bank Book rows' Balance with the rows before them, and the footers with the rows' sums.",
  C6: "Compare the Portfolio Appraisal's Cash and Cash Rec/Payable with the Bank Book's closing balance and the trades pending at the period's end.",
  C7: "Compare Open Lots' quantity of each security with the trades in these and earlier imports.",
  C8: "Compare the named Open Lots rows with the buys they came from.",
  C9: "Compare the named Statement of Capital Gain/Loss rows with the sales and the lots they relieve.",
  C10: "Compare the Capital Register's credits with the Bank Book's Cash Deposits rows.",
  C11: "These files give different activities for days already imported, or imported activities were changed or deleted in Wealthfolio. To start over: delete this account's activities from this add-on in Wealthfolio, forget the account in Settings below, then use Clear all and add files from the account's inception.",
};

export const EXPORT_HINT = "Check the settings under How to export above. Choose Output: CSV instead of PDF or Excel, then remove the file and add a corrected export.";

const REPORT_LIMIT_HINT = "Remove the oversized file. For a date-range report, export a shorter period and align all the reports to it. If a required Open Lots or Portfolio Appraisal snapshot exceeds the limit, the import cannot proceed for that To Date.";
const LAYOUT_HINT = "Check How to export above and re-export the named report in the required variant.";

const MISSING_REPORT_HINT = "Add the missing report for the same period.";

/** Hints for findings that need their own (others take their check's). */
export const FINDING_HINTS: Partial<Record<string, string>> = {
  "invalid-utf8": EXPORT_HINT,
  "not-csv": EXPORT_HINT,
  encoding: EXPORT_HINT,
  unrecognised: EXPORT_HINT,
  "header-changed": LAYOUT_HINT,
  "title-changed": LAYOUT_HINT,
  "field-count": LAYOUT_HINT,
  "period-line": LAYOUT_HINT,
  "standard-open-lots": "Remove the file and add Open Lots exported with the named settings.",
  "group-total": "Compare the named total with its lots in a fresh Open Lots export. If it still differs, ask the report provider to check the totals.",
  "duplicate-kind": "Remove the duplicate and drop one file per report.",
  "too-many-files": "Remove extra files until at most 12 remain.",
  "file-too-large": REPORT_LIMIT_HINT,
  "too-many-records": REPORT_LIMIT_HINT,
  "too-many-fields": "Check that the named file came directly from the portal.",
  "number-too-large": "Check the named field in the portal's report. If the value is correct, this export is outside the add-on's limits.",
  "missing-transaction-statement": MISSING_REPORT_HINT,
  "missing-bank-book": MISSING_REPORT_HINT,
  "missing-open-lots": MISSING_REPORT_HINT,
  "missing-capital-gain-loss": MISSING_REPORT_HINT,
  "period-out-of-range": "The add-on handles dates from 1 January 1990 to 31 December 2099.",
  timezone: "Set Wealthfolio's timezone back to the one this account's first import was made in, then drop the files again.",
  "client-code": "These files are another client's: drop them for the account chosen for that client.",
  "first-import-opening": "This is the account's first import: drop reports that start at the account's inception.",
  "first-import-lot": "This is the account's first import: drop reports that start at the account's inception.",
  "first-import-purchase": "This is the account's first import: drop reports that start at the account's inception.",
  digest: "Activities this add-on imported were changed or deleted in Wealthfolio. Undo the change, or start over: delete this account's activities from this add-on, forget the account in Settings below, and use Clear all before adding files from its inception.",
  generation: "The add-on's saved record of this account can't be read. Delete this account's activities from this add-on in Wealthfolio, forget the account in Settings below, then use Clear all and add files from its inception.",
  "not-posted": "Post or delete this add-on's draft activities in Wealthfolio, then drop the files again.",
  "foreign-activity": "Use an account that only this add-on imports into.",
  forgetting: "Press Forget this account in Settings below again; it finishes what it started.",
  "record-size": "This account's history is too long for the add-on's saved record.",
  "matching-budget": "Too many sales or lots are interchangeable for the add-on to check within its work budget.",
  "printed-prices": "This PMS's printed prices don't reproduce its cash, so the add-on can't import it exactly.",
};

/** Each stage of an import (spec §7.2 steps 1–4), as the page lists it while it runs. */
export const IMPORT_STAGES: Record<ImportStage, string> = {
  rerun: "Check everything again against Wealthfolio",
  stage: "Save the import's plan",
  import: "Send the activities to Wealthfolio",
  "read-back": "Read the stored activities back and check them",
  wait: "Wait for Wealthfolio's holdings to match the statement",
  publish: "Save the import history",
};

const KIND_WORDS: Record<string, [string, string]> = {
  DEPOSIT: ["deposit", "deposits"],
  BUY: ["buy", "buys"],
  SELL: ["sale", "sales"],
  FEE: ["charge", "charges"],
  CREDIT: ["credit", "credits"],
  STT: ["STT charge", "STT charges"],
  ROUNDING: ["rounding", "roundings"],
};

/** A source row, as the screen names it. */
export const rowText = (file: number | undefined, report: keyof typeof REPORT_NAMES, source: Source): string =>
  `${file !== undefined ? `File ${file} (${REPORT_NAMES[report]})` : REPORT_NAMES[report]}, record ${source.record} (line ${source.line})`;

export const TEXT = {
  title: "PMS Importer",
  dropHere: "Drop reports for one period here, or choose them",
  choose: "Choose files",
  dropDisabled: "Wait until the current operation finishes before adding files.",
  checklistTitle: "Reports",
  required: "required",
  sale: "needed when the period has a sale",
  pending: "needed when trades are pending at the period's end",
  optional: "optional",
  recognised: (file: number) => `file ${file}`,
  notDropped: "not dropped",
  unrecognisedTitle: "Files not recognised",
  reading: "Reading the files…",
  readingWealthfolio: "Reading Wealthfolio…",
  analysing: "Pairing the Bank Book with the trades and replaying the lots…",
  checking: "Checking the reports against each other…",
  elapsed: (s: number) => s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`,
  importing: "Importing",
  stepDone: "done",
  nothingToSend: "No new activities to send",
  waitLimit: "This can take up to 2 minutes.",
  waitDone: "They match.",
  slowWait: "This is taking a while. The activities are stored and checked, but Wealthfolio's holdings aren't confirmed yet. If the 2 minutes run out, the page says how to finish the import.",
  cancel: "Cancel",
  cancelled: "Stopped. Your files are still selected.",
  filesRefused: "These files can't be read as they are, so nothing else was checked:",
  notChecked: "The checks after these weren't run, because the files didn't read. Add missing reports or remove and replace the files named above.",
  periodRefused: "These files cover dates this add-on doesn't handle, so nothing else was checked, and nothing was read from Wealthfolio:",
  notCheckedPeriod: "The checks after this one weren't run. Drop reports of a period within the dates named above.",
  checksTitle: "Checks",
  otherTitle: "Other problems",
  hostTitle: "Wealthfolio",
  storedRows: (n: number) => `concerns ${plural(n, "activity", "activities")} this add-on imported earlier`,
  storedDays: (days: string[]) => `the stored balance of ${days.join(", ")}`,
  securityAt: (file: number | undefined, source: Source) => `the security first traded at ${rowText(file, "transactionStatement", source)}`,
  matches: (to: string) => `Matches the statement up to ${to}`,
  doesNotMatch: (n: number) => `Doesn't match: ${plural(n, "problem")}`,
  period: (from: string, to: string) => `These files cover ${from} to ${to}.`,
  recovery: "These files finish an import of the same files that didn't finish: only what's missing is sent.",
  ready: "Ready to import",
  readyToFinish: "Ready to finish the import",
  toAdd: (n: number) => (n === 0 ? "Nothing new to add: every activity of these files is already imported." : `${plural(n, "activity", "activities")} to add. Nothing is added until you press Import.`),
  toFinish: (n: number) => (n === 0 ? "Every activity of these files is already in Wealthfolio." : `${plural(n, "activity", "activities")} still to add.`),
  checksPassed: (passed: number, none: number) => `${plural(passed, "check")} passed${none > 0 ? `, ${none} had nothing to check` : ""}`,
  byDay: (n: number) => `${plural(n, "activity", "activities")}, by day`,
  dayLine: (d: string, n: number, kinds: string) => `${d}: ${plural(n, "activity", "activities")} (${kinds})`,
  kindCount: (kind: string, n: number) => `${n} ${KIND_WORDS[kind]?.[n === 1 ? 0 : 1] ?? kind.toLowerCase()}`,
  alreadyImported: (n: number) => `${plural(n, "activity", "activities")} already imported.`,
  settlements: (n: number) => `${plural(n, "earlier trade")} settle in this period.`,
  pendingAtTo: (n: number) => `${plural(n, "trade")} still pending at the period's end.`,
  totalsTitle: "Against the statement",
  totalCash: "Cash",
  totalHoldings: "Holdings and their cost",
  totalRealised: "Realised gains",
  totalStatus: { match: "matches", differ: "differs", unchecked: "not checked", none: "nothing to compare" },
  holdingsAfter: "After the import, the add-on waits for Wealthfolio's holdings to match the statement.",
  lockingListingsTitle: "Listings with no imported activities recorded yet",
  listingsOpen: (n: number) => `${plural(n, "listing")} you can still change`,
  listingsLocked: (n: number) => `${plural(n, "listing")}, which can't change until this import is finished`,
  lockingListingsHints: [
    "To change one, use the icon beside its ticker under Settings → Confirmed listings.",
    "After you import, changing one takes more steps: you'd have to delete all the add-on's activities in the affected accounts in Wealthfolio, then re-import from inception the accounts whose saved PMS history was forgotten.",
  ],
  archivedMayHoldTrades: "There are archived accounts that may hold PMS trades.",
  recoveryListingsHint: "This import is unfinished, so Settings can't change listings.",
  noHoldingsCheck: "This import doesn't extend the account's history, so Wealthfolio's holdings aren't compared after it.",
  gap: (lastTo: string, from: string, downloadFrom: string) => `Your last import ended ${lastTo}. These files start ${from}. Download them from ${downloadFrom}.`,
  openBatch: (from: string, to: string) => `An import of ${from} to ${to} didn't finish: use Clear all before switching periods, then add those files to finish it, or, if it was never handed to Wealthfolio, release it in Settings below.`,
  importButton: "Import",
  finishButton: "Finish the import",
  importDisabled: "Import is off while any check fails.",
  heldTitle: "Waiting for an earlier import",
  heldLeft: (left: string) => `About ${left} left. Reloading the add-on starts the ten minutes again.`,
  heldOver: "The wait is over: check again.",
  checkAgain: "Check again",
  readAgain: "Refresh",
  imported: (n: number, took: string) => n === 0 ? `Done in ${took}. Nothing new was sent.` : `Imported ${plural(n, "activity", "activities")} in ${took}.`,
  importedNext: "The add-on saved this import in the account's import history. The next period continues from here and skips already-imported activities.",
  holdingsMatched: "Wealthfolio's holdings match the statement.",
  changed: "Something changed in Wealthfolio since the check, so nothing was imported. These are the new results.",
  refusedOnRerun: "The check found a problem when it ran again under the import's lock, so nothing was imported.",
  failedTitle: "The import didn't finish",
  batchOpen: "The import is unfinished. Use Clear all before switching periods, then add the unfinished period’s files to finish it.",
  batchClosed: "Nothing was left unfinished.",
  batchUnknown: "The add-on couldn't read whether the import is unfinished.",
  evaluationFailed: "Wealthfolio couldn't be read for this check.",
  settingsTitle: "Settings",
  settingsIntro: "The accounts this add-on keeps a saved history for.",
  noAccounts: "No account has a saved history yet.",
  accountsList: "Accounts with a saved history",
  accountsReadFailed: "Couldn't read the accounts with a saved history.",
  unfinished: "an import is unfinished",
  forgetting: "Forget didn't finish",
  unreadableRecord: "its saved record can't be read",
  release: "Release the unfinished import",
  forget: "Forget this account…",
  forgetConfirmTitle: "Forget this account?",
  forgetConfirm: "The add-on deletes its saved history of this account (not Wealthfolio's activities, which must already be deleted). The next drop into it is a first import, from the account's inception.",
  forgetYes: "Forget it",
  forgetNo: "Keep it",
  listingsTitle: "Confirmed listings",
  listingsReadFailed: "Couldn't read the confirmed listings.",
  lockedListing: "It has imported activities, so changing it takes steps",
  changeListing: "Change listing",
  // Said before the guide has looked: it alone establishes which accounts are affected, and asks about archived ones first.
  changeSteps: (symbol: string) => `If activities for ${symbol} are imported, changing its listing takes three steps:`,
  changeStepList: [
    "Pick the right listing here and choose Continue. If any account is archived, you're asked about those first.",
    "In Wealthfolio, delete this add-on's activities, only from the accounts the guide then lists as having them.",
    "Come back, choose Check again and switch. Then import again from inception the accounts whose saved history was forgotten.",
  ],
  changeArchived: "An archived account may hold trades for this listing. Pick the right listing here; the next step names the archived accounts.",
  listingNotChecked: "Not checked yet",
  listingChangesUnproven: "Couldn't check which listings can change. An account or its trades may be unavailable.",
  listingPrices: (symbol: string) => `Price symbol ${symbol}`,
  listingPriceSave: "Save the symbol mappings again in Market data so Wealthfolio can use them.",
  listingPriceHelp: "To change prices, open the security in Wealthfolio and choose Edit → Market data → Symbol mapping. Keep Automatic updates on and the contract multiplier at 1. Leave the exchange, currency and instrument type as they are. Changing these settings can block imports that use that security.",
  noListings: "No listing is confirmed yet.",
  noMatchingListings: "No listings match the filters.",
  checkingChange: "Checking whether this listing can change…",
  changeOpen: "Close the open card before changing this listing.",
  settingsBusy: "Settings is busy.",
  refreshAbout: "Reloads Settings from Wealthfolio: your accounts, the saved listings, and whether each has imported activities.",
  refreshAfter: "Press it after deleting activities or editing Market data in Wealthfolio.",
  closeChange: "Close",
  listingRecheck: "Listing changed; checking the files again.",
  listingChanged: "Listing changed.",
  clearAsset: "Clear the deleted asset from this security's listing",
  notCleared: "Wealthfolio doesn't say for certain that the asset is gone, so nothing was cleared.",
};

export const FORGET_OUTCOMES = {
  forgotten: "Forgotten: the add-on's saved history of this account is gone. Use Clear all before adding files from the account's inception.",
  nothing: "There's nothing to forget for this account.",
  activitiesRemain: (n: number) => `The account still has ${plural(n, "activity", "activities")} from this add-on. Delete this add-on's activities in Wealthfolio first, then forget it.`,
  accountHidden: "Wealthfolio doesn't list this account as active and not archived, so the add-on can't see that its activities are gone. Unarchive it, or make it active, first.",
  pending: (left: string) => `An import into this account may still finish. Try again in about ${left} (reloading the add-on starts the ten minutes again).`,
  stopped: "The account's saved record changed while Forget ran (perhaps in another tab), so it stopped. Try again.",
  failed: "Forget didn't finish: press Forget this account again.",
};

export const START_OVER = {
  title: "Start over",
  about: "Clears the add-on's import history and confirmed listings, to import again from the beginning.",
  open: "Start over…",
  reading: "Checking what's left in Wealthfolio…",
  unread: "Couldn't check what's left in Wealthfolio.",
  // What a screen reader hears of the panel, which says the rest.
  heardLeft: (names: string) => `These accounts still have activities this add-on imported: ${names}.`,
  heardArchived: "No activity this add-on imported is left in the accounts it can see. It can't see archived ones, and asks about them.",
  ready: "No activity this add-on imported is left in Wealthfolio's accounts.",
  clears: (listings: number) => `This clears the add-on's import history of every account Wealthfolio lists${listings > 0 ? ` and ${listings > 2 ? "all" : "the"} ${plural(listings, "confirmed listing")}` : ""}. It deletes no account or activity in Wealthfolio.`,
  instead: "You don't need this to import again with the same listings: delete the account in Wealthfolio, then add its files again. If only one listing is wrong, change it in the table above.",
  first: "First, in Wealthfolio, delete these accounts, or this add-on's activities in them:",
  linked: "Deleting an activity also deletes any activities linked to it, even in other accounts. Leave alone any group containing an activity you want to keep.",
  then: "Deleting an account deletes everything in it. When that's done, choose Check again.",
  archivedTitle: "Archived accounts",
  archived: "The add-on can't see activities in archived accounts. Unarchive any that holds activities this add-on imported (trades, deposits, dividends, charges), then choose Check again.",
  archivedNone: "None of these archived accounts holds an activity this add-on imported",
  clear: "Clear everything",
  again: "Check again",
  close: "Close",
};

export const START_OVER_OUTCOMES = {
  done: "Cleared: the import history of the accounts Wealthfolio lists, and the confirmed listings shown. Add your files from the account's inception to import again.",
  stopped: {
    "activities-remain": "An account has activities from this add-on again, so it stopped. Press Start over again before you delete any: it names the account, and what else a deletion takes with it.",
    archived: "The archived accounts changed, so it stopped. Press Start over again to check them.",
    unprovable: "Wealthfolio listed an account the add-on can't read, so it can't show that nothing is left. It stopped.",
    unchecked: "Everything shown was cleared, but the add-on couldn't check whether another tab confirmed a listing meanwhile. If one is left, it's listed above after a Refresh.",
    changed: "Something it was about to clear changed meanwhile (perhaps in another tab), so it stopped. Press Start over again to check what's left.",
  },
  account: (name: string, why: string) => `${name}: ${why}`,
  again: "Press Start over again to finish.",
};

export const RELEASE_OUTCOMES = {
  released: "Released: the unfinished import is cleared.",
  nothing: "There's no unfinished import to release.",
  submitted: "This import was handed to Wealthfolio, so it can't be released: drop the same files again to finish it.",
  rowsWritten: (n: number) => `This import already stored ${plural(n, "activity", "activities")}, so it can't be released: drop the same files again to finish it, or forget the account.`,
  historyChanged: "This account's imported activities changed, so what the import did can't be shown: it can't be released.",
  accountHidden: FORGET_OUTCOMES.accountHidden,
  stopped: "The account's saved record changed while the release ran (perhaps in another tab). Try again.",
};
