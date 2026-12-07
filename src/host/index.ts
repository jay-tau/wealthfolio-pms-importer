// Host layer (spec §2): reads Wealthfolio, normalises what it reads, keeps the add-on's storage, asks
// the first-run questions, and runs the write protocol, recovery and "Forget this account". The core
// stays pure; everything here goes through the host port (port.ts).

export * from "./port.ts";
export { sdkPort } from "./sdk.ts";
export { type HostDeps, hostDeps } from "./deps.ts";
export { HostError, type HostErrorCode, type HostErrorWhere, asHostError, hostErrorTexts } from "./errors.ts";
export { KeyedQueue, accountLockKey, accountLocks } from "./lock.ts";
export { RECORD_PREFIX, type Normalised, isAddonRow, normaliseActivities } from "./normalise.ts";
export {
  type RecordRead, SALT_KEY, STORAGE_KEY, UNREADABLE_RECORD, clientKey, ensureSalt, parseInterval, readIntervals, readRecord, readSalt, serializeInterval,
  storageDelete, storageRead, storageWrite, writeInterval, writeRecord,
} from "./storage.ts";
export {
  type AccountChoices, type ChooseResult, type NotOfferedReason, accountChoices, accountFacts, addonRowCount, chooseAccount, createAccount, findAccount,
  listAccounts, listActivitiesOf, rememberedAccount,
} from "./accounts.ts";
export {
  type AssetIssue, type ConfirmResult, type ListingOption, type ListingSuggestions, type OptionIssue, type StoredListing, INR, NSE_MIC,
  assetIssue, assetOwner, assetOwnerKey, canonicalInstrumentType, confirmListing, coreListing, hasImportedActivities, kindFits, listingKey, listingOf,
  listingOwner, listingOwnerKey, parseListing, rankResults, readListing, readListings, recordAssetId, sameListing, searchListings, serializeListing,
  suggestListings, toCoreListings, tradedIsins,
} from "./listings.ts";
export { type Blocker, type Evaluation, canonical, evaluateDrop } from "./evaluate.ts";
export {
  type ExpectedHoldings, type ImportOutcome, type ImportStage, HOLDINGS_POLL_MS, HOLDINGS_TIMEOUT_MS, HOLDINGS_TOLERANCE, checkSummary, expectedHoldings,
  floatDecimal, holdingsMatch, importDrop, importPayload,
} from "./protocol.ts";
export { type ForgetOutcome, forgetAccount } from "./forget.ts";
export { type FirstRunState, type ListingQuestion, firstRunState } from "./first-run.ts";
