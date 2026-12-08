// Step 7, PR #8's review (CodeRabbit's threads and nitpicks, round 12's NITs): a test for each fix,
// each failing before it. Made-up accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, parseRecord } from "../src/core/index.ts";
import { confirmListing, evaluateDrop, importDrop, listingKey, listingOwnerKey, rankResults, readListing, serializeListing } from "../src/host/index.ts";
import { IND, TEX, type World, answerFirstRun, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];

const recordOf = (w: World, accountId: string): AccountRecord | undefined => {
  const t = w.host.storage.get(accountKey(accountId));
  return t === undefined ? undefined : parseRecord(t);
};
const madeUp = (symbol: string) => ({ symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", longName: "MADE-UP LTD" });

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

// ---------------------------------------------------------------------------------------------------
// CodeRabbit 9, 10: an owner key's repair and the old key's release read the mapping right before

const sameAgain = async () => {
  const w = world();
  const first = await rankResults(w.host, TEX, [madeUp("EXTEXA")]);
  assert.equal((await confirmListing(w.host, w.deps.locks, TEX, first.options[0])).ok, true);
  const second = (await rankResults(w.host, TEX, [madeUp("EXTEXB")])).options[0];
  const third = (await rankResults(w.host, TEX, [madeUp("EXTEXC")])).options[0];
  return { w, first: first.options[0], second, third };
};

test("CodeRabbit 9: the same listing confirmed again doesn't write its missing owner key once another tab has changed the mapping", async () => {
  const { w, first, third } = await sameAgain();
  const keyA = listingOwnerKey("XNSE", "EXTEXA");
  w.host.storage.delete(keyA);
  // Another tab changes the mapping to EXTEXC as the repair reads the (missing) owner key.
  w.host.hooks.push((e) => {
    if (e.name === "storageGet" && e.phase === "after" && e.args[0] === keyA && w.host.storage.get(listingKey(TEX))!.includes("EXTEXA")) {
      w.host.storage.set(listingKey(TEX), serializeListing(third.listing!));
      w.host.storage.set(listingOwnerKey("XNSE", "EXTEXC"), TEX);
    }
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, TEX, first), { ok: false, reason: "changed" });
  assert.equal(w.host.storage.has(keyA), false, "no owner key for a listing the ISIN no longer maps to");
});

test("CodeRabbit 9: a change's last repair doesn't write the new listing's owner key once another tab has changed the mapping again", async () => {
  const { w, second, third } = await sameAgain();
  const keyB = listingOwnerKey("XNSE", "EXTEXB");
  // Right after this tab's mapping write (EXTEXB), another tab changes it to EXTEXC and releases EXTEXB's key.
  let done = false;
  w.host.hooks.push((e) => {
    if (!done && e.name === "storageSet" && e.phase === "after" && e.args[0] === listingKey(TEX)) {
      done = true;
      w.host.storage.set(listingKey(TEX), serializeListing(third.listing!));
      w.host.storage.set(listingOwnerKey("XNSE", "EXTEXC"), TEX);
      w.host.storage.delete(keyB);
    }
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, TEX, second), { ok: false, reason: "changed" });
  assert.equal(w.host.storage.has(keyB), false);
  assert.equal((await readListing(w.host, TEX))!.symbol, "EXTEXC");
});

test("CodeRabbit 10: a change keeps the old listing's owner key once another tab has set the mapping back to it", async () => {
  const { w, first, second } = await sameAgain();
  const keyA = listingOwnerKey("XNSE", "EXTEXA");
  let done = false;
  w.host.hooks.push((e) => {
    if (!done && e.name === "storageSet" && e.phase === "after" && e.args[0] === listingKey(TEX)) {
      done = true;
      w.host.storage.set(listingKey(TEX), serializeListing(first.listing!));
    }
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, TEX, second), { ok: false, reason: "changed" });
  assert.equal(w.host.storage.get(keyA), TEX, "the mapping names EXTEXA: its owner key stays");
  // Another ISIN can't take EXTEXA.
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, IND, first), { ok: false, reason: "listing-taken" });
});
