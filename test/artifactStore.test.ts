import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProviderArtifact } from "../src/providers/operations.ts";
import {
  artifactFingerprint,
  artifactListKey,
  artifactPageKey,
  bodyHash,
  isArtifactPageOf,
  listedArtifact,
} from "../src/artifacts/identity.ts";
import { MAX_ARTIFACT_BODY_BYTES } from "@purr/api-types";
import { createArtifactStore, type StoredPage } from "../src/artifacts/store.ts";
import { githubKey, localKey } from "./helpers/changeKeys.ts";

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
const PR = githubKey("octo/smoke#1");
/** Page 1 of PR `prKey`'s list for commit `name`. */
const pk = (name: string, prKey = PR): string =>
  artifactPageKey(artifactListKey(prKey, { commit: name }), 1);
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
  store.putPage(pk("p1"), page([a]));
  const one = store.bytes();
  assert.equal(one, 1000 + meta(a));
  store.putPage(pk("p2"), page([a]));
  assert.equal(store.bytes(), 1000 + 2 * meta(a));
});

void test("over the bound, least recently read pages are evicted", () => {
  const mk = (id: string) => art({ id, body: id.repeat(1000) });
  const [a, b, c] = [mk("a"), mk("b"), mk("c")];
  const store = createArtifactStore({ maxBytes: 2 * (1000 + meta(a)) + 10 });
  store.putPage(pk("a"), page([a]));
  store.putPage(pk("b"), page([b]));
  store.page(pk("a")); // a is now more recent than b
  store.putPage(pk("c"), page([c]));
  assert.ok(store.page(pk("a")));
  assert.equal(store.page(pk("b")), undefined);
  assert.ok(store.page(pk("c")));
  assert.equal(store.byFingerprint(PR, artifactFingerprint(b)), undefined);
  assert.ok(store.bytes() <= 2 * (1000 + meta(a)) + 10);
});

void test("the page being put is never evicted, even alone over the bound", () => {
  const store = createArtifactStore({ maxBytes: 10 });
  const a = art({ body: "x".repeat(500) });
  store.putPage(pk("a"), page([a]));
  assert.ok(store.page(pk("a")));
  assert.equal(store.page(pk("a"))?.items[0]?.body, a.body);
});

void test("evicting a page keeps a body another page still references", () => {
  const shared = art({ id: "s", body: "s".repeat(1000) });
  const other = art({ id: "o", body: "o".repeat(1000) });
  const store = createArtifactStore({ maxBytes: 2 * (1000 + meta(shared)) + 10 });
  store.putPage(pk("p1"), page([shared]));
  store.putPage(pk("p2"), page([shared, other]));
  store.putPage(pk("p3"), page([art({ id: "z", body: "z".repeat(1000) })])); // evicts p1 then maybe p2
  // p1 gone; shared must remain only while p2 holds it
  assert.equal(store.page(pk("p1")), undefined);
  const p2 = store.page(pk("p2"));
  if (p2) assert.equal(store.byFingerprint(PR, artifactFingerprint(shared))?.body, shared.body);
  else assert.equal(store.byFingerprint(PR, artifactFingerprint(shared)), undefined);

  const s2 = createArtifactStore();
  s2.putPage(pk("p1"), page([shared]));
  s2.putPage(pk("p2"), page([shared]));
  s2.putPage(pk("p1"), page([other])); // replacing p1 releases its ref
  assert.equal(s2.byFingerprint(PR, artifactFingerprint(shared))?.body, shared.body);
  s2.putPage(pk("p2"), page([]));
  assert.equal(s2.byFingerprint(PR, artifactFingerprint(shared)), undefined);
  assert.equal(s2.bytes(), 1000 + meta(other));
});

void test("byFingerprint finds an item on any stored page", () => {
  const store = createArtifactStore();
  const a = art({ id: "a", body: "aaa" });
  const b = art({ id: "b", body: "bbb" });
  store.putPage(pk("p1"), page([a]));
  store.putPage(pk("p2"), page([b]));
  assert.deepEqual(store.byFingerprint(PR, artifactFingerprint(a)), a);
  assert.deepEqual(store.byFingerprint(PR, artifactFingerprint(b)), b);
  assert.equal(store.byFingerprint(PR, "nope"), undefined);
});

void test("byFingerprint searches only the asking PR's pages", () => {
  const store = createArtifactStore();
  const a = art({ id: "a", body: "PR A's" });
  const b = art({ id: "b", body: "PR B's, private" });
  store.putPage(pk("c1", githubKey("octo/smoke#1")), page([a]));
  store.putPage(artifactPageKey(artifactListKey(githubKey("octo/smoke#2"), "all"), 1), page([b]));
  assert.deepEqual(store.byFingerprint(githubKey("octo/smoke#2"), artifactFingerprint(b)), b);
  assert.equal(store.byFingerprint(githubKey("octo/smoke#1"), artifactFingerprint(b)), undefined);
  assert.equal(store.byFingerprint(githubKey("octo/smoke#2"), artifactFingerprint(a)), undefined);
});

void test("a PR's pages are told apart exactly, never by a bare prefix", () => {
  const list = artifactListKey(localKey("x"), { commit: "abc" });
  assert.ok(isArtifactPageOf(artifactPageKey(list, 3), localKey("x")));
  assert.ok(
    isArtifactPageOf(artifactPageKey(artifactListKey(localKey("x"), "all"), 1), localKey("x")),
  );
  // PR "x|commit:abc" (a key that begins with "x|") is not PR "x", nor the other way round.
  const longer = artifactPageKey(artifactListKey(localKey("x|commit:abc"), "all"), 1);
  assert.ok(isArtifactPageOf(longer, localKey("x|commit:abc")));
  assert.equal(isArtifactPageOf(longer, localKey("x")), false);
  assert.equal(isArtifactPageOf(artifactPageKey(list, 1), localKey("x|commit:abc")), false);
  assert.equal(isArtifactPageOf(artifactPageKey(list, 1), localKey("y")), false);
});

void test("a body over the served limit is not held: metadata, size and hash only", () => {
  const store = createArtifactStore();
  const big = art({ body: "x".repeat(MAX_ARTIFACT_BODY_BYTES + 1) });
  store.putPage(pk("big"), page([big]));
  assert.equal(store.bytes(), meta(big));
  const [held] = store.page(pk("big"))!.items;
  assert.equal(held!.body, "");
  assert.deepEqual(held!.omittedBody, {
    bytes: MAX_ARTIFACT_BODY_BYTES + 1,
    hash: bodyHash(big.body),
  });
  // Its identity and listed size are the original's.
  assert.equal(artifactFingerprint(held!), artifactFingerprint(big));
  assert.equal(
    store.byFingerprint(PR, artifactFingerprint(big))?.omittedBody?.bytes,
    MAX_ARTIFACT_BODY_BYTES + 1,
  );
  assert.equal(listedArtifact(held!).size, MAX_ARTIFACT_BODY_BYTES + 1);
  assert.equal(listedArtifact(held!).fingerprint, listedArtifact(big).fingerprint);
});

void test("a body exactly at the served limit is held whole", () => {
  const store = createArtifactStore();
  const atLimit = art({ body: "x".repeat(MAX_ARTIFACT_BODY_BYTES) });
  store.putPage(pk("at"), page([atLimit]));
  assert.equal(store.bytes(), meta(atLimit) + MAX_ARTIFACT_BODY_BYTES);
  const [held] = store.page(pk("at"))!.items;
  assert.equal(held!.body, atLimit.body);
  assert.equal(held!.omittedBody, undefined);
});
