// The model's read-only view of a change: `read_file`, `grep` and `list_dir` over the two
// revisions a conversation is pinned to. Everything a tool is given comes from a model, which a
// hostile pull request can steer.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { repoTools } from "../src/ai/tools/repo.ts";
import type { ToolAnswer } from "../src/ai/tools/tool.ts";
import { RevisionMissingError, setGitLauncherForTests } from "../src/git.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { recordGitLaunches, recordGitSpawns } from "./helpers/gitSpawnLog.ts";
import {
  historyRepo,
  partialClone,
  skipIfGitFetchesRegardless,
} from "./helpers/historyFixtures.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";

const GONE = "1".repeat(40);

type Files = Record<string, string | null>;

const commitFiles = (dir: string, files: Files): string => {
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path);
    if (content === null) {
      rmSync(file);
      continue;
    }
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  }
  builderGit("-C", dir, "add", "-A");
  builderGit("-C", dir, "commit", "-qm", "change");
  return builderGit("-C", dir, "rev-parse", "HEAD");
};

/** A repository with a `before` and an `after` commit, and a way to call its tools. */
const change = (t: TestContext, before: Files, after: Files = {}) => {
  const dir = tmpDir(t, "purr-ai-tools-");
  builderGit("init", "-q", "-b", "main", dir);
  const repo = { dir, before: commitFiles(dir, { keep: "keep\n", ...before }), after: "" };
  repo.after = commitFiles(dir, { "after-marker": "x\n", ...after });
  return { repo, call: callerOf(repo) };
};

const callerOf =
  (repo: { dir: string; before: string; after: string }) =>
  (
    name: string,
    input: unknown,
    signal = new AbortController().signal,
    most?: number,
  ): Promise<ToolAnswer> => {
    const tool = repoTools(repo).find((candidate) => candidate.name === name);
    assert.ok(tool, `no tool ${name}`);
    return tool.call(input, signal, most);
  };

const ok = (text: string): ToolAnswer => ({ text, refused: false });

void test("read_file answers numbered lines of either side", async (t) => {
  const { call } = change(
    t,
    { "src/a.ts": "one\ntwo\n", "src/gone.ts": "deleted\n", "src/old.ts": "moved\n" },
    {
      "src/a.ts": "one\n2\nthree",
      "src/gone.ts": null,
      "src/old.ts": null,
      "src/new.ts": "moved\n",
    },
  );
  const read = (side: string, path: string) => call("read_file", { side, path });
  assert.deepEqual(await read("before", "src/a.ts"), ok("1\tone\n2\ttwo"));
  assert.deepEqual(await read("after", "./src/a.ts"), ok("1\tone\n2\t2\n3\tthree"));
  assert.deepEqual(await read("before", "src/gone.ts"), ok("1\tdeleted"));
  assert.deepEqual(await read("before", "src/old.ts"), ok("1\tmoved"));
  assert.deepEqual(await read("after", "src/new.ts"), ok("1\tmoved"));
  assert.deepEqual(await read("after", "src/gone.ts"), {
    text: "No file src/gone.ts on the after side.",
    refused: true,
  });
  assert.deepEqual(await read("after", "src"), {
    text: "src is a directory. Use list_dir.",
    refused: true,
  });
});

void test("read_file answers a range and says where to go on", async (t) => {
  const lines = Array.from({ length: 5000 }, (_, i) => `line ${String(i + 1)}`);
  const { call } = change(t, { "long.txt": `${lines.join("\n")}\n`, empty: "" });
  const read = (range: object) => call("read_file", { side: "before", path: "long.txt", ...range });
  assert.deepEqual(await read({ from: 4999 }), ok("4999\tline 4999\n5000\tline 5000"));
  assert.deepEqual(
    await read({ from: 2, to: 3 }),
    ok("2\tline 2\n3\tline 3\n[More lines follow. Read on from line 4.]"),
  );
  const whole = await read({});
  assert.ok(whole.text.endsWith("\n2000\tline 2000\n[More lines follow. Read on from line 2001.]"));
  assert.deepEqual(await read({ from: 6000 }), ok("[The file ends before line 6000.]"));
  assert.equal((await read({ from: 3, to: 2 })).refused, true);
  const empty = await call("read_file", { side: "before", path: "empty" });
  assert.deepEqual(empty, ok("[The file is empty.]"));
});

void test("an answer has no more bytes than its reader is shown", async (t) => {
  const lines = Array.from({ length: 1000 }, (_, at) => `語 ${String(at)} ${"語".repeat(20)}`);
  const names = Array.from({ length: 900 }, (_, at) => `many/語語語-${String(at)}`);
  const { call } = change(t, {
    "long.txt": `${lines.join("\n")}\n`,
    ...Object.fromEntries(names.map((name) => [name, "x\n"])),
  });
  const side = "before";
  const asked = async (name: string, input: object, most: number): Promise<string> => {
    const { text } = await call(name, { side, ...input }, undefined, most);
    assert.ok(Buffer.byteLength(text) <= most, `${name}: ${String(Buffer.byteLength(text))}`);
    return text;
  };
  const seen: string[] = [];
  let from = 1;
  for (let more = true; more;) {
    const text = await asked("read_file", { path: "long.txt", from }, 10_000);
    const next = /\n\[More lines follow\. Read on from line (\d+)\.\]$/.exec(text);
    seen.push(...text.split("\n").flatMap((line) => /^\d+\t(.*)$/.exec(line)?.[1] ?? []));
    more = next !== null;
    if (next) assert.ok(Number(next[1]) > from);
    from = Number(next?.[1]);
  }
  assert.deepEqual(seen, lines);
  assert.match(await asked("grep", { pattern: "語" }, 10_000), /\n\[More results follow\./);
  const listed: string[] = [];
  let entry = 1;
  for (let more = true; more;) {
    const page = await asked("list_dir", { path: "many", from: entry }, 10_000);
    const next = /\n\[More entries follow\. Go on with .* from: (\d+)\.\]$/.exec(page);
    listed.push(...page.split("\n").filter((line) => line.startsWith("語")));
    more = next !== null;
    if (next) assert.ok(Number(next[1]) > entry);
    entry = Number(next?.[1]);
  }
  assert.deepEqual(listed.map((name) => `many/${name}`).toSorted(), names.toSorted());
  assert.equal(
    await asked("list_dir", { path: "many", from: 901 }, 10_000),
    "[The directory ends before entry 901.]",
  );
  // Its first line is there whatever it takes: reading on from it would never end.
  const least = await call("read_file", { side, path: "long.txt" }, undefined, 1);
  assert.match(least.text, /^1\t語 0 .*\n\[More lines follow\. Read on from line 2\.\]$/);
});

void test("read_file bounds long lines and long answers, and shows no binary", async (t) => {
  const wide = `${"w".repeat(1500)}\n`;
  const { call } = change(t, {
    "min.js": `${"x".repeat(100_000)}\nafter\n`,
    "wide.txt": wide.repeat(100),
    "huge.txt": `${"y".repeat(6_000_000)}\n`,
    bin: "a\0b\n",
    "then-huge": `ok\n${"x".repeat(6_000_000)}\n`,
    "then-nul": "ok\na\0b\n",
  });
  const read = (path: string) => call("read_file", { side: "before", path });
  assert.deepEqual(await read("min.js"), ok(`1\t${"x".repeat(2000)}[line cut]\n2\tafter`));
  const { text } = await read("wide.txt");
  assert.ok(text.length < 61_000, `${String(text.length)} characters`);
  const shown = text.split("\n").length - 1;
  assert.ok(text.endsWith(`[More lines follow. Read on from line ${String(shown + 1)}.]`));
  assert.equal((await read("huge.txt")).refused, true);
  // What follows the lines asked for does not matter to them.
  assert.deepEqual(
    await call("read_file", { side: "before", path: "then-huge", to: 1 }),
    ok("1\tok\n[More lines follow. Read on from line 2.]"),
  );
  assert.deepEqual(
    await call("read_file", { side: "before", path: "then-nul", to: 1 }),
    ok("1\tok\n[More lines follow. Read on from line 2.]"),
  );
  assert.deepEqual(await read("bin"), { text: "bin is a binary file.", refused: true });
});

void test("grep finds a fixed string on one side, under the given paths", async (t) => {
  const { call } = change(
    t,
    { "src/a.ts": "a.b(1)\naxb(2)\n", "docs/a.md": "A.B(3)\n", "s*/x.ts": "a.b(4)\n" },
    { "src/a.ts": "changed\n" },
  );
  const grep = (input: object) => call("grep", { side: "before", ...input });
  assert.deepEqual(await grep({ pattern: "a.b(" }), ok("s*/x.ts:1:a.b(4)\nsrc/a.ts:1:a.b(1)"));
  assert.deepEqual(await grep({ pattern: "a.b(", paths: ["src/"] }), ok("src/a.ts:1:a.b(1)"));
  assert.deepEqual(await grep({ pattern: "a.b(", paths: ["s*"] }), ok("s*/x.ts:1:a.b(4)"));
  assert.deepEqual(
    await grep({ pattern: "a.b(", paths: ["docs"], ignoreCase: true }),
    ok("docs/a.md:1:A.B(3)"),
  );
  assert.deepEqual(
    await grep({ side: "after", pattern: "a.b(", paths: ["src"] }),
    ok("No matches."),
  );
  // A pattern is never read as an option, and never as several patterns.
  assert.deepEqual(await grep({ pattern: "--files-with-matches" }), ok("No matches."));
  assert.equal((await grep({ pattern: "a.b(\nkeep" })).refused, true);
  assert.equal((await grep({ pattern: "" })).refused, true);
});

void test("grep shows the lines around each match, groups apart", async (t) => {
  const lines = Array.from({ length: 12 }, (_, i) => `l${String(i + 1)}`);
  lines[3] = "hit";
  lines[9] = "hit";
  const { call } = change(t, { a: `${lines.join("\n")}\n`, b: "hit\nend\n" });
  const grep = (input: object) => call("grep", { side: "before", pattern: "hit", ...input });
  assert.deepEqual(
    await grep({ linesBefore: 1, linesAfter: 2 }),
    ok(
      "a:3:l3\na:4:hit\na:5:l5\na:6:l6\n--\na:9:l9\na:10:hit\na:11:l11\na:12:l12\n--\nb:1:hit\nb:2:end",
    ),
  );
  // Groups that touch are one, and matches alone are not set apart.
  const after = await grep({ paths: ["a"], linesBefore: 3, linesAfter: 2 });
  assert.equal(after.text.includes("--"), false);
  assert.deepEqual(await grep({}), ok("a:4:hit\na:10:hit\nb:1:hit"));
  assert.equal((await grep({ linesAfter: -1 })).refused, true);
  assert.equal((await grep({ linesAfter: 51 })).refused, true);
});

void test("grep counts the lines between groups in its bound", async (t) => {
  // Groups of three lines and a separator: 500 lines end on a separator, which is not shown alone.
  const { call } = change(t, { many: "x\nhit\nx\ny\n".repeat(200) });
  const input = { side: "before", pattern: "hit", linesBefore: 1, linesAfter: 1 };
  const lines = (await call("grep", input)).text.split("\n");
  assert.equal(lines.length, 500);
  assert.deepEqual(lines.slice(-2), [
    "many:499:x",
    "[More results follow. Narrow the pattern or the paths.]",
  ]);
});

void test("grep bounds how many lines, and how much of each, it answers", async (t) => {
  const { call } = change(t, {
    many: "hit\n".repeat(600),
    wide: `needle${"x".repeat(100_000)}\n`,
  });
  const many = (await call("grep", { side: "before", pattern: "hit" })).text.split("\n");
  assert.deepEqual(many.slice(499), [
    "many:500:hit",
    "[More results follow. Narrow the pattern or the paths.]",
  ]);
  const wide = await call("grep", { side: "before", pattern: "needle" });
  assert.deepEqual(wide, ok(`wide:1:needle${"x".repeat(494)}[line cut]`));
});

void test("list_dir says what each entry is", async (t) => {
  const { repo } = change(t, { "src/a.ts": "a\n", "src/deep/b.ts": "b\n" });
  symlinkSync("a.ts", join(repo.dir, "src/link"));
  const call = callerOf({ ...repo, after: commitFiles(repo.dir, {}) });
  const list = (path?: string) => call("list_dir", { side: "after", ...(path ? { path } : {}) });
  assert.deepEqual(await list("src/"), ok("a.ts\ndeep/\nlink (symlink)"));
  assert.deepEqual(await list(), ok("after-marker\nkeep\nsrc/"));
  assert.deepEqual(await list("."), ok("after-marker\nkeep\nsrc/"));
  assert.deepEqual(await list("./"), ok("after-marker\nkeep\nsrc/"));
  assert.equal((await list("/")).refused, true);
  assert.deepEqual(await list("nope"), {
    text: "No directory nope on the after side.",
    refused: true,
  });
});

void test("list_dir bounds how many entries it answers", async (t) => {
  const names = Array.from({ length: 1001 }, (_, i) => `d/f${String(i).padStart(4, "0")}`);
  const { call } = change(t, Object.fromEntries(names.map((name) => [name, "x"])));
  const lines = (await call("list_dir", { side: "before", path: "d" })).text.split("\n");
  assert.deepEqual(lines.slice(999), [
    "f0999",
    "[More entries follow. Go on with the same input and from: 1001.]",
  ]);
});

void test("no input reaches outside the two revisions", async (t) => {
  const { repo, call } = change(t, { "src/a.ts": "a\n" });
  // In the working tree, but in neither revision.
  writeFileSync(join(repo.dir, "untracked"), "secret\n");
  const spawned = recordGitSpawns(t);
  const refused: [string, object][] = [
    ["read_file", { side: "after", path: "/etc/passwd" }],
    ["read_file", { side: "after", path: "../outside" }],
    ["read_file", { side: "after", path: "src/../../outside" }],
    ["read_file", { side: "after", path: "a\0b" }],
    ["read_file", { side: "after", path: "" }],
    ["read_file", { side: "HEAD", path: "keep" }],
    ["read_file", { side: "after", path: "keep", rev: "HEAD" }],
    ["read_file", { side: "after", path: "keep", from: 0 }],
    ["grep", { side: "after", pattern: "a", paths: ["../x"] }],
    ["grep", { side: "after", pattern: "a\0b" }],
    ["read_file", { side: "after", path: "x".repeat(5000) }],
    ["grep", { side: "after", pattern: "x".repeat(5000) }],
    ["list_dir", { side: "after", path: ".." }],
    ["list_dir", { side: "after", path: ".git/../.." }],
  ];
  for (const [name, input] of refused) {
    assert.equal((await call(name, input)).refused, true, `${name} ${JSON.stringify(input)}`);
  }
  const long = await call("list_dir", { side: "after", ["k".repeat(100_000)]: 1 });
  assert.ok(long.refused && long.text.length < 3000, "a refusal is bounded too");
  assert.deepEqual(spawned, [], "refused before any git runs");
  assert.equal((await call("read_file", { side: "after", path: "untracked" })).refused, true);
  assert.equal((await call("read_file", { side: "after", path: ".git/config" })).refused, true);
  assert.deepEqual(await call("grep", { side: "after", pattern: "secret" }), ok("No matches."));
});

void test("a pruned revision ends the call instead of looking like a missing file", async (t) => {
  const { repo } = change(t, { a: "a\n" });
  const call = callerOf({ ...repo, before: GONE });
  const inputs: [string, object][] = [
    ["read_file", { side: "before", path: "a" }],
    ["grep", { side: "before", pattern: "a" }],
    ["list_dir", { side: "before" }],
  ];
  for (const [name, input] of inputs) {
    await assert.rejects(call(name, input), RevisionMissingError, name);
  }
});

void test("a revision held without all its objects ends the call too", async (t) => {
  const { repo } = change(t, { "src/deep/a.ts": "a\n", b: "b\n" });
  const drop = (spec: string): void => {
    const oid = builderGit("-C", repo.dir, "rev-parse", `${repo.before}:${spec}`);
    rmSync(join(repo.dir, ".git/objects", oid.slice(0, 2), oid.slice(2)));
  };
  const call = callerOf(repo);
  drop("b");
  await assert.rejects(call("read_file", { side: "before", path: "b" }), RevisionMissingError);
  await assert.rejects(call("grep", { side: "before", pattern: "zzz" }), RevisionMissingError);
  drop("src/deep");
  const inputs: [string, object][] = [
    ["read_file", { side: "before", path: "src/deep/a.ts" }],
    ["list_dir", { side: "before", path: "src/deep" }],
    ["list_dir", { side: "before", path: "src/deep/deeper" }],
    ["grep", { side: "before", pattern: "zzz", paths: ["src"] }],
  ];
  for (const [name, input] of inputs) {
    await assert.rejects(call(name, input), RevisionMissingError, JSON.stringify(input));
  }
  // What the clone still holds can still be read.
  assert.deepEqual(await call("read_file", { side: "before", path: "keep" }), ok("1\tkeep"));
});

void test("a revision held without its root directory ends the call too", async (t) => {
  const { repo } = change(t, { a: "a\n" });
  const oid = builderGit("-C", repo.dir, "rev-parse", `${repo.before}^{tree}`);
  rmSync(join(repo.dir, ".git/objects", oid.slice(0, 2), oid.slice(2)));
  const call = callerOf(repo);
  const inputs: [string, object][] = [
    ["read_file", { side: "before", path: "a" }],
    ["grep", { side: "before", pattern: "a" }],
    ["list_dir", { side: "before" }],
  ];
  for (const [name, input] of inputs) {
    await assert.rejects(call(name, input), RevisionMissingError, name);
  }
});

void test("every read tells git to fetch nothing", async (t) => {
  const { call } = change(t, { "src/a.ts": "a\n" });
  const launches = recordGitLaunches(t);
  await call("read_file", { side: "before", path: "src/a.ts" });
  await call("grep", { side: "before", pattern: "a" });
  await call("list_dir", { side: "before", path: "src" });
  assert.ok(launches.length > 0);
  const fetching = launches.filter(({ env }) => env?.GIT_NO_LAZY_FETCH !== "1");
  assert.deepEqual(
    fetching.map(({ args }) => args),
    [],
  );
});

void test("what a partial clone lacks is missing, not fetched", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const origin = historyRepo(t);
  const rev = origin.commit({ "src/a.ts": "one();\n" }, "a");
  const dir = partialClone(t, origin);
  const trace = join(tmpDir(t, "purr-ai-trace-"), "trace");
  withEnv(t, { GIT_TRACE: trace });
  const call = callerOf({ dir, before: rev, after: rev });
  const read = call("read_file", { side: "after", path: "src/a.ts" });
  await assert.rejects(read, RevisionMissingError);
  await assert.rejects(call("grep", { side: "after", pattern: "one" }), RevisionMissingError);
  assert.deepEqual(await call("list_dir", { side: "after", path: "src" }), ok("a.ts"));
  assert.doesNotMatch(readFileSync(trace, "utf8"), /run_command: git.* fetch|built-in: git fetch/);
});

void test("a git that fails is not a missing revision", async (t) => {
  const { call } = change(t, { a: "a\n" });
  const restore = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (_args, options) =>
      spawn("/bin/sh", ["-c", "echo 'fatal: out of memory' >&2; exit 128"], options),
  }));
  t.after(restore);
  const inputs: [string, object][] = [
    ["read_file", { side: "before", path: "a" }],
    ["grep", { side: "before", pattern: "a" }],
    ["list_dir", { side: "before" }],
  ];
  for (const [name, input] of inputs) {
    await assert.rejects(
      call(name, input),
      (error) => !(error instanceof RevisionMissingError) && /out of memory/.test(String(error)),
      name,
    );
  }
});

void test("an aborted call throws the abort's reason", async (t) => {
  const { call } = change(t, { a: "a\n" });
  const reason = new Error("stopped");
  const inputs: [string, object][] = [
    ["read_file", { side: "before", path: "a" }],
    ["grep", { side: "before", pattern: "a" }],
    ["list_dir", { side: "before" }],
  ];
  for (const [name, input] of inputs) {
    await assert.rejects(call(name, input, AbortSignal.abort(reason)), (e) => e === reason, name);
  }
});

void test("a call aborted while git runs stops that git", async (t) => {
  const { call } = change(t, { a: "a\n" });
  const reason = new Error("stopped");
  const inputs: [string, object, number][] = [
    ["read_file", { side: "before", path: "a" }, 3],
    ["grep", { side: "before", pattern: "a" }, 1],
    ["list_dir", { side: "before" }, 2],
  ];
  for (const [name, input, reads] of inputs) {
    // Whichever of the call's gits is running: it prints a byte and works on.
    for (let stalled = 1; stalled <= reads; stalled++) {
      const label = `${name}, git ${String(stalled)} of ${String(reads)}`;
      const controller = new AbortController();
      let started = 0;
      let reading: ChildProcess | undefined;
      const restore = setGitLauncherForTests((base) => ({
        ...base,
        spawn: (args, options) => {
          if (++started !== stalled) return base.spawn(args, options);
          reading = spawn("/bin/sh", ["-c", "printf x; exec sleep 5"], options);
          reading.stdout!.once("data", () => controller.abort(reason));
          return reading;
        },
      }));
      try {
        await assert.rejects(call(name, input, controller.signal), (e) => e === reason, label);
        assert.equal(reading?.signalCode, "SIGTERM", label);
        assert.equal(started, stalled, label);
      } finally {
        restore();
      }
    }
  }
});

void test("each tool describes its input as a closed JSON schema", () => {
  const tools = repoTools({ dir: "/nowhere", before: GONE, after: GONE });
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["read_file", "grep", "list_dir"],
  );
  for (const { inputSchema, description } of tools) {
    assert.ok(description.length > 0);
    assert.equal(inputSchema.type, "object");
    assert.equal(inputSchema.additionalProperties, false);
  }
  assert.deepEqual(tools[0]!.inputSchema.required, ["side", "path"]);
});
