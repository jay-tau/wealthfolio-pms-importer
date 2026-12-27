// The change sweep (step 7, rounds 4 and 5; its own run, `pnpm test:sweep`, one file per import and
// one for the rest, so each stays well inside a two-minute run): every kind of outside change,
// injected before every awaited host call of every operation that writes (spec §7.2's tab rule),
// generated from each operation's own call list, as the timezone sweep does for the zone alone. A
// change lands through the fake's hooks, as another tab or Wealthfolio itself would make it, on the
// operation's own keys and objects (its account, its ISIN's mapping, its listing's owner, its asset,
// a competing claim on them, the `isins` index, its client's choice, a committed interval key).
//
// Each run starts from a fork of the operation's set-up state. At the chosen call the state is forked
// again, before the change: the reference, which is the operation started afresh at that point, the
// change applied (a new session: any hold waited out), the old run's later effects never in it. After
// each run:
// - no add-on row exists without a record whose batch (or checkpoint) covers it, and no quote is
//   written into a manually priced asset;
// - a run that succeeded wrote what the reference writes (an owner key no mapping backs isn't
//   believed, spec §5, so it counts as absent);
// - a run that failed wrote, after the change, only what the protocol leaves behind on purpose
//   (staging, uncommitted interval keys, asset recording, a confirmation's index and owner key), and
//   rows only if the reference sends the very same ones.
// A change is excused only inside a validation group (src/host/probe.ts marks each; a write with one
// read right before it is a group of that read) whose write is still to come, when that group read
// the changed dependency before the change: storage has no compare-and-swap. The import's group runs
// from its final guard to `import` itself: the stated import exception. A change that leaves the
// state as it was is counted apart, as a no-op. Made-up accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey, digestOf, intervalKey, parseRecord, serializeRecord } from "../../src/core/index.ts";
import type { Statement } from "../../src/wealthspectrum/types.ts";
import { type CallName, type FakeHost, type FakeRandom, fakeClock } from "../../src/host/fake.ts";
import {
  type Evaluation, IMPORT_SETTLED_MS, INDEX_KEY, KeyedQueue, assetOwnerKey, chooseAccount, clearDeletedAsset, clientKey, confirmListing, createAccount, evaluateDrop,
  type StoredListing, firstRunState, forgetAccount, importDrop, listingKey, listingNameKey, listingOwnerKey, normaliseActivities, rankResults, readListing, releaseBatch,
  reviewStartOver, serializeListing, startOver, suggestListings,
} from "../../src/host/index.ts";
import { probe } from "../../src/host/probe.ts";
import { ETF, IND, POW, TEX, TZ, type World, answerFirstRun, restart, statementOf, world } from "../support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];

/** What an operation depends on, by name: the changes act on these, and know their reads by them. */
interface Targets {
  /** Its account: the record, the activities, C3's facts, the archived flag. */
  account?: string;
  /** The ISIN whose mapping it reads, and the listing whose owner key it reads. */
  isin?: string;
  listing?: { mic: string; symbol: string };
  /** A listing change's old listing. */
  oldListing?: { mic: string; symbol: string };
  /** An asset it rests on, and the symbol an identity change gives it; another asset it rests on. */
  asset?: string;
  identity?: string;
  asset2?: string;
  /** A listing with no asset yet, which a new asset would take. */
  unresolved?: string;
  /** Another ISIN with a mapping: a competing claim's. */
  other?: string;
  /** The client whose choice it reads. */
  fingerprint?: string;
  /** A committed interval key it reads. */
  committed?: string;
  /** An asset deleted in Wealthfolio, which a change can bring back. */
  deleted?: string;
  /** An interval key the drop writes (its last new date's), which another tab's release could delete. */
  written?: string;
  /** The evaluated drop's batch (an import's): what a staged record must name. */
  plan?: { from: string; to: string; planHash: string };
}

interface Ctx {
  w: World;
  accountId: string;
  statement?: Statement;
  screen?: Evaluation;
  option?: Awaited<ReturnType<typeof rankResults>>["options"][number];
  fingerprint?: string;
  /** The asset clearDeletedAsset's set-up deleted (its mapping still names it). */
  deleted?: string;
}

interface Op {
  name: string;
  setup(): Promise<Ctx>;
  /** The operation's dependencies, as the state now names them. */
  targets(c: Ctx): Targets;
  /** One run, in the context's session; true when it did what it set out to. */
  run(ctx: Ctx): Promise<boolean>;
  /** The reference: the operation again in a new session (a reload), any hold waited out. */
  fresh(ctx: Ctx): Promise<boolean>;
  /** Whether a failed run may leave `key` changed from `before` to `after` (undefined: absent). */
  residual(key: string, before: string | undefined, after: string | undefined, t: Targets): boolean;
  /**
   * The key whose write publishes the operation's result, when cleanup follows it: another writer's
   * change to that key after it is a later write over the operation's own, not a stale read.
   */
  published?(t: Targets): string;
  /** The deletes after which only keys nothing believes are tidied away. */
  done?(key: string): boolean;
}

/** A copy of a context's world, as it is now: the host, the randomness, a clock at the same time, a forked session. */
function forkCtx(c: Ctx): Ctx {
  const host = c.w.host.fork();
  const clock = fakeClock(c.w.clock.now());
  host.now = () => clock.now();
  const deps = { host, clock, random: (c.w.deps.random as FakeRandom).fork(), locks: new KeyedQueue(), holds: c.w.deps.holds.fork() };
  return { ...c, w: { host, clock, deps } };
}

async function inception(): Promise<Ctx> {
  const w = world();
  const statement = statementOf(S01);
  return { w, accountId: await answerFirstRun(w, statement), statement };
}
async function afterS01(): Promise<Ctx> {
  const c = await inception();
  assert.equal((await importDrop(c.w.deps, await evaluateDrop(c.w.deps, c.accountId, c.statement!))).kind, "imported");
  return c;
}
const pending = (e: Evaluation) => e.blockers.some((b) => b.code === "import-pending");
async function freshImport(ctx: Ctx): Promise<boolean> {
  const r = restart(ctx.w);
  let screen = await evaluateDrop(r.deps, ctx.accountId, ctx.statement!);
  if (pending(screen)) {
    r.clock.advance(IMPORT_SETTLED_MS);
    screen = await evaluateDrop(r.deps, ctx.accountId, ctx.statement!);
  }
  return (await importDrop(r.deps, screen)).kind === "imported";
}
const mappingOf = (h: FakeHost, isin: string) => {
  const t = h.storage.get(listingKey(isin));
  return t === undefined ? undefined : (JSON.parse(t) as { symbol: string; exchangeMic: string; assetId?: string });
};
const listingOfIsin = (h: FakeHost, isin: string) => {
  const m = mappingOf(h, isin);
  return m && { mic: m.exchangeMic, symbol: m.symbol };
};
/** The fingerprint of the one client whose choice is saved (the drops' only client). */
/**
 * A `checkImport` that reads assets: one with a trade (3.14.0 resolves and hydrates a trade's asset;
 * a cash row reads none, so a cash-only recovery's final check reads the account alone).
 */
const tradesChecked = (call: Call) => call.name === "checkImport" && (call.args[0] as { activityType?: string }[]).some((r) => r.activityType === "BUY" || r.activityType === "SELL");
/** A made-up ISIN no drop here trades: a claim by it is seen only by reading the asset's owner. */
const OUTSIDE = "INE000V01018";
const choiceOf = (h: FakeHost) => [...h.storage.keys()].find((k) => k.startsWith(clientKey("")))?.slice(clientKey("").length);
/** The last committed date's interval key of an account's record. */
const committedKey = (h: FakeHost, accountId: string) => {
  const t = h.storage.get(accountKey(accountId));
  const r = t === undefined ? undefined : parseRecord(t);
  if (!r || r.to === null) return undefined;
  const dates = r.intervalDates.filter((d) => d <= r.to!);
  return dates.length ? intervalKey(accountId, r.generation, dates.at(-1)!) : undefined;
};

/** The batch the evaluated drop stages. */
const planOf = (c: Ctx) => {
  const a = c.screen?.analysis;
  return a && { from: a.from, to: a.to, planHash: a.planHash };
};

/** The interval key of the drop's last date, under the account record's generation (once there is one). */
const writtenKey = (c: Ctx) => {
  const t = c.w.host.storage.get(accountKey(c.accountId));
  const r = t === undefined ? undefined : parseRecord(t);
  const last = Object.keys(c.screen?.analysis?.intervals ?? {}).sort().at(-1);
  return r && last ? intervalKey(c.accountId, r.generation, last) : undefined;
};

/**
 * What a failed import may leave: staging and its mark (no checkpoint), uncommitted interval keys,
 * asset recording. The staged batch is the evaluated drop's (its dates and plan hash), and an earlier
 * attempt's mark stays: as it was (its time and submission ID; settled once `import` answers, never
 * unsettled again), or a new mark, a submission of its own. A stage write keeps the prior ID; a fresh
 * one comes only with a mark made since (the recovery's set-up moves the clock on after its mark).
 */
function importResidual(key: string, before: string | undefined, after: string | undefined, t: Targets): boolean {
  if (after === undefined) return false;
  if (key === accountKey(t.account!)) {
    const a = parseRecord(after);
    const b = before === undefined ? undefined : parseRecord(before);
    if (!a?.batch || !t.plan) return false;
    if (a.batch.from !== t.plan.from || a.batch.to !== t.plan.to || a.batch.planHash !== t.plan.planHash) return false;
    const was = b?.batch?.planHash === a.batch.planHash ? b.batch : undefined;
    if (was?.submittedAt !== undefined) {
      if (a.batch.submittedAt === undefined || a.batch.submissionId === undefined) return false;
      const same = a.batch.submissionId === was.submissionId;
      if (same && (a.batch.submittedAt !== was.submittedAt || (was.settled === true && a.batch.settled !== true))) return false;
      if (!same && a.batch.submittedAt <= was.submittedAt) return false;
    }
    return b ? a.to === b.to && a.digest === b.digest && a.generation === b.generation : a.to === null;
  }
  // Only past the committed `to` (failedWrites checks the date): uncommitted, ignored until the checkpoint.
  if (key.startsWith(`interval:${t.account}:`)) return true;
  if (key.startsWith("isin:")) {
    if (before === undefined) return false;
    const a = JSON.parse(after) as Record<string, unknown>;
    const b = JSON.parse(before) as Record<string, unknown>;
    const { assetId, ...rest } = a;
    return b.assetId === undefined && typeof assetId === "string" && JSON.stringify(rest) === JSON.stringify(b);
  }
  if (key.startsWith("asset:")) return before === undefined && /^IN[A-Z0-9]{10}$/.test(after);
  return false;
}
const none = () => false;

const OPS: Op[] = [
  {
    name: "import (first)",
    setup: async () => {
      const c = await inception();
      // An existing asset for IND's listing, with no activity on it yet: IND's trades go out on it,
      // and it can still be deleted (POW's and the ETF's go out without one).
      const ind = listingOfIsin(c.w.host, IND)!;
      c.w.host.addAsset({ symbol: ind.symbol, name: "MADE-UP INDUSTRIES" });
      c.screen = await evaluateDrop(c.w.deps, c.accountId, c.statement!);
      assert.ok(c.screen.importable);
      return c;
    },
    targets: (c) => ({
      account: c.accountId, isin: IND, listing: listingOfIsin(c.w.host, IND), unresolved: listingOfIsin(c.w.host, POW)?.symbol, other: POW,
      asset: mappingOf(c.w.host, IND)?.assetId ?? c.w.host.assets.find((a) => a.symbol === listingOfIsin(c.w.host, IND)?.symbol)?.id,
      fingerprint: choiceOf(c.w.host), written: writtenKey(c), plan: planOf(c),
    }),
    run: async (c) => (await importDrop(c.w.deps, c.screen!)).kind === "imported",
    fresh: freshImport,
    residual: importResidual,
  },
  ...(["next", "recovery"] as const).map((kind): Op => ({
    name: `import (${kind})`,
    setup: async () => {
      const c = await afterS01();
      c.statement = statementOf(S03);
      if (kind === "recovery") {
        c.w.host.importMode = "short";
        await importDrop(c.w.deps, await evaluateDrop(c.w.deps, c.accountId, c.statement));
        c.w.host.importMode = "normal";
        // A second on: the recovery's own mark, if it makes one, is later than this one.
        c.w.clock.advance(1_000);
      }
      c.screen = await evaluateDrop(c.w.deps, c.accountId, c.statement);
      assert.ok(c.screen.importable);
      return c;
    },
    targets: (c) => ({
      account: c.accountId, isin: POW, listing: listingOfIsin(c.w.host, POW), asset: mappingOf(c.w.host, POW)?.assetId, other: IND,
      // The other asset a trade goes out on (the ETF's), read before POW's in the final guard.
      asset2: mappingOf(c.w.host, ETF)?.assetId, committed: committedKey(c.w.host, c.accountId), written: writtenKey(c), fingerprint: choiceOf(c.w.host),
      plan: planOf(c),
    }),
    run: async (c) => (await importDrop(c.w.deps, c.screen!)).kind === "imported",
    fresh: freshImport,
    residual: importResidual,
  })),
  {
    name: "forget",
    setup: async () => {
      const c = await afterS01();
      c.w.host.rows = c.w.host.rows.filter((r) => r.accountId !== c.accountId);
      return c;
    },
    targets: (c) => ({ account: c.accountId, committed: committedKey(c.w.host, c.accountId) }),
    run: async (c) => (await forgetAccount(c.w.deps, c.accountId)).kind === "forgotten",
    fresh: async (c) => {
      const r = restart(c.w);
      let o = await forgetAccount(r.deps, c.accountId);
      if (o.kind === "import-pending") {
        r.clock.advance(IMPORT_SETTLED_MS);
        o = await forgetAccount(r.deps, c.accountId);
      }
      return o.kind === "forgotten";
    },
    residual: none,
  },
  {
    name: "start over",
    setup: async () => {
      const c = await afterS01();
      c.w.host.rows = c.w.host.rows.filter((r) => r.accountId !== c.accountId);
      return c;
    },
    targets: (c) => ({
      account: c.accountId, isin: IND, listing: listingOfIsin(c.w.host, IND), asset: mappingOf(c.w.host, IND)?.assetId, other: POW,
      committed: committedKey(c.w.host, c.accountId),
    }),
    run: async (c) => (await startOver(c.w.deps, (await reviewStartOver(c.w.deps))!)).kind === "done",
    fresh: async (c) => {
      const r = restart(c.w);
      let o = await startOver(r.deps, (await reviewStartOver(r.deps))!);
      if (o.kind === "account" && o.outcome.kind === "import-pending") {
        r.clock.advance(IMPORT_SETTLED_MS);
        o = await startOver(r.deps, (await reviewStartOver(r.deps))!);
      }
      return o.kind === "done";
    },
    published: (t) => listingKey(t.isin!),
    done: (key) => key.startsWith(listingKey("")),
    // It clears one thing after another, each on its own proof (Forget's own is swept above): a change that stops
    // it at one leaves those before it gone, or an account's record marked as being forgotten. A cleared
    // listing's owner keys and name go after it: nothing believes them once it's gone.
    residual: (key, before, after) => /^(isin|listing|asset|listing-name|interval):/.test(key) ? after === undefined
      : key.startsWith("account:") && (after === undefined || (before !== undefined && after === serializeRecord({ ...parseRecord(before)!, forgetting: true }))),
  },
  {
    name: "release",
    setup: async () => {
      const c = await afterS01();
      c.w.host.hooks.push((e) => {
        if (e.name === "checkImport" && e.phase === "before") throw new Error("unreachable");
      });
      await importDrop(c.w.deps, await evaluateDrop(c.w.deps, c.accountId, statementOf(S03)));
      c.w.host.hooks = [];
      return c;
    },
    targets: (c) => ({ account: c.accountId, committed: committedKey(c.w.host, c.accountId) }),
    run: async (c) => (await releaseBatch(c.w.deps, c.accountId)).kind === "released",
    fresh: async (c) => (await releaseBatch(restart(c.w).deps, c.accountId)).kind === "released",
    residual: none,
  },
  {
    name: "confirm (new)",
    setup: async () => {
      const w = world();
      // Another ISIN's mapping already there, for competing claims.
      const pow = await suggestListings(w.host, POW, "EXAMPLE POWER LTD");
      assert.equal((await confirmListing(w.host, w.deps.locks, POW, pow.options[pow.preselected!])).ok, true);
      const s = await suggestListings(w.host, IND, "EXAMPLE INDUSTRIES LTD");
      return { w, accountId: "", option: s.options[s.preselected!] };
    },
    targets: (c) => ({ isin: IND, listing: { mic: c.option!.listing!.exchangeMic, symbol: c.option!.listing!.symbol }, other: POW }),
    run: async (c) => (await confirmListing(c.w.host, c.w.deps.locks, IND, c.option!)).ok,
    fresh: async (c) => (await confirmListing(c.w.host, new KeyedQueue(), IND, c.option!)).ok,
    published: (t) => listingKey(t.isin!),
    // A confirmation stopped after its first writes leaves the index entry and the listing's owner
    // key (unbelieved while no mapping names it).
    residual: (key, before, after, t) =>
      (key === INDEX_KEY && after !== undefined && (JSON.parse(after) as string[]).includes(t.isin!) && JSON.stringify((JSON.parse(after) as string[]).filter((x) => x !== t.isin)) === (before ?? "[]"))
      || (key === listingOwnerKey(t.listing!.mic, t.listing!.symbol) && after === t.isin),
  },
  {
    name: "confirm (change)",
    setup: async () => {
      const c = await afterS01();
      const first = await rankResults(c.w.host, TEX, [madeUp("EXTEXA")]);
      assert.equal((await confirmListing(c.w.host, c.w.deps.locks, TEX, first.options[0])).ok, true);
      c.option = (await rankResults(c.w.host, TEX, [madeUp("EXTEXB")])).options[0];
      return c;
    },
    targets: (c) => ({
      account: c.accountId, isin: TEX, listing: { mic: "XNSE", symbol: "EXTEXB" }, oldListing: { mic: "XNSE", symbol: "EXTEXA" }, other: POW,
      // An imported asset: given the old listing's identity, the guard must find the old listing imported.
      asset: mappingOf(c.w.host, IND)?.assetId, identity: "EXTEXA",
    }),
    run: async (c) => (await confirmListing(c.w.host, c.w.deps.locks, TEX, c.option!)).ok,
    fresh: async (c) => (await confirmListing(c.w.host, new KeyedQueue(), TEX, c.option!)).ok,
    published: (t) => listingKey(t.isin!),
    residual: (key, _before, after, t) => key === listingOwnerKey(t.listing!.mic, t.listing!.symbol) && after === t.isin,
  },
  {
    name: "clear a deleted asset",
    setup: async () => {
      const c = await afterS01();
      c.w.host.build = "web";
      const old = (await readListing(c.w.host, IND))!.assetId!;
      c.w.host.rows = c.w.host.rows.filter((r) => r.accountId !== c.accountId);
      c.w.host.deleteAsset(old);
      const r = await forgetAccount(c.w.deps, c.accountId);
      assert.equal(r.kind, "forgotten");
      return { ...c, deleted: old };
    },
    targets: (c) => ({ isin: IND, asset: c.deleted, deleted: c.deleted, other: POW, listing: listingOfIsin(c.w.host, IND) }),
    run: async (c) => (await clearDeletedAsset(c.w.host, c.w.deps.locks, IND)).ok,
    // Done, or nothing left to do: the mapping already without its asset.
    fresh: async (c) => {
      const r = await clearDeletedAsset(c.w.host, new KeyedQueue(), IND);
      return r.ok || (r.reason === "no-asset" && (await readListing(c.w.host, IND)) !== undefined && (await readListing(c.w.host, IND))?.assetId === undefined);
    },
    residual: none,
  },
  {
    name: "choose an account",
    setup: async () => {
      const w = world();
      const acct = w.host.addAccount({ name: "Made-up empty" });
      w.host.addAccount({ name: "Made-up other" });
      const st = await firstRunState(w.deps, statementOf(S01));
      return { w, accountId: acct.id, fingerprint: st.fingerprint };
    },
    targets: (c) => ({ account: c.accountId, fingerprint: c.fingerprint }),
    run: async (c) => (await chooseAccount(c.w.host, c.w.deps.locks, c.fingerprint!, c.accountId)).ok,
    fresh: async (c) => (await chooseAccount(c.w.host, new KeyedQueue(), c.fingerprint!, c.accountId)).ok,
    residual: none,
  },
  {
    name: "create an account",
    setup: async () => {
      const w = world();
      // A base currency other than INR: Create registers the INR pair, its own effect, allowed.
      w.host.baseCurrency = "USD";
      w.host.addAccount({ name: "Made-up other" });
      const st = await firstRunState(w.deps, statementOf(S01));
      return { w, accountId: "", fingerprint: st.fingerprint };
    },
    targets: (c) => ({ account: c.w.host.accounts.find((a) => a.name === "PMS")?.id, fingerprint: c.fingerprint }),
    run: async (c) => (await createAccount(c.w.host, c.w.deps.locks, c.fingerprint!, "PMS", c.w.clock)).ok,
    // The first run started afresh: an account remembered is done; a new account named PMS offered
    // to pick is the one to choose (as the screen offers it); only otherwise is one created.
    fresh: async (c) => {
      const st = await firstRunState(c.w.deps, statementOf(S01));
      if (st.account) return true;
      const made = st.accountQuestion?.offered.find((o) => o.account.name === "PMS");
      if (made) return (await chooseAccount(c.w.host, new KeyedQueue(), c.fingerprint!, made.account.id)).ok;
      return (await createAccount(c.w.host, new KeyedQueue(), c.fingerprint!, "PMS", c.w.clock)).ok;
    },
    residual: none,
  },
];

function madeUp(symbol: string) {
  return { symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", longName: "MADE-UP LTD" };
}

interface Call {
  name: CallName;
  args: readonly unknown[];
}

/** Each kind of outside change: what it does to the operation's targets, and which calls read what it changes. */
const CHANGES: { name: string; apply(c: Ctx, t: Targets): void; reads(call: Call, t: Targets): boolean; key?(t: Targets): string | undefined }[] = [
  {
    name: "the record's text",
    apply: (c, t) => {
      const id = t.account;
      // Only on an account that exists: another tab can't write to one not yet made.
      if (!id || !c.w.host.accounts.some((a) => a.id === id)) return;
      const text = c.w.host.storage.get(accountKey(id));
      const r = text === undefined ? undefined : parseRecord(text);
      c.w.host.storage.set(accountKey(id), r
        ? serializeRecord({ ...r, digest: "e".repeat(64) })
        : serializeRecord({ fingerprint: "e".repeat(64), timezone: TZ, generation: "other-tab", to: null, digest: digestOf([], null), intervalDates: [], batch: { from: "2026-11-01", to: "2026-12-31", planHash: "e".repeat(64) } }));
    },
    reads: (call, t) => call.name === "storageGet" && t.account !== undefined && call.args[0] === accountKey(t.account),
  },
  {
    name: "the listing's owner key, gone",
    apply: (c, t) => void (t.listing && c.w.host.storage.delete(listingOwnerKey(t.listing.mic, t.listing.symbol))),
    reads: (call, t) => call.name === "storageGet" && !!t.listing && call.args[0] === listingOwnerKey(t.listing.mic, t.listing.symbol),
  },
  {
    name: "the listing's owner key, another ISIN's",
    apply: (c, t) => void (t.listing && t.other && c.w.host.storage.set(listingOwnerKey(t.listing.mic, t.listing.symbol), t.other)),
    reads: (call, t) => call.name === "storageGet" && !!t.listing && call.args[0] === listingOwnerKey(t.listing.mic, t.listing.symbol),
  },
  {
    name: "the old listing's owner key",
    apply: (c, t) => void (t.oldListing && t.other && c.w.host.storage.set(listingOwnerKey(t.oldListing.mic, t.oldListing.symbol), t.other)),
    reads: (call, t) => call.name === "storageGet" && !!t.oldListing && call.args[0] === listingOwnerKey(t.oldListing.mic, t.oldListing.symbol),
  },
  {
    name: "the ISIN's mapping",
    apply: (c, t) => {
      if (!t.isin) return;
      // Another tab confirms the ISIN to another listing (or a first one).
      const m = mappingOf(c.w.host, t.isin) as StoredListing | undefined;
      const changed: StoredListing = m ? { ...m, symbol: `${m.symbol}X` } : { symbol: "EXOTHER", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" };
      c.w.host.storage.set(listingKey(t.isin), serializeListing(changed));
    },
    reads: (call, t) => call.name === "storageGet" && !!t.isin && call.args[0] === listingKey(t.isin),
    key: (t) => t.isin && listingKey(t.isin),
  },
  {
    name: "the isins index",
    apply: (c, t) => {
      const text = c.w.host.storage.get(INDEX_KEY);
      const list = text === undefined ? [] : (JSON.parse(text) as string[]);
      const next = list.includes(t.isin ?? "") ? list.filter((x) => x !== t.isin) : [...new Set([...list, t.other ?? IND])].sort();
      c.w.host.storage.set(INDEX_KEY, JSON.stringify(next));
    },
    reads: (call) => call.name === "storageGet" && call.args[0] === INDEX_KEY,
  },
  {
    name: "the asset's owner, another ISIN's",
    apply: (c, t) => {
      if (!t.asset || !t.other) return;
      c.w.host.storage.set(assetOwnerKey(t.asset), t.other);
      const m = mappingOf(c.w.host, t.other) as StoredListing | undefined;
      if (m) c.w.host.storage.set(listingKey(t.other), serializeListing({ ...m, assetId: t.asset }));
    },
    reads: (call, t) => call.name === "storageGet" && ((!!t.asset && call.args[0] === assetOwnerKey(t.asset)) || (!!t.other && call.args[0] === listingKey(t.other))),
  },
  {
    name: "the asset's owner, an ISIN outside the drop",
    // Its mapping isn't one the operation's evaluation read (no drop here trades it): only a
    // read of the asset's owner can see the claim.
    apply: (c, t) => {
      if (!t.asset) return;
      c.w.host.storage.set(listingKey(OUTSIDE), serializeListing({ symbol: "EXOUT", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: t.asset }));
      c.w.host.storage.set(assetOwnerKey(t.asset), OUTSIDE);
    },
    reads: (call, t) => call.name === "storageGet" && ((!!t.asset && call.args[0] === assetOwnerKey(t.asset)) || call.args[0] === listingKey(OUTSIDE)),
  },
  {
    name: "the client's choice",
    apply: (c, t) => {
      if (!t.fingerprint) return;
      const other = c.w.host.accounts.find((a) => a.name === "Made-up other");
      c.w.host.storage.set(clientKey(t.fingerprint), other?.id ?? "acct-made-up");
    },
    reads: (call, t) => call.name === "storageGet" && !!t.fingerprint && call.args[0] === clientKey(t.fingerprint),
  },
  {
    name: "a committed interval key",
    apply: (c, t) => void (t.committed && c.w.host.storage.set(t.committed, '["0","0.01"]')),
    reads: (call, t) => call.name === "storageGet" && !!t.committed && call.args[0] === t.committed,
  },
  {
    name: "an interval key the drop writes, deleted",
    apply: (c, t) => void (t.written && c.w.host.storage.delete(t.written)),
    reads: (call, t) => call.name === "storageGet" && !!t.written && call.args[0] === t.written,
  },
  {
    name: "a foreign activity",
    apply: (c, t) => void (t.account && c.w.host.accounts.some((a) => a.id === t.account) && c.w.host.addForeignRow(t.account)),
    reads: (call) => call.name === "listActivities",
  },
  {
    name: "an edit to an add-on row",
    apply: (c, t) => {
      const row = c.w.host.rows.find((r) => r.accountId === t.account && r.sourceRecordId?.startsWith("addon:") && r.activityType === "DEPOSIT");
      if (row) row.amount = String(Number(row.amount) + 1);
    },
    reads: (call) => call.name === "listActivities",
  },
  { name: "the timezone", apply: (c) => void (c.w.host.timezoneSetting = "UTC"), reads: (call) => call.name === "timezone" },
  {
    name: "the account's C3 facts",
    apply: (c, t) => {
      const a = c.w.host.accounts.find((x) => x.id === t.account);
      if (a) a.currency = "USD";
    },
    // checkImport reads the account's currency too (a cash row's blank one is filled from it).
    reads: (call) => call.name === "listAccounts" || call.name === "checkImport",
  },
  {
    name: "the archived flag",
    apply: (c, t) => {
      const a = c.w.host.accounts.find((x) => x.id === t.account);
      if (a) a.isArchived = true;
    },
    reads: (call) => call.name === "listAccounts",
  },
  {
    name: "the asset's quote mode",
    apply: (c, t) => {
      const a = c.w.host.assets.find((x) => x.id === t.asset);
      if (a) a.quoteMode = "MANUAL";
    },
    // A profile read, or a `checkImport`, which reports each row's asset's quote mode.
    reads: (call, t) => (call.name === "assetProfile" && call.args[0] === t.asset) || tradesChecked(call),
  },
  {
    name: "another asset's quote mode",
    apply: (c, t) => {
      const a = c.w.host.assets.find((x) => x.id === t.asset2);
      if (a) a.quoteMode = "MANUAL";
    },
    reads: (call, t) => (call.name === "assetProfile" && call.args[0] === t.asset2) || tradesChecked(call),
  },
  {
    name: "the asset's multiplier",
    apply: (c, t) => {
      const a = c.w.host.assets.find((x) => x.id === t.asset);
      if (a) a.metadata = { contractMultiplier: 2 };
    },
    reads: (call, t) => call.name === "assetProfile" && call.args[0] === t.asset,
  },
  {
    name: "the asset's identity",
    apply: (c, t) => {
      const a = c.w.host.assets.find((x) => x.id === t.asset);
      if (a) a.symbol = t.identity ?? `${a.symbol}Z`;
    },
    reads: (call, t) => call.name === "assetProfile" && call.args[0] === t.asset,
  },
  {
    name: "a new asset for an unresolved listing",
    apply: (c, t) => {
      if (t.unresolved && !c.w.host.assets.some((a) => a.symbol === t.unresolved)) c.w.host.addAsset({ symbol: t.unresolved, name: "MADE-UP NEW", quoteMode: "MANUAL" });
    },
    reads: (call) => tradesChecked(call),
  },
  {
    name: "the asset deleted",
    apply: (c, t) => {
      if (!t.asset) return;
      try {
        c.w.host.deleteAsset(t.asset);
      } catch {
        // An asset with activities can't be deleted (3.14.0's repository refuses): nothing changes.
      }
    },
    reads: (call, t) => (call.name === "assetProfile" && call.args[0] === t.asset) || tradesChecked(call),
  },
  {
    name: "the asset deleted, a manual one in its place",
    apply: (c, t) => {
      const a = c.w.host.assets.find((x) => x.id === t.asset);
      if (!a) return;
      try {
        c.w.host.deleteAsset(a.id);
      } catch {
        return;
      }
      c.w.host.addAsset({ symbol: a.symbol, name: "MADE-UP REPLACEMENT", quoteMode: "MANUAL" });
    },
    reads: (call, t) => (call.name === "assetProfile" && call.args[0] === t.asset) || tradesChecked(call),
  },
  {
    name: "the deleted asset back",
    apply: (c, t) => {
      if (t.deleted && !c.w.host.assets.some((a) => a.id === t.deleted)) c.w.host.assets.push({ id: t.deleted, symbol: t.listing?.symbol ?? "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" });
    },
    reads: (call, t) => call.name === "assetProfile" && call.args[0] === t.deleted,
  },
];

const WRITES = new Set<CallName>(["storageSet", "storageDelete", "createAccount", "importActivities"]);
const READS = new Set<CallName>(["storageGet", "listAccounts", "listActivities", "timezone", "assetProfile", "checkImport", "holdings"]);
const isNameKey = (key: unknown) => typeof key === "string" && key.startsWith(listingNameKey(""));
const isNameWrite = (call: Call) => call.name === "storageSet" && isNameKey(call.args[0]);

interface Clean {
  calls: Call[];
  /** Validation groups, 1-based [first call, write]: a change before a call after `first`, up to the write, may be one of their gap. */
  groups: { first: number; write: number }[];
  targets: Targets;
  /**
   * The stated import exception, 1-based (after, through]: a change before the mark's record
   * re-read, the mark, the zone read or `import` itself, the calls after the final guard, can't be
   * seen before the rows go out. Anything else that writes a quote or an FX asset is a finding.
   */
  exception?: { after: number; through: number };
  /** What the clean run itself broke of the invariants: a provider request, a quote or an FX asset. */
  broken: string[];
}

/** One clean run from the set-up state: its calls, with their arguments, and its validation groups. */
async function cleanRun(op: Op, base: Ctx): Promise<Clean> {
  const c = forkCtx(base);
  const calls: Call[] = [];
  c.w.host.hooks.push((e) => {
    if (e.phase === "before" && !isNameWrite(e)) calls.push({ name: e.name, args: e.args });
  });
  const marks: { name: string; at: number }[] = [];
  probe.group = (name) => marks.push({ name, at: calls.length });
  try {
    assert.ok(await op.run(c), `${op.name}: the clean run succeeds`);
  } finally {
    probe.group = undefined;
    c.w.host.hooks = [];
  }
  const groups: { first: number; write: number }[] = [];
  for (const m of marks) {
    // A marked group: from its first call to its write (the import's to `import` itself).
    const end = calls.findIndex((call, i) => i >= m.at && (m.name === "import" ? call.name === "importActivities" : WRITES.has(call.name)));
    if (end >= 0) groups.push({ first: m.at + 1, write: end + 1 });
  }
  calls.forEach((call, i) => {
    // A write with a read right before it: that read is its group.
    if (WRITES.has(call.name) && i > 0 && READS.has(calls[i - 1].name)) groups.push({ first: i, write: i + 1 });
  });
  // One set of targets for every pair, applied and read alike: as the set-up state names them, and
  // what only exists once the operation has run (an asset it creates, an account it makes) as the
  // clean run left it.
  const first = op.targets(base);
  const last = op.targets(c) as Record<string, unknown>;
  const targets = { ...first } as Record<string, unknown>;
  for (const [k, v] of Object.entries(last)) if (targets[k] === undefined) targets[k] = v;
  const imp = calls.findIndex((call) => call.name === "importActivities");
  let exception: Clean["exception"];
  if (imp >= 0) {
    // By structure, whatever the code: only the mark (its record re-read and its write) and the zone
    // read come between the final guard and `import`.
    assert.deepEqual(calls.slice(imp - 3, imp).map((call) => call.name), ["storageGet", "storageSet", "timezone"], `${op.name}: the mark and the zone, then import`);
    exception = { after: imp - 3, through: imp + 1 };
  }
  const broken: string[] = [];
  invariants(c, `${op.name}: the clean run`, broken);
  return { calls, groups, targets: targets as Targets, exception, broken };
}

/** Whether a change before call `k` comes after the operation published its result to the very key it changes. */
function later(op: Op, clean: Clean, k: number, change: (typeof CHANGES)[number]): boolean {
  const last = op.done ? clean.calls.map((call) => call.name === "storageDelete" && op.done!(String(call.args[0]))).lastIndexOf(true) : -1;
  if (last >= 0 && k > last + 1) return true;
  const key = op.published?.(clean.targets);
  if (key === undefined || change.key?.(clean.targets) !== key) return false;
  return clean.calls.slice(0, k - 1).some((call) => (call.name === "storageSet" || call.name === "storageDelete") && call.args[0] === key);
}

/** Whether a change before call `k` is in a group's gap: the group read what it changes, before it, and neither reads it again nor has written yet. */
function excused(clean: Clean, k: number, change: (typeof CHANGES)[number]): boolean {
  // The group read what the change touches before it, and doesn't read it again before its write
  // (a later read would see the change: then it's the run's to see, and isn't excused).
  return clean.groups.some((g) => g.first < k && k <= g.write
    && clean.calls.slice(g.first - 1, k - 1).some((call) => change.reads(call, clean.targets))
    && !clean.calls.slice(k - 1, g.write - 1).some((call) => change.reads(call, clean.targets)));
}

/**
 * The host's state as the add-on reads it: an owner key no mapping backs isn't believed (spec §5),
 * so one left behind counts as absent.
 */
function believed(h: FakeHost): string {
  const snap = JSON.parse(h.snapshot()) as { storage: [string, string][]; rows: { createdAt?: string }[] };
  // When a row was stored is the clock's, not the run's to decide: a fresh run started later (after a
  // hold's wait, say) stores the same rows later.
  snap.rows = snap.rows.map(({ createdAt: _, ...r }) => r);
  const backed = new Set<string>();
  for (const [key, value] of snap.storage) {
    if (!key.startsWith(listingKey(""))) continue;
    const isin = key.slice(listingKey("").length);
    let m: { symbol?: string; exchangeMic?: string; assetId?: string };
    try {
      m = JSON.parse(value);
    } catch {
      continue;
    }
    if (m.symbol !== undefined && m.exchangeMic !== undefined) backed.add(`${listingOwnerKey(m.exchangeMic, m.symbol)}\u0000${isin}`);
    if (m.assetId !== undefined) backed.add(`${assetOwnerKey(m.assetId)}\u0000${isin}`);
  }
  // An interval key under a generation no record names is never read (spec §7.2): absent too.
  const generation = new Map<string, string>();
  for (const [key, value] of snap.storage) {
    if (!key.startsWith("account:")) continue;
    const r = parseRecord(value);
    if (r) generation.set(key.slice("account:".length), r.generation);
  }
  snap.storage = snap.storage.filter(([key, value]) => {
    if (isNameKey(key)) return false;
    if (key.startsWith("listing:") || key.startsWith("asset:")) return backed.has(`${key}\u0000${value}`);
    if (key.startsWith("interval:")) {
      const [, account, gen] = key.split(":");
      return generation.get(account) === gen;
    }
    return true;
  });
  // A generation is random: two runs that differ only in the one each drew wrote the same.
  snap.storage = snap.storage.map(([key, value]) => {
    if (key.startsWith("interval:")) {
      const [, account, , date] = key.split(":");
      return [`interval:${account}:<generation>:${date}`, value];
    }
    if (key.startsWith("account:") && generation.has(key.slice("account:".length))) {
      // A submission ID is random too: compared as one.
      return [key, value.replace(`"generation":${JSON.stringify(generation.get(key.slice("account:".length)))}`, '"generation":"<generation>"')
        .replace(/"submissionId":"[^"]*"/, '"submissionId":"<submission>"')];
    }
    return [key, value];
  });
  return JSON.stringify(snap);
}

/** The ISINs with a mapping the index doesn't name. */
function unindexed(h: FakeHost): string[] {
  const index = JSON.parse(h.storage.get(INDEX_KEY) ?? "[]") as string[];
  return [...h.storage.keys()].filter((key) => key.startsWith(listingKey(""))).map((key) => key.slice(listingKey("").length)).filter((isin) => !index.includes(isin));
}

/** The add-on's rows, without the fake's own numbering, as a fresh run would make them. */
const rowsOf = (h: FakeHost) => JSON.stringify(h.rows.map(({ seq: _, id: _id, createdAt: _at, ...r }) => r));

/**
 * After any run: no add-on row outside a record's history or batch (into `found`), no quote and no FX
 * asset written (into `quotes`), and never a provider request from checkImport (into `always`).
 */
function invariants(c: Ctx, label: string, found: string[], quotes: string[] = found, always: string[] = found): void {
  if (c.w.host.quotes.length) quotes.push(`${label}: a quote written into a manually priced asset`);
  // Wealthfolio's own side effects of an import: an FX asset for a currency other than the account's
  // (none here is ever right; Create's own pair for an account in another currency than the base is
  // the user's create, and allowed), and checkImport's provider requests (none of the add-on's needs one).
  if (c.w.host.fxWrites.some((x) => x.by === "import")) quotes.push(`${label}: an FX asset written`);
  if (c.w.host.providerRequests.length) always.push(`${label}: ${c.w.host.providerRequests.length} provider request(s) from checkImport`);
  for (const a of c.w.host.accounts) {
    const rows = c.w.host.addonRows(a.id);
    if (!rows.length) continue;
    const text = c.w.host.storage.get(accountKey(a.id));
    const r = text === undefined ? undefined : parseRecord(text);
    if (!r) {
      found.push(`${label}: add-on rows with no record`);
      continue;
    }
    const stored = normaliseActivities(rows.map(({ seq: _, ...x }) => ({ ...x, assetId: x.assetId ?? "" })), a.id, r.timezone).activities;
    const outside = stored.filter((x) => (r.to === null || x.localDate > r.to) && !(r.batch && x.localDate >= r.batch.from && x.localDate <= r.batch.to));
    if (outside.length) found.push(`${label}: ${outside.length} add-on row(s) neither committed nor in the record's batch`);
  }
}

/** A failed run's writes after the change: only the op's permitted residuals; rows only as the reference sends them. */
async function failedWrites(op: Op, live: Ctx, ref: Ctx, t: Targets, label: string, found: string[]): Promise<void> {
  const before = JSON.parse(ref.w.host.snapshot()) as { storage: [string, string][]; accounts: unknown[] };
  const after = JSON.parse(live.w.host.snapshot()) as { storage: [string, string][]; accounts: unknown[] };
  if (JSON.stringify(before.accounts) !== JSON.stringify(after.accounts)) found.push(`${label}: it failed, but changed the accounts`);
  const b = new Map(before.storage);
  const a = new Map(after.storage);
  const beforeRecord = t.account === undefined ? undefined : b.get(accountKey(t.account));
  const committedTo = beforeRecord === undefined ? null : (parseRecord(beforeRecord)?.to ?? null);
  for (const key of new Set([...b.keys(), ...a.keys()])) {
    if (b.get(key) === a.get(key)) continue;
    // An interval key may be written only past the committed `to`: uncommitted, ignored until the checkpoint.
    if (key.startsWith("interval:")) {
      const date = key.split(":").at(-1)!;
      if (op.residual(key, b.get(key), a.get(key), t) && (a.get(key) === undefined || committedTo === null || date > committedTo)) continue;
    } else if (op.residual(key, b.get(key), a.get(key), t)) continue;
    found.push(`${label}: it failed, but changed ${key.split(":")[0]} storage after the change`);
  }
  if (rowsOf(live.w.host) !== rowsOf(ref.w.host)) {
    const refOk = await op.fresh(ref).catch(() => false);
    if (!refOk || rowsOf(live.w.host) !== rowsOf(ref.w.host)) {
      found.push(`${label}: it failed, but sent rows a fresh run started at the change doesn't`);
      return;
    }
    // The rows a fresh run would send went out: the same drop, dropped again, must finish what this
    // one left (a batch it can't recover, an asset substituted under its binding, say, is a finding).
    const after = forkCtx(live);
    if (!(await op.fresh(after).catch(() => false))) found.push(`${label}: it failed after sending rows, and the same drop can't finish it`);
  }
}

interface Result {
  pairs: number;
  effective: number;
  noop: number;
  /** Changes to the key the operation had already published, after it did. */
  over: number;
  /** Changes after the operation's last write: nothing more is written, so nothing stale can be. */
  after: number;
  /** Changes after the clean run's last write that the run wrote after all (a repair): checked like the rest. */
  rewritten: number;
  /** Changes inside a validation group's gap. */
  excused: number;
  found: string[];
  windowed: string[];
}

async function sweep(op: Op): Promise<Result & { clean: Clean }> {
  const base = await op.setup();
  const clean = await cleanRun(op, base);
  const res: Result = { pairs: 0, effective: 0, noop: 0, over: 0, after: 0, rewritten: 0, excused: 0, found: [...clean.broken], windowed: [] };
  const lastWrite = clean.calls.reduce((at, call, i) => (WRITES.has(call.name) ? i + 1 : at), 0);
  for (let k = 1; k <= clean.calls.length; k++) {
    for (const change of CHANGES) {
      res.pairs++;
      const label = `${op.name}: ${change.name} before call ${k} (${clean.calls[k - 1].name})`;
      const c = forkCtx(base);
      let ref: Ctx | undefined;
      let effective = false;
      let calls = 0;
      /** The live run's writes from the change on (its own trace: a repair the clean run never made counts). */
      let writesAfter = 0;
      c.w.host.hooks.push((e) => {
        if (e.phase !== "before" || isNameWrite(e)) return;
        if (++calls >= k && WRITES.has(e.name)) writesAfter++;
        if (calls !== k) return;
        // The reference: the state as it is here, before the change; then the change, in both.
        ref = forkCtx(c);
        const was = c.w.host.snapshot();
        change.apply(c, clean.targets);
        effective = c.w.host.snapshot() !== was;
        change.apply(ref, clean.targets);
      });
      let ok = false;
      try {
        ok = await op.run(c);
      } catch {
        ok = false;
      }
      c.w.host.hooks = [];
      assert.ok(ref, `${label}: the change was made`);
      // Whatever the change, and wherever it lands: a mapping the run leaves is in the index, or Settings can't list it. (The change itself may take it out.)
      const lost = unindexed(c.w.host).filter((isin) => !unindexed(ref!.w.host).includes(isin));
      if (lost.length) res.found.push(`${label}: ${lost.join(", ")} left with a mapping no index entry names`);
      if (!effective) {
        res.noop++;
        continue;
      }
      res.effective++;
      if (k > lastWrite) {
        if (writesAfter === 0) {
          res.after++;
          invariants(c, label, res.found);
          continue;
        }
        res.rewritten++;
      }
      if (later(op, clean, k, change)) {
        // Another writer's later write over the operation's own: the operation's cleanup must still
        // leave no add-on row uncovered and write no quote.
        res.over++;
        invariants(c, label, res.found);
        continue;
      }
      if (excused(clean, k, change)) {
        // Inside an accepted gap: what the change does there isn't the run's to see. Counted.
        res.excused++;
        // A quote or an FX asset written is a finding unless the change came inside the stated import
        // exception; an add-on row left uncovered always is.
        const stated = clean.exception !== undefined && k > clean.exception.after && k <= clean.exception.through;
        invariants(c, label, res.found, stated ? res.windowed : res.found, res.found);
        continue;
      }
      invariants(c, label, res.found);
      if (!ok) {
        await failedWrites(op, c, ref!, clean.targets, label, res.found);
        continue;
      }
      let refOk = false;
      try {
        refOk = await op.fresh(ref!);
      } catch {
        refOk = false;
      }
      if (!refOk) res.found.push(`${label}: it succeeded, but a fresh run started at the change refuses`);
      else if (believed(c.w.host) !== believed(ref!.w.host)) res.found.push(`${label}: it wrote something other than a fresh run started at the change`);
    }
  }
  return { ...res, clean };
}

/** The sweep of each operation whose name `pick` accepts, one test each. */
export function sweepTests(pick: (name: string) => boolean): void {
  for (const op of OPS.filter((o) => pick(o.name))) {
    test(`change sweep: ${op.name}`, { timeout: 110_000 }, async () => {
      const { pairs, effective, noop, over, after, rewritten, excused: gap, found, windowed, clean } = await sweep(op);
      if (process.env.PMS_SWEEP === "calls") {
        console.log(`${op.name}: ${clean.calls.map((c, i) => `${i + 1} ${c.name}`).join(", ")}`);
        console.log(`  groups: ${clean.groups.map((g) => `${g.first}-${g.write}`).join(" ")}`);
      }
      if (process.env.PMS_SWEEP) {
        console.log(`${op.name}: ${pairs} (call, change) pairs: ${effective} effective, ${noop} no-op; ${found.length} found; ${gap} in a group's gap (${windowed.length} breaking an invariant there); ${over} over its published key; ${after} after its last write (${rewritten} more the run wrote after, checked)`);
        for (const x of windowed) console.log(`  window: ${x}`);
      }
      assert.deepEqual(found, [], `${op.name}: ${pairs} pairs`);
    });
  }
}
