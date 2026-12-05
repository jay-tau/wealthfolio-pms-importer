// Checks that a pull request's title is a Conventional Commit: "type(scope): summary", or
// "type(scope)!: summary" for a breaking change. Pull requests are squash-merged, so the title
// becomes the commit on main, and feat and fix titles become the changelog's Improvements and
// Fixes (cliff.toml).
// - type: one of TYPES, lowercase.
// - scope (optional): one or more parts separated by "/", each of lowercase letters, digits, ".",
//   "_" and "-", optionally starting with "@": import, deps, .github, test-support, parser/csv,
//   @scope/pkg. No capitals or spaces: the scope is the item's bold label in the release notes.
// - "!" right before the colon marks a breaking change; then one space and the summary, on one line,
//   not starting with ``` or ~~~ (a release-notes item can't start with a code fence), and with no
//   backslash-escaped backtick (\`), which CHANGELOG.md doesn't allow, and no tab.
// To revert a pull request, title it "revert: <the reverted title>", not GitHub's default
// 'Revert "<the reverted title>"'.
// Usage: PR_TITLE="feat(import): read holdings reports" node scripts/check-pr-title.mjs
// The title comes in through the environment, never through the workflow's script text.
export const TYPES = ["feat", "fix", "docs", "test", "refactor", "perf", "build", "ci", "chore", "revert"];
const SCOPE = /^@?[a-z0-9._-]+(?:\/[a-z0-9._-]+)*$/;

const FORMAT = `Use "type(scope): summary", or "type(scope)!: summary" for a breaking change; the scope is optional. `
  + `Types: ${TYPES.join(", ")}.`;

// What's wrong with the title, or undefined when it's a Conventional Commit.
export function titleProblem(title) {
  if (!title.trim()) return "the title is empty";
  if (/[\r\n]/.test(title)) return "the title has a line break";
  if (title.includes("\t")) return "the title has a tab; use spaces";
  if (title.includes("\\`")) return "the title has a backslash-escaped backtick (\\`), which CHANGELOG.md doesn't allow; use a code span with longer backtick runs instead";
  const revert = /^Revert "(.*)"$/.exec(title);
  if (revert) return `that's GitHub's revert title: use "revert: ${revert[1]}"`;
  const match = /^([^\s():!]*)(?:\(([^()]*)\))?(!?):(.*)$/.exec(title);
  if (!match) return 'it doesn\'t start with "type:", "type(scope):" or "type!:"';
  const [, type, scope, , rest] = match;
  if (!TYPES.includes(type)) {
    return TYPES.includes(type.toLowerCase()) ? `the type "${type}" must be lowercase` : `"${type}" isn't one of the types`;
  }
  if (scope !== undefined && !SCOPE.test(scope)) {
    return `the scope "${scope}" must be "/"-separated parts of lowercase letters, digits, ".", "_" and "-", optionally starting with "@"`;
  }
  if (!rest.trim()) return "the summary after the colon is empty";
  if (!/^ \S/.test(rest)) return "the colon must be followed by one space, then the summary";
  if (rest !== rest.trimEnd()) return "the summary ends with a space";
  if (/^ (`{3,}|~{3,})/.test(rest)) {
    return "the summary starts with ``` or ~~~, which would start a code block in the release notes; start it with words, or use single backticks";
  }
  return undefined;
}

// The message escaped for a GitHub Actions workflow command (as @actions/core does).
const escapeCommand = (text) => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

if (import.meta.main) {
  const title = process.env.PR_TITLE;
  if (title === undefined) {
    console.error("Set PR_TITLE to the pull request's title.");
    process.exit(2);
  }
  const problem = titleProblem(title);
  if (problem) {
    const message = `The pull request's title ${JSON.stringify(title)} isn't a Conventional Commit: ${problem}.`;
    console.log(process.env.GITHUB_ACTIONS === "true" ? `::error title=PR title::${escapeCommand(message)}` : message);
    console.log(FORMAT);
    console.log("Pull requests are squash-merged, so the title becomes the commit on main; feat and fix titles go into the release notes as written.");
    process.exit(1);
  }
  console.log(`The pull request's title is a Conventional Commit: ${JSON.stringify(title)}`);
}
