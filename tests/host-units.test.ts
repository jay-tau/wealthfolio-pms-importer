// Unit tests of the host layer (spec §4, §5, §7.2, §8, §10): read normalisation, storage forms, the
// account's facts and choices, listing ranking and rules, checkImport's ID set and verdicts, import's
// summary, the holdings comparison, the lock and host errors. Made-up values only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ADDON_ID, STORAGE_PAYLOAD_LIMIT, type AccountRecord, accountKey, digestOf, intervalKey, parseRecord, serializeRecord } from "../src/core/index.ts";
import { Fraction } from "../src/core/fraction.ts";
import { accountFindings } from "../src/core/index.ts";
import { Decimal } from "../src/wealthspectrum/decimal.ts";
import { sdkPort } from "../src/host/sdk.ts";
import { FakeHost } from "../src/host/fake.ts";
import {
  type HostAccount, type ImportRow, type ListingOption, HostError, KeyedQueue, NEW_ACCOUNT, RECORD_PREFIX, accountChoices, accountFacts, assetOwnerKey, blockerText, canonicalInstrumentType, changeBlock,
  checkSummary, chooseAccount, clientKey, confirmListing, createAccount, ensureSalt, evaluateDrop, floatDecimal, hasImportedActivities, holdingsMatch, hostErrorTexts,
  importPayload, isinClass, kindOf, listingKey, parseAccounting, listingOwnerKey, normaliseActivities, parseInterval, parseListing, rankResults, repairListing, readIntervals, readRecord, recordAssetId,
  rememberedAccount, serializeInterval, serializeListing, storageWrite, suggestListings,
} from "../src/host/index.ts";
import { ETF, IND, POW, TZ, statementOf, world } from "./support/host-world.ts";
import { fakeRandom } from "../src/host/fake.ts";

const D = Decimal.parse;
const HEX = "a".repeat(64);
const ID = `ws1:${HEX}`;

/** A raw getAll row of this add-on, as the spike recorded one (spike-results.md items 4, 5, 14). */
const raw = (over: Record<string, unknown> = {}) => ({
  id: "row-1", accountId: "acct-1", assetId: "asset-1", activityType: "BUY", subtype: null, status: "POSTED", date: "2026-11-16T03:30:01+00:00",
  quantity: "7", unitPrice: "100.0633", currency: "INR", fee: "0", tax: "0", amount: "700.4458", needsReview: false, comment: "x",
  sourceRecordId: `${RECORD_PREFIX}${ID}`, metadata: { addons: { [ADDON_ID]: { settlementDate: "2026-11-17", stt: "0.7", settlementAmount: "-701.1458", nameHash: "h" } } },
  ...over,
});
const norm = (rows: unknown[], tz = TZ) => normaliseActivities(rows, "acct-1", tz);
const hostError = (f: () => unknown, code: string, where: Record<string, unknown> = {}) =>
  assert.throws(f, (e: unknown) => {
    assert.ok(e instanceof HostError, String(e));
    assert.equal(e.code, code);
    for (const [k, v] of Object.entries(where)) assert.deepEqual((e.where as Record<string, unknown>)[k], v);
    return true;
  });

// ---------------------------------------------------------------------------------------------------
// Read normalisation (spec §4.2)

test("normalise: the exact prefix makes a row the add-on's; every other row is foreign and only counted", () => {
  const rows = [
    raw(),
    raw({ sourceRecordId: null }),
    raw({ sourceRecordId: `addon:${ADDON_ID}-other:${ID}` }),
    raw({ sourceRecordId: `addon:other:${ID}` }),
    raw({ sourceRecordId: ID }),
    raw({ sourceRecordId: ` ${RECORD_PREFIX}${ID}` }),
    // A foreign row isn't read beyond its record ID: its odd fields don't matter.
    raw({ sourceRecordId: undefined, amount: 5, date: "not a date", accountId: "acct-2" }),
  ];
  const n = norm(rows);
  assert.equal(n.foreign, 6);
  assert.deepEqual(n.activities.map((a) => a.recordId), [ID]);
});

test("normalise: fields parse exactly: decimals, sub-millisecond instants, metadata unwrapped, '' as no asset, the flag on CREDIT only", () => {
  const [buy] = norm([raw({ amount: "200000.0010000", quantity: "10000.0001", unitPrice: "20.0000001" })]).activities;
  assert.equal(buy.amount.toString(), "200000.001");
  assert.equal(buy.quantity!.toString(), "10000.0001");
  assert.deepEqual(buy.metadata, { settlementDate: "2026-11-17", stt: "0.7", settlementAmount: "-701.1458", nameHash: "h" });
  assert.equal(buy.localDate, "2026-11-16");
  assert.equal(buy.status, "POSTED");
  assert.equal(buy.isExternal, undefined);
  const exact = norm([raw({ date: "2026-11-16T18:29:59.9999995Z" })]).activities[0];
  assert.equal(exact.instant, "2026-11-16T18:29:59.9999995Z", "kept as stored, every fractional digit");
  assert.equal(exact.localDate, "2026-11-16", "floored, not rounded up into the next day");
  assert.equal(norm([raw({ date: "2026-11-16T18:30:00Z" })]).activities[0].localDate, "2026-11-17");
  const fee = norm([raw({ activityType: "FEE", assetId: "", quantity: null, unitPrice: null, metadata: null, subtype: null })]).activities[0];
  assert.equal(fee.assetId, undefined);
  assert.equal(fee.quantity, undefined);
  assert.equal(fee.metadata, undefined);
  assert.equal(fee.subtype, undefined);
  // The spike's CREDIT: flow beside addons, both kept.
  const credit = norm([raw({
    activityType: "CREDIT", subtype: "REFUND", assetId: "", quantity: null, unitPrice: null,
    metadata: { addons: { [ADDON_ID]: { roundingDate: "2026-11-16" } }, flow: { is_external: false } },
  })]).activities[0];
  assert.equal(credit.isExternal, false);
  assert.equal(credit.subtype, "REFUND");
  assert.deepEqual(credit.metadata, { roundingDate: "2026-11-16" });
  assert.equal(norm([raw({ activityType: "CREDIT", metadata: { flow: { is_external: true } } })]).activities[0].isExternal, true);
  assert.equal(norm([raw({ activityType: "CREDIT", metadata: null })]).activities[0].isExternal, undefined);
  // A non-CREDIT row's flow isn't read.
  assert.equal(norm([raw({ metadata: { flow: { is_external: "?" } } })]).activities[0].isExternal, undefined);
  // Another add-on's metadata isn't this one's.
  assert.equal(norm([raw({ metadata: { addons: { other: { x: 1 } } } })]).activities[0].metadata, undefined);
  // Status and review are kept for the core: only POSTED rows count, review fails C11.
  assert.equal(norm([raw({ status: "DRAFT" })]).activities[0].status, "DRAFT");
  assert.equal(norm([raw({ needsReview: true })]).activities[0].needsReview, true);
});

test("normalise: anything malformed in an add-on row is a host error naming its row and field, never the value", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ accountId: "acct-2" }, "accountId"],
    [{ sourceRecordId: `${RECORD_PREFIX}ws1:${"A".repeat(64)}` }, "sourceRecordId"],
    [{ sourceRecordId: `${RECORD_PREFIX}ws1:abc` }, "sourceRecordId"],
    [{ sourceRecordId: RECORD_PREFIX }, "sourceRecordId"],
    [{ activityType: "" }, "activityType"],
    [{ status: null }, "status"],
    [{ currency: 5 }, "currency"],
    [{ date: "2026-11-16 03:30:01" }, "date"],
    [{ date: "2026-02-30T03:30:01Z" }, "date"],
    [{ amount: "1e3" }, "amount"],
    [{ amount: null }, "amount"],
    [{ amount: 700.4458 }, "amount"],
    [{ fee: "0,5" }, "fee"],
    [{ tax: undefined }, "tax"],
    [{ quantity: "7.0.0" }, "quantity"],
    [{ unitPrice: 100 }, "unitPrice"],
    [{ needsReview: "no" }, "needsReview"],
    [{ assetId: 7 }, "assetId"],
    [{ subtype: 1 }, "subtype"],
    [{ metadata: "{}" }, "metadata"],
    [{ metadata: { addons: [] } }, "metadata"],
    [{ metadata: { addons: { [ADDON_ID]: "x" } } }, "metadata"],
    [{ activityType: "CREDIT", metadata: { flow: { is_external: "false" } } }, "flow"],
    [{ activityType: "CREDIT", metadata: { flow: true } }, "flow"],
  ];
  for (const [over, field] of cases) {
    const secret = "SECRET-9QX";
    hostError(() => norm([raw(), raw(over)]), "activity-malformed", { row: 2, field });
    try {
      norm([raw({ ...over, comment: secret })]);
    } catch (e) {
      assert.ok(!(e as Error).message.includes(secret));
      for (const v of Object.values(over)) if (typeof v === "string" && v.length > 2) assert.ok(!(e as Error).message.includes(v), `${field}: ${(e as Error).message}`);
    }
  }
  // MISSING-REVIEW-FALSE (round 8): a needsReview left out is malformed too, not read as false.
  const { needsReview: _omitted, ...withoutReview } = raw();
  hostError(() => norm([raw(), withoutReview]), "activity-malformed", { row: 2, field: "needsReview" });
  hostError(() => norm([raw(), "row"]), "activity-malformed", { row: 2, field: "row" });
});

// ---------------------------------------------------------------------------------------------------
// Storage (spec §7.2)

test("storage: an interval is exactly ['lo','hi'] in canonical decimals, lo ≤ hi", () => {
  const i = { lo: D("1367.6645"), hi: D("1367.665") };
  assert.equal(serializeInterval(i), '["1367.6645","1367.665"]');
  assert.deepEqual(parseInterval('["1367.6645","1367.665"]'), i);
  assert.deepEqual(parseInterval('["0","0"]'), { lo: D("0"), hi: D("0") });
  assert.deepEqual(parseInterval('["-0.005","0.005"]'), { lo: D("-0.005"), hi: D("0.005") });
  for (const bad of ['["1367.6650","1367.665"]', '["2","1"]', '[ "1","2"]', '["1","2","3"]', '["1"]', '[1,2]', '{"lo":"1","hi":"2"}', "x", '["+1","2"]', '["01","2"]']) {
    assert.equal(parseInterval(bad), undefined, bad);
  }
});

test("storage: writes are refused before the host when Wealthfolio would refuse them (key charset, 250,000-byte payload)", async () => {
  const host = new FakeHost();
  for (const key of ["", "a b", "isin:INE/1", "x".repeat(129), "é"]) {
    await assert.rejects(storageWrite(host, key, "v"), (e: unknown) => e instanceof HostError && e.code === "storage-key");
  }
  await storageWrite(host, "k".repeat(128), "v");
  // The payload is the JSON of {addon_id, key, value}: find the largest value that fits.
  const over = "v".repeat(STORAGE_PAYLOAD_LIMIT);
  await assert.rejects(storageWrite(host, "big", over), (e: unknown) => e instanceof HostError && e.code === "storage-limit");
  const fixed = JSON.stringify({ addon_id: ADDON_ID, key: "big", value: "" }).length;
  await storageWrite(host, "big", "v".repeat(STORAGE_PAYLOAD_LIMIT - fixed));
  await assert.rejects(storageWrite(host, "big", "v".repeat(STORAGE_PAYLOAD_LIMIT - fixed + 1)));
  assert.equal(host.calls.filter((c) => c === "storageSet").length, 2, "refused writes never reach the host");
  // The fake refuses what the host layer would, too.
  await assert.rejects(host.storageSet("a b", "v"));
  await assert.rejects(host.storageSet("big", over));
});

test("storage: the salt is made once and must read back as 64 hex characters", async () => {
  const host = new FakeHost();
  const locks = new KeyedQueue();
  const random = fakeRandom();
  const [a, b] = await Promise.all([ensureSalt(host, random, locks), ensureSalt(host, random, locks)]);
  assert.equal(a, b, "two first runs at once make one salt");
  assert.equal(host.calls.filter((c) => c === "storageSet").length, 1);
  host.storage.set("salt", "not hex");
  await assert.rejects(ensureSalt(host, random, locks), (e: unknown) => e instanceof HostError && e.code === "salt-malformed");
});

test("storage: the record reads back only in its exact form; anything else is unreadable, and the drop is refused as `generation`", async () => {
  const w = world();
  const st = statementOf(["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv"]);
  await ensureSalt(w.host, w.deps.random, w.deps.locks);
  const acct = w.host.addAccount();
  const record: AccountRecord = { fingerprint: "f".repeat(64), timezone: TZ, generation: "g-1", to: "2026-11-19", digest: "d".repeat(64), intervalDates: ["2026-11-16", "2026-11-19"] };
  w.host.storage.set(accountKey(acct.id), serializeRecord(record));
  assert.deepEqual(await readRecord(w.host, acct.id), { kind: "ok", record: parseRecord(serializeRecord(record)), text: serializeRecord(record) });
  // States the add-on never writes: hashes that aren't SHA-256, no zone, `to: null` without a batch
  // (or with a digest other than the empty one), a batch whose plan hash isn't SHA-256.
  const unreachable = [
    { ...record, fingerprint: "f" }, { ...record, digest: "D".repeat(64) }, { ...record, timezone: "" }, { ...record, timezone: " UTC" }, { ...record, to: null },
    { ...record, to: null, batch: { from: "2026-11-16", to: "2026-11-19", planHash: "a".repeat(64) } },
    { ...record, batch: { from: "2026-11-16", to: "2026-11-19", planHash: "x" } },
  ];
  for (const r of unreachable) {
    w.host.storage.set(accountKey(acct.id), serializeRecord(r as AccountRecord));
    assert.equal((await readRecord(w.host, acct.id)).kind, "unreadable", JSON.stringify(r).slice(0, 120));
  }
  const firstBatch = { ...record, to: null, digest: digestOf([], null), batch: { from: "2026-11-16", to: "2026-11-19", planHash: "a".repeat(64) } };
  w.host.storage.set(accountKey(acct.id), serializeRecord(firstBatch));
  assert.equal((await readRecord(w.host, acct.id)).kind, "ok", "a first import's staged record");
  // Another generation no key can carry, the same record re-spaced or with its keys reordered, and junk.
  const spaced = JSON.stringify(JSON.parse(serializeRecord(record)), null, 1);
  const reordered = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(serializeRecord(record))).reverse()));
  for (const text of [serializeRecord(record).replace('"g-1"', '"g:1"'), serializeRecord(record) + " ", spaced, reordered, "{}"]) {
    w.host.storage.set(accountKey(acct.id), text);
    assert.equal((await readRecord(w.host, acct.id)).kind, "unreadable");
    const e = await evaluateDrop(w.deps, acct.id, st);
    assert.deepEqual(e.analysis!.refusals.map((r) => r.code), ["generation"]);
    assert.equal(e.importable, false);
  }
});

test("storage: the interval keys read are the record's dates ≤ its `to`, under its generation; a bad one names its date", async () => {
  const host = new FakeHost();
  const record: AccountRecord = { fingerprint: "f".repeat(64), timezone: TZ, generation: "g-1", to: "2026-11-18", digest: "d".repeat(64), intervalDates: ["2026-11-16", "2026-11-18", "2026-11-19"] };
  host.storage.set(intervalKey("a", "g-1", "2026-11-16"), '["1","2"]');
  host.storage.set(intervalKey("a", "g-0", "2026-11-18"), '["5","6"]');
  host.storage.set(intervalKey("a", "g-1", "2026-11-19"), '["3","4"]');
  const keys = await readIntervals(host, "a", record);
  assert.deepEqual(Object.keys(keys), ["2026-11-16"]);
  assert.deepEqual(host.calls.filter((c) => c === "storageGet").length, 2, "16/11 and 18/11, not 19/11 (after `to`)");
  host.storage.set(intervalKey("a", "g-1", "2026-11-18"), '["6","5"]');
  await assert.rejects(readIntervals(host, "a", record), (e: unknown) => e instanceof HostError && e.code === "interval-malformed" && e.where.date === "2026-11-18");
  assert.deepEqual(await readIntervals(host, "a", { ...record, to: null }), {});
});

// ---------------------------------------------------------------------------------------------------
// The account (C3, §8 step 2)

const account = (over: Partial<HostAccount> = {}): HostAccount => ({
  id: "a", name: "n", accountType: "SECURITIES", currency: "INR", isActive: true, isArchived: false, trackingMode: "TRANSACTIONS", ...over,
});

test("accountFacts: meta.accounting resolved as 3.14.0 resolves it: defaults, aliases, partial objects; anything it can't read fails C3", () => {
  const defaults = { costBasisMethod: "FIFO", costBasisProfile: "GENERIC", poolingScope: "ACCOUNT", lotSelectionStrategy: null };
  // No accounting member (serde's `get` finds none in an array, null, a number or a string either),
  // or blank after Rust's trim (U+0085 is white space there, U+FEFF isn't).
  for (const meta of [undefined, null, "", "  ", "\u0085", "{}", '{"other":1}', "[]", "null", "5", '"x"', '[{"accounting":{"costBasisMethod":"LIFO"}}]']) {
    assert.deepEqual(accountFacts(account({ meta }), 0).accounting, defaults, String(meta));
  }
  const spike = '{"accounting":{"costBasisMethod":"FIFO","costBasisProfile":"GENERIC","poolingScope":"ACCOUNT","lotSelectionStrategy":null,"settingsJson":{},"createdAt":"x","updatedAt":"y"}}';
  assert.deepEqual(accountFacts(account({ meta: spike }), 3), {
    isActive: true, isArchived: false, currency: "INR", accountType: "SECURITIES", trackingMode: "TRANSACTIONS", foreignActivities: 3, accounting: defaults,
  });
  // A partial object takes the defaults for what's missing; snake_case aliases are read.
  assert.deepEqual(parseAccounting('{"accounting":{"cost_basis_method":"FIFO"}}'), { ok: true, ...defaults });
  assert.deepEqual(parseAccounting('{"accounting":{"lot_selection_strategy":"HIGHEST_COST"}}'), { ok: true, ...defaults, lotSelectionStrategy: "HIGHEST_COST" });
  assert.deepEqual(parseAccounting('{"accounting":{"costBasisMethod":"WAC","poolingScope":null}}'), { ok: true, ...defaults, costBasisMethod: "WAC" });
  // Any settings JSON, null timestamps and unknown members are read; a meta that isn't text isn't 3.14.0's.
  assert.deepEqual(parseAccounting('{"accounting":{"settings_json":[1],"createdAt":null,"updated_at":"t","other":5}}'), { ok: true, ...defaults });
  assert.deepEqual(parseAccounting({ accounting: {} }), { ok: false });
  // Errors in 3.14.0: not JSON, accounting null or not an object, a field and its alias both, an unknown or lowercase value.
  // The struct's other fields count too: a timestamp that isn't text, or a field and its alias both.
  for (const meta of ["{", "\ufeff", '{"accounting":null}', '{"accounting":5}', '{"accounting":[]}', '{"accounting":{"costBasisMethod":"FIFO","cost_basis_method":"FIFO"}}',
    '{"accounting":{"costBasisMethod":"fifo"}}', '{"accounting":{"poolingScope":"GLOBAL"}}', '{"accounting":{"costBasisMethod":1}}', '{"accounting":{"createdAt":5}}',
    '{"accounting":{"updated_at":true}}', '{"accounting":{"settingsJson":{},"settings_json":"{}"}}', '{"accounting":{"createdAt":"x","created_at":"y"}}',
    '{"accounting":{"updatedAt":null,"updated_at":null}}']) {
    assert.deepEqual(parseAccounting(meta), { ok: false }, meta);
    assert.deepEqual(accountFindings(accountFacts(account({ meta }), 0)).map((f) => f.code), ["account-accounting"], meta);
  }
  // A lot-selection override, by either name, fails C3 (3.14.0's calculator refuses every one).
  for (const meta of ['{"accounting":{"lotSelectionStrategy":"LOWEST_COST"}}', '{"accounting":{"lot_selection_strategy":"HIGHEST_COST"}}']) {
    assert.deepEqual(accountFindings(accountFacts(account({ meta }), 0)).map((f) => f.code), ["account-accounting"], meta);
  }
  assert.deepEqual(accountFindings(accountFacts(account({ meta: '{"accounting":{"costBasisMethod":"LIFO"}}' }), 0)).map((f) => f.code), ["account-accounting"]);
  hostError(() => accountFacts(account({ isActive: "yes" as unknown as boolean }), 0), "account-malformed");
});

test("account choices: empty accounts passing C3 and this client's are offered; the rest say why not", async () => {
  const host = new FakeHost();
  const fp = "f".repeat(64);
  const empty = host.addAccount({ name: "Empty" });
  const busy = host.addAccount({ name: "Busy" });
  host.addForeignRow(busy.id);
  const usd = host.addAccount({ name: "Dollars", currency: "USD" });
  const archived = host.addAccount({ name: "Old", isArchived: true });
  const average = host.addAccount({ name: "Avg", meta: '{"accounting":{"costBasisMethod":"AVERAGE","costBasisProfile":"GENERIC","poolingScope":"ACCOUNT"}}' });
  const mine = host.addAccount({ name: "Mine" });
  host.addForeignRow(mine.id);
  const rec: AccountRecord = { fingerprint: fp, timezone: TZ, generation: "g", to: "2026-11-19", digest: "d".repeat(64), intervalDates: [] };
  host.storage.set(accountKey(mine.id), serializeRecord(rec));
  const theirs = host.addAccount({ name: "Theirs" });
  host.storage.set(accountKey(theirs.id), serializeRecord({ ...rec, fingerprint: "e".repeat(64) }));
  const broken = host.addAccount({ name: "Broken" });
  host.storage.set(accountKey(broken.id), "{");
  const c = await accountChoices(host, fp);
  assert.deepEqual(c.offered.map((o) => [o.account.name, o.kind]), [["Empty", "empty"], ["Mine", "this-client"]]);
  assert.deepEqual(c.notOffered.map((o) => [o.account.name, o.reason]), [
    ["Busy", "not-empty"], ["Dollars", "account-rules"], ["Old", "account-rules"], ["Avg", "account-rules"], ["Theirs", "other-client"], ["Broken", "unreadable-record"],
  ]);
  const locks = new KeyedQueue();
  assert.deepEqual(await chooseAccount(host, locks, fp, busy.id), { ok: false, reason: "not-empty" });
  assert.deepEqual(await chooseAccount(host, locks, fp, "gone"), { ok: false, reason: "not-listed" });
  assert.equal(host.storage.has(clientKey(fp)), false, "a refused choice isn't remembered");
  assert.equal((await chooseAccount(host, locks, fp, empty.id)).ok, true);
  assert.equal(host.storage.get(clientKey(fp)), empty.id);
  void usd;
  void archived;
  void average;
});

test("createAccount: the exact payload the spike confirmed, remembered for the client; a second click creates nothing more", async () => {
  const host = new FakeHost();
  const locks = new KeyedQueue();
  const fp = "c".repeat(64);
  const [a, b] = await Promise.all([createAccount(host, locks, fp, "PMS"), createAccount(host, locks, fp, "PMS")]);
  assert.ok(a.ok && b.ok);
  assert.equal(a.account.id, b.account.id);
  assert.equal(host.calls.filter((c) => c === "createAccount").length, 1);
  assert.deepEqual(NEW_ACCOUNT, { name: "PMS", accountType: "SECURITIES", currency: "INR", trackingMode: "TRANSACTIONS", isDefault: false, isActive: true, isArchived: false });
  const sent = host.accounts[0];
  for (const [k, v] of Object.entries(NEW_ACCOUNT)) assert.equal((sent as unknown as Record<string, unknown>)[k], v);
  assert.equal(host.storage.get(clientKey(fp)), a.account.id);
});

test("createAccount trims the name, enforces the editor's limits and remembers the ID after rename", async () => {
  const host = new FakeHost();
  const locks = new KeyedQueue();
  const fp = "c".repeat(64);
  for (const invalid of [" \t\u0085 ", " Z ", "Z".repeat(51), "🌿".repeat(25) + "Z"]) {
    assert.deepEqual(await createAccount(host, locks, fp, invalid), { ok: false, reason: "invalid-name" });
  }
  assert.deepEqual(host.calls, []);
  const name = "Made-up  portfolio / 雪 & ".padEnd(50, "Z");
  const existing = host.addAccount({ name });
  const created = await createAccount(host, locks, fp, `\u0085 ${name}\u00a0`);
  assert.ok(created.ok);
  assert.equal(created.account.name, name);
  assert.notEqual(created.account.id, existing.id);
  host.accounts.find(({ id }) => id === created.account.id)!.name = "Renamed portfolio";
  assert.equal((await rememberedAccount(host, fp))?.id, created.account.id);
  assert.ok((await createAccount(host, locks, "d".repeat(64), " 🌿 ")).ok, "one surrogate pair counts as two code units");
});

// ---------------------------------------------------------------------------------------------------
// Listings (spec §5)

test("listings: the stored form is exact, canonical fields in a fixed order", () => {
  const l = { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", providerId: "YAHOO", providerSymbol: "EXIND.NS", assetId: "asset-1" };
  const text = serializeListing(l);
  assert.equal(text, '{"symbol":"EXIND","exchangeMic":"XNSE","quoteCcy":"INR","instrumentType":"EQUITY","providerId":"YAHOO","providerSymbol":"EXIND.NS","assetId":"asset-1"}');
  assert.deepEqual(parseListing(text), l);
  assert.deepEqual(parseListing('{"symbol":"A","exchangeMic":"XNSE","quoteCcy":"INR","instrumentType":"EQUITY"}'), { symbol: "A", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" });
  for (const bad of [
    '{"exchangeMic":"XNSE","symbol":"A","quoteCcy":"INR","instrumentType":"EQUITY"}', '{"symbol":"A","exchangeMic":"XNSE","quoteCcy":"INR"}',
    '{"symbol":"","exchangeMic":"XNSE","quoteCcy":"INR","instrumentType":"EQUITY"}', '{"symbol":"A","exchangeMic":"XNSE","quoteCcy":"INR","instrumentType":"EQUITY","x":"1"}',
    '{"symbol":"A","exchangeMic":"XNSE","quoteCcy":"INR","instrumentType":"EQUITY","assetId":5}', "[]", "x",
  ]) assert.equal(parseListing(bad), undefined, bad);
  // Owner keys fit Wealthfolio's charset whatever the symbol holds.
  assert.equal(listingOwnerKey("XNSE", "M&M"), "listing:584e5345:4d264d");
  assert.equal(assetOwnerKey("a b"), "asset:612062");
  assert.equal(listingKey(IND), `isin:${IND}`);
});

test("listings: canonical instrument types and the ISIN's kind", () => {
  assert.deepEqual(["ETF", "Equity", "MUTUALFUND", "stock", "CRYPTOCURRENCY", "BOND"].map(canonicalInstrumentType), ["EQUITY", "EQUITY", "EQUITY", "EQUITY", "CRYPTO", "BOND"]);
  const r = (quoteType: string, over: Record<string, unknown> = {}) => ({ symbol: "X", quoteType, ...over });
  // One decision (supportedKind): shares and ETFs; a mutual fund, a fund of no known kind, an index aren't supported, so their kind isn't known.
  assert.deepEqual(["ETF", "MUTUALFUND", "Mutual Fund", "FUND", "EQUITY", "STOCK", ""].map((t) => kindOf(ETF, r(t))), ["fits", "unknown", "unknown", "unknown", "differs", "differs", "unknown"]);
  assert.deepEqual(["EQUITY", "stock", "COMMON_STOCK", "Common Stock", "share", "ETF", "", "INDEX"].map((t) => kindOf(IND, r(t))), ["fits", "fits", "fits", "fits", "fits", "differs", "unknown", "unknown"]);
  // A quote type that isn't text is no kind, and doesn't throw.
  assert.equal(kindOf(IND, { symbol: "X", quoteType: 5 as unknown as string }), "unknown");
  // An existing asset's result carries its stored type (an ETF reads EQUITY): its kind isn't known.
  assert.equal(kindOf(IND, r("EQUITY", { isExisting: true })), "unknown");
  assert.equal(kindOf(IND, r("EQUITY", { existingAssetId: "a" })), "unknown");
  // The ISIN's class: INE a share, INF a fund, anything else unknown (the third letter alone isn't enough).
  assert.deepEqual(["INE000X01014", "INF000Z01018", "USF000000001", "IN9000000001"].map(isinClass), ["share", "fund", "unknown", "unknown"]);
});

test("listings: only valid ISINs are searched; the top NSE INR result is preselected, never a BSE one ranked first or a look-alike", async () => {
  const w = world();
  // The made-up tickers rank BSE first for POW, and the AMC's share first for the ETF.
  const pow = await suggestListings(w.host, POW, "EXAMPLE POWER LTD");
  assert.deepEqual(pow.options.map((o) => [o.listing?.symbol, o.listing?.exchangeMic, o.blocked]), [["EXPOW", "XNSE", []], ["EXPOW", "XBOM", ["not-nse"]]]);
  assert.equal(pow.preselected, 0);
  const etf = await suggestListings(w.host, ETF, "EXAMPLE NIFTY 50 ETF");
  const etfMatch = etf.options[etf.preselected!];
  assert.equal(etfMatch?.kind, "fits");
  assert.equal(etfMatch?.listing?.instrumentType, "EQUITY");
  assert.equal(etfMatch?.listing?.symbol, "EXETF");
  const calls = w.host.calls.length;
  for (const bad of ["INE000X01015", "INE000X0101", "ine000x01014", "XX"]) assert.deepEqual(await suggestListings(w.host, bad), { options: [], searched: false });
  assert.equal(w.host.calls.length, calls, "an invalid ISIN is never sent");
  // A result without canonical fields, or not in INR, can't be confirmed; nothing preselected.
  const odd = await rankResults(w.host, IND, [
    { symbol: "EXIND.NS", quoteType: "EQUITY" },
    { symbol: "EXIND.NS", canonicalSymbol: "EXIND", canonicalExchangeMic: "XNSE", currency: "USD", quoteType: "EQUITY" },
  ]);
  assert.deepEqual(odd.options.map((o) => o.blocked), [["no-canonical"], ["not-inr"]], "neither is XNSE INR: Wealthfolio's order");
  assert.equal(odd.preselected, undefined);
});

const optionFor = async (w: ReturnType<typeof world>, isin: string): Promise<ListingOption> => {
  const s = await suggestListings(w.host, isin);
  return s.options.find((o) => !o.blocked.length && o.kind === "fits")!;
};

test("listings: each listing and each asset maps to one ISIN; a mapping with imported activities can't change", async () => {
  const w = world();
  const { host } = w;
  host.loadExchangeTable = async () => ({ date: "2026-12-12", listings: {} });
  const locks = w.deps.locks;
  const ind = await optionFor(w, IND);
  assert.deepEqual(await confirmListing(host, locks, IND, ind), { ok: true, listing: ind.listing });
  assert.equal(host.storage.get(listingOwnerKey("XNSE", "EXIND")), IND);
  // The same listing for another ISIN is refused, at ranking and at confirmation.
  const taken = await rankResults(host, POW, [ind.result]);
  assert.deepEqual(taken.options[0].blocked, ["listing-taken"]);
  assert.deepEqual(await confirmListing(host, locks, POW, { ...ind, blocked: [] }), { ok: false, reason: "listing-taken" });
  // Changing IND's listing before anything is imported is allowed, and frees the old listing.
  const other = { ...ind, listing: { ...ind.listing!, symbol: "EXIND2" } };
  assert.equal((await confirmListing(host, locks, IND, other)).ok, true);
  assert.equal(host.storage.has(listingOwnerKey("XNSE", "EXIND")), false);
  assert.equal((await confirmListing(host, locks, POW, { ...ind, blocked: [] })).ok, true, "the old listing is free again");
  // An asset recorded for IND: its mapping is locked, and the asset can't be another ISIN's.
  const asset = host.addAsset({ symbol: "EXIND2" });
  await recordAssetId(host, locks, IND, asset.id);
  const imported = host.addAccount();
  host.addForeignRow(imported.id, { activityType: "BUY", assetId: asset.id, sourceRecordId: `${RECORD_PREFIX}${ID}` });
  assert.equal(host.storage.get(assetOwnerKey(asset.id)), IND);
  assert.equal(await hasImportedActivities(host, parseListing(host.storage.get(listingKey(IND))!)!), true);
  assert.deepEqual(await confirmListing(host, locks, IND, ind), { ok: false, reason: "imported" });
  await assert.rejects(recordAssetId(host, locks, POW, asset.id), (e: unknown) => e instanceof HostError && e.code === "asset-taken");
  await assert.rejects(recordAssetId(host, locks, IND, "another"), (e: unknown) => e instanceof HostError && e.code === "asset-unresolved");
  // Also when the asset was deleted since.
  host.assets = host.assets.filter((a) => a.id !== asset.id);
  assert.deepEqual(await confirmListing(host, locks, IND, ind), { ok: false, reason: "imported" });
  // The same listing also requires a valid bound asset.
  assert.deepEqual(await confirmListing(host, locks, IND, other), { ok: false, reason: "changed" });
});

test("listings: an ISIN whose trades were stored before its asset was recorded counts as having imported activities", async () => {
  const w = world();
  const ind = await optionFor(w, IND);
  await confirmListing(w.host, w.deps.locks, IND, ind);
  const acct = w.host.addAccount();
  w.host.storage.set(accountKey(acct.id), serializeRecord({ fingerprint: "f".repeat(64), timezone: TZ, generation: "g", to: "2026-11-19", digest: "d".repeat(64), intervalDates: [] }));
  const mapping = parseListing(w.host.storage.get(listingKey(IND))!)!;
  assert.equal(await hasImportedActivities(w.host, mapping), false);
  const asset = w.host.addAsset({ symbol: "EXIND" });
  w.host.rows.push({ ...w.host.addForeignRow(acct.id), activityType: "BUY", assetId: asset.id, sourceRecordId: `${RECORD_PREFIX}${ID}` });
  assert.equal(await hasImportedActivities(w.host, mapping), true);
});

// ---------------------------------------------------------------------------------------------------
// checkImport and import (spec §4.1)

const row = (n: number, over: Partial<ImportRow> = {}): ImportRow => ({
  accountId: "acct-1", activityType: "BUY", symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", quantity: "10000.0001",
  unitPrice: "200000.001", amount: "2000000030.0000001", fee: "0", tax: "0", currency: "INR", date: `2026-11-16T09:00:0${n}+05:30`, comment: "WealthSpectrum import",
  sourceRecordId: `ws1:${String(n).repeat(64)}`, isDraft: false, isValid: true, ...over,
} as ImportRow);

test("importPayload: the planned rows, exact decimal strings and all, whatever order and numbers checkImport returns", async () => {
  const host = new FakeHost();
  host.addAccount({ id: "acct-1" } as Partial<HostAccount>);
  const sent = [row(1), row(2, { activityType: "FEE", symbol: "", exchangeMic: undefined, quantity: undefined, unitPrice: undefined, amount: "0.7" } as Partial<ImportRow>)];
  const checked = await host.checkImport(sent);
  assert.equal(typeof checked[0].amount, "number", "checkImport returns numbers");
  assert.notEqual(String(checked[0].amount), "2000000030.0000001", "which lose digits");
  const payload = importPayload(sent, [...checked].reverse());
  // Only the planned fields are sent, in the planned order: nothing else checkImport returned (its
  // row ID, names, a draft flag, forceImport, a comment or an unsolicited description) reaches import.
  assert.deepEqual(payload, sent.map((r) => ({ ...r })));
  assert.deepEqual(payload.map((p) => [p.quantity, p.unitPrice, p.amount, p.fee, p.tax]), [["10000.0001", "200000.001", "2000000030.0000001", "0", "0"], [undefined, undefined, "0.7", "0", "0"]]);
  const tampered = checked.map((c) => ({ ...c, isDraft: true, forceImport: true, comment: "changed", description: "unsolicited", quoteCcy: "USD", fxRate: 2, quantity: 5 }));
  assert.deepEqual(importPayload(sent, tampered), sent.map((r) => ({ ...r })));
  // A trade sent without an asset takes the one checkImport resolved, and nothing else.
  const resolved = importPayload(sent, checked.map((c, i) => (i === 0 ? { ...c, assetId: "asset-9" } : { ...c, assetId: "asset-8" })));
  assert.deepEqual(resolved.map((r) => r.assetId), ["asset-9", undefined], "a cash row never takes an asset");
});

test("importPayload: a missing, unsent or repeated record ID imports nothing", async () => {
  const sent = [row(1), row(2), row(3)];
  const host = new FakeHost();
  host.addAccount({ id: "acct-1" } as Partial<HostAccount>);
  const checked = await host.checkImport(sent);
  const ids = (e: unknown) => e instanceof HostError && e.code === "check-import-ids";
  assert.throws(() => importPayload(sent, checked.slice(0, 2)), (e: unknown) => ids(e) && (e as HostError).where.recordIds!.length === 1);
  assert.throws(() => importPayload(sent, [...checked, { ...checked[0], sourceRecordId: `ws1:${"9".repeat(64)}` }]), ids);
  assert.throws(() => importPayload(sent, [...checked, checked[1]]), (e: unknown) => ids(e) && (e as HostError).where.recordIds![0] === sent[1].sourceRecordId);
  assert.throws(() => importPayload(sent, [...checked.slice(0, 2), { ...checked[2], sourceRecordId: undefined }]), ids);
  assert.throws(() => importPayload(sent, [checked[0], checked[0], checked[1]]), ids, "a repeat standing in for a missing row");
  assert.throws(() => importPayload(sent, "nope"), ids);
  assert.throws(() => importPayload(sent, []), ids);
});

test("importPayload: an invalid row, a duplicate flag or a changed field imports nothing", async () => {
  const sent = [row(1), row(2)];
  const host = new FakeHost();
  host.addAccount({ id: "acct-1" } as Partial<HostAccount>);
  const checked = await host.checkImport(sent);
  const fails = (rows: unknown[], code: string) => assert.throws(() => importPayload(sent, rows), (e: unknown) => e instanceof HostError && e.code === code);
  fails([checked[0], { ...checked[1], isValid: false }], "check-import-invalid");
  fails([checked[0], { ...checked[1], isValid: undefined }], "check-import-invalid");
  fails([checked[0], { ...checked[1], errors: { symbol: ["x"] } }], "check-import-invalid");
  fails([checked[0], { ...checked[1], warnings: { _duplicate: ["Duplicate activity already exists"] } }], "check-import-duplicate");
  fails([checked[0], { ...checked[1], duplicateOfId: "row-9" }], "check-import-duplicate");
  // Empty error lists and other warnings don't refuse.
  assert.equal(importPayload(sent, [checked[0], { ...checked[1], errors: {}, warnings: { symbol: ["created"] } }]).length, 2);
  for (const change of [
    { activityType: "SELL" }, { accountId: "acct-2" }, { currency: "USD" }, { subtype: "REFUND" }, { symbol: "OTHER" }, { exchangeMic: "XBOM" },
    { date: "2026-11-16T09:00:03+05:30" }, { date: "bad" }, { metadata: { x: 1 } },
  ]) fails([checked[0], { ...checked[1], ...change }], "check-import-changed");
  // The same instant written another way, and a resolved asset for a row sent without one, are fine.
  assert.equal(importPayload(sent, [checked[0], { ...checked[1], date: "2026-11-16T03:30:02Z", assetId: "asset-9" }]).length, 2);
  const withAsset = [row(1, { assetId: "asset-1" }), row(2, { activityType: "CREDIT", subtype: "REFUND", isExternal: false, symbol: "" } as Partial<ImportRow>)];
  const back = withAsset.map((r) => ({ ...r }));
  const changed = (rows: unknown[]) => assert.throws(() => importPayload(withAsset, rows), (e: unknown) => e instanceof HostError && e.code === "check-import-changed");
  changed([{ ...back[0], assetId: "asset-2" }, back[1]]);
  changed([back[0], { ...back[1], isExternal: undefined }]);
  changed([back[0], { ...back[1], isExternal: true }]);
  // A sent asset that comes back absent, null or empty is a change too.
  for (const dropped of [undefined, null, ""]) changed([{ ...back[0], assetId: dropped }, back[1]]);
  assert.equal(importPayload(withAsset, [back[0], back[1]]).length, 2);
  // The same metadata with its keys in another order isn't a change; other metadata is.
  const meta = { settlementDate: "2026-11-17", stt: "0.7", settlementAmount: "-701.1458", nameHash: "h" };
  const withMeta = [row(3, { metadata: meta } as Partial<ImportRow>)];
  const reordered = Object.fromEntries(Object.entries(meta).reverse());
  assert.equal(importPayload(withMeta, [{ ...withMeta[0], metadata: reordered }]).length, 1);
  assert.throws(() => importPayload(withMeta, [{ ...withMeta[0], metadata: { ...reordered, stt: "0.70" } }]), (e: unknown) => e instanceof HostError && e.code === "check-import-changed");
  const described = [row(1, { description: "Cash rounding" })];
  assert.deepEqual(importPayload(described, [{ ...described[0] }]), described);
  for (const description of [undefined, null, "", "changed", "Cash rounding ", " Cash rounding", "Cash  rounding"]) {
    assert.throws(() => importPayload(described, [{ ...described[0], description }]), (e: unknown) => e instanceof HostError && e.code === "check-import-changed");
  }
});

test("checkSummary: a full success only: success, imported and persistedRows all equal to the rows sent", async () => {
  const host = new FakeHost();
  host.addAccount({ id: "acct-1" } as Partial<HostAccount>);
  // import([]) resolves with success false; checkSummary refuses it, and the host never calls it.
  const empty = await host.importActivities([]);
  assert.deepEqual(empty.summary, { total: 0, imported: 0, skipped: 0, duplicates: 0, assetsCreated: 0, success: false, errorMessage: "Account is required for all activities." });
  assert.throws(() => checkSummary(empty, 0), HostError);
  const rows = [row(1), row(2)];
  const ok = await host.importActivities(rows);
  checkSummary(ok, 2);
  // Re-sending stored rows: success with nothing imported, a failure here.
  const dup = await host.importActivities(rows);
  assert.deepEqual([dup.summary?.success, dup.summary?.imported, dup.summary?.duplicates, dup.persistedRows], [true, 0, 2, []]);
  assert.throws(() => checkSummary(dup, 2), (e: unknown) => e instanceof HostError && e.code === "import-summary");
  for (const bad of [
    { summary: { success: true, imported: 1 }, persistedRows: [{}, {}] }, { summary: { success: true, imported: 2 }, persistedRows: [{}] },
    { summary: { success: true, imported: 2 } }, { summary: { success: false, imported: 2 }, persistedRows: [{}, {}] },
    { summary: { success: "true", imported: 2 }, persistedRows: [{}, {}] }, { summary: { success: true, imported: "2" }, persistedRows: [{}, {}] }, null, "ok",
  ]) assert.throws(() => checkSummary(bad, 2), HostError, JSON.stringify(bad));
  checkSummary({ summary: { success: true, imported: 2 }, persistedRows: [{}, {}] }, 2);
});

// ---------------------------------------------------------------------------------------------------
// The holdings comparison (spec §6)

test("holdingsMatch: cash (absent is 0) and each asset's quantity and cost within ₹0.0001; no other open holding", () => {
  const expected = { cash: D("7788.1738"), securities: new Map([["asset-1", { quantity: D("8"), cost: Fraction.from(D("1900")) }]]) };
  const cash = (q: number) => ({ holdingType: "cash", instrument: { id: "cash:INR", currency: "INR" }, localCurrency: "INR", quantity: q });
  const sec = (id: string, q: number, cost: number) => ({ holdingType: "security", instrument: { id }, localCurrency: "INR", quantity: q, costBasis: { local: cost } });
  assert.ok(holdingsMatch([cash(7788.1738), sec("asset-1", 8, 1900)], expected));
  assert.ok(holdingsMatch([cash(7788.1739), sec("asset-1", 8.0001, 1900.0001)], expected), "the bound is included");
  assert.ok(!holdingsMatch([cash(7788.17391), sec("asset-1", 8, 1900)], expected));
  // Exactly ₹0.0001 off, with a float that is exactly 1: the bound itself passes.
  assert.ok(holdingsMatch([cash(1)], { cash: D("1.0001"), securities: new Map() }));
  assert.ok(holdingsMatch([cash(1)], { cash: D("0.9999"), securities: new Map() }));
  assert.ok(!holdingsMatch([cash(1)], { cash: D("1.00010000001"), securities: new Map() }));
  assert.ok(!holdingsMatch([cash(7788.1738), sec("asset-1", 8.00011, 1900)], expected));
  assert.ok(!holdingsMatch([cash(7788.1738), sec("asset-1", 8, 1900.00011)], expected));
  assert.ok(!holdingsMatch([cash(7788.1738)], expected), "a missing holding");
  assert.ok(!holdingsMatch([cash(7788.1738), sec("asset-1", 8, 1900), sec("asset-2", 1, 1)], expected), "an extra holding");
  assert.ok(holdingsMatch([cash(7788.1738), sec("asset-1", 8, 1900), sec("asset-2", 0, 0)], expected), "a closed holding is ignored");
  assert.ok(!holdingsMatch([cash(7788.1738), sec("asset-1", 8, 1900), sec("asset-1", 8, 1900)], expected), "one asset twice");
  assert.ok(holdingsMatch([sec("asset-1", 8, 1900)], { ...expected, cash: D("0") }), "absent cash is 0");
  assert.ok(!holdingsMatch([{ ...cash(7788.1738), instrument: { currency: "USD" }, localCurrency: "USD" }, sec("asset-1", 8, 1900)], expected));
  assert.ok(!holdingsMatch([cash(Number.NaN), sec("asset-1", 8, 1900)], expected));
  assert.ok(!holdingsMatch([cash(7788.1738), sec("asset-1", 8, 1900), { holdingType: "alternative", quantity: 1 }], expected));
  assert.ok(!holdingsMatch("x", expected));
  // A third of a rupee of cost, compared exactly against the float.
  const third = { cash: D("0"), securities: new Map([["a", { quantity: D("3"), cost: Fraction.from(D("1")).div(Fraction.from(D("3"))) }]]) };
  assert.ok(holdingsMatch([sec("a", 3, 1 / 3)], third));
  assert.ok(!holdingsMatch([sec("a", 3, 0.3332)], third));
});

test("floatDecimal: a float's exact decimal; non-numbers and non-finite values are undefined", () => {
  assert.equal(floatDecimal(0.5)!.toString(), "0.5");
  assert.ok(floatDecimal(7788.1738)!.sub(D("7788.1738")).abs().lt(D("0.000000001")));
  assert.equal(floatDecimal(-2)!.toString(), "-2");
  for (const x of [Number.NaN, Infinity, "1", null, undefined]) assert.equal(floatDecimal(x), undefined);
  // Exact at every magnitude: past 1e21 (where toFixed gives exponent text) and far below 1e-20 (where it gives 0).
  assert.equal(floatDecimal(1e22)!.toString(), "10000000000000000000000");
  assert.equal(floatDecimal(2 ** -60)!.toString(), "0.000000000000000000867361737988403547205962240695953369140625");
  assert.ok(!floatDecimal(1e-21)!.isZero());
});

// ---------------------------------------------------------------------------------------------------
// The lock and host errors

test("the lock: tasks on one key run one at a time, in order, a failure not blocking the next; other keys don't wait", async () => {
  const q = new KeyedQueue();
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const a = q.run("k", async () => {
    log.push("a start");
    await gate;
    log.push("a end");
    throw new Error("a failed");
  });
  const b = q.run("k", async () => {
    log.push("b");
    return "b done";
  });
  const c = q.run("other", async () => {
    log.push("c");
  });
  await c;
  assert.deepEqual(log, ["a start", "c"], "b waits for a; c doesn't");
  assert.ok(q.busy("k"));
  release();
  await assert.rejects(a);
  assert.equal(await b, "b done");
  assert.deepEqual(log, ["a start", "c", "a end", "b"]);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(q.busy("k"), false);
});

test("the lock: a task's cleanup never drops a later task's place in the queue", async () => {
  const q = new KeyedQueue();
  const log: string[] = [];
  const gates: (() => void)[] = [];
  const slow = (name: string) => () => new Promise<void>((resolve) => {
    log.push(`${name} start`);
    gates.push(() => {
      log.push(`${name} end`);
      resolve();
    });
  });
  const a = q.run("k", slow("a"));
  const b = q.run("k", slow("b"));
  await new Promise((r) => setTimeout(r, 0));
  gates.shift()!();
  await a;
  await new Promise((r) => setTimeout(r, 0));
  // a has finished and cleaned up; b runs; c must still wait for b.
  const c = q.run("k", slow("c"));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(log, ["a start", "a end", "b start"]);
  gates.shift()!();
  await b;
  await new Promise((r) => setTimeout(r, 0));
  gates.shift()!();
  await c;
  assert.deepEqual(log, ["a start", "a end", "b start", "b end", "c start", "c end"]);
});

test("host errors: fixed descriptions with positions only", () => {
  const e = new HostError("activity-malformed", { row: 3, field: "amount" });
  assert.equal(e.message, "Wealthfolio returned an activity of this add-on that can't be read (row 3, amount).");
  assert.equal(new HostError("check-import-invalid", { recordIds: [ID, ID] }).message, "Wealthfolio's check found rows it can't import (2 rows).");
  for (const t of hostErrorTexts()) assert.ok(!/\d/.test(t.replace("two minutes", "")), `no figures: ${t}`);
});

test("the wait gives up at the deadline, with a clock that moves only when told: no read or pause after it", { timeout: 20_000 }, async () => {
  const { manualClock } = await import("../src/host/fake.ts");
  const { answerFirstRun, statementOf, world } = await import("./support/host-world.ts");
  const { HOLDINGS_TIMEOUT_MS, evaluateDrop, importDrop } = await import("../src/host/index.ts");
  const w = world();
  const clock = manualClock(Date.parse("2027-06-01T00:00:00Z"));
  w.host.now = () => clock.now();
  const deps = { ...w.deps, clock };
  const files = ["s01-inception/transaction-statement.csv", "s01-inception/bank-book.csv", "s01-inception/open-lots.csv", "s01-inception/capital-gain-loss.csv", "s01-inception/portfolio-appraisal.csv", "s01-inception/capital-register.csv"];
  const accountId = await answerFirstRun(w, statementOf(files));
  w.host.autoRecalculate = false;
  const run = importDrop(deps, await evaluateDrop(deps, accountId, statementOf(files)));
  const settle = () => new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 40 && !w.host.calls.includes("holdings"); i++) await settle();
  clock.advance(HOLDINGS_TIMEOUT_MS);
  let outcome: unknown = "pending";
  void run.then((o) => (outcome = o));
  for (let i = 0; i < 40 && outcome === "pending"; i++) await settle();
  assert.ok(typeof outcome === "object" && (outcome as { kind: string; error: { code: string } }).error.code === "holdings-timeout", "it ended at the deadline");
  assert.equal(clock.sleepers(), 0);
});

test("listings: exchange table searches the NSE symbol and allows an exact BSE-only match", async () => {
  const { host, deps } = world();
  const queries: string[] = [];
  host.searchTicker = async (query) => {
    queries.push(query);
    if (query === "MOONWORK") return [
      { symbol: "999901.BO", canonicalSymbol: "999901", canonicalExchangeMic: "XBOM", currency: "INR", quoteType: "EQUITY" },
      { symbol: "MOONWORK.NS", shortName: "Moonwork Limited", canonicalSymbol: "MOONWORK", canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY" },
    ];
    return [{ symbol: "999902.BO", shortName: "Cloudwork Limited", canonicalSymbol: "999902", canonicalExchangeMic: "XBOM", currency: "INR", quoteType: "EQUITY" }];
  };
  const table = {
    INE99ZZ01015: ["MOONWORK", "999901", "share"],
    INE98ZZ01017: ["", "999902", "share"],
  };
  host.loadExchangeTable = async () => ({ date: "2026-12-12", listings: table });
  const nse = await suggestListings(host, "INE99ZZ01015", "Moonwork Ltd", table);
  assert.equal(nse.options[nse.preselected!]?.listing?.exchangeMic, "XNSE");
  assert.deepEqual(nse.options[1]?.blocked, ["not-nse"]);
  const bse = await suggestListings(host, "INE98ZZ01017", "Cloudwork Ltd", table);
  assert.equal(queries[0], "MOONWORK");
  assert.ok(queries.includes("999902"));
  assert.equal(bse.options[bse.preselected!]?.listing?.exchangeMic, "XBOM");
  assert.equal((await confirmListing(host, deps.locks, "INE98ZZ01017", bse.options[bse.preselected!])).ok, true);
});

test("listings: a table search does not preselect a different symbol on the same exchange", async () => {
  const { host } = world();
  host.searchTicker = async () => [{
    symbol: "OTHER.NS", canonicalSymbol: "OTHER", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY", shortName: "Moonwork Limited",
  }];
  const table = { INE99ZZ01015: ["MOONWORK", "", "share"] };
  const ranked = await suggestListings(host, "INE99ZZ01015", "Moonwork Ltd", table);
  assert.equal(ranked.options.length, 1);
  assert.equal(ranked.preselected, undefined);
  assert.equal(ranked.manualReason, "different-ticker");
});

test("listings: normalized names identify a unique INR NSE ETF even with an equity quote type", async () => {
  const { host } = world();
  const result = {
    symbol: "CLOUDETF.NS", canonicalSymbol: "CLOUDETF", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY", shortName: "Cloud and Moon ETF Limited",
  };
  const table = { INF000Z01018: ["CLOUDETF", "", "fund"] };
  const ranked = await rankResults(host, "INF000Z01018", [result], "CLOUD & MOON ETF, Ltd.", table);
  assert.equal(ranked.options[0]?.kind, "fits");
  assert.equal(ranked.preselected, 0);
  assert.equal((await rankResults(host, "INF000Z01018", [result, { ...result, canonicalSymbol: "OTHER" }], "Cloud & Moon ETF Ltd", table)).preselected, undefined);
});

test("listings: an exact table symbol needs a matching provider name", async () => {
  const { host } = world();
  const result = {
    symbol: "MOONWORK.NS", canonicalSymbol: "MOONWORK", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY",
  };
  const table = { INE99ZZ01015: ["MOONWORK", "", "share"] };
  for (const [providerName, expected] of [["Moonwork Limited", 0], ["Cloudwork Limited", undefined], [undefined, undefined]] as const) {
    const ranked = await rankResults(host, "INE99ZZ01015", [{ ...result, shortName: providerName }], "Moonwork Ltd", table);
    assert.equal(ranked.preselected, expected, providerName ?? "missing provider name");
    assert.equal(ranked.manualReason, expected === undefined ? "different-name" : undefined);
  }
  const resultWithName = { ...result, shortName: "Moonwork Limited" };
  assert.equal((await rankResults(host, "INE99ZZ01015", [resultWithName, { ...resultWithName, providerId: "OTHER" }], "Moonwork Ltd", table)).manualReason, "several-matches");
  assert.equal((await rankResults(host, "INE99ZZ01015", [{ ...resultWithName, currency: "USD" }], "Moonwork Ltd", table)).manualReason, undefined);
  const blocked = { ...resultWithName, currency: "USD" };
  const other = { ...resultWithName, symbol: "OTHER.NS", canonicalSymbol: "OTHER" };
  const ranked = await rankResults(host, "INE99ZZ01015", [blocked, { ...blocked, providerId: "OTHER" }, other], "Moonwork Ltd", table);
  assert.equal(ranked.preselected, undefined);
  assert.equal(ranked.manualReason, "different-ticker");
});

test("listings: BSE requires a BSE-only row even when search finds NSE", async () => {
  const { host } = world();
  host.loadExchangeTable = async () => { throw new Error("unavailable"); };
  const bse = {
    symbol: "999901.BO", canonicalSymbol: "999901", canonicalExchangeMic: "XBOM",
    currency: "INR", quoteType: "EQUITY", shortName: "Moonwork Limited",
  };
  const nse = { ...bse, symbol: "MOONWORK.NS", canonicalSymbol: "MOONWORK", canonicalExchangeMic: "XNSE" };
  const isin = "INE99ZZ01015";
  host.searchTicker = async () => [bse, nse];
  const tables: Array<Record<string, string[]> | undefined> = [undefined, {}, { [isin]: ["MOONWORK", "999901", "share"] }];
  for (const table of tables) {
    const ranked = await rankResults(host, isin, [bse, nse], "Moonwork Ltd", table);
    assert.deepEqual(ranked.options[1]?.blocked, ["not-nse"]);
    if (!table) assert.equal(ranked.preselected, undefined);
  }
  const ranked = await rankResults(host, isin, [bse, nse], "Moonwork Ltd", { [isin]: ["", "999901", "share"] });
  assert.equal(ranked.options[ranked.preselected!]?.listing?.exchangeMic, "XBOM");
});

test("listings: malformed Blob date is reported as damaged and is not retried", async () => {
  let loads = 0;
  const host = sdkPort({ storage: { get: async () => null } } as unknown as Parameters<typeof sdkPort>[0], { has: () => true, async getBlob(path) {
    assert.equal(path, "dist/assets/exchange-listings.json");
    const date = "2026-12-12";
    return new Blob([JSON.stringify({ date: ++loads === 1 ? [date] : date, listings: {} })]);
  } });
  assert.equal((await rankResults(host, IND, [])).tableUnavailable, true);
  const ranked = await rankResults(host, IND, [{
    symbol: "EXIND.NS", canonicalSymbol: "EXIND", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY", shortName: "Example Industries Ltd",
  }], "Example Industries Ltd");
  assert.equal(ranked.tableDamaged, true);
  assert.equal(ranked.preselected, undefined);
  assert.deepEqual(ranked.options[0]?.blocked, []);
  assert.equal(loads, 1);
});

test("listings: an existing generic equity needs explicit review even for an exact ETF name", async () => {
  const { host } = world();
  const result = {
    symbol: "CLOUDETF.NS", canonicalSymbol: "CLOUDETF", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY", shortName: "Cloud ETF", existingAssetId: "asset-cloud",
  };
  for (const [isin, name] of [["INF000Z01018", "Cloud ETF"], ["INE99ZZ01015", "Cloud ETF"]]) {
    const ranked = await rankResults(host, isin!, [result], name);
    assert.deepEqual(ranked.options[0]?.blocked, []);
    assert.equal(ranked.options[0]?.kind, "unknown");
    assert.equal(ranked.preselected, undefined);
  }
});

test("listings: an exchange symbol assigned to another share class cannot be confirmed", async () => {
  const { host } = world();
  const result = {
    symbol: "MOONWORK-DVR.NS", canonicalSymbol: "MOONWORK-DVR", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY", shortName: "Moonwork Limited",
  };
  const table = { INE98ZZ01017: ["MOONWORK-DVR", "", "share"] };
  const ranked = await rankResults(host, "INE99ZZ01015", [result], "Moonwork Ltd", table);
  assert.deepEqual(ranked.options[0]?.blocked, ["other-isin"]);
  assert.equal(ranked.preselected, undefined);
});

test("listings: Yahoo share-class spelling matches the exchange symbol with provider-name evidence", async () => {
  const { host } = world();
  const result = {
    symbol: "MOONWORK-B.NS", canonicalSymbol: "MOONWORK.B", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY", shortName: "Moonwork Limited",
  };
  const isin = "INE99ZZ01015";
  const table = { [isin]: ["MOONWORK-B", "", "share"] };
  assert.equal((await rankResults(host, isin, [result], "Moonwork Ltd", table)).preselected, 0);
  assert.equal((await rankResults(host, isin, [result], "Cloudwork Ltd", table)).preselected, undefined);
});

test("listings: discovery reads ownership once for each merged result", async () => {
  const { host } = world();
  const result = {
    symbol: "999901.BO", canonicalSymbol: "999901", canonicalExchangeMic: "XBOM",
    currency: "INR", quoteType: "EQUITY", shortName: "Moonwork Limited",
  };
  host.searchTicker = async () => [result];
  const isin = "INE99ZZ01015";
  const table = { [isin]: ["", "999901", "share"] };
  let ownerReads = 0;
  host.hooks.push(({ name, phase, args }) => {
    if (name === "storageGet" && phase === "before" && String(args[0]).startsWith("listing:")) ownerReads++;
  });
  const ranked = await suggestListings(host, isin, "Moonwork Ltd", table);
  assert.equal(ranked.preselected, 0);
  assert.equal(ownerReads, 1);
});

test("listings: a share-class name tied to another ISIN cannot identify an unknown symbol", async () => {
  const { host } = world();
  const result = {
    symbol: "OTHER.NS", canonicalSymbol: "OTHER", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY", shortName: "Moonwork Limited",
  };
  const table = {
    INE98ZZ01017: ["MOONWORK-DVR", "", "share"],
  };
  const ranked = await rankResults(host, "INE99ZZ01015", [result], "Moonwork Ltd", table);
  assert.deepEqual(ranked.options[0]?.blocked, []);
  assert.equal(ranked.preselected, undefined);
});

test("listings: a BSE-only row selects its share over an opposite-kind NSE hit", async () => {
  const { host } = world();
  const isin = "INE99ZZ01015";
  const name = "Moonwork Limited";
  const table = { [isin]: ["", "999901", "share"] };
  const ranked = await rankResults(host, isin, [
    { symbol: "MOONWORK.NS", canonicalSymbol: "MOONWORK", canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "ETF", shortName: name },
    { symbol: "999901.BO", canonicalSymbol: "999901", canonicalExchangeMic: "XBOM", currency: "INR", quoteType: "EQUITY", shortName: name },
  ], name, table);
  assert.equal(ranked.options[0]?.kind, "differs");
  assert.equal(ranked.options[ranked.preselected!]?.listing?.exchangeMic, "XBOM");
});

test("listings: conflicting duplicate identities prevent preselection", async () => {
  const { host } = world();
  const isin = "INE99ZZ01015";
  const name = "Moonwork Limited";
  const table = { [isin]: ["MOONWORK", "", "share"] };
  const nse = { symbol: "MOONWORK.NS", canonicalSymbol: "MOONWORK", canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", shortName: name };
  for (const conflict of [{ shortName: "Cloudwork Limited" }, { canonicalSymbol: "MOONWORK-LTD" }, { canonicalExchangeMic: "XBOM" }]) {
    const duplicate = { ...nse, ...conflict };
    host.searchTicker = async () => [nse, duplicate];
    assert.equal((await suggestListings(host, isin, name, table)).preselected, undefined);
    const ranked = await rankResults(host, isin, [nse, duplicate], name, table);
    assert.equal(ranked.preselected, undefined);
    assert.equal(ranked.manualReason, "conflicting-results");
  }
});

test("listings: an unavailable table leaves search usable and retries the next lookup", async () => {
  const { host } = world();
  let loads = 0;
  host.loadExchangeTable = async () => {
    if (++loads === 1) throw new Error("asset unavailable");
    return { date: "2026-12-12", listings: {} };
  };
  const failed = await suggestListings(host, "INE000X01014", "Example Industries Ltd");
  assert.equal(failed.tableUnavailable, true);
  assert.equal(failed.preselected, undefined);
  assert.ok(failed.options.length > 0);
  assert.equal(failed.manualReason, "table-unavailable");
  const retried = await suggestListings(host, "INE000X01014");
  assert.equal(retried.tableUnavailable, undefined);
  assert.equal(retried.tableDate, "2026-12-12");
  assert.equal(retried.manualReason, "no-table-row");
  await suggestListings(host, "INE000X01014");
  assert.equal(loads, 2);
});

test("listings: even an exact table symbol and name need the right kind for preselection", async () => {
  const { host } = world();
  const isin = "INE99ZZ01015";
  const name = "Moonwork Limited";
  const table = { [isin]: ["MOONWORK", "", "share"] };
  for (const shortName of [name, "Made-up Fund"]) {
    const ranked = await rankResults(host, isin, [
      { symbol: "MOONWORK.NS", canonicalSymbol: "MOONWORK", canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "ETF", shortName },
    ], name, table);
    assert.equal(ranked.options[0]?.kind, "differs");
    assert.equal(ranked.preselected, undefined);
    assert.equal(ranked.manualReason, "unverified-kind");
  }
});

test("listings: a recovered table guards choices ranked before it loaded", async () => {
  const { host, deps } = world();
  const isin = "INE99ZZ01015";
  const nse = { symbol: "MOONWORK.NS", canonicalSymbol: "MOONWORK", canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", shortName: "Moonwork Limited" };
  const bse = { ...nse, symbol: "999901.BO", canonicalSymbol: "999901", canonicalExchangeMic: "XBOM" };
  host.loadExchangeTable = async () => { throw new Error("temporarily unavailable"); };
  const ranked = await rankResults(host, isin, [nse]);
  const bseRanked = await rankResults(host, isin, [bse], "", { [isin]: ["", "999901", "share"] });
  host.loadExchangeTable = async () => ({
    date: "2026-12-12",
    listings: { [isin]: ["OTHER", "999901", "share"], [IND]: ["MOONWORK", "", "share"] },
  });
  assert.deepEqual(await confirmListing(host, deps.locks, isin, ranked.options[0]), { ok: false, reason: "other-isin" });
  assert.deepEqual(await confirmListing(host, deps.locks, isin, bseRanked.options[0]), { ok: false, reason: "not-nse" });
  assert.equal(host.storage.size, 0);
});

test("listings: two exact provider hits leave the card unselected", async () => {
  const { host } = world();
  const result = { symbol: "EXIND.NS", canonicalSymbol: "EXIND", canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", shortName: "EXAMPLE INDUSTRIES LTD" };
  const ranked = await rankResults(host, IND, [{ ...result, providerId: "A" }, { ...result, providerId: "B" }], result.shortName);
  assert.equal(ranked.options.length, 2);
  assert.equal(ranked.preselected, undefined);
});

test("listings: automatic follow-ups never query an existing asset's symbol", async () => {
  const { host } = world();
  const local = {
    symbol: "PRIVATE-MADE-UP", canonicalSymbol: "PRIVATE-MADE-UP", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY", existingAssetId: "local-made-up",
  };
  const exact = { ...local, symbol: "EXIND.NS", canonicalSymbol: "EXIND", existingAssetId: undefined, shortName: "EXAMPLE INDUSTRIES LTD" };
  for (const found of [false, true]) {
    const queries: string[] = [];
    host.searchTicker = async (query) => {
      queries.push(query);
      return found ? [local, exact] : [local];
    };
    const ranked = await suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD");
    assert.ok(ranked.options.some(({ result }) => result.existingAssetId === local.existingAssetId));
    assert.ok(!queries.includes(local.symbol));
    if (found) assert.deepEqual(queries, ["EXIND"]);
  }
});

test("listings: an exact index hit does not stop the ISIN search", async () => {
  const { host } = world();
  const name = "EXAMPLE INDUSTRIES LTD";
  const share = { symbol: "EXIND.NS", canonicalSymbol: "EXIND", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY", shortName: name };
  const queries: string[] = [];
  host.searchTicker = async (query) => {
    queries.push(query);
    return query === IND ? [share] : [{ ...share, symbol: "EXINDEX", quoteType: "INDEX" }];
  };
  const ranked = await suggestListings(host, IND, name);
  assert.deepEqual(queries, ["EXIND", IND]);
  assert.ok(ranked.options.some(({ result, blocked }) => result.quoteType === "EQUITY" && blocked.length === 0));
});

test("listings: missing packaged asset and invalid JSON both require reinstall", async () => {
  for (const present of [false, true]) {
    let reads = 0;
    const host = sdkPort({} as Parameters<typeof sdkPort>[0], { has: () => present, async getBlob() {
      reads++;
      if (!present) throw new Error("not registered");
      return new Blob(["broken JSON"]);
    } });
    assert.equal((await rankResults(host, IND, [])).tableDamaged, true);
    assert.equal((await rankResults(host, IND, [])).tableDamaged, true);
    assert.equal(reads, Number(present));
  }
});

test("listings: an exact hit from the last symbol query skips the printed name", async () => {
  const { host } = world();
  const name = "EXAMPLE INDUSTRIES LTD";
  const share = { symbol: "EXIND.NS", canonicalSymbol: "EXIND", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY", shortName: name };
  const queries: string[] = [];
  host.searchTicker = async (query) => {
    queries.push(query);
    if (query === name) throw new Error("name lookup failed");
    if (query === IND) return [{ ...share, symbol: "EXALT.NS", canonicalSymbol: "EXALT" }];
    return query === "EXALT" ? [share] : [];
  };
  const ranked = await suggestListings(host, IND, name);
  assert.deepEqual(queries, ["EXIND", IND, "EXALT"]);
  assert.equal(ranked.options[ranked.preselected!]?.listing?.symbol, "EXIND");
});

test("listings: SDK asset methods retain their receiver", async () => {
  const assets = {
    path: "dist/assets/exchange-listings.json",
    has(path: string) { return path === this.path; },
    async getBlob(path: string) {
      assert.equal(path, this.path);
      return new Blob(['{"date":"2026-12-12","listings":{}}']);
    },
  };
  const host = sdkPort({} as Parameters<typeof sdkPort>[0], assets);
  assert.equal((await rankResults(host, IND, [])).tableDate, "2026-12-12");
});

test("listings: an empty statement name does not identify an ETF", async () => {
  const { host } = world();
  const ranked = await rankResults(host, ETF, [{
    symbol: "EXAMC.NS", canonicalSymbol: "EXAMC", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY", shortName: "...",
  }]);
  assert.equal(ranked.options[0]?.kind, "differs");
});

test("listings: repair preserves the exact saved mapping independently of the exchange table", async () => {
  const { repairListing } = await import("../src/host/index.ts");
  for (const exchangeMic of ["XBOM", "XNSE"]) {
    const { host, deps } = world();
    host.loadExchangeTable = async () => {
      if (exchangeMic === "XBOM") throw new Error("unavailable");
      return { date: "2026-12-12", listings: { [POW]: ["SAVED", "", "share"] } };
    };
    const mapping = { symbol: "SAVED", exchangeMic, quoteCcy: "INR", instrumentType: "EQUITY" };
    const key = listingKey(IND);
    host.storage.set(key, serializeListing(mapping));
    assert.deepEqual(await repairListing(host, deps.locks, IND, { ...mapping, symbol: "OTHER" }), { ok: false, reason: "changed" });
    assert.equal(host.storage.has(listingOwnerKey(exchangeMic, mapping.symbol)), false);
    assert.deepEqual(await repairListing(host, deps.locks, IND, mapping), { ok: true, listing: mapping });
    assert.equal(host.storage.get(key), serializeListing(mapping));
    assert.equal(host.storage.get(listingOwnerKey(exchangeMic, mapping.symbol)), IND);
  }
});

test("listings: an asset changed during indexing prevents the owner repair write", async () => {
  const { repairListing, INDEX_KEY } = await import("../src/host/index.ts");
  for (const confirm of [false, true]) {
    const { host, deps } = world();
    const asset = host.addAsset({ symbol: "EXIND" });
    const listing = { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: asset.id };
    host.storage.set(listingKey(IND), serializeListing(listing));
    const ranked = await suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD");
    host.hooks.push(({ name, phase, args }) => {
      if (name === "storageSet" && phase === "after" && args[0] === INDEX_KEY) asset.symbol = "MOVED";
    });
    const result = confirm
      ? await confirmListing(host, deps.locks, IND, ranked.options[0]!)
      : await repairListing(host, deps.locks, IND, listing);
    assert.deepEqual(result, { ok: false, reason: "changed" });
    assert.equal(host.storage.has(listingOwnerKey("XNSE", "EXIND")), false);
  }
});

test("listings: repair keeps a deleted binding for Check Screen and refuses an unreadable asset", async () => {
  const { repairListing, clearDeletedAsset, readListing } = await import("../src/host/index.ts");
  for (const deleted of [true, false]) {
    const { host, deps } = world();
    const asset = host.addAsset({ symbol: "EXIND" });
    const listing = { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: asset.id };
    host.storage.set(listingKey(IND), serializeListing(listing));
    host.build = "web";
    if (deleted) host.deleteAsset(asset.id);
    else host.assetProfile = async () => { throw new Error("unreadable"); };
    assert.deepEqual(await repairListing(host, deps.locks, IND, listing),
      deleted ? { ok: true, listing } : { ok: false, reason: "changed" });
    assert.equal(host.storage.has(listingOwnerKey("XNSE", "EXIND")), deleted);
    assert.deepEqual(await readListing(host, IND), listing);
    if (deleted) {
      assert.deepEqual(await clearDeletedAsset(host, deps.locks, IND), { ok: true });
      const { assetId, ...unbound } = listing;
      assert.deepEqual(await readListing(host, IND), unbound);
    }
  }
});

test("listings: BSE confirmation refuses a different scrip from the loaded row", async () => {
  const { host, deps } = world();
  host.loadExchangeTable = async () => ({ date: "2026-12-12", listings: { [IND]: ["", "999901", "share"] } });
  const result = { symbol: "999902.BO", canonicalSymbol: "999902", canonicalExchangeMic: "XBOM",
    currency: "INR", quoteType: "EQUITY" };
  const ranked = await rankResults(host, IND, [result]);
  assert.deepEqual(ranked.options[0]?.blocked, ["bse-scrip"]);
  assert.deepEqual(await confirmListing(host, deps.locks, IND, { ...ranked.options[0]!, blocked: [] }),
    { ok: false, reason: "bse-scrip" });
  assert.equal(host.storage.has(listingKey(IND)), false);
  const { repairListing } = await import("../src/host/index.ts");
  const saved = ranked.options[0]!.listing!;
  host.storage.set(listingKey(IND), serializeListing(saved));
  assert.deepEqual(await repairListing(host, deps.locks, IND, saved), { ok: true, listing: saved });
  const ownerKey = listingOwnerKey("XBOM", saved.symbol);
  assert.equal(host.storage.get(ownerKey), IND);
  host.storage.delete(ownerKey);
  assert.deepEqual(await confirmListing(host, deps.locks, IND, ranked.options[0]!), { ok: true, listing: saved });
  assert.equal(host.storage.get(ownerKey), IND);
});

test("listings: an exact existing asset stops discovery, preselected only when its name agrees", async () => {
  const { host } = world();
  const asset = host.addAsset({ symbol: "EXIND", name: "EXAMPLE INDUSTRIES LTD" });
  const original = host.searchTicker.bind(host);
  host.searchTicker = async (query) => {
    assert.equal(query, "EXIND");
    return original(query);
  };
  const ranked = await suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD");
  assert.equal(ranked.options[0]?.kind, "unknown");
  assert.equal(ranked.preselected, 0, "the table gives this ticker to this ISIN alone, so its unknown kind says nothing against it");
  asset.name = "EXAMPLE OTHER LTD";
  const other = await suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD");
  assert.deepEqual([other.preselected, other.manualReason], [undefined, "different-name"]);
  delete asset.name;
  assert.equal((await suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD")).preselected, undefined, "one with no name yet shows only its ticker");
});

test("listings: an existing asset is preselected only when an import could use it, under a name of its own, and it's the only one on its ticker", async () => {
  const name = "EXAMPLE INDUSTRIES LTD";
  const ranked = async (assets: Parameters<FakeHost["addAsset"]>[0][], printed = name, isin = IND) => {
    const { host } = world();
    for (const asset of assets) host.addAsset(asset);
    return suggestListings(host, isin, printed);
  };
  assert.equal((await ranked([{ symbol: "EXIND", name }])).preselected, 0);
  // Priced by hand, the import refuses it.
  assert.equal((await ranked([{ symbol: "EXIND", name, quoteMode: "MANUAL" }])).preselected, undefined);
  // Wealthfolio would respell these, so their trades would land on another asset.
  for (const symbol of ["exind", "EXIND.NS"]) assert.equal((await ranked([{ symbol, name }])).preselected, undefined, symbol);
  // Two on one ticker, spelled apart: which one, the user says, though only one has the name and could be used.
  assert.equal((await ranked([{ symbol: "EXIND", name }, { symbol: "exind", name: "EXAMPLE OTHER LTD" }])).preselected, undefined);
  // An ID the add-on couldn't record.
  assert.equal((await ranked([{ id: "a".repeat(62), symbol: "EXIND", name }])).preselected, undefined);
  // An asset of another type on that ticker: the trades would go to a new one.
  // (Its display code keeps the provider's own result for the ticker out, so it's the only one.)
  const index = await ranked([{ symbol: "EXIND", name, instrumentType: "INDEX", displayCode: "EXIND.NS" }]);
  assert.deepEqual([index.options.length, index.options[0].result.isExisting, index.preselected], [1, true, undefined]);
  // A name of its own that reads like part of its display code is still a name.
  assert.equal((await ranked([{ symbol: "EXIND", name: "EXAMPLE", displayCode: "EXAMPLE.NS" }], "EXAMPLE LTD")).preselected, 0);
  // A display code that reads like the name is still no name, however it's padded (U+0085 is space to Wealthfolio, not to JavaScript).
  assert.equal((await ranked([{ symbol: "EXIND", displayCode: "\u0085EXIND\u0085" }], "EXIND LTD")).preselected, undefined);
  assert.equal((await ranked([{ symbol: "EXIND", displayCode: ` ${name} ` }])).preselected, undefined);
  // On BSE, for a security that trades only there.
  const bse = async (asset: Parameters<FakeHost["addAsset"]>[0]) => {
    const { host } = world();
    host.loadExchangeTable = async () => ({ date: "2026-12-12", listings: { [IND]: ["", "999902", "share"] } }) as never;
    host.addAsset({ exchangeMic: "XBOM", ...asset });
    return suggestListings(host, IND, name);
  };
  const kept = await bse({ symbol: "999902", name });
  assert.deepEqual([kept.preselected, kept.options[0].listing?.exchangeMic, kept.options[0].kind], [0, "XBOM", "unknown"]);
  assert.equal((await bse({ symbol: "999902", name: "EXAMPLE OTHER LTD" })).preselected, undefined);
  assert.equal((await bse({ symbol: "999902" })).preselected, undefined);
  // Without a name, Wealthfolio gives its ticker as one: that isn't the statement's name, even when it reads alike.
  assert.equal((await ranked([{ symbol: "EXIND" }], "EXIND LTD")).preselected, undefined);
});

test("listings: a result of another kind still has to be picked, and so does an existing asset on another ticker", async () => {
  const { host } = world();
  const name = "EXAMPLE INDUSTRIES LTD";
  const result = { symbol: "EXIND.NS", canonicalSymbol: "EXIND", canonicalExchangeMic: "XNSE", currency: "INR", quoteType: "EQUITY", longName: name };
  const fund = (await rankResults(host, "INE000X01014", [{ ...result, quoteType: "ETF" }], name));
  assert.deepEqual([fund.options[0].kind, fund.preselected], ["differs", undefined]);
  const moved = await rankResults(host, "INE000X01014", [{ ...result, symbol: "EXOLD.NS", canonicalSymbol: "EXOLD", isExisting: true, existingAssetId: "asset-old" }], name);
  assert.deepEqual([moved.options[0].kind, moved.preselected], ["unknown", undefined]);
});

test("listings: same-listing confirmation restores ownership for a deleted binding", async () => {
  const { host, deps } = world();
  host.build = "web";
  const asset = host.addAsset({ symbol: "EXIND" });
  const ranked = await suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD");
  const option = ranked.options[0]!;
  const listing = { ...option.listing!, assetId: asset.id };
  host.storage.set(listingKey(IND), serializeListing(listing));
  host.deleteAsset(asset.id);
  assert.deepEqual(await confirmListing(host, deps.locks, IND, option), { ok: true, listing });
  assert.equal(host.storage.get(listingOwnerKey("XNSE", "EXIND")), IND);
});

test("listings: repair refuses an intervening clear even when ownership was restored", async () => {
  const { repairListing } = await import("../src/host/index.ts");
  const { host, deps } = world();
  host.build = "web";
  const asset = host.addAsset({ symbol: "EXIND" });
  host.deleteAsset(asset.id);
  const listing = { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" };
  const saved = { ...listing, assetId: asset.id };
  const key = listingKey(IND);
  const ownerKey = listingOwnerKey("XNSE", "EXIND");
  host.storage.set(key, serializeListing(saved));
  host.hooks.push(({ name, phase, args }) => {
    if (name === "storageGet" && phase === "before" && args[0] === ownerKey) {
      host.storage.set(key, serializeListing(listing));
      host.storage.set(ownerKey, IND);
    }
  });
  assert.deepEqual(await repairListing(host, deps.locks, IND, saved), { ok: false, reason: "changed" });
  assert.equal(host.storage.get(key), serializeListing(listing));
});

test("listings: conflicting exact names stop discovery without preselection", async () => {
  const { host } = world();
  host.searchTicker = async (query) => {
    assert.equal(query, "EXIND");
    const result = { symbol: "EXIND.NS", canonicalSymbol: "EXIND", canonicalExchangeMic: "XNSE",
      currency: "INR", quoteType: "EQUITY", shortName: "EXAMPLE INDUSTRIES LTD" };
    return [result, { ...result, shortName: "ANOTHER EXAMPLE LTD" }];
  };
  const ranked = await suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD");
  assert.deepEqual(ranked.options[0]?.blocked, []);
  assert.equal(ranked.preselected, undefined);
});

test("listings: first-run ranking allows the saved BSE scrip to be reconfirmed", async () => {
  const { host } = world();
  const result = { symbol: "999902.BO", canonicalSymbol: "999902", canonicalExchangeMic: "XBOM",
    currency: "INR", quoteType: "EQUITY" };
  const table = { [IND]: ["", "999901", "share"] };
  const saved = { symbol: "999902", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "EQUITY" };
  assert.deepEqual((await rankResults(host, IND, [result], "", table)).options[0]?.blocked, ["bse-scrip"]);
  assert.deepEqual((await rankResults(host, IND, [result], "", table, saved)).options[0]?.blocked, []);
});

test("listings: retiring discovery during a held query prevents follow-up queries", async () => {
  const { host } = world();
  let active = true;
  let entered!: () => void;
  let release!: () => void;
  const searching = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const queries: string[] = [];
  host.searchTicker = async (query) => {
    queries.push(query);
    entered();
    await held;
    return [];
  };
  const lookup = suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD", undefined, undefined, () => active);
  await searching;
  active = false;
  release();
  await lookup;
  assert.deepEqual(queries, ["EXIND"]);
});

test("listings: Clear refuses a deleted successor binding", async () => {
  const { clearDeletedAsset } = await import("../src/host/index.ts");
  const { host, deps } = world();
  host.build = "web";
  const old = host.addAsset({ symbol: "EXIND" });
  const next = host.addAsset({ symbol: "EXIND" });
  host.deleteAsset(old.id);
  host.deleteAsset(next.id);
  const expected = { symbol: "EXIND", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: old.id };
  const key = listingKey(IND);
  const successor = serializeListing({ ...expected, assetId: next.id });
  host.storage.set(key, successor);
  assert.deepEqual(await clearDeletedAsset(host, deps.locks, IND, expected), { ok: false, reason: "changed" });
  assert.equal(host.storage.get(key), successor);
});

test("listings: a saved BSE match stops discovery on a dual-venue row", async () => {
  const { host } = world();
  const saved = { symbol: "999901", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "EQUITY" };
  host.searchTicker = async (query) => {
    assert.equal(query, "EXIND");
    return [{ symbol: "999901.BO", canonicalSymbol: saved.symbol, canonicalExchangeMic: saved.exchangeMic,
      currency: "INR", quoteType: "EQUITY" }];
  };
  const result = await suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD", { [IND]: ["EXIND", "999901", "share"] }, saved);
  assert.deepEqual(result.options[0]?.blocked, []);
});

test("listings: a saved BSE listing can be selected despite a table reassignment", async () => {
  const { host } = world();
  const saved = { symbol: "999901", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "EQUITY" };
  const result = { symbol: "999901.BO", canonicalSymbol: saved.symbol, canonicalExchangeMic: saved.exchangeMic,
    currency: "INR", quoteType: "EQUITY" };
  const table = { [IND]: ["", "999902", "share"], [POW]: ["", "999901", "share"] };
  assert.deepEqual((await rankResults(host, IND, [result], "", table, saved)).options[0]?.blocked, []);
  host.storage.set(listingKey(POW), serializeListing(saved));
  host.storage.set(listingOwnerKey("XBOM", saved.symbol), POW);
  assert.deepEqual((await rankResults(host, IND, [result], "", table, saved)).options[0]?.blocked, ["listing-taken"]);
});

test("listings: discovery uses a mapping saved during a held query", async () => {
  const { host } = world();
  const saved = { symbol: "999901", exchangeMic: "XBOM", quoteCcy: "INR", instrumentType: "EQUITY" };
  let mapping: typeof saved | undefined;
  host.searchTicker = async (query) => {
    assert.equal(query, "EXIND");
    await Promise.resolve();
    mapping = saved;
    return [{ symbol: "999901.BO", canonicalSymbol: saved.symbol, canonicalExchangeMic: saved.exchangeMic,
      currency: "INR", quoteType: "EQUITY" }];
  };
  const result = await suggestListings(host, IND, "EXAMPLE INDUSTRIES LTD",
    { [IND]: ["EXIND", saved.symbol, "share"] }, () => mapping);
  assert.deepEqual(result.options[0]?.blocked, []);
});

test("listings: an NSE block-deal series is blocked and a full hyphenated ticker stays eligible", async () => {
  const { host, deps: { locks } } = world();
  const quote = (symbol: string) => ({
    symbol, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", currency: "INR",
    quoteType: "EQUITY", shortName: "Example Industries Ltd",
  });
  const normal = quote("EXAMPLE-AUTO");
  const block = quote("EXAMPLE-AUTO-BL");
  const ranked = await rankResults(host, IND, [block, normal], "Example Industries Ltd", {
    [IND]: [normal.symbol, "", "share"],
  });
  assert.deepEqual(ranked.options.map((option) => option.blocked), [["block-deal"], []]);
  assert.equal(ranked.preselected, 1);
  const unlisted = await rankResults(host, IND, [normal, block], "", {});
  assert.deepEqual(unlisted.options.map((option) => option.blocked), [[], ["block-deal"]]);
  const actualBlock = await rankResults(host, IND, [quote("EXIND-BL")]);
  assert.deepEqual(await confirmListing(host, locks, IND, { ...actualBlock.options[0], blocked: [] }), {
    ok: false, reason: "block-deal",
  });
});

test("listings: foreign-base block deals cannot be selected, but an exact saved mapping can regain ownership", async () => {
  const { host, deps: { locks } } = world();
  const result = {
    symbol: "EXPOW-BL", canonicalSymbol: "EXPOW-BL", canonicalExchangeMic: "XNSE",
    currency: "INR", quoteType: "EQUITY",
  };
  const { options: [option] } = await rankResults(host, IND, [result]);
  assert.deepEqual(option.blocked, ["block-deal"]);
  assert.deepEqual(await confirmListing(host, locks, IND, { ...option, blocked: [] }), { ok: false, reason: "block-deal" });
  const verified = await rankResults(host, IND, [result], "", { [IND]: ["EXPOW-BL", "", "share"] });
  assert.deepEqual(verified.options[0].blocked, []);
  const saved = option.listing!;
  host.storage.set(listingKey(IND), serializeListing(saved));
  const ownerKey = listingOwnerKey(saved.exchangeMic, saved.symbol);
  const exact = host.storage.get(listingKey(IND));
  assert.deepEqual(await repairListing(host, locks, IND, saved), { ok: true, listing: saved });
  assert.equal(host.storage.get(ownerKey), IND);
  host.storage.delete(ownerKey);
  assert.deepEqual(await confirmListing(host, locks, IND, option), { ok: true, listing: saved });
  assert.equal(host.storage.get(ownerKey), IND);
  assert.equal(host.storage.get(listingKey(IND)), exact);
});

test("evaluation blocks new trades on an unbound legacy block deal but allows submitted recovery and bound listings", async () => {
  const { answerFirstRun } = await import("./support/host-world.ts");
  const w = world();
  const statement = statementOf(["transaction-statement", "bank-book", "open-lots", "capital-gain-loss", "portfolio-appraisal", "capital-register"]
    .map((name) => `s01-inception/${name}.csv`));
  const accountId = await answerFirstRun(w, statement);
  const symbol = "EXIND-BL";
  const listing = { symbol, exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY" };
  w.host.storage.set(listingKey(IND), serializeListing(listing));
  w.host.storage.set(listingOwnerKey("XNSE", symbol), IND);
  const evaluate = () => evaluateDrop(w.deps, accountId, statement);
  const blocked = (evaluation: Awaited<ReturnType<typeof evaluate>>) =>
    evaluation.blockers.some(({ code }) => code === "listing-block-deal");
  const initial = await evaluate();
  assert.equal(blocked(initial), true);
  assert.equal(initial.importable, false);
  const batch = { from: statement.period.from, to: statement.period.to, planHash: initial.analysis!.planHash };
  const record: AccountRecord = {
    fingerprint: [...w.host.storage.keys()].find((key) => key.startsWith("client:"))!.slice("client:".length),
    timezone: TZ, generation: "g-1", to: null, digest: digestOf([], null), intervalDates: [], batch,
  };
  const setRecord = (value: AccountRecord) => w.host.storage.set(accountKey(accountId), serializeRecord(value));
  setRecord(record);
  const staged = await evaluate();
  assert.equal(blocked(staged), true, "staging alone has sent no trades");
  const guidance = blockerText(staged.blockers.find(({ code }) => code === "listing-block-deal")!);
  assert.equal(guidance, blockerText(initial.blockers.find(({ code }) => code === "listing-block-deal")!));
  assert.match(guidance, /NSE block-deal ticker.*Settings → Confirmed listings/);
  assert.equal(await changeBlock(w.host, listing, w.deps), "open-batch");
  setRecord({ ...record, forgetting: true });
  assert.equal(await changeBlock(w.host, listing, w.deps), "forgetting");
  for (const settled of [undefined, true] as const) {
    setRecord({ ...record, batch: { ...batch, submittedAt: w.clock.now(), submissionId: "sub-1", ...(settled ? { settled } : {}) } });
    const recovery = await evaluate();
    assert.equal(recovery.record.kind, "ok");
    assert.equal(recovery.analysis?.batch.kind, "recovery");
    assert.equal(blocked(recovery), false);
    if (settled) assert.equal(recovery.importable, true);
  }
  const ownerKey = listingOwnerKey("XNSE", symbol);
  w.host.storage.delete(ownerKey);
  assert.equal((await evaluate()).importable, false);
  assert.deepEqual(await repairListing(w.host, w.deps.locks, IND, listing), { ok: true, listing });
  const repaired = await evaluate();
  assert.equal(repaired.importable, true);
  const { importDrop } = await import("../src/host/index.ts");
  assert.equal((await importDrop(w.deps, repaired)).kind, "imported");
  const completed = await readRecord(w.host, accountId);
  assert.equal(completed.kind, "ok");
  assert.equal(completed.kind === "ok" && completed.record.batch, undefined);
  assert.equal(blocked(await evaluate()), false);
});
