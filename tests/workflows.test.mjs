import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm as fsRm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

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

// A scratch folder for the bash tests, created by Node (portable; no GNU-only mktemp flags).
const scratch = await mkdtemp(join(tmpdir(), "pms-workflow-test-"));
after(() => fsRm(scratch, { recursive: true, force: true }));

// Runs read_retry from scripts/read-retry.sh in bash against a fake command that fails `failures`
// times, printing an error body to stdout each time (as gh api does), then prints the real answer.
// Each attempt runs in a subshell, so the count lives in a file.
function readRetry(failures) {
  const counter = join(scratch, `count-${failures}`);
  const script = `
    set -e
    . scripts/read-retry.sh
    echo 0 > "$COUNTER"
    flaky() { local n; n=$(( $(cat "$COUNTER") + 1 )); echo "$n" > "$COUNTER"; if [ "$n" -le ${failures} ]; then echo '{"message":"Service Unavailable"}'; return 1; fi; echo abc123; }
    if out=$(read_retry flaky); then echo "ok:$out"; else echo "failed:$out"; fi
  `;
  const run = spawnSync("bash", ["-c", script], { env: { ...process.env, READ_RETRY_DELAY: "0", COUNTER: counter }, encoding: "utf8" });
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

// The Release step's lines after `gh release create`, run in bash with a fake `gh`.
const releaseYml = workflows.find(([f]) => f === "release.yml")[1];
const runLines = releaseYml.slice(releaseYml.indexOf("- name: Release")).split("\n");
const createAt = runLines.findIndex((l) => l.includes("gh release create"));
const indent = runLines[createAt].match(/^ */)[0];
let endAt = createAt + 1;
while (endAt < runLines.length && (runLines[endAt].startsWith(indent) || runLines[endAt].trim() === "")) endAt++;
// Start after the create command's last line (the first from it that doesn't end with "\\").
let afterCreate = createAt;
while (runLines[afterCreate].trimEnd().endsWith("\\")) afterCreate++;
const postPublish = runLines.slice(afterCreate + 1, endAt).map((l) => l.slice(indent.length)).join("\n");

// tag/release: the answer the fake gh gives ("fail" = every call fails with an error body).
function postPublishRun({ tag, release, del = "ok" }) {
  const log = join(scratch, `gh-${tag}-${release}-${del}.log`);
  const fake = `
    gh() {
      echo "$*" >> "$GH_LOG"
      case "$1 $2" in
        "api repos/"*) [ "$FAKE_TAG" = fail ] && { echo '{"message":"Service Unavailable"}'; return 1; }; echo "$FAKE_TAG" ;;
        "release view") [ "$FAKE_RELEASE" = fail ] && { echo '{"message":"Service Unavailable"}'; return 1; }; echo "$FAKE_RELEASE" ;;
        "release delete") [ "$FAKE_DELETE" = fail ] && return 1; return 0 ;;
        *) echo "unexpected gh $*" >&2; return 2 ;;
      esac
    }
  `;
  const run = spawnSync("bash", ["-e", "-c", fake + postPublish], {
    env: { ...process.env, READ_RETRY_DELAY: "0", GH_LOG: log, FAKE_TAG: tag, FAKE_RELEASE: release, FAKE_DELETE: del,
      GITHUB_SHA: "built", GITHUB_REF_NAME: "v1.0.0", GITHUB_REPOSITORY: "owner/repo" },
    encoding: "utf8",
  });
  let calls = "";
  try { calls = readFileSync(log, "utf8"); } catch {}
  const deletes = calls.split("\n").filter((l) => l.startsWith("release delete "));
  return { status: run.status, deleted: deletes.length > 0, deletes, viewed: /^release view /m.test(calls), stdout: run.stdout };
}

test("after publishing: a release that checks out is kept", () => {
  const r = postPublishRun({ tag: "built", release: "v1.0.0" });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.deleted, false);
});

test("after publishing: a tag on another commit deletes the release before reading it, and fails", () => {
  const r = postPublishRun({ tag: "moved", release: "v1.0.0" });
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.deletes, ["release delete v1.0.0 --yes"]);
  assert.match(r.stdout, /the release was deleted/);
  assert.equal(r.viewed, false);
});

test("after publishing: a release under another tag is deleted, and fails", () => {
  const r = postPublishRun({ tag: "built", release: "v9.9.9" });
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.deletes, ["release delete v1.0.0 --yes"]);
});

test("after publishing: an unreadable tag or release fails without deleting", () => {
  for (const r of [postPublishRun({ tag: "fail", release: "v1.0.0" }), postPublishRun({ tag: "built", release: "fail" })]) {
    assert.notEqual(r.status, 0, r.stdout);
    assert.equal(r.deleted, false);
    assert.match(r.stdout, /the release was left in place/);
  }
});

test("after publishing: a failed delete says the release is still published", () => {
  const r = postPublishRun({ tag: "moved", release: "v1.0.0", del: "fail" });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /deleting the release failed, so it is still published/);
  assert.doesNotMatch(r.stdout, /the release was deleted/);
});
