import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  createHighlightSides,
  UnknownHighlightRevError,
  type HighlightShapeFile,
  type HighlightSidesDeps,
} from "../src/highlightSides.ts";
import { isGeneratedFile } from "../src/generated.ts";
import { blobsAt, checkAttrGenerated, filesInRange, parseDiff, rawDiffOrNull } from "../src/git.ts";
import { ABSENT_BLOB } from "../src/state.ts";
import { createDisposerScope } from "../src/cache.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** Fake git: blobs by `rev:path`, counting every call. */
const fakeGit = (
  blobs: Record<string, string>,
  contents: Record<string, string>,
  revs?: Record<string, string | null>,
) => {
  const calls = {
    resolveRev: [] as string[],
    blobsAt: [] as string[][],
    generatedAttrs: 0,
    blobContent: [] as string[],
    blobContents: [] as string[][],
  };
  const deps: HighlightSidesDeps = {
    resolveRev: (rev) => {
      calls.resolveRev.push(rev);
      return Promise.resolve(revs ? (revs[rev] ?? null) : rev);
    },
    blobsAt: (rev, paths) => {
      calls.blobsAt.push(paths);
      return Promise.resolve(
        Object.fromEntries(paths.map((path) => [path, blobs[`${rev}:${path}`] ?? ABSENT_BLOB])),
      );
    },
    generatedAttrs: () => {
      calls.generatedAttrs++;
      return Promise.resolve({});
    },
    blobContent: (oid) => {
      calls.blobContent.push(oid);
      return Promise.resolve(contents[oid] ?? "");
    },
    blobContents: (oids) => {
      calls.blobContents.push([...oids]);
      return Promise.resolve(new Map(oids.map((oid) => [oid, contents[oid] ?? ""])));
    },
  };
  return { deps, calls };
};

/** A highlighter with a memory cache: `load` runs on a miss only. */
const fakeService = () => {
  const cache = new Map<string, Promise<string[] | null>>();
  const priorities: { blob: string; priority: string | undefined }[] = [];
  return {
    priorities,
    highlight: (
      blob: string,
      _language: string,
      load: () => Promise<string | null>,
      priority?: "foreground" | "background",
    ) => {
      priorities.push({ blob, priority });
      const existing = cache.get(blob);
      if (existing) return existing;
      const promise = load().then((text) =>
        text === null ? null : text.split("\n").map((line) => `<b>${line}</b>`),
      );
      cache.set(blob, promise);
      return promise;
    },
  };
};

// The route used to resolve and READ the blob (two synchronous git spawns and
// the whole file) on every request, cache hit or not, blocking the server.
void test("a repeated side costs no git: resolution is kept and a cache hit reads nothing", async () => {
  const { deps, calls } = fakeGit({ "c1:a.ts": "oid-a" }, { "oid-a": "const a = 1;" });
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });
  const first = await sides.highlight("/repo", [{ rev: "c1", path: "a.ts" }]);
  const second = await sides.highlight("/repo", [{ rev: "c1", path: "a.ts" }]);
  assert.deepEqual(second, first);
  assert.equal(first[0]?.blob, "oid-a");
  assert.deepEqual(calls.blobsAt, [["a.ts"]]);
  assert.equal(calls.generatedAttrs, 1);
  assert.deepEqual(calls.blobContent, ["oid-a"]);
});

void test("many sides at one rev resolve in one git batch", async () => {
  const { deps, calls } = fakeGit(
    { "c1:a.ts": "oid-a", "c1:b.ts": "oid-b", "c2:a.ts": "oid-a2" },
    { "oid-a": "a", "oid-b": "b", "oid-a2": "a2" },
  );
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });
  const result = await sides.highlight("/repo", [
    { rev: "c1", path: "a.ts" },
    { rev: "c1", path: "b.ts" },
    { rev: "c2", path: "a.ts" },
  ]);
  assert.deepEqual(
    result.map((side) => side?.blob),
    ["oid-a", "oid-b", "oid-a2"],
  );
  assert.deepEqual(
    calls.blobsAt.map((paths) => paths.length).toSorted((a, b) => a - b),
    [1, 2],
  );
});

void test("a side with no file answers null; a generated or unsupported one answers no lines, unread", async () => {
  const { deps, calls } = fakeGit({ "c1:dist/app.min.js": "oid-min", "c1:notes.xyz": "oid-x" }, {});
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });
  const [gone, generated, unsupported] = await sides.highlight("/repo", [
    { rev: "c1", path: "gone.ts" },
    { rev: "c1", path: "dist/app.min.js" },
    { rev: "c1", path: "notes.xyz" },
  ]);
  assert.equal(gone, null);
  assert.deepEqual(generated, { blob: "oid-min", language: "javascript", lines: null });
  assert.equal(unsupported?.lines, null);
  assert.deepEqual(calls.blobContent, []);
});

void test("a binary blob is not highlighted", async () => {
  const { deps } = fakeGit({ "c1:a.ts": "oid-bin" }, { "oid-bin": "abc\0def" });
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });
  const [side] = await sides.highlight("/repo", [{ rev: "c1", path: "a.ts" }]);
  assert.equal(side?.lines, null);
});

void test("forwards priority to the highlighter, defaulting to foreground", async () => {
  const { deps } = fakeGit(
    { "c1:a.ts": "oid-a", "c1:b.ts": "oid-b" },
    { "oid-a": "const a = 1;", "oid-b": "const b = 2;" },
  );
  const svc = fakeService();
  const sides = createHighlightSides(svc, deps, { scope: createDisposerScope() });
  await sides.highlight("/repo", [{ rev: "c1", path: "a.ts" }]);
  await sides.highlight("/repo", [{ rev: "c1", path: "b.ts" }], "background");
  assert.deepEqual(svc.priorities, [
    { blob: "oid-a", priority: "foreground" },
    { blob: "oid-b", priority: "background" },
  ]);
});

void test("skips rev-parse for known session oids, caches verified full oids, and rejects unknown revisions", async () => {
  const baseOid = "1".repeat(40);
  const headOid = "2".repeat(40);
  const commitOid = "3".repeat(40);
  const outsideOid = "4".repeat(40);
  const unknownOid = "9".repeat(40);
  const revs: Record<string, string | null> = {
    [outsideOid]: outsideOid,
    main: headOid,
  };
  const { deps, calls } = fakeGit(
    {
      [`${baseOid}:a.ts`]: "oid-base",
      [`${headOid}:a.ts`]: "oid-head",
      [`${commitOid}:a.ts`]: "oid-commit",
      [`${outsideOid}:a.ts`]: "oid-outside-a",
      [`${outsideOid}:b.ts`]: "oid-outside-b",
    },
    {
      "oid-base": "const b = 0;",
      "oid-head": "const h = 1;",
      "oid-commit": "const c = 2;",
      "oid-outside-a": "const oa = 3;",
      "oid-outside-b": "const ob = 4;",
    },
    revs,
  );
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });
  const knownRevs = {
    head: headOid,
    base: baseOid,
    has: (oid: string) => oid === commitOid,
  };

  // Known session OIDs (head, base, aliases "head"/"base", and session commits) skip resolveRev completely.
  const knownResult = await sides.highlight(
    "/repo",
    [
      { rev: baseOid, path: "a.ts" },
      { rev: headOid, path: "a.ts" },
      { rev: "base", path: "a.ts" },
      { rev: "head", path: "a.ts" },
      { rev: commitOid, path: "a.ts" },
    ],
    "foreground",
    knownRevs,
  );
  assert.deepEqual(
    knownResult.map((s) => s?.blob),
    ["oid-base", "oid-head", "oid-base", "oid-head", "oid-commit"],
  );
  assert.deepEqual(calls.resolveRev, []);

  // An outside full OID resolves once and is remembered for subsequent paths at that OID.
  await sides.highlight("/repo", [{ rev: outsideOid, path: "a.ts" }], "foreground", knownRevs);
  await sides.highlight("/repo", [{ rev: outsideOid, path: "b.ts" }], "foreground", knownRevs);
  assert.deepEqual(calls.resolveRev, [outsideOid]);

  // Unknown revisions reject with UnknownHighlightRevError and do not cache the failure.
  await assert.rejects(
    () => sides.highlight("/repo", [{ rev: "not-a-rev", path: "a.ts" }], "foreground", knownRevs),
    (err: unknown) =>
      err instanceof UnknownHighlightRevError && err.message === "unknown revision: not-a-rev",
  );
  await assert.rejects(
    () => sides.highlight("/repo", [{ rev: unknownOid, path: "a.ts" }], "foreground", knownRevs),
    (err: unknown) =>
      err instanceof UnknownHighlightRevError && err.message === `unknown revision: ${unknownOid}`,
  );
  assert.deepEqual(calls.resolveRev, [outsideOid, "not-a-rev", unknownOid]);
});

void test("non-OID revision expressions resolve afresh when refs move or disappear while caching the resolved full OID", async () => {
  const oidA = "a".repeat(40);
  const oidB = "b".repeat(40);
  let mainTarget: string | null = oidA;
  const resolveCalls: string[] = [];

  const deps: HighlightSidesDeps = {
    resolveRev: async (rev) => {
      resolveCalls.push(rev);
      if (rev === "main") return mainTarget;
      if (rev === oidA || rev === oidB) return rev;
      return null;
    },
    blobsAt: async (rev, paths) =>
      Object.fromEntries(paths.map((p) => [p, rev === oidA ? "blob-a" : "blob-b"])),
    generatedAttrs: async () => ({}),
    blobContents: () => Promise.resolve(new Map()),
    blobContent: async (oid) => `export const v = "${oid}";`,
  };
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });

  // Concurrent requests for `main` share the in-flight resolution and resolve to oidA.
  const [first, second] = await Promise.all([
    sides.highlight("/repo", [{ rev: "main", path: "a.ts" }]),
    sides.highlight("/repo", [{ rev: "main", path: "a.ts" }]),
  ]);
  assert.equal(first[0]?.blob, "blob-a");
  assert.equal(second[0]?.blob, "blob-a");
  assert.deepEqual(resolveCalls, ["main"]);

  // The resulting full OID (oidA) was recorded as verified, so requesting oidA directly skips resolveRev.
  const [byOidA] = await sides.highlight("/repo", [{ rev: oidA, path: "a.ts" }]);
  assert.equal(byOidA?.blob, "blob-a");
  assert.deepEqual(resolveCalls, ["main"]);

  // Moving `main` to oidB resolves afresh on the next request instead of returning stale oidA.
  mainTarget = oidB;
  const [moved] = await sides.highlight("/repo", [{ rev: "main", path: "a.ts" }]);
  assert.equal(moved?.blob, "blob-b");
  assert.deepEqual(resolveCalls, ["main", "main"]);

  // Deleting `main` rejects with UnknownHighlightRevError on the next request.
  mainTarget = null;
  await assert.rejects(
    () => sides.highlight("/repo", [{ rev: "main", path: "a.ts" }]),
    (err: unknown) =>
      err instanceof UnknownHighlightRevError && err.message === "unknown revision: main",
  );
  assert.deepEqual(resolveCalls, ["main", "main", "main"]);
});

void test("remembered session shapes and diff blobs skip blobsAt, check-attr, and rev-parse", async () => {
  const baseOid = "a".repeat(40);
  const headOid = "b".repeat(40);
  const partialRev = "c".repeat(40);
  const { deps, calls } = fakeGit(
    {
      [`${partialRev}:need-blob.ts`]: "oid-nb",
      [`${partialRev}:need-attr.ts`]: "oid-na",
    },
    {
      "oid-base": "const x = 1;",
      "oid-head": "const x = 2;",
      "oid-nb": "const nb = 3;",
      "oid-na": "const na = 4;",
    },
    {},
  );
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });

  // Session shape remembers (headOid, a.ts) -> (oid, generated), (headOid, lock) -> (oid, generated: true),
  // and (baseOid, a.ts) -> (generated: false); diff remembers (baseOid, a.ts) -> (oid).
  sides.rememberSpan("/repo", baseOid, headOid, [
    { path: "a.ts", oldPath: "a.ts", status: "modified", blob: "oid-head", generated: false },
    {
      path: "package-lock.json",
      oldPath: "package-lock.json",
      status: "modified",
      blob: "oid-lock",
      generated: true,
    },
  ]);
  sides.rememberDiffs("/repo", [
    {
      revs: { left: baseOid, right: headOid },
      files: [
        {
          oldPath: "a.ts",
          path: "a.ts",
          oldBlob: "oid-base",
          newBlob: "oid-head",
        },
      ],
    },
  ]);

  const res = await sides.highlight("/repo", [
    { rev: baseOid, path: "a.ts" },
    { rev: headOid, path: "a.ts" },
    { rev: headOid, path: "package-lock.json" },
  ]);
  assert.deepEqual(
    res.map((r) => ({ blob: r?.blob, hasLines: r?.lines !== null })),
    [
      { blob: "oid-base", hasLines: true },
      { blob: "oid-head", hasLines: true },
      { blob: "oid-lock", hasLines: false },
    ],
  );
  assert.deepEqual(calls.resolveRev, []);
  assert.deepEqual(calls.blobsAt, []);
  assert.equal(calls.generatedAttrs, 0);
  assert.deepEqual(calls.blobContent, ["oid-base", "oid-head"]);

  // Partial remember: only generated known -> runs blobsAt only, skipping generatedAttrs.
  sides.remember("/repo", [{ rev: partialRev, path: "need-blob.ts", generated: false }]);
  await sides.highlight("/repo", [{ rev: partialRev, path: "need-blob.ts" }]);
  assert.deepEqual(calls.blobsAt, [["need-blob.ts"]]);
  assert.equal(calls.generatedAttrs, 0);

  // Partial remember: only oid known (e.g. .gitattributes changed in the span) -> runs generatedAttrs only, skipping blobsAt.
  const attrChangedLeft = "e".repeat(40);
  const attrChangedRight = "f".repeat(40);
  sides.rememberSpan("/repo", attrChangedLeft, attrChangedRight, [
    { path: ".gitattributes", status: "modified", blob: "oid-ga", generated: false },
    {
      path: "need-attr.ts",
      oldPath: "need-attr.ts",
      status: "modified",
      blob: "oid-na",
      generated: false,
    },
  ]);
  sides.rememberDiffs("/repo", [
    {
      revs: { left: attrChangedLeft, right: attrChangedRight },
      files: [
        {
          oldPath: "need-attr.ts",
          path: "need-attr.ts",
          oldBlob: "oid-na",
          newBlob: "oid-na",
        },
      ],
    },
  ]);
  await sides.highlight("/repo", [{ rev: attrChangedLeft, path: "need-attr.ts" }]);
  assert.deepEqual(calls.blobsAt, [["need-blob.ts"]]);
  assert.equal(calls.generatedAttrs, 1);
});

void test("concurrent highlight requests for the same uncached side share a single git resolution flight", async () => {
  const revOid = "d".repeat(40);
  const revGate = Promise.withResolvers<void>();
  const sideGate = Promise.withResolvers<void>();
  const calls = { resolveRev: 0, blobsAt: 0, generatedAttrs: 0, blobContent: 0 };
  const deps: HighlightSidesDeps = {
    resolveRev: async (rev) => {
      calls.resolveRev++;
      await revGate.promise;
      return rev;
    },
    blobsAt: async (_rev, paths) => {
      calls.blobsAt++;
      await sideGate.promise;
      return Object.fromEntries(paths.map((p) => [p, "oid-shared"]));
    },
    generatedAttrs: async () => {
      calls.generatedAttrs++;
      await sideGate.promise;
      return {};
    },
    blobContents: () => Promise.resolve(new Map()),
    blobContent: async () => {
      calls.blobContent++;
      return "const shared = 1;";
    },
  };
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });
  const p1 = sides.highlight("/repo", [{ rev: revOid, path: "a.ts" }], "background");
  const p2 = sides.highlight("/repo", [{ rev: revOid, path: "a.ts" }], "foreground");
  revGate.resolve();
  await new Promise((r) => setImmediate(r));
  sideGate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, r2);
  assert.equal(calls.resolveRev, 1);
  assert.equal(calls.blobsAt, 1);
  assert.equal(calls.generatedAttrs, 1);
  assert.equal(calls.blobContent, 1);
});

void test("cross-repository isolation: same full oid and path in two dirs never share remembered or verified entries", async () => {
  const sharedRev = "1".repeat(40);
  const repoAOnlyRev = "2".repeat(40);
  const calls = {
    resolveRev: [] as string[],
    blobsAt: [] as string[],
    generatedAttrs: [] as string[],
    blobContent: [] as string[],
  };
  const deps: HighlightSidesDeps = {
    resolveRev: (rev, dir) => {
      calls.resolveRev.push(`${dir}:${rev}`);
      if (dir === "/repo-a" && (rev === sharedRev || rev === repoAOnlyRev)) {
        return Promise.resolve(rev);
      }
      if (dir === "/repo-b" && rev === sharedRev) {
        return Promise.resolve(rev);
      }
      return Promise.resolve(null);
    },
    blobsAt: (rev, paths, dir) => {
      calls.blobsAt.push(`${dir}:${rev}:${paths.join(",")}`);
      const oid = dir === "/repo-a" ? "oid-in-a" : "oid-in-b";
      return Promise.resolve(Object.fromEntries(paths.map((p) => [p, oid])));
    },
    generatedAttrs: (rev, paths, dir) => {
      calls.generatedAttrs.push(`${dir}:${rev}:${paths.join(",")}`);
      return Promise.resolve({});
    },
    blobContents: () => Promise.resolve(new Map()),
    blobContent: (oid, dir) => {
      calls.blobContent.push(`${dir}:${oid}`);
      return Promise.resolve(oid === "oid-in-a" ? "const a = 1;" : "const b = 2;");
    },
  };
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });

  // Seed /repo-a for (sharedRev, a.ts) and verify repoAOnlyRev in /repo-a.
  sides.remember("/repo-a", [{ rev: sharedRev, path: "a.ts", oid: "oid-in-a", generated: false }]);
  const [fromA] = await sides.highlight("/repo-a", [{ rev: sharedRev, path: "a.ts" }]);
  assert.equal(fromA?.blob, "oid-in-a");
  assert.deepEqual(calls.resolveRev, []);
  assert.deepEqual(calls.blobsAt, []);
  assert.deepEqual(calls.generatedAttrs, []);

  // Same (sharedRev, a.ts) in /repo-b must NOT reuse /repo-a's remembered blob or verified-rev entry.
  const [fromB] = await sides.highlight("/repo-b", [{ rev: sharedRev, path: "a.ts" }]);
  assert.equal(fromB?.blob, "oid-in-b");
  assert.deepEqual(calls.resolveRev, [`/repo-b:${sharedRev}`]);
  assert.deepEqual(calls.blobsAt, [`/repo-b:${sharedRev}:a.ts`]);
  assert.deepEqual(calls.generatedAttrs, [`/repo-b:${sharedRev}:a.ts`]);

  // Verify repoAOnlyRev in /repo-a, then request it in /repo-b where it does not exist: must reject.
  await sides.highlight("/repo-a", [{ rev: repoAOnlyRev, path: "a.ts" }]);
  await assert.rejects(
    () => sides.highlight("/repo-b", [{ rev: repoAOnlyRev, path: "a.ts" }]),
    (err: unknown) =>
      err instanceof UnknownHighlightRevError &&
      err.message === `unknown revision: ${repoAOnlyRev}`,
  );
  assert.deepEqual(calls.resolveRev, [
    `/repo-b:${sharedRev}`,
    `/repo-a:${repoAOnlyRev}`,
    `/repo-b:${repoAOnlyRev}`,
  ]);
});

void test("failed revision resolution is not cached and retries on subsequent calls", async () => {
  const unknownRev = "8".repeat(40);
  let allowRev = false;
  const calls: string[] = [];

  const deps: HighlightSidesDeps = {
    resolveRev: async (rev) => {
      calls.push(rev);
      return allowRev ? rev : null;
    },
    blobsAt: async (_rev, paths) => Object.fromEntries(paths.map((p) => [p, `oid-${p}`])),
    generatedAttrs: async () => ({}),
    blobContents: () => Promise.resolve(new Map()),
    blobContent: async (oid) => `const x = "${oid}";`,
  };
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });

  await assert.rejects(
    () => sides.highlight("/repo", [{ rev: unknownRev, path: "a.ts" }]),
    UnknownHighlightRevError,
  );
  await assert.rejects(
    () => sides.highlight("/repo", [{ rev: unknownRev, path: "a.ts" }]),
    UnknownHighlightRevError,
  );
  assert.deepEqual(calls, [unknownRev, unknownRev]);

  allowRev = true;
  const recovered = await sides.highlight("/repo", [{ rev: unknownRev, path: "a.ts" }]);
  assert.equal(recovered[0]?.blob, "oid-a.ts");
  assert.deepEqual(calls, [unknownRev, unknownRev, unknownRev]);
});

void test("failed blobsAt resolution shares the failing flight, clears in-flight state, and succeeds on retry", async () => {
  const validRev = "7".repeat(40);
  let failuresLeft = 2;
  let blobsAtCalls = 0;

  const deps: HighlightSidesDeps = {
    resolveRev: async (rev) => rev,
    blobsAt: async (_rev, paths) => {
      blobsAtCalls++;
      if (failuresLeft > 0) {
        failuresLeft--;
        throw new Error("simulated blobsAt failure");
      }
      return Object.fromEntries(paths.map((p) => [p, `oid-${p}`]));
    },
    generatedAttrs: async () => ({}),
    blobContents: () => Promise.resolve(new Map()),
    blobContent: async (oid) => `const x = "${oid}";`,
  };
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });

  const [c1, c2] = await Promise.allSettled([
    sides.highlight("/repo", [{ rev: validRev, path: "b.ts" }]),
    sides.highlight("/repo", [{ rev: validRev, path: "b.ts" }]),
  ]);
  assert.equal(c1.status, "rejected");
  assert.equal(c2.status, "rejected");
  assert.equal(blobsAtCalls, 1);

  await assert.rejects(
    () => sides.highlight("/repo", [{ rev: validRev, path: "b.ts" }]),
    /simulated blobsAt failure/,
  );
  assert.equal(blobsAtCalls, 2);

  const recovered = await sides.highlight("/repo", [{ rev: validRev, path: "b.ts" }]);
  assert.equal(recovered[0]?.blob, "oid-b.ts");
  assert.equal(blobsAtCalls, 3);
});

void test("failed generatedAttrs resolution clears in-flight state and succeeds on retry", async () => {
  const validRev = "7".repeat(40);
  let failuresLeft = 1;
  let generatedAttrsCalls = 0;

  const deps: HighlightSidesDeps = {
    resolveRev: async (rev) => rev,
    blobsAt: async (_rev, paths) => Object.fromEntries(paths.map((p) => [p, `oid-${p}`])),
    generatedAttrs: async () => {
      generatedAttrsCalls++;
      if (failuresLeft > 0) {
        failuresLeft--;
        throw new Error("simulated check-attr failure");
      }
      return {};
    },
    blobContents: () => Promise.resolve(new Map()),
    blobContent: async (oid) => `const x = "${oid}";`,
  };
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });

  await assert.rejects(
    () => sides.highlight("/repo", [{ rev: validRev, path: "c.ts" }]),
    /simulated check-attr failure/,
  );
  assert.equal(generatedAttrsCalls, 1);

  const recovered = await sides.highlight("/repo", [{ rev: validRev, path: "c.ts" }]);
  assert.equal(recovered[0]?.blob, "oid-c.ts");
  assert.equal(generatedAttrsCalls, 2);
});

void test("real git: seeded rememberSpan + rememberDiffs matches unseeded resolution across a rename and nested .gitattributes change", async (t) => {
  const dir = tmpDir(t, "purr-highlight-sides-git-");
  const runGit = (...args: string[]): string =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

  runGit("init", "-q", "-b", "main");
  runGit("config", "user.email", "t@example.com");
  runGit("config", "user.name", "tester");

  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "pkg", "sub"), { recursive: true });
  writeFileSync(
    join(dir, "src", "old-name.ts"),
    "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const renamed = 1;\n",
  );
  writeFileSync(join(dir, "pkg", "sub", "gen.ts"), "export const gen = 1;\n");
  writeFileSync(join(dir, "pkg", "sub", "keep.ts"), "export const keep = 1;\n");
  runGit("add", ".");
  runGit("commit", "-qm", "base");
  const baseOid = runGit("rev-parse", "HEAD");

  // Rename src/old-name.ts -> src/new-name.ts, add nested pkg/sub/.gitattributes marking gen.ts generated,
  // and modify both pkg/sub/gen.ts and pkg/sub/keep.ts.
  renameSync(join(dir, "src", "old-name.ts"), join(dir, "src", "new-name.ts"));
  writeFileSync(
    join(dir, "src", "new-name.ts"),
    "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const renamed = 2;\n",
  );
  writeFileSync(join(dir, "pkg", "sub", ".gitattributes"), "gen.ts linguist-generated=true\n");
  writeFileSync(join(dir, "pkg", "sub", "gen.ts"), "export const gen = 2;\n");
  writeFileSync(join(dir, "pkg", "sub", "keep.ts"), "export const keep = 2;\n");
  runGit("add", "-A");
  runGit("commit", "-qm", "head");

  // Second span (amendedHeadOid -> commit3Oid): no .gitattributes change, but rename a generated file
  // (dist/bundle.min.js) to a non-generated path (src/bundle.js).
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(
    join(dir, "dist", "bundle.min.js"),
    "export const x = 1;\nexport const y = 2;\nexport const z = 3;\nexport const min = 1;\n",
  );
  runGit("add", "-A");
  runGit("commit", "--amend", "-qm", "head");
  const amendedHeadOid = runGit("rev-parse", "HEAD");

  renameSync(join(dir, "dist", "bundle.min.js"), join(dir, "src", "bundle.js"));
  writeFileSync(
    join(dir, "src", "bundle.js"),
    "export const x = 1;\nexport const y = 2;\nexport const z = 3;\nexport const min = 2;\n",
  );
  runGit("add", "-A");
  runGit("commit", "-qm", "commit3");
  const commit3Oid = runGit("rev-parse", "HEAD");

  const buildSpan = async (left: string, right: string) => {
    const changed = await filesInRange(left, right, dir);
    const rightBlobs = await blobsAt(
      right,
      changed.map((f) => f.path),
      dir,
    );
    const rightAttrs = await checkAttrGenerated(
      right,
      changed.map((f) => f.path),
      dir,
    );
    const shapeFiles: HighlightShapeFile[] = changed.map((f) => ({
      path: f.path,
      ...(f.oldPath ? { oldPath: f.oldPath } : {}),
      status: f.status,
      blob: rightBlobs[f.path] ?? ABSENT_BLOB,
      generated: isGeneratedFile(f.path, rightAttrs[f.path]),
    }));
    const rawDiff = await rawDiffOrNull({ base: left, head: right, context: 3, dir });
    assert.ok(rawDiff !== null);
    return { shapeFiles, diffFiles: parseDiff(rawDiff) };
  };

  const span1 = await buildSpan(baseOid, amendedHeadOid);
  const span2 = await buildSpan(amendedHeadOid, commit3Oid);
  assert.ok(
    span1.shapeFiles.some((f) => f.status === "renamed" && f.oldPath === "src/old-name.ts"),
  );
  assert.ok(
    span2.shapeFiles.some((f) => f.status === "renamed" && f.oldPath === "dist/bundle.min.js"),
  );

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const seeded = createHighlightSides(fakeService(), undefined, { scope });
  const unseeded = createHighlightSides(fakeService(), undefined, { scope });

  seeded.rememberSpan(dir, baseOid, amendedHeadOid, span1.shapeFiles);
  seeded.rememberDiffs(dir, [
    { revs: { left: baseOid, right: amendedHeadOid }, files: span1.diffFiles },
  ]);
  seeded.rememberSpan(dir, amendedHeadOid, commit3Oid, span2.shapeFiles);
  seeded.rememberDiffs(dir, [
    { revs: { left: amendedHeadOid, right: commit3Oid }, files: span2.diffFiles },
  ]);

  const querySides = [
    { rev: baseOid, path: "src/old-name.ts" },
    { rev: baseOid, path: "src/new-name.ts" },
    { rev: amendedHeadOid, path: "src/old-name.ts" },
    { rev: amendedHeadOid, path: "src/new-name.ts" },
    { rev: baseOid, path: "pkg/sub/gen.ts" },
    { rev: amendedHeadOid, path: "pkg/sub/gen.ts" },
    { rev: baseOid, path: "pkg/sub/keep.ts" },
    { rev: amendedHeadOid, path: "pkg/sub/keep.ts" },
    { rev: amendedHeadOid, path: "dist/bundle.min.js" },
    { rev: commit3Oid, path: "src/bundle.js" },
  ];
  const knownRevs = {
    head: commit3Oid,
    base: baseOid,
    has: (oid: string) => oid === amendedHeadOid,
  };

  const [seededOut, unseededOut] = await Promise.all([
    seeded.highlight(dir, querySides, "foreground", knownRevs),
    unseeded.highlight(dir, querySides, "foreground", knownRevs),
  ]);

  assert.deepEqual(seededOut, unseededOut);
  // Rename: old-name exists only at baseOid; new-name exists only at amendedHeadOid.
  assert.ok(seededOut[0]?.lines !== null);
  assert.equal(seededOut[1], null);
  assert.equal(seededOut[2], null);
  assert.ok(seededOut[3]?.lines !== null);
  // Nested pkg/sub/.gitattributes added in amendedHeadOid: pkg/sub/gen.ts is NOT generated at baseOid,
  // and IS generated (lines: null) at amendedHeadOid.
  assert.ok(Array.isArray(seededOut[4]?.lines));
  assert.equal(seededOut[5]?.lines, null);
  assert.ok(Array.isArray(seededOut[6]?.lines));
  assert.ok(Array.isArray(seededOut[7]?.lines));
  // Renamed generated file (dist/bundle.min.js -> src/bundle.js): generated at amendedHeadOid, highlighted at commit3Oid.
  assert.equal(seededOut[8]?.lines, null);
  assert.ok(Array.isArray(seededOut[9]?.lines));
});

/** An outliner that reads each blob once, like the service on a cache miss. */
const fakeOutliner = (held: readonly string[] = []) => ({
  ...fakeService(),
  holdsOutline: (blob: string) => held.includes(blob),
  outline: async (blob: string, language: string, load: () => Promise<string | null>) => {
    if (held.includes(blob)) return { blob, language, symbols: [] };
    const text = await load();
    return text === null ? null : { blob, language, symbols: [] };
  },
});

void test("many sides' outlines read their blobs together, leaving out those already outlined", async () => {
  const { deps, calls } = fakeGit(
    { "c1:a.ts": "oid-a", "c1:b.ts": "oid-b", "c1:held.ts": "oid-held", "c1:bin.ts": "oid-bin" },
    { "oid-a": "a", "oid-b": "b", "oid-bin": "x\0y" },
  );
  const sides = createHighlightSides(fakeOutliner(["oid-held"]), deps, {
    scope: createDisposerScope(),
  });
  const settled = await sides.outlineEach(
    "/repo",
    ["a.ts", "held.ts", "b.ts", "bin.ts", "gone.ts"].map((path) => ({ rev: "c1", path })),
  );
  assert.deepEqual(
    settled.map((s) => (s.status === "fulfilled" ? (s.value?.blob ?? null) : "rejected")),
    ["oid-a", "oid-held", "oid-b", null, null],
  );
  assert.equal(calls.blobsAt.length, 1);
  assert.equal(calls.generatedAttrs, 1);
  assert.deepEqual(calls.blobContents, [["oid-a", "oid-b", "oid-bin"]]);
  assert.deepEqual(calls.blobContent, []);
});

void test("when blobs cannot be read together each is read alone, and only the unreadable one fails", async () => {
  const { deps } = fakeGit({ "c1:a.ts": "oid-a", "c1:lost.ts": "oid-lost" }, { "oid-a": "a" });
  deps.blobContents = () => Promise.reject(new Error("git cat-file: no blob oid-lost"));
  const alone = deps.blobContent;
  deps.blobContent = (oid) =>
    oid === "oid-lost" ? Promise.reject(new Error("missing")) : alone(oid);
  const sides = createHighlightSides(fakeOutliner(), deps, { scope: createDisposerScope() });
  const settled = await sides.outlineEach("/repo", [
    { rev: "c1", path: "a.ts" },
    { rev: "c1", path: "lost.ts" },
  ]);
  assert.deepEqual(
    settled.map((s) => s.status),
    ["fulfilled", "rejected"],
  );
});

void test("a blob the batch has no room for is read alone", async () => {
  const { deps, calls } = fakeGit(
    { "c1:a.ts": "oid-a", "c1:late.ts": "oid-late" },
    { "oid-a": "a", "oid-late": "late" },
  );
  deps.blobContents = () => Promise.resolve(new Map([["oid-a", "a"]]));
  const sides = createHighlightSides(fakeOutliner(), deps, { scope: createDisposerScope() });
  const settled = await sides.outlineEach("/repo", [
    { rev: "c1", path: "a.ts" },
    { rev: "c1", path: "late.ts" },
  ]);
  assert.deepEqual(
    settled.map((s) => (s.status === "fulfilled" ? s.value?.blob : "rejected")),
    ["oid-a", "oid-late"],
  );
  assert.deepEqual(calls.blobContent, ["oid-late"]);
});

void test("which paths are files is one git read, kept for the outlines that follow", async () => {
  const { deps, calls } = fakeGit({ "c1:h/index.ts": "oid-h" }, { "oid-h": "h" });
  const sides = createHighlightSides(fakeOutliner(), deps, { scope: createDisposerScope() });
  const paths = ["h.ts", "h.tsx", "h/index.ts"].map((path) => ({ rev: "c1", path }));
  assert.deepEqual(await sides.present("/repo", paths), [false, false, true]);
  await sides.outline("/repo", [paths[2]!]);
  assert.deepEqual(calls.blobsAt, [["h.ts", "h.tsx", "h/index.ts"]]);
});

void test("blocks: each side's blocks by blob, and none unread for a generated or unsupported one", async () => {
  const { deps, calls } = fakeGit(
    {
      "c1:a.ts": "oid-a",
      "c1:dist/app.min.js": "oid-min",
      "c1:notes.xyz": "oid-x",
      "c1:bin.ts": "oid-bin",
      "c1:big.ts": "oid-big",
    },
    { "oid-a": "source", "oid-bin": "abc\0def" },
  );
  const asked: { blob: string; language: string; text: string | null; priority?: string }[] = [];
  const service = {
    ...fakeService(),
    blocks: async (
      blob: string,
      language: string,
      load: () => Promise<string | null>,
      priority?: "foreground" | "background",
    ) => {
      const text = await load();
      asked.push({ blob, language, text, priority });
      return text === null ? null : [];
    },
  };
  // Past the size limit: `blobContent` answers null without reading it.
  const blobContent: HighlightSidesDeps["blobContent"] = (oid, dir) =>
    oid === "oid-big" ? Promise.resolve(null) : deps.blobContent(oid, dir);
  const sides = createHighlightSides(
    service,
    { ...deps, blobContent },
    { scope: createDisposerScope() },
  );
  const answers = await sides.blocks(
    "/repo",
    ["a.ts", "gone.ts", "dist/app.min.js", "notes.xyz", "bin.ts", "big.ts"].map((path) => ({
      rev: "c1",
      path,
    })),
    "background",
  );
  assert.deepEqual(answers, [
    { blob: "oid-a", language: "typescript", blocks: [] },
    null,
    { blob: "oid-min", language: "javascript", blocks: null },
    { blob: "oid-x", language: null, blocks: null },
    { blob: "oid-bin", language: "typescript", blocks: null },
    { blob: "oid-big", language: "typescript", blocks: null },
  ]);
  assert.deepEqual(asked.map((call) => call.blob).toSorted(), ["oid-a", "oid-big", "oid-bin"]);
  assert.ok(asked.every((call) => call.priority === "background"));
  assert.deepEqual(calls.blobContent.toSorted(), ["oid-a", "oid-bin"]);
});

void test("blocks: a highlighter without them answers null for every side", async () => {
  const { deps } = fakeGit({}, {});
  const sides = createHighlightSides(fakeService(), deps, { scope: createDisposerScope() });
  assert.deepEqual(await sides.blocks("/repo", [{ rev: "c1", path: "a.ts" }]), [null]);
});
