import { test } from "node:test";
import assert from "node:assert/strict";
import { ARTIFACT_HISTORY_PAGE_CAP, resolveVersionNumber } from "../src/artifacts/versions.ts";
import { bodyHash } from "../src/artifacts/identity.ts";
import type { ProviderArtifact, ProviderArtifactVersion } from "../src/providers/operations.ts";

const C1 = "198e71ce2327f6a36b6701f9bce1c1206907bf0f";
const C2 = "c1f7f3f9ac1ef40d0c2f05e0f874bd1bf2ea7480";
const T = "2026-12-15T01:00:00Z";

const ver = (version: number, body: string, extra: Partial<ProviderArtifactVersion> = {}) => ({
  version,
  name: "Review guide",
  body,
  commitOid: C1,
  createdAt: T,
  author: null,
  ...extra,
});

const artifact = (extra: Partial<ProviderArtifact> = {}): ProviderArtifact => ({
  id: "a",
  number: 1,
  format: "markdown",
  name: "Review guide",
  body: "body",
  commitOid: C1,
  creator: null,
  updatedBy: null,
  createdAt: T,
  updatedAt: T,
  webUrl: null,
  ...extra,
});

/** History pages, newest first; records the pages asked for. */
const history = (pages: ProviderArtifactVersion[][]) => {
  const asked: Array<[number, number]> = [];
  return {
    asked,
    ops: {
      artifactHistoryPage: async (n: number, page: number) => {
        asked.push([n, page]);
        return { versions: pages[page - 1] ?? [], hasNext: page < pages.length };
      },
    },
  };
};

void test("v2 and v3 sharing a timestamp resolve to their own numbers", async () => {
  const h = history([[ver(3, "three"), ver(2, "two"), ver(1, "one", { createdAt: "x" })]]);
  assert.equal(await resolveVersionNumber(h.ops, artifact({ body: "two" })), 2);
  assert.equal(await resolveVersionNumber(h.ops, artifact({ body: "three" })), 3);
});

void test("the commit must match too", async () => {
  const h = history([[ver(2, "body", { commitOid: C2 }), ver(1, "body")]]);
  assert.equal(await resolveVersionNumber(h.ops, artifact()), 1);
});

void test("the timestamp must match too", async () => {
  const h = history([[ver(2, "body", { createdAt: "other" }), ver(1, "body")]]);
  assert.equal(await resolveVersionNumber(h.ops, artifact()), 1);
});

void test("a match on history page 2 is found", async () => {
  const h = history([[ver(3, "three")], [ver(2, "two")]]);
  assert.equal(await resolveVersionNumber(h.ops, artifact({ body: "two" })), 2);
  assert.deepEqual(h.asked, [
    [1, 1],
    [1, 2],
  ]);
});

void test("not found within the cap is null, never the newest number", async () => {
  const pages = Array.from({ length: ARTIFACT_HISTORY_PAGE_CAP + 5 }, (_, i) => [
    ver(100 - i, `other ${i}`),
  ]);
  const h = history(pages);
  assert.equal(await resolveVersionNumber(h.ops, artifact({ body: "gone" })), null);
  assert.equal(h.asked.length, ARTIFACT_HISTORY_PAGE_CAP);
  // A match beyond a smaller cap is not found either.
  const h2 = history([[ver(3, "x")], [ver(2, "y")], [ver(1, "gone")]]);
  assert.equal(await resolveVersionNumber(h2.ops, artifact({ body: "gone" }), 2), null);
});

void test("an exhausted history is null", async () => {
  const h = history([[ver(1, "x")]]);
  assert.equal(await resolveVersionNumber(h.ops, artifact({ body: "gone" })), null);
  assert.equal(h.asked.length, 1);
});

void test("an identical restore resolves to the newest identical version", async () => {
  const h = history([[ver(3, "same"), ver(2, "different"), ver(1, "same")]]);
  assert.equal(await resolveVersionNumber(h.ops, artifact({ body: "same" })), 3);
});

void test("an artifact without a number is null without a call", async () => {
  const h = history([[ver(1, "body")]]);
  assert.equal(await resolveVersionNumber(h.ops, artifact({ number: null })), null);
  assert.equal(h.asked.length, 0);
});

void test("history errors propagate", async () => {
  const ops = {
    artifactHistoryPage: async () => {
      throw new Error("boom");
    },
  };
  await assert.rejects(resolveVersionNumber(ops, artifact()), /boom/);
});

void test("a stored version whose body was omitted still resolves by its hash", async () => {
  const h = history([[ver(3, "three"), ver(2, "two")]]);
  const omitted = artifact({ body: "", omittedBody: { bytes: 3, hash: bodyHash("two") } });
  assert.equal(await resolveVersionNumber(h.ops, omitted), 2);
});
