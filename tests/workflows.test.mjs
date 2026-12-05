import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

const files = (await readdir(".github/workflows")).filter((f) => f.endsWith(".yml"));
const workflows = await Promise.all(files.map(async (f) => [f, await readFile(`.github/workflows/${f}`, "utf8")]));

test("every external action is pinned to a commit, with its tag in a comment", () => {
  for (const [file, text] of workflows) {
    for (const [, action] of text.matchAll(/^\s*(?:-\s+)?uses:\s*(.+)$/gm)) {
      if (action.startsWith("./")) continue;
      assert.match(action, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${file}: ${action}`);
    }
  }
});

// The steps of each checkout, up to the next step.
const steps = (text, action) => text.split(/\n(?=\s*- )/).filter((step) => step.includes(`uses: ${action}@`));

test("checkouts don't keep the token, and Node and pnpm come from the repository's pins", () => {
  for (const [file, text] of workflows) {
    for (const step of steps(text, "actions/checkout")) assert.match(step, /persist-credentials: false/, file);
    for (const step of steps(text, "actions/setup-node")) assert.match(step, /node-version-file: \.node-version/, file);
    for (const step of steps(text, "pnpm/action-setup")) assert.doesNotMatch(step, /version:/, file);
    assert.doesNotMatch(text, /node-version:/, file);
  }
});

test("every job that runs steps has a timeout and sets up Node", () => {
  for (const [file, text] of workflows) {
    const jobs = text.slice(text.indexOf("\njobs:")).split(/\n(?= {2}[\w-]+:\n)/).slice(1);
    assert.ok(jobs.length > 0, file);
    for (const job of jobs) {
      if (!job.includes("steps:")) continue;
      const name = job.trim().split(":")[0];
      assert.match(job, /timeout-minutes: \d+/, `${file}: ${name}`);
      assert.match(job, /uses: actions\/setup-node@/, `${file}: ${name}`);
    }
  }
});

test("the release publishes only a tag on main that still names the built commit", () => {
  const release = workflows.find(([f]) => f === "release.yml")[1];
  assert.match(release, /git merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/);
  const start = release.indexOf("- name: Release");
  assert.notEqual(start, -1, "no Release step");
  const publish = release.slice(start);
  const at = (text) => {
    const index = publish.indexOf(text);
    assert.notEqual(index, -1, `the Release step has no ${text}`);
    return index;
  };
  const create = at("gh release create");
  assert.ok(at("compare/$GITHUB_SHA...main") < create, "the main check comes after publishing");
  assert.ok(at("commits/refs/tags/$GITHUB_REF_NAME") < create, "the tag check comes after publishing");
  // After publishing: the tag and the release's tag are read again, and a mismatch deletes the
  // release and fails the job.
  const after = publish.slice(create);
  const verify = [
    'tagged=$(read_retry gh api "repos/$GITHUB_REPOSITORY/commits/refs/tags/$GITHUB_REF_NAME" --jq .sha)',
    'released=$(read_retry gh release view "$GITHUB_REF_NAME" --json tagName --jq .tagName)',
    "the release was left in place",
    'if [ "$tagged" != "$GITHUB_SHA" ] || [ "$released" != "$GITHUB_REF_NAME" ]; then',
    'gh release delete "$GITHUB_REF_NAME" --yes',
  ].map((text) => {
    const index = after.indexOf(text);
    assert.notEqual(index, -1, `after gh release create, no ${text}`);
    return index;
  });
  assert.deepEqual([...verify].sort((a, b) => a - b), verify, "the post-publish check is out of order");
  assert.ok(after.indexOf("exit 1", verify.at(-1)) > verify.at(-1), "a deleted release doesn't fail the job");
  assert.doesNotMatch(after, /--cleanup-tag/, "deleting the release must keep the tag");
  assert.match(release, /- if: github\.event\.repository\.visibility == 'public' \|\| vars\.ATTEST_BUILD_PROVENANCE == 'true'\n\s+uses: actions\/attest@/);
});

test("Node and pnpm versions are exact", async () => {
  assert.match(await readFile(".node-version", "utf8"), /^\d+\.\d+\.\d+\n$/);
  assert.match(JSON.parse(await readFile("package.json", "utf8")).packageManager, /^pnpm@\d+\.\d+\.\d+$/);
});

test("after publishing, an unreadable tag or release fails without deleting; only a confirmed mismatch deletes", () => {
  const release = workflows.find(([f]) => f === "release.yml")[1];
  const readBack = release.indexOf("read_retry gh api");
  const unreadable = release.indexOf("the release was left in place");
  const del = release.indexOf("gh release delete");
  for (const [name, at] of Object.entries({ readBack, unreadable, del })) assert.notEqual(at, -1, `${name} is missing`);
  assert.ok(readBack < unreadable && unreadable < del, "reads and the unreadable exit come before any delete");
  assert.doesNotMatch(release, /\|\| tagged=unreadable|\|\| released=unreadable/);
});
