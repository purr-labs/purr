// A tripwire for accidental copies of the server's GitHub PR key formats (`owner/repo#n`,
// `owner__repo__n`), whose one owner is src/providers/github/prKeys.ts. It scans the server's
// code (src/ and the shared packages/ it runs), each file as whitespace-normalized text so a
// form split across lines is seen too, for:
// - a template, a concatenation, a `.concat`, a join or a replace that puts values together
//   with `#` or `__`, and a hand-written pattern of either format;
// - a storage stem (`storageStem*`) or a `.viewer.` file name used outside src/prFiles.ts, which
//   names per-PR files from the stem.
//
// What it does not catch: per-PR file names derived from another per-PR file's name (swapping
// one suffix for another, as the owed-Viewed sweep's siblings do inside prFiles.ts), and any
// deliberate obfuscation. A text scan cannot prove a copy is absent. What proves that no key
// or path value changes is the golden tests (prKeysGolden.test.ts, prKeys.test.ts). Reading a
// string (splitting a URL at its fragment, say) is not producing a key and is not flagged.
//
// An expression of a flagged form that is not a PR key (an error message naming a PR for a
// person, a key of another kind, the parser of what a person types) is listed below, exactly,
// with how many times its file holds it. Only that expression is exempt: the rest of the file
// is still scanned, and a listed expression that appears more or fewer times fails.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const ROOTS = [resolve("src"), resolve("packages")];
const OWNER = resolve("src", "providers", "github", "prKeys.ts");
const PR_FILES = "src/prFiles.ts";

const Q = "[\"'`]";
const SEP = "(?:#|__)";

const RULES: readonly { pattern: RegExp; why: string; exceptIn?: string }[] = [
  {
    pattern: new RegExp(String.raw`\}${SEP}\$\{`, "g"),
    why: "a template joining values with # or __: build PR keys with prKeys",
  },
  {
    pattern: new RegExp(
      String.raw`${Q}${SEP}${Q}\s*\+|\+\s*${Q}${SEP}${Q}|\+\s*\x60${SEP}\$\{|\}${SEP}\x60\s*\+`,
      "g",
    ),
    why: "a concatenation joining values with # or __: build PR keys with prKeys",
  },
  {
    pattern: new RegExp(String.raw`\.concat\([^()]*${Q}${SEP}${Q}`, "g"),
    why: "a .concat with # or __: build PR keys with prKeys",
  },
  {
    pattern: new RegExp(
      String.raw`\.join\(\s*${Q}${SEP}${Q}\s*,?\s*\)|\[[^\[\]]*${Q}${SEP}${Q}[^\[\]]*\]\s*\.join\(`,
      "g",
    ),
    why: "a join with # or __: build PR keys with prKeys",
  },
  {
    pattern: new RegExp(String.raw`replace(?:All)?\([^()]*,\s*${Q}__${Q}\s*\)`, "g"),
    why: "a replace producing __: build storage stems with prKeys",
  },
  {
    pattern: /#\(\\d|__\(?\\d/g,
    why: "a hand-written key or stem pattern: use prKeys or prFiles",
  },
  {
    pattern: /\bstorageStem\w*/g,
    why: "a storage stem used outside prFiles.ts: name per-PR files in prFiles",
    exceptIn: PR_FILES,
  },
  {
    pattern: new RegExp(String.raw`\.viewer\.(?:\$\{|${Q})`, "g"),
    why: "a viewer session file named outside prFiles.ts: use prFiles",
    exceptIn: PR_FILES,
  },
];

const EXEMPT: readonly { file: string; expr: string; count: number; why: string }[] = [
  {
    file: "src/artifacts/identity.ts",
    expr: "`${listKey}#${page}`",
    count: 1,
    why: "artifact list page key, not a PR key",
  },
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
    file: "src/providers/localLocator.ts",
    expr: "`${provider}:${LOCAL_FIELD}:${name}#${number}`",
    count: 1,
    why: "a local provider's change locator, whose one owner is localLocator.ts, not a PR key",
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

/** Whether the scan reads the file at `path`: server code, except the key owner itself. */
const isScanned = (path: string): boolean =>
  /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) && !path.endsWith(".d.ts") && path !== OWNER;

const sourcesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" || entry.name === "dist" ? [] : sourcesUnder(path);
    }
    return isScanned(path) ? [path] : [];
  });

/** Every whitespace run as one space. */
const normalize = (text: string): string => text.replace(/\s+/g, " ");

const occurrences = (text: string, expr: string): number =>
  normalize(text).split(normalize(expr)).length - 1;

/**
 * Every flagged form in `text`, as `file:line: why`. The file is scanned whitespace-normalized,
 * with its exempt expressions cut out; `line` is where the form starts.
 */
const keyViolations = (file: string, text: string): string[] => {
  // Normalize, keeping each normalized character's original line.
  let flat = "";
  const lineAt: number[] = [];
  let line = 1;
  let inSpace = false;
  for (const char of text) {
    if (/\s/.test(char)) {
      if (!inSpace) {
        flat += " ";
        lineAt.push(line);
      }
      inSpace = true;
      if (char === "\n") line += 1;
      continue;
    }
    inSpace = false;
    flat += char;
    lineAt.push(line);
  }
  // Cut each exempt expression out, keeping positions: blank it with spaces.
  for (const { expr } of EXEMPT.filter((entry) => entry.file === file)) {
    const target = normalize(expr);
    let at = flat.indexOf(target);
    while (at !== -1) {
      flat = flat.slice(0, at) + " ".repeat(target.length) + flat.slice(at + target.length);
      at = flat.indexOf(target, at + target.length);
    }
  }
  return RULES.filter((rule) => rule.exceptIn !== file).flatMap(({ pattern, why }) =>
    [...flat.matchAll(pattern)].map((match) => `${file}:${lineAt[match.index] ?? 0}: ${why}`),
  );
};

const sources = (): { file: string; text: string }[] =>
  ROOTS.flatMap(sourcesUnder).map((path) => ({
    file: relative(process.cwd(), path).split(sep).join("/"),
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

/** How many forms the scan flags in `code`, as if it were `file`. */
const caught = (code: string, file = "src/x.ts"): number => keyViolations(file, code).length;

void test("each rule flags its common accidental forms", () => {
  // Templates and concatenations, whatever the names.
  assert.equal(caught("const key = `${ref.owner}/${ref.repo}#${ref.number}`;"), 1);
  assert.equal(caught("const k = (slug, n) => `${slug}#${n}`;"), 1);
  assert.equal(caught("join(dir, `${owner}__${repo}__${number}.json`);"), 2);
  assert.equal(caught('const k = (slug, number) => slug + "#" + number;'), 1);
  assert.equal(caught("const k = (a, b) => a + '__' + b;"), 1);
  assert.equal(caught("const k = (a, b) => a + `#${b}`;"), 1);
  assert.equal(caught("const k = (a, b) => `${a}#` + b;"), 1);
  assert.equal(caught('const k = (slug, n) =>\n  slug +\n  "#" +\n  n;'), 1);
  // .concat, joins (one line or several), a replace producing __.
  assert.equal(caught('const k = slug.concat("#", String(n));'), 1);
  assert.equal(caught('const k = "".concat(owner, "__", repo);'), 1);
  assert.equal(caught('const k = [owner, repo, n].join("__");'), 1);
  assert.equal(caught('const k = [owner, repo].join(\n  "#",\n);'), 1);
  assert.equal(caught('const k = [\n  slug,\n  "#",\n  n,\n].join("");'), 1);
  assert.equal(caught('`${key.replace("/", "__").replace("#", "__")}.viewed.json`'), 2);
  // Hand-written patterns.
  assert.equal(caught("const match = /^([^/]+)\\/([^#]+)#(\\d+)$/.exec(key);"), 1);
  assert.equal(caught("const SESSION = /^[\\w.-]+__[\\w.-]+__\\d+\\.json$/;"), 1);
  // A storage stem outside prFiles.ts, however the path around it is spelled; inside, it is the owner.
  assert.equal(caught('const f = join(dir, storageStem(ref) + ".json");'), 1);
  assert.equal(caught("const stem = storageStem(ref);\nconst f = join(dir, `${stem}.json`);"), 1);
  assert.equal(caught('const f = storageStemOfSlug(slug, n).concat(".json");'), 1);
  assert.equal(caught("const f = `${storageStemOfKey(refKey(ref))}${VIEWED_SUFFIX}`;"), 1);
  assert.equal(
    caught('import { storageStemAsGiven as s } from "./providers/github/prKeys.ts";'),
    1,
  );
  assert.equal(
    caught("const f = `${prefix}${id}.json`; const p = `${stem}.viewer.${id}.json`;"),
    1,
  );
  assert.equal(caught('const p = stem + ".viewer." + id;'), 1);
  assert.equal(caught("/** `<owner>__<repo>__<n>.viewer.<id>.json` */"), 0);
  assert.equal(caught('const f = join(dir, storageStem(ref) + ".json");', PR_FILES), 0);
});

void test("the GitHub provider's other modules are scanned; only prKeys.ts is the owner", () => {
  assert.equal(isScanned(OWNER), false);
  assert.equal(isScanned(resolve("src", "providers", "github", "sessionFiles.ts")), true);
});

void test("an exemption covers its exact expression only", () => {
  const display = EXEMPT[0]!;
  assert.equal(caught(`  throw new Error(${display.expr});`, display.file), 0);
  assert.equal(
    caught(`  m.set(\`\${o}/\${r}#\${n}\`, 1); throw new Error(${display.expr});`, display.file),
    1,
  );
  assert.equal(caught(`  throw new Error(${display.expr});`, "src/other.ts"), 1);
});

void test("reading strings and other uses of # are not flagged", () => {
  assert.equal(caught('const page = url.split("#")[0];'), 0);
  assert.equal(caught('const clean = href.replace("#", "");'), 0);
  assert.equal(caught("throw new Error(`pull request #${number} has no commits`);"), 0);
  assert.equal(caught("const rgb = `#${byteHex(r)}${byteHex(g)}${byteHex(b)}`;"), 0);
  assert.equal(caught("const label = `${title} (#${number})`;"), 0);
});
