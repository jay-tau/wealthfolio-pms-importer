// Step 7, round 4 review: a test for each fix (C1–C22, agy 1–4), failing before it. Made-up
// accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, digestOf, intervalKey, parseRecord, serializeRecord } from "../src/core/index.ts";
import { FakeHost, manualClock } from "../src/host/fake.ts";
import {
  type HostDeps, HOLDINGS_POLL_MS, IMPORT_SETTLED_MS, KeyedQueue, PendingHolds, accountChoices, assetOwnerKey, chooseAccount, confirmListing, createAccount,
  evaluateDrop, firstRunState, forgetAccount, importDrop, listingKey, listingOwnerKey, multiplierIsOne, parseAccounting, readListing, readRecord,
  recordAssetIdHeld, rustDecimalFromStr, suggestListings,
} from "../src/host/index.ts";
import { probe } from "../src/host/probe.ts";
import { IND, POW, TZ, type World, answerFirstRun, restart, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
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
/** S01, then S03 imported short (all but its last row stored; import answered, so settled). */
async function shortS03() {
  const c = await afterS01();
  c.w.host.importMode = "short";
  await importDrop(c.w.deps, await evaluateDrop(c.w.deps, c.accountId, statementOf(S03)));
  c.w.host.importMode = "normal";
  return c;
}
const settle = () => new Promise((r) => setTimeout(r, 0));

// ---------------------------------------------------------------------------------------------------
// C1: settlement per submission

test("C1: while one tab's recovery is still in import, another tab's sees an unsettled submission and waits, earlier rows visible or not", async () => {
  const { w, accountId } = await shortS03();
  // Tab A's recovery is paused inside import.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let paused = false;
  w.host.hooks.push(async (e) => {
    if (e.name === "importActivities" && e.phase === "before" && !paused) {
      paused = true;
      await gate;
    }
  });
  const a = { ...w.deps, locks: new KeyedQueue(), holds: new PendingHolds() };
  const runA = importDrop(a, await evaluateDrop(a, accountId, statementOf(S03)));
  for (let i = 0; i < 100 && !paused; i++) await settle();
  assert.ok(paused);
  const mark = recordOf(w, accountId)!.batch!;
  assert.ok(mark.submittedAt !== undefined && mark.settled === undefined, "A's submission is unsettled");
  // Tab B: the earlier attempt's rows are visible, yet the missing row waits.
  const b = { ...w.deps, locks: new KeyedQueue(), holds: new PendingHolds() };
  const e = await evaluateDrop(b, accountId, statementOf(S03));
  assert.ok(e.blockers.some((x) => x.code === "import-pending"), JSON.stringify(e.blockers));
  assert.equal((await importDrop(b, e)).kind, "refused");
  release();
  assert.equal((await runA).kind, "imported");
});

test("C1: an import that answered settles its submission: a short one's missing rows go out at once", async () => {
  const { w, accountId } = await shortS03();
  const b = recordOf(w, accountId)!.batch!;
  assert.deepEqual([b.submittedAt !== undefined, b.settled], [true, true]);
  const e = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.deepEqual([e.blockers, e.analysis!.toSend.length], [[], 1]);
});

// ---------------------------------------------------------------------------------------------------
// C2: the final guard

test("C2: an asset switched to manual pricing during the final activity read: nothing sent, no quote", async () => {
  const { w, accountId } = await afterS01();
  const assetId = (await readListing(w.host, POW))!.assetId!;
  let lists = 0;
  w.host.hooks.push((e) => {
    // The screen's, the rerun's, then the final guard's activity read.
    if (e.name === "listActivities" && e.phase === "before" && ++lists === 3) w.host.assets.find((a) => a.id === assetId)!.quoteMode = "MANUAL";
  });
  const base = w.host.calls.length;
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  assert.ok(o.kind === "failed" && o.error.code === "asset-manual", JSON.stringify(o));
  assert.equal(w.host.calls.slice(base).includes("importActivities"), false);
  assert.deepEqual(w.host.quotes, []);
});

test("C2: a manually priced asset created for an unresolved listing during the final guard: refused, no quote", async () => {
  const { w, accountId } = await inception();
  let lists = 0;
  w.host.hooks.push((e) => {
    if (e.name === "listActivities" && e.phase === "before" && ++lists === 3) w.host.addAsset({ symbol: "EXIND", quoteMode: "MANUAL" });
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  // The final checkImport resolves the trade to it and reports it manual.
  assert.ok(o.kind === "failed" && (o.error.code === "asset-manual" || o.error.code === "asset-appeared"), JSON.stringify(o));
  assert.equal(w.host.calls.includes("importActivities"), false);
  assert.deepEqual(w.host.quotes, []);
});

test("C2: the fake reports an existing asset's quote mode in checkImport and in search", async () => {
  const host = new FakeHost();
  const a = host.addAsset({ symbol: "EXIND", quoteMode: "MANUAL" });
  host.addAccount({ id: "acct-x" });
  const [checked] = await host.checkImport([{ accountId: "acct-x", activityType: "BUY", symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", currency: "INR", sourceRecordId: "r", date: "2026-11-16T03:30:01Z", isDraft: false, isValid: true } as never]);
  assert.deepEqual([checked.assetId, checked.quoteMode], [a.id, "MANUAL"]);
  assert.equal((await host.searchTicker("EXIND"))[0].quoteMode, "MANUAL");
});

// ---------------------------------------------------------------------------------------------------
// C3: step 4's groups

test("C3: a timezone change during the final C3 read, and a foreign row during the final zone read, publish nothing", async () => {
  for (const what of ["zone", "foreign"] as const) {
    const { w, accountId } = await afterS01();
    const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
    const base = w.host.calls.length;
    let checkpoint = false;
    w.host.hooks.push((e) => {
      // Once the re-evaluation before the checkpoint (after this run's wait) has read its salt,
      // every later read is the checkpoint's final group.
      if (e.name === "storageGet" && e.phase === "before" && e.args[0] === "salt" && w.host.calls.slice(base).includes("holdings")) checkpoint = true;
      if (!checkpoint) return;
      if (what === "zone" && e.name === "listAccounts" && e.phase === "before") w.host.timezoneSetting = "UTC";
      if (what === "foreign" && e.name === "timezone" && e.phase === "before") w.host.addForeignRow(accountId);
    });
    const o = await importDrop(w.deps, screen);
    assert.equal(o.kind, "failed", `${what}: ${JSON.stringify(o)}`);
    assert.equal(recordOf(w, accountId)!.to, "2026-11-19", `${what}: not published`);
  }
});

// ---------------------------------------------------------------------------------------------------
// C4: Forget checks the hold before its snapshot

test("C4: Forget checks the hold before it reads the activities that prove nothing is left", async () => {
  const { w, accountId } = await inception();
  w.host.importMode = "late";
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  w.host.importMode = "normal";
  const base = w.host.calls.length;
  assert.equal((await forgetAccount(w.deps, accountId)).kind, "import-pending");
  assert.equal(w.host.calls.slice(base).includes("listActivities"), false, "no snapshot while held");
});

// ---------------------------------------------------------------------------------------------------
// C5, agy 1: a recovery that sends nothing

test("C5: a recovery that sends nothing needs two matching reads a poll apart, even after a completion event", async () => {
  const { w, accountId } = await inception();
  // The first attempt stores every row but fails before publishing.
  w.host.hooks.push((e) => {
    if (e.name === "holdings" && e.phase === "before") throw new Error("unreachable");
  });
  const clock = manualClock(w.clock.now());
  void clock;
  const first = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01)));
  assert.equal(first.kind, "failed");
  w.host.hooks = [];
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  assert.equal(screen.analysis!.toSend.length, 0);
  // A completion event during subscription (another account's recalculation, say).
  w.host.hooks.push((e) => {
    if (e.name === "onUpdateError" && e.phase === "after") w.host.emitComplete();
  });
  const start = w.clock.now();
  assert.equal((await importDrop(w.deps, screen)).kind, "imported");
  assert.equal(w.clock.now() - start, HOLDINGS_POLL_MS, "a second read a poll later decided");
});

// ---------------------------------------------------------------------------------------------------
// C6: the raw owner right before the mapping's write

test("C6: another tab taking the listing while this confirmation re-reads its mapping stops it; asset recording likewise", async () => {
  const w = world();
  const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
  const option = s.options[s.preselected!];
  w.host.hooks.push((e) => {
    // The final mapping re-read: another tab publishes the same listing for POW meanwhile.
    if (e.name === "storageGet" && e.phase === "after" && e.args[0] === listingKey(IND) && w.host.storage.get(listingOwnerKey("XNSE", "EXIND")) === IND) {
      w.host.storage.set(listingOwnerKey("XNSE", "EXIND"), POW);
      w.host.storage.set(listingKey(POW), JSON.stringify(option.listing));
    }
  });
  assert.deepEqual(await confirmListing(w.host, w.deps.locks, IND, option), { ok: false, reason: "changed" });
  assert.equal(w.host.storage.has(listingKey(IND)), false);
  // Recording an asset.
  const w2 = world();
  await answerFirstRun(w2, statementOf(S01));
  const mapping = (await readListing(w2.host, IND))!;
  const asset = w2.host.addAsset({ symbol: "EXIND" });
  w2.host.hooks.push((e) => {
    if (e.name === "storageGet" && e.phase === "after" && e.args[0] === listingKey(IND) && w2.host.storage.get(assetOwnerKey(asset.id)) === IND) {
      w2.host.storage.set(assetOwnerKey(asset.id), POW);
    }
  });
  await assert.rejects(recordAssetIdHeld(w2.host, IND, asset.id, mapping), (e: unknown) => (e as { code?: string }).code === "listing-changed");
});

// ---------------------------------------------------------------------------------------------------
// C7, C8, C22: the record's size and form

test("C7: the size budget covers the marked record, with a binding for every traded ISIN", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01));
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S01));
  let marked = "";
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "before" && e.args[0] === accountKey(accountId) && parseRecord(String(e.args[1]))?.batch?.submittedAt !== undefined) marked = String(e.args[1]);
  });
  assert.equal((await importDrop(w.deps, screen)).kind, "imported");
  const { storagePayloadBytes } = await import("../src/core/index.ts");
  assert.ok(marked && storagePayloadBytes(accountKey(accountId), marked) <= screen.analysis!.recordBytes, "the budget is at least the record really written");
  // Each traded ISIN is budgeted at the longest asset ID: well over the staged record alone.
  const isins = new Set(Object.values(screen.analysis!.isinOf)).size;
  assert.ok(screen.analysis!.recordBytes >= storagePayloadBytes(accountKey(accountId), marked) + (isins - 1) * 40, String(screen.analysis!.recordBytes));
});

test("C8, C22: a record whose bindings or mark the writer can't make is unreadable, and Forget deletes only it", async () => {
  const base: AccountRecord = {
    fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: digestOf([], "2026-11-19"), intervalDates: ["2026-11-16"],
    batch: { from: "2026-11-20", to: "2026-11-25", planHash: "c".repeat(64), submittedAt: 5, submissionId: "sub-1", assets: { [IND]: "asset-1" } },
  };
  const bad: AccountRecord[] = [
    { ...base, batch: { ...base.batch!, assets: {} } },
    { ...base, batch: { ...base.batch!, assets: { [IND]: "asset-1", [POW]: "asset-1" } } },
    { ...base, batch: { ...base.batch!, assets: { [IND]: "a".repeat(62) } } },
  ];
  for (const r of bad) {
    const host = new FakeHost();
    const acct = host.addAccount();
    host.storage.set(accountKey(acct.id), serializeRecord(r));
    assert.equal((await readRecord(host, acct.id)).kind, "unreadable", JSON.stringify(r.batch!.assets));
  }
  for (const mark of [2 ** 53, -1]) {
    const host = new FakeHost();
    const acct = host.addAccount();
    host.storage.set(accountKey(acct.id), serializeRecord(base).replace('"submittedAt":5', `"submittedAt":${mark}`));
    assert.equal((await readRecord(host, acct.id)).kind, "unreadable", String(mark));
  }
  const host = new FakeHost();
  const acct = host.addAccount();
  host.storage.set(accountKey(acct.id), serializeRecord(bad[0]));
  host.storage.set(intervalKey(acct.id, "g", "2026-11-16"), '["1","1"]');
  const clock = manualClock(0);
  const deps: HostDeps = { host, clock, random: { salt: () => "0".repeat(64), generation: () => "g", submission: () => "s" }, locks: new KeyedQueue(), holds: new PendingHolds() };
  assert.equal((await forgetAccount(deps, acct.id)).kind, "import-pending", "unreadable: it waits");
  clock.advance(IMPORT_SETTLED_MS);
  assert.deepEqual(await forgetAccount(deps, acct.id), { kind: "forgotten" });
  assert.equal(host.storage.has(intervalKey(acct.id, "g", "2026-11-16")), true, "the unreadable record's keys aren't trusted");
});

// ---------------------------------------------------------------------------------------------------
// C9, C10: decoding

test("C9: a value serde_json refuses counts even when a duplicate key overwrites it", () => {
  const deep = "[".repeat(128) + "]".repeat(128);
  // A high surrogate escape followed by anything but its low one (another escape, a plain
  // character), even when a low one comes later: serde wants `\u` and the low half next.
  for (const meta of ['{"x":1e999,"x":0}', '{"x":"\\ud800","x":"a"}', `{"x":${deep},"x":0}`, '{"accounting":{"settingsJson":-1e999},"accounting":{}}', '{"x":"\\ud83d\\u0041"}',
    '{"x":"\\ud800\\n\\udc00"}', '{"x":"\\ud800x\\udc00"}']) {
    assert.deepEqual(parseAccounting(meta), { ok: false }, meta);
  }
  // The object and 126 arrays: 127 containers, serde's most.
  for (const meta of ['{"x":1e308,"x":0}', '{"x":"\\ud83d\\ude00","x":0}', `{"x":${"[".repeat(126)}${"]".repeat(126)}}`]) {
    assert.equal(parseAccounting(meta).ok, true, meta);
  }
});

test("C10: multiplier text as 3.14.0 reads it: what the crate refuses is the default 1, real exponents and underscores are read", () => {
  const p = (contractMultiplier: unknown) => ({ id: "a", metadata: { contractMultiplier } }) as never;
  for (const v of ["none", "1e", "e1", "1e-29", "_1", "_2", "1e29", "1..0", " 1", "1 ", "", "+-1", "1e+", "1e--1", "1e0", "10E-1", "1_", "1__0E-1", "+1.e0"]) {
    assert.equal(multiplierIsOne(p(v)), true, JSON.stringify(v));
  }
  for (const v of ["2", "1_0", "2e0", "1E1", "0.5e1"]) assert.equal(multiplierIsOne(p(v)), false, v);
  // A negative exponent pushing the scale past 28: the crate rounds it; not reproduced, so not known.
  assert.equal(multiplierIsOne(p("1.5e-28")), false);
  // What the crate refuses (str.rs: a separator before any digit, no digit at all; decimal.rs
  // `from_scientific_lossy`: a positive exponent past 28), whatever value it would otherwise give.
  for (const v of ["_2", "-", "+", ".", "-.", "1e29", "0e29"]) assert.equal(rustDecimalFromStr(v), "error", v);
});

// ---------------------------------------------------------------------------------------------------
// C11, C12, C13: the account

test("C11: an account archived while the picker reads its activities isn't offered as empty, nor chosen", async () => {
  const host = new FakeHost();
  const acct = host.addAccount({ name: "Made-up busy" });
  host.addForeignRow(acct.id);
  host.hooks.push((e) => {
    if (e.name === "listActivities" && e.phase === "before") acct.isArchived = true;
  });
  const c = await accountChoices(host, "f".repeat(64));
  assert.deepEqual(c.offered, []);
  host.hooks = [];
  acct.isArchived = false;
  host.rows = [];
  // The final choice validation: archived after the choices were read.
  let lists = 0;
  host.hooks.push((e) => {
    if (e.name === "listActivities" && e.phase === "before" && ++lists === 2) acct.isArchived = true;
  });
  assert.deepEqual(await chooseAccount(host, new KeyedQueue(), "f".repeat(64), acct.id), { ok: false, reason: "changed" });
});

test("C12: a create's dispatch time is taken when it's sent, after every read before it", async () => {
  const host = new FakeHost();
  host.addAccount({ name: "Made-up older" });
  const clock = manualClock(1_000);
  host.hooks.push((e) => {
    if (e.name === "storageGet" && e.phase === "after") clock.advance(5_000);
  });
  host.createMode = "late";
  const r = await createAccount(host, new KeyedQueue(), "f".repeat(64), "PMS", clock);
  assert.ok(!r.ok && r.reason === "uncertain", JSON.stringify(r));
  if (r.ok || r.reason !== "uncertain") return;
  assert.equal(r.dispatchedAt, clock.monotonic(), "after every read before the create");
  assert.ok(r.dispatchedAt > 1_000);
});

test("C13: a choice write that landed and lost its reply: the re-read naming the created account is success", async () => {
  const host = new FakeHost();
  let lost = false;
  host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("client:") && !lost) {
      lost = true;
      throw new Error("lost reply");
    }
  });
  const r = await createAccount(host, new KeyedQueue(), "f".repeat(64), "PMS");
  assert.ok(r.ok, JSON.stringify(r));
});

// ---------------------------------------------------------------------------------------------------
// C15

test("C15: a confirmed listing whose owner key is missing gets its card again, and confirming it restores the owner", async () => {
  const w = world();
  await answerFirstRun(w, statementOf(S01));
  w.host.storage.delete(listingOwnerKey("XNSE", "EXIND"));
  const st = await firstRunState(w.deps, statementOf(S01));
  assert.deepEqual(st.listingQuestions.map((q) => q.isin), [IND]);
  const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
  assert.equal((await confirmListing(w.host, w.deps.locks, IND, s.options[s.preselected!])).ok, true);
  assert.equal(w.host.storage.get(listingOwnerKey("XNSE", "EXIND")), IND);
  assert.deepEqual((await firstRunState(w.deps, statementOf(S01))).listingQuestions, []);
});

// ---------------------------------------------------------------------------------------------------
// C18–C21: the round 3 sweep's survivors

test("C18 (X15): a new row's instant moved within its day during the interval writes changes the digest: nothing published", async () => {
  const { w, accountId } = await afterS01();
  let moved = false;
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("interval:") && !moved) {
      const row = w.host.addonRows(accountId).find((r) => r.date >= "2026-11-20")!;
      row.date = new Date(Date.parse(row.date) + 100).toISOString().replace("Z", "+00:00");
      moved = true;
    }
  });
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  assert.ok(moved);
  assert.ok(o.kind === "failed" && o.error.code === "read-back", JSON.stringify(o));
  assert.equal(recordOf(w, accountId)!.to, "2026-11-19");
});

test("C19: a resubmission keeps the earlier submission's bindings", async () => {
  const { w, accountId } = await shortS03();
  const earlier = recordOf(w, accountId)!.batch!.assets!;
  assert.ok(Object.keys(earlier).length > 0);
  let marks = 0;
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "before" && e.args[0] === accountKey(accountId) && parseRecord(String(e.args[1]))?.batch?.submittedAt !== undefined) {
      marks++;
      for (const [isin, id] of Object.entries(earlier)) assert.equal(parseRecord(String(e.args[1]))!.batch!.assets?.[isin], id, `${isin} still bound`);
    }
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)))).kind, "imported");
  assert.ok(marks >= 1, "it resubmitted");
});

test("C20, C21: an edit to a committed amount, or a mapping change alone, during checkImport sends nothing", async () => {
  for (const what of ["amount", "mapping"] as const) {
    const { w, accountId } = await afterS01();
    w.host.hooks.push((e) => {
      if (e.name !== "checkImport" || e.phase !== "after") return;
      if (what === "amount") w.host.addonRows(accountId).find((r) => r.activityType === "DEPOSIT")!.amount = "10001";
      else w.host.storage.set(listingKey(IND), JSON.stringify({ ...JSON.parse(w.host.storage.get(listingKey(IND))!), providerId: "OTHER" }));
    });
    const base = w.host.calls.length;
    const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
    assert.ok(o.kind === "failed" && (o.error.code === "activities-changed" || o.error.code === "listing-changed"), `${what}: ${JSON.stringify(o)}`);
    assert.equal(w.host.calls.slice(base).includes("importActivities"), false, what);
  }
});

test("restart keeps nothing of the session: a reload's holds are fresh", async () => {
  const { w } = await inception();
  assert.notEqual(restart(w).deps.holds, w.deps.holds);
});

// ---------------------------------------------------------------------------------------------------
// The change sweep's findings (tests/sweep/change-sweep.ts), each failing before its fix

test("sweep: an account archived after Forget's mark stops it before the next delete; unarchived, Forget finishes", async () => {
  const { w, accountId } = await afterS01();
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  const keys = recordOf(w, accountId)!.intervalDates.length;
  assert.ok(keys > 0);
  let archived = false;
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && String(e.args[1]).includes('"forgetting":true') && !archived) {
      archived = true;
      w.host.accounts.find((a) => a.id === accountId)!.isArchived = true;
    }
  });
  assert.equal((await forgetAccount(w.deps, accountId)).kind, "account-hidden");
  const left = recordOf(w, accountId)!;
  assert.equal(left.forgetting, true);
  assert.ok(w.host.storage.has(intervalKey(accountId, left.generation, left.intervalDates[0])), "nothing deleted after the archive");
  w.host.hooks = [];
  w.host.accounts.find((a) => a.id === accountId)!.isArchived = false;
  assert.equal((await forgetAccount(w.deps, accountId)).kind, "forgotten");
  assert.equal(w.host.storage.has(accountKey(accountId)), false);
});

test("sweep: a committed row edited between a release's deletes stops it before the next one", async () => {
  const { w, accountId } = await afterS01();
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "before") throw new Error("made-up failure");
  });
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)));
  w.host.hooks = [];
  const staged = recordOf(w, accountId)!;
  assert.ok(staged.batch && staged.batch.submittedAt === undefined);
  const uncommitted = staged.intervalDates.filter((d) => d > staged.to!);
  assert.ok(uncommitted.length > 1);
  let edited = false;
  w.host.hooks.push((e) => {
    if (e.name === "storageDelete" && e.phase === "after" && !edited) {
      edited = true;
      const row = w.host.rows.find((r) => r.accountId === accountId && r.sourceRecordId?.startsWith("addon:") && r.activityType === "DEPOSIT")!;
      row.amount = String(Number(row.amount) + 1);
    }
  });
  const { releaseBatch } = await import("../src/host/index.ts");
  const base = w.host.calls.length;
  assert.equal((await releaseBatch(w.deps, accountId)).kind, "history-changed");
  assert.equal(recordOf(w, accountId)!.batch?.planHash, staged.batch.planHash, "the batch stays");
  assert.equal(w.host.calls.slice(base).filter((c) => c === "storageDelete").length, 1, "no delete after the edit");
});

test("sweep: another client's record on a just-created account before its choice is saved: not remembered", async () => {
  const host = new FakeHost();
  const fingerprint = "f".repeat(64);
  host.hooks.push((e) => {
    if (e.name === "createAccount" && e.phase === "after") {
      const id = (e.result as { id: string }).id;
      host.storage.set(accountKey(id), serializeRecord({
        fingerprint: "e".repeat(64), timezone: TZ, generation: "other-tab", to: null, digest: digestOf([], null), intervalDates: [],
        batch: { from: "2026-11-01", to: "2026-12-31", planHash: "e".repeat(64) },
      }));
    }
  });
  const r = await createAccount(host, new KeyedQueue(), fingerprint, "PMS");
  assert.ok(!r.ok && r.reason === "other-client", JSON.stringify(r));
  assert.equal(host.storage.has(`client:${fingerprint}`), false);
});

// ---------------------------------------------------------------------------------------------------
// Round 5's mutation sweep: a test for each survivor that wasn't equivalent

const markOf = (w: World, accountId: string, onMark: (r: AccountRecord) => void) =>
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "before" && e.args[0] === accountKey(accountId)) {
      const r = parseRecord(String(e.args[1]));
      if (r?.batch?.submittedAt !== undefined && !r.batch.settled) onMark(r);
    }
  });

test("round 5 (P5): another ISIN taking a sent asset during the final guard's account read: nothing sent", async () => {
  const { w, accountId } = await afterS01();
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  const pow = (await readListing(w.host, POW))!;
  assert.ok(pow.assetId);
  let guard = false;
  let done = false;
  probe.group = (name) => {
    if (name === "import") guard = true;
  };
  w.host.hooks.push((e) => {
    if (guard && !done && e.name === "listAccounts" && e.phase === "before") {
      done = true;
      // IND's mapping now names POW's asset, and its owner key IND: believed, another ISIN's.
      const ind = JSON.parse(w.host.storage.get(listingKey(IND))!) as Record<string, unknown>;
      w.host.storage.set(listingKey(IND), JSON.stringify({ ...ind, assetId: pow.assetId }));
      w.host.storage.set(assetOwnerKey(pow.assetId!), IND);
    }
  });
  const base = w.host.calls.length;
  try {
    assert.equal((await importDrop(w.deps, screen)).kind, "failed");
  } finally {
    probe.group = undefined;
  }
  assert.ok(done);
  assert.equal(w.host.calls.slice(base).includes("importActivities"), false);
});

test("round 5 (P9): a record changed while import runs isn't overwritten by the settled write", async () => {
  const { w, accountId } = await afterS01();
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  let other = "";
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "after" && !other) {
      other = serializeRecord({ ...recordOf(w, accountId)!, digest: "e".repeat(64) });
      w.host.storage.set(accountKey(accountId), other);
    }
  });
  assert.equal((await importDrop(w.deps, screen)).kind, "failed");
  assert.equal(w.host.storage.get(accountKey(accountId)), other);
});

test("round 5 (P10): the checkpoint's last group reads the zone after C3: a zone change during that C3 read is seen", async () => {
  // Where the last account read falls, from a clean run of the same world.
  const clean = await afterS01();
  const cleanBase = clean.w.host.calls.length;
  assert.equal((await importDrop(clean.w.deps, await evaluateDrop(clean.w.deps, clean.accountId, statementOf(S03)))).kind, "imported");
  const calls = clean.w.host.calls.slice(cleanBase);
  const at = calls.lastIndexOf("listAccounts");
  const tail = calls.slice(at + 1);
  // C3, then the zone, then the interval keys this run wrote and the record, then the checkpoint.
  assert.equal(tail[0], "timezone");
  assert.ok(tail.slice(1, -1).every((c) => c === "storageGet") && tail.at(-1) === "storageSet", tail.join(","));
  const { w, accountId } = await afterS01();
  const base = w.host.calls.length;
  w.host.hooks.push((e) => {
    if (e.index === base + at + 1 && e.phase === "before") w.host.timezoneSetting = "UTC";
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)))).kind, "failed");
  assert.equal(recordOf(w, accountId)!.to, "2026-11-19", "not published");
});

test("round 5 (P12): a change after one interval write stops the next: each write has its validation group", async () => {
  const { w, accountId } = await afterS01();
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.ok(Object.keys(screen.analysis!.intervals).length > 1);
  let writes = 0;
  w.host.hooks.push((e) => {
    if (e.name === "storageSet" && e.phase === "after" && String(e.args[0]).startsWith("interval:") && ++writes === 1) w.host.timezoneSetting = "UTC";
  });
  assert.equal((await importDrop(w.deps, screen)).kind, "failed");
  assert.equal(writes, 1);
});

test("round 5 (P20): a resubmission binding another ISIN keeps the binding of one whose trades are all stored", async () => {
  const { w, accountId } = await afterS01();
  // The first submission's rows all land but the last trade, which vanishes after import answers:
  // the resubmission sends that trade, on its own asset, and nothing of the other bound ISIN.
  let gone = "";
  w.host.hooks.push((e) => {
    if (e.name === "importActivities" && e.phase === "after" && !gone) {
      const sent = e.args[0] as { sourceRecordId: string; assetId?: string }[];
      const bound = sent.filter((r) => r.assetId !== undefined);
      assert.ok(new Set(bound.map((r) => r.assetId)).size > 1, "two ISINs sent on their own assets");
      gone = bound.at(-1)!.sourceRecordId;
      // Stored with the fake's own prefix (its getAll's form).
      const before = w.host.rows.length;
      w.host.rows = w.host.rows.filter((r) => !(r.accountId === accountId && r.sourceRecordId?.endsWith(`:${gone}`)));
      assert.equal(w.host.rows.length, before - 1);
    }
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)))).kind, "failed");
  w.host.hooks = [];
  const first = recordOf(w, accountId)!.batch!;
  assert.ok(first.settled && first.assets && Object.keys(first.assets).length > 1, JSON.stringify(first));
  let mark: AccountRecord | undefined;
  markOf(w, accountId, (r) => (mark = r));
  const screen = await evaluateDrop(w.deps, accountId, statementOf(S03));
  assert.deepEqual(screen.analysis!.toSend.map((i) => screen.analysis!.plan[i].row.sourceRecordId), [gone], "only that trade goes out");
  assert.equal((await importDrop(w.deps, screen)).kind, "imported");
  assert.deepEqual(mark!.batch!.assets, first.assets);
});

test("round 5 (CD5): a recovery's restage keeps a settled submission settled", async () => {
  const { w, accountId } = await shortS03();
  assert.equal(recordOf(w, accountId)!.batch!.settled, true);
  w.host.hooks.push((e) => {
    if (e.name === "checkImport" && e.phase === "before") throw new Error("made-up failure");
  });
  assert.equal((await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S03)))).kind, "failed");
  assert.equal(recordOf(w, accountId)!.batch!.settled, true);
});

test("round 5 (CR1, CR2): `settled` is read back only as true, and only with a mark", async () => {
  const marked: AccountRecord = {
    fingerprint: "a".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: digestOf([], "2026-11-19"), intervalDates: ["2026-11-16"],
    batch: { from: "2026-11-20", to: "2026-11-25", planHash: "c".repeat(64), submittedAt: 5, submissionId: "sub-1", settled: true },
  };
  const text = serializeRecord(marked);
  assert.ok(parseRecord(text)?.batch?.settled);
  assert.equal(parseRecord(text.replace('"submittedAt":5,"submissionId":"sub-1",', "")), undefined, "settled without a mark");
  assert.equal(parseRecord(text.replace('"settled":true', '"settled":false')), undefined, "settled false");
  const host = new FakeHost();
  const acct = host.addAccount();
  host.storage.set(accountKey(acct.id), text.replace('"submittedAt":5,"submissionId":"sub-1",', ""));
  assert.equal((await readRecord(host, acct.id)).kind, "unreadable");
});

test("round 5 (A3, A6): serde_json's escapes as raw tokens: a high surrogate must be followed at once by its low one", async () => {
  const { serdeJsonValue } = await import("../src/host/index.ts");
  for (const t of ['"\\ud800\\n\\udc00"', '"\\ud800x\\udc00"', '"\\ud800\\u0041"', '"\\udc00"', '"\\ud800"']) assert.equal(serdeJsonValue(t), undefined, t);
  assert.deepEqual(serdeJsonValue('"\\ud83d\\ude00"'), { value: "\u{1F600}" });
});
