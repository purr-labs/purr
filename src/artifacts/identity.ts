import { createHash } from "node:crypto";
import type { ArtifactSelection, ProviderArtifact } from "../providers/operations.ts";

/** SHA-256 hex of an artifact body. */
export const bodyHash = (body: string): string => createHash("sha256").update(body).digest("hex");

/**
 * Content identity of one published version. `updated_at` alone is not
 * enough: Review guide v2 and v3 share a timestamp with different bodies.
 * Two versions with the same fingerprint have the same content.
 */
export const artifactFingerprint = (a: ProviderArtifact): string =>
  createHash("sha256")
    .update(JSON.stringify([a.id, a.updatedAt, a.commitOid, a.format, a.name, bodyHash(a.body)]))
    .digest("base64url")
    .slice(0, 22);

/**
 * A listed version as the list caches hold it: everything but the body, plus what the summaries
 * need of the body (its fingerprint and UTF-8 size). Bodies live only in the artifact store, the
 * single owner of body bytes, so its byte bound is the bound on every body held (spec §5.3).
 */
export type ListedArtifact = Omit<ProviderArtifact, "body"> & {
  readonly fingerprint: string;
  readonly size: number;
};

export const listedArtifact = (a: ProviderArtifact): ListedArtifact => {
  const { body, ...meta } = a;
  return { ...meta, fingerprint: artifactFingerprint(a), size: Buffer.byteLength(body) };
};

/**
 * The key one PR's list for `selection` is held under (`prKey` is `changeKey`'s): the list cache's
 * key, and the prefix of its pages' keys in the store (`artifactPageKey`).
 */
export const artifactListKey = (prKey: string, selection: ArtifactSelection): string =>
  `${prKey}|${selection === "all" ? "all" : `commit:${selection.commit}`}`;

export const artifactPageKey = (listKey: string, page: number): string => `${listKey}#${page}`;

/** What follows `${prKey}|` in a page key of that PR: one selection and a page number. */
const PAGE_KEY_TAIL = /^(?:all|commit:[^|#]+)#\d+$/;

/**
 * Whether store page `pageKey` is one of PR `prKey`'s. Exact, not a bare prefix test: the tail
 * holds no `|`, so a PR whose key begins with another's plus `|` is never taken for it.
 */
export const isArtifactPageOf = (pageKey: string, prKey: string): boolean =>
  pageKey.startsWith(`${prKey}|`) && PAGE_KEY_TAIL.test(pageKey.slice(prKey.length + 1));
