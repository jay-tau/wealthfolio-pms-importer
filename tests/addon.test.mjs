import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

// Bundles src/addon.tsx with esbuild (Vite's own), leaving the packages external, into the checkout's
// gitignored `.cache/` (never node_modules, which may be shared or read-only): the externals resolve
// from the repository's node_modules above it, as the mounted test's do.
const esbuild = createRequire(createRequire(import.meta.url).resolve("vite"))("esbuild");
await mkdir(resolve(".cache"), { recursive: true });
const temporary = await mkdtemp(resolve(".cache/pms-addon-test-"));
after(() => rm(temporary, { recursive: true, force: true }));
const outfile = join(temporary, "addon.mjs");
// Vite's inline worker import (src/analysis/spawn.ts) becomes a stub class: esbuild doesn't read
// `?worker&inline`, and nothing here starts a worker.
const workerStub = {
  name: "vite-worker-stub",
  setup(build) {
    build.onResolve({ filter: /\?worker&inline$/ }, (args) => ({ path: args.path, namespace: "worker-stub" }));
    build.onLoad({ filter: /.*/, namespace: "worker-stub" }, () => ({ contents: "export default class StubWorker {}", loader: "js" }));
  },
};
await esbuild.build({
  entryPoints: [resolve("src/addon.tsx")], outfile, bundle: true, format: "esm", platform: "node",
  jsx: "automatic", packages: "external", logLevel: "silent", plugins: [workerStub],
});
const { default: enable } = await import(pathToFileURL(outfile).href);

test("the route renders the page while enabled and nothing once disabled", () => {
  let route, disable;
  const client = {};
  enable({
    router: { add: (r) => (route = r) },
    onDisable: (fn) => (disable = fn),
    api: { query: { getClient: () => client } },
  });
  assert.equal(route.id, "pms-importer");
  assert.equal(route.path, "/addons/pms-importer");
  const element = route.component({ location: {} });
  assert.equal(element.props.client, client);
  // The page gets the host layer on the SDK and the analysis worker's spawner.
  const page = element.props.children;
  assert.equal(typeof page.props.deps.host.listAccounts, "function");
  assert.equal(typeof page.props.spawn, "function");
  assert.equal(route.component({ location: {} }).props.children.props.deps, page.props.deps, "one set of deps for the session");
  disable();
  assert.equal(route.component({ location: {} }), null);
});
