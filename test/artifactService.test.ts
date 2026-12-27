// The artifact service (spec §5.3, §6): a fingerprint is looked up only in the asking PR's lists,
// and the store is the single owner of body bytes, so its byte bound bounds every body held.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { AccountChangedError, SignedOutError } from "../src/account/account.ts";
import { createDisposerScope, type CacheAccount } from "../src/cache.ts";
import { ArtifactVersionGoneError } from "../src/artifacts/errors.ts";
import { MAX_ARTIFACT_BODY_BYTES } from "@purr/api-types";
import { artifactFingerprint } from "../src/artifacts/identity.ts";
import { createArtifactService } from "../src/artifacts/service.ts";
import { createArtifactStore, type ArtifactStore } from "../src/artifacts/store.ts";
import type { RelationContext } from "../src/artifacts/summaries.ts";
import type {
  ArtifactSelection,
  ArtifactsPageResult,
  ProviderArtifact,
} from "../src/providers/operations.ts";
import { githubKey } from "./helpers/changeKeys.ts";

const art = (over: Partial<ProviderArtifact> = {}): ProviderArtifact => ({
  id: "77",
  number: 4,
  format: "html",
  name: "Visual diff",
  body: "<p>hi</p>",
  commitOid: null,
  creator: null,
  updatedBy: null,
  createdAt: "2026-12-15T19:40:00Z",
  updatedAt: "2026-12-15T19:44:36Z",
  webUrl: null,
  ...over,
});

const ctx = (commit: string): RelationContext => ({
  commit,
  displayedHead: commit,
  sessionCommits: [commit],
  commitsComplete: true,
  upstreamHead: null,
});

/** One PR's provider: each selection's single page is `items(selection)`. */
const opsOf = (items: (selection: ArtifactSelection) => readonly ProviderArtifact[]) => ({
  artifactsPage: async (selection: ArtifactSelection): Promise<ArtifactsPageResult> => ({
    kind: "page",
    items: items(selection),
    hasNext: false,
    validator: null,
  }),
  artifactHistoryPage: async () => ({ versions: [], hasNext: false }),
});

/** A service over `store`; every map its caches keep, to look into. */
const serviceOf = (t: TestContext, store: ArtifactStore) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const maps: object[] = [];
  const service = createArtifactService({
    scope,
    store,
    makeMap: <MK, MV>() => {
      const map = new Map<MK, MV>();
      maps.push(map);
      return map;
    },
  });
  return { service, maps };
};

/** Every distinct string held under a `body` key anywhere in `roots`. */
const bodiesIn = (roots: readonly unknown[]): Set<string> => {
  const found = new Set<string>();
  const seen = new Set<object>();
  const walk = (value: unknown): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    if (value instanceof Promise) return;
    if (value instanceof Map) {
      for (const inner of value.values()) walk(inner);
      return;
    }
    for (const [key, inner] of Object.entries(value)) {
      if (key === "body" && typeof inner === "string") found.add(inner);
      else walk(inner);
    }
  };
  for (const root of roots) walk(root);
  return found;
};

const PR_A = githubKey("octo/smoke#1");
const PR_B = githubKey("octo/private#2");
const mint = (fingerprint: string, key: string): string => `token:${key}:${fingerprint}`;

void test("content: another PR's fingerprint answers as an unknown one (version gone)", async (t) => {
  const { service } = serviceOf(t, createArtifactStore());
  const mine = art({ id: "77", body: "<p>PR A's</p>" });
  const theirs = art({ id: "77", body: "<p>PR B's, private</p>", commitOid: "b".repeat(40) });
  const opsA = opsOf(() => [mine]);
  const opsB = opsOf(() => [theirs]);
  await service.scoped(opsB, PR_B, ctx("b".repeat(40)), undefined);
  // B's version is held, and served through B.
  const fpB = artifactFingerprint(theirs);
  const throughB = await service.content(
    opsB,
    PR_B,
    ctx("b".repeat(40)),
    "77",
    fpB,
    mint,
    undefined,
  );
  assert.equal(throughB.format === "html" && throughB.source, theirs.body);
  // Through A, under the same artifact key: the same answer as a fingerprint nobody holds.
  const cross = await service
    .content(opsA, PR_A, ctx("a".repeat(40)), "77", fpB, mint, undefined)
    .then(
      () => "served",
      (error: unknown) => error,
    );
  const unknown = await service
    .content(opsA, PR_A, ctx("a".repeat(40)), "77", "x".repeat(22), mint, undefined)
    .then(
      () => "served",
      (error: unknown) => error,
    );
  assert.ok(cross instanceof ArtifactVersionGoneError, String(cross));
  assert.ok(unknown instanceof ArtifactVersionGoneError, String(unknown));
});

void test("a read is cached under the account it is given, and under none's when given none", async (t) => {
  const { service } = serviceOf(t, createArtifactStore());
  let generation = 1;
  const account: CacheAccount = { generation: () => generation, registerScoped: () => () => {} };
  let reads = 0;
  const provided = opsOf(() => [art()]);
  /** Its provider's list, during whose every read the account changes. */
  const ops = {
    ...provided,
    artifactsPage: async (selection: ArtifactSelection): Promise<ArtifactsPageResult> => {
      reads++;
      generation++;
      return await provided.artifactsPage(selection);
    },
  };
  await service.newest(ops, PR_A, ctx("a".repeat(40)), account);
  await service.newest(ops, PR_A, ctx("a".repeat(40)), account);
  assert.equal(reads, 2, "an account's read is not kept once the account changed");
  await service.newest(ops, PR_B, ctx("b".repeat(40)), undefined);
  await service.newest(ops, PR_B, ctx("b".repeat(40)), undefined);
  assert.equal(reads, 3, "a read with no account is kept");
});

void test("content: an account error reading the history fails the read, never 'Version unknown'", async (t) => {
  for (const accountError of [new SignedOutError(), new AccountChangedError()]) {
    const { service } = serviceOf(t, createArtifactStore());
    const item = art({ id: "77", body: "<p>hi</p>" });
    const ops = {
      ...opsOf(() => [item]),
      artifactHistoryPage: async (): Promise<never> => {
        throw accountError;
      },
    };
    await service.scoped(ops, PR_A, ctx("a".repeat(40)), undefined);
    const fingerprint = artifactFingerprint(item);
    const answer = await service
      .content(ops, PR_A, ctx("a".repeat(40)), "77", fingerprint, mint, undefined)
      .then(
        (content) => content,
        (error: unknown) => error,
      );
    assert.equal(answer, accountError);
  }
});

void test("content: another unreadable history answers 'Version unknown' (null)", async (t) => {
  const { service } = serviceOf(t, createArtifactStore());
  const item = art({ id: "77", body: "<p>hi</p>" });
  const ops = {
    ...opsOf(() => [item]),
    artifactHistoryPage: async (): Promise<never> => {
      throw new Error("history 404");
    },
  };
  await service.scoped(ops, PR_A, ctx("a".repeat(40)), undefined);
  const content = await service.content(
    ops,
    PR_A,
    ctx("a".repeat(40)),
    "77",
    artifactFingerprint(item),
    mint,
    undefined,
  );
  assert.equal(content.version, null);
});

void test("content: a version's number is read from the PR's own history, on each host", async (t) => {
  const { service } = serviceOf(t, createArtifactStore());
  // One host's mirror of the other: the same artifact to the last byte, so the same fingerprint.
  const item = art({ id: "77" });
  const historyOf = (version: number) => ({
    ...opsOf(() => [item]),
    artifactHistoryPage: async () => ({
      versions: [
        {
          version,
          name: item.name,
          body: item.body,
          commitOid: null,
          createdAt: item.updatedAt,
          author: null,
        },
      ],
      hasNext: false,
    }),
  });
  const versionOn = async (host: string, version: number) =>
    (
      await service.content(
        historyOf(version),
        githubKey("octo/smoke#1", host),
        ctx("a".repeat(40)),
        "77",
        artifactFingerprint(item),
        mint,
        undefined,
      )
    ).version;
  assert.equal(await versionOn("github.com", 3), 3);
  assert.equal(await versionOn("ghe.example.com", 5), 5);
});

void test("body (frame route): another PR's fingerprint is not found, as an evicted one", async (t) => {
  const { service } = serviceOf(t, createArtifactStore());
  const mine = art({ id: "77", body: "<p>PR A's</p>" });
  const theirs = art({ id: "78", body: "<p>PR B's, private</p>" });
  await service.scoped(
    opsOf(() => [mine]),
    PR_A,
    ctx("a".repeat(40)),
    undefined,
  );
  await service.scoped(
    opsOf(() => [theirs]),
    PR_B,
    ctx("b".repeat(40)),
    undefined,
  );
  assert.equal(service.body(PR_B, artifactFingerprint(theirs))?.body, theirs.body);
  assert.equal(service.body(PR_A, artifactFingerprint(mine))?.body, mine.body);
  assert.equal(service.body(PR_A, artifactFingerprint(theirs)), undefined);
  assert.equal(service.body(PR_B, artifactFingerprint(mine)), undefined);
});

void test("the store's byte bound bounds every body the service's caches hold", async (t) => {
  const maxBytes = 1_500;
  const store = createArtifactStore({ maxBytes });
  const { service, maps } = serviceOf(t, store);
  const commits = Array.from({ length: 20 }, (_, n) => n.toString(16).padStart(40, "0"));
  const ops = opsOf((selection) =>
    selection === "all"
      ? []
      : [art({ commitOid: selection.commit, body: `${selection.commit}:`.padEnd(1_000, "x") })],
  );
  for (const commit of commits) await service.scoped(ops, PR_A, ctx(commit), undefined);
  // Bodies only the list caches hold (none, once lists keep no bodies) plus what the store holds.
  const listed = [...bodiesIn(maps)];
  const listedBytes = listed.reduce((sum, body) => sum + Buffer.byteLength(body), 0);
  assert.ok(
    listedBytes + store.bytes() <= maxBytes,
    `${listed.length} bodies (${listedBytes} B) in the caches, ${store.bytes()} B in the store`,
  );
  // An evicted commit's version is still served: read again into the store, not from a cache.
  const first = art({ commitOid: commits[0]!, body: `${commits[0]!}:`.padEnd(1_000, "x") });
  const again = await service.content(
    ops,
    PR_A,
    ctx(commits[0]!),
    "77",
    artifactFingerprint(first),
    mint,
    undefined,
  );
  assert.equal(again.format === "html" && again.source, first.body);
});

void test("scoped: a fresh commit list paired with a cached older `all` list offers no older 'latest'", async (t) => {
  const { service } = serviceOf(t, createArtifactStore());
  const C = "c".repeat(40);
  const v1 = art({ commitOid: C, body: "v1", updatedAt: "2026-12-15T19:44:36Z" });
  const v2 = art({ commitOid: C, body: "v2", updatedAt: "2026-12-15T19:50:00Z" });
  let published = v1;
  const ops = opsOf(() => [published]);
  // Discovery reads (and caches, 5 s) `all` at v1; v2 is then published for C.
  await service.newest(ops, PR_A, ctx(C), undefined);
  published = v2;
  const payload = await service.scoped(ops, PR_A, ctx(C), undefined);
  const [summary] = payload.artifacts;
  assert.equal(summary?.selected?.fingerprint, artifactFingerprint(v2));
  assert.equal(summary?.newest.fingerprint, artifactFingerprint(v2));
});

void test("scoped: C's list cut short by a failed page leaves its absent artifacts unknown", async (t) => {
  const { service } = serviceOf(t, createArtifactStore());
  const C = "c".repeat(40);
  const first = art({ id: "1", number: 1, commitOid: C, body: "one" });
  const second = art({ id: "2", number: 2, commitOid: C, body: "two" });
  const ops = {
    artifactsPage: async (
      selection: ArtifactSelection,
      page: number,
    ): Promise<ArtifactsPageResult> => {
      if (selection === "all")
        return { kind: "page", items: [first, second], hasNext: false, validator: null };
      if (page === 2) throw new Error("page 2 failed");
      return { kind: "page", items: [first], hasNext: true, validator: null };
    },
    artifactHistoryPage: async () => ({ versions: [], hasNext: false }),
  };
  const payload = await service.scoped(ops, PR_A, ctx(C), undefined);
  assert.equal(payload.truncated, true);
  const byKey = new Map(payload.artifacts.map((a) => [a.key, a]));
  assert.equal(byKey.get("1")?.selectedKnown, true);
  // Not "no version for this commit": C's list never reached page two.
  assert.equal(byKey.get("2")?.selected, null);
  assert.equal(byKey.get("2")?.selectedKnown, false);
});

void test("content: a version recovery just read is served even when the next page evicts it", async (t) => {
  // Two pages whose bodies together exceed the bound: the commit page is stored first, then the
  // `all` page evicts it. The version was read; it is not gone.
  const store = createArtifactStore({ maxBytes: 1_500 });
  let commitStored!: () => void;
  const commitPageStored = new Promise<void>((resolve) => (commitStored = resolve));
  const watched: ArtifactStore = {
    ...store,
    putPage(pageKey, page) {
      store.putPage(pageKey, page);
      if (pageKey.includes("|commit:")) commitStored();
    },
  };
  const { service } = serviceOf(t, watched);
  const C = "c".repeat(40);
  const requested = art({ id: "77", commitOid: C, body: "requested:".padEnd(1_000, "x") });
  const other = art({ id: "78", number: 5, body: "other:".padEnd(1_000, "y") });
  const ops = {
    artifactsPage: async (selection: ArtifactSelection): Promise<ArtifactsPageResult> => {
      if (selection !== "all")
        return { kind: "page", items: [requested], hasNext: false, validator: null };
      await commitPageStored;
      return { kind: "page", items: [other], hasNext: false, validator: null };
    },
    artifactHistoryPage: async () => ({ versions: [], hasNext: false }),
  };
  const fingerprint = artifactFingerprint(requested);
  const content = await service.content(ops, PR_A, ctx(C), "77", fingerprint, mint, undefined);
  // The bound held: the commit page was evicted.
  assert.equal(store.byFingerprint(PR_A, fingerprint), undefined);
  assert.equal(content.format === "html" && content.source, requested.body);
});

void test("content: a stored version over the served limit answers tooLarge, with nothing to serve", async (t) => {
  const { service } = serviceOf(t, createArtifactStore());
  const big = art({ id: "77", body: "x".repeat(MAX_ARTIFACT_BODY_BYTES + 1) });
  const md = art({ id: "78", format: "markdown", body: "y".repeat(MAX_ARTIFACT_BODY_BYTES + 1) });
  const ops = opsOf(() => [big, md]);
  await service.scoped(ops, PR_A, ctx("a".repeat(40)), undefined);
  const html = await service.content(
    ops,
    PR_A,
    ctx("a".repeat(40)),
    "77",
    artifactFingerprint(big),
    mint,
    undefined,
  );
  assert.equal(html.tooLarge, true);
  assert.ok(html.format === "html");
  assert.equal(html.source, null);
  assert.equal(html.previewToken, null);
  const markdown = await service.content(
    ops,
    PR_A,
    ctx("a".repeat(40)),
    "78",
    artifactFingerprint(md),
    mint,
    undefined,
  );
  assert.equal(markdown.tooLarge, true);
  assert.ok(markdown.format === "markdown");
  assert.equal(markdown.body, null);
  // The frame route is handed no body to serve.
  assert.equal(service.body(PR_A, artifactFingerprint(big))?.body, "");
});
