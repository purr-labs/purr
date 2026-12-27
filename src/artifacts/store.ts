/**
 * A byte-bounded, in-memory store of artifact list pages.
 *
 * Written reason for the custom mechanism (AGENTS.md §7, spec §5.3): the list
 * endpoint returns every body (the fixture's list is over 0.5 MB, GitHub's
 * sample has a 1 MB HTML artifact). Without validators, every poll
 * re-downloads megabytes and spends rate limit. Conditional reads are added to
 * the existing transport, not built beside it. The per-page body cache is part
 * of the same mechanism.
 *
 * Size and memory (spec §5.3): the store has an aggregate byte bound across
 * PRs and selections and evicts the least recently used pages, so stepping
 * through 100 commits doesn't keep 100 copies of a large report. The real
 * bound: 64 MB across pages, plus the newest page, which is always kept whole,
 * so its artifacts stay readable and HTML previews can be served. A page holds
 * at most 100 bodies. Bodies are interned by fingerprint: a body on several
 * pages is held and counted once. A body over `MAX_ARTIFACT_BODY_BYTES` is
 * never served, so it is not held: its version keeps its size and hash
 * (`omittedBody`), and a page is bounded by 100 × that limit.
 */
import { MAX_ARTIFACT_BODY_BYTES } from "@purr/api-types";
import type { ChangeKey } from "../providers/dispatch.ts";
import type { ProviderArtifact } from "../providers/operations.ts";
import { artifactFingerprint, bodyHash, isArtifactPageOf } from "./identity.ts";

export const ARTIFACT_STORE_MAX_BYTES = 64 * 1024 * 1024;

export interface StoredPage {
  readonly validator: string | null;
  readonly items: readonly ProviderArtifact[];
  readonly hasNext: boolean;
}

export interface ArtifactStore {
  /** The page, marked recently used. */
  page(pageKey: string): StoredPage | undefined;
  /** Replaces the page; evicts least recently used pages over the bound. */
  putPage(pageKey: string, page: StoredPage): void;
  /**
   * Version `fingerprint` as one of PR `prKey`'s stored pages holds it. Another PR's pages are
   * never searched: a fingerprint read through one PR never answers with another PR's body.
   */
  byFingerprint(prKey: ChangeKey, fingerprint: string): ProviderArtifact | undefined;
  bytes(): number;
}

interface Body {
  /** "" when omitted. */
  readonly body: string;
  /** Bytes counted against the bound: the body's, or 0 when omitted. */
  readonly bytes: number;
  readonly omitted: ProviderArtifact["omittedBody"];
  refs: number;
}
type Meta = Omit<ProviderArtifact, "body" | "omittedBody">;
interface Held {
  readonly validator: string | null;
  readonly hasNext: boolean;
  readonly rows: readonly {
    readonly fingerprint: string;
    readonly meta: Meta;
    readonly metaBytes: number;
  }[];
}

export const createArtifactStore = (o: { maxBytes?: number } = {}): ArtifactStore => {
  const maxBytes = o.maxBytes ?? ARTIFACT_STORE_MAX_BYTES;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: byte-bounded LRU page store, the written reason is in the module doc
  const bodies = new Map<string, Body>();
  /** Insertion order is LRU order: oldest first. */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: byte-bounded LRU page store, the written reason is in the module doc
  const pages = new Map<string, Held>();
  let total = 0;

  const release = (held: Held): void => {
    for (const row of held.rows) {
      total -= row.metaBytes;
      const entry = bodies.get(row.fingerprint);
      if (entry && --entry.refs === 0) {
        total -= entry.bytes;
        bodies.delete(row.fingerprint);
      }
    }
  };

  const build = (row: Held["rows"][number]): ProviderArtifact => {
    const { body, omitted } = bodies.get(row.fingerprint)!;
    return omitted ? { ...row.meta, body, omittedBody: omitted } : { ...row.meta, body };
  };

  /** What the store keeps of `item`'s body: whole, or its size and hash past the served limit. */
  const bodyOf = (item: ProviderArtifact): Body => {
    if (item.omittedBody) return { body: "", bytes: 0, omitted: item.omittedBody, refs: 1 };
    const bytes = Buffer.byteLength(item.body);
    return bytes > MAX_ARTIFACT_BODY_BYTES
      ? { body: "", bytes: 0, omitted: { bytes, hash: bodyHash(item.body) }, refs: 1 }
      : { body: item.body, bytes, omitted: undefined, refs: 1 };
  };

  return {
    page(pageKey) {
      const held = pages.get(pageKey);
      if (!held) return undefined;
      pages.delete(pageKey);
      pages.set(pageKey, held);
      return { validator: held.validator, hasNext: held.hasNext, items: held.rows.map(build) };
    },
    putPage(pageKey, page) {
      const old = pages.get(pageKey);
      if (old) {
        release(old);
        pages.delete(pageKey);
      }
      const rows = page.items.map((item) => {
        const { body: _body, omittedBody: _omitted, ...meta } = item;
        const fingerprint = artifactFingerprint(item);
        const metaBytes = Buffer.byteLength(JSON.stringify(meta));
        total += metaBytes;
        const entry = bodies.get(fingerprint);
        if (entry) entry.refs++;
        else {
          const held = bodyOf(item);
          bodies.set(fingerprint, held);
          total += held.bytes;
        }
        return { fingerprint, meta, metaBytes };
      });
      pages.set(pageKey, { validator: page.validator, hasNext: page.hasNext, rows });
      for (const key of pages.keys()) {
        if (total <= maxBytes || key === pageKey) break;
        release(pages.get(key)!);
        pages.delete(key);
      }
    },
    byFingerprint(prKey, fingerprint) {
      const entry = bodies.get(fingerprint);
      if (!entry) return undefined;
      for (const [pageKey, held] of pages) {
        if (!isArtifactPageOf(pageKey, prKey)) continue;
        const row = held.rows.find((r) => r.fingerprint === fingerprint);
        if (row) return build(row);
      }
      return undefined;
    },
    bytes: () => total,
  };
};
