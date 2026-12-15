import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProviderArtifact } from "../src/providers/operations.ts";
import { artifactFingerprint, bodyHash } from "../src/artifacts/identity.ts";
import { createArtifactStore, type StoredPage } from "../src/artifacts/store.ts";

const art = (over: Partial<ProviderArtifact> = {}): ProviderArtifact => ({
  id: "a1",
  number: 1,
  format: "markdown",
  name: "Review guide",
  body: "hello",
  commitOid: "c0ffee",
  creator: null,
  updatedBy: null,
  createdAt: "2026-11-04T19:44:36Z",
  updatedAt: "2026-11-04T19:44:36Z",
  webUrl: null,
  ...over,
});
const page = (items: ProviderArtifact[]): StoredPage => ({ validator: "v", items, hasNext: false });
const meta = (a: ProviderArtifact): number => {
  const { body: _body, ...rest } = a;
  return Buffer.byteLength(JSON.stringify(rest));
};

void test("same id and timestamp, different body → different fingerprints (Review guide v2/v3)", () => {
  const v2 = art({ body: "version two" });
  const v3 = art({ body: "version three" });
  assert.equal(v2.updatedAt, v3.updatedAt);
  assert.notEqual(artifactFingerprint(v2), artifactFingerprint(v3));
  assert.notEqual(bodyHash(v2.body), bodyHash(v3.body));
});

void test("identical publications share a fingerprint", () => {
  const a = art();
  const b = art({ webUrl: "https://example.test/x", number: 7 });
  assert.equal(artifactFingerprint(a), artifactFingerprint(b));
  assert.equal(artifactFingerprint(a).length, 22);
  assert.match(artifactFingerprint(a), /^[A-Za-z0-9_-]{22}$/);
});

void test("a body on two pages is counted once", () => {
  const store = createArtifactStore();
  const a = art({ body: "x".repeat(1000) });
  store.putPage("p1", page([a]));
  const one = store.bytes();
  assert.equal(one, 1000 + meta(a));
  store.putPage("p2", page([a]));
  assert.equal(store.bytes(), 1000 + 2 * meta(a));
});

void test("over the bound, least recently read pages are evicted", () => {
  const mk = (id: string) => art({ id, body: id.repeat(1000) });
  const [a, b, c] = [mk("a"), mk("b"), mk("c")];
  const store = createArtifactStore({ maxBytes: 2 * (1000 + meta(a)) + 10 });
  store.putPage("a", page([a]));
  store.putPage("b", page([b]));
  store.page("a"); // a is now more recent than b
  store.putPage("c", page([c]));
  assert.ok(store.page("a"));
  assert.equal(store.page("b"), undefined);
  assert.ok(store.page("c"));
  assert.equal(store.byFingerprint(artifactFingerprint(b)), undefined);
  assert.ok(store.bytes() <= 2 * (1000 + meta(a)) + 10);
});

void test("the page being put is never evicted, even alone over the bound", () => {
  const store = createArtifactStore({ maxBytes: 10 });
  const a = art({ body: "x".repeat(500) });
  store.putPage("a", page([a]));
  assert.ok(store.page("a"));
  assert.equal(store.page("a")?.items[0]?.body, a.body);
});

void test("evicting a page keeps a body another page still references", () => {
  const shared = art({ id: "s", body: "s".repeat(1000) });
  const other = art({ id: "o", body: "o".repeat(1000) });
  const store = createArtifactStore({ maxBytes: 2 * (1000 + meta(shared)) + 10 });
  store.putPage("p1", page([shared]));
  store.putPage("p2", page([shared, other]));
  store.putPage("p3", page([art({ id: "z", body: "z".repeat(1000) })])); // evicts p1 then maybe p2
  // p1 gone; shared must remain only while p2 holds it
  assert.equal(store.page("p1"), undefined);
  const p2 = store.page("p2");
  if (p2) assert.equal(store.byFingerprint(artifactFingerprint(shared))?.body, shared.body);
  else assert.equal(store.byFingerprint(artifactFingerprint(shared)), undefined);

  const s2 = createArtifactStore();
  s2.putPage("p1", page([shared]));
  s2.putPage("p2", page([shared]));
  s2.putPage("p1", page([other])); // replacing p1 releases its ref
  assert.equal(s2.byFingerprint(artifactFingerprint(shared))?.body, shared.body);
  s2.putPage("p2", page([]));
  assert.equal(s2.byFingerprint(artifactFingerprint(shared)), undefined);
  assert.equal(s2.bytes(), 1000 + meta(other));
});

void test("byFingerprint finds an item on any stored page", () => {
  const store = createArtifactStore();
  const a = art({ id: "a", body: "aaa" });
  const b = art({ id: "b", body: "bbb" });
  store.putPage("p1", page([a]));
  store.putPage("p2", page([b]));
  assert.deepEqual(store.byFingerprint(artifactFingerprint(a)), a);
  assert.deepEqual(store.byFingerprint(artifactFingerprint(b)), b);
  assert.equal(store.byFingerprint("nope"), undefined);
});
