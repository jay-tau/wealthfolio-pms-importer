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
  assert.match(result.stderr, /line \d+: "## \[1\.2\.0\] - \{\{currentDate\}\}": a release heading must be "## \[Unreleased\]" or "## \[X\.Y\.Z\] - YYYY-MM-DD", at the start of the line/);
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
  assert.match(result.stderr, /v1\.2\.0: CHANGELOG\.md line 50: a second \[1\.2\.0\] section \(the first is at line 24\)/);
  result = await run("v1.2.0", { changelog: changelogWith(release, emptyUnreleased + "\n" + emptyUnreleased) });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /v1\.2\.0: CHANGELOG\.md line 24: a second \[Unreleased\] section \(the first is at line 5\)/);
});

// The line number of the first line containing `needle` from [1.2.0]'s heading on.
const lineOf = (text, needle) => text.slice(0, text.indexOf(needle, text.indexOf("## [1.2.0]"))).split("\n").length;

test("prints fenced code blocks as they are, in a list item or not: headings, comments and markers inside are text", async () => {
  const block = [
    "- **Settings:** move this block into your settings file. (#6)",
    "",
    "  ```markdown",
    "  ## [1.0.0] - not a section",
    "  <!-- kept -->",
    "<!-- begin generated: fixes -->",
    "",
    "",
    "### Not a heading",
    "  [ref]: https://example.com/not-a-definition",
    "  ```",
    "",
    "~~~",
    "## [Unreleased]",
    "--> still text",
    "~~~",
  ].join("\n");
  const changelog = changelogWith(release.replace(`### Upgrading\n\n${list("upgrading")}`, `### Upgrading\n\n${block}\n${list("upgrading")}`));
  const result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes.replace("## Improvements", `## Upgrading\n\n${block}\n\n## Improvements`));
});

test("the text before the first release section can have headings, code spans and fenced blocks", async () => {
  const preamble = [
    "## Format",
    "",
    "### Anything",
    "",
    "Markers are lines like `<!-- begin generated: fixes -->`.",
    "",
    "```",
    "## [1.0.0] - in a code block",
    "<!-- also -->",
    "```",
    "",
    "- A list item:",
    "",
    "  ~~~sh",
    "  pnpm changelog",
    "  ~~~",
  ].join("\n");
  const result = await run("v1.2.0", { changelog: released.replace("Text about the format.", preamble) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes);
});

// The changelog with `text` in place of the preamble's text, and the line number of `line` in it.
const inPreamble = (text) => released.replace("Text about the format.", text);
const lineAt = (text, line) => text.slice(0, text.indexOf(line)).split("\n").length;

test("refuses comments, misplaced fences and release-like headings everywhere, quoting the line", async () => {
  const cases = [
    ["<!-- a comment -->", "<!-- a comment -->", /the only HTML comments allowed are the generated lists' marker lines/],
    ["<!--\n[1.2.0]: https://example.com/hidden\n-->", "<!--", /the only HTML comments allowed/],
    ["<!-- begin generated: fixes -->", "<!-- begin generated: fixes -->", /the only HTML comments allowed are the generated lists' marker lines, each alone on its line in a release section/],
    ["- ```sh\n  pnpm changelog\n  ```", "- ```sh", /a code block can't start on a list item's line/],
    ["  ```\n  code\n  ```", "  ```", /a code fence starts at the start of the line, or inside a list item, indented to the item's text/],
    [" ## [Unreleased]", " ## [Unreleased]", /a release heading must be "## \[Unreleased\]" or "## \[X\.Y\.Z\] - YYYY-MM-DD", at the start of the line/],
    ["# [1.2.0] - 2026-10-27", "# [1.2.0] - 2026-10-27", /a release heading must be/],
    ["### [Unreleased]", "### [Unreleased]", /a release heading must be/],
    ["## [1.1.0]", "## [1.1.0]", /a release heading must be/],
  ];
  for (const [text, line, problem] of cases) {
    const changelog = inPreamble(text);
    const result = await run("v1.2.0", { changelog });
    assert.equal(result.status, 1, `${text}: ${result.stdout}`);
    assert.ok(result.stderr.startsWith(`v1.2.0: CHANGELOG.md line ${lineAt(changelog, line)}: ${JSON.stringify(line)}`)
      || result.stderr.startsWith(`v1.2.0: CHANGELOG.md line ${lineAt(changelog, line)}: a code block can't start on a list item's line (${JSON.stringify(line)})`), `${text}: ${result.stderr}`);
    assert.match(result.stderr, problem, text);
  }
  // In a release section too.
  const changelog = changelogWith(release.replace("Reads statements and imports them.", "Reads statements and imports them.\n\n ## [Unreleased]"));
  const result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /line \d+: " ## \[Unreleased\]": a release heading must be/);
});

test("a code block ends only at a fence of the same character, at least as long, at the same indentation", async () => {
  for (const block of ["~~~sh\ncode\n    ~~~", "```\ncode\n~~~", "````\ncode\n```", "- Item\n\n  ```\n  code\n```"]) {
    const changelog = inPreamble(block);
    const result = await run("v1.2.0", { changelog });
    assert.equal(result.status, 1, block);
    const opener = block.split("\n").find((line) => /^\s*(```|~~~)/.test(line));
    assert.match(result.stderr, new RegExp(`^v1\\.2\\.0: CHANGELOG\\.md line ${lineAt(changelog, opener)}: this code block isn't closed`), block);
  }
  for (const block of ["~~~sh\ncode\n~~~~", "1. Item\n\n   ```\n   code\n   ```", "- Item\n  - Nested\n\n    ```\n    code\n    ```\n\n  ```\n  code\n  ```"]) {
    const result = await run("v1.2.0", { changelog: inPreamble(block) });
    assert.equal(result.status, 0, `${block}: ${result.stderr}`);
  }
  // A fence indented more than the item's text, or after the list ended.
  for (const [block, line] of [["- Item\n\n    ```\n    code\n    ```", "    ```"], ["- Item\n\nText.\n\n  ```\n  code\n  ```", "  ```"]]) {
    const changelog = inPreamble(block);
    const result = await run("v1.2.0", { changelog });
    assert.equal(result.status, 1, block);
    assert.match(result.stderr, new RegExp(`line ${lineAt(changelog, line)}: .*a code fence starts at the start of the line, or inside a list item`), block);
  }
});

test("a backtick run closed on a list item's line is a code span, not a fence", async () => {
  const changelog = changelogWith(release.replace(list("fixes", "- Start the parser (#5)"), list("fixes", "- ```csv``` should import (#14)")));
  const result = await run("v1.2.0", { changelog });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, notes.replace("- Start the parser (#5)", "- ```csv``` should import (#14)"));
});

// Changes to [1.2.0] outside the restricted format, the line each names, and the problem.
const outside = [
  ["an indented heading inside a list item", ["(#3)\n", "(#3)\n  ### Notes\n"], "  ### Notes", /"  ### Notes": headings inside a release section must be one of "### Highlights", "### Upgrading", "### Improvements", "### Fixes", exactly; put other text in a list item or code block/],
  ["an extra heading", ["### Upgrading\n", "### Notes\n\n### Upgrading\n"], "### Notes", /"### Notes": headings inside a release section must be one of/],
  ["closing #s", ["### Fixes", "### Fixes ##"], "### Fixes ##", /"### Fixes ##": headings inside a release section must be one of/],
  ["two spaces after the #s", ["### Improvements", "###  Improvements"], "###  Improvements", /"###  Improvements": headings inside a release section must be one of/],
  ["an indented list heading", ["### Fixes", "   ### Fixes"], "   ### Fixes", /"   ### Fixes": headings inside a release section must be one of/],
  ["another second-level heading", ["### Highlights", "## Development\n\n### Highlights"], "## Development", /"## Development": headings inside a release section must be one of/],
  ["headings out of order", ["### Upgrading\n", "### Fixes\n\n### Upgrading\n"], "### Upgrading\n\n<!--", /"### Upgrading" comes after "### Fixes": the order is/],
  ["a heading twice", ["### Upgrading\n", "### Highlights\n\n### Upgrading\n"], "### Highlights\n\n### Upgrading", /"### Highlights" appears twice/],
  ["a comment spanning lines", ["Reads statements and imports them.\n", "Reads statements and imports them.\n\n<!--\nA note\n-->\n"], "<!--\nA note", /"<!--": the only HTML comments allowed are the generated lists' marker lines, each alone on its line in a release section; remove the comment/],
  ["text after a comment's end", ["Reads statements and imports them.\n", "Reads statements and imports them.\n--> text\n"], "--> text", /"--> text": the only HTML comments allowed/],
  ["a comment inside a line", ["Reads statements and imports them.", "Reads statements <!-- for now --> and imports them."], "Reads statements <!--", /the only HTML comments allowed/],
  ["an empty comment", ["Reads statements and imports them.\n", "Reads statements and imports them.\n<!--->\n"], "<!--->", /"<!--->": the only HTML comments allowed/],
  ["an indented marker", ["<!-- begin generated: fixes -->", "  <!-- begin generated: fixes -->"], "  <!-- begin generated: fixes -->", /the only HTML comments allowed/],
  ["a marker for another list", ["<!-- begin generated: fixes -->", "<!-- begin generated: fix -->"], "<!-- begin generated: fix -->", /the only HTML comments allowed/],
  ["a fence after a list marker", ["(#3)\n", "(#3)\n- ```sh\n  pnpm changelog\n  ```\n"], "- ```sh", /"- ```sh"\): start the fence on the next line, indented under the item/],
  ["a code block that isn't closed", ["- Start the parser (#5)\n<!-- end generated: fixes -->\n", "- Start the parser (#5)\n<!-- end generated: fixes -->\n\n```\ncode\n"], "```\ncode", /this code block isn't closed/],
  ["a list under another heading", ["### Fixes\n\n<!-- begin generated: fixes -->", "### Fixes\n\n<!-- begin generated: improvements -->"], "<!-- begin generated: improvements -->\n- Start", /a second improvements list|the improvements list must be under "### Improvements", not under "### Fixes"/],
];

test("refuses anything outside the restricted format, naming the line", async () => {
  for (const [name, [from, to], line, problem] of outside) {
    const section = release.replace(from, to);
    assert.notEqual(section, release, name);
    const changelog = changelogWith(section);
    const result = await run("v1.2.0", { changelog });
    assert.equal(result.status, 1, `${name}: ${result.stdout}`);
    assert.match(result.stderr, new RegExp(`^v1\\.2\\.0: CHANGELOG\\.md line ${lineOf(changelog, line)} \\(in \\[1\\.2\\.0\\]\\): `), name);
    assert.match(result.stderr, problem, name);
  }
});

test("refuses headings other than [Unreleased] and dated versions", async () => {
  for (const heading of ["## [1.2.0]", "## [1.2.0] - 27 October 2026", "## [Unreleased] - soon", "## [v1.2.0] - 2026-10-27", "## [1.2] - 2026-10-27"]) {
    const changelog = released.replace("## [1.2.0] - 2026-10-27", heading);
    const result = await run("v1.2.0", { changelog });
    assert.equal(result.status, 1, heading);
    const line = changelog.slice(0, changelog.indexOf(heading)).split("\n").length;
    assert.ok(result.stderr.startsWith(`v1.2.0: CHANGELOG.md line ${line}: ${JSON.stringify(heading)}: a release heading must be "## [Unreleased]" or "## [X.Y.Z] - YYYY-MM-DD", at the start of the line`), result.stderr);
  }
});
