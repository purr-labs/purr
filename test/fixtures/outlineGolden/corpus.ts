export interface GoldenRepoFileEntry {
  readonly path: string;
  readonly language: string;
}

export interface GoldenSyntheticFixture {
  readonly id: string;
  readonly language: string;
  readonly code: string;
}

/**
 * 20 compact repository files frozen at `192d78ec` (all <= 500 lines), chosen
 * for structural diversity across TypeScript, TSX, JavaScript, Rust, Markdown,
 * CSS, JSON, YAML, TOML, HTML, and Dockerfile (`memo`/`forwardRef` components,
 * HOF-wrapped constants, classes/interfaces, `const` object tables, Rust
 * structs/traits/impls, CSS `@media`/`@keyframes`, GitHub Actions YAML, etc.).
 */
export const GOLDEN_REPO_FILES: readonly GoldenRepoFileEntry[] = [
  // TSX memo / forwardRef / compound UI components
  { path: "web/src/ui/Menu/Menu.tsx", language: "tsx" },
  { path: "web/src/ui/Popover/Popover.tsx", language: "tsx" },
  { path: "web/src/components/SuggestionDiff.tsx", language: "tsx" },
  { path: "web/src/components/HunkSymbolLabel.tsx", language: "tsx" },

  // TypeScript HOF-wrapped constants, classes, const object tables, and queries
  { path: "src/parentMap.ts", language: "typescript" },
  { path: "src/prRelative.ts", language: "typescript" },
  { path: "src/coverage.ts", language: "typescript" },
  { path: "src/movedSinceReview.ts", language: "typescript" },
  { path: "web/src/lib/find.ts", language: "typescript" },
  { path: "src/appDispatch.ts", language: "typescript" },
  { path: "web/src/queries/symbols.ts", language: "typescript" },

  // JavaScript, Rust, Markdown, CSS, JSON, YAML, TOML, HTML, Dockerfile
  { path: "perf/fixture.mjs", language: "javascript" },
  { path: "desktop/src/main.rs", language: "rust" },
  { path: "docs/moved-code.md", language: "markdown" },
  { path: "web/src/styles/toolbar.css", language: "css" },
  { path: "package.json", language: "json" },
  { path: ".github/workflows/grammars.yml", language: "yaml" },
  { path: "desktop/Cargo.toml", language: "toml" },
  { path: "web/index.html", language: "html" },
  { path: "grammars/Dockerfile", language: "dockerfile" },
];

/**
 * Self-contained fixtures covering all 7 review regressions, adversarial probes,
 * and every outline grammar (`GRAMMAR_IDS` minus `markdown_inline`).
 */
export const GOLDEN_SYNTHETIC_FIXTURES: readonly GoldenSyntheticFixture[] = [
  // Regression 1: Swift visibility modifiers across all Swift declaration forms
  {
    id: "repro-1-swift-modifiers",
    language: "swift",
    code: [
      "@available(*, deprecated)",
      "public final class Store {",
      "  private let id: Int = 1",
      "  internal var count: Int = 0",
      "  public init() {}",
      "  public func reload() {}",
      "}",
      "public protocol Runnable {",
      "  func run()",
      "}",
      "private enum Mode {",
      "  case fast, safe",
      "}",
      "fileprivate struct Point {",
      "  public var x: Int = 0",
      "}",
      "open class Base {}",
      "public actor Worker {}",
      "public typealias StoreId = Int",
      "private func helper() {}",
    ].join("\n"),
  },

  // Regression 2a: Top-level and nested memo/forwardRef multiline function signatures
  {
    id: "repro-2a-tsx-memo-multiline",
    language: "tsx",
    code: [
      "export const Card = memo(",
      "  function Card({",
      "    title,",
      "  }: Props) {",
      "    return <div>{title}</div>;",
      "  }",
      ");",
      "export const FancyInput = React.forwardRef(",
      "  (",
      "    props: InputProps,",
      "    ref: ForwardedRef<HTMLInputElement>,",
      "  ) => {",
      "    return <input ref={ref} {...props} />;",
      "  },",
      ");",
    ].join("\n"),
  },

  // Regression 2b: HOF-wrapped constants (`create<State>((set) => ...)`)
  {
    id: "repro-2b-ts-hof-constant",
    language: "typescript",
    code: [
      "export const useStore = create<State>(",
      "  (set) => ({ count: 0 }),",
      ");",
      "export const action = withContext(",
      "  async (",
      "    ctx: Context,",
      "  ) => {",
      "    return ctx.id;",
      "  },",
      ");",
    ].join("\n"),
  },

  // Regression 3a: Python unpacking with attribute/subscript targets
  {
    id: "repro-3a-python-unpacking-lvalues",
    language: "python",
    code: [
      "u, obj.attr = pair",
      "v, d[0] = pair2",
      "[w, self.x, arr[1]] = pair3",
      "a, (b, c.prop) = nested_pair",
    ].join("\n"),
  },

  // Regression 3b: JS/TS destructuring with member/subscript targets
  {
    id: "repro-3b-js-destructuring-lvalues",
    language: "javascript",
    code: [
      "const [a, obj.prop, arr[0]] = list;",
      "const { x: target.field, y: plainY = 1 } = source;",
    ].join("\n"),
  },

  // Regression 4a: TS/JS invalid static base class expressions (`null`, `this.Base`, `super.Base`, call.member)
  {
    id: "repro-4a-ts-invalid-bases",
    language: "typescript",
    code: [
      "export class NullBase extends null {}",
      "export class ThisBase extends this.Base {}",
      "export class SuperBase extends super.Base {}",
      "export class CallMemberBase extends getFactory().Base {}",
      "export class ValidDottedBase extends ns.sub.Base<string> {}",
      "export class ValidSimpleBase extends Base<number> {}",
    ].join("\n"),
  },

  // Regression 4b: Python invalid static base class expressions (`123`, `True`, `None`, `"str"`, call.attr)
  {
    id: "repro-4b-python-invalid-bases",
    language: "python",
    code: [
      "class BadNum(123):",
      "    pass",
      "class BadBool(True):",
      "    pass",
      "class BadNone(None):",
      "    pass",
      'class BadStr("str"):',
      "    pass",
      "class BadCallAttr(get_pkg().Base):",
      "    pass",
      "class GoodDotted(pkg.sub.Base):",
      "    pass",
    ].join("\n"),
  },

  // Regression 5: Ruby `::` scope-resolution names vs `:symbol` in `attr_reader`
  {
    id: "repro-5-ruby-leading-colons",
    language: "ruby",
    code: [
      "class ::GlobalClient",
      '  attr_reader :host, "port"',
      "end",
      "module ::TopNamespace",
      "  class Nested::Service",
      "  end",
      "end",
    ].join("\n"),
  },

  // Regression 6: TS/JS `export default foo = () => {}`
  {
    id: "repro-6-ts-js-export-default-assign",
    language: "typescript",
    code: [
      "export default foo = (x: number) => {",
      "  return x;",
      "};",
      "export default (",
      "  y: number,",
      ") => {",
      "  return y;",
      "};",
    ].join("\n"),
  },

  // Regression 7: Markdown Setext headings inside an outer ATX section
  {
    id: "repro-7-markdown-setext-in-section",
    language: "markdown",
    code: ["# Title", "", "Intro", "", "Subheading", "----------", "", "Body text."].join("\n"),
  },

  // Per-grammar comprehensive fixtures across all 29 outline grammars
  {
    id: "grammar-typescript",
    language: "typescript",
    code: [
      'import DefaultClient, { run as runClient } from "./client";',
      'export { remoteA as aliasedA } from "./remote";',
      'export * from "./star";',
      'export * as ns from "./ns";',
      "export declare const DECLARED_A = 1, DECLARED_B = 2;",
      "export declare type UserId = string;",
      "export const IMMUTABLE = { a: 1, nested: { b: 2 }, fn: (x: number) => {\n  return x;\n} };",
      "@dec",
      "export abstract class BaseService extends RootService {",
      "  public static readonly VERSION = 1;",
      "  private field = IMMUTABLE;",
      "  static {",
      "    function helperInStatic() {}",
      "  }",
      "  constructor(private readonly max = IMMUTABLE, shadowed = 1) {}",
      "  abstract run(\n    x: number,\n  ): void;",
      "}",
      'describe("suite", () => {',
      '  it("test case", (\n    done,\n  ) => {',
      "    done();",
      "  });",
      "});",
    ].join("\n"),
  },
  {
    id: "grammar-tsx",
    language: "tsx",
    code: [
      "export const Widget = memo(function Widget({\n  label,\n}: { label: string }) {",
      "  return <span>{label}</span>;",
      "});",
    ].join("\n"),
  },
  {
    id: "grammar-javascript",
    language: "javascript",
    code: [
      'import pkg from "./pkg";',
      "export default foo = (\n  a,\n) => {\n  return a;\n};",
      "export class Pool extends BasePool {",
      "  static count = 0;",
      "  item = pkg;",
      "  #priv = () => {\n    return 1;\n  };",
      "}",
    ].join("\n"),
  },
  {
    id: "grammar-python",
    language: "python",
    code: [
      "import a.b",
      "import c.d as cd",
      "from .mod import X, Y as Z",
      "TOP = 1",
      "x = y = 2",
      "class Mode(Enum):",
      "    A = 1",
      "@dec",
      "class Svc(BaseSvc):",
      "    opt = TOP",
      "    def m(\n        self,\n    ):",
      "        # comment",
      "        return 1",
    ].join("\n"),
  },
  {
    id: "grammar-go",
    language: "go",
    code: [
      "package main",
      "const SoloConst = 1",
      "const MultiA, MultiB = 1, 2",
      "const (\n\tGroupConst = 3\n)",
      "var SoloVar = 1",
      "var (\n\tGroupVar = 2\n)",
      "type Server struct { Port int }",
      "type Runner interface { Run() }",
      "type (\n\tGroupType int\n)",
      "func (s *Server) Start(\n\tctx int,\n) error {\n\treturn nil\n}",
    ].join("\n"),
  },
  {
    id: "grammar-rust",
    language: "rust",
    code: [
      "pub const LIMIT: usize = 4;",
      "pub mod core {",
      "  pub static COUNT: usize = 0;",
      "  pub struct Box { pub v: usize }",
      "  pub enum State { Idle, Busy }",
      "  pub trait Run { fn step(&self); }",
      "  impl Box {",
      "    #[inline]",
      "    pub fn new() -> Self { Self { v: 0 } }",
      "  }",
      "}",
    ].join("\n"),
  },
  {
    id: "grammar-blood",
    language: "blood",
    code: [
      "namespace app.pool",
      "pub const LIMIT: u64 = 4",
      "@derive(Eq)",
      "pub struct Box<T> { v: T }",
      "pub enum State { Idle, Busy(u64) }",
      "pub trait Run { fn step(self: view Self) }",
      "impl Run for State { fn step(self: view Self) {} }",
      "pub service Clock { fn now() -> u64 }",
      "pub layer FixedClock: Clock { fn now() -> u64 { 1 } }",
      "pub fn Box.open<T>(\n  v: T,\n) -> Box<T> {\n  Box { v: v }\n}",
      'test "opens" {\n}',
    ].join("\n"),
  },
  {
    id: "grammar-java",
    language: "java",
    code: [
      "@Deprecated",
      "public class Service {",
      "  public static final int A = 1, B = 2;",
      "  private int solo = 3;",
      "  public enum Kind { FAST, SAFE }",
      "  public interface Hook { void onCall(); }",
      "  public Service() {}",
      "  protected void exec(\n    int x\n  ) {\n  }",
      "}",
    ].join("\n"),
  },
  {
    id: "grammar-kotlin",
    language: "kotlin",
    code: [
      "public const val MAX = 10",
      "public enum class Mode { FAST, SAFE }",
      "internal class Worker(val id: Int, plain: Int) {",
      "  private val state = 0",
      "  public fun run(\n    x: Int\n  ) {\n  }",
      "}",
    ].join("\n"),
  },
  {
    id: "grammar-csharp",
    language: "csharp",
    code: [
      "namespace App.Core {",
      "  [Serializable]",
      "  public class Repo {",
      "    public const int SOLO = 1;",
      "    public const int A = 1, B = 2;",
      "    private int _count = 0;",
      "    public int Total { get; set; }",
      "    public void Save() {}",
      "  }",
      "}",
    ].join("\n"),
  },
  {
    id: "grammar-c",
    language: "c",
    code: [
      "#define LIMIT 10",
      "typedef int (*cb_t)(int);",
      "struct Node { int id; char **tags, *name; void (*on_close)(int); };",
      "static int solo = 1;",
      "static const int A = 1, B = 2;",
      "int proto(int x);",
      "static int compute(\n  int x\n) {\n  return x;\n}",
    ].join("\n"),
  },
  {
    id: "grammar-cpp",
    language: "cpp",
    code: [
      "namespace eng {",
      "  template <typename T>",
      "  class Box {",
      "  public:",
      "    T val;",
      "    void open() {}",
      "  };",
      "  static int A = 1, B = 2;",
      "  void Box::close() {}",
      "}",
    ].join("\n"),
  },
  {
    id: "grammar-ruby",
    language: "ruby",
    code: [
      "TIMEOUT = 10",
      "module ::Purr",
      "  class Client",
      "    attr_reader :solo",
      "    attr_accessor :a, :b",
      "    @@count = 0",
      "    def run(\n      x\n    )",
      "      # comment",
      "      x",
      "    end",
      "    def self.boot; end",
      "  end",
      "end",
    ].join("\n"),
  },
  {
    id: "grammar-php",
    language: "php",
    code: [
      "<?php",
      "namespace App;",
      "const SOLO = 1;",
      "const A = 1, B = 2;",
      "define('PORT', 8080);",
      "class Svc {",
      "  public const K = 1;",
      "  private int $solo = 0;",
      "  public int $x = 1, $y = 2;",
      "  public function handle() {}",
      "}",
    ].join("\n"),
  },
  {
    id: "grammar-php_only",
    language: "php_only",
    code: "const MAX = 1;\nfunction run() {}\n",
  },
  {
    id: "grammar-swift",
    language: "swift",
    code: [
      "@available(*, deprecated)",
      "public class Worker {",
      "  private var retries = 3",
      "  public init() {}",
      "  public func step() {}",
      "}",
    ].join("\n"),
  },
  {
    id: "grammar-bash",
    language: "bash",
    code: [
      "PLAIN=1",
      "export SOLO=2",
      "export MULTI_A=1 MULTI_B=2",
      "declare -r FLAG_VAR=3",
      "run_task() {",
      "  local inner=1",
      "  echo $inner",
      "}",
    ].join("\n"),
  },
  {
    id: "grammar-sql",
    language: "sql",
    code: [
      "CREATE TABLE items (",
      "  id BIGINT PRIMARY KEY,",
      "  title TEXT",
      ");",
      "CREATE VIEW active_items AS SELECT * FROM items;",
      "CREATE INDEX idx_items_title ON items (title);",
    ].join("\n"),
  },
  {
    id: "grammar-graphql",
    language: "graphql",
    code: [
      "type User { id: ID! }",
      "extend type User { email: String }",
      "interface Node { id: ID! }",
      "enum Role { ADMIN USER }",
      "input Filter { limit: Int }",
      "query GetUser { user { id } }",
    ].join("\n"),
  },
  {
    id: "grammar-css",
    language: "css",
    code: [
      ".btn,\n.link\n{\n  color: red;\n}",
      "@media (max-width: 600px) {\n  .btn { color: blue; }\n}",
      "@supports (display: grid) {\n  .grid { display: grid; }\n}",
      "@keyframes spin {\n  from { opacity: 0; }\n}",
    ].join("\n"),
  },
  {
    id: "grammar-scss",
    language: "scss",
    code: [
      "$gap: 8px;",
      "@mixin row() {\n  display: flex;\n}",
      "@function dbl($x) {\n  @return $x * 2;\n}",
      ".box {\n  &:hover { color: red; }\n}",
    ].join("\n"),
  },
  {
    id: "grammar-dockerfile",
    language: "dockerfile",
    code: [
      "ARG BASE_TAG=20",
      "FROM node:20 AS build",
      "WORKDIR /app",
      "# trailing comment before next stage",
      "FROM node:20-slim AS runtime",
      "COPY --from=build /app /app",
    ].join("\n"),
  },
  {
    id: "grammar-make",
    language: "makefile",
    code: "CC = gcc\nbuild:\n\t$(CC) main.c\ntest: build\n\t./a.out\n",
  },
  {
    id: "grammar-markdown",
    language: "markdown",
    code: "# H1\n\nText\n\n## H2\n\nMore text\n",
  },
  {
    id: "grammar-html",
    language: "html",
    code: '<div id="root">\n  <input id="query">\n  <span class="none">hi</span>\n  <br id="self" />\n</div>\n',
  },
  {
    id: "grammar-xml",
    language: "xml",
    code: '<project id="p1">\n  <step id="s1" />\n</project>\n',
  },
  {
    id: "grammar-json",
    language: "json",
    code: '{\n  "name": "purr",\n  "nested": {\n    "ok": true\n  }\n}\n',
  },
  {
    id: "grammar-yaml",
    language: "yaml",
    code: "name: purr\n'it''s':\n  \"escaped\\nkey\": true\n",
  },
  {
    id: "grammar-toml",
    language: "toml",
    code: [
      'title = "Purr"',
      "[[products]]",
      'name = "Hammer"',
      "[products.sub]",
      "ignored = 1",
      "[project]",
      "meta = { a = 1 }",
    ].join("\n"),
  },
  {
    id: "grammar-ini",
    language: "ini",
    code: "root = 1\n[section]\nkey = val\n",
  },
];
