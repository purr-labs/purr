// The client's scope census, by source: the global entry points (the global repository and
// profile routes, the global read scope, the legacy asset proxy) appear only on the surfaces
// that read for no one PR, and image raw URLs are built only by the builders that carry the
// content's incarnation. What each query definition actually requests, under a PR's scope and
// under the global one, is checked against the policy table (queries/policyMatrix.test.tsx).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const webSrcDir = dirname(fileURLToPath(import.meta.url));

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });

/** Production source files, relative to web/src: no tests, no test fixtures. */
const productionFiles = (): string[] =>
  walk(webSrcDir)
    .map((file) => relative(webSrcDir, file))
    .filter((file) => /\.(ts|tsx)$/.test(file))
    .filter((file) => !/\.test\.tsx?$/.test(file) && !file.startsWith("test/"))
    .toSorted();

/** The file's code with comments blanked, so a comment naming a route is not a use. */
const code = (file: string): string =>
  readFileSync(join(webSrcDir, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

interface Rule {
  readonly pattern: RegExp;
  /** File → why it may use the entry point. */
  readonly allowed: Readonly<Record<string, string>>;
}

const GLOBAL_SURFACE = "a global surface: it reads for no one PR";

const RULES: Readonly<Record<string, Rule>> = {
  "the global repository route": {
    pattern: /\/api\/repos\b/,
    allowed: { "lib/prRef.ts": "repoReadPath's global branch, the global scope's one builder" },
  },
  "the global profile route": {
    pattern: /\/api\/user\//,
    allowed: { "queries/userProfile.ts": "userProfileQuery's global branch" },
  },
  "the legacy asset proxy": {
    pattern: /\/api\/asset-proxy|\bassetProxyEntry\b/,
    allowed: {},
  },
  "the unscoped repository path builder": {
    pattern: /\brepoApiPath\b/,
    allowed: {},
  },
  "the global read scope": {
    pattern: /\bGLOBAL_READ_SCOPE\b/,
    allowed: {
      "lib/prRef.ts": "its definition",
      "lib/readScope.tsx":
        "no provider and no PR routed; a commit tab saved before tabs carried a scope",
      "components/Landing.tsx": GLOBAL_SURFACE,
      "components/PrBrowser.tsx": GLOBAL_SURFACE,
      "components/SettingsIdentities.tsx": GLOBAL_SURFACE,
      "components/InboxPanel.tsx": "a thread's reply with no PR routed",
      "components/PrRevisionProvider.tsx": "no PR routed",
      "actions.ts": "a commit opened with no PR and no commit tab behind it",
      "queries/userProfile.ts": "the disabled placeholder's key",
    },
  },
  "a global scope literal": {
    pattern: /kind: "global"/,
    allowed: {
      "lib/prRef.ts": "GLOBAL_READ_SCOPE's definition",
      "lib/finderScope.ts": "the finder's own scope type, not a read scope",
      "lib/fuzzy.ts": "the finder's own scope type, not a read scope",
    },
  },
  "a raw image route": {
    pattern: /\/raw[?"'`]/,
    allowed: { "queries/raw.ts": "rawUrl and repoRawUrl, which carry the content's incarnation" },
  },
};

it("global entry points appear only on global surfaces and in the builders' global branches", () => {
  const files = productionFiles();
  const sources = new Map(files.map((file) => [file, code(file)]));
  for (const [name, rule] of Object.entries(RULES)) {
    const users = files.filter((file) => rule.pattern.test(sources.get(file) ?? ""));
    expect(users, `${name} outside its allowlist`).toEqual(
      users.filter((file) => file in rule.allowed),
    );
    // A stale allowance would let a later use in that file pass unseen.
    expect(Object.keys(rule.allowed).toSorted(), `${name}: allowed but unused`).toEqual(users);
  }
});
