// The GET .../mentionable backend: PR participants (author, thread/
// conversation commenters) merged with the repo's mentionable users from gh,
// deduplicated by login, behind two separate caches so typing in the
// @-autocomplete popup never hammers gh:
//  - participants are cached per PR only, independent of the typed
//    fragment — they don't change keystroke to keystroke, and each lookup
//    costs `reviewPayload`'s three gh calls, so re-running it per distinct
//    query fragment would be needless load for every character typed.
//  - the repo-wide mentionable-users lookup IS fragment-scoped (it narrows
//    server-side by `query`), so it's cached per (PR, fragment).
// Degrades softly: a failed remote lookup still returns participants, with
// the failure surfaced as `error`.

import type { MentionablePayload, MentionableUser } from "@purr/api-types";

/**
 * Merges participant and remote candidates, one entry per login
 * (case-insensitive — GitHub logins are case-insensitive). Earlier entries
 * win the login's casing; either side can fill in a `name`/`avatarUrl` the
 * other lacks, so a bare participant (login only) fleshes out once the
 * remote lookup also returns them.
 *
 * `kind`/`url` are the EXCEPTION to that "either side fills a gap" rule —
 * they are NEVER backfilled onto an entry that already exists. Once a login
 * is present (from a real PR participant or the repo-wide remote lookup —
 * both carry GraphQL-derived, authoritative type info: a participant's
 * `kind`/`url` come from the comment/review author's actual `__typename`,
 * never guessed from the login string), a later duplicate for the SAME
 * login — in practice always the well-known-bots list, merged in last —
 * must never relabel or relink it. `claude`, `dependabot`, `codecov`, and
 * `copilot-pull-request-reviewer` are ALL real, distinct human/org accounts
 * TODAY, verified live, in addition to being well-known bot logins — if one
 * of those actually participates on a PR, this is what keeps it a plain
 * user rather than mislabeling it "bot" and linking it to the bot's
 * `apps/<slug>` profile. Only a BRAND NEW login (not already present,
 * handled by the `!existing` branch below) takes its `kind`/`url` from
 * whichever entry introduces it first.
 */
export const dedupeMentionable = (users: MentionableUser[]): MentionableUser[] => {
  const byLogin = new Map<string, MentionableUser>();
  for (const user of users) {
    const key = user.login.toLowerCase();
    const existing = byLogin.get(key);
    if (!existing) {
      byLogin.set(key, { ...user });
      continue;
    }
    // Plain `??=` would still assign an explicit `undefined` when the
    // incoming user also lacks the field, adding a spurious own key that
    // trips up strict equality checks (tests, and any caller diffing payloads).
    if (existing.name === undefined && user.name !== undefined) existing.name = user.name;
    if (existing.avatarUrl === undefined && user.avatarUrl !== undefined) {
      existing.avatarUrl = user.avatarUrl;
    }
  }
  return [...byLogin.values()];
};

/**
 * Everything the provider touches, injectable so tests need no gh. `TContext`
 * is deliberately opaque (server.ts passes its `Session`) — this module knows
 * nothing about sessions or PR refs, only how to cache and merge.
 */
export interface MentionableDeps<TContext> {
  /** The cache key for one context — e.g. `owner/repo#number`. */
  key: (context: TContext) => string;
  /** PR author plus thread/conversation commenters and reviewers. Never rejects. */
  participants: (context: TContext) => Promise<MentionableUser[]>;
  /** The repo-wide `mentionableUsers` GraphQL lookup, narrowed by `query`. May reject. */
  remote: (context: TContext, query: string) => Promise<MentionableUser[]>;
  /**
   * Candidates offered regardless of this PR's activity or the typed query
   * — well-known GitHub Apps/bots (`@copilot`, `@claude`, `@dependabot`…).
   * GitHub's own `mentionableUsers` connection resolves `User` nodes only
   * (verified via GraphQL introspection: its field type is
   * `UserConnection`), so a Bot/App that hasn't yet participated in THIS pr
   * has no other way to reach the popup — see `src/wellKnownBots.ts`.
   * Synchronous and static: never a gh call, so it costs nothing per
   * keystroke and is merged on every response regardless of cache state.
   */
  alwaysAvailable?: () => MentionableUser[];
  ttlMs?: number;
  now?: () => number;
}

export type MentionableProvider<TContext> = (
  context: TContext,
  query: string,
) => Promise<MentionablePayload>;

/** One PR's typed fragments produce few distinct queries; cap the churn. */
const MAX_CACHE_ENTRIES = 200;

/**
 * A single-flight TTL cache, generic over the cached value: concurrent
 * identical keys share one in-flight `compute()`. `shouldEvict` — checked
 * against the resolved value — drops the entry immediately instead of
 * riding out the TTL (a failed remote lookup shouldn't keep failing for
 * `ttlMs`); an actual rejection always evicts too, regardless of
 * `shouldEvict`. Expired entries are swept on insert and the cache is
 * capped, so it never grows unbounded. Exported for reuse by other
 * single-value-per-key caches (e.g. `src/userProfile.ts`'s hovercard cache).
 */
export const createTtlCache = <V>(ttlMs: number, now: () => number) => {
  const cache = new Map<string, { at: number; promise: Promise<V> }>();

  const get = (
    cacheKey: string,
    compute: () => Promise<V>,
    shouldEvict: (value: V) => boolean = () => false,
  ): Promise<V> => {
    const hit = cache.get(cacheKey);
    if (hit && now() - hit.at < ttlMs) return hit.promise;
    for (const [staleKey, entry] of cache) {
      if (now() - entry.at >= ttlMs) cache.delete(staleKey);
    }
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest: string | undefined = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    const promise = compute();
    cache.set(cacheKey, { at: now(), promise });
    const evict = (): void => {
      if (cache.get(cacheKey)?.promise === promise) cache.delete(cacheKey);
    };
    promise.then((value) => {
      if (shouldEvict(value)) evict();
    }, evict);
    return promise;
  };

  return { get };
};

/** The remote lookup's outcome, error captured rather than thrown — see `createMentionableProvider`. */
interface RemoteOutcome {
  users: MentionableUser[];
  error?: string;
}

export const createMentionableProvider = <TContext>({
  key,
  participants,
  remote,
  alwaysAvailable,
  ttlMs = 5 * 60_000,
  now = Date.now,
}: MentionableDeps<TContext>): MentionableProvider<TContext> => {
  const participantsCache = createTtlCache<MentionableUser[]>(ttlMs, now);
  const remoteCache = createTtlCache<RemoteOutcome>(ttlMs, now);

  return async (context, query) => {
    const contextKey = key(context);
    const participantList = await participantsCache.get(contextKey, () => participants(context));
    const remoteKey = `${contextKey}:${query.trim().toLowerCase()}`;
    const remoteOutcome = await remoteCache.get(
      remoteKey,
      () =>
        remote(context, query).then(
          (users): RemoteOutcome => ({ users, error: undefined }),
          (error: unknown): RemoteOutcome => ({
            users: [],
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      // The compute() above never itself rejects (errors are captured as a
      // resolved value), so this is what makes a failed lookup retry sooner
      // than `ttlMs` instead of caching the failure.
      (outcome) => outcome.error !== undefined,
    );
    const users = dedupeMentionable([
      ...participantList,
      ...remoteOutcome.users,
      ...(alwaysAvailable ? alwaysAvailable() : []),
    ]);
    return remoteOutcome.error === undefined ? { users } : { users, error: remoteOutcome.error };
  };
};
