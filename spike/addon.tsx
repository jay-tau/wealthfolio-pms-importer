// The step-1 spike: an add-on, packaged with the real manifest.json (so with exactly the permissions
// of spec §12), that calls Wealthfolio through the SDK and prints what it saw as JSON in
// <pre id="spike-result">. spike/run.mjs installs it in a throwaway Wealthfolio, reads the JSON
// and the database, and checks both. Every value here is made up.
import type { AddonContext, AddonEnableFunction, ActivityImport } from '@wealthfolio/addon-sdk';
import { useEffect, useState } from 'react';

let addonCtx: AddonContext | undefined;
let started = false;

type Log = Record<string, unknown>;

// Wealthfolio's error, as text, whatever shape it comes in.
const message = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : typeof error === 'string' ? error : JSON.stringify(error);

async function attempt<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A made-up listing, priced by hand so Wealthfolio fetches no quotes for it.
const LISTING = {
  symbol: 'SPKA',
  exchangeMic: 'XNSE',
  quoteCcy: 'INR',
  instrumentType: 'EQUITY',
  quoteMode: 'MANUAL',
  symbolName: 'SPIKE EXAMPLE LTD',
};

// Times on a date in Asia/Kolkata, as the add-on will send them: seconds after 09:00.
const at = (date: string, seconds: number) =>
  `${date}T09:00:${String(seconds).padStart(2, '0')}+05:30`;

function rows(accountId: string): ActivityImport[] {
  const base = { accountId, currency: 'INR', fee: '0', tax: '0', isDraft: false, isValid: true };
  const cash = { symbol: '' };
  return [
    // Day 1: a deposit; a buy whose amount, 700.4458, is 0.0027 over 7 × 100.0633 = 700.4431 (inside
    // Wealthfolio's half-paisa tolerance), to see that the amount sent, not quantity × price, is
    // stored and costs the lot; its STT as a FEE sent with the security's symbol (to see whether
    // Wealthfolio keeps it), a FEE sent without one, and a rounding CREDIT with subtype REFUND and
    // add-on metadata.
    { ...base, ...cash, activityType: 'DEPOSIT', date: at('2026-11-16', 0), amount: '10000', comment: 'spike deposit', sourceRecordId: 'ws1:spike-deposit' },
    {
      ...base, ...LISTING, activityType: 'BUY', date: at('2026-11-16', 1), quantity: '7', unitPrice: '100.0633',
      amount: '700.4458', comment: 'spike buy 1', sourceRecordId: 'ws1:spike-buy-1',
      metadata: { settlementDate: '2026-11-17', stt: '0.7', settlementAmount: '-701.1458', nameHash: 'made-up' },
    },
    { ...base, activityType: 'FEE', symbol: LISTING.symbol, date: at('2026-11-16', 2), amount: '0.7', comment: 'STT', sourceRecordId: 'ws1:spike-stt-with-symbol' },
    { ...base, ...cash, activityType: 'FEE', date: at('2026-11-16', 3), amount: '0.3', comment: 'STT', sourceRecordId: 'ws1:spike-stt-no-symbol' },
    // This CREDIT also carries add-on metadata, to see where its flow flag goes beside it.
    {
      ...base, ...cash, activityType: 'CREDIT', subtype: 'REFUND', isExternal: false, date: at('2026-11-16', 4), amount: '0.01',
      description: 'Cash rounding', comment: '+₹0.01 · brings cash to the PMS Bank Book balance for 16/11/2026',
      sourceRecordId: 'ws1:spike-rounding-refund', metadata: { roundingDate: '2026-11-16' },
    },
    // Day 2: same-day order. Sent in the order 09:00:02, 09:00:03, 09:00:01; by time, the sale
    // relieves the day-1 lot, then 2 shares of the 300 lot (09:00:01), not the 200 lot. The sale's
    // amount, 989.4096, is 0.0027 over 9 × 109.9341 = 989.4069, so cash ends where exact amounts
    // would leave it.
    { ...base, ...LISTING, activityType: 'BUY', date: at('2026-11-17', 2), quantity: '5', unitPrice: '200', amount: '1000', comment: 'spike buy 200', sourceRecordId: 'ws1:spike-buy-200' },
    { ...base, ...LISTING, activityType: 'SELL', date: at('2026-11-17', 3), quantity: '9', unitPrice: '109.9341', amount: '989.4096', comment: 'spike sell', sourceRecordId: 'ws1:spike-sell' },
    { ...base, ...LISTING, activityType: 'BUY', date: at('2026-11-17', 1), quantity: '5', unitPrice: '300', amount: '1500', comment: 'spike buy 300', sourceRecordId: 'ws1:spike-buy-300' },
    // Day 2: a control CREDIT with subtype FEE_REFUND.
    { ...base, ...cash, activityType: 'CREDIT', subtype: 'FEE_REFUND', isExternal: false, date: at('2026-11-17', 4), amount: '0.02', comment: 'Control', sourceRecordId: 'ws1:spike-rounding-fee-refund' },
    // Days 3 and 4: the same two subtypes without isExternal, to see how Wealthfolio classifies each
    // by itself.
    { ...base, ...cash, activityType: 'CREDIT', subtype: 'REFUND', date: at('2026-11-18', 0), amount: '0.03', comment: 'Control', sourceRecordId: 'ws1:spike-refund-no-flag' },
    { ...base, ...cash, activityType: 'CREDIT', subtype: 'FEE_REFUND', date: at('2026-11-19', 0), amount: '0.04', comment: 'Control', sourceRecordId: 'ws1:spike-fee-refund-no-flag' },
    // Days 5 and 6: controls, with isExternal true, to show net contribution sees an external CREDIT.
    { ...base, ...cash, activityType: 'CREDIT', subtype: 'REFUND', isExternal: true, date: at('2026-11-20', 0), amount: '0.05', comment: 'Control', sourceRecordId: 'ws1:spike-refund-external' },
    { ...base, ...cash, activityType: 'CREDIT', subtype: 'FEE_REFUND', isExternal: true, date: at('2026-11-21', 0), amount: '0.06', comment: 'Control', sourceRecordId: 'ws1:spike-fee-refund-external' },
  ] as ActivityImport[];
}

// The decimal fields spec §4.1 sends as strings.
const DECIMALS = ['quantity', 'unitPrice', 'amount', 'fee', 'tax'] as const;

// What the add-on imports (spec §4.1): the rows checkImport returned, with the add-on's own exact
// decimal strings put back by record ID, since checkImport returns them as JS numbers.
function restoreDecimals(checked: ActivityImport[], sent: ActivityImport[]): ActivityImport[] {
  const byId = new Map(sent.map((row) => [row.sourceRecordId, row]));
  if (byId.size !== sent.length) throw new Error('record IDs sent twice');
  if (checked.length !== sent.length) throw new Error(`checkImport returned ${checked.length} rows for ${sent.length}`);
  const seen = new Set<string>();
  return checked.map((row) => {
    const original = row.sourceRecordId === undefined ? undefined : byId.get(row.sourceRecordId);
    if (!original || seen.has(row.sourceRecordId!)) throw new Error(`checkImport returned an unexpected record ID ${row.sourceRecordId}`);
    seen.add(row.sourceRecordId!);
    const restored: Record<string, unknown> = { ...row };
    for (const field of DECIMALS) if (original[field] !== undefined) restored[field] = original[field];
    return restored as unknown as ActivityImport;
  });
}

const activityIds = (rows: { id: string }[]) => rows.map((row) => row.id).sort();

async function probe(ctx: AddonContext): Promise<Log> {
  const api = ctx.api;
  const log: Log = {};

  log.settings = await attempt(() => api.settings.get());

  // Events, subscribed before anything changes (spec §6 subscribes before importing).
  const events: { name: string; at: number; payload: unknown }[] = [];
  const started = Date.now();
  const unlisten = await Promise.all([
    api.events.portfolio.onUpdateComplete((event) => events.push({ name: 'complete', at: Date.now() - started, payload: event })),
    api.events.portfolio.onUpdateError((event) => events.push({ name: 'error', at: Date.now() - started, payload: event })),
  ]);

  // The account the spec's first-run screen creates (spec §8 step 2).
  const payload = {
    name: 'PMS', accountType: 'SECURITIES', currency: 'INR', trackingMode: 'TRANSACTIONS',
    isDefault: false, isActive: true, isArchived: false,
  };
  log.createPayload = payload;
  const created = await attempt(() => api.accounts.create(payload));
  log.created = created;
  if (!created.ok) return log;
  const accountId = created.value.id;
  log.accountsAfterCreate = await attempt(() => api.accounts.getAll());
  // Creating the account starts a recalculation. Wait for its event, then a quiet second, so the
  // events after the import are the import's own.
  for (let i = 0; i < 60 && events.length === 0; i++) await sleep(500);
  await sleep(1000);
  log.eventsBeforeImport = [...events];

  const sent = rows(accountId);
  log.sent = sent;
  const checked = await attempt(() => api.activities.checkImport(sent));
  log.checked = checked;
  const importPayload = await attempt(async () => {
    if (!checked.ok) throw new Error(`checkImport failed: ${checked.error}`);
    return restoreDecimals(checked.value, sent);
  });
  // A copy of exactly what's passed to import.
  log.importPayload = importPayload.ok ? { ok: true, value: JSON.parse(JSON.stringify(importPayload.value)) } : importPayload;
  const importedAt = Date.now() - started;
  log.importedAt = importedAt;
  log.imported = importPayload.ok
    ? await attempt(() => api.activities.import(importPayload.value))
    : { ok: false, error: 'not imported: no payload' };
  log.importReturnedAt = Date.now() - started;

  // Wait for the recalculation to finish.
  for (let i = 0; i < 120 && !events.some((e) => e.at >= importedAt); i++) await sleep(500);
  await sleep(2000);
  log.eventsAfterImport = events.filter((e) => e.at >= importedAt);

  log.getAll = await attempt(() => api.activities.getAll(accountId));
  const holdings = await attempt(() => api.portfolio.getHoldings(accountId));
  log.holdings = holdings;
  const assetIds = holdings.ok
    ? [...new Set(holdings.value.filter((h) => h.holdingType === 'security').map((h) => h.instrument?.id).filter(Boolean))]
    : [];
  log.profiles = await Promise.all(assetIds.map((id) => attempt(() => api.assets.getProfile(id as string))));

  // The same rows again: a duplicate-only import, by record ID.
  const reimportFrom = events.length;
  log.reimportAt = Date.now() - started;
  log.recheck = await attempt(() => api.activities.checkImport(sent));
  log.reimport = await attempt(() => api.activities.import(sent));
  await sleep(5000);
  log.eventsAfterReimport = events.slice(reimportFrom);

  // An empty import, with the account's activity IDs before and after it.
  log.idsBeforeEmpty = await attempt(async () => activityIds(await api.activities.getAll(accountId)));
  log.emptyImport = await attempt(() => api.activities.import([]));
  log.idsAfterEmpty = await attempt(async () => activityIds(await api.activities.getAll(accountId)));

  // A declared function that needs the network, and an undeclared one, to see the permission guard.
  log.searchTicker = await attempt(() => api.market.searchTicker('SPIKE EXAMPLE'));
  log.undeclared = await attempt(() =>
    api.activities.create({ accountId, activityType: 'DEPOSIT', activityDate: at('2026-11-18', 0), amount: 1, currency: 'INR' } as never),
  );
  // The single-holding read, which carries open lots, isn't declared either.
  log.undeclaredGetHolding = await attempt(() => api.portfolio.getHolding(accountId, assetIds[0] as string));

  for (const fn of unlisten) fn();
  return log;
}

function SpikePage() {
  const [result, setResult] = useState<string>();
  useEffect(() => {
    // Once per page load, even if React runs the effect twice.
    if (started) return;
    started = true;
    probe(addonCtx!).then(
      (log) => setResult(JSON.stringify(log, null, 2)),
      (error) => setResult(JSON.stringify({ crashed: message(error) })),
    );
  }, []);
  return result ? <pre id="spike-result">{result}</pre> : <p id="spike-running">Running the spike…</p>;
}

const enable: AddonEnableFunction = (ctx) => {
  addonCtx = ctx;
  ctx.router.add({ id: 'pms-importer', path: '/addons/pms-importer', component: SpikePage });
  ctx.onDisable(() => {
    addonCtx = undefined;
  });
};

export default enable;
