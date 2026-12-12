import { KeyedQueue, SALT_KEY } from "../src/host/index.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CHECK_IDS } from "../src/core/index.ts";
import { offlineProof } from "../spike/proof-offline.ts";

import { FakeHost } from "../src/host/fake.ts";

const now = Date.UTC(2027, 5, 1);
const first = "s01-inception";
const next = "s03-next-day";
const sentinel = "ZZZ_PROOF_PRIVATE_SENTINEL";
const copy = (name: string, root: string) => cp(join("tests/fixtures", name), join(root, name), { recursive: true });

test("offline proof stops after an abort during the first CSV read", async (t) => {
  const root = await mkdtemp("/var/tmp/pms-proof-fixtures-");
  t.after(() => rm(root, { recursive: true, force: true }));
  await copy(first, root);
  await mkdir(join(root, "zz-empty"));
  const sample = await open(join(root, first, (await readdir(join(root, first)))[0]));
  const prototype = Object.getPrototypeOf(sample);
  const read = prototype.read;
  await sample.close();
  const controller = new AbortController();
  let reads = 0;
  let closed = false;
  t.mock.method(prototype, "read", async function (this: typeof sample, ...args: unknown[]) {
    const close = this.close.bind(this);
    this.close = async () => {
      await close();
      closed = true;
    };
    await Reflect.apply(read, this, args);
    reads++;
    controller.abort(new Error("interrupted"));
    throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  });
  await assert.rejects(offlineProof(root, now, controller.signal), (error) => {
    assert.equal(error, controller.signal.reason);
    assert.equal(closed, true, "the input handle close fulfilled");
    return true;
  });
  assert.equal(reads, 1);
});

test("offline proof dispatches a pending native signal before evaluating the next drop", async (t) => {
  const root = await mkdtemp("/var/tmp/pms-proof-fixtures-");
  t.after(() => rm(root, { recursive: true, force: true }));
  await copy(first, root);
  await copy(next, root);
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("interrupted"));
  process.on("SIGTERM", interrupt);
  t.after(() => process.off("SIGTERM", interrupt));
  const timezone = FakeHost.prototype.timezone;
  let sent = false;
  let secondStarted = false;
  const run = KeyedQueue.prototype.run;
  t.mock.method(KeyedQueue.prototype, "run", function <T>(this: KeyedQueue, key: string, task: () => Promise<T>) {
    if (sent && key === SALT_KEY) secondStarted = true;
    return run.call(this, key, task);
  });
  t.mock.method(FakeHost.prototype, "timezone", function (this: FakeHost) {
    if (!sent && new Error().stack?.includes("at evaluateDrop ")) {
      sent = true;
      process.kill(process.pid, "SIGTERM");
    }
    return timezone.call(this);
  });
  await assert.rejects(offlineProof(root, now, controller.signal), { message: "interrupted" });
  assert.equal(sent, true);
  assert.equal(secondStarted, false);
});

test("offline proof dispatches a pending signal before returning the final report", async (t) => {
  const root = await mkdtemp("/var/tmp/pms-proof-fixtures-");
  t.after(() => rm(root, { recursive: true, force: true }));
  await copy(first, root);
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("interrupted"));
  process.on("SIGTERM", interrupt);
  t.after(() => process.off("SIGTERM", interrupt));
  const addonRows = FakeHost.prototype.addonRows;
  t.mock.method(FakeHost.prototype, "addonRows", function (this: FakeHost, id: string) {
    process.kill(process.pid, "SIGTERM");
    return addonRows.call(this, id);
  });
  await assert.rejects(offlineProof(root, now, controller.signal), { message: "interrupted" });
});

test("proof replay imports the first drop and then applies the next drop to its state", async (t) => {
  const root = await mkdtemp("/var/tmp/pms-proof-fixtures-");
  t.after(() => rm(root, { recursive: true, force: true }));
  await copy(first, root);
  const solo = await offlineProof(root, now);
  assert.deepEqual(solo.periods, ["These files cover 16/11/2026 to 19/11/2026."]);
  assert.deepEqual(solo.drops[0], {
    drop: 1,
    fileCount: 6,
    parser: { reports: { bankBook: 1, capitalGainLoss: 1, capitalRegister: 1, openLots: 1, portfolioAppraisal: 1, transactionStatement: 1 }, refusals: [] },
    checks: CHECK_IDS.map((check) => ({ check, status: check === "C11" ? "not-checked" : "pass", refusals: [] })),
    refusals: [],
    hostRefusals: [],
    activities: { DEPOSIT: 2, BUY: 6, FEE: 8, CREDIT: 2, SELL: 2 },
    importable: true,
    outcome: "imported",
  });
  assert.equal(solo.accounts.length, 1);
  assert.equal(solo.accounts[0].activities.length, 20);
  assert.deepEqual(solo.input[0].buffers.map(({ name }) => name), Array.from({ length: 6 }, (_, i) => `file-${i + 1}.csv`));
  const { reportConsoleMatches } = await import("../spike/proof-privacy.ts");
  assert.equal(await reportConsoleMatches(root, [{ text: "upload file-1.csv", level: "log", source: "host-page" }], solo.input), 1);

  await copy(next, root);
  const sequence = await offlineProof(root, now);
  assert.equal(sequence.periods[1], "These files cover 20/11/2026 to 25/11/2026.");
  assert.deepEqual(sequence.drops[0], solo.drops[0]);
  const second = sequence.drops[1];
  assert.equal(second.drop, 2);
  assert.equal(second.fileCount, 4);
  assert.deepEqual(second.parser.refusals, []);
  assert.deepEqual(second.checks.map((c) => c.check), CHECK_IDS);
  assert.deepEqual(second.activities, { FEE: 3, BUY: 1, CREDIT: 1, SELL: 1 });
  assert.equal(second.importable, true);
  assert.equal(second.outcome, "imported");
  assert.equal(sequence.accounts.length, 1);
  assert.equal(sequence.accounts[0].activities.length, 26);
  assert.deepEqual(Object.values(sequence.symbols), ["PROOF01", "PROOF02", "PROOF03"]);
});

test("empty drop subfolders are refused with a fixed code", async (t) => {
  const root = await mkdtemp("/var/tmp/pms-proof-fixtures-");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, sentinel));
  await assert.rejects(offlineProof(root, now), { message: "empty-drop" });
});

test("proof reports only projected fields for refused input, even with private text present", async (t) => {
  const root = await mkdtemp("/var/tmp/pms-proof-fixtures-");
  t.after(() => rm(root, { recursive: true, force: true }));
  await copy(first, root);
  const source = join(root, first, "bank-book.csv");
  const changed = join(root, first, `${sentinel}.csv`);
  await rename(source, changed);
  const body = await readFile(changed, "utf8");
  await writeFile(changed, body.replace(/^[^\n]*/, sentinel));
  const { drops, input } = await offlineProof(root, now);
  assert.equal(input[0].texts.some((text) => typeof text === "string" && text.includes(sentinel)), true);
  const report = JSON.stringify(drops);
  assert.equal(report.includes(sentinel), false);
  assert.deepEqual(drops[0].parser.refusals.map(({ code }) => code), ["field-count"]);
  assert.equal(drops[0].checks[0].status, "fail");
  assert.equal(drops[0].checks[1].status, "not-checked");
  assert.equal(drops[0].importable, false);
  assert.equal(drops[0].outcome, "refused");
  assert.deepEqual(drops[0].activities, {});
});

test("proof keeps a client code out of an importable report", async (t) => {
  const root = await mkdtemp("/var/tmp/pms-proof-fixtures-");
  t.after(() => rm(root, { recursive: true, force: true }));
  await copy(first, root);
  const dir = join(root, first);
  const baseline = await offlineProof(root, now);
  const code = baseline.input[0].parsed.statement!.clientCode;
  for (const file of (await readdir(dir)).filter((name) => name.endsWith(".csv"))) {
    const path = join(dir, file);
    const text = await readFile(path, "utf8");
    await writeFile(path, text.split(code).join(sentinel));
  }
  const proof = await offlineProof(root, now);
  assert.equal(proof.input[0].parsed.statement?.clientCode, sentinel);
  assert.equal(JSON.stringify(proof.drops).includes(sentinel), false);
  assert.deepEqual(proof.drops, baseline.drops);
});

test("proof writes private console details only with the flag and always prints just the count", async (t) => {
  const fileName = `${sentinel}-FILE.csv`;
  const name = `${sentinel} "QUOTED"`;
  const isin = "INE000X01014";
  const clientCode = "ZZ9999";
  const lines = [
    { source: "add-on-frame", level: "warning", text: `message ${name} and 1,234.56` },
    { source: "host-page", level: "error", text: `message ${fileName}` },
    { source: "host-page", level: "log", text: "day 2026-11-16" },
    { source: "host-page", level: "log", text: "whole integer (98765)." },
    { source: "add-on-frame", level: "info", text: `message ${isin} and ${clientCode}` },
    { source: "host-page", level: "log", text: "short counts 0, 1, 3, 12 and 123" },
    { source: "host-page", level: "log", text: "amounts 11,234.56, 1,234.567 and 198765" },
    { source: "host-page", level: "log", text: "version 1.987654.0" },
  ];
  const script = `
    import { readFileSync } from "node:fs";
    import { reportConsoleMatches } from "./spike/proof-privacy.ts";
    const { lines, name, isin, clientCode, fileName } = JSON.parse(readFileSync(0, "utf8"));
    const text = 'header\\n"' + name.replace(/"/g, '""') + '","1,234.56",98765,0,1,3,12,123,2026-11-16\\n"multi\\nline"\\n' + isin + ',' + clientCode;
    const input = [
      { names: [], texts: [], buffers: [], parsed: {} },
      { names: ["other.csv", fileName], texts: ["header", text], buffers: [], parsed: { statement: { clientCode, isinByName: new Map([[name, isin]]) } } },
    ];
    console.log(JSON.stringify({ consoleMatches: await reportConsoleMatches(process.argv[1], lines, input) }));
  `;
  const input = JSON.stringify({ lines, name, isin, clientCode, fileName });
  const { PMS_PROOF_DEBUG_CONSOLE: _inherited, ...env } = process.env;
  for (const debug of [false, true]) {
    const root = await mkdtemp("/var/tmp/pms-proof-console-test-");
    t.after(() => rm(root, { recursive: true, force: true }));
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script, root], {
      env: debug ? { ...env, PMS_PROOF_DEBUG_CONSOLE: "1" } : env,
      encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"],
    });
    assert.equal(out, '{"consoleMatches":5}\n');
    const file = join(root, "console-matches.json");
    if (!debug) {
      await assert.rejects(stat(file), { code: "ENOENT" });
      continue;
    }
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const pos = { drop: 2, file: 2 };
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [
      { ...lines[0], matches: [{ value: name, kind: "name", ...pos, row: 2 }, { value: "1,234.56", kind: "decimal-cell", ...pos, row: 2 }] },
      { ...lines[1], matches: [{ value: fileName, kind: "file-name", ...pos }, { value: fileName.slice(0, -4), kind: "file-name", ...pos }] },
      { ...lines[2], matches: [{ value: "2026-11-16", kind: "other-cell", ...pos, row: 2 }] },
      { ...lines[3], matches: [{ value: "98765", kind: "decimal-cell", ...pos, row: 2 }] },
      { ...lines[4], matches: [{ value: isin, kind: "isin", ...pos, row: 4 }, { value: clientCode, kind: "client-code", ...pos, row: 4 }] },
    ]);
  }
});

test("proof indexes short text, malformed input and the forms the importer uses", async (t) => {
  const { reportConsoleMatches } = await import("../spike/proof-privacy.ts");
  const root = await mkdtemp("/var/tmp/pms-proof-index-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = process.env.PMS_PROOF_DEBUG_CONSOLE;
  process.env.PMS_PROOF_DEBUG_CONSOLE = "1";
  try {
    const isin = "INE000X01014";
    const malformed = Buffer.concat([Buffer.from("header\n"), Buffer.from([255]), Buffer.from(",INVALID_UTF8_SENTINEL")]);
    const samples = [
      ["short AX", "name"],
      ["INVALID_UTF8_SENTINEL", "other-cell"],
      ["account 12", "client-code"],
      ["CLEAN NAME", "name"],
      [isin, "isin"],
      ["saved private-stem", "file-name"],
      ["total 1234.5", "decimal-cell"],
      ["total 123456.78", "decimal-cell"],
      ["stack args", "decimal-cell"],
    ];
    const actual = samples.map(([text]) => ({
      source: "host-page" as const, level: "log", text, ...(text === "stack args" ? { args: ["[98765,12]"] } : {}),
    }));
    assert.equal(await reportConsoleMatches(root, actual, [{
      names: ["private-stem.csv", "other.csv"],
      texts: [`Account : ZZ_TEST     PRIVATE_CAPTION\n12,AX,Clean   Name-${isin},suffix ${isin},"1,234.50","1,23,456.78",98765`, { refused: "invalid-utf8" }],
      buffers: [{ name: "file-1.csv", buffer: Buffer.alloc(0) }, { name: "file-2.csv", buffer: malformed }],
      parsed: { statement: { clientCode: "12", isinByName: new Map([["AX", isin], ["CLEAN NAME", isin]]) } },
    }]), samples.length);
    const entries = JSON.parse(await readFile(join(root, "console-matches.json"), "utf8"));
    for (const [i, [text, kind]] of samples.entries()) {
      assert.equal(entries[i].text, text);
      assert.ok(entries[i].matches.some((match: { kind: string }) => match.kind === kind), text);
    }
  } finally {
    if (original === undefined) delete process.env.PMS_PROOF_DEBUG_CONSOLE;
    else process.env.PMS_PROOF_DEBUG_CONSOLE = original;
  }
});


test("default console scan matches printed numeric forms with digit boundaries", async (t) => {
  const { reportConsoleMatches } = await import("../spike/proof-privacy.ts");
  const original = process.env.PMS_PROOF_DEBUG_CONSOLE;
  delete process.env.PMS_PROOF_DEBUG_CONSOLE;
  t.after(() => {
    if (original !== undefined) process.env.PMS_PROOF_DEBUG_CONSOLE = original;
  });
  const matches = (value: string, text: string) => reportConsoleMatches("", [{ source: "host-page", level: "log", text }], [
    { names: [], buffers: [], texts: [`"${value}"`], parsed: {} },
  ]);
  const hits = [
    ["98765", "[12,98765]"], ["98765", "[98765,12]"], ["987.65", "[12,987.65]"],
    ["-98765", "12345--98765"], ["0.98765", "balance...98765"],
    ["0.00000001", "1e-8"], ["0.00000001", "1E-8"], ["0.00000001", "+1e-8"], ["100000", "1e+5"],
    ["1000000000000000000000", "1e+21"], ["10e9007199254740993", "1E+9007199254740994"],
    ["  +01234.5000  ", "+01234.5000"], ["1,234.50", "1234.5"],
    ["12345678.9", "1,23,45,678.9"], ["12345678.9", "12,345,678.9"], ["12.3456", "12.35"],
    ["9007199254740993", "9007199254740992"], ["9007199254740993.000", "9007199254740993"],
    ["98765", "α98765"], ["98765", "198765 and 98765"], ["13.1", "total 13.1."],
    ["1234567.89", "1234567.8900"], ["1.005", "1.00"], ["987", "987.00"],
    ["1234567.8918", "12,34,567.892"], ["1234567.8918", "1,234,567.892"], ["1234567.8918", "₹12,34,567.89"],
    ["-1234567.89", "(₹1,234,567.89)"], ["-1234567.89", "-12,34,567.89"], ["-98765", "12345-98765"],
    ["999,999,999,999,999.99", "1000000000000000.00"], ["1,234,567.8999", "1,234,567.9"], ["-1.2001", "-1.2"],
    ["1,234,567.001", "1,234,567.00"], ["1,234,567.8918", "1,234,567.89"],
    ["-123,456,789,012,345.6789", "(12,34,56,78,90,12,345.6789)"], ["123,456.5001", "1,23,456.50010"],
    ["0.98765", ".987650"], ["03.1", "03.10"], ["987", "987.000"],
  ];
  for (const [value, text] of hits) assert.equal(await matches(value, text), 1, `${value} in ${text}`);
  const { printedConsoleNumbers } = await import("../spike/console-numbers.ts");
  assert.ok(printedConsoleNumbers("0.00000001").has("+1e-8"));
  const misses = [
    ["98765", "[12,987654]"], ["98765", "[198765,12]"], ["0.00000001", "1e-9"],
    ["0.00000001", "1.0000000000000001e-8"], ["12", "12"],
    ["10e9007199254740993", "1E+9007199254740993"],
    ["13.10", "Addon pms-importer declares SDK 3.13.0; host is 3.13.1."], ["13.1", "13.1.2"],
    ["1234.5", "1234.50001"], ["0.0012", "1.2e-30"], ["98765", "9876500"],
    ["12,345", "12,345.678ms"],
  ];
  for (const [value, text] of misses) assert.equal(await matches(value, text), 0, `${value} in ${text}`);
});

test("offline proof refuses duplicate kinds and identical bytes", async (t) => {
  const root = await mkdtemp("/var/tmp/pms-proof-fixtures-");
  t.after(() => rm(root, { recursive: true, force: true }));
  await copy(first, root);
  const source = join(root, first, "bank-book.csv");
  const good = await readFile(source, "utf8");
  const duplicate = join(root, first, "zz-duplicate.csv");
  await writeFile(duplicate, good + "\n");
  await assert.rejects(offlineProof(root, now), { message: "unclean-drop" });
  await writeFile(duplicate, "made,up");
  await writeFile(join(root, first, "zz-identical.csv"), "made,up");
  await assert.rejects(offlineProof(root, now), { message: "unclean-drop" });
  await writeFile(duplicate, "made,unique");
  for (let n = 0; n < 13; n++) {
    await writeFile(join(root, first, `zz-extra-${n}.csv`), `made,${n}`);
  }
  await assert.rejects(offlineProof(root, now), { message: "unclean-drop" });
});

test("proof gives distinct oversized inputs distinct replay bytes", async (t) => {
  const root = await mkdtemp("/var/tmp/pms-proof-fixtures-");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, first));
  await writeFile(join(root, first, "oversized-a.csv"), Buffer.alloc(5 * 1024 * 1024 + 1, 1));
  await writeFile(join(root, first, "oversized-b.csv"), Buffer.alloc(5 * 1024 * 1024 + 1, 1));
  const handle = await open(join(root, first, "oversized-a.csv"));
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const failRead = () => assert.fail("oversized bytes must not be read");
  t.mock.method(prototype, "read", failRead);
  t.mock.method(prototype, "createReadStream", failRead);
  const { input } = await offlineProof(root, now);
  const large = input[0].buffers.filter(({ buffer }) => buffer.length > 5 * 1024 * 1024);
  assert.equal(large.length, 2);
  assert.notDeepEqual(large.map(({ buffer }) => buffer[0]), [large[0].buffer[0], large[0].buffer[0]]);
  assert.equal(input[0].parsed.problems.filter(({ code }) => code === "file-too-large").length, 2);
});
