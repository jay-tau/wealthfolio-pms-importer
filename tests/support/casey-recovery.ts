// Run in a child process with a bounded heap (tests/core-match-dense.test.ts), Codex 8 of round 8's
// review: recovery order between a saved row and an unsent row across local dates. Made-up figures.
//
// Antarctica/Casey went from +11 to +8 early on 5 March 2010 (local), so 4 March's 23:00–23:59 came
// twice: 4 March's 50,400th row (09:00:00 + 50,400 s = 23:00:00) is at +08:00, 15:00:00Z, while
// 5 March 00:00:01 at +11:00 is 13:00:01Z. A first import of 50,400 ₹1 deposits on 4 March and one
// on 5 March crashes with only the 5 March deposit saved, at 13:00:01Z (5 March locally). Recovery
// would send 4 March's rows, the last of them after it: refused before `import`.

import { readFileSync } from "node:fs";
import type { Listings } from "../../src/core/index.ts";
import { Decimal, type LedgerRow, type Statement, readDrop } from "../../src/wealthspectrum/index.ts";
import { analyse, emptyFake, importInto, storedFromPlan } from "./stored-fake.ts";

const TZ = "Antarctica/Casey";
const n = Number(process.argv[2] ?? 50_400);
const read = (p: string) => readFileSync("tests/fixtures/" + p, "utf8");
const base = readDrop(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"].map((f) => read(`s01-inception/${f}.csv`))).statement!;
const dep = base.ledger.find((r) => r.kind === "Cash Deposits")!;
const row = (date: string, k: number): LedgerRow => ({
  ...dep, tranDate: date, setDate: date, depWith: Decimal.of(1), balance: Decimal.of(k), source: { ...dep.source, record: 100_000 + k },
});
const ledger = [...Array.from({ length: n }, (_, i) => row("2010-03-04", i + 1)), row("2010-03-05", n + 1)];
const statement: Statement = { ...base, period: { from: "2010-03-04", to: "2010-03-05" }, trades: [], ledger, capitalFlows: [], openLots: [] };
delete statement.openingBalance;
const listings: Listings = {};

const t0 = performance.now();
const f = emptyFake();
const first = analyse(f, statement, listings, TZ).analysis;
const last4 = first.plan.filter((p) => p.localDate === "2010-03-04").at(-1)!;
const only5 = first.plan.find((p) => p.localDate === "2010-03-05")!;
importInto(f, first, [{ ...storedFromPlan(only5, TZ), instant: "2010-03-04T13:00:01Z" }], { crash: true });
const again = analyse(f, statement, listings, TZ).analysis;
console.log(JSON.stringify({
  n, ms: Math.round(performance.now() - t0), firstRefusals: first.refusals.map((r) => r.code), lastOrder: last4.order, lastInstant: last4.instant,
  savedLocalDate: f.activities[0].localDate, refusals: again.refusals,
}));
