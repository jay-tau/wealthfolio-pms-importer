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
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { atxHeading, parseChangelog } from "./changelog-sections.mjs";

// Each list's name in its markers, and its heading, in CHANGELOG.md and in git-cliff's output.
export const LISTS = { upgrading: "Upgrading", improvements: "Improvements", fixes: "Fixes" };
const RELEASE_TAG = /^v(\d+\.\d+\.\d+)$/;
const VERSION = /^\d+\.\d+\.\d+$/;
const MARKER = /^\s*<!-- (begin|end) generated: ([\w-]+) -->\s*$/;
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

// git-cliff's output ("### Upgrading" and so on, each followed by its items) as { name: [lines] }.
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
      lists[current].push(line.trimEnd());
    }
  }
  return lists;
}

// Where each list's markers are in the section: { name: { begin, end } }, as line indexes. Each
// pair must be complete, once, and under its own "###" heading.
function findLists(changelog, section) {
  const { lines, code, comment } = changelog;
  const label = `CHANGELOG.md's [${section.name}] section`;
  const found = {};
  let open;
  let heading;
  for (let i = section.start + 1; i < section.end; i++) {
    if (code[i] || comment[i]) continue;
    const subheading = atxHeading(lines[i]);
    if (subheading?.level === 3) {
      if (open) throw new Error(`${label}: the ${open} list isn't closed before the heading at line ${i + 1}`);
      heading = subheading.text;
      continue;
    }
    const marker = MARKER.exec(lines[i]);
    if (!marker) continue;
    const [, kind, name] = marker;
    if (!(name in LISTS)) throw new Error(`${label} has a marker for an unknown list "${name}" (line ${i + 1})`);
    if (kind === "begin") {
      if (open) throw new Error(`${label}: the ${open} list isn't closed before line ${i + 1}`);
      if (found[name]) throw new Error(`${label} has two ${name} lists (line ${i + 1})`);
      if (heading !== LISTS[name]) {
        const where = heading === undefined ? "above the section's first ### heading" : `under "### ${heading}"`;
        throw new Error(`${label}: the ${name} list (line ${i + 1}) must be under "### ${LISTS[name]}", not ${where}`);
      }
      open = name;
      found[name] = { begin: i };
    } else {
      if (open !== name) throw new Error(`${label}: line ${i + 1} ends the ${name} list, which isn't open there`);
      found[name].end = i;
      open = undefined;
    }
  }
  if (open) throw new Error(`${label}: the ${open} list isn't closed`);
  const missing = Object.keys(LISTS).filter((name) => !found[name]);
  if (missing.length) {
    throw new Error(`${label} needs the marker lines of the ${missing.join(", ")} list${missing.length > 1 ? "s" : ""}: `
      + missing.map((name) => `### ${LISTS[name]}, then ${markers(name).join(" and ")}`).join("; "));
  }
  return found;
}

function getSection(changelog, name) {
  const section = changelog.sections.get(name);
  if (!section) throw new Error(`CHANGELOG.md has no [${name}] section`);
  return section;
}

// The changelog with [name]'s lists replaced. A missing [Unreleased] section is added before the
// first section (or at the end); any other section must exist.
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
  const found = findLists(changelog, getSection(changelog, name));
  const lines = [...changelog.lines];
  // From the bottom up, so the earlier indexes stay right.
  for (const listName of Object.keys(found).sort((a, b) => found[b].begin - found[a].begin)) {
    const { begin, end } = found[listName];
    lines.splice(begin + 1, end - begin - 1, ...lists[listName]);
  }
  return lines.join(changelog.eol);
}

// [name]'s lists as { name: [lines] }, without blank lines.
export function readLists(text, name) {
  const changelog = typeof text === "string" ? parseChangelog(text) : text;
  const found = findLists(changelog, getSection(changelog, name));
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

// The tags in .release-abandoned: pushed, but never released.
function abandonedTags(root) {
  let text;
  try {
    text = readFileSync(join(root, ABANDONED), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return new Set();
    throw error;
  }
  const tags = new Set();
  text.split(/\r?\n/).forEach((line, i) => {
    const tag = line.replace(/#.*/, "").trim();
    if (!tag) return;
    if (!RELEASE_TAG.test(tag)) throw new Error(`${ABANDONED}, line ${i + 1}: expected a tag like v1.2.0, then an optional # comment`);
    tags.add(tag);
  });
  return tags;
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
// release. `where` names `tip` in errors.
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
  if (base !== tag) {
    throw new Error(`the nearest release tag on the first-parent history of ${where} is ${base}, but CHANGELOG.md's previous release is [${previous}]`);
  }
  return base;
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
    process.exit(1);
  }
}
