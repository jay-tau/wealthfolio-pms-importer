// Writes the generated lists in CHANGELOG.md, or checks them at a release.
//
// Each section of CHANGELOG.md has text written by hand (a one-line summary, Highlights and
// Upgrading) and three lists git-cliff renders (cliff.toml) from the commits since the last release.
// Each list sits between two marker lines, under its heading, and the markers must stay as they are:
//   ### Upgrading     <!-- begin generated: upgrading -->     breaking changes
//   ### Improvements  <!-- begin generated: improvements -->  feat
//   ### Fixes         <!-- begin generated: fixes -->         fix
// each closed by "<!-- end generated: <name> -->". Only the lines between a pair are rewritten.
//
// Usage:
//   node scripts/changelog.mjs                 (pnpm changelog) rewrites [Unreleased]'s lists, adding
//                                              the section if there isn't one
//   node scripts/changelog.mjs 1.2.0           rewrites [1.2.0]'s lists instead: a release being
//                                              prepared, not tagged yet
//   node scripts/changelog.mjs --check v1.2.0  run at the tag: fails unless [1.2.0]'s lists are what
//                                              git-cliff renders for the commits after the previous
//                                              release up to v1.2.0
//   node scripts/changelog.mjs --abandoned-from <file> v1.2.0
//                                              exits with 3 if the .release-abandoned copy in <file>
//                                              lists v1.2.0, and with 1 if it doesn't start with the
//                                              tracked file's first line or has a malformed line
//   node scripts/changelog.mjs --abandoned-released <file> <releases>
//                                              fails if a tag the copy in <file> lists is among the
//                                              release tags in <releases> (one per line)
//
// Which commits:
// - The previous release is the nearest commit with a release tag (v1.2.3; not a pre-release such as
//   v1.2.3-rc.1) on the first-parent history: the chain of main's own commits, not those a merge
//   brought in. Its tag must be CHANGELOG.md's previous release, the version section after the one
//   being written (for [Unreleased], the first), so the tags must be fetched (git fetch --tags).
// - Tags listed in .release-abandoned (one per line, "#" starts a comment) were pushed but never
//   released, so they aren't previous releases: after a refused v1.2.0, the 1.2.1 section lists
//   everything since the release before it.
// - Rewriting lists stops at the commit where HEAD leaves origin/main (git merge-base HEAD
//   origin/main): a branch's own commits reach main as one squash commit, titled by its pull
//   request, so they aren't listed. On an up-to-date main, that's HEAD.
// - --check stops at the tag's commit, which must be checked out, with CHANGELOG.md, cliff.toml
//   .cliffignore and .release-abandoned as the tag has them.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LISTS, escapeItem, parseChangelog } from "./changelog-sections.mjs";

const RELEASE_TAG = /^v(\d+\.\d+\.\d+)$/;
const VERSION = /^\d+\.\d+\.\d+$/;
const MAIN = "origin/main";
const ABANDONED = ".release-abandoned";

// A new [Unreleased] section: headings for the text written by hand, and the empty lists.
export const SKELETON = [
  "## [Unreleased]",
  "",
  "### Highlights",
  "",
  "### Upgrading",
  "",
  ...markers("upgrading"),
  "",
  "### Improvements",
  "",
  ...markers("improvements"),
  "",
  "### Fixes",
  "",
  ...markers("fixes"),
];

function markers(name, lines = []) {
  return [`<!-- begin generated: ${name} -->`, ...lines, `<!-- end generated: ${name} -->`];
}

// git-cliff's output ("### Upgrading" and so on, each followed by its items) as { name: [lines] },
// each item escaped so it can't open a comment, a tag or a block (escapeItem).
export function parseLists(rendered) {
  const lists = Object.fromEntries(Object.keys(LISTS).map((name) => [name, []]));
  const seen = new Set();
  let current;
  for (const line of rendered.split(/\r?\n/)) {
    const heading = /^### (.+)$/.exec(line.trim());
    if (heading) {
      current = Object.keys(LISTS).find((name) => LISTS[name] === heading[1]);
      if (!current) throw new Error(`git-cliff rendered an unexpected heading: ${line.trim()}`);
      if (seen.has(current)) throw new Error(`git-cliff rendered ${heading[1]} twice`);
      seen.add(current);
    } else if (line.trim()) {
      if (!current) throw new Error(`git-cliff rendered a line outside a list: ${line}`);
      lists[current].push(escapeItem(line.trimEnd()));
    }
  }
  return lists;
}

function getSection(changelog, name) {
  const section = changelog.sections.get(name);
  if (!section) throw new Error(`CHANGELOG.md has no [${name}] section`);
  return section;
}

// The changelog with [name]'s lists replaced. A missing [Unreleased] section is added before the
// first section (or at the end); any other section must exist. The result must parse too.
export function writeLists(text, name, lists) {
  let changelog = parseChangelog(text);
  if (!changelog.sections.has(name) && name === "Unreleased") {
    const lines = [...changelog.lines];
    const first = changelog.sections.values().next().value;
    if (first) {
      lines.splice(first.start, 0, ...SKELETON, "");
    } else {
      while (lines.length && lines.at(-1) === "") lines.pop();
      lines.push("", ...SKELETON, "");
    }
    changelog = parseChangelog(lines.join(changelog.eol));
  }
  const found = getSection(changelog, name).lists;
  const lines = [...changelog.lines];
  // From the bottom up, so the earlier indexes stay right.
  for (const listName of Object.keys(found).sort((a, b) => found[b].begin - found[a].begin)) {
    const { begin, end } = found[listName];
    lines.splice(begin + 1, end - begin - 1, ...lists[listName]);
  }
  const updated = lines.join(changelog.eol);
  parseChangelog(updated);
  return updated;
}

// [name]'s lists as { name: [lines] }, without blank lines.
export function readLists(text, name) {
  const changelog = typeof text === "string" ? parseChangelog(text) : text;
  const found = getSection(changelog, name).lists;
  return Object.fromEntries(Object.entries(found).map(([listName, { begin, end }]) =>
    [listName, changelog.lines.slice(begin + 1, end).map((line) => line.trimEnd()).filter(Boolean)]));
}

function git(args, cwd) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    throw new Error(`git ${args.join(" ")} failed: ${String(error.stderr || error.message).trim()}`);
  }
}

// The commit `ref` names, or undefined.
function commitOf(root, ref) {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

const tagCommit = (root, tag) => commitOf(root, `refs/tags/${tag}`);

const versionParts = (tag) => RELEASE_TAG.exec(tag)[1].split(".").map(Number);
// Newest first: v0.10.0 before v0.9.0.
const byVersion = (a, b) => {
  const [x, y] = [versionParts(a), versionParts(b)];
  return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
};

// The tags a .release-abandoned file lists: one per line, each optionally followed by a "#"
// comment; blank and comment lines, a byte order mark and CRLF line endings are fine. Any other
// line is refused, quoted.
export function parseAbandoned(text, file = ABANDONED) {
  const tags = new Set();
  text.split(/\r?\n/).forEach((line, i) => {
    // trim() drops tabs, a CR and a byte order mark too.
    const tag = line.replace(/#.*/, "").trim();
    if (!tag) return;
    if (!RELEASE_TAG.test(tag)) throw new Error(`${file}, line ${i + 1}: ${JSON.stringify(line)}: expected a tag like v1.2.0, then an optional # comment`);
    tags.add(tag);
  });
  return tags;
}

// The tags a fetched copy of .release-abandoned lists. It must be a regular file (a device such as
// /dev/full would never end) whose first line is the tracked file's, both without a byte order mark
// or CR, so that an empty or cut-short copy fails.
function abandonedCopy(file) {
  if (!statSync(file).isFile()) throw new Error(`${file} isn't a regular file`);
  const text = readFileSync(file, "utf8");
  const firstLine = (contents) => contents.replace(/^\uFEFF/, "").split(/\r?\n/)[0];
  const header = firstLine(readFileSync(new URL(`../${ABANDONED}`, import.meta.url), "utf8"));
  if (firstLine(text) !== header) {
    throw new Error(`${file} doesn't start with ${ABANDONED}'s first line, ${JSON.stringify(header)}: it's empty, cut short or another file`);
  }
  return parseAbandoned(text, `${ABANDONED} (${file})`);
}

// The tags in the repository's .release-abandoned: pushed, but never released.
function abandonedTags(root) {
  let text;
  try {
    text = readFileSync(join(root, ABANDONED), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return new Set();
    throw error;
  }
  return parseAbandoned(text);
}

// Release tags, except abandoned ones, by the commit they name (peeled through any tag objects),
// each list newest first.
function releaseTags(root, abandoned) {
  const tags = new Map();
  for (const tag of git(["for-each-ref", "--format=%(refname:strip=2)", "refs/tags"], root).split("\n")) {
    if (!RELEASE_TAG.test(tag) || abandoned.has(tag)) continue;
    const commit = tagCommit(root, tag);
    if (commit) tags.set(commit, [...(tags.get(commit) ?? []), tag].sort(byVersion));
  }
  return tags;
}

// The previous release for the commits up to `tip`: the nearest release tag on its first-parent
// history (with `before`, leaving out `tip` itself), checked against CHANGELOG.md's previous
// release, which must be on that same commit. When the commit has several release tags with
// sections, the highest version names it. `where` names `tip` in errors.
function previousTag(root, changelog, target, { tip, before, where }) {
  const history = git(["rev-list", "--first-parent", tip], root).split("\n").slice(before ? 1 : 0);
  const abandoned = abandonedTags(root);
  const tags = releaseTags(root, abandoned);
  const base = history.map((commit) => tags.get(commit)?.[0]).find(Boolean);
  const sections = [...changelog.sections.values()];
  const after = target === "Unreleased" ? 0 : sections.findIndex((section) => section.name === target) + 1;
  const previous = sections.slice(after).find((section) => VERSION.test(section.name))?.name;
  if (!previous) return base;
  const tag = `v${previous}`;
  if (abandoned.has(tag)) {
    throw new Error(`${tag} is in ${ABANDONED}, so CHANGELOG.md's [${previous}] was never released: rename the section to the version you'll release`);
  }
  const commit = tagCommit(root, tag);
  if (!commit) {
    throw new Error(`there's no ${tag} tag for CHANGELOG.md's previous release, [${previous}]: run git fetch --tags`
      + (target === "Unreleased" ? ` (if ${previous} is being prepared and isn't tagged yet, run pnpm changelog ${previous})` : ""));
  }
  if (!history.includes(commit)) {
    throw new Error(`${tag}, CHANGELOG.md's previous release, isn't reachable on the first-parent history of ${where}`);
  }
  if (tagCommit(root, base) !== commit) {
    throw new Error(`the nearest release tag on the first-parent history of ${where} is ${base}, but CHANGELOG.md's previous release is [${previous}]`);
  }
  return tags.get(commit).find((candidate) => changelog.sections.has(RELEASE_TAG.exec(candidate)[1]));
}

// The git-cliff binary the npm package runs, called directly so its errors come through as they are.
function gitCliffBinary() {
  const launcher = fileURLToPath(import.meta.resolve("git-cliff/cli"));
  const windows = platform() === "win32";
  return createRequire(launcher).resolve(`git-cliff-${windows ? "windows" : platform()}-${arch()}/bin/git-cliff${windows ? ".exe" : ""}`);
}

// The lists for the commits after `base` (a release tag, or none: from the first commit) up to `tip`.
function render(root, base, tip) {
  const range = base ? `${tagCommit(root, base)}..${tip}` : tip;
  // GIT_CLIFF_* variables would override cliff.toml. --offline and --no-exec: no network or commands.
  // --ignore-tags: one list for the whole range, even if a tag (on a merged branch, say) sits inside it.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_CLIFF_")));
  // From the repository's root: in a subfolder, git-cliff would list only that folder's commits.
  const run = spawnSync(gitCliffBinary(),
    ["--config", join(root, "cliff.toml"), "--offline", "--no-exec", "--ignore-tags", ".*", range],
    { cwd: root, env, encoding: "utf8" });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`git-cliff failed:\n${run.stderr.trim()}`);
  return parseLists(run.stdout);
}

function summary(lists) {
  return Object.keys(LISTS).map((name) => `${lists[name].length} ${name}`).join(", ");
}

async function refresh(root, version) {
  const file = join(root, "CHANGELOG.md");
  const text = await readFile(file, "utf8");
  const changelog = parseChangelog(text);
  const name = version ?? "Unreleased";
  if (version) {
    getSection(changelog, version);
    if (tagCommit(root, `v${version}`)) {
      throw new Error(`v${version} is already tagged: its lists are checked at the release (--check v${version}), not rewritten`);
    }
  }
  if (!commitOf(root, `refs/remotes/${MAIN}`)) throw new Error(`there's no ${MAIN} to tell where this branch leaves main: run git fetch origin`);
  let tip;
  try {
    tip = git(["merge-base", "HEAD", `refs/remotes/${MAIN}`], root);
  } catch {
    throw new Error(`HEAD has no commit in common with ${MAIN}`);
  }
  const where = `${tip.slice(0, 12)} (where HEAD leaves ${MAIN})`;
  const base = previousTag(root, changelog, name, { tip, before: false, where });
  const lists = render(root, base, tip);
  const updated = writeLists(text, name, lists);
  const commits = `${base ? `the commits after ${base}` : "every commit"} up to ${where}`;
  if (updated === text) {
    console.log(`CHANGELOG.md's [${name}] lists are up to date with ${commits}: ${summary(lists)}`);
  } else {
    await writeFile(file, updated);
    console.log(`CHANGELOG.md's [${name}] lists now have ${commits}: ${summary(lists)}`);
  }
}

async function check(root, tag) {
  const version = RELEASE_TAG.exec(tag)?.[1];
  if (!version) throw new Error(`${tag || "(no tag)"}: expected a tag like v1.0.0`);
  const commit = tagCommit(root, tag);
  if (!commit) throw new Error(`${tag}: no such tag`);
  const head = git(["rev-parse", "HEAD"], root);
  if (head !== commit) throw new Error(`${tag}: HEAD is ${head}, not the tag's commit ${commit}; check out ${tag} first`);
  // Untracked and ignored copies too: git-cliff reads whatever is in the working tree.
  const changed = git(["status", "--porcelain", "--untracked-files=all", "--ignored=matching", "--",
    "CHANGELOG.md", "cliff.toml", ".cliffignore", ABANDONED], root);
  if (changed) {
    throw new Error(`${tag}: CHANGELOG.md, cliff.toml, .cliffignore or ${ABANDONED} differs from the tag's commit:\n${changed}`);
  }
  const abandoned = abandonedTags(root);
  if (abandoned.has(tag)) throw new Error(`${tag} is in ${ABANDONED}: an abandoned tag is never released`);
  const changelog = parseChangelog(await readFile(join(root, "CHANGELOG.md"), "utf8"));
  getSection(changelog, version);
  const base = previousTag(root, changelog, version, { tip: commit, before: true, where: `${tag}'s commit` });
  const expected = render(root, base, commit);
  const found = readLists(changelog, version);
  const range = base ? `the commits after ${base} up to ${tag}` : `every commit up to ${tag}`;
  const stale = Object.keys(LISTS).filter((name) => expected[name].join("\n") !== found[name].join("\n"));
  if (stale.length) {
    const show = (lines) => (lines.length ? lines.map((line) => `    ${line}`).join("\n") : "    (empty)");
    const details = stale.map((name) => `  ${name} list:\n  ${tag} has\n${show(expected[name])}\n  CHANGELOG.md has\n${show(found[name])}`);
    throw new Error(`${tag}: CHANGELOG.md's [${version}] lists don't match ${range}:\n${details.join("\n")}\n`
      + `Refresh them with pnpm changelog ${version} before tagging.`);
  }
  console.log(`${tag}: CHANGELOG.md's [${version}] lists match ${range}: ${summary(expected)}`);
}

async function main(args) {
  // The release job's guard: the tag mustn't be in a copy of .release-abandoned (main's, fetched
  // just before publishing), which must start with the tracked file's first line, so that an empty
  // or cut-short copy fails. Needs no repository.
  if (args[0] === "--abandoned-from") {
    if (args.length !== 3) throw new Error("usage: node scripts/changelog.mjs --abandoned-from <file> v1.2.0");
    const [, file, tag] = args;
    if (abandonedCopy(file).has(tag)) {
      // Exit status 3: listed (1: the copy can't be read, or is cut short or malformed).
      throw Object.assign(new Error(`${tag} is in ${ABANDONED} on main, so it isn't published`), { exitCode: 3 });
    }
    console.log(`${tag} isn't in ${ABANDONED} on main`);
    return;
  }
  // The release job's other guard: no abandoned tag may still have a GitHub release (a draft
  // included), so nothing it built stays downloadable. <releases> lists release tags, one per line.
  if (args[0] === "--abandoned-released") {
    if (args.length !== 3) throw new Error("usage: node scripts/changelog.mjs --abandoned-released <file> <releases>");
    const [, file, releases] = args;
    const abandoned = abandonedCopy(file);
    if (!statSync(releases).isFile()) throw new Error(`${releases} isn't a regular file`);
    // Tag names exactly as the API gives them, one per line: "v0.9.0 " isn't v0.9.0.
    const released = new Set(readFileSync(releases, "utf8").split("\n").filter(Boolean));
    const both = [...abandoned].filter((tag) => released.has(tag));
    if (both.length) {
      throw new Error(both.map((tag) => `${tag} is in ${ABANDONED} on main but still has a GitHub release: delete it first (gh release delete ${tag} --yes)`).join("\n"));
    }
    console.log(`No tag in ${ABANDONED} on main has a GitHub release`);
    return;
  }
  const root = git(["rev-parse", "--show-toplevel"]);
  if (git(["rev-parse", "--is-shallow-repository"], root) === "true") {
    throw new Error("the repository is a shallow clone: fetch its full history and tags (git fetch --unshallow --tags)");
  }
  if (args[0] === "--check") {
    if (args.length !== 2) throw new Error("usage: node scripts/changelog.mjs --check v1.2.0");
    return check(root, args[1]);
  }
  if (args.length > 1 || (args.length === 1 && !VERSION.test(args[0]))) {
    throw new Error("usage: node scripts/changelog.mjs [1.2.0] | --check v1.2.0");
  }
  return refresh(root, args[0]);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(error?.exitCode ?? 1);
  }
}
