// Every CSV in the repo must be a made-up fixture listed in tests/fixtures/manifest.json (spec §11).
// A real statement must never be committed; this fails on any CSV the manifest doesn't list.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const SKIP = new Set([".git", "node_modules", "dist", ".hegel"]);

function csvFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = dir === "." ? entry.name : join(dir, entry.name);
    if (entry.isDirectory()) out.push(...csvFiles(path));
    else if (/\.csv$/i.test(entry.name)) out.push(path.split("\\").join("/"));
  }
  return out;
}

const manifest = JSON.parse(readFileSync("tests/fixtures/manifest.json", "utf8"));

test("every CSV in the repo is listed in the fixture manifest", () => {
  const listed = new Set(manifest.files.map((f) => f.path));
  const unlisted = csvFiles(".").filter((p) => !listed.has(p));
  assert.deepEqual(unlisted, [], "CSV files not in tests/fixtures/manifest.json");
});

test("every manifest entry exists, is under tests/fixtures/ and is synthetic", () => {
  const seen = new Set();
  for (const f of manifest.files) {
    assert.ok(!seen.has(f.path), `${f.path} is listed twice`);
    seen.add(f.path);
    assert.ok(f.path.startsWith("tests/fixtures/"), f.path);
    assert.equal(f.synthetic, true, f.path);
    assert.ok(existsSync(f.path), `${f.path} is missing`);
  }
});
