// The shown diff's repair (src/realign.ts, src/shownDiff.ts): code wrapped one
// level deeper must sit beside itself, and git's identifying anchors must hold.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { DiffFile, DiffLine } from "@purr/api-types";
import * as git from "../src/git.ts";
import { hideWhitespace } from "../src/hideWhitespace.ts";
import { collectDiffFiles } from "../src/moveWorker.ts";
import { scopeDiffFiles } from "../src/marks.ts";
import { mayRealign, MIN_GAIN, realign } from "../src/realign.ts";
import { diffFor } from "../src/review.ts";
import { resolvedScope } from "../src/scopeResolver.ts";
import { shownDiffFiles } from "../src/shownDiff.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { EXTRACTION_AFTER, EXTRACTION_BEFORE } from "./helpers/extractionFixture.ts";

const sh = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

interface Diffs {
  root: string;
  oids: [string, string];
  raw: (context: number) => Promise<string>;
}

type Files = Record<string, string>;

const commitBoth = (t: TestContext, before: string, after: string, path = "a.ts"): Diffs =>
  commitFiles(t, { [path]: before }, { [path]: after });

const commitFiles = (t: TestContext, before: Files, after: Files): Diffs => {
  const root = tmpDir(t, "purr-realign-");
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  const commit = (files: Files): string => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
    sh(root, "add", "-A");
    sh(root, "commit", "-q", "--allow-empty", "-m", "c");
    return sh(root, "rev-parse", "HEAD");
  };
  const oids: [string, string] = [commit(before), commit(after)];
  const raw = async (context: number): Promise<string> => {
    const text = await git.rawDiffOrNull({ base: oids[0], head: oids[1], context, dir: root });
    assert.ok(text !== null);
    return text;
  };
  return { root, oids, raw };
};

const shown = async (diffs: Diffs, context = 3): Promise<DiffFile> => {
  const [file] = await shownDiffFiles(await diffs.raw(context), { context, dir: diffs.root });
  assert.ok(file);
  return file;
};

const NO_NEWLINE = "No newline at end of file";

/** `[old, new]` for every unchanged row. */
const pairs = (file: DiffFile): [number, number][] =>
  file.hunks.flatMap((h) =>
    h.lines.flatMap((l): [number, number][] =>
      l.type === "context" ? [[l.oldNumber!, l.newNumber!]] : [],
    ),
  );

const changed = (file: DiffFile): string[] =>
  file.hunks.flatMap((h) =>
    h.lines.flatMap((l) =>
      l.type === "del" ? [`-${l.oldNumber}`] : l.type === "add" ? [`+${l.newNumber}`] : [],
    ),
  );

const NAMES = ["cancel", "refund", "approve", "archive", "restore", "publish"];
/** A handler's body, nested to a different depth for every other name, as real handlers are. */
const body = (name: string): string[] => {
  const refuse = (reason: string): string[] => [
    "throw new HttpError({",
    "  status: 400,",
    `  reason: '${name.toUpperCase()}_${reason}',`,
    "  severity: 'warning',",
    "});",
  ];
  const check = [`if (!${name}Input) {`, ...indent(2, refuse("MISSING")), "}"];
  const deep = [
    `for (const item of ${name}Input.items) {`,
    "  if (!item.valid) {",
    "    try {",
    ...indent(6, refuse("INVALID")),
    "    } finally {",
    `      ${name}Log.flush();`,
    "    }",
    "  }",
    "}",
  ];
  return [
    `const ${name}Input = parse(req.body);`,
    "",
    ...(NAMES.indexOf(name) % 2 === 0 ? [...check, "", ...deep] : check),
    "",
    `await ${name}Service.run(${name}Input);`,
    "",
    "res.sendStatus(200);",
  ];
};
const indent = (by: number, items: readonly string[]): string[] =>
  items.map((l) => (l === "" ? l : " ".repeat(by) + l));

/** Route handlers, and the same handlers wrapped one level deeper in a builder. */
const ROUTES_BEFORE = NAMES.flatMap((name) => [
  `router.post('/${name}', async (req, res) => {`,
  ...indent(2, body(name)),
  "});",
  "",
]);
const ROUTES_AFTER = NAMES.flatMap((name) => [
  "router",
  `  .post('/${name}')`,
  "  .define({",
  "    handler: async ({ req, res }) => {",
  ...indent(6, body(name)),
  "    },",
  "    audit: ({ event }) =>",
  "      event('updated', {",
  "        resource: {",
  `          id: '${name}',`,
  "        },",
  "      }),",
  "  });",
  "",
]);
const file = (items: readonly string[]): string => `${items.join("\n")}\n`;

/** Changed rows with whitespace hidden. */
const hiddenRows = (f: DiffFile): number => {
  const { file: hidden } = hideWhitespace(f, "all", 3);
  return hidden ? hidden.additions + hidden.deletions : 0;
};

/** The route each line of `items` belongs to. */
const routeOf = (items: readonly string[]): (string | undefined)[] => {
  const routes: (string | undefined)[] = [];
  let next = items.length;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const name = NAMES.find((n) => items[i]!.includes(`post('/${n}'`));
    if (!name) continue;
    const from = items[i - 1] === "router" ? i - 1 : i;
    for (let k = from; k < next; k += 1) routes[k] = name;
    next = from;
  }
  return routes;
};

void test("handlers wrapped one level deeper never pair with another handler", async (t) => {
  const diffs = commitBoth(t, file(ROUTES_BEFORE), file(ROUTES_AFTER));
  const oldRoutes = routeOf(ROUTES_BEFORE);
  const newRoutes = routeOf(ROUTES_AFTER);
  const crossing = (f: DiffFile) =>
    pairs(f).filter(([o, n]) => oldRoutes[o - 1] !== newRoutes[n - 1]);
  const [plain] = git.parseDiff(await diffs.raw(3));
  assert.ok(crossing(plain!).length > 0, "git alone pairs unrelated handlers");

  const fixed = await shown(diffs);
  assert.deepEqual(crossing(fixed), []);
  const hidden = hideWhitespace(fixed, "all", 3).file!;
  assert.deepEqual(crossing(hidden), []);
  const removed = hidden.hunks.flatMap((h) => h.lines.filter((l) => l.type === "del"));
  const lost = removed.filter((l) => NAMES.some((n) => l.text.includes(`${n}Input`)));
  assert.deepEqual(lost, [], "every handler's own code reads as unchanged");
});

void test("an extracted helper leaves git's diff exactly as it is", async (t) => {
  const diffs = commitBoth(t, file(EXTRACTION_BEFORE), file(EXTRACTION_AFTER));
  assert.deepEqual(await shown(diffs), git.parseDiff(await diffs.raw(3))[0]);
});

void test("a long helper extraction keeps its caller in place", async (t) => {
  const steps = Array.from({ length: 30 }, (_, i) => `const step${i} = await load(ids[${i}]);`);
  const before = ["const run = (req) => {", "  return wrap({", "    handler: async () => {"];
  const diffs = commitBoth(
    t,
    file([...before, ...indent(6, steps), "    },", "  });", "};"]),
    file([
      "const each = async (ids) => {",
      ...indent(2, steps),
      "};",
      "",
      "const run = (req) => {",
      "  return wrap({",
      "    handler: async () => each(ids),",
      "  });",
      "};",
    ]),
  );
  const row = pairs(await shown(diffs)).find(([o]) => o === 1);
  assert.deepEqual(row, [1, 34], "the caller's header pairs with itself");
});

void test("a test's own title keeps it in place where another block repeats the title", async (t) => {
  const steps = (kind: string) =>
    Array.from({ length: 24 }, (_, i) => `expect(await ${kind}${i}.load()).toBe(${i});`);
  const block = (kind: string, helper: boolean): string[] => [
    `describe('${kind}', () => {`,
    ...(helper ? ["  const checkAll = async () => {", ...indent(4, steps(kind)), "  };"] : []),
    "  it('should return several booking occurrences', async () => {",
    "    for (const run of runs) {",
    ...(helper ? ["      await checkAll();"] : indent(6, steps(kind))),
    "    }",
    "  });",
    "});",
  ];
  const old = ["weekly", "monthly"].flatMap((kind) => block(kind, false));
  const now = ["weekly", "monthly"].flatMap((kind) => block(kind, true));
  const titles = (items: string[]) =>
    items.flatMap((l, i) => (l.includes("it('should") ? [i + 1] : []));
  const partner = new Map(pairs(await shown(commitBoth(t, file(old), file(now)))));
  assert.deepEqual(
    titles(old).map((o) => partner.get(o)),
    titles(now),
  );
});

void test("a repair the hidden view could not pair is not taken", async (t) => {
  // Aligned by its own code, no line of the file is byte-identical, so all of
  // it is one change block, with more edits than the hidden view matches.
  const steps = (i: number) => [`const input${i} = parse(req);`, `await run(input${i});`];
  const each = <T>(of: (i: number) => T[]) => Array.from({ length: 1100 }, (_, i) => of(i)).flat();
  const old = each((i) => [...indent(2, steps(i)), "});"]);
  const now = each((i) => ["options({", "});", ...indent(4, steps(i)), "  });"]);
  const diffs = commitBoth(t, file(old), file(now));
  assert.deepEqual(await shown(diffs), git.parseDiff(await diffs.raw(3))[0]);
});

void test("a file that would take too much work stays as git has it", () => {
  // Each tag is unique only once the one before it is placed: 40,000 passes.
  const groups = Array.from({ length: 40_000 }, (_, i) => [`tag${i + 1}();`, `tag${i}();`]);
  const before = groups.flatMap((group) => ["before();", ...group]);
  const after = groups.flatMap((group) => ["  after();", ...indent(2, group), "}"]);
  const lines: DiffLine[] = [
    ...before.map((text, i) => ({ type: "del", oldNumber: i + 1, newNumber: null, text }) as const),
    ...after.map((text, i) => ({ type: "add", oldNumber: null, newNumber: i + 1, text }) as const),
  ];
  const [parsed] = git.parseDiff(
    "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
  );
  const whole = { ...parsed!, hunks: [{ header: "", oldStart: 1, newStart: 1, lines }] };
  assert.equal(mayRealign(whole), true);
  const side = (items: string[]) => ({ lines: items, finalNewline: true });
  assert.equal(realign(whole, side(before), side(after), 3), whole);
});

void test("code added elsewhere in the file does not use up the work a repair may take", async (t) => {
  const added = (k: number) => [
    `const section${k} = ${k};`,
    ...Array.from({ length: 2900 }, (_, i) => `const added${k}x${i} = ${i};`),
  ];
  const tail = [0, 1, 2, 3].map((k) => `const section${k} = ${k};`);
  const small = commitBoth(t, file([...ROUTES_BEFORE, ...tail]), file([...ROUTES_AFTER, ...tail]));
  const large = commitBoth(
    t,
    file([...ROUTES_BEFORE, ...tail]),
    file([...ROUTES_AFTER, ...[0, 1, 2, 3].flatMap(added)]),
  );
  assert.equal(hiddenRows(await shown(large)), hiddenRows(await shown(small)) + 4 * 2900);
});

void test("large files are read a bounded amount at a time, and too large ones not at all", async (t) => {
  // One line no row shows makes each side 1.9 MB; the last file's is over the limit.
  const big = (bytes: number) => `// ${"x".repeat(bytes)}`;
  const pad = Array.from({ length: 10 }, (_, i) => `const pad${i} = ${i};`);
  const before: Files = {};
  const after: Files = {};
  for (let i = 0; i < 6; i += 1) {
    const head = [big(i === 5 ? 2_200_000 : 1_900_000), ...pad];
    before[`f${i}.ts`] = file([...head, ...ROUTES_BEFORE]);
    after[`f${i}.ts`] = file([...head, ...ROUTES_AFTER]);
  }
  const diffs = commitFiles(t, before, after);
  const raw = await diffs.raw(3);
  const gits = flakyGit(t, "cat-file");
  const files = await shownDiffFiles(raw, { context: 3, dir: diffs.root });
  // The sizes, then 19 MB in two reads of at most 16 MB.
  assert.equal(gits.calls(), 3);
  const plain = git.parseDiff(raw);
  assert.deepEqual(
    files.map((f, i) => isDeepStrictEqual(f, plain[i])),
    [false, false, false, false, false, true],
  );
});

void test("a file whose indentation is syntax keeps git's diff", async (t) => {
  const diffs = commitBoth(t, file(ROUTES_BEFORE), file(ROUTES_AFTER), "a.py");
  assert.deepEqual(await shown(diffs), git.parseDiff(await diffs.raw(3))[0]);
});

void test("the pane, the overlay and the move worker agree on every changed row", async (t) => {
  const diffs = commitBoth(t, file(ROUTES_BEFORE), file(ROUTES_AFTER));
  const [baseRev, headRev] = diffs.oids;
  const state = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(diffs.root, diffs.oids, state);
  const rows = async (context: number) => {
    const scope = await resolvedScope(session, "head");
    const { files } = await diffFor(session, { scope, path: "a.ts", context });
    return changed(files[0]!).toSorted();
  };
  const pane = await rows(3);
  assert.notDeepEqual(pane, changed(git.parseDiff(await diffs.raw(3))[0]!).toSorted());
  assert.deepEqual(await rows(1), pane);
  assert.deepEqual(await rows(100_000), pane);
  const overlay = await scopeDiffFiles(session, { base: baseRev, head: headRev }, "shown");
  assert.deepEqual(changed(overlay[0]!).toSorted(), pane);
  const worker = await collectDiffFiles(
    { type: "detect", id: 1, repoDir: diffs.root, baseRev, headRev, whitespaceMode: "shown" },
    15_000,
  );
  assert.deepEqual(changed(worker[0]!).toSorted(), pane);
});

/** Deterministic pseudo-random numbers in [0, 1). */
const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};

void test("a repaired diff is a valid diff of both files, at any context", async (t) => {
  const before: Files = {};
  const after: Files = {};
  for (let seed = 1; seed <= 60; seed += 1) {
    const next = random(seed);
    const pick = (chance: number) => next() < chance;
    const old: string[] = [];
    const now: string[] = [];
    for (const name of NAMES.filter(() => pick(0.9))) {
      const lines = body(name);
      if (pick(0.2)) lines.splice(2, 0, "const odd = '\uFFFD';", "\tconst tab = 1; ");
      old.push(`route('${name}', () => {`, ...indent(2, lines), "});", "");
      const kept = lines.filter(() => pick(0.92));
      const wrapped = [
        `route('${name}')`,
        "  .define({",
        ...indent(pick(0.8) ? 6 : 2, kept),
        "  });",
        "",
      ];
      if (pick(0.15)) now.unshift(...wrapped);
      else now.push(...wrapped);
    }
    // Both end in a blank line; without it, the last line may have no newline.
    before[`case${seed}.ts`] = old.slice(0, -1).join("\n") + (pick(0.5) ? "\n" : "");
    after[`case${seed}.ts`] = now.slice(0, -1).join("\n") + (pick(0.5) ? "\n" : "");
  }
  const diffs = commitFiles(t, before, after);
  const at = async (context: number): Promise<{ plain: DiffFile; fixed: DiffFile }[]> => {
    const raw = await diffs.raw(context);
    const fixed = await shownDiffFiles(raw, { context, dir: diffs.root });
    return git.parseDiff(raw).map((plain, i) => ({ plain, fixed: fixed[i]! }));
  };
  const rowsAt3 = new Map(
    (await at(3)).map(({ fixed }) => [fixed.path, changed(fixed).toSorted()]),
  );
  let repairedFiles = 0;
  for (const context of [1, 3, 100_000]) {
    for (const { plain, fixed } of await at(context)) {
      const path = fixed.path!;
      const where = `${path} at ${context}`;
      if (!isDeepStrictEqual(plain, fixed)) {
        if (context === 3) repairedFiles += 1;
        assert.ok(hiddenRows(plain) - hiddenRows(fixed) >= 2 * MIN_GAIN, where);
      }
      assert.deepEqual(changed(fixed).toSorted(), rowsAt3.get(path), where);
      const oldLines = git.blobLineArray(before[path]!);
      const newLines = git.blobLineArray(after[path]!);
      let o = 0;
      let n = 0;
      for (const h of fixed.hunks) {
        // Between hunks both sides advance together, over identical lines.
        const firstOld = h.lines.find((l) => l.oldNumber !== null)?.oldNumber ?? h.oldStart + 1;
        while (o < firstOld - 1) assert.equal(oldLines[o++], newLines[n++], where);
        h.lines.forEach((l, i) => {
          if (l.oldNumber !== null) {
            assert.equal(l.oldNumber, ++o);
            assert.equal(l.text, oldLines[o - 1]);
          }
          if (l.newNumber !== null) {
            assert.equal(l.newNumber, ++n);
            assert.equal(l.text, newLines[n - 1]);
          }
          // Git's marker follows each unterminated last line, and nothing else.
          const openOld = l.oldNumber === oldLines.length && !before[path]!.endsWith("\n");
          const openNew = l.newNumber === newLines.length && !after[path]!.endsWith("\n");
          const marker = h.lines[i + 1]?.type === "meta" ? h.lines[i + 1] : null;
          const expected = { type: "meta", oldNumber: null, newNumber: null, text: NO_NEWLINE };
          if (l.type !== "meta")
            assert.deepEqual(marker, openOld || openNew ? expected : null, where);
        });
      }
      while (o < oldLines.length) assert.equal(oldLines[o++], newLines[n++], where);
      assert.equal(n, newLines.length, where);
    }
  }
  assert.ok(repairedFiles >= 5, `the generator exercises repairs (${repairedFiles})`);
});
