import { test } from "node:test";
import assert from "node:assert/strict";

import type { DefinitionPayload, DiffFile } from "@purr/api-types";
import { languageFor } from "@purr/highlight";
import { identifierAt } from "@purr/symbols";
import {
  findDefinitions,
  findDefinitionsInLines,
  type DefinitionLookupDeps,
} from "../src/definition.ts";
import { MAX_REFERENCES_RESOLVED } from "../src/symbols/scopes.ts";
import { createEngine } from "../src/highlight/engine.ts";
import {
  OutlineUnavailableError,
  TooLargeAheadError,
  type HighlightPriority,
} from "../src/highlightService.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";

const engine = createEngine({ grammarsDir: testGrammarsDir() });

const CALLER = [
  'import { backoff, Clock, type Options } from "./retry.ts";', // 1
  'import * as retry from "./retry.ts";', // 2
  "const LIMIT = 3;", // 3
  "function local(n: number) {", // 4
  "  return n + LIMIT;", // 5
  "}", // 6
  "export function run(options: Options) {", // 7
  "  const inner = (x: number) => x + 1;", // 8
  "  local(1); local(2); inner(3);", // 9
  "  backoff(1); retry.backoff(2);", // 10
  "  new Clock().sleep(4);", // 11
  "  // backoff in a comment", // 12
  "  elsewhere(5);", // 13
  "}", // 14
  "",
].join("\n");

const RETRY = [
  "export interface Options { max: number }",
  "export function backoff(n: number) { return n; }",
  "export class Clock { sleep(n: number) { return n; } }",
  "",
].join("\n");

const FILES: Record<string, string> = { "src/run.ts": CALLER, "src/retry.ts": RETRY };

interface Calls {
  greps: number;
  diffs: number;
  priorities: Set<HighlightPriority | undefined>;
}

const depsOver = (
  files: Record<string, string>,
  overrides: Partial<DefinitionLookupDeps> = {},
): { deps: DefinitionLookupDeps; calls: Calls } => {
  const calls: Calls = { greps: 0, diffs: 0, priorities: new Set() };
  const deps: DefinitionLookupDeps = {
    fileText: async (_commit, path) => files[path] ?? null,
    outlineFor: async (_commit, path, priority) => {
      calls.priorities.add(priority);
      const text = files[path];
      const language = languageFor(path);
      if (text === undefined || !language) return null;
      const symbols = await engine.extractOutline(text, language);
      if (!symbols) return null;
      const { imports, exports } = symbols;
      return {
        blob: "b".repeat(40),
        language,
        symbols,
        ...(imports ? { imports } : {}),
        ...(exports ? { exports } : {}),
      };
    },
    resolveFor: async (_commit, path, line, column, query) => {
      const text = files[path];
      return text === undefined
        ? null
        : engine.resolve(text, languageFor(path), line, column, query);
    },
    grepFiles: async () => {
      calls.greps++;
      return Object.keys(files);
    },
    scopeDiffFiles: async (): Promise<readonly DiffFile[]> => {
      calls.diffs++;
      return [];
    },
    ...overrides,
  };
  return { deps, calls };
};

/** Every position answered, as `line:column name -> path:line`. */
const flat = (answers: Awaited<ReturnType<typeof findDefinitionsInLines>>["answers"]): string[] =>
  answers
    .flatMap(({ at, definition }) =>
      at.map(([line, column]) => {
        const [target] = definition.candidates;
        return `${line}:${column} ${definition.name} -> ${target?.path}:${target?.line}`;
      }),
    )
    .toSorted();

void test("a block of lines answers the functions its file and its imports prove", async () => {
  const { deps, calls } = depsOver(FILES);
  const { answers } = await findDefinitionsInLines(
    { commit: "c", path: "src/run.ts", from: 9, to: 14 },
    deps,
  );
  assert.deepEqual(
    flat(answers),
    [
      "9:2 local -> src/run.ts:4",
      "9:12 local -> src/run.ts:4",
      "9:22 inner -> src/run.ts:8",
      "10:2 backoff -> src/retry.ts:2",
      "10:20 backoff -> src/retry.ts:2",
      "11:6 Clock -> src/retry.ts:3",
    ].toSorted(),
  );
  assert.equal(calls.greps, 0, "names that nothing proves are left for a click");
  assert.equal(answers.filter((a) => a.definition.name === "local").length, 1, "one answer, twice");
});

void test("each answer is the one a click at that position gets", async () => {
  const { deps } = depsOver(FILES);
  const { answers } = await findDefinitionsInLines(
    { commit: "c", path: "src/run.ts", from: 1, to: 14 },
    deps,
  );
  assert.ok(answers.length >= 5);
  const lines = CALLER.split("\n");
  for (const { at, definition } of answers) {
    for (const [line, column] of at) {
      assert.equal(
        identifierAt(lines[line - 1]!, column)?.start,
        column,
        "the column a click asks",
      );
      const clicked: DefinitionPayload = await findDefinitions(
        { commit: "c", path: "src/run.ts", line, column },
        deps,
      );
      assert.deepEqual(definition, clicked);
    }
  }
});

void test("a block is read in the background, and its diff once", async () => {
  const { deps, calls } = depsOver(FILES);
  await findDefinitionsInLines({ commit: "c", path: "src/run.ts", from: 1, to: 14 }, deps);
  assert.deepEqual([...calls.priorities], ["background"]);
  assert.equal(calls.diffs, 1);
});

void test("what cannot be read right now is left out, for the click to ask again", async () => {
  const { deps } = depsOver(FILES);
  const { answers } = await findDefinitionsInLines(
    { commit: "c", path: "src/run.ts", from: 9, to: 11 },
    {
      ...deps,
      outlineFor: (commit, path, priority) =>
        path === "src/retry.ts"
          ? Promise.reject(new OutlineUnavailableError())
          : deps.outlineFor(commit, path, priority),
    },
  );
  assert.deepEqual(
    answers.map((a) => a.definition.name),
    ["local", "inner"],
  );
});

void test("a file too large to read ahead of a click leaves out what needs it, and only that", async () => {
  const { deps } = depsOver(FILES);
  const without = (large: string): DefinitionLookupDeps => ({
    ...deps,
    resolveFor: (commit, path, ...rest) =>
      path === large
        ? Promise.reject(new TooLargeAheadError())
        : deps.resolveFor(commit, path, ...rest),
  });
  const block = { commit: "c", path: "src/run.ts", from: 9, to: 14 };

  const importing = await findDefinitionsInLines(block, without("src/retry.ts"));
  assert.deepEqual(
    flat(importing.answers),
    [
      "9:2 local -> src/run.ts:4",
      "9:12 local -> src/run.ts:4",
      "9:22 inner -> src/run.ts:8",
    ].toSorted(),
  );
  assert.deepEqual(await findDefinitionsInLines(block, without("src/run.ts")), { answers: [] });
});

void test("a reader who left stops the lookups that remain", async () => {
  const controller = new AbortController();
  const { deps } = depsOver(FILES);
  let exportsAsked = 0;
  await assert.rejects(
    findDefinitionsInLines(
      { commit: "c", path: "src/run.ts", from: 9, to: 11, signal: controller.signal },
      {
        ...deps,
        resolveFor: (commit, path, line, column, query) => {
          if (query?.exportedName !== undefined) {
            exportsAsked++;
            controller.abort();
          }
          return deps.resolveFor(commit, path, line, column, query);
        },
      },
    ),
    { name: "AbortError" },
  );
  assert.equal(exportsAsked, 1);
});

void test("a file with no grammar, or none at all, answers nothing", async () => {
  const { deps } = depsOver({ "notes.txt": "backoff(1)\n" });
  for (const path of ["notes.txt", "gone.ts"]) {
    assert.deepEqual(await findDefinitionsInLines({ commit: "c", path, from: 1, to: 9 }, deps), {
      answers: [],
    });
  }
});

void test("a diff that cannot be read is no answer to keep, for a block or a click", async () => {
  const { deps } = depsOver(FILES, {
    scopeDiffFiles: () => Promise.reject(new Error("git diff failed")),
  });
  const block = { commit: "c", path: "src/run.ts", from: 9, to: 11 };
  assert.deepEqual(await findDefinitionsInLines(block, deps), { answers: [] });
  const clicked = await findDefinitions(
    { commit: "c", path: "src/run.ts", line: 9, column: 2 },
    deps,
  );
  assert.equal(clicked.candidates[0]?.line, 4);
  assert.equal(clicked.transient, true);
});

void test("a reader who left during the last lookup gets no answer", async () => {
  const controller = new AbortController();
  const { deps } = depsOver(FILES);
  await assert.rejects(
    findDefinitionsInLines(
      { commit: "c", path: "src/run.ts", from: 11, to: 11, signal: controller.signal },
      {
        ...deps,
        resolveFor: (commit, path, line, column, query) => {
          if (query?.exportedName !== undefined) controller.abort();
          return deps.resolveFor(commit, path, line, column, query);
        },
      },
    ),
    { name: "AbortError" },
  );
});

void test("lines packed with calls are resolved up to a limit", async () => {
  const packed = `function f() {}\n${`${"f();".repeat(400)}\n`.repeat(20)}`;
  const { deps } = depsOver({ "src/packed.ts": packed });
  const { answers } = await findDefinitionsInLines(
    { commit: "c", path: "src/packed.ts", from: 2, to: 21 },
    deps,
  );
  assert.equal(answers.flatMap(({ at }) => at).length, MAX_REFERENCES_RESOLVED);
});
