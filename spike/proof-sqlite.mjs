import { DatabaseSync } from "node:sqlite";

function checksum(bytes, endian, first = 0, second = 0) {
  const word = endian ? (i) => bytes.readUInt32BE(i) : (i) => bytes.readUInt32LE(i);
  for (let i = 0; i < bytes.length; i += 8) {
    first = (first + word(i) + second) >>> 0;
    second = (second + word(i + 4) + first) >>> 0;
  }
  return [first, second];
}

// SQLite's WAL overlays the database through the last checksummed commit. Keep both in memory.
export function openSnapshot(database, wal) {
  let image = Buffer.from(database);
  if (wal.length >= 32) {
    const magic = wal.readUInt32BE(0);
    const pageSize = wal.readUInt32BE(8);
    const dbPageSize = image.readUInt16BE(16);
    if ((magic !== 0x377f0682 && magic !== 0x377f0683) || pageSize !== (dbPageSize === 1 ? 65536 : dbPageSize)) {
      throw new Error("snapshot-header");
    }
    const big = magic === 0x377f0683;
    let [first, second] = checksum(wal.subarray(0, 24), big);
    if (first !== wal.readUInt32BE(24) || second !== wal.readUInt32BE(28)) throw new Error("snapshot-checksum");
    let commit = 0;
    let pages = 0;
    const frameSize = pageSize + 24;
    for (let i = 32; i + frameSize <= wal.length; i += frameSize) {
      if (!wal.subarray(i + 8, i + 16).equals(wal.subarray(16, 24))) break;
      [first, second] = checksum(wal.subarray(i, i + 8), big, first, second);
      [first, second] = checksum(wal.subarray(i + 24, i + frameSize), big, first, second);
      if (first !== wal.readUInt32BE(i + 16) || second !== wal.readUInt32BE(i + 20)) break;
      const size = wal.readUInt32BE(i + 4);
      if (size) {
        pages = size;
        commit = i;
      }
    }
    if (commit) {
      const size = pages * pageSize;
      if (size > database.length + wal.length) throw new Error("snapshot-size");
      if (size > image.length) image = Buffer.concat([image], size);
      for (let i = 32; i <= commit; i += frameSize) {
        const offset = (wal.readUInt32BE(i) - 1) * pageSize;
        if (offset >= 0 && offset < size) wal.copy(image, offset, i + 24, i + frameSize);
      }
      image = image.subarray(0, size);
    }
  }
  // The snapshot is now self-contained. In-memory SQLite cannot open a WAL-mode database.
  image[18] = image[19] = 1;
  const db = new DatabaseSync(":memory:");
  try {
    db.deserialize(image);
    db.exec("PRAGMA temp_store = MEMORY; PRAGMA query_only = ON");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function readSnapshot(read, profileId) {
  const path = `/data/profiles/${profileId}/app.db`;
  const walPath = `${path}-wal`;
  // A checkpoint or commit that races the copy changes at least one of the two files.
  for (let attempt = 0; attempt < 5; attempt++) {
    const wal = await read(walPath, true);
    const db = await read(path);
    if (wal.equals(await read(walPath, true)) && db.equals(await read(path))) return openSnapshot(db, wal);
  }
  throw new Error("snapshot-changed");
}
