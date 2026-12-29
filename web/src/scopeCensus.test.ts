// The client's scope census, by source: the global entry points (the global repository and
// profile routes, the global read scope, the legacy asset proxy, the account-free image judge)
// appear only on the surfaces that read for no one PR, image raw URLs are built only by the
// builders that carry the content's incarnation, and every surface that renders content
// Markdown has its images judged by the server. What each query definition actually requests, under a PR's scope and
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
  "a server's own route": {
    pattern: /\/api\/hosts\/\$/,
    allowed: {
      "lib/prRef.ts": "globalReadPath, the global scope's one builder",
      "queries/auth.ts": "authPath: a server's sign-in and accounts",
      "queries/hosts.ts": "the server's own snapshot",
    },
  },
  "the global scope's path builder": {
    pattern: /\bglobalReadPath\b/,
    allowed: {
      "lib/prRef.ts": "its definition, and repoReadPath's global branch",
      "queries/userProfile.ts": "userProfileQuery's global branch",
      "components/SettingsStorage.tsx": "a clone in storage, on the server its row names",
    },
  },
  "a route that names no server": {
    pattern: /\/api\/(?:repos|user|auth|boot)\b/,
    allowed: {},
  },
  "the legacy asset proxy": {
    pattern: /\/api\/asset-proxy|\bassetEntry\b/,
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
      "components/InboxPanel.tsx": "a thread's reply with no PR routed",
      "components/PrRevisionProvider.tsx": "no PR routed",
      "actions.ts": "a commit opened with no PR and no commit tab behind it",
      "queries/userProfile.ts": "the disabled placeholder's key",
    },
  },
  "a global scope literal": {
    pattern: /kind: "global"/,
    allowed: {
      "lib/prRef.ts": "GLOBAL_READ_SCOPE's and hostReadScope's definitions",
      "lib/finderScope.ts": "the finder's own scope type, not a read scope",
      "lib/fuzzy.ts": "the finder's own scope type, not a read scope",
    },
  },
  "the account-free image judge": {
    pattern: /\/api\/asset-urls\b|\bGLOBAL_ASSET_URLS_ROUTE\b/,
    allowed: {
      "queries/assetUrls.ts": "globalAssetUrlsQuery, the judge for no change",
      "api.ts": "names no account on it",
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

/** Where content Markdown is rendered into HTML, and why each may. */
const MARKDOWN_RENDERERS: Readonly<Record<string, string>> = {
  "markdown.ts": "the renderer itself",
  "lib/markdownDiff.ts": "builds the rendered diff from the renderer, for its callers",
  "navReady.ts": "the rendered diff's rows for navigation, never shown",
  "components/ChecksIndicator.tsx": "a check run's summary, on a PR and in browse",
  "components/DiscussionPreview.tsx": "a found comment or draft, without its images",
  "components/MarkdownEditor.tsx": "a comment's preview",
  "components/SuggestionDiff.tsx": "a suggestion's prose",
  "components/RenderedMarkdown.tsx": "a comment's body",
  "components/MarkdownDiffView.tsx": "a Markdown file's rendered diff",
};

const RENDERS_MARKDOWN =
  /\b(?:markdown|markdownBlock|buildMarkdownDiff|createMarkdownFileRenderer|markdownFile)\(/g;

/** The files that show what they render, so must have its images judged. */
const SHOWN = /^components\//;
/** Shows no image at all: its resolver gives none an address, so there is nothing to judge. */
const IMAGELESS = "components/DiscussionPreview.tsx";

it("every surface that renders content Markdown has its images judged by the server", () => {
  const files = productionFiles();
  const users = files.filter(
    (file) =>
      // `search` starts from the first character each time; `test` would not.
      code(file).search(RENDERS_MARKDOWN) !== -1,
  );
  expect(users, "a content Markdown renderer outside its allowlist").toEqual(
    users.filter((file) => file in MARKDOWN_RENDERERS),
  );
  expect(Object.keys(MARKDOWN_RENDERERS).toSorted(), "allowed but unused").toEqual(users);
  // The block-less `markdown()` names footnote ids by the source, so two equal
  // blocks on one page would share ids: shown content goes through `markdownBlock`.
  expect(
    files.filter((file) => file !== "markdown.ts" && /\bmarkdown\(/.test(code(file))),
    "a shown surface renders through the block-less markdown()",
  ).toEqual([]);
  // Its only render: another could give images an address.
  expect(code(IMAGELESS).match(RENDERS_MARKDOWN)).toEqual(["markdownBlock("]);
  expect(code(IMAGELESS)).toMatch(/markdownBlock\(text, docId, undefined, noAddress\)/);
  expect(code(IMAGELESS)).toMatch(/const noAddress = \(\): null => null;/);
  for (const file of users.filter((user) => SHOWN.test(user) && user !== IMAGELESS)) {
    expect(code(file), `${file} renders Markdown without judging its images`).toMatch(
      /\buseMintedRender\(/,
    );
  }
});
