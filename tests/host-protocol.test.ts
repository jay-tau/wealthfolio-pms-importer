// The write protocol, recovery and Forget (spec §7.2, §7.3) against the fake host, with a crash or a
// state change injected between every pair of calls each one makes: after any interruption nothing is
// published unless every step passed, no row is stored twice, and dropping the same files again (or
// pressing Forget again) finishes with exactly the state an uninterrupted run leaves. Then each
// failure Wealthfolio can give: checkImport's verdicts, a short or rejected import, recalculation that
// never comes or fails, an edit during the wait, and the lock.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountRecord, accountKey, intervalKey, parseRecord } from "../src/core/index.ts";
import type { Statement } from "../src/wealthspectrum/types.ts";
import type { CallEvent } from "../src/host/fake.ts";
import { type ImportOutcome, type ImportRow, HOLDINGS_TIMEOUT_MS, IMPORT_SETTLED_MS, confirmListing, evaluateDrop, forgetAccount, importDrop, rankResults, readListing } from "../src/host/index.ts";
import { IND, TZ, type World, answerFirstRun, restart, statementOf, world } from "./support/host-world.ts";

const S01 = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
const S02 = ["s02-overlap/transaction-statement.csv", "s02-overlap/bank-book.csv", "s02-overlap/open-lots.csv", "s02-overlap/capital-gain-loss.csv"];
const S03 = ["s03-next-day/transaction-statement.csv", "s03-next-day/bank-book.csv", "s03-next-day/open-lots.csv", "s03-next-day/capital-gain-loss.csv"];
const statements = new Map<string, Statement>();
const st = (files: string[]) => {
  const k = files.join();
  if (!statements.has(k)) statements.set(k, statementOf(files));
  return statements.get(k)!;
};

const recordOf = (w: World, accountId: string): AccountRecord | undefined => {
  const t = w.host.storage.get(accountKey(accountId));
  return t === undefined ? undefined : parseRecord(t);
};

/**
 * What a run leaves, generation names aside (an interrupted first import may have drawn one more):
 * the add-on's rows by record ID, the record's period, digest and batch, and its keys by date.
 */
function stateOf(w: World, accountId: string): string {
  const r = recordOf(w, accountId);
  const rows = w.host.addonRows(accountId).map((x) => `${x.sourceRecordId} ${x.date} ${x.activityType} ${x.amount} ${x.assetId} ${x.status}`).sort();
  const keys = r ? r.intervalDates.map((d) => `${d}=${w.host.storage.get(intervalKey(accountId, r.generation, d)) ?? "-"}`) : [];
  const { generation: _, ...rest } = r ?? ({} as AccountRecord);
  const mappings = [...w.host.storage.entries()].filter(([k]) => k.startsWith("isin:") || k.startsWith("asset:") || k.startsWith("listing:")).sort();
  return JSON.stringify({ record: r ? rest : null, rows, keys, mappings });
}

const noDuplicates = (w: World, accountId: string) => {
  const ids = w.host.addonRows(accountId).map((r) => r.sourceRecordId);
  assert.equal(new Set(ids).size, ids.length, "no record ID stored twice");
};

type Setup = () => Promise<{ w: World; accountId: string }>;
const inception: Setup = async () => {
  const w = world();
  return { w, accountId: await answerFirstRun(w, st(S01)) };
};
/** s01 imported, then each of `drops`. */
const after = (...drops: string[][]): Setup => async () => {
  const { w, accountId } = await inception();
  for (const files of [S01, ...drops]) {
    const e = await evaluateDrop(w.deps, accountId, st(files));
    const o = await importDrop(w.deps, e);
    assert.equal(o.kind, "imported");
  }
  return { w, accountId };
};

/** The calls an uninterrupted run of `files` makes, and the state it leaves. */
async function cleanRun(setup: Setup, files: string[]) {
  const { w, accountId } = await setup();
  const before = recordOf(w, accountId);
  const screen = await evaluateDrop(w.deps, accountId, st(files));
  const base = w.host.calls.length;
  const outcome = await importDrop(w.deps, screen);
  assert.equal(outcome.kind, "imported", JSON.stringify(outcome));
  return { calls: w.host.calls.slice(base), final: stateOf(w, accountId), before };
}

/** After an interrupted run: nothing published unless complete, no duplicates, the batch open or the record as it was. */
function afterInterruption(w: World, accountId: string, before: AccountRecord | undefined, outcome: ImportOutcome, final: string, label: string) {
  noDuplicates(w, accountId);
  const now = recordOf(w, accountId);
  if (now?.batch) return; // an open batch: the next drop of these files recovers it
  if (JSON.stringify(now) === JSON.stringify(before)) return; // nothing staged
  // Otherwise the checkpoint was published: only by a run that passed every step.
  assert.equal(stateOf(w, accountId), final, `${label}: a published checkpoint is the complete one`);
  assert.ok(outcome.kind === "imported" || (outcome.kind === "failed" && outcome.stage === "publish"), `${label}: ${outcome.kind}`);
}

/** Drop the same files again after a restart: it must finish, leaving the uninterrupted run's state. */
async function recover(w: World, accountId: string, files: string[], final: string, label: string) {
  const r = restart(w);
  let screen = await evaluateDrop(r.deps, accountId, st(files));
  if (screen.blockers.some((b) => b.code === "import-pending")) {
    // Rows handed to import, none of them visible: they may still land, so the drop waits until ten
    // minutes after the submitted mark, and only for that.
    assert.deepEqual(screen.blockers.map((b) => b.code), ["import-pending"], label);
    assert.ok(recordOf(r, accountId)?.batch?.submittedAt !== undefined, `${label}: marked`);
    r.clock.advance(IMPORT_SETTLED_MS);
    screen = await evaluateDrop(r.deps, accountId, st(files));
  }
  assert.ok(screen.importable, `${label}: the same drop is admitted again (${screen.analysis?.refusals.map((x) => x.code).join(",")}; ${JSON.stringify(screen.blockers)})`);
  const outcome = await importDrop(r.deps, screen);
  assert.equal(outcome.kind, "imported", `${label}: ${JSON.stringify(outcome)}`);
  assert.equal(stateOf(r, accountId), final, `${label}: the uninterrupted run's state`);
}

async function crashSweep(name: string, setup: Setup, files: string[]) {
  const clean = await cleanRun(setup, files);
  let points = 0;
  for (let k = 1; k <= clean.calls.length; k++) {
    for (const phase of ["before", "after"] as const) {
      const { w, accountId } = await setup();
      const before = recordOf(w, accountId);
      const screen = await evaluateDrop(w.deps, accountId, st(files));
      const base = w.host.calls.length;
      const label = `${name}: crash ${phase} call ${k} (${clean.calls[k - 1]})`;
      // The crash lands on the clean run's k-th call, checked by name too: a run that strays from the
      // clean one's calls doesn't crash somewhere else unnoticed.
      let crashed = false;
      w.host.hooks.push((e: CallEvent) => {
        if (e.index !== base + k || e.phase !== phase) return;
        assert.equal(e.name, clean.calls[k - 1], `${label}: the call`);
        crashed = true;
        throw new Error("crash");
      });
      const snapshot = w.host.snapshot();
      const outcome = await importDrop(w.deps, screen);
      w.host.hooks = [];
      assert.ok(crashed, `${label}: the crash was made`);
      // A crash in step 1's reads can only make it see something different (a profile it couldn't
      // read is an asset it can't confirm): it then writes nothing.
      if (outcome.kind === "changed") assert.equal(w.host.snapshot(), snapshot, `${label}: nothing written`);
      afterInterruption(w, accountId, before, outcome, clean.final, label);
      await recover(w, accountId, files, clean.final, label);
      points++;
    }
  }
  return points;
}

test("protocol: a crash before or after any call of an inception import leaves it recoverable, and nothing half-published", async () => {
  const n = await crashSweep("s01", inception, S01);
  assert.ok(n >= 70, `${n} crash points`);
});

test("protocol: a crash at any call of a drop with carry-ins and held securities, and of a re-drop with nothing new", async () => {
  await crashSweep("s03 after s01", after(), S03);
  await crashSweep("s02 again after s01, s02", after(S02), S02);
});

test("protocol: a timezone change before any call is caught at a re-read, nothing sent after it and nothing published", async () => {
  const clean = await cleanRun(after(), S03);
  const zoneReads = clean.calls.flatMap((c, i) => (c === "timezone" ? [i + 1] : []));
  const importCall = clean.calls.indexOf("importActivities") + 1;
  // Step 1, after staging, just before import, then each validation group of step 4 (the first, one
  // before each interval key, and the re-evaluation before the checkpoint).
  assert.ok(zoneReads.length >= 6, String(zoneReads.length));
  assert.equal(zoneReads[2], importCall - 1, "the read just before import is the call right before it");
  for (let k = 1; k <= clean.calls.length; k++) {
    const { w, accountId } = await after()();
    const before = recordOf(w, accountId);
    const screen = await evaluateDrop(w.deps, accountId, st(S03));
    const base = w.host.calls.length;
    w.host.hooks.push((e) => {
      if (e.index === base + k && e.phase === "before") w.host.timezoneSetting = "UTC";
    });
    const outcome = await importDrop(w.deps, screen);
    w.host.hooks = [];
    const label = `tz change before call ${k} (${clean.calls[k - 1]})`;
    const calls = w.host.calls.slice(base + k - 1);
    const lastRead = zoneReads[zoneReads.length - 1];
    if (k <= zoneReads[0]) assert.equal(outcome.kind, "changed", label);
    else if (k > lastRead) assert.equal(outcome.kind, "imported", `${label}: after the last read (in the final validation group), it's published as checked`);
    else {
      // Caught at a zone re-read, or by the re-evaluation before the checkpoint, whose drop C2 refuses.
      assert.ok(outcome.kind === "failed" && (outcome.error.code === "timezone-changed" || outcome.error.code === "read-back") && outcome.batchOpen === true, label);
      assert.ok(recordOf(w, accountId)!.batch, `${label}: the batch stays open`);
      // A change visible at any read before import (checkImport's included) sends nothing: no row written.
      if (k <= zoneReads[2]) {
        assert.ok(!calls.includes("importActivities"), `${label}: import isn't called`);
        assert.equal(w.host.addonRows(accountId).length, 20, `${label}: no row written`);
      }
    }
    afterInterruption(w, accountId, before, outcome, clean.final, label);
    // While the zone differs, the drop is refused; once it's set back, the same drop finishes.
    if (outcome.kind !== "imported") {
      assert.equal((await evaluateDrop(w.deps, accountId, st(S03))).importable, false);
      w.host.timezoneSetting = TZ;
      await recover(w, accountId, S03, clean.final, label);
    }
  }
});

test("protocol: an unset timezone is UTC throughout: pinned at the first import, and compared at every re-read", async () => {
  for (const unset of ["", undefined]) {
    const w = world();
    w.host.timezoneSetting = unset;
    const accountId = await answerFirstRun(w, st(S01));
    const outcome = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, st(S01)));
    assert.equal(outcome.kind, "imported");
    assert.equal(recordOf(w, accountId)!.timezone, "UTC");
    // A row's 09:00:01 is UTC's.
    assert.ok(w.host.addonRows(accountId).some((r) => r.date === "2026-11-16T09:00:01+00:00"));
    w.host.timezoneSetting = unset === "" ? undefined : "";
    assert.equal((await evaluateDrop(w.deps, accountId, st(S02))).importable, true, "'' and unset are the same zone");
  }
});

test("protocol: checkImport's duplicate and invalid rows, and a tampered ID set, import nothing; the batch stays open and recovers", async () => {
  const clean = await cleanRun(inception, S01);
  const cases: [string, (w: World) => void, string][] = [
    ["invalid", (w) => {
      w.host.hooks.push((e) => {
        if (e.name === "checkImport" && e.phase === "before") w.host.invalid.add((e.args[0] as { sourceRecordId: string }[])[3].sourceRecordId);
      });
    }, "check-import-invalid"],
    ["duplicate (another writer stored a row first)", (w) => {
      w.host.hooks.push(async (e) => {
        if (e.name === "checkImport" && e.phase === "before") {
          const rows = e.args[0] as ImportRow[];
          w.host.hooks = [];
          await w.host.importActivities([{ ...rows[2] }]);
        }
      });
    }, "check-import-duplicate"],
    ["missing", (w) => (w.host.tamperCheck = (rows) => rows.slice(1)), "check-import-ids"],
    ["repeated", (w) => (w.host.tamperCheck = (rows) => [...rows, rows[0]]), "check-import-ids"],
    ["not sent", (w) => (w.host.tamperCheck = (rows) => [...rows, { ...rows[0], sourceRecordId: `ws1:${"0".repeat(64)}` }]), "check-import-ids"],
    ["changed", (w) => (w.host.tamperCheck = (rows) => rows.map((r, i) => (i === 1 ? { ...r, date: "2026-11-16T09:00:59+05:30" } : r))), "check-import-changed"],
  ];
  for (const [label, arrange, code] of cases) {
    const { w, accountId } = await inception();
    arrange(w);
    const base = w.host.calls.length;
    const outcome = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, st(S01)));
    assert.ok(outcome.kind === "failed" && outcome.error.code === code && outcome.batchOpen, `${label}: ${JSON.stringify(outcome)}`);
    const after = w.host.calls.slice(base);
    assert.equal(after.includes("importActivities") && !label.startsWith("duplicate"), false, `${label}: import isn't called`);
    assert.ok(recordOf(w, accountId)!.batch && recordOf(w, accountId)!.to === null);
    w.host.hooks = [];
    w.host.invalid.clear();
    w.host.tamperCheck = undefined;
    await recover(w, accountId, S01, clean.final, label);
  }
});

test("protocol: a short or rejected import fails with the batch open; the same drop sends only what's missing", async () => {
  const clean = await cleanRun(inception, S01);
  for (const mode of ["short", "reject"] as const) {
    const { w, accountId } = await inception();
    w.host.importMode = mode;
    const outcome = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, st(S01)));
    assert.ok(outcome.kind === "failed" && outcome.error.code === (mode === "short" ? "import-summary" : "import-rejected") && outcome.batchOpen);
    assert.equal(w.host.addonRows(accountId).length, mode === "short" ? 19 : 0);
    w.host.importMode = "normal";
    const screen = await evaluateDrop(w.deps, accountId, st(S01));
    assert.equal(screen.analysis!.toSend.length, mode === "short" ? 1 : 20);
    await recover(w, accountId, S01, clean.final, mode);
  }
});

test("protocol: the wait: no event (the poll finds the holdings), no recalculation (two minutes, then recovery), an error event", { timeout: 20_000 }, async () => {
  const clean = await cleanRun(inception, S01);
  {
    const { w, accountId } = await inception();
    w.host.emitEvents = false;
    const outcome = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, st(S01)));
    assert.equal(outcome.kind, "imported", "onUpdateComplete never fired; the holdings were read on the poll");
  }
  {
    const { w, accountId } = await inception();
    w.host.autoRecalculate = false;
    const start = w.clock.now();
    const outcome = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, st(S01)));
    assert.ok(outcome.kind === "failed" && outcome.stage === "wait" && outcome.error.code === "holdings-timeout" && outcome.batchOpen);
    assert.ok(w.clock.now() - start >= HOLDINGS_TIMEOUT_MS && w.clock.now() - start < HOLDINGS_TIMEOUT_MS + 5_000, "two minutes");
    assert.equal(recordOf(w, accountId)!.to, null, "nothing published");
    // Wealthfolio catches up; the same drop sends nothing and checks the holdings again.
    w.host.recalculate(accountId);
    const screen = await evaluateDrop(w.deps, accountId, st(S01));
    assert.deepEqual([screen.analysis!.toSend.length, screen.analysis!.holdingsCheck], [0, true]);
    await recover(w, accountId, S01, clean.final, "no recalculation");
  }
  {
    const { w, accountId } = await inception();
    w.host.failRecalculation = true;
    const screen = await evaluateDrop(w.deps, accountId, st(S01));
    const base = w.host.calls.length;
    const outcome = await importDrop(w.deps, screen);
    // The fake fires the error right after `import` stores the rows: the wait sees it before its
    // first read, and the import fails with the checkpoint still open.
    assert.ok(outcome.kind === "failed" && outcome.error.code === "recalculation-error" && outcome.batchOpen === true, JSON.stringify(outcome));
    assert.equal(w.host.calls.slice(base).filter((c) => c === "holdings").length, 0, "no holdings read after the error");
    assert.equal(recordOf(w, accountId)!.to, null, "nothing published");
  }
  {
    // An error event while waiting, before the holdings match, fails it.
    const { w, accountId } = await inception();
    w.host.autoRecalculate = false;
    let reads = 0;
    w.host.hooks.push((e) => {
      if (e.name === "holdings" && e.phase === "before" && ++reads === 2) queueMicrotask(() => w.host.emitError());
    });
    const outcome = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, st(S01)));
    assert.ok(outcome.kind === "failed" && outcome.error.code === "recalculation-error" && outcome.stage === "wait");
  }
  {
    // Holdings that don't match the replay never pass: a cost basis off by a paisa.
    const { w, accountId } = await inception();
    w.host.hooks.push((e) => {
      if (e.name === "holdings" && e.phase === "after") {
        const sec = (e.result as { holdingType: string; costBasis?: { local?: number } }[]).find((h) => h.holdingType === "security")!;
        sec.costBasis!.local! += 0.01;
      }
    });
    const outcome = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, st(S01)));
    assert.ok(outcome.kind === "failed" && outcome.error.code === "holdings-timeout");
  }
});

test("protocol: an edit to a committed row during the wait isn't published; undone, the same drop finishes", async () => {
  const clean = await cleanRun(after(), S03);
  const { w, accountId } = await after()();
  let edited: { date: string } | undefined;
  w.host.hooks.push((e) => {
    if (e.name === "holdings" && e.phase === "before" && !edited) {
      // A committed 16/11 row moved by a second: the same date and cash, so the holdings still match.
      const row = w.host.addonRows(accountId).find((r) => r.date.startsWith("2026-11-16T03:30:0"))!;
      edited = { date: row.date };
      row.date = row.date.replace(/:0(\d)\+/, (_, s) => `:0${s}.5+`);
    }
  });
  const outcome = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, st(S03)));
  assert.ok(outcome.kind === "failed" && outcome.error.code === "read-back" && outcome.batchOpen, JSON.stringify(outcome));
  assert.equal((outcome as { error: { where: { readBack?: { digestChanged?: boolean } } } }).error.where.readBack?.digestChanged, true);
  assert.equal(recordOf(w, accountId)!.to, "2026-11-19", "not published");
  w.host.hooks = [];
  const row = w.host.addonRows(accountId).find((r) => r.date.includes(".5+"))!;
  row.date = edited!.date;
  await recover(w, accountId, S03, clean.final, "edit undone");
});

test("protocol: step 1 compares exactly with the screen, and admits only an importable report", async () => {
  const { w, accountId } = await after()();
  const screen = await evaluateDrop(w.deps, accountId, st(S03));
  const before = w.host.snapshot();
  // Something changed since the screen: a manual activity.
  const foreign = w.host.addForeignRow(accountId);
  const changed = await importDrop(w.deps, screen);
  assert.equal(changed.kind, "changed");
  assert.equal(changed.kind === "changed" && changed.evaluation.importable, false, "the new results: C3 fails");
  w.host.rows = w.host.rows.filter((r) => r !== foreign);
  assert.equal(w.host.snapshot(), before, "nothing written");
  // A screen that isn't importable is refused even if nothing changed.
  const gap = await evaluateDrop(w.deps, accountId, st(["s12-pending-across/b/transaction-statement.csv", "s12-pending-across/b/bank-book.csv", "s12-pending-across/b/open-lots.csv", "s12-pending-across/b/portfolio-appraisal.csv"]));
  assert.equal(gap.importable, false);
  assert.equal((await importDrop(w.deps, gap)).kind, "refused");
  // An asset changed in Wealthfolio since it was confirmed: the screen says so, and nothing imports.
  const asset = w.host.assets.find((a) => a.symbol === "EXIND")!;
  asset.instrumentType = "ETF";
  const blocked = await evaluateDrop(w.deps, accountId, st(S03));
  assert.deepEqual(blocked.blockers.map((b) => b.code), ["asset-changed"]);
  assert.equal(blocked.report.importable, true, "the report itself passes");
  assert.equal((await importDrop(w.deps, blocked)).kind, "refused");
  asset.instrumentType = "EQUITY";
  w.host.assets = w.host.assets.filter((a) => a !== asset);
  assert.deepEqual((await evaluateDrop(w.deps, accountId, st(S03))).blockers.map((b) => b.code), ["asset-missing"]);
  assert.equal(w.host.snapshot().length > 0, true);
});

test("protocol: legacy rounding and deposit titles stay stored and do not change the evaluation or get re-sent", async () => {
  // Roundings as 0.3.0 left them, deposits as 0.4.4 did: imported on 3.14.0, no description; imported
  // on 3.13 and upgraded, 3.14.0's migration copied the comment into the description.
  const LEGACY = [
    ["Cash rounding", null, "Rounding"], ["Cash rounding", "Rounding", "Rounding"],
    ["Initial inflow", null, "WealthSpectrum import"], ["Additional inflow", "WealthSpectrum import", "WealthSpectrum import"],
  ] as const;
  for (const [title, ...legacy] of LEGACY) {
    const { w, accountId } = await after()();
    const before = await evaluateDrop(w.deps, accountId, st(S01));
    const old = w.host.addonRows(accountId).find((r) => r.description === title)!;
    [old.description, old.comment] = legacy;
    const screen = await evaluateDrop(w.deps, accountId, st(S01));
    assert.equal(screen.digest, before.digest, String(legacy));
    assert.deepEqual(screen.analysis?.overlap.differing, []);
    assert.deepEqual(screen.analysis?.toSend, []);
    const outcome = await importDrop(w.deps, screen);
    assert.ok(outcome.kind === "imported" && outcome.sent === 0);
    assert.deepEqual([old.description, old.comment], legacy);
  }
});

test("protocol: a later drop's deposit is titled Additional inflow because an earlier one is stored", async () => {
  const titles = async (setup: Setup) => {
    const { w, accountId } = await setup();
    // Scenario 2's files with a deposit added on their first day. (Its Balances no longer add up, so
    // the drop isn't importable; the plan is built all the same.)
    const s2 = st(S02);
    const row = st(S01).ledger.find((r) => r.kind === "Cash Deposits")!;
    const screen = await evaluateDrop(w.deps, accountId, { ...s2, ledger: [{ ...row, tranDate: "2026-11-19", setDate: "2026-11-19" }, ...s2.ledger] });
    return screen.analysis?.plan.filter((p) => p.role === "deposit").map((p) => [p.localDate, p.row.description]);
  };
  assert.deepEqual(await titles(after()), [["2026-11-19", "Additional inflow"]]);
  assert.deepEqual(await titles(inception), [["2026-11-19", "Initial inflow"]]);
});

test("protocol: the lock: two imports of one screen run one after the other, the second finds the first's work; Forget waits", async () => {
  const { w, accountId } = await inception();
  const screen = await evaluateDrop(w.deps, accountId, st(S01));
  const [a, b] = await Promise.all([importDrop(w.deps, screen), importDrop(w.deps, screen)]);
  assert.deepEqual([a.kind, b.kind], ["imported", "changed"]);
  noDuplicates(w, accountId);
  // Forget queued behind an import sees the import's rows and refuses.
  const s2 = await evaluateDrop(w.deps, accountId, st(S02));
  const [i, f] = await Promise.all([importDrop(w.deps, s2), forgetAccount(w.deps, accountId)]);
  assert.equal(i.kind, "imported");
  assert.equal(f.kind, "activities-remain");
  // While an import holds the lock, Forget's calls don't interleave with it.
  const log: string[] = [];
  w.host.hooks.push((e) => {
    if (e.phase === "before") log.push(e.name);
  });
  const s3 = await evaluateDrop(w.deps, accountId, st(S03));
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  log.length = 0;
  const [i2, f2] = await Promise.all([importDrop(w.deps, s3), forgetAccount(w.deps, accountId)]);
  assert.equal(i2.kind, "changed", "the rows were deleted after the screen");
  assert.equal(f2.kind, "forgotten");
  const firstForget = log.indexOf("storageDelete");
  assert.ok(!log.slice(firstForget).includes("listActivities") || log.lastIndexOf("timezone") < firstForget, "the import's reads all come before Forget's deletes");
});

// ---------------------------------------------------------------------------------------------------
// Forget (spec §7.3)

const forgettable: Setup = async () => {
  const { w, accountId } = await after(S03)();
  w.host.rows = w.host.rows.filter((r) => r.accountId !== accountId);
  return { w, accountId };
};

test("forget: a crash before or after any of its calls leaves drops refused while the record remains; Forget again finishes", async () => {
  const { w: cw, accountId: ca } = await forgettable();
  const base0 = cw.host.calls.length;
  const old = recordOf(cw, ca)!;
  assert.deepEqual(await forgetAccount(cw.deps, ca), { kind: "forgotten" });
  const calls = cw.host.calls.slice(base0);
  assert.equal(calls.filter((c) => c === "storageDelete").length, old.intervalDates.length + 1, "each listed key, then the record");
  for (let k = 1; k <= calls.length; k++) {
    for (const phase of ["before", "after"] as const) {
      const { w, accountId } = await forgettable();
      const generation = recordOf(w, accountId)!.generation;
      const base = w.host.calls.length;
      w.host.hooks.push((e) => {
        if (e.index === base + k && e.phase === phase) throw new Error("crash");
      });
      const outcome = await forgetAccount(w.deps, accountId);
      w.host.hooks = [];
      const label = `forget crash ${phase} call ${k} (${calls[k - 1]})`;
      const r = recordOf(w, accountId);
      if (r) {
        assert.equal(r.generation, generation, label);
        const screen = await evaluateDrop(w.deps, accountId, st(S01));
        assert.equal(screen.importable, false, `${label}: drops refused while the record remains`);
        if (r.forgetting) assert.deepEqual(screen.analysis!.refusals.map((x) => x.code), ["forgetting"]);
        assert.deepEqual(await forgetAccount(restart(w).deps, accountId), { kind: "forgotten" }, label);
      } else assert.ok(outcome.kind === "forgotten" || (k === calls.length && phase === "after"), label);
      for (const d of old.intervalDates) assert.equal(w.host.storage.has(intervalKey(accountId, generation, d)), false, `${label}: ${d}`);
      // Afterwards a fresh inception imports with a new generation.
      const screen = await evaluateDrop(w.deps, accountId, st(S01));
      assert.ok(screen.importable, label);
      assert.equal((await importDrop(restart(w).deps, screen)).kind, "imported");
      assert.notEqual(recordOf(w, accountId)!.generation, generation);
    }
  }
});

test("forget: a replaced or vanished record between any two of its calls stops it, never touching the new history", async () => {
  const { w: cw, accountId: ca } = await forgettable();
  const base0 = cw.host.calls.length;
  const events: { name: string; key: string }[] = [];
  cw.host.hooks.push((e) => {
    if (e.phase === "before") events.push({ name: e.name, key: String(e.args[0] ?? "") });
  });
  await forgetAccount(cw.deps, ca);
  const calls = cw.host.calls.slice(base0);
  const recordKey = accountKey(ca);
  const isRecord = (k: number) => events[k - 1].key === recordKey;
  const windows = new Set<number>();
  for (let k = 2; k <= calls.length; k++) {
    for (const change of ["replaced", "gone"] as const) {
      const label = `forget: record ${change} before call ${k} (${calls[k - 1]})`;
      // Between a guard read and the write or delete of the record right after it, storage (with no
      // compare-and-swap) can't show a change; the lock keeps every in-process writer out of that
      // one-call window. It's only ever exactly one call long.
      if ((calls[k - 1] === "storageSet" || calls[k - 1] === "storageDelete") && isRecord(k)) {
        assert.ok(calls[k - 2] === "storageGet" && isRecord(k - 1), `${label}: the guard read is the call before`);
        windows.add(k);
        continue;
      }
      const { w, accountId } = await forgettable();
      const old = recordOf(w, accountId)!;
      const base = w.host.calls.length;
      const fresh: AccountRecord = { ...old, generation: "new-gen", intervalDates: ["2026-11-16"], to: "2026-11-16" };
      delete fresh.forgetting;
      const newKey = intervalKey(accountId, "new-gen", "2026-11-16");
      w.host.hooks.push((e) => {
        if (e.index !== base + k || e.phase !== "before") return;
        if (change === "gone") w.host.storage.delete(accountKey(accountId));
        else {
          w.host.storage.set(accountKey(accountId), require_core.serializeRecord(fresh));
          w.host.storage.set(newKey, '["1","2"]');
        }
      });
      const outcome = await forgetAccount(w.deps, accountId);
      w.host.hooks = [];
      if (change === "replaced") {
        assert.equal(w.host.storage.get(newKey), '["1","2"]', `${label}: the new history's key stays`);
        assert.equal(recordOf(w, accountId)?.generation, "new-gen", `${label}: the new record stays`);
      } else assert.equal(w.host.storage.has(accountKey(accountId)), false, `${label}: no record is written back`);
      assert.deepEqual(outcome, { kind: "stopped", reason: change === "gone" ? "record-gone" : "record-changed" }, label);
      // After the change, at most the call it came before (an old generation's key) is a write.
      const writes = w.host.calls.slice(base + k).filter((c) => c === "storageDelete" || c === "storageSet");
      assert.deepEqual(writes, [], `${label}: nothing more is written or deleted`);
    }
  }
  assert.equal(windows.size, 2, "the forgetting write and the record's deletion");
});

// The core's serializer, for a test that writes a record the way another run would.
import { EXCHANGE_ASSET } from "./support/tickers.ts";
import * as require_core from "../src/core/index.ts";

test("protocol: a BSE listing survives import, read-back and holdings reconciliation", async () => {
  const w = world();
  w.host.loadExchangeTable = async () => ({
    ...EXCHANGE_ASSET,
    listings: { ...EXCHANGE_ASSET.listings, [IND]: ["", "999901", "share"] },
  });
  const result = {
    symbol: "999901.BO", canonicalSymbol: "999901", canonicalExchangeMic: "XBOM",
    currency: "INR", quoteType: "EQUITY", shortName: "Example Industries Limited",
  };
  const ranked = await rankResults(w.host, IND, [result], "Example Industries Ltd");
  assert.equal((await confirmListing(w.host, w.deps.locks, IND, ranked.options[0]!)).ok, true);
  const statement = st(S01);
  const accountId = await answerFirstRun(w, statement);
  const screen = await evaluateDrop(w.deps, accountId, statement);
  assert.equal((await importDrop(w.deps, screen)).kind, "imported");
  const mapping = await readListing(w.host, IND);
  assert.equal(mapping?.exchangeMic, "XBOM");
  assert.equal(mapping?.symbol, "999901");
  assert.ok(mapping.assetId);
  assert.ok(w.host.addonRows(accountId).some((row) => row.assetId === mapping.assetId));
  assert.ok(w.host.calls.includes("holdings"));
});
