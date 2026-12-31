import { test } from "node:test";
import assert from "node:assert/strict";
import { hunkLabel } from "@purr/symbols";
import { createDisposerScope } from "../src/cache.ts";
import { isGeneratedFile } from "../src/generated.ts";
import { createEngine } from "../src/highlight/engine.ts";
import { HighlightService } from "../src/highlightService.ts";
import { createHighlightSides } from "../src/highlightSides.ts";
import { GRAMMAR_IDS } from "../src/highlight/policy.ts";
import type { ServerOutlineSymbol } from "../src/symbols/extract.ts";
import { outlineQueryForGrammar } from "../src/symbols/queries.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { tmpDir } from "./helpers/tmp.ts";

const engine = createEngine({ grammarsDir: testGrammarsDir() });

interface SymbolShape {
  id: string;
  kind: string;
  name: string;
  lines: [number, number, number];
  hasSpread?: boolean;
  children?: SymbolShape[] | null;
}

const shape = (symbols: readonly ServerOutlineSymbol[] | null): SymbolShape[] | null =>
  symbols === null
    ? null
    : symbols.map((s) => ({
        id: s.id,
        kind: s.kind,
        name: s.name,
        lines: [s.startLine, s.headerEndLine, s.endLine],
        ...(s.hasSpread ? { hasSpread: true } : {}),
        ...(s.children.length > 0 ? { children: shape(s.children) } : {}),
      }));

void test("TypeScript outline extraction covers all required TS/JS forms and test blocks (§1.1)", async () => {
  const code = [
    "export function run(", // 1
    "  a: number,", // 2
    "): void {", // 3
    "  const ignoredLocal = 123;", // 4
    "  return;", // 5
    "}", // 6
    "export function* gen() {", // 7
    "  yield 1;", // 8
    "}", // 9
    "@sealed", // 10
    "export class ReviewScheduler {", // 11
    "  plainField = 42;", // 12
    "  private readonly queue: string[] = [];", // 13
    "  #secret = 'hidden';", // 14
    "  ['clock'] = 1;", // 15
    "  [Symbol.iterator] = 2;", // 16
    "  constructor(", // 17
    "    private readonly max: number,", // 18
    "    public options?: SchedulerOptions,", // 19
    "    normalParam?: string,", // 20
    "  ) {}", // 21
    "  get count(): number {", // 22
    "    return 0;", // 23
    "  }", // 24
    "  set count(v: number) {}", // 25
    "  async pump(): Promise<void> {}", // 26
    "  onTick = (", // 27
    "    ms: number,", // 28
    "  ) => {", // 29
    "    return ms;", // 30
    "  };", // 31
    "}", // 32
    "export interface SchedulerOptions {", // 33
    "  retry(): boolean;", // 34
    "  cb: (n: number) => void;", // 35
    "  retries: number;", // 36
    "}", // 37
    "export type JobId = string;", // 38
    "export enum State {", // 39
    "  Idle,", // 40
    '  Running = "running",', // 41
    "}", // 42
    "export namespace Internal {", // 43
    "  export function helper() {}", // 44
    "}", // 45
    "const arrowFn = (x: number) => {", // 46
    "  return x;", // 47
    "};", // 48
    "const namedExpr = function myExpr() {", // 49
    "  return 1;", // 50
    "};", // 51
    "const handlers = {", // 52
    "  open() {", // 53
    "    return true;", // 54
    "  },", // 55
    "  close: () => {", // 56
    "    return false;", // 57
    "  },", // 58
    "  count: 0,", // 59
    "};", // 60
    "export const DEFAULT_TIMEOUT = 5_000;", // 61
    "export const {", // 62
    "  host,", // 63
    "  port: listenPort,", // 64
    "  nested: [firstTag, ...restTags],", // 65
    "  fallback = {", // 66
    "    retries: 3,", // 67
    "  },", // 68
    "} = config;", // 69
    "export default function () {", // 70
    "  return null;", // 71
    "}", // 72
    'describe("ReviewScheduler", () => {', // 73
    '  describe.only("retries", () => {', // 74
    '    it("gives up at once and reports the abort when the caller cancels the signal", async () => {', // 75
    "      const localHelper = () => 1;", // 76
    "      const localValue = 42;", // 77
    "      ref.current = () => 2;", // 78
    "    });", // 79
    '    test.each([1, 2])("runs %i", () => {});', // 80
    '    beforeEach("named hook", () => {});', // 81
    "    afterAll(() => {});", // 82
    "  });", // 83
    "});", // 84
  ].join("\n");

  const symbols = await engine.extractOutline(code, "typescript");
  assert.deepEqual(shape(symbols), [
    { id: "1:function:run", kind: "function", name: "run", lines: [1, 3, 6] },
    { id: "7:function:gen", kind: "function", name: "gen", lines: [7, 7, 9] },
    {
      id: "10:class:ReviewScheduler",
      kind: "class",
      name: "ReviewScheduler",
      lines: [10, 11, 32],
      children: [
        { id: "12:field:plainField", kind: "field", name: "plainField", lines: [12, 12, 12] },
        { id: "13:field:queue", kind: "field", name: "queue", lines: [13, 13, 13] },
        { id: "14:field:#secret", kind: "field", name: "#secret", lines: [14, 14, 14] },
        { id: "15:field:clock", kind: "field", name: "clock", lines: [15, 15, 15] },
        {
          id: "17:method:constructor",
          kind: "method",
          name: "constructor",
          lines: [17, 21, 21],
          children: [
            { id: "18:field:max", kind: "field", name: "max", lines: [18, 18, 18] },
            { id: "19:field:options", kind: "field", name: "options", lines: [19, 19, 19] },
          ],
        },
        { id: "22:method:count", kind: "method", name: "count", lines: [22, 22, 24] },
        { id: "25:method:count", kind: "method", name: "count", lines: [25, 25, 25] },
        { id: "26:method:pump", kind: "method", name: "pump", lines: [26, 26, 26] },
        { id: "27:property:onTick", kind: "property", name: "onTick", lines: [27, 29, 31] },
      ],
    },
    {
      id: "33:interface:SchedulerOptions",
      kind: "interface",
      name: "SchedulerOptions",
      lines: [33, 33, 37],
      children: [
        { id: "34:method:retry", kind: "method", name: "retry", lines: [34, 34, 34] },
        { id: "35:property:cb", kind: "property", name: "cb", lines: [35, 35, 35] },
      ],
    },
    { id: "38:type:JobId", kind: "type", name: "JobId", lines: [38, 38, 38] },
    {
      id: "39:enum:State",
      kind: "enum",
      name: "State",
      lines: [39, 39, 42],
      children: [
        { id: "40:enumMember:Idle", kind: "enumMember", name: "Idle", lines: [40, 40, 40] },
        { id: "41:enumMember:Running", kind: "enumMember", name: "Running", lines: [41, 41, 41] },
      ],
    },
    {
      id: "43:namespace:Internal",
      kind: "namespace",
      name: "Internal",
      lines: [43, 43, 45],
      children: [
        { id: "44:function:helper", kind: "function", name: "helper", lines: [44, 44, 44] },
      ],
    },
    { id: "46:function:arrowFn", kind: "function", name: "arrowFn", lines: [46, 46, 48] },
    { id: "49:function:namedExpr", kind: "function", name: "namedExpr", lines: [49, 49, 51] },
    {
      id: "52:constant:handlers",
      kind: "constant",
      name: "handlers",
      lines: [52, 52, 60],
      children: [
        { id: "53:method:open", kind: "method", name: "open", lines: [53, 53, 55] },
        { id: "56:property:close", kind: "property", name: "close", lines: [56, 56, 58] },
        { id: "59:field:count", kind: "field", name: "count", lines: [59, 59, 59] },
      ],
    },
    {
      id: "61:constant:DEFAULT_TIMEOUT",
      kind: "constant",
      name: "DEFAULT_TIMEOUT",
      lines: [61, 61, 61],
    },
    { id: "63:constant:host", kind: "constant", name: "host", lines: [63, 63, 63] },
    { id: "64:constant:listenPort", kind: "constant", name: "listenPort", lines: [64, 64, 64] },
    { id: "65:constant:firstTag", kind: "constant", name: "firstTag", lines: [65, 65, 65] },
    { id: "65:constant:restTags", kind: "constant", name: "restTags", lines: [65, 65, 65] },
    { id: "66:constant:fallback", kind: "constant", name: "fallback", lines: [66, 66, 68] },
    { id: "70:function:default", kind: "function", name: "default", lines: [70, 70, 72] },
    {
      id: "73:test:ReviewScheduler",
      kind: "test",
      name: "ReviewScheduler",
      lines: [73, 73, 84],
      children: [
        {
          id: "74:test:retries",
          kind: "test",
          name: "retries",
          lines: [74, 74, 83],
          children: [
            {
              id: "75:test:gives up at once and reports the abort when the caller canc…",
              kind: "test",
              name: "gives up at once and reports the abort when the caller canc…",
              lines: [75, 75, 79],
              children: [
                {
                  id: "76:function:localHelper",
                  kind: "function",
                  name: "localHelper",
                  lines: [76, 76, 76],
                },
              ],
            },
            { id: "80:test:runs %i", kind: "test", name: "runs %i", lines: [80, 80, 80] },
            { id: "81:test:named hook", kind: "test", name: "named hook", lines: [81, 81, 81] },
          ],
        },
      ],
    },
  ]);
});

void test("TSX and JavaScript outline extraction", async () => {
  const tsxCode = [
    "export enum Theme { Light, Dark = 'dark' }", // 1
    "const DEFAULTS = { size: 12 };", // 2
    "export const { primary, secondary: altColor } = palette;", // 3
    "class ViewController {", // 4
    "  active = true;", // 5
    "  #id = 0;", // 6
    "  constructor(readonly store: Store, plain: number) {}", // 7
    "}", // 8
    "export const Button = memo(function Button({ label }: { label: string }) {", // 9
    "  const localPadding = 4;", // 10
    "  return <button>{label}</button>;", // 11
    "});", // 12
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(tsxCode, "tsx")), [
    {
      id: "1:enum:Theme",
      kind: "enum",
      name: "Theme",
      lines: [1, 1, 1],
      children: [
        { id: "1:enumMember:Light", kind: "enumMember", name: "Light", lines: [1, 1, 1] },
        { id: "1:enumMember:Dark", kind: "enumMember", name: "Dark", lines: [1, 1, 1] },
      ],
    },
    {
      id: "2:constant:DEFAULTS",
      kind: "constant",
      name: "DEFAULTS",
      lines: [2, 2, 2],
      children: [{ id: "2:field:size", kind: "field", name: "size", lines: [2, 2, 2] }],
    },
    { id: "3:constant:primary", kind: "constant", name: "primary", lines: [3, 3, 3] },
    { id: "3:constant:altColor", kind: "constant", name: "altColor", lines: [3, 3, 3] },
    {
      id: "4:class:ViewController",
      kind: "class",
      name: "ViewController",
      lines: [4, 4, 8],
      children: [
        { id: "5:field:active", kind: "field", name: "active", lines: [5, 5, 5] },
        { id: "6:field:#id", kind: "field", name: "#id", lines: [6, 6, 6] },
        {
          id: "7:method:constructor",
          kind: "method",
          name: "constructor",
          lines: [7, 7, 7],
          children: [{ id: "7:field:store", kind: "field", name: "store", lines: [7, 7, 7] }],
        },
      ],
    },
    { id: "9:function:Button", kind: "function", name: "Button", lines: [9, 9, 12] },
  ]);

  const jsCode = [
    "const CONFIG = { retries: 3 };", // 1
    "export const MAX_WORKERS = 4;", // 2
    "const [firstItem, , ...otherItems] = list;", // 3
    "class WorkerPool {", // 4
    "  size = 2;", // 5
    "  #active = 0;", // 6
    "  ['clock'] = 1;", // 7
    "  [Symbol.toStringTag] = 'Pool';", // 8
    "  #run = () => {", // 9
    "    return 1;", // 10
    "  };", // 11
    "  start() {", // 12
    "    const localTmp = 1;", // 13
    "  }", // 14
    "}", // 15
    "export default class {}", // 16
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(jsCode, "javascript")), [
    {
      id: "1:constant:CONFIG",
      kind: "constant",
      name: "CONFIG",
      lines: [1, 1, 1],
      children: [{ id: "1:field:retries", kind: "field", name: "retries", lines: [1, 1, 1] }],
    },
    { id: "2:constant:MAX_WORKERS", kind: "constant", name: "MAX_WORKERS", lines: [2, 2, 2] },
    { id: "3:constant:firstItem", kind: "constant", name: "firstItem", lines: [3, 3, 3] },
    { id: "3:constant:otherItems", kind: "constant", name: "otherItems", lines: [3, 3, 3] },
    {
      id: "4:class:WorkerPool",
      kind: "class",
      name: "WorkerPool",
      lines: [4, 4, 15],
      children: [
        { id: "5:field:size", kind: "field", name: "size", lines: [5, 5, 5] },
        { id: "6:field:#active", kind: "field", name: "#active", lines: [6, 6, 6] },
        { id: "7:field:clock", kind: "field", name: "clock", lines: [7, 7, 7] },
        { id: "9:property:#run", kind: "property", name: "#run", lines: [9, 9, 11] },
        { id: "12:method:start", kind: "method", name: "start", lines: [12, 12, 14] },
      ],
    },
    { id: "16:class:default", kind: "class", name: "default", lines: [16, 16, 16] },
  ]);
});

void test("Python, Go, Rust, Java, Ruby, C#, Kotlin, Swift, PHP, C, C++, and Markdown outline fixtures", async () => {
  // Python (including leading comments inside body: headerEndLine stays on the ':' line; Enum subclass -> enum + enumMember)
  const py = [
    "MAX_RETRIES = 3",
    "a, b = 1, 2",
    "class Mode(Enum):",
    "    FAST = 1",
    "    SAFE = 2",
    "@dec",
    "class Service:",
    "    timeout = 30",
    "    retries: int = 5",
    "    @staticmethod",
    "    def run(",
    "        x: int,",
    "    ) -> int:",
    "        # comment 1",
    "        # comment 2",
    "        local_var = 10",
    "        def inner():",
    "            return x",
    "        return inner()",
    "",
    "async def top_fn(x):",
    "    # leading comment",
    "    local_in_top = 1",
    "    return x",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(py, "python")), [
    { id: "1:constant:MAX_RETRIES", kind: "constant", name: "MAX_RETRIES", lines: [1, 1, 1] },
    { id: "2:constant:a", kind: "constant", name: "a", lines: [2, 2, 2] },
    { id: "2:constant:b", kind: "constant", name: "b", lines: [2, 2, 2] },
    {
      id: "3:enum:Mode",
      kind: "enum",
      name: "Mode",
      lines: [3, 3, 5],
      children: [
        { id: "4:enumMember:FAST", kind: "enumMember", name: "FAST", lines: [4, 4, 4] },
        { id: "5:enumMember:SAFE", kind: "enumMember", name: "SAFE", lines: [5, 5, 5] },
      ],
    },
    {
      id: "6:class:Service",
      kind: "class",
      name: "Service",
      lines: [6, 7, 19],
      children: [
        { id: "8:field:timeout", kind: "field", name: "timeout", lines: [8, 8, 8] },
        { id: "9:field:retries", kind: "field", name: "retries", lines: [9, 9, 9] },
        {
          id: "10:method:run",
          kind: "method",
          name: "run",
          lines: [10, 13, 19],
          children: [
            { id: "17:function:inner", kind: "function", name: "inner", lines: [17, 17, 18] },
          ],
        },
      ],
    },
    { id: "21:function:top_fn", kind: "function", name: "top_fn", lines: [21, 21, 24] },
  ]);

  // Go (receiver type included in method name; multi-name const a, b = 1, 2)
  const go = [
    "package main",
    "const DefaultPort, FallbackPort = 8080, 8081",
    "var (",
    "  GlobalTimeout = 30",
    ")",
    "type Server struct {",
    "  Port int",
    "}",
    "type Handler interface {",
    "  Serve()",
    "}",
    "type ID string",
    "func NewServer() *Server {",
    "  const localConst = 1",
    "  var localVar = 2",
    "  return nil",
    "}",
    "func (s *Server) Start() error {",
    "  return nil",
    "}",
    "func (c Client) Start() error {",
    "  return nil",
    "}",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(go, "go")), [
    { id: "2:constant:DefaultPort", kind: "constant", name: "DefaultPort", lines: [2, 2, 2] },
    { id: "2:constant:FallbackPort", kind: "constant", name: "FallbackPort", lines: [2, 2, 2] },
    { id: "4:constant:GlobalTimeout", kind: "constant", name: "GlobalTimeout", lines: [4, 4, 4] },
    {
      id: "6:class:Server",
      kind: "class",
      name: "Server",
      lines: [6, 6, 8],
      children: [{ id: "7:field:Port", kind: "field", name: "Port", lines: [7, 7, 7] }],
    },
    { id: "9:interface:Handler", kind: "interface", name: "Handler", lines: [9, 9, 11] },
    { id: "12:type:ID", kind: "type", name: "ID", lines: [12, 12, 12] },
    { id: "13:function:NewServer", kind: "function", name: "NewServer", lines: [13, 13, 17] },
    {
      id: "18:method:(*Server) Start",
      kind: "method",
      name: "(*Server) Start",
      lines: [18, 18, 20],
    },
    {
      id: "21:method:(Client) Start",
      kind: "method",
      name: "(Client) Start",
      lines: [21, 21, 23],
    },
  ]);

  // Blood
  const blood = [
    "namespace app.pool",
    "pub struct Pool {",
    "    size: u64",
    "}",
    "pub enum Mode { Fast, Safe }",
    "pub service Clock {",
    "    fn now() -> u64",
    "}",
    "pub layer FixedClock: Clock {",
    "    let start = 1",
    "    fn now() -> u64 { start }",
    "}",
    "pub fn Pool.grow(",
    "    self: Pool,",
    ") -> u64 {",
    "    let local = 1",
    "    local",
    "}",
    "pub fn app.pool.boot() {}",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(blood, "blood")), [
    {
      id: "2:class:Pool",
      kind: "class",
      name: "Pool",
      lines: [2, 2, 4],
      children: [{ id: "3:field:size", kind: "field", name: "size", lines: [3, 3, 3] }],
    },
    {
      id: "5:enum:Mode",
      kind: "enum",
      name: "Mode",
      lines: [5, 5, 5],
      children: [
        { id: "5:enumMember:Fast", kind: "enumMember", name: "Fast", lines: [5, 5, 5] },
        { id: "5:enumMember:Safe", kind: "enumMember", name: "Safe", lines: [5, 5, 5] },
      ],
    },
    {
      id: "6:interface:Clock",
      kind: "interface",
      name: "Clock",
      lines: [6, 6, 8],
      children: [{ id: "7:method:now", kind: "method", name: "now", lines: [7, 7, 7] }],
    },
    {
      id: "9:class:FixedClock",
      kind: "class",
      name: "FixedClock",
      lines: [9, 9, 12],
      children: [
        { id: "10:field:start", kind: "field", name: "start", lines: [10, 10, 10] },
        { id: "11:method:now", kind: "method", name: "now", lines: [11, 11, 11] },
      ],
    },
    { id: "13:method:(Pool) grow", kind: "method", name: "(Pool) grow", lines: [13, 15, 18] },
    { id: "19:function:(pool) boot", kind: "function", name: "(pool) boot", lines: [19, 19, 19] },
  ]);

  // Rust
  const rs = [
    "pub const MAX_POOL: usize = 8;",
    "pub mod engine {",
    "    pub static COUNTER: usize = 0;",
    "    pub struct Pool { size: usize }",
    "    pub enum Mode { Fast, Safe }",
    "    pub trait Runner {",
    "        fn step(&self);",
    "    }",
    "    impl Pool {",
    "        pub fn new() -> Self { Self { size: 1 } }",
    "    }",
    "    pub fn boot() {",
    "        const LOCAL_LIMIT: usize = 1;",
    "    }",
    "}",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(rs, "rust")), [
    { id: "1:constant:MAX_POOL", kind: "constant", name: "MAX_POOL", lines: [1, 1, 1] },
    {
      id: "2:module:engine",
      kind: "module",
      name: "engine",
      lines: [2, 2, 15],
      children: [
        { id: "3:constant:COUNTER", kind: "constant", name: "COUNTER", lines: [3, 3, 3] },
        {
          id: "4:class:Pool",
          kind: "class",
          name: "Pool",
          lines: [4, 4, 4],
          children: [{ id: "4:field:size", kind: "field", name: "size", lines: [4, 4, 4] }],
        },
        {
          id: "5:enum:Mode",
          kind: "enum",
          name: "Mode",
          lines: [5, 5, 5],
          children: [
            { id: "5:enumMember:Fast", kind: "enumMember", name: "Fast", lines: [5, 5, 5] },
            { id: "5:enumMember:Safe", kind: "enumMember", name: "Safe", lines: [5, 5, 5] },
          ],
        },
        {
          id: "6:interface:Runner",
          kind: "interface",
          name: "Runner",
          lines: [6, 6, 8],
          children: [{ id: "7:method:step", kind: "method", name: "step", lines: [7, 7, 7] }],
        },
        {
          id: "9:class:Pool",
          kind: "class",
          name: "Pool",
          lines: [9, 9, 11],
          children: [{ id: "10:method:new", kind: "method", name: "new", lines: [10, 10, 10] }],
        },
        { id: "12:function:boot", kind: "function", name: "boot", lines: [12, 12, 14] },
      ],
    },
  ]);

  // Java
  const java = [
    "public class App {",
    "  public static final int DEFAULT_PORT = 8080;",
    "  private final int maxRetries = 3;",
    "  public interface Listener { void onEvent(); }",
    "  public enum Kind { A, B }",
    "  public App() {}",
    "  public void start() {",
    "    int localCount = 0;",
    "  }",
    "}",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(java, "java")), [
    {
      id: "1:class:App",
      kind: "class",
      name: "App",
      lines: [1, 1, 10],
      children: [
        {
          id: "2:constant:DEFAULT_PORT",
          kind: "constant",
          name: "DEFAULT_PORT",
          lines: [2, 2, 2],
        },
        { id: "3:field:maxRetries", kind: "field", name: "maxRetries", lines: [3, 3, 3] },
        {
          id: "4:interface:Listener",
          kind: "interface",
          name: "Listener",
          lines: [4, 4, 4],
          children: [{ id: "4:method:onEvent", kind: "method", name: "onEvent", lines: [4, 4, 4] }],
        },
        {
          id: "5:enum:Kind",
          kind: "enum",
          name: "Kind",
          lines: [5, 5, 5],
          children: [
            { id: "5:enumMember:A", kind: "enumMember", name: "A", lines: [5, 5, 5] },
            { id: "5:enumMember:B", kind: "enumMember", name: "B", lines: [5, 5, 5] },
          ],
        },
        { id: "6:method:App", kind: "method", name: "App", lines: [6, 6, 6] },
        { id: "7:method:start", kind: "method", name: "start", lines: [7, 7, 9] },
      ],
    },
  ]);

  // Ruby (including leading comments inside body: headerEndLine stays on 'def' line)
  const rb = [
    "DEFAULT_TIMEOUT = 30",
    "module Purr",
    "  VERSION = '1.0'",
    "  class Client",
    "    MAX_RETRIES = 3",
    "    attr_reader :host, :port",
    "    @@instances = 0",
    "    def fetch(path)",
    "      # comment 1",
    "      # comment 2",
    "      local_var = 1",
    "      path",
    "    end",
    "    def self.open",
    "    end",
    "  end",
    "end",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(rb, "ruby")), [
    {
      id: "1:constant:DEFAULT_TIMEOUT",
      kind: "constant",
      name: "DEFAULT_TIMEOUT",
      lines: [1, 1, 1],
    },
    {
      id: "2:module:Purr",
      kind: "module",
      name: "Purr",
      lines: [2, 2, 17],
      children: [
        { id: "3:constant:VERSION", kind: "constant", name: "VERSION", lines: [3, 3, 3] },
        {
          id: "4:class:Client",
          kind: "class",
          name: "Client",
          lines: [4, 4, 16],
          children: [
            {
              id: "5:constant:MAX_RETRIES",
              kind: "constant",
              name: "MAX_RETRIES",
              lines: [5, 5, 5],
            },
            { id: "6:field:host", kind: "field", name: "host", lines: [6, 6, 6] },
            { id: "6:field:port", kind: "field", name: "port", lines: [6, 6, 6] },
            { id: "7:field:@@instances", kind: "field", name: "@@instances", lines: [7, 7, 7] },
            { id: "8:method:fetch", kind: "method", name: "fetch", lines: [8, 8, 13] },
            { id: "14:method:open", kind: "method", name: "open", lines: [14, 14, 15] },
          ],
        },
      ],
    },
  ]);

  // C#
  const cs = [
    "namespace App.Core {",
    "  public enum Status { Idle, Running }",
    "  public interface IStore { void Save(); }",
    "  public class Repo {",
    "    public const int MaxRetries = 3;",
    "    private readonly int _max = 10;",
    "    public int Count { get; set; }",
    "    public void Load() {",
    "      int local = 1;",
    "    }",
    "  }",
    "}",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(cs, "csharp")), [
    {
      id: "1:namespace:App.Core",
      kind: "namespace",
      name: "App.Core",
      lines: [1, 1, 12],
      children: [
        {
          id: "2:enum:Status",
          kind: "enum",
          name: "Status",
          lines: [2, 2, 2],
          children: [
            { id: "2:enumMember:Idle", kind: "enumMember", name: "Idle", lines: [2, 2, 2] },
            { id: "2:enumMember:Running", kind: "enumMember", name: "Running", lines: [2, 2, 2] },
          ],
        },
        {
          id: "3:interface:IStore",
          kind: "interface",
          name: "IStore",
          lines: [3, 3, 3],
          children: [{ id: "3:method:Save", kind: "method", name: "Save", lines: [3, 3, 3] }],
        },
        {
          id: "4:class:Repo",
          kind: "class",
          name: "Repo",
          lines: [4, 4, 11],
          children: [
            {
              id: "5:constant:MaxRetries",
              kind: "constant",
              name: "MaxRetries",
              lines: [5, 5, 5],
            },
            { id: "6:field:_max", kind: "field", name: "_max", lines: [6, 6, 6] },
            { id: "7:field:Count", kind: "field", name: "Count", lines: [7, 7, 7] },
            { id: "8:method:Load", kind: "method", name: "Load", lines: [8, 8, 10] },
          ],
        },
      ],
    },
  ]);

  // Kotlin
  const kt = [
    "const val DEFAULT_LIMIT = 10",
    "enum class Color { RED, GREEN }",
    "interface Store {",
    "  fun save()",
    "}",
    "class MemoryStore(val capacity: Int, plainParam: Int) {",
    "  private val items = 0",
    "  fun load() {",
    "    val localVal = 1",
    "  }",
    "}",
    "fun helper() {}",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(kt, "kotlin")), [
    {
      id: "1:constant:DEFAULT_LIMIT",
      kind: "constant",
      name: "DEFAULT_LIMIT",
      lines: [1, 1, 1],
    },
    {
      id: "2:enum:Color",
      kind: "enum",
      name: "Color",
      lines: [2, 2, 2],
      children: [
        { id: "2:enumMember:RED", kind: "enumMember", name: "RED", lines: [2, 2, 2] },
        { id: "2:enumMember:GREEN", kind: "enumMember", name: "GREEN", lines: [2, 2, 2] },
      ],
    },
    {
      id: "3:interface:Store",
      kind: "interface",
      name: "Store",
      lines: [3, 3, 5],
      children: [{ id: "4:method:save", kind: "method", name: "save", lines: [4, 4, 4] }],
    },
    {
      id: "6:class:MemoryStore",
      kind: "class",
      name: "MemoryStore",
      lines: [6, 6, 11],
      children: [
        { id: "6:field:capacity", kind: "field", name: "capacity", lines: [6, 6, 6] },
        { id: "7:field:items", kind: "field", name: "items", lines: [7, 7, 7] },
        { id: "8:method:load", kind: "method", name: "load", lines: [8, 8, 10] },
      ],
    },
    { id: "12:function:helper", kind: "function", name: "helper", lines: [12, 12, 12] },
  ]);

  // Swift
  const swift = [
    "let defaultTimeout = 30",
    "protocol Runnable {",
    "  func run()",
    "}",
    "enum Mode { case fast, safe }",
    "class Worker {",
    "  var retries = 3",
    "  init() {",
    "    let localInit = 1",
    "  }",
    "  func step() {}",
    "}",
    "func top() {}",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(swift, "swift")), [
    {
      id: "1:constant:defaultTimeout",
      kind: "constant",
      name: "defaultTimeout",
      lines: [1, 1, 1],
    },
    {
      id: "2:interface:Runnable",
      kind: "interface",
      name: "Runnable",
      lines: [2, 2, 4],
      children: [{ id: "3:method:run", kind: "method", name: "run", lines: [3, 3, 3] }],
    },
    {
      id: "5:enum:Mode",
      kind: "enum",
      name: "Mode",
      lines: [5, 5, 5],
      children: [
        { id: "5:enumMember:fast", kind: "enumMember", name: "fast", lines: [5, 5, 5] },
        { id: "5:enumMember:safe", kind: "enumMember", name: "safe", lines: [5, 5, 5] },
      ],
    },
    {
      id: "6:class:Worker",
      kind: "class",
      name: "Worker",
      lines: [6, 6, 12],
      children: [
        { id: "7:field:retries", kind: "field", name: "retries", lines: [7, 7, 7] },
        { id: "8:method:init", kind: "method", name: "init", lines: [8, 8, 10] },
        { id: "11:method:step", kind: "method", name: "step", lines: [11, 11, 11] },
      ],
    },
    { id: "13:function:top", kind: "function", name: "top", lines: [13, 13, 13] },
  ]);

  // PHP
  const php = [
    "<?php",
    "namespace App;",
    "const APP_VERSION = '1.0';",
    "define('DEFAULT_PORT', 8080);",
    "enum Suit: string { case Hearts = 'H'; }",
    "class Controller {",
    "  public const MAX_ITEMS = 50;",
    "  private int $count = 0;",
    "  public function index() {",
    "    $local = 1;",
    "  }",
    "}",
    "function helper() {}",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(php, "php")), [
    { id: "2:namespace:App", kind: "namespace", name: "App", lines: [2, 2, 2] },
    { id: "3:constant:APP_VERSION", kind: "constant", name: "APP_VERSION", lines: [3, 3, 3] },
    { id: "4:constant:DEFAULT_PORT", kind: "constant", name: "DEFAULT_PORT", lines: [4, 4, 4] },
    {
      id: "5:enum:Suit",
      kind: "enum",
      name: "Suit",
      lines: [5, 5, 5],
      children: [
        { id: "5:enumMember:Hearts", kind: "enumMember", name: "Hearts", lines: [5, 5, 5] },
      ],
    },
    {
      id: "6:class:Controller",
      kind: "class",
      name: "Controller",
      lines: [6, 6, 12],
      children: [
        { id: "7:constant:MAX_ITEMS", kind: "constant", name: "MAX_ITEMS", lines: [7, 7, 7] },
        { id: "8:field:count", kind: "field", name: "count", lines: [8, 8, 8] },
        { id: "9:method:index", kind: "method", name: "index", lines: [9, 9, 11] },
      ],
    },
    { id: "13:function:helper", kind: "function", name: "helper", lines: [13, 13, 13] },
  ]);

  // C & C++
  const cCode = [
    "#define MAX_BUF 256",
    "typedef unsigned long ulong_t;",
    "enum Color { COLOR_RED, COLOR_GREEN = 2 };",
    "struct Point { int x; char *label; };",
    "static int file_counter = 0;",
    "int proto_only(int a);",
    "int compute(int a) {",
    "  int local_var = 1;",
    "  return a;",
    "}",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(cCode, "c")), [
    { id: "1:constant:MAX_BUF", kind: "constant", name: "MAX_BUF", lines: [1, 1, 1] },
    { id: "2:type:ulong_t", kind: "type", name: "ulong_t", lines: [2, 2, 2] },
    {
      id: "3:enum:Color",
      kind: "enum",
      name: "Color",
      lines: [3, 3, 3],
      children: [
        { id: "3:enumMember:COLOR_RED", kind: "enumMember", name: "COLOR_RED", lines: [3, 3, 3] },
        {
          id: "3:enumMember:COLOR_GREEN",
          kind: "enumMember",
          name: "COLOR_GREEN",
          lines: [3, 3, 3],
        },
      ],
    },
    {
      id: "4:class:Point",
      kind: "class",
      name: "Point",
      lines: [4, 4, 4],
      children: [
        { id: "4:field:x", kind: "field", name: "x", lines: [4, 4, 4] },
        { id: "4:field:label", kind: "field", name: "label", lines: [4, 4, 4] },
      ],
    },
    { id: "5:constant:file_counter", kind: "constant", name: "file_counter", lines: [5, 5, 5] },
    { id: "7:function:compute", kind: "function", name: "compute", lines: [7, 7, 10] },
  ]);

  const cppCode = [
    "#define API_VER 2",
    "namespace engine {",
    "  constexpr int kMaxThreads = 8;",
    "  enum class Mode { Fast, Safe = 1 };",
    "  class Box {",
    "  public:",
    "    int width = 0;",
    "    void open() {",
    "      int local = 1;",
    "    }",
    "  };",
    "  void Box::close() {}",
    "}",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(cppCode, "cpp")), [
    { id: "1:constant:API_VER", kind: "constant", name: "API_VER", lines: [1, 1, 1] },
    {
      id: "2:namespace:engine",
      kind: "namespace",
      name: "engine",
      lines: [2, 2, 13],
      children: [
        {
          id: "3:constant:kMaxThreads",
          kind: "constant",
          name: "kMaxThreads",
          lines: [3, 3, 3],
        },
        {
          id: "4:enum:Mode",
          kind: "enum",
          name: "Mode",
          lines: [4, 4, 4],
          children: [
            { id: "4:enumMember:Fast", kind: "enumMember", name: "Fast", lines: [4, 4, 4] },
            { id: "4:enumMember:Safe", kind: "enumMember", name: "Safe", lines: [4, 4, 4] },
          ],
        },
        {
          id: "5:class:Box",
          kind: "class",
          name: "Box",
          lines: [5, 5, 11],
          children: [
            { id: "7:field:width", kind: "field", name: "width", lines: [7, 7, 7] },
            { id: "8:method:open", kind: "method", name: "open", lines: [8, 8, 10] },
          ],
        },
        { id: "12:function:Box::close", kind: "function", name: "Box::close", lines: [12, 12, 12] },
      ],
    },
  ]);

  // Markdown
  const md = [
    "# Overview",
    "",
    "Intro text.",
    "",
    "## Installation",
    "",
    "Step 1.",
    "",
    "## Usage",
    "",
    "Run it.",
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(md, "markdown")), [
    {
      id: "1:heading:Overview",
      kind: "heading",
      name: "Overview",
      lines: [1, 1, 11],
      children: [
        {
          id: "5:heading:Installation",
          kind: "heading",
          name: "Installation",
          lines: [5, 5, 8],
        },
        {
          id: "9:heading:Usage",
          kind: "heading",
          name: "Usage",
          lines: [9, 9, 11],
        },
      ],
    },
  ]);

  // Unsupported languages return null
  assert.equal(await engine.extractOutline("plain text", "plaintext"), null);
  assert.equal(await engine.extractOutline("plain text", null), null);
});

void test("data, markup, config, and script language outlines (JSON, YAML, TOML, INI, CSS, SCSS, GraphQL, SQL, Makefile, Dockerfile, HTML, XML, Bash), depth-4 cap, array rule, and lockfile skips", async () => {
  // Every shipped grammar id has an outline query
  for (const id of GRAMMAR_IDS) {
    assert.ok(outlineQueryForGrammar(id), `expected outline query for grammar ${id}`);
  }

  // Known lockfiles and generated files get no outline via highlightSides.outline (backed by isGeneratedFile in src/generated.ts)
  const scope = createDisposerScope();
  try {
    let serviceOutlineCalls = 0;
    const sides = createHighlightSides(
      {
        highlight: async () => [],
        outline: async (blob, language) => {
          serviceOutlineCalls++;
          return { blob, language, symbols: [] };
        },
      },
      {
        blobsAt: async (_rev, paths) => Object.fromEntries(paths.map((p, i) => [p, `oid-${i}`])),
        blobContents: () => Promise.resolve(new Map()),
        blobContent: async () => "{}",
        generatedAttrs: async () => ({}),
        resolveRev: async (rev) => rev,
      },
      { scope },
    );
    const lockPaths = [
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lock",
      "Cargo.lock",
      "Gemfile.lock",
      "composer.lock",
      "poetry.lock",
      "go.sum",
      "dist/bundle.min.js",
    ];
    for (const lockPath of lockPaths) {
      assert.equal(
        isGeneratedFile(lockPath, undefined),
        true,
        `expected ${lockPath} to be generated`,
      );
    }
    const lockOutlines = await sides.outline(
      "/repo",
      lockPaths.map((path) => ({ rev: "head", path })),
    );
    assert.deepEqual(
      lockOutlines,
      lockPaths.map(() => null),
    );
    assert.equal(serviceOutlineCalls, 0, "lockfiles must never dispatch outline extraction");

    const normalOutlines = await sides.outline("/repo", [
      { rev: "head", path: "package.json" },
      { rev: "head", path: ".github/workflows/ci.yml" },
      { rev: "head", path: "pyproject.toml" },
    ]);
    assert.equal(
      normalOutlines.every((o) => o !== null),
      true,
    );
    assert.equal(serviceOutlineCalls, 3);
  } finally {
    scope.dispose();
  }

  // 1. JSON (package.json + depth-4 cap + array-of-objects rule)
  const pkgJson = [
    "{", // 1
    '  "name": "purr",', // 2
    '  "scripts": {', // 3
    '    "build": "tsc",', // 4
    '    "test": "bun run test"', // 5
    "  },", // 6
    '  "workspaces": [', // 7
    '    { "pkg": "ignored-array-item" }', // 8
    "  ],", // 9
    '  "d1": {', // 10
    '    "d2": {', // 11
    '      "d3": {', // 12
    '        "d4": {', // 13
    '          "d5Ignored": true', // 14
    "        }", // 15
    "      }", // 16
    "    }", // 17
    "  }", // 18
    "}", // 19
  ].join("\n");
  const jsonOutline = await engine.extractOutline(pkgJson, "json");
  assert.deepEqual(shape(jsonOutline), [
    { id: "2:key:name", kind: "key", name: "name", lines: [2, 2, 2] },
    {
      id: "3:key:scripts",
      kind: "key",
      name: "scripts",
      lines: [3, 3, 6],
      children: [
        { id: "4:key:build", kind: "key", name: "build", lines: [4, 4, 4] },
        { id: "5:key:test", kind: "key", name: "test", lines: [5, 5, 5] },
      ],
    },
    { id: "7:key:workspaces", kind: "key", name: "workspaces", lines: [7, 7, 9] },
    {
      id: "10:key:d1",
      kind: "key",
      name: "d1",
      lines: [10, 10, 18],
      children: [
        {
          id: "11:key:d2",
          kind: "key",
          name: "d2",
          lines: [11, 11, 17],
          children: [
            {
              id: "12:key:d3",
              kind: "key",
              name: "d3",
              lines: [12, 12, 16],
              children: [{ id: "13:key:d4", kind: "key", name: "d4", lines: [13, 13, 15] }],
            },
          ],
        },
      ],
    },
  ]);

  // Label test for package.json script change -> scripts › build
  assert.deepEqual(
    hunkLabel(jsonOutline, jsonOutline, [
      { type: "del", oldNumber: 4, newNumber: null },
      { type: "add", oldNumber: null, newNumber: 4 },
    ]),
    [
      [
        { kind: "key", name: "scripts", side: "RIGHT", startLine: 3 },
        { kind: "key", name: "build", side: "RIGHT", startLine: 4 },
      ],
    ],
  );

  // 2. YAML (GitHub Actions workflow + array rule + depth-4 cap)
  const workflowYaml = [
    "name: CI", // 1
    "on:", // 2
    "  push:", // 3
    "    branches: [main]", // 4
    "jobs:", // 5
    "  test:", // 6
    "    runs-on: ubuntu-latest", // 7
    "    steps:", // 8
    "      - name: Checkout", // 9
    "        uses: actions/checkout@v4", // 10
    "    l3:", // 11
    "      l4:", // 12
    "        l5Ignored: true", // 13
  ].join("\n");
  const yamlOutline = await engine.extractOutline(workflowYaml, "yaml");
  assert.deepEqual(shape(yamlOutline), [
    { id: "1:key:name", kind: "key", name: "name", lines: [1, 1, 1] },
    {
      id: "2:key:on",
      kind: "key",
      name: "on",
      lines: [2, 2, 4],
      children: [
        {
          id: "3:key:push",
          kind: "key",
          name: "push",
          lines: [3, 3, 4],
          children: [{ id: "4:key:branches", kind: "key", name: "branches", lines: [4, 4, 4] }],
        },
      ],
    },
    {
      id: "5:key:jobs",
      kind: "key",
      name: "jobs",
      lines: [5, 5, 13],
      children: [
        {
          id: "6:key:test",
          kind: "key",
          name: "test",
          lines: [6, 6, 13],
          children: [
            { id: "7:key:runs-on", kind: "key", name: "runs-on", lines: [7, 7, 7] },
            { id: "8:key:steps", kind: "key", name: "steps", lines: [8, 8, 10] },
            {
              id: "11:key:l3",
              kind: "key",
              name: "l3",
              lines: [11, 11, 13],
              children: [{ id: "12:key:l4", kind: "key", name: "l4", lines: [12, 12, 13] }],
            },
          ],
        },
      ],
    },
  ]);

  // Label test for nested YAML step change -> jobs › test › steps
  assert.deepEqual(
    hunkLabel(yamlOutline, yamlOutline, [
      { type: "del", oldNumber: 10, newNumber: null },
      { type: "add", oldNumber: null, newNumber: 10 },
    ]),
    [
      [
        { kind: "key", name: "jobs", side: "RIGHT", startLine: 5 },
        { kind: "key", name: "test", side: "RIGHT", startLine: 6 },
        { kind: "key", name: "steps", side: "RIGHT", startLine: 8 },
      ],
    ],
  );

  // 3. TOML (pyproject.toml: [[bin]] array-of-tables does not traverse nested keys or inline tables)
  const tomlCode = [
    'title = "Purr"', // 1
    "[project]", // 2
    'name = "purr"', // 3
    'version = "0.1.0"', // 4
    'authors = [{ name = "ignored" }]', // 5
    "[[bin]]", // 6
    'name = "purr-cli"', // 7
    'meta = { path = "bin/purr.ts" }', // 8
    "[[bin]]", // 9
    'name = "purr-daemon"', // 10
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(tomlCode, "toml")), [
    { id: "1:key:title", kind: "key", name: "title", lines: [1, 1, 1] },
    {
      id: "2:section:project",
      kind: "section",
      name: "project",
      lines: [2, 2, 5],
      children: [
        { id: "3:key:name", kind: "key", name: "name", lines: [3, 3, 3] },
        { id: "4:key:version", kind: "key", name: "version", lines: [4, 4, 4] },
        { id: "5:key:authors", kind: "key", name: "authors", lines: [5, 5, 5] },
      ],
    },
  ]);

  // 4. INI
  const iniCode = [
    "global_key = 1", // 1
    "[core]", // 2
    "repositoryformatversion = 0", // 3
    "bare = false", // 4
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(iniCode, "ini")), [
    { id: "1:key:global_key", kind: "key", name: "global_key", lines: [1, 1, 1] },
    {
      id: "2:section:core",
      kind: "section",
      name: "core",
      lines: [2, 2, 4],
      children: [
        {
          id: "3:key:repositoryformatversion",
          kind: "key",
          name: "repositoryformatversion",
          lines: [3, 3, 3],
        },
        { id: "4:key:bare", kind: "key", name: "bare", lines: [4, 4, 4] },
      ],
    },
  ]);

  // 5. CSS & SCSS
  const cssCode = [
    ".button:hover {", // 1
    "  color: red;", // 2
    "}", // 3
    "@media (max-width: 600px) {", // 4
    "  .button {", // 5
    "    padding: 4px;", // 6
    "  }", // 7
    "}", // 8
    "@supports (display: grid) {", // 9
    "  .grid { display: grid; }", // 10
    "}", // 11
    "@keyframes fade-in {", // 12
    "  from { opacity: 0; }", // 13
    "}", // 14
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(cssCode, "css")), [
    { id: "1:selector:.button:hover", kind: "selector", name: ".button:hover", lines: [1, 1, 3] },
    {
      id: "4:section:@media (max-width: 600px)",
      kind: "section",
      name: "@media (max-width: 600px)",
      lines: [4, 4, 8],
      children: [{ id: "5:selector:.button", kind: "selector", name: ".button", lines: [5, 5, 7] }],
    },
    {
      id: "9:section:@supports (display: grid)",
      kind: "section",
      name: "@supports (display: grid)",
      lines: [9, 9, 11],
      children: [{ id: "10:selector:.grid", kind: "selector", name: ".grid", lines: [10, 10, 10] }],
    },
    {
      id: "12:section:@keyframes fade-in",
      kind: "section",
      name: "@keyframes fade-in",
      lines: [12, 12, 14],
    },
  ]);

  const scssCode = [
    "$primary: #333;", // 1
    "@mixin flex-center($gap: 8px) {", // 2
    "  display: flex;", // 3
    "}", // 4
    "@function scale($n) {", // 5
    "  @return $n * 2;", // 6
    "}", // 7
    ".card {", // 8
    "  color: $primary;", // 9
    "  &:hover {", // 10
    "    opacity: 0.9;", // 11
    "  }", // 12
    "}", // 13
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(scssCode, "scss")), [
    { id: "1:constant:$primary", kind: "constant", name: "$primary", lines: [1, 1, 1] },
    {
      id: "2:function:flex-center",
      kind: "function",
      name: "flex-center",
      lines: [2, 2, 4],
    },
    { id: "5:function:scale", kind: "function", name: "scale", lines: [5, 5, 7] },
    {
      id: "8:selector:.card",
      kind: "selector",
      name: ".card",
      lines: [8, 8, 13],
      children: [
        { id: "10:selector:&:hover", kind: "selector", name: "&:hover", lines: [10, 10, 12] },
      ],
    },
  ]);

  // 6. GraphQL
  const gqlCode = [
    "type PullRequest {", // 1
    "  id: ID!", // 2
    "  number: Int!", // 3
    "}", // 4
    "interface Node {", // 5
    "  id: ID!", // 6
    "}", // 7
    "enum MergeStateStatus {", // 8
    "  CLEAN", // 9
    "  BLOCKED", // 10
    "}", // 11
    "input ReviewInput {", // 12
    "  body: String", // 13
    "}", // 14
    "query GetPr($number: Int!) {", // 15
    "  pullRequest(number: $number) { id }", // 16
    "}", // 17
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(gqlCode, "graphql")), [
    {
      id: "1:type:PullRequest",
      kind: "type",
      name: "PullRequest",
      lines: [1, 1, 4],
      children: [
        { id: "2:field:id", kind: "field", name: "id", lines: [2, 2, 2] },
        { id: "3:field:number", kind: "field", name: "number", lines: [3, 3, 3] },
      ],
    },
    {
      id: "5:interface:Node",
      kind: "interface",
      name: "Node",
      lines: [5, 5, 7],
      children: [{ id: "6:field:id", kind: "field", name: "id", lines: [6, 6, 6] }],
    },
    {
      id: "8:enum:MergeStateStatus",
      kind: "enum",
      name: "MergeStateStatus",
      lines: [8, 8, 11],
      children: [
        { id: "9:enumMember:CLEAN", kind: "enumMember", name: "CLEAN", lines: [9, 9, 9] },
        { id: "10:enumMember:BLOCKED", kind: "enumMember", name: "BLOCKED", lines: [10, 10, 10] },
      ],
    },
    {
      id: "12:type:ReviewInput",
      kind: "type",
      name: "ReviewInput",
      lines: [12, 12, 14],
      children: [{ id: "13:field:body", kind: "field", name: "body", lines: [13, 13, 13] }],
    },
    { id: "15:function:GetPr", kind: "function", name: "GetPr", lines: [15, 15, 17] },
  ]);

  // 7. SQL
  const sqlCode = [
    "CREATE TABLE users (", // 1
    "  id BIGINT PRIMARY KEY,", // 2
    "  email TEXT NOT NULL", // 3
    ");", // 4
    "CREATE VIEW active_users AS SELECT * FROM users;", // 5
    "CREATE INDEX idx_users_email ON users (email);", // 6
    "CREATE FUNCTION get_user(uid BIGINT) RETURNS TEXT AS $$ SELECT email FROM users; $$ LANGUAGE sql;", // 7
    "CREATE PROCEDURE sync_users() LANGUAGE sql AS $$ SELECT 1; $$;", // 8
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(sqlCode, "sql")), [
    {
      id: "1:type:users",
      kind: "type",
      name: "users",
      lines: [1, 1, 4],
      children: [
        { id: "2:field:id", kind: "field", name: "id", lines: [2, 2, 2] },
        { id: "3:field:email", kind: "field", name: "email", lines: [3, 3, 3] },
      ],
    },
    { id: "5:type:active_users", kind: "type", name: "active_users", lines: [5, 5, 5] },
    {
      id: "6:constant:idx_users_email",
      kind: "constant",
      name: "idx_users_email",
      lines: [6, 6, 6],
    },
    { id: "7:function:get_user", kind: "function", name: "get_user", lines: [7, 7, 7] },
    { id: "8:function:sync_users", kind: "function", name: "sync_users", lines: [8, 8, 8] },
  ]);

  // 8. Makefile
  const makeCode = [
    "CC = gcc", // 1
    "build: src/main.c", // 2
    "\t$(CC) -o app src/main.c", // 3
    "test: build", // 4
    "\t./app", // 5
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(makeCode, "makefile")), [
    { id: "1:constant:CC", kind: "constant", name: "CC", lines: [1, 1, 1] },
    { id: "2:target:build", kind: "target", name: "build", lines: [2, 2, 3] },
    { id: "4:target:test", kind: "target", name: "test", lines: [4, 4, 5] },
  ]);

  // 9. Dockerfile (multi-stage build)
  const dockerfileCode = [
    "ARG NODE_VERSION=20", // 1
    "FROM node:20-alpine AS builder", // 2
    "WORKDIR /app", // 3
    "RUN npm ci", // 4
    "FROM node:20-slim AS runner", // 5
    "COPY --from=builder /app /app", // 6
    'CMD ["node", "index.js"]', // 7
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(dockerfileCode, "dockerfile")), [
    { id: "1:constant:NODE_VERSION", kind: "constant", name: "NODE_VERSION", lines: [1, 1, 1] },
    { id: "2:stage:builder", kind: "stage", name: "builder", lines: [2, 2, 4] },
    { id: "5:stage:runner", kind: "stage", name: "runner", lines: [5, 5, 7] },
  ]);

  // 10. HTML & XML (elements with id only)
  const htmlCode = [
    "<!DOCTYPE html>", // 1
    "<html>", // 2
    "  <body>", // 3
    '    <header id="site-header">', // 4
    '      <nav id="main-nav">', // 5
    '        <a href="/">Home</a>', // 6
    "      </nav>", // 7
    "    </header>", // 8
    '    <div class="plain">Body</div>', // 9
    '    <input id="search-input" />', // 10
    "  </body>", // 11
    "</html>", // 12
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(htmlCode, "html")), [
    {
      id: "4:element:site-header",
      kind: "element",
      name: "site-header",
      lines: [4, 4, 8],
      children: [
        {
          id: "5:element:main-nav",
          kind: "element",
          name: "main-nav",
          lines: [5, 5, 7],
        },
      ],
    },
    { id: "10:element:search-input", kind: "element", name: "search-input", lines: [10, 10, 10] },
  ]);

  const xmlCode = [
    '<?xml version="1.0"?>', // 1
    '<project id="root-project">', // 2
    '  <target id="compile-step" name="compile" />', // 3
    '  <property name="plain" />', // 4
    "</project>", // 5
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(xmlCode, "xml")), [
    {
      id: "2:element:root-project",
      kind: "element",
      name: "root-project",
      lines: [2, 2, 5],
      children: [
        { id: "3:element:compile-step", kind: "element", name: "compile-step", lines: [3, 3, 3] },
      ],
    },
  ]);

  // 11. Bash
  const bashCode = [
    "DEFAULT_PORT=8080", // 1
    'export API_URL="https://example.com"', // 2
    "build_app() {", // 3
    '  local build_dir="dist"', // 4
    '  echo "$build_dir"', // 5
    "}", // 6
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(bashCode, "bash")), [
    { id: "1:constant:DEFAULT_PORT", kind: "constant", name: "DEFAULT_PORT", lines: [1, 1, 1] },
    { id: "2:constant:API_URL", kind: "constant", name: "API_URL", lines: [2, 2, 2] },
    { id: "3:function:build_app", kind: "function", name: "build_app", lines: [3, 3, 6] },
  ]);
});

void test("extracted outlines paired with hunkLabel: one-line enum, compact constructor, multiline enum, field initializer, and multiline destructured default", async () => {
  const oldCode = [
    "enum Status { Active = 1, Disabled = 2 }", // 1
    "enum MultilineStatus {", // 2
    "  Active = 1,", // 3
    "  Disabled = 2,", // 4
    "}", // 5
    "class JobScheduler {", // 6
    "  busyPrs = new Set<string>([", // 7
    '    "a",', // 8
    "  ]);", // 9
    "  constructor(private readonly options: Options) { this.ready = false; }", // 10
    "}", // 11
    "export const {", // 12
    "  cfg = {", // 13
    "    retries: 2,", // 14
    "  },", // 15
    "} = input;", // 16
  ].join("\n");

  const newCode = [
    "enum Status { Active = 1, Disabled = 3 }", // 1
    "enum MultilineStatus {", // 2
    "  Active = 1,", // 3
    "  Disabled = 3,", // 4
    "}", // 5
    "class JobScheduler {", // 6
    "  busyPrs = new Set<string>([", // 7
    '    "b",', // 8
    "  ]);", // 9
    "  constructor(private readonly options: Options) { this.ready = true; }", // 10
    "}", // 11
    "export const {", // 12
    "  cfg = {", // 13
    "    retries: 5,", // 14
    "  },", // 15
    "} = input;", // 16
  ].join("\n");

  const oldSyms = await engine.extractOutline(oldCode, "typescript");
  const newSyms = await engine.extractOutline(newCode, "typescript");

  // 1. One-line enum change where only Disabled changed -> Status (not Status › Active)
  assert.deepEqual(
    hunkLabel(oldSyms, newSyms, [
      { type: "del", oldNumber: 1, newNumber: null },
      { type: "add", oldNumber: null, newNumber: 1 },
    ]),
    [[{ kind: "enum", name: "Status", side: "RIGHT", startLine: 1 }]],
  );

  // 2. Compact one-line constructor body change -> JobScheduler › constructor (not options)
  assert.deepEqual(
    hunkLabel(oldSyms, newSyms, [
      { type: "del", oldNumber: 10, newNumber: null },
      { type: "add", oldNumber: null, newNumber: 10 },
    ]),
    [
      [
        { kind: "class", name: "JobScheduler", side: "RIGHT", startLine: 6 },
        { kind: "method", name: "constructor", side: "RIGHT", startLine: 10 },
      ],
    ],
  );

  // 3. Multiline enum where only Disabled changed -> MultilineStatus › Disabled
  assert.deepEqual(
    hunkLabel(oldSyms, newSyms, [
      { type: "del", oldNumber: 4, newNumber: null },
      { type: "add", oldNumber: null, newNumber: 4 },
    ]),
    [
      [
        { kind: "enum", name: "MultilineStatus", side: "RIGHT", startLine: 2 },
        { kind: "enumMember", name: "Disabled", side: "RIGHT", startLine: 4 },
      ],
    ],
  );

  // 4. Field initializer on its own line -> JobScheduler › busyPrs
  assert.deepEqual(
    hunkLabel(oldSyms, newSyms, [
      { type: "del", oldNumber: 8, newNumber: null },
      { type: "add", oldNumber: null, newNumber: 8 },
    ]),
    [
      [
        { kind: "class", name: "JobScheduler", side: "RIGHT", startLine: 6 },
        { kind: "field", name: "busyPrs", side: "RIGHT", startLine: 7 },
      ],
    ],
  );

  // 5. Multiline destructured binding default initializer -> cfg
  assert.deepEqual(
    hunkLabel(oldSyms, newSyms, [
      { type: "del", oldNumber: 14, newNumber: null },
      { type: "add", oldNumber: null, newNumber: 14 },
    ]),
    [[{ kind: "constant", name: "cfg", side: "RIGHT", startLine: 13 }]],
  );
});

void test("outline extraction caps nesting depth at 8 levels and total symbols at 5,000 (§1.2)", async () => {
  // 10 nested functions -> only outer 8 kept
  const open = Array.from({ length: 10 }, (_, i) => `function f${i + 1}() {`).join("\n");
  const close = Array.from({ length: 10 }, () => "}").join("\n");
  const nested = await engine.extractOutline(`${open}\n${close}\n`, "typescript");
  assert.ok(nested);
  let depth = 0;
  let cur: ServerOutlineSymbol | undefined = nested[0];
  while (cur) {
    depth++;
    cur = cur.children[0];
  }
  assert.equal(depth, 8);

  // 5,010 top-level functions -> capped at 5,000 symbols
  const manyFns = Array.from({ length: 5_010 }, (_, i) => `function f${i + 1}() {}`).join("\n");
  const capped = await engine.extractOutline(`${manyFns}\n`, "typescript");
  assert.ok(capped);
  assert.equal(capped.length, 5_000);
  assert.equal(capped[0]?.name, "f1");
  assert.equal(capped[4_999]?.name, "f5000");
});

void test("regression suite: one-pass Dockerfile stages, HTML void element spans, Ruby class locals, GraphQL extensions, C/C++ nested declarators, TOML [[array]] exclusion, and CSS next-line brace headerEndLine", async () => {
  // 1. Dockerfile extraction is linear across 1,500 stages
  const manyStages = Array.from(
    { length: 1_500 },
    (_, i) => `FROM alpine:3.19 AS stage_${i}\nRUN echo ${i}`,
  ).join("\n");
  const t0 = performance.now();
  const stageSymbols = await engine.extractOutline(`${manyStages}\n`, "dockerfile");
  const dockerfileElapsedMs = performance.now() - t0;
  assert.ok(stageSymbols);
  assert.equal(stageSymbols.length, 1_500);
  assert.deepEqual(stageSymbols[0], {
    id: "1:stage:stage_0",
    kind: "stage",
    name: "stage_0",
    startLine: 1,
    headerEndLine: 1,
    endLine: 2,
    standalone: true,
    moduleScope: true,
    children: [],
  });
  assert.deepEqual(stageSymbols[1_499], {
    id: "2999:stage:stage_1499",
    kind: "stage",
    name: "stage_1499",
    startLine: 2_999,
    headerEndLine: 2_999,
    endLine: 3_000,
    standalone: true,
    moduleScope: true,
    children: [],
  });
  assert.ok(
    dockerfileElapsedMs < 250,
    `expected 1,500 Dockerfile stages in < 250 ms, took ${dockerfileElapsedMs.toFixed(2)} ms`,
  );

  // 2. HTML void element <input id="search"> does not claim the next line
  const htmlVoid = [
    '<div id="app">', // 1
    '  <input id="search">', // 2
    '  <div class="plain">Results</div>', // 3
    "</div>", // 4
  ].join("\n");
  const htmlVoidOutline = await engine.extractOutline(htmlVoid, "html");
  assert.deepEqual(shape(htmlVoidOutline), [
    {
      id: "1:element:app",
      kind: "element",
      name: "app",
      lines: [1, 1, 4],
      children: [{ id: "2:element:search", kind: "element", name: "search", lines: [2, 2, 2] }],
    },
  ]);
  assert.deepEqual(
    hunkLabel(htmlVoidOutline, htmlVoidOutline, [
      { type: "del", oldNumber: 3, newNumber: null },
      { type: "add", oldNumber: null, newNumber: 3 },
    ]),
    [[{ kind: "element", name: "app", side: "RIGHT", startLine: 1 }]],
  );

  // 3. Ruby class-level local assignment `schema = {...}` is not emitted as a field
  const rbClassLocal = [
    "class Client", // 1
    "  schema = { a: 1 }", // 2
    "  attr_reader :host", // 3
    "  @@instances = 0", // 4
    "end", // 5
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(rbClassLocal, "ruby")), [
    {
      id: "1:class:Client",
      kind: "class",
      name: "Client",
      lines: [1, 1, 5],
      children: [
        { id: "3:field:host", kind: "field", name: "host", lines: [3, 3, 3] },
        { id: "4:field:@@instances", kind: "field", name: "@@instances", lines: [4, 4, 4] },
      ],
    },
  ]);

  // 4. GraphQL type/interface/enum/input extensions keep their container
  const gqlExt = [
    "extend type User {", // 1
    "  name: String", // 2
    "}", // 3
    "extend type Post {", // 4
    "  name: String", // 5
    "}", // 6
    "extend interface Node {", // 7
    "  createdAt: String", // 8
    "}", // 9
    "extend enum Role {", // 10
    "  ADMIN", // 11
    "}", // 12
    "extend input UserInput {", // 13
    "  email: String", // 14
    "}", // 15
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(gqlExt, "graphql")), [
    {
      id: "1:type:User",
      kind: "type",
      name: "User",
      lines: [1, 1, 3],
      children: [{ id: "2:field:name", kind: "field", name: "name", lines: [2, 2, 2] }],
    },
    {
      id: "4:type:Post",
      kind: "type",
      name: "Post",
      lines: [4, 4, 6],
      children: [{ id: "5:field:name", kind: "field", name: "name", lines: [5, 5, 5] }],
    },
    {
      id: "7:interface:Node",
      kind: "interface",
      name: "Node",
      lines: [7, 7, 9],
      children: [{ id: "8:field:createdAt", kind: "field", name: "createdAt", lines: [8, 8, 8] }],
    },
    {
      id: "10:enum:Role",
      kind: "enum",
      name: "Role",
      lines: [10, 10, 12],
      children: [
        { id: "11:enumMember:ADMIN", kind: "enumMember", name: "ADMIN", lines: [11, 11, 11] },
      ],
    },
    {
      id: "13:type:UserInput",
      kind: "type",
      name: "UserInput",
      lines: [13, 13, 15],
      children: [{ id: "14:field:email", kind: "field", name: "email", lines: [14, 14, 14] }],
    },
  ]);

  // 5. C/C++ nested declarator chains (char **tags, void (*on_event)(int count), char buf[4][8], excluding parameter names and prototypes)
  const cNested = [
    "struct Handler {", // 1
    "  char **tags;", // 2
    "  void (*on_event)(int count, const char *label);", // 3
    "  int matrix[4][8];", // 4
    "};", // 5
    "static char **global_tags;", // 6
    "void (*global_hook)(int code);", // 7
    "int proto_fn(int ignored_param);", // 8
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(cNested, "c")), [
    {
      id: "1:class:Handler",
      kind: "class",
      name: "Handler",
      lines: [1, 1, 5],
      children: [
        { id: "2:field:tags", kind: "field", name: "tags", lines: [2, 2, 2] },
        { id: "3:field:on_event", kind: "field", name: "on_event", lines: [3, 3, 3] },
        { id: "4:field:matrix", kind: "field", name: "matrix", lines: [4, 4, 4] },
      ],
    },
    { id: "6:constant:global_tags", kind: "constant", name: "global_tags", lines: [6, 6, 6] },
    { id: "7:constant:global_hook", kind: "constant", name: "global_hook", lines: [7, 7, 7] },
  ]);

  const cppNested = [
    "class Widget {", // 1
    "public:", // 2
    "  char **tags;", // 3
    "  void (*on_event)(int count);", // 4
    "  void proto_only(int param);", // 5
    "};", // 6
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(cppNested, "cpp")), [
    {
      id: "1:class:Widget",
      kind: "class",
      name: "Widget",
      lines: [1, 1, 6],
      children: [
        { id: "3:field:tags", kind: "field", name: "tags", lines: [3, 3, 3] },
        { id: "4:field:on_event", kind: "field", name: "on_event", lines: [4, 4, 4] },
      ],
    },
  ]);

  // 6. CSS/SCSS headerEndLine when `{` starts on the next line
  const cssNextLineBrace = [
    ".button,", // 1
    ".link", // 2
    "{", // 3
    "  color: red;", // 4
    "}", // 5
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(cssNextLineBrace, "css")), [
    { id: "1:selector:.button, .link", kind: "selector", name: ".button, .link", lines: [1, 3, 5] },
  ]);
});

void test("broken outline .scm query yields a null outline while highlighting succeeds", async () => {
  const brokenEngine = createEngine({
    grammarsDir: testGrammarsDir(),
    outlineQueries: {
      typescript: "(nonexistent_syntax_node_xyz @name) @definition.function",
    },
  });

  const lines = await brokenEngine.highlightLines("export const x = 42;\n", "typescript");
  assert.ok(Array.isArray(lines));
  assert.match(lines[0] ?? "", /hl-keyword/);

  let linesFromCombined: string[] | null = null;
  const outline = await brokenEngine.highlightAndOutline(
    "export function f() {}\n",
    "typescript",
    (l) => {
      linesFromCombined = l;
    },
  );
  assert.ok(Array.isArray(linesFromCombined));
  assert.equal(outline, null);
  assert.equal(await brokenEngine.extractOutline("export function f() {}\n", "typescript"), null);
});

void test("TS/TSX/JS imports, exports, and object-literal keys (regex braces, escaped/computed keys, nested objects, spread, call initializer) on BlobOutline", async (t) => {
  const code = [
    'import DefaultClient, { run as runClient, type ClientOpts, type Fetcher as LocalFetcher } from "./client";', // 1
    'import type DefaultType from "./default-type";', // 2
    'import * as utils from "./utils";', // 3
    'import type * as typeUtils from "./type-utils";', // 4
    // CommonJS require(...) is NOT captured in ESM module queries (§3.4)
    'import cjsMod = require("./cjs-mod");', // 5
    'const reqDefault = require("./req-default");', // 6
    'const { alpha, beta: localBeta, gamma = 1 } = require("./req-destructured");', // 7
    'const reqSub = require("./req-sub").member;', // 8
    "", // 9
    "const unexportedLocal = 123;", // 10
    "", // 11
    "export const CONFIG = {", // 12
    "  pattern: /^\\{[a-z]{2,4}\\}$/,", // 13
    "  afterRegex: 42,", // 14
    '  "timeout": 5000,', // 15
    '  "\\u0074imeout2": 6000,', // 16
    '  "escaped\\nkey": "nl",', // 17
    '  ["computed_lit"]: true,', // 18
    '  [404]: "not-found",', // 19
    '  [Symbol.iterator]: "ignored",', // 20
    '  [unexportedLocal]: "ignored",', // 21
    "  unexportedLocal,", // 22
    "  nested: {", // 23
    "    timeout: 100,", // 24
    "    ...innerSpread,", // 25
    "  } as const,", // 26
    "  open() {},", // 27
    "  close: () => {},", // 28
    "  ...outerSpread,", // 29
    "} as const satisfies Record<string, unknown>;", // 30
    "", // 31
    "export const WRAPPED = wrap({", // 32
    "  timeout: 999,", // 33
    "  cb: () => {},", // 34
    "  open() {},", // 35
    "});", // 36
    "", // 37
    "export const { exportedA, rawB: exportedB } = pairSource;", // 38
    "export function exportedFn() {}", // 39
    "export class ExportedClass {}", // 40
    "export interface ExportedInterface {}", // 41
    "export type ExportedType = string;", // 42
    "export enum ExportedEnum { One }", // 43
    "export { unexportedLocal as renamedExport };", // 44
    "export type { ClientOpts as ReExportedOpts };", // 45
    'export { remoteA, remoteB as aliasedRemoteB } from "./remote";', // 46
    'export * from "./star-mod";', // 47
    'export * as starNs from "./star-ns";', // 48
    "export default DefaultClient;", // 49
  ].join("\n");

  const extracted = await engine.extractOutline(code, "typescript");
  assert.ok(extracted);

  // 1. Imports (ESM only; CommonJS require is excluded per §3.4)
  assert.deepEqual(extracted.imports, [
    { local: "DefaultClient", imported: "default", source: "./client" },
    { local: "runClient", imported: "run", source: "./client" },
    { local: "ClientOpts", imported: "ClientOpts", source: "./client" },
    { local: "LocalFetcher", imported: "Fetcher", source: "./client" },
    {
      local: "DefaultType",
      imported: "default",
      source: "./default-type",
    },
    { local: "utils", imported: "*", source: "./utils" },
    { local: "typeUtils", imported: "*", source: "./type-utils" },
  ]);

  // 2. Re-export hints (`export ... from` with `source`; local exports are proven in `scopes.ts`)
  assert.deepEqual(extracted.exports, [
    { exported: "remoteA", local: "remoteA", source: "./remote" },
    { exported: "aliasedRemoteB", local: "remoteB", source: "./remote" },
    { exported: "*", source: "./star-mod" },
    { exported: "starNs", local: "*", source: "./star-ns" },
  ]);

  // 3. Object-literal keys on CONFIG (hasSpread: true, nested.timeout, decoded keys, regex braces) & WRAPPED (no children)
  const configSym = extracted.find((s) => s.name === "CONFIG");
  assert.deepEqual(shape(configSym ? [configSym] : null), [
    {
      id: "12:constant:CONFIG",
      kind: "constant",
      name: "CONFIG",
      lines: [12, 12, 30],
      hasSpread: true,
      children: [
        { id: "13:field:pattern", kind: "field", name: "pattern", lines: [13, 13, 13] },
        { id: "14:field:afterRegex", kind: "field", name: "afterRegex", lines: [14, 14, 14] },
        { id: "15:field:timeout", kind: "field", name: "timeout", lines: [15, 15, 15] },
        { id: "16:field:timeout2", kind: "field", name: "timeout2", lines: [16, 16, 16] },
        {
          id: "17:field:escaped\nkey",
          kind: "field",
          name: "escaped\nkey",
          lines: [17, 17, 17],
        },
        { id: "18:field:computed_lit", kind: "field", name: "computed_lit", lines: [18, 18, 18] },
        { id: "19:field:404", kind: "field", name: "404", lines: [19, 19, 19] },
        {
          id: "22:field:unexportedLocal",
          kind: "field",
          name: "unexportedLocal",
          lines: [22, 22, 22],
        },
        {
          id: "23:field:nested",
          kind: "field",
          name: "nested",
          lines: [23, 23, 26],
          hasSpread: true,
          children: [
            { id: "24:field:timeout", kind: "field", name: "timeout", lines: [24, 24, 24] },
          ],
        },
        { id: "27:method:open", kind: "method", name: "open", lines: [27, 27, 27] },
        { id: "28:property:close", kind: "property", name: "close", lines: [28, 28, 28] },
      ],
    },
  ]);

  const wrappedSym = extracted.find((s) => s.name === "WRAPPED");
  assert.deepEqual(shape(wrappedSym ? [wrappedSym] : null), [
    {
      id: "32:constant:WRAPPED",
      kind: "constant",
      name: "WRAPPED",
      lines: [32, 32, 36],
    },
  ]);

  // 4. Hunk label for nested object key CONFIG › nested › timeout and call-initialized WRAPPED
  assert.deepEqual(
    hunkLabel(extracted, extracted, [
      { type: "del", oldNumber: 24, newNumber: null },
      { type: "add", oldNumber: null, newNumber: 24 },
    ]),
    [
      [
        { kind: "constant", name: "CONFIG", side: "RIGHT", startLine: 12 },
        { kind: "field", name: "nested", side: "RIGHT", startLine: 23 },
        { kind: "field", name: "timeout", side: "RIGHT", startLine: 24 },
      ],
    ],
  );
  assert.deepEqual(
    hunkLabel(extracted, extracted, [
      { type: "del", oldNumber: 33, newNumber: null },
      { type: "add", oldNumber: null, newNumber: 33 },
    ]),
    [[{ kind: "constant", name: "WRAPPED", side: "RIGHT", startLine: 32 }]],
  );

  // 5. HighlightService.outline populates ServerBlobOutline.imports and ServerBlobOutline.exports (and preserves them across disk cache)
  const cacheDir = tmpDir(t, "purr-blob-outline-bindings-");
  const firstSvc = new HighlightService({ cacheDir, poolSize: 1 });
  const blobOutline = await firstSvc.outline("blob-bindings-1", "typescript", async () => code);
  await firstSvc.stop();
  assert.ok(blobOutline);
  assert.deepEqual(blobOutline.imports, extracted.imports);
  assert.deepEqual(blobOutline.exports, extracted.exports);

  const secondSvc = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => secondSvc.stop());
  const cachedBlobOutline = await secondSvc.outline("blob-bindings-1", "typescript", async () => {
    throw new Error("should read BlobOutline with imports/exports from disk cache");
  });
  assert.deepEqual(cachedBlobOutline, blobOutline);
});

void test("regression suite 2: CommonJS non-capture, arrow function nested symbols, YAML/TOML single-quoted keys, TOML subtable array prefix exclusion, numeric key normalization, and string-named namespace export", async () => {
  // 1. CommonJS is not captured in module queries (§3.4)
  const cjsIdent = await engine.extractOutline(
    'const req = require("./req");\nmodule.exports = req;\nexports.run = req;\n',
    "javascript",
  );
  assert.deepEqual(cjsIdent?.imports, []);
  assert.deepEqual(cjsIdent?.exports, []);

  // 3. Multiline arrow function preserves its nested symbols
  const arrowNested = await engine.extractOutline(
    [
      "export const fn = () => {", // 1
      "  function inner() {}", // 2
      "  return inner();", // 3
      "};", // 4
    ].join("\n"),
    "typescript",
  );
  assert.deepEqual(shape(arrowNested), [
    {
      id: "1:function:fn",
      kind: "function",
      name: "fn",
      lines: [1, 1, 4],
      children: [{ id: "2:function:inner", kind: "function", name: "inner", lines: [2, 2, 2] }],
    },
  ]);

  // 4. YAML & TOML single-quoted keys stay literal (YAML '' -> '), while JS escapes apply only to JS/TS/JSON
  const yamlQuoted = [
    "'path\\name': 1", // 1
    "'it''s': 2", // 2
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(yamlQuoted, "yaml")), [
    { id: "1:key:path\\name", kind: "key", name: "path\\name", lines: [1, 1, 1] },
    { id: "2:key:it's", kind: "key", name: "it's", lines: [2, 2, 2] },
  ]);

  const tomlQuoted = "'path\\name' = 1\n";
  assert.deepEqual(shape(await engine.extractOutline(tomlQuoted, "toml")), [
    { id: "1:key:path\\name", kind: "key", name: "path\\name", lines: [1, 1, 1] },
  ]);

  // 5. TOML subtables under [[products]] array-of-tables are excluded by path prefix
  const tomlSubtable = [
    "[[products]]", // 1
    'name = "Hammer"', // 2
    "[products.metadata]", // 3
    'color = "red"', // 4
    "[project]", // 5
    'name = "purr"', // 6
  ].join("\n");
  assert.deepEqual(shape(await engine.extractOutline(tomlSubtable, "toml")), [
    {
      id: "5:section:project",
      kind: "section",
      name: "project",
      lines: [5, 5, 6],
      children: [{ id: "6:key:name", kind: "key", name: "name", lines: [6, 6, 6] }],
    },
  ]);

  // 6. Numeric object keys normalize with String(Number(literal)) (handling separators)
  const numericKeys = await engine.extractOutline(
    [
      "export const TABLE = {", // 1
      "  0x10: 1,", // 2
      "  [0b11]: 2,", // 3
      "  1e3: 3,", // 4
      "  1_000_000: 4,", // 5
      "};", // 6
    ].join("\n"),
    "typescript",
  );
  assert.deepEqual(shape(numericKeys), [
    {
      id: "1:constant:TABLE",
      kind: "constant",
      name: "TABLE",
      lines: [1, 1, 6],
      children: [
        { id: "2:field:16", kind: "field", name: "16", lines: [2, 2, 2] },
        { id: "3:field:3", kind: "field", name: "3", lines: [3, 3, 3] },
        { id: "4:field:1000", kind: "field", name: "1000", lines: [4, 4, 4] },
        { id: "5:field:1000000", kind: "field", name: "1000000", lines: [5, 5, 5] },
      ],
    },
  ]);

  // 7. String-named namespace export: export * as "all-names" from "./x"
  const stringNsExport = await engine.extractOutline(
    'export * as "all-names" from "./x";\n',
    "typescript",
  );
  assert.deepEqual(stringNsExport?.exports, [{ exported: "all-names", local: "*", source: "./x" }]);

  // 8. Call-initialised field/property inside an object literal or class suppresses children (`config › wrapped` has no `run` child)
  const callField = await engine.extractOutline(
    [
      "const config = {", // 1
      "  wrapped: make({", // 2
      "    run() {},", // 3
      "    cb: () => {},", // 4
      "  }),", // 5
      "};", // 6
    ].join("\n"),
    "typescript",
  );
  assert.deepEqual(shape(callField), [
    {
      id: "1:constant:config",
      kind: "constant",
      name: "config",
      lines: [1, 1, 6],
      children: [{ id: "2:field:wrapped", kind: "field", name: "wrapped", lines: [2, 2, 5] }],
    },
  ]);
});

void test("module data & symbol metadata (§3.4, §3.7, §4): Python imports, immutableObject, static, inherits, initializerIdent, and Go/C++ bareName", async () => {
  // 1. Python imports (`import a.b`, `import a.b as c`, `from a.b import c as d`, relative imports)
  const pyMod = await engine.extractOutline(
    [
      "import pkg.sub", // 1
      "import pkg.other as alias_mod", // 2
      "from .client import Client, Internal as PublicAlias, _private_imp", // 3
      "PUBLIC_CONST = 1", // 4
      "_PRIVATE_CONST = 2", // 5
      "class Service(BaseService):", // 6
      "    options = DEFAULT_OPTS", // 7
      "    shadowed_attr = 1", // 8
      "    uses_shadow = shadowed_attr", // 9
      "    self_ref = Service", // 10
      "class MultiService(BaseA, BaseB):", // 11
      "    pass", // 12
      "def public_fn():", // 13
      "    pass", // 14
      "def _private_fn():", // 15
      "    pass", // 16
    ].join("\n"),
    "python",
  );
  assert.ok(pyMod);
  assert.deepEqual(pyMod.imports, [
    {
      local: "pkg",
      imported: "*",
      source: "pkg",
      submoduleChain: ["sub"],
    },
    {
      local: "alias_mod",
      imported: "*",
      source: "pkg.other",
    },
    {
      local: "Client",
      imported: "Client",
      source: ".client",
    },
    {
      local: "PublicAlias",
      imported: "Internal",
      source: ".client",
    },
    {
      local: "_private_imp",
      imported: "_private_imp",
      source: ".client",
    },
  ]);
  assert.deepEqual(pyMod.exports, []);

  const pyService = pyMod.find((s) => s.name === "Service");
  assert.deepEqual(pyService?.inherits, ["BaseService"]);
  assert.equal(
    pyService?.children.find((c) => c.name === "options")?.initializerIdent,
    "DEFAULT_OPTS",
  );
  assert.equal(
    pyService?.children.find((c) => c.name === "uses_shadow")?.initializerIdent,
    undefined,
    "class-body attribute must not be recorded as initializerIdent",
  );
  assert.equal(
    pyService?.children.find((c) => c.name === "self_ref")?.initializerIdent,
    undefined,
    "class's own name must not be recorded as initializerIdent",
  );

  const pyMulti = pyMod.find((s) => s.name === "MultiService");
  assert.equal(
    pyMulti?.inherits,
    undefined,
    "multiple inheritance must omit inherits so lookup falls back to name match",
  );

  // 2. `immutableObject` (local const object literal structure without spread), `static`, `inherits`, and `initializerIdent` in TypeScript
  const tsMeta = await engine.extractOutline(
    [
      "export const IMMUTABLE_CFG = { nested: { timeout: 100 }, retries: 3 };", // 1
      "export let MUTABLE_LET = { retries: 3 };", // 2
      "export const SPREAD_CFG = { ... IMMUTABLE_CFG, retries: 3 };", // 3
      "export class Child extends Base<string> {", // 4
      "  static version = 1;", // 5
      "  static create() {}", // 6
      "  instanceField = IMMUTABLE_CFG;", // 7
      "  nonBareField = IMMUTABLE_CFG.nested;", // 8
      "  constructor(", // 9
      "    shadowedParam: unknown,", // 10
      "    private readonly validOpt = IMMUTABLE_CFG,", // 11
      "    private readonly shadowedOpt = shadowedParam,", // 12
      "  ) {}", // 13
      "}", // 14
      "class DynamicChild extends Mixin(Base) {}", // 15
      "function factory(LocalBase: any) {", // 16
      "  return class NestedClass extends LocalBase {", // 17
      "    nestedField = IMMUTABLE_CFG;", // 18
      "  };", // 19
      "}", // 20
    ].join("\n"),
    "typescript",
  );
  assert.ok(tsMeta);
  const immutSym = tsMeta.find((s) => s.name === "IMMUTABLE_CFG");
  assert.equal(immutSym?.immutableObject, true);
  assert.equal(immutSym?.children.find((c) => c.name === "nested")?.immutableObject, true);

  assert.equal(tsMeta.find((s) => s.name === "MUTABLE_LET")?.immutableObject, undefined);
  assert.equal(tsMeta.find((s) => s.name === "SPREAD_CFG")?.immutableObject, undefined);

  const childClass = tsMeta.find((s) => s.name === "Child");
  assert.deepEqual(childClass?.inherits, ["Base"]);
  assert.equal(childClass?.children.find((c) => c.name === "version")?.static, true);
  assert.equal(childClass?.children.find((c) => c.name === "create")?.static, true);
  assert.equal(childClass?.children.find((c) => c.name === "instanceField")?.static, undefined);
  assert.equal(
    childClass?.children.find((c) => c.name === "instanceField")?.initializerIdent,
    "IMMUTABLE_CFG",
  );
  assert.equal(
    childClass?.children.find((c) => c.name === "nonBareField")?.initializerIdent,
    undefined,
  );
  const ctorSym = childClass?.children.find((c) => c.name === "constructor");
  assert.equal(
    ctorSym?.children.find((c) => c.name === "validOpt")?.initializerIdent,
    "IMMUTABLE_CFG",
  );
  assert.equal(
    ctorSym?.children.find((c) => c.name === "shadowedOpt")?.initializerIdent,
    undefined,
    "constructor parameter shadowing initializer must omit initializerIdent",
  );

  assert.equal(
    tsMeta.find((s) => s.name === "DynamicChild")?.inherits,
    undefined,
    "call expression base Mixin(Base) must omit inherits",
  );
  const factorySym = tsMeta.find((s) => s.name === "factory");
  const nestedClass = factorySym?.children.find((c) => c.name === "NestedClass");
  assert.equal(nestedClass?.inherits, undefined, "non-module-scope class must omit inherits");
  assert.equal(
    nestedClass?.children.find((c) => c.name === "nestedField")?.initializerIdent,
    undefined,
    "non-module-scope class field must omit initializerIdent",
  );

  // 6. `bareName` for Go receiver methods and C++ out-of-line methods (§3.7)
  const goOut = await engine.extractOutline(
    "package main\nfunc (s *Server) Run() {}\nfunc Plain() {}\n",
    "go",
  );
  assert.equal(goOut?.[0]?.name, "(*Server) Run");
  assert.equal(goOut?.[0]?.bareName, "Run");
  assert.equal(goOut?.[1]?.name, "Plain");
  assert.equal(goOut?.[1]?.bareName, undefined);

  const cppOut = await engine.extractOutline("void Box::close() {}\nvoid plain_fn() {}\n", "cpp");
  assert.equal(cppOut?.[0]?.name, "Box::close");
  assert.equal(cppOut?.[0]?.bareName, "close");
  assert.equal(cppOut?.[1]?.name, "plain_fn");
  assert.equal(cppOut?.[1]?.bareName, undefined);
});

void test("modifiers, standalone, and moduleScope extraction across grammars", async () => {
  // 1. TypeScript: export, export default declaration, declare/ambient unwrapping, visibility, standalone, moduleScope
  const tsCode = [
    "export default function clampZero(x: number): number { return x; }", // 1
    "export declare type UserId = string;", // 2
    "declare /*", // 3
    "*/ type MultiLineDeclared = number;", // 4
    "export abstract class Base {", // 5
    "  public static readonly COUNT = 1;", // 6
    "}", // 7
    "export const { destructA, destructB = 2 } = sourceObj;", // 8
    "export const multiA = 1, multiB = 2;", // 9
    'router.get("/users", () => {', // 10
    "  const localHelper = () => 204;", // 11
    "});", // 12
    "export default () => null;", // 13
  ].join("\n");
  const tsOut = await engine.extractOutline(tsCode, "typescript");
  assert.ok(tsOut);

  const clampZero = tsOut.find((s) => s.name === "clampZero");
  assert.deepEqual(clampZero?.modifiers, [
    { startLine: 1, startColumn: 0, endLine: 1, endColumn: 6 },
    { startLine: 1, startColumn: 7, endLine: 1, endColumn: 14 },
  ]);
  assert.equal(clampZero?.standalone, true);
  assert.equal(clampZero?.moduleScope, true);

  const userId = tsOut.find((s) => s.name === "UserId");
  assert.deepEqual(userId?.modifiers, [
    { startLine: 2, startColumn: 0, endLine: 2, endColumn: 6 },
    { startLine: 2, startColumn: 7, endLine: 2, endColumn: 14 },
  ]);
  assert.equal(userId?.standalone, true);
  assert.equal(userId?.moduleScope, true);

  const multiLineDeclared = tsOut.find((s) => s.name === "MultiLineDeclared");
  assert.equal(multiLineDeclared?.startLine, 3);
  assert.equal(multiLineDeclared?.endLine, 4);
  assert.deepEqual(multiLineDeclared?.modifiers, [
    { startLine: 3, startColumn: 0, endLine: 3, endColumn: 7 },
  ]);
  assert.equal(multiLineDeclared?.standalone, true);
  assert.equal(multiLineDeclared?.moduleScope, true);

  // `abstract`, `static`, `readonly` are semantic and NOT captured in modifiers
  const baseClass = tsOut.find((s) => s.name === "Base");
  assert.deepEqual(baseClass?.modifiers, [
    { startLine: 5, startColumn: 0, endLine: 5, endColumn: 6 },
  ]);
  const countField = baseClass?.children.find((s) => s.name === "COUNT");
  assert.deepEqual(countField?.modifiers, [
    { startLine: 6, startColumn: 2, endLine: 6, endColumn: 8 },
  ]);
  assert.equal(countField?.moduleScope, false);

  // Destructuring and multi-declarator items have standalone: false
  assert.equal(tsOut.find((s) => s.name === "destructA")?.standalone, false);
  assert.equal(tsOut.find((s) => s.name === "destructB")?.standalone, false);
  assert.equal(tsOut.find((s) => s.name === "multiA")?.standalone, false);
  assert.equal(tsOut.find((s) => s.name === "multiB")?.standalone, false);

  // Callback-local declaration has moduleScope: false despite sitting at outline root
  const localHelper = tsOut.find((s) => s.name === "localHelper");
  assert.equal(localHelper?.moduleScope, false);

  // Anonymous `export default () => null` captures only `export`, not `"default"` (@name)
  const anonDefault = tsOut.find((s) => s.name === "default");
  assert.deepEqual(anonDefault?.modifiers, [
    { startLine: 13, startColumn: 0, endLine: 13, endColumn: 6 },
  ]);

  // 2. Go: single vs grouped / multi-identifier const & var specs
  const goCode = [
    "package a",
    "const SingleConst = 1",
    "const MultiA, MultiB = 1, 2",
    "const (",
    "\tGroupedConst = 1",
    ")",
    "var SingleVar = 1",
    "var (",
    "\tGroupedVar = 1",
    ")",
  ].join("\n");
  const goOut = await engine.extractOutline(goCode, "go");
  assert.ok(goOut);
  assert.equal(goOut.find((s) => s.name === "SingleConst")?.standalone, true);
  assert.equal(goOut.find((s) => s.name === "MultiA")?.standalone, false);
  assert.equal(goOut.find((s) => s.name === "MultiB")?.standalone, false);
  assert.equal(goOut.find((s) => s.name === "GroupedConst")?.standalone, false);
  assert.equal(goOut.find((s) => s.name === "SingleVar")?.standalone, true);
  assert.equal(goOut.find((s) => s.name === "GroupedVar")?.standalone, false);

  // 3. Kotlin, C#, Java: only visibility modifiers captured, never suspend/annotation/abstract/sealed/final
  const ktOut = await engine.extractOutline(
    'public suspend fun ping(): String = "ok"\ninternal annotation class Marker\n',
    "kotlin",
  );
  assert.deepEqual(ktOut?.[0]?.modifiers, [
    { startLine: 1, startColumn: 0, endLine: 1, endColumn: 6 },
  ]);
  assert.deepEqual(ktOut?.[1]?.modifiers, [
    { startLine: 2, startColumn: 0, endLine: 2, endColumn: 8 },
  ]);

  const csOut = await engine.extractOutline(
    "public abstract class Base {}\ninternal sealed class Impl {}\n",
    "csharp",
  );
  assert.deepEqual(csOut?.[0]?.modifiers, [
    { startLine: 1, startColumn: 0, endLine: 1, endColumn: 6 },
  ]);
  assert.deepEqual(csOut?.[1]?.modifiers, [
    { startLine: 2, startColumn: 0, endLine: 2, endColumn: 8 },
  ]);

  const javaOut = await engine.extractOutline(
    "public abstract class Base {\n  private static final int X = 1;\n}\n",
    "java",
  );
  assert.deepEqual(javaOut?.[0]?.modifiers, [
    { startLine: 1, startColumn: 0, endLine: 1, endColumn: 6 },
  ]);
  assert.deepEqual(javaOut?.[0]?.children[0]?.modifiers, [
    { startLine: 2, startColumn: 2, endLine: 2, endColumn: 9 },
  ]);

  // 4. Bash (`export`/`readonly`), C/C++ (`static`/`extern`), Ruby (`moduleScope` on top-level `def`), Python (`if TYPE_CHECKING:`)
  const bashOut = await engine.extractOutline("export MAX_POOL=8\nreadonly LIMIT=4\n", "bash");
  assert.deepEqual(bashOut?.[0]?.modifiers, [
    { startLine: 1, startColumn: 0, endLine: 1, endColumn: 6 },
  ]);
  assert.equal(bashOut?.[0]?.standalone, true);
  assert.equal(bashOut?.[0]?.moduleScope, true);
  assert.deepEqual(bashOut?.[1]?.modifiers, [
    { startLine: 2, startColumn: 0, endLine: 2, endColumn: 8 },
  ]);

  const cOut = await engine.extractOutline(
    "static int clamp_zero(int x) { return x; }\nstatic const int A = 1, B = 2;\n",
    "c",
  );
  assert.deepEqual(cOut?.[0]?.modifiers, [
    { startLine: 1, startColumn: 0, endLine: 1, endColumn: 6 },
  ]);
  assert.equal(cOut?.[0]?.standalone, true);
  assert.equal(cOut?.[1]?.standalone, false);
  assert.equal(cOut?.[2]?.standalone, false);

  const rbOut = await engine.extractOutline(
    "def top_fn(x); x; end\nclass C\n  def inner_fn(x); x; end\nend\n",
    "ruby",
  );
  assert.equal(rbOut?.find((s) => s.name === "top_fn")?.moduleScope, true);
  assert.equal(
    rbOut?.find((s) => s.name === "C")?.children.find((s) => s.name === "inner_fn")?.moduleScope,
    false,
  );

  const pyOut = await engine.extractOutline(
    "TOP_CONST = 1\nif TYPE_CHECKING:\n    def cond_fn(): pass\n",
    "python",
  );
  assert.equal(pyOut?.find((s) => s.name === "TOP_CONST")?.moduleScope, true);
  assert.equal(pyOut?.find((s) => s.name === "cond_fn")?.moduleScope, false);

  // 5. Object-literal members cover their own definition (`standalone: true`) but are not module-scope (`moduleScope: false`)
  const objOut = await engine.extractOutline(
    "export const HANDLERS = {\n  shorthand,\n  open() { return 1; },\n  close: () => 2,\n};\n",
    "typescript",
  );
  const handlersSym = objOut?.find((s) => s.name === "HANDLERS");
  assert.equal(handlersSym?.standalone, true);
  assert.equal(handlersSym?.moduleScope, true);
  assert.equal(handlersSym?.children.length, 3);
  for (const child of handlersSym?.children ?? []) {
    assert.equal(
      child.standalone,
      true,
      `expected standalone: true for object member ${child.name}`,
    );
    assert.equal(
      child.moduleScope,
      false,
      `expected moduleScope: false for object member ${child.name}`,
    );
  }
});

void test("table-driven wrapper, standalone, and moduleScope guard across every outline grammar", async () => {
  const topLevelFixtures: Record<
    Exclude<(typeof GRAMMAR_IDS)[number], "markdown_inline">,
    Array<{
      code: string;
      expectedNames: string[];
      expectedStartLine?: number;
      expectedStartLines?: number[];
    }>
  > = {
    typescript: [
      { code: "export default\nfunction run() {}", expectedNames: ["run"], expectedStartLine: 1 },
      { code: "export function* gen() {}", expectedNames: ["gen"], expectedStartLine: 1 },
      { code: "export const\nMAX = 1;", expectedNames: ["MAX"], expectedStartLine: 1 },
      { code: "export interface Opts {}", expectedNames: ["Opts"], expectedStartLine: 1 },
      { code: "export enum Mode { A }", expectedNames: ["Mode"], expectedStartLine: 1 },
      { code: "export const enum Flags { B }", expectedNames: ["Flags"], expectedStartLine: 1 },
      { code: "export namespace Internal {}", expectedNames: ["Internal"], expectedStartLine: 1 },
      { code: 'declare module "pkg" {}', expectedNames: ["pkg"], expectedStartLine: 1 },
      { code: "declare /*\n*/ type Id = string;", expectedNames: ["Id"], expectedStartLine: 1 },
      { code: "export abstract class Base {}", expectedNames: ["Base"], expectedStartLine: 1 },
      { code: "@dec\nexport class Box {}", expectedNames: ["Box"], expectedStartLine: 1 },
      { code: "export @dec class PostDec {}", expectedNames: ["PostDec"], expectedStartLine: 1 },
      {
        code: 'test(\n  "works",\n  () => {},\n);',
        expectedNames: ["works"],
        expectedStartLine: 1,
      },
      { code: "fn =\n  () => 1;", expectedNames: ["fn"], expectedStartLine: 1 },
    ],
    tsx: [
      {
        code: "export default\nfunction Comp() { return <div />; }",
        expectedNames: ["Comp"],
        expectedStartLine: 1,
      },
      {
        code: "export const\nMemoComp = memo(() => <span />);",
        expectedNames: ["MemoComp"],
        expectedStartLine: 1,
      },
    ],
    javascript: [
      { code: "export default\nfunction run() {}", expectedNames: ["run"], expectedStartLine: 1 },
      { code: "export function* gen() {}", expectedNames: ["gen"], expectedStartLine: 1 },
      { code: "export const\nMAX = 1;", expectedNames: ["MAX"], expectedStartLine: 1 },
      { code: "@dec\nexport class Box {}", expectedNames: ["Box"], expectedStartLine: 1 },
      { code: "export @dec class PostDec {}", expectedNames: ["PostDec"], expectedStartLine: 1 },
      {
        code: 'test(\n  "works",\n  () => {},\n);',
        expectedNames: ["works"],
        expectedStartLine: 1,
      },
      { code: "fn =\n  () => 1;", expectedNames: ["fn"], expectedStartLine: 1 },
    ],
    python: [
      { code: "MAX = (\n    1\n)", expectedNames: ["MAX"], expectedStartLine: 1 },
      { code: "@dec\ndef run():\n    return 1", expectedNames: ["run"], expectedStartLine: 1 },
      {
        code: "@dec\nasync def async_run():\n    return 1",
        expectedNames: ["async_run"],
        expectedStartLine: 1,
      },
      { code: "@dec\nclass Box:\n    pass", expectedNames: ["Box"], expectedStartLine: 1 },
      { code: "class Mode(Enum):\n    FAST = 1", expectedNames: ["Mode"], expectedStartLine: 1 },
    ],
    go: [
      { code: "package a\nconst Max = 1", expectedNames: ["Max"], expectedStartLine: 2 },
      { code: "package a\nvar Count = 2", expectedNames: ["Count"], expectedStartLine: 2 },
      { code: "package a\ntype Server struct {}", expectedNames: ["Server"], expectedStartLine: 2 },
      {
        code: "package a\ntype Runner interface {}",
        expectedNames: ["Runner"],
        expectedStartLine: 2,
      },
      { code: "package a\ntype Id string", expectedNames: ["Id"], expectedStartLine: 2 },
      { code: "package a\ntype Alias = string", expectedNames: ["Alias"], expectedStartLine: 2 },
      { code: "package a\nfunc Run() {}", expectedNames: ["Run"], expectedStartLine: 2 },
      {
        code: "package a\nfunc (s *Server) Step() {}",
        expectedNames: ["(*Server) Step"],
        expectedStartLine: 2,
      },
    ],
    rust: [
      { code: "#[inline]\npub fn run() {}", expectedNames: ["run"], expectedStartLine: 1 },
      { code: "pub\nconst MAX: usize = 1;", expectedNames: ["MAX"], expectedStartLine: 1 },
      { code: "pub\nstatic COUNT: usize = 0;", expectedNames: ["COUNT"], expectedStartLine: 1 },
      { code: "pub\nstruct Box {}", expectedNames: ["Box"], expectedStartLine: 1 },
      { code: "pub\nenum Mode { Fast }", expectedNames: ["Mode"], expectedStartLine: 1 },
      { code: "pub\ntrait Runner {}", expectedNames: ["Runner"], expectedStartLine: 1 },
      { code: "pub\ntype Id = usize;", expectedNames: ["Id"], expectedStartLine: 1 },
      { code: "pub\nmod engine {}", expectedNames: ["engine"], expectedStartLine: 1 },
      { code: "impl Box {}", expectedNames: ["Box"], expectedStartLine: 1 },
      { code: "impl Runner for Box {}", expectedNames: ["Box"], expectedStartLine: 1 },
    ],
    blood: [
      { code: "@inline\npub fn run() {}", expectedNames: ["run"], expectedStartLine: 1 },
      { code: "pub\nfn Box.open() {}", expectedNames: ["(Box) open"], expectedStartLine: 1 },
      {
        code: "pub fn std.text.next<T>(s: T) {}",
        expectedNames: ["(text) next"],
        expectedStartLine: 1,
      },
      { code: "pub\nconst MAX: u64 = 1", expectedNames: ["MAX"], expectedStartLine: 1 },
      { code: "@derive(Eq)\npub struct Box {}", expectedNames: ["Box"], expectedStartLine: 1 },
      { code: "pub struct db.Row<T> {}", expectedNames: ["(db) Row"], expectedStartLine: 1 },
      { code: "pub\nenum Mode { Fast }", expectedNames: ["Mode"], expectedStartLine: 1 },
      { code: "pub\ntrait Runner {}", expectedNames: ["Runner"], expectedStartLine: 1 },
      { code: "pub\ntype Id = u64", expectedNames: ["Id"], expectedStartLine: 1 },
      { code: "pub\nservice Clock {}", expectedNames: ["Clock"], expectedStartLine: 1 },
      { code: "pub\nlayer SysClock: Clock {}", expectedNames: ["SysClock"], expectedStartLine: 1 },
      { code: "bundle App = { SysClock }", expectedNames: ["App"], expectedStartLine: 1 },
      { code: "impl Runner for Box {}", expectedNames: ["Box"], expectedStartLine: 1 },
      { code: 'test "adds" {\n}', expectedNames: ["adds"], expectedStartLine: 1 },
    ],
    java: [
      { code: "@Deprecated\npublic class Box {}", expectedNames: ["Box"], expectedStartLine: 1 },
      {
        code: "@Deprecated\npublic interface Run {}",
        expectedNames: ["Run"],
        expectedStartLine: 1,
      },
      {
        code: "@Deprecated\npublic enum Mode { A }",
        expectedNames: ["Mode"],
        expectedStartLine: 1,
      },
      {
        code: "@Deprecated\npublic record Item(int id) {}",
        expectedNames: ["Item"],
        expectedStartLine: 1,
      },
      {
        code: "@Deprecated\npublic @interface Tag {}",
        expectedNames: ["Tag"],
        expectedStartLine: 1,
      },
    ],
    kotlin: [
      {
        code: '@JvmName("k")\npublic const val MAX = 1',
        expectedNames: ["MAX"],
        expectedStartLine: 1,
      },
      { code: "@Synchronized\npublic fun run() {}", expectedNames: ["run"], expectedStartLine: 1 },
      { code: '@Deprecated("x")\npublic class Box', expectedNames: ["Box"], expectedStartLine: 1 },
      {
        code: '@Deprecated("x")\npublic interface Store',
        expectedNames: ["Store"],
        expectedStartLine: 1,
      },
      {
        code: '@Deprecated("x")\npublic enum class Color { RED }',
        expectedNames: ["Color"],
        expectedStartLine: 1,
      },
      {
        code: '@Deprecated("x")\npublic object Singleton',
        expectedNames: ["Singleton"],
        expectedStartLine: 1,
      },
      {
        code: '@Deprecated("x")\npublic typealias Id = String',
        expectedNames: ["Id"],
        expectedStartLine: 1,
      },
    ],
    csharp: [
      { code: "[Serializable]\npublic class Box {}", expectedNames: ["Box"], expectedStartLine: 1 },
      { code: "public\nstruct Point {}", expectedNames: ["Point"], expectedStartLine: 1 },
      { code: "public\nrecord Item(int Id);", expectedNames: ["Item"], expectedStartLine: 1 },
      { code: "public\ninterface IRun {}", expectedNames: ["IRun"], expectedStartLine: 1 },
      { code: "public\nenum Mode { A }", expectedNames: ["Mode"], expectedStartLine: 1 },
      { code: "namespace\nApp.Core {}", expectedNames: ["App.Core"], expectedStartLine: 1 },
      {
        code: "namespace App.Core;\npublic class Service {}",
        expectedNames: ["App.Core", "Service"],
        expectedStartLines: [1, 2],
      },
    ],
    c: [
      {
        code: "static\nint clamp_zero(int x) { return x; }",
        expectedNames: ["clamp_zero"],
        expectedStartLine: 1,
      },
      { code: "static\nconst int MAX = 1;", expectedNames: ["MAX"], expectedStartLine: 1 },
      { code: "typedef\nint my_id_t;", expectedNames: ["my_id_t"], expectedStartLine: 1 },
      { code: "#define MAX_BUF 256", expectedNames: ["MAX_BUF"], expectedStartLine: 1 },
      { code: "struct\nPoint { int x; };", expectedNames: ["Point"], expectedStartLine: 1 },
      { code: "union\nValue { int i; };", expectedNames: ["Value"], expectedStartLine: 1 },
      { code: "enum\nColor { RED };", expectedNames: ["Color"], expectedStartLine: 1 },
    ],
    cpp: [
      {
        code: "template <typename T>\nT clamp_zero(T x) { return x; }",
        expectedNames: ["clamp_zero"],
        expectedStartLine: 1,
      },
      {
        code: "template <typename T>\nclass Box {};",
        expectedNames: ["Box"],
        expectedStartLine: 1,
      },
      {
        code: "template <typename T>\nusing Alias = T;",
        expectedNames: ["Alias"],
        expectedStartLine: 1,
      },
      {
        code: "static\nint helper(int x) { return x; }",
        expectedNames: ["helper"],
        expectedStartLine: 1,
      },
      {
        code: "int\nFoo::bar() { return 1; }",
        expectedNames: ["Foo::bar"],
        expectedStartLine: 1,
      },
      { code: "#define API_VER 2", expectedNames: ["API_VER"], expectedStartLine: 1 },
      { code: "struct\nPoint { int x; };", expectedNames: ["Point"], expectedStartLine: 1 },
      { code: "union\nValue { int i; };", expectedNames: ["Value"], expectedStartLine: 1 },
      { code: "enum class\nMode { Fast };", expectedNames: ["Mode"], expectedStartLine: 1 },
    ],
    ruby: [
      { code: "MAX = 1", expectedNames: ["MAX"], expectedStartLine: 1 },
      { code: "def clamp_zero(x)\n  x\nend", expectedNames: ["clamp_zero"], expectedStartLine: 1 },
      { code: "def self.run\n  1\nend", expectedNames: ["run"], expectedStartLine: 1 },
      { code: "class Box\nend", expectedNames: ["Box"], expectedStartLine: 1 },
      { code: "module Engine\nend", expectedNames: ["Engine"], expectedStartLine: 1 },
    ],
    php: [
      {
        code: "<?php\nnamespace App;\nclass Box {}",
        expectedNames: ["App", "Box"],
        expectedStartLines: [2, 3],
      },
      { code: "<?php\nconst MAX = 1;", expectedNames: ["MAX"], expectedStartLine: 2 },
      { code: "<?php\ndefine('PORT', 80);", expectedNames: ["PORT"], expectedStartLine: 2 },
      { code: "<?php\nfunction run() {}", expectedNames: ["run"], expectedStartLine: 2 },
      { code: "<?php\nabstract\nclass Box {}", expectedNames: ["Box"], expectedStartLine: 2 },
      { code: "<?php\ninterface Store {}", expectedNames: ["Store"], expectedStartLine: 2 },
      { code: "<?php\ntrait Loggable {}", expectedNames: ["Loggable"], expectedStartLine: 2 },
      {
        code: "<?php\nenum Suit: string { case Hearts = 'H'; }",
        expectedNames: ["Suit"],
        expectedStartLine: 2,
      },
    ],
    php_only: [
      { code: "const MAX = 1;", expectedNames: ["MAX"], expectedStartLine: 1 },
      { code: "function run() {}", expectedNames: ["run"], expectedStartLine: 1 },
    ],
    swift: [
      {
        code: "@available(*, deprecated)\npublic let max = 1",
        expectedNames: ["max"],
        expectedStartLine: 1,
      },
      {
        code: "@available(*, deprecated)\npublic func run() {}",
        expectedNames: ["run"],
        expectedStartLine: 1,
      },
      {
        code: "@available(*, deprecated)\npublic class Box {}",
        expectedNames: ["Box"],
        expectedStartLine: 1,
      },
      { code: "public\nstruct Point {}", expectedNames: ["Point"], expectedStartLine: 1 },
      { code: "public\nprotocol Runnable {}", expectedNames: ["Runnable"], expectedStartLine: 1 },
      { code: "public\nenum Mode { case fast }", expectedNames: ["Mode"], expectedStartLine: 1 },
      { code: "public\nactor Worker {}", expectedNames: ["Worker"], expectedStartLine: 1 },
      { code: "public\ntypealias Id = Int", expectedNames: ["Id"], expectedStartLine: 1 },
    ],
    bash: [
      { code: "export MAX_POOL=8", expectedNames: ["MAX_POOL"], expectedStartLine: 1 },
      { code: "readonly LIMIT=4", expectedNames: ["LIMIT"], expectedStartLine: 1 },
      { code: "PLAIN_VAR=1", expectedNames: ["PLAIN_VAR"], expectedStartLine: 1 },
      { code: "run() {\n  echo 1\n}", expectedNames: ["run"], expectedStartLine: 1 },
      { code: "function build {\n  echo 1\n}", expectedNames: ["build"], expectedStartLine: 1 },
    ],
    sql: [
      { code: "CREATE TABLE\nusers (id INT);", expectedNames: ["users"], expectedStartLine: 1 },
      {
        code: "CREATE INDEX\nidx_users ON users (id);",
        expectedNames: ["idx_users"],
        expectedStartLine: 1,
      },
      {
        code: "CREATE VIEW\nactive_users AS SELECT 1;",
        expectedNames: ["active_users"],
        expectedStartLine: 1,
      },
      {
        code: "CREATE MATERIALIZED VIEW\nmv_users AS SELECT 1;",
        expectedNames: ["mv_users"],
        expectedStartLine: 1,
      },
      {
        code: "CREATE FUNCTION\nfn_one() RETURNS INT AS $$ SELECT 1 $$ LANGUAGE sql;",
        expectedNames: ["fn_one"],
        expectedStartLine: 1,
      },
      {
        code: "CREATE PROCEDURE\nproc_sync() LANGUAGE sql AS $$ SELECT 1 $$;",
        expectedNames: ["proc_sync"],
        expectedStartLine: 1,
      },
    ],
    graphql: [
      { code: "type\nQuery { id: ID }", expectedNames: ["Query"], expectedStartLine: 1 },
      {
        code: "extend type\nQuery { ok: Boolean }",
        expectedNames: ["Query"],
        expectedStartLine: 1,
      },
      { code: "interface\nNode { id: ID }", expectedNames: ["Node"], expectedStartLine: 1 },
      {
        code: "union\nSearchResult = Query",
        expectedNames: ["SearchResult"],
        expectedStartLine: 1,
      },
      { code: "enum\nRole { ADMIN }", expectedNames: ["Role"], expectedStartLine: 1 },
      {
        code: "input\nUserInput { name: String }",
        expectedNames: ["UserInput"],
        expectedStartLine: 1,
      },
      { code: "scalar\nDateTime", expectedNames: ["DateTime"], expectedStartLine: 1 },
      { code: "query\nGetUser { id }", expectedNames: ["GetUser"], expectedStartLine: 1 },
      {
        code: "fragment\nUserFields on Query { id }",
        expectedNames: ["UserFields"],
        expectedStartLine: 1,
      },
    ],
    css: [
      { code: ".btn {\n  color: red;\n}", expectedNames: [".btn"], expectedStartLine: 1 },
      {
        code: "@media screen {\n  .btn { color: red; }\n}",
        expectedNames: ["@media screen"],
        expectedStartLine: 1,
      },
    ],
    scss: [
      { code: "$primary: #333;", expectedNames: ["$primary"], expectedStartLine: 1 },
      {
        code: "@mixin box() {\n  display: block;\n}",
        expectedNames: ["box"],
        expectedStartLine: 1,
      },
    ],
    dockerfile: [
      { code: "ARG VER=1", expectedNames: ["VER"], expectedStartLine: 1 },
      { code: "FROM alpine AS base\nRUN echo 1", expectedNames: ["base"], expectedStartLine: 1 },
    ],
    make: [
      { code: "VAR = 1", expectedNames: ["VAR"], expectedStartLine: 1 },
      { code: "build:\n\techo 1", expectedNames: ["build"], expectedStartLine: 1 },
    ],
    markdown: [{ code: "# Heading\n\nBody", expectedNames: ["Heading"], expectedStartLine: 1 }],
    html: [{ code: '<div id="app">\n</div>', expectedNames: ["app"], expectedStartLine: 1 }],
    xml: [{ code: '<root id="app">\n</root>', expectedNames: ["app"], expectedStartLine: 1 }],
    json: [{ code: '{\n  "name": "purr"\n}', expectedNames: ["name"], expectedStartLine: 2 }],
    yaml: [{ code: "name: purr\n", expectedNames: ["name"], expectedStartLine: 1 }],
    toml: [
      { code: 'name = "purr"\n', expectedNames: ["name"], expectedStartLine: 1 },
      { code: "[project]\n", expectedNames: ["project"], expectedStartLine: 1 },
    ],
    ini: [
      { code: "name = purr\n", expectedNames: ["name"], expectedStartLine: 1 },
      { code: "[core]\n", expectedNames: ["core"], expectedStartLine: 1 },
    ],
  };

  // `markdown_inline` is an injected inline-only grammar without block-level outline nodes;
  // every other shipped grammar ID must have top-level fixtures verified here.
  for (const id of GRAMMAR_IDS) {
    if (id === "markdown_inline") continue;
    const fixtures = topLevelFixtures[id];
    assert.ok(fixtures && fixtures.length > 0, `expected top-level fixtures for grammar ${id}`);
    for (const entry of fixtures) {
      const syms = await engine.extractOutline(entry.code, id);
      assert.ok(syms && syms.length > 0, `expected outline symbols for ${id}: ${entry.code}`);
      assert.deepEqual(
        syms.map((s) => s.name),
        entry.expectedNames,
        `top-level names mismatch for ${id}`,
      );
      for (let i = 0; i < syms.length; i++) {
        const sym: ServerOutlineSymbol = syms[i]!;
        const expectedStart = entry.expectedStartLines?.[i] ?? entry.expectedStartLine;
        assert.equal(sym.moduleScope, true, `expected moduleScope: true for ${id} ${sym.name}`);
        assert.equal(sym.standalone, true, `expected standalone: true for ${id} ${sym.name}`);
        assert.equal(
          sym.startLine,
          expectedStart,
          `expected startLine ${expectedStart} for ${id} ${sym.name}`,
        );
      }
    }
  }

  // Nested and partial declaration fixtures asserting `moduleScope: false` and/or `standalone: false`
  const negativeFixtures: Array<{
    grammar: Exclude<(typeof GRAMMAR_IDS)[number], "markdown_inline">;
    code: string;
    check: (syms: ServerOutlineSymbol[]) => void;
  }> = [
    {
      grammar: "typescript",
      code: 'router.get("/x", () => {\n  const inner = () => 1;\n  class Worker extends Base {\n    options = DEFAULTS;\n  }\n});\nexport const { a, b } = obj;\nexport const c = 1, d = 2;\nclass K {\n  static {\n    function staticBlockHelper() {}\n  }\n  constructor(private readonly p: number) {}\n}\n',
      check: (syms) => {
        assert.equal(syms.find((s) => s.name === "inner")?.moduleScope, false);
        const worker = syms.find((s) => s.name === "Worker");
        assert.equal(worker?.moduleScope, false);
        assert.equal(worker?.inherits, undefined);
        assert.equal(
          worker?.children.find((s) => s.name === "options")?.initializerIdent,
          undefined,
        );
        assert.equal(syms.find((s) => s.name === "a")?.standalone, false);
        assert.equal(syms.find((s) => s.name === "b")?.standalone, false);
        assert.equal(syms.find((s) => s.name === "c")?.standalone, false);
        assert.equal(syms.find((s) => s.name === "d")?.standalone, false);
        const kClass = syms.find((s) => s.name === "K");
        assert.equal(
          kClass?.children.find((s) => s.name === "staticBlockHelper")?.kind,
          "function",
        );
        const ctor = kClass?.children.find((s) => s.name === "constructor");
        assert.equal(ctor?.moduleScope, false);
        assert.equal(ctor?.children[0]?.standalone, false);
        assert.equal(ctor?.children[0]?.moduleScope, false);
      },
    },
    {
      grammar: "python",
      code: "if TYPE_CHECKING:\n    def helper(): pass\na, b = 1, 2\nx = y = 3\n",
      check: (syms) => {
        assert.equal(syms.find((s) => s.name === "helper")?.moduleScope, false);
        assert.equal(syms.find((s) => s.name === "a")?.standalone, false);
        assert.equal(syms.find((s) => s.name === "b")?.standalone, false);
        assert.equal(syms.find((s) => s.name === "x")?.standalone, false);
      },
    },
    {
      grammar: "go",
      code: "package a\nconst A, B = 1, 2\nconst (\n\tGroupedC = 1\n)\nvar (\n\tGroupedV = 2\n)\ntype (\n\tGroupedT int\n)\n",
      check: (syms) => {
        for (const s of syms) {
          assert.equal(s.standalone, false, `expected standalone: false for Go ${s.name}`);
        }
      },
    },
    {
      grammar: "cpp",
      code: "static const int A = 1, B = 2;\nnamespace N { void f() {} }\n",
      check: (syms) => {
        assert.equal(syms.find((s) => s.name === "A")?.standalone, false);
        assert.equal(syms.find((s) => s.name === "B")?.standalone, false);
        assert.equal(syms.find((s) => s.name === "N")?.children[0]?.moduleScope, false);
      },
    },
    {
      grammar: "csharp",
      code: "public class Box {\n  public const int A = 1, B = 2;\n}\n",
      check: (syms) => {
        const box = syms.find((s) => s.name === "Box")!;
        assert.equal(box.children.find((s) => s.name === "A")?.standalone, false);
        assert.equal(box.children.find((s) => s.name === "B")?.standalone, false);
      },
    },
    {
      grammar: "java",
      code: "public class Box {\n  public static final int A = 1, B = 2;\n}\n",
      check: (syms) => {
        const box = syms.find((s) => s.name === "Box")!;
        assert.equal(box.children.find((s) => s.name === "A")?.standalone, false);
        assert.equal(box.children.find((s) => s.name === "B")?.standalone, false);
      },
    },
    {
      grammar: "php",
      code: "<?php\nconst A = 1, B = 2;\nclass Box {\n  public int $x = 1, $y = 2;\n}\n",
      check: (syms) => {
        assert.equal(syms.find((s) => s.name === "A")?.standalone, false);
        assert.equal(syms.find((s) => s.name === "B")?.standalone, false);
        const box = syms.find((s) => s.name === "Box")!;
        assert.equal(box.children.find((s) => s.name === "x")?.standalone, false);
        assert.equal(box.children.find((s) => s.name === "y")?.standalone, false);
      },
    },
    {
      grammar: "bash",
      code: "export A=1 B=2\ndeclare -r C=3\n",
      check: (syms) => {
        for (const s of syms) {
          assert.equal(s.standalone, false, `expected standalone: false for Bash ${s.name}`);
        }
      },
    },
    {
      grammar: "ruby",
      code: "class Box\n  attr_reader :a, :b\n  def m; end\nend\n",
      check: (syms) => {
        const box = syms.find((s) => s.name === "Box")!;
        assert.equal(box.children.find((s) => s.name === "a")?.standalone, false);
        assert.equal(box.children.find((s) => s.name === "b")?.standalone, false);
        assert.equal(box.children.find((s) => s.name === "m")?.moduleScope, false);
      },
    },
  ];

  for (const neg of negativeFixtures) {
    const syms = await engine.extractOutline(neg.code, neg.grammar);
    assert.ok(syms && syms.length > 0);
    neg.check(syms);
  }

  // Documented C/C++ edge cases:
  // 1) Header include guards (`#ifndef UTIL_H ... #endif`) wrap enclosed declarations in
  //    `preproc_ifdef`, giving `moduleScope: false` on enclosed declarations. This is
  //    intentionally conservative because platform conditionals (`#ifdef _WIN32`) use the
  //    exact same `preproc_ifdef` AST node.
  const guardedHeaderOut = await engine.extractOutline(
    "#ifndef UTIL_H\n#define UTIL_H\nint guarded_fn(int x) { return x; }\n#endif\n",
    "cpp",
  );
  assert.equal(guardedHeaderOut?.find((s) => s.name === "guarded_fn")?.moduleScope, false);

  // 2) C++14 variable templates (`template <typename T> constexpr T ZERO = 0;`) are a known
  //    query gap because `cpp.scm` anchors `(declaration)` directly under `(translation_unit)`
  //    rather than `(template_declaration)`.
  const varTemplateOut = await engine.extractOutline(
    "template <typename T>\nconstexpr T ZERO = 0;\n",
    "cpp",
  );
  assert.deepEqual(varTemplateOut, []);

  // 3) TS/JS `@static` vs C `@modifier`:
  //    - TS `static` method has `static: true` and NO modifier range for `static`
  //    - C `static` function has a modifier range for `static` and no `static: true`
  const tsStaticOut = await engine.extractOutline(
    "export class Box {\n  public static compute(): number { return 1; }\n  static bareStatic(): number { return 2; }\n}\n",
    "typescript",
  );
  const tsBox = tsStaticOut?.find((s) => s.name === "Box");
  const tsCompute = tsBox?.children.find((s) => s.name === "compute");
  const tsBareStatic = tsBox?.children.find((s) => s.name === "bareStatic");
  assert.equal(tsCompute?.static, true);
  assert.deepEqual(tsCompute?.modifiers, [
    { startLine: 2, startColumn: 2, endLine: 2, endColumn: 8 },
  ]);
  assert.equal(tsBareStatic?.static, true);
  assert.equal(tsBareStatic?.modifiers, undefined);

  const cStaticOut = await engine.extractOutline("static int helper(int x) { return x; }\n", "c");
  const cHelper = cStaticOut?.find((s) => s.name === "helper");
  assert.equal(cHelper?.static, undefined);
  assert.deepEqual(cHelper?.modifiers, [
    { startLine: 1, startColumn: 0, endLine: 1, endColumn: 6 },
  ]);
});
