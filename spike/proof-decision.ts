import { isDeepStrictEqual } from "node:util";
import { CHECK_IDS } from "../src/core/index.ts";

export interface DropCheck {
  checks: { check: string; status: string; refusals: string[] }[];
  refusals: string[];
  hostRefusals: string[];
}
export interface DropExpected extends DropCheck {
  drop: number;
  importable: boolean;
  activities: Record<string, number>;
  outcome: string;
}
interface UploadView { period: string | null; reports: Record<string, number> }
export interface Verdict { verdict: string }

export function phaseAPasses(drops: readonly DropExpected[]): boolean {
  return drops.length > 0 && drops.every((drop) => drop.outcome === (drop.importable ? "imported" : "refused"));
}

export function compareDrop(want: DropExpected, upload: UploadView, got: { outcome: string; check?: DropCheck & UploadView }, delta: Record<string, number>) {
  const { drop, importable } = want;
  const { outcome } = got;
  let field;
  if (outcome !== (importable ? "imported" : "refused")) field = "outcome";
  else if (!got.check || !isDeepStrictEqual(got.check.checks.map((c) => c.check), [...CHECK_IDS])
    || !isDeepStrictEqual(want.checks, got.check.checks)) field = "checks";
  else if (!isDeepStrictEqual(want.refusals, got.check.refusals)) field = "refusals";
  else if (!isDeepStrictEqual(want.hostRefusals, got.check.hostRefusals)) field = "hostRefusals";
  else if (upload.period !== got.check.period) field = "period";
  else if (!isDeepStrictEqual(upload.reports, got.check.reports)) field = "reports";
  else if (!isDeepStrictEqual(importable ? want.activities : {}, delta)) field = "activities";
  return field ? { drop, outcome, field, verdict: "FAIL" } : { drop, outcome, verdict: "PASS" };
}

export function phaseBPasses(phase: { drops: Verdict[]; comparisons: Verdict[]; consoleMatches: number }, drops: number, accounts: number): boolean {
  return phase.drops.length === drops && phase.comparisons.length === 1 + accounts * 5
    && phase.consoleMatches === 0 && [...phase.drops, ...phase.comparisons].every((r) => r.verdict === "PASS");
}
export const proofExit = (a: string, b: string, outputOk: boolean, offline: boolean): number =>
  a === "PASS" && (b === "PASS" || offline && b === "NOT RUN") && outputOk ? 0 : 1;
