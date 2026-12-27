// Start over (spec §7.3): what it clears, what stops it, and that stopping anywhere leaves nothing to
// repair. Made-up accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey, digestOf, serializeRecord } from "../src/core/index.ts";
import {
  type HostDeps, IMPORT_SETTLED_MS, INDEX_KEY, assetOwnerKey, evaluateDrop, firstRunState, importDrop, listingKey, listingNameKey, listingOwnerKey, listMappings, readListing, reviewStartOver, startOver, suggestListings,
} from "../src/host/index.ts";
import { inception, listingRepairWorld } from "./support/fix-listing.ts";
import { ETF, IND, POW, TZ, type World, answerFirstRun, restart } from "./support/host-world.ts";

/** An imported account and its three confirmed listings, each with its name saved. */
async function imported() {
  const f = await listingRepairWorld(false);
  for (const isin of [IND, POW, ETF]) assert.ok(await readListing(f.host, isin));
  f.host.storage.set(listingNameKey(POW), JSON.stringify(["made-up", "EXAMPLE POWER LTD"]));
  return f;
}
const listingsOf = (review: { listings: { isin: string }[] } | undefined) => review!.listings.map(({ isin }) => isin);
/** Start over as the screen does it: what's left is read, then cleared, its archived accounts answered for. */
const reviewed = async (deps: HostDeps) => startOver(deps, (await reviewStartOver(deps))!);
const deleteAccount = ({ host, id }: { host: World["host"]; id: string }) => {
  host.accounts = host.accounts.filter((a) => a.id !== id);
  host.rows = host.rows.filter((r) => r.accountId !== id);
};
/** What Start over leaves in the add-on's storage: the salt and each client's account choice. */
const kept = (host: World["host"]) => [...host.storage.keys()].filter((k) => k !== "salt" && !k.startsWith("client:"));

test("Start over: nothing is cleared while an account has the add-on's activities", async () => {
  const f = await imported();
  const before = f.host.snapshot();
  const review = (await reviewStartOver(f.deps))!;
  assert.deepEqual([review.accounts, review.archived, listingsOf(review)], [[{ id: f.id, name: f.host.accounts[0].name, count: f.host.addonRows(f.id).length }], [], [IND, POW, ETF]]);
  assert.deepEqual(await startOver(f.deps, review), { kind: "stopped", reason: "activities-remain", cleared: 0 });
  assert.equal(f.host.snapshot(), before);
});

test("Start over: with the account deleted, every listing goes, and the same files are a first import again", async () => {
  const f = await imported();
  f.host.enrichAssets();
  deleteAccount(f);
  const { accounts, rows, assets } = structuredClone({ accounts: f.host.accounts, rows: f.host.rows, assets: f.host.assets });
  assert.deepEqual((await reviewStartOver(f.deps))!.accounts, []);
  assert.deepEqual(await reviewed(f.deps), { kind: "done", cleared: 3 });
  // The deleted account's own record isn't one it can find: no account has that ID again, so nothing reads it.
  assert.deepEqual(kept(f.host).filter((k) => !k.includes(f.id)), [INDEX_KEY]);
  assert.deepEqual([f.host.accounts, f.host.rows, f.host.assets], [accounts, rows, assets], "nothing of Wealthfolio's changes");
  const state = await firstRunState(f.deps, inception());
  assert.equal(state.accountQuestion !== undefined, true);
  assert.equal(state.listingQuestions.length, 3);
  // Wealthfolio keeps the assets: each is matched by its ticker and name, though its kind isn't known.
  for (const { isin, name } of state.listingQuestions) {
    const { options, preselected } = await suggestListings(f.host, isin, name);
    assert.deepEqual([options[preselected!].result.isExisting, options[preselected!].kind], [true, "unknown"]);
  }
  const id = await answerFirstRun(f.w, inception());
  assert.equal((await importDrop(f.deps, await evaluateDrop(f.deps, id, inception()))).kind, "imported");
});

test("Start over: an account that stays is forgotten, and stays its client's choice", async () => {
  const f = await imported();
  const manual = f.host.addForeignRow(f.id, {});
  f.deleteImports(f.id);
  assert.deepEqual((await reviewStartOver(f.deps))!.accounts.map(({ id, count }) => [id, count]), [[f.id, 0]]);
  assert.deepEqual(await reviewed(f.deps), { kind: "done", cleared: 3 });
  assert.deepEqual(kept(f.host), [INDEX_KEY]);
  assert.deepEqual(f.host.rows, [manual], "an activity the add-on didn't import stays");
  assert.equal((await firstRunState(f.deps, inception())).account?.id, f.id);
  assert.deepEqual(listingsOf(await reviewStartOver(f.deps)), [], "the index still names them, and none is confirmed");
  assert.deepEqual(await reviewed(f.deps), { kind: "done", cleared: 0 }, "nothing left to clear");
});

test("Start over: archived accounts are the user's to answer for, and one with a saved history has to be unarchived", async () => {
  const f = await imported();
  const record = f.host.storage.get(accountKey(f.id))!;
  deleteAccount(f);
  const archive = f.host.addAccount({ name: "EXAMPLE ARCHIVE", isArchived: true });
  const review = (await reviewStartOver(f.deps))!;
  assert.deepEqual(review.archived, [{ id: archive.id, name: "EXAMPLE ARCHIVE" }]);
  const before = f.host.snapshot();
  assert.deepEqual(await startOver(f.deps, { ...review, archived: [] }), { kind: "stopped", reason: "archived", cleared: 0 });
  assert.equal(f.host.snapshot(), before);
  f.host.storage.set(accountKey(archive.id), record);
  const hidden = await reviewed(f.deps);
  assert.deepEqual(hidden, { kind: "account", name: "EXAMPLE ARCHIVE", outcome: { kind: "account-hidden" }, cleared: 0 });
  assert.equal((await readListing(f.host, IND))!.symbol, "EXFIXOLD", "no listing goes before every history has");
  f.host.storage.delete(accountKey(archive.id));
  assert.deepEqual(await reviewed(f.deps), { kind: "done", cleared: 3 });
});

test("Start over: an account it can't read, or a listing it can't", async () => {
  const f = await imported();
  deleteAccount(f);
  // A listing saved in a form the add-on never writes can still be cleared: this is the way out of it.
  f.host.storage.set(listingKey(POW), "{}");
  const real = f.host.listAccounts.bind(f.host);
  f.host.listAccounts = async () => [...await real(), { id: "made-up-broken" }] as never;
  const before = f.host.snapshot();
  const review = { accounts: [], archived: [], records: new Map(), listings: [IND, POW, ETF].map((isin) => ({ isin, text: f.host.storage.get(listingKey(isin))! })) };
  assert.equal(await reviewStartOver(f.deps), undefined);
  assert.deepEqual(await startOver(f.deps, review), { kind: "stopped", reason: "unprovable", cleared: 0 });
  // One whose ID the add-on could never import into, too: an activity can have been moved there.
  const other = { ...f.host.addAccount({ name: "EXAMPLE OTHER" }), id: "ACC:2" };
  f.host.accounts = [];
  f.host.listAccounts = async () => [...await real(), other] as never;
  assert.equal(await reviewStartOver(f.deps), undefined);
  assert.deepEqual(await startOver(f.deps, review), { kind: "stopped", reason: "unprovable", cleared: 0 });
  assert.equal(f.host.snapshot(), before);
  f.host.listAccounts = real;
  assert.deepEqual(await reviewed(f.deps), { kind: "done", cleared: 3 });
  assert.equal(f.host.storage.has(listingKey(POW)), false);
});

test("Start over: no history goes unless every one can: an import that may still land in another account stops it first", async () => {
  const f = await imported();
  f.deleteImports(f.id);
  // Another account's import went out, and its answer never came: its rows may still land.
  const other = f.host.addAccount({ name: "EXAMPLE SECOND PMS" });
  f.host.storage.set(accountKey(other.id), serializeRecord({
    fingerprint: "e".repeat(64), timezone: TZ, generation: "other", to: null, digest: digestOf([], null), intervalDates: [],
    batch: { from: "2026-11-01", to: "2026-12-31", planHash: "e".repeat(64), submittedAt: f.deps.clock.now(), submissionId: "example-1" },
  }));
  const before = f.host.snapshot();
  const waiting = await reviewed(f.deps);
  assert.ok(waiting.kind === "account" && waiting.name === "EXAMPLE SECOND PMS" && waiting.outcome.kind === "import-pending", JSON.stringify(waiting));
  assert.equal(f.host.snapshot(), before);
  f.w.clock.advance(IMPORT_SETTLED_MS);
  f.host.accounts.find(({ id }) => id === other.id)!.isActive = false;
  const hidden = await reviewed(f.deps);
  assert.ok(hidden.kind === "account" && hidden.outcome.kind === "account-hidden");
  assert.equal(f.host.snapshot().includes(accountKey(f.id)), true, "the first account keeps its history");
  f.host.accounts.find(({ id }) => id === other.id)!.isActive = true;
  assert.equal((await reviewed(f.deps)).kind, "done");
});

test("Start over: what an import landed just before its time ran out is seen before any history goes", async () => {
  const f = await imported();
  f.deleteImports(f.id);
  const other = f.host.addAccount({ name: "EXAMPLE SECOND PMS" });
  f.host.storage.set(accountKey(other.id), serializeRecord({
    fingerprint: "e".repeat(64), timezone: TZ, generation: "other", to: null, digest: digestOf([], null), intervalDates: [],
    batch: { from: "2026-11-01", to: "2026-12-31", planHash: "e".repeat(64), submittedAt: f.deps.clock.now(), submissionId: "example-1" },
  }));
  const review = (await reviewStartOver(f.deps))!;
  // Were its activities read while the import may still land, the row could land right after, as its time runs out.
  let scanned = 0;
  f.host.hooks.push((e) => {
    if (e.name !== "listActivities" || e.phase !== "after" || e.args[0] !== other.id) return;
    if (!scanned++) f.host.addForeignRow(other.id, { sourceRecordId: "addon:pms-importer:example-late" });
    f.w.clock.advance(IMPORT_SETTLED_MS);
  });
  const waiting = await startOver(f.deps, review);
  assert.ok(waiting.kind === "account" && waiting.outcome.kind === "import-pending", JSON.stringify(waiting));
  assert.equal(scanned, 0, "nothing is read as final before then");
  assert.equal(f.host.storage.has(accountKey(f.id)), true);
});

test("Start over: an account hidden, or with activities again, once everything has been read stops it before any history goes", async () => {
  for (const change of ["hidden", "activity"] as const) {
    const f = await imported();
    f.deleteImports(f.id);
    const other = f.host.addAccount({ name: "EXAMPLE SECOND PMS" });
    f.host.storage.set(accountKey(other.id), f.host.storage.get(accountKey(f.id))!);
    const review = (await reviewStartOver(f.deps))!;
    let reads = 0;
    f.host.hooks.push((e) => {
      // Its activities, read for the review; hidden from the next account list on, or back once Forget is at the first account.
      if (e.name === "listActivities" && e.phase === "after" && e.args[0] === other.id && ++reads === 1 && change === "hidden") other.isActive = false;
      if (change === "activity" && e.name === "storageDelete" && e.phase === "after" && e.args[0] === accountKey(f.id)) f.host.addForeignRow(other.id, { sourceRecordId: "addon:pms-importer:example-back" });
    });
    const outcome = await startOver(f.deps, review);
    if (change === "hidden") {
      assert.deepEqual(outcome, { kind: "account", name: "EXAMPLE SECOND PMS", outcome: { kind: "account-hidden" }, cleared: 0 });
      assert.equal(f.host.storage.has(accountKey(f.id)), true);
    } else assert.deepEqual(outcome, { kind: "stopped", reason: "activities-remain", cleared: 0 }, "said as Start over says it, not with Forget's own instruction");
  }
});

test("Start over: accounts that change while they're read stop it before any history goes", async () => {
  for (const change of ["deleted", "archived", "landing", "begun", "staged"] as const) {
    const f = await imported();
    f.deleteImports(f.id);
    const other = f.host.addAccount({ name: "EXAMPLE SECOND PMS" });
    // Staged only, nothing is on its way: its record has changed all the same.
    const batch = { from: "2026-11-01", to: "2026-12-31", planHash: "e".repeat(64), ...(change === "staged" ? {} : { submittedAt: f.deps.clock.now(), submissionId: "example-1" }) };
    const record = { fingerprint: "e".repeat(64), timezone: TZ, generation: "other", to: null, digest: digestOf([], null), intervalDates: [], batch };
    if (change === "deleted") f.host.storage.set(accountKey(other.id), f.host.storage.get(accountKey(f.id))!);
    const review = (await reviewStartOver(f.deps))!;
    let done = false;
    let readAfter = 0;
    f.host.hooks.push((e) => {
      if (done && e.name === "listActivities" && e.args[0] === other.id) readAfter++;
      if (done || e.name !== "listActivities" || e.args[0] !== (change === "landing" ? f.id : other.id) || e.phase !== "after") return;
      done = true;
      if (change === "deleted") f.host.accounts = f.host.accounts.filter(({ id }) => id !== other.id);
      else if (change === "archived") other.isArchived = true;
      // Another tab's import goes out, and may still land: into the account read next, or into one read already.
      else f.host.storage.set(accountKey(other.id), serializeRecord(record));
    });
    const outcome = await startOver(f.deps, review);
    assert.equal(outcome.kind === "stopped" ? outcome.reason : outcome.kind === "account" ? outcome.outcome.kind : outcome.kind,
      { deleted: "changed", archived: "archived", landing: "import-pending", begun: "import-pending", staged: "changed" }[change]);
    if (change === "landing") assert.equal(readAfter, 0, "its activities say nothing while more may land");
    assert.equal(f.host.storage.has(accountKey(f.id)), true, change);
  }
});

test("Start over: everything is asked again before each further account's history, and only the records it read go", async () => {
  const twoSaved = async () => {
    const f = await imported();
    f.deleteImports(f.id);
    const other = f.host.addAccount({ name: "EXAMPLE SECOND PMS" });
    f.host.storage.set(accountKey(other.id), f.host.storage.get(accountKey(f.id))!);
    const [first, second] = [f.id, other.id];
    return { f, first, second, review: (await reviewStartOver(f.deps))! };
  };
  const whole = await twoSaved();
  assert.deepEqual(await startOver(whole.f.deps, whole.review), { kind: "done", cleared: 3 });
  assert.deepEqual(kept(whole.f.host), [INDEX_KEY]);
  const staged = serializeRecord({ fingerprint: "e".repeat(64), timezone: TZ, generation: "other-tab", to: null, digest: digestOf([], null), intervalDates: [], batch: { from: "2026-11-01", to: "2026-12-31", planHash: "e".repeat(64) } });
  for (const change of ["activity elsewhere", "saved again", "staged at the last moment", "gone at the last moment", "the next one's staged", "back as it was"] as const) {
    const { f, first, second, review } = await twoSaved();
    const third = f.host.addAccount({ name: "EXAMPLE THIRD" });
    const before = f.host.storage.get(accountKey(first))!;
    let done = false;
    let recordReads = 0;
    f.host.hooks.push((e) => {
      if (done) return;
      if (change === "staged at the last moment" || change === "gone at the last moment") {
        // The first account's record: read twice by the pass, then by Forget, which finds another tab's, or none.
        if (e.name === "storageGet" && e.phase === "before" && e.args[0] === accountKey(first) && ++recordReads === 3) {
          done = true;
          if (change === "gone at the last moment") f.host.storage.delete(accountKey(first));
          else f.host.storage.set(accountKey(first), staged);
        }
      } else if (e.name === "storageDelete" && e.phase === "after" && e.args[0] === accountKey(first)) {
        done = true;
        if (change === "activity elsewhere") f.host.addForeignRow(third.id, { sourceRecordId: "addon:pms-importer:example-moved" });
        // (Reported deleted, and there again: it isn't cleared over and over.)
        else if (change === "back as it was") f.host.storage.set(accountKey(first), before);
        else f.host.storage.set(accountKey(change === "saved again" ? first : second), staged);
      }
    });
    assert.deepEqual(await startOver(f.deps, review), { kind: "stopped", reason: change === "activity elsewhere" ? "activities-remain" : "changed", cleared: 0 }, change);
    assert.equal(done, true, change);
    assert.equal(f.host.storage.has(accountKey(second)), true, `${change}: the second account keeps its history`);
    const theirs = change === "the next one's staged" ? second : change === "saved again" || change === "staged at the last moment" ? first : undefined;
    if (theirs) assert.equal(f.host.storage.get(accountKey(theirs)), staged, `${change}: the other tab's record stays`);
  }
  // Wealthfolio lists the accounts in another order after the first history goes: nothing changed.
  const { f, first } = await twoSaved();
  const third = f.host.addAccount({ name: "EXAMPLE THIRD PMS" });
  f.host.storage.set(accountKey(third.id), f.host.storage.get(accountKey(first))!);
  const review = (await reviewStartOver(f.deps))!;
  f.host.hooks.push((e) => { if (e.name === "storageDelete" && e.phase === "after" && e.args[0] === accountKey(first)) f.host.accounts.reverse(); });
  assert.deepEqual(await startOver(f.deps, review), { kind: "done", cleared: 3 });
});

test("Start over: only the histories shown are cleared: one saved or changed since stops it before anything goes", async () => {
  for (const change of ["staged again", "staged in another", "forgotten", "forgotten, then back"] as const) {
    const f = await imported();
    f.deleteImports(f.id);
    const other = f.host.addAccount({ name: "EXAMPLE SECOND PMS" });
    const saved = f.host.storage.get(accountKey(f.id))!;
    if (change !== "staged in another") f.host.storage.set(accountKey(other.id), saved);
    const review = (await reviewStartOver(f.deps))!;
    // Another tab stages an import, which has sent nothing yet, or forgets the account.
    const staged = serializeRecord({ fingerprint: "e".repeat(64), timezone: TZ, generation: "other-tab", to: null, digest: digestOf([], null), intervalDates: [], batch: { from: "2026-11-01", to: "2026-12-31", planHash: "e".repeat(64) } });
    if (change.startsWith("forgotten")) f.host.storage.delete(accountKey(other.id));
    else f.host.storage.set(accountKey(other.id), staged);
    const before = f.host.snapshot();
    if (change === "forgotten") {
      assert.deepEqual(await startOver(f.deps, review), { kind: "done", cleared: 3 });
      continue;
    }
    if (change === "forgotten, then back") {
      // Seen gone, it's written again by another tab, just as it was, once the first account's history has gone.
      f.host.hooks.push((e) => { if (e.name === "storageDelete" && e.phase === "after" && e.args[0] === accountKey(f.id)) f.host.storage.set(accountKey(other.id), saved); });
      assert.deepEqual(await startOver(f.deps, review), { kind: "stopped", reason: "changed", cleared: 0 });
      assert.equal(f.host.storage.get(accountKey(other.id)), saved);
      continue;
    }
    assert.deepEqual(await startOver(f.deps, review), { kind: "stopped", reason: "changed", cleared: 0 }, change);
    assert.equal(f.host.snapshot(), before, change);
    // Shown again, it's the user's to clear.
    assert.deepEqual(await reviewed(f.deps), { kind: "done", cleared: 3 }, change);
  }
});

test("Start over: only what was shown is cleared: a listing confirmed or changed since stops it before anything goes", async () => {
  const f = await imported();
  f.deleteImports(f.id);
  const review = (await reviewStartOver(f.deps))!;
  f.host.storage.set(listingKey(POW), f.host.storage.get(listingKey(POW))!.replace("EXPOW", "EXPOWB"));
  const before = f.host.snapshot();
  assert.deepEqual(await startOver(f.deps, review), { kind: "stopped", reason: "changed", cleared: 0 });
  assert.equal(f.host.snapshot(), before);
});

test("Start over: stopped at any call, it counts what it cleared, and pressing it again clears the rest", async () => {
  const f = await imported();
  f.deleteImports(f.id);
  const review = (await reviewStartOver(f.deps))!;
  const whole = f.host.fork();
  const calls = whole.calls.length;
  assert.equal((await startOver({ ...f.deps, host: whole }, review)).kind, "done");
  const total = whole.calls.length - calls;
  assert.ok(total > 40, `only ${total} calls`);
  const kinds = new Set<string>();
  // One call fails, or the page is closed there: no later call is made.
  for (const closed of [false, true]) for (const phase of ["before", "after"] as const) for (let at = 1; at <= total; at++) {
    const host = f.host.fork();
    let n = 0;
    let gone = false;
    host.hooks.push((e) => {
      if (!gone && (e.phase !== phase || ++n !== at)) return;
      gone = closed;
      throw new Error("lost");
    });
    const deps = { ...f.deps, host };
    const first = await startOver(deps, review);
    host.hooks = [];
    const label = `${closed ? "closed" : "lost"} ${phase} ${at}`;
    const left = [IND, POW, ETF].filter((isin) => host.storage.has(listingKey(isin)));
    // (Closed, there's nobody to tell.)
    if (!closed) {
      kinds.add(first.kind);
      assert.equal(first.cleared, 3 - left.length, label);
      // Said to be done only when it is, whatever reply was lost; and not done, there's something left for Settings to offer
      // it for, or it says that all shown is clear and only the last look failed.
      const history = host.storage.has(accountKey(f.id));
      const unchecked = first.kind === "stopped" && first.reason === "unchecked";
      assert.equal(first.kind === "done" || unchecked, left.length === 0 && !history, `${label}: ${first.kind}`);
    }
    for (const isin of left) await readListing(host, isin);
    const w = { ...f.w, host, deps };
    assert.equal((await reviewed(restart(w).deps)).kind, "done", label);
    for (const key of kept(host)) assert.ok(key === INDEX_KEY || /^(listing|asset|listing-name|interval):/.test(key), `${label}: ${key} is left`);
    assert.equal((await firstRunState(deps, inception())).listingQuestions.length, 3, label);
  }
  assert.deepEqual([...kinds].sort(), ["account", "done", "failed", "stopped"]);
});

test("Start over: what another tab or Wealthfolio changes meanwhile stops it before the next listing", async () => {
  const deletes = (key: unknown) => String(key).startsWith("isin:");
  const cases: [string, (f: Awaited<ReturnType<typeof imported>>) => void, string][] = [
    ["an import begun", ({ host, id }) => host.storage.set(accountKey(id), serializeRecord({
      fingerprint: "e".repeat(64), timezone: TZ, generation: "other-tab", to: null, digest: digestOf([], null), intervalDates: [], batch: { from: "2026-11-01", to: "2026-12-31", planHash: "e".repeat(64) },
    })), "changed"],
    ["an add-on activity back", ({ host, id }) => { host.addForeignRow(id, { sourceRecordId: "addon:pms-importer:example-returned" }); }, "activities-remain"],
    ["an account archived", ({ host, id }) => { host.accounts.find((a) => a.id === id)!.isArchived = true; }, "archived"],
    ["the next listing changed", ({ host }) => { host.storage.set(listingKey(POW), host.storage.get(listingKey(POW))!.replace("EXPOW", "EXPOWB")); }, "changed"],
  ];
  for (const [name, change, reason] of cases) {
    const f = await imported();
    f.deleteImports(f.id);
    let gone = 0;
    let changed = false;
    f.host.hooks.push((e) => {
      if (e.name === "storageDelete" && e.phase === "after" && deletes(e.args[0])) gone++;
      // Right before the second listing's last read, which every other proof comes before.
      if (!changed && gone === 1 && (name === "the next listing changed" ? e.name === "listAccounts" : e.name === "listAccounts" || e.name === "storageGet") && e.phase === "before") {
        changed = true;
        change(f);
      }
    });
    const review = (await reviewStartOver(f.deps))!;
    assert.deepEqual(await startOver(f.deps, review), { kind: "stopped", reason, cleared: 1 }, name);
    assert.equal([IND, POW, ETF].filter((isin) => f.host.storage.has(listingKey(isin))).length, 2, name);
  }
});

test("Start over: a listing another tab confirms while it runs stays, listed, and it isn't said to be all clear", async () => {
  // One already cleared, confirmed again; and a new one.
  for (const isin of [IND, "INE000W01016"]) {
    const f = await imported();
    f.deleteImports(f.id);
    f.host.hooks.push((e) => {
      if (e.name !== "storageDelete" || e.phase !== "after" || e.args[0] !== listingKey(POW)) return;
      f.host.storage.set(INDEX_KEY, JSON.stringify([...new Set([...JSON.parse(f.host.storage.get(INDEX_KEY)!), isin])].sort()));
      f.host.storage.set(listingOwnerKey("XNSE", "EXTEX"), isin);
      f.host.storage.set(listingKey(isin), JSON.stringify({ symbol: "EXTEX", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" }));
    });
    assert.deepEqual(await reviewed(f.deps), { kind: "stopped", reason: "changed", cleared: 3 });
    assert.deepEqual((await listMappings(f.host)).map((m) => [m.isin, m.listing.symbol]), [[isin, "EXTEX"]]);
    assert.equal(f.host.storage.has(assetOwnerKey(f.old.assetId!)), false);
  }
});
