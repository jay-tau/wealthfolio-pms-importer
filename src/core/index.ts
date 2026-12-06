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
export { DATE_CEILING, DATE_FLOOR, MAX_ORDER, activityTime, effectiveTimezone, inDateRange, wallTime, type ActivityTime } from "./time.ts";
