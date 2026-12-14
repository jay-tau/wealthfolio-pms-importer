// The real-host test (spec §11, step 8): the built add-on, and a probe built from the add-on's own
// host layer, on throwaway Wealthfolio servers (the step-1 spike's pinned Docker image, run as
// safely: spike/safety.mjs), with the repository's made-up fixtures only. Not in CI.
//
// 1. The add-on itself, on a fresh server, driven through its page as a user would, in Wealthfolio's
//    sandboxed frame: each drop of realhost-expected.ts's list, through the first run and the check
//    screen, imported; then Wealthfolio's stored activities, lots, disposals, cash and holdings are
//    read (the profile's database, and /holdings) and compared with the core's replay of the same
//    drops (the host layer on the fake, in Node).
// 2. The probe (spike/realhost-addon.tsx), on another fresh server: the full first drop through the
//    host layer, timed from the mark to `import`'s resolution, with the persistence probe; then each
//    item of §11's list it can show on this build, with setup the SDK can't make (assets made,
//    deleted or deactivated, an account archived, the timezone unset) answered here through
//    `window.__realhost`.
//
// Usage: pnpm realhost
//   PMS_SPIKE_IMAGE  Docker image (default: DEFAULT_IMAGE in spike/safety.mjs, pinned by digest)
//   PMS_SPIKE_PORT   local port, 1024–65535 (default 18088; never 1719, 1720 or 1723)
// Needs the local Docker daemon and Chromium for playwright-core. Each container is capped at 2 GB
// (swap included), runs alone, and is removed however the run ends; everything else goes under a
// new /var/tmp/pms-realhost-XXXXXX, printed at the end. Prints each item's verdict; exits non-zero
// unless every required item passes.

import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixtureConsoleVerdict, forbiddenFixtureValues } from "../tests/support/fixture-privacy.mjs";
import { ROOT, realhost, sleep, remaining, newAsset, driveDrop, setYahooPriceSymbol, storedFor } from "./realhost-runner.mjs";
import { expectations, compareStored, probeItems, SYMBOL } from "./realhost-expected.ts";
import { checkListingRepair, REPLACEMENT } from "./realhost-fix.ts";

const { work, zipOf, withServer, cleanup, images } = await realhost();
console.log(`run folder: ${work}`);
const addonZip = await zipOf("src/addon.tsx", "addon");
const probeZip = await zipOf("spike/realhost-addon.tsx", "probe");
const results = [];
const item = (required, name, verdict, evidence, limits) => {
  results.push({ required, item: name, verdict, evidence, ...(limits ? { limits } : {}) });
  console.log(`${verdict.padEnd(9)} ${name}\n          ${evidence}${limits ? `\n          doesn't prove: ${limits}` : ""}`);
};
// ---------------------------------------------------------------------------------------------------
// 1. The add-on itself, through its page.


const FIX = join(ROOT, "tests/fixtures");
const fixtureName = (label, i) => `private-${label}-${i}.csv`;
async function uiPhase({ request, query, addonFrame, seeded }) {
  const frame = await addonFrame('input[type="file"]');
  const uiDrops = [];
  for (const drop of expectations.drops) {
    const files = drop.files.map((p, i) => ({ name: fixtureName(drop.label, i), mimeType: "text/csv", buffer: readFileSync(join(FIX, p)) }));
    const outcome = { label: drop.label, ...await driveDrop(frame, files, SYMBOL, { detail: true }) };
    if (outcome.outcome !== "imported" && outcome.outcome !== "failed") throw new Error(`${drop.label}: ${outcome.text ?? outcome.why?.join(", ")}`);
    uiDrops.push(outcome);
    console.log(`ui ${drop.label}: ${outcome.text} (${outcome.ms} ms)`);
  }
  const account = query("SELECT id FROM accounts WHERE name = 'PMS'")[0]?.id;
  const stored = storedFor(query, account, true);
  const holdings = await request("GET", `/holdings?accountId=${encodeURIComponent(account)}`);
  await writeFile(join(work, "ui.json"), JSON.stringify({ uiDrops, stored, holdings, seeded }, null, 2));
  for (const r of compareStored(stored, holdings, uiDrops, seeded, true)) item(r.required, r.item, r.verdict, r.evidence, r.limits);
  // An asset with activities can't be deleted: 409, and the asset and its activities stay.
  const onIt = () => Number(query("SELECT COUNT(*) AS n FROM activities WHERE asset_id = ?", seeded.EXIND)[0]?.n ?? 0);
  const before = onIt();
  let status = 0;
  try {
    await request("DELETE", `/assets/${encodeURIComponent(seeded.EXIND)}`);
    status = 200;
  } catch (e) {
    status = e.status ?? -1;
  }
  const kept = query("SELECT COUNT(*) AS n FROM assets WHERE id = ?", seeded.EXIND)[0]?.n === 1 && onIt() === before && before > 0;
  item(true, "An asset with activities can't be deleted", status === 409 && kept ? "PASS" : "FAIL", `DELETE /assets of EXIND, with ${before} activities on it: HTTP ${status}; the asset and its activities ${kept ? "stay" : "don't all stay"}`);
  const replacement = await request("POST", "/assets", newAsset(REPLACEMENT));
  const inception = expectations.drops[0];
  const files = inception.files.map((file, i) => ({
    name: fixtureName(inception.label, i), mimeType: "text/csv", buffer: readFileSync(join(FIX, file)),
  }));
  const fixed = await checkListingRepair(frame, query, account, replacement.id, (id) => request("DELETE", `/activities/${encodeURIComponent(id)}`), async () => {
    const result = await driveDrop(frame, files, { ...SYMBOL, INE000X01014: REPLACEMENT }, { detail: true });
    return result.outcome === "imported";
  });
  item(fixed.required, fixed.item, fixed.verdict, fixed.evidence);
}

// ---------------------------------------------------------------------------------------------------
// 2. The probe: what it asks for (through window.__realhost), answered here.

async function probePhase({ request: http, query, addonFrame, seeded, freshTimezone }) {
  const frame = await addonFrame("#realhost-running, #realhost-result");
  const end = performance.now() + 900_000;
  const request = (method, path, body) => http(method, path, body, end);
  const persistence = [];
  const later = [];
  const prepared = {};
  const zone = { fresh: freshTimezone ?? null };
  const handled = new Set();
  let priceOverrideRefusal;
  const reply = async (r) => {
    switch (r.kind) {
      case "persistence": {
        // Answered as soon as it's seen, and the probe waits for the answer before its import goes
        // on: the read is the database at the call's resolution (its lag recorded by the probe).
        const ids = r.sourceRecordIds;
        const found = () => query(`SELECT id FROM activities WHERE account_id = ? AND source_record_id IN (${ids.map(() => "?").join(",")})`, r.accountId, ...ids).map((x) => x.id).sort();
        const persisted = r.persisted.map((p) => p.activityId).sort();
        persistence.push({ when: "at resolution", found: found(), persisted, summary: r.summary });
        const observation = { when: "a minute later", persisted, summary: r.summary };
        later.push(sleep(60_000).then(() => {
          try {
            return { ...observation, found: found() };
          } catch {
            return { ...observation, failed: true };
          }
        }));
        return {};
      }
      case "utc-day": {
        // The unset zone's booking, read while the profile's zone is still unset.
        const settings = await request("GET", "/settings");
        const activity = query("SELECT activity_date FROM activities WHERE account_id = ?", r.accountId)[0]?.activity_date ?? null;
        const valuation = query("SELECT MIN(valuation_date) AS d FROM daily_account_valuation WHERE account_id = ?", r.accountId)[0]?.d ?? null;
        Object.assign(zone, { setting: settings?.timezone ?? null, activity, valuation });
        return { ...zone };
      }
      case "set-timezone":
        await request("PUT", "/settings", { timezone: "Asia/Kolkata" });
        return {};
      case "currency-asset":
        // An asset quoted in USD: a blank currency filled from it reads USD, not the INR account's.
        return { assetId: (prepared.EXUSD = (await request("POST", "/assets", newAsset("EXUSD", { quoteCcy: "USD" }))).id) };
      case "set-yahoo-price-symbol": {
        const result = await setYahooPriceSymbol(request, query, seeded.EXPOW, r);
        priceOverrideRefusal ??= result.error;
        return result;
      }
      case "deleted-asset": {
        const a = await request("POST", "/assets", newAsset("EXDEL"));
        await request("DELETE", `/assets/${encodeURIComponent(a.id)}`);
        return { assetId: a.id };
      }
      case "archive-account": {
        const a = (await request("GET", "/accounts")).find((x) => x.id === r.accountId);
        await request("PUT", `/accounts/${encodeURIComponent(r.accountId)}`, { ...a, isArchived: true });
        return {};
      }
      case "prepared-assets": {
        const mk = async (symbol, over) => (prepared[symbol] = (await request("POST", "/assets", newAsset(symbol, over))).id);
        await mk("EXMULT", { metadata: { contractMultiplier: 10 } });
        await mk("EXMONE", { metadata: { contractMultiplier: 1.0000000000000002 } });
        await mk("EXMTXT", { metadata: { contractMultiplier: "1e0" } });
        await mk("EXMUND", { metadata: { contractMultiplier: "1_0e-1" } });
        await mk("EXMNON", { metadata: { contractMultiplier: "none" } });
        await mk("EXMBAD", { metadata: { contractMultiplier: "1e" } });
        await mk("EXINAC", { isActive: false });
        await mk("EXMAN", { quoteMode: "MANUAL" });
        await mk("EXGONE");
        await request("DELETE", `/assets/${encodeURIComponent(prepared.EXGONE)}`);
        // The manual asset's quotes before any trade: the baseline the trade's quote is told from.
        try {
          prepared.manualQuotesBefore = Number(query("SELECT COUNT(*) AS n FROM quotes WHERE asset_id = ?", prepared.EXMAN)[0]?.n ?? 0);
        } catch {
          prepared.manualQuotesBefore = -1;
        }
        // The assets only (the quote count stays here): the probe trades on each of them.
        return Object.fromEntries(["EXMULT", "EXMONE", "EXMTXT", "EXMUND", "EXMNON", "EXMBAD", "EXINAC", "EXMAN", "EXGONE"].map((s) => [s, prepared[s]]));
      }
      default:
        return { error: "unknown request" };
    }
  };
  let probeOut;
  while (remaining(end)) {
    const state = await frame.evaluate(() => ({ requests: window.__realhost?.requests ?? [], done: document.querySelector("#realhost-result")?.textContent ?? null }));
    for (const r of state.requests) {
      if (handled.has(r.id)) continue;
      handled.add(r.id);
      const value = await reply(r);
      await frame.evaluate(([id, v]) => (window.__realhost.replies[id] = v), [r.id, value ?? {}]);
    }
    if (state.done) {
      probeOut = JSON.parse(state.done);
      break;
    }
    await sleep(Math.min(100, remaining(end)));
  }
  if (!probeOut) throw new Error("the probe didn't finish");
  if (priceOverrideRefusal) probeOut.priceOverride = { ok: false, error: { message: priceOverrideRefusal } };
  persistence.push(...await Promise.all(later));
  await writeFile(join(work, "probe.json"), JSON.stringify({ probeOut, persistence, prepared, seeded, zone }, null, 2));
  if ("fatal" in probeOut) throw new Error(`the probe failed: ${JSON.stringify(probeOut.fatal)}`);
  for (const r of probeItems(probeOut, persistence, prepared, seeded, zone, query)) item(r.required, r.item, r.verdict, r.evidence, r.limits);
}

function scanConsole(name, drops, names = []) {
  const texts = drops.flatMap((d) => d.files.map((p) => readFileSync(join(FIX, p), "utf8")));
  const forbidden = [...forbiddenFixtureValues(texts, names)];
  return (lines, incomplete) => {
    const { leaked, verdict } = fixtureConsoleVerdict(lines, forbidden, incomplete);
    item(true, `${name}: no console message carries a fixture file name or value`, verdict,
      `${lines.length} console messages and page errors, ${leaked} with a match; scanned the fixtures' names, ISINs, client codes and nonzero decimal cells, and any generated upload names${incomplete ? "; console capture incomplete" : ""}`);
  };
}

try {
  await withServer("ui", addonZip, uiPhase, {
    onConsole: scanConsole("ui", expectations.drops, expectations.drops.flatMap((d) => d.files.map((_, i) => fixtureName(d.label, i)))),
  });
  // The probe's server keeps a fresh install's unset zone until its first item has read it.
  await withServer("probe", probeZip, probePhase, { timezone: false, onConsole: scanConsole("probe", expectations.drops.slice(0, 2)) });
} catch (error) {
  item(true, "The run", "ERROR", error.message);
} finally {
  const removedAll = cleanup();
  for (const i of images) console.log(`image (${i.phase}): ${i.reference}, id ${i.id}, version ${i.version}, app ${i.app}; ${i.pinned ? "the pinned image" : "NOT the pinned image: it lacks the pinned digest"}`);
  await writeFile(join(work, "results.json"), JSON.stringify({ images, results }, null, 2));
  const failed = results.filter((r) => r.required && r.verdict !== "PASS");
  console.log(`\n${results.filter((r) => r.verdict === "PASS").length} passed, ${failed.length} required not passed, ${results.length} items; containers ${removedAll ? "removed" : "NOT all removed"}. Run folder: ${work}`);
  process.exitCode = failed.length || !removedAll ? 1 : 0;
}
