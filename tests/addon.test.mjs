import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

// Bundles src/addon.tsx with esbuild (Vite's own), leaving the packages external, into a folder
// inside node_modules so the externals resolve.
const esbuild = createRequire(createRequire(import.meta.url).resolve("vite"))("esbuild");
await mkdir(resolve("node_modules/.cache"), { recursive: true });
const temporary = await mkdtemp(resolve("node_modules/.cache/pms-addon-test-"));
after(() => rm(temporary, { recursive: true, force: true }));
const outfile = join(temporary, "addon.mjs");
await esbuild.build({
  entryPoints: [resolve("src/addon.tsx")], outfile, bundle: true, format: "esm", platform: "node",
  jsx: "automatic", packages: "external", logLevel: "silent",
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
  disable();
  assert.equal(route.component({ location: {} }), null);
});
