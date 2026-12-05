// The spike's guards, kept apart from spike/run.mjs so tests/spike-safety.test.mjs can check them
// without Docker: which ports and Docker daemons the spike accepts, where it may open a database,
// and how it stops its container.
import { lstat, realpath } from "node:fs/promises";
import { join, sep } from "node:path";

// wealthfolio/wealthfolio:3.13.1, by the digest of its multi-platform index (checked with
// `docker buildx imagetools inspect`). Renovate's docker manager keeps the digest current.
export const DEFAULT_IMAGE =
  "wealthfolio/wealthfolio:3.13.1@sha256:a51bf08440ec3c517b728e4d5a7d9134cc564e1749eec45bd4f0b7f39573336e";

// Never used by anything this repository runs.
export const RESERVED_PORTS = [1719, 1720, 1723];

// A local TCP port for the server: a plain decimal from 1024 to 65535, not reserved.
export function parsePort(text) {
  const value = String(text ?? "").trim();
  if (!/^\d{1,5}$/.test(value)) throw new Error(`PMS_SPIKE_PORT must be a port number, not ${JSON.stringify(text)}`);
  const port = Number(value);
  if (port < 1024 || port > 65535) throw new Error(`PMS_SPIKE_PORT must be from 1024 to 65535, not ${port}`);
  if (RESERVED_PORTS.includes(port)) throw new Error(`port ${port} is reserved; choose another`);
  return port;
}

// The spike only talks to a Docker daemon on this machine, through a Unix socket: a remote daemon
// couldn't bind-mount the run's data folder, and would publish the port somewhere else.
// `dockerHost` is $DOCKER_HOST, `contextHost` the current context's endpoint
// (`docker context inspect --format '{{.Endpoints.docker.Host}}'`, which honours $DOCKER_CONTEXT).
export function dockerEndpointProblem({ dockerHost, contextHost }) {
  const local = (host) => /^unix:\/\/\/\S+$/.test(host);
  if (dockerHost && !local(dockerHost)) return `DOCKER_HOST is ${dockerHost}; the spike needs the local Docker daemon (unix://)`;
  if (!dockerHost && !local(contextHost ?? "")) {
    return `the current Docker context points at ${contextHost || "nothing"}; the spike needs the local Docker daemon (unix://)`;
  }
  return null;
}

// One path segment, as Wealthfolio names profile folders (a UUID).
export function checkProfileId(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
    throw new Error(`profiles.json names the profile ${JSON.stringify(id)}, which isn't a single folder name`);
  }
  return id;
}

// The profile's database and its WAL files, resolved through any links, each a regular file
// inside `dataDir`. Returns the database's real path.
export async function profileDatabase(dataDir, profileId) {
  const root = await realpath(dataDir);
  const path = join(root, "profiles", checkProfileId(profileId), "app.db");
  let database;
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    const stats = await lstat(file).catch((error) => (error.code === "ENOENT" && file !== path ? null : Promise.reject(error)));
    if (!stats) continue;
    const real = await realpath(file);
    if (!real.startsWith(root + sep)) throw new Error(`${file} resolves to ${real}, outside the run's data folder ${root}`);
    if (!(await lstat(real)).isFile()) throw new Error(`${real} isn't a regular file`);
    database ??= real;
  }
  return database;
}

// Stops the container once, however the run ends. `stop(id)` returns { ok, detail }. A failure
// is reported with the command to run by hand.
export function containerCleanup(stop, report = console.error) {
  let id;
  let result;
  return {
    track(containerId) {
      if (!/^[0-9a-f]{12,64}$/.test(containerId)) throw new Error(`not a container ID: ${containerId}`);
      id = containerId;
    },
    get id() {
      return id;
    },
    run() {
      if (result || !id) return result ?? { ok: true };
      try {
        result = stop(id);
      } catch (error) {
        result = { ok: false, detail: error.message };
      }
      if (!result.ok) report(`Couldn't stop the spike's container (${result.detail}). Stop it with: docker stop ${id}`);
      return result;
    },
  };
}
