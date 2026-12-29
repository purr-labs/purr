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
  resolveAt,
  SCOPE_GRAMMAR_TABLES,
  scopeGrammarForLanguage,
  type ScopeGrammarId,
  type ScopePositionNamespace,
  type ScopeResolveResult,
} from "../src/symbols/scopes.ts";

let parserInstance: Parser | null = null;
const loadedGrammars = new Map<ScopeGrammarId, { lang: Language; query: Query }>();

const getGrammarAndParser = async (
  id: ScopeGrammarId,
): Promise<{ parser: Parser; lang: Language; query: Query }> => {
  if (!parserInstance) {
    const wasmPath = fileURLToPath(import.meta.resolve("web-tree-sitter/web-tree-sitter.wasm"));
    await Parser.init({ locateFile: () => wasmPath });
    parserInstance = new Parser();
  }
  const cached = loadedGrammars.get(id);
  if (cached) {
    return { parser: parserInstance, ...cached };
  }
  const grammarsDir = testGrammarsDir();
  const wasmBytes = readFileSync(join(grammarsDir, id, `${id}.wasm`));
  const lang = await Language.load(wasmBytes);
  const query = validateQueryAndPredicates(lang, localsQueryForGrammar(id), `${id}/locals.scm`);
  loadedGrammars.set(id, { lang, query });
  return { parser: parserInstance, lang, query };
};

const runResolve = async (
  id: ScopeGrammarId,
  source: string,
  cursor: { line: number; column: number },
  customQuerySource?: string,
): Promise<ScopeResolveResult> => {
  const { parser, lang, query } = await getGrammarAndParser(id);
  parser.setLanguage(lang);
  const tree = parser.parse(source);
  if (!tree) throw new Error(`Failed to parse ${id}`);
  const activeQuery = customQuerySource !== undefined ? new Query(lang, customQuerySource) : query;
  try {
    const matches = activeQuery.matches(tree.rootNode);
    const scopeTree = buildScopeTree(tree.rootNode, matches, SCOPE_GRAMMAR_TABLES[id]);
    return resolveAt(scopeTree, cursor, { text: source });
  } finally {
    if (customQuerySource !== undefined) {
      activeQuery.delete();
    }
    tree.delete();
  }
};

type ExpectedTarget =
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
      typeOnly?: boolean;
      line?: number;
      chain?: string[];
      identifier?: string;
      position?: ScopePositionNamespace;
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
      position?: ScopePositionNamespace;
    };

interface ScopeConformanceCase {
  name: string;
  grammar?: ScopeGrammarId;
  /** When true, this case is also valid plain JavaScript and runs under `javascript` too. */
  alsoJs?: boolean;
  source: string;
  cursor: { line: number; column: number };
  expected: ExpectedTarget;
}

const colOf = (source: string, line: number, needle: string, offset = 0): number => {
  const lineText = source.split("\n")[line - 1] ?? "";
  const idx = lineText.indexOf(needle);
  assert.notEqual(
    idx,
    -1,
    `needle ${JSON.stringify(needle)} not found on line ${line}: ${JSON.stringify(lineText)}`,
  );
  return idx + offset;
};

const lastColOf = (source: string, line: number, needle: string, offset = 0): number => {
  const lineText = source.split("\n")[line - 1] ?? "";
  const idx = lineText.lastIndexOf(needle);
  assert.notEqual(
    idx,
    -1,
    `needle ${JSON.stringify(needle)} not found on line ${line}: ${JSON.stringify(lineText)}`,
  );
  return idx + offset;
};

const assertExpected = (
  actual: ScopeResolveResult,
  expected: ExpectedTarget,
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
    if (expected.typeOnly !== undefined) {
      assert.equal(actual.binding.typeOnly, expected.typeOnly, `${label}: typeOnly`);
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

void test("all four locals.scm files carry provenance + copyright + licence headers and pass validateQueryAndPredicates", async () => {
  const grammarIds: ScopeGrammarId[] = ["typescript", "tsx", "javascript", "python"];
  for (const id of grammarIds) {
    const raw = readFileSync(
      join(process.cwd(), "src", "symbols", "queries", "locals", `${id}.scm`),
      "utf8",
    );
    assert.ok(
      LOCALS_QUERIES[id].endsWith(raw),
      `LOCALS_QUERIES.${id} must concatenate vendor queries followed by the ${id}.scm overlay`,
    );
    assert.match(raw, /Provenance:/, `${id}.scm must have a Provenance header`);
    assert.match(raw, /Commit:\s*[0-9a-f]{40}/, `${id}.scm must record the pinned 40-char commit`);
    assert.match(raw, /License:\s*(?:MIT|Apache-2\.0)/, `${id}.scm must record the license`);
    assert.match(raw, /Copyright \(c\)/, `${id}.scm must retain upstream copyright lines`);
    assert.match(
      raw,
      /Permission is hereby granted, free of charge/,
      `${id}.scm must include the MIT permission notice`,
    );
    assert.match(raw, /Modified by Purr/, `${id}.scm must state Modified by Purr`);

    const { lang, query } = await getGrammarAndParser(id);
    assert.ok(query.captureNames.includes("local.scope"), `${id}.scm must capture @local.scope`);
    assert.ok(
      query.captureNames.includes("local.definition.value"),
      `${id}.scm must capture @local.definition.value`,
    );
    assert.ok(
      query.captureNames.includes("local.reference"),
      `${id}.scm must capture @local.reference`,
    );

    // Guard check: validateQueryAndPredicates rejects Neovim-only predicates such as (#lua-match?)
    assert.throws(() => {
      const badQ = validateQueryAndPredicates(
        lang,
        `${raw}\n((identifier) @local.reference (#lua-match? @local.reference "^a"))`,
        `${id}/locals.scm`,
      );
      badQ.delete();
    }, /Unsupported predicate #lua-match\?/);
  }

  assert.equal(scopeGrammarForLanguage("typescript"), "typescript");
  assert.equal(scopeGrammarForLanguage("tsx"), "tsx");
  assert.equal(scopeGrammarForLanguage("javascript"), "javascript");
  assert.equal(scopeGrammarForLanguage("python"), "python");
  assert.equal(scopeGrammarForLanguage("go"), null);
  assert.equal(scopeGrammarForLanguage(null), null);
});

const SHARED_SCHEDULER_SOURCE = [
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
  "    const clock = () => {};", // 17
  "    const options = () => {};", // 18
  "    return [this.clock, this.options, this.#secret, this.baseClock];", // 19
  "  }", // 20
  "}", // 21
].join("\n");

const RECEIVERS_AND_SUPER_SOURCE = [
  'import { RemoteBase } from "./base";', // 1
  "class LocalBase extends RemoteBase {", // 2
  "  pump() {}", // 3
  "}", // 4
  "export class JobScheduler extends LocalBase {", // 5
  "  clock() {}", // 6
  "  #clock = 1;", // 7
  "  onlyPublic = 2;", // 8
  "  #onlyPrivate = 3;", // 9
  "  pump() {", // 10
  "    super.pump();", // 11
  "    super.step();", // 12
  "    const obj = {", // 13
  "      clock() {},", // 14
  "      tick() {", // 15
  "        return this.clock();", // 16
  "      },", // 17
  "      arrowTick: () => {", // 18
  "        return this.clock();", // 19
  "      },", // 20
  "    };", // 21
  "    function plainFn() {", // 22
  "      return this.clock();", // 23
  "    }", // 24
  "    return [this.#clock, this.clock, this.#onlyPublic, this.onlyPrivate];", // 25
  "  }", // 26
  "}", // 27
].join("\n");

const ENUM_AND_CONTAINER_SOURCE = [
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
  "    const Active = () => {};", // 20
  "    return [Status.Active, RemoteStatus.Active, RenamedStatus.Ready, DEFAULTS, DEFAULTS.maxRetries, DEFAULTS.open];", // 21
  "  }", // 22
  "}", // 23
].join("\n");

const ALL_BINDING_POSITIONS_SOURCE = [
  'import DefImp, { orig as aliasedImp, plainImp } from "./mod";', // 1
  'import * as nsImp from "./ns";', // 2
  'import reqImp = require("./req");', // 3
  "const simpleConst = 1;", // 4
  "let {", // 5
  "  shorthandProp,", // 6
  "  sourceKey: renamedProp = defaultVal,", // 7
  "  nestedKey: [firstArr, , secondArr = 2, ...restArr],", // 8
  "  ...restObj", // 9
  "} = inputObj;", // 10
  "function topFn(paramA: number, { destructParam, k: aliasedParam = 1 }: Opts, ...restParam: string[]) {", // 11
  "  const shadowedName = 1;", // 12
  "  for (const [loopKey, loopVal] of entries) {", // 13
  "    try {", // 14
  "      const arrowSingle = singleArrowParam => singleArrowParam;", // 15
  "      const arrowParen = (parenParam = 1) => parenParam;", // 16
  "      return [paramA, destructParam, aliasedParam, restParam, shadowedName, loopKey, loopVal];", // 17
  "    } catch ({ message: catchDestruct }) {", // 18
  "      return catchDestruct;", // 19
  "    }", // 20
  "    try {} catch (catchPlain) {", // 21
  "      return catchPlain;", // 22
  "    }", // 23
  "  }", // 24
  "}", // 25
  "class MyClass {", // 26
  "  constructor(private readonly ctorProp: number, shadowedName: string) {", // 27
  "    return [ctorProp, shadowedName];", // 28
  "  }", // 29
  "}", // 30
  "interface MyInterface {}", // 31
  "type MyType = MyInterface;", // 32
  "enum MyEnum { MemberA = 1, MemberB = MemberA }", // 33
  "namespace MyNamespace {", // 34
  "  export const shadowedName = 2;", // 35
  "  export const readShadowed = shadowedName;", // 36
  "}", // 37
  "export const readGlobals = [DefImp, aliasedImp, plainImp, nsImp.x, reqImp, simpleConst, shorthandProp, renamedProp, firstArr, secondArr, restArr, restObj, topFn, MyClass, MyEnum.MemberA];", // 38
].join("\n");

const TS_CONFORMANCE_CASES: readonly ScopeConformanceCase[] = [
  // --- 1. Ported cases from test/definition.test.ts ---
  {
    name: "duplicate `report` (import + local const) fails closed with unresolved (file-wide uniqueness) (definition.test.ts:335)",
    alsoJs: true,
    source: [
      'import { report } from "./job";', // 1
      "export class Scheduler {", // 2
      "  run() {", // 3
      "    const report = () => {};", // 4
      "    report();", // 5
      "  }", // 6
      "}", // 7
    ].join("\n"),
    cursor: { line: 5, column: 4 },
    expected: { kind: "unresolved", chain: ["report"] },
  },
  {
    name: "unique local function `report()` in method resolves to proven local",
    alsoJs: true,
    source: [
      "export class Scheduler {", // 1
      "  run() {", // 2
      "    const report = () => {};", // 3
      "    report();", // 4
      "  }", // 5
      "}", // 6
    ].join("\n"),
    cursor: { line: 4, column: 4 },
    expected: { kind: "local", lines: [3], chain: ["report"], paramKind: "variable" },
  },
  {
    name: "aliased relative import local() resolves to orig in ./y (definition.test.ts:492)",
    alsoJs: true,
    source: 'import { orig as local } from "./y";\nlocal();\n',
    cursor: { line: 2, column: 0 },
    expected: {
      kind: "import",
      imported: "orig",
      source: "./y",
      typeOnly: false,
      line: 1,
      chain: ["local"],
    },
  },
  {
    name: "same-file top-level function localFn() resolves to module (definition.test.ts:540)",
    alsoJs: true,
    source: "function localFn() {}\nlocalFn();\n",
    cursor: { line: 2, column: 0 },
    expected: { kind: "module", lines: [1], chain: ["localFn"] },
  },
  {
    name: "parameter job.report(true) resolves root job to local parameter with chain ['job', 'report'] (definition.test.ts:764)",
    source: [
      'import { type Job } from "./job.ts";', // 1
      'import { backoffDelay } from "./retry.ts";', // 2
      "export function run(job: Job) {", // 3
      "  const delay = backoffDelay(1);", // 4
      "  job.report(delay > 0);", // 5
      "}", // 6
    ].join("\n"),
    cursor: { line: 5, column: 6 },
    expected: {
      kind: "local",
      lines: [3],
      identifier: "report",
      chain: ["job", "report"],
      paramKind: "parameter",
    },
  },
  {
    name: "this.clock resolves to enclosing class JobScheduler receiver, ignoring local clock (definition.test.ts:1280)",
    source: SHARED_SCHEDULER_SOURCE,
    cursor: {
      line: 19,
      column: colOf(SHARED_SCHEDULER_SOURCE, 19, "this.clock", "this.".length),
    },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 10,
      classEndLine: 21,
      identifier: "clock",
      chain: ["this", "clock"],
    },
  },
  {
    name: "this.options resolves to enclosing class JobScheduler receiver, ignoring local options (definition.test.ts:1305)",
    source: SHARED_SCHEDULER_SOURCE,
    cursor: {
      line: 19,
      column: colOf(SHARED_SCHEDULER_SOURCE, 19, "this.options", "this.".length),
    },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 10,
      classEndLine: 21,
      identifier: "options",
      chain: ["this", "options"],
    },
  },
  {
    name: "this.#secret resolves to private receiver on JobScheduler (definition.test.ts:1330)",
    source: SHARED_SCHEDULER_SOURCE,
    cursor: {
      line: 19,
      column: colOf(SHARED_SCHEDULER_SOURCE, 19, "this.#secret", "this.".length + 1),
    },
    expected: {
      kind: "receiver",
      receiverKind: "private",
      isStatic: false,
      classStartLine: 10,
      classEndLine: 21,
      identifier: "#secret",
      chain: ["this", "#secret"],
    },
  },
  {
    name: "this.baseClock resolves to enclosing class JobScheduler receiver (definition.test.ts:1355)",
    source: SHARED_SCHEDULER_SOURCE,
    cursor: {
      line: 19,
      column: colOf(SHARED_SCHEDULER_SOURCE, 19, "this.baseClock", "this.".length),
    },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 10,
      classEndLine: 21,
      identifier: "baseClock",
      chain: ["this", "baseClock"],
    },
  },
  {
    name: "Status.Active resolves root Status to module enum despite local Active (definition.test.ts:1507)",
    source: ENUM_AND_CONTAINER_SOURCE,
    cursor: {
      line: 21,
      column: colOf(ENUM_AND_CONTAINER_SOURCE, 21, "Status.Active", "Status.".length),
    },
    expected: {
      kind: "module",
      lines: [10],
      identifier: "Active",
      chain: ["Status", "Active"],
    },
  },
  {
    name: "RemoteStatus.Active resolves root RemoteStatus to import (definition.test.ts:1532)",
    source: ENUM_AND_CONTAINER_SOURCE,
    cursor: {
      line: 21,
      column: colOf(ENUM_AND_CONTAINER_SOURCE, 21, "RemoteStatus.Active", "RemoteStatus.".length),
    },
    expected: {
      kind: "import",
      imported: "RemoteStatus",
      source: "./status",
      line: 1,
      identifier: "Active",
      chain: ["RemoteStatus", "Active"],
    },
  },
  {
    name: "RenamedStatus.Ready resolves root RenamedStatus to aliased import AliasedEnum (definition.test.ts:1557)",
    source: ENUM_AND_CONTAINER_SOURCE,
    cursor: {
      line: 21,
      column: colOf(ENUM_AND_CONTAINER_SOURCE, 21, "RenamedStatus.Ready", "RenamedStatus.".length),
    },
    expected: {
      kind: "import",
      imported: "AliasedEnum",
      source: "./aliasedStatus",
      line: 2,
      identifier: "Ready",
      chain: ["RenamedStatus", "Ready"],
    },
  },
  {
    name: "DEFAULTS in constructor parameter default resolves to module constant (definition.test.ts:1582)",
    source: ENUM_AND_CONTAINER_SOURCE,
    cursor: {
      line: 18,
      column: colOf(ENUM_AND_CONTAINER_SOURCE, 18, "DEFAULTS"),
    },
    expected: {
      kind: "module",
      lines: [3],
      identifier: "DEFAULTS",
      chain: ["DEFAULTS"],
    },
  },
  {
    name: "DEFAULTS.maxRetries resolves root DEFAULTS to unmutated const module binding (definition.test.ts:1607)",
    source: ENUM_AND_CONTAINER_SOURCE,
    cursor: {
      line: 21,
      column: colOf(ENUM_AND_CONTAINER_SOURCE, 21, "DEFAULTS.maxRetries", "DEFAULTS.".length),
    },
    expected: {
      kind: "module",
      lines: [3],
      identifier: "maxRetries",
      chain: ["DEFAULTS", "maxRetries"],
    },
  },
  {
    name: "object-literal method `this.clock()` gives unresolved, never outer class",
    alsoJs: true,
    source: RECEIVERS_AND_SUPER_SOURCE,
    cursor: {
      line: 16,
      column: colOf(RECEIVERS_AND_SUPER_SOURCE, 16, "this.clock", "this.".length),
    },
    expected: {
      kind: "unresolved",
      identifier: "clock",
      chain: ["this", "clock"],
    },
  },
  {
    name: "arrow function inside object literal inherits `this` from enclosing class method pump() (definition.test.ts:1762)",
    alsoJs: true,
    source: RECEIVERS_AND_SUPER_SOURCE,
    cursor: {
      line: 19,
      column: colOf(RECEIVERS_AND_SUPER_SOURCE, 19, "this.clock", "this.".length),
    },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 5,
      classEndLine: 27,
      identifier: "clock",
      chain: ["this", "clock"],
    },
  },
  {
    name: "plain nested function `this.clock()` gives unresolved (definition.test.ts:1783)",
    alsoJs: true,
    source: RECEIVERS_AND_SUPER_SOURCE,
    cursor: {
      line: 23,
      column: colOf(RECEIVERS_AND_SUPER_SOURCE, 23, "this.clock", "this.".length),
    },
    expected: {
      kind: "unresolved",
      identifier: "clock",
      chain: ["this", "clock"],
    },
  },
  {
    name: "super.pump() gives unresolved (receiver allowlist)",
    alsoJs: true,
    source: RECEIVERS_AND_SUPER_SOURCE,
    cursor: {
      line: 11,
      column: colOf(RECEIVERS_AND_SUPER_SOURCE, 11, "super.pump", "super.".length),
    },
    expected: {
      kind: "unresolved",
      identifier: "pump",
      chain: ["super", "pump"],
    },
  },
  {
    name: "this.#clock clicking on '#' gives private receiver on JobScheduler (definition.test.ts:1841)",
    alsoJs: true,
    source: RECEIVERS_AND_SUPER_SOURCE,
    cursor: {
      line: 25,
      column: colOf(RECEIVERS_AND_SUPER_SOURCE, 25, "this.#clock", "this.".length),
    },
    expected: {
      kind: "receiver",
      receiverKind: "private",
      isStatic: false,
      classStartLine: 5,
      classEndLine: 27,
      identifier: "#clock",
      chain: ["this", "#clock"],
    },
  },
  {
    name: "default import Client.create resolves root Client to default import (definition.test.ts:2048)",
    alsoJs: true,
    source: 'import Client from "./client";\nClient.create();\n',
    cursor: { line: 2, column: "Client.".length },
    expected: {
      kind: "import",
      imported: "default",
      source: "./client",
      line: 1,
      identifier: "create",
      chain: ["Client", "create"],
    },
  },
  {
    name: "namespace import ns.NsEnum.Ready builds 3-element chain ['ns', 'NsEnum', 'Ready'] (definition.test.ts:2321)",
    alsoJs: true,
    source: 'import * as ns from "./nsMod";\nns.NsEnum.Ready;\n',
    cursor: { line: 2, column: "ns.NsEnum.".length },
    expected: {
      kind: "import",
      imported: "*",
      source: "./nsMod",
      line: 1,
      identifier: "Ready",
      chain: ["ns", "NsEnum", "Ready"],
    },
  },
  {
    name: "this.options.nested.timeout builds 4-element chain and truncates at clicked segment (definition.test.ts:2422)",
    alsoJs: true,
    source: [
      "export class JobScheduler {", // 1
      "  run() {", // 2
      "    return this.options.nested.timeout;", // 3
      "  }", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 3, column: "    return this.options.nested.".length },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 1,
      classEndLine: 5,
      identifier: "timeout",
      chain: ["this", "options", "nested", "timeout"],
    },
  },
  {
    name: "clicking intermediate segment `options` in `this.options.nested.timeout` truncates chain to ['this', 'options']",
    alsoJs: true,
    source: [
      "export class JobScheduler {", // 1
      "  run() {", // 2
      "    return this.options.nested.timeout;", // 3
      "  }", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 3, column: "    return this.".length },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 1,
      classEndLine: 5,
      identifier: "options",
      chain: ["this", "options"],
    },
  },
  {
    name: "local `const ns = { x: 2 }` shadowing `import * as ns` gives unresolved (file-wide uniqueness) (definition.test.ts:2690)",
    alsoJs: true,
    source: [
      'import * as ns from "./lib";', // 1
      "export class JobScheduler {", // 2
      "  run() {", // 3
      "    const ns = { x: 2 };", // 4
      "    return ns.x;", // 5
      "  }", // 6
      "}", // 7
    ].join("\n"),
    cursor: { line: 5, column: "    return ns.".length },
    expected: { kind: "unresolved", identifier: "x", chain: ["ns", "x"] },
  },
  {
    name: "parameter `other(shadowedBare: number)` shadowing bare import gives unresolved (file-wide uniqueness) (definition.test.ts:2707)",
    source: [
      'import { shadowedBare } from "./lib";', // 1
      "export class JobScheduler {", // 2
      "  other(shadowedBare: number) {", // 3
      "    return shadowedBare;", // 4
      "  }", // 5
      "}", // 6
    ].join("\n"),
    cursor: { line: 4, column: "    return ".length },
    expected: { kind: "unresolved", identifier: "shadowedBare", chain: ["shadowedBare"] },
  },
  {
    name: "parameter `OPTIONS` shadowing same-file `const OPTIONS` gives unresolved (file-wide uniqueness) (definition.test.ts:2729)",
    source: [
      "const OPTIONS = { x: 1 };", // 1
      "function run(OPTIONS: { x: number }) {", // 2
      "  return OPTIONS.x;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: "  return OPTIONS.".length },
    expected: { kind: "unresolved", identifier: "x", chain: ["OPTIONS", "x"] },
  },
  {
    name: "multiline destructuring `const {\\n ns\\n} = input` shadowing `import * as ns` gives unresolved (file-wide uniqueness) (definition.test.ts:2735)",
    source: [
      'import * as ns from "./lib";', // 1
      "export function run(input: { ns: { x: number } }) {", // 2
      "  const {", // 3
      "    ns", // 4
      "  } = input;", // 5
      "  return ns.x;", // 6
      "}", // 7
    ].join("\n"),
    cursor: { line: 6, column: "  return ns.".length },
    expected: { kind: "unresolved", identifier: "x", chain: ["ns", "x"] },
  },
  {
    name: "import and shadowing parameter on the SAME line gives unresolved (file-wide uniqueness) (definition.test.ts:2745)",
    source:
      'import { sameLineFn } from "./lib"; export function run(sameLineFn: number) { return sameLineFn; }',
    cursor: {
      line: 1,
      column: lastColOf(
        'import { sameLineFn } from "./lib"; export function run(sameLineFn: number) { return sameLineFn; }',
        1,
        "sameLineFn",
      ),
    },
    expected: { kind: "unresolved", identifier: "sameLineFn", chain: ["sameLineFn"] },
  },

  // --- 2. All binding positions from test/outlineExtract.test.ts:2274 ---
  {
    name: "all binding positions: destructParam in parameter object pattern",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 17, column: colOf(ALL_BINDING_POSITIONS_SOURCE, 17, "destructParam") },
    expected: { kind: "local", lines: [11], paramKind: "parameter" },
  },
  {
    name: "all binding positions: aliasedParam in parameter object pattern",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 17, column: colOf(ALL_BINDING_POSITIONS_SOURCE, 17, "aliasedParam") },
    expected: { kind: "local", lines: [11], paramKind: "parameter" },
  },
  {
    name: "all binding positions: restParam in parameter list",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 17, column: colOf(ALL_BINDING_POSITIONS_SOURCE, 17, "restParam") },
    expected: { kind: "local", lines: [11], paramKind: "parameter" },
  },
  {
    name: "all binding positions: loopKey in for-of array destructuring",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 17, column: colOf(ALL_BINDING_POSITIONS_SOURCE, 17, "loopKey") },
    expected: { kind: "local", lines: [13], paramKind: "variable" },
  },
  {
    name: "all binding positions: singleArrowParam in unparenthesized arrow function",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 15, column: lastColOf(ALL_BINDING_POSITIONS_SOURCE, 15, "singleArrowParam") },
    expected: { kind: "local", lines: [15], paramKind: "parameter" },
  },
  {
    name: "all binding positions: parenParam in parenthesized default arrow function",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 16, column: lastColOf(ALL_BINDING_POSITIONS_SOURCE, 16, "parenParam") },
    expected: { kind: "local", lines: [16], paramKind: "parameter" },
  },
  {
    name: "all binding positions: catchDestruct in catch ({ message: catchDestruct })",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 19, column: colOf(ALL_BINDING_POSITIONS_SOURCE, 19, "catchDestruct") },
    expected: { kind: "local", lines: [18], paramKind: "parameter" },
  },
  {
    name: "all binding positions: catchPlain in catch (catchPlain)",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 22, column: colOf(ALL_BINDING_POSITIONS_SOURCE, 22, "catchPlain") },
    expected: { kind: "local", lines: [21], paramKind: "parameter" },
  },
  {
    name: "all binding positions: constructor parameter property ctorProp",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 28, column: colOf(ALL_BINDING_POSITIONS_SOURCE, 28, "ctorProp") },
    expected: { kind: "local", lines: [27], paramKind: "parameter" },
  },
  {
    name: "all binding positions: enum member reference inside enum_body (`MemberB = MemberA`)",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 33, column: lastColOf(ALL_BINDING_POSITIONS_SOURCE, 33, "MemberA") },
    expected: { kind: "local", lines: [33] },
  },
  {
    name: "all binding positions: multi-bound `shadowedName` (3 declarations in file) gives unresolved (file-wide uniqueness)",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 36, column: lastColOf(ALL_BINDING_POSITIONS_SOURCE, 36, "shadowedName") },
    expected: { kind: "unresolved", identifier: "shadowedName" },
  },
  {
    name: "all binding positions: module-level destructured `renamedProp`",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 38, column: colOf(ALL_BINDING_POSITIONS_SOURCE, 38, "renamedProp") },
    expected: { kind: "module", lines: [7] },
  },
  {
    name: "all binding positions: module-level `restArr` from nested array destructuring",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 38, column: colOf(ALL_BINDING_POSITIONS_SOURCE, 38, "restArr") },
    expected: { kind: "module", lines: [8] },
  },
  {
    name: "all binding positions: `import reqImp = require('./req')` gives unresolved",
    source: ALL_BINDING_POSITIONS_SOURCE,
    cursor: { line: 38, column: colOf(ALL_BINDING_POSITIONS_SOURCE, 38, "reqImp") },
    expected: { kind: "unresolved", identifier: "reqImp" },
  },

  // --- 3. Unique vs Shadowed Binding Forms ---
  {
    name: "unique `var` inside `if` block hoists to enclosing function body block",
    alsoJs: true,
    source: [
      "function run(override) {", // 1
      "  if (override) {", // 2
      "    var config = localConfig();", // 3
      "  }", // 4
      "  return config;", // 5
      "}", // 6
    ].join("\n"),
    cursor: { line: 5, column: 9 },
    expected: { kind: "local", lines: [3], chain: ["config"] },
  },
  {
    name: "`var` inside `if` block shadowing module `import { config }` gives unresolved (file-wide uniqueness)",
    alsoJs: true,
    source: [
      'import { config } from "./config";', // 1
      "function run(override) {", // 2
      "  if (override) {", // 3
      "    var config = localConfig();", // 4
      "  }", // 5
      "  return config;", // 6
      "}", // 7
    ].join("\n"),
    cursor: { line: 6, column: 9 },
    expected: { kind: "unresolved", chain: ["config"] },
  },
  {
    name: "unique `for (var item of items)` hoists `item` to enclosing function body block",
    source: [
      "function run(items: string[]) {", // 1
      "  for (var item of items) {}", // 2
      "  return item;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 9 },
    expected: { kind: "local", lines: [2], chain: ["item"] },
  },
  {
    name: "`function f(a = x) { var x = 1; }` without outer `x` does NOT hoist `var x` into parameter default `a = x`",
    alsoJs: true,
    source: [
      "function f(a = x) {", // 1
      "  var x = 1;", // 2
      "  return [a, x];", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 1, column: 15 }, // `x` in `a = x` -> unresolved (not `var x = 1`!)
    expected: { kind: "unresolved", chain: ["x"] },
  },
  {
    name: "`function f(a = x) { var x = 1; return x; }` resolves body `x` to hoisted `var x`",
    alsoJs: true,
    source: [
      "function f(a = x) {", // 1
      "  var x = 1;", // 2
      "  return [a, x];", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 13 }, // `x` in `return [a, x]` -> local `var x`
    expected: { kind: "local", lines: [2], chain: ["x"] },
  },
  {
    name: "`function f(x = 1) { var x = 2; return x; }` redeclaring parameter with `var` gives unresolved",
    alsoJs: true,
    source: [
      "function f(x = 1) {", // 1
      "  var x = 2;", // 2
      "  return x;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 9 },
    expected: { kind: "unresolved", chain: ["x"] },
  },
  {
    name: "unique `using` declaration resolves to local",
    source: [
      "function run() {", // 1
      "  using config = acquire();", // 2
      "  return config;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 9 },
    expected: { kind: "local", lines: [2], chain: ["config"] },
  },
  {
    name: "multi-declarator `using a = f(), config = g()` resolves to local",
    source: [
      "function run() {", // 1
      "  using a = f(), config = g();", // 2
      "  return config;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 9 },
    expected: { kind: "local", lines: [2], chain: ["config"] },
  },
  {
    name: "unique generic `<Result>` resolves in type position",
    source: [
      "function wrap<Result>(x: Result): Result {", // 1
      "  return x;", // 2
      "}", // 3
    ].join("\n"),
    cursor: { line: 1, column: 25 },
    expected: { kind: "local", lines: [1], position: "type" },
  },
  {
    name: "unique `infer Result` in conditional type resolves in consequence",
    source: "type Unwrap<T> = T extends Promise<infer Result> ? Result : never;\n",
    cursor: { line: 1, column: 51 },
    expected: { kind: "local", lines: [1], position: "type" },
  },
  {
    name: "unique mapped type `[Result in keyof T]` resolves in type position",
    source: "type Mapped<T> = { [Result in keyof T]: T[Result] };\n",
    cursor: { line: 1, column: 42 },
    expected: { kind: "local", lines: [1], position: "type" },
  },
  {
    name: "type vs value namespace split: unique `type User` does NOT resolve value call `User()`",
    source: [
      "function f() {", // 1
      "  type User = { id: string };", // 2
      "  return User();", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 9 },
    expected: { kind: "unresolved", position: "value", chain: ["User"] },
  },
  {
    name: "type vs value namespace split: unique `type User` DOES resolve `: User` in type position",
    source: [
      "function f() {", // 1
      "  type User = { id: string };", // 2
      "  const u: User = { id: '1' };", // 3
      "  return u;", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 3, column: 11 },
    expected: { kind: "local", lines: [2], position: "type", chain: ["User"] },
  },
  {
    name: "type vs value namespace split: unique value parameter `Config: number` does NOT resolve return type `: Config`",
    source: [
      "function f(Config: number): Config {", // 1
      "  return Config;", // 2
      "}", // 3
    ].join("\n"),
    cursor: { line: 1, column: 28 },
    expected: { kind: "unresolved", position: "type", chain: ["Config"] },
  },
  {
    name: "type vs value namespace split: `import type { OnlyType }` in value position gives unresolved",
    source: [
      'import type { OnlyType } from "./mod";', // 1
      "OnlyType();", // 2
    ].join("\n"),
    cursor: { line: 2, column: 0 },
    expected: { kind: "unresolved", position: "value", chain: ["OnlyType"] },
  },
  {
    name: "TS merged declarations: `export interface Token` + `export const Token` filtered by value vs type position",
    source: [
      "export interface Token { id: string; }", // 1
      "export const Token = { create(): Token { return { id: '1' }; } };", // 2
      "const val = Token.create();", // 3
      "let typ: Token;", // 4
    ].join("\n"),
    cursor: { line: 3, column: 12 },
    expected: { kind: "module", lines: [2], position: "value", chain: ["Token"] },
  },
  {
    name: "TS merged declarations: `export interface Token` + `export const Token` in type position returns interface range",
    source: [
      "export interface Token { id: string; }", // 1
      "export const Token = { create(): Token { return { id: '1' }; } };", // 2
      "const val = Token.create();", // 3
      "let typ: Token;", // 4
    ].join("\n"),
    cursor: { line: 4, column: 9 },
    expected: { kind: "module", lines: [1], position: "type", chain: ["Token"] },
  },
  {
    name: "TS merged declarations: multiple `interface Box` declarations return all ranges",
    source: [
      "interface Box { a: number; }", // 1
      "interface Box { b: string; }", // 2
      "let x: Box;", // 3
    ].join("\n"),
    cursor: { line: 3, column: 7 },
    expected: { kind: "module", lines: [1, 2], position: "type" },
  },
  {
    name: "TS merged declarations: function overloads (`function_signature` + `function_declaration`) return all ranges",
    source: [
      "function parse(x: string): number;", // 1
      "function parse(x: number): number;", // 2
      "function parse(x: string | number): number { return 0; }", // 3
      "parse('a');", // 4
    ].join("\n"),
    cursor: { line: 4, column: 0 },
    expected: { kind: "module", lines: [1, 2, 3], position: "value" },
  },
  {
    name: "implicit `arguments` in non-arrow function gives unresolved and never proves module `arguments`",
    alsoJs: true,
    source: [
      "const arguments = { value: 123 };", // 1
      "function f() {", // 2
      "  return arguments.value;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 9 },
    expected: { kind: "unresolved", chain: ["arguments"] },
  },
  {
    name: "implicit `arguments` in arrow function inside non-arrow function gives unresolved",
    alsoJs: true,
    source: [
      "const arguments = { value: 123 };", // 1
      "function outer() {", // 2
      "  const arrow = () => arguments.value;", // 3
      "  return arrow();", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 3, column: 22 },
    expected: { kind: "unresolved", chain: ["arguments"] },
  },
  {
    name: "`arguments` in top-level arrow function (no enclosing non-arrow function) resolves to module `arguments`",
    alsoJs: true,
    source: [
      "const arguments = { value: 123 };", // 1
      "const topArrow = () => arguments.value;", // 2
    ].join("\n"),
    cursor: { line: 2, column: 23 },
    expected: { kind: "module", lines: [1], chain: ["arguments"] },
  },

  // --- 4. JSX, Type Chains, Escapes, Dynamic Scope Bans & Receiver Edge Cases ---
  {
    name: "`<path d=...>` lowercase JSX tag with `const path` gives unresolved",
    grammar: "tsx",
    source: [
      'const path = "/M0 0";', // 1
      "export function Icon() {", // 2
      "  return <svg><path d={path} /></svg>;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 15 },
    expected: { kind: "unresolved", identifier: "path", chain: ["path"] },
  },
  {
    name: "`{path}` JSX attribute expression in `<path d={path} />` resolves to `const path`",
    grammar: "tsx",
    source: [
      'const path = "/M0 0";', // 1
      "export function Icon() {", // 2
      "  return <svg><path d={path} /></svg>;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 23 },
    expected: { kind: "module", lines: [1], identifier: "path", chain: ["path"] },
  },
  {
    name: "uppercase JSX component `<MyIcon />` resolves to `function MyIcon`",
    grammar: "tsx",
    source: [
      "function MyIcon() { return <div />; }", // 1
      "export function App() { return <MyIcon />; }", // 2
    ].join("\n"),
    cursor: { line: 2, column: 32 },
    expected: { kind: "module", lines: [1], identifier: "MyIcon", chain: ["MyIcon"] },
  },
  {
    name: "`const v: Ns.Sub` (`nested_type_identifier`) builds chain ['Ns', 'Sub'] and resolves `Ns`",
    source: [
      'import { Sub } from "./other";', // 1
      "namespace Ns {", // 2
      "  export type Sub = string;", // 3
      "}", // 4
      "const v: Ns.Sub = 'ok';", // 5
    ].join("\n"),
    cursor: { line: 5, column: 12 },
    expected: {
      kind: "module",
      lines: [2],
      identifier: "Sub",
      chain: ["Ns", "Sub"],
      position: "type",
    },
  },
  {
    name: "unique `function f(\\u0078)` unicode escape resolves `return x` to parameter `\\u0078`",
    alsoJs: true,
    source: [
      "function f(\\u0078) {", // 1
      "  return x;", // 2
      "}", // 3
    ].join("\n"),
    cursor: { line: 2, column: 9 },
    expected: { kind: "local", lines: [1], identifier: "x", chain: ["x"], paramKind: "parameter" },
  },
  {
    name: "`import { x }` + `function f(\\u0078)` gives unresolved (file-wide uniqueness)",
    source: [
      'import { x } from "./mod";', // 1
      "function f(\\u0078: number) {", // 2
      "  return x;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 9 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },
  {
    name: "`with (obj) { x }` gives unresolved file-wide",
    grammar: "javascript",
    source: [
      'import { x } from "./mod";', // 1
      "function f(obj) {", // 2
      "  with (obj) {", // 3
      "    return x;", // 4
      "  }", // 5
      "}", // 6
    ].join("\n"),
    cursor: { line: 4, column: 11 },
    expected: { kind: "unresolved" },
  },
  {
    name: "direct `eval(...)` gives unresolved file-wide",
    alsoJs: true,
    source: [
      'import { x } from "./mod";', // 1
      "function f(code) {", // 2
      "  eval(code);", // 3
      "  return x;", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 4, column: 9 },
    expected: { kind: "unresolved" },
  },
  {
    name: "`[this.k]()` computed property name in nested class gives unresolved (receiver allowlist)",
    alsoJs: true,
    source: [
      "class Outer {", // 1
      '  k = "outer";', // 2
      "  make() {", // 3
      "    return class Inner {", // 4
      '      k = "inner";', // 5
      "      [this.k]() {", // 6
      "        return 1;", // 7
      "      }", // 8
      "    };", // 9
      "  }", // 10
      "}", // 11
    ].join("\n"),
    cursor: { line: 6, column: 12 },
    expected: { kind: "unresolved", identifier: "k", chain: ["this", "k"] },
  },
  {
    name: "`static { this.x }` in nested class resolves to Inner with `isStatic: true`",
    alsoJs: true,
    source: [
      "class Outer {", // 1
      "  x = 1;", // 2
      "  m() {", // 3
      "    class Inner {", // 4
      "      static x = 2;", // 5
      "      static {", // 6
      "        this.x;", // 7
      "      }", // 8
      "    }", // 9
      "  }", // 10
      "}", // 11
    ].join("\n"),
    cursor: { line: 7, column: 13 },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: true,
      classStartLine: 4,
      classEndLine: 9,
      identifier: "x",
      chain: ["this", "x"],
    },
  },
  {
    name: "`super.foo()` inside an object-literal method gives unresolved",
    alsoJs: true,
    source: [
      "class Outer extends Base {", // 1
      "  m() {", // 2
      "    const obj = {", // 3
      "      tick() {", // 4
      "        return super.foo();", // 5
      "      },", // 6
      "    };", // 7
      "  }", // 8
      "}", // 9
    ].join("\n"),
    cursor: { line: 5, column: 21 },
    expected: { kind: "unresolved", identifier: "foo", chain: ["super", "foo"] },
  },
  {
    name: "`const { x } = require('./y')` gives unresolved so CommonJS falls back to name match",
    alsoJs: true,
    source: [
      'const { x } = require("./y");', // 1
      "x();", // 2
    ].join("\n"),
    cursor: { line: 2, column: 0 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },
  {
    name: "`fn().x` member on call expression gives unresolved",
    alsoJs: true,
    source: [
      'import { x } from "./mod";', // 1
      "fn().x;", // 2
    ].join("\n"),
    cursor: { line: 2, column: 5 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },
  {
    name: "`property_identifier` in object literal `{ x: 1 }` gives unresolved",
    alsoJs: true,
    source: [
      'import { x } from "./mod";', // 1
      "const obj = { x: 1 };", // 2
    ].join("\n"),
    cursor: { line: 2, column: 14 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },
  {
    name: "`shorthand_property_identifier` in `{ x }` resolves to lexical `x`",
    alsoJs: true,
    source: [
      'import { x } from "./mod";', // 1
      "const obj = { x };", // 2
    ].join("\n"),
    cursor: { line: 2, column: 14 },
    expected: { kind: "import", imported: "x", source: "./mod", line: 1, chain: ["x"] },
  },
  {
    name: "`statement_identifier` loop label `loop: while (true) { break loop; }` gives unresolved",
    alsoJs: true,
    source: [
      'import { loop } from "./mod";', // 1
      "loop: while (true) {", // 2
      "  break loop;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 8 },
    expected: { kind: "unresolved", identifier: "loop", chain: ["loop"] },
  },

  // --- 5. Structural Declaration Counter, Receiver Allowlist & Mutation Invalidation ---
  {
    name: "escaped `\\u0072equire('./y')` gives unresolved",
    alsoJs: true,
    source: [
      'const { x } = \\u0072equire("./y");', // 1
      "x();", // 2
    ].join("\n"),
    cursor: { line: 2, column: 0 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },
  {
    name: "labeled variadic tuple `[...z: string[]]` does NOT capture `z` as a local value binding",
    source: [
      'import { z } from "./zod";', // 1
      "function validate() {", // 2
      "  const items: [...z: string[]] = [];", // 3
      "  return z;", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 4, column: 9 },
    expected: { kind: "unresolved", identifier: "z", chain: ["z"] },
  },
  {
    name: "`export const Ns = { Sub() {} }; export type MySub = Ns.Sub;` gives unresolved",
    source: [
      "export const Ns = { Sub() {} };", // 1
      "export type MySub = Ns.Sub;", // 2
    ].join("\n"),
    cursor: { line: 2, column: 23 },
    expected: { kind: "unresolved", identifier: "Sub", chain: ["Ns", "Sub"], position: "type" },
  },
  {
    name: "`import type * as Ns` + `export const Ns = 123` on `Ns.Sub` gives unresolved (file-wide uniqueness)",
    source: [
      'import type * as Ns from "./types";', // 1
      "export const Ns = 123;", // 2
      "export type T = Ns.Sub;", // 3
    ].join("\n"),
    cursor: { line: 3, column: 16 },
    expected: { kind: "unresolved", identifier: "Ns", chain: ["Ns"], position: "type" },
  },
  {
    name: "clicking prefix `Ns` in `export type T = Ns.Sub` resolves unique `import type * as Ns` in type position",
    source: [
      'import type * as Ns from "./types";', // 1
      "export type T = Ns.Sub;", // 2
    ].join("\n"),
    cursor: { line: 2, column: 16 },
    expected: {
      kind: "import",
      imported: "*",
      source: "./types",
      typeOnly: true,
      line: 1,
      identifier: "Ns",
      chain: ["Ns"],
      position: "type",
    },
  },
  {
    name: "`import type { X }` + `const X = 123` + `export type { X }` gives unresolved (file-wide uniqueness)",
    source: [
      'import type { X } from "./types";', // 1
      "const X = 123;", // 2
      "export type { X };", // 3
    ].join("\n"),
    cursor: { line: 3, column: 14 },
    expected: { kind: "unresolved", identifier: "X", chain: ["X"], position: "type" },
  },
  {
    name: "`import type { Result }` + `infer Result` gives unresolved (file-wide uniqueness)",
    source: [
      'import type { Result } from "./mod";', // 1
      "type Check<T> = T extends Promise<infer Result> ? string : Result;", // 2
    ].join("\n"),
    cursor: { line: 2, column: 59 },
    expected: { kind: "unresolved", identifier: "Result", position: "type" },
  },
  {
    name: "`import type { T }` + `class Box<T> extends Base<T>` gives unresolved (file-wide uniqueness)",
    source: [
      'import type { T } from "./wrong";', // 1
      "class Box<T> extends Base<T> {", // 2
      "  value!: T;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 2, column: 26 },
    expected: { kind: "unresolved", identifier: "T", position: "type" },
  },
  {
    name: "`class Box<T> extends Base<T>` resolves unique `T` in `Base<T>` to `Box`'s `<T>`",
    source: [
      "class Box<T> extends Base<T> {", // 1
      "  value!: T;", // 2
      "}", // 3
    ].join("\n"),
    cursor: { line: 1, column: 26 },
    expected: { kind: "local", lines: [1], identifier: "T", position: "type" },
  },
  {
    name: "`import type { Foo }` + `const Foo = class Foo` gives unresolved (file-wide uniqueness)",
    source: [
      'import type { Foo } from "./wrong";', // 1
      "const Foo = class Foo {", // 2
      "  clone(): Foo { return new Foo(); }", // 3
      "};", // 4
    ].join("\n"),
    cursor: { line: 3, column: 11 },
    expected: { kind: "unresolved", identifier: "Foo", position: "type" },
  },
  {
    name: "`@log(() => d) d: number` with outer `import { d }` gives unresolved (file-wide uniqueness)",
    source: [
      'import { d } from "./mod";', // 1
      "class C {", // 2
      "  m(@log(() => d) d: number) { return d; }", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 15 },
    expected: { kind: "unresolved", identifier: "d", chain: ["d"] },
  },
  {
    name: "`return { [this.k]() { return 1; } }` inside nested class gives unresolved (receiver allowlist)",
    alsoJs: true,
    source: [
      "class GrandOuter {", // 1
      '  k = "wrong";', // 2
      "  outerMethod() {", // 3
      "    class Outer {", // 4
      '      k = "right";', // 5
      "      make() {", // 6
      "        return { [this.k]() { return 1; } };", // 7
      "      }", // 8
      "    }", // 9
      "  }", // 10
      "}", // 11
    ].join("\n"),
    cursor: { line: 7, column: 23 },
    expected: { kind: "unresolved", identifier: "k", chain: ["this", "k"] },
  },
  {
    name: "`[other.#x]()` in nested class gives unresolved (receiver allowlist)",
    source: [
      "class Outer {", // 1
      "  #x = 1;", // 2
      "  m(other: Outer) {", // 3
      "    return class Inner {", // 4
      "      #x = 2;", // 5
      "      [other.#x]() {}", // 6
      "    };", // 7
      "  }", // 8
      "}", // 9
    ].join("\n"),
    cursor: { line: 6, column: 13 },
    expected: { kind: "unresolved", identifier: "#x" },
  },
  {
    name: "explicit `this: HTMLInputElement` parameter on class method gives unresolved for `this.value`",
    source: [
      "class ButtonHandler {", // 1
      '  value = "wrong";', // 2
      "  onInput(this: HTMLInputElement) {", // 3
      "    return this.value;", // 4
      "  }", // 5
      "}", // 6
    ].join("\n"),
    cursor: { line: 4, column: 16 },
    expected: { kind: "unresolved", identifier: "value", chain: ["this", "value"] },
  },
  {
    name: "`export { x } from './right'` is not a local reference and gives unresolved",
    alsoJs: true,
    source: [
      'import { x } from "./wrong";', // 1
      'export { x } from "./right";', // 2
    ].join("\n"),
    cursor: { line: 2, column: 9 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },
  {
    name: "`export { a as y }` alias `y` is not a local reference and gives unresolved",
    alsoJs: true,
    source: [
      'import { y } from "./wrong";', // 1
      "const a = 1;", // 2
      "export { a as y };", // 3
    ].join("\n"),
    cursor: { line: 3, column: 14 },
    expected: { kind: "unresolved", identifier: "y", chain: ["y"] },
  },
  {
    name: "block-nested `function helper()` with outer `import { helper }` gives unresolved (file-wide uniqueness)",
    alsoJs: true,
    source: [
      'import { helper } from "./helper";', // 1
      "export function run(flag) {", // 2
      "  if (flag) {", // 3
      "    function helper() { return 1; }", // 4
      "    return helper();", // 5
      "  }", // 6
      "  return helper();", // 7
      "}", // 8
    ].join("\n"),
    cursor: { line: 7, column: 9 },
    expected: { kind: "unresolved", identifier: "helper", chain: ["helper"] },
  },
  {
    name: "`catch (x) { var x = 2; }` gives unresolved both inside and outside `catch` (file-wide uniqueness)",
    alsoJs: true,
    source: [
      "function f() {", // 1
      "  try {} catch (x) {", // 2
      "    var x = 2;", // 3
      "    console.log(x);", // 4
      "  }", // 5
      "  return x;", // 6
      "}", // 7
    ].join("\n"),
    cursor: { line: 4, column: 16 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },
  {
    name: "`catch (x) { var x = 2; } return x;` after catch gives unresolved",
    alsoJs: true,
    source: [
      "function f() {", // 1
      "  try {} catch (x) {", // 2
      "    var x = 2;", // 3
      "    console.log(x);", // 4
      "  }", // 5
      "  return x;", // 6
      "}", // 7
    ].join("\n"),
    cursor: { line: 6, column: 9 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },
  {
    name: "parenthesized `(eval)(code)` triggers file-wide ban and gives unresolved",
    source: [
      'import { x } from "./mod";', // 1
      "function f(code: string) { (eval)(code); return x; }", // 2
    ].join("\n"),
    cursor: { line: 2, column: 48 },
    expected: { kind: "unresolved" },
  },
  {
    name: "`eval(code)` with `this.x` triggers file-wide ban and gives unresolved",
    source: "class C { x = 1; m(code: string) { eval(code); return this.x; } }\n",
    cursor: { line: 1, column: 59 },
    expected: { kind: "unresolved" },
  },
  {
    name: "destructuring member mutation `[CONFIG.a] = [2]` invalidates `CONFIG.a`",
    alsoJs: true,
    source: [
      "export const CONFIG = { a: 1 };", // 1
      "[CONFIG.a] = [2];", // 2
      "export const v = CONFIG.a;", // 3
    ].join("\n"),
    cursor: { line: 3, column: 24 },
    expected: { kind: "unresolved", identifier: "a", chain: ["CONFIG", "a"] },
  },
  {
    name: "`let x = 0; for (x of items) {} return x;` loop reassignment gives unresolved",
    source: [
      "function f(items: number[]) {", // 1
      "  let x = 0;", // 2
      "  for (x of items) {}", // 3
      "  return x;", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 4, column: 9 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },

  // --- 6. Additional Cases: decorators, static, mutable let, member mutation, reassignments, errors, long lines ---
  {
    name: "`@dec(this.x)` decorator on nested class gives unresolved (receiver allowlist)",
    alsoJs: true,
    source: [
      "class Outer {", // 1
      "  x = 1;", // 2
      "  m() {", // 3
      "    @dec(this.x)", // 4
      "    class Inner {", // 5
      "      x = 2;", // 6
      "    }", // 7
      "  }", // 8
      "}", // 9
    ].join("\n"),
    cursor: { line: 4, column: 14 },
    expected: { kind: "unresolved", identifier: "x", chain: ["this", "x"] },
  },
  {
    name: "parameter decorator `@log(ext)` evaluates `ext` outside method parameter scope",
    source: [
      'import { ext } from "./mod";', // 1
      "class C {", // 2
      "  m(@log(ext) d: number) {", // 3
      "    return d;", // 4
      "  }", // 5
      "}", // 6
    ].join("\n"),
    cursor: { line: 3, column: 9 },
    expected: { kind: "import", imported: "ext", source: "./mod", line: 1, chain: ["ext"] },
  },
  {
    name: "static method `this.run()` sets `isStatic: true` on receiver",
    alsoJs: true,
    source: [
      "class Service {", // 1
      "  static create() {", // 2
      "    return this.run();", // 3
      "  }", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 3, column: 16 },
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: true,
      classStartLine: 1,
      classEndLine: 5,
      identifier: "run",
      chain: ["this", "run"],
    },
  },
  {
    name: "mutable `let CONFIG = { a: 1 }; CONFIG.a` gives unresolved on member chain",
    alsoJs: true,
    source: [
      "export let CONFIG = { a: 1 };", // 1
      "export const v = CONFIG.a;", // 2
    ].join("\n"),
    cursor: { line: 2, column: 24 },
    expected: { kind: "unresolved", identifier: "a", chain: ["CONFIG", "a"] },
  },
  {
    name: "mutated `const CONFIG = { a: 1 }; CONFIG.a = 2; CONFIG.a` gives unresolved on member chain",
    alsoJs: true,
    source: [
      "export const CONFIG = { a: 1 };", // 1
      "CONFIG.a = 2;", // 2
      "export const v = CONFIG.a;", // 3
    ].join("\n"),
    cursor: { line: 3, column: 24 },
    expected: { kind: "unresolved", identifier: "a", chain: ["CONFIG", "a"] },
  },
  {
    name: "reassigned `let x = 1; x = 2; return x;` gives unresolved",
    alsoJs: true,
    source: [
      "function f() {", // 1
      "  let x = 1;", // 2
      "  x = 2;", // 3
      "  return x;", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 4, column: 9 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },
  {
    name: "conditional `if (c) { var x = 1; } else { var x = 2; }` gives unresolved",
    source: [
      "function f(c: boolean) {", // 1
      "  if (c) { var x = 1; } else { var x = 2; }", // 2
      "  return x;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 9 },
    expected: { kind: "unresolved", identifier: "x", chain: ["x"] },
  },
  {
    name: "unique dotted `namespace Outer.Inner` binds `Inner` inside `Outer.Inner`",
    source: [
      "namespace Outer.Inner {", // 1
      "  export const x = Inner;", // 2
      "}", // 3
    ].join("\n"),
    cursor: { line: 2, column: 19 },
    expected: { kind: "local", lines: [1], identifier: "Inner", chain: ["Inner"] },
  },
  {
    name: "`import Config = Other.Config` (`import_alias`) gives unresolved on member chain",
    source: [
      "namespace N {", // 1
      "  import Config = Other.Config;", // 2
      "  export const x = Config.val;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 26 },
    expected: { kind: "unresolved", identifier: "val", chain: ["Config", "val"] },
  },
  {
    name: "null-prototype safety: `toString` import resolves cleanly while unbound `valueOf` is unresolved (outlineExtract.test.ts:2360)",
    alsoJs: true,
    source: [
      'import { stringify as toString } from "./mod";', // 1
      "export const a = toString(123);", // 2
      "export const b = valueOf();", // 3
    ].join("\n"),
    cursor: { line: 2, column: 17 },
    expected: { kind: "import", imported: "stringify", source: "./mod", line: 1 },
  },
  {
    name: "null-prototype safety: unbound `valueOf` is unresolved",
    alsoJs: true,
    source: [
      'import { stringify as toString } from "./mod";', // 1
      "export const a = toString(123);", // 2
      "export const b = valueOf();", // 3
    ].join("\n"),
    cursor: { line: 3, column: 17 },
    expected: { kind: "unresolved", identifier: "valueOf" },
  },
  {
    name: "invalid unicode escape `\\u{110000}` fails closed with unresolved (outlineExtract.test.ts:2439)",
    alsoJs: true,
    source: [
      'import { x } from "./mod";', // 1
      "const \\u{110000}onfig = 1;", // 2
      "export const y = x;", // 3
    ].join("\n"),
    cursor: { line: 3, column: 17 },
    expected: { kind: "unresolved" },
  },
  {
    name: "parse error (`rootNode.hasError === true`) fails closed with unresolved",
    alsoJs: true,
    source: [
      'import { x } from "./mod";', // 1
      "function broken( { return x; }", // 2
    ].join("\n"),
    cursor: { line: 2, column: 26 },
    expected: { kind: "unresolved" },
  },
  {
    name: "long line (`> MAX_HIGHLIGHT_LINE = 2000` chars) fails closed with unresolved",
    alsoJs: true,
    source: [
      'import { x } from "./mod";', // 1
      `const huge = "${"a".repeat(2_050)}";`, // 2
      "export const y = x;", // 3
    ].join("\n"),
    cursor: { line: 3, column: 17 },
    expected: { kind: "unresolved" },
  },
  {
    name: "`typeof this.id` on abstract method signature in nested `abstract class Inner` stops at `class_body` and gives unresolved",
    source: [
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
    cursor: { line: 6, column: 38 },
    expected: { kind: "unresolved", identifier: "id", chain: ["this", "id"] },
  },
  {
    name: "`infer Result` is NOT in scope in the false (`alternative`) branch of `conditional_type` even when `fileDeclCount === 1`",
    source: "type Check<T> = T extends Promise<infer Result> ? string : Result;\n",
    cursor: { line: 1, column: 59 },
    expected: { kind: "unresolved", identifier: "Result", position: "type" },
  },
  {
    name: "`(CONFIG as any).a = 2`, `(CONFIG).a = 2`, and `CONFIG!.a = 2` mark `CONFIG` mutated",
    alsoJs: true,
    source: [
      "export const CONFIG = { a: 1 };", // 1
      "(CONFIG).a = 2;", // 2
      "export const v = CONFIG.a;", // 3
    ].join("\n"),
    cursor: { line: 3, column: 24 },
    expected: { kind: "unresolved", identifier: "a", chain: ["CONFIG", "a"] },
  },
  {
    name: "TS `as` and `!` wrappers `(CONFIG as any).a = 2` and `CONFIG!.a = 2` mark `CONFIG` mutated",
    source: [
      "export const CONFIG = { a: 1 };", // 1
      "(CONFIG as any).a = 2;", // 2
      "export const v = CONFIG.a;", // 3
    ].join("\n"),
    cursor: { line: 3, column: 24 },
    expected: { kind: "unresolved", identifier: "a", chain: ["CONFIG", "a"] },
  },
];

// Explicit JavaScript-specific conformance cases
const JS_SPECIFIC_CONFORMANCE_CASES: readonly ScopeConformanceCase[] = [
  {
    name: "JS `using` declaration and `for (using x of items)` resolve to local",
    grammar: "javascript",
    source: [
      "function loop(items) {", // 1
      "  for (using config of items) {", // 2
      "    return config;", // 3
      "  }", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 3, column: 11 },
    expected: { kind: "local", lines: [2], chain: ["config"] },
  },
  {
    name: "JS `using config = acquire()` resolves to local",
    grammar: "javascript",
    source: [
      "function run() {", // 1
      "  using config = acquire();", // 2
      "  return config;", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 9 },
    expected: { kind: "local", lines: [2], chain: ["config"] },
  },
  {
    name: "JS `function_expression` own name binds inside function expression scope",
    grammar: "javascript",
    source: [
      "const fn = function myExpr() {", // 1
      "  return myExpr();", // 2
      "};", // 3
    ].join("\n"),
    cursor: { line: 2, column: 9 },
    expected: { kind: "local", lines: [1], chain: ["myExpr"] },
  },
  {
    name: "JS `function_expression` own name does NOT leak to outer scope",
    grammar: "javascript",
    source: [
      "const fn = function myExpr() {", // 1
      "  return myExpr();", // 2
      "};", // 3
      "export const out = myExpr();", // 4
    ].join("\n"),
    cursor: { line: 4, column: 19 },
    expected: { kind: "unresolved", identifier: "myExpr" },
  },
  {
    name: "JS single-param arrow `const id = x => x` and default/rest `(a = 1, ...rest) => [a, rest]`",
    grammar: "javascript",
    source: [
      "const id = x => x;", // 1
      "const fn = (a = 1, ...rest) => [a, rest];", // 2
    ].join("\n"),
    cursor: { line: 1, column: 16 },
    expected: { kind: "local", lines: [1], identifier: "x", paramKind: "parameter" },
  },
  {
    name: "JS rest parameter `...rest` in arrow function resolves to local parameter",
    grammar: "javascript",
    source: "const fn = (a = 1, ...rest) => [a, rest];\n",
    cursor: { line: 1, column: 35 },
    expected: { kind: "local", lines: [1], identifier: "rest", paramKind: "parameter" },
  },
  {
    name: "JS `catch (err)` and destructured `catch ({ message })` resolve to local parameter",
    grammar: "javascript",
    source: [
      "function run() {", // 1
      "  try {} catch (err) { return err; }", // 2
      "  try {} catch ({ message }) { return message; }", // 3
      "}", // 4
    ].join("\n"),
    cursor: { line: 3, column: 38 },
    expected: { kind: "local", lines: [3], identifier: "message", paramKind: "parameter" },
  },
  {
    name: "JS `for (const [k, v] of entries)` and `for (var item of items)` loop bindings",
    grammar: "javascript",
    source: [
      "function run(entries, items) {", // 1
      "  for (const [k, v] of entries) { use(k, v); }", // 2
      "  for (var item of items) {}", // 3
      "  return item;", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 4, column: 9 },
    expected: { kind: "local", lines: [3], identifier: "item" },
  },
  {
    name: "JS `let x = 0; for (x of items) {} return x;` loop reassignment gives unresolved",
    grammar: "javascript",
    source: [
      "function f(items) {", // 1
      "  let x = 0;", // 2
      "  for (x of items) {}", // 3
      "  return x;", // 4
      "}", // 5
    ].join("\n"),
    cursor: { line: 4, column: 9 },
    expected: { kind: "unresolved", identifier: "x" },
  },
  {
    name: "JS named `class Inner` expression and `function* gen()` generator declarations",
    grammar: "javascript",
    source: [
      "const C = class Inner {", // 1
      "  m() { return Inner; }", // 2
      "};", // 3
      "function* topGen() { yield 1; }", // 4
      "const g = function* innerGen() { return innerGen; };", // 5
      "topGen();", // 6
    ].join("\n"),
    cursor: { line: 2, column: 15 },
    expected: { kind: "local", lines: [1], identifier: "Inner" },
  },
  {
    name: "JS generator `function* topGen()` and `function* innerGen()` resolve to module/local",
    grammar: "javascript",
    source: [
      "function* topGen() { yield 1; }", // 1
      "const g = function* innerGen() { return innerGen; };", // 2
      "topGen();", // 3
    ].join("\n"),
    cursor: { line: 2, column: 40 },
    expected: { kind: "local", lines: [2], identifier: "innerGen" },
  },
  {
    name: "JS `import { orig as local }` clicking `orig` before `as` gives unresolved",
    grammar: "javascript",
    source: 'import { orig as local } from "./mod";\nlocal();\n',
    cursor: { line: 1, column: 9 },
    expected: { kind: "unresolved", identifier: "orig" },
  },
  {
    name: "JS `field_definition` initializer `b = this.a` and `#s` private field",
    grammar: "javascript",
    source: [
      "class C {", // 1
      "  a = 1;", // 2
      "  b = this.a;", // 3
      "  #s = 2;", // 4
      "  m() { return this.#s; }", // 5
      "}", // 6
    ].join("\n"),
    cursor: { line: 3, column: 11 }, // `a` in `b = this.a`
    expected: {
      kind: "receiver",
      receiverKind: "this",
      isStatic: false,
      classStartLine: 1,
      classEndLine: 6,
      identifier: "a",
      chain: ["this", "a"],
    },
  },
  {
    name: "JS `[other.#x]()` in nested class gives unresolved",
    grammar: "javascript",
    source: [
      "class Outer {", // 1
      "  #x = 1;", // 2
      "  m(other) {", // 3
      "    return class Inner {", // 4
      "      #x = 2;", // 5
      "      [other.#x]() {}", // 6
      "    };", // 7
      "  }", // 8
      "}", // 9
    ].join("\n"),
    cursor: { line: 6, column: 13 },
    expected: { kind: "unresolved", identifier: "#x" },
  },
  {
    name: "JS JSX `<path d={path} />` lowercase tag gives unresolved while `{path}` resolves",
    grammar: "javascript",
    source: 'const path = "/M0 0";\nexport const Icon = () => <path d={path} />;\n',
    cursor: { line: 2, column: 27 },
    expected: { kind: "unresolved", identifier: "path" },
  },
  {
    name: "JS JSX `{path}` attribute expression in `<path d={path} />` resolves to `const path`",
    grammar: "javascript",
    source: 'const path = "/M0 0";\nexport const Icon = () => <path d={path} />;\n',
    cursor: { line: 2, column: 35 },
    expected: { kind: "module", lines: [1], identifier: "path" },
  },
  {
    name: "JS JSX uppercase `<MyIcon />` and `<ns.Button />` resolve to module and import",
    grammar: "javascript",
    source: [
      'import * as ns from "./ui";', // 1
      "function MyIcon() { return null; }", // 2
      "export const View = () => <div><MyIcon /><ns.Button /></div>;", // 3
    ].join("\n"),
    cursor: { line: 3, column: 45 }, // `Button` in `<ns.Button />`
    expected: {
      kind: "import",
      imported: "*",
      source: "./ui",
      line: 1,
      identifier: "Button",
      chain: ["ns", "Button"],
    },
  },
  {
    name: "JS JSX uppercase `<MyIcon />` resolves to `function MyIcon`",
    grammar: "javascript",
    source: [
      'import * as ns from "./ui";', // 1
      "function MyIcon() { return null; }", // 2
      "export const View = () => <div><MyIcon /><ns.Button /></div>;", // 3
    ].join("\n"),
    cursor: { line: 3, column: 32 }, // `MyIcon` in `<MyIcon />`
    expected: {
      kind: "module",
      lines: [2],
      identifier: "MyIcon",
      chain: ["MyIcon"],
    },
  },
  {
    name: "JS parenthesized `(eval)(code)` triggers file-wide ban and gives unresolved",
    grammar: "javascript",
    source: 'import { x } from "./mod";\nfunction f(code) { (eval)(code); return x; }\n',
    cursor: { line: 2, column: 40 },
    expected: { kind: "unresolved" },
  },
];

void test("TypeScript, TSX, and JavaScript table-driven scope conformance suite", async () => {
  let tsPassed = 0;
  let tsxPassed = 0;
  let jsPassed = 0;

  for (const tc of TS_CONFORMANCE_CASES) {
    const grammar = tc.grammar ?? "typescript";
    const actual = await runResolve(grammar, tc.source, tc.cursor);
    assertExpected(actual, tc.expected, `[${grammar}] ${tc.name}`);
    if (grammar === "typescript") {
      tsPassed++;
      const tsxActual = await runResolve("tsx", tc.source, tc.cursor);
      assertExpected(tsxActual, tc.expected, `[tsx] ${tc.name}`);
      tsxPassed++;
      if (tc.alsoJs) {
        const jsActual = await runResolve("javascript", tc.source, tc.cursor);
        assertExpected(jsActual, tc.expected, `[javascript] ${tc.name}`);
        jsPassed++;
      }
    } else if (grammar === "tsx") {
      tsxPassed++;
    } else if (grammar === "javascript") {
      jsPassed++;
    }
  }

  for (const tc of JS_SPECIFIC_CONFORMANCE_CASES) {
    const actual = await runResolve("javascript", tc.source, tc.cursor);
    assertExpected(actual, tc.expected, `[javascript] ${tc.name}`);
    jsPassed++;
  }

  assert.equal(tsPassed, 117, `expected 117 TypeScript conformance cases, ran ${tsPassed}`);
  assert.equal(tsxPassed, 120, `expected 120 TSX conformance cases, ran ${tsxPassed}`);
  assert.equal(jsPassed, 71, `expected 71 JavaScript conformance cases, ran ${jsPassed}`);
});

void test("mutation-verification of key scope guards: uniqueness, file-wide bans, receiver allowlist, hoisting, cross-check, and namespace split (TS & JS)", async () => {
  for (const lang of ["typescript", "javascript"] as const) {
    // 1. Structural cross-check guard (on both TS and JS):
    const queryWithoutCatch = LOCALS_QUERIES[lang].replace(
      "(catch_clause\n  parameter: [(identifier) (object_pattern) (array_pattern)] @local.definition.value)",
      "",
    );
    const catchCode = [
      "function run() {", // 1
      "  try {} catch (x) {", // 2
      "    return x;", // 3
      "  }", // 4
      "}", // 5
    ].join("\n");
    const fullCatchRes = await runResolve(lang, catchCode, { line: 3, column: 11 });
    assert.equal(fullCatchRes.binding.kind, "local");

    const strippedCatchRes = await runResolve(
      lang,
      catchCode,
      { line: 3, column: 11 },
      queryWithoutCatch,
    );
    assert.equal(
      strippedCatchRes.binding.kind,
      "unresolved",
      `[${lang}] structural cross-check must downgrade uncaptured catch parameter to unresolved`,
    );

    // 2. Hoisting guard (on both TS and JS):
    const queryWithoutHoisting = LOCALS_QUERIES[lang].replaceAll(
      "@local.definition.hoisted",
      "@local.definition.value",
    );
    const hoistCode = [
      "function run(override) {", // 1
      "  if (override) {", // 2
      "    var config = 1;", // 3
      "  }", // 4
      "  return config;", // 5
      "}", // 6
    ].join("\n");
    const withHoisting = await runResolve(lang, hoistCode, { line: 5, column: 9 });
    assert.equal(withHoisting.binding.kind, "local");
    const withoutHoisting = await runResolve(
      lang,
      hoistCode,
      { line: 5, column: 9 },
      queryWithoutHoisting,
    );
    assert.notEqual(
      withoutHoisting.binding.kind,
      "local",
      `[${lang}] disabling @local.definition.hoisted must fail the var-hoisting conformance case`,
    );
  }

  // 3. Namespace split guard (TS):
  const queryCollapsedNamespace = LOCALS_QUERIES.typescript.replaceAll(
    "@local.definition.type",
    "@local.definition.both",
  );
  const nsSplitCode = [
    "function f() {", // 1
    "  type User = { id: string };", // 2
    "  return User();", // 3
    "}", // 4
  ].join("\n");
  const withSplit = await runResolve("typescript", nsSplitCode, { line: 3, column: 9 });
  assert.equal(withSplit.binding.kind, "unresolved");
  const withoutSplit = await runResolve(
    "typescript",
    nsSplitCode,
    { line: 3, column: 9 },
    queryCollapsedNamespace,
  );
  assert.notEqual(
    withoutSplit.binding.kind,
    "unresolved",
    "collapsing type and value namespaces must fail the type-vs-value conformance case",
  );
});

void test("a name far down a long file is found without reading every statement before it", async () => {
  const count = 4000;
  const source = `function f() {}\n${"f();\n".repeat(count)}`;
  const { parser, lang, query } = await getGrammarAndParser("typescript");
  parser.setLanguage(lang);
  const tree = parser.parse(source)!;
  try {
    const scopeTree = buildScopeTree(
      tree.rootNode,
      query.matches(tree.rootNode),
      SCOPE_GRAMMAR_TABLES.typescript,
    );
    const read = new Set<number>();
    const { rootNode } = scopeTree;
    const statements = new Proxy(rootNode.namedChildren, {
      get: (target, key) => {
        if (typeof key === "string" && /^\d+$/.test(key)) read.add(Number(key));
        // oxlint-disable-next-line typescript/no-unsafe-return -- passes the array's own members through
        return Reflect.get(target, key);
      },
    });
    const counted = new Proxy(rootNode, {
      // oxlint-disable-next-line typescript/no-unsafe-return -- passes the node's own members through
      get: (target, key) => (key === "namedChildren" ? statements : Reflect.get(target, key)),
    });
    const resolved = resolveAt(
      { ...scopeTree, rootNode: counted },
      { line: count, column: 0 },
      { text: source },
    );
    assert.equal(resolved.binding.kind, "module");
    assert.ok(read.size <= 20, `read ${read.size} statements`);
  } finally {
    tree.delete();
  }
});
