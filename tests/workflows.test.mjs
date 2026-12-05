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
  assert.ok(at(". scripts/read-retry.sh") < create, "read_retry is defined before publishing");
  assert.ok(at("compare/$GITHUB_SHA...main") < create, "the main check comes after publishing");
  assert.ok(at("commits/refs/tags/$GITHUB_REF_NAME") < create, "the tag check comes after publishing");
  // The last check before publishing: the tag isn't in .release-abandoned on main.
  const abandoned = at("contents/.release-abandoned?ref=main");
  assert.ok(at("commits/refs/tags/$GITHUB_REF_NAME") < abandoned && abandoned < create, "the abandoned check comes right before publishing");
  assert.doesNotMatch(publish.slice(abandoned, create), /gh api "repos\/\$GITHUB_REPOSITORY\/(compare|commits)/, "nothing else is checked between it and publishing");
  // After publishing: the tag is read back first and a confirmed mismatch deletes; then the
  // release. The retry behaviour itself is tested by running scripts/read-retry.sh below.
  const after = publish.slice(create);
  for (const text of ['|| unreadable "the tag"', '[ "$tagged" = "$GITHUB_SHA" ] || delete_release', '|| unreadable "the release"', '[ "$released" = "$GITHUB_REF_NAME" ] || delete_release'])
    assert.notEqual(after.indexOf(text), -1, `after gh release create, no ${text}`);
  assert.ok(after.indexOf('[ "$tagged" = "$GITHUB_SHA" ] || delete_release') < after.indexOf('|| unreadable "the release"'), "a confirmed tag mismatch is acted on before the release is read");
  assert.doesNotMatch(after, /--cleanup-tag/, "deleting the release must keep the tag");
  assert.match(release, /- if: github\.event\.repository\.visibility == 'public' \|\| vars\.ATTEST_BUILD_PROVENANCE == 'true'\n\s+uses: actions\/attest@/);
});

// Each step's script: a one-line `run: ...`, or the lines indented under `run: |`.
function runScripts(text) {
  const lines = text.split("\n");
  const scripts = [];
  lines.forEach((line, i) => {
    const run = /^(\s*)(- )?run:\s*(.*)$/.exec(line);
    if (!run) return;
    if (!/^[|>]/.test(run[3])) return void scripts.push(run[3]);
    const indent = run[1].length + (run[2] ? 2 : 0);
    let end = i + 1;
    while (end < lines.length && (!lines[end].trim() || lines[end].search(/\S/) > indent)) end++;
    scripts.push(lines.slice(i + 1, end).join("\n"));
  });
  return scripts;
}

test("no run script contains a ${{ }} expression: values reach scripts through env", () => {
  const all = workflows.flatMap(([file, text]) => runScripts(text).map((script) => [file, script]));
  assert.ok(all.some(([, script]) => script.includes("gh release create") && script.includes("delete_release")), "multi-line scripts are read whole");
  for (const [file, script] of all) assert.doesNotMatch(script, /\$\{\{/, `${file}: ${script}`);
});

test("the PR title check runs on every title change, reads the title from env, and can only read", async () => {
  const prTitle = workflows.find(([f]) => f === "pr-title.yml")?.[1];
  assert.ok(prTitle, "no pr-title.yml");
  assert.match(prTitle, /^on:\n {2}pull_request:\n {4}types: \[opened, edited, synchronize, reopened\]\n/m);
  assert.doesNotMatch(prTitle, /pull_request_target/);
  assert.match(prTitle, /^permissions:\n {2}contents: read\n\n/m);
  assert.equal(prTitle.match(/permissions:/g).length, 1, "no job widens the permissions");
  assert.match(prTitle, /env:\n\s+PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}\n\s+run: node scripts\/check-pr-title\.mjs\n/);
  // The check's name, which the README says to require on main.
  assert.match(prTitle, /\n {2}conventional-commit:\n(?: {4}#.*\n)* {4}name: PR title\n/);
  assert.match(await readFile("README.md", "utf8"), /The \*\*PR title\*\* check is required on `main`/);
});

test("the release checks the changelog's generated lists against the tag's commits before CI", () => {
  const release = workflows.find(([f]) => f === "release.yml")[1];
  const check = release.slice(release.indexOf("\n  check:\n"), release.indexOf("\n  ci:\n"));
  assert.match(check, /fetch-depth: 0/);
  const install = check.indexOf("run: pnpm install --frozen-lockfile");
  const lists = check.indexOf('run: node scripts/changelog.mjs --check "$GITHUB_REF_NAME"');
  assert.ok(install > 0 && lists > install, "the check job installs git-cliff, then checks the lists");
  assert.match(release, /\n  ci:\n {4}needs: check\n/);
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
  const run = spawnSync("bash", ["-e", "-c", ". scripts/read-retry.sh\n" + fake + postPublish], {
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

test("after publishing: a failed delete says deletion couldn't be confirmed", () => {
  const r = postPublishRun({ tag: "moved", release: "v1.0.0", del: "fail" });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /the release couldn't be confirmed deleted/);
  assert.doesNotMatch(r.stdout, /the release was deleted/);
});

// The Release step's check of .release-abandoned on main, from its comment up to `gh release
// create`, run in bash with a fake `gh` that answers with `file` ("fail": every read fails).
const abandonedAt = runLines.findIndex((l) => l.includes("Never publish a tag listed in .release-abandoned"));
const abandonedCheck = runLines.slice(abandonedAt, createAt).map((l) => l.slice(indent.length)).join("\n");

function abandonedRun(file) {
  const log = join(scratch, `gh-abandoned-${abandonedRuns++}.log`);
  const fake = `
    gh() {
      echo "$*" >> "$GH_LOG"
      [ "$FAKE_FILE" = fail ] && { echo '{"message":"Service Unavailable"}'; return 1; }
      printf '%s' "$FAKE_FILE"
    }
  `;
  const run = spawnSync("bash", ["-eo", "pipefail", "-c", ". scripts/read-retry.sh\n" + fake + abandonedCheck + "\necho checked"], {
    env: { ...process.env, READ_RETRY_DELAY: "0", GH_LOG: log, FAKE_FILE: file, RUNNER_TEMP: scratch,
      GITHUB_REF_NAME: "v1.0.0", GITHUB_REPOSITORY: "owner/repo" },
    encoding: "utf8",
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, calls: readFileSync(log, "utf8") };
}
let abandonedRuns = 0;

test("before publishing: a tag listed in .release-abandoned on main is refused, read as --check reads it", () => {
  assert.notEqual(abandonedAt, -1, "no .release-abandoned check in the Release step");
  assert.match(abandonedCheck, /node scripts\/changelog\.mjs --abandoned-from "\$RUNNER_TEMP\/release-abandoned" "\$GITHUB_REF_NAME"/);
  assert.doesNotMatch(abandonedCheck, /\bgrep\b|\bsed\b|\btr\b|(?<!\|)\|(?!\|)/, "the ledger isn't parsed in the shell, and there's no pipe");
  for (const file of ["# Never released\nv1.0.0  # refused\n", "v1.0.0", "v0.9.0\r\n\tv1.0.0\t# refused\r\n", "\uFEFFv1.0.0\n", "\uFEFF# Never released\r\nv1.0.0\r\n"]) {
    const r = abandonedRun(file);
    assert.notEqual(r.status, 0, JSON.stringify(file));
    assert.match(r.stderr, /v1\.0\.0 is in \.release-abandoned on main, so it isn't published/, JSON.stringify(file));
    assert.match(r.stdout, /::error::v1\.0\.0 is in \.release-abandoned on main, or the file has a malformed line \(see above\); nothing was published/);
    assert.doesNotMatch(r.stdout, /checked/);
    assert.equal(r.calls, "api -H Accept: application/vnd.github.raw+json repos/owner/repo/contents/.release-abandoned?ref=main\n");
  }
});

test("before publishing: other tags in .release-abandoned, or only comments, let the release go ahead", () => {
  for (const file of ["# Never released\n#   v1.0.0  # an example\n", "v0.9.0  # v1.0.0 next\n\nv1.0.1\n", "\uFEFF# Header\r\n", ""]) {
    const r = abandonedRun(file);
    assert.equal(r.status, 0, `${JSON.stringify(file)}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /checked/);
  }
});

test("before publishing: a malformed .release-abandoned on main stops the release, quoting the line", () => {
  for (const [file, line] of [["v0.9.0\nv1.0.0-rc.1  # pre-release\n", 2], ["1.0.0\n", 1], ["v1.0.0 v1.0.1\n", 1]]) {
    const r = abandonedRun(file);
    assert.notEqual(r.status, 0, JSON.stringify(file));
    const quoted = JSON.stringify(file.split("\n")[line - 1]);
    assert.ok(r.stderr.includes(`.release-abandoned (${join(scratch, "release-abandoned")}), line ${line}: ${quoted}: expected a tag like v1.2.0`), r.stderr);
    assert.match(r.stdout, /::error::.*nothing was published/);
  }
});

test("before publishing: an unreadable .release-abandoned stops the release", () => {
  const r = abandonedRun("fail");
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /::error::Couldn't read \.release-abandoned on main; nothing was published/);
  assert.equal(r.calls.split("\n").filter(Boolean).length, 5, "read_retry tries 5 times");
});

test(".release-abandoned exists, so the release can tell a missing file from a failed read", async () => {
  assert.match(await readFile(".release-abandoned", "utf8"), /^# /);
});
