import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openSnapshot, readSnapshot } from "../spike/proof-sqlite.mjs";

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

function frameChecksum(wal) {
  const read = wal.readUInt32BE(0) === 0x377f0683 ? Buffer.prototype.readUInt32BE : Buffer.prototype.readUInt32LE;
  const page = wal.readUInt32BE(8);
  let a = wal.readUInt32BE(24);
  let b = wal.readUInt32BE(28);
  for (let offset = 32; offset < wal.length; offset += page + 24) {
    for (const bytes of [wal.subarray(offset, offset + 8), wal.subarray(offset + 24, offset + page + 24)]) {
      for (let j = 0; j < bytes.length; j += 8) {
        a = (a + read.call(bytes, j) + b) >>> 0;
        b = (b + read.call(bytes, j + 4) + a) >>> 0;
      }
    }
    wal.writeUInt32BE(a, offset + 16);
    wal.writeUInt32BE(b, offset + 20);
  }
}

test("WAL ignores complete frames with bad salt or checksum and complete uncommitted frames", async () => {
  const dir = await mkdtemp("/var/tmp/pms-proof-frames-");
  const path = join(dir, "fixture.db");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE sample (n); INSERT INTO sample VALUES (1); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO sample VALUES (2); INSERT INTO sample VALUES (3);");
    const main = await readFile(path);
    const wal = await readFile(path + "-wal");
    const end = wal.length - (24 + wal.readUInt32BE(8));
    indexRows(wal, [1, 2, 3]);
    for (const corruption of ["checksum", "salt", "uncommitted"]) {
      const changed = Buffer.from(wal);
      if (corruption === "checksum") changed[end + 16] ^= 1;
      if (corruption === "salt") changed[end + 8] ^= 1;
      if (corruption === "uncommitted") {
        changed.writeUInt32BE(0, end + 4);
        frameChecksum(changed);
      }
      indexRows(changed, [1, 2]);
    }
    for (const changing of ["app.db", "app.db-wal"]) {
      let reads = 0;
      await assert.rejects(readSnapshot(async (file) => {
        const selected = file.endsWith("-wal") ? wal : main;
        if (!file.endsWith(changing)) return selected;
        const copy = Buffer.from(selected);
        copy[0] = reads++;
        return copy;
      }, "fixture"), /snapshot-changed/);
    }
    function indexRows(input, rows) {
      const snap = openSnapshot(main, input);
      try { assert.deepEqual(snap.prepare("SELECT n FROM sample ORDER BY n").all().map(({ n }) => n), rows); }
      finally { snap.close(); }
    }
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
