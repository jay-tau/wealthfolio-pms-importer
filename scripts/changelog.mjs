// Writes the generated lists in CHANGELOG.md, or checks them at a release.
//
// Each section of CHANGELOG.md has text written by hand (a one-line summary, Highlights and
// Upgrading) and three lists git-cliff renders (cliff.toml) from the commits since the last v* tag.
// Each list sits between two marker lines, which must stay as they are:
//   <!-- begin generated: upgrading -->     breaking changes, under "### Upgrading"
//   <!-- begin generated: improvements -->  feat, under "### Improvements"
//   <!-- begin generated: fixes -->         fix, under "### Fixes"
// each closed by "<!-- end generated: <name> -->". Only the lines between a pair are rewritten.
//
// Usage:
//   node scripts/changelog.mjs                 (pnpm changelog) rewrites [Unreleased]'s lists, adding
//                                              the section if there isn't one
//   node scripts/changelog.mjs 1.2.0           rewrites [1.2.0]'s lists instead: a release being
//                                              prepared, not tagged yet
//   node scripts/changelog.mjs --check v1.2.0  run at the tag: fails unless [1.2.0]'s lists are what
//                                              git-cliff renders for the commits after the previous
//                                              v* tag up to v1.2.0
// "The last tag" is the highest v1.2.3-style tag reachable from the commit, so the repository needs
// its tags and full history.
import { execFileSync, spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Each list's name in its markers, and its heading in git-cliff's output.
export const LISTS = { upgrading: "Upgrading", improvements: "Improvements", fixes: "Fixes" };
const RELEASE_TAG = /^v(\d+\.\d+\.\d+)$/;
const VERSION = /^\d+\.\d+\.\d+$/;
const MARKER = /^\s*<!-- (begin|end) generated: ([\w-]+) -->\s*$/;
// Release-notes.mjs reads sections the same way: "## [name]" up to the next second-level heading.
const SECTION_END = /^ {0,3}##(?:\s|$)/;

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
      if (seen.has(current)) throw new Error(`git-cliff rendered ${heading[1]} twice: is there a v* tag inside the range?`);
      seen.add(current);
    } else if (line.trim()) {
      if (!current) throw new Error(`git-cliff rendered a line outside a list: ${line}`);
      lists[current].push(line.trimEnd());
    }
  }
  return lists;
}

// The [name] section's lines, as indexes into `lines`: the heading's, and the end (exclusive).
function findSection(lines, name) {
  const start = lines.findIndex((line) => line.startsWith(`## [${name}]`));
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && !SECTION_END.test(lines[end])) end++;
  return { start, end };
}

// Where each list's markers are in the section: { name: { begin, end } }, as line indexes.
function findLists(lines, section, label) {
  const found = {};
  let open;
  for (let i = section.start + 1; i < section.end; i++) {
    const marker = MARKER.exec(lines[i]);
    if (!marker) continue;
    const [, kind, name] = marker;
    if (!(name in LISTS)) throw new Error(`${label} has a marker for an unknown list "${name}" (line ${i + 1})`);
    if (kind === "begin") {
      if (open) throw new Error(`${label}: the ${open} list isn't closed before line ${i + 1}`);
      if (found[name]) throw new Error(`${label} has two ${name} lists (line ${i + 1})`);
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
      + missing.map((name) => markers(name).join(" and ")).join("; "));
  }
  return found;
}

const sectionLabel = (name) => `CHANGELOG.md's [${name}] section`;

// The changelog with [name]'s lists replaced. A missing [Unreleased] section is added before the
// first release's section (or at the end); any other section must exist.
export function writeLists(text, name, lists) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let section = findSection(lines, name);
  if (!section) {
    if (name !== "Unreleased") throw new Error(`CHANGELOG.md has no [${name}] section`);
    let at = lines.findIndex((line) => line.startsWith("## ["));
    if (at < 0) {
      while (lines.length && lines.at(-1) === "") lines.pop();
      lines.push("");
      at = lines.length;
      lines.push(...SKELETON, "");
    } else {
      lines.splice(at, 0, ...SKELETON, "");
    }
    section = findSection(lines, name);
  }
  const found = findLists(lines, section, sectionLabel(name));
  // From the bottom up, so the earlier indexes stay right.
  for (const listName of Object.keys(found).sort((a, b) => found[b].begin - found[a].begin)) {
    const { begin, end } = found[listName];
    lines.splice(begin + 1, end - begin - 1, ...lists[listName]);
  }
  return lines.join(eol);
}

// [name]'s lists as { name: [lines] }, without blank lines.
export function readLists(text, name) {
  const lines = text.split(/\r?\n/);
  const section = findSection(lines, name);
  if (!section) throw new Error(`CHANGELOG.md has no [${name}] section`);
  const found = findLists(lines, section, sectionLabel(name));
  return Object.fromEntries(Object.entries(found).map(([listName, { begin, end }]) =>
    [listName, lines.slice(begin + 1, end).map((line) => line.trimEnd()).filter(Boolean)]));
}

function git(args, cwd) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    throw new Error(`git ${args.join(" ")} failed: ${String(error.stderr || error.message).trim()}`);
  }
}

// The commit a tag names, or undefined.
function tagCommit(root, tag) {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

// The highest release tag reachable from `commit`; with `before`, leaving out tags on `commit` itself.
function lastTag(root, commit, { before = false } = {}) {
  const args = ["tag", "--list", "v*", "--merged", commit, "--sort=-v:refname"];
  if (before) args.push("--no-contains", commit);
  return git(args, root).split("\n").find((tag) => RELEASE_TAG.test(tag));
}

// The git-cliff binary the npm package runs, called directly so its errors come through as they are.
function gitCliffBinary() {
  const launcher = fileURLToPath(import.meta.resolve("git-cliff/cli"));
  const windows = platform() === "win32";
  return createRequire(launcher).resolve(`git-cliff-${windows ? "windows" : platform()}-${arch()}/bin/git-cliff${windows ? ".exe" : ""}`);
}

// The lists for the commits after `base` (a release tag, or none: from the first commit) up to `tip`.
function render(root, base, tip) {
  const range = base ? `${git(["rev-parse", `refs/tags/${base}^{commit}`], root)}..${tip}` : tip;
  // GIT_CLIFF_* variables would override cliff.toml. --offline and --no-exec: no network or commands.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_CLIFF_")));
  // From the repository's root: in a subfolder, git-cliff would list only that folder's commits.
  const run = spawnSync(gitCliffBinary(), ["--config", join(root, "cliff.toml"), "--offline", "--no-exec", range],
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
  const name = version ?? "Unreleased";
  if (version && tagCommit(root, `v${version}`)) {
    throw new Error(`v${version} is already tagged: its lists are checked at the release (--check v${version}), not rewritten`);
  }
  const head = git(["rev-parse", "HEAD"], root);
  const base = lastTag(root, head);
  if (!version) {
    // Until the newest release is tagged, the commits since the last tag belong to it, not to [Unreleased].
    const newest = text.split(/\r?\n/).map((line) => /^## \[(\d+\.\d+\.\d+)\]/.exec(line)?.[1]).find(Boolean);
    if (newest && !tagCommit(root, `v${newest}`)) {
      throw new Error(`CHANGELOG.md's [${newest}] isn't tagged yet, so the commits since ${base ?? "the start"} belong to it: `
        + `run pnpm changelog ${newest} to refresh its lists (or fetch the tags, if v${newest} exists)`);
    }
  }
  const lists = render(root, base, head);
  const updated = writeLists(text, name, lists);
  const commits = base ? `the commits since ${base}` : "every commit (there's no release tag yet)";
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
  const changed = git(["status", "--porcelain", "--", "CHANGELOG.md", "cliff.toml", ".cliffignore"], root);
  if (changed) throw new Error(`${tag}: CHANGELOG.md, cliff.toml or .cliffignore differs from the tag's commit:\n${changed}`);
  const base = lastTag(root, commit, { before: true });
  const expected = render(root, base, commit);
  const found = readLists(await readFile(join(root, "CHANGELOG.md"), "utf8"), version);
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
