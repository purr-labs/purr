import { test } from "node:test";
import assert from "node:assert/strict";
import type { ArtifactsPageResult, ProviderArtifact } from "../src/providers/operations.ts";
import { ARTIFACT_PAGE_CAP, loadArtifactList } from "../src/artifacts/load.ts";
import { createArtifactStore } from "../src/artifacts/store.ts";

const art = (id: string, body = "b"): ProviderArtifact => ({
  id,
  number: 1,
  format: "markdown",
  name: id,
  body,
  commitOid: "c0ffee",
  creator: null,
  updatedBy: null,
  createdAt: "2026-11-04T19:44:36Z",
  updatedAt: "2026-11-04T19:44:36Z",
  webUrl: null,
});

interface FakePage {
  etag: string;
  items: ProviderArtifact[];
  hasNext: boolean;
  fail?: boolean;
}
/** A fake server: a 304 when the validator matches, like GitHub (no Link on a 304). */
const fakeOps = (pages: FakePage[]) => {
  const calls: { page: number; validator: string | null }[] = [];
  const ops = {
    artifactsPage: async (
      _selection: unknown,
      page: number,
      validator: string | null,
    ): Promise<ArtifactsPageResult> => {
      calls.push({ page, validator });
      const p = pages[page - 1]!;
      if (p.fail) throw new Error(`boom page ${page}`);
      if (validator === p.etag) return { kind: "not-modified" };
      return { kind: "page", items: p.items, hasNext: p.hasNext, validator: p.etag };
    },
  };
  return { ops, calls };
};
const two = (): FakePage[] => [
  { etag: "e1", items: [art("a")], hasNext: true },
  { etag: "e2", items: [art("b")], hasNext: false },
];

void test("second load sends each page's validator", async () => {
  const { ops, calls } = fakeOps(two());
  const store = createArtifactStore();
  await loadArtifactList(ops, store, "k", "all");
  calls.length = 0;
  const second = await loadArtifactList(ops, store, "k", "all");
  assert.deepEqual(calls, [
    { page: 1, validator: "e1" },
    { page: 2, validator: "e2" },
  ]);
  assert.deepEqual(
    second.items.map((a) => a.id),
    ["a", "b"],
  );
  assert.equal(second.truncated, false);
});

void test("304 on page 1 still revalidates page 2 and picks up its change", async () => {
  const pages = two();
  const { ops, calls } = fakeOps(pages);
  const store = createArtifactStore();
  await loadArtifactList(ops, store, "k", "all");
  pages[1] = { etag: "e2b", items: [art("b2")], hasNext: false };
  calls.length = 0;
  const second = await loadArtifactList(ops, store, "k", "all");
  assert.equal(calls.length, 2);
  assert.deepEqual(
    second.items.map((a) => a.id),
    ["a", "b2"],
  );
});

void test("a 304 reuses the stored hasNext (Link missing on 304)", async () => {
  const { ops } = fakeOps(two());
  const store = createArtifactStore();
  await loadArtifactList(ops, store, "k", "all");
  // Page 1 answers 304, which carries no Link; page 2 is only reached via the stored hasNext.
  const second = await loadArtifactList(ops, store, "k", "all");
  assert.equal(second.items.length, 2);
});

void test("a 304 with no stored page stops with truncated", async () => {
  const ops = {
    artifactsPage: async (): Promise<ArtifactsPageResult> => ({ kind: "not-modified" }),
  };
  const r = await loadArtifactList(ops, createArtifactStore(), "k", "all");
  assert.deepEqual(r, { items: [], truncated: true });
});

void test("error on page 2 returns page 1 items with truncated", async () => {
  const pages = two();
  pages[1]!.fail = true;
  const { ops } = fakeOps(pages);
  const r = await loadArtifactList(ops, createArtifactStore(), "k", "all");
  assert.deepEqual(
    r.items.map((a) => a.id),
    ["a"],
  );
  assert.equal(r.truncated, true);
});

void test("error on page 1 rejects", async () => {
  const pages = two();
  pages[0]!.fail = true;
  const { ops } = fakeOps(pages);
  await assert.rejects(loadArtifactList(ops, createArtifactStore(), "k", "all"), /boom page 1/);
});

void test("hasNext at the cap marks truncated", async () => {
  const pages: FakePage[] = Array.from({ length: 5 }, (_, i) => ({
    etag: `e${i}`,
    items: [art(`a${i}`)],
    hasNext: true,
  }));
  const { ops, calls } = fakeOps(pages);
  const r = await loadArtifactList(ops, createArtifactStore(), "k", "all", 3);
  assert.equal(calls.length, 3);
  assert.equal(r.items.length, 3);
  assert.equal(r.truncated, true);
  assert.equal(ARTIFACT_PAGE_CAP, 10);
});

void test("the cap does not truncate when the last page has no next", async () => {
  const { ops } = fakeOps(two());
  const r = await loadArtifactList(ops, createArtifactStore(), "k", "all", 2);
  assert.equal(r.truncated, false);
});
