// The rest of a walkthrough: which files purr itself knows are mechanical, and by which rule. Each
// diff is of a real repository, read as the marks read it.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import { scopeDiffFiles } from "../src/marks.ts";
import { REST_WORDS, restOf, type RestKind } from "../src/walkthrough/rest.ts";
import { initRepo, sessionFor } from "./helpers/prServer.ts";
import { commitTree, type Commit } from "./helpers/reviewScenario.ts";

const NOTHING = { collapsed: [], notes: [], marks: [], acks: [] };

/** The rows of the last of `commits`, the first being the base, by their kinds. */
const rowsOf = async (
  t: TestContext,
  ...commits: Commit[]
): Promise<Partial<Record<RestKind, string[]>>> => {
  const root = initRepo(t, "purr-walk-rest-");
  const oids = commits.map((files, index) => commitTree(root, files, `c${String(index)}`));
  const session = sessionFor(root, oids, NOTHING);
  const revs = { base: oids.at(-2)!, head: oids.at(-1)! };
  const rows = await restOf(session, await scopeDiffFiles(session, revs, "shown"));
  return Object.fromEntries(rows.map(({ kind, paths }) => [kind, paths]));
};

/** The rows once each file of `paths` has a line changed. */
const edited = (t: TestContext, paths: readonly string[], base: Commit = {}) =>
  rowsOf(
    t,
    { ...Object.fromEntries(paths.map((path) => [path, "one\ntwo\n"])), ...base },
    Object.fromEntries(paths.map((path) => [path, "one\n2\n"])),
  );

/** The rows once `path` went from `before` to `after`. */
const changed = (t: TestContext, before: string, after: string, path = "a.ts") =>
  rowsOf(t, { [path]: before }, { [path]: after });

void test("lockfiles, generated names and what is not written here are known by name", async (t) => {
  const paths = [
    "api/user.pb.go",
    "app/yarn.lock",
    "dist/app.js",
    "go.sum",
    "lib/vendor/tool.go",
    "src/a.ts",
    "web/lib.min.js",
    "zz_generated_types.go",
  ];
  assert.deepEqual(await edited(t, paths), {
    lockfile: ["app/yarn.lock", "go.sum"],
    "generated-name": ["api/user.pb.go", "web/lib.min.js", "zz_generated_types.go"],
    vendored: ["dist/app.js", "lib/vendor/tool.go"],
  });
});

void test("scripts in build/, snapshots, and names that only look alike are read", async (t) => {
  const snapshots = ["__snapshots__/a.test.ts.snap", "b.snap", "vendor/__snapshots__/c.txt"];
  const others = ["build/release.sh", "db/schema.rb", "gradlew", "lock.ts", "src/vendor"];
  const attributes = { ".gitattributes": "*.snap linguist-generated\n" };
  assert.deepEqual(await edited(t, [...snapshots, ...others], attributes), {});
  // Nor is one that only has other whitespace, or another name, now or before.
  assert.deepEqual(await changed(t, "a\nb\n", "  a\nb\n", "b.snap"), {});
  const saved = "one\ntwo\nthree\nfour\nfive\n";
  for (const [from, to] of [
    ["a.snap", "b.snap"],
    ["a.txt", "a.snap"],
    ["__snapshots__/a.txt", "a.txt"],
  ] as const) {
    assert.deepEqual(await rowsOf(t, { [from]: saved }, { [from]: null, [to]: saved }), {}, to);
  }
});

void test("a file moved to a name of these was something else", async (t) => {
  const text = "one\ntwo\nthree\nfour\nfive\n";
  assert.deepEqual(
    await rowsOf(
      t,
      { "src/a.ts": text, "src/b.ts": text.toUpperCase() },
      { "src/a.ts": null, "vendor/a.ts": `${text}six\n`, "src/b.ts": null, "yarn.lock": "FIVE\n" },
    ),
    // `src/b.ts` is gone, and the lockfile is new.
    { lockfile: ["yarn.lock"] },
  );
});

void test("what .gitattributes called generated before the change is, by the name it had", async (t) => {
  const text = "one\ntwo\nthree\nfour\nfive\n";
  assert.deepEqual(
    await rowsOf(
      t,
      {
        ".gitattributes": "gen/** linguist-generated\nyarn.lock linguist-generated=false\n",
        "gen/a.ts": text,
        "gen/old.ts": text.toUpperCase(),
        "yarn.lock": text,
        "vendor/x.pb.go": text,
      },
      {
        "gen/a.ts": "one\n",
        "gen/new.ts": "new\n",
        "gen/old.ts": null,
        "out/old.ts": `${text.toUpperCase()}SIX\n`,
        "yarn.lock": "one\n",
      },
    ),
    { "generated-attribute": ["gen/a.ts", "gen/new.ts", "out/old.ts"] },
  );
});

void test("a file .gitattributes says is not generated can still be not written here", async (t) => {
  const attributes = { ".gitattributes": "*.pb.go linguist-generated=false\n" };
  assert.deepEqual(await edited(t, ["a.pb.go", "vendor/b.pb.go"], attributes), {
    vendored: ["vendor/b.pb.go"],
  });
});

void test("a change cannot call its own files generated, nor one of its commits the next one's", async (t) => {
  const base = { "a.ts": "one\n", "b.ts": "one\n" };
  const says = { ".gitattributes": "*.ts linguist-generated\n" };
  assert.deepEqual(await rowsOf(t, base, { ...says, "a.ts": "two\n" }), {});
  assert.deepEqual(await rowsOf(t, base, { ...says, "a.ts": "two\n" }, { "b.ts": "two\n" }), {});
});

void test("a file is whitespace only when each line keeps its words", async (t) => {
  const whitespace = { whitespace: ["a.ts"] };
  assert.deepEqual(await changed(t, "if (a) {\nb();\n}\n", "if (a) {\n  b();\n}\n"), whitespace);
  assert.deepEqual(await changed(t, "a   int\n", "a int \n"), whitespace);
  assert.deepEqual(await changed(t, "a\r\nb\r\n", "a\nb\n"), whitespace);
  assert.deepEqual(await changed(t, "a\nb", "a\nb\n"), whitespace);
  // Git pairs the brackets one line off.
  const nested = "{\n  {\n    a;\n    }\n  }\n";
  assert.deepEqual(await changed(t, nested, "{\n{\n  a;\n  }\n}\n"), whitespace);
});

void test("a change of more than whitespace is read, however it looks", async (t) => {
  for (const [before, after] of [
    // The same letters, but the text of the string is another.
    ['say("a b");\n', 'say("ab");\n'],
    ["a+b\n", "a + b\n"],
    ["one();\ntwo();\nthree();\n", "two();\nthree();\none();\n"],
    ["// no\ncall();\n", "// no call();\n"],
    ["a\nb\n", "a\n\nb\n"],
    ["a\u00a0b\n", "a b\n"],
    // At an end of the line they are no whitespace either, as git has it.
    ["\u00a0a\n", "a\n"],
    ["a\u00a0\n", "a\n"],
    ["\ufeffa\n", "a\n"],
    ["a\n", "a\ufeff\n"],
    ["x\n", " x\ny\n"],
  ] as const) {
    assert.deepEqual(await changed(t, before, after), {}, before);
  }
});

void test("where indentation is syntax, a file of whitespace is read", async (t) => {
  assert.deepEqual(await changed(t, "if a:\n  b()\nc()\n", "if a:\n  b()\n  c()\n", "a.py"), {});
  const text = "if a:\n  b()\n";
  assert.deepEqual(await rowsOf(t, { "a.txt": text }, { "a.txt": null, "a.py": ` ${text}` }), {});
});

void test("whitespace and a new mode or name are more than whitespace", async (t) => {
  const text = "one\ntwo\nthree\nfour\nfive\n";
  const base = { "a.sh": text, "b.ts": text.toUpperCase() };
  const both = { "b.ts": null, "c.ts": ` ${text.toUpperCase()}` };
  const root = initRepo(t, "purr-walk-rest-mode-");
  const oids = [commitTree(root, base, "base")];
  commitTree(root, { "a.sh": ` ${text}`, ...both }, "text");
  oids.push(commitTree(root, { "a.sh": { chmod: "+x" } }, "mode"));
  const session = sessionFor(root, oids, NOTHING);
  const files = await scopeDiffFiles(session, { base: oids[0]!, head: oids[1]! }, "shown");
  assert.equal(files.length, 2);
  assert.deepEqual(await restOf(session, files), []);
});

void test("a file is only renamed when its content and mode are the same", async (t) => {
  const text = "one\ntwo\nthree\nfour\nfive\n";
  assert.deepEqual(
    await rowsOf(
      t,
      { "a.ts": text, "b.ts": text.toUpperCase(), "c.ts": "c\n", "e.txt": "" },
      {
        "a.ts": null,
        "moved/a.ts": text,
        "b.ts": null,
        "moved/b.ts": `${text.toUpperCase()}SIX\n`,
        // Only its mode is another, and an empty file is new.
        "c.ts": { chmod: "+x" },
        "d.txt": "",
      },
    ),
    { renamed: ["moved/a.ts"] },
  );
  const root = initRepo(t, "purr-walk-rest-renamed-");
  const base = commitTree(root, { "a.ts": text }, "base");
  commitTree(root, { "a.ts": null, "b.ts": text }, "rename");
  const head = commitTree(root, { "b.ts": { chmod: "+x" } }, "mode");
  const session = sessionFor(root, [base, head], NOTHING);
  assert.deepEqual(
    await restOf(session, await scopeDiffFiles(session, { base, head }, "shown")),
    [],
  );
});

void test("without a base no file is one that attributes call generated, whatever its name", async (t) => {
  const root = initRepo(t, "purr-walk-rest-no-base-");
  const paths = ["constructor", "toString", "__proto__", "normal"];
  const all = (text: string): Commit =>
    Object.fromEntries([...paths, "yarn.lock"].map((path) => [path, text]));
  const oids = [commitTree(root, all("one\n"), "one"), commitTree(root, all("two\n"), "two")];
  const session = sessionFor(root, oids, NOTHING);
  const files = await scopeDiffFiles(session, { base: oids[0]!, head: oids[1]! }, "shown");
  assert.equal(files.length, 5);
  const only = [{ kind: "lockfile", paths: ["yarn.lock"] }];
  assert.deepEqual(await restOf({ base: null, dir: root }, files), only);
  assert.deepEqual(await restOf(session, files), only);
});

void test("the words of every rule are short and plain", () => {
  for (const { title, rule } of Object.values(REST_WORDS)) {
    assert.ok(title.split(" ").length <= 9, title);
    assert.ok(rule.split(" ").length <= 25, rule);
    assert.doesNotMatch(`${title} ${rule}`, /[\u2013\u2014]| - /);
  }
});
