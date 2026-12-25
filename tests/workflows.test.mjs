import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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

// A workflow's text without comments: whole-line ones, and trailing ones after a space.
const uncommented = (text) => text.replace(/^[ \t]*#.*\n?/gm, "").replace(/[ \t]+#.*$/gm, "");

// The steps that use an action, each up to the next step, without comments.
const steps = (text, action) => uncommented(text).split(/\n(?=\s*- )/).filter((step) => step.includes(`uses: ${action}@`));

test("checkouts don't keep the token, and Node and pnpm come from the repository's pins", () => {
  for (const [file, text] of workflows) {
    for (const step of steps(text, "actions/checkout")) assert.match(step, /^\s+persist-credentials:\s*false\s*$/m, file);
    for (const step of steps(text, "actions/setup-node")) assert.match(step, /node-version-file: \.node-version/, file);
    for (const step of steps(text, "pnpm/action-setup")) assert.doesNotMatch(step, /version:/, file);
    assert.doesNotMatch(text, /node-version:/, file);
  }
});

test("every job that runs steps has a timeout, and every job that runs scripts sets up Node", () => {
  for (const [file, text] of workflows) {
    const code = uncommented(text);
    const jobs = code.slice(code.indexOf("\njobs:")).split(/\n(?= {2}[\w-]+:\n)/).slice(1);
    assert.ok(jobs.length > 0, file);
    for (const job of jobs) {
      if (!job.includes("steps:")) continue;
      const name = job.trim().split(":")[0];
      assert.match(job, /timeout-minutes: \d+/, `${file}: ${name}`);
      // CI's test job only reads the other jobs' results.
      if (/^\s+(?:- )?run:/m.test(job) && !(file === "ci.yml" && name === "test")) assert.match(job, /uses: actions\/setup-node@/, `${file}: ${name}`);
    }
  }
});

const workflow = (name) => {
  const text = workflows.find(([f]) => f === name)?.[1];
  assert.ok(text, `no ${name}`);
  return text;
};

// The tests below read the workflows as text, so the workflows keep to plain block style: no quoted
// keys, and no flow mapping ({...}) other than an empty one.
test("the workflows use plain block style, so these tests can read them as text", () => {
  for (const [file, text] of workflows) {
    const code = text.replace(/\$\{\{.*?\}\}/g, "EXPR");
    assert.doesNotMatch(code, /^\s*(?:-\s+)?["'][^"'\n]*["']\s*:/m, `${file}: a quoted key`);
    assert.doesNotMatch(code, /^\s*(?:-\s+)?(?:[\w-]+\s*:\s*)?\{(?!\}\s*(?:#.*)?$)/m, `${file}: a flow mapping`);
  }
});

// Each workflow's concurrency group and cancel-in-progress, exactly as written. A pull request's
// first attempt shares its pull request's group; anything else gets its run's own.
const FIRST_PR_ATTEMPT_OR_RUN = "github.event.pull_request.number && github.run_attempt == '1' && format('pr-{0}', github.event.pull_request.number) || github.run_id";
const ON_PULL_REQUESTS = "${{ github.event_name == 'pull_request' }}";
const CONCURRENCY = {
  "ci.yml": [`ci-\${{ ${FIRST_PR_ATTEMPT_OR_RUN} }}`, ON_PULL_REQUESTS],
  "bombadil.yml": [`bombadil-\${{ ${FIRST_PR_ATTEMPT_OR_RUN} }}`, ON_PULL_REQUESTS],
  "arbitre.yml": [`workflow-lint-\${{ ${FIRST_PR_ATTEMPT_OR_RUN} }}`, ON_PULL_REQUESTS],
  "release.yml": ["release-${{ github.ref }}", "false"],
  "pr-title.yml": ["pr-title-${{ github.event.pull_request.number }}", "true"],
};

test("only a pull request's new run cancels its older CI or lint run; re-runs, main and the release get their own groups", () => {
  assert.deepEqual(workflows.map(([f]) => f).sort(), Object.keys(CONCURRENCY).sort(), "every workflow's group is listed");
  for (const [file, text] of workflows) {
    assert.equal(text.match(/^ *concurrency *:/gm)?.length, 1, `${file}: one concurrency block`);
    const block = /^concurrency:\n {2}group: (.*)\n {2}cancel-in-progress: (.*)\n(?! {2}\S)/m.exec(text);
    assert.ok(block, `${file}: a top-level group and cancel-in-progress, nothing else`);
    assert.deepEqual([block[1], block[2]], CONCURRENCY[file], file);
  }
  // No workflow's prefix starts another's, so no two workflows share a group. That includes CI
  // called by the release, where github.workflow names the caller.
  const prefixes = Object.values(CONCURRENCY).map(([group]) => group.slice(0, group.indexOf("$")));
  prefixes.forEach((a, i) => prefixes.forEach((b, j) => assert.ok(i === j || !a.startsWith(b), `${a} starts with ${b}`)));
});

test("a tag run restores no pnpm cache, so a poisoned entry can't reach the published zip", () => {
  const notOnTags = "${{ github.ref_type != 'tag' && 'pnpm' || '' }}";
  // Action inputs are case-insensitive (GitHub passes them as INPUT_<NAME>). The steps come without
  // comments.
  const values = (step, key) => [...step.matchAll(new RegExp(`^\\s*${key}\\s*:\\s*(.*?)\\s*$`, "gim"))].map((m) => m[1]);
  const off = (value) => ["false", "'false'", '"false"'].includes(value);
  assert.equal(steps(workflow("ci.yml"), "actions/setup-node").length, 3, "the package, tests and windows jobs set up Node");
  for (const [file, text] of workflows) {
    for (const step of steps(text, "actions/setup-node")) {
      // CI caches pnpm except on a tag run (the release's call). The release runs only on tags, and
      // the others don't need it.
      assert.deepEqual(values(step, "cache"), file === "ci.yml" ? [notOnTags] : [], file);
      assert.ok(values(step, "package-manager-cache").every(off), `${file}: package-manager-cache can only turn caching off`);
      // On the release's path, setup-node's automatic caching (npm only today) is off too, so a
      // newer setup-node that also caches pnpm by itself doesn't restore a cache on a tag run.
      if (file === "ci.yml" || file === "release.yml") {
        assert.equal(values(step, "package-manager-cache").length, 1, `${file}: package-manager-cache: false`);
      }
    }
    for (const step of steps(text, "pnpm/action-setup")) assert.ok(values(step, "cache").every(off), `${file}: pnpm/action-setup's cache`);
    assert.doesNotMatch(uncommented(text), /actions\/cache/i, file);
  }
});

test("CI's parts together run exactly pnpm test, and the required test check needs every one of them to pass", async () => {
  const { scripts } = JSON.parse(await readFile("package.json", "utf8"));
  /** The scripts a script comes down to: those that don't only run others. */
  const leaves = (name) => {
    assert.ok(scripts[name], `no script ${name}`);
    const calls = scripts[name].split(" && ").map((command) => /^pnpm ([\w:]+)$/.exec(command)?.[1]);
    return calls.every(Boolean) ? calls.flatMap(leaves) : [name];
  };
  const ci = uncommented(workflow("ci.yml"));
  const job = (name) => ci.slice(ci.indexOf(`\n  ${name}:\n`) + 1).split(/\n(?= {2}[\w-]+:\n)/)[0];
  const parts = [...job("tests").matchAll(/^ {10}- part: (.+)\n {12}scripts: (.+)\n(?: {12}browser: (.+)\n)?/gm)].map(([, part, names, browser]) => ({ part, leaves: names.split(" ").flatMap(leaves), browser }));
  assert.equal(parts.length, job("tests").match(/^ {10}- /gm).length, "every part is read");
  const whole = parts.filter(({ browser }) => browser === undefined).flatMap((p) => p.leaves);
  const dealt = parts.filter(({ browser }) => browser !== undefined);
  assert.ok(dealt.length > 0, "the browser tests are in the matrix");
  assert.deepEqual([...whole, ...leaves("test:browser")].sort(), leaves("test").sort());
  for (const { part, leaves: names } of dealt) assert.deepEqual(names, leaves("test:browser"), part);
  assert.deepEqual(dealt.map(({ browser }) => browser), dealt.map((_, i) => `${i + 1}/${dealt.length}`));
  assert.match(job("tests"), /\n {6}- env:\n {10}SCRIPTS: \$\{\{ matrix\.scripts \}\}\n {10}PMS_BROWSER_PART: \$\{\{ matrix\.browser \}\}\n {8}run: for script in \$SCRIPTS; do pnpm "\$script"; done(?:\n|$)/);
  // No part, and no step of one, runs only on a condition.
  assert.doesNotMatch(job("tests"), /\bif *:/);
  // Always run, so never skipped (which counts as passed), and it fails unless both results are success.
  assert.match(job("test"), /^ {2}test:\n {4}if: always\(\)\n {4}needs:\n {6}- package\n {6}- tests\n/);
  assert.match(job("test"), /PACKAGE: \$\{\{ needs\.package\.result \}\}\n {10}TESTS: \$\{\{ needs\.tests\.result \}\}\n/);
  const [script] = runScripts(job("test"));
  for (const results of [["success", "success"], ["failure", "success"], ["success", "failure"], ["cancelled", "success"], ["success", "skipped"], ["", ""]]) {
    const [PACKAGE, TESTS] = results;
    const { status } = spawnSync("bash", ["-e", "-c", script], { env: { ...process.env, PACKAGE, TESTS } });
    assert.equal(status === 0, results.every((r) => r === "success"), results.join());
  }
  assert.doesNotMatch(ci, /continue-on-error/i);
});

test("the workflow lint can only read, keeps the token away from arbitre, and fails on any finding", () => {
  const lint = workflow("arbitre.yml");
  const code = lint.replace(/^\s*#.*$/gm, "");
  const bare = uncommented(lint);
  assert.doesNotMatch(bare, /pull_request_target|workflow_run/);
  assert.deepEqual(bare.match(/^ *permissions *:.*$/gm), ["permissions: {}", "    permissions:"]);
  assert.match(bare, /\n {4}permissions:\n {6}contents: read\n {4}steps:\n/);
  // Two steps, the checkout and arbitre, with no script. arbitre runs once and offline: with online
  // "false" the action's wrapper unsets the token before it runs arbitre. Every finding fails the
  // check (strict-exit), and nothing skips the job or step or lets it fail without failing the
  // check. The step takes no other input, and nothing in the workflow hands a token on.
  assert.equal(bare.match(/^ {6}- /gm)?.length, 2, "two steps");
  assert.equal(bare.match(/jdx\/arbitre/g)?.length, 1, "arbitre runs once");
  assert.doesNotMatch(bare, /\brun\s*:/);
  assert.doesNotMatch(bare, /\bif\s*:|continue-on-error/i);
  assert.match(code, /uses: jdx\/arbitre@[0-9a-f]{40} # v\d+\.\d+\.\d+\n {8}with:\n {10}online: "false"\n {10}strict-exit: "true"\n$/);
  assert.doesNotMatch(bare, /token|secrets|\benv\s*:/i);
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
  // release; then the ledger, whose listing deletes before a failed read-back stops the job. The
  // behaviour itself is tested by running these lines below.
  const after = publish.slice(create);
  const order = ['[ "$tagged" = "$GITHUB_SHA" ] || delete_release', 'released=$(read_retry gh release view', '[ "$released" = "$GITHUB_REF_NAME" ] || delete_release',
    "contents/.release-abandoned?ref=main", '[ "$listed" != 3 ] || delete_release', '[ -z "$unread" ] || unreadable "$unread"'];
  for (const text of order) assert.notEqual(after.indexOf(text), -1, `after gh release create, no ${text}`);
  for (let i = 1; i < order.length; i++) assert.ok(after.indexOf(order[i - 1]) < after.indexOf(order[i]), `${order[i - 1]} comes before ${order[i]}`);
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

test("read_retry fails when it can't write the result, even when called before ||", () => {
  const script = `
    set -e
    . scripts/read-retry.sh
    answer() { echo abc123; }
    read_retry answer > /dev/full || { echo "failed"; exit 0; }
    echo "ok"
  `;
  const run = spawnSync("bash", ["-c", script], { env: { ...process.env, READ_RETRY_DELAY: "0" }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "failed");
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

// .release-abandoned's first line, which main's copy must start with (without a byte order mark).
const ledgerHeader = readFileSync(".release-abandoned", "utf8").replace(/^\uFEFF/, "").split("\n")[0];

// tag/release/ledger: the answer the fake gh gives ("fail" = every call fails with an error body);
// ledger is main's .release-abandoned.
let postPublishRuns = 0;
function postPublishRun({ tag, release, del = "ok", ledger = `${ledgerHeader}\n` }) {
  const log = join(scratch, `gh-post-${postPublishRuns++}.log`);
  const fake = `
    gh() {
      echo "$*" >> "$GH_LOG"
      case "$1 $2" in
        "api -H") [ "$FAKE_LEDGER" = fail ] && { echo '{"message":"Service Unavailable"}'; return 1; }; printf '%s' "$FAKE_LEDGER" ;;
        "api repos/"*) [ "$FAKE_TAG" = fail ] && { echo '{"message":"Service Unavailable"}'; return 1; }; echo "$FAKE_TAG" ;;
        "release view") [ "$FAKE_RELEASE" = fail ] && { echo '{"message":"Service Unavailable"}'; return 1; }; echo "$FAKE_RELEASE" ;;
        "release delete") [ "$FAKE_DELETE" = fail ] && return 1; return 0 ;;
        *) echo "unexpected gh $*" >&2; return 2 ;;
      esac
    }
  `;
  const run = spawnSync("bash", ["-eo", "pipefail", "-c", ". scripts/read-retry.sh\n" + fake + postPublish], {
    env: { ...process.env, READ_RETRY_DELAY: "0", GH_LOG: log, FAKE_TAG: tag, FAKE_RELEASE: release, FAKE_DELETE: del, FAKE_LEDGER: ledger,
      RUNNER_TEMP: scratch, GITHUB_SHA: "built", GITHUB_REF_NAME: "v1.0.0", GITHUB_REPOSITORY: "owner/repo" },
    encoding: "utf8",
  });
  let calls = "";
  try { calls = readFileSync(log, "utf8"); } catch {}
  const deletes = calls.split("\n").filter((l) => l.startsWith("release delete "));
  return { status: run.status, deleted: deletes.length > 0, deletes, viewed: /^release view /m.test(calls), stdout: run.stdout,
    ledgerReads: calls.split("\n").filter((l) => l.startsWith("api -H ")).length };
}

test("after publishing: a tag listed in .release-abandoned on main by then deletes the release, and fails", () => {
  const r = postPublishRun({ tag: "built", release: "v1.0.0", ledger: `${ledgerHeader}\nv1.0.0  # abandoned while publishing\n` });
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.deletes, ["release delete v1.0.0 --yes"]);
  assert.match(r.stdout, /::error::After publishing, v1\.0\.0 is in \.release-abandoned on main; the release was deleted \(the tag was kept\)/);
});

test("after publishing: a tag listed by then is deleted even when reading the tag or release back failed", () => {
  for (const [tag, release] of [["fail", "v1.0.0"], ["built", "fail"]]) {
    const r = postPublishRun({ tag, release, ledger: `${ledgerHeader}\nv1.0.0  # abandoned while publishing\n` });
    assert.notEqual(r.status, 0, `${tag} ${release}`);
    assert.deepEqual(r.deletes, ["release delete v1.0.0 --yes"], `${tag} ${release}`);
    assert.match(r.stdout, /::error::After publishing, v1\.0\.0 is in \.release-abandoned on main; the release was deleted/);
    assert.doesNotMatch(r.stdout, /the release was left in place/);
  }
});

test("after publishing: a .release-abandoned that can't be read or checked leaves the release, and fails", () => {
  for (const ledger of ["fail", "", `${ledgerHeader}\nnot-a-tag\n`]) {
    const r = postPublishRun({ tag: "built", release: "v1.0.0", ledger });
    assert.notEqual(r.status, 0, JSON.stringify(ledger));
    assert.equal(r.deleted, false, JSON.stringify(ledger));
    assert.match(r.stdout, /::error::Couldn't read or check \.release-abandoned on main after publishing; the release was left in place\. Check that v1\.0\.0 isn't listed there/, JSON.stringify(ledger));
    assert.equal(r.ledgerReads, ledger === "fail" ? 5 : 1, JSON.stringify(ledger));
  }
});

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
    assert.match(r.stdout, /the release was left in place\. Check that v1\.0\.0 names built and isn't in \.release-abandoned on main/);
    assert.equal(r.ledgerReads, 1, "the ledger is checked before stopping");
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

// runnerTemp: the folder the block saves main's copy in; releases: the release tags the API lists
// ("fail": every read fails).
function abandonedRun(file, { runnerTemp = scratch, releases = "" } = {}) {
  const log = join(scratch, `gh-abandoned-${abandonedRuns++}.log`);
  const fake = `
    gh() {
      echo "$*" >> "$GH_LOG"
      case "$*" in
        *contents/.release-abandoned*) [ "$FAKE_FILE" = fail ] && { echo '{"message":"Service Unavailable"}'; return 1; }; printf '%s' "$FAKE_FILE" ;;
        *"/releases?per_page=100"*) [ "$FAKE_RELEASES" = fail ] && { echo '{"message":"Service Unavailable"}'; return 1; }; printf '%s' "$FAKE_RELEASES" ;;
        *) echo "unexpected gh $*" >&2; return 2 ;;
      esac
    }
  `;
  const run = spawnSync("bash", ["-eo", "pipefail", "-c", ". scripts/read-retry.sh\n" + fake + abandonedCheck + "\necho checked"], {
    env: { ...process.env, READ_RETRY_DELAY: "0", GH_LOG: log, FAKE_FILE: file, FAKE_RELEASES: releases, RUNNER_TEMP: runnerTemp,
      GITHUB_REF_NAME: "v1.0.0", GITHUB_REPOSITORY: "owner/repo" },
    encoding: "utf8",
  });
  let calls = "";
  try { calls = readFileSync(log, "utf8"); } catch {}
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, calls };
}
let abandonedRuns = 0;

test("before publishing: a tag listed in .release-abandoned on main is refused, read as --check reads it", () => {
  assert.notEqual(abandonedAt, -1, "no .release-abandoned check in the Release step");
  assert.match(abandonedCheck, /node scripts\/changelog\.mjs --abandoned-from "\$RUNNER_TEMP\/release-abandoned" "\$GITHUB_REF_NAME"/);
  assert.doesNotMatch(abandonedCheck, /\bgrep\b|\bsed\b|\btr\b|(?<!\|)\|(?!\|)/, "the ledger isn't parsed in the shell, and there's no pipe");
  for (const file of [`${ledgerHeader}\nv1.0.0  # refused\n`, `${ledgerHeader}\nv1.0.0`, `${ledgerHeader}\r\nv0.9.0\r\n\tv1.0.0\t# refused\r\n`,
    `\uFEFF${ledgerHeader}\nv1.0.0\n`]) {
    const r = abandonedRun(file);
    assert.notEqual(r.status, 0, JSON.stringify(file));
    assert.match(r.stderr, /v1\.0\.0 is in \.release-abandoned on main, so it isn't published/, JSON.stringify(file));
    assert.match(r.stdout, /::error::v1\.0\.0 is in \.release-abandoned on main, or main's copy is cut short or has a malformed line \(see above\); nothing was published/);
    assert.doesNotMatch(r.stdout, /checked/);
    assert.equal(r.calls, "api -H Accept: application/vnd.github.raw+json repos/owner/repo/contents/.release-abandoned?ref=main\n");
  }
});

test("before publishing: other tags in .release-abandoned, or only comments, let the release go ahead", () => {
  for (const file of [`${ledgerHeader}\n#   v1.0.0  # an example\n`, `${ledgerHeader}\nv0.9.0  # v1.0.0 next\n\nv1.0.1\n`, `\uFEFF${ledgerHeader}\r\n`, ledgerHeader]) {
    const r = abandonedRun(file);
    assert.equal(r.status, 0, `${JSON.stringify(file)}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /checked/);
  }
});

test("before publishing: an abandoned tag that still has a release stops the release, naming it", () => {
  const ledger = `${ledgerHeader}\nv0.9.0  # refused\nv0.9.1  # refused too\n`;
  for (const [releases, named] of [["v0.8.0\nv0.9.0\n", ["v0.9.0"]], ["v0.9.1\nv0.9.0", ["v0.9.0", "v0.9.1"]]]) {
    const r = abandonedRun(ledger, { releases });
    assert.notEqual(r.status, 0, releases);
    for (const tag of named) {
      assert.ok(r.stderr.includes(`${tag} is in .release-abandoned on main but still has a GitHub release: delete it first (gh release delete ${tag} --yes)`), r.stderr);
    }
    assert.match(r.stdout, /::error::A tag in \.release-abandoned on main still has a GitHub release \(see above\): delete it first; nothing was published/);
    assert.doesNotMatch(r.stdout, /checked/);
    assert.match(r.calls, /^api --paginate repos\/owner\/repo\/releases\?per_page=100 --jq \.\[\]\.tag_name$/m);
  }
});

test("before publishing: abandoned tags without releases let the release go ahead", () => {
  // Release tag names are compared exactly: "v0.9.0 " is another tag.
  for (const releases of ["", "v0.8.0\n", "v0.8.0\nv0.9.0-rc.1\n", "v0.9.0 \n", " v0.9.0\nv0.9.00\n"]) {
    const r = abandonedRun(`${ledgerHeader}\nv0.9.0  # refused\n`, { releases });
    assert.equal(r.status, 0, `${JSON.stringify(releases)}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /checked/);
    assert.doesNotMatch(r.stderr, /still has a GitHub release/);
  }
});

test("before publishing: releases that can't be listed stop the release", () => {
  const r = abandonedRun(`${ledgerHeader}\nv0.9.0  # refused\n`, { releases: "fail" });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /::error::Couldn't read or save the repository's releases; nothing was published/);
  assert.doesNotMatch(r.stdout, /checked/);
  assert.equal(r.calls.split("\n").filter((line) => line.includes("/releases?")).length, 5, "read_retry tries 5 times");
});

test("before publishing: a copy of .release-abandoned that's empty, cut short or another file stops the release", () => {
  for (const file of ["", "\n", ledgerHeader.slice(0, 20), "v0.9.0\n", `# Something else\n${ledgerHeader}\n`]) {
    const r = abandonedRun(file);
    assert.notEqual(r.status, 0, JSON.stringify(file));
    assert.ok(r.stderr.includes(`doesn't start with .release-abandoned's first line, ${JSON.stringify(ledgerHeader)}`), `${JSON.stringify(file)}: ${r.stderr}`);
    assert.match(r.stdout, /::error::.*nothing was published/);
  }
});

test("--abandoned-from reads only a regular file", () => {
  const run = spawnSync(process.execPath, ["scripts/changelog.mjs", "--abandoned-from", "/dev/null", "v1.0.0"], { encoding: "utf8" });
  assert.equal(run.status, 1, run.stdout);
  assert.equal(run.stderr, "/dev/null isn't a regular file\n");
});

test("--abandoned-from compares first lines without a byte order mark, in the tracked file and the copy", () => {
  // A copy of the scripts whose tracked .release-abandoned is ../.release-abandoned.
  const copy = join(scratch, "bom");
  mkdirSync(join(copy, "scripts"), { recursive: true });
  for (const file of ["changelog.mjs", "changelog-sections.mjs"]) writeFileSync(join(copy, "scripts", file), readFileSync(join("scripts", file)));
  for (const [tracked, fetched] of [[true, false], [false, true], [true, true], [false, false]]) {
    writeFileSync(join(copy, ".release-abandoned"), `${tracked ? "\uFEFF" : ""}${ledgerHeader}\n# Tracked\n`);
    const file = join(copy, "fetched");
    for (const [rest, status] of [["v0.9.0\n", 0], ["v1.0.0\n", 3]]) {
      writeFileSync(file, `${fetched ? "\uFEFF" : ""}${ledgerHeader}\n${rest}`);
      const run = spawnSync(process.execPath, [join(copy, "scripts", "changelog.mjs"), "--abandoned-from", file, "v1.0.0"], { encoding: "utf8" });
      assert.equal(run.status, status, `tracked BOM ${tracked}, fetched BOM ${fetched}, ${rest}: ${run.stderr}`);
    }
  }
});

test("before publishing: a malformed .release-abandoned on main stops the release, quoting the line", () => {
  for (const [lines, line] of [[["v0.9.0", "v1.0.0-rc.1  # pre-release"], 3], [["1.0.0"], 2], [["v1.0.0 v1.0.1"], 2]]) {
    const r = abandonedRun([ledgerHeader, ...lines, ""].join("\n"));
    assert.notEqual(r.status, 0, lines.join(","));
    assert.ok(r.stderr.includes(`.release-abandoned (${join(scratch, "release-abandoned")}), line ${line}: ${JSON.stringify(lines.at(-1))}: expected a tag like v1.2.0`), r.stderr);
    assert.match(r.stdout, /::error::.*nothing was published/);
  }
});

test("before publishing: an unreadable .release-abandoned, or one that can't be saved, stops the release", () => {
  let r = abandonedRun("fail");
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /::error::Couldn't read or save \.release-abandoned from main; nothing was published/);
  assert.equal(r.calls.split("\n").filter(Boolean).length, 5, "read_retry tries 5 times");
  // A folder that doesn't exist, and a full disk.
  const full = join(scratch, "full");
  mkdirSync(full, { recursive: true });
  try { symlinkSync("/dev/full", join(full, "release-abandoned")); } catch (error) { if (error.code !== "EEXIST") throw error; }
  for (const runnerTemp of [join(scratch, "missing", "folder"), full]) {
    r = abandonedRun(`${ledgerHeader}\n`, { runnerTemp });
    assert.notEqual(r.status, 0, runnerTemp);
    assert.match(r.stdout, /::error::Couldn't read or save \.release-abandoned from main; nothing was published/, runnerTemp);
    assert.doesNotMatch(r.stdout, /checked/);
  }
});

test(".release-abandoned exists and starts with its header line, so the release can tell a missing or cut-short file", async () => {
  assert.match((await readFile(".release-abandoned", "utf8")).replace(/^\uFEFF/, ""), /^# \.release-abandoned: release tags that were pushed but never released\.\n/);
});
