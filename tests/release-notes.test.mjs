import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

const script = resolve("scripts/release-notes.mjs");
const temporary = await mkdtemp(join(tmpdir(), "pms-release-"));
after(() => rm(temporary, { recursive: true, force: true }));

const list = (name, ...items) => [`<!-- begin generated: ${name} -->`, ...items, `<!-- end generated: ${name} -->`].join("\n");

const emptyUnreleased = `## [Unreleased]

### Highlights

### Upgrading

${list("upgrading")}

### Improvements

${list("improvements")}

### Fixes

${list("fixes")}
`;

const release = `## [1.2.0] - 2026-10-27

Reads statements and imports them.

### Highlights

- **Statements.** Drop a statement on the page to import it. (#3)

### Upgrading

${list("upgrading")}

### Improvements

${list("improvements", "- **import:** read statements (#3)", "- Import them (#4)")}

### Fixes

${list("fixes", "- Start the parser (#5)")}
`;

// A changelog with an empty [Unreleased] section and the given section for 1.2.0.
const changelogWith = (section, unreleased = emptyUnreleased) => `# Changelog

Text about the format.

${unreleased}
${section}`;
const released = changelogWith(release);

const notes = `Reads statements and imports them.

## Highlights

- **Statements.** Drop a statement on the page to import it. (#3)

## Improvements

- **import:** read statements (#3)
- Import them (#4)

## Fixes

- Start the parser (#5)
`;

async function run(tag, { manifest = "1.2.0", pkg = "1.2.0", changelog = released } = {}) {
  await writeFile(join(temporary, "manifest.json"), JSON.stringify({ version: manifest }));
  await writeFile(join(temporary, "package.json"), JSON.stringify({ version: pkg }));
  await writeFile(join(temporary, "CHANGELOG.md"), changelog);
  return spawnSync(process.execPath, [script, tag], { cwd: temporary, encoding: "utf8" });
}

test("prints the version's summary and lists, without markers or empty headings, with ## headings", async () => {
  const result = await run("v1.2.0");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes);
});

test("accepts CRLF changelogs", async () => {
  const result = await run("v1.2.0", { changelog: released.replaceAll("\n", "\r\n") });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes);
});

test("prints Upgrading's hand-written items and its generated breaking changes together", async () => {
  const changelog = changelogWith(release.replace(`### Upgrading\n\n${list("upgrading")}`,
    `### Upgrading\n\n- **Accounts:** import into a new account. (#6)\n${list("upgrading", "- **import:** read the new layout (#7)")}`));
  const result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes.replace("## Improvements",
    "## Upgrading\n\n- **Accounts:** import into a new account. (#6)\n- **import:** read the new layout (#7)\n\n## Improvements"));
});

test("leaves out HTML comment lines and the blank lines they leave", async () => {
  const changelog = released.replace("Reads statements and imports them.\n",
    "<!-- One line: what this release is about. -->\n\nReads statements and imports them.\n\n<!-- end of summary -->\n");
  const result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes);
});

test("ends sections at every second-level heading", async () => {
  const changelog = released.replace("## [1.2.0]", "## Development\n\nUnrelated text\n\n## [1.2.0]")
    + "\n## Older releases\n\nOther text\n";
  const result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes);
});

test("keeps link definitions outside the lists", async () => {
  const references = "[Unreleased]: https://example.com/compare/v1.2.0...HEAD\n"
    + "[1.2.0]: https://example.com/releases/v1.2.0\n[guide]: https://example.com/guide";
  const changelog = released.replace("Drop a statement", "Drop a [statement][guide]") + "\n" + references + "\n";
  const result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes.replace("Drop a statement", "Drop a [statement][guide]") + "\n" + references + "\n");
});

// [1.2.0] with no summary, hand-written items or generated items.
const emptySection = emptyUnreleased.replace("[Unreleased]", "[1.2.0] - 2026-10-27");
const emptyRelease = changelogWith(emptySection);

test("markers, empty headings and link definitions alone do not count as entries", async () => {
  const changelog = emptyRelease + "\n[Unreleased]: https://example.com/compare/v1.2.0...HEAD\n[1.2.0]: https://example.com/releases/v1.2.0\n";
  const result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /\[1\.2\.0\] section has no entries/);
});

test("accepts a changelog without an Unreleased section", async () => {
  const result = await run("v1.2.0", { changelog: changelogWith(release, "") });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes);
});

for (const tag of ["", "1.2.0", "v1.2", "v1.2.0-rc", "v1.2.0-rc.1", "v1.2.0-rc.12", "v1.2.0-rc.1x", "v1.2.0-beta.1", "v1.2.0+build", "v01.2.0x"]) {
  test(`rejects the tag "${tag}"`, async () => {
    const result = await run(tag);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /expected a tag like v1\.0\.0 \(pre-release tags aren't supported\)/);
  });
}

test("needs the tag's version in manifest.json and package.json", async () => {
  let result = await run("v1.2.1");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /manifest\.json has version 1\.2\.0, not 1\.2\.1/);
  assert.match(result.stderr, /package\.json has version 1\.2\.0, not 1\.2\.1/);
  result = await run("v1.2.0", { pkg: "1.1.0" });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /package\.json has version 1\.1\.0, not 1\.2\.0/);
});

test("needs a dated section with entries", async () => {
  let result = await run("v1.2.0", { changelog: released.replace("1.2.0", "1.1.0") });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /no "## \[1\.2\.0\] - YYYY-MM-DD" section/);
  result = await run("v1.2.0", { changelog: released.replace("2026-10-27", "{{currentDate}}") });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /\[1\.2\.0\] heading needs a release date/);
  result = await run("v1.2.0", { changelog: emptyRelease });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /\[1\.2\.0\] section has no entries/);
});

test("prints a section with only generated items", async () => {
  const changelog = changelogWith(emptySection.replace(list("fixes"), list("fixes", "- Start the parser (#5)")));
  const result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "## Fixes\n\n- Start the parser (#5)\n");
});

test("needs the unreleased entries, written or generated, moved into the version's section", async () => {
  const unmoved = [
    emptyUnreleased.replace("## [Unreleased]\n", "## [Unreleased]\n\nA summary not moved.\n"),
    emptyUnreleased.replace("### Highlights\n", "### Highlights\n\n- **Not moved.** (#8)\n"),
    emptyUnreleased.replace(list("fixes"), list("fixes", "- Not moved (#8)")),
  ];
  for (const unreleased of unmoved) {
    const result = await run("v1.2.0", { changelog: changelogWith(release, unreleased) });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /\[Unreleased\] section still has entries; move them into \[1\.2\.0\]/);
  }
});

test("refuses two sections for the version, even when the first is right, or two [Unreleased] sections", async () => {
  let result = await run("v1.2.0", { changelog: released + "\n" + release.replace("Reads statements", "A stale copy") });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /v1\.2\.0: CHANGELOG\.md has two \[1\.2\.0\] sections, at lines \d+ and \d+/);
  result = await run("v1.2.0", { changelog: changelogWith(release, emptyUnreleased + "\n" + emptyUnreleased) });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /v1\.2\.0: CHANGELOG\.md has two \[Unreleased\] sections/);
});

test("prints fenced code blocks as they are: a ## line, a comment or blank lines inside don't end or change the notes", async () => {
  const block = [
    "- **Settings:** move this block into your settings file. (#6)",
    "",
    "  ```markdown",
    "  ## [1.0.0] - not a section",
    "  <!-- kept -->",
    "",
    "",
    "  ### Not a heading",
    "  [ref]: https://example.com/not-a-definition",
    "  ```",
  ].join("\n");
  const changelog = changelogWith(release.replace(`### Upgrading\n\n${list("upgrading")}`, `### Upgrading\n\n${block}\n${list("upgrading")}`));
  const result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes.replace("## Improvements", `## Upgrading\n\n${block}\n\n## Improvements`));
});

test("leaves out only lines that are nothing but complete comments", async () => {
  const changelog = changelogWith(release.replace("Reads statements and imports them.\n",
    "Reads statements and imports them.\n<!-- a --> kept between comments <!-- b -->\n<!-- c --><!-- d -->\nText before <!-- not closed\n"));
  const result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes.replace("Reads statements and imports them.\n",
    "Reads statements and imports them.\n<!-- a --> kept between comments <!-- b -->\nText before <!-- not closed\n"));
});

const older = `## [1.1.0] - 2026-06-01

The older release.

### Fixes

${list("fixes", "- An old fix (#1)")}
`;

test("a comment spanning lines hides its lines, even a fence or a heading, and the next section still starts", async () => {
  const changelog = changelogWith(release + "\n<!--\nAn old note, with a fence:\n```\n## [9.9.9] - not a section\n-->\n\n" + older);
  let result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes);
  result = await run("v1.1.0", { changelog, manifest: "1.1.0", pkg: "1.1.0" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "The older release.\n\n## Fixes\n\n- An old fix (#1)\n");
});

test("a comment spanning lines in [Unreleased] isn't an entry", async () => {
  const unreleased = emptyUnreleased.replace("### Highlights\n", "### Highlights\n\n<!--\n- **Later.** A highlight drafted for later. (#9)\n-->\n");
  const result = await run("v1.2.0", { changelog: changelogWith(release, unreleased) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes);
});

test("list headings are ATX headings: extra spaces and closing #s", async () => {
  const result = await run("v1.2.0", { changelog: changelogWith(release.replace("### Improvements", "###  Improvements ###").replace("### Fixes", "  ### Fixes")) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes);
});
