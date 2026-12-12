import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

// A zip of [name, contents] entries, each stored (method 0) or deflated (method 8).
function archive(entries, method = 0) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const filename = Buffer.from(name), contents = Buffer.from(text);
    const compressed = method === 8 ? deflateRawSync(contents) : contents;
    const header = Buffer.alloc(30), entry = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc32(contents), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(contents.length, 22);
    header.writeUInt16LE(filename.length, 26);
    entry.writeUInt32LE(0x02014b50);
    header.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(offset, 42);
    local.push(header, filename, compressed);
    central.push(entry, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

// A manifest.json naming `main`, and one file.
const addon = (main, file) => [["manifest.json", JSON.stringify({ main })], [file, "void 0;"]];

const temporary = await mkdtemp(join(tmpdir(), "pms-package-"));
after(() => rm(temporary, { recursive: true, force: true }));

// Every top-level await comes before the first test: node:test can run the root's after() once
// the tests registered so far finish, deleting `temporary` under a test registered later.
// A made-up add-on with every file pnpm package zips, and files it leaves out: a source map, stray
// files in dist/, and a stale zip of an older version. Its README and LICENSE are the real ones,
// which the zip must carry unchanged.
const ADDON = {
  "package.json": JSON.stringify({ name: "addon", version: "1.0.0" }),
  "manifest.json": JSON.stringify({ main: "dist/addon.js" }),
  "dist/addon.js": "void 0;",
  "dist/assets/exchange-listings.json": "{}",
  "dist/addon.js.map": "{}",
  "dist/b.js": "b".repeat(1000),
  "dist/C.js": "C",
  "dist/addon-0.9.0.zip": "stale",
  "README.md": await readFile("README.md"),
  LICENSE: await readFile("LICENSE"),
};

for (const method of [0, 8]) {
  test(`checks the archived manifest with compression ${method}`, async () => {
    const path = join(temporary, `main-${method}.zip`);
    await writeFile(path, archive(addon("other.js", "other.js"), method));
    const valid = spawnSync(process.execPath, ["scripts/check-package.mjs", path], { encoding: "utf8" });
    assert.equal(valid.status, 0, valid.stderr);

    await writeFile(path, archive(addon("missing.js", "dist/addon.js"), method));
    const invalid = spawnSync(process.execPath, ["scripts/check-package.mjs", path], { encoding: "utf8" });
    assert.equal(invalid.status, 1, invalid.stdout);
    assert.match(invalid.stderr, /main, missing\.js, is missing/);
  });
}

// Wealthfolio's limits (check-package.mjs): 50 MiB for the zip and 256 entries, and 5 MiB per file and
// 25 MiB uncompressed in total, which leave out directories and source maps.
const MiB = 1024 * 1024;

// Runs check-package on a zip of `entries`, and returns its exit status and what it printed as problems.
async function check(entries, method = 0) {
  const path = join(temporary, "limits.zip");
  await writeFile(path, archive(entries, method));
  const { status, stderr } = spawnSync(process.execPath, ["scripts/check-package.mjs", path], { encoding: "utf8" });
  return { status, stderr };
}

test("rejects more than 256 entries, counting directories and source maps", async () => {
  const entries = (count) => [
    ...addon("addon.js", "addon.js"), ["addon.js.map", "{}"],
    ...Array.from({ length: count - 3 }, (_, i) => [`${i}/`, ""]),
  ];
  assert.deepEqual(await check(entries(256)), { status: 0, stderr: "" });
  assert.deepEqual(await check(entries(257)), { status: 1, stderr: "  257 entries, over 256\n" });
});

test("rejects a file over 5 MiB", async () => {
  const entries = (size) => [...addon("addon.js", "addon.js"), ["big.bin", Buffer.alloc(size)]];
  assert.deepEqual(await check(entries(5 * MiB), 8), { status: 0, stderr: "" });
  assert.deepEqual(await check(entries(5 * MiB + 1), 8), {
    status: 1, stderr: "  big.bin is 5242881 bytes, over 5242880\n",
  });
});

test("rejects more than 25 MiB uncompressed", async () => {
  // Files of up to 5 MiB that make up `total` with manifest.json and addon.js.
  const entries = (total) => {
    const list = addon("addon.js", "addon.js");
    let left = total - list.reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0);
    for (let i = 0; left > 0; i++, left -= 5 * MiB) list.push([`${i}.bin`, Buffer.alloc(Math.min(left, 5 * MiB))]);
    return list;
  };
  assert.deepEqual(await check(entries(25 * MiB), 8), { status: 0, stderr: "" });
  assert.deepEqual(await check(entries(25 * MiB + 1), 8), {
    status: 1, stderr: "  26214401 bytes uncompressed, over 26214400\n",
  });
});

test("rejects a zip over 50 MiB, counting source maps", async () => {
  // A stored source map fills the zip: it's left out of the per-file and uncompressed limits.
  const entries = (size) => [...addon("addon.js", "addon.js"), ["addon.js.map", Buffer.alloc(size)]];
  const rest = archive(entries(0)).length;
  assert.deepEqual(await check(entries(50 * MiB - rest)), { status: 0, stderr: "" });
  assert.deepEqual(await check(entries(50 * MiB + 1 - rest)), {
    status: 1, stderr: "  the zip is 52428801 bytes, over 52428800\n",
  });
});

test("rejects unsafe paths and a second manifest.json", async () => {
  // Paths Wealthfolio refuses, source maps included: it checks every path that isn't a directory's before it
  // skips source maps. Since 3.12.0 it reads a backslash as a slash, so ..\up.js is ../up.js.
  const unsafe = [
    "/root.js", "../up.js", "dist/../../up.js", "..\\up.js", "", "C:x.js", "C:/x.js", ".", "./x.js",
    "../x.js.map", "/x.js.map", "C:x.js.map", "./x.js.map",
    // Wealthfolio installs this as dist/x.js; check-package refuses every backslash.
    "dist\\x.js",
  ];
  for (const name of unsafe) {
    assert.deepEqual(await check([...addon("addon.js", "addon.js"), [name, "void 0;"]]), {
      status: 1, stderr: `  ${name || "(empty name)"}: unsafe path\n`,
    }, JSON.stringify(name));
  }
  assert.deepEqual(await check([...addon("addon.js", "addon.js"), ["dist/manifest.json", "{}"]]), {
    status: 1, stderr: "  expected only the root manifest.json, found manifest.json, dist/manifest.json\n",
  });
});

test("reports a zip with no files instead of crashing", async () => {
  assert.deepEqual(await check([["dist/", ""]]), {
    status: 1, stderr: "  expected only the root manifest.json, found none\n",
  });
});

test("passes paths Wealthfolio accepts", async () => {
  // Rust's Path::components drops a . that isn't at the start, and .. is unsafe only as a whole segment.
  const safe = ["dist/a..b.js", "a/./b.js", "dist/addon.js.map"];
  assert.deepEqual(await check([...addon("addon.js", "addon.js"), ...safe.map((name) => [name, "void 0;"])]), {
    status: 0, stderr: "",
  });
});

test("labels the add-on AGPL-3.0-or-later in package.json and manifest.json", async () => {
  for (const file of ["package.json", "manifest.json"]) {
    assert.equal(JSON.parse(await readFile(file, "utf8")).license, "AGPL-3.0-or-later", file);
  }
});

// 2026-10-27 13:54:18 UTC, in seconds and as a zip's time and date.
const COMMIT_TIME = 1793109258;
const ZIP_TIME = (13 << 11) | (54 << 5) | (18 >> 1);
const ZIP_DATE = ((2026 - 1980) << 9) | (10 << 5) | 27;

function unpack(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const list = [];
  for (let i = 0, offset = zip.readUInt32LE(end + 16); i < zip.readUInt16LE(end + 10); i++) {
    const nameLength = zip.readUInt16LE(offset + 28), header = zip.readUInt32LE(offset + 42);
    const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
    const data = zip.subarray(start, start + zip.readUInt32LE(offset + 20));
    list.push({
      name: zip.toString("utf8", offset + 46, offset + 46 + nameLength),
      version: zip.readUInt16LE(offset + 6), method: zip.readUInt16LE(offset + 10),
      time: zip.readUInt16LE(offset + 12), date: zip.readUInt16LE(offset + 14),
      mode: zip.readUInt32LE(offset + 38) >>> 16, extra: zip.readUInt16LE(offset + 30) + zip.readUInt16LE(header + 28),
      contents: zip.readUInt16LE(offset + 10) === 8 ? inflateRawSync(data) : data,
    });
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return list;
}

test("packages the same bytes whatever the files' times, permissions and directory order", async () => {
  // Leave out SOURCE_DATE_EPOCH, and git's variables in case a git hook runs the tests.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== "SOURCE_DATE_EPOCH" && !key.startsWith("GIT_")),
  );
  const zips = [];
  for (const [copy, seconds, mode] of [["first", 1e9, 0o644], ["second", 2e9, 0o600]]) {
    const root = join(temporary, copy);
    const names = copy === "first" ? Object.keys(ADDON) : Object.keys(ADDON).reverse();
    for (const name of names) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), ADDON[name]);
      await chmod(join(root, name), mode);
    }
    for (const name of [...names, "dist"]) {
      await utimes(join(root, name), seconds, seconds);
    }
    // The first copy is dated by its commit, the second by SOURCE_DATE_EPOCH.
    if (copy === "first") {
      const git = (...args) => spawnSync("git", ["-c", `core.hooksPath=${join(temporary, "no-hooks")}`, ...args], {
        cwd: root, env: { ...env, GIT_COMMITTER_DATE: `${COMMIT_TIME} +0530` },
      });
      assert.equal(git("init", "-q").status, 0);
      const commit = git("-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
        "commit", "-q", "--allow-empty", "--no-verify", "-m", "test");
      assert.equal(commit.status, 0, commit.stderr.toString());
    }
    const packaged = spawnSync(process.execPath, [resolve("scripts/package.mjs")], {
      cwd: root, encoding: "utf8", env: copy === "first" ? env : { ...env, SOURCE_DATE_EPOCH: String(COMMIT_TIME) },
    });
    assert.equal(packaged.status, 0, packaged.stderr);
    const checked = spawnSync(process.execPath, [resolve("scripts/check-package.mjs")], { cwd: root, encoding: "utf8" });
    assert.equal(checked.status, 0, checked.stderr);
    zips.push(await readFile(join(root, "dist/addon-1.0.0.zip")));
  }
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  assert.equal(sha256(zips[1]), sha256(zips[0]));

  // Only the manifest, its main bundle, listing chunk, README.md and LICENSE: no source map, stray file or old zip.
  const entries = unpack(zips[0]);
  const names = ["manifest.json", "dist/", "dist/addon.js", "dist/assets/", "dist/assets/exchange-listings.json", "README.md", "LICENSE"];
  assert.deepEqual(entries.map(({ name }) => name), names);
  for (const { name, version, method, time, date, mode, extra, contents } of entries) {
    assert.deepEqual({ name, time, date, extra }, { name, time: ZIP_TIME, date: ZIP_DATE, extra: 0 });
    assert.equal(mode, name.endsWith("/") ? 0o40755 : 0o100644, name);
    assert.equal(version, name.endsWith("/") || method === 8 ? 20 : 10, name);
    assert.ok(contents.equals(Buffer.from(name.endsWith("/") ? "" : ADDON[name])), `${name} changed`);
  }

  for (const [seconds, time] of [["0", 0], ["315532801", 0], ["315532803", 1]]) {
    const packaged = spawnSync(process.execPath, [resolve("scripts/package.mjs")], {
      cwd: join(temporary, "second"), encoding: "utf8", env: { ...env, SOURCE_DATE_EPOCH: seconds },
    });
    assert.equal(packaged.status, 0, packaged.stderr);
    const entries = unpack(await readFile(join(temporary, "second/dist/addon-1.0.0.zip")));
    assert.equal(entries.length, names.length);
    for (const entry of entries) assert.deepEqual({ time: entry.time, date: entry.date }, { time, date: 33 });
  }
  for (const seconds of ["invalid", "4354819200", "999999999999999999999"]) {
    const packaged = spawnSync(process.execPath, [resolve("scripts/package.mjs")], {
      cwd: join(temporary, "second"), encoding: "utf8", env: { ...env, SOURCE_DATE_EPOCH: seconds },
    });
    assert.equal(packaged.status, 1, seconds);
    assert.match(packaged.stderr, /not a time in seconds|outside the zip date range/);
  }
});

test("refuses symbolic links and a missing or unsafe main", async () => {
  const root = join(temporary, "links");
  await cp(join(temporary, "second"), root, { recursive: true });
  const pack = () => spawnSync(process.execPath, [resolve("scripts/package.mjs")], {
    cwd: root, encoding: "utf8", env: { ...process.env, SOURCE_DATE_EPOCH: String(COMMIT_TIME) },
  });
  assert.equal(pack().status, 0);

  // A link to the bundle, then a linked dist directory, then a linked LICENSE.
  await rm(join(root, "dist/addon.js"));
  await symlink(join(temporary, "second/dist/addon.js"), join(root, "dist/addon.js"));
  let result = pack();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /dist\/addon\.js: a symbolic link/);
  await rm(join(root, "dist"), { recursive: true });
  await symlink(join(temporary, "second/dist"), join(root, "dist"));
  result = pack();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /dist: a symbolic link/);
  await rm(join(root, "dist"));
  await cp(join(temporary, "second/dist"), join(root, "dist"), { recursive: true });
  await rm(join(root, "LICENSE"));
  await symlink(join(temporary, "second/LICENSE"), join(root, "LICENSE"));
  result = pack();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /LICENSE: a symbolic link/);
  await rm(join(root, "LICENSE"));
  await cp(join(temporary, "second/LICENSE"), join(root, "LICENSE"));
  assert.equal(pack().status, 0);

  for (const main of ["dist/missing.js", "../addon.js", "/dist/addon.js", "dist/addon.css", 7]) {
    await writeFile(join(root, "manifest.json"), JSON.stringify({ main }));
    result = pack();
    assert.equal(result.status, 1, String(main));
    assert.match(result.stderr, /missing; run pnpm build first|isn't a relative path to a \.js file/, String(main));
  }
  // manifest.json itself: a link, a directory, or not JSON, with nothing of its contents quoted.
  await rm(join(root, "manifest.json"));
  await writeFile(join(temporary, "linked-manifest.json"), JSON.stringify({ main: "dist/addon.js" }));
  await symlink(join(temporary, "linked-manifest.json"), join(root, "manifest.json"));
  result = pack();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /manifest\.json: a symbolic link/);
  await rm(join(root, "manifest.json"));
  await mkdir(join(root, "manifest.json"));
  result = pack();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /manifest\.json: not a regular file/);
  await rm(join(root, "manifest.json"), { recursive: true });
  const secret = "MADE-UP-SECRET-1234";
  for (const text of [`{"main": "${secret}`, `${secret} not json`, JSON.stringify({ main: `../${secret}.js` })]) {
    await writeFile(join(root, "manifest.json"), text);
    result = pack();
    assert.equal(result.status, 1, text);
    assert.match(result.stderr, /manifest\.json isn't valid JSON|manifest\.json's main isn't a relative path/, text);
    assert.doesNotMatch(result.stderr, new RegExp(secret), text);
  }
  await writeFile(join(root, "manifest.json"), JSON.stringify({ main: "dist/addon.js" }));
  assert.equal(pack().status, 0);
});
