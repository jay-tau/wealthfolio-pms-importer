// The real-host test's expectations and verdicts (spike/realhost.mjs): what the core expects of the
// fixtures, from the same drops through the add-on's host layer on the fake, in Node; and each item
// of spec §11's real-host list as the run's observations show it. Made-up fixtures only.

import { fifoReplay, instantSeconds } from "../src/core/index.ts";
import { Fraction } from "../src/core/fraction.ts";
import { type ExpectedHoldings, evaluateDrop, holdingsMatch, importDrop, rustDecimalF64 } from "../src/host/index.ts";
import { rustDecimalOf } from "../src/host/fake.ts";
import { Decimal } from "../src/wealthspectrum/index.ts";
import { answerFirstRun, read, statementOf, world } from "../tests/support/host-world.ts";

type Row = Record<string, unknown>;
/**
 * One item of §11's list: PASS only where the check could fail; OBSERVED where the run records what
 * it saw without a verdict. `limits` says, on a line of its own, what the item doesn't prove.
 */
export interface Item { required: boolean; item: string; verdict: "PASS" | "FAIL" | "OBSERVED" | "NOT RUN"; evidence: string; limits?: string }

const steps = (dir: string) => (JSON.parse(read(`${dir}/expected.json`)) as { steps: { drop: string; files?: Record<string, string> }[] }).steps;
const filesOf = (dir: string, name: string) => Object.values(steps(dir).find((s) => s.drop === name || s.drop.startsWith(`${name}:`) || s.drop.startsWith(`${name} `))!.files!);

/** Inception, the next day (pending sales settled as carry-ins), then a trade pending across a whole drop. */
const DROPS = [
  { label: "s01", files: filesOf("s01-inception", "s01") },
  { label: "s03", files: filesOf("s03-next-day", "s03") },
  { label: "s12a", files: filesOf("s12-pending-across", "a") },
  { label: "s12b", files: filesOf("s12-pending-across", "b") },
  { label: "s12c", files: filesOf("s12-pending-across", "c") },
];
const SYMBOL: Record<string, string> = { INE000X01014: "EXIND", INE000Y01012: "EXPOW", INF000Z01018: "EXETF" };
const PREFIX = "addon:pms-importer:";

async function expect() {
  const w = world();
  const accountId = await answerFirstRun(w, statementOf(DROPS[0].files));
  let last;
  for (const d of DROPS) {
    last = await evaluateDrop(w.deps, accountId, statementOf(d.files));
    const o = await importDrop(w.deps, last);
    if (o.kind !== "imported") throw new Error(`the expectation's ${d.label} didn't import on the fake: ${o.kind}`);
  }
  return { drops: DROPS, fifo: fifoReplay(last!.analysis!.replay), sourceRecordIds: w.host.addonRows(accountId).map((row) => row.sourceRecordId!) };
}
export const expectations = await expect();

const dec = (v: unknown) => Decimal.parse(String(v));
const TOLERANCE = Fraction.from(Decimal.parse("0.0001"));
/** |a − b| ≤ ₹0.0001, exactly. */
const near = (a: Fraction, b: Fraction) => a.sub(b).cmp(TOLERANCE) <= 0 && b.sub(a).cmp(TOLERANCE) <= 0;
const frac = (v: unknown) => Fraction.from(dec(v));

/** What Wealthfolio stored for the page's account, against the core's replay of the same drops. */
export function compareStored(stored: { activities: Row[]; lots: Row[]; disposals: Row[] }, holdings: unknown, uiDrops: Row[], seeded: Record<string, string>): Item[] {
  const out: Item[] = [];
  const check = (item: string, f: () => string) => {
    try {
      out.push({ required: true, item, verdict: "PASS", evidence: f() });
    } catch (e) {
      out.push({ required: true, item, verdict: "FAIL", evidence: (e as Error).message });
    }
  };
  const fifo = expectations.fifo;
  check("Each drop imported through the add-on's page, in Wealthfolio's sandboxed frame", () => {
    if (uiDrops.length !== DROPS.length || uiDrops.some((d) => d.outcome !== "imported")) throw new Error(JSON.stringify(uiDrops.map((d) => [d.label, d.outcome])));
    return uiDrops.map((d) => `${d.label}: ${d.text} (${d.ms} ms)`).join("; ");
  });
  const byId = new Map(stored.activities.map((a) => [a.id, a]));
  const recordOf = (activityId: unknown) => String(byId.get(activityId)?.source_record_id ?? "").replace(PREFIX, "");
  check("Every activity stored once, posted and not flagged for review; the ETF's trades on its existing EQUITY asset", () => {
    const expectedIds = expectations.sourceRecordIds;
    if (stored.activities.length !== expectedIds.length) throw new Error(`${stored.activities.length} stored, ${expectedIds.length} expected`);
    if (stored.activities.some((a) => a.status !== "POSTED" || a.needs_review !== 0)) throw new Error("a row isn't posted, or is flagged");
    const ids = new Set(stored.activities.map((a) => a.source_record_id));
    if (ids.size !== stored.activities.length) throw new Error("a record ID is stored twice");
    if (!expectedIds.every((id) => ids.has(id))) throw new Error("stored record IDs differ from the expected set");
    const trades = stored.activities.filter((a) => a.activity_type === "BUY" || a.activity_type === "SELL");
    if (!trades.every((t) => Object.values(seeded).includes(String(t.asset_id)))) throw new Error("a trade isn't on a seeded asset");
    const etf = trades.filter((t) => t.asset_id === seeded.EXETF).length;
    if (!etf) throw new Error("no trade on the ETF's existing EQUITY asset");
    return `${stored.activities.length} activities, ${trades.length} trades (${etf} on the ETF's existing EQUITY asset)`;
  });
  check("Open lots equal the replay's: remaining quantity exactly, remaining cost within ₹0.0001", () => {
    const open = stored.lots.filter((l) => l.is_closed === 0 && !dec(l.remaining_quantity).isZero());
    if (open.length !== fifo.lots.length) throw new Error(`${open.length} open lots stored, ${fifo.lots.length} expected`);
    for (const lot of fifo.lots) {
      const got = open.find((l) => recordOf(l.open_activity_id) === lot.recordId);
      if (!got) throw new Error("an expected lot isn't stored open");
      if (!dec(got.remaining_quantity).eq(lot.quantity)) throw new Error("a lot's remaining quantity differs");
      if (!near(frac(got.remaining_cost_basis), lot.cost)) throw new Error("a lot's remaining cost differs");
    }
    return `${open.length} open lots; ${stored.lots.length - open.length} closed`;
  });
  check("Disposals equal the replay's, fully sold lots included: quantity exactly, proceeds and cost within ₹0.0001", () => {
    const lotRecord = new Map(stored.lots.map((l) => [l.id, recordOf(l.open_activity_id)]));
    const key = (sale: string, lot: string) => `${sale}|${lot}`;
    const want = new Map<string, { q: Decimal; p: Fraction; c: Fraction }>();
    for (const d of fifo.disposals) {
      const k = key(d.saleRecordId, d.lotRecordId);
      const w = want.get(k) ?? { q: Decimal.ZERO, p: Fraction.ZERO, c: Fraction.ZERO };
      want.set(k, { q: w.q.add(d.quantity), p: w.p.add(d.proceeds), c: w.c.add(d.cost) });
    }
    const got = new Map<string, { q: Decimal; p: Fraction; c: Fraction }>();
    for (const d of stored.disposals) {
      const k = key(recordOf(d.disposal_activity_id), String(lotRecord.get(d.lot_id)));
      const g = got.get(k) ?? { q: Decimal.ZERO, p: Fraction.ZERO, c: Fraction.ZERO };
      got.set(k, { q: g.q.add(dec(d.quantity)), p: g.p.add(frac(d.proceeds)), c: g.c.add(frac(d.cost_basis)) });
    }
    if (got.size !== want.size) throw new Error(`${got.size} sale and lot pairs stored, ${want.size} expected`);
    for (const [k, w] of want) {
      const g = got.get(k);
      if (!g || !g.q.eq(w.q) || !near(g.p, w.p) || !near(g.c, w.c)) throw new Error("a disposal differs");
    }
    const closed = stored.lots.filter((l) => l.is_closed === 1).length;
    return `${stored.disposals.length} disposals over ${want.size} sale and lot pairs; ${closed} lots fully sold`;
  });
  check("Cash and holdings (/holdings) equal the replay's within ₹0.0001", () => {
    const securities = new Map<string, { quantity: Decimal; cost: Fraction }>();
    for (const lot of fifo.lots) {
      const id = seeded[SYMBOL[lot.holding]];
      const h = securities.get(id) ?? { quantity: Decimal.ZERO, cost: Fraction.ZERO };
      securities.set(id, { quantity: h.quantity.add(lot.quantity), cost: h.cost.add(lot.cost) });
    }
    const expected: ExpectedHoldings = { cash: fifo.cash, securities };
    if (!holdingsMatch(holdings, expected)) throw new Error("the holdings differ");
    return `cash and ${securities.size} securities match`;
  });
  // Holdings floats as rust_decimal 1.43.0's to_f64 converts the exact values (at their least scale).
  const quantity: unknown = Array.isArray(holdings) ? holdings.find((h) => h?.holdingType === "cash")?.quantity : undefined;
  const want = rustDecimalF64(rustDecimalOf(Fraction.from(fifo.cash)));
  out.push({
    required: false, item: "Holdings floats are rust_decimal's to_f64 of the exact value", verdict: "OBSERVED",
    evidence: typeof quantity === "number" && Number.isFinite(quantity)
      ? `cash ${quantity === want ? "is exactly" : "differs from"} to_f64 of the replay's exact cash at its least scale (${quantity === want ? "same float" : `${Math.abs(quantity - want)} apart`})`
      : "no finite numeric cash quantity",
    limits: "only the cash figure, at the replay's least scale: not each security's figures, nor the stored decimals at the scale Wealthfolio keeps them",
  });
  return out;
}

const ok = (step: unknown): Row | undefined => {
  const s = step as { ok?: boolean; value?: Row } | undefined;
  return s?.ok ? s.value : undefined;
};

/**
 * Each item of §11's list the probe can show on this build, from its observations and the database.
 * `zone` is the runner's reading of the unset zone's booking: the fresh install's setting, the setting
 * when read, the activity's stored date and the account's first valuation date.
 */
export function probeItems(
  probe: Row, persistence: Row[], prepared: Record<string, unknown>, seeded: Record<string, string>, zone: Row, query: (sql: string, ...p: unknown[]) => Row[],
): Item[] {
  const out: Item[] = [];
  const add = (required: boolean, item: string, pass: boolean | "observed", evidence: string, limits?: string) =>
    out.push({ required, item, verdict: pass === "observed" ? "OBSERVED" : pass ? "PASS" : "FAIL", evidence, ...(limits ? { limits } : {}) });
  const failedStep = (name: string) => JSON.stringify((probe[name] as Row | undefined)?.error ?? null);

  // The unset zone, first: read while the profile's zone was still a fresh install's "". The activity
  // must be stored at its UTC instant, written as UTC: 19:30 on the 15th, any fraction of a second all
  // zeros, and Z or +00:00 (no offset at all would read as local time); and the account's first
  // valuation dated that UTC day.
  const unset = ok(probe.unsetZone);
  const activity = typeof zone.activity === "string" ? zone.activity : "";
  const utcInstant = /^2026-11-15T19:30:00(\.0+)?(Z|\+00:00)$/.test(activity);
  add(true, "An unset timezone (\"\") stores an activity at its UTC instant on its UTC day, and dates the account's first valuation that UTC day",
    !!unset && zone.fresh === "" && zone.setting === "" && utcInstant && zone.valuation === "2026-11-15",
    unset
      ? `a deposit at 01:00 on 16/11 in Kolkata (19:30 UTC on 15/11), with the zone ${JSON.stringify(zone.setting)} (a fresh install's ${JSON.stringify(zone.fresh)}): stored as ${JSON.stringify(zone.activity)} (${utcInstant ? "that UTC instant" : "not that UTC instant"}), the account's first valuation dated ${zone.valuation ?? "never (none within a minute)"}`
      : failedStep("unsetZone"),
    "the activity's stored instant and the first valuation's date only: the holdings on that day aren't compared");

  const frame = ok(probe.frame);
  const request = frame?.request as Row | string | undefined;
  add(true, "navigator.locks in the add-on's frame is missing or refuses with a SecurityError", !!frame && (frame.locks === "missing" || ((request as Row)?.rejected as Row)?.name === "SecurityError"),
    frame ? `locks ${frame.locks}, request ${JSON.stringify(request)}` : failedStep("frame"));
  add(false, "crypto.randomUUID in the add-on's frame", "observed", frame ? `randomUUID: ${frame.randomUUID}; secure context: ${frame.secureContext}` : failedStep("frame"),
    "127.0.0.1 is a secure context: it doesn't show a plain-HTTP install on a LAN address, where randomUUID is missing");
  const unsub = ok(probe.unsubscribe);
  add(true, "An event unsubscribe returns a promise", unsub?.returnsPromise === true, unsub ? `returns a promise: ${unsub.returnsPromise}` : failedStep("unsubscribe"));

  // The first drop, and every item that rests on it: when it didn't import, each says why, not "?".
  const first = ok(probe.firstDrop);
  const imported = (first?.outcome as Row | undefined)?.kind === "imported";
  const why = !first
    ? `the first drop failed: ${failedStep("firstDrop")}`
    : first.importable === false
      ? `the first drop wasn't importable: blockers ${JSON.stringify(first.blockers)}, checks ${JSON.stringify((first.report as [string, string][]).filter(([, s]) => s !== "pass"))}`
      : `the first drop's outcome: ${JSON.stringify(first.outcome)}`;
  add(true, "The full first drop (s01) imports through the host layer on the real SDK", imported,
    imported ? `${first!.sent} rows sent, ${first!.importMs} ms from Import to the checkpoint` : why);
  // The parse, the screen's analysis and the import's two (its rerun, and the one before publication):
  // four jobs, each delivered by its own worker, none run in the frame instead.
  const worker = first?.worker as { spawned?: number; results?: number } | undefined;
  add(true, "The analysis worker runs in Wealthfolio's add-on frame", imported && !!worker && (worker.results ?? 0) >= 4 && worker.results === worker.spawned,
    imported && worker ? `${worker.spawned} workers started, ${worker.results} delivered their job's result (the parse, the screen's analysis and the import's two need 4)` : why);
  const mark = first?.markToResolveMs;
  add(true, "The mark-to-resolution time of a representative full first drop (§7.2's first stated assumption)", imported && typeof mark === "number" && mark < 300_000,
    imported ? `${mark ?? "no mark"} ms from the submitted mark (the host layer's own monotonic instant) to import's resolution (the call itself ${first!.importCallMs ?? "?"} ms); the hold is 600,000 ms` : why);
  const atResolution = persistence.find((p) => p.when === "at resolution");
  const minuteLater = persistence.find((p) => p.when === "a minute later");
  const same = (p?: Row) => !!p && Array.isArray(p.found) && p.found.length > 0 && JSON.stringify(p.found) === JSON.stringify(p.persisted);
  const lag = first?.persistenceLagMs;
  // Two observations, named as such: the persisted rows in the first read after the resolution, and in
  // a read a minute later. That nothing lands after the resolution stays §7.2's stated assumption.
  add(true, "Every row import reports persisted is in the first read after its resolution, and still a minute later (on §7.2's second stated assumption)", imported && same(atResolution) && same(minuteLater) && typeof lag === "number",
    imported
      ? `in the probe's account: the first read, answered within ${lag ?? "?"} ms of the resolution, found ${(atResolution?.found as unknown[] | undefined)?.length ?? "no read"} rows for ${(atResolution?.persisted as unknown[] | undefined)?.length ?? "?"} persisted; the read a minute later ${minuteLater?.failed ? "failed" : `found ${(minuteLater?.found as unknown[] | undefined)?.length ?? "no"} rows`}; persistence ${same(atResolution) && same(minuteLater) ? "matches" : "wasn't verified"}`
      : why,
    imported ? `a row written between the resolution and that first read (up to ${lag ?? "?"} ms) would pass too: that nothing is stored after the resolution stays §7.2's assumption` : undefined);
  add(false, "How soon onUpdateComplete follows an import whose holdings it reflects", "observed",
    imported
      ? `first completion event ${first!.firstEventAfterImportMs ?? "never"} ms after import resolved; first holdings read matching the replay began ${first!.firstMatchingHoldingsReadMs ?? "never"} ms after; ${first!.holdingsReads} holdings reads in all${first!.expectedError ? `; the replay's holdings couldn't be named by asset (${JSON.stringify(first!.expectedError)})` : ""}`
      : why,
    imported ? "the event and the matching read are found apart: it doesn't show that the read matched because of that event's recalculation" : undefined);
  // Every row the first drop sent, listed with a date and a creation time, newest first.
  const listed = (first?.newestFirst as string[][] | undefined) ?? [];
  const dated = listed.length > 0 && listed.every(([date, created]) => date !== "" && created !== "");
  const desc = listed.every((x, i) => i === 0 || listed[i - 1][0] > x[0] || (listed[i - 1][0] === x[0] && listed[i - 1][1] >= x[1]));
  add(true, "activities.getAll returns an account's activities newest first (by date)", imported && listed.length === first!.sent && listed.length > 1 && dated && desc,
    imported
      ? `${listed.length} activities listed for ${first!.sent} sent; ${dated ? "each with a date and a creation time" : "some without a date or a creation time"}; ${desc ? "newest first" : "out of order"}`
      : why);
  const tie = ok(probe.tie);
  const tied = (tie?.listed as string[][] | undefined) ?? [];
  const [firstCreated, secondCreated] = tied.map((t) => instantSeconds(t[2]));
  const ordered = firstCreated !== undefined && secondCreated !== undefined && firstCreated.cmp(secondCreated) > 0;
  const tieOk = !!tie && tied.length === 2 && tied[0][0] === tie.newer && tied[1][0] === tie.older && tied[0][1] !== "" && tied[0][1] === tied[1][1] && tie.newer !== "" && ordered;
  add(true, "activities.getAll lists activities on the same instant newest created first", tieOk,
    tie ? `two deposits on one instant, imported 1.5 s apart: ${tied.length} listed, ${ordered ? "creation times strictly descending" : "creation times missing, invalid or out of order"}; submission order ${JSON.stringify(tied.map((t) => (t[0] === tie.newer ? "later" : t[0] === tie.older ? "earlier" : "other")))}` : failedStep("tie"));

  const ci = ok(probe.checkImport);
  const rows = (ci?.rows as Row[] | undefined) ?? [];
  add(true, "checkImport flags a repeated record ID within one submission with duplicateOfLineNumber", rows[1]?.duplicateOfLineNumber === 1, `the second row: duplicateOfLineNumber ${JSON.stringify(rows[1]?.duplicateOfLineNumber)}`);
  add(true, "checkImport fills a resolved row's quote mode from its asset, and the ticker search reports an existing asset's", rows[2]?.quoteMode === "MARKET" && ci?.searchQuoteMode === "MARKET",
    `checkImport ${JSON.stringify(rows[2]?.quoteMode)}, search ${JSON.stringify(ci?.searchQuoteMode)}`);
  add(true, "checkImport fills a blank currency from the asset a row's ID names, and a cash row's from the account", rows[3]?.currency === "USD" && rows[4]?.currency === "INR",
    `by the ID of an asset quoted in USD (in an INR account) ${JSON.stringify(rows[3]?.currency)}, cash ${JSON.stringify(rows[4]?.currency)}`);
  add(true, "An ETF's trades resolve to an existing EQUITY asset at checkImport", !!seeded.EXETF && rows[5]?.assetId === seeded.EXETF,
    `the ETF's row, sent without an asset ID: checked ${rows[5]?.assetId === seeded.EXETF ? "on its seeded EQUITY asset" : rows[5]?.assetId ? "on another asset" : "with no asset"}`);

  const del = ok(probe.deletedProfile);
  add(true, "assets.getProfile of a deleted asset rejects with not_found on the web build", del?.rejected === true && del.code === "not_found", del ? `rejected: ${del.rejected}, code ${JSON.stringify(del.code)}` : failedStep("deletedProfile"));

  const arch = ok(probe.archived);
  add(true, "accounts.getAll with includeArchived true lists archived accounts, and activities.getAll leaves their activities out",
    !!arch && (arch.listed as Row | null)?.isArchived === true && Number(arch.before) > 0 && arch.after === 0, arch ? `listed ${JSON.stringify(arch.listed)}, activities ${arch.before} before archiving, ${arch.after} after` : failedStep("archived"));

  const at = ok(probe.assetTrades);
  if (at) {
    const acct = at.accountId as string;
    // The deposit and the nine trades, each its own row: the items below read what they stored.
    add(true, "The prepared-asset trades import (the deposit and nine trades)", at.persisted === 10,
      `${at.persisted ?? "no"} rows persisted of 10; summary ${JSON.stringify(at.summary)}; rows refused (position, fields) ${JSON.stringify(at.rowErrors ?? [])}`);
    const review = (symbol: string) => query("SELECT needs_review FROM activities WHERE account_id = ? AND source_record_id = ?", acct, `${PREFIX}probe-asset-${symbol}`)[0]?.needs_review;
    add(true, "A trade on an asset with a contract multiplier other than 1 is stored flagged for review", review("EXMULT") === 1, `multiplier 10: needs_review ${review("EXMULT")}`);
    const ones = ["EXMONE", "EXMTXT", "EXMUND", "EXMNON", "EXMBAD"].map((s) => [s, review(s)]);
    add(true, "A contractMultiplier of 1.0000000000000002, \"1e0\" or \"1_0e-1\" reads as 1, and \"none\" or \"1e\" as the default 1", ones.every(([, r]) => r === 0),
      ones.map(([s, r]) => `${s} needs_review ${r}`).join(", "));
    const inactive = query("SELECT is_active FROM assets WHERE id = ?", prepared.EXINAC)[0]?.is_active;
    add(true, "import makes an inactive asset a row is on active again", inactive === 1, `is_active ${inactive}`);
    // From none before the trade to the one its price makes: MANUAL, closing at 10, on 16/11.
    let quotes: Row[] = [];
    try {
      quotes = query("SELECT source, close, day FROM quotes WHERE asset_id = ?", prepared.EXMAN);
    } catch (e) {
      quotes = [{ error: (e as Error).message }];
    }
    const q = quotes[0];
    const quoteOk = prepared.manualQuotesBefore === 0 && quotes.length === 1 && q.source === "MANUAL" && Number(q.close) === 10 && q.day === "2026-11-16";
    add(true, "A trade on a MANUAL asset writes a quote from its price", quoteOk,
      `${prepared.manualQuotesBefore} quotes before the trade, ${quotes.length} after${q && !("error" in q) ? `: source ${JSON.stringify(q.source)}, close ${JSON.stringify(q.close)}, day ${JSON.stringify(q.day)}` : ""} (a trade at 10 on 16/11)`);
    const gone = query("SELECT a.asset_id, s.instrument_symbol FROM activities a LEFT JOIN assets s ON s.id = a.asset_id WHERE a.account_id = ? AND a.source_record_id = ?", acct, `${PREFIX}probe-asset-EXGONE`)[0];
    add(true, "A sent asset ID whose asset is gone is dropped and the row resolved by its instrument key", !!gone && gone.asset_id !== prepared.EXGONE && gone.instrument_symbol === "EXGONE",
      gone ? `stored on ${gone.asset_id === prepared.EXGONE ? "the deleted ID" : "another asset"} with symbol ${gone.instrument_symbol}` : "no row stored");
    add(false, "getHoldings read immediately after an import, and before it", "observed", `before the import ${JSON.stringify(at.holdingsBefore)}; immediately after it ${JSON.stringify(at.holdingsRightAfter)}`,
      "whether a recalculation was pending at that read isn't measured, and the account had no position before: it doesn't show what a pending recalculation returns");
  } else add(true, "Trades on prepared assets (multipliers, inactive, manual, deleted)", false, failedStep("assetTrades"));

  for (const [name, why] of [
    ["create_account gives up after 60 seconds while the account can still land", "outstanding: no probe yet (the desktop client's own timer, which the web build hasn't, and the late landing)"],
    ["assets.getProfile of a deleted asset rejects with internal_error on desktop", "a pinned-source check (desktop build)"],
    ["A native call that times out rejects with no code", "a pinned-source check (desktop build)"],
    ["serde_json refuses account metadata with 1e999, a lone surrogate or nesting 128 deep, so the account can't be calculated", "outstanding: no probe yet"],
    ["checkImport makes no provider request for the final check's rows, while one without a quote currency does", "outstanding: needs Wealthfolio's debug log of provider requests"],
    ["On a plain-HTTP install crypto.randomUUID is missing and the generation comes from getRandomValues", "outstanding: 127.0.0.1 is a secure context, so a LAN address is needed"],
  ]) out.push({ required: false, item: name, verdict: "NOT RUN", evidence: why });
  return out;
}
