import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { parseSync } from "oxc-parser";

const ROOT = new URL("..", import.meta.url).pathname;

interface AstNode {
  type: string;
  start: number;
  end: number;
  parent?: AstNode;
  [k: string]: unknown;
}

const walkTsFiles = (dir: string): string[] => {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results.toSorted();
};

const isAstNode = (n: unknown): n is AstNode => {
  if (typeof n !== "object" || n === null) return false;
  return "type" in n && typeof (n as { type?: unknown }).type === "string";
};

const walk = (node: unknown, parent: AstNode | undefined, cb: (n: AstNode) => void): void => {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, parent, cb);
    return;
  }
  if (!isAstNode(node)) return;
  node.parent = parent;
  cb(node);
  for (const key in node) {
    if (
      key === "parent" ||
      key === "type" ||
      key === "loc" ||
      key === "range" ||
      key === "start" ||
      key === "end"
    )
      continue;
    walk(node[key], node, cb);
  }
};

const ALLOWED_CURRENT_WHITESPACE_MODE: Record<string, Set<string>> = {
  "src/review.ts": new Set(["fn:syncViewed", "fn:importViewedStates"]),
  "src/reviewWrites.ts": new Set([
    "fn:prepareReviewWrite",
    "fn:undoReviewWriteNow",
    "fn:applyCarryOverNow",
  ]),
  "src/server.ts": new Set([
    "route:GET session",
    // A change route's request: its mode, read once at the change route entry.
    "fn:serveChange",
    "route:GET range",
    "route:POST refresh",
    "route:GET marks",
    "route:GET /api/whitespace-mode",
    "route:PUT /api/whitespace-mode",
  ]),
  "bin/purr.ts": new Set(["fn:printStatus"]),
};

const ALLOWED_LOAD_WHITESPACE_MODE: Record<string, Set<string>> = {
  "src/server.ts": new Set(["fn:startServer"]),
  "bin/purr.ts": new Set(["fn:main"]),
};

const FRESHNESS_CHECKS = new Set([
  "fn:prepareReviewWrite",
  "fn:undoReviewWriteNow",
  "route:PUT /api/whitespace-mode",
]);

interface Violation {
  file: string;
  lineNum: number;
  symbol: string;
  scope: string;
  line: string;
  reason: string;
}

const findViolations = (
  files: { relFile: string; content: string }[],
  symbolName: "currentWhitespaceMode" | "loadWhitespaceMode",
  allowedMap: Record<string, Set<string>>,
): Violation[] => {
  const violations: Violation[] = [];

  for (const { relFile, content } of files) {
    if (relFile === "src/whitespaceMode.ts") continue;

    const parsed = parseSync(relFile, content, { lang: "ts", sourceType: "module" });
    if (parsed.errors && parsed.errors.length > 0) {
      violations.push({
        file: relFile,
        lineNum: 1,
        symbol: symbolName,
        scope: "file",
        line: "",
        reason: `parse error: ${parsed.errors[0]?.message}`,
      });
      continue;
    }
    const ast = parsed.program as unknown;

    walk(ast, undefined, (node: AstNode) => {
      if (node.type === "Identifier" && node.name === symbolName) {
        let isImport = false;
        let parent = node.parent;
        while (parent) {
          if (parent.type === "ImportDeclaration" || parent.type === "ImportSpecifier") {
            isImport = true;
            break;
          }
          parent = parent.parent;
        }
        if (isImport) return;

        let current = node.parent;
        let fnNode: AstNode | null = null;
        while (current) {
          if (
            current.type === "ArrowFunctionExpression" ||
            current.type === "FunctionExpression" ||
            current.type === "FunctionDeclaration"
          ) {
            fnNode = current;
            break;
          }
          current = current.parent;
        }

        let scopeName = "anonymous";
        if (fnNode) {
          // A change route's handler is wrapped in `changeRoute(...)`: its route is the call's key.
          const wrapped =
            fnNode.parent?.type === "CallExpression" &&
            isAstNode(fnNode.parent.callee) &&
            fnNode.parent.callee.type === "Identifier" &&
            fnNode.parent.callee.name === "changeRoute";
          const direct = wrapped ? fnNode.parent?.parent : fnNode.parent;
          // A route table entry's handler sits under its provider's key (`github: { session }`,
          // `local: { read }`): its route is the entry's key.
          const provider = direct?.parent?.parent;
          const entry = provider?.parent?.parent;
          const nested =
            direct?.type === "Property" &&
            provider?.type === "Property" &&
            isAstNode(provider.key) &&
            provider.key.type === "Identifier" &&
            (provider.key.name === "github" || provider.key.name === "local") &&
            entry?.type === "Property" &&
            isAstNode(entry.key) &&
            entry.key.type === "Literal";
          const fnParent = nested ? entry : direct;
          if (
            fnParent &&
            fnParent.type === "VariableDeclarator" &&
            isAstNode(fnParent.id) &&
            fnParent.id.type === "Identifier"
          ) {
            scopeName = `fn:${String(fnParent.id.name)}`;
          } else if (
            fnNode.type === "FunctionDeclaration" &&
            isAstNode(fnNode.id) &&
            fnNode.id.type === "Identifier"
          ) {
            scopeName = `fn:${String(fnNode.id.name)}`;
          } else if (fnParent && fnParent.type === "Property") {
            if (
              isAstNode(fnParent.key) &&
              fnParent.key.type === "Literal" &&
              typeof fnParent.key.value === "string"
            ) {
              scopeName = `route:${fnParent.key.value}`;
            } else if (isAstNode(fnParent.key) && fnParent.key.type === "Identifier") {
              scopeName = `method:${String(fnParent.key.name)}`;
            }
          } else if (
            fnParent &&
            fnParent.type === "MethodDefinition" &&
            isAstNode(fnParent.key) &&
            fnParent.key.type === "Identifier"
          ) {
            scopeName = `method:${String(fnParent.key.name)}`;
          }
        }

        const allowedScopes = allowedMap[relFile];
        const isAllowed = allowedScopes?.has(scopeName);

        let reason: string | null = null;
        if (!isAllowed) {
          if (scopeName === "anonymous") {
            reason = "inside a callback";
          } else {
            reason = "not an entry point";
          }
        } else if (symbolName === "currentWhitespaceMode" && !FRESHNESS_CHECKS.has(scopeName)) {
          let hasAwait = false;

          const findAwait = (n: AstNode) => {
            if (n.type === "AwaitExpression") {
              if (n.end < node.start) {
                hasAwait = true;
              }
            }
            if (
              n !== fnNode &&
              (n.type === "ArrowFunctionExpression" ||
                n.type === "FunctionExpression" ||
                n.type === "FunctionDeclaration")
            ) {
              return;
            }
            for (const key in n) {
              if (
                key === "parent" ||
                key === "type" ||
                key === "loc" ||
                key === "range" ||
                key === "start" ||
                key === "end"
              )
                continue;
              const child = n[key];
              if (Array.isArray(child)) {
                for (const c of child) {
                  if (isAstNode(c)) findAwait(c);
                }
              } else if (isAstNode(child)) {
                findAwait(child);
              }
            }
          };

          if (fnNode && fnNode.body) {
            if (isAstNode(fnNode.body)) findAwait(fnNode.body);
          }

          if (hasAwait) {
            reason = "after an await";
          }
        }

        if (reason) {
          const line = content.slice(0, node.start).split("\n").length - 1;
          const lineText = content.split("\n")[line] || "";
          violations.push({
            file: relFile,
            lineNum: line + 1,
            symbol: symbolName,
            scope: scopeName,
            line: lineText.trim(),
            reason,
          });
        }
      }
    });
  }

  return violations;
};

const getFiles = (dir: string) => {
  const filePaths = walkTsFiles(dir);
  return filePaths.map((f) => ({
    relFile: relative(ROOT, f),
    content: readFileSync(f, "utf8"),
  }));
};

void test("currentWhitespaceMode is only invoked at explicit entry points and freshness checks", () => {
  const allFiles = [...getFiles(join(ROOT, "src")), ...getFiles(join(ROOT, "bin"))];

  const violations = findViolations(
    allFiles,
    "currentWhitespaceMode",
    ALLOWED_CURRENT_WHITESPACE_MODE,
  );

  assert.deepEqual(
    violations,
    [],
    `Found unauthorized calls to currentWhitespaceMode:\n${violations
      .map((v) => `  ${v.file}:${v.lineNum} in ${v.scope} (${v.reason}) -> ${v.line}`)
      .join("\n")}`,
  );
});

void test("loadWhitespaceMode is only invoked at process entry points (boot, CLI)", () => {
  const allFiles = [...getFiles(join(ROOT, "src")), ...getFiles(join(ROOT, "bin"))];

  const violations = findViolations(allFiles, "loadWhitespaceMode", ALLOWED_LOAD_WHITESPACE_MODE);

  assert.deepEqual(
    violations,
    [],
    `Found unauthorized calls to loadWhitespaceMode:\n${violations
      .map((v) => `  ${v.file}:${v.lineNum} in ${v.scope} (${v.reason}) -> ${v.line}`)
      .join("\n")}`,
  );
});

void test("findViolations rejects reads inside an inner callback", () => {
  const content = `
    export const myFn = () => {
      someCall(async (s) => {
        const mode = currentWhitespaceMode();
      });
    };
  `;
  const violations = findViolations(
    [{ relFile: "src/server.ts", content }],
    "currentWhitespaceMode",
    { "src/server.ts": new Set(["fn:myFn"]) },
  );
  assert.equal(violations.length, 1);
  assert.equal(violations[0]?.reason, "inside a callback");
});

void test("findViolations rejects reads after an await", () => {
  const content = `
    export const myFn = async () => {
      await something();
      const mode = currentWhitespaceMode();
    };
  `;
  const violations = findViolations(
    [{ relFile: "src/server.ts", content }],
    "currentWhitespaceMode",
    { "src/server.ts": new Set(["fn:myFn"]) },
  );
  assert.equal(violations.length, 1);
  assert.equal(violations[0]?.reason, "after an await");
});

void test("closed .finally and arrow param default before read NO violation", () => {
  const content = `
    export const myFn = (ms = () => doSomething()) => {
      promise.finally(() => close());
      const mode = currentWhitespaceMode();
    };
  `;
  const violations = findViolations(
    [{ relFile: "src/server.ts", content }],
    "currentWhitespaceMode",
    { "src/server.ts": new Set(["fn:myFn"]) },
  );
  assert.deepEqual(violations, []);
});

void test("findViolations fails on unparseable file", () => {
  const content = `
    export const myFn = () => {
      const mode = currentWhitespaceMode();
      this is not valid typescript
    };
  `;
  const violations = findViolations(
    [{ relFile: "src/server.ts", content }],
    "currentWhitespaceMode",
    { "src/server.ts": new Set(["fn:myFn"]) },
  );
  assert.equal(violations.length, 1);
  assert.match(violations[0]?.reason || "", /^parse error: /);
});
