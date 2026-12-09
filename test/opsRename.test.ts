import { test } from "node:test";
import assert from "node:assert/strict";

import { applyRenameIdentifier, createWasmGrammarProvider, type GrammarProvider } from "@purr/ops";

const enc = new TextEncoder();
const dec = new TextDecoder();

const textMap = (entries: Record<string, string>): Map<string, Uint8Array | null> => {
  const map = new Map<string, Uint8Array | null>();
  for (const [k, v] of Object.entries(entries)) {
    map.set(k, enc.encode(v));
  }
  return map;
};

const grammarsPromise = createWasmGrammarProvider();

void test("rename_id: renames TS/TSX value and type identifiers across multiple files while leaving strings, template text, object-property strings, and comments untouched", async () => {
  const grammars = await grammarsPromise;
  const tsSource = [
    "// Session should stay Session in comments",
    'import type { Session } from "./types.ts";',
    "export function useSession(Session: Session) {",
    '  const label = "Session";',
    "  const tmpl = `Session=${Session.id}`;",
    '  const obj = { "Session": 1, Session };',
    "  return { label, tmpl, obj };",
    "}",
    "",
  ].join("\n");

  const tsxSource = [
    "export interface SessionProps { value: Session }",
    "type Session = string;",
    "export function Badge({ value }: SessionProps) {",
    "  const Session = value;",
    "  return <span data-name='Session'>{Session}</span>;",
    "}",
    "",
  ].join("\n");

  const inputs = textMap({
    "src/a.ts": tsSource,
    "src/b.tsx": tsxSource,
  });
  await grammars.warm(["src/a.ts", "src/b.tsx"]);

  const res = applyRenameIdentifier(
    inputs,
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "Lease",
      targets: [{ path: "src/a.ts" }, { path: "src/b.tsx" }],
    },
    grammars,
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;

  assert.equal(
    dec.decode(res.outputs.get("src/a.ts")!),
    [
      "// Session should stay Session in comments",
      'import type { Lease } from "./types.ts";',
      "export function useSession(Lease: Lease) {",
      '  const label = "Session";',
      "  const tmpl = `Session=${Lease.id}`;",
      '  const obj = { "Session": 1, Lease };',
      "  return { label, tmpl, obj };",
      "}",
      "",
    ].join("\n"),
  );

  assert.equal(
    dec.decode(res.outputs.get("src/b.tsx")!),
    [
      "export interface SessionProps { value: Lease }",
      "type Lease = string;",
      "export function Badge({ value }: SessionProps) {",
      "  const Lease = value;",
      "  return <span data-name='Session'>{Lease}</span>;",
      "}",
      "",
    ].join("\n"),
  );

  assert.equal(res.summary.filesTouched, 2);
  assert.equal(res.summary.sitesRenamed, 9);
});

void test("rename_id: renames Python, Rust, and Go identifiers and preserves exact byte offsets outside identifier tokens", async () => {
  const grammars = await grammarsPromise;
  const py = "# Session comment\ndef run(Session):\n  return f'Session:{Session}'\n";
  const rs = "struct Session { val: i32 }\nfn get(s: Session) -> i32 {\n  s.val // Session\n}\n";
  const go =
    'package p\ntype Session struct{ X int }\nfunc f(s Session) string { return "Session" }\n';

  await grammars.warm(["a.py", "b.rs", "c.go"]);
  const res = applyRenameIdentifier(
    textMap({ "a.py": py, "b.rs": rs, "c.go": go }),
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "Lease",
      targets: [{ path: "a.py" }, { path: "b.rs" }, { path: "c.go" }],
    },
    grammars,
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;

  assert.equal(
    dec.decode(res.outputs.get("a.py")!),
    "# Session comment\ndef run(Lease):\n  return f'Session:{Lease}'\n",
  );
  assert.equal(
    dec.decode(res.outputs.get("b.rs")!),
    "struct Lease { val: i32 }\nfn get(s: Lease) -> i32 {\n  s.val // Session\n}\n",
  );
  assert.equal(
    dec.decode(res.outputs.get("c.go")!),
    'package p\ntype Lease struct{ X int }\nfunc f(s Lease) string { return "Session" }\n',
  );
});

void test("rename_id: range filter scopes rename to a single function body without touching sibling functions", async () => {
  const grammars = await grammarsPromise;
  const src = [
    "function first(count: number) {",
    "  return count + 1;",
    "}",
    "function second(count: number) {",
    "  return count + 2;",
    "}",
    "",
  ].join("\n");

  await grammars.warm(["a.ts"]);
  const res = applyRenameIdentifier(
    textMap({ "a.ts": src }),
    {
      kind: "rename_id",
      oldName: "count",
      newName: "total",
      targets: [{ path: "a.ts", range: [1, 3] }],
    },
    grammars,
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;

  assert.equal(
    dec.decode(res.outputs.get("a.ts")!),
    [
      "function first(total: number) {",
      "  return total + 1;",
      "}",
      "function second(count: number) {",
      "  return count + 2;",
      "}",
      "",
    ].join("\n"),
  );
  assert.equal(res.summary.sitesRenamed, 2);
});

void test("rename_id: fails closed when input has syntax errors (rootNode.hasError)", async () => {
  const grammars = await grammarsPromise;
  await grammars.warm(["broken.ts"]);
  const res = applyRenameIdentifier(
    textMap({ "broken.ts": "const x = ;\n" }),
    {
      kind: "rename_id",
      oldName: "x",
      newName: "y",
      targets: [{ path: "broken.ts" }],
    },
    grammars,
  );
  assert.equal(res.ok, false);
});

void test("rename_id: fails closed when newName is not a single valid identifier (e.g. 'a + b' or reserved keyword causing parse error)", async () => {
  const grammars = await grammarsPromise;
  await grammars.warm(["a.ts"]);

  const exprRes = applyRenameIdentifier(
    textMap({ "a.ts": "const x = 1;\nconsole.log(x);\n" }),
    {
      kind: "rename_id",
      oldName: "x",
      newName: "a + b",
      targets: [{ path: "a.ts" }],
    },
    grammars,
  );
  assert.equal(exprRes.ok, false);

  const kwRes = applyRenameIdentifier(
    textMap({ "a.ts": "const x = 1;\n" }),
    {
      kind: "rename_id",
      oldName: "x",
      newName: "return",
      targets: [{ path: "a.ts" }],
    },
    grammars,
  );
  assert.equal(kwRes.ok, false);

  // Also ensure postTree.rootNode.hasError fails closed even if token types look intact.
  const errorOnPostGrammars: GrammarProvider = {
    languageForPath: (p) => grammars.languageForPath(p),
    identifierNodeTypes: (l) => grammars.identifierNodeTypes(l),
    warm: (paths) => grammars.warm(paths),
    parse(path, source) {
      const tree = grammars.parse(path, source);
      if (!tree || !source.includes("postInvalid")) return tree;
      return new Proxy(tree, {
        get(target, prop) {
          if (prop === "rootNode") {
            return new Proxy(target.rootNode, {
              get(nodeTarget, nodeProp) {
                if (nodeProp === "hasError") return true;
                return Reflect.get(nodeTarget, nodeProp, nodeTarget);
              },
            });
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };

  const postErrRes = applyRenameIdentifier(
    textMap({ "a.ts": "const x = 1;\n" }),
    {
      kind: "rename_id",
      oldName: "x",
      newName: "postInvalid",
      targets: [{ path: "a.ts" }],
    },
    errorOnPostGrammars,
  );
  assert.equal(postErrRes.ok, false);
});

void test("rename_id: fails closed on unsupported file extensions (.txt, .unknown)", async () => {
  const grammars = await grammarsPromise;
  for (const path of ["notes.txt", "data.unknown"]) {
    const res = applyRenameIdentifier(
      textMap({ [path]: "foo bar\n" }),
      {
        kind: "rename_id",
        oldName: "foo",
        newName: "baz",
        targets: [{ path }],
      },
      grammars,
    );
    assert.equal(res.ok, false, `expected ${path} to fail closed`);
  }
});

void test("rename_id: reports preExistingTargetCount when newName already exists as an identifier in a touched file", async () => {
  const grammars = await grammarsPromise;
  await grammars.warm(["a.ts"]);
  const src = [
    "const target = 10;",
    "function run(oldId: number) {",
    "  return oldId + target;",
    "}",
    "",
  ].join("\n");

  const res = applyRenameIdentifier(
    textMap({ "a.ts": src }),
    {
      kind: "rename_id",
      oldName: "oldId",
      newName: "target",
      targets: [{ path: "a.ts" }],
    },
    grammars,
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.summary.preExistingTargetCount, 2);
});
