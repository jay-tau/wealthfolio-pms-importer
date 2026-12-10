import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CHECK_IDS } from "../src/core/index.ts";
import { offlineProof } from "../spike/proof-offline.ts";
import { countConsoleMatches } from "../spike/proof-privacy.ts";

const now = Date.UTC(2027, 5, 1);
const first = "s01-inception";
const next = "s03-next-day";
const sentinel = "ZZZ_PROOF_PRIVATE_SENTINEL";
const copy = (name: string, root: string) => cp(join("tests/fixtures", name), join(root, name), { recursive: true });

test("proof replay imports the first drop and then applies the next drop to its state", async (t) => {
  const root = await mkdtemp("/var/tmp/pms-proof-fixtures-");
  t.after(() => rm(root, { recursive: true, force: true }));
  await copy(first, root);
  const solo = await offlineProof(root, now);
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

  await copy(next, root);
  const sequence = await offlineProof(root, now);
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

test("proof detects matching console messages without returning their contents", () => {
  const text = `field,field,field,field\n"${sentinel} ""QUOTED""",123.45,7,2026-11-16\n`;
  const names = [`${sentinel}.csv`];
  const lines = [`message ${sentinel} "QUOTED" and 123.45`, `message ${names[0]}`, "day 2026-11-16", "separate 7", "unrelated 75"];
  assert.equal(countConsoleMatches(lines, [text], names), 4);
});
