import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fixtureConsoleMatcher, forbiddenFixtureValues } from "./support/fixture-privacy.mjs";
import {
  checkProfileId, clearedProxyArgs, containerCleanup, dataFile, DEFAULT_IMAGE, dockerCommand, dockerEndpoint,
  dockerEndpointProblem, fetchLocal, parsePort, profileDatabase, PROXY_VARIABLES, proxyProblem,
} from "../spike/safety.mjs";

// Resolved, so paths compare equal to the real paths the helpers return even when TMPDIR is a link.
const temporary = await realpath(await mkdtemp(join(tmpdir(), "pms-spike-safety-")));
after(() => rm(temporary, { recursive: true, force: true }));

const runner = await readFile("spike/run.mjs", "utf8");

test("fixture privacy scans include identifiers, nonzero decimal cells and upload names", () => {
  const values = forbiddenFixtureValues(['"EXAMPLE ""TEST"" ASSET",INE000Q01018,ZZ0123,1.01,-2.50,0.00\r\n"10,000.00","0,000.00"'], ["private-fixture.csv"]);
  assert.deepEqual([...values], ["private-fixture.csv", 'EXAMPLE "TEST" ASSET', "INE000Q01018", "ZZ0123", "1.01", "-2.50", "10,000.00"]);
});

test("real-host fixture console scan requires whole numeric tokens of at least four characters", () => {
  const matches = fixtureConsoleMatcher(['EXAMPLE ASSET,ZZ0123,0,1,3,12,123,-12,1.2,0.00,"1,234.56",98765'], ["fixture.csv"]);
  for (const text of ["load counts 0, 1, 3, 12, 123, -12 and 1.2", "amounts 11,234.56 and 1,234.567", "integer 987650",
    "version 1.98765.0", "negative -98765", "ticket ID98765", "number 98765e1"]) {
    assert.equal(matches(text), false, text);
  }
  for (const text of ["amount (1,234.56).", "integer 98765, exact", "zero 0.00", "preEXAMPLE ASSETpost",
    "code ZZ0123-suffix", "path /fixture.csv"]) {
    assert.equal(matches(text), true, text);
  }
});

test("the default image is pinned by digest", () => {
  assert.match(DEFAULT_IMAGE, /^wealthfolio\/wealthfolio:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
});

test("accepts ports from 1024 to 65535 except the reserved ones", () => {
  for (const [text, port] of [["18088", 18088], ["1024", 1024], ["65535", 65535], [" 18089\n", 18089]]) {
    assert.equal(parsePort(text), port);
  }
  for (const text of ["0", "80", "1023", "1719", "1720", "1723", "65536", "99999", "", "abc", "18088x", "1e4", "-1", "0x4a38", "18088.0", undefined]) {
    assert.throws(() => parsePort(text), /PMS_SPIKE_PORT|reserved/, String(text));
  }
});

test("needs the local Docker daemon", () => {
  const local = "unix:///var/run/docker.sock";
  assert.equal(dockerEndpointProblem({ dockerHost: undefined, contextHost: local }), null);
  assert.equal(dockerEndpointProblem({ dockerHost: "", contextHost: "unix:///run/user/1000/docker.sock" }), null);
  // DOCKER_HOST overrides the context.
  assert.equal(dockerEndpointProblem({ dockerHost: local, contextHost: "tcp://10.0.0.2:2376" }), null);
  for (const dockerHost of ["tcp://10.0.0.2:2376", "ssh://user@host", "npipe:////./pipe/docker_engine", "unix://"]) {
    assert.match(dockerEndpointProblem({ dockerHost, contextHost: local }), /DOCKER_HOST is/, dockerHost);
  }
  for (const contextHost of ["tcp://10.0.0.2:2376", "ssh://user@host", "", undefined]) {
    assert.match(dockerEndpointProblem({ dockerHost: undefined, contextHost }), /current Docker context/, String(contextHost));
  }
});

test("pins one endpoint and passes it to every docker command", () => {
  const local = "unix:///var/run/docker.sock";
  assert.equal(dockerEndpoint({ dockerHost: undefined, contextHost: local }), local);
  assert.equal(dockerEndpoint({ dockerHost: "unix:///run/user/1000/docker.sock", contextHost: local }), "unix:///run/user/1000/docker.sock");
  assert.throws(() => dockerEndpoint({ dockerHost: undefined, contextHost: "tcp://10.0.0.2:2376" }), /current Docker context/);
  assert.throws(() => dockerEndpoint({ dockerHost: "ssh://user@host", contextHost: local }), /DOCKER_HOST is/);

  const env = { PATH: "/usr/bin", DOCKER_HOST: "tcp://10.0.0.2:2376", DOCKER_CONTEXT: "remote" };
  const command = dockerCommand(local, ["rm", "--force", "abc"], env);
  assert.deepEqual(command.args, ["--host", local, "rm", "--force", "abc"]);
  assert.deepEqual(command.env, { PATH: "/usr/bin", DOCKER_HOST: local });
  assert.throws(() => dockerCommand("tcp://10.0.0.2:2376", ["ps"]), /not a local Docker endpoint/);

  // spike/run.mjs runs docker only through dockerCommand, apart from the one context lookup that
  // resolves the endpoint; cleanup goes through it too.
  const direct = [...runner.matchAll(/(?:run|spawnSync|execFileSync)\("docker", ([^\n]*)/g)].map((m) => m[1]);
  assert.deepEqual(direct.sort(), [
    '["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]).trim(),',
    "command.args, { ...options, env: command.env });",
    'command.args, { encoding: "utf8", env: command.env });',
  ].sort());
  assert.match(runner, /remove: \(id\) => dockerQuiet\(\["rm", "--force", id\]\)/);
  assert.match(runner, /find: \(label\) => \{\n\s+const found = dockerQuiet\(/);
});

test("creates the container, tracks it, then starts it", () => {
  const order = ["cleanup.watch(", 'cleanup.track(docker([\n    "create"', 'docker(["start", container])'].map((text) => {
    const index = runner.indexOf(text);
    assert.notEqual(index, -1, text);
    return index;
  });
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.doesNotMatch(runner, /"run", "-d"/);
  // The signal handlers are registered before the create.
  const signals = runner.indexOf("process.once(signal");
  assert.ok(signals !== -1 && signals < order[1]);
});

test("clears every proxy variable in the container", () => {
  const names = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "FTP_PROXY"];
  assert.deepEqual([...PROXY_VARIABLES].sort(), [...names, ...names.map((n) => n.toLowerCase())].sort());
  const args = clearedProxyArgs();
  assert.equal(args.length, 20);
  for (const name of PROXY_VARIABLES) assert.ok(args.includes(`${name}=`), name);
  assert.match(runner, /\.\.\.clearedProxyArgs\(\),\n\s+IMAGE,/);

  const cleared = PROXY_VARIABLES.map((n) => `${n}=`);
  assert.equal(proxyProblem(["PATH=/bin", ...cleared]), null);
  assert.match(proxyProblem(["PATH=/bin", ...cleared.filter((e) => e !== "https_proxy="), "https_proxy=http://proxy:3128"]),
    /proxy variables set: https_proxy/);
  assert.match(proxyProblem(["PATH=/bin", ...cleared.filter((e) => e !== "ALL_PROXY=")]), /doesn't clear ALL_PROXY/);
});

test("fetches from the server never follow a redirect", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/moved") return response.writeHead(302, { location: "/elsewhere" }).end();
    response.end("ok");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(await (await fetchLocal(`${base}/fine`)).text(), "ok");
    await assert.rejects(fetchLocal(`${base}/moved`), TypeError);
    await assert.rejects(fetchLocal(`${base}/moved`, { redirect: "follow" }), TypeError);
  } finally {
    server.close();
  }
  // spike/run.mjs fetches only through fetchLocal.
  assert.deepEqual([...runner.matchAll(/\w*fetch\w*\(/gi)].map((m) => m[0]).filter((f) => f !== "fetchLocal("), []);
});

test("takes the profile ID only as one folder name", () => {
  assert.equal(checkProfileId("a60df99b-90ac-4fa9-9c80-dbac434f546c"), "a60df99b-90ac-4fa9-9c80-dbac434f546c");
  for (const id of ["", ".", "..", "../x", "a/b", "a\\b", "/abs", "-x", "a b", "x".repeat(129), 5, null, undefined, {}]) {
    assert.throws(() => checkProfileId(id), /isn't a single folder name/, JSON.stringify(id));
  }
});

test("reads profiles.json only as a regular file inside the run's data folder", async () => {
  const root = join(temporary, "profiles-json");
  const data = join(root, "data");
  await mkdir(data, { recursive: true });
  await writeFile(join(root, "outside.json"), "{}");
  assert.equal(await dataFile(data, "profiles.json", { optional: true }), null);
  await assert.rejects(dataFile(data, "profiles.json"), /ENOENT/);

  // A link is refused, whether it points out of the folder or inside it.
  await symlink(join(root, "outside.json"), join(data, "profiles.json"));
  await assert.rejects(dataFile(data, "profiles.json"), /is a symbolic link/);
  await rm(join(data, "profiles.json"));
  await writeFile(join(data, "real.json"), "{}");
  await symlink(join(data, "real.json"), join(data, "profiles.json"));
  await assert.rejects(dataFile(data, "profiles.json"), /is a symbolic link/);
  await rm(join(data, "profiles.json"));
  await mkdir(join(data, "profiles.json"));
  await assert.rejects(dataFile(data, "profiles.json"), /isn't a regular file/);
  await rm(join(data, "profiles.json"), { recursive: true });
  // A linked data folder is resolved first; a file inside it is fine.
  await writeFile(join(data, "profiles.json"), "{}");
  assert.equal(await dataFile(data, "profiles.json"), join(data, "profiles.json"));
  await symlink(data, join(root, "data-link"));
  assert.equal(await dataFile(join(root, "data-link"), "profiles.json"), join(data, "profiles.json"));
  // The run reads it only through dataFile.
  assert.match(runner, /readFile\(await dataFile\(dirs\.data, "profiles\.json"\)/);
  assert.doesNotMatch(runner, /readFile\(join\(dirs\.data/);
});

test("opens a database only inside the run's data folder", async () => {
  let n = 0;
  // A data folder with profiles/<id>/app.db, and a file outside it.
  const setup = async () => {
    const root = join(temporary, `run-${n++}`);
    const data = join(root, "data");
    await mkdir(join(data, "profiles", "p1"), { recursive: true });
    await writeFile(join(data, "profiles", "p1", "app.db"), "");
    await writeFile(join(root, "outside.db"), "");
    return { root, data };
  };

  let { root, data } = await setup();
  assert.equal(await profileDatabase(data, "p1"), join(data, "profiles", "p1", "app.db"));
  await assert.rejects(profileDatabase(data, "../p1"), /isn't a single folder name/);
  await assert.rejects(profileDatabase(data, "p2"), /ENOENT/);

  // The database linking out, or its folder.
  await rm(join(data, "profiles", "p1", "app.db"));
  await symlink(join(root, "outside.db"), join(data, "profiles", "p1", "app.db"));
  await assert.rejects(profileDatabase(data, "p1"), /is a symbolic link/);

  ({ root, data } = await setup());
  await mkdir(join(root, "elsewhere"));
  await writeFile(join(root, "elsewhere", "app.db"), "");
  await symlink(join(root, "elsewhere"), join(data, "profiles", "p2"));
  await assert.rejects(profileDatabase(data, "p2"), /outside the run's data folder/);

  // A -wal or -shm beside the database that is a link or isn't a file.
  for (const suffix of ["-wal", "-shm"]) {
    ({ root, data } = await setup());
    await symlink(join(root, "outside.db"), join(data, "profiles", "p1", `app.db${suffix}`));
    await assert.rejects(profileDatabase(data, "p1"), /is a symbolic link/, suffix);
    ({ root, data } = await setup());
    await mkdir(join(data, "profiles", "p1", `app.db${suffix}`));
    await assert.rejects(profileDatabase(data, "p1"), /isn't a regular file/, suffix);
  }
  ({ root, data } = await setup());
  await writeFile(join(data, "profiles", "p1", "app.db-wal"), "");
  await writeFile(join(data, "profiles", "p1", "app.db-shm"), "");
  assert.equal(await profileDatabase(data, "p1"), join(data, "profiles", "p1", "app.db"));

  // The profile folder linked to another one inside: the -wal checked is the one beside the
  // database actually opened, not beside the linked path.
  ({ root, data } = await setup());
  await symlink(join(data, "profiles", "p1"), join(data, "profiles", "p5"));
  assert.equal(await profileDatabase(data, "p5"), join(data, "profiles", "p1", "app.db"));
  await symlink(join(root, "outside.db"), join(data, "profiles", "p1", "app.db-wal"));
  await assert.rejects(profileDatabase(data, "p5"), /p1\/app\.db-wal is a symbolic link/);

  // A linked database is refused even when it stays inside; so is a folder named app.db.
  ({ root, data } = await setup());
  await mkdir(join(data, "profiles", "p3"));
  await symlink(join(data, "profiles", "p1", "app.db"), join(data, "profiles", "p3", "app.db"));
  await assert.rejects(profileDatabase(data, "p3"), /is a symbolic link/);
  await mkdir(join(data, "profiles", "p4", "app.db"), { recursive: true });
  await assert.rejects(profileDatabase(data, "p4"), /isn't a regular file/);
});

test("removes the container once, and reports a failed removal with the command", () => {
  const id = "0123456789ab".repeat(2);
  const calls = [], reports = [];
  const remove = (c) => (calls.push(c), { ok: true });
  let cleanup = containerCleanup({ remove }, (m) => reports.push(m));
  assert.deepEqual(cleanup.run(), { ok: true }, "nothing to remove yet");
  assert.deepEqual(calls, []);
  assert.throws(() => cleanup.track("pms-spike; rm -rf /"), /not a container ID/);
  cleanup.track(id);
  cleanup.run();
  cleanup.run();
  assert.deepEqual(calls, [id]);
  assert.deepEqual(reports, []);

  cleanup = containerCleanup({ remove: () => ({ ok: false, detail: "Cannot connect" }) }, (m) => reports.push(m));
  cleanup.track(id);
  assert.equal(cleanup.run().ok, false);
  cleanup.run();
  assert.deepEqual(reports, [`Couldn't remove the spike's container (Cannot connect). Remove it with: docker rm --force ${id}`]);

  // A failed removal is tried again by the next run() (the exit path's), and one that then succeeds is done.
  let attempts = 0;
  cleanup = containerCleanup({ remove: () => (++attempts === 1 ? { ok: false, detail: "Cannot connect" } : { ok: true }) }, () => {});
  cleanup.track(id);
  assert.equal(cleanup.run().ok, false);
  assert.equal(cleanup.run().ok, true);
  cleanup.run();
  assert.equal(attempts, 2);

  reports.length = 0;
  cleanup = containerCleanup({
    remove: () => {
      throw new Error("spawn docker ENOENT");
    },
  }, (m) => reports.push(m));
  cleanup.track(id);
  assert.equal(cleanup.run().ok, false);
  assert.deepEqual(reports, [`Couldn't remove the spike's container (spawn docker ENOENT). Remove it with: docker rm --force ${id}`]);
});

test("an interrupt before docker create returns still removes the container, found by label", () => {
  const id = "fedcba987654".repeat(2);
  const calls = [], looked = [], reports = [];
  let cleanup = containerCleanup({
    remove: (c) => (calls.push(c), { ok: true }),
    find: (label) => (looked.push(label), [id]),
  }, (m) => reports.push(m));
  assert.throws(() => cleanup.watch("pms-spike=$(x)"), /not a label/);
  cleanup.watch("pms-spike=0011223344556677");
  // The run ends (SIGINT) while `docker create` is still running: no ID tracked yet.
  assert.deepEqual(cleanup.run(), { ok: true });
  assert.deepEqual(looked, ["pms-spike=0011223344556677"]);
  assert.deepEqual(calls, [id]);
  cleanup.run();
  assert.deepEqual(calls, [id], "removed once");

  // The create made nothing: nothing to remove, and a later track is still honoured.
  calls.length = 0;
  cleanup = containerCleanup({ remove: (c) => (calls.push(c), { ok: true }), find: () => [] }, (m) => reports.push(m));
  cleanup.watch("pms-spike=00");
  assert.deepEqual(cleanup.run(), { ok: true });
  cleanup.track(id);
  cleanup.run();
  assert.deepEqual(calls, [id]);

  // The lookup fails, or returns something that isn't an ID.
  for (const find of [() => {
    throw new Error("Cannot connect");
  }, () => ["not-an-id"]]) {
    reports.length = 0;
    cleanup = containerCleanup({ remove: () => ({ ok: true }), find }, (m) => reports.push(m));
    cleanup.watch("pms-spike=00");
    assert.equal(cleanup.run().ok, false);
    assert.match(reports[0], /Look for it with: docker ps -a --filter label=pms-spike=00/);
  }
});

test("manual cleanup commands name the pinned Docker host", () => {
  const id = "0123456789ab";
  const reports = [];
  const host = "unix:///var/run/docker.sock";
  let cleanup = containerCleanup({ host, remove: () => ({ ok: false, detail: "Cannot connect" }) }, (m) => reports.push(m));
  cleanup.track(id);
  cleanup.run();
  cleanup = containerCleanup({ host, remove: () => ({ ok: true }), find: () => { throw new Error("down"); } }, (m) => reports.push(m));
  cleanup.watch("pms-spike=run1");
  cleanup.run();
  assert.deepEqual(reports, [
    `Couldn't remove the spike's container (Cannot connect). Remove it with: docker --host '${host}' rm --force ${id}`,
    `Couldn't look for the spike's container (down). Look for it with: docker --host '${host}' ps -a --filter label=pms-spike=run1`,
  ]);
});

test("a socket path with an apostrophe is quoted for the shell", () => {
  const reports = [];
  const host = "unix:///var/tmp/o'brien/docker.sock";
  const cleanup = containerCleanup({ host, remove: () => ({ ok: false, detail: "x" }) }, (m) => reports.push(m));
  cleanup.track("0123456789ab");
  cleanup.run();
  assert.ok(reports[0].endsWith(`docker --host 'unix:///var/tmp/o'\\''brien/docker.sock' rm --force 0123456789ab`), reports[0]);
});
