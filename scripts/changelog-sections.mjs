// CHANGELOG.md's format, shared by scripts/changelog.mjs and scripts/release-notes.mjs. It's a
// restricted format, and anything outside it is refused with the line's number.
//
// Everywhere in the file, outside fenced code blocks:
// - A release heading is "## [Unreleased]" or "## [X.Y.Z] - YYYY-MM-DD", exactly, at the start of the
//   line. Any other line that looks like one ("#"s, a "[", then "Unreleased" or a version) is refused.
// - The only HTML comments are the generated lists' marker lines, each alone on its line inside a
//   release section: "<!-- begin generated: <list> -->" and "<!-- end generated: <list> -->". Any
//   other "<!--" or "-->" outside a code span (`...`) is refused.
// - LF line endings only: a CR anywhere is refused.
// - No tabs, no backslash-escaped backticks (\`), and no line made only of "=" or only of "-" (a
//   Setext heading's underline, or a rule).
// - A fenced code block's opening and closing fences (``` or ~~~) are at the start of the line; the
//   closing one is the same character, at least as long, with nothing after it, and must come.
//   Inside, anything goes, except a line with one to three spaces and then what would close the
//   block (the fence's character, at least as many, and nothing else), where GitHub may close it. Outside, a fence-like line that's
//   indented or follows a list marker ("- ```sh") is refused; a backtick run closed on its line is
//   a code span, not a fence. Put code examples after a list, not inside an item.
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
const FENCE = /^(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^(`{3,}|~{3,})[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+) *$/;
const INDENT_AND_LIST_MARKERS = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*/;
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

// Whether the line's text outside code spans contains `text`, each part looked at on its own.
const inProse = (line, text) => codeSpans(line).some((part) => !part.code && part.text.includes(text));

// A fence at the start of `text`: { char, length }, or undefined. A backtick fence's info string
// can't contain a backtick (the run is then a code span).
function fence(text) {
  const match = FENCE.exec(text);
  if (!match || (match[1][0] === "`" && match[2].includes("`"))) return undefined;
  return { char: match[1][0], length: match[1].length };
}

// { lines, eol, code, sections, references }: the lines; the line ending to write back; code[i] when
// line i is in a fenced code block (fences included); release sections by name, in the file's order,
// each { name, date, start, end, lists } with the heading's line index, the end (exclusive) and each
// list's { begin, end } marker lines; the indexes of link reference definitions outside code blocks.
// Throws on anything outside the format.
export function parseChangelog(text) {
  const eol = "\n";
  const lines = text.split("\n");
  const code = lines.map(() => false);
  const sections = new Map();
  const references = [];
  let block;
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

  const cr = lines.findIndex((line) => line.includes("\r"));
  if (cr >= 0) throw new Error(`CHANGELOG.md line ${cr + 1}: ${quoted(lines[cr])}: it has a CR (CRLF or CR line endings); CHANGELOG.md uses LF only`);

  lines.forEach((line, i) => {
    if (block) {
      code[i] = true;
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === block.char && close[1].length >= block.length) block = undefined;
      else if (new RegExp(`^ {1,3}${block.char === "`" ? "`" : "~"}{${block.length},}[ \\t]*$`).test(line)) {
        fail(i, `${quoted(line)}: GitHub may close the code block here; a closing fence must start the line`, block.section);
      }
      return;
    }
    if (line.includes("\t")) fail(i, `${quoted(line)}: tabs aren't allowed outside code blocks; use spaces`);
    if (line.includes("\\`")) fail(i, `${quoted(line)}: backslash-escaped backticks (\\\`) aren't allowed outside code blocks`);
    if (SETEXT_UNDERLINE.test(line)) {
      fail(i, `${quoted(line)}: a line of only "=" or "-" would make the line above a heading, or draw a rule`);
    }

    const opened = fence(line);
    if (opened) {
      block = { ...opened, line: i, section: current ?? null };
      code[i] = true;
      return;
    }
    const nested = line.replace(INDENT_AND_LIST_MARKERS, "");
    if (nested !== line && fence(nested)) {
      fail(i, `${quoted(line)}: a code fence must start the line, outside any list item; put code examples after the list`);
    }

    if (RELEASE_HEADING.test(line) || LOOKS_LIKE_RELEASE.test(line)) {
      const [, name, rest] = RELEASE_HEADING.exec(line) ?? [];
      const date = /^ - (\d{4}-\d{2}-\d{2})$/.exec(rest ?? "")?.[1];
      if (!(name === "Unreleased" && rest === "") && !(name && name !== "Unreleased" && date)) {
        // A "## [" line meant to start a section isn't part of the one before it.
        fail(i, `${quoted(line)}: a release heading must be "## [Unreleased]" or "## [X.Y.Z] - YYYY-MM-DD", at the start of the line`,
          line.startsWith("## [") ? null : current);
      }
      if (current) finish(current, i);
      const earlier = sections.get(name);
      if (earlier) fail(i, `a second [${name}] section (the first is at line ${earlier.start + 1})`, null);
      current = { name, date, start: i, end: lines.length, lists: {} };
      sections.set(name, current);
      return;
    }

    if (inProse(line, "<!--") || inProse(line, "-->")) {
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
  if (block) fail(block.line, "this code block isn't closed", block.section);
  if (current) finish(current, lines.length);
  return { lines, eol, code, sections, references };
}

const escapeAngles = (text) => text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const balanced = (text) => {
  let depth = 0;
  for (const char of text) {
    depth += char === "(" ? 1 : char === ")" ? -1 : 0;
    if (depth < 0) return false;
  }
  return depth === 0;
};
const TITLE = /^(\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/;

// The link destination (and title) after a "](" at `start`, up to its closing ")": { end, text },
// with `end` just past the ")"; or undefined when there's no well-formed destination there.
function destination(text, start) {
  let i = start;
  if (text[i] === "<") {
    const close = text.indexOf(">", i);
    if (close < 0 || text.slice(i + 1, close).includes("<")) return undefined;
    i = close + 1;
  } else {
    let depth = 0;
    while (i < text.length && !/\s/.test(text[i]) && !(text[i] === ")" && depth === 0)) {
      depth += text[i] === "(" ? 1 : text[i] === ")" ? -1 : 0;
      i++;
    }
    if (depth !== 0) return undefined;
  }
  const title = TITLE.exec(text.slice(i));
  if (!title) return undefined;
  return { end: i + title[0].length, text: text.slice(start, i + title[0].length - 1) };
}

// A link destination's text, angle brackets removed when the destination has no spaces, angle
// brackets or unbalanced parentheses, then with "<" and ">" escaped.
function rewriteDestination(text) {
  const angle = /^<([^<>]*)>(.*)$/s.exec(text);
  if (angle && angle[1] && !/\s/.test(angle[1]) && balanced(angle[1])) return angle[1] + escapeAngles(angle[2]);
  return escapeAngles(text);
}

// Text outside code spans, for a generated list item: tabs as spaces; a link destination,
// [text](<dest>) or [text](<dest> "title"), without its angle brackets when it can do without
// (rewriteDestination); a stand-alone autolink to an http, https or mailto target, <target>, as
// an explicit link, [target](target), keeping the whole target (a mailto's ?subject= too); and
// every other "<" and ">" as &lt; and &gt;, inside link destinations too, so that the line can't
// open an HTML comment or tag.
function escapeText(text) {
  text = text.replaceAll("\t", " ");
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("](", i)) {
      const link = destination(text, i + 2);
      if (link) {
        out += `](${rewriteDestination(link.text)})`;
        i = link.end;
        continue;
      }
    }
    const autolink = text[i] === "<" && /^<((?:https?|mailto):[^\s<>[\]]+)>/i.exec(text.slice(i));
    if (autolink && balanced(autolink[1])) {
      out += `[${autolink[1]}](${autolink[1]})`;
      i += autolink[0].length;
      continue;
    }
    out += escapeAngles(text[i]);
    i++;
  }
  return out;
}

// A generated line with its text outside code spans escaped (escapeText); inside a code span, a
// tab is written as the two characters \t.
export function escapeProse(line) {
  return codeSpans(line)
    .map(({ code: isCode, text }) => (isCode ? text.replaceAll("\t", "\\t") : escapeText(text)))
    .join("");
}

// A generated list item ("- text"), escaped (escapeProse), with the text's first character escaped
// too when the text would otherwise start a block instead of the item's text: a code fence, a
// heading, a list item, a Setext underline or a rule. A backtick becomes &#96; (a backslash before
// it isn't allowed); anything else gets a backslash.
export function escapeItem(line) {
  const escaped = escapeProse(line);
  if (!escaped.startsWith("- ")) return escaped;
  const text = escaped.slice(2);
  if (fence(text)?.char === "`") return `- &#96;${text.slice(1)}`;
  const ordered = /^(\d{1,9})([.)])(?: |$)/.exec(text);
  if (ordered) return `- ${ordered[1]}\\${text.slice(ordered[1].length)}`;
  if (/^(?:~{3,}|#|[-*+](?: |$)|[=-]+ *$|(?:[-*_] *){3,}$)/.test(text)) return `- \\${text}`;
  return escaped;
}
