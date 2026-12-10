import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openSnapshot } from "../spike/proof-sqlite.mjs";

test("proof opens the committed WAL and ignores a torn trailing frame without writing the snapshot", async () => {
  const dir = await mkdtemp("/var/tmp/pms-proof-sqlite-");
  const path = join(dir, "fixture.db");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE sample (n INTEGER); INSERT INTO sample VALUES (1);");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO sample VALUES (2);");
    const [main, wal] = await Promise.all([readFile(path), readFile(path + "-wal")]);
    const snapshot = openSnapshot(main, Buffer.concat([wal, Buffer.alloc(128)]));
    try {
      assert.deepEqual(snapshot.prepare("SELECT n FROM sample ORDER BY n").all().map(({ n }) => n), [1, 2]);
      assert.throws(() => snapshot.exec("INSERT INTO sample VALUES (3)"), /readonly/);
    } finally {
      snapshot.close();
    }
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
