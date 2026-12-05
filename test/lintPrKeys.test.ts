// The server's GitHub PR key formats (`owner/repo#n`, `owner__repo__n`) have one owner,
// src/providers/github/prKeys.ts, and per-PR paths are built by src/prFiles.ts. This scan keeps
// copies out of the rest of src/: a template that builds either format (as a map key, a file
// name or a compared value), a hand-written parse of one, or a copy of the stem's file pattern.
// A display string (an error or log message naming a PR for a person) is not a key; each one
// is listed below with the line text that makes it one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const SRC = resolve("src");
const OWNER_DIR = join(SRC, "providers", "github");

const FORBIDDEN: readonly { pattern: RegExp; why: string }[] = [
  {
    // `${repo}#${number}`, `${owner}/${repo}#${ref.number}`, `${x}#${row.stack.number}`
    pattern: /\}#\$\{[^}]*\b(?:number|num|pr|\w+Number)\b/,
    why: "an owner/repo#n key: build it with prKeys.legacyKey or legacyKeyAsGiven",
  },
  {
    // `${owner}__${repo}__${number}`, `${slug.replace("/", "__")}__${pr}`
    pattern: /\}__\$\{/,
    why: "an owner__repo__n stem: build it with prKeys.storageStem or a prFiles path",
  },
  {
    pattern: /replace\(\s*["'`][/#]["'`]\s*,\s*["'`]__["'`]\s*\)/,
    why: "a stem rewritten from a key: build it with prKeys.storageStem or a prFiles path",
  },
  {
    pattern: /#\(\\d\+\)|__\\d\+/,
    why: "a hand-written key or stem pattern: use prKeys (refFromLegacyKey, refFromStem) or prFiles",
  },
];

/** Display strings: they name a PR for a person and are never compared or stored as keys. */
const DISPLAY: readonly { file: string; text: string }[] = [
  { file: "src/github.ts", text: "throw new Error(`Pull request ${repo}#${number} not found`)" },
  {
    file: "src/github.ts",
    text: "throw new Error(`Pull request status ${repo}#${number} not found`)",
  },
  { file: "src/github.ts", text: "`could not resolve to a PullRequest: ${owner}/${name}#${num}`" },
  { file: "src/review.ts", text: "purr: loading remaining per-commit checks failed for" },
  { file: "src/review.ts", text: "purr: loading remaining PR commits failed for" },
  { file: "src/review.ts", text: "could not carry the saved review body onto the existing" },
  { file: "src/review.ts", text: "local drafts to a GitHub pending review (" },
  { file: "src/review.ts", text: "could not migrate local drafts for" },
  { file: "src/server.ts", text: "`purr — ${terminalSafe(session.repo)}#${session.pr.number}: " },
];

const sourcesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path === OWNER_DIR ? [] : sourcesUnder(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });

const isDisplay = (file: string, line: string): boolean =>
  DISPLAY.some((entry) => entry.file === file && line.includes(entry.text));

/** Every forbidden use in `text`, as `file:line: why`. */
const keyViolations = (file: string, text: string): string[] =>
  text
    .split("\n")
    .flatMap((line, index) =>
      isDisplay(file, line)
        ? []
        : FORBIDDEN.filter(({ pattern }) => pattern.test(line)).map(
            ({ why }) => `${file}:${index + 1}: ${why}`,
          ),
    );

const sources = (): { file: string; text: string }[] =>
  sourcesUnder(SRC).map((path) => ({
    file: relative(process.cwd(), path),
    text: readFileSync(path, "utf8"),
  }));

void test("src/ builds PR keys and per-PR paths only through their owner", () => {
  const violations = sources().flatMap(({ file, text }) => keyViolations(file, text));
  assert.deepEqual(violations, []);
});

void test("every display string the scan allows is still there", () => {
  const all = sources();
  const stale = DISPLAY.filter(
    (entry) => !all.some(({ file, text }) => file === entry.file && text.includes(entry.text)),
  );
  assert.deepEqual(stale, []);
});

void test("the scan catches each copy of a key format", () => {
  const caught = (line: string): number => keyViolations("x.ts", line).length;
  assert.equal(caught("const key = `${ref.owner}/${ref.repo}#${ref.number}`;"), 1);
  assert.equal(caught("const key = `${session.repo}#${session.pr.number}`.toLowerCase();"), 1);
  assert.equal(caught("withLock(`${repo}#${number}`, account, run);"), 1);
  assert.equal(caught("const k = `${row.owner}/${row.repo}#${row.stack.number}:${head}`;"), 1);
  assert.equal(caught("join(dir, `${owner}__${repo}__${number}.json`);"), 1);
  assert.equal(caught('`${slug.toLowerCase().replace("/", "__")}__${pr}`'), 2);
  assert.equal(caught('`${key.replace("/", "__").replace("#", "__")}.viewed.json`'), 1);
  assert.equal(caught("const match = /^([^/]+)\\/([^#]+)#(\\d+)$/.exec(key);"), 1);
  assert.equal(caught("const SESSION = /^[\\w.-]+__[\\w.-]+__\\d+\\.json$/;"), 1);
  // Not PR keys: a commit-scoped fingerprint, a position, a bare display number.
  assert.equal(caught("const key = `${commitKey}#${fingerprint}`;"), 0);
  assert.equal(caught("const appKey = `${scopeKey}#${app.line}:${app.col}`;"), 0);
  assert.equal(caught("throw new Error(`pull request #${number} has no commits`);"), 0);
  assert.equal(keyViolations("src/github.ts", `  ${DISPLAY[0]!.text};`).length, 0);
});
