import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { readLists, writeLists } from "../scripts/changelog.mjs";

const script = resolve("scripts/changelog.mjs");
const scratch = await mkdtemp(join(tmpdir(), "pms-changelog-"));
after(() => rm(scratch, { recursive: true, force: true }));

// Git and git-cliff without the user's configuration, a surrounding repository's GIT_* variables or
// GIT_CLIFF_* overrides.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (dir, message) => git(dir, "commit", "-q", "--allow-empty", "-m", message);
const changelog = (dir, ...args) => spawnSync(process.execPath, [script, ...args], { cwd: dir, env, encoding: "utf8" });
// origin/main at HEAD, as on an up-to-date main.
const onMain = (dir) => git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
// pnpm changelog on an up-to-date main.
const refresh = (dir, ...args) => (onMain(dir), changelog(dir, ...args));
const readChangelog = (dir) => readFile(join(dir, "CHANGELOG.md"), "utf8");

const list = (name, ...items) => [`<!-- begin generated: ${name} -->`, ...items, `<!-- end generated: ${name} -->`].join("\n");

// A section in CHANGELOG.md's format.
function section(heading, { summary, highlights = [], upgrading = [], lists = {} } = {}) {
  return [
    heading, "",
    ...(summary ? [summary, ""] : []),
    "### Highlights", "", ...(highlights.length ? [...highlights, ""] : []),
    "### Upgrading", "", ...upgrading, list("upgrading", ...(lists.upgrading ?? [])), "",
    "### Improvements", "", list("improvements", ...(lists.improvements ?? [])), "",
    "### Fixes", "", list("fixes", ...(lists.fixes ?? [])), "",
  ].join("\n");
}

const header = "# Changelog\n\nHow the changelog works.\n\n";
const handWritten = {
  summary: "Reads holdings reports.",
  highlights: ["- **Holdings.** Drop a holdings report on the page. (#4)"],
  upgrading: ["- **Accounts:** import into a new account. (#4)"],
};

// A repository with the real cliff.toml and the given CHANGELOG.md in its first commit, which isn't
// a Conventional Commit (like this repository's).
let repos = 0;
async function repo(text) {
  const dir = join(scratch, `repo-${++repos}`);
  await mkdir(dir);
  git(dir, "init", "-q", "-b", "main");
  await copyFile("cliff.toml", join(dir, "cliff.toml"));
  await writeFile(join(dir, "CHANGELOG.md"), text);
  git(dir, "add", ".");
  commit(dir, "Scaffold the add-on (#1)");
  return dir;
}

// Every kind of commit, after v0.1.0, and what the lists should say about them.
function history(dir) {
  commit(dir, "feat(import): read the old layout (#2)");
  git(dir, "tag", "v0.1.0");
  commit(dir, "fix: keep the drop zone visible (#3)");
  commit(dir, "feat(import)!: read the new layout (#4)");
  commit(dir, "refactor(parser): split the readers (#5)\n\n* refactor: split\n\nBREAKING CHANGE: re-export your holdings report\nwith the new columns");
  for (const message of ["docs: explain imports (#6)", "test: cover the parser (#7)", "chore(deps): update build and test tools (#8)",
    "ci: check PR titles (#9)", "build: use Node 26 (#10)", "perf: read faster (#11)", "revert: fix: an old fix (#3) (#12)",
    "feature: not one of the types (#13)", "Merge branch 'main' (#14)"]) commit(dir, message);
  commit(dir, "feat: squash a branch (#15)\n\n* feat: a\n\n* fix: b (#99)");
  commit(dir, "fix(ui): show the error (#16)");
}
const expected = {
  upgrading: ["- **import:** read the new layout (#4)", "- **parser:** re-export your holdings report with the new columns (#5)"],
  improvements: ["- **import:** read the new layout (#4)", "- Squash a branch (#15)"],
  fixes: ["- Keep the drop zone visible (#3)", "- **ui:** show the error (#16)"],
};

test("pnpm changelog lists feat, fix and breaking changes since the last tag, keeping the hand-written text", async () => {
  const dir = await repo(header + section("## [Unreleased]", handWritten));
  history(dir);
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[Unreleased\] lists now have the commits after v0\.1\.0 up to [0-9a-f]{12} \(where HEAD leaves origin\/main\): 2 upgrading, 2 improvements, 2 fixes/);
  assert.equal(await readChangelog(dir), header + section("## [Unreleased]", { ...handWritten, lists: expected }));
});

test("pnpm changelog is idempotent", async () => {
  const dir = await repo(header + section("## [Unreleased]", handWritten));
  history(dir);
  assert.equal(refresh(dir).status, 0);
  const once = await readChangelog(dir);
  const again = refresh(dir);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /lists are up to date/);
  assert.equal(await readChangelog(dir), once);
});

test("pnpm changelog replaces stale lists and leaves everything outside the markers as it is", async () => {
  // Hand-written text in odd places, other sections and link definitions.
  const stale = { upgrading: ["- Old (#1)"], improvements: ["- Old (#1)", "", "- Older (#1)"], fixes: ["- Edited by hand"] };
  const unreleased = section("## [Unreleased]", { ...handWritten, lists: stale })
    .replace("### Fixes\n", "### Fixes\n\nA note above the list.\n");
  const older = section("## [0.1.0] - 2026-01-02", { summary: "The first release.", lists: { fixes: ["- Keep this (#1)"] } });
  const links = "[Unreleased]: https://example.com/compare/v0.1.0...HEAD\n";
  const before = (lists) => (header + unreleased.replace(/<!-- begin generated: (\w+) -->[^]*?<!-- end generated: \1 -->/g,
    (_, name) => list(name, ...lists[name])) + "\n" + older + "\n" + links);
  const dir = await repo(before(stale));
  history(dir);
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readChangelog(dir), before(expected));
});

test("pnpm changelog empties the lists when nothing user-facing changed since the last tag", async () => {
  const dir = await repo(header + section("## [Unreleased]", { ...handWritten, lists: expected }));
  history(dir);
  git(dir, "tag", "v0.2.0");
  commit(dir, "docs: explain more (#17)");
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /after v0\.2\.0 up to [^:]*: 0 upgrading, 0 improvements, 0 fixes/);
  assert.equal(await readChangelog(dir), header + section("## [Unreleased]", handWritten));
});

test("pnpm changelog lists every commit before the first tag", async () => {
  const dir = await repo(header + section("## [Unreleased]"));
  commit(dir, "feat: first (#2)");
  commit(dir, "fix: second (#3)");
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /lists now have every commit up to [0-9a-f]{12} \(where HEAD leaves origin\/main\)/);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased"), { upgrading: [], improvements: ["- First (#2)"], fixes: ["- Second (#3)"] });
});

test("pnpm changelog adds an [Unreleased] section above the newest release, or at the end", async () => {
  const older = section("## [0.2.0] - 2026-01-02", { summary: "The second release.", lists: { improvements: ["- **import:** read the new layout (#4)"] } });
  let dir = await repo(header + older);
  history(dir);
  git(dir, "tag", "v0.2.0");
  commit(dir, "fix: after the release (#17)");
  let result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readChangelog(dir), header + section("## [Unreleased]", { lists: { fixes: ["- After the release (#17)"] } }) + "\n" + older);

  dir = await repo("# Changelog\n\nNo releases yet.\n\n\n");
  commit(dir, "feat: first (#2)");
  result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readChangelog(dir), "# Changelog\n\nNo releases yet.\n\n" + section("## [Unreleased]", { lists: { improvements: ["- First (#2)"] } }));
});

test("pnpm changelog refuses a section whose markers are missing or broken, and changes nothing", async () => {
  const good = header + section("## [Unreleased]", handWritten);
  const cases = [
    [good.replace(list("fixes"), ""), /CHANGELOG\.md line 5 \(in \[Unreleased\]\): the section needs the marker lines of the fixes list: "### Fixes", then "<!-- begin generated: fixes -->" and "<!-- end generated: fixes -->"/],
    [good.replace(/<!-- (begin|end) generated: \w+ -->\n/g, ""), /the section needs the marker lines of the upgrading, improvements, fixes lists/],
    [good.replace("<!-- end generated: fixes -->", ""), /line \d+ \(in \[Unreleased\]\): the fixes list isn't closed/],
    [good.replace("<!-- end generated: upgrading -->", ""), /the upgrading list isn't closed before this heading/],
    [good.replace("<!-- end generated: upgrading -->", "<!-- begin generated: upgrading -->"), /the upgrading list isn't closed before this line/],
    [good.replace("<!-- begin generated: fixes -->", "<!-- end generated: fixes -->\n<!-- begin generated: fixes -->"), /this line ends the fixes list, which isn't open here/],
    [good + list("fixes") + "\n", /a second fixes list/],
    [good.replace("generated: fixes", "generated: fix"), /"<!-- begin generated: fix -->": the only HTML comments allowed are the generated lists' marker lines/],
    // Each list under its own heading, the headings in order.
    [good.replace(list("improvements"), list("fixes") + "\n" + list("improvements")).replace("### Fixes\n\n" + list("fixes"), "### Fixes"),
      /the fixes list must be under "### Fixes", not under "### Improvements"/],
    [good.replace("### Highlights\n", list("fixes") + "\n\n### Highlights\n").replace("### Fixes\n\n" + list("fixes"), "### Fixes"),
      /the fixes list must be under "### Fixes", not above the section's first heading/],
    [good.replace(`### Improvements\n\n${list("improvements")}`, "@@").replace(`### Fixes\n\n${list("fixes")}`, `### Improvements\n\n${list("improvements")}`)
      .replace("@@", `### Fixes\n\n${list("fixes")}`),
      /"### Improvements" comes after "### Fixes": the order is "### Highlights", "### Upgrading", "### Improvements", "### Fixes"/],
    [good.replace("### Upgrading", "### Upgrade notes"), /"### Upgrade notes": headings inside a release section must be one of/],
    [good.replace("<!-- end generated: fixes -->", "### Later\n<!-- end generated: fixes -->"), /"### Later": headings inside a release section must be one of/],
    // Sections are unique.
    [good + "\n" + section("## [Unreleased]"), /CHANGELOG\.md line \d+: a second \[Unreleased\] section \(the first is at line 5\)/],
  ];
  for (const [text, problem] of cases) {
    const dir = await repo(text);
    commit(dir, "feat: something (#2)");
    const result = refresh(dir);
    assert.equal(result.status, 1, `${problem}: ${result.stdout}`);
    assert.match(result.stderr, problem);
    assert.equal(await readChangelog(dir), text);
  }
});

test("only the lines between the markers change", () => {
  const free = header.replace("How the changelog works.", "How it works: `<!-- begin generated: fixes -->`, in a code span before the sections.");
  const text = free + section("## [Unreleased]", handWritten);
  const lists = { upgrading: ["- A (#1)"], improvements: [], fixes: ["- B (#2)", "- C (#3)"] };
  const updated = writeLists(text, "Unreleased", lists);
  assert.equal(updated, free + section("## [Unreleased]", { ...handWritten, lists }));
  assert.equal(writeLists(updated, "Unreleased", lists), updated);
});

test("pnpm changelog runs git-cliff from the repository's root and ignores GIT_CLIFF_* variables", async () => {
  const dir = await repo(header + section("## [Unreleased]", handWritten));
  history(dir);
  await mkdir(join(dir, "scripts"));
  onMain(dir);
  // In a subfolder, git-cliff would keep only the commits that touch it: none of these.
  const result = spawnSync(process.execPath, [script], {
    cwd: join(dir, "scripts"), env: { ...env, GIT_CLIFF_TEMPLATE: "nothing", GIT_CLIFF_SKIP_COMMIT: git(dir, "rev-parse", "HEAD") }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased"), expected);
});

test(".cliffignore leaves a commit out, such as a feat reverted before the release", async () => {
  const dir = await repo(header + section("## [Unreleased]"));
  commit(dir, "feat: keep (#2)");
  commit(dir, "feat: drop (#3)");
  const dropped = git(dir, "rev-parse", "HEAD");
  commit(dir, "revert: feat: drop (#3) (#4)");
  await writeFile(join(dir, ".cliffignore"), `# Reverted in #4\n${dropped}\n`);
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased").improvements, ["- Keep (#2)"]);
});

test("pnpm changelog refuses a shallow clone", async () => {
  const source = await repo(header + section("## [Unreleased]"));
  commit(source, "feat: one (#2)");
  const dir = join(scratch, `shallow-${++repos}`);
  git(scratch, "clone", "-q", "--depth", "1", `file://${source}`, dir);
  const result = refresh(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /shallow clone/);
});

// A release being prepared: [1.2.0] in the changelog, v1.2.0 not tagged yet.
async function preparing() {
  const dir = await repo(header + section("## [1.2.0] - 2026-12-01", handWritten));
  history(dir);
  return dir;
}

test("pnpm changelog <version> refreshes a release being prepared; plain pnpm changelog refuses until it's tagged", async () => {
  const dir = await preparing();
  const before = await readChangelog(dir);
  let result = refresh(dir);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /there's no v1\.2\.0 tag for CHANGELOG\.md's previous release, \[1\.2\.0\]: run git fetch --tags \(if 1\.2\.0 is being prepared and isn't tagged yet, run pnpm changelog 1\.2\.0\)/);
  assert.equal(await readChangelog(dir), before);

  result = refresh(dir, "1.2.0");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readChangelog(dir), header + section("## [1.2.0] - 2026-12-01", { ...handWritten, lists: expected }));

  git(dir, "commit", "-q", "-am", "chore(release): 1.2.0 (#17)");
  git(dir, "tag", "v1.2.0");
  result = refresh(dir, "1.2.0");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /v1\.2\.0 is already tagged/);
  // After the release, [Unreleased] comes back, empty.
  result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readChangelog(dir), header + section("## [Unreleased]") + "\n" + section("## [1.2.0] - 2026-12-01", { ...handWritten, lists: expected }));
});

test("pnpm changelog refuses other arguments", async () => {
  const dir = await repo(header + section("## [Unreleased]"));
  for (const args of [["v1.2.0"], ["1.2"], ["1.2.0", "1.3.0"], ["--check"], ["--check", "v1.2.0", "x"]]) {
    const result = changelog(dir, ...args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, /usage:/, args.join(" "));
  }
  const result = changelog(dir, "1.2.0");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CHANGELOG\.md has no \[1\.2\.0\] section/);
});

// The release commit (squash-merged, so with its pull request's number) and the tag on it.
function release(dir, tag = "v1.2.0", { annotated = false } = {}) {
  git(dir, "commit", "-q", "--allow-empty", "-am", "chore(release): 1.2.0 (#17)");
  if (annotated) git(dir, "tag", "-a", tag, "-m", tag);
  else git(dir, "tag", tag);
}

test("--check passes when the release's lists match the commits after the previous tag", async () => {
  const dir = await preparing();
  assert.equal(refresh(dir, "1.2.0").status, 0);
  release(dir, "v1.2.0", { annotated: true });
  const result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /v1\.2\.0: CHANGELOG\.md's \[1\.2\.0\] lists match the commits after v0\.1\.0 up to v1\.2\.0: 2 upgrading, 2 improvements, 2 fixes/);
});

test("--check passes for the first release, with every commit before it", async () => {
  const dir = await repo(header + section("## [1.0.0] - 2026-12-01", handWritten));
  commit(dir, "feat: first (#2)");
  assert.equal(refresh(dir, "1.0.0").status, 0);
  release(dir, "v1.0.0");
  const result = changelog(dir, "--check", "v1.0.0");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /match every commit up to v1\.0\.0: 0 upgrading, 1 improvements, 0 fixes/);
});

test("--check fails when a feat or fix merged after the lists were refreshed", async () => {
  const dir = await preparing();
  assert.equal(refresh(dir, "1.2.0").status, 0);
  commit(dir, "fix: merged late (#18)");
  release(dir);
  const result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /v1\.2\.0: CHANGELOG\.md's \[1\.2\.0\] lists don't match the commits after v0\.1\.0 up to v1\.2\.0:\n {2}fixes list:\n {2}v1\.2\.0 has\n {4}- Keep the drop zone visible \(#3\)\n {4}- \*\*ui:\*\* show the error \(#16\)\n {4}- Merged late \(#18\)\n {2}CHANGELOG\.md has\n {4}- Keep the drop zone visible \(#3\)\n {4}- \*\*ui:\*\* show the error \(#16\)\nRefresh them/);
  assert.doesNotMatch(result.stderr, /improvements list|upgrading list/);
});

test("--check fails when the lists were never refreshed or were edited by hand", async () => {
  let dir = await preparing();
  release(dir);
  let result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /upgrading list:\n {2}v1\.2\.0 has\n {4}- \*\*import:\*\* read the new layout \(#4\)[^]*CHANGELOG\.md has\n {4}\(empty\)/);

  dir = await preparing();
  assert.equal(refresh(dir, "1.2.0").status, 0);
  const text = await readChangelog(dir);
  await writeFile(join(dir, "CHANGELOG.md"), text.replace("- Squash a branch (#15)", "- **Branches:** squash them. (#15)"));
  release(dir);
  result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /improvements list:/);
});

test("--check fails without the version's section or its markers", async () => {
  let dir = await repo(header + section("## [Unreleased]", handWritten));
  history(dir);
  release(dir);
  let result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /CHANGELOG\.md has no \[1\.2\.0\] section/);

  dir = await repo(header + section("## [1.2.0] - 2026-12-01", handWritten).replace(list("upgrading"), ""));
  history(dir);
  release(dir);
  result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /CHANGELOG\.md line 5 \(in \[1\.2\.0\]\): the section needs the marker lines of the upgrading list/);
});

test("--check runs only at the tag, with the tag's CHANGELOG.md", async () => {
  const dir = await preparing();
  assert.equal(refresh(dir, "1.2.0").status, 0);
  release(dir);
  for (const tag of ["1.2.0", "v1.2", "v1.2.0-rc.1", ""]) {
    const result = changelog(dir, "--check", tag);
    assert.equal(result.status, 1, tag);
    assert.match(result.stderr, /expected a tag like v1\.0\.0/, tag);
  }
  let result = changelog(dir, "--check", "v9.9.9");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /v9\.9\.9: no such tag/);

  await writeFile(join(dir, "CHANGELOG.md"), (await readChangelog(dir)) + "\nMore.\n");
  result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CHANGELOG\.md, cliff\.toml, \.cliffignore or \.release-abandoned differs from the tag's commit/);

  git(dir, "checkout", "-q", "--", "CHANGELOG.md");
  commit(dir, "docs: after the tag (#19)");
  result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /HEAD is [0-9a-f]+, not the tag's commit [0-9a-f]+; check out v1\.2\.0 first/);
  git(dir, "checkout", "-q", "v1.2.0");
  result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 0, result.stderr);
});

// Review regressions: section parsing, previous releases, branches, footers and the clean check.

test("a ## line or a marker inside a fenced code block doesn't end the section or count", async () => {
  const upgrading = [
    "- **Settings:** move the block below into your settings file. (#4)",
    "",
    "```markdown",
    "## [1.0.0] - not a section",
    "## Settings",
    "<!-- begin generated: fixes -->",
    "```",
    "",
    "~~~",
    "## Also not a heading",
    "~~~",
  ];
  const before = (lists) => header + section("## [Unreleased]", { ...handWritten, upgrading, lists });
  const dir = await repo(before({}));
  history(dir);
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readChangelog(dir), before(expected));
});

test("a version with two sections is refused, even when the first is right", async () => {
  const dir = await preparing();
  assert.equal(refresh(dir, "1.2.0").status, 0);
  const right = await readChangelog(dir);
  await writeFile(join(dir, "CHANGELOG.md"), right + "\n" + section("## [1.2.0] - 2026-12-01", handWritten));
  release(dir);
  const result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /CHANGELOG\.md line \d+: a second \[1\.2\.0\] section \(the first is at line 5\)/);
});

// main: feat (#2) tagged v1.0.0, then a branch with a feat and a fix tagged v1.5.0, merged with a
// merge commit after a fix on main, then another fix.
function mergedBranch(dir) {
  commit(dir, "feat: before (#2)");
  git(dir, "tag", "v1.0.0");
  git(dir, "switch", "-q", "-c", "side");
  commit(dir, "feat: on the side (#3)");
  commit(dir, "fix: on the side (#4)");
  git(dir, "tag", "v1.5.0");
  git(dir, "switch", "-q", "main");
  commit(dir, "fix: on main (#5)");
  git(dir, "merge", "-q", "--no-ff", "side", "-m", "Merge branch 'side'");
  commit(dir, "fix: after the merge (#6)");
}

test("the previous release is the nearest tag on the first-parent history, not a higher tag a merge brought in", async () => {
  const dir = await repo(header + section("## [Unreleased]"));
  mergedBranch(dir);
  assert.equal(git(dir, "rev-list", "--parents", "-n", "1", "HEAD~1").split(" ").length, 3, "HEAD~1 is a two-parent merge");
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /the commits after v1\.0\.0 up to/);
  const lists = readLists(await readChangelog(dir), "Unreleased");
  assert.deepEqual(lists.improvements, ["- On the side (#3)"]);
  assert.deepEqual([...lists.fixes].sort(), ["- After the merge (#6)", "- On main (#5)", "- On the side (#4)"]);
});

test("the previous release is the nearest tag, not the highest version: v1.9.1 after v2.0.0", async () => {
  const dir = await repo(header + section("## [Unreleased]"));
  commit(dir, "feat: two (#2)");
  git(dir, "tag", "v2.0.0");
  commit(dir, "feat: between (#3)");
  git(dir, "tag", "v1.9.1");
  git(dir, "tag", "v2.1.0-rc.1");
  commit(dir, "fix: after (#4)");
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /the commits after v1\.9\.1 up to/);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased"), { upgrading: [], improvements: [], fixes: ["- After (#4)"] });
});

test("release tags compare as versions: v0.10.0 is newer than v0.9.0", async () => {
  const older = (version) => section(`## [${version}] - 2026-01-02`, { summary: `Release ${version}.` });
  let dir = await repo(header + section("## [Unreleased]") + "\n" + older("0.10.0") + "\n" + older("0.9.0"));
  commit(dir, "feat: nine (#2)");
  git(dir, "tag", "v0.9.0");
  commit(dir, "feat: ten (#3)");
  git(dir, "tag", "v0.10.0");
  commit(dir, "fix: after ten (#4)");
  let result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased").fixes, ["- After ten (#4)"]);

  // Two release tags on one commit: the newer version is the release.
  dir = await repo(header + section("## [Unreleased]") + "\n" + older("0.10.0"));
  commit(dir, "feat: both (#2)");
  git(dir, "tag", "v0.9.0");
  git(dir, "tag", "v0.10.0");
  commit(dir, "fix: after both (#3)");
  result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /the commits after v0\.10\.0 up to/);
});

test("CHANGELOG.md's previous release must be tagged here, on the first-parent history, and be the nearest tag", async () => {
  const released = header + section("## [Unreleased]") + "\n" + section("## [1.0.0] - 2026-01-02", { summary: "The first release." });
  // Not fetched.
  let dir = await repo(released);
  commit(dir, "feat: one (#2)");
  let result = refresh(dir);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /there's no v1\.0\.0 tag for CHANGELOG\.md's previous release, \[1\.0\.0\]: run git fetch --tags/);

  // Tagged on a branch that a merge brought in, or on one that isn't merged.
  for (const merged of [true, false]) {
    dir = await repo(released);
    git(dir, "switch", "-q", "-c", "side");
    commit(dir, "feat: on the side (#2)");
    git(dir, "tag", "v1.0.0");
    git(dir, "switch", "-q", "main");
    commit(dir, "fix: on main (#3)");
    if (merged) git(dir, "merge", "-q", "--no-ff", "side", "-m", "Merge branch 'side'");
    result = refresh(dir);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /v1\.0\.0, CHANGELOG\.md's previous release, isn't reachable on the first-parent history of [0-9a-f]{12} \(where HEAD leaves origin\/main\)/);
  }

  // A newer release tag without a section.
  dir = await repo(released);
  commit(dir, "feat: one (#2)");
  git(dir, "tag", "v1.0.0");
  commit(dir, "fix: two (#3)");
  git(dir, "tag", "v1.1.0");
  result = refresh(dir);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /the nearest release tag on the first-parent history of .* is v1\.1\.0, but CHANGELOG\.md's previous release is \[1\.0\.0\]/);

  // The same for a release being prepared and at the release.
  dir = await repo(header + section("## [1.2.0] - 2026-12-01", handWritten) + "\n" + section("## [1.1.0] - 2026-06-01", { summary: "Older." }));
  history(dir);
  result = refresh(dir, "1.2.0");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /there's no v1\.1\.0 tag for CHANGELOG\.md's previous release, \[1\.1\.0\]: run git fetch --tags$/m);
  release(dir);
  result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /there's no v1\.1\.0 tag for CHANGELOG\.md's previous release, \[1\.1\.0\]/);
});

test("a release being prepared lists main's commits up to where its branch leaves origin/main, not the branch's own", async () => {
  const dir = await preparing();
  onMain(dir);
  git(dir, "switch", "-q", "-c", "release-1.2.0");
  commit(dir, "fix: only on the release branch (#99)");
  let result = changelog(dir, "1.2.0");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readChangelog(dir), header + section("## [1.2.0] - 2026-12-01", { ...handWritten, lists: expected }));

  // A fix merged on main after the branch left it counts once the branch is updated with main.
  git(dir, "switch", "-q", "main");
  commit(dir, "fix: on main meanwhile (#18)");
  onMain(dir);
  git(dir, "switch", "-q", "release-1.2.0");
  git(dir, "merge", "-q", "--no-ff", "main", "-m", "Merge branch 'main' into release-1.2.0");
  result = changelog(dir, "1.2.0");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLists(await readChangelog(dir), "1.2.0").fixes, [...expected.fixes, "- On main meanwhile (#18)"]);

  git(dir, "update-ref", "-d", "refs/remotes/origin/main");
  result = changelog(dir, "1.2.0");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /there's no origin\/main to tell where this branch leaves main: run git fetch origin/);
});

test("Upgrading has one item per breaking footer, or the summary, with the pull request's number from the end of the summary", async () => {
  const dir = await repo(header + section("## [Unreleased]"));
  commit(dir, "feat(api)!: two footers (#2)\n\nBody text.\n\nBREAKING CHANGE: first thing\nBREAKING-CHANGE: second thing (#2)");
  commit(dir, "chore!: drop Node 24 (#3)");
  commit(dir, "fix: unscoped (#4)\n\nBREAKING CHANGE: re-import\nyour reports");
  commit(dir, "fix: handle (#5) in the middle\n\nBREAKING CHANGE: no number here");
  commit(dir, "feat!: reverted later (#6)");
  const reverted = git(dir, "rev-parse", "HEAD");
  commit(dir, "revert: feat!: reverted later (#6) (#7)");
  await writeFile(join(dir, ".cliffignore"), `# Reverted in #7\n${reverted}\n`);
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased"), {
    upgrading: ["- **api:** first thing (#2)", "- **api:** second thing (#2)", "- Drop Node 24 (#3)", "- Re-import your reports (#4)", "- No number here"],
    improvements: ["- **api:** two footers (#2)"],
    fixes: ["- Unscoped (#4)", "- Handle (#5) in the middle"],
  });
});

test("--check refuses a changed, untracked or ignored cliff.toml or .cliffignore", async () => {
  const cases = [
    ["a changed cliff.toml", async (dir) => writeFile(join(dir, "cliff.toml"), (await readFile(join(dir, "cliff.toml"), "utf8")) + "\n# changed\n"), /M cliff\.toml/],
    ["an untracked .cliffignore", (dir) => writeFile(join(dir, ".cliffignore"), "# new\n"), /\?\? \.cliffignore/],
    ["an ignored .cliffignore", async (dir) => {
      await writeFile(join(dir, ".git", "info", "exclude"), ".cliffignore\n");
      await writeFile(join(dir, ".cliffignore"), "# ignored\n");
    }, /!! \.cliffignore/],
    ["a changed .cliffignore", async (dir) => writeFile(join(dir, ".cliffignore"), "# changed\n"), /M \.cliffignore/, true],
  ];
  for (const [name, change, status, tracked] of cases) {
    const dir = await preparing();
    if (tracked) {
      await writeFile(join(dir, ".cliffignore"), "# tracked\n");
      git(dir, "add", ".cliffignore");
    }
    assert.equal(refresh(dir, "1.2.0").status, 0, name);
    release(dir);
    assert.equal(changelog(dir, "--check", "v1.2.0").status, 0, name);
    await change(dir);
    const result = changelog(dir, "--check", "v1.2.0");
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, /CHANGELOG\.md, cliff\.toml, \.cliffignore or \.release-abandoned differs from the tag's commit/, name);
    assert.match(result.stderr, status, name);
  }
});

// Round 2: abandoned tags, ATX headings, nested tags and pull request numbers.

test("an abandoned tag isn't a previous release: after a refused v1.2.0, 1.2.1 lists its feature", async () => {
  const published = section("## [1.1.0] - 2026-06-01", { summary: "Published." });
  const dir = await repo(header + section("## [1.2.0] - 2026-12-01", handWritten) + "\n" + published);
  commit(dir, "fix: published (#2)");
  git(dir, "tag", "v1.1.0");
  commit(dir, "feat: the feature (#3)");
  // v1.2.0 is pushed without refreshing its lists, and refused.
  release(dir, "v1.2.0");
  let result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1, result.stdout);

  await writeFile(join(dir, ".release-abandoned"), "\uFEFF# Pushed, never released\r\nv1.2.0\t# refused: the lists were out of date\r\n");
  result = refresh(dir);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /v1\.2\.0 is in \.release-abandoned, so CHANGELOG\.md's \[1\.2\.0\] was never released: rename the section/);

  await writeFile(join(dir, "CHANGELOG.md"), (await readChangelog(dir)).replace("## [1.2.0] - 2026-12-01", "## [1.2.1] - 2026-12-02"));
  result = refresh(dir, "1.2.1");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /the commits after v1\.1\.0 up to/);
  assert.deepEqual(readLists(await readChangelog(dir), "1.2.1"), { upgrading: [], improvements: ["- The feature (#3)"], fixes: [] });
  git(dir, "add", ".release-abandoned");
  git(dir, "commit", "-q", "-am", "chore(release): 1.2.1 (#18)");
  git(dir, "tag", "v1.2.1");
  result = changelog(dir, "--check", "v1.2.1");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /lists match the commits after v1\.1\.0 up to v1\.2\.1: 0 upgrading, 1 improvements, 0 fixes/);

  await writeFile(join(dir, ".release-abandoned"), "1.2.0\n");
  result = refresh(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\.release-abandoned, line 1: "1\.2\.0": expected a tag like v1\.2\.0, then an optional # comment/);
});

test("--check refuses a changed .release-abandoned", async () => {
  const dir = await preparing();
  assert.equal(refresh(dir, "1.2.0").status, 0);
  release(dir);
  await writeFile(join(dir, ".release-abandoned"), "v0.1.0\n");
  const result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\?\? \.release-abandoned/);
});

test("pnpm changelog and --check refuse a release section outside the format, and change nothing", async () => {
  const good = header + section("## [Unreleased]", handWritten);
  for (const [from, to, line] of [
    ["### Improvements", "###  Improvements", "###  Improvements"],
    ["### Fixes", "### Fixes ##", "### Fixes ##"],
    ["### Upgrading", "   ### Upgrading", "   ### Upgrading"],
    // An indented heading right before the improvements list.
    ["### Improvements\n\n<!-- begin", "### Improvements\n\n   ### Fixes\n<!-- begin", "   ### Fixes"],
    ["Reads holdings reports.\n", "Reads holdings reports.\n<!--\nLater.\n-->\n", "<!--"],
  ]) {
    const text = good.replace(from, to);
    const dir = await repo(text);
    history(dir);
    const result = refresh(dir);
    assert.equal(result.status, 1, `${line}: ${result.stdout}`);
    const expectedStart = `CHANGELOG.md line ${text.slice(0, text.indexOf(line)).split("\n").length} (in [Unreleased]): ${JSON.stringify(line)}: `;
    assert.ok(result.stderr.startsWith(expectedStart), `${expectedStart}\n${result.stderr}`);
    assert.equal(await readChangelog(dir), text);
  }

  // At the release.
  const dir = await preparing();
  assert.equal(refresh(dir, "1.2.0").status, 0);
  await writeFile(join(dir, "CHANGELOG.md"), (await readChangelog(dir)).replace("### Upgrading\n", "### Notes\n\n### Upgrading\n"));
  release(dir);
  const result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /CHANGELOG\.md line \d+ \(in \[1\.2\.0\]\): "### Notes": headings inside a release section must be one of/);
});

test("a release tag on another tag object resolves to its commit", async () => {
  const dir = await repo(header + section("## [Unreleased]"));
  commit(dir, "feat: before (#2)");
  git(dir, "tag", "-a", "build-1", "-m", "Build 1");
  git(dir, "tag", "-a", "v1.0.0", "-m", "v1.0.0", "build-1");
  assert.match(git(dir, "cat-file", "-p", "refs/tags/v1.0.0"), /^type tag$/m, "v1.0.0 points to a tag object");
  commit(dir, "fix: after (#3)");
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /the commits after v1\.0\.0 up to/);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased"), { upgrading: [], improvements: [], fixes: ["- After (#3)"] });
});

test("the pull request's number comes only from a (#N) that ends the summary, and isn't added to a footer that is it", async () => {
  const dir = await repo(header + section("## [Unreleased]"));
  commit(dir, "feat!: drop the field (#old)\n\nBREAKING CHANGE: re-import your reports");
  commit(dir, "fix!: replace (#5) with the new parser (WealthSpectrum)\n\nBREAKING CHANGE: re-export your reports");
  commit(dir, "feat!: cite it in the footer (#8)\n\nBREAKING CHANGE: (#8)");
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased"), {
    upgrading: ["- Re-import your reports", "- Re-export your reports", "- (#8)"],
    improvements: ["- Drop the field (#old)", "- Cite it in the footer (#8)"],
    fixes: ["- Replace (#5) with the new parser (WealthSpectrum)"],
  });
});

// Round 3: the restricted format's effect on generated lists, abandoned tags at the release, and
// several release tags on one commit.

test("generated items keep links as links, escape other < and > outside code spans, and pass --check", async () => {
  const dir = await repo(header + section("## [1.2.0] - 2026-12-01", handWritten));
  for (const message of [
    "feat: accept `amount >= 0` (#12)",
    "fix: show `<tag>` in errors (#13)",
    "feat!: rename the statuses (#15)\n\nBREAKING CHANGE: replace `<old-status>` with the new one",
    "fix: link <https://example.com/help> from errors (#16)",
    "fix: keep <!-- x --> out (#17)",
    "fix: compare a < b and c > d, or <tr> rows (#18)",
    "fix: ```csv``` should import (#14)",
    "fix!: move the settings (#19)\n\nBREAKING CHANGE: follow [the migration guide](<https://example.com/migrate>)",
    "fix: mail <mailto:a@example.com?subject=x> for help (#20)",
    "fix: see [the spec](<docs/spec.md>) for the layouts (#21)",
    "fix: follow [matching rules](https://example.com/search?q=<account:cash>) (#22)",
    "fix: read [the guide](<docs/guide.md> \"The guide\") first (#23)",
    "fix: see [my notes](<docs/my notes.md>) (#24)",
    "fix: open [the search](https://example.com/?next=<https://example.com/home>) (#25)",
    "fix: show <account:cash> and <ftp://example.com/x> as text (#26)",
  ]) commit(dir, message);
  let result = refresh(dir, "1.2.0");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLists(await readChangelog(dir), "1.2.0"), {
    upgrading: ["- Replace `<old-status>` with the new one (#15)", "- Follow [the migration guide](https://example.com/migrate) (#19)"],
    improvements: ["- Accept `amount >= 0` (#12)", "- Rename the statuses (#15)"],
    fixes: [
      "- Show `<tag>` in errors (#13)",
      "- Link [https://example.com/help](https://example.com/help) from errors (#16)",
      "- Keep &lt;!-- x --&gt; out (#17)",
      "- Compare a &lt; b and c &gt; d, or &lt;tr&gt; rows (#18)",
      "- ```csv``` should import (#14)",
      "- Move the settings (#19)",
      "- Mail [mailto:a@example.com?subject=x](mailto:a@example.com?subject=x) for help (#20)",
      "- See [the spec](docs/spec.md) for the layouts (#21)",
      "- Follow [matching rules](https://example.com/search?q=&lt;account:cash&gt;) (#22)",
      "- Read [the guide](docs/guide.md \"The guide\") first (#23)",
      "- See [my notes](&lt;docs/my notes.md&gt;) (#24)",
      "- Open [the search](https://example.com/?next=&lt;https://example.com/home&gt;) (#25)",
      "- Show &lt;account:cash&gt; and &lt;ftp://example.com/x&gt; as text (#26)",
    ],
  });
  release(dir);
  result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 0, result.stderr);
});

test("pnpm changelog won't write lists that break the format", () => {
  const text = header + section("## [Unreleased]");
  assert.throws(() => writeLists(text, "Unreleased", { upgrading: [], improvements: [], fixes: ["- Keep <!-- this --> (#9)"] }),
    /CHANGELOG\.md line \d+ \(in \[Unreleased\]\): "- Keep <!-- this --> \(#9\)": the only HTML comments allowed/);
});

test("--check refuses a tag listed in .release-abandoned", async () => {
  const dir = await preparing();
  assert.equal(refresh(dir, "1.2.0").status, 0);
  await writeFile(join(dir, ".release-abandoned"), "v1.2.0  # abandoned\n");
  git(dir, "add", ".release-abandoned");
  release(dir);
  const result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /v1\.2\.0 is in \.release-abandoned: an abandoned tag is never released/);
});

test("when the previous release's commit has several release tags with sections, the highest version is the base", async () => {
  // [0.9.0] comes first, but v0.10.0, with a section too, is on the same commit.
  const older = (version) => section(`## [${version}] - 2026-01-02`, { summary: `Release ${version}.` });
  const dir = await repo(header + section("## [Unreleased]") + "\n" + older("0.9.0") + "\n" + older("0.10.0"));
  commit(dir, "feat: both (#2)");
  git(dir, "tag", "v0.9.0");
  git(dir, "tag", "v0.10.0");
  commit(dir, "fix: after both (#3)");
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /the commits after v0\.10\.0 up to/);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased"), { upgrading: [], improvements: [], fixes: ["- After both (#3)"] });
});

// Round 5: generated items that would start a block, tabs and \` in generated text, and CRs.

test("a generated item's text can't start a block: its first character is escaped", async () => {
  const dir = await repo(header + section("## [Unreleased]"));
  for (const [footer, number] of [["~~~ is no longer a valid delimiter", 2], ["```sh blocks need a language", 3], ["# of rows is counted per account", 4],
    ["1. comes first now", 5], ["- is no longer a bullet", 6], ["===", 7], ["* * *", 8]]) {
    commit(dir, `fix: unscoped (#${number})\n\nBREAKING CHANGE: ${footer}`);
  }
  // Without a pull request's number, the text is only the footer.
  commit(dir, "fix: unnumbered\n\nBREAKING CHANGE: ===");
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased").upgrading, [
    "- \\~~~ is no longer a valid delimiter (#2)",
    "- &#96;``sh blocks need a language (#3)",
    "- \\# of rows is counted per account (#4)",
    "- 1\\. comes first now (#5)",
    "- \\- is no longer a bullet (#6)",
    "- === (#7)",
    "- \\* * * (#8)",
    "- \\===",
  ]);
});

test("generated text has tabs as spaces, and as \\t inside code spans", async () => {
  const dir = await repo(header + section("## [Unreleased]"));
  commit(dir, "fix: tabs\tin the title (#2)\n\nBREAKING CHANGE: rename `Client\tCode` to `Client Code`");
  const result = refresh(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased"), {
    upgrading: ["- Rename `Client\\tCode` to `Client Code` (#2)"], improvements: [], fixes: ["- Tabs in the title (#2)"],
  });
});

test("pnpm changelog refuses generated text with \\`, and changes nothing", async () => {
  for (const [footer, problem] of [["a \\` here", /backslash-escaped backticks/]]) {
    const text = header + section("## [Unreleased]");
    const dir = await repo(text);
    commit(dir, `fix: unscoped (#2)\n\nBREAKING CHANGE: ${footer}`);
    const result = refresh(dir);
    assert.equal(result.status, 1, footer);
    assert.match(result.stderr, /^CHANGELOG\.md line \d+ \(in \[Unreleased\]\): "- /, footer);
    assert.match(result.stderr, problem, footer);
    assert.equal(await readChangelog(dir), text);
  }
});

test("pnpm changelog refuses a CHANGELOG.md with CR line endings, and changes nothing", async () => {
  const text = (header + section("## [Unreleased]")).replaceAll("\n", "\r\n");
  const dir = await repo(text);
  commit(dir, "fix: one (#2)");
  const result = refresh(dir);
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stderr, 'CHANGELOG.md line 1: "# Changelog\\r": it has a CR (CRLF or CR line endings); CHANGELOG.md uses LF only\n');
  assert.equal(await readChangelog(dir), text);
});
