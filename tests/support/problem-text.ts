import assert from "node:assert/strict";
import { problem, REPORT_NAMES, type Problem } from "../../src/wealthspectrum/index.ts";

export function assertProblemText(p: Problem): void {
  const fixed = problem(p.code, p).message;
  const day = "\\d{2}/\\d{2}/\\d{4}";
  const reference = "(?:Transaction Statement|Bank Book|Capital Register)";
  if (p.code === "period-differs" || p.code === "as-of-differs") {
    assert.ok(p.message.startsWith(fixed + " "));
    const report = REPORT_NAMES[p.report!];
    const detail = p.message.slice(fixed.length + 1);
    const pattern = p.code === "period-differs"
      ? `^${report} covers ${day}–${day}; the ${reference} covers ${day}–${day}\\.$`
      : `^${report} is as of ${day}; the ${reference} ends ${day}\\.$`;
    assert.match(detail, new RegExp(pattern));
  } else {
    assert.equal(p.message, fixed);
  }
}
