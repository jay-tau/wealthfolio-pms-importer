// CHANGELOG.md's structure, shared by scripts/changelog.mjs and scripts/release-notes.mjs.
//
// A section is a "## [name]" heading (name: Unreleased or a version such as 1.2.0) and the lines
// after it up to the next second-level heading. Lines in a fenced code block (``` or ~~~, as in
// CommonMark) are text: they never start or end a section, and aren't headings, link definitions,
// comments or markers. Two sections with the same name are refused.
const SECTION = /^## \[([^\]]+)\](.*)$/;
const SECOND_LEVEL = /^ {0,3}##(?:\s|$)/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const REFERENCE = /^ {0,3}\[[^\]]+\]:/;

// { lines, eol, code, sections, references }: the lines; the line ending to write back; code[i] when
// line i is in a fenced code block (fences included); sections by name, in the file's order, each
// { name, rest, start, end } with the heading's line index and the end (exclusive); the indexes of
// link reference definitions.
export function parseChangelog(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const code = lines.map(() => false);
  const sections = new Map();
  const references = [];
  let fence;
  let current;
  lines.forEach((line, i) => {
    if (fence) {
      code[i] = true;
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = undefined;
      return;
    }
    const open = FENCE_OPEN.exec(line);
    // A backtick fence's info string can't contain a backtick (that's inline code instead).
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = open[1];
      code[i] = true;
      return;
    }
    const heading = SECTION.exec(line);
    if (heading) {
      if (current) current.end = i;
      const [, name, rest] = heading;
      const earlier = sections.get(name);
      if (earlier) throw new Error(`CHANGELOG.md has two [${name}] sections, at lines ${earlier.start + 1} and ${i + 1}`);
      current = { name, rest, start: i, end: lines.length };
      sections.set(name, current);
    } else if (SECOND_LEVEL.test(line)) {
      if (current) current.end = i;
      current = undefined;
    } else if (REFERENCE.test(line)) {
      references.push(i);
    }
  });
  return { lines, eol, code, sections, references };
}

// A line with nothing but one or more complete HTML comments, such as a generated list's marker.
// Text between or around comments keeps the line; a comment spanning lines isn't one.
export function isCommentLine(line) {
  return line.includes("<!--") && !line.replace(/<!--.*?-->/g, "").trim();
}
