import { test } from "node:test";
import assert from "node:assert/strict";

import type { DefinitionPayload, DiffFile } from "@purr/api-types";
import { languageFor } from "@purr/highlight";
import { identifierAt } from "@purr/symbols";
import {
  findDefinitions,
  findDefinitionsInLines,
  MAX_NAMES_SEARCHED,
  type DefinitionLookupDeps,
} from "../src/definition.ts";
import { MAX_REFERENCES_RESOLVED } from "../src/symbols/references.ts";
import { createEngine } from "../src/highlight/engine.ts";
import { OutlineUnavailableError, type HighlightPriority } from "../src/highlightService.ts";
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

void test("a block of lines answers the functions it uses, by proof before by name", async () => {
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
      "11:14 sleep -> src/retry.ts:3",
      "13:2 elsewhere -> undefined:undefined",
    ].toSorted(),
  );
  assert.equal(calls.greps, 2, "only the names that nothing proves are searched for");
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

void test("a name is not matched for what the resolver could not say, in a block or for good", async () => {
  const files = {
    "src/use.ts": 'import { helper } from "./utilities.ts";\nhelper(1);\n',
    "src/utilities.ts": "export function helper(n: number) { return n; }\n",
    "src/other.ts": "function helper(s: string) { return s; }\n",
  };
  const { deps } = depsOver(files);
  const block = { commit: "c", path: "src/use.ts", from: 2, to: 2 };
  assert.deepEqual(flat((await findDefinitionsInLines(block, deps)).answers), [
    "2:0 helper -> src/utilities.ts:1",
  ]);
  const failing: DefinitionLookupDeps = {
    ...deps,
    resolveFor: (commit, path, line, column, query) =>
      query?.exportedName === undefined
        ? deps.resolveFor(commit, path, line, column, query)
        : Promise.reject(new OutlineUnavailableError()),
  };
  assert.deepEqual((await findDefinitionsInLines(block, failing)).answers, []);
  const clicked = await findDefinitions(
    { commit: "c", path: "src/use.ts", line: 2, column: 0 },
    failing,
  );
  assert.equal(clicked.candidates.length, 2, "a click shows what the name finds");
  assert.equal(clicked.transient, true, "until it is asked again");
});

void test("a click where the resolver could not answer is asked again", async () => {
  const { deps } = depsOver(FILES, {
    resolveFor: () => Promise.reject(new OutlineUnavailableError()),
  });
  const at = { commit: "c", path: "src/run.ts", line: 9, column: 2 };
  const byName = await findDefinitions(at, deps);
  assert.equal(byName.candidates[0]?.line, 4);
  assert.equal(byName.transient, true);
});

void test("a click in a file that could not be read is asked again", async () => {
  const { deps } = depsOver(FILES, {
    resolveFor: async () => null,
    fileText: () => Promise.reject(new Error("git cat-file")),
  });
  const unread = await findDefinitions(
    { commit: "c", path: "src/run.ts", line: 9, column: 2 },
    deps,
  );
  assert.deepEqual(unread, { name: "", candidates: [], complete: false, transient: true });
});

const SHOP = [
  "export function price(cart: any, total: number) {", // 1
  "  cart.applyTax(total);", // 2
  "  cart.applyTax(2);", // 3
  "  cart.owner;", // 4
  "  nowhere();", // 5
  "  return new Receipt(total);", // 6
  "}", // 7
  "",
].join("\n");
const SHOP_FILES: Record<string, string> = {
  "src/shop.ts": SHOP,
  "src/tax.ts": "export class Tax { owner = 1; applyTax(n: number) { return n; } }\n",
  "src/receipt.ts": "export class Receipt { constructor(readonly total: number) {} }\n",
};

void test("a call that only its name can find is searched for, once a name", async () => {
  const searched: string[] = [];
  const { deps } = depsOver(SHOP_FILES, {
    grepFiles: async (_commit, name) => {
      searched.push(name);
      return Object.keys(SHOP_FILES).filter((path) => SHOP_FILES[path]!.includes(name));
    },
  });
  const { answers } = await findDefinitionsInLines(
    { commit: "c", path: "src/shop.ts", from: 1, to: 7 },
    deps,
  );
  assert.deepEqual(flat(answers), [
    "1:16 price -> src/shop.ts:1",
    "2:7 applyTax -> src/tax.ts:1",
    "3:7 applyTax -> src/tax.ts:1",
    "5:2 nowhere -> undefined:undefined",
    "6:13 Receipt -> src/receipt.ts:1",
  ]);
  assert.deepEqual(
    searched.toSorted(),
    ["Receipt", "applyTax", "nowhere"],
    "no search for `owner`",
  );

  for (const { at, definition } of answers) {
    for (const [line, column] of at) {
      const clicked = await findDefinitions(
        { commit: "c", path: "src/shop.ts", line, column },
        deps,
      );
      assert.deepEqual(definition, clicked, `${line}:${column}`);
    }
  }
});

void test("a call is found in a language whose scopes are not read", async () => {
  const files = {
    "main.go": "package main\n\nfunc main() {\n\tserve(1)\n}\n",
    "serve.go": "package main\n\nfunc serve(n int) int { return n }\n",
  };
  const { deps } = depsOver(files);
  const { answers } = await findDefinitionsInLines(
    { commit: "c", path: "main.go", from: 1, to: 5 },
    deps,
  );
  assert.deepEqual(flat(answers), ["4:1 serve -> serve.go:3"]);
});

void test("other requests have their turn between the lookups of a block", async () => {
  const { deps } = depsOver(SHOP_FILES);
  // Everything in memory, as it is for the later uses in a block.
  const files = new Map<string, ReturnType<typeof deps.outlineFor>>();
  const kept: DefinitionLookupDeps = {
    ...deps,
    outlineFor: (commit, path, priority) => {
      const outline = files.get(path) ?? deps.outlineFor(commit, path, priority);
      files.set(path, outline);
      return outline;
    },
  };
  const block = { commit: "c", path: "src/shop.ts", from: 1, to: 7 };
  await findDefinitionsInLines(block, kept);
  let turns = 0;
  let running = true;
  const turn = (): void => {
    turns++;
    if (running) setImmediate(turn);
  };
  setImmediate(turn);
  const { answers } = await findDefinitionsInLines(block, kept);
  running = false;
  const uses = answers.reduce((sum, { at }) => sum + at.length, 0);
  assert.ok(turns >= uses, `${turns} turns for ${uses} uses`);
});

void test("lines that call many names search for the first of them", async () => {
  const count = MAX_NAMES_SEARCHED + 5;
  const text = Array.from({ length: count }, (_, i) => `gone${i}();`).join("\n");
  const { deps, calls } = depsOver({ "src/many.ts": text });
  const { answers } = await findDefinitionsInLines(
    { commit: "c", path: "src/many.ts", from: 1, to: count },
    deps,
  );
  assert.equal(calls.greps, MAX_NAMES_SEARCHED);
  assert.equal(answers.length, MAX_NAMES_SEARCHED);
});

void test("a search that failed is no answer to keep, whatever else was found", async () => {
  const files = {
    "main.go":
      "package main\n\nfunc serve(n int) int { return n }\n\nfunc main() {\n\ts.serve(1)\n\tnowhere()\n}\n",
    "other.go": "package main\n\nfunc (s S) serve(n int) int { return n }\n",
  };
  const block = { commit: "c", path: "main.go", from: 6, to: 7 };
  const names = async (deps: DefinitionLookupDeps): Promise<string[]> =>
    (await findDefinitionsInLines(block, deps)).answers.map((a) => a.definition.name);
  assert.deepEqual(await names(depsOver(files).deps), ["serve", "nowhere"]);
  const failing = depsOver(files, { grepFiles: () => Promise.reject(new Error("git grep")) });
  const clicked = await findDefinitions(
    { commit: "c", path: "main.go", line: 6, column: 3 },
    failing.deps,
  );
  assert.equal(clicked.candidates.length, 1, "a click still shows what this file has");
  assert.deepEqual(await names(failing.deps), []);
});

/** Calls of `run` on receivers imported under other names, each searched for by the name it has there. */
const renamedReceivers = (count: number): Record<string, string> => ({
  "src/many.ts": [
    ...Array.from(
      { length: count },
      (_, i) => `import { Real${i} as local${i} } from "./gone.ts";`,
    ),
    ...Array.from({ length: count }, (_, i) => `local${i}.run();`),
  ].join("\n"),
});

void test("a search for the name a receiver was imported by counts as one that can fail", async () => {
  const { deps } = depsOver(renamedReceivers(1), {
    grepFiles: (_commit, name) =>
      name === "run" ? Promise.resolve([]) : Promise.reject(new Error("git grep")),
  });
  const { answers } = await findDefinitionsInLines(
    { commit: "c", path: "src/many.ts", from: 2, to: 2 },
    deps,
  );
  assert.deepEqual(answers, []);
});

void test("every search of a block counts towards its limit, and none past it is an answer", async () => {
  const count = MAX_NAMES_SEARCHED + 5;
  const { deps, calls } = depsOver(renamedReceivers(count));
  const { answers } = await findDefinitionsInLines(
    { commit: "c", path: "src/many.ts", from: count + 1, to: count * 2 },
    deps,
  );
  assert.equal(calls.greps, MAX_NAMES_SEARCHED);
  // `run` itself took one search, so one receiver fewer had its own.
  assert.equal(answers.flatMap(({ at }) => at).length, MAX_NAMES_SEARCHED - 1);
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

void test("a large file's parse waits until its reader has stayed a while, and no longer", async () => {
  const { deps } = depsOver(FILES);
  /** How long the block holds a large file's parse, or rejects with, when asked to. */
  const hold = async (shownFor: number, signal?: AbortSignal): Promise<number> => {
    let held = Number.NaN;
    const block = { commit: "c", path: "src/run.ts", from: 9, to: 9, shownFor };
    await findDefinitionsInLines(signal ? { ...block, signal } : block, {
      ...deps,
      resolveFor: async (commit, path, line, column, query, beforeLargeParse) => {
        if (query?.referencesIn) {
          const started = performance.now();
          await beforeLargeParse?.();
          held = performance.now() - started;
        }
        return deps.resolveFor(commit, path, line, column, query);
      },
    });
    return held;
  };
  const first = await hold(0);
  assert.ok(first > 900, `held ${first} ms`);
  const rest = await hold(600);
  assert.ok(rest > 300 && rest < 900, `held ${rest} ms`);
  const later = await hold(5000);
  assert.ok(later < 500, `held ${later} ms`);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  const started = performance.now();
  await assert.rejects(hold(0, controller.signal), { name: "AbortError" });
  assert.ok(performance.now() - started < 500, "let go when the reader left, not a second later");
});

void test("lines a reader left before their turn are not read at all", async () => {
  let asked = 0;
  const { deps } = depsOver(FILES, {
    resolveFor: async () => {
      asked++;
      return null;
    },
  });
  const block = { commit: "c", path: "src/run.ts", from: 9, to: 9, signal: AbortSignal.abort() };
  await assert.rejects(findDefinitionsInLines(block, deps), { name: "AbortError" });
  assert.equal(asked, 0);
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
