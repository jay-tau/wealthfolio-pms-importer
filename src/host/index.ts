// Host layer (spec §2): reads Wealthfolio, normalises what it reads, keeps the add-on's storage, asks
// the first-run questions, and runs the write protocol, recovery and "Forget this account". The core
// stays pure; everything here goes through the host port (port.ts).

export * from "./port.ts";
export { sdkPort } from "./sdk.ts";
export { type HostDeps, IMPORT_CLIENT_BUDGET_MS, IMPORT_SETTLED_MS, PendingHolds, SEND_TRANSIT_MARGIN_MS, SEND_WINDOW_MS, hostDeps, pendingHolds } from "./deps.ts";
export {
  type RustDecimal, effectiveContractMultiplier, isOne, isPositive, rustDecimalF64, rustDecimalFromF64, rustDecimalFromStr,
} from "./rust-decimal.ts";
export { HostError, type HostErrorCode, type HostErrorWhere, asHostError, hostErrorTexts } from "./errors.ts";
export { ADDON_ID, KeyedQueue, type LockManagerLike, accountLockKey, accountLocks, pageLocks, webLockName } from "./lock.ts";
export { RECORD_PREFIX, type Normalised, isAddonRow, normaliseActivities } from "./normalise.ts";
export {
  type RecordRead, SALT_KEY, STORAGE_KEY, UNREADABLE_RECORD, clientKey, ensureSalt, parseInterval, reachableRecord, readIntervals, readRecord, readSalt, serializeInterval,
  storageDelete, storageRead, storageWrite, writeInterval, writeRecord,
} from "./storage.ts";
export {
  type AccountChoices, type AccountList, type Accounting, type ChooseResult, type CreateResult, type NotOfferedReason, ACCOUNT_ID, accountChoices, accountFacts,
  CREATE_SETTLED_MS, chooseAccount, createAccount, createPending, findAccount, listActivitiesOf, parseAccounting, readAccounts, reconcileCreate, rememberedAccount, serdeJsonValue,
  validAccountId, wellFormedAccount,
} from "./accounts.ts";
export {
  type AssetIssue, type ChangeBlock, type ClearResult, type ConfirmResult, type ListingOption, type ListingSuggestions, type OptionIssue, type ProfileRead,
  type MappingStatus, type SecurityClass, type StoredListing, FUND_QUOTE_TYPES, INDEX_KEY, INR, LISTINGS_LOCK, NSE_MIC, SHARE_QUOTE_TYPES, SUPPORTED_TYPES, assetIssue, assetOwner,
  assetOwnerKey, canonicalInstrumentType, changeBlock, clearDeletedAsset, confirmListing, coreListing, currentBseScrip, hasImportedActivities, isinClass, kindOf, listMappings, listingKey, listingNameKey, listingOf, listingOwner, listingOwnerKey, parseListing,
  multiplierIsOne, rankResults, readIndex, readListing, readListings, readMappingDetails, readMappingStatuses, readProfile, readSettingsAccounts, recordAssetId, recordAssetIdHeld, repairListing, resultClass, sameListing, searchListings,
  serializeListing, suggestListings, supportedKind, toCoreListings, tradedIsins, validAssetId, validListing,
} from "./listings.ts";
export { type Blocker, type Evaluation, HOLDINGS_VERIFIABLE, canonical, evaluateDrop, holdingsVerifiable, periodGateReport } from "./evaluate.ts";
export { BLOCKER_TEXTS, blockerText } from "./blockers.ts";
export {
  type ExpectedHoldings, type ImportOutcome, type ImportStage, HOLDINGS_POLL_MS, HOLDINGS_TIMEOUT_MS, HOLDINGS_TOLERANCE, checkSummary, expectedHoldings,
  floatDecimal, holdingsMatch, importDrop, importPayload,
} from "./protocol.ts";
export { type ForgetOutcome, type ReleaseOutcome, forgetAccount, releaseBatch } from "./forget.ts";
export { type StartOverOutcome, type StartOverReview, type StartOverStop, reviewStartOver, startOver } from "./start-over.ts";
export { type FirstRunState, type ListingQuestion, firstRunState } from "./first-run.ts";
