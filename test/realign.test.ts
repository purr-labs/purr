// The shown diff's repair (src/realign.ts, src/shownDiff.ts): code wrapped one
// level deeper must sit beside itself, and git's identifying anchors must hold.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DiffFile } from "@purr/api-types";
import * as git from "../src/git.ts";
import { hideWhitespace } from "../src/hideWhitespace.ts";
import { collectDiffFiles } from "../src/moveWorker.ts";
import { shownDiffFiles } from "../src/shownDiff.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { EXTRACTION_AFTER, EXTRACTION_BEFORE } from "./helpers/extractionFixture.ts";

const sh = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

interface Diffs {
  root: string;
  oids: [string, string];
  raw: (context: number) => Promise<string>;
}

const commitBoth = (t: TestContext, before: string, after: string, path = "a.ts"): Diffs => {
  const root = tmpDir(t, "purr-realign-");
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  const commit = (text: string): string => {
    writeFileSync(join(root, path), text);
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

void test("a file whose indentation is syntax keeps git's diff", async (t) => {
  const diffs = commitBoth(t, file(ROUTES_BEFORE), file(ROUTES_AFTER), "a.py");
  assert.deepEqual(await shown(diffs), git.parseDiff(await diffs.raw(3))[0]);
});

void test("the pane, the overlay and the move worker agree on every changed row", async (t) => {
  const diffs = commitBoth(t, file(ROUTES_BEFORE), file(ROUTES_AFTER));
  const pane = changed(await shown(diffs, 3)).toSorted();
  assert.deepEqual(changed(await shown(diffs, 1)).toSorted(), pane);
  assert.deepEqual(changed(await shown(diffs, 100_000)).toSorted(), pane);
  const [baseRev, headRev] = diffs.oids;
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
  let repairedFiles = 0;
  for (let seed = 1; seed <= 40; seed += 1) {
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
    const before = old.join("\n") + (pick(0.5) ? "\n" : "");
    const after = now.join("\n") + (pick(0.5) ? "\n" : "");
    const diffs = commitBoth(t, before, after);
    const [plain] = git.parseDiff(await diffs.raw(3));
    if (!plain) continue;
    const pane = await shown(diffs, 3);
    if (JSON.stringify(pane) !== JSON.stringify(plain)) repairedFiles += 1;
    for (const context of [1, 3, 100_000]) {
      const f = await shown(diffs, context);
      assert.deepEqual(changed(f).toSorted(), changed(pane).toSorted(), `seed ${seed}`);
      const oldLines = git.blobLineArray(before);
      const newLines = git.blobLineArray(after);
      let o = 0;
      let n = 0;
      let markers = 0;
      for (const h of f.hunks) {
        // Between hunks both sides advance together, over identical lines.
        const firstOld = h.lines.find((l) => l.oldNumber !== null)?.oldNumber ?? h.oldStart + 1;
        while (o < firstOld - 1) assert.equal(oldLines[o++], newLines[n++], `seed ${seed}`);
        for (const l of h.lines) {
          if (l.type === "meta") markers += 1;
          if (l.oldNumber !== null) {
            assert.equal(l.oldNumber, ++o);
            assert.equal(l.text, oldLines[o - 1]);
          }
          if (l.newNumber !== null) {
            assert.equal(l.newNumber, ++n);
            assert.equal(l.text, newLines[n - 1]);
          }
        }
      }
      while (o < oldLines.length) assert.equal(oldLines[o++], newLines[n++], `seed ${seed}`);
      assert.equal(n, newLines.length, `seed ${seed}`);
      const plainAt = git.parseDiff(await diffs.raw(context))[0]!;
      const plainMarkers = plainAt.hunks.flatMap((h) => h.lines).filter((l) => l.type === "meta");
      if (before.endsWith("\n") !== after.endsWith("\n"))
        assert.equal(markers, plainMarkers.length);
    }
  }
  assert.ok(repairedFiles >= 5, `the generator exercises repairs (${repairedFiles})`);
});
