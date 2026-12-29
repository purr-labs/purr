/**
 * PR artifacts as the routes serve them (spec §5.3): the lists, joined into summaries judged
 * against the displayed review's commit, and one version's content.
 *
 * Shared caches hold successful provider data only (`{ on: "shared" }`, failures never kept):
 * a load fails by throwing, so an error is answered under the identity that asked and never
 * reused. Viewer-relative data is not computed here. A read is cached under the epoch of the
 * account it is given, and one given none (a local change's) under no account's.
 */
import {
  MAX_ARTIFACT_BODY_BYTES,
  type ArtifactContentPayload,
  type ArtifactsPayload,
} from "@purr/api-types";
import { createCache, isAccountError, type CacheAccount, type DisposerScope } from "../cache.ts";
import type {
  ArtifactSelection,
  ChangeOperations,
  ProviderArtifact,
} from "../providers/operations.ts";
import type { ChangeKey } from "../providers/dispatch.ts";
import { ArtifactVersionGoneError } from "./errors.ts";
import { artifactBodyBytes, artifactFingerprint, artifactListKey } from "./identity.ts";
import { loadArtifactList, type LoadedList } from "./load.ts";
import { createArtifactStore, type ArtifactStore } from "./store.ts";
import { summarize, type RelationContext } from "./summaries.ts";
import { resolveVersionNumber } from "./versions.ts";

type ArtifactOps = Pick<ChangeOperations, "artifactsPage" | "artifactHistoryPage">;

/** What a read with no account is cached under: an epoch no account change moves. */
const NO_ACCOUNT: CacheAccount = { generation: () => 0, registerScoped: () => () => {} };

/**
 * Every read is given the `account` serving it, or `undefined` for a change that needs none.
 * Required, so a caller that forgets it does not cache a read no account change ends.
 */
export interface ArtifactService {
  /** Discovery: each artifact's newest version, judged against `ctx.commit` (the displayed head). */
  newest(
    ops: ArtifactOps,
    prKey: ChangeKey,
    ctx: RelationContext,
    account: CacheAccount | undefined,
  ): Promise<ArtifactsPayload>;
  /** The scope's list (`ctx.commit`'s versions) joined with each artifact's newest version. */
  scoped(
    ops: ArtifactOps,
    prKey: ChangeKey,
    ctx: RelationContext,
    account: CacheAccount | undefined,
  ): Promise<ArtifactsPayload>;
  /** The exact version `fingerprint` of artifact `key`; gone upstream is `ArtifactVersionGoneError`. */
  content(
    ops: ArtifactOps,
    prKey: ChangeKey,
    ctx: RelationContext,
    key: string,
    fingerprint: string,
    mintPreview: (fingerprint: string, key: string) => string,
    account: CacheAccount | undefined,
  ): Promise<ArtifactContentPayload>;
  /**
   * As `content`, the version as its provider has it: nothing is read of its history, and nothing
   * made to show it.
   */
  source(
    ops: ArtifactOps,
    prKey: ChangeKey,
    ctx: RelationContext,
    key: string,
    fingerprint: string,
    account: CacheAccount | undefined,
  ): Promise<ProviderArtifact>;
  /**
   * The stored version `fingerprint` of PR `prKey` (the frame token's change), for the frame
   * route. Another PR's version is not found: the same answer as an evicted one.
   */
  readonly body: (prKey: ChangeKey, fingerprint: string) => ProviderArtifact | undefined;
  /**
   * Reads the newest list again, past the cached one, handing `onPage` each page's artifacts (a
   * revalidated page's too) and waiting for it before the next page can evict them.
   */
  reload(
    ops: ArtifactOps,
    prKey: ChangeKey,
    onPage: (items: readonly ProviderArtifact[]) => Promise<void>,
    account: CacheAccount | undefined,
  ): Promise<void>;
}

export const createArtifactService = (deps: {
  scope: DisposerScope;
  store?: ArtifactStore;
  /** Test seam: the caches' maps (`createCache`'s own `makeMap`), so a test can see what they hold. */
  makeMap?: <MK, MV>() => Map<MK, MV>;
}): ArtifactService => {
  const store = deps.store ?? createArtifactStore();
  const owner = {
    account: NO_ACCOUNT,
    scope: deps.scope,
    ...(deps.makeMap ? { makeMap: deps.makeMap } : {}),
  };
  // Lists hold no bodies (`ListedArtifact`): the store's byte bound is the bound on body bytes.
  const lists = createCache<string, LoadedList>(
    {
      name: "artifactLists",
      invalidation: { on: "shared" },
      okTtlMs: 5_000,
      failureTtlMs: 0,
      maxEntries: 500,
    },
    owner,
    (k) => k,
  );
  const versions = createCache<string, number | null>(
    {
      name: "artifactVersions",
      invalidation: { on: "shared" },
      okTtlMs: 10 * 60_000,
      failureTtlMs: 0,
      maxEntries: 2_000,
    },
    owner,
    (k) => k,
  );

  const listOf = async (
    ops: ArtifactOps,
    prKey: ChangeKey,
    selection: ArtifactSelection,
    account: CacheAccount | undefined,
    via: ArtifactStore = store,
    onPage?: (items: readonly ProviderArtifact[]) => Promise<void>,
  ): Promise<LoadedList> => {
    const key = artifactListKey(prKey, selection);
    const answer = await lists.get(
      key,
      async () => ({
        kind: "ok",
        value: await loadArtifactList(ops, via, key, selection, undefined, onPage),
      }),
      account === undefined ? undefined : { account },
    );
    return answer.value;
  };

  const newestList = (ops: ArtifactOps, prKey: ChangeKey, account: CacheAccount | undefined) =>
    listOf(ops, prKey, "all", account);

  /**
   * The version number of `artifact`'s content; an unreadable history is "unknown" (null). An
   * account error (signed out, the account changed) is not an unreadable history: it fails the
   * read, as it does every other read under that account. Kept for the PR it was read for: two
   * hosts can hold one artifact to the last byte, each with a history of its own.
   */
  const versionOf = async (
    ops: ArtifactOps,
    prKey: ChangeKey,
    artifact: ProviderArtifact,
    fingerprint: string,
    account: CacheAccount | undefined,
  ): Promise<number | null> => {
    try {
      const answer = await versions.get(
        `${prKey}|${fingerprint}`,
        async () => ({ kind: "ok", value: await resolveVersionNumber(ops, artifact) }),
        account === undefined ? undefined : { account },
      );
      return answer.value;
    } catch (error) {
      if (isAccountError(error)) throw error;
      // A history that cannot be read (one deleted artifact's 404 included) does not fail the
      // content: the reader says "Version unknown". Not cached: the load threw.
      return null;
    }
  };

  /** The version `fingerprint` of artifact `key`: held, or read again once. */
  const source: ArtifactService["source"] = async (ops, prKey, ctx, key, fingerprint, account) => {
    // Only this PR's pages: another PR's version answers as an unknown one does (409 gone).
    let artifact = store.byFingerprint(prKey, fingerprint);
    if (artifact === undefined) {
      // Not held (never listed here, or evicted): read both lists again, once, past the cache.
      // The version is kept as it is read, for this answer only: the second page stored may
      // evict the first, and a version just read is not gone. (A page revalidated by a 304 was
      // already stored, and the lookup above found the version on none of them.)
      let read: ProviderArtifact | undefined;
      const reading: ArtifactStore = {
        page: (pageKey) => store.page(pageKey),
        byFingerprint: (pr, fp) => store.byFingerprint(pr, fp),
        bytes: () => store.bytes(),
        putPage(pageKey, page) {
          read ??= page.items.find((i) => i.id === key && artifactFingerprint(i) === fingerprint);
          store.putPage(pageKey, page);
        },
      };
      lists.delete(artifactListKey(prKey, "all"));
      lists.delete(artifactListKey(prKey, { commit: ctx.commit }));
      await Promise.all([
        listOf(ops, prKey, "all", account, reading),
        listOf(ops, prKey, { commit: ctx.commit }, account, reading),
      ]);
      artifact = read ?? store.byFingerprint(prKey, fingerprint);
    }
    // A fingerprint names one artifact's version: under another key it is not this one's.
    if (artifact === undefined || artifact.id !== key) throw new ArtifactVersionGoneError();
    return artifact;
  };

  return {
    async newest(ops, prKey, ctx, account) {
      const all = await newestList(ops, prKey, account);
      return {
        commit: ctx.commit,
        displayedHead: ctx.displayedHead,
        artifacts: summarize(null, all.items, ctx),
        truncated: all.truncated,
      };
    },

    async scoped(ops, prKey, ctx, account) {
      const [selected, all] = await Promise.all([
        listOf(ops, prKey, { commit: ctx.commit }, account),
        newestList(ops, prKey, account),
      ]);
      return {
        commit: ctx.commit,
        displayedHead: ctx.displayedHead,
        artifacts: summarize(selected, all.items, ctx),
        truncated: selected.truncated || all.truncated,
      };
    },

    source,

    async content(ops, prKey, ctx, key, fingerprint, mintPreview, account) {
      const artifact = await source(ops, prKey, ctx, key, fingerprint, account);
      const version = await versionOf(ops, prKey, artifact, fingerprint, account);
      const tooLarge = artifactBodyBytes(artifact) > MAX_ARTIFACT_BODY_BYTES;
      const head = { key, fingerprint, version, tooLarge };
      if (artifact.format === "markdown") {
        return { ...head, format: "markdown", body: tooLarge ? null : artifact.body };
      }
      if (artifact.format === "html") {
        return {
          ...head,
          format: "html",
          source: tooLarge ? null : artifact.body,
          previewToken: tooLarge ? null : mintPreview(fingerprint, key),
        };
      }
      return { ...head, format: "unsupported" };
    },

    body: (prKey, fingerprint) => store.byFingerprint(prKey, fingerprint),

    async reload(ops, prKey, onPage, account) {
      lists.delete(artifactListKey(prKey, "all"));
      await listOf(ops, prKey, "all", account, store, onPage);
    },
  };
};
