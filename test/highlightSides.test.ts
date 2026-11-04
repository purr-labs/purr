import { strict as assert } from "node:assert";
import { test } from "node:test";

import { createHighlightSides, type HighlightSidesDeps } from "../src/highlightSides.ts";
import { ABSENT_BLOB } from "../src/state.ts";
import { createDisposerScope } from "../src/cache.ts";

/** Fake git: blobs by `rev:path`, counting every call. */
const fakeGit = (blobs: Record<string, string>, contents: Record<string, string>) => {
  const calls = { blobsAt: [] as string[][], generatedAttrs: 0, blobContent: [] as string[] };
  const deps: HighlightSidesDeps = {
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
  };
  return { deps, calls };
};

/** A highlighter with a memory cache: `load` runs on a miss only. */
const fakeService = () => {
  const cache = new Map<string, string[] | null>();
  const priorities: { blob: string; priority: string | undefined }[] = [];
  return {
    priorities,
    highlight: async (
      blob: string,
      _language: string,
      load: () => Promise<string | null>,
      priority?: "foreground" | "background",
    ) => {
      priorities.push({ blob, priority });
      if (cache.has(blob)) return cache.get(blob) ?? null;
      const text = await load();
      const lines = text === null ? null : text.split("\n").map((line) => `<b>${line}</b>`);
      cache.set(blob, lines);
      return lines;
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
