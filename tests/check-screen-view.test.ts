import { EXPORT_REPORTS } from "../src/components/check-screen/export-settings.ts";
// The check screen's view model (src/components/check-screen/view.ts): what the page shows, from the
// parser's drop and the host's evaluation, against the fixtures' hand-calculated results. Every text
// is fixed or built from positions, days and counts, apart from listings with no recorded import.
// Made-up fixtures only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { problemReport } from "../src/core/index.ts";
import { type Evaluation, type ForgetOutcome, HOLDINGS_TIMEOUT_MS, IMPORT_SETTLED_MS, type ReleaseOutcome, type StartOverOutcome, HostError, evaluateDrop, importDrop } from "../src/host/index.ts";
import { problem, readDrop } from "../src/wealthspectrum/index.ts";
import { LIMITS } from "../src/wealthspectrum/limits.ts";
import { CHECK_HINTS, FINDING_HINTS, FORGET_OUTCOMES, IMPORT_STAGES, RELEASE_OUTCOMES, START_OVER, START_OVER_OUTCOMES, STATUS_LABELS, TEXT } from "../src/components/check-screen/texts.ts";
import { cycleSort, filterChip, filterSelection, listingStatus, listingValues, matchesFilters, setFilter, sortListings, toggleFilter, toggleFilterAll } from "../src/components/check-screen/listing-table-state.ts";
import {
  blockerViews, changeBlockText, changeText, checkViews, checklist, day, duration, forgetText, holdLeft, otherViews, readyHeading, releaseText, screenSaid, startOverText, summary, totals, unrecognisedFiles,
  verdict,
} from "../src/components/check-screen/view.ts";
import { CONFIRM_REFUSED } from "../src/components/first-run/texts.ts";
import { answerFirstRun, read, statementOf, world } from "./support/host-world.ts";

const json = (p: string) => JSON.parse(read(p));
const filesOf = (dir: string, name: string): Record<string, string> =>
  json(`${dir}/expected.json`).steps.find((s: { drop: string }) => s.drop === name || s.drop.startsWith(`${name}:`) || s.drop.startsWith(`${name} `)).files;
const S01 = () => filesOf("s01-inception", "s01");

/** The views' text outside the listing names allowed by spec §10. */
function texts(e: Evaluation): string[] {
  const checks = checkViews(e.report, e);
  const s = summary(e);
  return [
    verdict(e).text, ...checks.flatMap((c) => [c.title, c.statusLabel, c.hint ?? "", ...c.findings.flatMap((f) => [f.message, ...f.days])]),
    ...otherViews(e.report, e).flatMap((o) => [o.finding.message, o.hint ?? ""]), ...blockerViews(e).flatMap((b) => [b.text, b.where ?? ""]),
    ...(s ? [s.period.from, s.period.to, ...s.days.flatMap((d) => [d.day, d.kinds]), ...s.lockingListings.map((l) => l.label)] : []),
    ...totals(e.report).map((t) => t.label),
  ];
}

/** The files' values that must never be shown: names, ISINs, the client code and any figure with a decimal point. */
function forbidden(paths: string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    for (const cell of read(p).split(/[,\n"]/)) {
      const c = cell.trim();
      if ((/EXAMPLE|^IN[EF]000[A-Z0-9]{5}\d$|^ZZ\d{4}$/.test(c) && c.length >= 6) || (/^-?\d[\d,]*\.\d+$/.test(c) && Number(c.replace(/,/g, "")) !== 0)) out.add(c);
    }
  }
  return [...out];
}

const clean = (label: string, e: Evaluation, paths: string[]) => {
  const all = texts(e).join("\n");
  for (const v of forbidden(paths)) assert.ok(!all.includes(v), `${label}: a value from the files is shown`);
};

test("checklist: each report ticked with its file's position once recognised; unrecognised files by position and problem only", () => {
  const drop = readDrop([read("s01-inception/bank-book.csv"), "not,a,report\n", read("s01-inception/transaction-statement.csv")]);
  const items = checklist(drop);
  assert.deepEqual(items.map((i) => [i.kind, i.file ?? null, i.need]), [
    ["transactionStatement", 3, "required"], ["bankBook", 1, "required"], ["openLots", null, "required"], ["capitalGainLoss", null, "sale"],
    ["portfolioAppraisal", null, "pending"], ["capitalRegister", null, "optional"],
  ]);
  assert.deepEqual(checklist(undefined).every((i) => i.file === undefined), true);
  const un = unrecognisedFiles(drop);
  assert.deepEqual(un.map((u) => u.file), [2]);
  assert.match(un[0].problems[0], /^File 2 isn't a recognised WealthSpectrum report\./);
});

test("a parser refusal: C1 fails with its findings and hint, the later checks aren't checked, and no value is shown", () => {
  const s06 = json("s06-each-check/expected.json").steps.find((s: { drop: string }) => s.drop === "C1 tampered");
  const files = Object.values({ ...S01(), ...s06.files }) as string[];
  const drop = readDrop(files.map(read));
  assert.equal(drop.statement, undefined);
  const report = problemReport(drop.problems);
  const views = checkViews(report);
  assert.equal(views[0].status, "fail");
  assert.equal(views[0].hint, FINDING_HINTS["group-total"]);
  assert.doesNotMatch(views[0].hint!, /CSV/);
  assert.ok(views.slice(2).every((c) => c.status === "not-evaluated" && c.statusLabel === STATUS_LABELS["not-evaluated"] && c.hint === undefined));
  const shown = views.flatMap((c) => c.findings.map((f) => f.message)).join("\n");
  for (const v of forbidden(files)) assert.ok(!shown.includes(v));
});

test("an importable drop: the verdict names the period's end, the summary counts by day and kind, the totals match", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01()));
  const e = await evaluateDrop(w.deps, accountId, statementOf(S01()));
  assert.deepEqual(verdict(e), { ok: true, text: "Matches the statement up to 19/11/2026" });
  assert.equal(readyHeading(e), "Ready to import");
  assert.equal(screenSaid(e.report, e), "Ready to import. Matches the statement up to 19/11/2026");
  // Finishing an import says so; with nothing new to add the verdict is the heading, as it is when Import is off.
  const analysis = e.analysis!;
  assert.equal(readyHeading({ ...e, analysis: { ...analysis, toSend: [], batch: { ...analysis.batch, kind: "recovery" } } } as Evaluation), "Ready to finish the import");
  assert.equal(screenSaid(e.report, { ...e, analysis: { ...analysis, toSend: [] } }), "Matches the statement up to 19/11/2026");
  assert.equal(readyHeading({ ...e, importable: false }), undefined);
  const s = summary(e)!;
  assert.deepEqual(s.period, { from: "16/11/2026", to: "19/11/2026" });
  assert.equal(s.toAdd, 20);
  assert.deepEqual(s.days.map((d) => [d.day, d.count]), [["16/11/2026", 5], ["17/11/2026", 5], ["18/11/2026", 3], ["19/11/2026", 7]]);
  assert.equal(s.days[0].kinds, "1 deposit, 2 buys, 1 STT charge, 1 rounding");
  assert.equal(s.days[3].kinds, "1 buy, 2 sales, 3 STT charges, 1 rounding");
  assert.deepEqual([s.alreadyImported, s.settlements, s.pending, s.recovery, s.holdingsCheck], [0, 0, 2, false, true]);
  assert.deepEqual(s.lockingListings, [
    { label: "NSE · EXIND", name: "EXAMPLE INDUSTRIES LTD" },
    { label: "NSE · EXPOW", name: "EXAMPLE POWER LTD" },
    { label: "NSE · EXETF", name: "EXAMPLE NIFTY 50 ETF" },
  ]);
  assert.deepEqual(summary({ ...e, importable: false })!.lockingListings, []);
  assert.deepEqual(totals(e.report).map((t) => t.status), ["match", "match", "match"]);
  assert.ok(checkViews(e.report, e).every((c) => c.hint === undefined));
  clean("s01", e, Object.values(S01()));
  // After the import, the next day's drop settles the pending trades: carry-ins counted.
  await importDrop(w.deps, e);
  const redrop = await evaluateDrop(w.deps, accountId, statementOf(S01()));
  assert.equal(redrop.importable, true);
  assert.deepEqual(summary(redrop)!.lockingListings, []);
  const next = await evaluateDrop(w.deps, accountId, statementOf(filesOf("s03-next-day", "s03")));
  assert.equal(summary(next)!.settlements, 2);
  // 20/11 has no trade of its own: its rounding says whose cash it's for.
  assert.deepEqual(summary(next)!.days[0], { day: "20/11/2026", count: 1, kinds: "1 rounding for the sales of 19/11/2026" });
});

test("refusals: the gap names the days to download, an open batch its period, each failing check says what to do", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01()));
  await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01())));
  const gapFiles = filesOf("s05-refusals", "gap");
  const gap = await evaluateDrop(w.deps, accountId, statementOf(gapFiles));
  const c2 = checkViews(gap.report, gap).find((c) => c.check === "C2")!;
  assert.match(c2.hint!, /^Your last import ended 19\/11\/2026\. These files start \d\d\/11\/2026\. Download them from 20\/11\/2026\.$/);
  assert.equal(verdict(gap).ok, false);
  assert.match(verdict(gap).text, /^Doesn't match: \d+ problems?$/);
  clean("gap", gap, Object.values(gapFiles));
  // An open batch of another period: its period, and the way out.
  w.host.hooks.push((ev) => {
    if (ev.name === "importActivities" && ev.phase === "before") throw new Error("crash");
  });
  const s03 = statementOf(filesOf("s03-next-day", "s03"));
  const failed = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, s03));
  assert.ok(failed.kind === "failed" && failed.batchOpen === true);
  w.host.hooks = [];
  const other = await evaluateDrop(w.deps, accountId, statementOf(filesOf("s12-pending-across", "a")));
  const c3 = checkViews(other.report, other).find((c) => c.check === "C3")!;
  assert.equal(c3.status, "fail");
  assert.match(c3.hint!, /^An import of 20\/11\/2026 to 25\/11\/2026 didn't finish: use Clear all before switching periods, then add those files to finish it, or, if it was never handed to Wealthfolio, release it in Settings below\.$/);
  // The same files again: held until the crashed submission can't land, with the time left.
  const held = await evaluateDrop(w.deps, accountId, s03);
  assert.deepEqual(held.blockers.map((b) => b.code), ["import-pending"]);
  const left = holdLeft(held, w.deps)!;
  assert.ok(left > 0 && left <= IMPORT_SETTLED_MS, `${left}`);
  w.clock.advance(IMPORT_SETTLED_MS);
  assert.equal(holdLeft(held, w.deps), 0, "the wait is over: check again");
  const recovered = await evaluateDrop(w.deps, accountId, s03);
  assert.equal(holdLeft(recovered, w.deps), undefined);
  assert.equal(summary(recovered)!.recovery, true);
});

test("host refusals name a security by its first trade's row, and stored rows by count, never by name or ISIN", async () => {
  const w = world();
  const st = statementOf(S01());
  const accountId = await answerFirstRun(w, st);
  // A confirmed listing taken away: its card would reopen, and the drop is refused for it.
  w.host.storage.delete("isin:INE000Y01012");
  const e = await evaluateDrop(w.deps, accountId, st);
  const views = blockerViews(e);
  assert.deepEqual(views.map((b) => b.code), ["listing-needed"]);
  assert.match(views[0].where!, /^the security first traded at File \d \(Transaction Statement\), record \d+ \(line \d+\)$/);
  // Exactly that security's first trade (POW's comes after IND's in the Transaction Statement).
  const powFirst = st.trades.find((t) => st.isinByName.get(t.name) === "INE000Y01012")!;
  const indFirst = st.trades.find((t) => st.isinByName.get(t.name) === "INE000X01014")!;
  assert.ok(powFirst.source.record > indFirst.source.record, "the fixture's order this test relies on");
  assert.equal(views[0].where, `the security first traded at File ${st.files.transactionStatement} (Transaction Statement), record ${powFirst.source.record} (line ${powFirst.source.line})`);
  clean("listing-needed", e, Object.values(S01()));
  // The verdict counts the host's refusals with the checks' findings and the other refusals.
  const findings = e.report.checks.reduce((n, c) => n + (c.status === "fail" ? c.findings.length : 0), 0) + e.report.other.length;
  assert.equal(verdict(e).text, `Doesn't match: ${findings + 1} problem${findings + 1 === 1 ? "" : "s"}`);
});

test("totals and the summary follow the checks: a failing ledger reads as a difference; a drop the checks stopped early has no summary", async () => {
  const b = filesOf("s11-ledger-precision", "b");
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(b));
  const fabricated = await evaluateDrop(w.deps, accountId, statementOf(b));
  assert.equal(fabricated.report.checks.find((c) => c.check === "C5")!.status, "fail");
  assert.equal(totals(fabricated.report)[0].status, "differ");
  // Holdings and their cost: a lot-cost cross (C8) beside a passing C7 still differs.
  const lotCost = { ...fabricated.report, checks: fabricated.report.checks.map((c) => (c.check === "C7" ? { ...c, status: "pass" as const, findings: [] } : c.check === "C8" ? { ...c, status: "fail" as const } : c)) };
  assert.equal(totals(lotCost)[1].status, "differ");
  // A changed timezone stops the analysis before pairing (scope "identity"): nothing to summarise.
  const w2 = world();
  const id2 = await answerFirstRun(w2, statementOf(S01()));
  await importDrop(w2.deps, await evaluateDrop(w2.deps, id2, statementOf(S01())));
  w2.host.timezoneSetting = "UTC";
  const zone = await evaluateDrop(w2.deps, id2, statementOf(filesOf("s03-next-day", "s03")));
  assert.equal(zone.analysis!.scope, "identity");
  assert.equal(summary(zone), undefined);
});

test("the import tells each stage as it enters it, in order, the holdings wait between the read-backs", async () => {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(S01()));
  const stages: string[] = [];
  const o = await importDrop(w.deps, await evaluateDrop(w.deps, accountId, statementOf(S01())), (s) => stages.push(s));
  assert.equal(o.kind, "imported");
  assert.deepEqual(stages, ["rerun", "stage", "import", "read-back", "wait", "read-back", "publish"]);
});

test("texts: durations, days, and every outcome of Forget and release in fixed words", () => {
  assert.equal(day("2026-11-05"), "05/11/2026");
  assert.deepEqual([duration(0), duration(1), duration(61_000), duration(600_000)], ["0 min 00 s", "0 min 01 s", "1 min 01 s", "10 min 00 s"]);
  const error = new HostError("host-call", { call: "storage.set" });
  const forget: [ForgetOutcome, string][] = [
    [{ kind: "forgotten" }, FORGET_OUTCOMES.forgotten], [{ kind: "nothing" }, FORGET_OUTCOMES.nothing],
    [{ kind: "activities-remain", count: 2 }, FORGET_OUTCOMES.activitiesRemain(2)], [{ kind: "account-hidden" }, FORGET_OUTCOMES.accountHidden],
    [{ kind: "import-pending", waitMs: 90_000 }, FORGET_OUTCOMES.pending("1 min 30 s")], [{ kind: "stopped", reason: "record-gone" }, FORGET_OUTCOMES.stopped],
    [{ kind: "failed", error }, `${error.message} ${FORGET_OUTCOMES.failed}`],
    [{ kind: "failed", error, recordState: "gone" }, `${error.message} ${FORGET_OUTCOMES.forgotten}`],
  ];
  for (const [o, want] of forget) assert.equal(forgetText(o), want);
  const release: [ReleaseOutcome, string][] = [
    [{ kind: "released" }, RELEASE_OUTCOMES.released], [{ kind: "nothing" }, RELEASE_OUTCOMES.nothing], [{ kind: "submitted" }, RELEASE_OUTCOMES.submitted],
    [{ kind: "rows-written", count: 1 }, RELEASE_OUTCOMES.rowsWritten(1)], [{ kind: "history-changed" }, RELEASE_OUTCOMES.historyChanged],
    [{ kind: "account-hidden" }, RELEASE_OUTCOMES.accountHidden], [{ kind: "stopped" }, RELEASE_OUTCOMES.stopped], [{ kind: "failed", error }, error.message],
  ];
  for (const [o, want] of release) assert.equal(releaseText(o), want);
  const over: [StartOverOutcome, string][] = [
    [{ kind: "done", cleared: 3 }, START_OVER_OUTCOMES.done],
    ...(["activities-remain", "archived", "unprovable", "changed", "unchecked"] as const).map((reason): [StartOverOutcome, string] => [{ kind: "stopped", reason, cleared: 0 }, START_OVER_OUTCOMES.stopped[reason]]),
    [{ kind: "account", name: "Example PMS", outcome: { kind: "account-hidden" }, cleared: 0 }, `Example PMS: ${FORGET_OUTCOMES.accountHidden}`],
    [{ kind: "failed", error, cleared: 1 }, `${error.message} Press Start over again to finish.`],
  ];
  for (const [o, want] of over) assert.equal(startOverText(o), want);
  assert.match(START_OVER.clears(3), /import history of every account Wealthfolio lists and all 3 confirmed listings\. It deletes no account or activity/);
  assert.match(START_OVER.clears(1), /and the 1 confirmed listing\./);
  assert.match(START_OVER.clears(0), /import history of every account Wealthfolio lists\. It deletes/);
  assert.equal(FORGET_OUTCOMES.activitiesRemain(1), "The account still has 1 activity from this add-on. Delete this add-on's activities in Wealthfolio first, then forget it.");
  // Every fixed text: no figure with a decimal point, no ISIN, no client code.
  // The wait's limit is in words on the page: the protocol's own.
  assert.equal(TEXT.waitLimit, `This can take up to ${HOLDINGS_TIMEOUT_MS / 60_000} minutes.`);
  const fixed = [...Object.values(CHECK_HINTS), ...Object.values(FINDING_HINTS), ...Object.values(IMPORT_STAGES), ...Object.values(STATUS_LABELS), ...Object.values(START_OVER).filter((t) => typeof t === "string"), ...Object.values(START_OVER_OUTCOMES.stopped), START_OVER_OUTCOMES.done,
    ...Object.values(TEXT).filter((t) => typeof t !== "function").flat().filter((t): t is string => typeof t === "string")];
  for (const t of fixed) assert.ok(!/\d\.\d|IN[EF]\d|ZZ\d/.test(t!), t);
});

test("listing changes: a block's fixed reason, a change's outcome, in the confirmation's own words", () => {
  assert.equal(changeBlockText("imported"), "Imported activities may be blocking this change. Close any open card, then press Refresh and use the icon beside the ticker again.");
  assert.equal(changeBlockText("open-batch"), CONFIRM_REFUSED["open-batch"]);
  assert.equal(changeBlockText("unprovable"), CONFIRM_REFUSED.unprovable);
  const listing = { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" };
  assert.equal(changeText({ ok: true, listing }), TEXT.listingChanged);
  assert.equal(changeText({ ok: false, reason: "archived" }), "There are archived accounts that may hold PMS trades. Close this card and press Refresh.");
  for (const reason of ["listing-taken", "changed", "imported", "not-nse"] as const) assert.equal(changeText({ ok: false, reason }), CONFIRM_REFUSED[reason]);
  assert.equal(TEXT.listingPrices("EXPOW-PRICES.NS"), "Price symbol EXPOW-PRICES.NS");
  for (const t of Object.values(CONFIRM_REFUSED)) assert.ok(!/\d\.\d|IN[EF]\d|ZZ\d/.test(t), t);
});

test("confirmed listings: the sort cycle, value counts, and AND/OR filters", () => {
  const row = (isin: string, symbol: string, exchangeMic = "XNSE", name?: string, locked = false, archiveReview = false) => ({
    isin, listing: { symbol, exchangeMic, quoteCcy: "INR", instrumentType: "EQUITY" }, name, locked, archiveReview,
  });
  const rows = [
    row("INE009A01021", "INFY", "XNSE", "Infosys", false),
    row("INE154A01025", "ITC", "XNSE", "ITC", true, true),
    row("INE002A01018", "RELIANCE", "XBOM", undefined, false, true),
    row("INE040A01034", "HDFCBANK", "XNSE", "HDFC Bank"),
    row("INE000A01012", "INFY", "XNSE", "Infosys"),
  ];
  const order = (sort: Parameters<typeof sortListings>[1]) => sortListings(rows, sort).map(({ isin }) => isin);
  assert.deepEqual(order(undefined), ["INE040A01034", "INE000A01012", "INE009A01021", "INE154A01025", "INE002A01018"]);
  assert.deepEqual(order({ column: "Ticker", ascending: false }), ["INE002A01018", "INE154A01025", "INE000A01012", "INE009A01021", "INE040A01034"]);
  assert.deepEqual(cycleSort({ column: "Ticker", ascending: true }, "Ticker"), { column: "Ticker", ascending: false });
  assert.equal(cycleSort({ column: "Ticker", ascending: false }, "Ticker"), undefined);
  assert.deepEqual(cycleSort(undefined, "Name"), { column: "Name", ascending: true });
  assert.deepEqual(sortListings(rows, { column: "Status", ascending: true }).map(listingStatus), ["change", "change", "change", "archived", "locked"]);
  assert.deepEqual(listingValues("Exchange", rows), [{ value: "BSE", label: "BSE", count: 1 }, { value: "NSE", label: "NSE", count: 4 }]);
  assert.deepEqual(listingValues("Status", rows).map(({ value, count }) => [value, count]), [["locked", 1], ["change", 3], ["archived", 1]]);
  assert.deepEqual(listingValues("Status", [rows[0], rows[3]]).map(({ value, count }) => [value, count]), [["locked", 0], ["change", 2], ["archived", 0]]);
  assert.deepEqual(listingValues("Name", rows).find(({ value }) => value === ""), { value: "", label: "(Blank)", count: 1 });
  let filters = setFilter({}, "Exchange", ["NSE"]);
  filters = setFilter(filters, "Ticker", ["INFY", "ITC"]);
  assert.deepEqual(rows.filter((row) => matchesFilters(row, filters)).map(({ isin }) => isin), ["INE009A01021", "INE154A01025", "INE000A01012"]);
  assert.equal(matchesFilters(rows[2], filters), false);
  assert.equal(matchesFilters(rows[0], setFilter({}, "Ticker", [])), false);
  assert.deepEqual(toggleFilter({}, "Exchange", "BSE", ["BSE", "NSE"]), { Exchange: ["NSE"] });
  assert.deepEqual(toggleFilter({ Exchange: ["NSE"] }, "Exchange", "BSE", ["BSE", "NSE"]), {});
  assert.deepEqual(toggleFilter({ Exchange: ["BSE"] }, "Exchange", "NSE", ["NSE"]), { Exchange: ["BSE", "NSE"] });
  assert.deepEqual(toggleFilter({ Exchange: ["BSE"] }, "Exchange", "NSE", ["NSE", "OTHER"]), { Exchange: ["BSE", "NSE"] });
  assert.equal(filterChip("Exchange", ["BSE"]), "Exchange: BSE");
  assert.equal(filterChip("Ticker", ["INFY", "ITC"]), "Ticker: 2 selected");
  assert.equal(filterChip("Status", ["change"]), "Status: Can change");
});

test("confirmed listings: stale filter values survive single toggles and Select all tracks displayed values", () => {
  const available = ["NSE"];
  const displayed = ["BSE", "NSE"];
  const stale = { Exchange: ["BSE"] };
  assert.deepEqual(filterSelection(stale.Exchange, displayed), { checked: false, indeterminate: true });
  const both = toggleFilter(stale, "Exchange", "NSE", available);
  assert.deepEqual(both, { Exchange: ["BSE", "NSE"] });
  assert.deepEqual(filterSelection(both.Exchange, displayed), { checked: true, indeterminate: false });
  assert.deepEqual(toggleFilter(both, "Exchange", "NSE", available), stale);
  assert.deepEqual(toggleFilterAll(stale, "Exchange", available, displayed, false), both);
  assert.deepEqual(toggleFilterAll(both, "Exchange", available, displayed, false), { Exchange: [] });
  assert.deepEqual(filterSelection([], displayed), { checked: false, indeterminate: false });
  assert.deepEqual(filterSelection(undefined, []), { checked: false, indeterminate: false });
  assert.deepEqual(toggleFilterAll({}, "Exchange", available, available, false), { Exchange: [] });
  assert.deepEqual(toggleFilterAll({ Exchange: [] }, "Exchange", available, available, false), {});
  assert.deepEqual(toggleFilterAll(stale, "Exchange", available, ["NSE"], true), both);
  assert.deepEqual(toggleFilterAll(both, "Exchange", available, ["NSE"], true), stale);
  assert.deepEqual(toggleFilterAll({ Exchange: ["NSE"] }, "Exchange", available, ["BSE"], true), { Exchange: ["NSE", "BSE"] });
});

test("confirmed listings: deselecting the last stale value keeps an empty table filtered", () => {
  const stale = { Exchange: ["BSE"] };
  const empty = { Exchange: [] };
  assert.deepEqual(toggleFilter(stale, "Exchange", "BSE", []), empty);
  assert.deepEqual(toggleFilterAll(stale, "Exchange", [], ["BSE"], false), empty);
  assert.deepEqual(toggleFilterAll(stale, "Exchange", [], ["BSE"], true), empty);
  assert.deepEqual(toggleFilterAll(empty, "Exchange", [], [], false), empty);
  assert.deepEqual(toggleFilterAll(empty, "Exchange", [], [], true), empty);
  assert.deepEqual(toggleFilterAll({}, "Exchange", [], [], true), {});
});

test("export guidance names the upload field and C1 points to the settings", () => {
  assert.ok(EXPORT_REPORTS.openLots.settings.some(([name, value]) => name === "Generate Upload File" && value === "Set With Gain / Load."));
  const hint = checkViews(problemReport([problem("unrecognised", { file: 1 })]))[0].hint!;
  assert.match(hint, /How to export/);
  assert.doesNotMatch(hint, /unchanged/);
});

test("report limits distinguish range exports from required snapshots", () => {
  for (const code of ["file-too-large", "too-many-records"] as const) {
    const hint = checkViews(problemReport([problem(code, { file: 1 })]))[0].hint!;
    assert.match(hint, /date-range report, export a shorter period and align all the reports/);
    assert.match(hint, /required Open Lots or Portfolio Appraisal snapshot exceeds the limit, the import cannot proceed for that To Date/);
  }
});

test("combined limit and missing-report guidance asks for the missing report", () => {
  const files = Object.entries(S01());
  for (const [extra, code] of [
    ["x".repeat(LIMITS.bytes), "file-too-large"],
    ["synthetic row\n".repeat(LIMITS.records + 1), "too-many-records"],
    [",".repeat(LIMITS.fields), "too-many-fields"],
  ]) {
    const missingBankBook = code === "file-too-large";
    const oversized = files.filter(([kind]) => !missingBankBook || kind !== "bankBook")
      .map(([kind, path]) => read(path) + (kind === "openLots" ? extra : ""));
    const expected = missingBankBook ? [code, "missing-bank-book", "missing-open-lots"] : [code, "missing-open-lots"];
    const { problems, statement } = readDrop(oversized);
    assert.equal(statement, undefined);
    assert.deepEqual(problems.filter((p) => p.check === "C1").map((p) => p.code), expected);
    const c1 = checkViews(problemReport(problems))[0];
    if (missingBankBook) assert.ok(c1.findings.some(({ message }) => /Bank Book.*is missing/.test(message)));
    const hint = c1.hint!;
    if (code !== "too-many-fields") assert.match(hint, /required Open Lots or Portfolio Appraisal snapshot exceeds the limit/);
    assert.match(hint, /Add the missing report for the same period/);
  }
  const { problems, statement } = readDrop(files.filter(([kind]) => kind !== "openLots").map(([, path]) => read(path)));
  assert.equal(statement, undefined);
  assert.match(checkViews(problemReport(problems))[0].hint!, /Add the missing report for the same period/);
});

test("a numeric refusal with a missing report still asks for the missing report", () => {
  const c1 = checkViews(problemReport([
    problem("number-too-large", { file: 1, report: "openLots" }),
    problem("missing-bank-book"),
  ]))[0];
  assert.match(c1.hint!, /Add the missing report for the same period/);
});

test("layout failures point to the required export variant", () => {
  for (const code of ["header-changed", "title-changed", "field-count", "period-line"] as const) {
    const hint = checkViews(problemReport([problem(code, { file: 1, report: "openLots" })]))[0].hint!;
    assert.match(hint, /How to export.*required variant/);
  }
});
