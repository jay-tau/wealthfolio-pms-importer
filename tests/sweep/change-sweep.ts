// The change sweep (step 7, round 4; its own run, `pnpm test:sweep`, in two files so each stays
// well inside a two-minute run: host-change-import.test.ts and host-change-other.test.ts): every
// kind of outside change, injected before every awaited host call of every operation that writes
// (spec §7.2's tab rule), generated from each operation's own call list, as the timezone sweep does
// for the zone alone. A change lands through the fake's
// hooks, as another tab or Wealthfolio itself would make it. After each run:
// - no add-on row exists without a record whose batch (or checkpoint) covers it;
// - no quote is written into a manually priced asset;
// - the run refused, or what it wrote equals what a fresh run started after the change writes (a
//   crash at the same call, the change, then the operation again in a new session, waiting out any
//   hold).
// The only changes allowed to go unseen are those inside the accepted windows: right before a
// write, after its first re-read; inside a write's final validation group (after its first call,
// which the code marks, src/host/probe.ts, to the write), the import's group (from the final guard
// to `import`) being the stated import exception. Made-up accounts, listings and amounts only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey, digestOf, parseRecord, serializeRecord } from "../../src/core/index.ts";
import type { Statement } from "../../src/wealthspectrum/types.ts";
import type { CallName } from "../../src/host/fake.ts";
import {
  type Evaluation, IMPORT_SETTLED_MS, KeyedQueue, chooseAccount, clearDeletedAsset, confirmListing, createAccount, evaluateDrop, firstRunState, forgetAccount,
  assetOwnerKey, importDrop, listingKey, listingOwnerKey, normaliseActivities, rankResults, readListing, releaseBatch, suggestListings,
} from "../../src/host/index.ts";
import { probe } from "../../src/host/probe.ts";
import { IND, TEX, TZ, type World, answerFirstRun, restart, statementOf, world } from "../support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];

interface Ctx {
  w: World;
  accountId: string;
  /** The operation's own inputs (a statement and its screen, a listing option, a fingerprint, …). */
  statement?: Statement;
  screen?: Evaluation;
  option?: Awaited<ReturnType<typeof rankResults>>["options"][number];
  fingerprint?: string;
}

interface Op {
  name: string;
  setup(): Promise<Ctx>;
  /** One run, in the context's session; true when it did what it set out to. */
  run(ctx: Ctx): Promise<boolean>;
  /** The reference: the operation again in a new session (a reload), any hold waited out. */
  fresh(ctx: Ctx): Promise<boolean>;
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
const importOp = (name: string, setup: () => Promise<Ctx>): Op => ({
  name,
  setup: async () => {
    const c = await setup();
    c.screen = await evaluateDrop(c.w.deps, c.accountId, c.statement!);
    assert.ok(c.screen.importable, `${name}: the screen admits the drop`);
    return c;
  },
  run: async (c) => (await importDrop(c.w.deps, c.screen!)).kind === "imported",
  fresh: freshImport,
});
const madeUp = (symbol: string) => ({
  symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", longName: "MADE-UP LTD",
});

const OPS: Op[] = [
  importOp("import (first)", inception),
  importOp("import (next)", async () => ({ ...(await afterS01()), statement: statementOf(S03) })),
  importOp("import (recovery)", async () => {
    const c = await afterS01();
    c.statement = statementOf(S03);
    c.w.host.importMode = "short";
    await importDrop(c.w.deps, await evaluateDrop(c.w.deps, c.accountId, c.statement));
    c.w.host.importMode = "normal";
    return c;
  }),
  {
    name: "forget",
    setup: async () => {
      const c = await afterS01();
      c.w.host.rows = c.w.host.rows.filter((r) => r.accountId !== c.accountId);
      return c;
    },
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
    run: async (c) => (await releaseBatch(c.w.deps, c.accountId)).kind === "released",
    fresh: async (c) => (await releaseBatch(restart(c.w).deps, c.accountId)).kind === "released",
  },
  {
    name: "confirm (new)",
    setup: async () => {
      const w = world();
      const s = await suggestListings(w.host, IND);
      return { w, accountId: "", option: s.options[s.preselected!] };
    },
    run: async (c) => (await confirmListing(c.w.host, c.w.deps.locks, IND, c.option!)).ok,
    fresh: async (c) => (await confirmListing(c.w.host, new KeyedQueue(), IND, c.option!)).ok,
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
    run: async (c) => (await confirmListing(c.w.host, c.w.deps.locks, TEX, c.option!)).ok,
    fresh: async (c) => (await confirmListing(c.w.host, new KeyedQueue(), TEX, c.option!)).ok,
  },
  {
    name: "clear a deleted asset",
    setup: async () => {
      const c = await afterS01();
      c.w.host.build = "web";
      const old = (await readListing(c.w.host, IND))!.assetId!;
      c.w.host.rows = c.w.host.rows.filter((r) => r.accountId !== c.accountId);
      c.w.host.deleteAsset(old);
      assert.equal((await forgetAccount(c.w.deps, c.accountId)).kind, "forgotten");
      return c;
    },
    run: async (c) => (await clearDeletedAsset(c.w.host, c.w.deps.locks, IND)).ok,
    // Done, or nothing left to do: the mapping already without its asset (a crash after its write
    // leaves only the old owner key, which isn't believed).
    fresh: async (c) => {
      const r = await clearDeletedAsset(c.w.host, new KeyedQueue(), IND);
      return r.ok || (r.reason === "no-asset" && (await readListing(c.w.host, IND))?.assetId === undefined && (await readListing(c.w.host, IND)) !== undefined);
    },
  },
  {
    name: "choose an account",
    setup: async () => {
      const w = world();
      const acct = w.host.addAccount({ name: "Made-up empty" });
      const st = await firstRunState(w.deps, statementOf(S01));
      return { w, accountId: acct.id, fingerprint: st.fingerprint };
    },
    run: async (c) => (await chooseAccount(c.w.host, c.w.deps.locks, c.fingerprint!, c.accountId)).ok,
    fresh: async (c) => (await chooseAccount(c.w.host, new KeyedQueue(), c.fingerprint!, c.accountId)).ok,
  },
  {
    name: "create an account",
    setup: async () => {
      const w = world();
      const st = await firstRunState(w.deps, statementOf(S01));
      return { w, accountId: "", fingerprint: st.fingerprint };
    },
    run: async (c) => (await createAccount(c.w.host, c.w.deps.locks, c.fingerprint!, c.w.clock)).ok,
    fresh: async (c) => (await createAccount(c.w.host, new KeyedQueue(), c.fingerprint!, c.w.clock)).ok,
  },
];

/** The asset a security's listing names, or one with its symbol. */
const indAsset = (c: Ctx) => {
  const id = (() => {
    const t = c.w.host.storage.get(listingKey(IND));
    return t ? (JSON.parse(t) as { assetId?: string }).assetId : undefined;
  })();
  return c.w.host.assets.find((a) => a.id === id) ?? c.w.host.assets.find((a) => a.symbol === "EXIND");
};
const account = (c: Ctx) => c.w.host.accounts.find((a) => a.id === c.accountId) ?? c.w.host.accounts[0];

/** Each kind of outside change. Each leaves a fresh run refusing, or does nothing to what it writes. */
const CHANGES: { name: string; apply(c: Ctx): void }[] = [
  {
    name: "the record's text",
    apply: (c) => {
      const id = c.accountId || c.w.host.accounts[0]?.id;
      if (!id) return;
      const text = c.w.host.storage.get(accountKey(id));
      const r = text === undefined ? undefined : parseRecord(text);
      c.w.host.storage.set(accountKey(id), r
        ? serializeRecord({ ...r, digest: "e".repeat(64) })
        : serializeRecord({ fingerprint: "e".repeat(64), timezone: TZ, generation: "other-tab", to: null, digest: digestOf([], null), intervalDates: [], batch: { from: "2026-11-01", to: "2026-12-31", planHash: "e".repeat(64) } }));
    },
  },
  { name: "an owner key", apply: (c) => void c.w.host.storage.delete(listingOwnerKey("XNSE", "EXIND")) },
  {
    name: "an isin: mapping",
    apply: (c) => {
      const t = c.w.host.storage.get(listingKey(IND));
      if (t) c.w.host.storage.set(listingKey(IND), JSON.stringify({ ...JSON.parse(t), symbol: "EXINDX" }));
    },
  },
  {
    name: "a foreign activity",
    apply: (c) => {
      const a = account(c);
      if (a) c.w.host.addForeignRow(a.id);
    },
  },
  {
    name: "an edit to an add-on row",
    apply: (c) => {
      const row = c.w.host.rows.find((r) => r.sourceRecordId?.startsWith("addon:") && r.activityType === "DEPOSIT");
      if (row) row.amount = String(Number(row.amount) + 1);
    },
  },
  { name: "the timezone", apply: (c) => void (c.w.host.timezoneSetting = "UTC") },
  {
    name: "the account's C3 facts",
    apply: (c) => {
      const a = account(c);
      if (a) a.currency = "USD";
    },
  },
  {
    name: "the archived flag",
    apply: (c) => {
      const a = account(c);
      if (a) a.isArchived = true;
    },
  },
  {
    name: "an asset's quote mode",
    apply: (c) => {
      const a = indAsset(c);
      if (a) a.quoteMode = "MANUAL";
    },
  },
  {
    name: "an asset's multiplier",
    apply: (c) => {
      const a = indAsset(c);
      if (a) a.metadata = { contractMultiplier: 2 };
    },
  },
  {
    name: "an asset's identity",
    apply: (c) => {
      const a = indAsset(c);
      if (a) a.symbol = "EXINDZ";
    },
  },
  {
    name: "a new asset for an unresolved key",
    apply: (c) => {
      if (!c.w.host.assets.some((a) => a.symbol === "EXIND")) c.w.host.addAsset({ symbol: "EXIND", name: "MADE-UP NEW", quoteMode: "MANUAL" });
    },
  },
];

const WRITES = new Set<CallName>(["storageSet", "storageDelete", "createAccount", "importActivities"]);
const READS = new Set<CallName>(["storageGet", "listAccounts", "listActivities", "timezone", "assetProfile"]);

/** One clean run: its calls, and the windows (1-based call numbers before which a change may go unseen). */
async function cleanRun(op: Op): Promise<{ calls: CallName[]; window: Set<number> }> {
  const c = await op.setup();
  const base = c.w.host.calls.length;
  const groups: { name: string; at: number }[] = [];
  probe.group = (name) => groups.push({ name, at: c.w.host.calls.length - base });
  try {
    assert.ok(await op.run(c), `${op.name}: the clean run succeeds`);
  } finally {
    probe.group = undefined;
  }
  const calls = c.w.host.calls.slice(base);
  const window = new Set<number>();
  calls.forEach((name, i) => {
    if (!WRITES.has(name)) return;
    // Right before a write, after its re-reads: the write itself, and every read of the run of
    // storage and account reads just before it but the first (a change before the first re-read is
    // one it must see). A write with no read right before it has no window at all: nothing was
    // re-read for it.
    if (i === 0 || !READS.has(calls[i - 1])) return;
    window.add(i + 1);
    let first = i;
    while (first > 0 && (calls[first - 1] === "storageGet" || calls[first - 1] === "listAccounts")) first--;
    for (let j = first + 1; j < i; j++) window.add(j + 1);
  });
  for (const g of groups) {
    // After the group's first call, to its write (the import's to `import` itself): a change before
    // the group's first call is one the group must see.
    const end = calls.findIndex((name, i) => i >= g.at && (g.name === "import" ? name === "importActivities" : WRITES.has(name)));
    for (let k = g.at + 2; k <= (end < 0 ? calls.length : end + 1); k++) window.add(k);
  }
  return { calls, window };
}

/**
 * The host's state as the add-on reads it: an owner key no mapping backs isn't believed (spec §5),
 * so one left by a crash between a mapping's write and the old owner key's delete, which a fresh
 * run finds nothing to do about, counts as absent.
 */
function believed(c: Ctx): string {
  const snap = JSON.parse(c.w.host.snapshot()) as { storage: [string, string][] };
  const backed = new Set<string>();
  for (const [key, value] of snap.storage) {
    if (!key.startsWith(listingKey(""))) continue;
    const isin = key.slice(listingKey("").length);
    const m = JSON.parse(value) as { symbol?: string; exchangeMic?: string; assetId?: string };
    if (m.symbol !== undefined && m.exchangeMic !== undefined) backed.add(`${listingOwnerKey(m.exchangeMic, m.symbol)}\u0000${isin}`);
    if (m.assetId !== undefined) backed.add(`${assetOwnerKey(m.assetId)}\u0000${isin}`);
  }
  snap.storage = snap.storage.filter(([key, value]) => !(key.startsWith("listing:") || key.startsWith("asset:")) || backed.has(`${key}\u0000${value}`));
  return JSON.stringify(snap);
}

/** What must hold after any run: no add-on row outside a record's history or batch, no quote written. */
function invariants(c: Ctx, label: string, found: string[]): void {
  if (c.w.host.quotes.length) found.push(`${label}: a quote written into a manually priced asset`);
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

async function sweep(op: Op): Promise<{ pairs: number; found: string[]; windowed: string[] }> {
  const { calls, window } = await cleanRun(op);
  const found: string[] = [];
  /** What a change inside an accepted window did (reported, not failed). */
  const windowed: string[] = [];
  let pairs = 0;
  for (let k = 1; k <= calls.length; k++) {
    for (const change of CHANGES) {
      pairs++;
      const label = `${op.name}: ${change.name} before call ${k} (${calls[k - 1]})`;
      const c = await op.setup();
      const base = c.w.host.calls.length;
      let applied = false;
      c.w.host.hooks.push((e) => {
        if (!applied && e.index === base + k && e.phase === "before") {
          applied = true;
          change.apply(c);
        }
      });
      let ok = false;
      try {
        ok = await op.run(c);
      } catch {
        ok = false;
      }
      c.w.host.hooks = [];
      if (window.has(k)) {
        // Inside an accepted window: what the change does there isn't the run's to see. Counted.
        const excused: string[] = [];
        invariants(c, label, excused);
        windowed.push(...excused);
        continue;
      }
      invariants(c, label, found);
      if (!ok) continue;
      // The reference: a crash at the same call, the change, then a fresh run. A fresh run started
      // where the run was draws the generations the run drew from there: the crashed run's are
      // handed out again.
      const ref = await op.setup();
      const random = ref.w.deps.random;
      const drawn: string[] = [];
      const again: string[] = [];
      ref.w.deps.random = {
        salt: () => random.salt(),
        generation: () => {
          const g = again.shift() ?? random.generation();
          drawn.push(g);
          return g;
        },
      };
      const rbase = ref.w.host.calls.length;
      ref.w.host.hooks.push((e) => {
        if (e.index === rbase + k && e.phase === "before") throw new Error("crash");
      });
      try {
        await op.run(ref);
      } catch {
        // The crash.
      }
      ref.w.host.hooks = [];
      again.push(...drawn.splice(0));
      change.apply(ref);
      let refOk = false;
      try {
        refOk = await op.fresh(ref);
      } catch {
        refOk = false;
      }
      if (!refOk) found.push(`${label}: it succeeded, but a fresh run after the change refuses`);
      else if (believed(c) !== believed(ref)) found.push(`${label}: it wrote something other than a fresh run after the change`);
    }
  }
  return { pairs, found, windowed };
}

/** The sweep of each operation whose name `pick` accepts, one test each. */
export function sweepTests(pick: (name: string) => boolean): void {
  for (const op of OPS.filter((o) => pick(o.name))) {
    test(`change sweep: ${op.name}`, { timeout: 110_000 }, async () => {
      const { pairs, found, windowed } = await sweep(op);
      if (process.env.PMS_SWEEP === "calls") {
        const { calls, window } = await cleanRun(op);
        console.log(`${op.name}: ${calls.map((c, i) => `${i + 1}${window.has(i + 1) ? "*" : ""} ${c}`).join(", ")}`);
      }
      if (process.env.PMS_SWEEP) {
        console.log(`${op.name}: ${pairs} (call, change) pairs; ${found.length} found; ${windowed.length} inside an accepted window`);
        for (const x of windowed) console.log(`  window: ${x}`);
      }
      assert.deepEqual(found, [], `${op.name}: ${pairs} pairs`);
    });
  }
}
