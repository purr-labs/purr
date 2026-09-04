// The /api/prs/search backend: merges recents (saved sessions + cwd-repo open
// PRs) with `gh search prs` hits, deduplicated case-insensitively with recents
// first, behind a short per-query cache so typing never hammers gh. Text
// relevance is the client's job (fuzzy ranking); this module only gathers and
// merges candidates.

import type { SearchPrsPayload, SearchResultPr } from "@purr/api-types";

import type { SearchedPr } from "./github.ts";
import { isValidRepoSegment, refKey } from "./sessions.ts";

/**
 * Maps a `gh search prs` hit to a selector candidate. Null when the repo name
 * doesn't split into two safe segments — such a ref could never be opened
 * (its owner/repo feed path joins and gh argv), so it must not be offered.
 */
export const searchedToResult = (hit: SearchedPr): SearchResultPr | null => {
  const [owner, repo, ...rest] = hit.repository.nameWithOwner.split("/");
  if (!owner || !repo || rest.length) return null;
  if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) return null;
  return {
    owner: owner.toLowerCase(),
    repo: repo.toLowerCase(),
    number: hit.number,
    title: hit.title,
    updatedAt: hit.updatedAt,
    author: hit.author?.login,
    isDraft: hit.isDraft,
    source: "search",
  };
};

/**
 * Recents first, then remote hits, deduplicated by canonical ref. A duplicate
 * still contributes fields the kept entry lacks — a saved session carries no
 * title, but the search hit for the same PR does.
 */
export const mergeSearchPrs = (
  recents: SearchResultPr[],
  remote: SearchResultPr[],
): SearchResultPr[] => {
  const byKey = new Map<string, SearchResultPr>();
  for (const pr of [...recents, ...remote]) {
    const existing = byKey.get(refKey(pr));
    if (!existing) {
      byKey.set(refKey(pr), { ...pr });
      continue;
    }
    existing.title ??= pr.title;
    existing.branch ??= pr.branch;
    existing.updatedAt ??= pr.updatedAt;
    existing.author ??= pr.author;
    existing.isDraft ??= pr.isDraft;
  }
  return [...byKey.values()];
};

/** The remote half of a search: possibly-partial results plus any gh failure. */
export interface RemoteSearchOutcome {
  prs: SearchResultPr[];
  error?: string;
}

/** Everything the searcher touches, injectable so tests need no gh. */
export interface PrSearcherDeps {
  /**
   * The gh-backed remote search. Partial gh failures resolve with `error`
   * set; a wholesale rejection is treated the same way.
   */
  remote: (query: string) => Promise<RemoteSearchOutcome>;
  /** Recents load asynchronously — gh calls must never block the event loop. */
  recents: () => SearchResultPr[] | Promise<SearchResultPr[]>;
  ttlMs?: number;
  now?: () => number;
}

export type PrSearcher = (query: string) => Promise<SearchPrsPayload>;

/** Typing produces few distinct queries; anything past this is churn to drop. */
const MAX_CACHE_ENTRIES = 50;

/**
 * Wraps the remote search in a per-query TTL cache (single-flight: the
 * in-flight promise is what's cached, so concurrent identical queries share
 * one gh call). Failed or partial outcomes are evicted immediately — the next
 * keystroke retries — and degrade the response to whatever succeeded plus
 * `remoteError`. Expired entries are swept on insert and the cache is capped,
 * so it never grows without bound.
 */
export const createPrSearcher = ({
  remote,
  recents,
  ttlMs = 30_000,
  now = Date.now,
}: PrSearcherDeps): PrSearcher => {
  const cache = new Map<string, { at: number; promise: Promise<RemoteSearchOutcome> }>();

  const cachedRemote = (query: string): Promise<RemoteSearchOutcome> => {
    const key = query.trim().toLowerCase();
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.promise;
    for (const [staleKey, entry] of cache) {
      if (now() - entry.at >= ttlMs) cache.delete(staleKey);
    }
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest: string | undefined = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    const entry = { at: now(), promise: Promise.resolve().then(() => remote(query)) };
    cache.set(key, entry);
    const evict = (): void => {
      if (cache.get(key) === entry) cache.delete(key);
    };
    entry.promise.then((outcome) => {
      if (outcome.error !== undefined) evict();
    }, evict);
    return entry.promise;
  };

  return async (query) => {
    let outcome: RemoteSearchOutcome;
    try {
      outcome = await cachedRemote(query);
    } catch (error) {
      outcome = { prs: [], error: error instanceof Error ? error.message : String(error) };
    }
    const prs = mergeSearchPrs(await recents(), outcome.prs);
    return outcome.error === undefined ? { prs } : { prs, remoteError: outcome.error };
  };
};

/**
 * A single-flight TTL cache around the recents loader, so the search hot path
 * neither re-runs gh per keystroke nor ever awaits more than one load at a
 * time. Failures are not cached — the next request retries.
 */
export const createRecentsProvider = (
  load: () => Promise<SearchResultPr[]>,
  { ttlMs = 30_000, now = Date.now }: { ttlMs?: number; now?: () => number } = {},
): (() => Promise<SearchResultPr[]>) => {
  let cached: { at: number; promise: Promise<SearchResultPr[]> } | null = null;
  return () => {
    if (cached && now() - cached.at < ttlMs) return cached.promise;
    const entry = { at: now(), promise: Promise.resolve().then(load) };
    cached = entry;
    entry.promise.catch(() => {
      if (cached === entry) cached = null;
    });
    return entry.promise;
  };
};
