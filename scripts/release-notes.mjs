// Checks a release tag against the add-on's version and CHANGELOG.md, then prints that version's
// CHANGELOG section for the release notes: its summary, then "## Highlights", "## Upgrading",
// "## Improvements" and "## Fixes" (one level up from CHANGELOG.md's "###"), leaving out empty
// headings and the generated lists' marker lines. scripts/changelog.mjs --check checks the
// generated lists against the tag's commits.
// Usage: node scripts/release-notes.mjs v1.0.0
// Only plain releases: a pre-release tag (v1.0.0-rc.1) is refused rather than published under the
// version it would share with the final release.
import { readFile } from "node:fs/promises";

const tag = process.argv[2] ?? "";
const version = /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
if (!version) {
  console.error(`${tag || "(no tag)"}: expected a tag like v1.0.0 (pre-release tags aren't supported)`);
  process.exit(1);
}

const problems = [];
for (const file of ["manifest.json", "package.json"]) {
  const found = JSON.parse(await readFile(file, "utf8")).version;
  if (found !== version) problems.push(`${file} has version ${found}, not ${version}`);
}

// "## [1.0.0] - 2026-10-27", then the summary and "### Highlights" and the like with their entries.
// A line that's only an HTML comment, such as a generated list's marker, isn't part of the notes.
const sections = new Map();
const references = [];
let current;
for (const line of (await readFile("CHANGELOG.md", "utf8")).split(/\r?\n/)) {
  const heading = /^## \[([^\]]+)\](.*)$/.exec(line);
  if (/^ {0,3}\[[^\]]+\]:/.test(line)) references.push(line);
  else if (heading) sections.set(heading[1], (current = { rest: heading[2], lines: [] }));
  else if (/^ {0,3}##(?:\s|$)/.test(line)) current = undefined;
  else if (!/^\s*<!--.*-->\s*$/.test(line)) current?.lines.push(line);
}

// A section's text without its empty "### Fixes"-style headings, with "###" headings as "##".
function entries(lines) {
  const groups = [{ heading: null, body: [] }];
  for (const line of lines) {
    if (line.startsWith("### ")) groups.push({ heading: line, body: [] });
    else groups.at(-1).body.push(line);
  }
  return groups
    .map(({ heading, body }) => ({ heading, body: body.join("\n").trim().replace(/\n{3,}/g, "\n\n") }))
    .filter(({ body }) => body)
    .map(({ heading, body }) => (heading ? `${heading.slice(1)}\n\n${body}` : body))
    .join("\n\n");
}

const section = sections.get(version);
const notes = section ? entries(section.lines) : "";
if (!section) problems.push(`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" section`);
else if (!/^ - \d{4}-\d{2}-\d{2}$/.test(section.rest)) {
  problems.push(`CHANGELOG.md's [${version}] heading needs a release date: "## [${version}] - YYYY-MM-DD"`);
} else if (!notes) problems.push(`CHANGELOG.md's [${version}] section has no entries`);
if (entries(sections.get("Unreleased")?.lines ?? [])) {
  problems.push(`CHANGELOG.md's [Unreleased] section still has entries; move them into [${version}]`);
}

for (const problem of problems) console.error(`${tag}: ${problem}`);
if (problems.length) process.exit(1);
console.log(notes + (references.length ? "\n\n" + references.join("\n") : ""));
