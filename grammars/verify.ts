// Verification and sanity capture runner for built @purr-labs/purr-grammars outputs.
// Usage: bun grammars/verify.ts [outDir]
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  LANGUAGE_VERSION,
  Language,
  MIN_COMPATIBLE_VERSION,
  type Node as SyntaxNode,
  Parser,
  Query,
  type Range,
} from "web-tree-sitter";

const HERE = import.meta.dirname;
const SOURCE_MANIFEST_PATH = join(HERE, "manifest.json");
const DEFAULT_OUT_DIR = join(HERE, "dist");

export interface QueryReplacement {
  from: string;
  to: string;
  reason: string;
}

export interface QueryRef {
  source: string;
  repo: string;
  commit: string;
  refDescription: string;
  path: string;
  license: string;
  licenseFile: string;
  bundledLicensePath: string;
  replacements?: QueryReplacement[];
}

export interface OutputFileMeta {
  path: string;
  sha256: string;
  bytes: number;
}

export interface GrammarOutputs {
  wasm: OutputFileMeta;
  highlights: OutputFileMeta;
  injections: OutputFileMeta | null;
}

export interface GrammarEntry {
  id: string;
  purrNames: string[];
  repo: string;
  commit: string;
  pinnedRef: string;
  subdir: string | null;
  generate: boolean;
  abiVersion: number;
  license: string;
  licenseFile: string;
  bundledLicensePath: string;
  highlights: QueryRef[];
  injections: QueryRef[];
  notes: string;
  outputs?: GrammarOutputs;
}

export interface SourceRepoEntry {
  id: string;
  repo: string;
  commit: string;
  license: string;
  licenseFile: string;
  bundledLicensePath: string;
  licenseSha256?: string;
}

export interface Manifest {
  schemaVersion: number;
  package: string;
  description: string;
  runtime: {
    package: string;
    version: string;
    languageVersion: number;
    minCompatibleVersion: number;
  };
  toolchain: {
    dockerBaseImage: string;
    treeSitterCli: { version: string; url: string; sha256: string; license: string };
    wasiSdk: { version: string; url: string; sha256: string; license: string };
    binaryen: { version: string; url: string; sha256: string; license: string };
  };
  sources: SourceRepoEntry[];
  grammars: Record<string, GrammarEntry>;
}

/**
 * Predicates evaluated natively by web-tree-sitter 0.27.1.
 * Any other predicate in a highlight or injection query is rejected at build
 * and verification time so patterns cannot silently match unconditionally.
 */
export const SUPPORTED_PREDICATE_OPERATORS = new Set<string>([
  "eq?",
  "not-eq?",
  "any-eq?",
  "any-not-eq?",
  "match?",
  "not-match?",
  "any-match?",
  "any-not-match?",
  "any-of?",
  "not-any-of?",
  "set!",
]);

export const sha256Hex = (buf: Uint8Array | string): string =>
  createHash("sha256").update(buf).digest("hex");

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const assertManifest: (v: unknown) => asserts v is Manifest = (v: unknown) => {
  if (!isRecord(v) || !isRecord(v.grammars) || !Array.isArray(v.sources)) {
    throw new Error("Invalid manifest.json structure");
  }
};

export const parseManifestJson = (raw: string): Manifest => {
  const parsed: unknown = JSON.parse(raw);
  assertManifest(parsed);
  return parsed;
};

export interface PackageJsonMeta {
  name: string;
  version: string;
  files: string[];
}

const assertPackageJson: (v: unknown) => asserts v is PackageJsonMeta = (v: unknown) => {
  if (
    !isRecord(v) ||
    typeof v.name !== "string" ||
    typeof v.version !== "string" ||
    !Array.isArray(v.files)
  ) {
    throw new Error("Invalid package.json structure");
  }
};

export const parsePackageJson = (raw: string): PackageJsonMeta => {
  const parsed: unknown = JSON.parse(raw);
  assertPackageJson(parsed);
  return parsed;
};

/**
 * Recursively enumerates all regular files under `rootDir` as sorted POSIX
 * relative paths. Rejects symlinks or special filesystem entries.
 */
export const listRelativeFiles = (rootDir: string): string[] => {
  const results: string[] = [];
  const walk = (currentDir: string, prefix: string): void => {
    const entries = readdirSync(currentDir, { withFileTypes: true }).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, relPath);
      } else if (entry.isFile()) {
        results.push(relPath);
      } else {
        throw new Error(`Unexpected non-file/non-directory entry in output: ${relPath}`);
      }
    }
  };
  walk(rootDir, "");
  return results.toSorted();
};

/**
 * Computes the exact set of expected relative file paths in an output directory.
 */
export const computeExpectedOutputFiles = (
  manifest: Manifest,
  only: Set<string> | null = null,
): Set<string> => {
  const expected = new Set<string>();
  const entries = Object.values(manifest.grammars).filter((g) => !only || only.has(g.id));

  for (const g of entries) {
    expected.add(`${g.id}/${g.id}.wasm`);
    expected.add(`${g.id}/highlights.scm`);
    if (g.injections.length > 0) {
      expected.add(`${g.id}/injections.scm`);
    }
    expected.add(g.bundledLicensePath);
    for (const q of [...g.highlights, ...g.injections]) {
      expected.add(q.bundledLicensePath);
    }
  }

  if (!only) {
    for (const src of manifest.sources) {
      expected.add(src.bundledLicensePath);
    }
  }
  expected.add("manifest.json");
  expected.add("build-inputs.json");
  expected.add("package.json");
  expected.add("SHA256SUMS");

  return expected;
};

/**
 * Runs `npm pack --dry-run --json --ignore-scripts` on `outDir` and returns
 * the sorted list of relative file paths that npm would pack.
 */
export const listNpmPackedFiles = (outDir: string): string[] => {
  const packProc = Bun.spawnSync(
    ["npm", "pack", "--dry-run", "--json", "--ignore-scripts", outDir],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (packProc.exitCode !== 0) {
    throw new Error(
      `npm pack --dry-run failed for ${outDir}: ${packProc.stderr.toString().trim()}`,
    );
  }
  const packJson: unknown = JSON.parse(packProc.stdout.toString("utf8"));
  if (
    !Array.isArray(packJson) ||
    packJson.length === 0 ||
    !isRecord(packJson[0]) ||
    !Array.isArray(packJson[0].files)
  ) {
    throw new Error("Unexpected npm pack --dry-run --json output structure");
  }
  const packedPaths: string[] = [];
  for (const f of packJson[0].files) {
    if (!isRecord(f) || typeof f.path !== "string") {
      throw new Error("Invalid file entry in npm pack --dry-run --json output");
    }
    packedPaths.push(f.path);
  }
  return packedPaths.toSorted();
};

let parserInitialized = false;
export const initParser = async (): Promise<void> => {
  if (!parserInitialized) {
    await Parser.init();
    parserInitialized = true;
  }
};

export interface ExtractedPredicateCall {
  operator: string;
  args: string[];
}

/**
 * Extracts all `(#operator arg1 arg2 ...)` predicate/directive calls from a
 * tree-sitter `.scm` query string, ignoring `;` line comments and string literals.
 */
export const extractPredicateCalls = (querySource: string): ExtractedPredicateCall[] => {
  const tokens: string[] = [];
  let i = 0;
  const n = querySource.length;

  while (i < n) {
    const ch = querySource[i]!;
    if (ch === ";") {
      while (i < n && querySource[i] !== "\n") i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "[" || ch === "]") {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === '"') {
      let str = '"';
      i++;
      while (i < n) {
        const c = querySource[i]!;
        str += c;
        i++;
        if (c === "\\" && i < n) {
          str += querySource[i]!;
          i++;
          continue;
        }
        if (c === '"') break;
      }
      tokens.push(str);
      continue;
    }
    let atom = "";
    while (i < n) {
      const c = querySource[i]!;
      if (
        /\s/.test(c) ||
        c === "(" ||
        c === ")" ||
        c === "[" ||
        c === "]" ||
        c === ";" ||
        c === '"'
      ) {
        break;
      }
      atom += c;
      i++;
    }
    if (atom.length > 0) {
      tokens.push(atom);
    }
  }

  const calls: ExtractedPredicateCall[] = [];
  for (let t = 0; t < tokens.length - 1; t++) {
    if (tokens[t] === "(" && tokens[t + 1]?.startsWith("#")) {
      const operator = tokens[t + 1]!.slice(1);
      const args: string[] = [];
      let j = t + 2;
      let depth = 1;
      while (j < tokens.length && depth > 0) {
        const tok = tokens[j]!;
        if (tok === "(") {
          depth++;
        } else if (tok === ")") {
          depth--;
          if (depth === 0) break;
        } else if (depth === 1) {
          args.push(tok);
        }
        j++;
      }
      calls.push({ operator, args });
    }
  }

  return calls;
};

/**
 * Compiles `querySource` against `lang` in web-tree-sitter 0.27.1 and verifies
 * that every predicate/directive is supported and evaluated by web-tree-sitter 0.27.1.
 */
export const validateQueryAndPredicates = (
  lang: Language,
  querySource: string,
  label: string,
): Query => {
  const calls = extractPredicateCalls(querySource);
  for (const call of calls) {
    if (!SUPPORTED_PREDICATE_OPERATORS.has(call.operator)) {
      throw new Error(
        `Unsupported predicate #${call.operator} in ${label}: web-tree-sitter 0.27.1 does not evaluate #${call.operator} (allowed: ${Array.from(SUPPORTED_PREDICATE_OPERATORS).join(", ")})`,
      );
    }
    if (call.operator === "set!") {
      if (call.args.length < 1 || call.args.length > 2) {
        throw new Error(
          `Unsupported #set! directive in ${label}: expected 1 or 2 arguments, got ${call.args.length} (${call.args.join(" ")})`,
        );
      }
      for (const arg of call.args) {
        if (arg.startsWith("@")) {
          throw new Error(
            `Unsupported capture-scoped #set! directive in ${label}: argument "${arg}" must be a string literal or property name, not a capture`,
          );
        }
      }
    }
  }

  let query: Query;
  try {
    query = new Query(lang, querySource);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Query compilation failed for ${label}: ${msg}`, { cause: err });
  }

  for (let patternIndex = 0; patternIndex < query.predicates.length; patternIndex++) {
    const patternPreds = query.predicates[patternIndex] ?? [];
    for (const pred of patternPreds) {
      query.delete();
      throw new Error(
        `Unsupported predicate #${pred.operator} in ${label} (pattern ${patternIndex}): web-tree-sitter 0.27.1 does not evaluate #${pred.operator}`,
      );
    }
  }

  for (let patternIndex = 0; patternIndex < query.assertedProperties.length; patternIndex++) {
    const asserted = query.assertedProperties[patternIndex];
    if (asserted && Object.keys(asserted).length > 0) {
      query.delete();
      throw new Error(
        `Unsupported predicate #is? in ${label} (pattern ${patternIndex}): web-tree-sitter 0.27.1 does not evaluate #is? property assertions`,
      );
    }
  }

  for (let patternIndex = 0; patternIndex < query.refutedProperties.length; patternIndex++) {
    const refuted = query.refutedProperties[patternIndex];
    if (refuted && Object.keys(refuted).length > 0) {
      query.delete();
      throw new Error(
        `Unsupported predicate #is-not? in ${label} (pattern ${patternIndex}): web-tree-sitter 0.27.1 does not evaluate #is-not? property assertions`,
      );
    }
  }

  return query;
};

const CANONICAL_LANG: Record<string, string> = {
  typescript: "typescript",
  ts: "typescript",
  tsx: "tsx",
  javascript: "javascript",
  js: "javascript",
  jsx: "javascript",
  json: "json",
  css: "css",
  scss: "scss",
  html: "html",
  xml: "xml",
  markdown: "markdown",
  md: "markdown",
  markdown_inline: "markdown_inline",
  python: "python",
  py: "python",
  ruby: "ruby",
  rb: "ruby",
  go: "go",
  rust: "rust",
  rs: "rust",
  java: "java",
  kotlin: "kotlin",
  kt: "kotlin",
  c: "c",
  cpp: "cpp",
  h: "cpp",
  csharp: "csharp",
  cs: "csharp",
  swift: "swift",
  php: "php",
  php_only: "php_only",
  bash: "bash",
  sh: "bash",
  zsh: "bash",
  make: "make",
  makefile: "make",
  dockerfile: "dockerfile",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  ini: "ini",
  sql: "sql",
  graphql: "graphql",
};

interface LoadedLang {
  id: string;
  lang: Language;
  query: Query;
  injectionsQuery?: Query;
}

export interface CapturedToken {
  lang: string;
  capture: string;
  text: string;
}

export interface ParseAndCaptureResult {
  hostHasError: boolean;
  injectedHasError: boolean;
  hostCaptureCount: number;
  captures: CapturedToken[];
}

/**
 * Parses `code` with `langItem.lang`, collects all captures from `langItem.query`,
 * and executes one level of language injections from `langItem.injectionsQuery`.
 */
export const parseAndCollectCaptures = (
  parser: Parser,
  loadedLanguages: Map<string, LoadedLang>,
  code: string,
  langItem: LoadedLang,
): ParseAndCaptureResult => {
  parser.setLanguage(langItem.lang);
  const tree = parser.parse(code);
  if (!tree) {
    throw new Error(`Parser returned null tree for ${langItem.id}`);
  }

  const captures: CapturedToken[] = [];
  let hostHasError = tree.rootNode.hasError;
  let injectedHasError = false;
  let hostCaptureCount = 0;

  try {
    const hostCaptures = langItem.query.captures(tree.rootNode);
    hostCaptureCount = hostCaptures.length;
    for (const c of hostCaptures) {
      if (c.name === "none") continue;
      captures.push({ lang: langItem.id, capture: c.name, text: c.node.text });
    }

    if (langItem.injectionsQuery) {
      const matches = langItem.injectionsQuery.matches(tree.rootNode);
      const combinedByLang = new Map<string, Range[]>();
      const singleInjections: Array<{ lang: string; contentNode: SyntaxNode }> = [];

      for (const m of matches) {
        let rawLang = m.setProperties?.["injection.language"] ?? undefined;
        let contentNode: SyntaxNode | null = null;
        for (const c of m.captures) {
          if (c.name === "injection.language" && !rawLang) {
            rawLang = c.node.text;
          } else if (c.name === "injection.content") {
            contentNode = c.node;
          }
        }
        if (!rawLang || !contentNode) continue;
        if (contentNode.startIndex >= contentNode.endIndex) continue;

        const isCombined = Boolean(m.setProperties && "injection.combined" in m.setProperties);
        const range: Range = {
          startIndex: contentNode.startIndex,
          endIndex: contentNode.endIndex,
          startPosition: contentNode.startPosition,
          endPosition: contentNode.endPosition,
        };

        if (isCombined) {
          let list = combinedByLang.get(rawLang);
          if (!list) {
            list = [];
            combinedByLang.set(rawLang, list);
          }
          list.push(range);
        } else {
          singleInjections.push({ lang: rawLang, contentNode });
        }
      }

      for (const [rawLang, ranges] of combinedByLang) {
        const canonical = CANONICAL_LANG[rawLang.toLowerCase()] ?? rawLang.toLowerCase();
        const injectedLang = loadedLanguages.get(canonical);
        if (!injectedLang) continue;

        const sortedRanges = ranges.toSorted((a, b) => a.startIndex - b.startIndex);
        const validRanges: Range[] = [];
        let lastEnd = -1;
        for (const r of sortedRanges) {
          if (r.startIndex >= lastEnd && r.startIndex < r.endIndex) {
            validRanges.push(r);
            lastEnd = r.endIndex;
          }
        }
        if (validRanges.length === 0) continue;

        parser.setLanguage(injectedLang.lang);
        const injectedTree = parser.parse(code, undefined, { includedRanges: validRanges });
        if (injectedTree) {
          try {
            if (injectedTree.rootNode.hasError) {
              injectedHasError = true;
            }
            const injCaptures = injectedLang.query.captures(injectedTree.rootNode);
            for (const c of injCaptures) {
              if (c.name === "none") continue;
              captures.push({ lang: injectedLang.id, capture: c.name, text: c.node.text });
            }
          } finally {
            injectedTree.delete();
          }
        }
      }

      for (const { lang: rawLang, contentNode } of singleInjections) {
        const canonical = CANONICAL_LANG[rawLang.toLowerCase()] ?? rawLang.toLowerCase();
        const injectedLang = loadedLanguages.get(canonical);
        if (!injectedLang) continue;

        const range: Range = {
          startIndex: contentNode.startIndex,
          endIndex: contentNode.endIndex,
          startPosition: contentNode.startPosition,
          endPosition: contentNode.endPosition,
        };
        parser.setLanguage(injectedLang.lang);
        const injectedTree = parser.parse(code, undefined, { includedRanges: [range] });
        if (injectedTree) {
          try {
            if (injectedTree.rootNode.hasError) {
              injectedHasError = true;
            }
            const injCaptures = injectedLang.query.captures(injectedTree.rootNode);
            for (const c of injCaptures) {
              if (c.name === "none") continue;
              captures.push({ lang: injectedLang.id, capture: c.name, text: c.node.text });
            }
          } finally {
            injectedTree.delete();
          }
        }
      }
    }
  } finally {
    tree.delete();
  }

  return {
    hostHasError,
    injectedHasError,
    hostCaptureCount,
    captures,
  };
};

export const SNIPPETS: Record<string, string> = {
  typescript: `interface User { id: number; name: string; }
export function greet(u: User): string {
  const tpl = html\`<div class="badge">\${u.name}</div>\`;
  return tpl;
}
`,
  tsx: `interface Props { label: string; count: number; }
export const Counter = ({ label, count }: Props) => (
  <button className="btn" disabled={count > 10}>{label}: {count}</button>
);
`,
  javascript: `// JS with JSX and tagged template
const styles = css\`.btn { color: #ff0055; display: flex; }\`;
export function Button({ title }) {
  return <button className="btn" onClick={() => console.log("clicked")}>{title}</button>;
}
`,
  json: `{
  "name": "purr",
  "version": "0.2.0",
  "private": true,
  "count": 42
}
`,
  css: `@media (min-width: 768px) {
  .diff-row:hover {
    background-color: #1e293b;
    padding: 4px 8px;
  }
}
`,
  scss: `$primary: #3b82f6;
@mixin card($radius: 6px) {
  border-radius: $radius;
  color: $primary;
}
.panel { @include card(8px); }
`,
  html: `<!DOCTYPE html>
<html lang="en">
  <style>.hero { color: #10b981; }</style>
  <script>const ready = true; console.log(ready);</script>
  <div class="hero" data-id="1">Hello</div>
</html>
`,
  xml: `<?xml version="1.0" encoding="UTF-8"?>
<!-- Maven POM snippet -->
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <artifactId name="purr">purr-core</artifactId>
</project>
`,
  markdown: `# Release Notes

Use **bold**, *italic*, and \`inlineCode()\` or visit [Purr](https://example.com).

\`\`\`typescript
const x: number = 42;
\`\`\`

> Quoted note
- First item
`,
  markdown_inline: `Check **important** and *italic* with \`code\` at [docs](https://example.com).`,
  python: `@dataclass
class Reviewer:
    """PR reviewer model."""
    id: int = 1
    def approve(self, note: str) -> bool:
        return len(note) > 0
`,
  ruby: `# Gemfile / Ruby sample
class PullRequest
  attr_reader :number, :title
  def initialize(number, title: "Draft")
    @number = number
    @title = title
  end
end
`,
  go: `package main

import "fmt"

type Config struct { Port int }

func main() {
\tcfg := Config{Port: 8080}
\tfmt.Println("listening", cfg.Port)
}
`,
  rust: `#[derive(Debug, Clone)]
pub struct Commit<'a> {
    pub oid: &'a str,
    pub additions: u32,
}

pub fn is_empty(c: &Commit<'_>) -> bool {
    c.additions == 0
}
`,
  java: `package app.purr;

public class DiffSummary {
    private final int files;
    public DiffSummary(int files) {
        this.files = files;
    }
    @Override
    public String toString() { return "files=" + files; }
}
`,
  kotlin: `package app.purr

data class ReviewComment(val id: Long, val body: String)

fun formatComment(c: ReviewComment): String {
    if (c.body.isEmpty()) throw IllegalArgumentException("empty")
    return "#\${c.id}: \${c.body}"
}
`,
  c: `#include <stdint.h>
#define MAX_LINES 1024

struct Span {
    uint32_t start;
    uint32_t end;
};

int span_len(const struct Span *s) {
    return (int)(s->end - s->start);
}
`,
  cpp: `#pragma once
#include <vector>
#include <string>

namespace purr {
template <typename T>
class Cache {
public:
    explicit Cache(size_t cap) : capacity_(cap) {}
private:
    size_t capacity_ = 0;
};
}
`,
  csharp: `using System;
namespace Purr.Review {
    public record PullRequest(int Number, string Title) {
        public bool IsDraft => Title.StartsWith("WIP");
    }
}
`,
  swift: `import Foundation

struct PullRequest: Codable {
    let number: Int
    var title: String
    func summary() -> String {
        return "PR #\\(number): \\(title)"
    }
}
`,
  php: `<div class="profile">
  <?php
  namespace App\\View;
  $name = "Purr";
  echo htmlspecialchars($name);
  ?>
</div>
`,
  php_only: `namespace App\\Service;

final class DiffService {
    public function countLines(string $patch): int {
        return substr_count($patch, "\\n");
    }
}
`,
  bash: `#!/usr/bin/env bash
# .env & shell config
export DATABASE_URL="postgres://localhost:5432/purr"
run_check() {
  if [ -n "$DATABASE_URL" ]; then
    echo "ready" 2>&1
  fi
}
`,
  make: `# Project Makefile
CC := clang
CFLAGS := -O2 -Wall

.PHONY: all clean
all: build

build: src/main.c
\t$(CC) $(CFLAGS) -o app src/main.c
`,
  dockerfile: `# Production image
FROM ubuntu:24.04 AS base
ENV NODE_ENV="production"
WORKDIR /app
COPY --from=base /usr/local/bin/purr /usr/local/bin/purr
EXPOSE 3000
ENTRYPOINT ["purr"]
`,
  yaml: `# GitHub Actions workflow
name: CI
on:
  push:
    branches: [main]
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    continue-on-error: false
`,
  toml: `# Cargo.toml
[package]
name = "purr-desktop"
version = "0.2.0"
edition = "2024"
publish = false
jobs = 4
released = 2026-11-03T10:00:00Z
`,
  ini: `; gitconfig / ini example
[core]
repositoryformatversion = 0
filemode = true
bare = false
`,
  sql: `-- Analytics query
SELECT u.id, u.username, COUNT(r.id) AS review_count
FROM users AS u
LEFT JOIN reviews AS r ON r.author_id = u.id
WHERE u.active = TRUE AND r.created_at >= '2026-01-01'
GROUP BY u.id, u.username
ORDER BY review_count DESC
LIMIT 25;
`,
  graphql: `# GitHub GraphQL query
query GetPullRequest($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      title
      isDraft
    }
  }
}
`,
};

/**
 * Expected `(captureName, tokenText)` pairs per grammar on `SNIPPETS[id]`.
 * Asserts what the grammars pipeline owns: the query captures known syntax
 * tokens with the grammar's expected capture names, without a role/class map.
 */
export const EXPECTED_CAPTURES: Record<string, ReadonlyArray<readonly [string, string]>> = {
  typescript: [
    ["keyword", "interface"],
    ["type", "User"],
    ["type.builtin", "number"],
    ["function", "greet"],
  ],
  tsx: [
    ["keyword", "interface"],
    ["type", "Props"],
    ["tag", "button"],
    ["attribute", "className"],
  ],
  javascript: [
    ["keyword", "const"],
    ["function", "Button"],
    ["tag", "button"],
    ["function.method", "log"],
  ],
  json: [
    ["string.special.key", '"name"'],
    ["string", '"purr"'],
    ["constant.builtin", "true"],
    ["number", "42"],
  ],
  css: [
    ["keyword", "@media"],
    ["property", "min-width"],
    ["property", "background-color"],
    ["number", "768px"],
  ],
  scss: [
    ["property", "$primary"],
    ["keyword", "@mixin"],
    ["function", "card"],
    ["keyword.import", "@include"],
  ],
  html: [
    ["constant", "<!DOCTYPE html>"],
    ["tag", "html"],
    ["attribute", "lang"],
    ["tag", "div"],
  ],
  xml: [
    ["keyword", "xml"],
    ["property", "version"],
    ["tag", "project"],
    ["tag", "artifactId"],
  ],
  markdown: [
    ["punctuation.special", "#"],
    ["text.title", "Release Notes"],
    ["punctuation.special", "> "],
    ["punctuation.special", "- "],
  ],
  markdown_inline: [
    ["text.strong", "**important**"],
    ["text.emphasis", "*italic*"],
    ["text.literal", "`code`"],
    ["text.uri", "https://example.com"],
  ],
  python: [
    ["function", "@dataclass"],
    ["keyword", "class"],
    ["constructor", "Reviewer"],
    ["function.builtin", "len"],
  ],
  ruby: [
    ["keyword", "class"],
    ["constructor", "PullRequest"],
    ["function.method", "attr_reader"],
    ["property", "@number"],
  ],
  go: [
    ["keyword", "package"],
    ["type", "Config"],
    ["property", "Port"],
    ["number", "8080"],
  ],
  rust: [
    ["constructor", "Debug"],
    ["keyword", "struct"],
    ["type", "Commit"],
    ["type.builtin", "u32"],
  ],
  java: [
    ["keyword", "package"],
    ["type", "DiffSummary"],
    ["attribute", "Override"],
    ["function.method", "toString"],
  ],
  kotlin: [
    ["keyword", "data"],
    ["type", "ReviewComment"],
    ["function", "formatComment"],
    ["keyword", "val"],
  ],
  c: [
    ["keyword", "#include"],
    ["constant", "MAX_LINES"],
    ["type", "Span"],
    ["function", "span_len"],
  ],
  cpp: [
    ["keyword", "namespace"],
    ["keyword", "template"],
    ["type", "Cache"],
    ["property", "capacity_"],
  ],
  csharp: [
    ["keyword", "namespace"],
    ["keyword", "record"],
    ["type", "PullRequest"],
    ["type.builtin", "bool"],
  ],
  swift: [
    ["keyword.import", "import"],
    ["keyword.type", "struct"],
    ["type", "PullRequest"],
    ["keyword.function", "func"],
  ],
  php: [
    ["tag", "<?php"],
    ["keyword", "namespace"],
    ["variable", "$name"],
    ["function", "htmlspecialchars"],
  ],
  php_only: [
    ["keyword", "namespace"],
    ["keyword", "final"],
    ["function.method", "countLines"],
    ["function", "substr_count"],
  ],
  bash: [
    ["keyword", "export"],
    ["property", "DATABASE_URL"],
    ["function", "run_check"],
    ["keyword", "if"],
  ],
  make: [
    ["string.special.symbol", "CC"],
    ["function", ".PHONY"],
    ["function", "build"],
    ["operator", ":="],
  ],
  dockerfile: [
    ["keyword", "FROM"],
    ["keyword", "WORKDIR"],
    ["keyword", "COPY"],
    ["keyword", "ENTRYPOINT"],
  ],
  yaml: [
    ["property", "name"],
    ["property", "jobs"],
    ["number", "15"],
    ["boolean", "false"],
  ],
  toml: [
    ["property", "package"],
    ["property", "name"],
    ["string", '"purr-desktop"'],
    ["boolean", "false"],
  ],
  ini: [
    ["type", "core"],
    ["property", "repositoryformatversion"],
    ["property", "filemode"],
    ["property", "bare"],
  ],
  sql: [
    ["keyword", "SELECT"],
    ["function.call", "COUNT"],
    ["field", "username"],
    ["number", "25"],
  ],
  graphql: [
    ["keyword", "query"],
    ["variable", "GetPullRequest"],
    ["parameter", "$owner"],
    ["type", "String"],
  ],
};

export const INJECTION_SCENARIOS = [
  {
    name: "Markdown inline + fenced TypeScript code block",
    lang: "markdown",
    requiredGrammars: ["markdown", "markdown_inline", "typescript"],
    expectedCaptures: [
      { lang: "markdown", capture: "text.title", text: "Release Notes" },
      { lang: "markdown_inline", capture: "text.strong", text: "**bold**" },
      { lang: "markdown_inline", capture: "text.emphasis", text: "*italic*" },
      { lang: "markdown_inline", capture: "text.literal", text: "`inlineCode()`" },
      { lang: "typescript", capture: "keyword", text: "const" },
      { lang: "typescript", capture: "type.builtin", text: "number" },
      { lang: "typescript", capture: "number", text: "42" },
    ],
  },
  {
    name: "TypeScript html`...` tagged template literal",
    lang: "typescript",
    requiredGrammars: ["typescript", "html"],
    expectedCaptures: [
      { lang: "typescript", capture: "function", text: "html" },
      { lang: "typescript", capture: "punctuation.special", text: "${" },
      { lang: "typescript", capture: "property", text: "name" },
      { lang: "html", capture: "tag", text: "div" },
      { lang: "html", capture: "attribute", text: "class" },
      { lang: "html", capture: "string", text: "badge" },
    ],
  },
  {
    name: "JavaScript css`...` tagged template literal + JSX",
    lang: "javascript",
    requiredGrammars: ["javascript", "css"],
    expectedCaptures: [
      { lang: "javascript", capture: "function", text: "css" },
      { lang: "javascript", capture: "tag", text: "button" },
      { lang: "javascript", capture: "attribute", text: "className" },
      { lang: "css", capture: "property", text: "btn" },
      { lang: "css", capture: "property", text: "color" },
      { lang: "css", capture: "string.special", text: "#ff0055" },
      { lang: "css", capture: "property", text: "display" },
    ],
  },
  {
    name: "HTML <style> (CSS) and <script> (JS) elements",
    lang: "html",
    requiredGrammars: ["html", "css", "javascript"],
    expectedCaptures: [
      { lang: "html", capture: "tag", text: "style" },
      { lang: "html", capture: "tag", text: "script" },
      { lang: "css", capture: "property", text: "hero" },
      { lang: "css", capture: "property", text: "color" },
      { lang: "css", capture: "string.special", text: "#10b981" },
      { lang: "javascript", capture: "keyword", text: "const" },
      { lang: "javascript", capture: "constant.builtin", text: "true" },
      { lang: "javascript", capture: "function.method", text: "log" },
    ],
  },
  {
    name: "PHP embedded in HTML template",
    lang: "php",
    requiredGrammars: ["php", "html"],
    expectedCaptures: [
      { lang: "html", capture: "tag", text: "div" },
      { lang: "html", capture: "attribute", text: "class" },
      { lang: "html", capture: "string", text: "profile" },
      { lang: "php", capture: "tag", text: "<?php" },
      { lang: "php", capture: "keyword", text: "namespace" },
      { lang: "php", capture: "variable", text: "$name" },
      { lang: "php", capture: "function", text: "htmlspecialchars" },
    ],
  },
] as const;

export interface VerifyOptions {
  only?: Set<string> | null;
  quiet?: boolean;
}

export interface VerifySummary {
  verifiedCount: number;
  injectionCount: number;
}

/**
 * Verifies built outputs in `outDir`:
 * 1. Required licence texts exist and are non-empty for every grammar repo and query source repo.
 * 2. Output manifest.json, build-inputs.json, and SHA256SUMS exist and match actual file hashes.
 * 3. Every grammar .wasm loads in web-tree-sitter 0.27.1 with a compatible ABI.
 * 4. Every highlights.scm and injections.scm compiles and contains zero unsupported predicates.
 * 5. Every grammar parses its sample without ERROR nodes and captures expected tokens,
 *    shadowed JS/TS/TSX parameters are not captured as built-ins, and all 5 injection scenarios pass.
 */
export const verifyGrammars = async (
  outDir: string,
  options: VerifyOptions = {},
): Promise<VerifySummary> => {
  const sourceManifest: Manifest = parseManifestJson(readFileSync(SOURCE_MANIFEST_PATH, "utf8"));
  const only = options.only ?? null;
  const quiet = options.quiet ?? false;

  const entries = Object.values(sourceManifest.grammars).filter((g) => !only || only.has(g.id));
  if (entries.length === 0) {
    throw new Error("No matching grammars to verify");
  }

  // 1. Enforce the exact expected file set in outDir (reject any unexpected or missing file)
  const expectedFiles = computeExpectedOutputFiles(sourceManifest, only);
  const actualFiles = listRelativeFiles(outDir);
  for (const relPath of actualFiles) {
    if (!expectedFiles.has(relPath)) {
      throw new Error(`Unexpected file in output directory: ${relPath}`);
    }
  }
  for (const relPath of expectedFiles) {
    if (!actualFiles.includes(relPath)) {
      throw new Error(`Missing expected file in output directory: ${relPath}`);
    }
  }

  // 2. Verify required licence files for every grammar repo and every query source repo
  const requiredLicences = new Map<string, { repo: string; commit: string; path: string }>();
  for (const g of entries) {
    requiredLicences.set(g.bundledLicensePath, {
      repo: g.repo,
      commit: g.commit,
      path: g.bundledLicensePath,
    });
    for (const q of [...g.highlights, ...g.injections]) {
      requiredLicences.set(q.bundledLicensePath, {
        repo: q.repo,
        commit: q.commit,
        path: q.bundledLicensePath,
      });
    }
  }
  if (!only) {
    for (const src of sourceManifest.sources) {
      requiredLicences.set(src.bundledLicensePath, {
        repo: src.repo,
        commit: src.commit,
        path: src.bundledLicensePath,
      });
    }
  }

  for (const lic of requiredLicences.values()) {
    const fullLicPath = join(outDir, lic.path);
    if (!existsSync(fullLicPath)) {
      throw new Error(
        `Missing required licence text for ${lic.repo}@${lic.commit}: expected ${lic.path}`,
      );
    }
    const text = readFileSync(fullLicPath, "utf8").trim();
    if (text.length === 0) {
      throw new Error(`Empty licence text for ${lic.repo}@${lic.commit}: ${lic.path}`);
    }
  }

  // 3. Verify output manifest.json, build-inputs.json, and SHA256SUMS
  const outManifestPath = join(outDir, "manifest.json");
  if (!existsSync(outManifestPath)) {
    throw new Error(`Missing output manifest.json in ${outDir}`);
  }
  const outManifest = parseManifestJson(readFileSync(outManifestPath, "utf8"));
  for (const g of entries) {
    const outGrammar = outManifest.grammars[g.id];
    if (!outGrammar?.outputs) {
      throw new Error(`Output manifest.json is missing outputs metadata for grammar "${g.id}"`);
    }
    const expectedWasmRel = `${g.id}/${g.id}.wasm`;
    if (outGrammar.outputs.wasm.path !== expectedWasmRel) {
      throw new Error(
        `Output manifest.json wasm path mismatch for ${g.id}: expected ${expectedWasmRel}, got ${outGrammar.outputs.wasm.path}`,
      );
    }
    const actualWasmSha = sha256Hex(readFileSync(join(outDir, expectedWasmRel)));
    if (outGrammar.outputs.wasm.sha256 !== actualWasmSha) {
      throw new Error(`Output manifest.json wasm sha256 mismatch for ${g.id}`);
    }

    const expectedHighlightsRel = `${g.id}/highlights.scm`;
    const actualHighlightsSha = sha256Hex(readFileSync(join(outDir, expectedHighlightsRel)));
    if (outGrammar.outputs.highlights.sha256 !== actualHighlightsSha) {
      throw new Error(`Output manifest.json highlights.scm sha256 mismatch for ${g.id}`);
    }

    if (g.injections.length > 0) {
      const expectedInjRel = `${g.id}/injections.scm`;
      if (!outGrammar.outputs.injections) {
        throw new Error(`Output manifest.json missing injections output for ${g.id}`);
      }
      const actualInjSha = sha256Hex(readFileSync(join(outDir, expectedInjRel)));
      if (outGrammar.outputs.injections.sha256 !== actualInjSha) {
        throw new Error(`Output manifest.json injections.scm sha256 mismatch for ${g.id}`);
      }
    }
  }

  const buildInputsPath = join(outDir, "build-inputs.json");
  if (!existsSync(buildInputsPath)) {
    throw new Error(`Missing build-inputs.json in ${outDir}`);
  }
  const buildInputsRaw: unknown = JSON.parse(readFileSync(buildInputsPath, "utf8"));
  if (
    !isRecord(buildInputsRaw) ||
    typeof buildInputsRaw.dockerBaseImage !== "string" ||
    "dockerImageId" in buildInputsRaw ||
    !isRecord(buildInputsRaw.toolchain) ||
    !isRecord(buildInputsRaw.toolchain.treeSitterCli) ||
    typeof buildInputsRaw.toolchain.treeSitterCli.sha256 !== "string" ||
    !isRecord(buildInputsRaw.toolchain.wasiSdk) ||
    typeof buildInputsRaw.toolchain.wasiSdk.sha256 !== "string" ||
    !isRecord(buildInputsRaw.toolchain.binaryen) ||
    typeof buildInputsRaw.toolchain.binaryen.sha256 !== "string" ||
    typeof buildInputsRaw.manifestSha256 !== "string" ||
    !isRecord(buildInputsRaw.files) ||
    typeof buildInputsRaw.files["Dockerfile"] !== "string" ||
    typeof buildInputsRaw.files["build.ts"] !== "string" ||
    typeof buildInputsRaw.files["verify.ts"] !== "string" ||
    typeof buildInputsRaw.files["manifest.json"] !== "string" ||
    typeof buildInputsRaw.files["package.json"] !== "string"
  ) {
    throw new Error(
      "build-inputs.json is missing required provenance fields or embeds local image ID",
    );
  }

  const sumsPath = join(outDir, "SHA256SUMS");
  if (!existsSync(sumsPath)) {
    throw new Error(`Missing SHA256SUMS in ${outDir}`);
  }
  const sumLines = readFileSync(sumsPath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0);
  const sumMap = new Map<string, string>();
  for (const line of sumLines) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match) {
      throw new Error(`Malformed line in SHA256SUMS: ${line}`);
    }
    const hash = match[1]!;
    const relPath = match[2]!;
    if (relPath === "SHA256SUMS") {
      throw new Error("SHA256SUMS must not list itself");
    }
    if (!expectedFiles.has(relPath)) {
      throw new Error(`SHA256SUMS lists unexpected file: ${relPath}`);
    }
    if (sumMap.has(relPath)) {
      throw new Error(`Duplicate entry in SHA256SUMS: ${relPath}`);
    }
    const fullPath = join(outDir, relPath);
    if (!existsSync(fullPath)) {
      throw new Error(`SHA256SUMS references missing file: ${relPath}`);
    }
    const actualHash = sha256Hex(readFileSync(fullPath));
    if (actualHash !== hash) {
      throw new Error(`SHA256SUMS mismatch for ${relPath}: expected ${hash}, got ${actualHash}`);
    }
    sumMap.set(relPath, hash);
  }

  for (const relPath of actualFiles) {
    if (relPath === "SHA256SUMS") continue;
    if (!sumMap.has(relPath)) {
      throw new Error(`File on disk is missing from SHA256SUMS: ${relPath}`);
    }
  }

  // When verifying a full build, verify npm pack --dry-run --json --ignore-scripts matches expectedFiles
  if (!only) {
    const sortedPacked = listNpmPackedFiles(outDir);
    const sortedExpected = Array.from(expectedFiles).toSorted();
    if (
      sortedPacked.length !== sortedExpected.length ||
      sortedPacked.some((p, idx) => p !== sortedExpected[idx])
    ) {
      throw new Error(
        `npm pack file list does not match expected output file set (packed: ${sortedPacked.length}, expected: ${sortedExpected.length})`,
      );
    }
  }

  // 3. Load grammars and compile + predicate-validate queries in web-tree-sitter 0.27.1
  await initParser();
  if (!quiet) {
    console.log(
      `web-tree-sitter runtime: LANGUAGE_VERSION=${LANGUAGE_VERSION}, MIN_COMPATIBLE_VERSION=${MIN_COMPATIBLE_VERSION}`,
    );
    console.log(`Verifying ${entries.length} built grammars in ${outDir}...`);
  }

  const loadedLanguages = new Map<string, LoadedLang>();
  const parser = new Parser();

  try {
    for (const g of entries) {
      const dir = join(outDir, g.id);
      const wasmPath = join(dir, `${g.id}.wasm`);
      const highlightsPath = join(dir, "highlights.scm");
      const injectionsPath = join(dir, "injections.scm");

      if (!existsSync(wasmPath)) {
        throw new Error(`Missing grammar binary: ${g.id}/${g.id}.wasm`);
      }
      if (!existsSync(highlightsPath)) {
        throw new Error(`Missing highlight query: ${g.id}/highlights.scm`);
      }

      let lang: Language;
      try {
        lang = await Language.load(readFileSync(wasmPath));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to load grammar ${g.id}/${g.id}.wasm: ${msg}`, { cause: err });
      }

      const abi = lang.abiVersion;
      if (abi < MIN_COMPATIBLE_VERSION || abi > LANGUAGE_VERSION) {
        throw new Error(
          `Incompatible ABI version ${abi} for ${g.id} (supported: ${MIN_COMPATIBLE_VERSION}..${LANGUAGE_VERSION})`,
        );
      }

      const highlightsSource = readFileSync(highlightsPath, "utf8");
      const query = validateQueryAndPredicates(lang, highlightsSource, `${g.id}/highlights.scm`);

      let injectionsQuery: Query | undefined;
      if (g.injections.length > 0 || existsSync(injectionsPath)) {
        if (!existsSync(injectionsPath)) {
          query.delete();
          throw new Error(`Missing injection query: ${g.id}/injections.scm`);
        }
        const injectionsSource = readFileSync(injectionsPath, "utf8");
        injectionsQuery = validateQueryAndPredicates(
          lang,
          injectionsSource,
          `${g.id}/injections.scm`,
        );
      }

      loadedLanguages.set(g.id, { id: g.id, lang, query, injectionsQuery });
    }

    // 4. Parse sample snippet per grammar, assert no ERROR nodes, and verify expected captures
    const captureResultsByLang = new Map<string, ParseAndCaptureResult>();
    for (const g of entries) {
      const loaded = loadedLanguages.get(g.id)!;
      const snippet = SNIPPETS[g.id];
      const expectedPairs = EXPECTED_CAPTURES[g.id];
      if (!snippet || !expectedPairs) {
        throw new Error(`Missing sanity snippet or expected captures for ${g.id}`);
      }

      const result = parseAndCollectCaptures(parser, loadedLanguages, snippet, loaded);
      captureResultsByLang.set(g.id, result);

      if (result.hostHasError) {
        throw new Error(`Sanity parse produced syntax ERROR node for ${g.id}`);
      }
      if (result.hostCaptureCount === 0) {
        throw new Error(`Sanity highlight query produced 0 captures for ${g.id}`);
      }

      for (const [expCapture, expText] of expectedPairs) {
        const found = result.captures.some(
          (c) => c.lang === g.id && c.capture === expCapture && c.text === expText,
        );
        if (!found) {
          throw new Error(
            `Missing expected capture (${expCapture}: ${JSON.stringify(expText)}) for ${g.id}`,
          );
        }
      }

      // Verify shadowed console/require are not captured as built-ins in JS/TS/TSX
      if (g.id === "javascript" || g.id === "typescript" || g.id === "tsx") {
        const shadowedCode = "function f(console, require) { console.log(require); }\n";
        const shadowedRes = parseAndCollectCaptures(parser, loadedLanguages, shadowedCode, loaded);
        if (shadowedRes.hostHasError) {
          throw new Error(`Shadowed parameter snippet produced ERROR node in ${g.id}`);
        }
        const badBuiltin = shadowedRes.captures.find(
          (c) =>
            (c.text === "console" || c.text === "require") &&
            (c.capture === "variable.builtin" || c.capture === "function.builtin"),
        );
        if (badBuiltin) {
          throw new Error(
            `Shadowed identifier "${badBuiltin.text}" was captured as ${badBuiltin.capture} in ${g.id}`,
          );
        }
      }

      if (!quiet) {
        const distinctCaptures = [
          ...new Set(result.captures.filter((c) => c.lang === g.id).map((c) => c.capture)),
        ].toSorted();
        console.log(
          `  [PASS] ${g.id.padEnd(16)} | ABI ${String(loaded.lang.abiVersion).padEnd(2)} | query captures: ${String(loaded.query.captureNames.length).padStart(2)} | matched: ${String(result.hostCaptureCount).padStart(2)} | ${distinctCaptures.join(", ")}`,
        );
      }
    }

    // 5. Verify embedded language injection scenarios
    let injectionCount = 0;
    if (!quiet) {
      console.log("\nVerifying embedded language injection scenarios:");
    }
    for (const chk of INJECTION_SCENARIOS) {
      const canRun = chk.requiredGrammars.every((req) => loadedLanguages.has(req));
      if (!canRun) continue;

      const result = captureResultsByLang.get(chk.lang)!;
      if (result.injectedHasError) {
        throw new Error(`Embedded injection parse produced ERROR node in scenario: ${chk.name}`);
      }
      const missing = chk.expectedCaptures.filter(
        (exp) =>
          !result.captures.some(
            (c) => c.lang === exp.lang && c.capture === exp.capture && c.text === exp.text,
          ),
      );
      if (missing.length > 0) {
        throw new Error(
          `Embedded injection scenario failed (${chk.name}):\n  Missing captures: ${JSON.stringify(missing)}`,
        );
      }
      injectionCount++;
      if (!quiet) {
        console.log(`  [PASS] ${chk.name}`);
      }
    }

    if (!quiet) {
      console.log(
        `\nVerification complete: ${entries.length}/${entries.length} grammars passed, ${injectionCount} embedded injection checks passed, ${requiredLicences.size} licence files verified.`,
      );
    }

    return {
      verifiedCount: entries.length,
      injectionCount,
    };
  } finally {
    for (const item of loadedLanguages.values()) {
      item.query.delete();
      item.injectionsQuery?.delete();
    }
    parser.delete();
  }
};

if (import.meta.main) {
  const rawArgs = process.argv.slice(2);
  let targetDir = DEFAULT_OUT_DIR;
  let only: Set<string> | null = null;
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === "--out" && rawArgs[i + 1]) {
      targetDir = resolve(rawArgs[++i]!);
    } else if (a === "--only" && rawArgs[i + 1]) {
      only = new Set(
        rawArgs[++i]!.split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (!a?.startsWith("-")) {
      targetDir = resolve(a!);
    } else {
      throw new Error(`Unknown flag: ${a}`);
    }
  }
  await verifyGrammars(targetDir, { only });
}
