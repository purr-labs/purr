import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import {
  prApiPath,
  type DefinitionPayload,
  type DefinitionsPayload,
  type DiffFile,
  type SymbolKind,
} from "@purr/api-types";
import { languageFor } from "@purr/highlight";
import { matchSpans, parseSearchQuery } from "@purr/search-query";
import { findUsesQuery, identifierAt, identifiersIn } from "@purr/symbols";
import {
  MAX_DEFINITION_CANDIDATES,
  MAX_DEFINITION_FILES,
  expandRelativeModuleCandidates,
  findDefinitions as rawFindDefinitions,
  rankCandidateFiles,
  resolveOutlineImportsForSymbol,
  sameFileCandidatesFromOutline,
  symbolPrStatus,
  type DefinitionLookupDeps,
  type DefinitionRequest,
} from "../src/definition.ts";
import { grepFilesWithWord } from "../src/diffSearch.ts";
import { createEngine } from "../src/highlight/engine.ts";
import { HighlightService, OutlineUnavailableError } from "../src/highlightService.ts";
import type {
  OutlineExport,
  OutlineImport,
  ServerBlobOutline,
  ServerOutlineSymbol,
} from "../src/symbols/extract.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { routeScopeParams } from "../src/requestScopes.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtLocator } from "./helpers/builtKeys.ts";

const sharedTestEngine = createEngine({ grammarsDir: testGrammarsDir() });

const findDefinitions = (
  req: DefinitionRequest,
  deps: Omit<DefinitionLookupDeps, "resolveFor"> & {
    resolveFor?: DefinitionLookupDeps["resolveFor"];
  },
): Promise<DefinitionPayload> =>
  rawFindDefinitions(req, {
    ...deps,
    resolveFor:
      deps.resolveFor ??
      (async (commit, path, line, column, query) => {
        const text = await deps.fileText(commit, path).catch(() => null);
        if (text === null) return null;
        return sharedTestEngine.resolve(text, languageFor(path), line, column, query);
      }),
  });

const makeSymbol = (
  kind: SymbolKind,
  name: string,
  startLine: number,
  endLine = startLine,
  children: ServerOutlineSymbol[] = [],
  hasSpreadOrOpts:
    | boolean
    | {
        hasSpread?: boolean;
        immutableObject?: boolean;
        static?: boolean;
        inherits?: string[];
        initializerIdent?: string;
        bareName?: string;
      } = false,
): ServerOutlineSymbol => {
  const opts =
    typeof hasSpreadOrOpts === "boolean" ? { hasSpread: hasSpreadOrOpts } : hasSpreadOrOpts;
  return {
    id: `${startLine}:${kind}:${name}`,
    kind,
    name,
    startLine,
    endLine,
    headerEndLine: startLine,
    ...(opts.hasSpread ? { hasSpread: true } : {}),
    ...(opts.immutableObject ? { immutableObject: true } : {}),
    ...(opts.static ? { static: true } : {}),
    ...(opts.inherits ? { inherits: opts.inherits } : {}),
    ...(opts.initializerIdent ? { initializerIdent: opts.initializerIdent } : {}),
    ...(opts.bareName ? { bareName: opts.bareName } : {}),
    children,
  };
};

const makeOutline = (
  symbols: ServerOutlineSymbol[],
  options?:
    | string
    | {
        language?: string;
        imports?: OutlineImport[];
        exports?: OutlineExport[];
      },
): ServerBlobOutline => {
  const language = typeof options === "string" ? options : (options?.language ?? "typescript");
  const imports = typeof options === "object" ? options.imports : undefined;
  const exports = typeof options === "object" ? options.exports : undefined;
  return {
    blob: "b".repeat(40),
    language,
    symbols,
    ...(imports !== undefined ? { imports } : {}),
    ...(exports !== undefined ? { exports } : {}),
  };
};

void test("identifiersIn finds what identifierAt does at every column", () => {
  for (const line of [
    "  const x1 = obj.#secret + 12px * $el_1 / 0x1f;",
    "@Input() a@b; @@count = @name.empty? || save!",
    "𝒳y = naïve(3_000, 7) + z",
    "",
    "42",
  ]) {
    const byColumn = new Map(
      Array.from({ length: line.length }, (_, i) => identifierAt(line, i)).flatMap((ident) =>
        ident ? [[ident.start, ident] as const] : [],
      ),
    );
    assert.deepEqual([...identifiersIn(line)], [...byColumn.values()], line);
  }
});

void test("identifiersIn reads a long number once", (t) => {
  const line = `${"7".repeat(1900)};`;
  const reads = t.mock.method(RegExp.prototype, "test");
  assert.deepEqual([...identifiersIn(line)], []);
  const count = reads.mock.callCount();
  reads.mock.restore();
  assert.ok(count < line.length * 4, `${count} characters tested`);
});

void test("identifierAt extracts identifiers at UTF-16 column and rejects punctuation or numeric literals", () => {
  const line = "  await this.clock.sleep(backoffDelay(attempt, 10_000, $el_1));";
  // 'b' of backoffDelay is at index 25, 'y' is at index 36
  assert.deepEqual(identifierAt(line, 25), { name: "backoffDelay", start: 25, end: 37 });
  assert.deepEqual(identifierAt(line, 30), { name: "backoffDelay", start: 25, end: 37 });
  assert.deepEqual(identifierAt(line, 36), { name: "backoffDelay", start: 25, end: 37 });
  // '(' at index 37 is not an identifier
  assert.equal(identifierAt(line, 37), null);
  // whitespace at index 0
  assert.equal(identifierAt(line, 0), null);
  // numeric literal 10_000 at index 47
  assert.equal(identifierAt(line, 47), null);
  // $el_1 at index 55
  assert.deepEqual(identifierAt(line, 55), { name: "$el_1", start: 55, end: 60 });
  // out of bounds
  assert.equal(identifierAt(line, -1), null);
  assert.equal(identifierAt(line, line.length), null);
});

void test("findUsesQuery wraps escaped identifier in boundary-aware regex for ASCII, $, and non-ASCII names", () => {
  assert.equal(findUsesQuery("SchedulerOptions"), "/\\bSchedulerOptions\\b/");
  assert.equal(findUsesQuery("$scope"), "/(?<![\\w$])\\$scope\\b/");
  assert.equal(findUsesQuery("user$"), "/\\buser\\$(?![\\w$])/");
  assert.equal(findUsesQuery("caf\u00e9"), "/\\bcaf\u00e9(?![\\w$\\u0080-\\uffff])/");

  for (const name of ["foo", "SchedulerOptions", "$scope", "user$", "café", "été", "_x", "a$b"]) {
    const raw = findUsesQuery(name);
    const parsed = parseSearchQuery(raw);
    assert.equal(parsed.kind, "regex", `expected regex query for ${name}`);

    // Whole-word match succeeds
    const matchLine = `const res = ${name}(1);`;
    const spans = matchSpans(parsed, matchLine);
    assert.deepEqual(
      spans,
      [{ start: 12, end: 12 + name.length }],
      `${name} (${raw}) must match whole word in ${JSON.stringify(matchLine)}`,
    );

    // Embedded inside larger identifier does not match
    assert.deepEqual(
      matchSpans(parsed, `prefix_${name} + ${name}_suffix`),
      [],
      `${name} (${raw}) must not match when embedded in a larger identifier`,
    );
  }

  // Verify escaping: unescaped `/\ba$b\b/` treats `$` as end-of-line anchor and
  // fails to match `"a$b"`, whereas `findUsesQuery("a$b")` escapes `$` to `\$`.
  const unescaped = parseSearchQuery(String.raw`/\ba$b\b/`);
  assert.deepEqual(matchSpans(unescaped, "return a$b;"), []);
  const escaped = parseSearchQuery(findUsesQuery("a$b"));
  assert.deepEqual(matchSpans(escaped, "return a$b;"), [{ start: 7, end: 10 }]);
});

void test("sameFileCandidatesFromOutline orders innermost enclosing scope first", () => {
  const innerHelper = makeSymbol("function", "helper", 14, 16);
  const runMethod = makeSymbol("method", "run", 12, 25, [innerHelper]);
  const classHelper = makeSymbol("method", "helper", 6, 9);
  const fooClass = makeSymbol("class", "Foo", 5, 26, [classHelper, runMethod]);
  const topHelper = makeSymbol("function", "helper", 1, 2);
  const otherMethod = makeSymbol("method", "helper", 32, 35);
  const barClass = makeSymbol("class", "Bar", 30, 40, [otherMethod]);

  const outline = makeOutline([topHelper, fooClass, barClass]);

  // Cursor at line 20 (inside Foo.run)
  const candidates = sameFileCandidatesFromOutline(outline, 20, "helper", "src/foo.ts", undefined);
  assert.deepEqual(
    candidates.map((c) => c.line),
    [14, 6, 1, 32],
  );
});

void test("resolveOutlineImportsForSymbol resolves named, aliased, default, namespace, and star re-exports from outline.imports/exports", () => {
  const outline = makeOutline([], {
    imports: [
      { local: "Job", imported: "Job", source: "./retry.js" },
      { local: "helper", imported: "origHelper", source: "./retry.js" },
      {
        local: "backoffDelay",
        imported: "backoffDelay",
        source: "./retry.js",
      },
      {
        local: "DefaultReport",
        imported: "default",
        source: "../telemetry/reporter",
      },
      { local: "nsUtils", imported: "*", source: "./utils" },
      { local: "useState", imported: "useState", source: "react" },
    ],
    exports: [
      { exported: "*", source: "./shared" },
      { exported: "reExported", local: "origReExported", source: "./sub" },
    ],
  });

  const backoff = resolveOutlineImportsForSymbol(
    outline,
    "src/review/scheduler.ts",
    "backoffDelay",
  );
  assert.equal(backoff.direct.length, 1);
  assert.equal(backoff.direct[0]?.importedName, "backoffDelay");
  assert.ok(backoff.direct[0]?.paths.includes("src/review/retry.ts"));
  assert.ok(backoff.direct[0]?.paths.includes("src/review/retry.tsx"));
  assert.ok(backoff.direct[0]?.paths.includes("src/review/retry.js"));

  const aliased = resolveOutlineImportsForSymbol(outline, "src/review/scheduler.ts", "helper");
  assert.equal(aliased.direct.length, 1);
  assert.equal(aliased.direct[0]?.importedName, "origHelper");

  const def = resolveOutlineImportsForSymbol(outline, "src/review/scheduler.ts", "DefaultReport");
  assert.equal(def.direct.length, 1);
  assert.equal(def.direct[0]?.importedName, "default");
  assert.ok(def.direct[0]?.paths.includes("src/telemetry/reporter.ts"));
  assert.ok(def.direct[0]?.paths.includes("src/telemetry/reporter/index.ts"));

  const ns = resolveOutlineImportsForSymbol(outline, "src/review/scheduler.ts", "nsUtils");
  assert.equal(ns.direct.length, 1);
  assert.equal(ns.direct[0]?.importedName, "*");
  assert.ok(ns.direct[0]?.paths.includes("src/review/utils.ts"));
  assert.ok(ns.starExports.includes("src/review/shared.ts"));

  const reExp = resolveOutlineImportsForSymbol(outline, "src/review/scheduler.ts", "reExported");
  assert.equal(reExp.direct.length, 1);
  assert.equal(reExp.direct[0]?.importedName, "origReExported");
  assert.ok(reExp.direct[0]?.paths.includes("src/review/sub.ts"));

  // Non-relative package imports (e.g. "react") are ignored
  const pkg = resolveOutlineImportsForSymbol(outline, "src/review/scheduler.ts", "useState");
  assert.deepEqual(pkg.direct, []);

  const expanded = expandRelativeModuleCandidates("src/y");
  assert.ok(expanded.includes("src/y.ts"));
  assert.ok(expanded.includes("src/y.tsx"));
  assert.ok(expanded.includes("src/y/index.ts"));
  assert.ok(expanded.includes("src/y/index.tsx"));
});

void test("rankCandidateFiles orders relative-import-resolved first, then scope diff files, then the rest", () => {
  const ranked = rankCandidateFiles({
    currentPath: "src/review/scheduler.ts",
    greppedFiles: [
      "src/review/scheduler.ts",
      "src/zzz/other.ts",
      "src/changed/inDiff.ts",
      "src/review/retry/index.ts",
      "src/aaa/unmodified.ts",
    ],
    directImportPaths: expandRelativeModuleCandidates("src/review/retry"),
    starExportPaths: [],
    scopePaths: new Set(["src/review/scheduler.ts", "src/changed/inDiff.ts"]),
  });

  assert.deepEqual(ranked, [
    "src/review/retry/index.ts",
    "src/changed/inDiff.ts",
    "src/zzz/other.ts",
    "src/aaa/unmodified.ts",
  ]);
});

void test("symbolPrStatus classifies added, modified, and none relative to the scope diff", () => {
  const diffFile: DiffFile = {
    oldPath: "src/retry.ts",
    path: "src/retry.ts",
    oldBlob: "1".repeat(40),
    newBlob: "2".repeat(40),
    status: "modified",
    binary: false,
    displayPath: "src/retry.ts",
    additions: 6,
    deletions: 1,
    hunks: [
      {
        header: "",
        oldStart: 1,
        newStart: 1,
        lines: [
          // Brand-new function added on lines 1..3
          { type: "add", oldNumber: null, newNumber: 1, text: "export function addedFn() {" },
          { type: "add", oldNumber: null, newNumber: 2, text: "  return 1;" },
          { type: "add", oldNumber: null, newNumber: 3, text: "}" },
          // Context line 4
          { type: "context", oldNumber: 1, newNumber: 4, text: "" },
          // Modified multi-line function on lines 5..8 (only line 6 changed)
          { type: "context", oldNumber: 2, newNumber: 5, text: "export function modFn() {" },
          { type: "del", oldNumber: 3, newNumber: null, text: "  return 0;" },
          { type: "add", oldNumber: null, newNumber: 6, text: "  return 2;" },
          { type: "context", oldNumber: 4, newNumber: 7, text: "}" },
          // Single-line function rewritten in place on line 8
          { type: "del", oldNumber: 5, newNumber: null, text: "export const oneLiner = () => 1;" },
          { type: "add", oldNumber: null, newNumber: 8, text: "export const oneLiner = () => 2;" },
          // Untouched function on lines 10..12
          { type: "context", oldNumber: 6, newNumber: 9, text: "" },
        ],
      },
    ],
  };

  assert.equal(symbolPrStatus(diffFile, makeSymbol("function", "addedFn", 1, 3)), "added");
  assert.equal(symbolPrStatus(diffFile, makeSymbol("function", "modFn", 5, 7)), "modified");
  assert.equal(symbolPrStatus(diffFile, makeSymbol("function", "oneLiner", 8, 8)), "modified");
  assert.equal(symbolPrStatus(diffFile, makeSymbol("function", "untouchedFn", 10, 12)), "none");
  assert.equal(symbolPrStatus(undefined, makeSymbol("function", "addedFn", 1, 3)), "none");
});

void test("findDefinitions combines same-file, ranked cross-file, prStatus, and caps background outlines at 40", async () => {
  const files: Record<string, string> = {
    "src/review/scheduler.ts": [
      'import { report } from "./job";',
      "export class Scheduler {",
      "  run() {",
      "    const report = () => {};",
      "    report();",
      "  }",
      "}",
    ].join("\n"),
  };

  const outlines: Record<string, ServerBlobOutline> = {
    "src/review/scheduler.ts": makeOutline(
      [
        makeSymbol("class", "Scheduler", 2, 7, [
          makeSymbol("method", "run", 3, 6, [makeSymbol("function", "report", 4, 4)]),
        ]),
      ],
      {
        imports: [{ local: "report", imported: "report", source: "./job" }],
      },
    ),
    "src/review/job.ts": makeOutline([
      makeSymbol("interface", "Job", 1, 20, [makeSymbol("method", "report", 14, 14)]),
    ]),
    "src/telemetry/reporter.ts": makeOutline([makeSymbol("function", "report", 8, 12)]),
  };

  const extraGrepFiles: string[] = [];
  for (let i = 1; i <= 45; i++) {
    const p = `src/extra/file${String(i).padStart(2, "0")}.ts`;
    extraGrepFiles.push(p);
    outlines[p] = makeOutline([makeSymbol("function", "report", i, i)]);
  }

  const outlineCalls: Array<{ path: string; priority: string | undefined }> = [];

  const diffFiles: DiffFile[] = [
    {
      oldPath: null,
      path: "src/telemetry/reporter.ts",
      oldBlob: null,
      newBlob: "a".repeat(40),
      status: "added",
      binary: false,
      displayPath: "src/telemetry/reporter.ts",
      additions: 20,
      deletions: 0,
      hunks: [],
    },
    {
      oldPath: "src/review/scheduler.ts",
      path: "src/review/scheduler.ts",
      oldBlob: "1".repeat(40),
      newBlob: "2".repeat(40),
      status: "modified",
      binary: false,
      displayPath: "src/review/scheduler.ts",
      additions: 2,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 3,
          newStart: 3,
          lines: [
            { type: "add", oldNumber: null, newNumber: 4, text: "    const report = () => {};" },
            { type: "add", oldNumber: null, newNumber: 5, text: "    report();" },
          ],
        },
      ],
    },
  ];

  const result = await findDefinitions(
    {
      commit: "head-sha",
      path: "src/review/scheduler.ts",
      line: 5,
      column: 4, // 'r' of report()
    },
    {
      fileText: (_commit, path) => Promise.resolve(files[path] ?? null),
      outlineFor: (_commit, path, priority) => {
        outlineCalls.push({ path, priority });
        return Promise.resolve(outlines[path] ?? null);
      },
      grepFiles: () =>
        Promise.resolve([
          "src/review/scheduler.ts",
          ...extraGrepFiles,
          "src/telemetry/reporter.ts",
          "src/review/job.ts",
        ]),
      scopeDiffFiles: () => Promise.resolve(diffFiles),
    },
  );

  assert.equal(result.name, "report");
  assert.equal(result.complete, false, "47 other files exceeds MAX_DEFINITION_FILES (40)");
  assert.equal(result.filesCapped, true);

  // The current file + MAX_DEFINITION_FILES (40) others, all in the foreground:
  // background outlines wait for the pool to be idle, and the reader is waiting.
  assert.equal(outlineCalls.length, 1 + MAX_DEFINITION_FILES);
  assert.equal(outlineCalls[0]?.path, "src/review/scheduler.ts");
  assert.deepEqual([...new Set(outlineCalls.map((c) => c.priority))], ["foreground"]);

  // Order (duplicate `report` is unresolved -> name fallback):
  // 1. Same-file candidate (`src/review/scheduler.ts:4`, added in PR)
  // 2. Relative-import-resolved (`src/review/job.ts:14`, none)
  // 3. In-diff file (`src/telemetry/reporter.ts:8`, added)
  // 4. First 38 of the extra files
  assert.deepEqual(result.candidates.slice(0, 4), [
    {
      path: "src/review/scheduler.ts",
      line: 4,
      kind: "function",
      name: "report",
      prStatus: "added",
      match: "name",
    },
    {
      path: "src/review/job.ts",
      line: 14,
      kind: "method",
      name: "report",
      prStatus: "none",
      match: "name",
    },
    {
      path: "src/telemetry/reporter.ts",
      line: 8,
      kind: "function",
      name: "report",
      prStatus: "added",
      match: "name",
    },
    {
      path: "src/extra/file01.ts",
      line: 1,
      kind: "function",
      name: "report",
      prStatus: "none",
      match: "name",
    },
  ]);
  assert.equal(result.candidates.length, MAX_DEFINITION_CANDIDATES);
});

void test("findDefinitions resolves aliased relative imports with a realistic word-matching grep", async () => {
  const files: Record<string, string> = {
    "src/a.ts": 'import { orig as local } from "./y";\nlocal();\n',
    "src/y.ts": "export function orig() {}\n",
  };
  const outlines: Record<string, ServerBlobOutline> = {
    "src/a.ts": makeOutline([], {
      imports: [{ local: "local", imported: "orig", source: "./y" }],
    }),
    "src/y.ts": makeOutline([makeSymbol("function", "orig", 1, 1)]),
  };
  // Realistic grep: returns only files containing the queried word (`\bword\b`).
  // Notably, `grep("local")` returns only `["src/a.ts"]` and NOT `"src/y.ts"`.
  const realisticGrep = (_commit: string, word: string): Promise<readonly string[]> =>
    Promise.resolve(
      Object.entries(files)
        .filter(([, text]) => new RegExp(`\\b${word}\\b`).test(text))
        .map(([p]) => p),
    );

  const res = await findDefinitions(
    { commit: "c", path: "src/a.ts", line: 2, column: 0 },
    {
      fileText: (_c, p) => Promise.resolve(files[p] ?? null),
      outlineFor: (_c, p) => Promise.resolve(outlines[p] ?? null),
      grepFiles: realisticGrep,
    },
  );

  assert.deepEqual(res, {
    name: "local",
    candidates: [
      {
        path: "src/y.ts",
        line: 1,
        kind: "function",
        name: "orig",
        prStatus: "none",
        match: "import",
      },
    ],
    complete: true,
  });
});

void test("findDefinitions preserves same-file candidates when grepFiles fails and caps candidates at MAX_DEFINITION_CANDIDATES", async () => {
  const files: Record<string, string> = {
    "src/a.ts":
      "function localFn() {}\nfunction caller(obj: { localFn(): void }) { obj.localFn(); }\n",
  };
  const outlines: Record<string, ServerBlobOutline> = {
    "src/a.ts": makeOutline([makeSymbol("function", "localFn", 1, 1)]),
  };

  const res = await findDefinitions(
    { commit: "c", path: "src/a.ts", line: 2, column: 48 },
    {
      fileText: (_c, p) => Promise.resolve(files[p] ?? null),
      outlineFor: (_c, p) => Promise.resolve(outlines[p] ?? null),
      grepFiles: () => Promise.reject(new Error("git grep failed")),
    },
  );

  assert.equal(res.name, "localFn");
  assert.equal(res.complete, false);
  assert.equal(res.filesCapped, undefined);
  assert.deepEqual(res.candidates, [
    {
      path: "src/a.ts",
      line: 1,
      kind: "function",
      name: "localFn",
      prStatus: "none",
      match: "name",
    },
  ]);

  // Candidate count cap (MAX_DEFINITION_CANDIDATES = 20) even when <= 40 files
  const manySymbols = Array.from({ length: 25 }, (_, i) =>
    makeSymbol("function", "dupFn", i + 1, i + 1),
  );
  const dupLines = Array.from({ length: 25 }, () => "function dupFn() {}").join("\n") + "\n";
  const capped = await findDefinitions(
    { commit: "c", path: "src/dup.ts", line: 1, column: 9 },
    {
      fileText: () => Promise.resolve(dupLines),
      outlineFor: () => Promise.resolve(makeOutline(manySymbols)),
      grepFiles: () => Promise.resolve([]),
    },
  );
  assert.equal(capped.candidates.length, MAX_DEFINITION_CANDIDATES);
  assert.equal(capped.complete, false);
  assert.equal(capped.filesCapped, undefined);
});

void test("findDefinitions still greps cross-file when the current file's outline is null (too large, unsupported, or unparsable)", async () => {
  let grepCalls = 0;
  const res = await findDefinitions(
    { commit: "c", path: "src/huge.generated.ts", line: 3, column: 0 },
    {
      fileText: () =>
        Promise.resolve(
          'import { readFileSync } from "node:fs";\nimport { helper } from "./h";\nhelper();\n',
        ),
      outlineFor: (_c, p) =>
        Promise.resolve(
          p === "src/h.ts" ? makeOutline([makeSymbol("function", "helper", 4, 6)]) : null,
        ),
      grepFiles: () => {
        grepCalls += 1;
        return Promise.resolve(["src/h.ts"]);
      },
    },
  );

  assert.equal(grepCalls, 1, "a deterministic null outline must not skip the cross-file grep");
  assert.deepEqual(res, {
    name: "helper",
    candidates: [
      {
        path: "src/h.ts",
        line: 4,
        kind: "function",
        name: "helper",
        prStatus: "none",
        match: "name",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);
});

void test("findDefinitions rejects with OutlineUnavailableError when the current file outline service is unavailable", async () => {
  let grepCalls = 0;
  const outlineCalls: string[] = [];
  await assert.rejects(
    findDefinitions(
      { commit: "c", path: "src/b.ts", line: 2, column: 0 },
      {
        fileText: () => Promise.resolve('import { helper } from "./h";\nhelper();\n'),
        outlineFor: (_c, p) => {
          outlineCalls.push(p);
          return Promise.reject(new OutlineUnavailableError("simulated transient outage"));
        },
        grepFiles: () => {
          grepCalls += 1;
          return Promise.resolve(["src/h.ts"]);
        },
        scopeDiffFiles: () => Promise.resolve([]),
      },
    ),
    OutlineUnavailableError,
  );

  assert.equal(grepCalls, 0, "no cross-file work is attempted while the service is unavailable");
  assert.deepEqual(outlineCalls, ["src/b.ts"], "the current file's outline is not retried");
});

void test("findDefinitions reports complete: false and transient: true when cross-file outline service fails transiently", async () => {
  let outlineCalls = 0;
  const res = await findDefinitions(
    { commit: "c", path: "src/b.ts", line: 2, column: 0 },
    {
      fileText: () => Promise.resolve('import { helper } from "./h";\nhelper();\n'),
      outlineFor: (_c, p) => {
        outlineCalls++;
        if (p === "src/b.ts") {
          return Promise.resolve(makeOutline([]));
        }
        return Promise.reject(new OutlineUnavailableError("cross-file worker crash"));
      },
      grepFiles: () => Promise.resolve(["src/h.ts"]),
      scopeDiffFiles: () => Promise.resolve([]),
    },
  );

  assert.equal(outlineCalls, 2);
  assert.deepEqual(res, {
    name: "helper",
    candidates: [],
    complete: false,
    transient: true,
  } satisfies DefinitionPayload);
});

void test("definition lookup recovers after transient failure: failing once then succeeding yields definition", async () => {
  let attempt = 0;
  const deps = {
    fileText: () => Promise.resolve("export function run() {}\nrun();\n"),
    outlineFor: (_c: string, _p: string) => {
      attempt++;
      if (attempt === 1) {
        return Promise.reject(new OutlineUnavailableError("first attempt fails"));
      }
      return Promise.resolve(makeOutline([makeSymbol("function", "run", 1, 1)]));
    },
    scopeDiffFiles: () => Promise.resolve([]),
  };

  await assert.rejects(
    findDefinitions({ commit: "c", path: "src/a.ts", line: 2, column: 0 }, deps),
    OutlineUnavailableError,
  );

  const recovered = await findDefinitions(
    { commit: "c", path: "src/a.ts", line: 2, column: 0 },
    deps,
  );
  assert.equal(recovered.complete, true);
  assert.equal(recovered.candidates.length, 1);
  assert.equal(recovered.candidates[0]?.name, "run");
});

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

void test("GET /api/pr/:locator/definition route: ROUTE_SCOPES, real git grep -w, rev/side/scope", async (t) => {
  assert.deepEqual(routeScopeParams("GET definition"), ["query.scope"]);
  assert.deepEqual(routeScopeParams("GET definitions"), ["query.scope"]);

  const root = tmpDir(t, "purr-definition-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const originDir = join(root, "github.com", "octo", "defsmoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");

  mkdirSync(join(cloneDir, "src/review"), { recursive: true });
  mkdirSync(join(cloneDir, "src/telemetry"), { recursive: true });

  writeFileSync(
    join(cloneDir, "src/review/job.ts"),
    "export interface Job {\n  report(ok: boolean): void;\n}\n",
  );
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "historic pre-base commit");
  const historicOid = git(cloneDir, "rev-parse", "HEAD");

  writeFileSync(
    join(cloneDir, "src/review/scheduler.ts"),
    'import { type Job } from "./job.ts";\nexport function legacyRun(job: Job) {\n  job.report(true);\n}\n',
  );
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");

  writeFileSync(
    join(cloneDir, "src/review/retry.ts"),
    "export function backoffDelay(attempt: number): number {\n  return attempt * 250;\n}\n",
  );
  // Substring trap file: contains `backoffDelayExtended` and `reportExtended`,
  // NOT the whole words `backoffDelay` or `report`. If `-w` is dropped from
  // `grepFilesAtRev`, git grep matches this file and fails the assertions below (F8).
  writeFileSync(
    join(cloneDir, "src/review/substringTrap.ts"),
    "export function backoffDelayExtended(): number {\n  return reportExtended();\n}\n",
  );
  writeFileSync(
    join(cloneDir, "src/telemetry/reporter.ts"),
    "export function report(ok: boolean): void {}\n",
  );
  writeFileSync(
    join(cloneDir, "src/review/scheduler.ts"),
    [
      'import { type Job } from "./job.ts";',
      'import { backoffDelay } from "./retry.ts";',
      "export function run(job: Job) {",
      "  const delay = backoffDelay(1);",
      "  job.report(delay > 0);",
      "}",
      "",
    ].join("\n"),
  );
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "head changes");
  const headOid = git(cloneDir, "rev-parse", "HEAD");

  // Direct check that grepFilesWithWord passes `-w` to git grep (F8):
  const wordFiles = await grepFilesWithWord("backoffDelay", { rev: headOid, dir: cloneDir });
  assert.deepEqual(
    wordFiles.toSorted(),
    ["src/review/retry.ts", "src/review/scheduler.ts"],
    "grepFilesAtRev must pass -w so substringTrap.ts (backoffDelayExtended) is excluded",
  );

  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);

  writeStateFile(stateDir, "octo/mapsmoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });
  writeStateFile(stateDir, "octo/defsmoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const outlinesByCommitPath: Record<string, ServerBlobOutline> = {
    [`${headOid}:src/review/scheduler.ts`]: makeOutline([makeSymbol("function", "run", 3, 6)], {
      imports: [
        { local: "Job", imported: "Job", source: "./job.ts" },
        {
          local: "backoffDelay",
          imported: "backoffDelay",
          source: "./retry.ts",
        },
      ],
    }),
    [`${headOid}:src/review/retry.ts`]: makeOutline([makeSymbol("function", "backoffDelay", 1, 3)]),
    // Trap outline: if `-w` were omitted from `grepFilesAtRev`, `substringTrap.ts`
    // would be grepped and this bogus candidate would leak into the response.
    [`${headOid}:src/review/substringTrap.ts`]: makeOutline([
      makeSymbol("function", "backoffDelay", 1, 3),
      makeSymbol("function", "report", 2, 2),
    ]),
    [`${headOid}:src/review/job.ts`]: makeOutline([
      makeSymbol("interface", "Job", 1, 3, [makeSymbol("method", "report", 2, 2)]),
    ]),
    [`${headOid}:src/telemetry/reporter.ts`]: makeOutline([makeSymbol("function", "report", 1, 1)]),
    [`${baseOid}:src/review/scheduler.ts`]: makeOutline([
      makeSymbol("function", "legacyRun", 2, 4),
    ]),
    [`${historicOid}:src/review/job.ts`]: makeOutline([
      makeSymbol("interface", "Job", 1, 3, [makeSymbol("method", "report", 2, 2)]),
    ]),
  };

  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    outlineFor: (commit, path) =>
      Promise.resolve(outlinesByCommitPath[`${commit}:${path}`] ?? null),
  });
  t.after(() => server.close());

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const prUrl = `http://127.0.0.1:${address.port}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "defsmoke", number: 1 }) })}`;

  gh.respond(
    rawPrResponse({
      id: "PR_defsmoke1",
      number: 1,
      title: "Definition smoke PR",
      body: "",
      url: "https://github.com/octo/defsmoke/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 10,
      deletions: 3,
      changedFiles: 3,
      commits: [
        {
          oid: headOid,
          messageHeadline: "head changes",
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "smoke" }],
        },
      ],
      files: [
        { path: "src/review/retry.ts", additions: 3, deletions: 0 },
        { path: "src/telemetry/reporter.ts", additions: 1, deletions: 0 },
        { path: "src/review/scheduler.ts", additions: 6, deletions: 3 },
      ],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:01:00Z",
    }),
  );

  const opened = await fetch(`${prUrl}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());

  // 1. Lookup `backoffDelay` at line 4, col 16 of src/review/scheduler.ts at headOid (using rev + side=RIGHT)
  const res1 = await fetch(
    `${prUrl}/definition?rev=${headOid}&side=RIGHT&path=src%2Freview%2Fscheduler.ts&line=4&column=16`,
  );
  assert.equal(res1.status, 200, await res1.clone().text());
  const payload1: unknown = await res1.json();
  assert.deepEqual(payload1, {
    name: "backoffDelay",
    candidates: [
      {
        path: "src/review/retry.ts",
        line: 1,
        kind: "function",
        name: "backoffDelay",
        prStatus: "added",
        match: "import",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  // The same answers come with their block of lines, `report` by its name.
  const byName = await fetch(
    `${prUrl}/definition?rev=${headOid}&side=RIGHT&path=src%2Freview%2Fscheduler.ts&line=5&column=6`,
  );
  // oxlint-disable-next-line no-unsafe-type-assertion -- the route's payload, as the client reads it
  const reportPayload = (await byName.json()) as DefinitionPayload;
  assert.equal(reportPayload.candidates.length, 2);
  const block = await fetch(
    `${prUrl}/definitions?rev=${headOid}&side=RIGHT&path=src%2Freview%2Fscheduler.ts&from=4&to=5`,
  );
  assert.equal(block.status, 200, await block.clone().text());
  assert.deepEqual(await block.json(), {
    answers: [
      { at: [[4, 16]], definition: payload1 },
      { at: [[5, 6]], definition: reportPayload },
    ],
  } satisfies DefinitionsPayload);
  for (const lines of [
    "from=0&to=4",
    "from=4",
    "from=5&to=4",
    "from=1&to=101",
    "from=1.5&to=9",
    "from=1&to=9&shownFor=-1",
  ]) {
    const refused = await fetch(`${prUrl}/definitions?rev=head&path=a.ts&${lines}`);
    assert.equal(refused.status, 400, lines);
  }

  // 2. Lookup `report` at line 5, col 6 of src/review/scheduler.ts at headOid:
  // finds both src/telemetry/reporter.ts (in diff) and src/review/job.ts
  const res2 = await fetch(
    `${prUrl}/definition?rev=${headOid}&side=RIGHT&path=src%2Freview%2Fscheduler.ts&line=5&column=6`,
  );
  assert.equal(res2.status, 200, await res2.clone().text());
  const payload2: unknown = await res2.json();
  assert.deepEqual(payload2, {
    name: "report",
    complete: true,
    candidates: [
      {
        path: "src/telemetry/reporter.ts",
        line: 1,
        kind: "function",
        name: "report",
        prStatus: "added",
        match: "name",
      },
      {
        path: "src/review/job.ts",
        line: 2,
        kind: "method",
        name: "report",
        prStatus: "none",
        match: "name",
      },
    ],
  } satisfies DefinitionPayload);

  // 3. Route honours `side` when `rev=head`: `side=LEFT` resolves against the scope's left/base rev
  // (`legacyRun` on line 2), while `side=RIGHT` resolves against the scope's right/head rev (`run` on line 3).
  const resSideLeft = await fetch(
    `${prUrl}/definition?rev=head&side=LEFT&path=src%2Freview%2Fscheduler.ts&line=2&column=16`,
  );
  assert.equal(resSideLeft.status, 200, await resSideLeft.clone().text());
  const payloadSideLeft: unknown = await resSideLeft.json();
  assert.deepEqual(payloadSideLeft, {
    name: "legacyRun",
    candidates: [
      {
        path: "src/review/scheduler.ts",
        line: 2,
        kind: "function",
        name: "legacyRun",
        prStatus: "modified",
        match: "scope",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  const resSideRight = await fetch(
    `${prUrl}/definition?rev=head&side=RIGHT&path=src%2Freview%2Fscheduler.ts&line=3&column=16`,
  );
  assert.equal(resSideRight.status, 200, await resSideRight.clone().text());
  const payloadSideRight: unknown = await resSideRight.json();
  assert.deepEqual(payloadSideRight, {
    name: "run",
    candidates: [
      {
        path: "src/review/scheduler.ts",
        line: 3,
        kind: "function",
        name: "run",
        prStatus: "modified",
        match: "scope",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  // 4. Invalid parameters return 400
  const badLine = await fetch(
    `${prUrl}/definition?rev=${headOid}&path=src%2Freview%2Fscheduler.ts&line=0&column=0`,
  );
  assert.equal(badLine.status, 400);

  const badCommit = await fetch(
    `${prUrl}/definition?rev=${"f".repeat(40)}&path=src%2Freview%2Fscheduler.ts&line=1&column=0`,
  );
  assert.equal(badCommit.status, 400);

  // 4b. A valid historic commit in the clone before `baseOid` (e.g. a pinned
  //     BlobPane opened via Blame) resolves definitions cleanly with prStatus "none".
  const historicRes = await fetch(
    `${prUrl}/definition?rev=${historicOid}&side=RIGHT&path=src%2Freview%2Fjob.ts&line=1&column=17`,
  );
  assert.equal(historicRes.status, 200, await historicRes.clone().text());
  const historicPayload: unknown = await historicRes.json();
  assert.deepEqual(historicPayload, {
    name: "Job",
    candidates: [
      {
        name: "Job",
        kind: "interface",
        path: "src/review/job.ts",
        line: 1,
        prStatus: "none",
        match: "scope",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  // 5. When the outline service is unavailable (a rejection, not a null
  //    outline), the route answers 503 outline_unavailable so the client
  //    treats it as retryable.
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const ghInterim = fakeGitHub(t);
  const interimServer: Server = await startServer({
    initial: null,
    port: 0,
    github: ghInterim.github,
    connectivity: ghInterim.connectivity,
    outlineFor: () => Promise.reject(new OutlineUnavailableError("simulated outage")),
  });
  t.after(() => interimServer.close());
  const interimAddr = interimServer.address();
  assert.ok(interimAddr && typeof interimAddr !== "string");
  const interimPrUrl = `http://127.0.0.1:${interimAddr.port}${prApiPath({ locator: builtLocator(ghInterim.account.host().host, { owner: "octo", repo: "defsmoke", number: 1 }) })}`;
  ghInterim.respond(
    rawPrResponse({
      id: "PR_defsmoke1",
      number: 1,
      title: "Definition smoke PR",
      body: "",
      url: "https://github.com/octo/defsmoke/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 10,
      deletions: 3,
      changedFiles: 3,
      commits: [
        {
          oid: headOid,
          messageHeadline: "head changes",
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "smoke" }],
        },
      ],
      files: [
        { path: "src/review/retry.ts", additions: 3, deletions: 0 },
        { path: "src/telemetry/reporter.ts", additions: 1, deletions: 0 },
        { path: "src/review/scheduler.ts", additions: 6, deletions: 3 },
      ],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:01:00Z",
    }),
  );
  const interimOpened = await fetch(`${interimPrUrl}/session`);
  assert.equal(interimOpened.status, 200);
  const interimRes = await fetch(
    `${interimPrUrl}/definition?rev=head&side=RIGHT&path=src%2Freview%2Fscheduler.ts&line=4&column=16`,
  );
  assert.equal(interimRes.status, 503);
  assert.deepEqual(await interimRes.json(), {
    error: "simulated outage",
    code: "outline_unavailable",
  });
});

void test("GET .../definition resolves same-file and cross-file candidates through real outlines", async (t) => {
  const root = tmpDir(t, "purr-definition-real-outline-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const originDir = join(root, "github.com", "octo", "defreal.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  mkdirSync(join(cloneDir, "src"), { recursive: true });
  writeFileSync(join(cloneDir, "src/README.md"), "scratch\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");

  writeFileSync(
    join(cloneDir, "src/app.ts"),
    [
      "export function helper(): number {",
      "  return 1;",
      "}",
      "export function caller(ext: Record<string, () => number>): number {",
      "  return helper() + ext.libOnly();",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(cloneDir, "src/lib.ts"),
    [
      "export function helper(): number {",
      "  return 2;",
      "}",
      "export function libOnly(): number {",
      "  return 3;",
      "}",
      "",
    ].join("\n"),
  );
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "add helper definitions");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);

  writeStateFile(stateDir, "octo/defreal", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  // No `outlineFor` override: the route drives its real adapter into
  // createHighlightSides.outline and the worker-backed outline extraction.
  const highlightService = new HighlightService({ cacheDir: join(root, "hl-cache"), poolSize: 1 });
  t.after(() => highlightService.stop());
  const resolveCalls: Array<{ blob: string; language: string; line: number; column: number }> = [];
  const origResolve = highlightService.resolve.bind(highlightService);
  highlightService.resolve = (blob, language, load, line, column, query) => {
    resolveCalls.push({ blob, language, line, column });
    return origResolve(blob, language, load, line, column, query);
  };
  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    highlightService,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const prUrl = `http://127.0.0.1:${address.port}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "defreal", number: 1 }) })}`;

  gh.respond(
    rawPrResponse({
      id: "PR_defreal1",
      number: 1,
      title: "Definition real outline PR",
      body: "",
      url: "https://github.com/octo/defreal/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 9,
      deletions: 0,
      changedFiles: 2,
      commits: [
        {
          oid: headOid,
          messageHeadline: "add helper definitions",
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "smoke" }],
        },
      ],
      files: [
        { path: "src/app.ts", additions: 6, deletions: 0 },
        { path: "src/lib.ts", additions: 3, deletions: 0 },
      ],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:01:00Z",
    }),
  );

  const opened = await fetch(`${prUrl}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());

  // What nobody has asked for yet is read by workers of the server's own, whoever
  // made the service it was given: that one stays free for what a reader opens.
  const ahead = await fetch(
    `${prUrl}/definitions?rev=${headOid}&side=RIGHT&path=src%2Fapp.ts&from=1&to=6`,
  );
  // oxlint-disable-next-line no-unsafe-type-assertion -- the route's payload, as the client reads it
  const { answers } = (await ahead.json()) as DefinitionsPayload;
  assert.ok(answers.some(({ definition }) => definition.name === "helper"));
  assert.equal(resolveCalls.length, 0);

  // 1. `helper()` usage on line 5 of src/app.ts is a proven same-file `module` binding.
  const res = await fetch(
    `${prUrl}/definition?rev=head&side=RIGHT&path=src%2Fapp.ts&line=5&column=9`,
  );
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), {
    name: "helper",
    candidates: [
      {
        path: "src/app.ts",
        line: 1,
        kind: "function",
        name: "helper",
        prStatus: "added",
        match: "scope",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  // 2. `ext.libOnly()` usage on line 5 (col 24) is a member on a local parameter (`chain.length > 1`),
  //    so it falls back to name matching and finds `src/lib.ts:4` via real git grep and worker-backed outline extraction.
  const crossRes = await fetch(
    `${prUrl}/definition?rev=head&side=RIGHT&path=src%2Fapp.ts&line=5&column=24`,
  );
  assert.equal(crossRes.status, 200, await crossRes.clone().text());
  assert.deepEqual(await crossRes.json(), {
    name: "libOnly",
    candidates: [
      {
        path: "src/lib.ts",
        line: 4,
        kind: "function",
        name: "libOnly",
        prStatus: "added",
        match: "name",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);
  assert.deepEqual(
    resolveCalls.map((c) => ({ language: c.language, line: c.line, column: c.column })),
    [
      { language: "typescript", line: 5, column: 9 },
      { language: "typescript", line: 5, column: 24 },
    ],
    "definitionRoute must wire resolveFor through HighlightService.resolve",
  );

  // When the outline service is stopped (transient failure), the route
  // responds with HTTP 503 outline_unavailable so the client treats it as retryable.
  await highlightService.stop();
  const unavailableRes = await fetch(
    `${prUrl}/definition?rev=head&side=RIGHT&path=src%2Fapp.ts&line=5&column=9`,
  );
  assert.equal(unavailableRes.status, 503, await unavailableRes.clone().text());
  assert.deepEqual(await unavailableRes.json(), {
    error: "Outline service is stopping",
    code: "outline_unavailable",
  });
});

void test("findDefinitions resolves this.clock, this.options (constructor parameter property), this.#secret, and same-file base class members without matching other classes or same-named locals", async () => {
  const source = [
    "export const DEFAULTS = { retries: 3 };", // 1
    "class UnrelatedWorker {", // 2
    "  private readonly clock: Clock;", // 3
    "  private readonly options: SchedulerOptions;", // 4
    "  protected readonly baseClock: Clock;", // 5
    "}", // 6
    "class BaseScheduler {", // 7
    "  protected readonly baseClock: Clock;", // 8
    "}", // 9
    "export class JobScheduler extends BaseScheduler {", // 10
    "  private readonly clock: Clock;", // 11
    "  #secret = 42;", // 12
    "  constructor(private readonly options: SchedulerOptions = DEFAULTS) {", // 13
    "    super();", // 14
    "  }", // 15
    "  run() {", // 16
    "    const clock = () => {};", // 17 (same-named local!)
    "    const options = () => {};", // 18 (same-named local!)
    "    return [this.clock, this.options, this.#secret, this.baseClock];", // 19
    "  }", // 20
    "}", // 21
  ].join("\n");

  const outline = makeOutline([
    makeSymbol("constant", "DEFAULTS", 1, 1),
    makeSymbol("class", "UnrelatedWorker", 2, 6, [
      makeSymbol("field", "clock", 3, 3),
      makeSymbol("field", "options", 4, 4),
      makeSymbol("field", "baseClock", 5, 5),
    ]),
    makeSymbol("class", "BaseScheduler", 7, 9, [makeSymbol("field", "baseClock", 8, 8)]),
    makeSymbol(
      "class",
      "JobScheduler",
      10,
      21,
      [
        makeSymbol("field", "clock", 11, 11),
        makeSymbol("field", "#secret", 12, 12),
        makeSymbol("method", "constructor", 13, 15, [makeSymbol("field", "options", 13, 13)]),
        makeSymbol("method", "run", 16, 20, [
          makeSymbol("function", "clock", 17, 17),
          makeSymbol("function", "options", 18, 18),
        ]),
      ],
      { inherits: ["BaseScheduler"] },
    ),
  ]);

  const deps = {
    fileText: () => Promise.resolve(source),
    outlineFor: () => Promise.resolve(outline),
    grepFiles: () => Promise.resolve(["src/scheduler.ts"]),
  };

  const line19 = source.split("\n")[18]!;

  // 1. `this.clock` -> field in the enclosing class JobScheduler (line 11), NOT UnrelatedWorker (line 3) and NOT local `clock` (line 17)
  const clockRes = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 19,
      column: line19.indexOf("this.clock") + "this.".length,
    },
    deps,
  );
  assert.deepEqual(clockRes, {
    name: "clock",
    candidates: [
      {
        path: "src/scheduler.ts",
        line: 11,
        kind: "field",
        name: "clock",
        prStatus: "none",
        match: "member",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  // 2. `this.options` -> constructor parameter property (line 13), NOT UnrelatedWorker (line 4) and NOT local `options` (line 18)
  const optionsRes = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 19,
      column: line19.indexOf("this.options") + "this.".length,
    },
    deps,
  );
  assert.deepEqual(optionsRes, {
    name: "options",
    candidates: [
      {
        path: "src/scheduler.ts",
        line: 13,
        kind: "field",
        name: "options",
        prStatus: "none",
        match: "member",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  // 3. `this.#secret` -> private field `#secret` in enclosing class (line 12)
  const secretRes = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 19,
      column: line19.indexOf("this.#secret") + "this.".length + 1,
    },
    deps,
  );
  assert.deepEqual(secretRes, {
    name: "#secret",
    candidates: [
      {
        path: "src/scheduler.ts",
        line: 12,
        kind: "field",
        name: "#secret",
        prStatus: "none",
        match: "member",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  // 4. `this.baseClock` -> field in same-file base class BaseScheduler (line 8), NOT UnrelatedWorker (line 5)
  const baseClockRes = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 19,
      column: line19.indexOf("this.baseClock") + "this.".length,
    },
    deps,
  );
  assert.deepEqual(baseClockRes, {
    name: "baseClock",
    candidates: [
      {
        path: "src/scheduler.ts",
        line: 8,
        kind: "field",
        name: "baseClock",
        prStatus: "none",
        match: "member",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);
});

void test("findDefinitions resolves Status.Active (same-file and imported enumMember across files) and DEFAULTS (constant), and a same-named local does not break them", async () => {
  const files: Record<string, string> = {
    "src/scheduler.ts": [
      'import { RemoteStatus } from "./status";', // 1
      'import { AliasedEnum as RenamedStatus } from "./aliasedStatus";', // 2
      "export const DEFAULTS = {", // 3
      "  maxRetries: 3,", // 4
      "  open() {},", // 5
      "};", // 6
      "enum OtherEnum {", // 7
      "  Active = 0,", // 8
      "}", // 9
      "export enum Status {", // 10
      "  Idle = 0,", // 11
      "  Active = 1,", // 12
      "}", // 13
      "function unrelatedScope() {", // 14
      "  const Active = () => {};", // 15
      "}", // 16
      "export class JobScheduler {", // 17
      "  constructor(private readonly options: SchedulerOptions = DEFAULTS) {}", // 18
      "  run() {", // 19
      "    const Active = () => {};", // 20 (same-named local!)
      "    return [Status.Active, RemoteStatus.Active, RenamedStatus.Ready, DEFAULTS, DEFAULTS.maxRetries, DEFAULTS.open];", // 21
      "  }", // 22
      "}", // 23
    ].join("\n"),
    "src/status.ts": [
      "export enum OtherRemote {", // 1
      "  Active = 'other',", // 2
      "}", // 3
      "export enum RemoteStatus {", // 4
      "  Idle = 'idle',", // 5
      "  Active = 'active',", // 6
      "}", // 7
    ].join("\n"),
    "src/aliasedStatus.ts": [
      "export enum AliasedEnum {", // 1
      "  Ready = 'ready',", // 2
      "}", // 3
    ].join("\n"),
  };

  const outlines: Record<string, ServerBlobOutline> = {
    "src/scheduler.ts": makeOutline(
      [
        makeSymbol(
          "constant",
          "DEFAULTS",
          3,
          6,
          [makeSymbol("field", "maxRetries", 4, 4), makeSymbol("method", "open", 5, 5)],
          { immutableObject: true },
        ),
        makeSymbol("enum", "OtherEnum", 7, 9, [makeSymbol("enumMember", "Active", 8, 8)]),
        makeSymbol("enum", "Status", 10, 13, [
          makeSymbol("enumMember", "Idle", 11, 11),
          makeSymbol("enumMember", "Active", 12, 12),
        ]),
        makeSymbol("function", "unrelatedScope", 14, 16, [
          makeSymbol("function", "Active", 15, 15),
        ]),
        makeSymbol("class", "JobScheduler", 17, 23, [
          makeSymbol("method", "constructor", 18, 18, [makeSymbol("field", "options", 18, 18)]),
          makeSymbol("method", "run", 19, 22, [makeSymbol("function", "Active", 20, 20)]),
        ]),
      ],
      {
        imports: [
          {
            local: "RemoteStatus",
            imported: "RemoteStatus",
            source: "./status",
          },
          {
            local: "RenamedStatus",
            imported: "AliasedEnum",
            source: "./aliasedStatus",
          },
        ],
      },
    ),
    "src/status.ts": makeOutline([
      makeSymbol("enum", "OtherRemote", 1, 3, [makeSymbol("enumMember", "Active", 2, 2)]),
      makeSymbol("enum", "RemoteStatus", 4, 7, [
        makeSymbol("enumMember", "Idle", 5, 5),
        makeSymbol("enumMember", "Active", 6, 6),
      ]),
    ]),
    "src/aliasedStatus.ts": makeOutline([
      makeSymbol("enum", "AliasedEnum", 1, 3, [makeSymbol("enumMember", "Ready", 2, 2)]),
    ]),
  };

  const realisticGrep = (_commit: string, word: string): Promise<readonly string[]> =>
    Promise.resolve(
      Object.entries(files)
        .filter(([, text]) => new RegExp(`\\b${word}\\b`).test(text))
        .map(([p]) => p),
    );

  const deps = {
    fileText: (_c: string, p: string) => Promise.resolve(files[p] ?? null),
    outlineFor: (_c: string, p: string) => Promise.resolve(outlines[p] ?? null),
    grepFiles: realisticGrep,
  };

  const line18 = files["src/scheduler.ts"]!.split("\n")[17]!;
  const line21 = files["src/scheduler.ts"]!.split("\n")[20]!;

  // 1. Same-file `Status.Active` -> enumMember under Status (line 12), NOT OtherEnum.Active (line 8) and NOT local Active (line 20)
  const sameFileEnumRes = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 21,
      column: line21.indexOf("Status.Active") + "Status.".length,
    },
    deps,
  );
  assert.deepEqual(sameFileEnumRes, {
    name: "Active",
    candidates: [
      {
        path: "src/scheduler.ts",
        line: 12,
        kind: "enumMember",
        name: "Active",
        prStatus: "none",
        match: "member",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  // 2. Imported `RemoteStatus.Active` across files -> enumMember under RemoteStatus in src/status.ts (line 6), NOT OtherRemote.Active (line 2) or same-file Active
  const importedEnumRes = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 21,
      column: line21.indexOf("RemoteStatus.Active") + "RemoteStatus.".length,
    },
    deps,
  );
  assert.deepEqual(importedEnumRes, {
    name: "Active",
    candidates: [
      {
        path: "src/status.ts",
        line: 6,
        kind: "enumMember",
        name: "Active",
        prStatus: "none",
        match: "member",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  // 3. Aliased imported enum `RenamedStatus.Ready` -> enumMember under AliasedEnum in src/aliasedStatus.ts (line 2)
  const aliasedEnumRes = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 21,
      column: line21.indexOf("RenamedStatus.Ready") + "RenamedStatus.".length,
    },
    deps,
  );
  assert.deepEqual(aliasedEnumRes, {
    name: "Ready",
    candidates: [
      {
        path: "src/aliasedStatus.ts",
        line: 2,
        kind: "enumMember",
        name: "Ready",
        prStatus: "none",
        match: "member",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  // 4. `DEFAULTS` in constructor default parameter -> top-level constant DEFAULTS (line 3), not broken by unrelatedScope's local DEFAULTS (line 15)
  const defaultsCtorRes = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 18,
      column: line18.indexOf("DEFAULTS"),
    },
    deps,
  );
  assert.deepEqual(defaultsCtorRes, {
    name: "DEFAULTS",
    candidates: [
      {
        path: "src/scheduler.ts",
        line: 3,
        kind: "constant",
        name: "DEFAULTS",
        prStatus: "none",
        match: "scope",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  // 5. `DEFAULTS.maxRetries` (object-literal data property) and `DEFAULTS.open` (object-literal method)
  const defaultsPropRes = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 21,
      column: line21.indexOf("DEFAULTS.maxRetries") + "DEFAULTS.".length,
    },
    deps,
  );
  assert.deepEqual(defaultsPropRes, {
    name: "maxRetries",
    candidates: [
      {
        path: "src/scheduler.ts",
        line: 4,
        kind: "field",
        name: "maxRetries",
        prStatus: "none",
        match: "member",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);

  const defaultsMethodRes = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 21,
      column: line21.indexOf("DEFAULTS.open") + "DEFAULTS.".length,
    },
    deps,
  );
  assert.deepEqual(defaultsMethodRes, {
    name: "open",
    candidates: [
      {
        path: "src/scheduler.ts",
        line: 5,
        kind: "method",
        name: "open",
        prStatus: "none",
        match: "member",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);
});

void test("object-literal method `this` vs arrow `this` vs plain function `this`, `super` fallback to name match, and strict `#clock` vs `clock` separation", async () => {
  const files: Record<string, string> = {
    "src/base.ts": [
      "export class RemoteBase {", // 1
      "  step() {}", // 2
      "}", // 3
    ].join("\n"),
    "src/scheduler.ts": [
      'import { RemoteBase } from "./base";', // 1
      "class LocalBase extends RemoteBase {", // 2
      "  pump() {}", // 3
      "}", // 4
      "export class JobScheduler extends LocalBase {", // 5
      "  clock() {}", // 6 (public clock)
      "  #clock = 1;", // 7 (private #clock)
      "  onlyPublic = 2;", // 8
      "  #onlyPrivate = 3;", // 9
      "  pump() {", // 10 (overrides LocalBase.pump)
      "    super.pump();", // 11 (`super` gives unresolved -> match: 'name')
      "    this.step();", // 12 (resolves through LocalBase -> imported RemoteBase.step in src/base.ts:2!)
      "    const obj = {", // 13
      "      clock() {},", // 14 (object-literal method!)
      "      tick() {", // 15 (object-literal method: `this` gives unresolved -> match: 'name'!)
      "        return this.clock();", // 16
      "      },", // 17
      "      arrowTick: () => {", // 18 (arrow property: `this` is inherited from `pump` -> JobScheduler!)
      "        return this.clock();", // 19 -> line 6
      "      },", // 20
      "    };", // 21
      "    function plainFn() {", // 22 (plain function: `this` is unknown -> by-name fallback)
      "      return this.clock();", // 23 -> by-name fallback (match: 'name')
      "    }", // 24
      "    return [this.#clock, this.clock, this.#onlyPublic, this.onlyPrivate];", // 25
      "  }", // 26
      "}", // 27
    ].join("\n"),
  };

  const outlines: Record<string, ServerBlobOutline> = {
    "src/base.ts": makeOutline([
      makeSymbol("class", "RemoteBase", 1, 3, [makeSymbol("method", "step", 2, 2)]),
    ]),
    "src/scheduler.ts": makeOutline(
      [
        makeSymbol("class", "LocalBase", 2, 4, [makeSymbol("method", "pump", 3, 3)], {
          inherits: ["RemoteBase"],
        }),
        makeSymbol(
          "class",
          "JobScheduler",
          5,
          27,
          [
            makeSymbol("method", "clock", 6, 6),
            makeSymbol("field", "#clock", 7, 7),
            makeSymbol("field", "onlyPublic", 8, 8),
            makeSymbol("field", "#onlyPrivate", 9, 9),
            makeSymbol("method", "pump", 10, 26, [
              makeSymbol("method", "clock", 14, 14),
              makeSymbol("method", "tick", 15, 17),
              makeSymbol("property", "arrowTick", 18, 20),
              makeSymbol("function", "plainFn", 22, 24),
            ]),
          ],
          { inherits: ["LocalBase"] },
        ),
      ],
      {
        imports: [
          {
            local: "RemoteBase",
            imported: "RemoteBase",
            source: "./base",
          },
        ],
      },
    ),
  };

  const deps = {
    fileText: (_c: string, p: string) => Promise.resolve(files[p] ?? null),
    outlineFor: (_c: string, p: string) => Promise.resolve(outlines[p] ?? null),
    grepFiles: () => Promise.resolve(["src/scheduler.ts", "src/base.ts"]),
  };

  const lines = files["src/scheduler.ts"]!.split("\n");

  // 1a. `this.clock()` inside object-literal method `tick()` (line 16) -> gives `unresolved` -> falls back to `match: "name"`
  const objMethodThis = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 16,
      column: lines[15]!.indexOf("this.clock") + "this.".length,
    },
    deps,
  );
  assert.equal(objMethodThis.candidates.length, 2);
  assert.ok(objMethodThis.candidates.every((c) => c.match === "name"));

  // 1b. `this.clock()` inside arrow function `arrowTick` (line 19) -> inherits `this` from `pump()` -> resolves to JobScheduler.clock at line 6
  const arrowThis = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 19,
      column: lines[18]!.indexOf("this.clock") + "this.".length,
    },
    deps,
  );
  assert.deepEqual(arrowThis.candidates, [
    {
      path: "src/scheduler.ts",
      line: 6,
      kind: "method",
      name: "clock",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 1c. `this.clock()` inside plain function `plainFn` (line 23) -> `this` is unknown -> falls back to by-name (`match: "name"`)
  const plainFnThis = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 23,
      column: lines[22]!.indexOf("this.clock") + "this.".length,
    },
    deps,
  );
  assert.equal(plainFnThis.candidates.length, 2);
  assert.ok(plainFnThis.candidates.every((c) => c.match === "name"));

  // 2a. `super.pump()` (line 11) -> `super` gives unresolved -> falls back to `match: "name"`
  const superSameFile = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 11,
      column: lines[10]!.indexOf("super.pump") + "super.".length,
    },
    deps,
  );
  assert.ok(superSameFile.candidates.length > 0);
  assert.ok(superSameFile.candidates.every((c) => c.match === "name"));

  // 2b. `this.step()` (line 12) -> follows `inherits` chain (`JobScheduler` -> `LocalBase` -> imported `RemoteBase.step` in src/base.ts:2)
  const inheritedImported = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 12,
      column: lines[11]!.indexOf("this.step") + "this.".length,
    },
    deps,
  );
  assert.deepEqual(inheritedImported.candidates, [
    {
      path: "src/base.ts",
      line: 2,
      kind: "method",
      name: "step",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 5. `this.#clock` matches ONLY `#clock` (line 7), `this.clock` matches ONLY `clock` (line 6);
  //    `this.#onlyPublic` finds nothing (does not match public `onlyPublic`), and
  //    `this.onlyPrivate` does not match `#onlyPrivate`.
  const line25 = lines[24]!;
  const privClock = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 25,
      column: line25.indexOf("this.#clock") + "this.".length,
    },
    deps,
  );
  assert.deepEqual(privClock.candidates, [
    {
      path: "src/scheduler.ts",
      line: 7,
      kind: "field",
      name: "#clock",
      prStatus: "none",
      match: "member",
    },
  ]);

  const pubClock = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 25,
      column: line25.indexOf("this.clock") + "this.".length,
    },
    deps,
  );
  assert.deepEqual(pubClock.candidates, [
    {
      path: "src/scheduler.ts",
      line: 6,
      kind: "method",
      name: "clock",
      prStatus: "none",
      match: "member",
    },
  ]);

  const bogusPriv = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 25,
      column: line25.indexOf("this.#onlyPublic") + "this.".length,
    },
    deps,
  );
  assert.deepEqual(bogusPriv.candidates, []);

  const bogusPub = await findDefinitions(
    {
      commit: "c",
      path: "src/scheduler.ts",
      line: 25,
      column: line25.indexOf("this.onlyPrivate") + "this.".length,
    },
    deps,
  );
  assert.deepEqual(bogusPub.candidates, []);
});

void test("aliased re-export (`export { A as B } from`), differently named default class (`export default class Foo`), and nested vs direct object properties (`CONFIG.timeout` vs `CONFIG.nested.timeout`) locally and across imports", async () => {
  const files: Record<string, string> = {
    "src/app.ts": [
      'import { Status } from "./barrel";', // 1
      'import Client from "./client";', // 2
      'import { CONFIG } from "./config";', // 3
      "export const LOCAL_CONFIG = {", // 4
      "  nested: {", // 5
      "    timeout: 100,", // 6
      "  },", // 7
      "  timeout: 500,", // 8
      "};", // 9
      "export function run() {", // 10
      "  return [Status.Active, Client.create, Client, LOCAL_CONFIG.timeout, LOCAL_CONFIG.nested.timeout, CONFIG.timeout, CONFIG.nested.timeout];", // 11
      "}", // 12
    ].join("\n"),
    "src/barrel.ts": 'export { RealStatus as Status } from "./status";\n',
    "src/status.ts": [
      "export enum RealStatus {", // 1
      "  Active = 1,", // 2
      "}", // 3
    ].join("\n"),
    "src/client.ts": [
      "export default class InternalClient {", // 1
      "  static create() {}", // 2
      "}", // 3
    ].join("\n"),
    "src/config.ts": [
      "export const CONFIG = {", // 1
      "  nested: {", // 2
      "    timeout: 250,", // 3
      "  },", // 4
      "  timeout: 1000,", // 5
      "};", // 6
    ].join("\n"),
    "src/unrelated.ts": [
      "export enum Status {", // 1
      "  Active = 999,", // 2
      "}", // 3
      "export class Client {", // 4
      "  static create() {}", // 5
      "}", // 6
    ].join("\n"),
  };

  const outlines: Record<string, ServerBlobOutline> = {
    "src/app.ts": makeOutline(
      [
        makeSymbol(
          "constant",
          "LOCAL_CONFIG",
          4,
          9,
          [
            makeSymbol("field", "nested", 5, 7, [makeSymbol("field", "timeout", 6, 6)], {
              immutableObject: true,
            }),
            makeSymbol("field", "timeout", 8, 8),
          ],
          { immutableObject: true },
        ),
        makeSymbol("function", "run", 10, 12),
      ],
      {
        imports: [
          { local: "Status", imported: "Status", source: "./barrel" },
          { local: "Client", imported: "default", source: "./client" },
          { local: "CONFIG", imported: "CONFIG", source: "./config" },
        ],
      },
    ),
    "src/barrel.ts": makeOutline([], {
      exports: [{ exported: "Status", local: "RealStatus", source: "./status" }],
    }),
    "src/status.ts": makeOutline([
      makeSymbol("enum", "RealStatus", 1, 3, [makeSymbol("enumMember", "Active", 2, 2)]),
    ]),
    "src/client.ts": makeOutline([
      makeSymbol("class", "InternalClient", 1, 3, [
        makeSymbol("method", "create", 2, 2, [], { static: true }),
      ]),
    ]),
    "src/config.ts": makeOutline([
      makeSymbol(
        "constant",
        "CONFIG",
        1,
        6,
        [
          makeSymbol("field", "nested", 2, 4, [makeSymbol("field", "timeout", 3, 3)], {
            immutableObject: true,
          }),
          makeSymbol("field", "timeout", 5, 5),
        ],
        { immutableObject: true },
      ),
    ]),
    "src/unrelated.ts": makeOutline([
      makeSymbol("enum", "Status", 1, 3, [makeSymbol("enumMember", "Active", 2, 2)]),
      makeSymbol("class", "Client", 4, 6, [makeSymbol("method", "create", 5, 5)]),
    ]),
  };

  const realisticGrep = (_commit: string, word: string): Promise<readonly string[]> =>
    Promise.resolve(
      Object.entries(files)
        .filter(([, text]) => new RegExp(`\\b${word}\\b`).test(text))
        .map(([p]) => p),
    );

  const deps = {
    fileText: (_c: string, p: string) => Promise.resolve(files[p] ?? null),
    outlineFor: (_c: string, p: string) => Promise.resolve(outlines[p] ?? null),
    grepFiles: realisticGrep,
  };

  const line11 = files["src/app.ts"]!.split("\n")[10]!;

  // 3a. `Status.Active` through aliased re-export (`export { RealStatus as Status } from "./status"`)
  //     resolves to src/status.ts:2, NEVER displaced by src/unrelated.ts's `Status.Active`!
  const reExportEnum = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 11,
      column: line11.indexOf("Status.Active") + "Status.".length,
    },
    deps,
  );
  assert.deepEqual(reExportEnum.candidates, [
    {
      path: "src/status.ts",
      line: 2,
      kind: "enumMember",
      name: "Active",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 3b. `Client.create` on default-imported `export default class InternalClient`
  //     resolves to src/client.ts:2, NEVER displaced by src/unrelated.ts's `Client.create`!
  const defaultClassMember = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 11,
      column: line11.indexOf("Client.create") + "Client.".length,
    },
    deps,
  );
  assert.deepEqual(defaultClassMember.candidates, [
    {
      path: "src/client.ts",
      line: 2,
      kind: "method",
      name: "create",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 3c. Bare `Client` resolves to `InternalClient` in src/client.ts:1 (`match: "import"`) first
  const bareDefaultClass = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 11,
      column: line11.indexOf(", Client,") + 2,
    },
    deps,
  );
  assert.deepEqual(bareDefaultClass.candidates[0], {
    path: "src/client.ts",
    line: 1,
    kind: "class",
    name: "InternalClient",
    prStatus: "none",
    match: "import",
  });

  // 4a. Local `LOCAL_CONFIG.timeout` picks depth-1 `timeout` (line 8), NOT `LOCAL_CONFIG.nested.timeout` (line 6)
  const localDirectTimeout = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 11,
      column: line11.indexOf("LOCAL_CONFIG.timeout") + "LOCAL_CONFIG.".length,
    },
    deps,
  );
  assert.deepEqual(localDirectTimeout.candidates, [
    {
      path: "src/app.ts",
      line: 8,
      kind: "field",
      name: "timeout",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 4b. Local `LOCAL_CONFIG.nested.timeout` walks the chain to line 6
  const localNestedTimeout = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 11,
      column: line11.indexOf("LOCAL_CONFIG.nested.timeout") + "LOCAL_CONFIG.nested.".length,
    },
    deps,
  );
  assert.deepEqual(localNestedTimeout.candidates, [
    {
      path: "src/app.ts",
      line: 6,
      kind: "field",
      name: "timeout",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 4c. Imported `CONFIG.timeout` picks depth-1 `timeout` in src/config.ts (line 5), NOT `CONFIG.nested.timeout` (line 3)
  const importedDirectTimeout = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 11,
      column: line11.indexOf(", CONFIG.timeout") + ", CONFIG.".length,
    },
    deps,
  );
  assert.deepEqual(importedDirectTimeout.candidates, [
    {
      path: "src/config.ts",
      line: 5,
      kind: "field",
      name: "timeout",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 4d. Imported `CONFIG.nested.timeout` walks the chain in src/config.ts to line 3
  const importedNestedTimeout = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 11,
      column: line11.indexOf(", CONFIG.nested.timeout") + ", CONFIG.nested.".length,
    },
    deps,
  );
  assert.deepEqual(importedNestedTimeout.candidates, [
    {
      path: "src/config.ts",
      line: 3,
      kind: "field",
      name: "timeout",
      prStatus: "none",
      match: "member",
    },
  ]);
});

void test("proven imports/exports and object keys: namespace import, star re-export, unexported name is not an import match, this.options.x, and spread objects make no structural claim", async () => {
  const files: Record<string, string> = {
    "src/caller.ts": [
      'import * as ns from "./nsMod";', // 1
      'import { starExported, unexportedSecret } from "./barrel";', // 2
      "export const DEFAULTS = {", // 3
      "  maxRetries: 3,", // 4
      "  nested: {", // 5
      "    timeout: 150,", // 6
      "  },", // 7
      "};", // 8
      "export const SPREAD_CONFIG = {", // 9
      "  ...baseConfig,", // 10
      "  spreadKey: 42,", // 11
      "};", // 12
      "export class JobScheduler {", // 13
      "  constructor(private readonly options: SchedulerOptions = DEFAULTS) {}", // 14
      "  run() {", // 15
      "    return [ns.exportedFn, ns.NsEnum.Ready, ns.privateHelper, starExported, unexportedSecret, this.options.maxRetries, this.options.nested.timeout, SPREAD_CONFIG.spreadKey];", // 16
      "  }", // 17
      "}", // 18
    ].join("\n"),
    "src/nsMod.ts": [
      "export function exportedFn() {}", // 1
      "function privateHelper() {}", // 2 (NOT exported!)
      "export enum NsEnum {", // 3
      "  Ready = 1,", // 4
      "}", // 5
    ].join("\n"),
    "src/barrel.ts": [
      'export * from "./starTarget";', // 1
      "function unexportedSecret() {}", // 2 (NOT exported!)
    ].join("\n"),
    "src/starTarget.ts": [
      "export function starExported() {}", // 1
      "function unexportedSecret() {}", // 2 (NOT exported here either!)
    ].join("\n"),
  };

  const outlines: Record<string, ServerBlobOutline> = {
    "src/caller.ts": makeOutline(
      [
        makeSymbol(
          "constant",
          "DEFAULTS",
          3,
          8,
          [
            makeSymbol("field", "maxRetries", 4, 4),
            makeSymbol("field", "nested", 5, 7, [makeSymbol("field", "timeout", 6, 6)], {
              immutableObject: true,
            }),
          ],
          { immutableObject: true },
        ),
        makeSymbol(
          "constant",
          "SPREAD_CONFIG",
          9,
          12,
          [makeSymbol("field", "spreadKey", 11, 11)],
          true, // hasSpread: true!
        ),
        makeSymbol("class", "JobScheduler", 13, 18, [
          makeSymbol("method", "constructor", 14, 14, [
            makeSymbol("field", "options", 14, 14, [], { initializerIdent: "DEFAULTS" }),
          ]),
          makeSymbol("method", "run", 15, 17),
        ]),
      ],
      {
        imports: [
          { local: "ns", imported: "*", source: "./nsMod" },
          {
            local: "starExported",
            imported: "starExported",
            source: "./barrel",
          },
          {
            local: "unexportedSecret",
            imported: "unexportedSecret",
            source: "./barrel",
          },
        ],
      },
    ),
    "src/nsMod.ts": makeOutline([
      makeSymbol("function", "exportedFn", 1, 1),
      makeSymbol("function", "privateHelper", 2, 2),
      makeSymbol("enum", "NsEnum", 3, 5, [makeSymbol("enumMember", "Ready", 4, 4)]),
    ]),
    "src/barrel.ts": makeOutline([makeSymbol("function", "unexportedSecret", 2, 2)], {
      exports: [{ exported: "*", source: "./starTarget" }],
    }),
    "src/starTarget.ts": makeOutline([
      makeSymbol("function", "starExported", 1, 1),
      makeSymbol("function", "unexportedSecret", 2, 2),
    ]),
  };

  const realisticGrep = (_commit: string, word: string): Promise<readonly string[]> =>
    Promise.resolve(
      Object.entries(files)
        .filter(([, text]) => new RegExp(`\\b${word}\\b`).test(text))
        .map(([p]) => p),
    );

  const deps = {
    fileText: (_c: string, p: string) => Promise.resolve(files[p] ?? null),
    outlineFor: (_c: string, p: string) => Promise.resolve(outlines[p] ?? null),
    grepFiles: realisticGrep,
  };

  const line16 = files["src/caller.ts"]!.split("\n")[15]!;

  // 1. Namespace import `ns.exportedFn` -> proven export in src/nsMod.ts:1 (`match: "member"`)
  const nsFnRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 16,
      column: line16.indexOf("ns.exportedFn") + "ns.".length,
    },
    deps,
  );
  assert.deepEqual(nsFnRes.candidates, [
    {
      path: "src/nsMod.ts",
      line: 1,
      kind: "function",
      name: "exportedFn",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 2. Namespace import nested container `ns.NsEnum.Ready` -> enumMember Ready in src/nsMod.ts:4 (`match: "member"`)
  const nsEnumRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 16,
      column: line16.indexOf("ns.NsEnum.Ready") + "ns.NsEnum.".length,
    },
    deps,
  );
  assert.deepEqual(nsEnumRes.candidates, [
    {
      path: "src/nsMod.ts",
      line: 4,
      kind: "enumMember",
      name: "Ready",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 3. Namespace access to UNEXPORTED `ns.privateHelper` -> NOT a proven member match; falls back to `match: "name"`
  const nsUnexportedRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 16,
      column: line16.indexOf("ns.privateHelper") + "ns.".length,
    },
    deps,
  );
  assert.deepEqual(nsUnexportedRes.candidates, [
    {
      path: "src/nsMod.ts",
      line: 2,
      kind: "function",
      name: "privateHelper",
      prStatus: "none",
      match: "name",
    },
  ]);

  // 4. `starExported` via `export * from "./starTarget"` -> proven `match: "import"` in src/starTarget.ts:1
  const starExportRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 16,
      column: line16.indexOf("starExported"),
    },
    deps,
  );
  assert.deepEqual(starExportRes.candidates, [
    {
      path: "src/starTarget.ts",
      line: 1,
      kind: "function",
      name: "starExported",
      prStatus: "none",
      match: "import",
    },
  ]);

  // 5. Unexported name `unexportedSecret` (imported from `./barrel`, which does NOT export it)
  //    must NOT be claimed as `match: "import"` — every candidate is `match: "name"`!
  const unexportedRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 16,
      column: line16.indexOf("unexportedSecret"),
    },
    deps,
  );
  assert.ok(unexportedRes.candidates.length > 0);
  assert.ok(
    unexportedRes.candidates.every((c) => c.match === "name"),
    `expected all candidates for unexportedSecret to have match: "name", got ${JSON.stringify(unexportedRes.candidates)}`,
  );

  // 6. `this.options.maxRetries` and `this.options.nested.timeout` where `options` is initialized to `= DEFAULTS`
  const thisOptionsProp = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 16,
      column: line16.indexOf("this.options.maxRetries") + "this.options.".length,
    },
    deps,
  );
  assert.deepEqual(thisOptionsProp.candidates, [
    {
      path: "src/caller.ts",
      line: 4,
      kind: "field",
      name: "maxRetries",
      prStatus: "none",
      match: "member",
    },
  ]);

  const thisOptionsNestedProp = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 16,
      column: line16.indexOf("this.options.nested.timeout") + "this.options.nested.".length,
    },
    deps,
  );
  assert.deepEqual(thisOptionsNestedProp.candidates, [
    {
      path: "src/caller.ts",
      line: 6,
      kind: "field",
      name: "timeout",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 7. Spread object (`SPREAD_CONFIG.spreadKey` where `SPREAD_CONFIG.hasSpread === true`)
  //    makes NO structural `match: "member"` claim; falls back to `match: "name"`!
  const spreadPropRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 16,
      column: line16.indexOf("SPREAD_CONFIG.spreadKey") + "SPREAD_CONFIG.".length,
    },
    deps,
  );
  assert.deepEqual(spreadPropRes.candidates, [
    {
      path: "src/caller.ts",
      line: 11,
      kind: "field",
      name: "spreadKey",
      prStatus: "none",
      match: "name",
    },
  ]);
});

void test("non-bare field initialiser `options = DEFAULTS.nested`, conflicting `export *` across two modules, and shadowed imports (`const ns = ...`, parameter/local shadowing bare import) fall back to `match: 'name'`", async () => {
  const files: Record<string, string> = {
    "src/app.ts": [
      'import * as ns from "./lib";', // 1
      'import * as barrelNs from "./barrel";', // 2
      'import { conflictFn, directWins } from "./barrel";', // 3
      'import { shadowedBare } from "./lib";', // 4
      "export const DEFAULTS = {", // 5
      "  x: 1,", // 6
      "  nested: {", // 7
      "    x: 2,", // 8
      "  },", // 9
      "};", // 10
      "export class JobScheduler {", // 11
      "  private readonly options = DEFAULTS.nested;", // 12 (non-bare initialiser!)
      "  run() {", // 13
      "    const ns = { x: 2 };", // 14 (shadows `import * as ns`!)
      "    return [this.options.x, ns.x, barrelNs.conflictFn, conflictFn, barrelNs.directWins, directWins];", // 15
      "  }", // 16
      "  other(shadowedBare: number) {", // 17 (parameter shadows `import { shadowedBare }`!)
      "    return shadowedBare;", // 18
      "  }", // 19
      "}", // 20
    ].join("\n"),
    "src/lib.ts": [
      "export const x = 10;", // 1
      "export function shadowedBare() {}", // 2
    ].join("\n"),
    "src/barrel.ts": [
      'export * from "./a";', // 1
      'export * from "./b";', // 2
      "export function directWins() {}", // 3
    ].join("\n"),
    "src/a.ts": [
      "export function conflictFn() {}", // 1
      "export function directWins() {}", // 2
    ].join("\n"),
    "src/b.ts": [
      "export function conflictFn() {}", // 1
    ].join("\n"),
  };

  const outlines: Record<string, ServerBlobOutline> = {
    "src/app.ts": makeOutline(
      [
        makeSymbol("constant", "DEFAULTS", 5, 10, [
          makeSymbol("field", "x", 6, 6),
          makeSymbol("field", "nested", 7, 9, [makeSymbol("field", "x", 8, 8)]),
        ]),
        makeSymbol("class", "JobScheduler", 11, 20, [
          makeSymbol("field", "options", 12, 12),
          makeSymbol("method", "run", 13, 16),
          makeSymbol("method", "other", 17, 19),
        ]),
      ],
      {
        imports: [
          { local: "ns", imported: "*", source: "./lib" },
          { local: "barrelNs", imported: "*", source: "./barrel" },
          {
            local: "conflictFn",
            imported: "conflictFn",
            source: "./barrel",
          },
          {
            local: "directWins",
            imported: "directWins",
            source: "./barrel",
          },
          {
            local: "shadowedBare",
            imported: "shadowedBare",
            source: "./lib",
          },
        ],
      },
    ),
    "src/lib.ts": makeOutline([
      makeSymbol("constant", "x", 1, 1),
      makeSymbol("function", "shadowedBare", 2, 2),
    ]),
    "src/barrel.ts": makeOutline([makeSymbol("function", "directWins", 3, 3)], {
      exports: [
        { exported: "*", source: "./a" },
        { exported: "*", source: "./b" },
      ],
    }),
    "src/a.ts": makeOutline([
      makeSymbol("function", "conflictFn", 1, 1),
      makeSymbol("function", "directWins", 2, 2),
    ]),
    "src/b.ts": makeOutline([makeSymbol("function", "conflictFn", 1, 1)]),
  };

  const realisticGrep = (_commit: string, word: string): Promise<readonly string[]> =>
    Promise.resolve(
      Object.entries(files)
        .filter(([, text]) => new RegExp(`\\b${word}\\b`).test(text))
        .map(([p]) => p),
    );

  const deps = {
    fileText: (_c: string, p: string) => Promise.resolve(files[p] ?? null),
    outlineFor: (_c: string, p: string) => Promise.resolve(outlines[p] ?? null),
    grepFiles: realisticGrep,
  };

  const line15 = files["src/app.ts"]!.split("\n")[14]!;
  const line18 = files["src/app.ts"]!.split("\n")[17]!;

  // 1. `options = DEFAULTS.nested;` (non-bare initialiser): `this.options.x` must NOT
  //    claim `DEFAULTS.x` (line 6) as a proven `match: "member"`; all candidates fall back to `match: "name"`.
  const nonBareInitRes = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 15,
      column: line15.indexOf("this.options.x") + "this.options.".length,
    },
    deps,
  );
  assert.ok(nonBareInitRes.candidates.length > 0);
  assert.ok(
    nonBareInitRes.candidates.every((c) => c.match === "name"),
    `expected non-bare field initialiser to fall back to match: "name", got ${JSON.stringify(nonBareInitRes.candidates)}`,
  );

  // 2a. Conflicting `export *` (`a.ts` and `b.ts` both export `conflictFn`):
  //     `barrelNs.conflictFn` and bare `conflictFn` must make NO proven claim (`match: "name"` only).
  const nsConflictRes = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 15,
      column: line15.indexOf("barrelNs.conflictFn") + "barrelNs.".length,
    },
    deps,
  );
  assert.ok(nsConflictRes.candidates.length > 0);
  assert.ok(
    nsConflictRes.candidates.every((c) => c.match === "name"),
    `expected conflicting star export barrelNs.conflictFn to fall back to match: "name", got ${JSON.stringify(nsConflictRes.candidates)}`,
  );

  const bareConflictRes = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 15,
      column: line15.indexOf(", conflictFn,") + 2,
    },
    deps,
  );
  assert.ok(bareConflictRes.candidates.length > 0);
  assert.ok(
    bareConflictRes.candidates.every((c) => c.match === "name"),
    `expected conflicting star export conflictFn to fall back to match: "name", got ${JSON.stringify(bareConflictRes.candidates)}`,
  );

  // 2b. Direct export in `barrel.ts` itself (`directWins`) still wins over `export *`!
  const nsDirectWinsRes = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 15,
      column: line15.indexOf("barrelNs.directWins") + "barrelNs.".length,
    },
    deps,
  );
  assert.deepEqual(nsDirectWinsRes.candidates, [
    {
      path: "src/barrel.ts",
      line: 3,
      kind: "function",
      name: "directWins",
      prStatus: "none",
      match: "member",
    },
  ]);

  const bareDirectWinsRes = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 15,
      column: line15.indexOf(", directWins]") + 2,
    },
    deps,
  );
  assert.equal(bareDirectWinsRes.candidates[0]?.path, "src/barrel.ts");
  assert.equal(bareDirectWinsRes.candidates[0]?.line, 3);
  assert.equal(bareDirectWinsRes.candidates[0]?.match, "import");

  // 3a. Shadowed namespace import (`import * as ns` + local `const ns = { x: 2 }`):
  //     `ns.x` must NOT claim `lib.ts`'s `x` as `match: "member"`; falls back to `match: "name"`.
  const shadowedNsRes = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 15,
      column: line15.indexOf(", ns.x") + ", ns.".length,
    },
    deps,
  );
  assert.ok(shadowedNsRes.candidates.length > 0);
  assert.ok(
    shadowedNsRes.candidates.every((c) => c.match === "name"),
    `expected shadowed ns.x to fall back to match: "name", got ${JSON.stringify(shadowedNsRes.candidates)}`,
  );

  // 3b. Shadowed bare import (`import { shadowedBare }` + parameter `other(shadowedBare: number)`):
  //     `shadowedBare` must NOT claim `lib.ts`'s `shadowedBare` as `match: "import"`; falls back to `match: "name"`.
  const shadowedBareRes = await findDefinitions(
    {
      commit: "c",
      path: "src/app.ts",
      line: 18,
      column: line18.indexOf("shadowedBare"),
    },
    deps,
  );
  assert.ok(shadowedBareRes.candidates.length > 0);
  assert.ok(
    shadowedBareRes.candidates.every((c) => c.match === "name"),
    `expected shadowed bare import to fall back to match: "name", got ${JSON.stringify(shadowedBareRes.candidates)}`,
  );
});

void test("AST declaration counts: OPTIONS parameter shadowing same-file constant, multiline destructuring shadowing import, import and shadowing parameter on same line, and parse-error files make no proven claim", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });

  const files: Record<string, string> = {
    "src/optionsShadow.ts": [
      "const OPTIONS = { x: 1 };", // 1
      "function run(OPTIONS: { x: number }) {", // 2
      "  return OPTIONS.x;", // 3
      "}", // 4
    ].join("\n"),
    "src/multilineDestruct.ts": [
      'import * as ns from "./lib";', // 1
      "export function run(input: { ns: { x: number } }) {", // 2
      "  const {", // 3
      "    ns", // 4
      "  } = input;", // 5
      "  return ns.x;", // 6
      "}", // 7
    ].join("\n"),
    "src/sameLineShadow.ts": [
      'import { sameLineFn } from "./lib"; export function run(sameLineFn: number) { return sameLineFn; }', // 1
    ].join("\n"),
    "src/lib.ts": [
      "export const x = 42;", // 1
      "export function sameLineFn() {}", // 2
    ].join("\n"),
  };

  const outlines: Record<string, ServerBlobOutline> = {};
  for (const [p, text] of Object.entries(files)) {
    const extracted = await engine.extractOutline(text, "typescript");
    assert.ok(extracted, `expected outline for ${p}`);
    outlines[p] = {
      blob: "b".repeat(40),
      language: "typescript",
      symbols: Array.from(extracted),
      ...(extracted.imports !== undefined ? { imports: extracted.imports } : {}),
      ...(extracted.exports !== undefined ? { exports: extracted.exports } : {}),
    };
  }

  const realisticGrep = (_commit: string, word: string): Promise<readonly string[]> =>
    Promise.resolve(
      Object.entries(files)
        .filter(([, text]) => new RegExp(`\\b${word}\\b`).test(text))
        .map(([p]) => p),
    );

  const deps = {
    fileText: (_c: string, p: string) => Promise.resolve(files[p] ?? null),
    outlineFor: (_c: string, p: string) => Promise.resolve(outlines[p] ?? null),
    grepFiles: realisticGrep,
  };

  // (1) Same-file member resolution when `OPTIONS` is shadowed by a parameter:
  //     `const OPTIONS = { x: 1 }; function run(OPTIONS: { x: number }) { return OPTIONS.x; }`
  //     must NOT claim the global's field `x` as `match: "member"`.
  const optLine3 = files["src/optionsShadow.ts"]!.split("\n")[2]!;
  const optRes = await findDefinitions(
    {
      commit: "c",
      path: "src/optionsShadow.ts",
      line: 3,
      column: optLine3.indexOf("OPTIONS.x") + "OPTIONS.".length,
    },
    deps,
  );
  assert.ok(optRes.candidates.length > 0);
  assert.ok(
    optRes.candidates.every((c) => c.match === "name"),
    `expected shadowed same-file OPTIONS.x to fall back to match: "name", got ${JSON.stringify(optRes.candidates)}`,
  );

  // (2) Multiline destructuring `const {\n  ns\n} = input;` shadows `import * as ns`:
  //     `ns.x` must NOT claim `src/lib.ts`'s `x` as `match: "member"`.
  const destructLine6 = files["src/multilineDestruct.ts"]!.split("\n")[5]!;
  const destructRes = await findDefinitions(
    {
      commit: "c",
      path: "src/multilineDestruct.ts",
      line: 6,
      column: destructLine6.indexOf("ns.x") + "ns.".length,
    },
    deps,
  );
  assert.ok(destructRes.candidates.length > 0);
  assert.ok(
    destructRes.candidates.every((c) => c.match === "name"),
    `expected multiline-destructured ns.x to fall back to match: "name", got ${JSON.stringify(destructRes.candidates)}`,
  );

  // (3) Import and shadowing parameter on the SAME line:
  //     `import { sameLineFn } from "./lib"; export function run(sameLineFn: number) { return sameLineFn; }`
  //     must NOT claim `src/lib.ts`'s `sameLineFn` as `match: "import"`.
  const sameLine1 = files["src/sameLineShadow.ts"]!;
  const sameLineRes = await findDefinitions(
    {
      commit: "c",
      path: "src/sameLineShadow.ts",
      line: 1,
      column: sameLine1.lastIndexOf("sameLineFn"),
    },
    deps,
  );
  assert.ok(sameLineRes.candidates.length > 0);
  assert.ok(
    sameLineRes.candidates.every((c) => c.match === "name"),
    `expected same-line shadowed import to fall back to match: "name", got ${JSON.stringify(sameLineRes.candidates)}`,
  );

  // (4) File with a syntax error makes NO proven `import` or `member` claim (`scopes.ts` fails closed on `hasError`)
  const brokenOutline: ServerBlobOutline = {
    blob: "b".repeat(40),
    language: "typescript",
    symbols: [
      makeSymbol("constant", "LOCAL_OBJ", 2, 2, [makeSymbol("field", "x", 2, 2)], {
        immutableObject: true,
      }),
    ],
    imports: [{ local: "sameLineFn", imported: "sameLineFn", source: "./lib" }],
  };
  const missingText =
    'import { sameLineFn } from "./lib";\nconst LOCAL_OBJ = { x: 1 };\nexport const v = [sameLineFn, LOCAL_OBJ.x];\nfunction broken( {\n';
  const missingDeps = {
    fileText: (_c: string, p: string) =>
      Promise.resolve(p === "src/missing.ts" ? missingText : (files[p] ?? null)),
    outlineFor: (_c: string, p: string) =>
      Promise.resolve(p === "src/missing.ts" ? brokenOutline : (outlines[p] ?? null)),
    grepFiles: () => Promise.resolve(["src/missing.ts", "src/lib.ts"]),
  };
  const missingLine3 = missingText.split("\n")[2]!;
  const missingImportRes = await findDefinitions(
    {
      commit: "c",
      path: "src/missing.ts",
      line: 3,
      column: missingLine3.indexOf("sameLineFn"),
    },
    missingDeps,
  );
  assert.ok(missingImportRes.candidates.length > 0);
  assert.ok(
    missingImportRes.candidates.every((c) => c.match === "name"),
    `expected syntax-error file to make no proven import claim, got ${JSON.stringify(missingImportRes.candidates)}`,
  );
  const missingMemberRes = await findDefinitions(
    {
      commit: "c",
      path: "src/missing.ts",
      line: 3,
      column: missingLine3.indexOf("LOCAL_OBJ.x") + "LOCAL_OBJ.".length,
    },
    missingDeps,
  );
  assert.ok(missingMemberRes.candidates.length > 0);
  assert.ok(
    missingMemberRes.candidates.every((c) => c.match === "name"),
    `expected syntax-error file to make no proven member claim, got ${JSON.stringify(missingMemberRes.candidates)}`,
  );
});

void test("module guards: local parameter/variable definitions, target parse errors, export type X not proving value or private const X, mutable/mutated object, and uninspectable export * barrel", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });

  const files: Record<string, string> = {
    "src/caller.ts": [
      'import { brokenTarget } from "./incomplete";', // 1
      'import { SecretType } from "./typeVsConst";', // 2
      'import type { SecretType as TypeRef } from "./typeVsConst";', // 3
      'import { MUTATED_OBJ, LET_OBJ } from "./mutableMod";', // 4
      'import { fromGoodStar } from "./partialBarrel";', // 5
      "export function compute(inputParam: number) {", // 6
      "  const localCounter = inputParam + 1;", // 7
      "  const typ: TypeRef = { a: 1 };", // 8
      "  return [inputParam, localCounter, brokenTarget(), SecretType(), typ, MUTATED_OBJ.prop, LET_OBJ.prop, fromGoodStar()];", // 9
      "}", // 10
    ].join("\n"),
    "src/incomplete.ts": [
      "export function brokenTarget() {}", // 1
      "function syntaxError( {", // 2 -> parse error -> uninspectable!
    ].join("\n"),
    "src/typeVsConst.ts": [
      "export type SecretType = { a: number };", // 1
      "const SecretType = () => 42;", // 2 (private const with same name!)
    ].join("\n"),
    "src/mutableMod.ts": [
      "export const MUTATED_OBJ = { prop: 1 };", // 1
      "MUTATED_OBJ.prop = 2;", // 2 -> mutated -> immutableObject is undefined!
      "export let LET_OBJ = { prop: 3 };", // 3 -> let -> immutableObject is undefined!
    ].join("\n"),
    "src/partialBarrel.ts": [
      'export * from "./goodStar";', // 1
      'export * from "./missingStar";', // 2 (does not exist -> uninspectable!)
    ].join("\n"),
    "src/goodStar.ts": [
      "export function fromGoodStar() {}", // 1
    ].join("\n"),
  };

  const outlines: Record<string, ServerBlobOutline> = {};
  for (const [p, text] of Object.entries(files)) {
    const extracted = await engine.extractOutline(text, "typescript");
    assert.ok(extracted, `expected outline for ${p}`);
    outlines[p] = {
      blob: "b".repeat(40),
      language: "typescript",
      symbols: Array.from(extracted),
      ...(extracted.imports !== undefined ? { imports: extracted.imports } : {}),
      ...(extracted.exports !== undefined ? { exports: extracted.exports } : {}),
    };
  }

  const realisticGrep = (_commit: string, word: string): Promise<readonly string[]> =>
    Promise.resolve(
      Object.entries(files)
        .filter(([, text]) => new RegExp(`\\b${word}\\b`).test(text))
        .map(([p]) => p),
    );

  const deps = {
    fileText: (_c: string, p: string) => Promise.resolve(files[p] ?? null),
    outlineFor: (_c: string, p: string) => Promise.resolve(outlines[p] ?? null),
    grepFiles: realisticGrep,
  };

  const line9 = files["src/caller.ts"]!.split("\n")[8]!;

  // 1. `inputParam` resolves to proven local parameter (`kind: "parameter"`, `match: "scope"`)
  const paramRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 9,
      column: line9.indexOf("inputParam"),
    },
    deps,
  );
  assert.deepEqual(paramRes.candidates, [
    {
      path: "src/caller.ts",
      line: 6,
      kind: "parameter",
      name: "inputParam",
      prStatus: "none",
      match: "scope",
    },
  ]);

  // 2. `localCounter` resolves to proven local variable (`kind: "variable"`, `match: "scope"`)
  const varRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 9,
      column: line9.indexOf("localCounter"),
    },
    deps,
  );
  assert.deepEqual(varRes.candidates, [
    {
      path: "src/caller.ts",
      line: 7,
      kind: "variable",
      name: "localCounter",
      prStatus: "none",
      match: "scope",
    },
  ]);

  // 3. `brokenTarget()` imported from a file with a parse error must NOT be proven as `match: "import"`
  const incompleteRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 9,
      column: line9.indexOf("brokenTarget"),
    },
    deps,
  );
  assert.ok(incompleteRes.candidates.length > 0);
  assert.ok(
    incompleteRes.candidates.every((c) => c.match === "name"),
    `expected incomplete target module to fall back to match: "name", got ${JSON.stringify(incompleteRes.candidates)}`,
  );

  // 4. `SecretType()` in value position cannot be proven by `export type SecretType` (nor match private `const SecretType` on line 2 as `match: "import"`)
  const typeAsValueRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 9,
      column: line9.indexOf("SecretType()"),
    },
    deps,
  );
  assert.ok(typeAsValueRes.candidates.length > 0);
  assert.ok(
    typeAsValueRes.candidates.every((c) => c.match === "name"),
    `expected export type SecretType in value position to fall back to match: "name", got ${JSON.stringify(typeAsValueRes.candidates)}`,
  );

  // 5. `TypeRef` in type position (`const typ: TypeRef`) resolves to `export type SecretType` at line 1 (NEVER private `const SecretType` at line 2!)
  const line8 = files["src/caller.ts"]!.split("\n")[7]!;
  const typeInTypePosRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 8,
      column: line8.indexOf("TypeRef"),
    },
    deps,
  );
  assert.deepEqual(typeInTypePosRes.candidates, [
    {
      path: "src/typeVsConst.ts",
      line: 1,
      kind: "type",
      name: "SecretType",
      prStatus: "none",
      match: "import",
    },
  ]);

  // 6. `MUTATED_OBJ.prop` and `LET_OBJ.prop` lack `immutableObject: true` and fall back to `match: "name"`
  const mutatedObjRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 9,
      column: line9.indexOf("MUTATED_OBJ.prop") + "MUTATED_OBJ.".length,
    },
    deps,
  );
  assert.ok(mutatedObjRes.candidates.every((c) => c.match === "name"));

  const letObjRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 9,
      column: line9.indexOf("LET_OBJ.prop") + "LET_OBJ.".length,
    },
    deps,
  );
  assert.ok(letObjRes.candidates.every((c) => c.match === "name"));

  // 7. `fromGoodStar()` through `partialBarrel.ts` (which has an uninspectable `export * from "./missingStar"`)
  //    must NOT be proven as `match: "import"` because not EVERY `export *` in `partialBarrel.ts` is inspectable!
  const partialStarRes = await findDefinitions(
    {
      commit: "c",
      path: "src/caller.ts",
      line: 9,
      column: line9.indexOf("fromGoodStar"),
    },
    deps,
  );
  assert.ok(partialStarRes.candidates.length > 0);
  assert.ok(
    partialStarRes.candidates.every((c) => c.match === "name"),
    `expected barrel with uninspectable export * to fall back to match: "name", got ${JSON.stringify(partialStarRes.candidates)}`,
  );
});

void test("Python end-to-end definition lookup: self/cls receivers, @staticmethod, __private name mangling, relative vs absolute imports, __init__.py re-exports, and from a import b ambiguity", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });

  const files: Record<string, string> = {
    "pkg/base.py": [
      "class BaseWorker:", // 1
      "    base_attr = 10", // 2
      "    __secret = 99", // 3
      "    def base_step(self):", // 4
      "        return self.base_attr", // 5
    ].join("\n"),
    "pkg/__init__.py": [
      "from .reexported_mod import reexported_fn", // 1
      "def conflict_item():", // 2
      "    return 1", // 3
    ].join("\n"),
    "pkg/reexported_mod.py": [
      "def reexported_fn():", // 1
      "    return 42", // 2
    ].join("\n"),
    "pkg/conflict_item.py": [
      "def inside_conflict():", // 1
      "    return 2", // 2
    ].join("\n"),
    "pkg/submod.py": [
      "def sub_fn():", // 1
      "    return 7", // 2
    ].join("\n"),
    "pkg/sibling.py": [
      "def sib_fn():", // 1
      "    return 9", // 2
    ].join("\n"),
    "dup_abs/mod.py": [
      "def dup_fn():", // 1
      "    return 1", // 2
    ].join("\n"),
    "src/dup_abs/mod.py": [
      "def dup_fn():", // 1
      "    return 2", // 2
    ].join("\n"),
    "pkg/sub/app.py": [
      "import pkg.submod", // 1
      "import pkg.submod as aliased_sub", // 2
      "from pkg import reexported_fn, submod, conflict_item", // 3
      "from ..base import BaseWorker", // 4
      "from ....escaped import escaped_fn", // 5 (escapes repo root!)
      "from sibling import sib_fn", // 6 (absolute import: must NOT resolve relative to pkg/!)
      "from dup_abs.mod import dup_fn", // 7 (exists in both repo root and src/ -> ambiguous!)
      "class Worker(BaseWorker):", // 8
      "    own_attr = 1", // 9
      "    __own_secret = 2", // 10
      "    def run(self):", // 11
      "        return (self.own_attr, self.base_step(), self.__own_secret, self.__secret)", // 12
      "    @classmethod", // 13
      "    def create(cls):", // 14
      "        return cls.own_attr", // 15
      "    @staticmethod", // 16
      "    def stat(self):", // 17
      "        return self.own_attr", // 18
      "def main():", // 19
      "    return (pkg.submod.sub_fn(), aliased_sub.sub_fn(), reexported_fn(), submod.sub_fn(), conflict_item(), escaped_fn(), sib_fn(), dup_fn())", // 20
    ].join("\n"),
  };

  const outlines: Record<string, ServerBlobOutline> = {};
  for (const [p, text] of Object.entries(files)) {
    const extracted = await engine.extractOutline(text, "python");
    assert.ok(extracted, `expected python outline for ${p}`);
    outlines[p] = {
      blob: "b".repeat(40),
      language: "python",
      symbols: Array.from(extracted),
      ...(extracted.imports !== undefined ? { imports: extracted.imports } : {}),
      ...(extracted.exports !== undefined ? { exports: extracted.exports } : {}),
    };
  }

  const realisticGrep = (_commit: string, word: string): Promise<readonly string[]> =>
    Promise.resolve(
      Object.entries(files)
        .filter(([, text]) => new RegExp(`\\b${word}\\b`).test(text))
        .map(([p]) => p),
    );

  const deps = {
    fileText: (_c: string, p: string) => Promise.resolve(files[p] ?? null),
    outlineFor: (_c: string, p: string) => Promise.resolve(outlines[p] ?? null),
    grepFiles: realisticGrep,
  };

  const line12 = files["pkg/sub/app.py"]!.split("\n")[11]!;
  const line15 = files["pkg/sub/app.py"]!.split("\n")[14]!;
  const line18 = files["pkg/sub/app.py"]!.split("\n")[17]!;
  const line20 = files["pkg/sub/app.py"]!.split("\n")[19]!;

  // 1. `self.own_attr` -> Worker.own_attr at pkg/sub/app.py:9 (`match: "member"`)
  const ownAttrRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 12,
      column: line12.indexOf("self.own_attr") + "self.".length,
    },
    deps,
  );
  assert.deepEqual(ownAttrRes.candidates, [
    {
      path: "pkg/sub/app.py",
      line: 9,
      kind: "field",
      name: "own_attr",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 2. `self.base_step()` -> inherited from BaseWorker in pkg/base.py:4 via `from ..base import BaseWorker` (`match: "member"`)
  const baseStepRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 12,
      column: line12.indexOf("self.base_step") + "self.".length,
    },
    deps,
  );
  assert.deepEqual(baseStepRes.candidates, [
    {
      path: "pkg/base.py",
      line: 4,
      kind: "method",
      name: "base_step",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 3. `self.__own_secret` -> found on enclosing class Worker at line 10 (`match: "member"`),
  //    while `self.__secret` (defined only on BaseWorker) does NOT walk base classes for name-mangled `__secret`!
  const ownSecretRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 12,
      column: line12.indexOf("self.__own_secret") + "self.".length,
    },
    deps,
  );
  assert.deepEqual(ownSecretRes.candidates, [
    {
      path: "pkg/sub/app.py",
      line: 10,
      kind: "field",
      name: "__own_secret",
      prStatus: "none",
      match: "member",
    },
  ]);

  const baseSecretRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 12,
      column: line12.indexOf("self.__secret") + "self.".length,
    },
    deps,
  );
  assert.ok(baseSecretRes.candidates.every((c) => c.match === "name"));

  // 4. `@classmethod` `cls.own_attr` -> Worker.own_attr at line 9 (`match: "member"`),
  //    while `@staticmethod` `self.own_attr` gives unresolved -> `match: "name"`!
  const clsAttrRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 15,
      column: line15.indexOf("cls.own_attr") + "cls.".length,
    },
    deps,
  );
  assert.deepEqual(clsAttrRes.candidates, [
    {
      path: "pkg/sub/app.py",
      line: 9,
      kind: "field",
      name: "own_attr",
      prStatus: "none",
      match: "member",
    },
  ]);

  const staticMethodSelfRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 18,
      column: line18.indexOf("self.own_attr") + "self.".length,
    },
    deps,
  );
  assert.ok(staticMethodSelfRes.candidates.every((c) => c.match === "name"));

  // 5. `pkg.submod.sub_fn()` (`import pkg.submod`) and `aliased_sub.sub_fn()` (`import pkg.submod as aliased_sub`)
  //    both resolve to `pkg/submod.py:1` (`match: "member"`)
  const dottedImportRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 20,
      column: line20.indexOf("pkg.submod.sub_fn") + "pkg.submod.".length,
    },
    deps,
  );
  assert.deepEqual(dottedImportRes.candidates, [
    {
      path: "pkg/submod.py",
      line: 1,
      kind: "function",
      name: "sub_fn",
      prStatus: "none",
      match: "member",
    },
  ]);

  const aliasedImportRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 20,
      column: line20.indexOf("aliased_sub.sub_fn") + "aliased_sub.".length,
    },
    deps,
  );
  assert.deepEqual(aliasedImportRes.candidates, [
    {
      path: "pkg/submod.py",
      line: 1,
      kind: "function",
      name: "sub_fn",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 6. `reexported_fn()` (`from pkg import reexported_fn`, re-exported by `pkg/__init__.py` from `.reexported_mod`)
  //    resolves to `pkg/reexported_mod.py:1` (`match: "import"`)
  const reexportRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 20,
      column: line20.indexOf("reexported_fn()"),
    },
    deps,
  );
  assert.deepEqual(reexportRes.candidates, [
    {
      path: "pkg/reexported_mod.py",
      line: 1,
      kind: "function",
      name: "reexported_fn",
      prStatus: "none",
      match: "import",
    },
  ]);

  // 7. `submod.sub_fn()` (`from pkg import submod`, where `pkg/submod.py` exists and `pkg/__init__.py` does not export `submod`)
  //    resolves to `pkg/submod.py:1` (`match: "member"`)
  const submodMemberRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 20,
      column: line20.indexOf(", submod.sub_fn") + ", submod.".length,
    },
    deps,
  );
  assert.deepEqual(submodMemberRes.candidates, [
    {
      path: "pkg/submod.py",
      line: 1,
      kind: "function",
      name: "sub_fn",
      prStatus: "none",
      match: "member",
    },
  ]);

  // 8. `conflict_item()` (`from pkg import conflict_item`, where BOTH `pkg/__init__.py` exports `conflict_item`
  //    AND `pkg/conflict_item.py` exists) is ambiguous and falls back to `match: "name"`!
  const conflictItemRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 20,
      column: line20.indexOf("conflict_item()"),
    },
    deps,
  );
  assert.ok(conflictItemRes.candidates.every((c) => c.match === "name"));

  // 9. Relative import escaping repo root (`from ....escaped import escaped_fn`),
  //    absolute import relative to file dir (`from sibling import sib_fn`),
  //    and ambiguous root+src/ absolute import (`from dup_abs.mod import dup_fn`)
  //    all refuse to make a proven claim (`match: "name"` only)!
  const sibRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 20,
      column: line20.indexOf("sib_fn()"),
    },
    deps,
  );
  assert.ok(sibRes.candidates.every((c) => c.match === "name"));

  const dupAbsRes = await findDefinitions(
    {
      commit: "c",
      path: "pkg/sub/app.py",
      line: 20,
      column: line20.indexOf("dup_fn()"),
    },
    deps,
  );
  assert.equal(dupAbsRes.candidates.length, 2);
  assert.ok(dupAbsRes.candidates.every((c) => c.match === "name"));
});

void test("Go `s.Run()` end-to-end definition lookup matches receiver method `(*Server) Run` via `bareName`", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });

  const goSource = [
    "package main", // 1
    "type Server struct{}", // 2
    "func (s *Server) Run() {}", // 3
    "func main() {", // 4
    "  var s Server", // 5
    "  s.Run()", // 6
    "}", // 7
  ].join("\n");

  const extracted = await engine.extractOutline(goSource, "go");
  assert.ok(extracted);
  const goOutline: ServerBlobOutline = {
    blob: "b".repeat(40),
    language: "go",
    symbols: Array.from(extracted),
  };

  const line6 = goSource.split("\n")[5]!;
  const res = await findDefinitions(
    {
      commit: "c",
      path: "cmd/server.go",
      line: 6,
      column: line6.indexOf("s.Run()") + "s.".length,
    },
    {
      fileText: () => Promise.resolve(goSource),
      outlineFor: () => Promise.resolve(goOutline),
      grepFiles: () => Promise.resolve(["cmd/server.go"]),
    },
  );

  assert.deepEqual(res, {
    name: "Run",
    candidates: [
      {
        path: "cmd/server.go",
        line: 3,
        kind: "method",
        name: "(*Server) Run",
        prStatus: "none",
        match: "name",
      },
    ],
    complete: true,
  } satisfies DefinitionPayload);
});

void test("proveModuleBinding cross-file, transitive export *, moduleScope class context, exact AST class range, scope leaks & merged symbols, and blanked/oversized/grammarless fallback", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });

  const files: Record<string, string> = {
    // --- 1A: same-line `const unrelated = 1; export { pub };` and `export const a = { x: 1 }, b = { x: 2 };` ---
    "src/b1a_target.ts": [
      "function pub() {}", // 1
      "const unrelated = 1; export { pub };", // 2
      "export const a = { x: 1 }, b = { x: 2 };", // 3
    ].join("\n"),
    "src/b1a_caller.ts": [
      'import { pub, b } from "./b1a_target";', // 1
      "pub();", // 2
      "b.x;", // 3
    ].join("\n"),

    // --- 1B: import-then-export barrel with private `type X` ---
    "src/b1b_real.ts": "export function X() { return 1; }\n",
    "src/b1b_target.ts": [
      'import { X } from "./b1b_real";', // 1
      "type X = { wrong: true };", // 2
      "export { X };", // 3
    ].join("\n"),
    "src/b1b_clean_barrel.ts": [
      'import { X } from "./b1b_real";', // 1
      "type Other = { wrong: true };", // 2
      "export { X };", // 3
    ].join("\n"),
    "src/b1b_caller.ts": [
      'import { X } from "./b1b_target";', // 1
      'import { X as CleanX } from "./b1b_clean_barrel";', // 2
      "X();", // 3
      "CleanX();", // 4
    ].join("\n"),

    // --- 2A: CommonJS `export const { x } = require("./cjs");` ---
    "src/b2a_cjs.js": "function x() { return 1; }\nmodule.exports = { x };\n",
    "src/b2a_target.js": 'export const { x } = require("./b2a_cjs");\n',
    "src/b2a_caller.js": 'import { x } from "./b2a_target.js";\nx();\n',

    // --- 2B: TS/JS target `eval` / `with` / conditional `var` ---
    "src/b2b_cond_var.js": [
      "if (c) {", // 1
      "  var x = () => 1;", // 2
      "} else {", // 3
      "  var x = () => 2;", // 4
      "}", // 5
      "export { x };", // 6
    ].join("\n"),
    "src/b2b_eval.js": 'import { x } from "./b2a_cjs.js";\neval("var y = 1");\nexport { x };\n',
    "src/b2b_caller.js": [
      'import { x } from "./b2b_cond_var.js";', // 1
      'import { x as evalX } from "./b2b_eval.js";', // 2
      "x();", // 3
      "evalX();", // 4
    ].join("\n"),

    // --- 2C: Python target `global`, `exec`, `:=`, `case` ---
    "py_b2c/wrong.py": 'def helper():\n    return "wrong"\n',
    "py_b2c/target_global.py": [
      "from .wrong import helper", // 1
      "def setup():", // 2
      "    global helper", // 3
      '    helper = lambda: "right"', // 4
    ].join("\n"),
    "py_b2c/target_exec.py": 'from .wrong import helper\nexec("def helper(): pass")\n',
    "py_b2c/target_walrus.py": "from .wrong import helper\nif (helper := f()):\n    pass\n",
    "py_b2c/target_match.py":
      "from .wrong import helper\nmatch m:\n    case helper:\n        pass\n",
    "py_b2c/caller.py": [
      "from .target_global import helper as h_global", // 1
      "from .target_exec import helper as h_exec", // 2
      "from .target_walrus import helper as h_walrus", // 3
      "from .target_match import helper as h_match", // 4
      "h_global()", // 5
      "h_exec()", // 6
      "h_walrus()", // 7
      "h_match()", // 8
    ].join("\n"),

    // --- 2D: Transitive uninspectable `export *` ---
    "src/b2d_a.ts": 'export * from "external-pkg";\n',
    "src/b2d_b.ts": "export function foo() {}\n",
    "src/b2d_barrel.ts": 'export * from "./b2d_a";\nexport * from "./b2d_b";\n',
    "src/b2d_caller.ts": 'import { foo } from "./b2d_barrel";\nfoo();\n',

    // --- 3: Class inside anonymous callback (`registerPlugin(() => { ... })`) ---
    "src/b3_wrong.ts":
      "export class Base { ping() {} }\nexport const DEFAULTS = { timeout: 999 };\n",
    "src/b3_app.ts": [
      'import { Base, DEFAULTS } from "./b3_wrong";', // 1
      "registerPlugin(() => {", // 2
      "  const DEFAULTS = { timeout: 100 };", // 3
      "  class LocalBase { ping() {} }", // 4
      "  const Base = LocalBase;", // 5
      "  class Worker extends Base {", // 6
      "    options = DEFAULTS;", // 7
      "    run() {", // 8
      "      this.ping();", // 9
      "      return this.options.timeout;", // 10
      "    }", // 11
      "  }", // 12
      "});", // 13
    ].join("\n"),

    // --- 4A, 4B, 4C: Receiver class range, nested abstract class `typeof this.id`, and `static { function helper() {} }` ---
    "src/b4a_mixin.ts": [
      "const Mixin = () => class {", // 1
      '  x = "mixin";', // 2
      "  m() {", // 3
      "    class Helper {", // 4
      '      x = "WRONG_HELPER";', // 5
      "    }", // 6
      "    return this.x;", // 7
      "  }", // 8
      "};", // 9
    ].join("\n"),
    "py_b4a/status.py": [
      "class Status(Enum):", // 1
      "    x = 'right'", // 2
      "    class Meta:", // 3
      "        x = 'WRONG'", // 4
      "    def m(self):", // 5
      "        return self.x", // 6
    ].join("\n"),
    "src/b4b_abstract.ts": [
      "class Outer {", // 1
      '  id = "WRONG_OUTER";', // 2
      "  make() {", // 3
      "    abstract class Inner {", // 4
      '      id = "RIGHT_INNER";', // 5
      "      abstract getSelf(): typeof this.id;", // 6
      "    }", // 7
      "  }", // 8
      "}", // 9
    ].join("\n"),
    "src/b4c_static_block.ts": [
      "class Base {", // 1
      '  helper() { return "REAL_BASE_METHOD"; }', // 2
      "}", // 3
      "class Child extends Base {", // 4
      "  static {", // 5
      '    function helper() { return "WRONG_STATIC_BLOCK_FN"; }', // 6
      "    helper();", // 7
      "  }", // 8
      "  run() {", // 9
      "    return this.helper();", // 10
      "  }", // 11
      "}", // 12
    ].join("\n"),

    // --- 5A & 5B: `infer Result` false branch, Python `[vars for vars in vars()]`, and `@Injectable()` merged `Service` ---
    "src/b5a_result.d.ts": "declare type Result = { ok: boolean };\n",
    "src/b5a_check.ts": "type Check<T> = T extends Promise<infer Result> ? string : Result;\n",
    "py_b5a/comp.py": "def dump():\n    return [vars for vars in vars()]\n",
    "src/b5b_service.ts": [
      "export interface Service { x: number; }", // 1
      "@Injectable()", // 2
      "export class Service {}", // 3
      "const s = new Service();", // 4
    ].join("\n"),

    // --- 6: Blanked long line (`> 2000` chars) ---
    "src/b6_target.ts": "export function foo() {}\n",
    "src/b6_long.ts": [
      'import { foo } from "./b6_target";', // 1
      `const x = "${"a".repeat(2050)}"; foo();`, // 2
    ].join("\n"),
  };

  const outlines: Record<string, ServerBlobOutline> = {};
  for (const [p, text] of Object.entries(files)) {
    const lang = p.endsWith(".py") ? "python" : p.endsWith(".js") ? "javascript" : "typescript";
    const extracted = await engine.extractOutline(text, lang);
    assert.ok(extracted, `expected outline for ${p}`);
    outlines[p] = {
      blob: "b".repeat(40),
      language: lang,
      symbols: Array.from(extracted),
      ...(extracted.imports !== undefined ? { imports: extracted.imports } : {}),
      ...(extracted.exports !== undefined ? { exports: extracted.exports } : {}),
    };
  }

  const realisticGrep = (_commit: string, word: string): Promise<readonly string[]> =>
    Promise.resolve(
      Object.entries(files)
        .filter(([, text]) => new RegExp(`\\b${word}\\b`).test(text))
        .map(([p]) => p),
    );

  const deps = {
    fileText: (_c: string, p: string) => Promise.resolve(files[p] ?? null),
    outlineFor: (_c: string, p: string) => Promise.resolve(outlines[p] ?? null),
    grepFiles: realisticGrep,
  };

  // --- 1A ---
  const b1aPub = await findDefinitions(
    { commit: "c", path: "src/b1a_caller.ts", line: 2, column: 0 },
    deps,
  );
  assert.deepEqual(b1aPub.candidates, [
    {
      path: "src/b1a_target.ts",
      line: 1,
      kind: "function",
      name: "pub",
      prStatus: "none",
      match: "import",
    },
  ]);

  const b1aMember = await findDefinitions(
    { commit: "c", path: "src/b1a_caller.ts", line: 3, column: 2 },
    deps,
  );
  assert.ok(
    b1aMember.candidates.every(
      (c) => !(c.path === "src/b1a_target.ts" && c.match === "member" && c.name === "a"),
    ),
  );

  // --- 1B ---
  const b1bDup = await findDefinitions(
    { commit: "c", path: "src/b1b_caller.ts", line: 3, column: 0 },
    deps,
  );
  assert.ok(
    b1bDup.candidates.every((c) => c.match === "name"),
    `expected barrel with conflicting type X to fall back to match: "name", got ${JSON.stringify(b1bDup.candidates)}`,
  );

  const b1bClean = await findDefinitions(
    { commit: "c", path: "src/b1b_caller.ts", line: 4, column: 0 },
    deps,
  );
  assert.deepEqual(b1bClean.candidates, [
    {
      path: "src/b1b_real.ts",
      line: 1,
      kind: "function",
      name: "X",
      prStatus: "none",
      match: "import",
    },
  ]);

  // --- 2A ---
  const b2aRes = await findDefinitions(
    { commit: "c", path: "src/b2a_caller.js", line: 2, column: 0 },
    deps,
  );
  assert.ok(b2aRes.candidates.length > 0);
  assert.ok(
    b2aRes.candidates.every((c) => c.match === "name"),
    `expected require-backed export in target.js to fall back to match: "name", got ${JSON.stringify(b2aRes.candidates)}`,
  );

  // --- 2B ---
  const b2bCondVar = await findDefinitions(
    { commit: "c", path: "src/b2b_caller.js", line: 3, column: 0 },
    deps,
  );
  assert.ok(b2bCondVar.candidates.every((c) => c.match === "name"));

  const b2bEval = await findDefinitions(
    { commit: "c", path: "src/b2b_caller.js", line: 4, column: 0 },
    deps,
  );
  assert.ok(b2bEval.candidates.every((c) => c.match === "name"));

  // --- 2C ---
  for (const ln of [5, 6, 7, 8]) {
    const pyB2c = await findDefinitions(
      { commit: "c", path: "py_b2c/caller.py", line: ln, column: 0 },
      deps,
    );
    assert.ok(
      pyB2c.candidates.every((c) => c.match === "name"),
      `expected py_b2c/caller.py line ${ln} to fall back to match: "name", got ${JSON.stringify(pyB2c.candidates)}`,
    );
  }

  // --- 2D ---
  const b2dRes = await findDefinitions(
    { commit: "c", path: "src/b2d_caller.ts", line: 2, column: 0 },
    deps,
  );
  assert.ok(b2dRes.candidates.length > 0);
  assert.ok(
    b2dRes.candidates.every((c) => c.match === "name"),
    `expected transitive uninspectable export * to fall back to match: "name", got ${JSON.stringify(b2dRes.candidates)}`,
  );

  // --- 3 ---
  const b3Ping = await findDefinitions(
    { commit: "c", path: "src/b3_app.ts", line: 9, column: 11 },
    deps,
  );
  assert.ok(
    b3Ping.candidates.every((c) => c.match === "name"),
    `expected non-moduleScope class inherits to fall back to match: "name", got ${JSON.stringify(b3Ping.candidates)}`,
  );

  const b3Timeout = await findDefinitions(
    { commit: "c", path: "src/b3_app.ts", line: 10, column: 26 },
    deps,
  );
  assert.ok(
    b3Timeout.candidates.every((c) => c.match === "name"),
    `expected non-moduleScope class initializerIdent to fall back to match: "name", got ${JSON.stringify(b3Timeout.candidates)}`,
  );

  // --- 4A ---
  const b4aMixin = await findDefinitions(
    { commit: "c", path: "src/b4a_mixin.ts", line: 7, column: 16 },
    deps,
  );
  assert.ok(
    b4aMixin.candidates.every((c) => c.match === "name"),
    `expected anonymous class expression not to match inner Helper.x as match: "member", got ${JSON.stringify(b4aMixin.candidates)}`,
  );

  const b4aPyEnum = await findDefinitions(
    { commit: "c", path: "py_b4a/status.py", line: 6, column: 20 },
    deps,
  );
  assert.deepEqual(b4aPyEnum.candidates, [
    {
      path: "py_b4a/status.py",
      line: 2,
      kind: "enumMember",
      name: "x",
      prStatus: "none",
      match: "member",
    },
  ]);

  // --- 4B ---
  const b4bAbstract = await findDefinitions(
    { commit: "c", path: "src/b4b_abstract.ts", line: 6, column: 38 },
    deps,
  );
  assert.ok(
    b4bAbstract.candidates.every((c) => c.match === "name"),
    `expected typeof this.id on abstract method in Inner not to prove Outer.id, got ${JSON.stringify(b4bAbstract.candidates)}`,
  );

  // --- 4C ---
  const b4cStaticBlock = await findDefinitions(
    { commit: "c", path: "src/b4c_static_block.ts", line: 10, column: 16 },
    deps,
  );
  assert.deepEqual(b4cStaticBlock.candidates, [
    {
      path: "src/b4c_static_block.ts",
      line: 2,
      kind: "method",
      name: "helper",
      prStatus: "none",
      match: "member",
    },
  ]);

  // --- 5A ---
  const b5aInfer = await findDefinitions(
    { commit: "c", path: "src/b5a_check.ts", line: 1, column: 59 },
    deps,
  );
  assert.ok(
    b5aInfer.candidates.every((c) => c.match === "name"),
    `expected infer Result false branch not to prove scope match, got ${JSON.stringify(b5aInfer.candidates)}`,
  );

  const b5aPyComp = await findDefinitions(
    { commit: "c", path: "py_b5a/comp.py", line: 2, column: 29 },
    deps,
  );
  assert.ok(
    b5aPyComp.candidates.every((c) => c.match === "name"),
    `expected [vars for vars in vars()] not to prove loop var on vars(), got ${JSON.stringify(b5aPyComp.candidates)}`,
  );

  // --- 5B ---
  const b5bService = await findDefinitions(
    { commit: "c", path: "src/b5b_service.ts", line: 4, column: 14 },
    deps,
  );
  assert.deepEqual(b5bService.candidates, [
    {
      path: "src/b5b_service.ts",
      line: 2,
      kind: "class",
      name: "Service",
      prStatus: "none",
      match: "scope",
    },
  ]);

  // --- 6 ---
  const b6LongLine = await findDefinitions(
    { commit: "c", path: "src/b6_long.ts", line: 2, column: 2065 },
    deps,
  );
  assert.equal(b6LongLine.name, "foo");
  assert.equal(b6LongLine.candidates[0]?.path, "src/b6_target.ts");
  assert.equal(b6LongLine.candidates[0]?.line, 1);
  assert.ok(b6LongLine.candidates.every((c) => c.match === "name"));
});

void test("data-container-only member walk, wrapped mutation roots, leaf position filtering, and anonymous export default + aliased name fallback", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });

  const files: Record<string, string> = {
    // --- 1A: `handlers.onClick.bind(null)` in-file and cross-file ---
    "src/r5_handlers.ts": [
      "export const handlers = {", // 1
      "  onClick: () => {", // 2
      '    const bind = () => "WRONG_LOCAL_FN";', // 3
      "    return bind();", // 4
      "  },", // 5
      "};", // 6
      "export const bound = handlers.onClick.bind(null);", // 7
    ].join("\n"),
    "src/r5_handlers_caller.ts": [
      'import { handlers } from "./r5_handlers";', // 1
      "handlers.onClick.bind(null);", // 2
    ].join("\n"),

    // --- 1B: Class arrow property `this.onClick.bind(this)` and mutable class field `this.config.run()` ---
    "src/r5_controller.ts": [
      "class Controller {", // 1
      "  onClick = () => {", // 2
      '    const bind = () => "WRONG_LOCAL_FN";', // 3
      "    return bind();", // 4
      "  };", // 5
      "  mount() {", // 6
      "    return this.onClick.bind(this);", // 7
      "  }", // 8
      "}", // 9
      "class Client {", // 10
      "  config = { run: () => 1 };", // 11
      "  reset(c: any) { this.config = c; }", // 12
      "  go() { return this.config.run(); }", // 13
      "}", // 14
    ].join("\n"),

    // --- 2: `(CONFIG as any).a = 2`, `(CONFIG).a = 2`, `CONFIG!.a = 2` in-file and cross-file ---
    "src/r5_cfg.ts": [
      "export const CONFIG = { a: 1 };", // 1
      "(CONFIG as any).a = 2;", // 2
      "export const v = CONFIG.a;", // 3
    ].join("\n"),
    "src/r5_cfg_caller.ts": [
      'import { CONFIG } from "./r5_cfg";', // 1
      "export const w = CONFIG.a;", // 2
    ].join("\n"),

    // --- 3A & 3B: Leaf position filtering (`Box.Sub` in type position, `Ns.Item` in value position, `Status.Active` in type position) ---
    "src/r5_pos_target.ts": [
      "export class Box {", // 1
      "  static Sub() { return 1; }", // 2
      "}", // 3
      "export type LocalType = Box.Sub;", // 4
      "export namespace Ns {", // 5
      "  export interface Item { id: string; }", // 6
      "}", // 7
      "const x = Ns.Item;", // 8
      "export enum Status { Active = 1 }", // 9
      "export type StatusType = Status.Active;", // 10
    ].join("\n"),
    "src/r5_pos_caller.ts": [
      'import { Box, Ns, Status } from "./r5_pos_target";', // 1
      "export type RemoteType = Box.Sub;", // 2
      "const y = Ns.Item;", // 3
      "export type RemoteStatusType = Status.Active;", // 4
    ].join("\n"),

    // --- 4: Anonymous `export default () => 42` / `export default class {}` and aliased name fallback ---
    "src/r5_fnMod.ts": "export default () => 42;\n",
    "src/r5_clsMod.ts": [
      "export default class {", // 1
      "  run() {}", // 2
      "}", // 3
    ].join("\n"),
    "src/r5_origMod.ts": "export function orig() {}\n",
    "src/r5_anon_caller.ts": [
      'import myFn from "./r5_fnMod";', // 1
      'import MyCls from "./r5_clsMod";', // 2
      "myFn();", // 3
      "new MyCls();", // 4
    ].join("\n"),
    "src/r5_eval_caller.ts": [
      'import { orig as local } from "./r5_origMod";', // 1
      'eval("");', // 2
      "local();", // 3
    ].join("\n"),
  };

  const outlines: Record<string, ServerBlobOutline> = {};
  for (const [p, text] of Object.entries(files)) {
    const extracted = await engine.extractOutline(text, "typescript");
    assert.ok(extracted, `expected outline for ${p}`);
    outlines[p] = {
      blob: "b".repeat(40),
      language: "typescript",
      symbols: Array.from(extracted),
      ...(extracted.imports !== undefined ? { imports: extracted.imports } : {}),
      ...(extracted.exports !== undefined ? { exports: extracted.exports } : {}),
    };
  }

  const realisticGrep = (_commit: string, word: string): Promise<readonly string[]> =>
    Promise.resolve(
      Object.entries(files)
        .filter(([, text]) => new RegExp(`\\b${word}\\b`).test(text))
        .map(([p]) => p),
    );

  const deps = {
    fileText: (_c: string, p: string) => Promise.resolve(files[p] ?? null),
    outlineFor: (_c: string, p: string) => Promise.resolve(outlines[p] ?? null),
    grepFiles: realisticGrep,
  };

  // --- 1A ---
  const b1aInFile = await findDefinitions(
    { commit: "c", path: "src/r5_handlers.ts", line: 7, column: 38 },
    deps,
  );
  assert.ok(
    b1aInFile.candidates.every((c) => c.match === "name"),
    `expected handlers.onClick.bind in-file not to prove local bind as match: "member", got ${JSON.stringify(b1aInFile.candidates)}`,
  );

  const b1aCrossFile = await findDefinitions(
    { commit: "c", path: "src/r5_handlers_caller.ts", line: 2, column: 17 },
    deps,
  );
  assert.ok(
    b1aCrossFile.candidates.every((c) => c.match === "name"),
    `expected handlers.onClick.bind cross-file not to prove local bind as match: "member", got ${JSON.stringify(b1aCrossFile.candidates)}`,
  );

  // --- 1B ---
  const b1bArrowProp = await findDefinitions(
    { commit: "c", path: "src/r5_controller.ts", line: 7, column: 24 },
    deps,
  );
  assert.ok(
    b1bArrowProp.candidates.every((c) => c.match === "name"),
    `expected this.onClick.bind(this) not to prove local bind as match: "member", got ${JSON.stringify(b1bArrowProp.candidates)}`,
  );

  const b1bMutableField = await findDefinitions(
    { commit: "c", path: "src/r5_controller.ts", line: 13, column: 28 },
    deps,
  );
  assert.ok(
    b1bMutableField.candidates.every((c) => c.match === "name"),
    `expected mutable class field this.config.run() not to prove match: "member", got ${JSON.stringify(b1bMutableField.candidates)}`,
  );

  // --- 2 ---
  const b2InFile = await findDefinitions(
    { commit: "c", path: "src/r5_cfg.ts", line: 3, column: 24 },
    deps,
  );
  assert.ok(
    b2InFile.candidates.every((c) => c.match === "name"),
    `expected (CONFIG as any).a = 2 to invalidate in-file CONFIG.a, got ${JSON.stringify(b2InFile.candidates)}`,
  );

  const b2CrossFile = await findDefinitions(
    { commit: "c", path: "src/r5_cfg_caller.ts", line: 2, column: 24 },
    deps,
  );
  assert.ok(
    b2CrossFile.candidates.every((c) => c.match === "name"),
    `expected (CONFIG as any).a = 2 to invalidate cross-file CONFIG.a, got ${JSON.stringify(b2CrossFile.candidates)}`,
  );

  // --- 3A & 3B ---
  const b3aInFile = await findDefinitions(
    { commit: "c", path: "src/r5_pos_target.ts", line: 4, column: 28 },
    deps,
  );
  assert.ok(
    b3aInFile.candidates.every((c) => c.match === "name"),
    `expected type LocalType = Box.Sub not to prove static method Sub, got ${JSON.stringify(b3aInFile.candidates)}`,
  );

  const b3aCrossFile = await findDefinitions(
    { commit: "c", path: "src/r5_pos_caller.ts", line: 2, column: 29 },
    deps,
  );
  assert.ok(
    b3aCrossFile.candidates.every((c) => c.match === "name"),
    `expected type RemoteType = Box.Sub not to prove static method Sub, got ${JSON.stringify(b3aCrossFile.candidates)}`,
  );

  const b3bInFile = await findDefinitions(
    { commit: "c", path: "src/r5_pos_target.ts", line: 8, column: 13 },
    deps,
  );
  assert.ok(
    b3bInFile.candidates.every((c) => c.match === "name"),
    `expected const x = Ns.Item not to prove interface Item, got ${JSON.stringify(b3bInFile.candidates)}`,
  );

  const b3bCrossFile = await findDefinitions(
    { commit: "c", path: "src/r5_pos_caller.ts", line: 3, column: 13 },
    deps,
  );
  assert.ok(
    b3bCrossFile.candidates.every((c) => c.match === "name"),
    `expected const y = Ns.Item not to prove interface Item, got ${JSON.stringify(b3bCrossFile.candidates)}`,
  );

  const b3EnumTypePos = await findDefinitions(
    { commit: "c", path: "src/r5_pos_caller.ts", line: 4, column: 38 },
    deps,
  );
  assert.deepEqual(b3EnumTypePos.candidates, [
    {
      path: "src/r5_pos_target.ts",
      line: 9,
      kind: "enumMember",
      name: "Active",
      prStatus: "none",
      match: "member",
    },
  ]);

  // --- 4 ---
  const b4Fn = await findDefinitions(
    { commit: "c", path: "src/r5_anon_caller.ts", line: 3, column: 0 },
    deps,
  );
  assert.deepEqual(b4Fn.candidates, [
    {
      path: "src/r5_fnMod.ts",
      line: 1,
      kind: "function",
      name: "default",
      prStatus: "none",
      match: "import",
    },
  ]);

  const b4Cls = await findDefinitions(
    { commit: "c", path: "src/r5_anon_caller.ts", line: 4, column: 4 },
    deps,
  );
  assert.deepEqual(b4Cls.candidates, [
    {
      path: "src/r5_clsMod.ts",
      line: 1,
      kind: "class",
      name: "default",
      prStatus: "none",
      match: "import",
    },
  ]);

  const b4EvalFallback = await findDefinitions(
    { commit: "c", path: "src/r5_eval_caller.ts", line: 3, column: 0 },
    deps,
  );
  assert.deepEqual(b4EvalFallback.candidates, [
    {
      path: "src/r5_origMod.ts",
      line: 1,
      kind: "function",
      name: "orig",
      prStatus: "none",
      match: "name",
    },
  ]);
});

void test("desktop/src/menu.rs reserves F12 for the webview, documents F12 in header comment, and assigns no F12 menu accelerator", () => {
  const menuRs = readFileSync(new URL("../desktop/src/menu.rs", import.meta.url), "utf8");
  assert.match(menuRs, /\/\/.*F12 \(definition peek\)/);
  assert.match(menuRs, /const RESERVED:[\s\S]*?"F12"/);
  assert.equal(/accelerator:\s*Some\("F12"\)/.test(menuRs), false);
});

void test("a name lookup asks for its candidate files' outlines together, and one that cannot be read costs only itself", async () => {
  const together: { paths: readonly string[]; priority: string }[] = [];
  const res = await findDefinitions(
    { commit: "c", path: "src/b.ts", line: 1, column: 0 },
    {
      fileText: () => Promise.resolve("helper();\n"),
      outlineFor: (_c, p) => {
        assert.equal(p, "src/b.ts", "only the current file is asked for alone");
        return Promise.resolve(makeOutline([]));
      },
      outlinesFor: (_c, paths, priority) => {
        together.push({ paths, priority });
        return Promise.resolve(
          paths.map((p): PromiseSettledResult<ServerBlobOutline | null> =>
            p === "src/down.ts"
              ? { status: "rejected", reason: new OutlineUnavailableError("crash") }
              : {
                  status: "fulfilled",
                  value: makeOutline([makeSymbol("function", "helper", 4, 6)]),
                },
          ),
        );
      },
      grepFiles: () => Promise.resolve(["src/h.ts", "src/down.ts", "src/i.ts"]),
      scopeDiffFiles: () => Promise.resolve([]),
    },
  );

  assert.deepEqual(together, [
    { paths: ["src/h.ts", "src/down.ts", "src/i.ts"], priority: "foreground" },
  ]);
  assert.deepEqual(
    res.candidates.map((c) => c.path),
    ["src/h.ts", "src/i.ts"],
  );
  assert.equal(res.transient, true);
});

void test("a lookup its reader gave up on parses no candidate files", async () => {
  const gone = new AbortController();
  const asked: string[] = [];
  await assert.rejects(
    findDefinitions(
      { commit: "c", path: "src/b.ts", line: 1, column: 0, signal: gone.signal },
      {
        fileText: () => Promise.resolve("helper();\n"),
        outlineFor: (_c, p) => {
          asked.push(p);
          return Promise.resolve(makeOutline([]));
        },
        grepFiles: () => {
          gone.abort();
          return Promise.reject(new Error("git grep was killed"));
        },
        scopeDiffFiles: () => Promise.resolve([]),
      },
    ),
    { name: "AbortError" },
  );
  assert.deepEqual(asked, ["src/b.ts"]);
});

void test("an import's file is looked for among all the paths it can name at once, and reads none that has an outline", async () => {
  const text: Record<string, string> = {
    "src/a.ts": 'import { helper } from "./h";\nhelper();\n',
    "src/h/index.ts": "export function helper() {}\n",
  };
  const looked: (readonly string[])[] = [];
  const res = await rawFindDefinitions(
    { commit: "c", path: "src/a.ts", line: 2, column: 0 },
    {
      fileText: (_c, p) => Promise.reject(new Error(`read ${p}`)),
      filesExist: (_c, paths) => {
        looked.push(paths);
        return Promise.resolve(paths.map((p) => p in text));
      },
      outlineFor: (_c, p) =>
        Promise.resolve(
          makeOutline(p === "src/h/index.ts" ? [makeSymbol("function", "helper", 1, 1)] : []),
        ),
      resolveFor: (_c, p, line, column, query) =>
        sharedTestEngine.resolve(text[p] ?? "", languageFor(p), line, column, query),
    },
  );
  assert.deepEqual(looked, [expandRelativeModuleCandidates("src/h")]);
  assert.deepEqual(
    res.candidates.map((c) => [c.path, c.line, c.match]),
    [["src/h/index.ts", 1, "import"]],
  );
});

void test("an import's file is looked for one path at a time when they cannot be asked for together", async () => {
  const text: Record<string, string> = {
    "src/a.ts": 'import { helper } from "./h";\nhelper();\n',
    "src/h/index.ts": "export function helper() {}\n",
  };
  const res = await findDefinitions(
    { commit: "c", path: "src/a.ts", line: 2, column: 0 },
    {
      fileText: (_c, p) => Promise.resolve(text[p] ?? null),
      filesExist: () => Promise.reject(new Error("git failed")),
      outlineFor: (_c, p) =>
        Promise.resolve(
          makeOutline(p === "src/h/index.ts" ? [makeSymbol("function", "helper", 1, 1)] : []),
        ),
    },
  );
  assert.deepEqual(
    res.candidates.map((c) => [c.path, c.line, c.match]),
    [["src/h/index.ts", 1, "import"]],
  );
});

void test("a path the file view cannot show takes none of the files a lookup may parse", async () => {
  // A barrel re-exporting as many modules as fit beside it; the last one has the function.
  const modules = Array.from({ length: MAX_DEFINITION_FILES - 1 }, (_, i) => `m${i}`);
  const text: Record<string, string> = {
    "src/a.ts": 'import { helper } from "./barrel";\nhelper();\n',
    "src/barrel/index.ts": modules.map((m) => `export * from "./${m}";\n`).join(""),
    ...Object.fromEntries(modules.map((m) => [`src/barrel/${m}.ts`, `export const ${m} = 1;\n`])),
  };
  text[`src/barrel/${modules.at(-1)}.ts`] = "export function helper() {}\n";
  const res = await findDefinitions(
    { commit: "c", path: "src/a.ts", line: 2, column: 0 },
    {
      fileText: (_c, p) => Promise.resolve(text[p] ?? null),
      filesExist: (_c, paths) =>
        Promise.resolve(paths.map((p) => p in text || p === "src/barrel.ts")),
      outlineFor: async (_c, p) => {
        const source = text[p];
        const symbols =
          source === undefined ? null : await sharedTestEngine.extractOutline(source, "typescript");
        return symbols && makeOutline(symbols);
      },
    },
  );
  assert.deepEqual(
    res.candidates.map((c) => [c.path, c.match]),
    [[`src/barrel/${modules.at(-1)}.ts`, "import"]],
  );
});
