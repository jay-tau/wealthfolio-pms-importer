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
  const result = changelog(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[Unreleased\] lists now have the commits since v0\.1\.0: 2 upgrading, 2 improvements, 2 fixes/);
  assert.equal(await readChangelog(dir), header + section("## [Unreleased]", { ...handWritten, lists: expected }));
});

test("pnpm changelog is idempotent", async () => {
  const dir = await repo(header + section("## [Unreleased]", handWritten));
  history(dir);
  assert.equal(changelog(dir).status, 0);
  const once = await readChangelog(dir);
  const again = changelog(dir);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /lists are up to date/);
  assert.equal(await readChangelog(dir), once);
});

test("pnpm changelog replaces stale lists and leaves everything outside the markers as it is", async () => {
  // Hand-written text in odd places, other sections and link definitions, and CRLF line endings.
  const stale = { upgrading: ["- Old (#1)"], improvements: ["- Old (#1)", "", "- Older (#1)"], fixes: ["- Edited by hand"] };
  const unreleased = section("## [Unreleased]", { ...handWritten, lists: stale })
    .replace("### Fixes\n", "### Fixes\n\nA note above the list.\n");
  const older = section("## [0.1.0] - 2026-01-02", { summary: "The first release.", lists: { fixes: ["- Keep this (#1)"] } });
  const links = "[Unreleased]: https://example.com/compare/v0.1.0...HEAD\n";
  const before = (lists) => (header + unreleased.replace(/<!-- begin generated: (\w+) -->[^]*?<!-- end generated: \1 -->/g,
    (_, name) => list(name, ...lists[name])) + "\n" + older + "\n" + links).replaceAll("\n", "\r\n");
  const dir = await repo(before(stale));
  history(dir);
  const result = changelog(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readChangelog(dir), before(expected));
});

test("pnpm changelog empties the lists when nothing user-facing changed since the last tag", async () => {
  const dir = await repo(header + section("## [Unreleased]", { ...handWritten, lists: expected }));
  history(dir);
  git(dir, "tag", "v0.2.0");
  commit(dir, "docs: explain more (#17)");
  const result = changelog(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /since v0\.2\.0: 0 upgrading, 0 improvements, 0 fixes/);
  assert.equal(await readChangelog(dir), header + section("## [Unreleased]", handWritten));
});

test("pnpm changelog lists every commit before the first tag", async () => {
  const dir = await repo(header + section("## [Unreleased]"));
  commit(dir, "feat: first (#2)");
  commit(dir, "fix: second (#3)");
  const result = changelog(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /every commit \(there's no release tag yet\)/);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased"), { upgrading: [], improvements: ["- First (#2)"], fixes: ["- Second (#3)"] });
});

test("pnpm changelog adds an [Unreleased] section above the newest release, or at the end", async () => {
  const older = section("## [0.1.0] - 2026-01-02", { summary: "The first release.", lists: { improvements: ["- **import:** read the old layout (#2)"] } });
  let dir = await repo(header + older);
  history(dir);
  git(dir, "tag", "v0.2.0");
  commit(dir, "fix: after the release (#17)");
  let result = changelog(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readChangelog(dir), header + section("## [Unreleased]", { lists: { fixes: ["- After the release (#17)"] } }) + "\n" + older);

  dir = await repo("# Changelog\n\nNo releases yet.\n\n\n");
  commit(dir, "feat: first (#2)");
  result = changelog(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readChangelog(dir), "# Changelog\n\nNo releases yet.\n\n" + section("## [Unreleased]", { lists: { improvements: ["- First (#2)"] } }));
});

test("pnpm changelog refuses a section whose markers are missing or broken, and changes nothing", async () => {
  const good = header + section("## [Unreleased]", handWritten);
  const cases = [
    [good.replace(list("fixes"), ""), /needs the marker lines of the fixes list: <!-- begin generated: fixes --> and <!-- end generated: fixes -->/],
    [good.replace(/<!-- (begin|end) generated: \w+ -->\n/g, ""), /needs the marker lines of the upgrading, improvements, fixes lists/],
    [good.replace("<!-- end generated: fixes -->", ""), /the fixes list isn't closed/],
    [good.replace("<!-- end generated: upgrading -->", ""), /the upgrading list isn't closed before line/],
    [good.replace("<!-- begin generated: fixes -->", "<!-- end generated: fixes -->\n<!-- begin generated: fixes -->"), /ends the fixes list, which isn't open there/],
    [good + list("fixes") + "\n", /has two fixes lists/],
    [good.replace("generated: fixes", "generated: fix"), /unknown list "fix"/],
  ];
  for (const [text, problem] of cases) {
    const dir = await repo(text);
    commit(dir, "feat: something (#2)");
    const result = changelog(dir);
    assert.equal(result.status, 1, `${problem}: ${result.stdout}`);
    assert.match(result.stderr, problem);
    assert.equal(await readChangelog(dir), text);
  }
});

test("only the lines between the markers change", () => {
  const text = header + section("## [Unreleased]", handWritten) + "<!-- begin generated: fixes --> in another section's text\n";
  const lists = { upgrading: ["- A (#1)"], improvements: [], fixes: ["- B (#2)", "- C (#3)"] };
  const updated = writeLists(text, "Unreleased", lists);
  assert.equal(updated, header + section("## [Unreleased]", { ...handWritten, lists }) + "<!-- begin generated: fixes --> in another section's text\n");
  assert.equal(writeLists(updated, "Unreleased", lists), updated);
});

test("pnpm changelog runs git-cliff from the repository's root and ignores GIT_CLIFF_* variables", async () => {
  const dir = await repo(header + section("## [Unreleased]", handWritten));
  history(dir);
  await mkdir(join(dir, "scripts"));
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
  const result = changelog(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLists(await readChangelog(dir), "Unreleased").improvements, ["- Keep (#2)"]);
});

test("pnpm changelog refuses a shallow clone", async () => {
  const source = await repo(header + section("## [Unreleased]"));
  commit(source, "feat: one (#2)");
  const dir = join(scratch, `shallow-${++repos}`);
  git(scratch, "clone", "-q", "--depth", "1", `file://${source}`, dir);
  const result = changelog(dir);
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
  let result = changelog(dir);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /\[1\.2\.0\] isn't tagged yet, so the commits since v0\.1\.0 belong to it: run pnpm changelog 1\.2\.0/);
  assert.equal(await readChangelog(dir), before);

  result = changelog(dir, "1.2.0");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readChangelog(dir), header + section("## [1.2.0] - 2026-12-01", { ...handWritten, lists: expected }));

  git(dir, "commit", "-q", "-am", "chore(release): 1.2.0 (#17)");
  git(dir, "tag", "v1.2.0");
  result = changelog(dir, "1.2.0");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /v1\.2\.0 is already tagged/);
  // After the release, [Unreleased] comes back, empty.
  result = changelog(dir);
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
  assert.equal(changelog(dir, "1.2.0").status, 0);
  release(dir, "v1.2.0", { annotated: true });
  const result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /v1\.2\.0: CHANGELOG\.md's \[1\.2\.0\] lists match the commits after v0\.1\.0 up to v1\.2\.0: 2 upgrading, 2 improvements, 2 fixes/);
});

test("--check passes for the first release, with every commit before it", async () => {
  const dir = await repo(header + section("## [1.0.0] - 2026-12-01", handWritten));
  commit(dir, "feat: first (#2)");
  assert.equal(changelog(dir, "1.0.0").status, 0);
  release(dir, "v1.0.0");
  const result = changelog(dir, "--check", "v1.0.0");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /match every commit up to v1\.0\.0: 0 upgrading, 1 improvements, 0 fixes/);
});

test("--check fails when a feat or fix merged after the lists were refreshed", async () => {
  const dir = await preparing();
  assert.equal(changelog(dir, "1.2.0").status, 0);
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
  assert.equal(changelog(dir, "1.2.0").status, 0);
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
  assert.match(result.stderr, /\[1\.2\.0\] section needs the marker lines of the upgrading list/);
});

test("--check runs only at the tag, with the tag's CHANGELOG.md", async () => {
  const dir = await preparing();
  assert.equal(changelog(dir, "1.2.0").status, 0);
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
  assert.match(result.stderr, /CHANGELOG\.md, cliff\.toml or \.cliffignore differs from the tag's commit/);

  git(dir, "checkout", "-q", "--", "CHANGELOG.md");
  commit(dir, "docs: after the tag (#19)");
  result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /HEAD is [0-9a-f]+, not the tag's commit [0-9a-f]+; check out v1\.2\.0 first/);
  git(dir, "checkout", "-q", "v1.2.0");
  result = changelog(dir, "--check", "v1.2.0");
  assert.equal(result.status, 0, result.stderr);
});
