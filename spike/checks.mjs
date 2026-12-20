// The spike's checks: what the spike add-on saw (`seen`, spike/addon.tsx) and what Wealthfolio
// stored (`stored`, read from its database), against what the spec assumes.
//
// A required check asserts; it's PASS when every assertion holds and FAIL (or ERROR, when the data
// it needs is missing) otherwise. `pnpm spike` exits non-zero unless every required check is PASS.
// An observation records something the spec doesn't depend on; it's OBSERVED, never PASS.
import assert from "node:assert/strict";

const ID = "pms-importer";
const PREFIX = `addon:${ID}:`;

// Exact decimals as scaled BigInts, so 700.4458 compares as written. Wealthfolio stores up to 28
// decimal places.
const SCALE = 32;
export function dec(value) {
  const text = String(value);
  assert.match(text, /^-?\d+(?:\.\d+)?$/, `not a decimal: ${text}`);
  const [whole, fraction = ""] = text.split(".");
  const digits = BigInt(whole.replace("-", "") + fraction.padEnd(SCALE, "0").slice(0, SCALE));
  return whole.startsWith("-") ? -digits : digits;
}
export function show(scaled) {
  const negative = scaled < 0n;
  const text = (negative ? -scaled : scaled).toString().padStart(SCALE + 1, "0");
  const out = `${text.slice(0, -SCALE)}.${text.slice(-SCALE)}`.replace(/\.?0+$/, "");
  return (negative ? "-" : "") + out;
}
const ONE = 10n ** BigInt(SCALE);
const mul = (a, b) => (a * b) / ONE;
const abs = (a) => (a < 0n ? -a : a);
// Wealthfolio divides to 28 places, so 700.4458 ÷ 7 × 7 comes back as 700.44579999999999999999999997.
const TINY = "0.000000000000000000000001";
// |a − b| ≤ tolerance, all as decimal strings.
const near = (a, b, tolerance) => abs(dec(a) - dec(b)) <= dec(tolerance);

function check(required, name, fn) {
  try {
    const evidence = fn();
    return { item: name, required, verdict: required ? "PASS" : "OBSERVED", evidence };
  } catch (error) {
    const verdict = error instanceof assert.AssertionError ? "FAIL" : "ERROR";
    return { item: name, required, verdict: required ? verdict : `OBSERVATION ${verdict}`, evidence: error.message };
  }
}
const required = (name, fn) => check(true, name, fn);
const observation = (name, fn) => check(false, name, fn);

// What getAll should hold as metadata for a row sent with `sent`: the add-on's metadata wrapped
// under its id, and a CREDIT's external flag beside it, or null when there's neither.
function expectedMetadata(sent) {
  const metadata = {};
  if (sent.metadata) metadata.addons = { [ID]: sent.metadata };
  if (sent.activityType === "CREDIT" && sent.isExternal !== undefined) metadata.flow = { is_external: sent.isExternal };
  return Object.keys(metadata).length ? metadata : null;
}

export function checks(seen, stored) {
  const value = (result, label) => {
    assert.ok(result?.ok, `${label} failed: ${result?.error}`);
    return result.value;
  };
  const sent = seen.sent;
  const sentIds = sent.map((r) => r.sourceRecordId);
  const sentRow = (id) => {
    const rows = sent.filter((r) => r.sourceRecordId === id);
    assert.equal(rows.length, 1, `sent rows with record ID ${id}`);
    return rows[0];
  };
  const getAll = () => value(seen.getAll, "activities.getAll");
  const byRecord = (id) => {
    const rows = getAll().filter((r) => r.sourceRecordId === PREFIX + id);
    assert.equal(rows.length, 1, `getAll rows with record ID ${PREFIX}${id}`);
    return rows[0];
  };
  const dbRow = (activity) => {
    const rows = stored.activities.filter((a) => a.id === activity.id);
    assert.equal(rows.length, 1, `database rows for activity ${activity.id}`);
    return rows[0];
  };
  const lotOf = (activity) => {
    const lots = stored.lots.filter((l) => l.open_activity_id === activity.id);
    assert.equal(lots.length, 1, `lots opened by ${activity.sourceRecordId}`);
    return lots[0];
  };
  const disposalsOf = (activity) => {
    const disposals = stored.disposals.filter((d) => d.disposal_activity_id === activity.id);
    assert.ok(disposals.length > 0, `no disposals for ${activity.sourceRecordId}`);
    return disposals;
  };
  const netContribution = (date) => {
    const rows = stored.valuations.filter((v) => v.valuation_date === date);
    assert.equal(rows.length, 1, `valuations on ${date}`);
    return rows[0].net_contribution;
  };
  const holdings = () => value(seen.holdings, "portfolio.getHoldings");
  const security = () => {
    const rows = holdings().filter((h) => h.holdingType === "security");
    assert.equal(rows.length, 1, "security holdings");
    return rows[0];
  };

  return [
    required("1. The amount sent is stored as given and drives lot cost and SELL proceeds, even when it differs from quantity × unit price by less than half a paisa", () => {
      const buy = byRecord("ws1:spike-buy-1"), sell = byRecord("ws1:spike-sell");
      const buySent = sentRow("ws1:spike-buy-1"), sellSent = sentRow("ws1:spike-sell");
      // The rows really do differ from quantity × price, inside half a paisa.
      for (const row of [buySent, sellSent]) {
        const product = mul(dec(row.quantity), dec(row.unitPrice));
        assert.notEqual(product, dec(row.amount), `${row.sourceRecordId}: amount equals quantity × price`);
        assert.ok(abs(product - dec(row.amount)) < dec("0.005"), `${row.sourceRecordId}: not within half a paisa`);
      }
      for (const [got, row] of [[buy, buySent], [sell, sellSent]]) {
        assert.equal(got.amount, row.amount, `getAll amount of ${row.sourceRecordId}`);
        assert.equal(dbRow(got).amount, row.amount, `stored amount of ${row.sourceRecordId}`);
        assert.equal(dbRow(got).needs_review, 0, `${row.sourceRecordId} flagged for review`);
      }
      const lot = lotOf(buy);
      assert.equal(lot.original_quantity, "7");
      assert.ok(near(lot.original_cost_basis, buySent.amount, TINY), `lot cost ${lot.original_cost_basis}, sent ${buySent.amount}`);
      assert.ok(abs(mul(dec(lot.cost_per_unit), dec("7")) - dec(buySent.amount)) <= dec(TINY), `unit cost ${lot.cost_per_unit} × 7 isn't ${buySent.amount}`);
      const disposals = disposalsOf(sell);
      const byLot = Object.fromEntries(disposals.map((d) => [d.lot_id, d]));
      assert.equal(disposals.length, 2, "the SELL's disposals");
      const fromBuy1 = byLot[lot.id];
      assert.ok(fromBuy1, "no disposal from the day-1 lot");
      assert.equal(fromBuy1.quantity, "7");
      assert.equal(dec(fromBuy1.proceeds), dec("769.5408"), "7/9 of 989.4096");
      assert.ok(near(fromBuy1.cost_basis, buySent.amount, TINY), `relieved cost ${fromBuy1.cost_basis}`);
      const other = disposals.find((d) => d !== fromBuy1);
      assert.equal(other.quantity, "2");
      assert.equal(dec(other.proceeds), dec("219.8688"), "2/9 of 989.4096");
      const total = disposals.reduce((sum, d) => sum + dec(d.proceeds), 0n);
      assert.equal(total, dec(sellSent.amount), "proceeds total the SELL's amount");
      return `BUY 7 × 100.0633 (= 700.4431) sent with amount 700.4458: getAll and the database hold 700.4458, not `
        + `flagged for review; its lot's original_cost_basis ${lot.original_cost_basis}, cost_per_unit ${lot.cost_per_unit}. `
        + `SELL 9 × 109.9341 (= 989.4069) sent with 989.4096: disposals ${disposals.map((d) => `${d.quantity} for ${d.proceeds} `
        + `(cost ${d.cost_basis})`).join(", ")}, total ${show(total)}.`;
    }),

    required("2. Same-day activities are ordered by time, not by the order sent", () => {
      const sell = byRecord("ws1:spike-sell");
      const relieved = disposalsOf(sell).map((d) => {
        const lot = stored.lots.find((l) => l.id === d.lot_id);
        assert.ok(lot, `no lot ${d.lot_id}`);
        const opened = getAll().find((a) => a.id === lot.open_activity_id);
        return `${d.quantity} from ${opened.sourceRecordId.slice(PREFIX.length)}`;
      }).sort();
      assert.deepEqual(relieved, ["2 from ws1:spike-buy-300", "7 from ws1:spike-buy-1"]);
      const holding = security();
      assert.equal(holding.quantity, 8);
      assert.equal(holding.costBasis?.local, 1900);
      return `Sent in the order BUY 5@200 (09:00:02), SELL 9 (09:00:03), BUY 5@300 (09:00:01). The SELL relieved `
        + `${relieved.join(" and ")}; the holding is 8 shares with cost basis 1900 (2100 by the order sent).`;
    }),

    required("3. Rounding CREDITs: REFUND and FEE_REFUND, with isExternal false, absent and true", () => {
      // [record ID, subtype, isExternal sent, amount, day, net contribution that day]
      const cases = [
        ["ws1:spike-rounding-refund", "REFUND", false, "0.01", "2026-11-16", "10000"],
        ["ws1:spike-rounding-fee-refund", "FEE_REFUND", false, "0.02", "2026-11-17", "10000"],
        ["ws1:spike-refund-no-flag", "REFUND", undefined, "0.03", "2026-11-18", "10000"],
        ["ws1:spike-fee-refund-no-flag", "FEE_REFUND", undefined, "0.04", "2026-11-19", "10000"],
        ["ws1:spike-refund-external", "REFUND", true, "0.05", "2026-11-20", "10000.05"],
        ["ws1:spike-fee-refund-external", "FEE_REFUND", true, "0.06", "2026-11-21", "10000.11"],
      ];
      const checked = value(seen.checked, "activities.checkImport");
      const lines = [];
      let previous = "10000";
      for (const [id, subtype, external, amount, day, contribution] of cases) {
        const row = sentRow(id);
        assert.deepEqual([row.subtype, row.isExternal, row.amount], [subtype, external, amount], `${id} as sent`);
        const back = checked.find((r) => r.sourceRecordId === id);
        assert.ok(back, `checkImport has no ${id}`);
        assert.deepEqual([back.isValid, back.errors, back.warnings, back.subtype, back.isExternal], [true, null, null, subtype, external], `${id} from checkImport`);
        const got = byRecord(id);
        assert.deepEqual([got.activityType, got.subtype, got.status, got.amount], ["CREDIT", subtype, "POSTED", amount], `${id} from getAll`);
        const rounding = id === "ws1:spike-rounding-refund";
        const description = rounding ? "Cash rounding" : null;
        const comment = rounding ? "+₹0.01 · brings cash to the PMS Bank Book balance for 16/11/2026" : "Control";
        assert.deepEqual([row.description ?? null, back.description ?? null, got.description ?? null, dbRow(got).description ?? null], [description, description, description, description], `${id} description`);
        assert.deepEqual([row.comment, back.comment, got.comment, dbRow(got).notes], [comment, comment, comment, comment], `${id} notes`);
        const metadata = expectedMetadata(row);
        assert.deepEqual(got.metadata, metadata, `${id} getAll metadata`);
        assert.deepEqual(JSON.parse(dbRow(got).metadata ?? "null"), metadata, `${id} stored metadata`);
        assert.equal(dbRow(got).subtype, subtype, `${id} stored subtype`);
        const nc = netContribution(day);
        assert.equal(dec(nc), dec(contribution), `net contribution on ${day}`);
        const change = show(dec(nc) - dec(previous));
        assert.equal(change, external ? amount : "0", `${id} changed net contribution by ${change}`);
        lines.push(`${subtype} isExternal ${external ?? "absent"}: metadata ${JSON.stringify(metadata)}, net contribution +${change}`);
        previous = nc;
      }
      return `checkImport accepted all six and import stored them POSTED with the subtype sent. ${lines.join("; ")}.`;
    }),

    required("4. A FEE drops its symbol", () => {
      const sentFee = sentRow("ws1:spike-stt-with-symbol");
      const back = value(seen.checked, "activities.checkImport").find((r) => r.sourceRecordId === "ws1:spike-stt-with-symbol");
      const fee = byRecord("ws1:spike-stt-with-symbol");
      assert.equal(sentFee.symbol, "SPKA");
      assert.equal(back.symbol, "");
      assert.equal(dbRow(fee).asset_id, null);
      assert.equal(fee.assetId, "");
      assert.equal(fee.assetSymbol, "");
      return `FEE sent with symbol SPKA: checkImport returned symbol ""; stored asset_id NULL; getAll assetId "" and assetSymbol "".`;
    }),

    required("5. Record IDs and metadata at checkImport, import and getAll", () => {
      const checked = value(seen.checked, "activities.checkImport");
      const imported = value(seen.imported, "activities.import");
      for (const [label, rows] of [["checkImport", checked], ["import", imported.activities]]) {
        assert.deepEqual(rows.map((r) => r.sourceRecordId), sentIds, `${label} record IDs`);
        for (const row of rows) {
          assert.deepEqual(row.metadata ?? null, sentRow(row.sourceRecordId).metadata ?? null, `${label} metadata of ${row.sourceRecordId}`);
        }
      }
      const rows = getAll();
      assert.deepEqual(rows.map((r) => r.sourceRecordId).sort(), sentIds.map((id) => PREFIX + id).sort(), "getAll record IDs");
      for (const row of rows) {
        const original = sentRow(row.sourceRecordId.slice(PREFIX.length));
        assert.deepEqual(row.metadata, expectedMetadata(original), `getAll metadata of ${row.sourceRecordId}`);
        assert.equal(dbRow(row).source_record_id, row.sourceRecordId);
      }
      // A CREDIT sent with add-on metadata and isExternal: both kept, "flow" beside "addons", in
      // getAll and in the database.
      const both = sent.filter((r) => r.activityType === "CREDIT" && r.metadata && r.isExternal !== undefined);
      assert.ok(both.length > 0, "no CREDIT sent with both add-on metadata and isExternal");
      for (const row of both) {
        const got = byRecord(row.sourceRecordId);
        for (const [label, metadata] of [["getAll", got.metadata], ["database", JSON.parse(dbRow(got).metadata ?? "null")]]) {
          assert.deepEqual(Object.keys(metadata ?? {}).sort(), ["addons", "flow"], `${label} metadata keys of ${row.sourceRecordId}`);
          assert.deepEqual(metadata.flow, { is_external: row.isExternal }, `${label} flow of ${row.sourceRecordId}`);
          assert.deepEqual(metadata.addons, { [ID]: row.metadata }, `${label} addons of ${row.sourceRecordId}`);
        }
      }
      const persisted = imported.persistedRows.map((p) => p.activityId).sort();
      assert.deepEqual(persisted, rows.map((r) => r.id).sort(), "import's persistedRows are getAll's activities");
      const buy = byRecord("ws1:spike-buy-1");
      return `checkImport and import return the ${sentIds.length} record IDs as sent (e.g. ws1:spike-buy-1) with the add-on's `
        + `metadata unwrapped; getAll returns each as ${PREFIX}<id>, e.g. ${buy.sourceRecordId}, with metadata `
        + `${JSON.stringify(buy.metadata)}; the CREDIT sent with both is stored as ${JSON.stringify(byRecord(both[0].sourceRecordId).metadata)}, `
        + `"flow" beside "addons"; rows with neither have metadata null. `
        + `import's persistedRows name exactly getAll's ${rows.length} activities.`;
    }),

    required("6. onUpdateComplete fires after an import that inserts rows", () => {
      const before = seen.eventsBeforeImport;
      assert.ok(before.some((e) => e.name === "complete"), "account creation's recalculation didn't settle before the import");
      assert.ok(before.every((e) => e.at < seen.importedAt));
      const imported = value(seen.imported, "activities.import");
      assert.equal(imported.summary.success, true);
      assert.equal(imported.summary.imported, sent.length);
      assert.equal(imported.persistedRows.length, sent.length);
      assert.equal(stored.activities.length, sent.length, "stored activities");
      const after = seen.eventsAfterImport;
      const complete = after.filter((e) => e.name === "complete");
      assert.ok(complete.length > 0, "no complete event after the import");
      assert.ok(complete[0].at >= seen.importedAt);
      assert.deepEqual(after.filter((e) => e.name === "error"), []);
      return `Account creation's own complete event came at ${before.map((e) => `${e.at} ms`).join(", ")}, before the import. `
        + `import (called at ${seen.importedAt} ms, returned at ${seen.importReturnedAt} ms) reported success with `
        + `${imported.summary.imported} rows imported and ${imported.persistedRows.length} persisted; then ${complete.length} complete `
        + `event(s) at ${complete.map((e) => `${e.at} ms`).join(", ")}, payload ${JSON.stringify(complete[0].payload)}; no error events.`;
    }),

    required("6b. A duplicate-only import succeeds with nothing imported", () => {
      const recheck = value(seen.recheck, "the second checkImport");
      assert.deepEqual(recheck.map((r) => r.sourceRecordId), sentIds);
      for (const row of recheck) {
        assert.deepEqual(row.warnings, { _duplicate: ["Duplicate activity already exists"] }, row.sourceRecordId);
        assert.equal(row.duplicateOfId, byRecord(row.sourceRecordId).id, row.sourceRecordId);
      }
      const reimport = value(seen.reimport, "the duplicate-only import");
      assert.deepEqual(reimport.summary, {
        total: sent.length, imported: 0, skipped: sent.length, duplicates: sent.length, assetsCreated: 0, success: true, errorMessage: null,
      });
      assert.deepEqual(reimport.persistedRows, []);
      assert.equal(stored.activities.length, sent.length, "stored activities");
      return `A second checkImport flags all ${recheck.length} rows with warnings._duplicate and duplicateOfId = the stored `
        + `activity. import of those rows resolves with summary ${JSON.stringify(reimport.summary)} and no persisted rows.`;
    }),

    required("7. An empty import resolves with success: false and stores nothing", () => {
      const result = value(seen.emptyImport, "import([])");
      assert.equal(result.summary.success, false);
      assert.equal(result.summary.imported, 0);
      assert.deepEqual(result.persistedRows, []);
      // The same activities, by ID, before and after; and they're the imported ones.
      const sorted = (ids) => [...ids].sort();
      const before = value(seen.idsBeforeEmpty, "getAll before the empty import");
      const after = value(seen.idsAfterEmpty, "getAll after the empty import");
      assert.deepEqual(sorted(after), sorted(before), "activity IDs before and after the empty import");
      assert.deepEqual(sorted(before), sorted(getAll().map((r) => r.id)), "activity IDs before the empty import");
      assert.deepEqual(sorted(stored.activities.map((a) => a.id)), sorted(after), "stored activity IDs");
      assert.equal(after.length, sent.length);
      return `import([]) resolved (didn't throw) with summary ${JSON.stringify(result.summary)} and no persisted rows; `
        + `the account has the same ${after.length} activity IDs before and after it.`;
    }),

    required("8. Default meta.accounting is FIFO, generic, account-scoped", () => {
      const meta = JSON.parse(value(seen.created, "accounts.create").meta);
      const a = meta.accounting;
      assert.deepEqual([a.costBasisMethod, a.costBasisProfile, a.poolingScope, a.lotSelectionStrategy], ["FIFO", "GENERIC", "ACCOUNT", null]);
      assert.deepEqual(JSON.parse(stored.account[0].meta).accounting, a);
      assert.ok(stored.lots.length > 0 && stored.disposals.length > 0, "no lots or disposals stored");
      assert.ok(stored.lots.every((l) => l.cost_basis_method === "FIFO"));
      assert.ok(stored.disposals.every((d) => d.cost_basis_method === "FIFO"));
      return `accounts.create returned and stored meta ${JSON.stringify(meta)}. All ${stored.lots.length} lots and `
        + `${stored.disposals.length} disposals are FIFO.`;
    }),

    required("9. The accounts.create payload", () => {
      const created = value(seen.created, "accounts.create");
      for (const [key, sentValue] of Object.entries(seen.createPayload)) assert.equal(created[key], sentValue, key);
      assert.match(created.id, /^[0-9a-f-]{36}$/);
      return `Sent ${JSON.stringify(seen.createPayload)}; returned id ${created.id} with the same fields.`;
    }),

    required("10. The SDK names of every permission in spec §12, and the guard", () => {
      const calls = {
        "settings.get": seen.settings, "accounts.create": seen.created, "accounts.getAll": seen.accountsAfterCreate,
        "activities.checkImport": seen.checked, "activities.import": seen.imported, "activities.getAll": seen.getAll,
        "portfolio.getHoldings": seen.holdings, "assets.getProfile": seen.profiles?.[0], "market.searchTicker": seen.searchTicker,
      };
      for (const [name, result] of Object.entries(calls)) assert.ok(result?.ok, `${name}: ${result?.error}`);
      assert.ok(seen.eventsAfterImport.length > 0, "no events reached the add-on");
      for (const [name, result] of [["activities.create", seen.undeclared], ["portfolio.getHolding", seen.undeclaredGetHolding]]) {
        assert.equal(result.ok, false, `${name} wasn't refused`);
        assert.equal(result.error, `Error: Addon '${ID}' is not allowed to call ${name}`);
      }
      return `Installed with the real manifest.json; all ${Object.keys(calls).length} declared calls and both event `
        + `subscriptions worked. The undeclared activities.create and portfolio.getHolding were refused: "${seen.undeclared.error}".`;
    }),

    required("11. Holdings: cash, quantity and cost basis after the import", () => {
      // Cash from the rows as sent: deposits and credits in, buys and fees out, sales in.
      const sign = { DEPOSIT: 1n, CREDIT: 1n, SELL: 1n, BUY: -1n, FEE: -1n };
      const cash = sent.reduce((sum, r) => sum + sign[r.activityType] * dec(r.amount), 0n);
      assert.equal(show(cash), "7788.1738");
      const cashRows = holdings().filter((h) => h.holdingType === "cash");
      assert.equal(cashRows.length, 1, "cash holdings");
      assert.ok(Math.abs(cashRows[0].quantity - 7788.1738) < 1e-9, `cash quantity ${cashRows[0].quantity}`);
      assert.ok(Math.abs(cashRows[0].marketValue.local - 7788.1738) < 1e-9, `cash value ${cashRows[0].marketValue.local}`);
      assert.equal(holdings().length, 2, "one cash and one security holding");
      assert.equal(security().lots, null, "getHoldings returned lots");
      return `getHoldings: cash ${cashRows[0].quantity} (10,000 − 700.4458 − 0.7 − 0.3 + 0.01 − 1,000 + 989.4096 − 1,500 + 0.02 `
        + `+ 0.03 + 0.04 + 0.05 + 0.06 = 7,788.1738), and the security's quantity and cost basis (item 2). Its lots are null.`;
    }),

    required("12. Open lots and disposals as an add-on could read them", () => {
      // The host's single-holding read (portfolio.getHolding in the SDK), fetched from the server.
      const holding = stored.holding;
      assert.ok(holding && !holding.error, `GET /holdings/item failed: ${holding?.error}`);
      const open = stored.lots.filter((l) => l.is_closed === 0);
      assert.ok(open.length > 0, "no open lots stored");
      const fromHost = (holding.lots ?? []).map((l) => `${l.sourceActivityId} ${l.quantity} ${l.costBasis}`).sort();
      const fromDb = open.map((l) => `${l.open_activity_id} ${Number(l.remaining_quantity)} ${Number(l.remaining_cost_basis)}`).sort();
      assert.deepEqual(fromHost, fromDb, "getHolding's lots are the stored open lots");
      assert.doesNotMatch(JSON.stringify(holding), /disposal|proceeds/i, "getHolding carries disposal data");
      return `getHolding (undeclared, so read from the server here) returns the ${fromHost.length} open lots, matching the `
        + `database (activity, remaining quantity, remaining cost): ${fromHost.join("; ")}. It carries no disposals or `
        + `closed lots; the SDK has no call that reads them.`;
    }),

    required("13. Ticker search returns the existing listing's canonical fields", () => {
      const results = value(seen.searchTicker, "market.searchTicker");
      const local = results.filter((r) => r.isExisting);
      assert.equal(local.length, 1, "existing listings found");
      const assetId = dbRow(byRecord("ws1:spike-buy-1")).asset_id;
      const { canonicalSymbol, canonicalExchangeMic, exchangeMic, currency, quoteMode, existingAssetId } = local[0];
      assert.deepEqual({ canonicalSymbol, canonicalExchangeMic, exchangeMic, currency, quoteMode, existingAssetId },
        { canonicalSymbol: "SPKA", canonicalExchangeMic: "XNSE", exchangeMic: "XNSE", currency: "INR", quoteMode: "MANUAL", existingAssetId: assetId });
      return `searchTicker("SPIKE EXAMPLE") returned the manual asset with canonicalSymbol SPKA, canonicalExchangeMic XNSE, `
        + `currency INR and existingAssetId = the BUY's asset (symbol "${local[0].symbol}").`;
    }),

    required("14. Dates and decimals: the unset timezone, UTC dates, numbers from checkImport, exact strings imported", () => {
      assert.equal(stored.freshSettings.timezone, "");
      const buy = byRecord("ws1:spike-buy-1");
      assert.equal(buy.date, "2026-11-16T03:30:01+00:00");
      assert.equal(dbRow(buy).activity_date, "2026-11-16T03:30:01+00:00");
      const back = value(seen.checked, "activities.checkImport").find((r) => r.sourceRecordId === "ws1:spike-buy-1");
      assert.deepEqual([back.quantity, back.unitPrice, back.amount], [7, 100.0633, 700.4458]);
      assert.equal(typeof buy.amount, "string");
      // What the add-on passed to import: checkImport's rows with its own decimal strings restored by
      // record ID.
      const payload = value(seen.importPayload, "the import payload");
      assert.deepEqual(payload.map((r) => r.sourceRecordId), sentIds, "import payload record IDs");
      let fields = 0;
      for (const row of payload) {
        const original = sentRow(row.sourceRecordId);
        for (const field of ["quantity", "unitPrice", "amount", "fee", "tax"]) {
          if (original[field] === undefined) continue;
          assert.equal(typeof row[field], "string", `${row.sourceRecordId} ${field} imported as ${typeof row[field]}`);
          assert.equal(row[field], original[field], `${row.sourceRecordId} ${field}`);
          fields++;
        }
      }
      const payloadBuy = payload.find((r) => r.sourceRecordId === "ws1:spike-buy-1");
      return `A fresh install's timezone setting is "". Sent 2026-11-16T09:00:01+05:30; getAll and the database give `
        + `2026-11-16T03:30:01+00:00. checkImport returns decimals as JSON numbers (700.4458); getAll as strings. `
        + `The import payload carried all ${fields} decimal fields as the exact strings sent (e.g. amount ${JSON.stringify(payloadBuy.amount)}).`;
    }),

    observation("Events after the duplicate-only import", () =>
      `${seen.eventsAfterReimport.length} event(s) in the 5 s after it: ${JSON.stringify(seen.eventsAfterReimport)}.`),

    observation("Host image", () =>
      `${stored.image.reference}: version ${stored.image.version}, revision ${stored.image.revision}; /app/info version ${stored.appInfo.version}.`),
  ];
}

// The run's outcome: it passes only when every required check is PASS. Observations don't count.
export function summarize(results) {
  const requiredResults = results.filter((r) => r.required);
  const notPassed = requiredResults.filter((r) => r.verdict !== "PASS");
  return {
    ok: requiredResults.length > 0 && notPassed.length === 0,
    line: `${requiredResults.length - notPassed.length} of ${requiredResults.length} required checks passed`
      + `${notPassed.length ? ` (not passed: ${notPassed.map((r) => r.item.split(" ")[0]).join(", ")})` : ""}; `
      + `${results.length - requiredResults.length} observations.`,
  };
}
