// WealthSpectrum reports → Statement (spec §2, §2.1). Pure functions, no host calls.

export { Decimal, sum, type RoundingMode } from "./decimal.ts";
export { isIsin, normaliseName, parseDate, parseNumber } from "./csv.ts";
export { readReport, type FileResult } from "./detect.ts";
export { readDrop, type Drop, type DropText } from "./drop.ts";
export { REPORT_NAMES, UNSUPPORTED, problem, type Problem, type ProblemCode, type ReportKind } from "./problems.ts";
export type * from "./types.ts";
