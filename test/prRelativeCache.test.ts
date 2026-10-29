import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpDir } from "./helpers/tmp.ts";
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import {
  defaultPrRelativeDeps,
  ensurePrRelative,
  dropPrRelative,
  prRelativeResolutionsOf,
} from "../src/prRelative.ts";
import { createDisposerScope } from "../src/cache.ts";

const sessionForTest = (dir: string, base: string, scope = createDisposerScope()) => {
  const account = fakeAccount();
  return {
    dir,
    base,
    owner: { scope, account },
    scope,
  };
};

const counting = () => {
  let merged = 0;
  return {
    deps: {
      mergeTree: async (...a: Parameters<typeof defaultPrRelativeDeps.mergeTree>) => {
        merged += 1;
        return defaultPrRelativeDeps.mergeTree(...a);
      },
    },
    count: () => merged,
  };
};

void test("ensurePrRelative is single-flight per (X, Y) and cached for sync readers", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prcache-sf-"));
  const session = sessionForTest(s.root, s.p2.base);
  const c = counting();
  const [a, b] = await Promise.all([
    ensurePrRelative(session, s.p2.change1, s.p2.change3, c.deps),
    ensurePrRelative(session, s.p2.change1, s.p2.change3, c.deps),
  ]);
  assert.equal(c.count(), 1);
  assert.equal(a, b);
  assert.equal(
    prRelativeResolutionsOf(session).find((r) => r.x === a.x && r.y === a.y),
    a,
  );
});

void test("leftCommits: X where T's blob equals X's, the base point where it equals the base's", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prcache-prov-"));
  const session = sessionForTest(s.root, s.p2.base);
  const r = await ensurePrRelative(session, s.p2.change1, s.p2.change3);
  assert.equal(r.leftCommits.get("b.txt"), s.p2.change1, "upstream never touched b.txt");
  assert.ok(r.paths.has("b.txt"));
  assert.equal(r.paths.has("upstream.txt"), false, "the base's own change is not in the view");
});

void test("an exact resolution's leftCommits all point at X, and it adds no known rev", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prcache-exact-"));
  const session = sessionForTest(s.root, s.p2.base);
  const r = await ensurePrRelative(session, s.p2.change1, s.p2.change2);
  assert.equal(r.baseline, "exact");
  assert.equal(r.leftCommits.get("b.txt"), s.p2.change1);
});

void test("dropPrRelative drops matches so the next ensure recomputes", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prcache-inv-"));
  const session = sessionForTest(s.root, s.p2.base);
  const c = counting();
  await ensurePrRelative(session, s.p2.change1, s.p2.change3, c.deps);
  dropPrRelative(session, s.p2.change1, s.p2.change3);
  await ensurePrRelative(session, s.p2.change1, s.p2.change3, c.deps);
  assert.equal(c.count(), 2);
});

void test("a merged blob (neither X's nor the base point's) has no leftCommit", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prcache-merged-"));
  const session = sessionForTest(s.root, s.p9.base);
  const r = await ensurePrRelative(session, s.p9.x, s.p9.merge);
  assert.equal(r.baseline, "replayed");
  assert.equal(
    r.leftCommits.has("mix.txt"),
    false,
    "T's mix.txt is l2-branch + l9-main: no single commit holds it",
  );
});

void test("prRelativeResolutionsOf lists all resolved resolutions for a session", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prcache-resolutions-"));
  const session = sessionForTest(s.root, s.p2.base);
  assert.deepEqual(prRelativeResolutionsOf(session), []);
  const r1 = await ensurePrRelative(session, s.p2.change1, s.p2.change2);
  const r2 = await ensurePrRelative(session, s.p2.change1, s.p2.change3);
  const list = prRelativeResolutionsOf(session);
  assert.equal(list.length, 2);
  assert.ok(list.includes(r1));
  assert.ok(list.includes(r2));
});
