// manifest.json against spec §12 and the SDK's permission catalogue. Wealthfolio refuses a call the
// manifest doesn't declare (createPermissionGuard in the host's type-bridge.ts).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { HOST_DEPENDENCIES } from "@wealthfolio/addon-sdk/host-dependencies";
import { PERMISSION_CATEGORIES } from "@wealthfolio/addon-sdk/permissions";

const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
const pkg = JSON.parse(await readFile("package.json", "utf8"));

// Spec §12, with the SDK's category and function names.
const SPEC = {
  accounts: ["getAll", "create"],
  activities: ["getAll", "checkImport", "import"],
  portfolio: ["getHoldings"],
  events: ["onUpdateComplete", "onUpdateError"],
  "market-data": ["searchTicker"],
  assets: ["getProfile"],
  settings: ["get"],
};

test("declares exactly the permissions of spec §12", () => {
  const declared = Object.fromEntries(manifest.permissions.map((p) => [p.category, p.functions]));
  assert.deepEqual(declared, SPEC);
  assert.equal(manifest.permissions.length, Object.keys(SPEC).length, "a category is declared twice");
});

test("every declared function is in the SDK's catalogue", () => {
  const catalogue = new Map(PERMISSION_CATEGORIES.map((c) => [c.id, new Set(c.functions)]));
  for (const { category, functions } of manifest.permissions) {
    assert.ok(catalogue.has(category), `${category} isn't an SDK category`);
    for (const fn of functions) assert.ok(catalogue.get(category).has(fn), `${category}: ${fn} isn't in the SDK`);
  }
});

test("every permission says what it's for, and storage isn't declared", () => {
  for (const { category, purpose } of manifest.permissions) {
    assert.equal(typeof purpose, "string", category);
    assert.ok(purpose.length > 20, `${category}'s purpose is too short`);
    assert.notEqual(category, "storage");
  }
});

test("the route and sidebar link use the add-on id", () => {
  assert.equal(manifest.id, "pms-importer");
  assert.deepEqual(manifest.contributes.routes, [{ id: "pms-importer" }]);
  const [link] = manifest.contributes.links.sidebar;
  assert.equal(link.route, "pms-importer");
});

test("package.json and manifest.json agree", () => {
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.main, pkg.main);
  assert.equal(manifest.sdkVersion, "3.14.0");
  assert.equal(manifest.minWealthfolioVersion, "3.14.0");
  // The SDK's list of what the host provides at run time, which vite.config.ts keeps out of the
  // bundle: the manifest and the peer dependencies declare all of it, at the SDK's ranges.
  assert.deepEqual(manifest.hostDependencies, HOST_DEPENDENCIES);
  assert.deepEqual(pkg.peerDependencies, HOST_DEPENDENCIES);
  for (const name of ["@wealthfolio/addon-sdk", "@wealthfolio/ui"]) {
    assert.equal(manifest.hostDependencies[name], "^3.14.0", name);
    assert.equal(pkg.devDependencies[name], "^3.14.0", name);
  }
  assert.equal(pkg.devDependencies["@wealthfolio/addon-dev-tools"], "^3.14.0");
});

// The SDK's namespaces on ctx.api, by the permission category the host's guard checks them under
// (type-bridge.ts); storage and the query client are granted to every add-on.
const NAMESPACES = { accounts: "accounts", activities: "activities", portfolio: "portfolio", events: "events", market: "market-data", assets: "assets", settings: "settings" };
const UNGATED = new Set(["storage", "query"]);

test("the calls the add-on makes on ctx.api are exactly the declared permissions (spec §12)", async () => {
  const { readdir } = await import("node:fs/promises");
  const files = [];
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(`${dir}/${e.name}`);
      else if (/\.tsx?$/.test(e.name) && !e.name.startsWith("fake")) files.push(`${dir}/${e.name}`);
    }
  };
  await walk("src");
  const used = {};
  for (const file of files) {
    // Code only: comments name calls too.
    const code = (await readFile(file, "utf8")).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    for (const [, ns, fn, sub] of code.matchAll(/\bapi\.(\w+)\.(\w+)(?:\.(\w+))?/g)) {
      if (UNGATED.has(ns)) continue;
      const category = NAMESPACES[ns];
      assert.ok(category, `${file}: api.${ns} isn't a namespace this test knows`);
      // events.portfolio.onUpdateComplete: the function is the third name.
      const name = ns === "events" ? sub : fn;
      (used[category] ??= new Set()).add(name);
    }
  }
  const declared = Object.fromEntries(manifest.permissions.map((p) => [p.category, [...p.functions].sort()]));
  assert.deepEqual(Object.fromEntries(Object.entries(used).map(([c, s]) => [c, [...s].sort()])), declared);
});
