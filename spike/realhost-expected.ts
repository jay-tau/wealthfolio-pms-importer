// The real-host test's expectations and verdicts (spike/realhost.mjs): what the core expects of the
// fixtures, from the same drops through the add-on's host layer on the fake, in Node; and each item
// of spec §11's real-host list as the run's observations show it. Made-up fixtures only.

import { fifoReplay } from "../src/core/index.ts";
import { Fraction } from "../src/core/fraction.ts";
import { type ExpectedHoldings, evaluateDrop, holdingsMatch, importDrop, rustDecimalF64 } from "../src/host/index.ts";
import { rustDecimalOf } from "../src/host/fake.ts";
import { Decimal } from "../src/wealthspectrum/index.ts";
import { answerFirstRun, read, statementOf, world } from "../tests/support/host-world.ts";

type Row = Record<string, unknown>;
export interface Item { required: boolean; item: string; verdict: "PASS" | "FAIL" | "OBSERVED" | "NOT RUN"; evidence: string }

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
  return { drops: DROPS, fifo: fifoReplay(last!.analysis!.replay), rows: w.host.addonRows(accountId).length };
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
    if (stored.activities.length !== expectations.rows) throw new Error(`${stored.activities.length} stored, ${expectations.rows} expected`);
    if (stored.activities.some((a) => a.status !== "POSTED" || a.needs_review !== 0)) throw new Error("a row isn't posted, or is flagged");
    const ids = new Set(stored.activities.map((a) => a.source_record_id));
    if (ids.size !== stored.activities.length) throw new Error("a record ID is stored twice");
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
  const cash = (holdings as Row[]).find((h) => h.holdingType === "cash");
  const want = rustDecimalF64(rustDecimalOf(Fraction.from(fifo.cash)));
  out.push({
    required: false, item: "Holdings floats are rust_decimal's to_f64 of the exact value", verdict: "OBSERVED",
    evidence: cash ? `cash ${cash.quantity === want ? "is exactly" : "differs from"} to_f64 of the replay's exact cash at its least scale (${cash.quantity === want ? "same float" : `${Math.abs(Number(cash.quantity) - want)} apart`})` : "no cash row",
  });
  return out;
}

const ok = (step: unknown): Row | undefined => {
  const s = step as { ok?: boolean; value?: Row } | undefined;
  return s?.ok ? s.value : undefined;
};

/** Each item of §11's list the probe can show on this build, from its observations and the database. */
export function probeItems(probe: Row, persistence: Row[], prepared: Record<string, string>, seeded: Record<string, string>, query: (sql: string, ...p: unknown[]) => Row[]): Item[] {
  const out: Item[] = [];
  const add = (required: boolean, item: string, pass: boolean | "observed", evidence: string) =>
    out.push({ required, item, verdict: pass === "observed" ? "OBSERVED" : pass ? "PASS" : "FAIL", evidence });
  const failedStep = (name: string) => JSON.stringify((probe[name] as Row | undefined)?.error ?? null);

  const frame = ok(probe.frame);
  const request = frame?.request as Row | string | undefined;
  add(true, "navigator.locks in the add-on's frame is missing or refuses with a SecurityError", !!frame && (frame.locks === "missing" || ((request as Row)?.rejected as Row)?.name === "SecurityError"),
    frame ? `locks ${frame.locks}, request ${JSON.stringify(request)}` : failedStep("frame"));
  add(false, "crypto.randomUUID in the add-on's frame", "observed", frame ? `randomUUID: ${frame.randomUUID}; secure context: ${frame.secureContext} (127.0.0.1 is a secure context; a LAN address over plain HTTP isn't)` : failedStep("frame"));
  const unsub = ok(probe.unsubscribe);
  add(true, "An event unsubscribe returns a promise", unsub?.returnsPromise === true, unsub ? `returns a promise: ${unsub.returnsPromise}` : failedStep("unsubscribe"));

  const first = ok(probe.firstDrop);
  add(true, "The full first drop (s01) imports through the host layer on the real SDK", (first?.outcome as Row | undefined)?.kind === "imported",
    first ? `outcome ${JSON.stringify(first.outcome)}, ${first.sent} rows sent, ${first.importMs} ms from Import to the checkpoint` : failedStep("firstDrop"));
  add(true, "The analysis worker runs in Wealthfolio's add-on frame", !!first && ((first.worker as Row).answered as number) > 0,
    first ? `workers started ${(first.worker as Row).spawned}, answered ${(first.worker as Row).answered}` : failedStep("firstDrop"));
  const mark = first?.markToResolveMs;
  add(true, "The mark-to-resolution time of a representative full first drop (§7.2's first stated assumption)", typeof mark === "number" && mark < 300_000,
    `${mark ?? "?"} ms from the submitted mark to import's resolution (the call itself ${first?.importCallMs ?? "?"} ms); the hold is 600,000 ms`);
  const atResolution = persistence.find((p) => p.when === "at resolution");
  const minuteLater = persistence.find((p) => p.when === "a minute later");
  const same = (p?: Row) => !!p && JSON.stringify(p.found) === JSON.stringify(p.persisted) && (p.persisted as unknown[]).length > 0;
  add(true, "Once import resolves with a summary, no row of that submission is stored later (§7.2's second stated assumption)", same(atResolution) && same(minuteLater),
    `at resolution ${(atResolution?.found as unknown[] | undefined)?.length ?? "?"} rows found for ${(atResolution?.persisted as unknown[] | undefined)?.length ?? "?"} persisted; a minute later ${(minuteLater?.found as unknown[] | undefined)?.length ?? "?"}; the IDs ${same(atResolution) && same(minuteLater) ? "equal the persisted rows'" : "differ"}`);
  add(false, "How soon onUpdateComplete follows an import whose holdings it reflects", "observed",
    first ? `first completion event ${first.firstEventAfterImportMs ?? "never"} ms after import resolved; first holdings read matching the replay began ${first.firstMatchingHoldingsReadMs ?? "never"} ms after; ${first.holdingsReads} holdings reads in all` : failedStep("firstDrop"));
  const listed = (first?.newestFirst as string[][] | undefined) ?? [];
  const desc = listed.every((x, i) => i === 0 || listed[i - 1][0] > x[0] || (listed[i - 1][0] === x[0] && listed[i - 1][1] >= x[1]));
  add(true, "activities.getAll returns an account's activities newest first (by date, then creation)", listed.length > 1 && desc, `${listed.length} activities, ${desc ? "in that order" : "out of order"}`);
  const account = first?.accountId as string | undefined;
  const etf = account ? query("SELECT COUNT(*) AS n FROM activities WHERE account_id = ? AND asset_id = ?", account, seeded.EXETF)[0]?.n : 0;
  add(true, "An ETF's trades resolve to an existing EQUITY asset at checkImport", Number(etf) > 0, `${etf} of the ETF's trades are on its existing EQUITY asset`);

  const ci = ok(probe.checkImport);
  const rows = (ci?.rows as Row[] | undefined) ?? [];
  add(true, "checkImport flags a repeated record ID within one submission with duplicateOfLineNumber", rows[1]?.duplicateOfLineNumber === 1, `the second row: duplicateOfLineNumber ${JSON.stringify(rows[1]?.duplicateOfLineNumber)}`);
  add(true, "checkImport fills a resolved row's quote mode from its asset, and the ticker search reports an existing asset's", rows[2]?.quoteMode === "MARKET" && ci?.searchQuoteMode === "MARKET",
    `checkImport ${JSON.stringify(rows[2]?.quoteMode)}, search ${JSON.stringify(ci?.searchQuoteMode)}`);
  add(true, "checkImport fills a blank currency from the asset a row's ID names, and a cash row's from the account", rows[3]?.currency === "INR" && rows[4]?.currency === "INR",
    `by ID ${JSON.stringify(rows[3]?.currency)}, cash ${JSON.stringify(rows[4]?.currency)}`);

  const del = ok(probe.deletedProfile);
  add(true, "assets.getProfile of a deleted asset rejects with not_found on the web build", del?.rejected === true && del.code === "not_found", del ? `rejected: ${del.rejected}, code ${JSON.stringify(del.code)}` : failedStep("deletedProfile"));

  const arch = ok(probe.archived);
  add(true, "accounts.getAll with includeArchived true lists archived accounts, and activities.getAll leaves their activities out",
    !!arch && (arch.listed as Row | null)?.isArchived === true && Number(arch.before) > 0 && arch.after === 0, arch ? `listed ${JSON.stringify(arch.listed)}, activities ${arch.before} before archiving, ${arch.after} after` : failedStep("archived"));

  const at = ok(probe.assetTrades);
  if (at) {
    const acct = at.accountId as string;
    const review = (symbol: string) => query("SELECT needs_review FROM activities WHERE account_id = ? AND source_record_id = ?", acct, `${PREFIX}probe-asset-${symbol}`)[0]?.needs_review;
    add(true, "A trade on an asset with a contract multiplier other than 1 is stored flagged for review", review("EXMULT") === 1, `multiplier 10: needs_review ${review("EXMULT")}`);
    const ones = ["EXMONE", "EXMTXT", "EXMUND", "EXMNON", "EXMBAD"].map((s) => [s, review(s)]);
    add(true, "A contractMultiplier of 1.0000000000000002, \"1e0\" or \"1_0e-1\" reads as 1, and \"none\" or \"1e\" as the default 1", ones.every(([, r]) => r === 0),
      ones.map(([s, r]) => `${s} needs_review ${r}`).join(", "));
    const inactive = query("SELECT is_active FROM assets WHERE id = ?", prepared.EXINAC)[0]?.is_active;
    add(true, "import makes an inactive asset a row is on active again", inactive === 1, `is_active ${inactive}`);
    let quotes: Row[] = [];
    try {
      quotes = query("SELECT * FROM quotes WHERE asset_id = ?", prepared.EXMAN);
    } catch (e) {
      quotes = [{ error: (e as Error).message }];
    }
    add(true, "A trade on a MANUAL asset writes a quote from its price", quotes.length > 0 && !("error" in quotes[0]), `${quotes.length} quote rows for the manual asset`);
    const gone = query("SELECT a.asset_id, s.instrument_symbol FROM activities a LEFT JOIN assets s ON s.id = a.asset_id WHERE a.account_id = ? AND a.source_record_id = ?", acct, `${PREFIX}probe-asset-EXGONE`)[0];
    add(true, "A sent asset ID whose asset is gone is dropped and the row resolved by its instrument key", !!gone && gone.asset_id !== prepared.EXGONE && gone.instrument_symbol === "EXGONE",
      gone ? `stored on ${gone.asset_id === prepared.EXGONE ? "the deleted ID" : "another asset"} with symbol ${gone.instrument_symbol}` : "no row stored");
    add(false, "getHoldings right after an import (a recalculation pending)", "observed", `before the import ${JSON.stringify(at.holdingsBefore)}; right after it ${JSON.stringify(at.holdingsRightAfter)}`);
  } else add(true, "Trades on prepared assets (multipliers, inactive, manual, deleted)", false, failedStep("assetTrades"));

  const zone = ok(probe.unsetZone);
  if (zone) {
    const v = query("SELECT MIN(valuation_date) AS d FROM daily_account_valuation WHERE account_id = ?", zone.accountId)[0]?.d;
    add(true, "An unset timezone (\"\") books activities and holdings on UTC days", v === "2026-11-15", `a deposit at 01:00 on 16/11 in Kolkata (19:30 UTC on 15/11): the account's first valuation is dated ${v}`);
  } else add(true, "An unset timezone (\"\") books activities and holdings on UTC days", false, failedStep("unsetZone"));

  for (const [name, why] of [
    ["create_account gives up after 60 seconds while the account can still land", "the desktop client's own timeout: a pinned-source check, not run on the web build"],
    ["assets.getProfile of a deleted asset rejects with internal_error on desktop", "a pinned-source check (desktop build)"],
    ["A native call that times out rejects with no code", "a pinned-source check (desktop build)"],
    ["serde_json refuses account metadata with 1e999, a lone surrogate or nesting 128 deep, so the account can't be calculated", "not run here"],
    ["checkImport makes no provider request for the final check's rows, while one without a quote currency does", "needs Wealthfolio's debug log of provider requests: not run here"],
    ["On a plain-HTTP install crypto.randomUUID is missing and the generation comes from getRandomValues", "127.0.0.1 is a secure context: a LAN address is needed"],
  ]) out.push({ required: false, item: name, verdict: "NOT RUN", evidence: why });
  return out;
}
