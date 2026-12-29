// What the engine and the server may know of each other. An engine serves one host: it imports
// nothing of the server's that knows several, and keeps nothing where another engine would meet
// it. The server asks an engine through `Engine` alone, never its sessions or its accounts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseModule, pathTo, programOf, reachedFrom, takenBy } from "./helpers/moduleImports.ts";

/** The modules above every engine: the server, what starts it, and what it serves beside a host. */
const TOP = [
  "desktopMain.ts",
  "hostRoutes.ts",
  "hostSlots.ts",
  "hostSource.ts",
  "installRoutes.ts",
  "launch.ts",
  "localChanges.ts",
  "mergedLists.ts",
  "retiredRoutes.ts",
  "server.ts",
];

void test("an engine imports nothing above it, types included", () => {
  // `hostAnswers.ts` is the one file the two sides share: the engine takes what a host answers
  // from it, and never the slots of the hosts.
  const shared = "hostAnswers.ts";
  const cameFrom = reachedFrom(["engine.ts"], (file) => file !== shared);
  // Not vacuous: the walk follows values and types, past the engine's own imports.
  assert.ok(cameFrom.has("github.ts") && cameFrom.has("gitAuth.ts"));
  for (const file of TOP) assert.deepEqual(pathTo(cameFrom, file), [], `${file} is imported`);
  const taken = [...cameFrom.keys()]
    .filter((file) => file.endsWith(".ts") && file !== shared)
    .flatMap((file) => takenBy(file).map((name) => ({ file, ...name })))
    .filter(({ from }) => from === shared);
  assert.deepEqual(taken, [{ file: "engine.ts", from: shared, name: "HostAnswers", type: true }]);
});

interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

const isAstNode = (node: unknown): node is AstNode =>
  typeof node === "object" && node !== null && "type" in node && typeof node.type === "string";

const nameOf = (node: unknown): string =>
  isAstNode(node) && typeof node.name === "string" ? node.name : "?";

/** Whether `init` can hold nothing that changes: a function, or a value written out in full. */
const isFixed = (init: unknown): boolean => {
  if (!isAstNode(init)) return false;
  switch (init.type) {
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return true;
    case "Literal":
      // A `g` or `y` pattern keeps its place between two uses.
      return !("regex" in init) || !/\/[a-z]*[gy][a-z]*$/.test(String(init.raw));
    case "BinaryExpression":
      return isFixed(init.left) && isFixed(init.right);
    default:
      return false;
  }
};

/** The elements of a list written out in full, null for anything else. */
const elementsOf = (node: unknown): readonly unknown[] | null =>
  isAstNode(node) && node.type === "ArrayExpression" && Array.isArray(node.elements)
    ? node.elements
    : null;

/** Whether `node` is a map's entry, both its key and its value ones that can't change. */
const isFixedPair = (node: unknown): boolean => {
  const pair = elementsOf(node);
  return pair?.length === 2 && pair.every(isFixed);
};

/**
 * Whether `id` is declared a set or a map nothing is put into, and `init` makes it here, of
 * entries written out in full: the declaration alone would let another module's in. A list held
 * in it could be changed through it.
 */
const isReadonlyTable = (id: unknown, init: unknown): boolean => {
  if (!isAstNode(id) || !isAstNode(id.typeAnnotation)) return false;
  const { typeAnnotation: type } = id.typeAnnotation;
  if (!isAstNode(type) || !/^Readonly(Set|Map)$/.test(nameOf(type.typeName))) return false;
  if (!isAstNode(init) || init.type !== "NewExpression") return false;
  const { callee, arguments: given } = init;
  if (!Array.isArray(given) || given.length > 1) return false;
  const entries = given.length === 0 ? [] : elementsOf(given[0]);
  if (entries === null) return false;
  switch (nameOf(callee)) {
    case "Set":
      return entries.every(isFixed);
    case "Map":
      return entries.every(isFixedPair);
    default:
      return false;
  }
};

/** What a module holds outside its functions that could change, by name. */
const stateIn = ({ body }: ReturnType<typeof programOf>): string[] =>
  body.flatMap((statement: unknown): string[] => {
    assert.ok(isAstNode(statement));
    const declared =
      statement.type === "ExportNamedDeclaration" && isAstNode(statement.declaration)
        ? statement.declaration
        : statement;
    switch (declared.type) {
      case "ImportDeclaration":
      case "ExportNamedDeclaration":
      case "FunctionDeclaration":
      case "TSInterfaceDeclaration":
      case "TSTypeAliasDeclaration":
        return [];
      case "VariableDeclaration": {
        const { kind, declarations } = declared;
        assert.ok(Array.isArray(declarations));
        return declarations
          .filter(isAstNode)
          .filter(
            ({ id, init }) => kind !== "const" || !(isFixed(init) || isReadonlyTable(id, init)),
          )
          .map(({ id }) => nameOf(id));
      }
      default:
        // A class may hold statics, and a bare statement may do anything.
        return [declared.type];
    }
  });

void test("an engine's module holds nothing two engines would share", () => {
  assert.deepEqual(stateIn(programOf("engine.ts")), []);
  // Not vacuous: a table filled as sessions are written is seen where one is kept.
  assert.ok(stateIn(programOf("reconcileScopes.ts")).includes("reconciles"));
});

void test("a table counts as fixed only when nothing in it can change", () => {
  const stateOf = (declared: string): string[] => stateIn(parseModule("table.ts", declared));
  for (const fixed of [
    'const T: ReadonlySet<string> = new Set(["a", "b"]);',
    "const T: ReadonlySet<string> = new Set();",
    'const T: ReadonlyMap<string, number> = new Map([["a", 1], ["b", 2]]);',
  ]) {
    assert.deepEqual(stateOf(fixed), [], fixed);
  }
  for (const changing of [
    'const T: ReadonlyMap<string, string[]> = new Map([["a", []]]);',
    'const T: ReadonlyMap<string, string[]> = new Map([["a", ["b"]]]);',
    'const T: ReadonlySet<string[]> = new Set([["a", "b"]]);',
    'const T: ReadonlyMap<string, object> = new Map([["a", {}]]);',
    "const T: ReadonlySet<string> = new Set(others);",
    'const T = new Map([["a", 1]]);',
  ]) {
    assert.deepEqual(stateOf(changing), ["T"], changing);
  }
});

/** What a session or an account is read, made or bound with. */
const OF_ONE_HOST = [
  "account/",
  "browse",
  "github",
  "identity",
  "merge",
  "outbox.ts",
  "poller",
  "providers/github/",
  "reach",
  "review.ts",
  "search.ts",
  "sessionCache.ts",
  "sessions.ts",
];

void test("the server reaches an engine through `Engine` alone", () => {
  const taken = takenBy("server.ts");
  const ofEngine = taken.filter(({ from }) => from === "engine.ts");
  // Not even to make one: a slot's source does.
  assert.deepEqual(
    ofEngine.filter(({ type }) => !type),
    [],
  );
  assert.ok(ofEngine.some(({ name, type }) => name === "Engine" && type));

  // Of what an engine is made with it names types, for the hooks tests drive an engine by, and
  // reads one spelling of a PR.
  assert.deepEqual(
    taken
      .filter(({ from, type }) => !type && !TOP.includes(from))
      .filter(({ from }) => OF_ONE_HOST.some((start) => from.startsWith(start)))
      .map(({ from, name }) => ({ from, name })),
    [{ from: "providers/github/prKeys.ts", name: "legacyKey" }],
  );
});

void test("the server reads an engine's hooks for tests in one place, only to hand them out", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/server.ts"), "utf8");
  const [before = "", after = "", ...more] = source.split("\n  return engine.test;\n");
  assert.deepEqual(more, []);
  assert.match(before, /const testHooksOf = [^;]+=> \{\n(?: {2}.*\n)* {2}.*$/, "in testHooksOf");
  // `.test(` is a pattern's.
  for (const part of [before, after]) {
    assert.doesNotMatch(part, /\.test\b(?!\()|\{[^{}]*\btest\b[^{}]*\} = |\["test"\]/);
  }

  // The server that answers requests names `testHooksOf` once: for what rides along on it.
  const start = after.indexOf("export const startServerWith");
  assert.ok(start > 0);
  const [answering = "", handedOut = "", ...others] = after.slice(start).split("testHooksOf(");
  assert.deepEqual(others, []);
  assert.match(answering, /const riding = [^;]+=> \(\{\n {4}get: \(\) => $/);
  assert.match(handedOut, /^server, undefined\)\?\.\[name\],\n/);
  assert.doesNotMatch(
    after.slice(start),
    /\b(?:sessionsOf|pollerOf|identitiesOf|sessionIdentitiesOf|serverControllersOf)\(/,
  );
});
