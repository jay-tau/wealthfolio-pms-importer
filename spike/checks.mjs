// The spike's verdicts: what the spike add-on saw (`seen`, spike/addon.tsx) and what Wealthfolio
// stored (`stored`, read from its database), against what the spec assumes. Each item is PASS when
// Wealthfolio behaves as the spec says, DIFFERS when it doesn't (the difference goes into
// docs/spike-results.md), and ERROR when the spike couldn't tell.

const ID = "pms-importer";

// Exact decimals as scaled BigInts, so 700.4431 compares as written.
const SCALE = 12;
function dec(value) {
  const [whole, fraction = ""] = String(value).split(".");
  const negative = whole.startsWith("-");
  const digits = BigInt(whole.replace("-", "") + fraction.padEnd(SCALE, "0").slice(0, SCALE));
  return negative ? -digits : digits;
}
const show = (scaled) => {
  const negative = scaled < 0n;
  const text = (negative ? -scaled : scaled).toString().padStart(SCALE + 1, "0");
  const out = `${text.slice(0, -SCALE)}.${text.slice(-SCALE)}`.replace(/\.?0+$/, "");
  return (negative ? "-" : "") + out;
};

function item(name, fn) {
  try {
    const { pass, evidence } = fn();
    return { item: name, verdict: pass ? "PASS" : "DIFFERS", evidence };
  } catch (error) {
    return { item: name, verdict: "ERROR", evidence: error.message };
  }
}

export function checks(seen, stored) {
  const getAll = seen.getAll?.value ?? [];
  const byRecord = (id) => {
    const row = getAll.find((r) => r.sourceRecordId === `addon:${ID}:${id}`);
    if (!row) throw new Error(`getAll has no row with record ID ${id}`);
    return row;
  };
  const dbRow = (activity) => stored.activities.find((a) => a.id === activity.id);
  const lotOf = (activity) => stored.lots.find((l) => l.open_activity_id === activity.id);
  const valuation = (date) => {
    const row = stored.valuations.find((v) => v.valuation_date === date);
    if (!row) throw new Error(`no valuation on ${date}`);
    return row;
  };

  return [
    item("1. An unrounded amount is stored as given; lot unit cost = amount ÷ qty; SELL proceeds = amount", () => {
      const buy = byRecord("ws1:spike-buy-1");
      const sell = byRecord("ws1:spike-sell");
      const lot = lotOf(buy);
      const disposals = stored.disposals.filter((d) => d.disposal_activity_id === sell.id);
      const proceeds = disposals.reduce((sum, d) => sum + dec(d.proceeds), 0n);
      const prorated = disposals.every((d) => dec(d.proceeds) * 9n === dec(sell.amount) * dec(d.quantity) / 10n ** BigInt(SCALE));
      const pass = buy.amount === "700.4431" && dbRow(buy).amount === "700.4431"
        && dec(lot.cost_per_unit) === dec("100.0633") && dec(lot.original_cost_basis) === dec("700.4431")
        && sell.amount === "989.4069" && proceeds === dec("989.4069") && prorated;
      return {
        pass,
        evidence: `BUY 7 sent with amount 700.4431: getAll amount ${buy.amount}, database ${dbRow(buy).amount}; its lot `
          + `cost_per_unit ${lot.cost_per_unit}, original_cost_basis ${lot.original_cost_basis}. SELL 9 with amount `
          + `989.4069: disposals ${disposals.map((d) => `${d.quantity} for ${d.proceeds}`).join(", ")}, total ${show(proceeds)}.`,
      };
    }),

    item("2. Same-day activities are ordered by time, not by the order sent", () => {
      const sell = byRecord("ws1:spike-sell");
      const relieved = stored.disposals.filter((d) => d.disposal_activity_id === sell.id).map((d) => {
        const lot = stored.lots.find((l) => l.id === d.lot_id);
        const opened = getAll.find((a) => a.id === lot.open_activity_id);
        return `${d.quantity} from ${opened.sourceRecordId.split(":").at(-1)}`;
      }).sort();
      const expected = ["2 from spike-buy-300", "7 from spike-buy-1"];
      const security = (seen.holdings?.value ?? []).find((h) => h.holdingType === "security");
      const pass = JSON.stringify(relieved) === JSON.stringify(expected) && security?.costBasis?.local === 1900;
      return {
        pass,
        evidence: `Sent in the order BUY 5@200 (09:00:02), SELL 9 (09:00:03), BUY 5@300 (09:00:01). The SELL relieved `
          + `${relieved.join(" and ")}; holding cost basis ${security?.costBasis?.local} (1900 by time, 2100 by order sent).`,
      };
    }),

    item("3. Rounding CREDIT: which subtype is accepted and internal", () => {
      const rows = ["ws1:spike-rounding-refund", "ws1:spike-rounding-fee-refund", "ws1:spike-refund-no-flag", "ws1:spike-fee-refund-no-flag", "ws1:spike-refund-external", "ws1:spike-fee-refund-external"].map(byRecord);
      const checked = (seen.checked?.value ?? []).filter((r) => r.activityType === "CREDIT");
      const accepted = checked.length === 6 && checked.every((r) => r.isValid && !r.errors) && rows.every((r) => r.status === "POSTED");
      const nc = (date) => dec(valuation(date).net_contribution);
      const flagged = [nc("2026-11-16") === dec("10000"), nc("2026-11-17") === nc("2026-11-16")];
      const refundNoFlag = show(nc("2026-11-18") - nc("2026-11-17"));
      const feeRefundNoFlag = show(nc("2026-11-19") - nc("2026-11-18"));
      const refundExternal = show(nc("2026-11-20") - nc("2026-11-19"));
      const feeRefundExternal = show(nc("2026-11-21") - nc("2026-11-20"));
      return {
        pass: accepted && flagged.every(Boolean) && refundNoFlag === "0" && refundExternal === "0.05",
        evidence: `checkImport accepted all 6 CREDITs (both subtypes) and import stored them POSTED: ${accepted}. With isExternal false, `
          + `metadata ${JSON.stringify(rows[0].metadata)}; net contribution stayed 10000 on both days: ${flagged.every(Boolean)}. `
          + `Without isExternal: REFUND changed net contribution by ${refundNoFlag}, FEE_REFUND by ${feeRefundNoFlag} `
          + `(stored metadata ${JSON.stringify(rows[2].metadata)} and ${JSON.stringify(rows[3].metadata)}). Controls with `
          + `isExternal true: REFUND 0.05 changed it by ${refundExternal}, FEE_REFUND 0.06 by ${feeRefundExternal}.`,
      };
    }),

    item("4. FEE drops its symbol", () => {
      const sent = seen.sent.find((r) => r.sourceRecordId === "ws1:spike-stt-with-symbol");
      const checked = seen.checked.value.find((r) => r.sourceRecordId === "ws1:spike-stt-with-symbol");
      const fee = byRecord("ws1:spike-stt-with-symbol");
      const pass = sent.symbol === "SPKA" && checked.symbol === "" && dbRow(fee).asset_id === null && !fee.assetSymbol;
      return {
        pass,
        evidence: `FEE sent with symbol ${sent.symbol}: checkImport returned symbol "${checked.symbol}"; database asset_id `
          + `${dbRow(fee).asset_id}; getAll assetId ${JSON.stringify(fee.assetId)}, assetSymbol ${JSON.stringify(fee.assetSymbol)}.`,
      };
    }),

    item("5. getAll returns prefixed record IDs and wrapped add-on metadata", () => {
      const buy = byRecord("ws1:spike-buy-1");
      const sent = seen.sent.find((r) => r.sourceRecordId === "ws1:spike-buy-1");
      const prefixed = getAll.every((r) => r.sourceRecordId.startsWith(`addon:${ID}:ws1:`));
      const wrapped = JSON.stringify(buy.metadata) === JSON.stringify({ addons: { [ID]: sent.metadata } });
      const importRow = seen.imported.value.activities.find((r) => r.sourceRecordId === "ws1:spike-buy-1");
      return {
        pass: prefixed && wrapped && getAll.length === seen.sent.length,
        evidence: `${getAll.length} rows, all IDs prefixed "addon:${ID}:": ${prefixed}, e.g. ${buy.sourceRecordId}. BUY metadata `
          + `${JSON.stringify(buy.metadata)}. (checkImport and import return rows unprefixed and unwrapped: `
          + `${importRow?.sourceRecordId}, ${JSON.stringify(importRow?.metadata)}.)`,
      };
    }),

    item("6. events.portfolio.onUpdateComplete fires after an import that inserts rows", () => {
      const after = seen.eventsAfterImport ?? [];
      const complete = after.filter((e) => e.name === "complete");
      const errors = after.filter((e) => e.name === "error");
      return {
        pass: complete.length > 0 && errors.length === 0,
        evidence: `Before importing (account created, then 5 s): ${seen.eventsBeforeImport.length} events. Import called at `
          + `${seen.importedAt} ms, returned at ${seen.importReturnedAt} ms; then ${complete.length} complete event(s) at `
          + `${complete.map((e) => `${e.at} ms`).join(", ")}, payload ${JSON.stringify(complete[0]?.payload)}; ${errors.length} error events. `
          + `A re-import that inserted ${seen.reimport?.value?.persistedRows?.length} rows was followed by `
          + `${seen.eventsAfterReimport.length} events in 5 s. getHoldings gives no lots (lots: `
          + `${JSON.stringify((seen.holdings?.value ?? []).find((h) => h.holdingType === "security")?.lots)}).`,
      };
    }),

    item("7. An empty import fails", () => {
      const result = seen.emptyImport;
      return {
        pass: result.ok ? result.value.summary.success === false : true,
        evidence: result.ok
          ? `import([]) resolved (didn't throw) with summary ${JSON.stringify(result.value.summary)}.`
          : `import([]) threw: ${result.error}.`,
      };
    }),

    item("8. Default meta.accounting is FIFO, generic, account-scoped", () => {
      const meta = JSON.parse(seen.created.value.meta ?? "null");
      const a = meta?.accounting;
      const fifo = a?.costBasisMethod === "FIFO" && a?.costBasisProfile === "GENERIC" && a?.poolingScope === "ACCOUNT" && a?.lotSelectionStrategy === null;
      const lots = stored.lots.every((l) => l.cost_basis_method === "FIFO") && stored.disposals.every((d) => d.cost_basis_method === "FIFO");
      return {
        pass: fifo && lots,
        evidence: `accounts.create returned meta ${seen.created.value.meta}; the database's meta ${stored.account[0]?.meta}. `
          + `Every lot and disposal FIFO: ${lots}.`,
      };
    }),

    item("9. The accounts.create payload", () => {
      const sent = seen.createPayload;
      const got = seen.created.value;
      const same = Object.entries(sent).every(([k, v]) => got[k] === v);
      return { pass: seen.created.ok && same, evidence: `Sent ${JSON.stringify(sent)}; returned id ${got.id} with the same fields: ${same}.` };
    }),

    item("10. The SDK names of every permission in spec §12", () => {
      const calls = {
        "settings.get": seen.settings, "accounts.create": seen.created, "accounts.getAll": seen.accountsAfterCreate,
        "activities.checkImport": seen.checked, "activities.import": seen.imported, "activities.getAll": seen.getAll,
        "portfolio.getHoldings": seen.holdings, "assets.getProfile": seen.profiles?.[0], "market.searchTicker": seen.searchTicker,
      };
      const failed = Object.entries(calls).filter(([, r]) => !r?.ok).map(([k, r]) => `${k}: ${r?.error}`);
      const denied = !seen.undeclared.ok && /not allowed/.test(seen.undeclared.error);
      return {
        pass: failed.length === 0 && denied && (seen.eventsAfterImport ?? []).length > 0,
        evidence: `Installed with the real manifest.json; ${Object.keys(calls).length} declared calls and both event `
          + `subscriptions worked${failed.length ? `, except ${failed.join("; ")}` : ""}. The undeclared activities.create `
          + `was refused: ${seen.undeclared.error ?? "not refused"}.`,
      };
    }),

    item("Extra: Wealthfolio's timezone when unset, and how dates come back", () => {
      const buy = byRecord("ws1:spike-buy-1");
      return {
        pass: true,
        evidence: `A fresh install's timezone setting is ${JSON.stringify(stored.freshSettings.timezone)}. Sent `
          + `2026-11-16T09:00:01+05:30; getAll date ${buy.date}; database ${dbRow(buy).activity_date}.`,
      };
    }),

    item("Extra: what checkImport returns", () => {
      const buy = seen.checked.value.find((r) => r.sourceRecordId === "ws1:spike-buy-1");
      const dup = (seen.recheck?.value ?? []).find((r) => r.sourceRecordId === "ws1:spike-buy-1");
      return {
        pass: true,
        evidence: `Decimals come back as JSON numbers (amount ${JSON.stringify(buy.amount)}, unitPrice ${JSON.stringify(buy.unitPrice)}), `
          + `not strings; sending them on to import stored them exactly (item 1). A second checkImport of the same rows `
          + `flags each one: warnings ${JSON.stringify(dup?.warnings)}, duplicateOfId set: ${Boolean(dup?.duplicateOfId)}; `
          + `import then stores ${seen.reimport?.value?.persistedRows?.length} rows, summary ${JSON.stringify(seen.reimport?.value?.summary)}.`,
      };
    }),
  ];
}
