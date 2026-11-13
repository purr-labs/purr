import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Language, Parser, Query } from "web-tree-sitter";

import { validateQueryAndPredicates } from "../grammars/verify.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import {
  buildScopeTree,
  LOCALS_QUERIES,
  localsQueryForGrammar,
  proveModuleExport,
  resolveAt,
  SCOPE_GRAMMAR_TABLES,
  type ScopePositionNamespace,
  type ScopeResolveResult,
} from "../src/symbols/scopes.ts";

let parserInstance: Parser | null = null;
let loadedPython: { lang: Language; query: Query } | null = null;

const getPythonGrammar = async (): Promise<{ parser: Parser; lang: Language; query: Query }> => {
  if (!parserInstance) {
    const wasmPath = fileURLToPath(import.meta.resolve("web-tree-sitter/web-tree-sitter.wasm"));
    await Parser.init({ locateFile: () => wasmPath });
    parserInstance = new Parser();
  }
  if (!loadedPython) {
    const grammarsDir = testGrammarsDir();
    const wasmBytes = readFileSync(join(grammarsDir, "python", "python.wasm"));
    const lang = await Language.load(wasmBytes);
    const query = validateQueryAndPredicates(
      lang,
      localsQueryForGrammar("python"),
      "python/locals.scm",
    );
    loadedPython = { lang, query };
  }
  return { parser: parserInstance, ...loadedPython };
};

const runPythonResolve = async (
  source: string,
  cursor: { line: number; column: number },
  customQuerySource?: string,
): Promise<ScopeResolveResult> => {
  const { parser, lang, query } = await getPythonGrammar();
  parser.setLanguage(lang);
  const tree = parser.parse(source);
  if (!tree) throw new Error("Failed to parse python");
  const activeQuery = customQuerySource !== undefined ? new Query(lang, customQuerySource) : query;
  try {
    const matches = activeQuery.matches(tree.rootNode);
    const scopeTree = buildScopeTree(tree.rootNode, matches, SCOPE_GRAMMAR_TABLES.python);
    return resolveAt(scopeTree, cursor, { text: source });
  } finally {
    if (customQuerySource !== undefined) {
      activeQuery.delete();
    }
    tree.delete();
  }
};

type ExpectedPythonTarget =
  | {
      kind: "local";
      lines: number[];
      chain?: string[];
      identifier?: string;
      position?: ScopePositionNamespace;
      paramKind?: "parameter" | "variable";
    }
  | {
      kind: "module";
      lines: number[];
      chain?: string[];
      identifier?: string;
      position?: ScopePositionNamespace;
    }
  | {
      kind: "import";
      imported: string;
      source: string;
      submoduleChain?: string[];
      line?: number;
      chain?: string[];
      identifier?: string;
    }
  | {
      kind: "receiver";
      receiverKind: "this" | "super" | "private";
      isStatic: boolean;
      classStartLine: number;
      classEndLine?: number;
      chain?: string[];
      identifier?: string;
    }
  | {
      kind: "unresolved";
      chain?: string[];
      identifier?: string;
    };

interface PythonConformanceCase {
  name: string;
  source: string;
  cursor: { line: number; column: number };
  expected: ExpectedPythonTarget;
}

const assertExpected = (
  actual: ScopeResolveResult,
  expected: ExpectedPythonTarget,
  label: string,
): void => {
  if (expected.identifier !== undefined) {
    assert.equal(actual.identifier, expected.identifier, `${label}: identifier`);
  }
  if (expected.chain !== undefined) {
    assert.deepEqual(actual.chain, expected.chain, `${label}: chain`);
  }
  if ("position" in expected && expected.position !== undefined) {
    assert.equal(actual.position, expected.position, `${label}: position`);
  }
  assert.equal(
    actual.binding.kind,
    expected.kind,
    `${label}: expected binding kind ${expected.kind}, got ${JSON.stringify(actual)}`,
  );

  if (expected.kind === "local" && actual.binding.kind === "local") {
    assert.deepEqual(
      actual.binding.ranges.map((r) => r.startLine),
      expected.lines,
      `${label}: local lines`,
    );
    if (expected.paramKind !== undefined) {
      assert.equal(actual.binding.ranges[0]?.kind, expected.paramKind, `${label}: paramKind`);
    }
  } else if (expected.kind === "module" && actual.binding.kind === "module") {
    assert.deepEqual(
      actual.binding.ranges.map((r) => r.startLine),
      expected.lines,
      `${label}: module lines`,
    );
  } else if (expected.kind === "import" && actual.binding.kind === "import") {
    assert.equal(actual.binding.imported, expected.imported, `${label}: imported`);
    assert.equal(actual.binding.source, expected.source, `${label}: source`);
    if (expected.submoduleChain !== undefined) {
      assert.deepEqual(
        actual.binding.submoduleChain,
        expected.submoduleChain,
        `${label}: submoduleChain`,
      );
    }
    if (expected.line !== undefined) {
      assert.equal(actual.binding.ranges[0]?.startLine, expected.line, `${label}: import line`);
    }
  } else if (expected.kind === "receiver" && actual.binding.kind === "receiver") {
    assert.equal(actual.binding.receiverKind, expected.receiverKind, `${label}: receiverKind`);
    assert.equal(actual.binding.isStatic, expected.isStatic, `${label}: isStatic`);
    assert.equal(
      actual.binding.classRange.startLine,
      expected.classStartLine,
      `${label}: classStartLine`,
    );
    if (expected.classEndLine !== undefined) {
      assert.equal(
        actual.binding.classRange.endLine,
        expected.classEndLine,
        `${label}: classEndLine`,
      );
    }
  }
};

const PYTHON_CONFORMANCE_CASES: readonly PythonConformanceCase[] = [
  // --- 1. Basic & Parameter Binding Forms ---
  {
    name: "module-level function and constant resolve to module",
    source: [
      "DEFAULT_TIMEOUT = 30", // 1
      "def helper():", // 2
      "    return DEFAULT_TIMEOUT", // 3
      "helper()", // 4
    ].join("\n"),
    cursor: { line: 3, column: 11 },
    expected: { kind: "module", lines: [1], identifier: "DEFAULT_TIMEOUT" },
  },
  {
    name: "unique plain, default, typed, typed-default, *args, and **kwargs parameters resolve to local",
    source: [
      "def run(a, b=1, c: int = 2, *args: tuple, d: str, **kwargs: dict):", // 1
      "    return (a, b, c, d, args, kwargs)", // 2
    ].join("\n"),
    cursor: { line: 2, column: 15 }, // `b`
    expected: { kind: "local", lines: [1], identifier: "b", paramKind: "parameter" },
  },
  {
    name: "parameter shadowing outer import gives unresolved (file-wide uniqueness)",
    source: [
      "from mod import c", // 1
      "def run(c: int = 2):", // 2
      "    return c", // 3
    ].join("\n"),
    cursor: { line: 3, column: 11 },
    expected: { kind: "unresolved", identifier: "c" },
  },
  {
    name: "unique `*args` and `**kwargs` splat parameters resolve to local parameter",
    source: [
      "def run(*args, **kwargs):", // 1
      "    return (args, kwargs)", // 2
    ].join("\n"),
    cursor: { line: 2, column: 18 }, // `kwargs`
    expected: { kind: "local", lines: [1], identifier: "kwargs", paramKind: "parameter" },
  },
  {
    name: "unique lambda parameters resolve to local parameter",
    source: "fn = lambda x, y=1: x + y\n",
    cursor: { line: 1, column: 20 },
    expected: { kind: "local", lines: [1], identifier: "x", paramKind: "parameter" },
  },
  {
    name: "unique nested tuple/list/star unpacking `a, (b, [c, *d]) = items` resolves to local",
    source: [
      "def run(items):", // 1
      "    a, (b, [c, *d]) = items", // 2
      "    return (a, b, c, d)", // 3
    ].join("\n"),
    cursor: { line: 3, column: 21 }, // `d`
    expected: { kind: "local", lines: [2], identifier: "d", paramKind: "variable" },
  },
  {
    name: "unique `for k, (v, *rest) in items:` binds loop variables in function scope",
    source: [
      "def run(items):", // 1
      "    for k, (v, *rest) in items:", // 2
      "        pass", // 3
      "    return (v, rest)", // 4
    ].join("\n"),
    cursor: { line: 4, column: 12 }, // `v`
    expected: { kind: "local", lines: [2], identifier: "v" },
  },
  {
    name: "unique list comprehension `[x for x in items]` resolves `x` inside comprehension scope",
    source: [
      "def run(items):", // 1
      "    vals = [x for x in items]", // 2
      "    return vals", // 3
    ].join("\n"),
    cursor: { line: 2, column: 12 },
    expected: { kind: "local", lines: [2], identifier: "x" },
  },
  {
    name: "list comprehension `[x for x in items]` with outer `from mod import x` gives unresolved (file-wide uniqueness)",
    source: [
      "from mod import x", // 1
      "def run(items):", // 2
      "    vals = [x for x in items]", // 3
      "    return x", // 4
    ].join("\n"),
    cursor: { line: 4, column: 11 },
    expected: { kind: "unresolved", identifier: "x" },
  },
  {
    name: "unique walrus operator `(y := i * 2)` inside comprehension hoists `y` to enclosing function scope",
    source: [
      "def run(items):", // 1
      "    vals = [y := i * 2 for i in items]", // 2
      "    return y", // 3
    ].join("\n"),
    cursor: { line: 3, column: 11 },
    expected: { kind: "local", lines: [2], identifier: "y" },
  },
  {
    name: "unique `with acquire() as ctx:` binds `ctx` in enclosing scope",
    source: [
      "from mod import acquire", // 1
      "def run():", // 2
      "    with acquire() as ctx:", // 3
      "        return ctx", // 4
    ].join("\n"),
    cursor: { line: 4, column: 15 },
    expected: { kind: "local", lines: [3], identifier: "ctx" },
  },
  {
    name: "unique `except CustomError as err:` binds `err` while `CustomError` resolves to outer import",
    source: [
      "from mod import CustomError", // 1
      "def run():", // 2
      "    try:", // 3
      "        pass", // 4
      "    except CustomError as err:", // 5
      "        return (CustomError, err)", // 6
    ].join("\n"),
    cursor: { line: 6, column: 29 },
    expected: { kind: "local", lines: [5], identifier: "err" },
  },
  {
    name: "`except CustomError as err:` keeps `CustomError` resolving to outer import",
    source: [
      "from mod import CustomError", // 1
      "def run():", // 2
      "    try:", // 3
      "        pass", // 4
      "    except CustomError as err:", // 5
      "        return (CustomError, err)", // 6
    ].join("\n"),
    cursor: { line: 6, column: 16 },
    expected: { kind: "import", imported: "CustomError", source: "mod", line: 1 },
  },

  // --- 2. Keyword Arguments, Pattern Matching & Parameter Defaults ---
  {
    name: "`connect(timeout=5)` keyword-argument name gives unresolved, never outer import",
    source: [
      "from mod import timeout, val", // 1
      "connect(timeout=val)", // 2
    ].join("\n"),
    cursor: { line: 2, column: 8 },
    expected: { kind: "unresolved", identifier: "timeout", chain: ["timeout"] },
  },
  {
    name: "`connect(timeout=val)` keyword-argument value resolves normally",
    source: [
      "from mod import timeout, val", // 1
      "connect(timeout=val)", // 2
    ].join("\n"),
    cursor: { line: 2, column: 16 },
    expected: { kind: "import", imported: "val", source: "mod", line: 1, identifier: "val" },
  },
  {
    name: "unique `case y:` single-identifier capture pattern is a definition",
    source: [
      "def handle(pt):", // 1
      "    match pt:", // 2
      "        case y:", // 3
      "            return y", // 4
    ].join("\n"),
    cursor: { line: 4, column: 19 },
    expected: { kind: "local", lines: [3], identifier: "y", chain: ["y"] },
  },
  {
    name: "`case y:` with outer `from mod import y` gives unresolved (file-wide uniqueness)",
    source: [
      "from mod import y", // 1
      "def handle(pt):", // 2
      "    match pt:", // 3
      "        case y:", // 4
      "            return y", // 5
    ].join("\n"),
    cursor: { line: 5, column: 19 },
    expected: { kind: "unresolved", identifier: "y", chain: ["y"] },
  },
  {
    name: "`case Color.RED:` dotted value pattern is a reference chain, NOT a definition",
    source: [
      "from mod import Color, RED", // 1
      "def handle(c):", // 2
      "    match c:", // 3
      "        case Color.RED:", // 4
      "            return RED", // 5
    ].join("\n"),
    cursor: { line: 5, column: 19 },
    expected: { kind: "import", imported: "RED", source: "mod", line: 1, identifier: "RED" },
  },
  {
    name: "`case Point(a, b=c) as pt:` keyword `b` is unresolved while unique `c` resolves",
    source: [
      "def handle(s):", // 1
      "    match s:", // 2
      "        case Point(a, b=c) as pt:", // 3
      "            return (c, pt)", // 4
    ].join("\n"),
    cursor: { line: 3, column: 22 },
    expected: { kind: "unresolved", identifier: "b" },
  },
  {
    name: "`case Point(a, b=c) as pt:` resolves unique `c` to local pattern binding",
    source: [
      "def handle(s):", // 1
      "    match s:", // 2
      "        case Point(a, b=c) as pt:", // 3
      "            return (c, pt)", // 4
    ].join("\n"),
    cursor: { line: 4, column: 20 },
    expected: { kind: "local", lines: [3], identifier: "c" },
  },
  {
    name: "`def f(x=default_x):` evaluates default value `default_x` in enclosing scope",
    source: [
      "from mod import default_x", // 1
      "def f(x=default_x):", // 2
      "    return x", // 3
    ].join("\n"),
    cursor: { line: 2, column: 8 },
    expected: { kind: "import", imported: "default_x", source: "mod", line: 1 },
  },
  {
    name: "`from mod import x` + `def f(x=x):` gives unresolved (file-wide uniqueness)",
    source: [
      "from mod import x", // 1
      "def f(x=x):", // 2
      "    return x", // 3
    ].join("\n"),
    cursor: { line: 2, column: 8 },
    expected: { kind: "unresolved", identifier: "x" },
  },
  {
    name: "`def f(x: ParamType) -> RetType:` evaluates annotations in enclosing scope",
    source: [
      "from mod import ParamType, RetType", // 1
      "def f(x: ParamType) -> RetType:", // 2
      "    return x", // 3
    ].join("\n"),
    cursor: { line: 2, column: 23 },
    expected: { kind: "import", imported: "RetType", source: "mod", line: 1 },
  },
  {
    name: "PEP 695 generic `def f[T](x: T) -> T:` resolves unique annotation `T` to function's type parameter `T`",
    source: [
      "def f[T](x: T) -> T:", // 1
      "    return x", // 2
    ].join("\n"),
    cursor: { line: 1, column: 18 },
    expected: { kind: "local", lines: [1], identifier: "T" },
  },
  {
    name: "PEP 695 bounded/variadic `def f[*Ts, **P, T: int]` with outer `from wrong import Ts, P, T` gives unresolved (file-wide uniqueness)",
    source: [
      "from wrong import Ts, P, T", // 1
      "def f[*Ts, **P, T: int](x: P, y: T):", // 2
      "    return (Ts, P, T)", // 3
    ].join("\n"),
    cursor: { line: 3, column: 19 },
    expected: { kind: "unresolved", identifier: "T" },
  },
  {
    name: "PEP 695 bounded/variadic `def f[*Ts, **P, T: int]` resolves unique `Ts`, `P`, `T` to local type parameters",
    source: [
      "def f[*Ts, **P, T: int](x: P, y: T):", // 1
      "    return (Ts, P, T)", // 2
    ].join("\n"),
    cursor: { line: 2, column: 19 },
    expected: { kind: "local", lines: [1], identifier: "T" },
  },
  {
    name: "`from wrong import T` + `class Box[T](Base[T]):` gives unresolved (file-wide uniqueness)",
    source: [
      "from wrong import T", // 1
      "class Box[T](Base[T]):", // 2
      "    pass", // 3
    ].join("\n"),
    cursor: { line: 2, column: 18 },
    expected: { kind: "unresolved", identifier: "T" },
  },
  {
    name: "`class Box[T](Base[T]):` resolves unique `T` in `Base[T]` to `Box`'s `[T]`",
    source: [
      "class Box[T](Base[T]):", // 1
      "    pass", // 2
    ].join("\n"),
    cursor: { line: 1, column: 18 },
    expected: { kind: "local", lines: [1], identifier: "T" },
  },
  {
    name: "`from mod import x` + `def f(x, cb=lambda: x):` gives unresolved (file-wide uniqueness)",
    source: [
      "from mod import x", // 1
      "def f(x, cb=lambda: x, items=[x for _ in range(1)]):", // 2
      "    return x", // 3
    ].join("\n"),
    cursor: { line: 2, column: 20 },
    expected: { kind: "unresolved", identifier: "x" },
  },
  {
    name: "`from mod import items` + `class C: items = [1]; doubled = [i * 2 for i in items]` gives unresolved (file-wide uniqueness)",
    source: [
      "from mod import items", // 1
      "class C:", // 2
      "    items = [1, 2, 3]", // 3
      "    doubled = [i * 2 for i in items]", // 4
    ].join("\n"),
    cursor: { line: 4, column: 30 },
    expected: { kind: "unresolved", identifier: "items" },
  },
  {
    name: "`@dec` on `def run(arg):` evaluates decorator in enclosing scope",
    source: [
      "from mod import dec", // 1
      "@dec", // 2
      "def run(arg):", // 3
      "    return arg", // 4
    ].join("\n"),
    cursor: { line: 2, column: 1 },
    expected: { kind: "import", imported: "dec", source: "mod", line: 1, identifier: "dec" },
  },
  {
    name: "`fn().x` expression receiver gives unresolved",
    source: [
      "from mod import x", // 1
      "fn().x", // 2
    ].join("\n"),
    cursor: { line: 2, column: 5 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },

  // --- 3. Transparent Python Class Scopes ---
  {
    name: "transparent class scope: unique direct class-body reference `y = x` sees class attribute `x = 1`",
    source: [
      "class C:", // 1
      "    x = 1", // 2
      "    y = x", // 3
    ].join("\n"),
    cursor: { line: 3, column: 8 },
    expected: { kind: "local", lines: [2], identifier: "x" },
  },
  {
    name: "transparent class scope: method body `return mod_x` skips `class C` and resolves to module `from mod import mod_x`",
    source: [
      "from mod import mod_x", // 1
      "class C:", // 2
      "    cls_attr = 1", // 3
      "    def m(self):", // 4
      "        return mod_x", // 5
    ].join("\n"),
    cursor: { line: 5, column: 15 },
    expected: { kind: "import", imported: "mod_x", source: "mod", line: 1, identifier: "mod_x" },
  },
  {
    name: "transparent class scope: method body `return cls_attr` skips `class C` and gives unresolved when not at module scope",
    source: [
      "class C:", // 1
      "    cls_attr = 1", // 2
      "    def m(self):", // 3
      "        return cls_attr", // 4
    ].join("\n"),
    cursor: { line: 4, column: 15 },
    expected: { kind: "unresolved", identifier: "cls_attr" },
  },
  {
    name: "transparent class scope: `from mod import x` + `class C: x = 1; def m(self): return x` gives unresolved (file-wide uniqueness)",
    source: [
      "from mod import x", // 1
      "class C:", // 2
      "    x = 1", // 3
      "    def m(self):", // 4
      "        return x", // 5
    ].join("\n"),
    cursor: { line: 5, column: 15 },
    expected: { kind: "unresolved", identifier: "x" },
  },

  // --- 4. Python Receivers & Decorators ---
  {
    name: "undecorated method `self.x` resolves to instance receiver on class C",
    source: [
      "class C:", // 1
      "    x = 1", // 2
      "    def m(self):", // 3
      "        return self.x", // 4
    ].join("\n"),
    cursor: { line: 4, column: 20 },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 1,
      classEndLine: 4,
      identifier: "x",
      chain: ["self", "x"],
    },
  },
  {
    name: "`@classmethod` unwraps `decorated_definition` and resolves `cls.x` to receiver with `isStatic: true`",
    source: [
      "class C:", // 1
      "    x = 1", // 2
      "    @classmethod", // 3
      "    def m(cls):", // 4
      "        return cls.x", // 5
    ].join("\n"),
    cursor: { line: 5, column: 19 },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: true,
      classStartLine: 1,
      classEndLine: 5,
      identifier: "x",
      chain: ["cls", "x"],
    },
  },
  {
    name: "`@property` and `@val.setter` unwrap `decorated_definition` and give receiver",
    source: [
      "class C:", // 1
      "    _val = 1", // 2
      "    @property", // 3
      "    def val(self):", // 4
      "        return self._val", // 5
      "    @val.setter", // 6
      "    def val(self, v):", // 7
      "        self._val = v", // 8
    ].join("\n"),
    cursor: { line: 5, column: 20 },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 1,
      classEndLine: 8,
      identifier: "_val",
      chain: ["self", "_val"],
    },
  },
  {
    name: "`@val.setter` method unwraps `decorated_definition` and gives receiver",
    source: [
      "class C:", // 1
      "    _val = 1", // 2
      "    @val.setter", // 3
      "    def val(self, v):", // 4
      "        return self._val", // 5
    ].join("\n"),
    cursor: { line: 5, column: 20 },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 1,
      classEndLine: 5,
      identifier: "_val",
      chain: ["self", "_val"],
    },
  },
  {
    name: "`@staticmethod` gives unresolved even if first parameter is named `self`",
    source: [
      "class C:", // 1
      "    x = 1", // 2
      "    @staticmethod", // 3
      "    def f(self):", // 4
      "        return self.x", // 5
    ].join("\n"),
    cursor: { line: 5, column: 20 },
    expected: { kind: "unresolved", identifier: "x", chain: ["self", "x"] },
  },
  {
    name: "non-allowlisted decorator `@custom_decorator` gives unresolved for `self`",
    source: [
      "class C:", // 1
      "    x = 1", // 2
      "    @custom_decorator", // 3
      "    def f(self):", // 4
      "        return self.x", // 5
    ].join("\n"),
    cursor: { line: 5, column: 20 },
    expected: { kind: "unresolved", identifier: "x", chain: ["self", "x"] },
  },
  {
    name: "first parameter not named `self` or `cls` is a normal `local` parameter, NOT a receiver",
    source: [
      "class C:", // 1
      "    def m(this_obj):", // 2
      "        return this_obj", // 3
    ].join("\n"),
    cursor: { line: 3, column: 15 },
    expected: { kind: "local", lines: [2], identifier: "this_obj", paramKind: "parameter" },
  },
  {
    name: "Child `@staticmethod f` shadowing `Base.f` — `self.f()` in `Child.run` resolves receiver to `Child`",
    source: [
      "class Base:", // 1
      "    def f(self):", // 2
      "        return 1", // 3
      "class Child(Base):", // 4
      "    @staticmethod", // 5
      "    def f():", // 6
      "        return 2", // 7
      "    def run(self):", // 8
      "        return self.f()", // 9
    ].join("\n"),
    cursor: { line: 9, column: 20 },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 4,
      classEndLine: 9,
      identifier: "f",
      chain: ["self", "f"],
    },
  },
  {
    name: "second parameter of a method is a normal `local` parameter, NOT a class receiver",
    source: [
      "class C:", // 1
      "    def m(self, other):", // 2
      "        return other", // 3
    ].join("\n"),
    cursor: { line: 3, column: 15 },
    expected: { kind: "local", lines: [2], identifier: "other", paramKind: "parameter" },
  },
  {
    name: "nested helper `def inner(self):` inside method gives unresolved (shadowing and receiver allowlist)",
    source: [
      "class C:", // 1
      "    x = 1", // 2
      "    def m(self):", // 3
      "        def inner(self):", // 4
      "            return self.x", // 5
    ].join("\n"),
    cursor: { line: 5, column: 24 },
    expected: { kind: "unresolved", identifier: "x", chain: ["self", "x"] },
  },
  {
    name: "name-mangled `self.__secret` sets `receiverKind: 'private'`, while `self.__init__` sets `receiverKind: 'this'`",
    source: [
      "class C:", // 1
      "    def m(self):", // 2
      "        return (self.__secret, self.__init__)", // 3
    ].join("\n"),
    cursor: { line: 3, column: 21 },
    expected: {
      kind: "receiver",
      receiverKind: "private",
      isStatic: false,
      classStartLine: 1,
      classEndLine: 3,
      identifier: "__secret",
      chain: ["self", "__secret"],
    },
  },
  {
    name: "dunder `self.__init__` is NOT name-mangled (`receiverKind: 'this'`)",
    source: [
      "class C:", // 1
      "    def m(self):", // 2
      "        return (self.__secret, self.__init__)", // 3
    ].join("\n"),
    cursor: { line: 3, column: 36 },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 1,
      classEndLine: 3,
      identifier: "__init__",
      chain: ["self", "__init__"],
    },
  },
  {
    name: "`super().pump()` and 0-parameter `super().m()` give unresolved (receiver allowlist)",
    source: [
      "class Child(Base):", // 1
      "    def broken():", // 2
      "        return super().m()", // 3
    ].join("\n"),
    cursor: { line: 3, column: 23 },
    expected: { kind: "unresolved", identifier: "m" },
  },
  {
    name: "decorator `@wrap(self.x)` on nested `class Inner` gives unresolved (receiver allowlist)",
    source: [
      "class Outer:", // 1
      "    x = 1", // 2
      "    def m(self):", // 3
      "        @wrap(self.x)", // 4
      "        class Inner:", // 5
      "            x = 2", // 6
    ].join("\n"),
    cursor: { line: 4, column: 19 },
    expected: { kind: "unresolved", identifier: "x", chain: ["self", "x"] },
  },

  // --- 5. Scope-Changing Statements (`global`, `nonlocal`, `from m import *`, `eval`, `exec`) & Multiple Definitions ---
  {
    name: "`global x` makes `x` unresolved inside the function and at module scope",
    source: [
      "x = 1", // 1
      "def f():", // 2
      "    global x", // 3
      "    return x", // 4
      "y = x", // 5
    ].join("\n"),
    cursor: { line: 4, column: 11 },
    expected: { kind: "unresolved", identifier: "x" },
  },
  {
    name: "`global x` inside a function also makes module-level `y = x` unresolved",
    source: [
      "x = 1", // 1
      "def f():", // 2
      "    global x", // 3
      "    x = 2", // 4
      "y = x", // 5
    ].join("\n"),
    cursor: { line: 5, column: 4 },
    expected: { kind: "unresolved", identifier: "x" },
  },
  {
    name: "`nonlocal x` makes `x` unresolved in inner and enclosing function scopes",
    source: [
      "def outer():", // 1
      "    x = 1", // 2
      "    def inner():", // 3
      "        nonlocal x", // 4
      "        x = 2", // 5
      "        return x", // 6
      "    return x", // 7
    ].join("\n"),
    cursor: { line: 7, column: 11 },
    expected: { kind: "unresolved", identifier: "x" },
  },
  {
    name: "`from wild import *` triggers file-wide ban and makes all lookups unresolved",
    source: [
      "from mod import x", // 1
      "from wild import *", // 2
      "def f():", // 3
      "    return x", // 4
    ].join("\n"),
    cursor: { line: 4, column: 11 },
    expected: { kind: "unresolved" },
  },
  {
    name: "Python `exec('x = 2')` triggers file-wide ban and gives unresolved",
    source: [
      "from mod import x", // 1
      'exec("x = 2")', // 2
      "y = x", // 3
    ].join("\n"),
    cursor: { line: 3, column: 4 },
    expected: { kind: "unresolved" },
  },
  {
    name: "conditional definition `if cond: x = 1 else: x = 2` gives unresolved",
    source: [
      "def f(cond):", // 1
      "    if cond:", // 2
      "        x = 1", // 3
      "    else:", // 4
      "        x = 2", // 5
      "    return x", // 6
    ].join("\n"),
    cursor: { line: 6, column: 11 },
    expected: { kind: "unresolved", identifier: "x" },
  },
  {
    name: "augmented assignment `x = 1; x += 2` gives unresolved",
    source: [
      "def f():", // 1
      "    x = 1", // 2
      "    x += 2", // 3
      "    return x", // 4
    ].join("\n"),
    cursor: { line: 4, column: 11 },
    expected: { kind: "unresolved", identifier: "x" },
  },
  {
    name: "tuple unpacking member mutation `CONFIG.a, other = 2, 3` invalidates `CONFIG.a`",
    source: [
      'CONFIG = {"a": 1}', // 1
      "CONFIG.a, other = 2, 3", // 2
      "v = CONFIG.a", // 3
    ].join("\n"),
    cursor: { line: 3, column: 11 },
    expected: { kind: "unresolved", identifier: "a", chain: ["CONFIG", "a"] },
  },

  // --- 6. Python Import Forms & Robustness ---
  {
    name: "`import pkg.sub` binds `pkg` with `source: 'pkg'` and `submoduleChain: ['sub']` (distinct from `import pkg.sub as pkg`)",
    source: [
      "import pkg.sub", // 1
      "pkg.sub.fn()", // 2
    ].join("\n"),
    cursor: { line: 2, column: 8 },
    expected: {
      kind: "import",
      imported: "*",
      source: "pkg",
      submoduleChain: ["sub"],
      line: 1,
      identifier: "fn",
      chain: ["pkg", "sub", "fn"],
    },
  },
  {
    name: "`import a.b as c` binds `c` with `source: 'a.b'` and no `submoduleChain`",
    source: [
      "import a.b as c", // 1
      "c.fn()", // 2
    ].join("\n"),
    cursor: { line: 2, column: 2 },
    expected: {
      kind: "import",
      imported: "*",
      source: "a.b",
      line: 1,
      identifier: "fn",
      chain: ["c", "fn"],
    },
  },
  {
    name: "`from ..pkg.sub import orig as local` binds `local` with imported `'orig'` and source `'..pkg.sub'`",
    source: [
      "from ..pkg.sub import orig as local", // 1
      "local()", // 2
    ].join("\n"),
    cursor: { line: 2, column: 0 },
    expected: {
      kind: "import",
      imported: "orig",
      source: "..pkg.sub",
      line: 1,
      identifier: "local",
      chain: ["local"],
    },
  },
  {
    name: "parse error in Python source fails closed with unresolved",
    source: [
      "from mod import x", // 1
      "def broken(:", // 2
      "    return x", // 3
    ].join("\n"),
    cursor: { line: 3, column: 11 },
    expected: { kind: "unresolved" },
  },
  {
    name: "long line (`> MAX_HIGHLIGHT_LINE = 2000` chars) in Python source fails closed with unresolved",
    source: [
      "from mod import x", // 1
      `HUGE = "${"a".repeat(2_050)}"`, // 2
      "y = x", // 3
    ].join("\n"),
    cursor: { line: 3, column: 4 },
    expected: { kind: "unresolved" },
  },
  {
    name: "comprehension outermost iterable `[vars for vars in vars()]` evaluates `vars()` in enclosing scope, not comprehension scope",
    source: [
      "def dump():", // 1
      "    return [vars for vars in vars()]", // 2
    ].join("\n"),
    cursor: { line: 2, column: 29 },
    expected: { kind: "unresolved", identifier: "vars" },
  },
];

void test("Python table-driven scope conformance suite", async () => {
  let passed = 0;
  for (const tc of PYTHON_CONFORMANCE_CASES) {
    const actual = await runPythonResolve(tc.source, tc.cursor);
    assertExpected(actual, tc.expected, `[python] ${tc.name}`);
    passed++;
  }
  assert.equal(passed, 64, `expected 64 Python conformance cases, ran ${passed}`);

  // `__all__.append(...)` marks `__all__` mutated so `proveModuleExport` rejects with `uninspectable`
  const { parser, lang, query } = await getPythonGrammar();
  parser.setLanguage(lang);
  const mutatedAllTree = parser.parse(
    '__all__ = ["foo"]\n__all__.append("bar")\ndef foo(): pass\n',
  );
  assert.ok(mutatedAllTree);
  try {
    const mutatedAllScope = buildScopeTree(
      mutatedAllTree.rootNode,
      query.matches(mutatedAllTree.rootNode),
      SCOPE_GRAMMAR_TABLES.python,
    );
    assert.equal(mutatedAllScope.mutatedModuleRoots.has("__all__"), true);
    assert.deepEqual(proveModuleExport(mutatedAllScope, "foo"), { status: "uninspectable" });
  } finally {
    mutatedAllTree.delete();
  }

  // Structural cross-check mutation verification on Python:
  const queryWithoutCase = LOCALS_QUERIES.python.replace(
    "(case_pattern\n  (dotted_name\n    .\n    (identifier) @local.definition.value\n    .))",
    "",
  );
  const caseCode = [
    "def handle(pt):", // 1
    "    match pt:", // 2
    "        case y:", // 3
    "            return y", // 4
  ].join("\n");
  const fullCaseRes = await runPythonResolve(caseCode, { line: 4, column: 19 });
  assert.equal(fullCaseRes.binding.kind, "local");

  const strippedCaseRes = await runPythonResolve(
    caseCode,
    { line: 4, column: 19 },
    queryWithoutCase,
  );
  assert.equal(
    strippedCaseRes.binding.kind,
    "unresolved",
    "Python structural cross-check must downgrade uncaptured case_pattern binding to unresolved",
  );
});
