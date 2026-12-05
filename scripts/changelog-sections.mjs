// CHANGELOG.md's format, shared by scripts/changelog.mjs and scripts/release-notes.mjs. It's a
// restricted format, and anything outside it is refused with the line's number.
//
// Everywhere in the file, outside fenced code blocks:
// - A release heading is "## [Unreleased]" or "## [X.Y.Z] - YYYY-MM-DD", exactly, at the start of the
//   line. Any other line that looks like one ("#"s, a "[", then "Unreleased" or a version) is refused.
// - The only HTML comments are the generated lists' marker lines, each alone on its line inside a
//   release section: "<!-- begin generated: <list> -->" and "<!-- end generated: <list> -->". Any
//   other "<!--" or "-->" outside a code span (`...`) is refused.
// - A fenced code block (``` or ~~~) starts at the start of the line, or, inside a list item,
//   indented to the item's text. It can't start on a list item's own line ("- ```sh"; a backtick
//   run closed on that line is a code span, not a fence). It ends at a fence of the same character,
//   at least as long, with the same indentation, and must end. Inside, anything goes.
// The text before the first release section is otherwise free. A release section runs to the next
// one (or the end of the file), and in it:
// - The only headings are "### Highlights", "### Upgrading", "### Improvements" and "### Fixes",
//   exactly so, each at most once and in that order. Any other line that looks like a heading (up to
//   three spaces, one to six "#", then a space or the line's end) is refused.
// - The upgrading, improvements and fixes lists each have one pair of marker lines, under their
//   own heading.
// - Everything else (the summary, list items, blank lines, link definitions) is kept as it is.

// Each list's name in its markers, and its heading.
export const LISTS = { upgrading: "Upgrading", improvements: "Improvements", fixes: "Fixes" };
export const HEADINGS = ["Highlights", "Upgrading", "Improvements", "Fixes"];

const RELEASE_HEADING = /^## \[(Unreleased|\d+\.\d+\.\d+)\](.*)$/;
const LOOKS_LIKE_RELEASE = /^\s*#+\s*\[\s*(?:unreleased|v?\d+(?:\.\d+)*)/i;
const LOOKS_LIKE_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const FENCE_OPEN = /^( *)(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^( *)(`{3,}|~{3,})[ \t]*$/;
const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])( +|$)(.*)$/;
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

// The line in parts: code spans ({ code: true }, backticks included) and the text between them. A
// backtick run opens a span that the next run of the same length on the line closes; a run that
// isn't closed is text.
export function codeSpans(line) {
  const parts = [];
  let text = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      text += line[i++];
      continue;
    }
    const run = /^`+/.exec(line.slice(i))[0];
    const rest = line.slice(i + run.length);
    const close = [...rest.matchAll(/`+/g)].find((match) => match[0].length === run.length);
    if (!close) {
      text += run;
      i += run.length;
      continue;
    }
    if (text) parts.push({ code: false, text });
    text = "";
    const end = i + run.length + close.index + run.length;
    parts.push({ code: true, text: line.slice(i, end) });
    i = end;
  }
  if (text) parts.push({ code: false, text });
  return parts;
}

// The line's text outside code spans.
const prose = (line) => codeSpans(line).filter((part) => !part.code).map((part) => part.text).join("");

// A fence opening the line: { char, length, indent }, or undefined. A backtick fence's info
// string can't contain a backtick (the run is then a code span).
function fenceOpen(text) {
  const match = FENCE_OPEN.exec(text);
  if (!match || (match[2][0] === "`" && match[3].includes("`"))) return undefined;
  return { char: match[2][0], length: match[2].length, indent: match[1].length };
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
  // The text indentation of the list items the current line can be inside, innermost last.
  let items = [];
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
      if (close && close[1].length === fence.indent && close[2][0] === fence.char && close[2].length >= fence.length) fence = undefined;
      return;
    }
    const indent = /^ */.exec(line)[0].length;
    if (line.trim()) items = items.filter((itemIndent) => itemIndent <= indent);

    const opened = fenceOpen(line);
    if (opened) {
      if (opened.indent > 0 && !items.includes(opened.indent)) {
        fail(i, `${quoted(line)}: a code fence starts at the start of the line, or inside a list item, indented to the item's text`);
      }
      fence = { ...opened, line: i, section: current ?? null };
      code[i] = true;
      return;
    }

    if (RELEASE_HEADING.test(line) || LOOKS_LIKE_RELEASE.test(line)) {
      const [, name, rest] = RELEASE_HEADING.exec(line) ?? [];
      const date = /^ - (\d{4}-\d{2}-\d{2})$/.exec(rest ?? "")?.[1];
      if (!(name === "Unreleased" && rest === "") && !(name && name !== "Unreleased" && date)) {
        fail(i, `${quoted(line)}: a release heading must be "## [Unreleased]" or "## [X.Y.Z] - YYYY-MM-DD", at the start of the line`, null);
      }
      if (current) finish(current, i);
      const earlier = sections.get(name);
      if (earlier) fail(i, `a second [${name}] section (the first is at line ${earlier.start + 1})`, null);
      current = { name, date, start: i, end: lines.length, lists: {} };
      sections.set(name, current);
      return;
    }

    const item = LIST_ITEM.exec(line);
    if (item) {
      const [, markerIndent, listMarker, spaces, content] = item;
      if (fenceOpen(content)) {
        fail(i, `a code block can't start on a list item's line (${quoted(line)}): start the fence on the next line, indented under the item`);
      }
      items.push(markerIndent.length + listMarker.length + Math.max(spaces.length, 1));
    }

    const visible = prose(line);
    if (visible.includes("<!--") || visible.includes("-->")) {
      const found = current && marker(line);
      if (!found) {
        fail(i, `${quoted(line)}: the only HTML comments allowed are the generated lists' marker lines, each alone on its line in a release section; remove the comment`);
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

    if (current && LOOKS_LIKE_HEADING.test(line)) {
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
    if (REFERENCE.test(line)) references.push(i);
  });
  if (fence) fail(fence.line, "this code block isn't closed", fence.section);
  if (current) finish(current, lines.length);
  return { lines, eol, code, sections, references };
}

// The line with "<" and ">" written as &lt; and &gt;, except in code spans and autolinks
// (<https://...>), so that it can't open an HTML comment or tag: for generated list items.
export function escapeProse(line) {
  return codeSpans(line)
    .map(({ code: isCode, text }) => (isCode ? text
      : text.replace(/<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>|[<>]/g, (match) => (match.length > 1 ? match : match === "<" ? "&lt;" : "&gt;"))))
    .join("");
}
