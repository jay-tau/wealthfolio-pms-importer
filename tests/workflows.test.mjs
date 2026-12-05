import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { spawnSync } from "node:child_process";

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
  // After publishing: the tag is read back first and a confirmed mismatch deletes; then the
  // release. The retry behaviour itself is tested by running scripts/read-retry.sh below.
  const after = publish.slice(create);
  for (const text of [". scripts/read-retry.sh", '|| unreadable "the tag"', '[ "$tagged" = "$GITHUB_SHA" ] || delete_release', '|| unreadable "the release"', '[ "$released" = "$GITHUB_REF_NAME" ] || delete_release'])
    assert.notEqual(after.indexOf(text), -1, `after gh release create, no ${text}`);
  assert.ok(after.indexOf('[ "$tagged" = "$GITHUB_SHA" ] || delete_release') < after.indexOf('|| unreadable "the release"'), "a confirmed tag mismatch is acted on before the release is read");
  assert.doesNotMatch(after, /--cleanup-tag/, "deleting the release must keep the tag");
  assert.match(release, /- if: github\.event\.repository\.visibility == 'public' \|\| vars\.ATTEST_BUILD_PROVENANCE == 'true'\n\s+uses: actions\/attest@/);
});

test("Node and pnpm versions are exact", async () => {
  assert.match(await readFile(".node-version", "utf8"), /^\d+\.\d+\.\d+\n$/);
  assert.match(JSON.parse(await readFile("package.json", "utf8")).packageManager, /^pnpm@\d+\.\d+\.\d+$/);
});

// Runs read_retry from scripts/read-retry.sh in bash against a fake command that fails `failures`
// times, printing an error body to stdout each time (as gh api does), then prints the real answer.
function readRetry(failures) {
  const script = `
    . scripts/read-retry.sh
    counter=$(mktemp -p "\${TMPDIR:-/var/tmp}")
    echo 0 > "$counter"
    # Each attempt runs in a subshell, so the count lives in a file.
    flaky() { local n=$(( $(cat "$counter") + 1 )); echo "$n" > "$counter"; if [ "$n" -le ${failures} ]; then echo '{"message":"Service Unavailable"}'; return 1; fi; echo abc123; }
    out=$(read_retry flaky) && echo "ok:$out" || echo "failed:$out"
    rm -f "$counter"
  `;
  const run = spawnSync("bash", ["-c", script], { env: { ...process.env, READ_RETRY_DELAY: "0" }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

test("read_retry returns only the successful attempt's output", () => {
  assert.equal(readRetry(0), "ok:abc123");
  assert.equal(readRetry(2), "ok:abc123");
  assert.equal(readRetry(4), "ok:abc123");
});

test("read_retry fails with no output when every attempt fails", () => {
  assert.equal(readRetry(5), "failed:");
});
