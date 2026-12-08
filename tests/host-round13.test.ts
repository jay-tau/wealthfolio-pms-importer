// Step 7, PR #8's review (CodeRabbit's threads and nitpicks, round 12's NITs): a test for each fix,
// each failing before it. Made-up accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, parseRecord } from "../src/core/index.ts";
import { evaluateDrop, importDrop } from "../src/host/index.ts";
import { type World, answerFirstRun, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];

const recordOf = (w: World, accountId: string): AccountRecord | undefined => {
  const t = w.host.storage.get(accountKey(accountId));
  return t === undefined ? undefined : parseRecord(t);
};

// ---------------------------------------------------------------------------------------------------
// CodeRabbit 4: a new mark, a new instant

test("CodeRabbit 4: a batch marked again in the same wall-clock millisecond, or with the clock set back, is marked a millisecond after its last mark", async () => {
  for (const back of [0, 5_000]) {
    const w = world();
    const accountId = await answerFirstRun(w, statementOf(S01));
    w.host.importMode = "short";
    await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    w.host.importMode = "normal";
    const mark = recordOf(w, accountId)!.batch!.submittedAt!;
    const marks: number[] = [];
    w.host.hooks.push((e) => {
      if (e.name !== "storageSet" || e.phase !== "after" || e.args[0] !== accountKey(accountId)) return;
      const b = parseRecord(String(e.args[1]))?.batch;
      if (b?.submittedAt !== undefined && b.settled !== true) marks.push(b.submittedAt);
    });
    // The recovery runs at once, the wall clock where it was (or set back).
    const deps = { ...w.deps, clock: { ...w.clock, now: () => w.clock.now() - back } };
    assert.equal((await importDrop(deps, await evaluateDrop(deps, accountId, statementOf(S01)))).kind, "imported", `${back}`);
    assert.deepEqual(marks, [mark + 1], `${back}`);
  }
});
