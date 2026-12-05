// CHANGELOG.md's format, shared by scripts/changelog.mjs and scripts/release-notes.mjs.
//
// The text before the first release section is free. Release sections follow a restricted format,
// and anything outside it is refused with the line's number:
// - A release section starts with "## [Unreleased]" or "## [X.Y.Z] - YYYY-MM-DD" at the start of a
//   line and runs to the next one (or the end of the file).
// - Its only headings are "### Highlights", "### Upgrading", "### Improvements" and "### Fixes",
//   exactly so, each at most once and in that order. Any other line that looks like a heading (up to
//   three spaces, one to six "#", then a space or the line's end) is refused.
// - Its only HTML comments are the generated lists' marker lines, each alone on its line:
//   "<!-- begin generated: <list> -->" and "<!-- end generated: <list> -->", for the upgrading,
//   improvements and fixes lists, each pair once and under its own heading. Any other "<!--" or
//   "-->" is refused.
// - Fenced code blocks (``` or ~~~, at any indentation, so inside list items too) can hold anything.
//   A fence can't start on a list item's line ("- ```sh"), and every block must be closed.
// - Everything else (the summary, list items, blank lines, link definitions) is kept as it is.

// Each list's name in its markers, and its heading.
export const LISTS = { upgrading: "Upgrading", improvements: "Improvements", fixes: "Fixes" };
export const HEADINGS = ["Highlights", "Upgrading", "Improvements", "Fixes"];

const RELEASE_HEADING = /^## \[([^\]]*)\](.*)$/;
const VERSION = /^\d+\.\d+\.\d+$/;
const LOOKS_LIKE_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const FENCE_OPEN = /^\s*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;
const FENCE_AFTER_LIST_MARKER = /^\s*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:`{3,}|~{3,})/;
const MARKER = /^<!-- (begin|end) generated: (upgrading|improvements|fixes) -->$/;
const REFERENCE = /^ {0,3}\[[^\]]+\]:/;

const quoted = (line) => JSON.stringify(line);
const headingList = HEADINGS.map((name) => `"### ${name}"`).join(", ");

// The heading's name if the line is one of the four headings, exactly.
export function heading(line) {
  return HEADINGS.find((name) => line === `### ${name}`);
}

// The marker's { kind, name } if the line is a marker, exactly.
export function marker(line) {
  const match = MARKER.exec(line);
  return match ? { kind: match[1], name: match[2] } : undefined;
}

// { lines, eol, code, sections, references }: the lines; the line ending to write back; code[i] when
// line i is in a fenced code block (fences included); release sections by name, in the file's order,
// each { name, date, start, end, lists } with the heading's line index, the end (exclusive) and each
// list's { begin, end } marker lines; the indexes of link reference definitions outside code blocks.
// Throws on anything outside the format.
export function parseChangelog(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const code = lines.map(() => false);
  const sections = new Map();
  const references = [];
  let fence;
  let current;

  const fail = (i, problem, section = current) => {
    throw new Error(`CHANGELOG.md line ${i + 1}${section ? ` (in [${section.name}])` : ""}: ${problem}`);
  };
  // The section's lists must all be there, and closed.
  const finish = (section, end) => {
    section.end = end;
    if (section.open) fail(section.lists[section.open].begin, `the ${section.open} list isn't closed`, section);
    const missing = Object.keys(LISTS).filter((name) => !section.lists[name]);
    if (missing.length) {
      fail(section.start, `the section needs the marker lines of the ${missing.join(", ")} list${missing.length > 1 ? "s" : ""}: `
        + missing.map((name) => `"### ${LISTS[name]}", then "<!-- begin generated: ${name} -->" and "<!-- end generated: ${name} -->"`).join("; "), section);
    }
    delete section.open;
    delete section.heading;
  };

  lines.forEach((line, i) => {
    if (fence) {
      code[i] = true;
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fence.marker[0] && close[1].length >= fence.marker.length) fence = undefined;
      return;
    }
    const open = FENCE_OPEN.exec(line);
    // A backtick fence's info string can't contain a backtick (that's inline code instead).
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = { marker: open[1], line: i, section: current ?? null };
      code[i] = true;
      return;
    }

    const release = RELEASE_HEADING.exec(line);
    if (release) {
      if (current) finish(current, i);
      const [, name, rest] = release;
      const date = /^ - (\d{4}-\d{2}-\d{2})$/.exec(rest)?.[1];
      if (!(name === "Unreleased" && rest === "") && !(VERSION.test(name) && date)) {
        fail(i, `a section heading must be "## [Unreleased]" or "## [X.Y.Z] - YYYY-MM-DD", not ${quoted(line)}`, null);
      }
      const earlier = sections.get(name);
      if (earlier) fail(i, `a second [${name}] section (the first is at line ${earlier.start + 1})`, null);
      current = { name, date, start: i, end: lines.length, lists: {} };
      sections.set(name, current);
      return;
    }
    if (!current) {
      if (REFERENCE.test(line)) references.push(i);
      return;
    }

    // Inside a release section.
    if (FENCE_AFTER_LIST_MARKER.test(line)) {
      fail(i, `a code block can't start on a list item's line (${quoted(line)}): start the fence on the next line, indented under the item`);
    }
    if (LOOKS_LIKE_HEADING.test(line)) {
      const name = heading(line);
      if (!name) {
        fail(i, `${quoted(line)}: headings inside a release section must be one of ${headingList}, exactly; put other text in a list item or code block`);
      }
      if (current.open) fail(i, `the ${current.open} list isn't closed before this heading`);
      if (current.heading === name || HEADINGS.indexOf(name) < HEADINGS.indexOf(current.heading)) {
        fail(i, current.heading === name ? `"### ${name}" appears twice`
          : `"### ${name}" comes after "### ${current.heading}": the order is ${headingList}`);
      }
      current.heading = name;
      return;
    }
    if (line.includes("<!--") || line.includes("-->")) {
      const found = marker(line);
      if (!found) {
        fail(i, `${quoted(line)}: the only HTML comments allowed in a release section are the generated lists' marker lines, each alone on its line; remove the comment`);
      }
      const { kind, name } = found;
      if (kind === "begin") {
        if (current.open) fail(i, `the ${current.open} list isn't closed before this line`);
        if (current.lists[name]) fail(i, `a second ${name} list`);
        if (current.heading !== LISTS[name]) {
          fail(i, `the ${name} list must be under "### ${LISTS[name]}", not ${current.heading ? `under "### ${current.heading}"` : "above the section's first heading"}`);
        }
        current.lists[name] = { begin: i };
        current.open = name;
      } else {
        if (current.open !== name) fail(i, `this line ends the ${name} list, which isn't open here`);
        current.lists[name].end = i;
        current.open = undefined;
      }
      return;
    }
    if (REFERENCE.test(line)) references.push(i);
  });
  if (fence) fail(fence.line, "this code block isn't closed", fence.section);
  if (current) finish(current, lines.length);
  return { lines, eol, code, sections, references };
}
