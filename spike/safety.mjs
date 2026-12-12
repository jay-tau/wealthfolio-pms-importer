// The spike's guards, kept apart from spike/run.mjs so tests/spike-safety.test.mjs can check them
// without Docker: which ports and Docker daemons the spike accepts, what reaches the container,
// which files it may read from the server's data, and how it removes its container.
import { lstat, realpath } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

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
export const localEndpoint = (host) => /^unix:\/\/\/\S+$/.test(host ?? "");
export function dockerEndpointProblem({ dockerHost, contextHost }) {
  if (dockerHost && !localEndpoint(dockerHost)) return `DOCKER_HOST is ${dockerHost}; the spike needs the local Docker daemon (unix://)`;
  if (!dockerHost && !localEndpoint(contextHost)) {
    return `the current Docker context points at ${contextHost || "nothing"}; the spike needs the local Docker daemon (unix://)`;
  }
  return null;
}

// The endpoint the spike pins, resolved once at startup: $DOCKER_HOST if set, else the context's.
// Every docker command then names it explicitly, so a later change of context can't redirect one.
export function dockerEndpoint({ dockerHost, contextHost }) {
  const problem = dockerEndpointProblem({ dockerHost, contextHost });
  if (problem) throw new Error(problem);
  return dockerHost || contextHost;
}

// A docker command against the pinned endpoint: `--host` on the command line, and an environment
// with DOCKER_HOST set to the same endpoint and no DOCKER_CONTEXT, so nothing else picks the daemon.
export function dockerCommand(endpoint, args, env = process.env) {
  if (!localEndpoint(endpoint)) throw new Error(`not a local Docker endpoint: ${endpoint}`);
  const { DOCKER_CONTEXT, ...rest } = env;
  return { args: ["--host", endpoint, ...args], env: { ...rest, DOCKER_HOST: endpoint } };
}

// Proxy variables, set empty in the container so the Docker client's proxy settings
// (~/.docker/config.json "proxies") aren't injected into it.
export const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "FTP_PROXY"]
  .flatMap((name) => [name, name.toLowerCase()]);
export const clearedProxyArgs = () => PROXY_VARIABLES.flatMap((name) => ["-e", `${name}=`]);

// Proxy variables in a container's Config.Env (`docker inspect`) that aren't empty.
export function proxyProblem(env) {
  const set = (env ?? []).filter((entry) => {
    const [name, ...value] = entry.split("=");
    return PROXY_VARIABLES.includes(name) && value.join("=") !== "";
  });
  const missing = PROXY_VARIABLES.filter((name) => !(env ?? []).includes(`${name}=`));
  if (set.length) return `the container has proxy variables set: ${set.map((e) => e.split("=")[0]).join(", ")}`;
  if (missing.length) return `the container doesn't clear ${missing.join(", ")}`;
  return null;
}

// fetch for the spike's own server: a redirect is an error, never followed.
export const fetchLocal = (url, init = {}, fetchImpl = fetch) => fetchImpl(url, { ...init, redirect: "error" });

// One path segment, as Wealthfolio names profile folders (a UUID).
export function checkProfileId(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
    throw new Error(`profiles.json names the profile ${JSON.stringify(id)}, which isn't a single folder name`);
  }
  return id;
}

// A file the server wrote, as its real path: a regular file, not a link, whose real path (through
// any linked parent folder) is inside `dataDir`. `relative` is a path under `dataDir`.
// `{ optional: true }` returns null for a missing file.
export async function dataFile(dataDir, relative, { optional = false } = {}) {
  const root = await realpath(dataDir);
  const path = join(root, relative);
  const stats = await lstat(path).catch((error) => (optional && error.code === "ENOENT" ? null : Promise.reject(error)));
  if (!stats) return null;
  if (stats.isSymbolicLink()) throw new Error(`${path} is a symbolic link; the spike reads only regular files the server wrote`);
  if (!stats.isFile()) throw new Error(`${path} isn't a regular file`);
  const real = await realpath(path);
  if (!real.startsWith(root + sep)) throw new Error(`${path} resolves to ${real}, outside the run's data folder ${root}`);
  return real;
}

// The profile's database as `dataFile` checks it, and the SQLite -wal and -shm files beside the
// path that will actually be opened. Returns the database's real path.
export async function profileDatabase(dataDir, profileId) {
  const database = await dataFile(dataDir, join("profiles", checkProfileId(profileId), "app.db"));
  const root = await realpath(dataDir);
  const folder = dirname(database).slice(root.length + 1);
  for (const suffix of ["-wal", "-shm"]) await dataFile(dataDir, join(folder, `app.db${suffix}`), { optional: true });
  return database;
}

// Removes the container once, however the run ends. `remove(id)` returns { ok, detail }. Before
// `docker create` the run calls `watch(label)`; if the run ends before `track(id)`, `find(label)`
// lists any container the create made, so an interrupt can't leave one untracked. A failure is
// reported with the command to run by hand.
export function containerCleanup({ remove, find = () => [], host }, report = console.error) {
  // Shell-quoted, so the printed command pastes correctly whatever the socket path holds.
  const quote = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;
  const docker = host ? `docker --host ${quote(host)}` : "docker";
  const checkId = (containerId) => {
    if (!/^[0-9a-f]{12,64}$/.test(containerId)) throw new Error(`not a container ID: ${containerId}`);
    return containerId;
  };
  let label;
  let id;
  let result;
  const reported = new Set();
  return {
    watch(containerLabel) {
      if (!/^[\w.-]+=[\w.-]+$/.test(containerLabel)) throw new Error(`not a label: ${containerLabel}`);
      label = containerLabel;
    },
    track(containerId) {
      id = checkId(containerId);
    },
    get id() {
      return id;
    },
    forgetResult() { result = undefined; },
    run() {
      // A removal that succeeded is remembered; a failed one is tried again on the next run() (the
      // exit path's, say), each failure reported once.
      if (result?.ok) return result;
      const say = (message) => {
        if (!reported.has(message)) report(message);
        reported.add(message);
      };
      let ids;
      try {
        ids = id ? [id] : label ? find(label).map(checkId) : [];
      } catch (error) {
        result = { ok: false, detail: error.message };
        say(`Couldn't look for the spike's container (${result.detail}). Look for it with: ${docker} ps -a --filter label=${label}`);
        return result;
      }
      // Nothing to remove yet: don't remember that, so a later run() still removes what's tracked.
      if (!ids.length) return { ok: true };
      result = { ok: true };
      for (const each of ids) {
        let removed;
        try {
          removed = remove(each);
        } catch (error) {
          removed = { ok: false, detail: error.message };
        }
        if (!removed.ok) {
          result = removed;
          say(`Couldn't remove the spike's container (${removed.detail}). Remove it with: ${docker} rm --force ${each}`);
        }
      }
      return result;
    },
  };
}
