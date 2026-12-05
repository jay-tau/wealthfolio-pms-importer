// Checks a release tag against the add-on's version and CHANGELOG.md, then prints that version's
// CHANGELOG section for the release notes: its summary, then "## Highlights", "## Upgrading",
// "## Improvements" and "## Fixes" (one level up from CHANGELOG.md's "###"), leaving out empty
// headings and the generated lists' marker lines. scripts/changelog.mjs --check checks the
// generated lists against the tag's commits.
// Usage: node scripts/release-notes.mjs v1.0.0
// Only plain releases: a pre-release tag (v1.0.0-rc.1) is refused rather than published under the
// version it would share with the final release.
import { readFile } from "node:fs/promises";
import { atxHeading, isCommentLine, parseChangelog } from "./changelog-sections.mjs";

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

// "## [1.0.0] - 2026-10-27", then the summary and "### Highlights" and the like with their entries,
// read by scripts/changelog-sections.mjs. Outside code blocks, a line with only HTML comments (such as
// a generated list's marker) isn't part of the notes, and link definitions go at the end.
let changelog;
try {
  changelog = parseChangelog(await readFile("CHANGELOG.md", "utf8"));
} catch (error) {
  console.error(`${tag}: ${error.message}`);
  process.exit(1);
}
const { lines, code, comment, sections, references } = changelog;
const isReference = new Set(references);

// A section's text without its empty "### Fixes"-style headings, with "###" headings as "##" and
// runs of blank lines (outside code blocks) as one.
function entries(section) {
  if (!section) return "";
  const groups = [{ heading: null, body: [] }];
  for (let i = section.start + 1; i < section.end; i++) {
    const line = lines[i];
    if (comment[i] || (!code[i] && (isReference.has(i) || isCommentLine(line)))) continue;
    const heading = code[i] ? undefined : atxHeading(line);
    if (heading?.level === 3) groups.push({ heading: `## ${heading.text}`, body: [] });
    else if (code[i] || line.trim() || groups.at(-1).body.at(-1)?.trim()) groups.at(-1).body.push(line);
  }
  return groups
    .map(({ heading, body }) => {
      while (body.length && !body.at(-1).trim()) body.pop();
      while (body.length && !body[0].trim()) body.shift();
      return { heading, body: body.join("\n") };
    })
    .filter(({ body }) => body)
    .map(({ heading, body }) => (heading ? `${heading}\n\n${body}` : body))
    .join("\n\n");
}

const section = sections.get(version);
const notes = entries(section);
if (!section) problems.push(`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" section`);
else if (!/^ - \d{4}-\d{2}-\d{2}$/.test(section.rest)) {
  problems.push(`CHANGELOG.md's [${version}] heading needs a release date: "## [${version}] - YYYY-MM-DD"`);
} else if (!notes) problems.push(`CHANGELOG.md's [${version}] section has no entries`);
if (entries(sections.get("Unreleased"))) {
  problems.push(`CHANGELOG.md's [Unreleased] section still has entries; move them into [${version}]`);
}

for (const problem of problems) console.error(`${tag}: ${problem}`);
if (problems.length) process.exit(1);
console.log(notes + (references.length ? "\n\n" + references.map((i) => lines[i]).join("\n") : ""));
