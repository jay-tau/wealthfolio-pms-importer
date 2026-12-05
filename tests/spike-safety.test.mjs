import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  checkProfileId, containerCleanup, DEFAULT_IMAGE, dockerEndpointProblem, parsePort, profileDatabase,
} from "../spike/safety.mjs";

const temporary = await mkdtemp(join(tmpdir(), "pms-spike-safety-"));
after(() => rm(temporary, { recursive: true, force: true }));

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

test("takes the profile ID only as one folder name", () => {
  assert.equal(checkProfileId("a60df99b-90ac-4fa9-9c80-dbac434f546c"), "a60df99b-90ac-4fa9-9c80-dbac434f546c");
  for (const id of ["", ".", "..", "../x", "a/b", "a\\b", "/abs", "-x", "a b", "x".repeat(129), 5, null, undefined, {}]) {
    assert.throws(() => checkProfileId(id), /isn't a single folder name/, JSON.stringify(id));
  }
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

  // The database itself, its folder, or a WAL file linking out.
  await rm(join(data, "profiles", "p1", "app.db"));
  await symlink(join(root, "outside.db"), join(data, "profiles", "p1", "app.db"));
  await assert.rejects(profileDatabase(data, "p1"), /outside the run's data folder/);

  ({ root, data } = await setup());
  await mkdir(join(root, "elsewhere"));
  await writeFile(join(root, "elsewhere", "app.db"), "");
  await symlink(join(root, "elsewhere"), join(data, "profiles", "p2"));
  await assert.rejects(profileDatabase(data, "p2"), /outside the run's data folder/);

  ({ root, data } = await setup());
  await symlink(join(root, "outside.db"), join(data, "profiles", "p1", "app.db-wal"));
  await assert.rejects(profileDatabase(data, "p1"), /outside the run's data folder/);

  // A link that stays inside is followed; a folder named app.db isn't a database.
  ({ root, data } = await setup());
  await mkdir(join(data, "profiles", "p3"));
  await symlink(join(data, "profiles", "p1", "app.db"), join(data, "profiles", "p3", "app.db"));
  assert.equal(await profileDatabase(data, "p3"), join(data, "profiles", "p1", "app.db"));
  await mkdir(join(data, "profiles", "p4", "app.db"), { recursive: true });
  await assert.rejects(profileDatabase(data, "p4"), /isn't a regular file/);
});

test("stops the container once, and reports a failed stop with the command", () => {
  const id = "0123456789ab".repeat(2);
  const calls = [], reports = [];
  let cleanup = containerCleanup((c) => (calls.push(c), { ok: true }), (m) => reports.push(m));
  assert.deepEqual(cleanup.run(), { ok: true }, "nothing to stop yet");
  assert.deepEqual(calls, []);
  assert.throws(() => cleanup.track("pms-spike; rm -rf /"), /not a container ID/);
  cleanup.track(id);
  cleanup.run();
  cleanup.run();
  assert.deepEqual(calls, [id]);
  assert.deepEqual(reports, []);

  cleanup = containerCleanup(() => ({ ok: false, detail: "Cannot connect" }), (m) => reports.push(m));
  cleanup.track(id);
  assert.equal(cleanup.run().ok, false);
  cleanup.run();
  assert.deepEqual(reports, [`Couldn't stop the spike's container (Cannot connect). Stop it with: docker stop ${id}`]);

  reports.length = 0;
  cleanup = containerCleanup(() => {
    throw new Error("spawn docker ENOENT");
  }, (m) => reports.push(m));
  cleanup.track(id);
  assert.equal(cleanup.run().ok, false);
  assert.deepEqual(reports, [`Couldn't stop the spike's container (spawn docker ENOENT). Stop it with: docker stop ${id}`]);
});
