// The server's GitHub PR key formats (`owner/repo#n`, `owner__repo__n`) have one owner,
// src/providers/github/prKeys.ts, and per-PR paths are built by src/prFiles.ts. This scan keeps
// copies out of the rest of the server's code (src/ and the shared packages/ it runs): any
// expression that joins values with `#` or `__` (a template, a concatenation, a join or a
// replace), a hand-written parse of either format, or a copy of the stem's file pattern. The
// shapes are matched whatever the variables are called.
//
// An expression that has this shape but is not a PR key (an error message naming a PR for a
// person, a key of another kind, the parser of what a person types) is listed below, exactly,
// with how many times its file holds it. Only that expression is exempt: anything else on its
// line is still scanned, and a listed expression that appears more or fewer times fails.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOTS = [resolve("src"), resolve("packages")];
const OWNER_DIR = resolve("src", "providers", "github");

const Q = "[\"'`]";
const SEP = "(?:#|__)";

const FORBIDDEN: readonly { pattern: RegExp; why: string }[] = [
  {
    // `${a}#${b}`, `${a}__${b}`
    pattern: new RegExp(String.raw`\}${SEP}\$\{`),
    why: "a template joining values with # or __: build PR keys with prKeys",
  },
  {
    // a + "#" + b, a + "__", "#" + b, a + `#${b}`, `${a}#` + b
    pattern: new RegExp(
      String.raw`${Q}${SEP}${Q}\s*\+|\+\s*${Q}${SEP}${Q}|\+\s*\x60${SEP}\$\{|\}${SEP}\x60\s*\+`,
    ),
    why: "a concatenation joining values with # or __: build PR keys with prKeys",
  },
  {
    pattern: new RegExp(
      String.raw`\.(?:join|split)\(\s*${Q}${SEP}${Q}\s*\)|replace(?:All)?\([^)]*,\s*${Q}__${Q}\s*\)`,
    ),
    why: "a join, split or replace with # or __: build or read PR keys with prKeys",
  },
  {
    pattern: /#\(\\d|__\(?\\d/,
    why: "a hand-written key or stem pattern: use prKeys or prFiles",
  },
];

/** Expressions of the forbidden shapes that are not PR keys, each with its count in its file. */
const EXEMPT: readonly { file: string; expr: string; count: number; why: string }[] = [
  {
    file: "src/github.ts",
    expr: "`Pull request ${repo}#${number} not found`",
    count: 1,
    why: "error message",
  },
  {
    file: "src/github.ts",
    expr: "`Pull request status ${repo}#${number} not found`",
    count: 1,
    why: "error message",
  },
  {
    file: "src/github.ts",
    expr: "`could not resolve to a PullRequest: ${owner}/${name}#${num}`",
    count: 1,
    why: "error message",
  },
  {
    file: "src/review.ts",
    expr: "options?.label ?? `${session.repo}#${session.pr.number}`",
    count: 2,
    why: "log label",
  },
  {
    file: "src/review.ts",
    expr: "existing pending review (${terminalSafe(session.repo)}#${session.pr.number})`",
    count: 1,
    why: "notice",
  },
  {
    file: "src/review.ts",
    expr: "to a GitHub pending review (${terminalSafe(session.repo)}#${session.pr.number})`",
    count: 1,
    why: "notice",
  },
  {
    file: "src/review.ts",
    expr: "local drafts for ${terminalSafe(session.repo)}#${session.pr.number} (kept locally)",
    count: 1,
    why: "notice",
  },
  {
    file: "src/server.ts",
    expr: "`purr — ${terminalSafe(session.repo)}#${session.pr.number}: ${terminalSafe(session.pr.title)}`",
    count: 1,
    why: "terminal title",
  },
  {
    file: "src/annotations.ts",
    expr: "`${commitKey}#${fingerprint}`",
    count: 2,
    why: "an annotation key (commit and fingerprint), not a PR key",
  },
  {
    file: "src/annotations.ts",
    expr: "`${commitKey}#${entry.fingerprint}`",
    count: 1,
    why: "an annotation key (commit and fingerprint), not a PR key",
  },
  {
    file: "src/rabbitHole.ts",
    expr: "`${scopeKey}#${app.line}:${app.col}`",
    count: 1,
    why: "a source position key, not a PR key",
  },
  {
    file: "packages/github-refs/src/index.ts",
    expr: String.raw`/^([\w.-]+)\/([\w.-]+)#(\d+)$/`,
    count: 1,
    why: "the parser of what a person types (owner/repo#N), shared with the client",
  },
];

const isServerSource = (name: string): boolean =>
  /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts");

const sourcesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return path === OWNER_DIR || entry.name === "node_modules" || entry.name === "dist"
        ? []
        : sourcesUnder(path);
    }
    return isServerSource(entry.name) ? [path] : [];
  });

const occurrences = (text: string, expr: string): number => text.split(expr).length - 1;

/** Every forbidden use in `text`, as `file:line: why`; exempt expressions are cut out first. */
const keyViolations = (file: string, text: string): string[] => {
  const exempt = EXEMPT.filter((entry) => entry.file === file);
  return text.split("\n").flatMap((line, index) => {
    const scanned = exempt.reduce((rest, { expr }) => rest.split(expr).join(" "), line);
    return FORBIDDEN.filter(({ pattern }) => pattern.test(scanned)).map(
      ({ why }) => `${file}:${index + 1}: ${why}`,
    );
  });
};

const sources = (): { file: string; text: string }[] =>
  ROOTS.flatMap(sourcesUnder).map((path) => ({
    file: relative(process.cwd(), path),
    text: readFileSync(path, "utf8"),
  }));

void test("server code builds PR keys and per-PR paths only through their owner", () => {
  const violations = sources().flatMap(({ file, text }) => keyViolations(file, text));
  assert.deepEqual(violations, []);
});

void test("every exempt expression is still there, as many times as listed", () => {
  const byFile = new Map(sources().map(({ file, text }) => [file, text]));
  const wrong = EXEMPT.filter(
    (entry) => occurrences(byFile.get(entry.file) ?? "", entry.expr) !== entry.count,
  ).map((entry) => `${entry.file}: ${entry.expr}`);
  assert.deepEqual(wrong, []);
});

void test("the scan catches each copy of a key format, whatever its names", () => {
  const caught = (line: string, file = "x.ts"): number => keyViolations(file, line).length;
  assert.equal(caught("const key = `${ref.owner}/${ref.repo}#${ref.number}`;"), 1);
  assert.equal(caught("const key = `${session.repo}#${session.pr.number}`.toLowerCase();"), 1);
  assert.equal(caught("const k = (slug, n) => `${slug}#${n}`;"), 1);
  assert.equal(caught('const k = (slug, number) => slug + "#" + number;'), 1);
  assert.equal(caught("const k = (a, b) => a + '__' + b;"), 1);
  assert.equal(caught("const k = (a, b) => a + `#${b}`;"), 1);
  assert.equal(caught("const k = (a, b) => `${a}#` + b;"), 1);
  assert.equal(caught('const k = [owner, repo, n].join("__");'), 1);
  assert.equal(caught('const [slug, n] = key.split("#");'), 1);
  assert.equal(caught("join(dir, `${owner}__${repo}__${number}.json`);"), 1);
  assert.equal(caught('`${key.replace("/", "__").replace("#", "__")}.viewed.json`'), 1);
  assert.equal(caught("const match = /^([^/]+)\\/([^#]+)#(\\d+)$/.exec(key);"), 1);
  assert.equal(caught("const SESSION = /^[\\w.-]+__[\\w.-]+__\\d+\\.json$/;"), 1);
  // An exempt expression is exempt; a second key expression on its line is not.
  const display = EXEMPT[0]!;
  assert.equal(caught(`  throw new Error(${display.expr});`, display.file), 0);
  assert.equal(
    caught(`  m.set(\`\${o}/\${r}#\${n}\`, 1); throw new Error(${display.expr});`, display.file),
    1,
  );
  // The same expression in another file is not exempt.
  assert.equal(caught(`  throw new Error(${display.expr});`, "src/other.ts"), 1);
  // Not keys: a bare display number, a hex colour.
  assert.equal(caught("throw new Error(`pull request #${number} has no commits`);"), 0);
  assert.equal(caught("const rgb = `#${byteHex(r)}${byteHex(g)}${byteHex(b)}`;"), 0);
});
