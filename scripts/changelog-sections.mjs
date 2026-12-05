// CHANGELOG.md's structure, shared by scripts/changelog.mjs and scripts/release-notes.mjs.
//
// A section is a "## [name]" heading (name: Unreleased or a version such as 1.2.0) and the lines
// after it up to the next heading of level 1 or 2. Headings are ATX headings (atxHeading). Read
// line by line, as CommonMark does:
// - Lines in a fenced code block (``` or ~~~) are text.
// - A comment that starts a line ("<!--", up to three spaces in) and doesn't end on it runs to the
//   first line with "-->"; those lines are hidden.
// Neither starts or ends a section, or holds headings, link definitions or markers. A comment on
// one line (a generated list's marker, say) is an ordinary line. Two sections with the same name
// are refused.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const COMMENT_OPEN = /^ {0,3}<!--/;
const REFERENCE = /^ {0,3}\[[^\]]+\]:/;

// A Markdown ATX heading: up to three spaces, 1 to 6 "#", then one or more spaces (or the line's
// end), the text, and optionally spaces and closing "#"s. { level, text }, or undefined.
export function atxHeading(line) {
  const match = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/.exec(line);
  if (!match) return undefined;
  const text = match[2].trim().replace(/(?:^|[ \t]+)#+$/, "").trim();
  return { level: match[1].length, text };
}

// { lines, eol, code, comment, sections, references }: the lines; the line ending to write back;
// code[i] when line i is in a fenced code block (fences included); comment[i] when it's in a
// comment spanning lines; sections by name, in the file's order, each { name, rest, start, end }
// with the heading's line index and the end (exclusive); the indexes of link reference definitions.
export function parseChangelog(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const code = lines.map(() => false);
  const comment = lines.map(() => false);
  const sections = new Map();
  const references = [];
  let fence;
  let inComment = false;
  let current;
  lines.forEach((line, i) => {
    if (fence) {
      code[i] = true;
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = undefined;
      return;
    }
    if (inComment) {
      comment[i] = true;
      if (line.includes("-->")) inComment = false;
      return;
    }
    if (COMMENT_OPEN.test(line) && !line.slice(line.indexOf("<!--") + 4).includes("-->")) {
      comment[i] = inComment = true;
      return;
    }
    const open = FENCE_OPEN.exec(line);
    // A backtick fence's info string can't contain a backtick (that's inline code instead).
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = open[1];
      code[i] = true;
      return;
    }
    const heading = atxHeading(line);
    const section = heading?.level === 2 && /^\[([^\]]+)\](.*)$/.exec(heading.text);
    if (section) {
      if (current) current.end = i;
      const [, name, rest] = section;
      const earlier = sections.get(name);
      if (earlier) throw new Error(`CHANGELOG.md has two [${name}] sections, at lines ${earlier.start + 1} and ${i + 1}`);
      current = { name, rest, start: i, end: lines.length };
      sections.set(name, current);
    } else if (heading && heading.level <= 2) {
      if (current) current.end = i;
      current = undefined;
    } else if (REFERENCE.test(line)) {
      references.push(i);
    }
  });
  return { lines, eol, code, comment, sections, references };
}

// A line with nothing but one or more complete HTML comments, such as a generated list's marker.
// Text between or around comments keeps the line.
export function isCommentLine(line) {
  return line.includes("<!--") && !line.replace(/<!--.*?-->/g, "").trim();
}
