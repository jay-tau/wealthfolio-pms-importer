import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { TYPES, titleProblem } from "../scripts/check-pr-title.mjs";

const script = resolve("scripts/check-pr-title.mjs");

test("accepts Conventional Commit titles of every type, with or without a scope or !", () => {
  assert.deepEqual(TYPES, ["feat", "fix", "docs", "test", "refactor", "perf", "build", "ci", "chore", "revert"]);
  for (const type of TYPES) {
    for (const title of [`${type}: do a thing`, `${type}(import): do a thing`, `${type}!: do a thing`, `${type}(import)!: do a thing`]) {
      assert.equal(titleProblem(title), undefined, title);
    }
  }
  for (const title of [
    "feat(import): read holdings reports (WealthSpectrum)",
    "chore(deps): update build and test tools",
    "revert: feat(import): read holdings reports (#12)",
    "fix(parser/csv): accept a BOM",
    "build(node-26.x): use Node 26",
    "fix(ui_page): keep the drop zone visible",
    "ci(.github): pin the actions",
    "test(test-support): share the fixtures",
    "build(@scope/pkg): update the package",
    "chore(@wealthfolio/addon-sdk): follow 3.14",
    "fix(-x): an odd but valid scope",
    "docs: explain `pnpm changelog`",
    "feat!: drop the old layout: re-import your reports",
    "fix: read ```csv``` blocks",
    "fix: show `~~~` and `` ` `` in errors",
  ]) assert.equal(titleProblem(title), undefined, title);
});

test("rejects titles that aren't Conventional Commits, saying why", () => {
  const cases = [
    ["", /empty/],
    ["   ", /empty/],
    ["Add a parser", /doesn't start with/],
    ["Scaffold the add-on and spike Wealthfolio's import behaviour (#1)", /doesn't start with/],
    ["WIP feat: x", /doesn't start with/],
    [" feat: x", /doesn't start with/],
    ["[feat] x", /doesn't start with/],
    ["feat!(import): x", /doesn't start with/],
    ["feat (import): x", /doesn't start with/],
    ["feat(import) : x", /doesn't start with/],
    ["feat(import)(ui): x", /doesn't start with/],
    ["feat(import x", /doesn't start with/],
    ["Feat: x", /"Feat" must be lowercase/],
    ["FIX(import): x", /"FIX" must be lowercase/],
    ["feature: x", /"feature" isn't one of the types/],
    ["style: x", /"style" isn't one of the types/],
    ["fixup!: x", /"fixup" isn't one of the types/],
    [": x", /"" isn't one of the types/],
    ["feat(): x", /scope "" must be/],
    ["feat(Import): x", /scope "Import" must be/],
    ["feat(a b): x", /scope "a b" must be/],
    ["feat(@): x", /scope "@" must be/],
    ["feat(@/pkg): x", /scope "@\/pkg" must be/],
    ["feat(a//b): x", /scope "a\/\/b" must be/],
    ["feat(a/): x", /scope "a\/" must be/],
    ["feat(/a): x", /scope "\/a" must be/],
    ["feat(a@b): x", /scope "a@b" must be/],
    ["feat!!: x", /doesn't start with/],
    ["feat(import)!!: x", /doesn't start with/],
    ["feat: one line\nanother line", /line break/],
    ["feat: one line\r\nanother line", /line break/],
    ["feat: x\n", /line break/],
    ['Revert "feat(import): read holdings reports (#12)"', /GitHub's revert title: use "revert: feat\(import\): read holdings reports \(#12\)"/],
    ['Revert "Revert "feat: x""', /GitHub's revert title/],
    ["feat:", /summary after the colon is empty/],
    ["feat(import)!:  ", /summary after the colon is empty/],
    ["feat:x", /one space/],
    ["feat:  x", /one space/],
    ["feat:\tx", /the title has a tab; use spaces/],
    ["fix: read\ttabbed reports", /the title has a tab/],
    ["feat: x ", /ends with a space/],
    ["fix: ~~~example", /the summary starts with ``` or ~~~, which would start a code block in the release notes/],
    ["fix: ```x", /the summary starts with ``` or ~~~/],
    ["fix(import): ```csv``` should import", /the summary starts with ``` or ~~~/],
    ["fix!: ~~~~ fences", /the summary starts with ``` or ~~~/],
    ["fix: show \\` in errors", /backslash-escaped backtick/],
    ["fix(import): read `a\\`` cells", /backslash-escaped backtick/],
  ];
  for (const [title, problem] of cases) assert.match(titleProblem(title) ?? "(accepted)", problem, JSON.stringify(title));
});

function run(env) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "PR_TITLE" && key !== "GITHUB_ACTIONS"));
  return spawnSync(process.execPath, [script], { env: { ...clean, ...env }, encoding: "utf8" });
}

test("the script reads PR_TITLE and exits 0 for a Conventional Commit", () => {
  const result = run({ PR_TITLE: "feat(import): read holdings reports" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /is a Conventional Commit/);
});

test("the script exits 1 with the problem and the format for any other title", () => {
  const result = run({ PR_TITLE: "Add a parser" });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^The pull request's title "Add a parser" isn't a Conventional Commit: it doesn't start with/);
  assert.match(result.stdout, /type\(scope\)!: summary/);
  assert.match(result.stdout, /feat, fix, docs, test, refactor, perf, build, ci, chore, revert/);
});

test("on GitHub Actions, the problem is an error annotation, escaped as a workflow command", () => {
  const result = run({ PR_TITLE: "100% done\n::warning::x", GITHUB_ACTIONS: "true" });
  assert.equal(result.status, 1);
  const [first] = result.stdout.split("\n");
  assert.match(first, /^::error title=PR title::The pull request's title "100%25 done\\n::warning::x" isn't a Conventional Commit/);
  assert.doesNotMatch(result.stdout, /^::warning::/m);
});

test("the script exits 2 without PR_TITLE", () => {
  const result = run({});
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Set PR_TITLE/);
});
