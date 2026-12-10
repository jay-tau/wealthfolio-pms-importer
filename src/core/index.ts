// Core (spec §2): pure functions from a Statement and stored state to a plan. No UI, no host calls.

export {
  build, isPendingOn, netUnitPrice, timeOf,
  type ActivityRow, type BuildResult, type BuiltActivity, type BuiltTrade, type Listing, type Listings, type Role, type TradeMetadata,
} from "./build.ts";
export { buildProblem, buildProblemDescriptions, type BuildProblem, type BuildProblemCode } from "./problems.ts";
export {
  RECORD_ID_PREFIX, nameHash, recordId,
  type DepositTuple, type RecordTuple, type RoundingTuple, type SttTuple, type TradeTuple,
} from "./record-id.ts";
export { sha256Hex } from "./sha256.ts";
export { DATE_CEILING, DATE_FLOOR, MAX_ORDER, activityTime, effectiveTimezone, inDateRange, isKnownTimezone, wallTime, type ActivityTime } from "./time.ts";
export {
  analyseDrop, commit, periodRefusal, recordWithBatch,
  type CommitResult, type DropAnalysis, type DropInput, type PendingTrade, type Refusal,
} from "./drop.ts";
export {
  intersect, intervalEquals, intervalStart, printedWalk, relaxedWalk, walkChecker, walkInterval, walkPasses,
  type IntervalEmpty, type IntervalStart, type IntervalWalk,
} from "./interval.ts";
export {
  HALF_PAISA, PAIRING_BUDGET, PAIRING_WORK_BUDGET, carryIns, rowClassKey, dueLegs, legCash, pairSettlements,
  type DueTrade, type Leg, type Pair, type Pairing,
} from "./pairing.ts";
export {
  addDays, batchStatus, compareOverlap, compareRows, duplicateIds, findGap, historyOrder, historyOrderViolations, fingerprintOf, timezoneMatches,
  type BatchStatus, type Differing, type Gap, type Overlap, type OverlapField,
} from "./periods.ts";
export { canonicalSeconds, compareInstants, instantSeconds } from "./instant.ts";
export { MAX_OFFSET, RETIMED_WINDOW, floorMs, inMargin, localDateOf, localSecondsOf, offsetText, recoveryTimes, wallMs, type RecoveryTimes } from "./recovery.ts";
export {
  ADDON_ID, MAX_GENERATION_LENGTH, MAX_STORAGE_KEY_LENGTH, MAX_SUBMISSION_ID_LENGTH, RANGE_DAYS, STORAGE_PAYLOAD_LIMIT,
  decodeDays, encodeDays, isValidGeneration, isValidSubmissionId, parseRecord, recordPayloadBytes, serializeRecord, storagePayloadBytes,
} from "./record.ts";
export { replaySet, type ReplayItem } from "./replay.ts";
export { Fraction } from "./fraction.ts";
export { Work, around, assign, assignToIntervals, type Assignment, type Matching, type Near } from "./assign.ts";
export { fifoQueuesForTests, fifoReplay, holdingOf, type Disposal, type FifoResult, type ReplayLot, type TradeRef } from "./fifo.ts";
export { footerMismatches, type FooterColumn, type FooterMismatch } from "./footers.ts";
export {
  CHECK_IDS, CHECK_TITLES, MATCHING_BUDGET, ORDER_SENSITIVE_NOTE, accountFindings, checkDrop, finding, findingDescriptions, matchingsForTests, problemReport,
  type AccountFacts, type CheckId, type CheckInput, type CheckReport, type CheckResult, type CheckStatus, type Finding, type FindingCode,
} from "./checks.ts";
export { computeRounding, roundingActivity, type RoundingDay, type RoundingResult } from "./rounding.ts";
export {
  ECONOMIC_FIELDS, accountKey, byInstant, canonicalInstant, committedIntervals, dayRanks, digestOf, economicDifferences,
  economicOfPlanned, economicOfStored, intervalKey, isPosted, planHash, storedCash, tradeMetadata,
  type AccountRecord, type Batch, type Economic, type EconomicField, type Interval, type StoredActivity, type StoredState,
} from "./stored.ts";
