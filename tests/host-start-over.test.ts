// Start over (spec §7.3): what it clears, what stops it, and that stopping anywhere leaves nothing to
// repair. Made-up accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey, digestOf, serializeRecord } from "../src/core/index.ts";
import {
  INDEX_KEY, assetOwnerKey, evaluateDrop, firstRunState, importDrop, listingKey, listingNameKey, listingOwnerKey, readListing, reviewStartOver, startOver, suggestListings,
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
const deleteAccount = ({ host, id }: { host: World["host"]; id: string }) => {
  host.accounts = host.accounts.filter((a) => a.id !== id);
  host.rows = host.rows.filter((r) => r.accountId !== id);
};
/** What Start over leaves in the add-on's storage: the salt and each client's account choice. */
const kept = (host: World["host"]) => [...host.storage.keys()].filter((k) => k !== "salt" && !k.startsWith("client:"));

test("Start over: nothing is cleared while an account has the add-on's activities", async () => {
  const f = await imported();
  const before = f.host.snapshot();
  assert.deepEqual(await reviewStartOver(f.deps), { accounts: [{ id: f.id, name: f.host.accounts[0].name, count: f.host.addonRows(f.id).length }], archived: [], listings: 3 });
  assert.deepEqual(await startOver(f.deps, []), { kind: "stopped", reason: "activities-remain", cleared: 0 });
  assert.equal(f.host.snapshot(), before);
});

test("Start over: with the account deleted, every listing goes, and the same files are a first import again", async () => {
  const f = await imported();
  f.host.enrichAssets();
  deleteAccount(f);
  const { accounts, rows, assets } = structuredClone({ accounts: f.host.accounts, rows: f.host.rows, assets: f.host.assets });
  assert.deepEqual(await reviewStartOver(f.deps), { accounts: [], archived: [], listings: 3 });
  assert.deepEqual(await startOver(f.deps, []), { kind: "done", cleared: 3 });
  // The deleted account's own record isn't one it can find: no account has that ID again.
  assert.deepEqual(kept(f.host).filter((k) => !k.includes(f.id)), []);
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
  assert.deepEqual(await startOver(f.deps, []), { kind: "done", cleared: 3 });
  assert.deepEqual(kept(f.host), []);
  assert.deepEqual(f.host.rows, [manual], "an activity the add-on didn't import stays");
  assert.equal((await firstRunState(f.deps, inception())).account?.id, f.id);
  assert.deepEqual(await startOver(f.deps, []), { kind: "done", cleared: 0 }, "nothing left to clear");
});

test("Start over: archived accounts are the user's to answer for, and one with a saved history has to be unarchived", async () => {
  const f = await imported();
  const record = f.host.storage.get(accountKey(f.id))!;
  deleteAccount(f);
  const archive = f.host.addAccount({ name: "EXAMPLE ARCHIVE", isArchived: true });
  const review = (await reviewStartOver(f.deps))!;
  assert.deepEqual(review.archived, [{ id: archive.id, name: "EXAMPLE ARCHIVE" }]);
  const before = f.host.snapshot();
  assert.deepEqual(await startOver(f.deps, []), { kind: "stopped", reason: "archived", cleared: 0 });
  assert.equal(f.host.snapshot(), before);
  f.host.storage.set(accountKey(archive.id), record);
  const hidden = await startOver(f.deps, review.archived);
  assert.deepEqual(hidden, { kind: "account", name: "EXAMPLE ARCHIVE", outcome: { kind: "account-hidden" }, cleared: 0 });
  assert.equal((await readListing(f.host, IND))!.symbol, "EXFIXOLD", "no listing goes before every history has");
  f.host.storage.delete(accountKey(archive.id));
  assert.deepEqual(await startOver(f.deps, review.archived), { kind: "done", cleared: 3 });
});

test("Start over: an account it can't read, or a listing it can't", async () => {
  const f = await imported();
  deleteAccount(f);
  // A listing saved in a form the add-on never writes can still be cleared: this is the way out of it.
  f.host.storage.set(listingKey(POW), "{}");
  const real = f.host.listAccounts.bind(f.host);
  f.host.listAccounts = async () => [...await real(), { id: "made-up-broken" }] as never;
  const before = f.host.snapshot();
  assert.equal(await reviewStartOver(f.deps), undefined);
  assert.deepEqual(await startOver(f.deps, []), { kind: "stopped", reason: "unprovable", cleared: 0 });
  assert.equal(f.host.snapshot(), before);
  f.host.listAccounts = real;
  assert.deepEqual(await startOver(f.deps, []), { kind: "done", cleared: 3 });
  assert.equal(f.host.storage.has(listingKey(POW)), false);
});

test("Start over: stopped at any call, pressing it again clears the rest", async () => {
  const f = await imported();
  f.deleteImports(f.id);
  const whole = f.host.fork();
  const calls = whole.calls.length;
  assert.equal((await startOver({ ...f.deps, host: whole }, [])).kind, "done");
  const total = whole.calls.length - calls;
  assert.ok(total > 40, `only ${total} calls`);
  for (const phase of ["before", "after"] as const) for (let at = 1; at <= total; at++) {
    const host = f.host.fork();
    let n = 0;
    host.hooks.push((e) => { if (e.phase === phase && ++n === at) throw new Error("lost"); });
    const deps = { ...f.deps, host };
    const first = await startOver(deps, []);
    assert.ok(first.kind === "failed" || (first.kind === "account" && first.outcome.kind === "failed"), `${phase} ${at}: ${first.kind}`);
    host.hooks = [];
    // What's left is what the add-on can read: a listing whose owner key went is only its own again.
    for (const isin of [IND, POW, ETF]) await readListing(host, isin);
    const w = { ...f.w, host, deps };
    assert.equal((await startOver(restart(w).deps, [])).kind, "done", `${phase} ${at}`);
    for (const key of kept(host)) assert.ok(/^(listing|asset|listing-name|interval):/.test(key), `${phase} ${at}: ${key} is left`);
    assert.equal((await firstRunState(deps, inception())).listingQuestions.length, 3, `${phase} ${at}`);
  }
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
    assert.deepEqual(await startOver(f.deps, []), { kind: "stopped", reason, cleared: 1 }, name);
    assert.equal([IND, POW, ETF].filter((isin) => f.host.storage.has(listingKey(isin))).length, 2, name);
  }
});

test("Start over: a listing another tab confirms while it runs keeps its place in the index", async () => {
  const f = await imported();
  f.deleteImports(f.id);
  const other = "INE000W01016";
  f.host.hooks.push((e) => {
    if (e.name !== "storageDelete" || e.phase !== "after" || e.args[0] !== listingKey(ETF)) return;
    f.host.storage.set(INDEX_KEY, JSON.stringify([...JSON.parse(f.host.storage.get(INDEX_KEY)!), other].sort()));
    f.host.storage.set(listingOwnerKey("XNSE", "EXTEX"), other);
    f.host.storage.set(listingKey(other), JSON.stringify({ symbol: "EXTEX", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" }));
  });
  const outcome = await startOver(f.deps, []);
  assert.equal(outcome.kind, "done");
  assert.equal(f.host.storage.get(INDEX_KEY), JSON.stringify([other]));
  assert.equal((await readListing(f.host, other))!.symbol, "EXTEX");
  assert.equal(f.host.storage.has(assetOwnerKey(f.old.assetId!)), false);
});
