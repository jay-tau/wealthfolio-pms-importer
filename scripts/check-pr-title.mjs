// Checks that a pull request's title is a Conventional Commit: "type(scope): summary", or
// "type(scope)!: summary" for a breaking change; the scope is optional. Pull requests are
// squash-merged, so the title becomes the commit on main, and feat and fix titles become the
// changelog's Improvements and Fixes (cliff.toml).
// Usage: PR_TITLE="feat(import): read holdings reports" node scripts/check-pr-title.mjs
// The title comes in through the environment, never through the workflow's script text.
export const TYPES = ["feat", "fix", "docs", "test", "refactor", "perf", "build", "ci", "chore", "revert"];
const SCOPE = /^[a-z0-9][a-z0-9._/-]*$/;

const FORMAT = `Use "type(scope): summary", or "type(scope)!: summary" for a breaking change; the scope is optional. `
  + `Types: ${TYPES.join(", ")}.`;

// What's wrong with the title, or undefined when it's a Conventional Commit.
export function titleProblem(title) {
  if (!title.trim()) return "the title is empty";
  const match = /^([^\s():!]*)(?:\(([^()]*)\))?(!?):(.*)$/.exec(title);
  if (!match) return 'it doesn\'t start with "type:", "type(scope):" or "type!:"';
  const [, type, scope, , rest] = match;
  if (!TYPES.includes(type)) {
    return TYPES.includes(type.toLowerCase()) ? `the type "${type}" must be lowercase` : `"${type}" isn't one of the types`;
  }
  if (scope !== undefined && !SCOPE.test(scope)) {
    return `the scope "${scope}" must be lowercase letters, digits, ".", "_", "-" or "/", starting with a letter or digit`;
  }
  if (!rest.trim()) return "the summary after the colon is empty";
  if (!/^ \S/.test(rest)) return "the colon must be followed by one space, then the summary";
  if (rest !== rest.trimEnd()) return "the summary ends with a space";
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
