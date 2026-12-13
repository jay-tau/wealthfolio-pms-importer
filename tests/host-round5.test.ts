// Step 7, round 5 review: a test for each fix (C1–C24, the stricter change sweep's findings), each
// failing before it. Made-up accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, intervalKey, parseRecord, serializeRecord } from "../src/core/index.ts";
import { FakeHost } from "../src/host/fake.ts";
import {
  HOLDINGS_POLL_MS, IMPORT_SETTLED_MS, INDEX_KEY, KeyedQueue, SEND_WINDOW_MS, assetOwnerKey, confirmListing, createAccount, createPending, evaluateDrop,
  firstRunState, forgetAccount, importDrop, listingKey, listingOwnerKey, rankResults, readIndex, readListing, reconcileCreate, serializeListing, suggestListings,
} from "../src/host/index.ts";
import { probe } from "../src/host/probe.ts";
import { IND, POW, TEX, type World, answerFirstRun, restart, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S02 = ["s02-overlap/transaction-statement.csv", "s02-overlap/bank-book.csv", "s02-overlap/open-lots.csv", "s02-overlap/capital-gain-loss.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];

const recordOf = (w: World, accountId: string): AccountRecord | undefined => {
  const t = w.host.storage.get(accountKey(accountId));
  return t === undefined ? undefined : parseRecord(t);
};
async function inception() {
  const w = world();
  return { w, accountId: await answerFirstRun(w, statementOf(S01)) };
}
async function afterS01() {
  const { w, accountId } = await inception();
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "imported");
  return { w, accountId };
}
const madeUp = (symbol: string) => ({ symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", longName: "MADE-UP LTD" });
const imports = (w: World, base: number) => w.host.calls.slice(base).filter((c) => c === "importActivities").length;
/** A mark (unsettled) being written to the account's record. */
const isMark = (w: World, accountId: string, e: { name: string; phase: string; args: readonly unknown[] }) =>
  e.name === "storageSet" && e.args[0] === accountKey(accountId) && (() => {
    const r = parseRecord(String(e.args[1]));
    return r?.batch?.submittedAt !== undefined && r.batch.settled !== true;
  })();

// ---------------------------------------------------------------------------------------------------
// C1: nothing is sent once the client's budget no longer fits the hold

test("C1: a run that reaches `import` more than four minutes after its mark sends nothing, and the batch stays marked", async () => {
  // The client's 300 s budget and a minute's transit inside the ten-minute hold: four minutes.
  assert.equal(SEND_WINDOW_MS, 240_000);
  for (const delay of [240_000, 240_001]) {
    const { w, accountId } = await inception();
    w.host.hooks.push((e) => {
      if (e.phase === "after" && isMark(w, accountId, e)) w.clock.advance(delay);
    });
    const base = w.host.calls.length;
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
    if (delay === 240_000) {
      assert.equal(o.kind, "imported", "four minutes exactly: the budget still fits");
      continue;
    }
    assert.ok(o.kind === "failed" && o.error.code === "import-late", JSON.stringify(o));
    assert.equal(imports(w, base), 0);
    const b = recordOf(w, accountId)!.batch!;
    assert.ok(b.submittedAt !== undefined && b.settled !== true, "marked, not settled");
  }
});

// ---------------------------------------------------------------------------------------------------
// C2: an unreadable record waits

test("C2: Forget of a marked record made unreadable waits ten minutes from its first sight, then deletes only the record", async () => {
  const { w, accountId } = await afterS01();
  w.host.importMode = "late";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  w.host.importMode = "normal";
  w.host.abandon();
  // Re-spaced: the exact-text rule makes it unreadable, its mark unseen.
  const text = w.host.storage.get(accountKey(accountId))!;
  const respaced = JSON.stringify(JSON.parse(text), null, 1);
  w.host.storage.set(accountKey(accountId), respaced);
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  const keys = [...w.host.storage.keys()].filter((k) => k.startsWith("interval:"));
  const r = restart(w);
  const o = await forgetAccount(r.deps, accountId);
  assert.deepEqual(o, { kind: "import-pending", waitMs: IMPORT_SETTLED_MS, unreadable: true });
  assert.equal(w.host.storage.get(accountKey(accountId)), respaced, "nothing deleted while it may be pending");
  r.clock.advance(IMPORT_SETTLED_MS - 1);
  assert.equal((await forgetAccount(r.deps, accountId)).kind, "import-pending");
  r.clock.advance(1);
  assert.deepEqual(await forgetAccount(r.deps, accountId), { kind: "forgotten" });
  assert.ok(keys.every((k) => w.host.storage.has(k)), "its interval keys are left alone");
});

// ---------------------------------------------------------------------------------------------------
// C4: committed interval keys are never written

test("C4: a committed key deleted during the wait isn't written back, and nothing is published", async () => {
  const { w, accountId } = await afterS01();
  const to = recordOf(w, accountId)!.to!;
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S02));
  assert.ok(screen.importable);
  const overlap = Object.keys(screen.analysis!.intervals).filter((d) => d <= to);
  assert.ok(overlap.length > 0, "the drop overlaps a committed ledger date");
  const key = intervalKey(accountId, recordOf(w, accountId)!.generation, overlap.at(-1)!);
  assert.ok(w.host.storage.has(key));
  w.host.hooks.push((e) => {
    if (e.name === "holdings" && e.phase === "before") w.host.storage.delete(key);
  });
  const o = await importDrop(w.deps, screen);
  assert.equal(o.kind, "failed");
  assert.equal(w.host.storage.has(key), false, "not written back");
  assert.equal(recordOf(w, accountId)!.to, to, "nothing published");
});

// ---------------------------------------------------------------------------------------------------
// C5: asset recording rests on its own validation groups

test("C5: a trade flagged for review while the assets are resolved records no asset", async () => {
  const { w, accountId } = await inception();
  assert.equal((await readListing(w.host, IND))!.assetId, undefined);
  let flagged = false;
  w.host.hooks.push((e) => {
    if (e.name === "assetProfile" && e.phase === "before" && w.host.calls.includes("importActivities") && !flagged) {
      flagged = true;
      for (const r of w.host.rows) if (r.accountId === accountId && (r.activityType === "BUY" || r.activityType === "SELL")) r.needsReview = true;
    }
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.ok(flagged);
  assert.equal(o.kind, "failed");
  assert.equal((await readListing(w.host, IND))!.assetId, undefined, "no binding on a flagged trade's word");
  const listing = (await readListing(w.host, IND))!;
  const asset = w.host.assets.find((a) => a.symbol === listing.symbol)!;
  assert.equal(w.host.storage.has(assetOwnerKey(asset.id)), false, "not even the owner key: its group read the rows first");
});

test("C5: a trade flagged for review between the owner key's write and the mapping's records no asset", async () => {
  const { w, accountId } = await inception();
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("asset:")) {
      for (const r of w.host.rows) if (r.accountId === accountId && (r.activityType === "BUY" || r.activityType === "SELL")) r.needsReview = true;
    }
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "failed");
  assert.equal((await readListing(w.host, IND))!.assetId, undefined);
});

test("C5: an asset no longer the listing when its recording's group reads it records nothing", async () => {
  const { w, accountId } = await inception();
  let reads = 0;
  w.host.hooks.push((e) => {
    // The recording's own read-back (the second after import) runs just before its profile read.
    if (e.name === "listActivities" && e.phase === "before" && w.host.calls.includes("importActivities") && ++reads === 2) {
      const listing = JSON.parse(w.host.storage.get(listingKey(IND))!) as { symbol: string };
      w.host.assets.find((a) => a.symbol === listing.symbol)!.symbol = `${listing.symbol}Z`;
    }
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "failed");
  assert.equal((await readListing(w.host, IND))!.assetId, undefined);
});

// ---------------------------------------------------------------------------------------------------
// C6, C22: the holdings fallback

/** A recovery with nothing left to send: the first attempt stored every row and failed before publishing. */
async function noSendRecovery() {
  const { w, accountId } = await inception();
  w.host.hooks.push((e) => {
    if (e.name === "holdings" && e.phase === "before") throw new Error("unreachable");
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "failed");
  w.host.hooks = [];
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.equal(screen.analysis!.toSend.length, 0);
  return { w, accountId, screen };
}

test("C6: a second matching read counts only if it began a poll after the first match, however late its reply", async () => {
  const { w, screen } = await noSendRecovery();
  let reads = 0;
  w.host.hooks.push((e) => {
    if (e.name !== "holdings") return;
    // The first match wakes the wait at once (an event); the second read's reply takes two seconds.
    if (e.phase === "after" && reads === 1) w.host.emitComplete();
    if (e.phase === "before" && ++reads === 2) w.clock.advance(HOLDINGS_POLL_MS);
  });
  assert.equal((await importDrop(w.deps, screen)).kind, "imported");
  assert.equal(reads, 3, "the late reply didn't decide; a read begun a poll later did");
});

test("C22 (X11): events a second apart don't move the first match on: a read begun two seconds after it decides", async () => {
  const { w, screen } = await noSendRecovery();
  let reads = 0;
  w.host.hooks.push((e) => {
    if (e.name !== "holdings" || e.phase !== "after") return;
    // Each matching reply takes a second, and an event (another account's, say) wakes the next read.
    reads++;
    w.clock.advance(1_000);
    w.host.emitComplete();
  });
  assert.equal((await importDrop(w.deps, screen)).kind, "imported", "not timed out: the first match stands");
  // The first match seen at 1 s; reads begun at 1 and 2 s are too soon; the one begun at 3 s decides.
  assert.equal(reads, 4);
});

// ---------------------------------------------------------------------------------------------------
// C7: a hold starts at the first read of the mark

test("sweep: the final guard reads the profiles after the owners: manual pricing set while it reads the owners is seen", async () => {
  const { w, accountId } = await afterS01();
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  const powAsset = (await readListing(w.host, POW))!.assetId!;
  let guard = false;
  probe.group = (name) => {
    if (name === "import") guard = true;
  };
  // After the guard's account read come the asset checks: the switch lands on their owner reads.
  let checks = false;
  w.host.hooks.push((e) => {
    if (guard && e.name === "listAccounts" && e.phase === "after") checks = true;
    if (checks && e.name === "storageGet" && e.phase === "before" && String(e.args[0]).startsWith("asset:")) w.host.assets.find((a) => a.id === powAsset)!.quoteMode = "MANUAL";
  });
  const base = w.host.calls.length;
  try {
    assert.equal((await importDrop(w.deps, screen)).kind, "failed");
  } finally {
    probe.group = undefined;
  }
  assert.equal(imports(w, base), 0);
  assert.equal(w.host.quotes.length, 0);
});

test("C2: an unreadable record's ten minutes start at the session's first sight of it, an evaluation's too", async () => {
  const { w, accountId } = await afterS01();
  w.host.storage.set(accountKey(accountId), JSON.stringify(JSON.parse(w.host.storage.get(accountKey(accountId))!), null, 1));
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  const r = restart(w);
  const screen = await evaluateDrop(r.deps, accountId, statementOf(S03));
  assert.equal(screen.importable, false);
  r.clock.advance(IMPORT_SETTLED_MS);
  assert.deepEqual(await forgetAccount(r.deps, accountId), { kind: "forgotten" }, "ten minutes since the evaluation saw it");
});

test("C7: a recovery's hold runs from the session's first read of the mark, even when that evaluation fails later", async () => {
  const { w, accountId } = await afterS01();
  w.host.importMode = "late";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  w.host.importMode = "normal";
  w.host.abandon();
  // A later session: the mark long ago by the wall clock; only its own ten minutes count.
  w.clock.advance(IMPORT_SETTLED_MS);
  const r = restart(w);
  let failed = false;
  w.host.hooks.push((e) => {
    if (e.name === "listActivities" && e.phase === "before" && !failed) {
      failed = true;
      throw new Error("unreachable");
    }
  });
  await assert.rejects(evaluateDrop(r.deps, accountId, statementOf(S03)));
  w.host.hooks = [];
  r.clock.advance(IMPORT_SETTLED_MS);
  const screen = await evaluateDrop(r.deps, accountId, statementOf(S03));
  assert.equal(screen.blockers.some((b) => b.code === "import-pending"), false, "ten minutes since the first read: no longer held");
});

// ---------------------------------------------------------------------------------------------------
// C9: asset IDs are text, any text

test("C9: an asset ID with an interior NUL is recovered as it is", async () => {
  const { w, accountId } = await inception();
  const listing = (await readListing(w.host, IND))!;
  w.host.addAsset({ id: "ind\u0000x", symbol: listing.symbol, name: "MADE-UP" });
  // The import lands; recording the asset is interrupted.
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "before" && String(e.args[0]) === assetOwnerKey("ind\u0000x")) throw new Error("crash");
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)))).kind, "failed");
  w.host.hooks = [];
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.deepEqual(screen.blockers.filter((b) => b.code === "asset-unmapped"), [], "found, not lost at the NUL");
  assert.equal((await importDrop(w.deps, screen)).kind, "imported");
  assert.equal((await readListing(w.host, IND))!.assetId, "ind\u0000x");
});

test("C9: an asset whose ID reads like the old sentinel is checked like any other: a manually priced one is refused", async () => {
  const { w, accountId } = await inception();
  const listing = (await readListing(w.host, IND))!;
  w.host.addAsset({ id: "\u0000new", symbol: listing.symbol, name: "MADE-UP", quoteMode: "MANUAL" });
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.notEqual(o.kind, "imported");
  assert.equal(imports(w, base), 0);
  assert.equal(w.host.quotes.length, 0);
});

// ---------------------------------------------------------------------------------------------------
// C10, C11, C12: a confirmation's final group

/** TEX confirmed to EXTEXA after S01; a change to EXTEXB offered. */
async function changeSetup() {
  const { w, accountId } = await afterS01();
  const first = await rankResults(w.host, TEX, [madeUp("EXTEXA")]);
  assert.equal((await confirmListing(w.host, w.deps.locks, TEX, first.options[0])).ok, true);
  const second = (await rankResults(w.host, TEX, [madeUp("EXTEXB")])).options[0];
  return { w, accountId, second };
}

test("C10: an imported asset taking the old listing's identity during the owner write stops a mapping change", async () => {
  const { w, second } = await changeSetup();
  const before = w.host.storage.get(listingKey(TEX));
  const ind = w.host.assets.find((a) => a.id === (w.host.storage.get(listingKey(IND)) && JSON.parse(w.host.storage.get(listingKey(IND))!).assetId))!;
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && e.args[0] === listingOwnerKey("XNSE", "EXTEXB")) ind.symbol = "EXTEXA";
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, TEX, second), { ok: false, reason: "imported" });
  assert.equal(w.host.storage.get(listingKey(TEX)), before);
});

test("C11: another ISIN claiming the chosen existing asset during the owner write stops the confirmation", async () => {
  const w = world();
  const pow = await suggestListings(w.host, POW, "EXAMPLE POWER LTD");
  assert.equal((await confirmListing(w.host, w.deps.locks, POW, pow.options[pow.preselected!])).ok, true);
  const asset = w.host.addAsset({ symbol: "EXIND", name: "EXAMPLE INDUSTRIES LTD" });
  const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
  const option = s.options.find((o) => o.result.existingAssetId === asset.id)!;
  assert.ok(option);
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("listing:")) {
      w.host.storage.set(assetOwnerKey(asset.id), POW);
      const m = readListingSync(w.host, POW)!;
      w.host.storage.set(listingKey(POW), serializeListing({ ...m, assetId: asset.id }));
    }
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, IND, option), { ok: false, reason: "asset-taken" });
  assert.equal(w.host.storage.has(listingKey(IND)), false);
});

test("C12: the index losing the ISIN during the owner write stops the mapping; reconfirming repairs a missing entry", async () => {
  const w = world();
  const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
  const option = s.options[s.preselected!];
  let removed = false;
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("listing:") && !removed) {
      removed = true;
      w.host.storage.set(INDEX_KEY, "[]");
    }
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, IND, option), { ok: false, reason: "changed" });
  assert.equal(w.host.storage.has(listingKey(IND)), false);
  w.host.hooks = [];
  assert.equal((await confirmListing(w.host, w.deps.locks, IND, option)).ok, true);
  // Confirmed; the entry goes (as only a hand could take it); the same listing again repairs it.
  w.host.storage.set(INDEX_KEY, "[]");
  assert.equal((await confirmListing(w.host, w.deps.locks, IND, option)).ok, true);
  assert.deepEqual(await readIndex(w.host), [IND]);
});

// ---------------------------------------------------------------------------------------------------
// C13: first run asks when the listing isn't the ISIN's own

test("C13: a listing whose owner key names another ISIN gets its card", async () => {
  const w = world();
  await answerFirstRun(w, statementOf(S01));
  const ind = (await readListing(w.host, IND))!;
  w.host.storage.set(listingOwnerKey(ind.exchangeMic, ind.symbol), POW);
  // Believed: POW's mapping names IND's listing too (two mappings with one listing, by hand).
  const pow = (await readListing(w.host, POW))!;
  w.host.storage.set(listingKey(POW), serializeListing({ ...ind, assetId: pow.assetId }));
  const st = await firstRunState(w.deps, statementOf(S01));
  assert.ok(st.listingQuestions.some((q) => q.isin === IND));
  assert.equal(st.done, false);
});

test("C12: a change of an ISIN whose index entry went missing adds it back, and the mapping changes", async () => {
  const { w, second } = await changeSetup();
  w.host.storage.set(INDEX_KEY, JSON.stringify((await readIndex(w.host)).filter((x) => x !== TEX)));
  assert.equal((await confirmListing(w.host, w.deps.locks, TEX, second)).ok, true);
  assert.ok((await readIndex(w.host)).includes(TEX));
  assert.equal((await readListing(w.host, TEX))!.symbol, "EXTEXB");
});

// ---------------------------------------------------------------------------------------------------
// C14: a create is pending from its dispatch

test("C14: a second create queued behind one whose reply is lost sends nothing", async () => {
  const host = new FakeHost();
  host.createMode = "late";
  const locks = new KeyedQueue();
  const fp = "f".repeat(64);
  const [a, b] = await Promise.all([createAccount(host, locks, fp, "PMS"), createAccount(host, locks, fp, "PMS")]);
  assert.equal(a.ok, false);
  assert.ok(!a.ok && a.reason === "uncertain");
  assert.deepEqual(b, { ok: false, reason: "pending", name: "PMS" });
  assert.equal(host.calls.filter((c) => c === "createAccount").length, 1);
  assert.equal(createPending(locks, fp), true);
});

test("C14: a pending create is settled only by a saved choice or expiry: no new account, offered or not, proves it landed", async () => {
  const host = new FakeHost();
  host.createMode = "late";
  const locks = new KeyedQueue();
  const fp = "f".repeat(64);
  const clock = { monotonic: () => 0 };
  await createAccount(host, locks, fp, "PMS", clock);
  const pms = { id: "acct-late", name: "PMS" } as never;
  const offered = (o: unknown[], n: unknown[]) => ({ accountQuestion: { offered: o.map((account) => ({ account, kind: "empty" })), notOffered: n.map((account) => ({ account, reason: "not-empty" })) } }) as never;
  assert.equal(reconcileCreate(locks, fp, offered([], [pms]), 1), "PMS", "a new PMS account not offered proves nothing");
  assert.equal(reconcileCreate(locks, fp, offered([pms], []), 1), "PMS", "nor one offered: another client may have made it");
  assert.equal(reconcileCreate(locks, fp, { account: {} }, 1), undefined, "a saved choice: settled");
  await createAccount(host, locks, fp, "PMS", clock);
  assert.equal(reconcileCreate(locks, fp, {}, 120_000 - 1), "PMS");
  assert.equal(reconcileCreate(locks, fp, {}, 120_000), undefined, "exactly two minutes: settled");
  await createAccount(host, locks, fp, "PMS", clock);
  assert.equal(reconcileCreate(locks, fp, {}, 120_000 + 1), undefined, "a read begun two minutes after: settled");
});

// ---------------------------------------------------------------------------------------------------
// C20, C21: the fake's fidelity

test("C20: the fake withholds an account's holdings until they're calculated, then shows them, empty or not; one with nothing to calculate has none", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  // No snapshot, no activity (Codex r15 6): nothing to calculate, so no holdings rather than pending.
  assert.deepEqual(await host.holdings(a.id), []);
  host.autoRecalculate = false;
  host.addForeignRow(a.id);
  await assert.rejects(host.holdings(a.id), /HoldingsPending/);
  host.recalculate(a.id);
  assert.ok(Array.isArray(await host.holdings(a.id)));
});

test("C21: a reply is copied before after-hooks run, and activities come newest first", async () => {
  const host = new FakeHost();
  const a = host.addAccount();
  host.hooks.push((e) => {
    if (e.name === "listAccounts" && e.phase === "after") host.accounts[0].isArchived = true;
  });
  const listed = await host.listAccounts();
  assert.equal(listed[0].isArchived, false, "a later change doesn't reach back into the reply");
  host.hooks = [];
  host.addForeignRow(a.id, { date: "2026-11-16T03:30:00+00:00" });
  host.addForeignRow(a.id, { date: "2026-11-18T03:30:00+00:00" });
  host.addForeignRow(a.id, { date: "2026-11-17T03:30:00+00:00" });
  host.accounts[0].isArchived = false;
  assert.deepEqual((await host.listActivities(a.id)).map((r) => r.date.slice(0, 10)), ["2026-11-18", "2026-11-17", "2026-11-16"]);
});

// ---------------------------------------------------------------------------------------------------
// C23, C24: the final guard's survivors

test("C23: a manually priced asset made for a later unresolved security before the final checkImport: nothing sent, no quote", async () => {
  const { w, accountId } = await inception();
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  const pow = (await readListing(w.host, POW))!;
  let checks = 0;
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "before" && ++checks === 2) w.host.addAsset({ symbol: pow.symbol, name: "MADE-UP NEW", quoteMode: "MANUAL" });
  });
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, screen);
  assert.ok(o.kind === "failed" && (o.error.code === "asset-manual" || o.error.code === "asset-appeared"), JSON.stringify(o));
  assert.equal(imports(w, base), 0);
  assert.equal(w.host.quotes.length, 0);
});

test("C24: a committed interval key deleted during checkImport sends nothing", async () => {
  const { w, accountId } = await afterS01();
  const r = recordOf(w, accountId)!;
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  const committed = r.intervalDates.filter((d) => d <= r.to!).at(-1)!;
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "before") w.host.storage.delete(intervalKey(accountId, r.generation, committed));
  });
  const base = w.host.calls.length;
  assert.equal((await importDrop(w.deps, screen)).kind, "failed");
  assert.equal(imports(w, base), 0);
});

// ---------------------------------------------------------------------------------------------------
// The stricter sweep's findings

test("sweep: a created account given a foreign row before its choice is saved isn't remembered", async () => {
  const host = new FakeHost();
  const fp = "f".repeat(64);
  host.hooks.push((e) => {
    if (e.name === "createAccount" && e.phase === "after") host.addForeignRow((e.result as { id: string }).id);
  });
  const r = await createAccount(host, new KeyedQueue(), fp, "PMS");
  assert.ok(!r.ok && r.reason === "unusable", JSON.stringify(r));
  assert.equal(host.storage.has(`client:${fp}`), false);
});

test("sweep: a confirmation ends with the repair a reconfirmation makes: an owner key gone since it was written is written again", async () => {
  const w = world();
  const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
  const option = s.options[s.preselected!];
  const owner = listingOwnerKey(option.listing!.exchangeMic, option.listing!.symbol);
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && e.args[0] === listingKey(IND)) w.host.storage.delete(owner);
  });
  assert.equal((await confirmListing(w.host, w.deps.locks, IND, option)).ok, true);
  assert.equal(w.host.storage.get(owner), IND);
});

test("sweep: a recovery that sends only a cash row still re-reads the assets step 1 checked", async () => {
  const { w, accountId } = await afterS01();
  w.host.importMode = "short";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  w.host.importMode = "normal";
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  const sent = screen.analysis!.toSend.map((i) => screen.analysis!.plan[i].row.activityType);
  assert.ok(sent.length > 0, "a row goes out");
  assert.ok(sent.every((t) => t !== "BUY" && t !== "SELL"), "only cash goes out");
  const powAsset = (await readListing(w.host, POW))!.assetId!;
  let guard = false;
  probe.group = (name) => {
    if (name === "import") guard = true;
  };
  let changed = false;
  w.host.hooks.push((e) => {
    if (guard && !changed && e.name === "listAccounts" && e.phase === "before") {
      w.host.assets.find((a) => a.id === powAsset)!.symbol = "EXPOWZ";
      changed = true;
    }
  });
  const base = w.host.calls.length;
  let o;
  try {
    o = await importDrop(w.deps, screen);
  } finally {
    probe.group = undefined;
  }
  assert.ok(changed, "the asset changed inside the final guard");
  // The guard's profile re-read refuses it (no trade of this drop is on it).
  assert.ok(o.kind === "failed" && o.stage === "import" && o.error.code === "check-import-asset", JSON.stringify(o));
  assert.equal(imports(w, base), 0, "the asset changed since step 1: nothing sent");
});

/** A mapping read straight from the fake's storage (inside a synchronous hook). */
function readListingSync(host: FakeHost, isin: string) {
  const t = host.storage.get(listingKey(isin));
  return t === undefined ? undefined : (JSON.parse(t) as Parameters<typeof serializeListing>[0]);
}
