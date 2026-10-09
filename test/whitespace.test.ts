import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { whitespaceSignificant } from "../src/whitespace.ts";
import { withLedger } from "./helpers/ledger.ts";

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

/**
 * One commit that changes only whitespace in every file: a TypeScript
 * reindent, a Python line dedented out of its `if`, a YAML line losing its
 * trailing spaces, and a Makefile recipe re-indented with spaces; plus a
 * TypeScript file with a real change next to a reindent.
 */
const buildFixture = (t: TestContext) => {
  const root = tmpDir(t, "purr-ws-lang-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  mkdirSync(join(root, "build"));
  writeFileSync(join(root, "a.ts"), "function f() {\n    return 1;\n}\n");
  writeFileSync(join(root, "edit.ts"), "function g() {\n    return 1;\n}\n");
  writeFileSync(join(root, "app.py"), "def run(flag):\n    if flag:\n        a()\n        b()\n");
  writeFileSync(join(root, "conf.yml"), "key: value  \n");
  writeFileSync(join(root, "build", "Makefile"), "all:\n\techo hi\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();
  writeFileSync(join(root, "a.ts"), "function f() {\n        return 1;\n}\n");
  writeFileSync(join(root, "edit.ts"), "function g() {\n  return 2;\n}\n");
  writeFileSync(join(root, "app.py"), "def run(flag):\n    if flag:\n        a()\n    b()\n");
  writeFileSync(join(root, "conf.yml"), "key: value\n");
  writeFileSync(join(root, "build", "Makefile"), "all:\n        echo hi\n");
  commit("whitespace");
  const head = shell(root, "git rev-parse HEAD").trim();
  return { root, base, head };
};

const sessionFor = async (root: string, base: string, head: string) => {
  const session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    pr: {} as import("../src/review.ts").Session["pr"],
    head,
    base,
    ...withLedger(
      { collapsed: [], notes: [], marks: [], acks: [], names: [] },
      { repo: "o/r", number: 1 },
    ),
    dir: root,
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  } as import("../src/review.ts").Session;
  const { resolvedScope } = await import("../src/scopeResolver.ts");
  return { session, scope: await resolvedScope(session, null) };
};

void test("whitespaceSignificant names the languages where indentation is syntax", () => {
  for (const path of ["app.py", "src/pkg/mod.pyi", "ci/deploy.yaml", ".github/w.yml", "Makefile"]) {
    assert.equal(whitespaceSignificant(path), true, path);
  }
  for (const path of ["build/GNUmakefile", "rules.mk", "Main.hs", "view.pug"]) {
    assert.equal(whitespaceSignificant(path), true, path);
  }
  for (const path of ["a.ts", "src/b.tsx", "README.md", "style.css", "python.txt", "Makefile.am"]) {
    assert.equal(whitespaceSignificant(path), false, path);
  }
});

void test("hiding whitespace keeps indentation changes in whitespace-significant files", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { session, scope } = await sessionFor(root, base, head);
  const { diffFor } = await import("../src/review.ts");

  const python = await diffFor(session, { scope, path: "app.py", ignoreWhitespace: true });
  assert.equal(python.files.length, 1, "the dedent out of the `if` still shows");
  assert.equal(python.files[0]!.whitespace, "indentation");
  assert.equal(python.whitespaceOnly, false);

  const makefile = await diffFor(session, {
    scope,
    path: "build/Makefile",
    ignoreWhitespace: true,
  });
  assert.equal(makefile.files.length, 1, "a recipe re-indented with spaces still shows");

  const yaml = await diffFor(session, { scope, path: "conf.yml", ignoreWhitespace: true });
  assert.deepEqual(yaml.files, [], "trailing whitespace is still hidden");
  assert.equal(yaml.whitespaceOnly, true);

  const typescript = await diffFor(session, { scope, path: "a.ts", ignoreWhitespace: true });
  assert.deepEqual(typescript.files, [], "a TypeScript reindent is hidden as before");
  assert.equal(typescript.whitespaceOnly, true);

  const edited = await diffFor(session, { scope, path: "edit.ts", ignoreWhitespace: true });
  assert.equal(edited.files[0]!.whitespace, "hidden");

  const shown = await diffFor(session, { scope, path: "app.py", ignoreWhitespace: false });
  assert.equal(shown.files[0]!.whitespace, undefined, "no tag while whitespace is shown");
});

void test("the whole scope's diff and shape split files by language, in git's order", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { session, scope } = await sessionFor(root, base, head);
  const { diffFor, shapeFor } = await import("../src/review.ts");

  const whole = await diffFor(session, { scope, ignoreWhitespace: true });
  assert.deepEqual(
    whole.files.map((file) => [file.path, file.whitespace]),
    [
      ["app.py", "indentation"],
      ["build/Makefile", "indentation"],
      ["edit.ts", "hidden"],
    ],
  );
  const all = await diffFor(session, { scope, ignoreWhitespace: false });
  assert.deepEqual(
    all.files.map((file) => file.path),
    ["a.ts", "app.py", "build/Makefile", "conf.yml", "edit.ts"],
  );

  const shape = await shapeFor(session, { scope, ignoreWhitespace: true });
  assert.deepEqual(
    shape.files.map((file) => file.path),
    ["app.py", "build/Makefile", "edit.ts"],
  );
});

void test("diffsFor and commitDiffFor apply the same per-language rule", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { session, scope } = await sessionFor(root, base, head);
  const { commitDiffFor, diffFor, diffsFor } = await import("../src/review.ts");
  const paths = ["a.ts", "app.py", "conf.yml", "edit.ts"];
  assert.deepEqual(
    await diffsFor(session, { scope, paths, ignoreWhitespace: true }),
    await Promise.all(
      paths.map((path) => diffFor(session, { scope, path, ignoreWhitespace: true })),
    ),
  );
  const commit = await commitDiffFor(root, head, { path: "app.py", ignoreWhitespace: true });
  assert.equal(commit.files.length, 1);
  assert.equal(commit.files[0]!.whitespace, "indentation");
  const wholeCommit = await commitDiffFor(root, head, { ignoreWhitespace: true });
  assert.deepEqual(
    wholeCommit.files.map((file) => file.path),
    ["app.py", "build/Makefile", "edit.ts"],
  );
});

/** Each file as [oldPath, path, status, hunk count, whitespace treatment]. */
const summary = (files: import("@purr/api-types").DiffFile[]) =>
  files.map((file) => [file.oldPath, file.path, file.status, file.hunks.length, file.whitespace]);

void test("a rename between the two sides stays one rename in the diff and the shape", async (t) => {
  const root = tmpDir(t, "purr-ws-rename-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  const body = "    call();\n".repeat(20);
  writeFileSync(join(root, "script.txt"), body);
  writeFileSync(join(root, "a.ts"), "function f() {\n    return 1;\n}\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();
  shell(root, "git mv script.txt script.py");
  writeFileSync(join(root, "a.ts"), "function f() {\n    return 2;\n}\n");
  commit("rename");
  const head = shell(root, "git rev-parse HEAD").trim();
  const { session, scope } = await sessionFor(root, base, head);
  const { commitDiffFor, diffFor, shapeFor } = await import("../src/review.ts");

  const own = await diffFor(session, { scope, path: "script.py", ignoreWhitespace: true });
  const whole = await diffFor(session, { scope, ignoreWhitespace: true });
  assert.deepEqual(summary(own.files), [["script.txt", "script.py", "renamed", 0, "indentation"]]);
  assert.deepEqual(summary(whole.files), [
    ["a.ts", "a.ts", "modified", 1, "hidden"],
    ["script.txt", "script.py", "renamed", 0, "indentation"],
  ]);

  const shape = await shapeFor(session, { scope, ignoreWhitespace: true });
  assert.deepEqual(
    shape.files.map((file) => [file.path, file.regions.length]),
    [
      ["a.ts", 4],
      ["script.py", 0],
    ],
  );

  const commitWhole = await commitDiffFor(root, head, { ignoreWhitespace: true });
  assert.deepEqual(summary(commitWhole.files), summary(whole.files));
});

/** Each changed row of a diff as [type, number on its side]. */
const changedRows = (files: import("@purr/api-types").DiffFile[]) =>
  files.flatMap((file) =>
    file.hunks.flatMap((hunk) =>
      hunk.lines.flatMap((line) =>
        line.type === "add"
          ? [["add", line.newNumber]]
          : line.type === "del"
            ? [["del", line.oldNumber]]
            : [],
      ),
    ),
  );

void test("a change hiding whitespace shows is the line the whitespace-sensitive diff changed", async (t) => {
  // Braces added around an `if` body: the new `    }` sits above an
  // existing `  }`. `git diff -w` cannot tell the closing braces apart and
  // calls the last `}` (line 7) added; the real diff adds line 5. Review
  // coverage reads the real diff, so a shown add at 7 could never be reviewed.
  const root = tmpDir(t, "purr-ws-align-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(
    join(root, "a.ts"),
    "function f() {\n  if (x) {\n    if (!y)\n      z();\n  }\n}\n",
  );
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();
  writeFileSync(
    join(root, "a.ts"),
    "function f() {\n  if (x) {\n    if (!y) {\n      z();\n    }\n  }\n}\n",
  );
  commit("braces");
  const head = shell(root, "git rev-parse HEAD").trim();
  const { session, scope } = await sessionFor(root, base, head);
  const { commitDiffFor, diffFor, diffsFor, shapeFor } = await import("../src/review.ts");
  const real = [
    ["del", 3],
    ["add", 3],
    ["add", 5],
  ];

  const own = await diffFor(session, { scope, path: "a.ts", ignoreWhitespace: true });
  assert.equal(own.files[0]!.whitespace, "hidden");
  assert.deepEqual(changedRows(own.files), real);
  // The rows keep their places and texts; the closing braces pair up again.
  assert.deepEqual(
    own.files[0]!.hunks[0]!.lines.slice(-4).map((line) => [
      line.oldNumber,
      line.newNumber,
      line.text,
    ]),
    [
      [4, 4, "      z();"],
      [null, 5, "    }"],
      [5, 6, "  }"],
      [6, 7, "}"],
    ],
  );
  assert.deepEqual(
    changedRows((await diffFor(session, { scope, ignoreWhitespace: true })).files),
    real,
  );
  assert.deepEqual(
    changedRows(
      (await diffsFor(session, { scope, paths: ["a.ts"], ignoreWhitespace: true }))[0]!.files,
    ),
    real,
  );
  assert.deepEqual(
    changedRows((await commitDiffFor(root, head, { path: "a.ts", ignoreWhitespace: true })).files),
    real,
  );
  const shape = await shapeFor(session, { scope, ignoreWhitespace: true });
  assert.equal(shape.files.length, 1);
});

void test("a change hiding whitespace cannot place on a real change is marked outside review", async (t) => {
  // `c` moves below `x y`, whose spacing changes. The real diff adds `x y`
  // (2) and removes `x  y` (3); -w pairs `x y` with `x  y` and calls `c`
  // removed and added. No re-pick places those, so they stay as git showed
  // them, marked outside review, and the real changes are not shown at all.
  const root = tmpDir(t, "purr-ws-outside-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "a.ts"), "\tc\nc\nx  y\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();
  writeFileSync(join(root, "a.ts"), "\tc\nx y\nc\n");
  commit("move");
  const head = shell(root, "git rev-parse HEAD").trim();
  const { session, scope } = await sessionFor(root, base, head);
  const { diffFor } = await import("../src/review.ts");

  const own = await diffFor(session, { scope, path: "a.ts", ignoreWhitespace: true });
  assert.deepEqual(
    own.files[0]!.hunks.flatMap((hunk) =>
      hunk.lines.map((line) => [line.type, line.oldNumber, line.newNumber, line.outsideReview]),
    ),
    [
      ["context", 1, 1, undefined],
      ["del", 2, null, true],
      ["context", 3, 2, undefined],
      ["add", null, 3, true],
    ],
  );
});
